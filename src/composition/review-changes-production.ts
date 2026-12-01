import { createChannelConnectionsCore } from "@/lib/channel-connections";
import {
  getMediaFingerprintRows,
  getReviewChangeDiff,
  listMediaFingerprintRows,
  listMediaFingerprintSources,
  pruneMediaFingerprintIndex,
  putMediaFingerprintRow,
  putReviewChangeDiff,
  recordMediaFingerprintSource,
  requeueRunningMediaFingerprints,
  touchMediaFingerprintRows,
} from "@/lib/db";
import { detectFfmpeg, type FfmpegTools } from "@/lib/ffmpeg-host";
import { cachedSha256OfFile, statFileStamp } from "@/lib/file-fingerprint";
import { compareFingerprintFiles, extractFingerprint, FINGERPRINT_FORMAT_VERSION } from "@/lib/media-fingerprints";
import { reviewChangesBaselineOf } from "@/lib/package-reviews";
import { invalidatePlanPackages } from "@/lib/publishing-plan-progress";
import { getProductionAppPaths } from "@/lib/platform-paths/runtime";
import { createPackageScanCore, ownerReviewStateFor, type ScannedPackage } from "@/lib/publishing";
import { createDefaultLogger } from "@/lib/shared-logger";
import { createFingerprintJob, type FingerprintIndexRow, type JobPackage } from "./review-changes";

// BL-281 stage 1 (ADR 0078 §5): the fingerprint job wired to this computer -- connected channels, the owner-review gate, the
// publishing scan, the v130 index rows, ffmpeg and `<app data>/media-fingerprints`. One job per process (globalThis); the server's
// loop (src/instrumentation.ts) ticks it, the owner's decision nudges it (`nudgeFingerprintJob`, from package-reviews' afterChange).

const JOB_KEY = Symbol.for("ytom.reviewChanges.fingerprintJob");
type Job = ReturnType<typeof createFingerprintJob>;
type GlobalWithJob = typeof globalThis & { [JOB_KEY]?: { job: Job; wake: (() => void) | null } };

/** The scan's packages as the job needs them. Pure. */
export function jobPackagesOf(packages: readonly ScannedPackage[], resolve: (relativePath: string) => string | null): JobPackage[] {
  const out: JobPackage[] = [];
  for (const p of packages) {
    if (!p.pkg || !p.manifestSha256) continue;
    out.push({
      manifestSha256: p.manifestSha256,
      video: p.pkg.video,
      videoPath: resolve(`${p.folder}/${p.pkg.files.video}`),
      videoSha256: p.pkg.sha256 ?? null,
      sizeBytes: Number.isSafeInteger(p.pkg.sizeBytes) ? p.pkg.sizeBytes : null,
      uploaded: p.youtube !== null,
      packaging: {
        title: p.pkg.title,
        description: p.pkg.description,
        tags: p.pkg.tags,
        defaultLanguage: p.pkg.defaultLanguage,
        localizations: p.pkg.localizations ?? null,
        thumbnail: p.pkg.files.thumbnail,
        thumbnailPath: p.thumbnailPath,
        captions: (p.pkg.captions ?? []).map((c) => ({ language: c.language, name: c.name, sha256: c.sha256 })),
      },
    });
  }
  return out;
}

function createProductionFingerprintJob(): Job {
  const logger = createDefaultLogger();
  const scan = createPackageScanCore();
  const hashStore = new Map<string, string>();
  let tools: Promise<FfmpegTools | null> | null = null;
  const ffmpeg = async () => {
    const found = await (tools ??= detectFfmpeg());
    if (!found) tools = null;
    return found;
  };
  return createFingerprintJob({
    channels: async () => (await createChannelConnectionsCore().listConnectedChannels()).map((c) => c.channelId),
    gateOn: async (channelId) => (await ownerReviewStateFor(channelId)).required,
    async packages(channelId) {
      const result = await scan.scan(channelId);
      // Not readable here (no workspace, folder missing): not a channel without packages -- the pass is then incomplete (no pruning).
      if (result.status !== "ok") return null;
      const resolved = new Map<string, string | null>();
      for (const p of result.packages) {
        if (!p.pkg) continue;
        const relative = `${p.folder}/${p.pkg.files.video}`;
        resolved.set(relative, (await scan.resolvePackageFile(channelId, relative))?.path ?? null);
      }
      // The thumbnail's bytes are part of the packaging snapshot (a changed cover with the same name).
      const packages = jobPackagesOf(result.packages, (relative) => resolved.get(relative) ?? null);
      for (const p of packages) {
        const thumb = typeof p.packaging.thumbnailPath === "string" ? await scan.resolvePackageFile(channelId, p.packaging.thumbnailPath) : null;
        p.packaging.thumbnailSha256 = thumb ? await cachedSha256OfFile({ store: hashStore, absolutePath: thumb.path }).catch(() => null) : null;
      }
      return packages;
    },
    index: {
      get: (shas) => getMediaFingerprintRows(shas) as Promise<FingerprintIndexRow[]>,
      put: (row) => putMediaFingerprintRow(row),
      touch: (shas, at) => touchMediaFingerprintRows(shas, at),
      requeueRunning: (at) => requeueRunningMediaFingerprints(at),
      recordSource: (row) => recordMediaFingerprintSource(row),
    },
    statStamp: (p) => statFileStamp(p),
    hashFile: (p) => cachedSha256OfFile({ store: hashStore, absolutePath: p }),
    async extract({ videoPath, videoSha256, outPath, signal }) {
      const found = await ffmpeg();
      if (!found) throw Object.assign(new Error("ffmpeg is not installed"), { code: "no_ffmpeg" });
      const result = await extractFingerprint({ tools: found, videoPath, videoSha256, outPath, signal });
      return { durationSeconds: result.header.durationSeconds || result.pictureFrames / result.header.frameRate, frameRate: result.header.frameRate, bytes: result.bytes };
    },
    // BL-281 stage 2 (plan §5.3): the baseline is package-reviews' rule over the owner's decisions (with the recode aliases) and the
    // manifest snapshots this computer recorded.
    async baselines(channelId, packages) {
      const [state, sources] = await Promise.all([ownerReviewStateFor(channelId), listMediaFingerprintSources(channelId)]);
      const byManifest = new Map(sources.map((s) => [s.manifestSha256, s]));
      const sourceOf = (manifestSha256: string) => {
        const row = byManifest.get(manifestSha256);
        return row ? { videoSha256: row.videoSha256, packaging: null, firstSeenAtMs: row.firstSeenAt.getTime() } : null;
      };
      return new Map(packages.map((p) => [p.manifestSha256, reviewChangesBaselineOf(state, p.video, sourceOf)?.videoSha256 ?? null]));
    },
    async compare(args) {
      const result = await compareFingerprintFiles(args, { signal: args.signal });
      return result.status === "ok" ? { status: "ok", segments: result.segments } : { status: "unavailable", reason: result.reason };
    },
    diffs: {
      has: async (oldSha256, newSha256) => (await getReviewChangeDiff(oldSha256, newSha256, FINGERPRINT_FORMAT_VERSION)) !== null,
      put: (oldSha256, newSha256, result, at) => putReviewChangeDiff({ oldSha256, newSha256, formatVersion: FINGERPRINT_FORMAT_VERSION, resultJson: JSON.stringify(result), computedAt: at }),
    },
    // A stored comparison changes what the scan answers (the hold): the weekly plan's kept scan is dropped.
    changed: (channelId) => invalidatePlanPackages(channelId),
    prune: {
      rows: () => listMediaFingerprintRows() as Promise<FingerprintIndexRow[]>,
      remove: async (shas, before) => void (await pruneMediaFingerprintIndex({ videoSha256s: shas, sourcesSeenBefore: before })),
    },
    dir: getProductionAppPaths().mediaFingerprintsDir,
    now: () => Date.now(),
    log: (event, context) => logger.error({ event, context }),
  });
}

function holder(): NonNullable<GlobalWithJob[typeof JOB_KEY]> {
  const g = globalThis as GlobalWithJob;
  return (g[JOB_KEY] ??= { job: createProductionFingerprintJob(), wake: null });
}

export function getFingerprintJob(): Job {
  return holder().job;
}

/** The server's loop registers how to run a tick soon (null: no loop in this process, e.g. a CLI). */
export function registerFingerprintJobWake(wake: (() => void) | null): void {
  holder().wake = wake;
}

/** The owner decided on this channel's package: its mp4s are fingerprinted first. Never throws (the decision never fails over it). */
export function nudgeFingerprintJob(channelId: string): void {
  try {
    const g = globalThis as GlobalWithJob;
    const h = g[JOB_KEY];
    if (!h) return; // no loop has created the job in this process
    h.job.nudge(channelId);
    h.wake?.();
  } catch {
    // never fails the caller
  }
}
