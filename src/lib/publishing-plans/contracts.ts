import { DomainError, isDomainError } from "@/lib/shared-domain";
import type { PublishingPlanActor, PublishingPlanApprovalStage, PublishingPlanPackageFingerprint, PublishingPlansCore, PublishingPlanSlotContent } from "@/lib/sync-gateway";

export { DomainError, isDomainError };
export type { PublishingPlanActor, PublishingPlanApprovalStage, PublishingPlanPackageFingerprint, PublishingPlanSlotContent };

/** BL-242 (ADR 0062 §1): the stage a document without `approvalStage` is in. */
export const DEFAULT_APPROVAL_STAGE: PublishingPlanApprovalStage = "packaged";

// ---------------------------------------------------------------------------
// BL-225 (FO-REQ-0040, docs/roadmap/plans/WEEKLY_PUBLISHING_PLAN.md, ADR 0051): a channel's weekly publishing plan -- slots with a
// date and a publish time in the channel's zone, drafted by agents over MCP, approved (the week at once or slot by slot) and vetoed
// by the owner in the Web UI. A feature module of its own (AGENTS.md §M): it depends on the publishing-plans sync family (its
// store), channel lookups and `zoned-time` -- never on `publishing`; what the uploads did to a slot (stages 2-3) comes in through
// the `progress` port the composition layer fills.
// ---------------------------------------------------------------------------

export const PUBLISHING_PLAN_LIMITS = {
  /** Slots in one plan (a week of up to four releases a day). */
  slots: 28,
  lengthHint: 40,
  note: 500,
} as const;

/**
 * FO-REQ-0040 item 6: where a slot stands. Stage 1 computes `planned` and `vetoed`; `built` / `packaged` (stage 2) and `uploading`
 * / `scheduled` / `published` / `failed` (stage 3) come from the `progress` port. `vetoed` wins over every other status.
 */
export const PLAN_SLOT_STATUSES = ["planned", "built", "packaged", "uploading", "scheduled", "published", "failed", "vetoed"] as const;
export type PlanSlotStatus = (typeof PLAN_SLOT_STATUSES)[number];

/** BL-225 stage 2: the release package that names the slot (`yt-release-package/2` `slotId`), as the plan screen shows it. */
export type PlanSlotPackage = {
  /** The channel's video number (`V64`). */
  video: string;
  title: string;
  durationSeconds: number;
  /** The translation languages the package carries (whether YouTube would take them is the package's own problem list). */
  languages: string[];
  /** The AI flag the upload will carry: the package's own, else the channel's publishing setting. */
  containsSyntheticMedia: boolean;
  /** The default thumbnail relative to the workspace (served by the publishing thumbnail route), or null when it is missing. */
  thumbnailPath: string | null;
  /** How many test thumbnails the package keeps for Test & Compare in Studio (never uploaded). */
  testThumbnails: number;
  /** The package's problems (codes), empty when ready. */
  problems: string[];
  /** BL-265 (ADR 0072 §3): what the checks only warn about (codes: chapters, test thumbnails); absent or [] when none. Never blocking. */
  warnings?: string[];
  /** BL-242 (ADR 0062 §2): the manifest file's SHA-256 (null when it could not be read): part of what the owner approves. */
  manifestSha256: string | null;
  /**
   * BL-257 (ADR 0070): the owner's comment when he returned this package in package review (`owner_review_returned`), else absent or
   * null. Shown on the slot only; not part of the package fingerprint an approval names.
   */
  reviewComment?: string | null;
  /**
   * Owner TG 4836: what `reviewComment` is -- `returned` (his return comment: re-make the video), `returned_timed` (a return whose comment
   * is only its timed comments and follow-ups written out as `m:ss text` lines) or `approved_notes` (the general comment
   * of his standing approval: notes for future videos, non-blocking; this video stays approved). Present whenever `reviewComment` is.
   */
  reviewCommentKind?: "returned" | "returned_timed" | "approved_notes";
  /**
   * Owner TG 4817 (PACKAGE_REVIEW_PLAN.md AC-TC-08): the comments the owner bound to moments of the video, sent with his standing
   * package-review decision (approved or returned) -- seconds, the same moment as `m:ss` (`h:mm:ss` past an hour), the text; sorted
   * by time. Absent when there are none. Not part of the package fingerprint.
   */
  reviewTimedComments?: Array<{ atSeconds: number; time: string; text: string }>;
  /**
   * Owner TG 4846 (PACKAGE_REVIEW_PLAN.md AC-IS-07): the owner's issues on this video across its package versions -- id, the moment now,
   * state, the thread (owner and agent turns; an agent turn with `at: null` is this package's own `reviewReplies`, not decided on yet).
   * Absent when there are none. Answer them in the next package's `reviewReplies`.
   */
  reviewIssues?: PlanReviewIssue[];
  reviewIssueCounts?: { open: number; resolved: number; noted: number };
  /**
   * BL-281 stage 3 (REVIEW_CHANGES_PLAN.md §5.5, ADR 0078): the changes since the owner's last decision on this video, as counts --
   * present only while the package is in review for an mp4 change (gate on, not uploaded, a baseline decision). `uncommented`: held,
   * something detected or a packaging difference has no agent entry; `checking`: held while the comparison runs; `covered`: waits for
   * the owner as before; `unavailable`: «сверка недоступна» (`reason`), shown to the owner, not held. Not part of the fingerprint.
   */
  reviewChanges?: PlanReviewChanges;
  /** BL-259 (owner msg 4397): the video's frame (vertical / horizontal), null or absent when not known. Not part of the fingerprint. */
  orientation?: "vertical" | "horizontal" | null;
};

/** BL-281 stage 3: a plan package's changes counts (package-reviews' summary, as plain data). */
export type PlanReviewChanges = {
  state: "uncommented" | "checking" | "covered" | "unavailable";
  reason?: string;
  segments: number;
  uncoveredSegments: number;
  packagingDifferences: number;
  uncoveredPackaging: number;
};

// BL-243: a slot whose only package names a video deleted on YouTube is `failed` with `VIDEO_DELETED_ON_YOUTUBE`
// (`@/lib/shared-video-presence`, `isDeletedOnYoutube`): no fingerprint, nothing to approve.

/**
 * BL-243: the progress port's answer. `packagesUnavailable` -- the package scan could not be read (the workspace is unavailable,
 * say): `progress` holds only what the upload rows say, so save()'s approval rule falls back to its older, stricter rule.
 */
export type PlanProgressResult = { progress: Map<string, PlanSlotProgress>; packagesUnavailable: boolean };

/** What the packages and uploads report for a slot (stages 2-3); null/absent: nothing yet. */
export type PlanSlotProgress = {
  status: Exclude<PlanSlotStatus, "planned" | "vetoed">;
  /** The failure code with `failed` (e.g. `thumbnail_failed`). */
  code: string | null;
  videoId: string | null;
  package?: PlanSlotPackage | null;
  /** Review #3: the date the uploaded video carries (UTC), if any: the slot is not released before it. */
  publishAt?: string | null;
  /**
   * BL-263 (ADR 0071 §5, plan §6.5): the V codes recoded to this package's S code (`factory_release_recode`), so an approval naming
   * the old V still covers the package when it names the same, non-null video id. Absent: none.
   */
  recodedFrom?: string[];
  /** BL-267 (ADR 0073 §4): the date YouTube carries that this computer did not set (the pass leaves it), else absent. */
  foreignPublishAt?: string | null;
  /**
   * BL-267 (plan §3.4): the package's media and the owner's media review of it (computed with package-reviews' own rule by the
   * composition layer, uploaded packages included). Absent: unknown -- on a gated channel nothing is dated by the template.
   */
  media?: { videoSha256: string | null; sizeBytes: number | null; review: PlanMediaReview };
};

/** BL-267: the owner's media review of a slot's package. `unreadable`: the review document could not be read (counts as not approved). */
export type PlanMediaReview = "approved" | "pending" | "returned" | "not_required" | "unreadable";

/** Owner TG 4846: one review issue as the plan's package carries it (package-reviews' `issuesReadout`). */
export type PlanReviewIssue = {
  id: string;
  atSeconds: number;
  time: string;
  state: "open" | "resolved" | "noted";
  thread: Array<{ by: "owner" | "agent"; kind?: "opened" | "follow_up" | "resolved"; status?: "fixed" | "not_fixed" | "partly"; text: string | null; atSeconds?: number; time?: string; at: string | null }>;
};

/** Why an agent's save was refused, one entry per problem (`validation_failed`, `details.refused`). */
export type PlanSaveRefusal = {
  slotId?: string;
  field: "weekStart" | "timeZone" | "slots" | "date" | "publishAt" | "removeSlotIds" | "replacesSlotId" | "toWeekStart";
  reason:
    | "week_start_invalid"
    | "week_start_not_monday"
    | "time_zone_required"
    | "time_zone_invalid"
    | "too_many_slots"
    | "duplicate_slot"
    | "date_invalid"
    | "outside_week"
    | "publish_at_invalid"
    | "date_mismatch"
    | "in_past"
    | "unknown_slot"
    | "slot_approved"
    // Review #2/#3: a slot id another week of the channel uses; removing a vetoed slot or one whose video is uploaded.
    | "slot_id_in_other_week"
    | "slot_vetoed"
    | "slot_uploaded"
    // BL-240 (ADR 0060): a removed vetoed slot's id stays taken; a slot cannot replace itself or a slot the channel does not have.
    | "slot_id_removed"
    | "replaces_self"
    | "replaces_unknown"
    | "replaces_cycle"
    // BL-267 (ADR 0073 §5): the slot's video has a date on YouTube -- only the owner or the Producer moves it.
    | "slot_dated"
    // BL-267: a move's target more than 52 weeks ahead.
    | "beyond_horizon";
};

/** BL-240 (ADR 0060): the slot a slot replaces, as it stands now. */
export type ReplacedSlot = {
  slotId: string;
  /** The plan that holds it; null when not found. */
  weekStart: string | null;
  /** Its local wall time in its plan's zone; null when not found. */
  publishAt: string | null;
  /** The channel's video number of its package (`V66`), when the screen knows it. */
  video: string | null;
  vetoed: boolean;
  released: boolean;
  /** False: no slot with that id in the channel (any more). */
  found: boolean;
};

/**
 * BL-267 (ADR 0073 §3, plan §3.10): how a slot gets its date. `source`: what dates it (or would, once its package and media allow)
 * -- the owner's template or his explicit one-slot date; null: nothing. `state` is what the screen and the agents show.
 */
export type PlanSlotDatingState =
  | "dated"
  | "will_date"
  | "on_template_awaiting_package"
  | "awaiting_media_review"
  | "off_template"
  | "position_taken"
  | "foreign_date"
  | "vetoed"
  | "released";
export type PlanSlotDating = {
  source: PlanDatingSource | null;
  state: PlanSlotDatingState;
  /** The template position the slot is on (match, awaiting package or media, taken). */
  position?: { date: string; day: string; index: number };
  /** With `position_taken`: the slot that holds the position. */
  heldBy?: string;
};

/** BL-242: `planned` -- in the `packaged` stage, nothing waits for the owner but a live future slot still waits for its package. */
export type PlanState = "empty" | "planned" | "awaiting_approval" | "approved" | "past";

export type PlanSlotView = PublishingPlanSlotContent & {
  slotId: string;
  /** The instant of `publishAt` in the plan's zone (ISO, UTC). */
  publishAtUtc: string;
  /**
   * SHA-256 of the slot's content with the plan's zone: what an approval names. BL-242 `packaged` stage: with the package
   * fingerprint appended (`fingerprint`); a slot waiting for its package shows the bare slot hash (it cannot be approved).
   */
  contentHash: string;
  /**
   * BL-242: `awaiting_package` -- `packaged` stage, no ready or uploaded package yet: nothing for the owner to approve.
   * `approved` is the owner's own approval (his explicit date) only. Owner TG 2756: `approved_by_template` -- no owner approval, but
   * the week template in force dates the slot (`dating.source: "template"`): nothing waits for the owner, the upload takes the
   * template's date by itself. Presentation of what the template rule already decided; the upload gate reads `dating.source`.
   */
  approval: "approved" | "approved_by_template" | "needs_approval" | "awaiting_package";
  /** BL-242 (ADR 0062 §2): the package fingerprint `contentHash` was computed with (`packaged` stage), else null. */
  fingerprint: PublishingPlanPackageFingerprint | null;
  approvedAt: string | null;
  /**
   * The slot was approved, then changed (by an agent): the content the owner approved and when; the slot needs him again.
   * Null when the slot is approved, or was never approved.
   */
  changedAfterApproval: { previous: PublishingPlanSlotContent & { timeZone: string; package?: PublishingPlanPackageFingerprint }; approvedAt: string; changedAt: string; changedBy: PublishingPlanActor } | null;
  /** BL-240: the slot this one replaces (approving this one vetoes it), or null. */
  replaces: ReplacedSlot | null;
  /** `replacedBy`: vetoed by the owner's approval of that slot (BL-240), not by his own veto. */
  vetoed: { at: string; device: string | null; replacedBy?: string } | null;
  status: PlanSlotStatus;
  /** With `failed`: the code (stage 3). */
  statusCode: string | null;
  videoId: string | null;
  /** BL-225 stage 2: the package that names the slot, or null. */
  package: PlanSlotPackage | null;
  /**
   * BL-242 R3: the date the slot's uploaded video carries on YouTube (UTC), or null. Shown when the slot is not approved: a date left
   * by an approval that no longer counts, which the owner moves (approve) or removes (veto).
   */
  youtubePublishAt: string | null;
  /**
   * BL-242 round 3: the slot's approval counts here, but another slot's counting approval names the same video number -- the uploads
   * give neither a date (defensive: two packages with one number). False otherwise.
   */
  duplicateVideo: boolean;
  /** The slot's time has passed (it can no longer be approved, vetoed or restored). */
  released: boolean;
  /** BL-267 (ADR 0073): how the slot is dated (template / explicit owner date) and what it waits for. */
  dating: PlanSlotDating;
  /** BL-267: the date YouTube carries that this computer did not set («дата задана вручную»), else null. */
  foreignPublishAt: string | null;
  /** BL-267 (ADR 0073 §5): where the slot was before its last move by the owner or the Producer, else null. */
  movedFrom: { weekStart: string; publishAt: string; timeZone: string; at: string; by: "owner" | "producer" } | null;
  createdAt: string;
  updatedAt: string;
  updatedBy: PublishingPlanActor;
};

export type PlanSummary = {
  channelId: string;
  weekStart: string;
  /** The Sunday that ends the week. */
  weekEnd: string;
  timeZone: string;
  /** BL-242 (ADR 0062 §1): the channel's approval stage (the same for every plan of the channel). */
  approvalStage: PublishingPlanApprovalStage;
  state: PlanState;
  counts: { slots: number; approved: number; needsApproval: number; vetoed: number };
  /** The earliest slot not vetoed (UTC), or null. */
  firstRelease: string | null;
  createdAt: string;
  createdBy: PublishingPlanActor;
  updatedAt: string;
  updatedBy: PublishingPlanActor;
};

export type PlanView = PlanSummary & { slots: PlanSlotView[] };

/**
 * One local audit event per owner decision (`publishing_plan.approved` / `.revoked` / `.vetoed` / `.restored`); BL-242: the stage
 * change `publishing_plan.approval_stage` names no week and no slot (null).
 */
export type PlanAuditEntry = { channelId: string; weekStart: string | null; slotId: string | null; detail: Record<string, unknown> };

export type PublishingPlansPorts = {
  /** The sync family's operations the module uses (one document per channel, merged between the computers). */
  store: Pick<PublishingPlansCore, "read" | "savePlan" | "addDecisions" | "setApprovalStage" | "addTemplateRecords" | "moveSlot">;
  /** Whether the channel is connected on this computer. */
  isChannelConnected(channelId: string): Promise<boolean>;
  /** This computer's name for decisions ("Mac", a host name), or null. */
  deviceLabel(): Promise<string | null>;
  now(): Date;
  /** A fresh random id part (letters, digits); the services prefix it. */
  randomId(): string;
  /** Write operations of one process run one at a time (read the plan, then write). */
  withLock<T>(fn: () => Promise<T>): Promise<T>;
  /** The owner's decisions, audited on this computer. */
  audit(entry: PlanAuditEntry): Promise<void>;
  /**
   * Stages 2-3: what the packages and uploads say of the slots, by slotId. Absent: nothing (stage 1). BL-242 round 3: one read may
   * cover several weeks; `weekStart` is then "" (the production port reads the channel's packages and uploads whatever it says).
   */
  progress?(channelId: string, weekStart: string, slotIds: string[]): Promise<PlanProgressResult>;
  /** BL-248 (ADR 0066): "the owner just decided" -- the review-notify writer runs in a moment. Optional, never throws, never awaited. */
  notifyOwnerDecision?(): void;
  /**
   * BL-267 (ADR 0073 §5, plan §3.7): the YouTube side of an explicit move, composed outside this module (publishing's plan-schedule
   * change in explicit mode, through video-details' write path). Absent: a dated video cannot be moved here (`publishing_plan_move_not_here`).
   */
  moveYoutube?: PlanMoveYoutubePort;
};

/** BL-267 (plan §3.3): a slot a template change would start or stop dating (the owner's apply dialog). */
export type TemplateEffectSlot = { slotId: string; weekStart: string; publishAtUtc: string; video: string | null; youtubePublishAt: string | null };

/** BL-267: what a move may do to a slot's video on YouTube (read first; review #2: the write before the plan change). */
export type PlanMoveYoutubePort = {
  /** Read only: `moves` -- private and dated (the move writes the new date); `plan_only` -- private, no date; else refused with a code. */
  precheck(channelId: string, videoId: string): Promise<{ outcome: "moves" | "plan_only"; youtubePublishAt: string | null } | { outcome: "refused"; code: string; reason: string }>;
  /** The write + read-back for this computer's upload row of the video; never a first date. */
  write(channelId: string, videoId: string, slotId: string, publishAtUtc: string, by: "owner" | "producer"): Promise<{ result: string; reason?: string; publishAt: string | null }>;
  /**
   * Review #10: whether this computer still has an upload under way (not finished, failed or cancelled) for the slot or its video
   * number -- a move is refused then (`publishing_plan_move_upload_active`). Absent: not checked.
   */
  uploadActive?(channelId: string, slotId: string, video: string | null): Promise<boolean>;
};

/** Review #7: a slot a move pushes off its template position (it becomes `position_taken`, held by the moved slot). */
export type PlanMoveDisplaced = { slotId: string; weekStart: string; publishAtUtc: string; video: string | null };

/** BL-267: a move's answer -- the plan of the target week, what moved, and what happened on YouTube. */
export type PlanMoveResult = {
  plan: PlanView | null;
  moved: boolean;
  dryRun: boolean;
  from: { weekStart: string; date: string; publishAt: string; publishAtUtc: string; timeZone: string };
  to: { weekStart: string; date: string; publishAt: string; publishAtUtc: string; timeZone: string };
  youtube: { effect: "moves" | "plan_only" | "none"; previous: string | null; result?: string; reason?: string; publishAt?: string | null };
  /** Review #7: the slots this move takes a template position from (dry run and real move alike). */
  displaces: PlanMoveDisplaced[];
};

/**
 * BL-225 stage 3 (ADR 0051 §5, §7): what the uploads may do with a slot's video -- `approved` (schedule it at `publishAt`, UTC),
 * `vetoed` (never upload it; once uploaded, remove its date), `pending` (not approved now: upload it, if at all, without a date and
 * leave any date as it is). A slot id found in two plans is `pending` (ambiguous: nothing is scheduled by it).
 */
/**
 * BL-242 (ADR 0062 §3): in the `packaged` stage an approved slot carries the fingerprint the owner approved -- the uploads date only
 * that manifest (or, with a video id, that video); a vetoed slot carries the fingerprint of the approval it still stood on, so a
 * veto reaches the video a slot took over by its package (BL-242 D).
 */
export type PlanSlotDecision =
  | { kind: "approved"; publishAt: string; package?: PublishingPlanPackageFingerprint; source?: PlanDatingSource; media?: PlanMediaKey }
  | { kind: "vetoed"; package?: PublishingPlanPackageFingerprint }
  | { kind: "pending" };

/** BL-267 (ADR 0073 §3): what dated a slot -- the owner's approved week template, or his explicit one-slot date. */
export type PlanDatingSource = "template" | "owner";
/** BL-267 (plan §3.4): the media a date stands on (video code, the mp4's SHA-256 and size). */
export type PlanMediaKey = { video: string; videoSha256: string; sizeBytes: number };

/** BL-252 stage 2 (ADR 0068 amendment 1): one slot as cross-posting reads it -- approval, veto and release as separate facts. */
export type SocialSlotState = {
  slotId: string;
  weekStart: string;
  timeZone: string;
  publishAtUtc: string;
  released: boolean;
  vetoed: boolean;
  /** BL-267 (owner O10): the plan dates the slot (template or explicit owner date), not vetoed, no foreign date. */
  approved: boolean;
  /** The approved package (video number, manifest SHA-256, video id) when approved, else null. */
  package: PublishingPlanPackageFingerprint | null;
};

/** Cross-posting looks back this far: a post may go out up to 12 h after its slot's time (plus a network's own later `at`). */
export const SOCIAL_LOOKBACK_MS = 36 * 60 * 60_000;
