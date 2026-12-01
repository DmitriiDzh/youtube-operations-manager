import { mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { fileStampKey, isSettledAt, type FileStamp } from "@/lib/file-fingerprint";
import { FINGERPRINT_FORMAT_VERSION } from "@/lib/media-fingerprints";

// BL-281 stage 1 (docs/roadmap/plans/REVIEW_CHANGES_PLAN.md §2.1, §5.1, §5.2; ADR 0078 §5; AC-RC-16, AC-RC-31, AC-RC-36): the
// background fingerprint job. The factory overwrites a package's mp4 in place, so the version the owner decides on can be compared
// later only if this computer fingerprinted it while it was there. Hence:
//
// - which packages: on channels with the owner's review on, every package that is not uploaded and states its mp4's `sha256` and
//   size, as soon as the scan sees it; a channel whose owner just decided goes first (`nudge`);
// - which manifests were seen: each one's stated mp4 and its packaging fields are recorded on first sight (the baseline's packaging
//   snapshot, plan §2.3; the old manifest is overwritten too);
// - bound to the bytes: the file's stamp (BL-277) → SHA-256 → only if it is the stated one: extract → the stamp again; the
//   fingerprint is kept only when the stamp did not move (an overwrite during extraction discards it and the sha is tried again);
//   a file changed within the last seconds waits (`isSettledAt`);
// - one extraction at a time per computer (an in-process flag and a lock file in the fingerprints folder, so a second server on the
//   same app data does not run another); a failure is recorded and retried at most `MAX_ATTEMPTS` times, `RETRY_AFTER_MS` apart;
// - nothing it writes leaves the computer (device-local rows, files under app data).
//
// Pure over its ports; `createProductionFingerprintJob` (review-changes-production.ts) wires the scan, the gate, the database and
// ffmpeg. The comparison, the baseline and the hold are stage 2.

export const MAX_ATTEMPTS = 3;
export const RETRY_AFTER_MS = 30 * 60_000;

/** A package as the job needs it (from the publishing scan). */
export type JobPackage = {
  manifestSha256: string;
  video: string;
  /** The mp4's absolute path on this computer, or null when the scan could not resolve it. */
  videoPath: string | null;
  /** As the manifest states them; a package without both is never fingerprinted. */
  videoSha256: string | null;
  sizeBytes: number | null;
  uploaded: boolean;
  /** The packaging fields as stated (title, description, tags, translations, thumbnail and caption hashes). */
  packaging: Record<string, unknown>;
};

export type FingerprintIndexRow = {
  videoSha256: string;
  sizeBytes: number;
  formatVersion: number;
  state: "queued" | "running" | "ready" | "failed";
  errorCode: string | null;
  attempts: number;
  durationSeconds: number | null;
  frameRate: number | null;
  fileName: string | null;
  bytes: number | null;
  extractMs: number | null;
  createdAt: Date;
  updatedAt: Date;
  lastSeenAt: Date;
};

export type FingerprintJobDeps = {
  /** Every channel this computer works with. */
  channels(): Promise<string[]>;
  /** The owner's review switch for the channel (AC-RC-31: off → never fingerprinted). */
  gateOn(channelId: string): Promise<boolean>;
  packages(channelId: string): Promise<JobPackage[]>;
  index: {
    get(videoSha256s: string[]): Promise<FingerprintIndexRow[]>;
    put(row: FingerprintIndexRow): Promise<void>;
    touch(videoSha256s: string[], at: Date): Promise<void>;
    requeueRunning(at: Date): Promise<number>;
    recordSource(row: { channelId: string; manifestSha256: string; videoCode: string; videoSha256: string; sizeBytes: number; packagingJson: string; firstSeenAt: Date; lastSeenAt: Date }): Promise<void>;
  };
  statStamp(absolutePath: string): Promise<FileStamp>;
  hashFile(absolutePath: string): Promise<string>;
  extract(args: { videoPath: string; videoSha256: string; outPath: string; signal: AbortSignal }): Promise<{ durationSeconds: number; frameRate: number; bytes: number }>;
  /** The fingerprints folder (`<app data>/media-fingerprints`). */
  dir: string;
  now(): number;
  /** This process's id (the lock file's owner). */
  pid?: number;
  /** Whether a process id is alive (the lock file of a dead process is taken over). */
  isAlive?(pid: number): boolean;
  log?(event: string, context: Record<string, unknown>): void;
};

export type TickOutcome =
  | { kind: "busy" }
  | { kind: "idle" }
  | { kind: "ready"; videoSha256: string }
  | { kind: "failed"; videoSha256: string; errorCode: string }
  | { kind: "changed_during_extraction"; videoSha256: string }
  | { kind: "skipped"; videoSha256: string; reason: "not_settled" | "size_differs" | "hash_differs" | "missing" | "locked" | "no_ffmpeg" | "stopped" };

export const fingerprintFileName = (videoSha256: string) => `${videoSha256}.fp${FINGERPRINT_FORMAT_VERSION}`;

const HEX64 = /^[a-f0-9]{64}$/;

type Candidate = { channelId: string; pkg: JobPackage & { videoPath: string; videoSha256: string; sizeBytes: number }; row: FingerprintIndexRow | null };

export function createFingerprintJob(deps: FingerprintJobDeps) {
  const priority: string[] = [];
  let busy = false;
  let stopping = false;
  let running: AbortController | null = null;
  let booted = false;
  // A file whose bytes are not the stated sha is not hashed again until its stamp moves (the factory has not rewritten the manifest yet).
  const knownMismatch = new Map<string, string>();
  const log = deps.log ?? (() => undefined);

  const needsWork = (row: FingerprintIndexRow | null, now: number): boolean => {
    if (!row || row.formatVersion !== FINGERPRINT_FORMAT_VERSION) return true;
    if (row.state === "queued") return true;
    if (row.state === "failed") return row.attempts < MAX_ATTEMPTS && now - row.updatedAt.getTime() >= RETRY_AFTER_MS;
    return false; // ready, or running in this very process
  };

  async function candidates(now: number): Promise<Candidate[]> {
    const all = await deps.channels();
    const ordered = [...priority.filter((c) => all.includes(c)), ...all.filter((c) => !priority.includes(c))];
    const out: Candidate[] = [];
    for (const channelId of ordered) {
      try {
        if (!(await deps.gateOn(channelId))) continue;
        const eligible = (await deps.packages(channelId)).filter(
          (p): p is Candidate["pkg"] => !p.uploaded && p.videoPath !== null && typeof p.videoSha256 === "string" && HEX64.test(p.videoSha256) && typeof p.sizeBytes === "number" && p.sizeBytes > 0
        );
        const at = new Date(now);
        for (const p of eligible)
          await deps.index.recordSource({ channelId, manifestSha256: p.manifestSha256, videoCode: p.video, videoSha256: p.videoSha256, sizeBytes: p.sizeBytes, packagingJson: JSON.stringify(p.packaging), firstSeenAt: at, lastSeenAt: at });
        const shas = [...new Set(eligible.map((p) => p.videoSha256))];
        await deps.index.touch(shas, at);
        const rows = new Map((await deps.index.get(shas)).map((r) => [r.videoSha256, r]));
        for (const p of eligible) if (needsWork(rows.get(p.videoSha256) ?? null, now)) out.push({ channelId, pkg: p, row: rows.get(p.videoSha256) ?? null });
      } catch (error) {
        log("review_changes.fingerprint.channel_failed", { channelId, message: error instanceof Error ? error.message : String(error) });
      }
    }
    // One sha once (two manifests may state the same mp4).
    const seen = new Set<string>();
    return out.filter((c) => (seen.has(c.pkg.videoSha256) ? false : (seen.add(c.pkg.videoSha256), true)));
  }

  /** The lock file `.extracting` holds the running process's id; a dead owner's lock is taken over. */
  async function takeLock(): Promise<boolean> {
    const lock = path.join(deps.dir, ".extracting");
    const pid = deps.pid ?? process.pid;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const handle = await open(lock, "wx");
        await handle.writeFile(String(pid));
        await handle.close();
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const owner = Number((await readFile(lock, "utf8").catch(() => "")).trim());
        const alive = Number.isSafeInteger(owner) && owner > 0 && owner !== pid && (deps.isAlive ?? defaultIsAlive)(owner);
        if (alive) return false;
        await rm(lock, { force: true });
      }
    }
    return false;
  }
  const releaseLock = () => rm(path.join(deps.dir, ".extracting"), { force: true });

  async function fingerprintOne(c: Candidate): Promise<TickOutcome> {
    const { videoSha256, videoPath, sizeBytes } = c.pkg;
    let before: FileStamp;
    try {
      before = await deps.statStamp(videoPath);
    } catch {
      return { kind: "skipped", videoSha256, reason: "missing" };
    }
    if (before.size !== sizeBytes) return { kind: "skipped", videoSha256, reason: "size_differs" };
    if (!isSettledAt(before, deps.now())) return { kind: "skipped", videoSha256, reason: "not_settled" };
    const stampKey = fileStampKey(before);
    if (knownMismatch.get(videoPath) === `${videoSha256}|${stampKey}`) return { kind: "skipped", videoSha256, reason: "hash_differs" };
    const hash = await deps.hashFile(videoPath);
    if (hash !== videoSha256) {
      knownMismatch.set(videoPath, `${videoSha256}|${stampKey}`);
      return { kind: "skipped", videoSha256, reason: "hash_differs" };
    }
    const started = deps.now();
    const base: FingerprintIndexRow = {
      videoSha256,
      sizeBytes,
      formatVersion: FINGERPRINT_FORMAT_VERSION,
      state: "running",
      errorCode: null,
      attempts: c.row && c.row.formatVersion === FINGERPRINT_FORMAT_VERSION ? c.row.attempts : 0,
      durationSeconds: null,
      frameRate: null,
      fileName: null,
      bytes: null,
      extractMs: null,
      createdAt: c.row?.createdAt ?? new Date(started),
      updatedAt: new Date(started),
      lastSeenAt: new Date(started),
    };
    await deps.index.put(base);
    const finalName = fingerprintFileName(videoSha256);
    const tempPath = path.join(deps.dir, `${finalName}.tmp-${deps.pid ?? process.pid}`);
    await rm(tempPath, { force: true });
    running = new AbortController();
    try {
      const result = await deps.extract({ videoPath, videoSha256, outPath: tempPath, signal: running.signal });
      const after = await deps.statStamp(videoPath).catch(() => null);
      if (!after || fileStampKey(after) !== stampKey) {
        // AC-RC-16: the file changed while it was read -- the result may mix two versions. Discarded; tried again (not a failure).
        await rm(tempPath, { force: true });
        await deps.index.put({ ...base, state: "queued", updatedAt: new Date(deps.now()) });
        return { kind: "changed_during_extraction", videoSha256 };
      }
      await rename(tempPath, path.join(deps.dir, finalName));
      const now = deps.now();
      await deps.index.put({ ...base, state: "ready", durationSeconds: result.durationSeconds, frameRate: result.frameRate, fileName: finalName, bytes: result.bytes, extractMs: now - started, updatedAt: new Date(now) });
      return { kind: "ready", videoSha256 };
    } catch (error) {
      await rm(tempPath, { force: true });
      const code = error && typeof error === "object" && "code" in error ? (error as { code: unknown }).code : null;
      // A shutdown (aborted) or ffmpeg not installed here is not the file's failure: queued again, no attempt spent.
      if (running?.signal.aborted || code === "no_ffmpeg") {
        await deps.index.put({ ...base, state: "queued", updatedAt: new Date(deps.now()) });
        return { kind: "skipped", videoSha256, reason: running?.signal.aborted ? "stopped" : "no_ffmpeg" };
      }
      const errorCode = error && typeof error === "object" && "code" in error && typeof (error as { code: unknown }).code === "string" ? (error as { code: string }).code : "extract_failed";
      await deps.index.put({ ...base, state: "failed", errorCode, attempts: base.attempts + 1, updatedAt: new Date(deps.now()) });
      log("review_changes.fingerprint.failed", { videoSha256, errorCode });
      return { kind: "failed", videoSha256, errorCode };
    } finally {
      running = null;
    }
  }

  return {
    /** The owner decided on this channel: its packages go first on the next tick. */
    nudge(channelId: string): void {
      const at = priority.indexOf(channelId);
      if (at >= 0) priority.splice(at, 1);
      priority.unshift(channelId);
    },
    /** Runs at most one extraction (the first candidate that can be done now); never two at once in this process. */
    async tick(): Promise<TickOutcome> {
      if (busy || stopping) return { kind: "busy" };
      busy = true;
      try {
        await mkdir(deps.dir, { recursive: true });
        if (!booted) {
          await deps.index.requeueRunning(new Date(deps.now()));
          // A killed process's partial file (`<name>.tmp-<pid>`) is never finished: removed.
          for (const name of await readdir(deps.dir)) if (/\.tmp-\d+$/.test(name)) await rm(path.join(deps.dir, name), { force: true });
          booted = true;
        }
        const list = await candidates(deps.now());
        if (list.length === 0) {
          priority.length = 0;
          return { kind: "idle" };
        }
        if (!(await takeLock())) return { kind: "skipped", videoSha256: list[0].pkg.videoSha256, reason: "locked" };
        try {
          let last: TickOutcome = { kind: "idle" };
          for (const candidate of list) {
            if (stopping) break;
            last = await fingerprintOne(candidate);
            if (last.kind !== "skipped") break;
          }
          if (last.kind === "skipped" || last.kind === "idle") {
            const left = new Set(list.map((c) => c.channelId));
            for (let i = priority.length - 1; i >= 0; i--) if (!left.has(priority[i])) priority.splice(i, 1);
          }
          return last;
        } finally {
          await releaseLock();
        }
      } finally {
        busy = false;
      }
    },
    /** Shutdown: aborts a running extraction (its row is queued again, no attempt spent) and starts no other in this process. */
    stop(): void {
      stopping = true;
      running?.abort();
    },
    isRunning: () => busy,
  };
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
