import { isSettledAt, type FileStamp } from "@/lib/file-fingerprint";
import {
  reviewChangesStateOf,
  reviewGateWithChanges,
  OWNER_REVIEW_CHANGES_CHECKING,
  OWNER_REVIEW_CHANGES_UNCOMMENTED,
  type OwnerReviewState,
  type ReviewChangesInputs,
  type ReviewChangesState,
  type ReviewChangesUnavailableReason,
} from "@/lib/package-reviews";
import { DomainError, type DomainErrorCode } from "@/lib/shared-domain";

// BL-281 stage 3 (docs/roadmap/plans/REVIEW_CHANGES_PLAN.md §5.5, ADR 0078 §6; AC-RC-26..28): the agents' read-only check of a
// package's changes since the owner's last decision on its video -- `factory_review_changes_check`, `agent_review_changes_check`
// (own channel) and `producer_review_changes_check`, and the `review_changes` target of the `*_wait` tools. One core for all of them,
// over package-reviews' own rule (`reviewChangesStateOf`, the coverage rule) and what this computer recorded (the stored comparison of
// the two mp4s, cached by their SHA-256 pair; coverage is recomputed on every call, it is cheap). A `changes` draft is tested in place
// of the manifest's `reviewChanges` for THIS answer only: `held` is always the gate's answer from the manifest as it is on disk
// (AC-RC-26). Nothing here decides, writes, toggles or extracts: a comparison not stored yet is `checking` (the background job does
// it; the check only wakes the job). The current mp4 must be the bytes the manifest states (its SHA-256): a file that differs answers
// `unavailable` / `file_differs_from_manifest` -- never an answer about other bytes (plan §5.5 amended in stage 3: rewrite the
// manifest's `sha256`, then check).

/** At most this many draft entries (the manifest's own limit, plan §4). */
export const REVIEW_CHANGES_DRAFT_MAX = 200;

/** A release package of the channel as the check needs it (from the publishing scan). */
export type CheckPackage = {
  video: string;
  manifestSha256: string | null;
  /** As the manifest states them. */
  videoSha256: string | null;
  sizeBytes: number | null;
  uploaded: boolean;
  /** The mp4 relative to the workspace (resolved only for the package checked), or null. */
  videoRelativePath: string | null;
  /** The manifest's raw `reviewChanges`. */
  reviewChanges?: unknown;
};

export type ReviewChangesCheckDeps = {
  channelConnected(channelId: string): Promise<boolean>;
  packages(channelId: string): Promise<CheckPackage[] | "no_workspace" | "workspace_unavailable">;
  resolve(channelId: string, relativePath: string): Promise<string | null>;
  reviewState(channelId: string): Promise<OwnerReviewState>;
  inputs(channelId: string, state: OwnerReviewState): Promise<ReviewChangesInputs | null>;
  statStamp(absolutePath: string): Promise<FileStamp>;
  hashFile(absolutePath: string): Promise<string>;
  now(): number;
  /** The comparison is not stored yet: the background job should run soon (never throws). */
  wake(channelId: string): void;
};

export type ReviewChangesCheckInput = { channelId: string; video: string; changes?: unknown[] };

export type ReviewChangesCheckState = "not_required" | "uploaded" | "first_review" | "same_media" | "no_baseline" | "checking" | "ready" | "unavailable";
export type ReviewChangesCheckReason = Exclude<ReviewChangesUnavailableReason, "no_baseline"> | "file_differs_from_manifest" | "video_missing";

export type ReviewChangesCheckResult = {
  channelId: string;
  video: string;
  manifestSha256: string | null;
  state: ReviewChangesCheckState;
  reason?: ReviewChangesCheckReason;
  /** While checking: the id for the `*_wait` tools' target `review_changes` (with channelId), and when the hold gives up (ISO). */
  jobId?: string;
  wait?: { target: "review_changes"; id: string; channelId: string };
  checkingUntil?: string;
  baseline: { videoSha256: string; decision: "approved" | "returned"; decidedAt: string } | null;
  current: { videoSha256: string | null; sizeBytes: number | null; fileSha256?: string };
  /** Which list the coverage below was computed from: the call's `changes`, or the manifest's `reviewChanges`. */
  changesSource: "draft" | "manifest";
  segments: Array<{ id: string; fromSeconds: number; toSeconds: number; kinds: string[]; removedSeconds?: number; insertedSeconds?: number; covered: boolean; coveredBy: number[]; missingKinds: string[] }>;
  packaging: Array<{ field: string; covered: boolean; coveredBy: number[] }>;
  entries: Array<{ index: number; valid: boolean; problems: string[]; kind: "timed" | "packaging" | null; tight: boolean | null; segments: string[]; nothingDetected: boolean }>;
  listProblem: "not_array" | null;
  uncovered: number;
  uncoveredSegments: number;
  uncoveredPackaging: number;
  /** The gate's hold from the manifest on disk (the draft never changes it): uncommented, checking, or null (not held). */
  held: typeof OWNER_REVIEW_CHANGES_UNCOMMENTED | typeof OWNER_REVIEW_CHANGES_CHECKING | null;
};

const refuse = (code: DomainErrorCode, message: string, details?: Record<string, unknown>) => new DomainError({ code, message, ...(details ? { details } : {}) });

function validate(input: unknown): ReviewChangesCheckInput {
  const fields = (typeof input === "object" && input !== null && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  if (typeof fields.channelId !== "string" || fields.channelId.trim() === "") throw refuse("validation_failed", "channelId is required.", { field: "channelId" });
  if (typeof fields.video !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(fields.video)) throw refuse("validation_failed", "video must be the video code (e.g. V31).", { field: "video" });
  if (fields.changes !== undefined && (!Array.isArray(fields.changes) || fields.changes.length > REVIEW_CHANGES_DRAFT_MAX)) {
    throw refuse("validation_failed", `changes must be a list of at most ${REVIEW_CHANGES_DRAFT_MAX} entries in the manifest's reviewChanges shape.`, { field: "changes" });
  }
  return { channelId: fields.channelId, video: fields.video, ...(fields.changes !== undefined ? { changes: fields.changes as unknown[] } : {}) };
}

export function createReviewChangesCheck(deps: ReviewChangesCheckDeps) {
  return {
    async check(raw: unknown): Promise<ReviewChangesCheckResult> {
      const input = validate(raw);
      const { channelId } = input;
      if (!(await deps.channelConnected(channelId))) throw refuse("CHANNEL_NOT_ACTIVE", "This channel is not connected on this computer.", { channelId });
      const listed = await deps.packages(channelId);
      if (listed === "no_workspace") throw refuse("package_no_workspace", "This channel has no workspace folder on this computer.", { channelId });
      if (listed === "workspace_unavailable") throw refuse("package_workspace_unavailable", "The channel's workspace cannot be used now.", { channelId });
      const state = await deps.reviewState(channelId);
      // The code asked, or the S code a V code was recoded to (BL-263 alias).
      const alias = state.aliases.get(input.video);
      const named = listed.filter((p) => p.video === input.video || (alias !== undefined && p.video === alias));
      if (named.length === 0) throw refuse("review_changes_video_not_found", `${input.video}: no release package of this channel names this video on this computer.`, { channelId, video: input.video });
      const waiting = named.filter((p) => !p.uploaded);
      if (waiting.length > 1) throw refuse("validation_failed", `${input.video}: more than one release package not uploaded yet names this video.`, { channelId, video: input.video });
      const pkg = waiting[0] ?? named[0];
      const changesSource = input.changes !== undefined ? "draft" : "manifest";
      const base: ReviewChangesCheckResult = {
        channelId,
        video: pkg.video,
        manifestSha256: pkg.manifestSha256,
        state: "not_required",
        baseline: null,
        current: { videoSha256: pkg.videoSha256, sizeBytes: pkg.sizeBytes },
        changesSource,
        segments: [],
        packaging: [],
        entries: [],
        listProblem: null,
        uncovered: 0,
        uncoveredSegments: 0,
        uncoveredPackaging: 0,
        held: null,
      };
      if (waiting.length === 0) return { ...base, state: "uploaded" };
      if (!state.required) return base;

      const inputs = await deps.inputs(channelId, state);
      const key = { manifestSha256: pkg.manifestSha256, video: pkg.video, videoSha256: pkg.videoSha256, videoSizeBytes: pkg.sizeBytes };
      // AC-RC-26: the gate's answer reads the manifest's own list; the draft only changes this call's coverage.
      const gate = reviewGateWithChanges(state, inputs).problemOf({ ...key, reviewChanges: pkg.reviewChanges });
      const held = gate?.code === OWNER_REVIEW_CHANGES_UNCOMMENTED || gate?.code === OWNER_REVIEW_CHANGES_CHECKING ? gate.code : null;
      const computed = reviewChangesStateOf(state, { ...key, reviewChanges: changesSource === "draft" ? input.changes : pkg.reviewChanges }, inputs);
      const withHeld = { ...base, held };
      const baselineOf = (s: ReviewChangesState) => ("baseline" in s && s.baseline ? { videoSha256: s.baseline.videoSha256, decision: s.baseline.decision, decidedAt: s.baseline.decidedAt } : null);

      if (computed.state === "not_required" || computed.state === "first_review") return { ...withHeld, state: computed.state };
      if (computed.state === "unavailable" && computed.reason === "no_baseline") return { ...withHeld, state: "no_baseline", baseline: baselineOf(computed) };

      // The answer is about the manifest's mp4: only when the file in the package folder is those bytes. `same_media` too -- a factory
      // that overwrote the mp4 in place without rewriting the manifest must not hear "nothing changed".
      const baseline = baselineOf(computed);
      const fileProblem = await currentFileProblem(pkg, channelId);
      if (fileProblem.kind === "differs") return { ...withHeld, state: "unavailable", reason: "file_differs_from_manifest", baseline, current: { ...base.current, ...(fileProblem.fileSha256 ? { fileSha256: fileProblem.fileSha256 } : {}) } };
      if (fileProblem.kind === "missing") return { ...withHeld, state: "unavailable", reason: "video_missing", baseline };
      if (computed.state === "same_media") {
        if (fileProblem.kind === "settling") return { ...withHeld, state: "checking", jobId: pkg.video, wait: { target: "review_changes", id: pkg.video, channelId } };
        return { ...withHeld, state: "same_media" };
      }
      if (fileProblem.kind === "settling" || computed.state === "checking") {
        safeWake(channelId);
        return {
          ...withHeld,
          state: "checking",
          jobId: pkg.video,
          wait: { target: "review_changes", id: pkg.video, channelId },
          ...(computed.state === "checking" ? { checkingUntil: new Date(computed.untilMs).toISOString() } : {}),
          baseline,
        };
      }
      if (computed.state === "unavailable") return { ...withHeld, state: "unavailable", reason: computed.reason as ReviewChangesCheckReason, baseline };

      const c = computed.coverage;
      const id = (index: number) => `s${index + 1}`;
      return {
        ...withHeld,
        state: "ready",
        baseline,
        segments: c.segments.map((s) => ({
          id: id(s.index),
          fromSeconds: s.fromSeconds,
          toSeconds: s.toSeconds,
          kinds: [...s.kinds],
          ...(s.removedSeconds !== undefined ? { removedSeconds: s.removedSeconds } : {}),
          ...(s.insertedSeconds !== undefined ? { insertedSeconds: s.insertedSeconds } : {}),
          covered: s.covered,
          coveredBy: s.coveredBy,
          missingKinds: [...s.missingKinds],
        })),
        packaging: c.packaging.map((p) => ({ field: p.field, covered: p.covered, coveredBy: p.coveredBy })),
        entries: c.entries.map((e) => ({ index: e.index, valid: e.valid, problems: [...e.problems], kind: e.kind, tight: e.tight, segments: e.segments.map(id), nothingDetected: e.nothingDetected })),
        listProblem: c.listProblem,
        uncovered: c.uncovered,
        uncoveredSegments: c.segments.filter((s) => !s.covered).length,
        uncoveredPackaging: c.packaging.filter((p) => !p.covered).length,
      };
    },
  };

  function safeWake(channelId: string): void {
    try {
      deps.wake(channelId);
    } catch {
      // only delays the comparison
    }
  }

  /** The package folder's mp4 against the manifest's `sizeBytes` and `sha256` (hashed only when the size matches and it is settled). */
  async function currentFileProblem(pkg: CheckPackage, channelId: string): Promise<{ kind: "none" | "missing" | "settling" } | { kind: "differs"; fileSha256: string | null }> {
    if (pkg.videoSha256 === null) return { kind: "none" }; // reviewChangesStateOf already answered no_video_sha256
    const absolute = pkg.videoRelativePath ? await deps.resolve(channelId, pkg.videoRelativePath).catch(() => null) : null;
    if (!absolute) return { kind: "missing" };
    let stamp: FileStamp;
    try {
      stamp = await deps.statStamp(absolute);
    } catch {
      return { kind: "missing" };
    }
    if (pkg.sizeBytes !== null && stamp.size !== pkg.sizeBytes) return { kind: "differs", fileSha256: null };
    if (!isSettledAt(stamp, deps.now())) return { kind: "settling" };
    let hash: string;
    try {
      hash = await deps.hashFile(absolute);
    } catch {
      return { kind: "missing" };
    }
    return hash.toLowerCase() === pkg.videoSha256.toLowerCase() ? { kind: "none" } : { kind: "differs", fileSha256: hash };
  }
}

export type ReviewChangesCheck = ReturnType<typeof createReviewChangesCheck>;
