// BL-225 stage 3 (WEEKLY_PUBLISHING_PLAN.md stage 3; ADR 0051 §5, §7, §10; FO-REQ-0040 item 5; owner msg 3537): the weekly plan's
// word on a video this computer already uploaded for a slot. A veto removes its date (the video stays private); an approval -- of a
// slot whose package uploaded before it was approved, or a re-approval with a new time -- sets the slot's time. Only on a finished
// upload whose checks passed (translations, thumbnail, playlist, read-back): a withheld date stays withheld. A slot that is not
// approved now (pending) is left as it is: only a veto stops a release. Each change goes through video-details' own write path
// (identity, backup, Live writes right before the write, read-back) and is read back again here before it is recorded.

import type { StoredPublishingUpload } from "@/lib/db";
import { approvalNamesUpload, mediaOfPackageJson, type SlotDecision } from "./slot-decision";
import { captionsPassed, type UploadSteps } from "./upload-runner";
import { looksLikeDraftChannelId } from "@/lib/channel-identity";

/** video-details' rule: a date within 15 minutes is neither written nor removed (the video could publish meanwhile). */
const MARGIN_MS = 15 * 60_000;
/** A refused or mismatched change is tried again after this long. */
export const RETRY_AFTER_MS = 60 * 60_000;

export type PlanScheduleDeps = {
  /** This computer's finished uploads that name a plan slot and have a video. */
  rows(): Promise<StoredPublishingUpload[]>;
  slotDecisions(channelId: string): Promise<Map<string, SlotDecision>>;
  /**
   * BL-243 (ADR 0063 §4): the channel's videos the sync found removed on YouTube. Only DATING consults it: a removed video is never
   * given a date, and when this read fails no video of the channel is dated that pass (fail closed). Removing a date (a veto) never
   * waits on it -- that goes to YouTube's own answer (`read`); a "no such video" answer ends the change only when this list (a
   * completed owner removed-check) names the video too. Absent: none known.
   */
  removedVideoIds?(channelId: string): Promise<ReadonlySet<string>>;
  /**
   * The video's privacy and date as YouTube has them now (read gateway, with the row's account). BL-243: `missing` -- YouTube
   * answered "no such video". Not proof on its own (another account, a partial answer): it ends a change only with the removed mark.
   */
  read(row: StoredPublishingUpload): Promise<{ privacyStatus: string | null; publishAt: string | null; missing?: boolean }>;
  /** video-details' write: private, with this date or (null) none; the AI flag sent again (YouTube does not return it). */
  write(row: StoredPublishingUpload, publishAt: string | null): Promise<void>;
  /** Stores the row's new date and steps (only while the row is still `done`). */
  update(row: StoredPublishingUpload, set: { publishAt: string | null; stepsJson: string }): Promise<boolean>;
  audit(row: StoredPublishingUpload, detail: Record<string, unknown>): Promise<void>;
  clock: { now(): Date };
  /** Review #4: the switches, read at the start of every pass -- off, the pass makes no YouTube call. */
  liveWritesEnabled(): Promise<boolean>;
  dataReadsEnabled(): Promise<boolean>;
  /** The next YouTube quota day (midnight Pacific): after a quota refusal nothing is read before it. */
  nextQuotaReset(now: Date): Date;
};

const stepsOf = (row: Pick<StoredPublishingUpload, "stepsJson">): UploadSteps => {
  try {
    return JSON.parse(row.stepsJson) as UploadSteps;
  } catch {
    return {};
  }
};

export const sameInstant = (a: string | null, b: string | null) => (a === null || b === null ? a === b : Date.parse(a) === Date.parse(b));

/** The upload's own checks passed, so the plan may give the video a date (the runner's rule for the date step). */
export function checksPassed(steps: UploadSteps): boolean {
  const translations = steps.localizations === undefined || steps.localizations === "none" || steps.localizations === "verified";
  // BL-269 (ADR 0074 §7): the captions step too -- a refused / failed / mismatched captions step keeps the video undated.
  return translations && captionsPassed(steps) && steps.thumbnail === "set" && steps.playlist !== "failed" && steps.verify?.result === "verified";
}

/**
 * BL-242 (ADR 0062 §3-§4): the plan's decision on a finished upload. A slot whose approval names the row's video id takes it,
 * whatever slot the row was made for (a slot took the uploaded video by its package); two such approved slots: nothing (pending).
 * With no approval naming it, a veto standing on an approval of that video id removes its date. Otherwise the row's own slot
 * decides -- an approval naming a package (`packaged` stage) only when it names this upload: its video id, or (none named) its
 * manifest. Pure.
 */
export function decisionForRow(row: Pick<StoredPublishingUpload, "slotId" | "videoId" | "manifestSha256"> & { packageJson?: string }, decisions: ReadonlyMap<string, SlotDecision>): SlotDecision | undefined {
  if (row.videoId) {
    const naming = [...decisions.values()].filter((d) => d.kind !== "pending" && d.package?.videoId === row.videoId);
    const approved = naming.filter((d) => d.kind === "approved");
    if (approved.length > 1) return { kind: "pending" };
    if (approved.length === 1) return approved[0];
    if (naming.length > 0) return { kind: "vetoed" };
  }
  const own = row.slotId ? decisions.get(row.slotId) : undefined;
  if (own?.kind === "approved" && !approvalNamesUpload(own, { manifestSha256: row.manifestSha256, videoId: row.videoId, media: row.packageJson ? mediaOfPackageJson(row.packageJson) : null })) return { kind: "pending" };
  return own;
}

/**
 * BL-243: video-details' definite "no such video" for this video -- videos.list returned no item for the id (`reason: "no_item"`).
 * An item without snippet/status (`partial`) or a mapped unknown error is not one: refused and retried.
 */
export function isVideoNotFound(error: unknown, videoId: string): boolean {
  const e = error as { code?: unknown; details?: { videoId?: unknown; reason?: unknown } } | null;
  return e?.code === "not_found" && e.details?.videoId === videoId && e.details?.reason === "no_item";
}

/** What the plan wants for the row's video now: a date, no date, or nothing (leave it). Pure. */
export function desiredDate(row: Pick<StoredPublishingUpload, "publishAt" | "stepsJson">, decision: SlotDecision | undefined, nowMs: number): { publishAt: string | null } | null {
  if (!decision || decision.kind === "pending") return null;
  const current = row.publishAt;
  // A date already within the margin (or past) is the release itself: nothing is changed any more.
  if (current !== null && Date.parse(current) <= nowMs + MARGIN_MS) return null;
  let want: { publishAt: string | null } | null;
  if (decision.kind === "vetoed") want = current === null ? null : { publishAt: null };
  // BL-267 review #1 (ADR 0073 §3/§4, plan §4 "the switch-over moves no date"): the template only ever gives a FIRST date -- a video
  // that already carries this computer's date keeps it; moving a date is the explicit path (a move) or the owner's own date.
  else if (decision.source === "template" && current !== null) want = null;
  else if (Date.parse(decision.publishAt) <= nowMs + MARGIN_MS || !checksPassed(stepsOf(row))) want = null;
  else want = sameInstant(current, decision.publishAt) ? null : { publishAt: new Date(decision.publishAt).toISOString() };
  // The same change that was refused or read back differently is tried again only an hour later (the slot shows it meanwhile):
  // never a write every pass.
  const last = stepsOf(row).planSync;
  if (want && last && last.result !== "verified" && sameInstant(last.publishAt, want.publishAt) && nowMs - Date.parse(last.at) < RETRY_AFTER_MS) return null;
  return want;
}

/** Errors after which the pass stops and tries again later (nothing recorded): the switches, the quota, an answer not given. */
const RETRY_LATER = new Set(["live_writes_disabled", "data_api_reads_disabled"]);
function errorCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : null;
}

export function createPlanSchedule(deps: PlanScheduleDeps) {
  /** Review #4: no YouTube call before this (a quota refusal waits for the quota day). */
  let quotaPausedUntil = 0;
  /**
   * One change, read before and after: refused when the video is not private or its date is within the margin. BL-267 (ADR 0073 §4,
   * plan §3.5): `automatic` (the pass) changes a date only when YouTube's current date is the row's own (`row.publishAt`, the date
   * this computer wrote and read back) or there is none; any other date is foreign and left alone (`foreign_date`). `explicit` (a
   * move by the owner or the Producer, §3.7) may change any date.
   */
  async function change(row: StoredPublishingUpload, publishAt: string | null, action: "scheduled" | "unscheduled", at: string, mode: "automatic" | "explicit" = "automatic"): Promise<NonNullable<UploadSteps["planSync"]>> {
    const before = await deps.read(row);
    // BL-243: YouTube answered "no such video" -- the pass decides with the removed mark whether that is the end of it.
    if (before.missing) return { at, action, publishAt, result: "video_missing", reason: "the video is not on YouTube" };
    // Public or unlisted already (by the owner in Studio, or released): the plan never takes a video back.
    if (before.privacyStatus !== "private") return { at, action, publishAt, result: "refused", reason: `video is ${before.privacyStatus ?? "unknown"}` };
    if (before.publishAt !== null && Date.parse(before.publishAt) <= deps.clock.now().getTime() + MARGIN_MS) {
      return { at, action, publishAt, result: "refused", reason: "the video's date is within 15 minutes" };
    }
    // A date our own last write put there late (read back differently at the time: `mismatch`, YouTube now shows what that write
    // sent) is ours too. Review #4: only the date that write SENT -- never the different date the read-back saw (that may be the
    // owner's own date set in Studio meanwhile).
    const lastSync = stepsOf(row).planSync;
    const ownMismatch = lastSync?.result === "mismatch" && lastSync.publishAt !== null && sameInstant(before.publishAt, lastSync.publishAt);
    if (mode === "automatic" && before.publishAt !== null && !sameInstant(before.publishAt, row.publishAt) && !ownMismatch) {
      return { at, action, publishAt, result: "foreign_date", reason: `the video's date ${before.publishAt} was not set by this computer`, youtubePublishAt: before.publishAt };
    }
    if (!sameInstant(before.publishAt, publishAt)) await deps.write(row, publishAt);
    const after = await deps.read(row);
    if (after.privacyStatus === "private" && sameInstant(after.publishAt, publishAt)) return { at, action, publishAt, result: "verified" };
    return { at, action, publishAt, result: "mismatch", reason: `read back as ${after.publishAt ?? "no date"} (${after.privacyStatus ?? "no privacy status"})`, youtubePublishAt: after.publishAt };
  }

  /**
   * BL-267 (plan §3.7): what an explicit move would do to this row's video now -- read only. `moves`: the video is private and dated
   * outside the margin (a move writes the new date at once); `plan_only`: private without a date (a move never gives a first date);
   * else a refusal code. The switches are checked first (off: refused, nothing read).
   */
  async function explicitPrecheck(row: StoredPublishingUpload): Promise<{ outcome: "moves" | "plan_only"; youtubePublishAt: string | null } | { outcome: "refused"; code: string; reason: string }> {
    if (!(await deps.liveWritesEnabled())) return { outcome: "refused", code: "live_writes_disabled", reason: "Live writes are off" };
    if (!(await deps.dataReadsEnabled())) return { outcome: "refused", code: "data_api_reads_disabled", reason: "Data API reads are off" };
    if (!row.videoId || row.status !== "done") return { outcome: "refused", code: "publishing_plan_move_not_here", reason: "no finished upload of this video on this computer" };
    const before = await deps.read(row);
    if (before.missing) return { outcome: "refused", code: "publishing_plan_video_missing", reason: "the video is not on YouTube" };
    if (before.privacyStatus !== "private") return { outcome: "refused", code: "publishing_plan_already_published", reason: `video is ${before.privacyStatus ?? "unknown"}` };
    if (before.publishAt !== null && Date.parse(before.publishAt) <= deps.clock.now().getTime() + MARGIN_MS) return { outcome: "refused", code: "publishing_plan_slot_too_soon", reason: "the video's date is within 15 minutes" };
    return before.publishAt === null ? { outcome: "plan_only", youtubePublishAt: null } : { outcome: "moves", youtubePublishAt: before.publishAt };
  }

  /**
   * BL-267 (plan §3.7): an explicit move's YouTube write for one row -- video-details' write path through `change` in explicit mode
   * (identity check, Live writes right before, read-back), then the row takes the new date (so the next pass sees its own date) and
   * the change is audited with who moved it. A date is only moved, never given: a row whose video has no date is not written.
   */
  async function explicitMove(row: StoredPublishingUpload, publishAt: string, by: "owner" | "producer", slotId: string): Promise<NonNullable<UploadSteps["planSync"]>> {
    const at = deps.clock.now().toISOString();
    const iso = new Date(publishAt).toISOString();
    let result: NonNullable<UploadSteps["planSync"]>;
    try {
      const before = await deps.read(row);
      if (before.publishAt === null) return { at, action: "scheduled", publishAt: iso, result: "refused", reason: "a move never gives a first date" };
      result = await change(row, iso, "scheduled", at, "explicit");
    } catch (error) {
      result = { at, action: "scheduled", publishAt: iso, result: "refused", reason: errorCode(error) ?? "unknown_error" };
    }
    const steps = stepsOf(row);
    const nextSteps: UploadSteps = { ...steps, planSync: result, ...(result.result === "verified" ? { publishAt: "set" as const } : {}) };
    await deps.update(row, { publishAt: result.result === "verified" ? iso : row.publishAt, stepsJson: JSON.stringify(nextSteps) });
    await deps.audit(row, { event: "publishing.plan_moved", uploadId: row.id, video: row.video, slotId, by, previous: row.publishAt, ...result });
    return result;
  }

  /**
   * BL-267 review #5: the `foreign_date` mark comes only from the last change the pass tried, so it is re-read once an hour even when
   * the plan wants nothing. YouTube's date back to this computer's own (`row.publishAt`), or no date at all: the mark is cleared (the
   * row's `planSync` dropped -- the date's own steps stay, so the slot reads as before the foreign date). Still another date: the mark
   * is renewed with what YouTube has now. Nothing is written to YouTube. One read per marked row per hour.
   */
  async function recheckForeign(row: StoredPublishingUpload): Promise<"changed" | "kept" | "stop"> {
    const steps = stepsOf(row);
    const last = steps.planSync;
    if (last?.result !== "foreign_date") return "kept";
    const now = deps.clock.now();
    if (now.getTime() - Date.parse(last.at) < RETRY_AFTER_MS) return "kept";
    let before: Awaited<ReturnType<PlanScheduleDeps["read"]>>;
    try {
      before = await deps.read(row);
    } catch (error) {
      const code = errorCode(error);
      if (code !== null && RETRY_LATER.has(code)) return "stop";
      if (code === "youtube_quota_exceeded") {
        quotaPausedUntil = deps.nextQuotaReset(now).getTime();
        return "stop";
      }
      return "kept";
    }
    if (before.missing) return "kept";
    if (before.publishAt === null || sameInstant(before.publishAt, row.publishAt)) {
      const { planSync: _cleared, ...rest } = steps;
      void _cleared;
      if (!(await deps.update(row, { publishAt: row.publishAt, stepsJson: JSON.stringify(rest) }))) return "kept";
      await deps.audit(row, { event: "publishing.plan_foreign_cleared", uploadId: row.id, video: row.video, slotId: row.slotId, previous: last.youtubePublishAt ?? null, youtubePublishAt: before.publishAt });
      return "changed";
    }
    const renewed: UploadSteps = { ...steps, planSync: { ...last, at: now.toISOString(), youtubePublishAt: before.publishAt } };
    await deps.update(row, { publishAt: row.publishAt, stepsJson: JSON.stringify(renewed) });
    return "kept";
  }

  return {
    explicitPrecheck,
    explicitMove,
    /** One pass over the finished uploads with a slot; a row whose date already matches the plan costs no YouTube call. */
    async tick(): Promise<{ changed: number }> {
      // Review #4: switched off or out of quota -> nothing is read, nothing is written, nothing recorded.
      if (deps.clock.now().getTime() < quotaPausedUntil) return { changed: 0 };
      if (!(await deps.liveWritesEnabled()) || !(await deps.dataReadsEnabled())) return { changed: 0 };
      const rows = await deps.rows();
      const byChannel = new Map<string, Map<string, SlotDecision>>();
      const removedByChannel = new Map<string, ReadonlySet<string> | null>();
      /** The channel's removed list, read once per pass; null when it cannot be read. */
      const removedOf = async (channelId: string): Promise<ReadonlySet<string> | null> => {
        if (!removedByChannel.has(channelId)) removedByChannel.set(channelId, deps.removedVideoIds ? await deps.removedVideoIds(channelId).catch(() => null) : new Set<string>());
        return removedByChannel.get(channelId) ?? null;
      };
      let changed = 0;
      for (const row of rows) {
        if (!row.slotId || !row.videoId || row.status !== "done") continue;
        // BL-287 stage 4 (ADR 0079 §3.2, AC-DC-16): a draft's plan never sets a date on YouTube (a draft has no upload row; closed anyway).
        if (looksLikeDraftChannelId(row.channelId)) continue;
        let decisions = byChannel.get(row.channelId);
        if (!decisions) {
          decisions = await deps.slotDecisions(row.channelId);
          byChannel.set(row.channelId, decisions);
        }
        // BL-243 review round 7: a confirmed `video_missing` row keeps its last known date; while the video stays marked removed
        // there is nothing to do (no read). Once the mark is cleared (the video reappeared) the normal path below sees that date --
        // a veto unschedules it, with the usual hourly retries.
        // (round 8: the list unreadable -- the confirmed answer stands: still skipped, no YouTube call)
        if (stepsOf(row).planSync?.result === "video_missing") {
          const removed = await removedOf(row.channelId);
          if (removed === null || removed.has(row.videoId)) continue;
        }
        const decision = decisionForRow(row, decisions);
        const want = desiredDate(row, decision, deps.clock.now().getTime());
        if (!want) {
          // Review #5: a `foreign_date` mark is looked at again hourly even when the plan wants nothing (else it would stick).
          const outcome = await recheckForeign(row);
          if (outcome === "stop") return { changed };
          if (outcome === "changed") changed += 1;
          continue;
        }
        // BL-243 (ADR 0063 §4): a video the sync found removed is never dated; an unreadable list dates nothing of the channel
        // (fail closed). Removing a date never waits on the list: YouTube's own answer decides (`missing`: nothing to do).
        if (want.publishAt !== null) {
          const removed = await removedOf(row.channelId);
          if (!removed || removed.has(row.videoId)) continue;
        }
        const steps = stepsOf(row);
        const action = want.publishAt === null ? "unscheduled" : "scheduled";
        const at = deps.clock.now().toISOString();
        let result: NonNullable<UploadSteps["planSync"]>;
        try {
          result = await change(row, want.publishAt, action, at);
        } catch (error) {
          const code = errorCode(error);
          // Live writes off, reads off or the quota (nothing was written): the pass stops, the next one tries again. Anything else is
          // recorded (tried again in an hour).
          if (code !== null && RETRY_LATER.has(code)) return { changed };
          // Review #4: the quota is out -- recorded (the hourly retry applies to the row) and the whole pass waits for the reset.
          if (code === "youtube_quota_exceeded") quotaPausedUntil = deps.nextQuotaReset(deps.clock.now()).getTime();
          result = { at, action, publishAt: want.publishAt, result: "refused", reason: code ?? "unknown_error" };
        }
        // BL-243 review round 3: YouTube's "no such video" is final only when a completed owner removed-check also marked the video;
        // otherwise it is a refusal like any other (tried again after the hour), so a wrong answer never lets a vetoed video keep its
        // date. A confirmed one is recorded as `video_missing`; the row keeps its last known date (round 7).
        if (result.result === "video_missing" && !(await removedOf(row.channelId))?.has(row.videoId)) {
          result = { ...result, result: "refused", reason: "not_found without a removed mark from a completed sync" };
        }
        const stored = result.result === "verified" ? want.publishAt : row.publishAt;
        const nextSteps: UploadSteps = { ...steps, planSync: result, ...(result.result === "verified" && want.publishAt !== null ? { publishAt: "set" as const } : {}) };
        if (await deps.update(row, { publishAt: stored, stepsJson: JSON.stringify(nextSteps) })) {
          changed += 1;
          await deps.audit(row, { event: action === "unscheduled" ? "publishing.plan_unscheduled" : "publishing.plan_scheduled", uploadId: row.id, video: row.video, slotId: row.slotId, previous: row.publishAt, ...(decision?.kind === "approved" && decision.source ? { source: decision.source } : {}), ...result });
        }
        if (deps.clock.now().getTime() < quotaPausedUntil) return { changed };
      }
      return { changed };
    },
  };
}

export type PlanSchedule = ReturnType<typeof createPlanSchedule>;
