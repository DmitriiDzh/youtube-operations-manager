import type { SqlExecutor } from "@/lib/db-backup/contracts";

export type { SqlExecutor };

/**
 * Explicit allowlist of tables that travel in a snapshot (decision 2/2a of this task's plan).
 * Anything NOT in this list is dropped from the scrubbed copy, fail-safe by construction --
 * a future new table is excluded by default unless a reviewer deliberately adds it here (see
 * the acceptance contract's adversarial-review checklist, which specifically calls out this
 * allowlist-vs-denylist choice).
 *
 * Never listed here, and never transferred, under any circumstance:
 *   - `users` (device-local OAuth identity/tokens; re-established per device via sign-in --
 *     see docs/decisions/0002-additive-schema-versioning.md's companion plan, decision 6);
 *   - `ai_connection_credentials` (device-local encrypted secrets, key is per-device);
 *   - `video_execution_locks` / `app_operation_locks` (runtime-only, meaningless off-device);
 *   - `handoff_log` / `recovery_acknowledgements` (this device's own operational bookkeeping);
 *   - `video_metrics_daily` (Phase 8, `docs/roadmap/plans/PHASE_8_PLAN.md` §6 slice 2) -- an
 *     accepted, documented limitation (`docs/ARCHITECTURE.md` §14.7), not an oversight:
 *     collected metrics stay device-local and do not travel with a snapshot/handoff.
 *   - `creative_assets` (Phase 7 slice D, `docs/AGENT_OPERATIONS_INTERFACE.md` §4c) -- same
 *     reasoning as `video_metrics_daily`: a deliberate, accepted, documented limitation
 *     (`docs/TECHNICAL_DEBT.md` RISK-52), not an oversight. A registered asset stays device-local
 *     for now; it does not travel with a snapshot/handoff.
 *   - `cloud_connection` (`docs/decisions/0008-cloud-connection.md`) -- device-local encrypted
 *     Google Cloud OAuth grant, same reasoning as `users`/`ai_connection_credentials`: never
 *     handed off, re-established per device via its own Connect flow.
 *   - `channel_workspaces` (Phase 11, `docs/roadmap/plans/PHASE_11_PLAN.md` §1) -- a per-device,
 *     per-channel LOCAL filesystem path, meaningless on any other machine. Deliberately
 *     device-local by owner-approved design (`docs/roadmap/FUTURE_PHASES.md` §11: "device-local,
 *     never synced"), NOT a RISK-52-style omission -- do not "fix" it by adding it here the way
 *     the Phase 9/10 tables were. Rows are also keyed on the bootstrap `deviceId`, so a row from
 *     another device is invisible even if it arrived some other way.
 *   - `logical_paths` / `logical_path_values` (Factory Operator access,
 *     `docs/roadmap/plans/FACTORY_OPERATOR_ACCESS_PLAN.md` §2.2) -- named local paths and their
 *     per-machine values; meaningless on another machine, and by owner decision (2026-10-05) each
 *     machine configures only its own values. Deliberately device-local, never a RISK-52-style
 *     omission; values are also keyed on the bootstrap `deviceId`.
 *   - `agent_channel_tokens` (Phase 12, `docs/roadmap/plans/PHASE_12_PLAN.md` 12.1) -- per-machine
 *     agent credentials (hashes), device-local by design like `agent_connections`; never a
 *     RISK-52-style omission.
 *   - `factory_agent_tokens` (Factory Operator access, `docs/roadmap/plans/FACTORY_OPERATOR_ACCESS_PLAN.md`
 *     F2) -- the Factory Operator role's agent credential (hash only), device-local by design exactly
 *     like `agent_channel_tokens`; never a RISK-52-style omission.
 *   - Since BL-160 (`docs/roadmap/plans/PRODUCER_ROLE_PLAN.md` §2) the three token tables (with
 *     `producer_agent_tokens`, BL-161) are filled across devices by the `agent-tokens` sync family
 *     (hashes only, per-token rules in `src/lib/agent-token-sync`), never by a snapshot: a snapshot
 *     import must not roll back a revocation made since the snapshot was taken.
 *   - `rules` (auto-add-to-playlist rules, from the project's original pre-rewrite baseline) -- this feature's own
 *     Drizzle definition/UI/API routes were already removed 2026-09-20 (see `src/lib/db.ts`'s
 *     `initializeDatabase` comment); the `CREATE TABLE IF NOT EXISTS rules` statement is
 *     deliberately kept rather than dropped (a subtractive schema change needs its own ADR per
 *     `docs/decisions/0001-additive-idempotent-schema-strategy.md`), but it should never have
 *     kept traveling in a snapshot for a feature that no longer exists -- removed from this list
 *     2026-09-22 (owner instruction, "Правила авто-добавления в плейлисты — можно удалить"),
 *     which also closes RISK-33's `rules.user_id REFERENCES users(id)` scrub hazard
 *     (`docs/TECHNICAL_DEBT.md`).
 *   - `channels` / `videos` -- removed from this list 2026-09-22
 *     (`docs/roadmap/plans/FULL_DEVICE_HANDOFF_MIGRATION_PLAN.md` §2 Category A, M2). Both are
 *     pure caches of the real YouTube API: `upsertChannel`/`upsertVideos` (`src/lib/db.ts`) are
 *     always a fresh keyed upsert from a real `channel_sync`/"Sync now" call -- there is no
 *     local-only write path for either table, so every row's true source of truth is YouTube
 *     itself, never this device's own edits. A new or second device "onboards" this data by
 *     signing in and clicking "Sync now" instead of receiving a copy of it -- functionally
 *     identical to refreshing a stale cache, at the cost of one API round-trip nobody was
 *     avoiding anyway. No CRDT/sync-gateway work needed for either table.
 *   - `change_sets` / `changes` / `channel_editorial_profiles` /
 *     `ai_localization_generation_provenance` / `ai_connections` -- removed from this list
 *     2026-09-23 (M6, `docs/roadmap/plans/FULL_DEVICE_HANDOFF_MIGRATION_PLAN.md` §2 Categories
 *     B/C). All five now propagate continuously via `src/lib/sync-gateway/` (M1/M3/M4) instead of
 *     through an occasional whole-DB snapshot -- keeping them here too would mean two disagreeing
 *     transfer mechanisms for the same data. `ai_connections`' credential half
 *     (`ai_connection_credentials`) was never transferred either way, per the entry above.
 *
 * What remains here after M6 is deliberately narrow: only `schema_meta` (see below) plus the
 * four Category D write-pipeline tables (`batches`/`batch_ledger_rows`/`batch_attempts`/
 * `audit_events`), which CANNOT move to `sync-gateway` -- `docs/decisions/0009-defer-write-pipeline-sync-gateway-migration.md`
 * found they depend on SQL compare-and-set/UNIQUE-constraint primitives (concurrency safety) and
 * an `AUTOINCREMENT` rowid (exact audit ordering), neither of which has a CRDT equivalent. This
 * mechanism's own "explicit, human-decided, atomic whole-copy handoff" shape -- never a live
 * merge -- is exactly the industry-standard answer for a single-writer subsystem that must still
 * move between machines (the same shape LiteFS/Litestream use for SQLite primary failover, and
 * that distributed job schedulers use for lease-based worker handoff): ownership transfers
 * explicitly and atomically, it is never concurrently written from two places at once. Kept
 * deliberately, not by inertia -- see `docs/decisions/0009-defer-write-pipeline-sync-gateway-migration.md`'s
 * follow-up note.
 *
 * `schema_meta` IS included -- the receiving device needs to know what schema version the
 * snapshot's data.db is actually at in order to safely apply migrations to the staged copy
 * before merging (it is not a secret).
 */
export const SNAPSHOT_TRANSFERRED_TABLES = [
  "schema_meta",
  "batches",
  "batch_ledger_rows",
  "batch_attempts",
  "audit_events",
  // Phase 9 (Market Intelligence) tables -- owner decision, Telegram 2026-09-26, verbatim "Да, я
  // бы объединял" ("yes, I would merge/combine them"), recorded in
  // docs/roadmap/plans/PHASE_9_PLAN.md §12 point 5 as RESOLVED the same day, closing this specific
  // instance of RISK-52 (docs/TECHNICAL_DEBT.md): this data must travel with device handoff, not
  // stay device-local, since owner spec §38's "historical public data that is not collected today
  // often cannot be reconstructed later" makes losing it on a device switch a real data-preservation
  // gap, not a cosmetic one. Never implemented until now -- every Phase 9 slice from 9A onward added
  // its own new table without adding it here, silently inheriting the old omit-by-default behavior
  // this list's own fail-safe-by-construction design was meant to prevent (found by advisor review,
  // 2026-09-27, while planning slice 9H part A).
  "research_channels",
  "research_evidence",
  "market_channel_snapshots",
  "market_video_snapshots",
  "market_intelligence_collection_runs",
  "market_discovery_candidates",
  "market_discovery_runs",
  "market_topics",
  "market_topic_assignments",
  "market_trend_candidates",
  "market_trend_evidence",
  "market_research_requests",
  "market_collection_requests",
  // Phase 10 slice 1 (docs/roadmap/plans/PHASE_10_SLICE_1_PLAN.md §5a) -- Decision & Experiment
  // Engine record-keeping. Added from this module's own first commit, not as a later fix pass --
  // RISK-52/RISK-79 already showed every Phase 9 slice from 9A onward repeated this same gap
  // (a new table shipped without being added here) until a dedicated pass caught up. Decision/
  // experiment history is exactly the kind of "cannot be reconstructed later" record that gap's
  // own reasoning applies to. FK order: hypotheses -> experiments -> experiment_outcomes.
  "hypotheses",
  "experiments",
  "experiment_outcomes",
  // BL-170 (docs/roadmap/plans/EXPERIMENT_ARMS_PLAN.md) -- which video is in which arm of an experiment, history of the test like the
  // outcomes; after `experiments` (its FK).
  "experiment_arm_videos",
  // Phase 10 slice 3 (docs/roadmap/plans/PHASE_10_SLICE_3_PLAN.md §6) -- structured evidence
  // references, added from this table's own first commit for the same RISK-52-avoidance reason.
  // FK order: after hypotheses (its own parent), which is already above.
  "hypothesis_evidence",
  // Phase 10 slice 4 (docs/roadmap/plans/PHASE_10_SLICE_4_PLAN.md §4) -- AI-generation provenance,
  // same RISK-52-avoidance reason, same FK order rule (after its own parent, hypotheses).
  "hypothesis_generation_provenance",
  // BL-163 (FO-REQ-0014): proposals to the watchlist and hypotheses -- the owner reviews them on either computer. No FK; after
  // research_channels and hypotheses all the same, which both name.
  "agent_proposals",
  // Phase 12 slice 12.4 (docs/roadmap/plans/PHASE_12_PLAN.md, owner decision D1) -- per-channel
  // assignment of the Phase 9 market records above. Business data, added from its own first commit
  // (the RISK-52 lesson); no FK, so order is irrelevant.
  "channel_record_assignments",
  // Architecture audit 2026-10-01 (M6): the audit trail of real single-video "Details" writes.
  // Previously unclassified and therefore silently dropped on handoff, while the Batch write trail
  // (`audit_events`, above) travels -- the two write audit trails must be treated alike. No FK.
  "video_edit_audit_events",
  // Phase 13 slice 13.8: which Wikipedia articles a topic follows is business data, like the topics
  // themselves (its FK target, market_topics, is above). The page views are a re-fetchable cache.
  "topic_wikipedia_articles",
] as const;

/**
 * Architecture audit 2026-10-01 (M6): EVERY table the schema creates must be classified -- either
 * transferred (`SNAPSHOT_TRANSFERRED_TABLES`) or deliberately device-local (this list, with the
 * reason). A test fails the suite on any table in neither list, so a new table can never again be
 * dropped from handoff by accident (the RISK-52 pattern) or leak by accident.
 */
export const SNAPSHOT_DEVICE_LOCAL_TABLES: Readonly<Record<string, string>> = Object.freeze({
  users: "OAuth identities/tokens -- re-established per device by signing in",
  ai_connection_credentials: "encrypted secrets; the key is per device",
  cloud_connection: "encrypted Google Cloud grant; re-connected per device",
  video_execution_locks: "runtime-only execution locks",
  app_operation_locks: "runtime-only operation lock",
  handoff_log: "this device's own handoff bookkeeping",
  recovery_acknowledgements: "this device's own recovery bookkeeping",
  snapshot_lineage: "this device's own snapshot lineage state",
  video_metrics_daily: "accepted limitation (RISK-52, ARCHITECTURE §14.7): collected metrics stay local",
  analytics_collection_runs: "collection bookkeeping for the local metrics above",
  analytics_freshness_probes: "this device's own hourly measurement of when the Analytics API first returns a day (BL-245); kept 45 days",
  social_post_jobs: "this device's own cross-posting jobs (BL-252); only the computer whose switch is on posts",
  social_accounts: "cross-posting accounts with tokens sealed by this device's key (BL-252); each computer connects its own",
  transferred_change_counters: "this device's own change counters of the transferred tables (BL-270); only tells this device's sync that its data moved",
  clip_review_drafts: "the owner's unsent draft of comments at moments on a clip for review, on the computer he reviews on (BL-293)",
  script_review_drafts: "the owner's unsent marks (ok / return with a comment) on a script review's shots, on the computer he reviews on (BL-295)",
  package_review_drafts: "the owner's unsent draft of timed comments on a release package, on the computer he reviews on (owner TG 4817)",
  vidiq_cache: "this computer's cache of vidIQ answers (at most 30 days); vidIQ's terms forbid redistributing them, and the key lives on this computer only (BL-278 stage 2, ADR 0077 decision 6)",
  media_fingerprints: "this computer's index of its own mp4 fingerprints; the bodies are files on this computer only (BL-281, ADR 0078 §5)",
  media_fingerprint_sources: "which mp4 and packaging each manifest stated when this computer saw it; the baseline for its own comparisons (BL-281, ADR 0078 §5)",
  review_change_diffs: "this computer's cached comparisons of its own fingerprints (BL-281, ADR 0078 §5)",
  draft_channels: "this computer's projection of the draft channel registry; every computer gets the registry through the draft_channels sync family, never a snapshot (BL-287, ADR 0079)",
  vidiq_ledger: "this computer's vidIQ call ledger and credits budget source; the key lives on this computer only (BL-278, ADR 0077, owner TG 4961)",
  review_notify_ledger: "this device's own record of the owner decisions it wrote into the Producer's Inbox (BL-248); each writer keeps its own",
  analytics_weekly_reports: "rebuilt from the device's own local metrics",
  video_milestones: "accepted limitation (RISK-52, same as video_metrics_daily): each computer collects its own channels' milestones (BL-166)",
  video_breakdown_daily: "accepted limitation (RISK-52, same as video_milestones): each computer collects its own channels' breakdowns (BL-168)",
  channel_breakdown_daily: "accepted limitation (RISK-52, same as video_milestones): each computer collects its own channels' breakdowns (BL-168)",
  analytics_breakdown_state: "collection bookkeeping for the local breakdowns above (BL-168), the search terms (BL-169) and the suggesting videos (BL-191) below",
  video_search_terms: "accepted limitation (RISK-52, same as video_milestones): each computer collects its own channels' search terms (BL-169)",
  channel_search_terms_weekly: "accepted limitation (RISK-52, same as video_milestones): each computer collects its own channels' weekly search terms (BL-169)",
  video_suggested_sources: "accepted limitation (RISK-52, same as video_milestones): each computer collects its own channels' suggesting videos (BL-191)",
  channel_suggested_sources_weekly: "accepted limitation (RISK-52, same as video_milestones): each computer collects its own channels' weekly suggesting videos (BL-191)",
  suggested_video_titles: "other channels' video titles looked up by this computer's collection (BL-191); kept at most 30 days, never shipped to another device",
  video_comments: "each computer reads its own channels' comments (BL-171); kept at most 30 days, never shipped to another device",
  video_comment_state: "collection bookkeeping for the local comments above (BL-171)",
  video_comment_channel_state: "collection bookkeeping for the local comments above (BL-171)",
  creative_assets: "accepted limitation (RISK-52)",
  content_proposals: "accepted limitation (RISK-52)",
  content_proposal_artifacts: "accepted limitation (RISK-52), child of content_proposals",
  rules: "retired feature, table kept inert",
  channels: "cache of YouTube; re-synced per device -- its language settings (expected_default_*, target_languages_json) propagate continuously by sync-gateway channel-language-settings instead (BL-178)",
  videos: "cache of YouTube; re-synced per device",
  change_sets: "propagated continuously by sync-gateway instead",
  changes: "propagated continuously by sync-gateway instead",
  channel_editorial_profiles: "propagated continuously by sync-gateway instead",
  ai_localization_generation_provenance: "propagated continuously by sync-gateway instead",
  ai_connections: "propagated continuously by sync-gateway instead",
  channel_workspaces: "per-device local filesystem paths (Phase 11)",
  logical_paths: "per-device registry of named local paths (Factory Operator access, plan F1)",
  logical_path_values: "per-device local filesystem path values of the registry (Factory Operator access, plan F1)",
  agent_channel_tokens: "agent credential hashes (Phase 12); shared between devices by the agent-tokens sync family, never by a snapshot (BL-160)",
  factory_agent_tokens: "Factory Operator agent credential hash (plan F2); shared by the agent-tokens sync family, never by a snapshot (BL-160)",
  producer_agent_tokens: "Producer agent credential hash (BL-161); shared by the agent-tokens sync family, never by a snapshot (BL-160)",
  producer_call_log: "per-device log of the Producer agent's calls (BL-161; v124: a playlist write's target and details)",
  gamedesign_agent_tokens: "GameDesign agent credential hash (BL-300, ADR 0083); shared by the agent-tokens sync family, never by a snapshot",
  gamedesign_call_log: "per-device log of the GameDesign agent's calls (BL-300; the sound job a call named)",
  gamedesign_voice_batches: "per-device GameDesign voice batches awaiting or after the owner's approval (BL-302, ADR 0084); the role's endpoint is on one computer",
  gamedesign_voice_takes: "per-device takes of the GameDesign voice batches and their ElevenLabs jobs (BL-302)",
  worker_action_log: "per-device log of channel agents' YouTube write calls (BL-215)",
  restart_requests: "per-device requests to restart this computer's server when idle, and the last restart (BL-220)",
  restart_holds: "per-device holds that keep this computer's server from restarting (BL-220)",
  system_topic_state: "this computer's System topic settings, switch and relay secret hash (BL-228); only one computer runs it",
  system_topic_commands: "this computer's audit trail of the owner's System topic commands (BL-228)",
  system_topic_outbox: "messages this computer queued for the hub to post in the System topic (BL-228)",
  system_topic_requests: "this computer's one-time paid-call requests and their approval state (BL-228)",
  agent_connections: "retired (ADR 0011), table kept inert",
  agent_capability_zones: "retired (ADR 0011), table kept inert",
  app_settings: "per-device settings and toggles (Live writes, MCP, reads, ...)",
  gateway_call_events: "per-device traffic counters",
  sync_family_status: "this device's own sync-gateway status",
  wikipedia_pageviews_daily: "re-fetchable cache of Wikimedia page views (Phase 13.8)",
  reporting_jobs: "Reporting API job bookkeeping for this device (BL-114); Google is the source of truth",
  reporting_report_files: "ledger of Reporting API files this device downloaded (BL-114)",
  channel_metrics_daily: "accepted limitation (RISK-52, same as video_metrics_daily): collected channel-level daily totals stay local (BL-118)",
  channel_format_metrics_daily: "accepted limitation (RISK-52, same as channel_metrics_daily): collected per-format channel totals stay local (BL-282)",
  channel_format_coverage: "collection bookkeeping of channel_format_metrics_daily on this device (BL-282)",
  analytics_video_history: "collection bookkeeping: how far back each video's daily metrics are collected (BL-118)",
  quota_ledger: "per-device log of YouTube API calls and their quota cost (BL-117); written constantly by every device, shared between devices through per-device files, never a replace-style snapshot",
  reporting_sync_attempts: "last Reporting API sync attempt of this device (BL-114): time, outcome, error text",
  workspace_export_files: "ledger of research export files written on THIS computer (ADR 0019): paths and expiry, meaningless on another device",
  channel_reach_daily: "accepted limitation (RISK-52, same as video_metrics_daily): collected impressions/CTR stay local (BL-114)",
  channel_basic_daily: "Reporting API basic user-activity rows this device downloaded itself (BL-181); each computer downloads its own",
  channel_traffic_source_daily: "Reporting API traffic-source rows this device downloaded itself (BL-181); each computer downloads its own",
  media_credentials: "encrypted RunPod / S3 API keys (Phase 14); the key file is per device, so the row is unreadable anywhere else",
  media_sessions: "generation sessions = pods started by THIS device's server process (Phase 14); the watcher and boot sweep that own them run here only",
  media_workflow_templates: "operator-imported ComfyUI workflow graphs (Phase 14); device-local in this phase",
  media_jobs: "generation jobs of this device's sessions (Phase 14); outputs land in this device's workspace folder",
  media_exchange_files: "ledger of files this device pulled from the network volume into the workspace (Phase 14); paths are meaningless elsewhere",
  media_control_events: "audit of model/template actions on this device (BL-132); each device keeps its own log",
  media_exchange_inputs: "ledger of job input files this device uploaded to the network volume (BL-132); source paths are meaningless elsewhere",
  media_capacity_attempts: "this device's createPod attempts (BL-133 capacity log); about RunPod capacity, not shared state",
  media_gpu_availability_log: "RunPod GPU stock this device read every 15 minutes (BL-172, BL-206); each device keeps its own log",
  media_gpu_availability_snapshots: "one row per GPU availability snapshot this device took (BL-206); part of its own log -- retired by v102 (BL-208), no longer read or written",
  media_gpu_availability_cuda_snapshots: "one row per GPU availability snapshot and CUDA minimum this device took (BL-208, v102); part of its own log",
  generation_plans: "generation plans (BL-143, ADR 0029) are owned by the device whose factory endpoint created them; other devices get a read-only report (phase 2), never a copy",
  generation_plan_results: "results of this device's generation plans (BL-143); they belong to the owning device's plan",
  generation_plan_events: "events of this device's generation plans (BL-143)",
  generation_plan_peer_verdicts: "verdicts given on this device for another device's plans (BL-143 phase 2); they travel in this device's sync report, not in a snapshot",
  media_job_commands_out: "actions given on this device for another device's media jobs or sessions (BL-188); they travel in this device's sync report, not in a snapshot",
  media_job_peer_commands: "the ledger of actions this device received for its own media jobs or sessions (BL-188); it belongs to this device",
  generation_plan_peer_group_notes: "wave notes written on this device for another device's plans (BL-162); they travel in this device's sync report, not in a snapshot",
  generation_plan_verdict_history: "the verdict history of this device's generation plans (BL-157); it belongs to the owning device's plan",
  generation_plan_review_claims: "this device's short-lived 'being reviewed here' claims (BL-157); they travel in this device's sync report, not in a snapshot",
  generation_plan_rechecks: "the re-checks of this device's generation plans (BL-173); they belong to the owning device's plan and travel in its sync report",
  generation_plan_picks: "the owner's picks and \"none fits\" on this device's generation plans (BL-175); they belong to the owning device's plan and travel in its sync report",
  generation_plan_peer_picks: "pick actions given here on another device's generation plans (BL-175); they travel in this device's sync report until that device applies them",
  gemini_credentials: "the encrypted Gemini API key (BL-174); the key file is per device, so the row is unreadable anywhere else",
  device_secrets: "this computer's encrypted typed secrets (BL-199, ADR 0042); the key file is per device, so the rows are unreadable anywhere else",
  gemini_media_jobs: "this device's Gemini image/video jobs (BL-174); their files land in this device's copy of the channel folder",
  // BL-236 (ADR 0057): device-local like the Gemini jobs -- the voices and takes this computer made; their files are in the channel folder.
  channel_voices: "this device's designed voices of a channel and their previews (BL-236); the preview files land in the channel folder",
  elevenlabs_speech_jobs: "this device's ElevenLabs speech takes (BL-236); their files land in this device's copy of the channel folder",
  local_video_cleanup_log: "the release files this device deleted or refused (BL-238); the files were on this device",
  publishing_uploads: "this computer's upload queue (BL-182, ADR 0037): approved release packages and each step's outcome; a package uploads from the computer that has its files",
  video_reservations: "the video numbers THIS computer reserved (BL-194, ADR 0040); the other computers learn them from its video-reservations report, never from a copied database",
  live_streams: "this computer's 24/7 live streams (BL-176, ADR 0036): the owner's intent and the YouTube broadcast ids; a stream runs from this computer only",
  live_stream_videos: "this computer's live-stream rotations (BL-176); the original paths are in this computer's copy of the channel folder",
  live_stream_events: "this computer's live-stream audit trail and history (BL-176)",
  live_stream_sources: "the Operator's map of videos to original files on this computer (BL-176)",
  live_stream_library_segments: "this computer's live-stream selections from the channel's segment library (BL-234); the files are in this computer's copy of the channel folder",
  live_stream_segments: "this computer's live-stream segments (BL-205): the broadcasts of its own stream, recordings and playlist state",
  live_broadcast_analytics: "this computer's YouTube Analytics of its own ended broadcasts (BL-212); pulled where the stream ran",
  live_viewer_samples: "this computer's live-stream viewer samples (BL-211); a stream runs from this computer only",
  channel_localizations: "the channel translations stored on this computer and its last apply (BL-210, ADR 0047); applied to YouTube from this computer only",
  channel_localization_events: "this computer's channel-translations audit trail (BL-210)",
  channel_branding: "the channel branding draft (description, keywords, banner metadata) stored on this computer and its last apply (BL-223, ADR 0050); applied to YouTube from this computer only",
  channel_branding_events: "this computer's channel-branding audit trail (BL-223)",
});

/**
 * Of the transferred tables, these import as a table-level replace (the incoming snapshot is
 * authoritative for application state under Variant A's single-active-device model).
 */
export const SNAPSHOT_REPLACE_ON_IMPORT_TABLES = SNAPSHOT_TRANSFERRED_TABLES.filter((table) => table !== "schema_meta");

export type SnapshotFileEntry = {
  path: string;
  sha256: string;
  sizeBytes: number;
};

export type SnapshotManifest = {
  formatVersion: 1;
  snapshotId: string;
  parentSnapshotId: string | null;
  sourceDeviceId: string;
  generation: number;
  schemaVersion: number;
  createdAt: string;
  files: SnapshotFileEntry[];
  /** Written last, after every file is finalized -- see AC-SNAP-01. */
  complete: boolean;
};

export class SnapshotError extends Error {
  code:
    | "snapshot_incomplete"
    | "snapshot_checksum_mismatch"
    | "snapshot_file_missing"
    | "snapshot_divergent_lineage"
    | "snapshot_manifest_invalid"
    | "snapshot_already_exists"
    | "snapshot_local_changed_during_import"
    | "snapshot_execution_in_flight";
  details?: Record<string, unknown>;

  constructor(code: SnapshotError["code"], message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "SnapshotError";
    this.code = code;
    this.details = details;
  }
}
