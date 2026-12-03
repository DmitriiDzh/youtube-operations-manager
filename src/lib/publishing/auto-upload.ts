// BL-209 (FO-REQ-0036; docs/roadmap/plans/AUTO_PRIVATE_UPLOAD_PLAN.md; ADR 0046, amending ADR 0037 §1/§3): the automatic private
// upload of ready release packages. While the owner's switch is on, a background tick scans every connected channel's packages and
// queues each one that is ready and whose video file is exactly the one its manifest names (size, then SHA-256) -- private, never
// with a date. The rows go to the same upload runner as an approval (identity check, Live writes before every write, never twice).
// The checks at queue time are the approval's own (`upload-approval.ts` `queueAutomatic`). One try per manifest version: a manifest
// hash once auto-queued is never queued again by itself, whatever became of its upload. Switched off: nothing is read or hashed.

import { cachedForFile, type FileStamp } from "@/lib/file-fingerprint";
import { isDomainError } from "@/lib/shared-domain";
import type { PackageScanResult, ScannedPackage } from "./package-scan";
import { approvalNamesUpload, type SlotDecision } from "./slot-decision";
import { isTriedPackage, mediaKeyOf, type TriedPackages } from "./owner-review-gate";
import { AUTO_UPLOAD_WAIT_CODES } from "./upload-approval";
import { looksLikeDraftChannelId } from "@/lib/channel-identity";

/**
 * A package's video file as the workspace rule resolved it, with its stamp. BL-277: `ctimeMs`, `ino` and `dev` belong to the hash
 * cache's key (`file-fingerprint`); the production wiring always gives them, a test port may leave them out.
 */
export type VideoFileInfo = { path: string; bytes: number; mtimeMs: number; ctimeMs?: number; ino?: number; dev?: number };

/** `userId` null: the channel has no connected account on this computer (it is skipped, with the reason recorded). */
export type AutoUploadChannel = { channelId: string; userId: string | null };

/**
 * Why a ready, matching package (or a whole channel) is not queued now. Package reasons are the approval's refusal codes
 * (`upload_daily_limit`, `quota_insufficient`, `quota_unknown`, `publishing_settings_changed`, `upload_tags_too_long`, ...);
 * channel reasons are `no_connected_account`, `no_workspace` and `workspace_unavailable`.
 */
export type AutoUploadWaiting =
  | { kind: "package"; channelId: string; video: string; manifestSha256: string; reason: string }
  | { kind: "channel"; channelId: string; reason: string };

export type AutoUploadDeps = {
  /** The owner's switch (device-local, default off). Read at the start of a tick and again right before each queue. */
  enabled(): Promise<boolean>;
  /** The channels connected on this computer, each with the Google user the runner uploads as (`channels.connected_user_id`). */
  channels(): Promise<AutoUploadChannel[]>;
  scan(channelId: string): Promise<PackageScanResult>;
  /** The videos held by an upload row on this computer, and those another computer reports (the approval's own reads). */
  liveVideos(channelId: string): Promise<Set<string>>;
  peerUploads(channelId: string): Promise<Map<string, { host: string | null; uploaded: boolean }>>;
  /**
   * What already had an upload row here -- automatic or manual, any status (review M1). BL-265 (ADR 0072 §6): by media key for rows
   * that froze the mp4's sha256, by manifest hash for older rows; the owner-review exception already applied (package-reviews' rule).
   */
  triedHashes(channelId: string): Promise<TriedPackages>;
  /** The package's video file by the workspace rule, with its size and modification time; null when it is not there. */
  videoFile(channelId: string, relativePath: string): Promise<VideoFileInfo | null>;
  /** The SHA-256 (lower-case hex) of a whole file. Costly on a multi-GB video: called only after the size matched, once per key. */
  hashFile(absolutePath: string): Promise<string>;
  /**
   * BL-277 (review): the file's stamp read again after hashing; a hash is kept only when it is the stamp `videoFile` gave (null:
   * unreadable, not kept). Absent: the stamp before the hash alone decides.
   */
  statFile?(absolutePath: string): Promise<FileStamp | null>;
  /** The approval's `queueAutomatic`. */
  queue(input: {
    channelId: string;
    userId: string;
    manifestPath: string;
    manifestSha256: string;
    scanned: Extract<PackageScanResult, { status: "ok" }>;
    switchOn: boolean;
    /** BL-225 stage 3: the approved plan slot's time (UTC), or null/absent for no date. */
    slotPublishAt?: string | null;
  }): Promise<{ id: string; video: string; publishAt?: string | null }>;
  /**
   * BL-225 stage 3 (ADR 0051 §5, §7; owner msg 3537): the weekly plan's decision on each slot of the channel, by slot id (the
   * composition layer reads the publishing-plans module). Absent (the plan module off): every package uploads as before.
   */
  slotDecisions?(channelId: string): Promise<Map<string, SlotDecision>>;
  /** The clock for the slot margin (absent: the system clock). */
  now?(): Date;
  /** A video whose SHA-256 differs from its manifest's, logged once per manifest hash. */
  logMismatch(args: { channelId: string; video: string; manifestSha256: string; expected: string; actual: string }): Promise<void>;
  /**
   * A reason that appeared or changed (once per (manifest hash, reason) or (channel, reason) change, never every tick): the audit
   * event `publishing.upload_auto_waiting`.
   */
  logWaiting(entry: AutoUploadWaiting): Promise<void>;
  /** The reasons standing after a tick, for the Settings card; called only when they changed. */
  saveWaiting(entries: AutoUploadWaiting[]): Promise<void>;
  /** Kept between ticks (in memory): the reasons standing, by key, so only a change is logged. */
  waiting: Map<string, AutoUploadWaiting>;
  /** Kept between ticks (in memory): (manifest hash, file stamp) -> the video's SHA-256 (`file-fingerprint` keys); and the hashes logged. */
  hashCache: Map<string, string>;
  loggedMismatches: Set<string>;
  warn?(message: string): void;
};

export type AutoUploadTickResult = {
  /** Whether the switch was on at the start of the tick. */
  enabled: boolean;
  queued: Array<{ channelId: string; video: string; uploadId: string; manifestSha256: string }>;
  /** Set when the tick stopped early on a full bucket / quota (waits for a later tick). */
  waiting: string | null;
  /** Every reason standing after this tick (packages and channels). */
  reasons: AutoUploadWaiting[];
};

export type { SlotDecision, SlotPackageFingerprint } from "./slot-decision";

/** A publish time must be more than this ahead to be queued with the upload (the approval's own margin). */
const SLOT_MARGIN_MS = 15 * 60_000;

const waitingKey = (entry: AutoUploadWaiting) => (entry.kind === "package" ? `package|${entry.channelId}|${entry.manifestSha256}` : `channel|${entry.channelId}`);

/** What a package must be before its video is even looked at: ready by the scan's checks, with a manifest hash and a video hash. */
export function isQueueCandidate(p: ScannedPackage): p is ScannedPackage & { pkg: NonNullable<ScannedPackage["pkg"]>; manifestSha256: string } {
  return p.state === "ready" && p.pkg !== null && p.thumbnailPath !== null && p.manifestSha256 !== null && p.youtube === null;
}
const candidate = isQueueCandidate;

/** What the per-package check reads, given by its caller (the automatic tick, or the Producer's add -- BL-239). */
export type PackageCheckContext = {
  /** Videos held by an upload row here, and those a peer reports. */
  live: Set<string>;
  peers: Map<string, { host: string | null; uploaded: boolean }>;
  /** What may not be queued again (the caller's own "tried" rule): manifest versions and, BL-265, media keys. */
  tried: TriedPackages;
  /** The plan's decision on each slot of the channel; null: the plan module is off (no slot is vetoed, none gives a date). */
  slots: Map<string, SlotDecision> | null;
  videoFile(relativePath: string): Promise<VideoFileInfo | null>;
  /** The video's SHA-256 (lower-case hex); may throw. Called only once the size matched. */
  videoHash(manifestSha256: string, file: VideoFileInfo): Promise<string>;
  now(): Date;
};

export type PackageCheck =
  | { ok: true; video: string; manifestSha256: string; videoSha256: string; slotPublishAt: string | null }
  | { ok: false; reason: "not_ready" | "slot_vetoed" | "no_sha256" | "held" | "tried" | "size_mismatch" | "hash_failed"; video: string | null }
  | { ok: false; reason: "hash_mismatch"; video: string; expected: string; actual: string };

/**
 * BL-239 (UPLOAD_QUEUE_CONTROL_PLAN.md §4; AGENTS.md §D): the one per-package check before a package is queued without a screen --
 * by the owner's automatic-upload switch, or by the Producer under it. In this order: ready; a vetoed plan slot; a top-level
 * `sha256` in the manifest; not held here or by a peer; not tried (the caller's rule); the video's size (free), and only then its
 * SHA-256. On success, the date: an APPROVED slot's time more than 15 minutes ahead, else none (ADR 0051 §7).
 */
export async function checkPackageForQueue(p: ScannedPackage, ctx: PackageCheckContext): Promise<PackageCheck> {
  if (!isQueueCandidate(p)) return { ok: false, reason: "not_ready", video: p.pkg?.video ?? null };
  const video = p.pkg.video;
  const slot = p.pkg.slotId && ctx.slots ? (ctx.slots.get(p.pkg.slotId) ?? { kind: "pending" as const }) : null;
  if (slot?.kind === "vetoed") return { ok: false, reason: "slot_vetoed", video };
  const expected = p.pkg.sha256 ?? null;
  if (!expected) return { ok: false, reason: "no_sha256", video };
  if (ctx.live.has(video) || ctx.peers.has(video)) return { ok: false, reason: "held", video };
  if (isTriedPackage(ctx.tried, { manifestSha256: p.manifestSha256, video, videoSha256: expected, sizeBytes: p.pkg.sizeBytes })) return { ok: false, reason: "tried", video };
  const file = await ctx.videoFile(`${p.folder}/${p.pkg.files.video}`);
  if (!file || file.bytes !== p.pkg.sizeBytes) return { ok: false, reason: "size_mismatch", video }; // a different size is never hashed
  let actual: string;
  try {
    actual = await ctx.videoHash(p.manifestSha256, file);
  } catch {
    return { ok: false, reason: "hash_failed", video };
  }
  if (actual !== expected) return { ok: false, reason: "hash_mismatch", video, expected, actual };
  // BL-242: an approval of another manifest (the package changed since the owner saw it) gives no date.
  const slotPublishAt =
    slot?.kind === "approved" && approvalNamesUpload(slot, { manifestSha256: p.manifestSha256, videoId: null, media: { video, videoSha256: expected, sizeBytes: p.pkg.sizeBytes } }) && Date.parse(slot.publishAt) > ctx.now().getTime() + SLOT_MARGIN_MS ? slot.publishAt : null;
  return { ok: true, video, manifestSha256: p.manifestSha256, videoSha256: expected, slotPublishAt };
}

export function createAutoPrivateUpload(deps: AutoUploadDeps) {
  const warn = deps.warn ?? (() => undefined);

  /**
   * The video's SHA-256 at most once per (manifest hash, file stamp): a finished video does not change. BL-277: by the shared
   * `file-fingerprint` rule -- a video changed within the last 2 s (whole-second mtimes on HFS+) or replaced by a rename is hashed again.
   */
  async function videoHash(manifestSha256: string, file: VideoFileInfo): Promise<string> {
    return cachedForFile({
      store: deps.hashCache,
      scope: manifestSha256,
      stamp: { size: file.bytes, mtimeMs: file.mtimeMs, ctimeMs: file.ctimeMs, ino: file.ino, dev: file.dev },
      now: () => (deps.now?.() ?? new Date()).getTime(),
      compute: async () => (await deps.hashFile(file.path)).toLowerCase(),
      ...(deps.statFile ? { restat: () => deps.statFile!(file.path) } : {}),
    });
  }

  /**
   * The tick's reasons replace the standing ones: a new or changed reason is logged once; a reason gone (queued, ready again, the
   * channel connected) is dropped, so it is logged again if it comes back. When the tick stopped early, the reasons of what it did
   * not reach this time stay as they were.
   */
  let savedSinceStart = false;

  async function settle(found: Map<string, AutoUploadWaiting>, visited: Set<string>, stoppedEarly: boolean): Promise<AutoUploadWaiting[]> {
    const next = new Map(found);
    if (stoppedEarly) for (const [key, entry] of deps.waiting) if (!visited.has(key) && !next.has(key)) next.set(key, entry);
    for (const [key, entry] of next) {
      const before = deps.waiting.get(key);
      if (before && before.reason === entry.reason) continue;
      warn(entry.kind === "package" ? `${entry.video}: waiting (${entry.reason})` : `channel ${entry.channelId} skipped (${entry.reason})`);
      await deps.logWaiting(entry).catch(() => undefined);
    }
    // Review L1: the first save after a start always runs, so a list stored before a restart never lingers on the card.
    const changed = !savedSinceStart || next.size !== deps.waiting.size || [...next].some(([key, entry]) => deps.waiting.get(key)?.reason !== entry.reason);
    deps.waiting.clear();
    for (const [key, entry] of next) deps.waiting.set(key, entry);
    const list = [...next.values()];
    if (changed) {
      await deps.saveWaiting(list).catch(() => undefined);
      savedSinceStart = true;
    }
    return list;
  }

  /** Off (at the start of a tick or midway): nothing waits any more; the stored list is cleared (once after a start, then on change). */
  async function clearWaiting(): Promise<void> {
    if (deps.waiting.size === 0 && savedSinceStart) return;
    deps.waiting.clear();
    await deps.saveWaiting([]).catch(() => undefined);
    savedSinceStart = true;
  }

  return {
    async tick(): Promise<AutoUploadTickResult> {
      const result: AutoUploadTickResult = { enabled: false, queued: [], waiting: null, reasons: [] };
      if (!(await deps.enabled())) {
        // Off: nothing waits any more (the card shows no reason); nothing else is read.
        await clearWaiting();
        return result;
      }
      result.enabled = true;
      const found = new Map<string, AutoUploadWaiting>();
      const visited = new Set<string>();
      const note = (entry: AutoUploadWaiting) => found.set(waitingKey(entry), entry);
      let stoppedEarly = false;
      channels: for (const channel of await deps.channels()) {
        // BL-287 stage 4 (ADR 0079 §3.2, AC-DC-15): a draft channel is never scanned or queued -- it has no YouTube channel. Drafts are
        // never in `channels`, so the list has none; this keeps the tick closed even if one ever reached it.
        if (looksLikeDraftChannelId(channel.channelId)) continue;
        visited.add(`channel|${channel.channelId}`);
        // Review L4: one channel's failure (an unreadable workspace, a database error) never stops the other channels; it is a
        // waiting reason of that channel, recorded once per change.
        try {
          if (channel.userId === null) {
            note({ kind: "channel", channelId: channel.channelId, reason: "no_connected_account" });
            continue;
          }
          const scanned = await deps.scan(channel.channelId);
          if (scanned.status !== "ok") {
            note({ kind: "channel", channelId: channel.channelId, reason: scanned.status });
            continue;
          }
          const live = await deps.liveVideos(channel.channelId);
          const peers = await deps.peerUploads(channel.channelId);
          const tried = await deps.triedHashes(channel.channelId);
          const slots = deps.slotDecisions ? await deps.slotDecisions(channel.channelId) : null;
          for (const p of scanned.packages) {
            if (!candidate(p)) continue;
            visited.add(`package|${channel.channelId}|${p.manifestSha256}`);
            // BL-239: the one per-package check, shared with the Producer's add (BL-225 stage 3: a vetoed slot first of all).
            const check = await checkPackageForQueue(p, { live, peers, tried, slots, videoFile: (relativePath) => deps.videoFile(channel.channelId, relativePath), videoHash, now: () => deps.now?.() ?? new Date() });
            if (!check.ok) {
              if (check.reason === "slot_vetoed" || check.reason === "hash_failed") {
                note({ kind: "package", channelId: channel.channelId, video: p.pkg.video, manifestSha256: p.manifestSha256, reason: check.reason });
              } else if (check.reason === "hash_mismatch" && !deps.loggedMismatches.has(p.manifestSha256)) {
                deps.loggedMismatches.add(p.manifestSha256);
                await deps.logMismatch({ channelId: channel.channelId, video: p.pkg.video, manifestSha256: p.manifestSha256, expected: check.expected, actual: check.actual }).catch(() => undefined);
              }
              // no `sha256` (the owner's approval only), held, tried once already (a cancelled or failed one stays the owner's), or
              // a different size: skipped quietly, as before.
              continue;
            }
            // Hashing a large file takes a while: the owner may have switched it off meanwhile.
            const switchOn = await deps.enabled();
            if (!switchOn) {
              // Review L3: switched off midway -- the reasons are cleared like a tick that starts off.
              await clearWaiting();
              result.reasons = [];
              return result;
            }
            try {
              // BL-225 stage 3 (ADR 0051 §7): an approved slot still far enough ahead gives the upload its date (written last, after the
              // read-back); otherwise private without a date, as before -- the plan sets the date later when the slot is approved.
              const slotPublishAt = check.slotPublishAt;
              const queued = await deps.queue({ channelId: channel.channelId, userId: channel.userId, manifestPath: p.manifestPath, manifestSha256: p.manifestSha256, scanned, switchOn, slotPublishAt });
              tried.manifests.add(p.manifestSha256);
              tried.media.add(mediaKeyOf(p.pkg.video, check.videoSha256, p.pkg.sizeBytes));
              result.queued.push({ channelId: channel.channelId, video: queued.video, uploadId: queued.id, manifestSha256: p.manifestSha256 });
            } catch (error) {
              const code = isDomainError(error) ? error.code : "refused";
              note({ kind: "package", channelId: channel.channelId, video: p.pkg.video, manifestSha256: p.manifestSha256, reason: code });
              if (code === "publishing_settings_changed") break; // this channel's settings wait for Merge; the next channel may go on
              if (code === "publishing_settings_not_saved") break; // BL-279: this channel waits for the owner's first save; the next may go on
              if (AUTO_UPLOAD_WAIT_CODES.has(code)) {
                // The bucket and the pool are the project's: nothing else fits this tick either. Never dropped -- tried again later.
                result.waiting = code;
                stoppedEarly = true;
                break channels;
              }
              // Refused for this package alone (queued meanwhile, changed, not ready any more, tags too long): the next tick sees it again.
            }
          }
        } catch (error) {
          note({ kind: "channel", channelId: channel.channelId, reason: "channel_failed" });
          void error;
        }
      }
      result.reasons = await settle(found, visited, stoppedEarly);
      return result;
    },
  };
}

export type AutoPrivateUpload = ReturnType<typeof createAutoPrivateUpload>;
