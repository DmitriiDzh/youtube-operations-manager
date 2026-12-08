import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import {
  deletePackageReviewDraft,
  getPackageReviewDraft,
  insertVideoEditAuditEvent,
  getMediaFingerprintRows,
  listMediaFingerprintSourceKeys,
  listMediaFingerprintSourcePackaging,
  listReviewChangeDiffsForNew,
  prunePackageReviewDrafts,
  rawSqlClient,
  setPackageReviewDraft,
} from "@/lib/db";
import { assertDeviceAvailableForMutation } from "@/lib/device-mutation-gate";
import type { EpisodeEntry } from "@/lib/review-items";
import { createPackageReviewsCoreForProduction } from "@/lib/sync-gateway";
import { hashPackageFile } from "./adapters/files";
import type { OwnerReviewState } from "./contracts";
import type { ReviewChangesInputs } from "./review-changes";
import { reviewChangesInputsOf } from "./review-changes-inputs";
import { createPackageReviewsService, packageReviewsOwnerSurface, type PackageReviewsDeps, type PackageReviewsOwnerSurface } from "./services";

// BL-257 (ADR 0070): the package-reviews module of THIS server process. The write lock is one per process (keyed on globalThis: the
// routes are compiled separately). The channel's packages and their files come from the composition layer
// (`src/composition/package-reviews.ts`), so this module never imports the publishing module (AGENTS.md §M).
const LOCK_KEY = Symbol.for("ytom.packageReviews.lock");
type GlobalWithLock = typeof globalThis & { [LOCK_KEY]?: { queue: Promise<unknown> } };

function hostLabel(): string | null {
  try {
    return hostname() || null;
  } catch {
    return null;
  }
}

/** The ports the composition layer gives: the channel's packages, their files, and what happens after a change. */
export type PackageReviewsCompositionPorts = Pick<PackageReviewsDeps, "packages" | "resolveFile" | "afterChange" | "recodeAliases" | "reviewChanges">;

function service(ports: PackageReviewsCompositionPorts) {
  const holder = globalThis as GlobalWithLock;
  const lock = (holder[LOCK_KEY] ??= { queue: Promise.resolve() });
  return createPackageReviewsService({
    store: createPackageReviewsCoreForProduction(),
    ...ports,
    hashFile: hashPackageFile,
    assertDeviceAvailable: () => assertDeviceAvailableForMutation(rawSqlClient),
    deviceLabel: async () => hostLabel(),
    now: () => new Date(),
    randomId: () => randomUUID().replace(/-/g, "").slice(0, 16),
    withLock<T>(fn: () => Promise<T>): Promise<T> {
      const run = lock.queue.then(fn, fn);
      lock.queue = run.catch(() => undefined);
      return run;
    },
    // The owner's decisions are audited on the computer they were made on (the synced record names the device for the other).
    audit: ({ channelId, video, detail }) => insertVideoEditAuditEvent({ channelId, videoId: `package:${video}`, eventType: "RESULT", detail }),
    // Owner TG 4817 (AC-TC-03): the owner's drafts of timed comments, device-local (schema 126).
    drafts: {
      get: (channelId, manifestSha256) => getPackageReviewDraft(channelId, manifestSha256),
      set: (channelId, manifestSha256, commentsJson, updatedAt) => setPackageReviewDraft(channelId, manifestSha256, commentsJson, updatedAt),
      remove: (channelId, manifestSha256) => deletePackageReviewDraft(channelId, manifestSha256),
      prune: (channelId, keepManifests, untouchedSince) => prunePackageReviewDrafts(channelId, keepManifests, untouchedSince),
    },
  });
}

/** The owner's surface: used only by the Web UI's package-review routes through the composition layer (AC-PR-08 source scan). */
export function createPackageReviewsOwnerCore(ports: PackageReviewsCompositionPorts): PackageReviewsOwnerSurface {
  return packageReviewsOwnerSurface(service(ports));
}

const NO_PACKAGES: PackageReviewsCompositionPorts = {
  packages: async () => ({ status: "no_workspace" }),
  resolveFile: async () => null,
  afterChange: () => undefined,
};

/**
 * The package scan's gate port (ADR 0070 §2): read-only, never throws -- no document is "off", a document that cannot be read is
 * "required, nothing approved" (AC-PR-07). BL-265: `recodeAliases` -- the caller's reader of the channel's BL-263 recode aliases
 * (video-projects, wired outside this module); absent -- exact video codes only.
 */
export function readOwnerReviewState(channelId: string, ports: Pick<PackageReviewsDeps, "recodeAliases"> = {}): Promise<OwnerReviewState> {
  return service({ ...NO_PACKAGES, ...ports }).ownerReviewState(channelId);
}

/**
 * BL-297 (ADR 0082 §3): the episode view's stage 7 -- each package naming a series episode with the decision that stands for it.
 * Read-only (no owner surface, no lock, no draft): `packages` -- the caller's package list (the publishing scan, wired outside this
 * module); `recodeAliases` as for the gate; `reviewChanges` as for the screen (a held package is left out, as the tab leaves it out). Throws when the review document or the packages cannot be read here.
 */
export function readPackageEpisodeEntries(channelId: string, ports: Pick<PackageReviewsDeps, "packages" | "recodeAliases" | "reviewChanges">): Promise<EpisodeEntry[]> {
  return service({ ...NO_PACKAGES, ...ports }).episodeEntries(channelId);
}

/**
 * Owner TG 4584 (BL-263 fix): the owner's latest decision on a Short's manifest carried to the manifest a local recode V -> S writes
 * (only an existing owner decision is copied, see `carryDecision`; BL-265: only a BL-257 decision keyed by the manifest alone -- one on
 * the mp4 follows the recode alias without a copy). Under the same per-process lock as the owner's decisions; throws
 * when the document cannot be read or written. Only `src/composition/release-recode.ts` calls it (boundaries.test.ts).
 */
export function carryReviewDecisionForRecode(channelId: string, input: { fromSha256: string; toSha256: string; video: string }): Promise<{ carried: "approved" | "returned" | null; wrote: boolean }> {
  return service(NO_PACKAGES).carryDecision(channelId, input);
}

const OBSERVED_KEY = Symbol.for("ytom.packageReviews.reviewChangesObserved");
type GlobalWithObserved = typeof globalThis & { [OBSERVED_KEY]?: Map<string, number> };

/**
 * BL-281 stage 2 (REVIEW_CHANGES_PLAN.md §5.2-§5.3, ADR 0078 §1-§2): what this computer recorded for the channel's hold -- the
 * manifest snapshots, the fingerprint index and the stored comparisons (device-local rows, schema 131) -- read once per scan; nothing
 * is computed here. `formatVersion` / `maxAttempts`: the fingerprint format and the job's retry bound, from the caller (this module
 * imports no fingerprint code, AGENTS.md §M). Never throws: an unreadable index is null (no hold, ADR 0078 §2).
 */
export async function readReviewChangesInputs(
  channelId: string,
  options: { formatVersion: number; maxAttempts: number; now?: number; /** BL-281 review: the hash of a package file now (cached by its stamp), by its workspace path. */ thumbnailHash?: (relativePath: string) => Promise<string | null> }
): Promise<ReviewChangesInputs | null> {
  try {
    // BL-281 review (load): only what the hold can use -- the channel's snapshot keys, the comparisons whose new side is one of its
    // mp4s, the index rows of those mp4s, and the packaging of only the manifests on either side of a stored comparison.
    const keys = await listMediaFingerprintSourceKeys(channelId);
    const shas = [...new Set(keys.map((k) => k.videoSha256))];
    const diffs = await listReviewChangeDiffsForNew(options.formatVersion, shas);
    const compared = new Set(diffs.flatMap((d) => [d.oldSha256, d.newSha256]));
    const newSides = new Set(diffs.map((d) => d.newSha256));
    const [fingerprints, packaging] = await Promise.all([
      getMediaFingerprintRows([...new Set([...shas, ...compared])]),
      listMediaFingerprintSourcePackaging(channelId, keys.filter((k) => compared.has(k.videoSha256)).map((k) => k.manifestSha256)),
    ]);
    const sources = keys.map((k) => ({ ...k, packagingJson: packaging.get(k.manifestSha256) ?? "null" }));
    // BL-281 review: the CURRENT side's thumbnail is hashed now (a cover overwritten after the manifest still counts), cached by stamp.
    const currentThumbnails = new Map<string, string | null>();
    if (options.thumbnailHash) {
      await Promise.all(
        sources
          .filter((s) => newSides.has(s.videoSha256))
          .map(async (s) => {
            const thumb = (JSON.parse(s.packagingJson) as { thumbnailPath?: unknown } | null)?.thumbnailPath;
            if (typeof thumb === "string") currentThumbnails.set(s.manifestSha256, await options.thumbnailHash!(thumb).catch(() => null));
          })
      );
    }
    const observed = ((globalThis as GlobalWithObserved)[OBSERVED_KEY] ??= new Map());
    return reviewChangesInputsOf({ channelId, sources, fingerprints, diffs, observed, currentThumbnails, formatVersion: options.formatVersion, maxAttempts: options.maxAttempts, now: options.now ?? Date.now() });
  } catch {
    return null;
  }
}

export { createPackageReviewsService, packageReviewsOwnerSurface } from "./services";
export type { PackageReviewDraftsStore, PackageReviewsDeps, PackageReviewsService, PackageReviewsOwnerSurface, PackageReviewsStore } from "./services";
export {
  decisionCovers,
  isMediaKeyed,
  latestOwnerDecision,
  ownerReviewProblemOf,
  ownerReviewStateOf,
  reviewGateOf,
  standingDecision,
  triedExceptionsOf,
  triedKeysOf,
  wellFormedDecision,
} from "./model";
export type { MediaKey, OwnerReviewProblem, TriedRuleRow } from "./model";
export * from "./contracts";
export * from "./schemas";
export * from "./timed-comments";
export * from "./issues";
export * from "./review-changes";
export * from "./review-changes-view";
export { reviewChangesInputsOf } from "./review-changes-inputs";
