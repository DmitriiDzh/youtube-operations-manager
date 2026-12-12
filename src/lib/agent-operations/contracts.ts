import { DomainError, isDomainError, type DomainErrorCode, type DomainErrorShape } from "@/lib/shared-domain";

export type { DomainErrorCode, DomainErrorShape };
export { DomainError, isDomainError };

// ---------------------------------------------------------------------------
// Phase 7 -- Agent Operations Interface (see docs/AGENT_OPERATIONS_INTERFACE.md for the full
// design). Owner instruction, Telegram 2026-09-23 (verbatim 34-section spec): "This phase turns
// YouTube Operations Manager into the data, context, permissions and action control plane used
// by operational AI agents." Codex is the first client; the interface itself must stay
// agent-agnostic (no Codex-specific behavior baked into the contracts below).
//
// This module owns: capability/version discovery, the shared permission vocabulary every slice
// uses, and the response-shape contracts each slice defines as it lands (channel/video context --
// slice B; analytics -- slice C; more to follow as later slices land). It never duplicates
// youtube-read-gateway, analytics, ai-localization, or changesets -- those remain the single
// owners of their own DATA; this module only re-exposes them through an agent-oriented, versioned
// surface, with its own contracts describing that surface's shape.
// ---------------------------------------------------------------------------

/**
 * Four-tier permission model (owner spec §5). READ/DRAFT/APPROVE/EXECUTE are deliberately
 * distinct -- creating a draft never implies approval, and no code path anywhere in this module
 * (or any module it wraps) may collapse that distinction. Codex's actual GRANTED set today is
 * `GRANTED_PERMISSIONS` below (READ, DRAFT and, since ADR 0048, EXECUTE) -- a hardcoded constant, not something any
 * request parameter can widen.
 */
export const PERMISSION_CLASSES = ["READ", "DRAFT", "APPROVE", "EXECUTE"] as const;
export type PermissionClass = (typeof PERMISSION_CLASSES)[number];

/**
 * The permission set actually granted to an operational agent today: READ + DRAFT, and since ADR 0048 EXECUTE for the real YouTube
 * writes a channel agent already had on its own channel (ADR 0011, owner decision D4) -- now declared instead of hidden. APPROVE is
 * never granted merely because an agent authored a proposal (owner spec §5): Change Sets, media sessions and collection requests stay
 * the owner's to approve. Changing this requires its own explicit owner decision -- never inferred from a clean review cycle, a
 * completed slice, or this module's own judgment.
 */
// ADR 0048 (owner msg 3384, 2026-10-24): EXECUTE is granted -- a channel agent's real YouTube writes on its own channel (ADR 0011's
// D4), declared in the `youtube_writes` domain, never `public`, always logged. APPROVE is still never granted.
export const GRANTED_PERMISSIONS: readonly PermissionClass[] = ["READ", "DRAFT", "EXECUTE"] as const;

/**
 * Independently versioned from `package.json`'s product version -- the Agent API surface can
 * evolve (additively, per owner spec §4 "explicit versioning and backward-compatible evolution")
 * on a different cadence than the product itself. Bump the MINOR version once per slice/landing
 * that adds one or more capabilities (not once per individual capability item within that slice);
 * bump MAJOR only for a breaking change to an existing tool's contract, or to how an agent connects
 * (Phase 12's channel tokens, the in-app HTTP endpoint replacing stdio -- both break every released
 * agent configuration). Do NOT bump for a purely additive, backward-compatible widening
 * of an EXISTING capability's own contract (e.g. a new optional input/output field an existing
 * caller can simply ignore) -- that is neither a new capability nor a breaking change; MINOR is
 * reserved for capability-discovery-relevant changes (a caller enumerating `AGENT_CAPABILITIES`
 * learns something new exists), not every field-level widening (Phase 7 slice F's own
 * evidence/rationale/callOrigin fields on `ai_localization_create_change_set` are this exact
 * case).
 *
 * The version below is the current, authoritative value -- deliberately not restated in this
 * comment, since a restated copy would itself go stale on every future bump. See
 * `AGENT_CAPABILITIES` (`src/lib/agent-operations/services.ts`) for the current, authoritative
 * list of capabilities.
 */
// 3.20.0 (BL-209, AUTO_PRIVATE_UPLOAD_PLAN.md, ADR 0046): agent_get_publishing_calendar's uploads gain `automatic`,
// `progressPercent` and `finishedAt`. Additive; bumped as the plan asks (the same as 3.17.0 / 3.19.0 did for field widenings) so the
// Operator can tell a build that reports automatic uploads from one that does not.
// 4.0.0 (BL-215, WORKER_CAPABILITIES_PLAN.md, ADR 0048): BREAKING for channel agents -- playlist_delete is no longer registered in a
// channel session (owner-only), and playlist_create / playlist_update refuse privacyStatus "public" (AGENT_PUBLIC_NOT_ALLOWED). The
// capability list now names every channel tool: the new domain youtube_writes declares apply and the playlist writes as EXECUTE,
// grantedPermissions gains EXECUTE, and agent_list_worker_actions (READ) reads the new worker log.
// 4.1.0 (BL-216, WORKER_CAPABILITIES_PLAN.md stage 2): agent_set_privacy (EXECUTE) -- a channel agent makes its own videos and
// playlists private or unlisted, never public; worker-log rows gain previousPrivacyStatus / changed. Additive.
// 4.2.0 (BL-217, stage 3): the domain channel_production -- 26 agent_* versions of the Factory Operator's channel tools (plans,
// storyboards, video numbers, jobs, live) for the worker's own channel. Additive.
// 4.3.0 (BL-218, stage 4, owner msg 3402): paid work the Operator's way for the worker's own channel -- agent_factory_* sessions and
// jobs, agent_plan_run_stage / _rerun, agent_gemini_get_status / _create_job (EXECUTE), within the owner's switches and limits. Additive.
// 4.4.0 (BL-220, RESTART_WHEN_IDLE_PLAN.md, ADR 0049): agent_restart_status (READ), agent_hold_restart / agent_release_hold (DRAFT:
// a worker's own restart holds, logged in the worker log). Additive.
// 4.5.0 (BL-221, CONTENT_UX_PLAN.md stage B): agent_video_list's videos gain youtubeVideoId and hasVideoFile (as factory_video_list,
// Factory API 1.31.0). Additive.
// 4.6.0 (BL-223, CHANNEL_BRANDING_PLAN.md, ADR 0050): agent_channel_get_branding (READ) / agent_channel_save_branding (DRAFT) -- the
// worker's own channel's description, keywords and banner draft (the banner from its workspace's Sent to YTM), as the factory_channel_*
// branding tools (Factory API 1.32.0). Only the owner's «Применить» writes it to YouTube. Additive.
// 4.7.0 (BL-225, WEEKLY_PUBLISHING_PLAN.md, ADR 0051): agent_publishing_plan_save (DRAFT) / agent_publishing_plan_get /
// agent_publishing_plan_list (READ) -- the worker's own channel's weekly publishing plan, as the factory_publishing_plan_* tools
// (Factory API 1.33.0). Only the owner approves a slot, in the app. Additive.
// 4.8.0 (BL-227, LANGUAGES_REVIEW_PLAN.md, ADR 0052): agent_localization_report_checks (DRAFT) -- a check report on a translation
// change set of the worker's own channel, as factory_localization_report_checks (Factory API 1.34.0); ai_localization_create_change_set's
// proposals gain an optional note; stage 2 (same release): agent_localization_requests_list (READ) and agent_localization_request_claim /
// _complete / _fail (DRAFT) -- the owner's translation requests for the worker's own channel. Only the owner approves, rejects and
// sends, in the app. Additive.
// 4.9.0 (BL-229 part B, MUSIC_LIBRARY_PLAN.md §3, ADR 0054 amendment 1): agent_plan_create / _import / _update take the plan's
// reviewForm and the waves' genre and reviewForm, and owner_verdict events (agent_plan_get) carry answers, as the factory_plan_*
// tools (Factory API 1.35.0). Additive.
// 4.10.0 (BL-232, PRD-REQ-0043): agent_localization_propose_language_move (DRAFT) -- a draft Change Set moving a localization of
// the worker's own channel to another language code (zh-Hans -> zh-CN), same text; only the owner approves and sends it. Additive.
// 4.11.0 (BL-233, FO-REQ-0047): agent_live_get_status gains `encoders` (the stream encoder's speed, recent speed, bitrate, output
// time and lag) and `upload` (whether an upload on this computer is limited or held for the streams), as factory_live_get_status
// (Factory API 1.37.0). Additive.
// 4.12.0 (BL-234, FO-REQ-0048): agent_live_get_status gains `sources` (the stream's source mode videos | segments, the segment
// library's availability, the selection's size and minutes, and the segment and track playing), as factory_live_get_status (Factory
// API 1.38.0). Switching the source stays the owner's, in the app. Additive.
// 4.13.0 (BL-235, owner msgs 3806/3807): agent_publishing_coverage (READ) -- the worker's own channel's publishing days from today in
// the channel's zone, covered | missing_translations | gap (a video published or scheduled with every tracked translation), as
// factory_publishing_coverage (Factory API 1.39.0); agent_get_publishing_calendar's coverage.due follows the same rule (fewer than 7
// covered days in a row) and gains coverage.coveredDaysInARow; its gapDates become the channel's days not covered (with
// gapDatesTimeZone and missingTranslationDates), and entries may be kind published_pending (publishAt passed < 24 h ago, the copy
// not synced yet). Producer API 1.13.0 the same.
// 4.14.0 (BL-236, FO-REQ-0050, ADR 0057): agent_speech_get_status (READ), agent_speech_create_job (EXECUTE: a paid speech take for
// the worker's own channel within each provider's switch and limits; a dryRun is free), agent_speech_get_job (READ), agent_voice_list
// (READ: the channel's designed voices). Designing and approving a voice stay with the owner and the Operator. Additive.
// 4.15.0 (BL-240, ADR 0060): agent_publishing_plan_save as factory_publishing_plan_save 1.41.0 -- slots gain replacesSlotId; a vetoed
// slot without an upload may be removed. Additive.
// 4.16.0 (BL-242, ADR 0062): agent_publishing_plan_get / _list as factory_publishing_plan_get / _list 1.42.0 -- approvalStage, the
// state planned, approval awaiting_package, the slot's fingerprint and package.manifestSha256. Agents still never approve or set the
// stage. Additive.
// 4.17.0 (BL-243, ADR 0063): agent_get_publishing_calendar -- the package state deleted_on_youtube, items' existsOnChannel /
// checkedAt / removedAt, missingOnChannel; channel_video_list videoIds with removed / notFound; the plan tools' statusCode
// video_deleted_on_youtube and agent_video_list's existsOnChannel / removedAt (factory 1.43.0). Additive.
// 4.18.0 (BL-250, ADR 0057 amendment 1): agent_speech_get_status as factory_speech_get_status 1.44.0 -- elevenlabs.accountLimit (the
// account's subscription as last read on the computer) and monthlyLimit { source, limitChars, usedChars, resetAt }; a per_month
// elevenlabs_limit_exceeded adds source and resetAt. Additive.
// 4.19.0 (BL-257, ADR 0070): agent_get_publishing_calendar -- a package's problems gain owner_review_pending / owner_review_returned
// (the owner reviews the channel's final packages in the Web UI before they are ready; no agent tool decides); agent_publishing_plan_get
// slots' package gains reviewComment (his return comment). Additive.
// 4.20.0 (BL-256): agent_publishing_plan_get / _list -- a plan's and a slot's updatedBy may be owner (he moved a slot's day or time in
// the Web UI; that revokes his approval of the old time, so an agent saving the old time back never restores it). Additive.
// 4.21.0 (BL-263, PRD-REQ-0194, ADR 0071): video codes may be `S<n>` (a WWE Short) besides `V<n>` -- agent_video_list (state recoded +
// recodedTo, series), agent_video_get_cost and the publishing calendar. agent_video_create gives the next V only (a given S code is the
// Factory Operator's: validation_failed reason s_codes_factory_only). Additive.
// 4.22.0 (BL-265, PRD-REQ-0195 B, ADR 0072): agent_get_publishing_calendar's packages and the plan's packages gain `warnings` (codes
// that never block); the review gate's owner_review_* codes now follow the video (mp4), not the manifest. Additive.
// 4.23.0 (BL-267, ADR 0073): agent_publishing_template_get (READ, as factory_publishing_template_get 1.52.0); plan slots gain dating /
// foreignPublishAt / movedFrom; agent_publishing_plan_save refuses slot_dated. Additive.
// 4.24.0 (BL-269, ADR 0074): agent_get_publishing_calendar's packages gain `captions` ({ language, file, name, sha256, problemReasons }
// or null) and the problem codes captions_missing / captions_invalid; uploads gain `captions` (the step's outcome) once it ran; the
// plan's packages gain `captions`. No caption tool for channel agents. Additive.
// 4.25.0 (BL-271, owner TG 3617/3618, ADR 0075): agent_wait (READ, as factory_wait 1.54.0, this channel only -- another channel's id is
// not_found) -- wait until one operation is final without polling; not counted as MCP activity. Additive.
// 4.26.0 (owner TG 3700): agent_gemini_create_job / agent_gemini_get_status as factory_gemini_* 1.55.0 -- the video model is
// gemini-omni-1.2-flash (1.1 a deprecated alias, recorded as 1.2), durationSeconds 3-15 (at most 10 with a lastFrame), the catalog's
// video entries gain durationSeconds and aliases. Additive in shape.
// 4.27.0 (owner TG 4782, 2026-11-23, ADR 0048 amendment): a channel agent may make its channel's playlist public --
// playlist_create / playlist_update accept privacyStatus "public", and agent_set_privacy accepts "public" for target playlist (a video
// is still refused, AGENT_PUBLIC_NOT_ALLOWED, now as a service refusal that reaches the worker log instead of an input error). In a
// channel session a playlist write's expectedChannelId must be the session's channel (WRITE_CHANNEL_MISMATCH, the same code the
// guardrail gave, now before any YouTube call). playlist_delete stays owner-only. Additive.
// 4.28.0 (FO-REQ-0056 part 2, BL-273): channel_video_list gains the selectable field `tags` and agent_get_video_context's metadata gains `tags`
// -- each video's YouTube snippet.tags as of the last channel sync ([] = none; null = not read yet, until the next sync). Read-only,
// from the local copy (no YouTube call, no quota). Additive.
// 4.29.0 (owner TG 4817, PACKAGE_REVIEW_PLAN.md AC-TC-08): agent_publishing_plan_get / _list -- a slot's package gains
// reviewTimedComments [{ atSeconds, time, text }] (as factory_publishing_plan_get 1.56.0: the owner's comments at moments of the video,
// sent with his standing package-review decision), reviewComment also for an approval with notes (owner TG 4836) and reviewCommentKind
// returned | returned_timed | approved_notes; owner TG 4846: reviewIssues (id, time, state, thread per issue) and reviewIssueCounts --
// answer issues in the next package's yt-release-package/2 reviewReplies. Additive.
// 4.30.0 (owner TG 2756): agent_publishing_plan_get / _list as factory_publishing_plan_get 1.57.0 -- a slot the week template dates
// (dating.source template) reads approval approved_by_template instead of needs_approval: nothing waits for the owner, the upload
// takes the template's date by itself. The dating rule and the gate are unchanged. Additive.
// 4.31.0 (owner TG 2761): query_market_intelligence -- each videoSnapshots row gains categoryId, YouTube's raw snippet.categoryId of the
// watchlist video (e.g. "10"; no name lookup), read with its duration by the same videos.list, plus a category backfill of up to 4 units per channel per collection for stored
// videos without one (a collection request's channel result gains categoryBackfill { videosRequested, videosStored }), the newest value within
// the 30-day window carried onto the video's other rows; null = not captured. The public Data API has no per-channel default category
// for other channels: aggregate over the videos. research_video_snapshots export files gain the last column categoryId. Additive.
// 4.32.0 (BL-282, PRD-REQ-0212, owner TG 2809): content format -- Shorts / live (streams and their replays) / regular -- never one mixed
// number. contentFormat ("shorts" | "live" | "regular", null = unknown, never guessed) on video rows: channel_video_list (also in `fields`),
// agent_get_video_context metadata, agent_get_video_milestones, agent_query_video_analytics rows, the videos of agent_get_stored_breakdowns /
// _search_terms / _suggested_sources. A contentFormat filter ("unknown" too) and a byFormat block { shorts, live, regular, unknown } with
// unknownFormatVideos on agent_query_channel_analytics (labelled all-formats totals kept, totalsScope, formatCoverage), agent_query_channel_reach,
// agent_get_reporting_traffic_sources and agent_query_video_analytics. Error content_format_unavailable. Stage 2 (same version, released
// together): contentFormat filter + byFormat on agent_get_video_milestones, agent_find_comparable_videos (anchor's format by default,
// formatApplied / warnings), the weekly report answer (byFormat in new reports) and the videos form of the three stored-data reads (channel
// form byFormat null); unknownFormatVideos counted before any filter; formatCoverage.errorCode. Additive in shape, with one behaviour
// change: agent_find_comparable_videos now returns only the anchor's format by default (before: every format); contentFormat restores
// a chosen format, and an anchor of unknown format is unfiltered as before.
// 4.33.0 (BL-281 stage 3, REVIEW_CHANGES_PLAN.md §5.5, ADR 0078 §6): agent_review_changes_check (READ, as factory_review_changes_check
// 1.58.0, this channel only) -- a package's changes since the owner's last decision with their coverage by reviewChanges; agent_wait
// target review_changes; agent_publishing_plan_get / _list -- a slot's package gains reviewChanges (counts); the calendar and plan problem
// codes owner_review_changes_uncommented / owner_review_changes_checking; yt-release-package/2 documents reviewChanges. Additive.
// 4.34.0 (BL-287 stage 2, ADR 0079 §9, DRAFT_CHANNEL_PLAN.md §3.7): draft channels -- a channel token may be issued for an active draft
// channel (id ytmdraft-…; no Google identity, its session never has credentials); in a draft session channel_list returns the draft
// { channelId, title, bound: false, workspace } and only agent_get_capabilities, agent_get_channel_workspace, channel_list and the
// logical path reads run (stage 3b, same unreleased version: also agent_storyboard_*, agent_review_changes_check, agent_wait; stage 4:
// also agent_plan_* (generation plans), agent_list/get_generation_plan(s), agent_gemini_*, agent_speech_*, agent_voice_list,
// agent_factory_* sessions and jobs, agent_jobs_list, agent_video_create/list/get_cost, agent_publishing_plan_get/list/save and
// agent_publishing_template_get -- the same paid gates as for a channel) -- every
// other tool answers CHANNEL_NOT_BOUND before it runs, and so does any tool naming a draft in a …channelId argument. channel_list
// entries of synced channels gain bound: true. Additive.
// 4.35.0 (BL-291, FO-REQ-0067, ADR 0057 Amendment 3): agent_speech_create_job gains timestamps? as factory_speech_create_job 1.60.0
// (ElevenLabs only): the take's per-character timing saved next to it as take-1.<ext>.alignment.json, named by the job's output
// (alignmentPath). Additive.
// 4.36.0 (BL-291 fix, ADR 0057 Amendment 3 note, as factory 1.61.0): a timed take with usable audio is saved even when its timing is
// unusable or its sidecar cannot be written: the output's alignmentPath / alignmentLocalPath null and alignmentError (why). Additive.
// 4.37.0 (BL-299, FO-REQ-0071, as factory 1.62.0): agent_gemini_create_job takes gemini-nano-banana-3 with image.task, background,
// mimeType, thinkingLevel and a mask edit (inputs.baseImage + inputs.mask); an upscale takes no prompt and no aspectRatio; outputs
// gain part. Additive.
export const AGENT_API_VERSION = "4.37.0";

/**
 * One entry per capability an agent can actually call today -- never a speculative/planned entry
 * (owner spec §25: "Do not implement empty fake tools merely to fill this list"). `domain` groups
 * related capabilities for a caller scanning what's available without reading every id.
 *
 * Exported as a const array, not a plain union (RISK-53, `docs/TECHNICAL_DEBT.md`) -- so
 * `schemas.ts`'s own `z.enum(...)` derives from this single source instead of hardcoding a second,
 * independently-maintained copy of the same literals that could silently drift from it.
 */
export const AGENT_CAPABILITY_DOMAINS = [
  "system",
  "channel_context",
  "video_context",
  "analytics",
  "asset_catalog",
  "localization_draft",
  "content_proposal",
  "operations_workspace",
  "comparable_content",
  "asset_performance",
  "market_intelligence",
  "decision_engine",
  "channel_workspace",
  // Phase 14 slice 5 -- remote media generation sessions and jobs on RunPod/ComfyUI.
  "media_generation",
  "logical_paths",
  // BL-215 (ADR 0048): a worker's real YouTube writes on its own channel (EXECUTE) and their log.
  "youtube_writes",
  // BL-217: the Factory Operator's channel tools for the worker's own channel (plans, storyboards, video numbers, jobs, live, translations).
  "channel_production",
] as const;
export type AgentCapabilityDomain = (typeof AGENT_CAPABILITY_DOMAINS)[number];

export type AgentCapabilityDescriptor = {
  id: string;
  domain: AgentCapabilityDomain;
  permission: PermissionClass;
  description: string;
  /**
   * BL-118: the MCP tool name(s) that serve this capability, so an agent (and a test) can tie the inventory to the real tool
   * registry. Optional: a capability may be served by an HTTP route or a pre-existing tool outside the `agent_*`/`analytics_*` names.
   */
  mcpTools?: string[];
};

/**
 * Data domains this interface can answer questions about right now. Grows exactly in step with
 * `AGENT_CAPABILITIES` below -- a domain is only listed once at least one real capability serves
 * it. `competitor_intelligence` (Phase 9) and `experiment_history` (Phase 10 slice 2) are no
 * longer absent -- both now have real, implemented capabilities (`AGENT_CAPABILITIES`'s
 * `market_intelligence`/`decision_engine` domains respectively). Same const-array rationale as
 * `AGENT_CAPABILITY_DOMAINS` above (RISK-53).
 */
export const AGENT_DATA_DOMAINS = [
  "channel_metadata",
  "video_metadata",
  "channel_analytics",
  "video_analytics",
  "asset_metadata",
  "content_proposal_metadata",
  "operations_workspace_files",
  "competitor_intelligence",
  "experiment_history",
  // Phase 11 -- the one path string per channel/device, never anything inside that folder.
  "channel_workspace_path",
  // Phase 14 -- generation sessions, jobs and their output files (paths + provenance; never a credential).
  "media_generation_jobs",
  // Factory Operator access -- named local paths and their value on this device, never anything inside them.
  "logical_path_values",
  // BL-215 -- the worker log: which of the channel's videos/playlists a channel agent wrote to, when, and the outcome.
  "worker_actions",
] as const;
export type AgentDataDomain = (typeof AGENT_DATA_DOMAINS)[number];

/**
 * Capabilities named in the owner's own spec (§14) that this interface is designed to eventually
 * expose, once their underlying data domain exists. Returned by `get_capabilities` so an agent can distinguish
 * `CAPABILITY_NOT_AVAILABLE` ("this is a real, planned extension point, not a typo or a
 * hallucinated tool name") from a capability id that simply does not exist at all. This is a
 * plain, static, human-maintained list -- never inferred from `FUTURE_PHASES.md` automatically, to
 * avoid a stale doc silently changing agent-visible behavior.
 *
 * `query_market_intelligence`/`query_competitors` (Phase 9's own two reserved names) moved out of
 * this list 2026-09-26 (Phase 9 slice 4, `docs/roadmap/plans/PHASE_9_SLICE_4_PLAN.md`) -- both are
 * now real, implemented capabilities under `AGENT_CAPABILITIES`'s `market_intelligence` domain.
 * `create_experiment_proposal` moved out the same way 2026-09-29 (Phase 10 slice 2,
 * `docs/roadmap/plans/PHASE_10_SLICE_2_PLAN.md`) -- now real, under the `decision_engine` domain.
 * Replaced here by `create_hypothesis` -- `FUTURE_PHASES.md` §6's own "Agent integration"
 * paragraph names hypothesis-proposing as an intended agent capability, but slice 2 deliberately
 * scoped its one reserved name (`create_experiment_proposal`) narrowly and left hypothesis
 * creation, evidence auto-linking, and outcome/retrospective recording all human-only for now
 * (see that slice's own plan §2's "explicitly out of scope" list).
 */
export const PLANNED_FUTURE_CAPABILITIES = ["create_hypothesis"] as const;
export type PlannedFutureCapability = (typeof PLANNED_FUTURE_CAPABILITIES)[number];

export type SystemCapabilities = {
  /** The product's own release version (`package.json`), for a human/agent comparing against
   * release notes -- not itself an authorization signal. */
  productVersion: string;
  /** This interface's own version (see `AGENT_API_VERSION`'s doc comment). */
  agentApiVersion: string;
  capabilities: AgentCapabilityDescriptor[];
  dataDomains: AgentDataDomain[];
  actionClasses: readonly PermissionClass[];
  /** What THIS caller/agent is actually granted today -- always a subset of `actionClasses`,
   * currently always equal to `GRANTED_PERMISSIONS`. Kept as its own field (not inferred from
   * `actionClasses`) so a future per-agent-identity permission model can populate it without
   * changing this shape. */
  grantedPermissions: readonly PermissionClass[];
  plannedFutureCapabilities: readonly PlannedFutureCapability[];
  schemaVersions: {
    /** `SCHEMA_CURRENT_VERSION` (`src/lib/db.ts`) -- the local SQLite schema version this
     * running instance is stamped at. An agent comparing this against a cached value can detect
     * "this instance was upgraded since I last looked," per owner spec §4's "relevant schema
     * versions." */
    app: number;
  };
};

// ---------------------------------------------------------------------------
// Slice B -- read-only channel/video context (owner spec §7/§8). Wraps `changesets`' own
// channel/video store (the same local-sync mirror `ai-localization`/`changesets` already read)
// and `ai-localization`'s editorial-profile read -- introduces no new data, no new table, no new
// YouTube call. Analytics, comparable videos, experiment history, and creative assets are
// DELIBERATELY absent from these shapes (owner spec §8: "Allow the caller to request context
// sections instead of always returning everything") -- analytics is its own dedicated slice C
// wrapper; experiments/assets don't exist as subsystems yet (Phase 10 / slice D respectively).
// Never claim a section exists with empty/fabricated content -- omit the field entirely instead.
// ---------------------------------------------------------------------------

export type AgentEditorialProfileContext = {
  version: number;
  targetAudience: string | null;
  toneNotes: string | null;
  terminologyNotes: string | null;
  titleConstraints: string | null;
  descriptionConstraints: string | null;
  updatedAt: string;
};

export type ChannelContext = {
  channelId: string;
  title: string;
  /** ISO instant of the channel's last full sync (`channels.lastSyncedAt`), or `null` if it has
   * never been synced -- never fabricated as "now" or omitted silently. */
  lastSyncedAt: string | null;
  /** BL-118: the date (YYYY-MM-DD, UTC) the channel was created on YouTube; `null` until a sync recorded it (never guessed). */
  channelStartDate?: string | null;
  syncedVideoCount: number;
  /** `null` when the channel has never had one saved -- never a default/invented profile
   * (`AGENTS.md` §B: this repository never authors channel-specific editorial content). */
  editorialProfile: AgentEditorialProfileContext | null;
  /** The channel's own explicitly-tracked language list (`channels.target_languages_json`) --
   * NOT the union with languages that merely have real data (that richer view belongs to the
   * Web UI's own Languages tab, `src/lib/localization/`); this is the raw tracked-language
   * intent, kept simple for an agent-context payload. */
  trackedLanguages: string[];
  /** BL-178 (FO-REQ-0022): the channel's language baseline (Languages -> Language defaults); `null` when neither field is set. */
  languageBaseline?: { defaultLanguage: string | null; defaultAudioLanguage: string | null } | null;
  /** BL-178: synced videos whose own language fields differ from the baseline (only fields the baseline sets; case-insensitive;
   * a missing value deviates). Empty without a baseline. A Batch aligns such a video's `defaultLanguage` when it writes it. */
  languageDeviations?: Array<{ videoId: string; defaultLanguage: string | null; defaultAudioLanguage: string | null }>;
  /** BL-178 part C (FO-REQ-0022 §6): the channel's public or scheduled videos lacking a tracked language -- no title, or no
   * description where the original has one -- measured against the channel's language (the same list as the Languages badge). */
  missingTranslations?: { videoCount: number; byLanguage: Record<string, number>; videos: Array<{ videoId: string; missingLanguages: string[] }> };
};

export type AgentLocalizationEntry = {
  language: string;
  title: string;
  description: string;
};

export type VideoContextSection = "metadata" | "localizations";

export type VideoMetadataContext = {
  videoId: string;
  channelId: string;
  title: string;
  description: string;
  publishedAt: string;
  privacyStatus: string;
  defaultLanguage: string | null;
  defaultAudioLanguage: string | null;
  /** ISO instant of this video's own last sync -- see `ChannelContext.lastSyncedAt`'s own note on
   * why this is never fabricated. */
  lastSyncedAt: string;
  /** FO-REQ-0015 item 6: the stored length in seconds and YouTube's `liveBroadcastContent`; null when unknown. */
  durationSeconds: number | null;
  liveBroadcastContent: string | null;
  /** FO-REQ-0056: YouTube's `snippet.tags` as of the last sync (`[]` = none); null = not read yet (synced before tags were stored). */
  tags: string[] | null;
  /** BL-282: the video's content format (`shorts` | `live` | `regular`); null = unknown, never guessed. */
  contentFormat?: "shorts" | "live" | "regular" | null;
};

export type VideoContext = {
  videoId: string;
  channelId: string;
  /** Which sections were actually included, echoing the caller's own (possibly narrowed)
   * request back -- lets a caller confirm it got what it asked for, not a silently-different
   * default set. */
  includedSections: VideoContextSection[];
  metadata?: VideoMetadataContext;
  localizations?: AgentLocalizationEntry[];
};

// ---------------------------------------------------------------------------
// Slice C -- analytics interface (owner spec §9): "Create agent-oriented analytics queries rather
// than exposing raw database access... Every result must include metric definitions, period,
// dimensional filters, sample/coverage information where meaningful, data freshness." Wraps
// `src/lib/analytics/`'s own already-existing `getChannelOverview`/`listMetrics` service functions
// unchanged (AGENTS.md §D) -- this module adds no new metric collection, no new table, no new
// YouTube call of its own. "The exact metrics must follow the ACTUAL data currently collected. Do
// not invent unavailable metrics" (owner spec §9) -- `METRIC_DEFINITIONS` below covers exactly the
// metric-name literals `src/lib/analytics/contracts.ts` already defines (`ANALYTICS_METRIC_NAMES`/
// `CHANNEL_OVERVIEW_METRIC_NAMES`), never a name invented here.
// ---------------------------------------------------------------------------

export type MetricDefinition = {
  name: string;
  description: string;
  unit: "count" | "minutes" | "seconds" | "ratio" | "rate_percent";
};

/**
 * What this response can and cannot tell the caller about how current the underlying data is
 * (owner spec §24: "Expose timestamps and freshness... Do not silently trigger expensive or
 * quota-heavy refreshes on every context request"). Deliberately does NOT compute a precise
 * per-date coverage report inline (that would mean re-running `getDataQualityReport`'s own work on
 * every analytics query) -- `note` points the caller at the existing `analytics_data_quality`
 * tool/capability for that level of detail instead of duplicating it here.
 */
export type AnalyticsFreshness = {
  source: "live_youtube_analytics_api" | "local_collected_data";
  /** ISO instant this response was generated -- when `source` is the live API, this IS the
   * effective freshness (the call just happened); when `source` is a local read, this is only
   * "when we looked," not "when the data was collected" (see `note`). */
  asOf: string;
  note: string;
};

type ChannelTotals = { views: number; estimatedMinutesWatched: number; subscribersGained: number; subscribersLost: number };

export type ChannelAnalyticsContext = {
  channelId: string;
  /** BL-118: the date (YYYY-MM-DD, UTC) the channel was created; null until a sync recorded it. */
  channelStartDate?: string | null;
  granularity?: "day" | "week" | "month";
  /** BL-118: `week`/`month` summed buckets (then `daily` is empty); null for `day`. */
  buckets?: Array<{
    periodStart: string;
    periodEnd: string;
    calendarDays: number;
    partialBucket: boolean;
    views: number;
    estimatedMinutesWatched: number;
    subscribersGained: number;
    subscribersLost: number;
  }> | null;
  /** BL-118: whether the comparison period existed; `predates_channel` => `previousTotals` is null. */
  previousPeriod?: { status: "full" | "partial" | "predates_channel"; note: string };
  period: { startDate: string; endDate: string; previousStartDate: string; previousEndDate: string };
  /** `getChannelOverview` accepts no dimensional filter beyond `period` (no `videoId`/
   * `metricNames`) -- always an empty object here. Present for shape-parity with
   * `VideoAnalyticsContext.filters` and to satisfy owner spec §9's "every result must include...
   * dimensional filters" literally even when there are none to report. */
  /** BL-282: `contentFormat` when one was asked (the answer then holds that format only). */
  filters: { contentFormat?: "shorts" | "live" | "regular" | "unknown" };
  /** BL-282: what the daily rows and totals hold -- every format together (`all_formats`) or the one asked for. */
  totalsScope?: "all_formats" | "shorts" | "live" | "regular" | "unknown";
  byFormat?: Record<"shorts" | "live" | "regular" | "unknown", { currentTotals: ChannelTotals; previousTotals: ChannelTotals | null }> | null;
  formatCoverage?: {
    status: "ok" | "unavailable";
    reason: "not_collected" | "partially_collected" | "query_failed" | null;
    source: "local_collected_data" | "live_youtube_analytics_api" | null;
    coveredRanges: Array<{ startDate: string; endDate: string }>;
    errorCode?: string | null;
  };
  unknownFormatVideos?: number | null;
  metricDefinitions: MetricDefinition[];
  freshness: AnalyticsFreshness;
  /** FACT: one row per day, as collected/reported -- never zero-filled to hide a real gap beyond
   * what `getChannelOverview` itself already zero-fills (see that function's own doc comment). */
  daily: Array<{ date: string; views: number; estimatedMinutesWatched: number; subscribersGained: number; subscribersLost: number }>;
  /** DERIVED METRIC: a sum over `daily`, not a directly-observed value. */
  currentTotals: { views: number; estimatedMinutesWatched: number; subscribersGained: number; subscribersLost: number };
  /** DERIVED METRIC, over the immediately-preceding period of equal length (see
   * `getChannelOverview`'s own `computePreviousPeriod`). */
  previousTotals: { views: number; estimatedMinutesWatched: number; subscribersGained: number; subscribersLost: number } | null;
  /** Phase 13 slice 13.7: true when the current and previous periods straddle YouTube's 2026-08-27
   * view-counting change, so the two totals are not like-for-like (an additive field). */
  viewCountingChangeInComparison: boolean;
};

export type VideoAnalyticsContext = {
  channelId: string;
  period: { startDate: string | null; endDate: string | null };
  filters: { videoId: string | null; metricNames: string[] | null; contentFormat?: "shorts" | "live" | "regular" | "unknown" };
  metricDefinitions: MetricDefinition[];
  freshness: AnalyticsFreshness;
  /** FACT: raw already-collected rows, exactly as `analyticsCore.listMetrics` returns them --
   * never aggregated/derived here (an agent that needs a sum/average computes it itself from
   * these rows, per owner spec §9: "Provide raw-enough structured data for independent agent
   * reasoning. Do not only return pre-written human summaries"). */
  rows: Array<{ videoId: string; metricDate: string; metricName: string; metricValue: number; contentFormat?: "shorts" | "live" | "regular" | null }>;
  /** BL-282: per format (no `contentFormat` asked): distinct videos and sums of the additive count metrics. */
  byFormat?: Partial<Record<"shorts" | "live" | "regular" | "unknown", { videos: number; totals: Record<string, number> }>>;
  unknownFormatVideos?: number;
  /** Echo of the requested layout; present only when the caller asked for one. */
  format?: "long" | "wide";
  /** Only with `format: "wide"` (then `rows` is empty): one row per video per day, a column per metric, `null` where a metric has no row that day. */
  wideRows?: Array<Record<string, string | number | null>>;
};
