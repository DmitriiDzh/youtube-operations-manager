/**
 * Phase 12 (`docs/roadmap/plans/PHASE_12_PLAN.md` §6, AC-P12-08) -- every MCP tool this server can
 * register, classified for channel-bound agent sessions. `createMcpServer` refuses to register a
 * tool that is missing from this table (fails at construction, and the inventory test fails the
 * suite), so a new tool can never silently appear in agent sessions unclassified.
 *
 * - `bound`: available to a channel-bound agent; the per-request agent scope
 *   (`src/lib/agent-session`) plus the tool's own checks confine it to the bound channel.
 * - `operator-only`: never registered in an agent session. Identity/selection switching (hole #1/#2),
 *   and the global operations workspace (owner decision D2: channel folders only). Market tools are
 *   `bound`: their results are narrowed to records assigned to the agent's channel (D1, slice 12.4).
 * - `producer-only` (BL-161): the Producer role's own tools (reads, and BL-163's proposal tools), registered only on its endpoint
 *   (`/api/mcp/producer`), never in a channel session. Which `bound` tools the Producer also gets is the
 *   closed list in `src/mcp/producer-tools.ts`.
 */
export type McpToolClass = "bound" | "operator-only" | "producer-only";

export const MCP_TOOL_CLASSIFICATION: Readonly<Record<string, McpToolClass>> = Object.freeze({
  write_context: "bound",
  write_channel_list: "operator-only",
  write_channel_select: "operator-only",
  whoami: "bound",
  auth_user_select: "operator-only",
  list: "bound",
  transcript: "bound",
  preview: "bound",
  apply: "bound",
  playlist_list: "bound",
  playlist_create: "bound",
  playlist_add_videos: "bound",
  // ADR 0048 (BL-215, owner msg 3384): a delete cannot be undone -- owner-only; a worker makes a playlist private instead.
  playlist_delete: "operator-only",
  playlist_update: "bound",
  playlist_remove_videos: "bound",
  changeset_list: "bound",
  changeset_get: "bound",
  localization_import_preview: "bound",
  changeset_create_from_import: "bound",
  batch_list: "bound",
  batch_get: "bound",
  channel_sync: "bound",
  channel_list: "bound",
  channel_video_list: "bound",
  analytics_list: "bound",
  analytics_overview: "bound",
  analytics_data_quality: "bound",
  analytics_comparable_age: "bound",
  analytics_weekly_reports_list: "bound",
  analytics_weekly_report_get: "bound",
  ai_localization_generate: "bound",
  ai_localization_create_change_set: "bound",
  // BL-232: a draft Change Set moving a localization to another language code -- the agent's own channel only, never approved by it.
  agent_localization_propose_language_move: "bound",
  agent_get_capabilities: "bound",
  agent_get_channel_context: "bound",
  agent_get_video_context: "bound",
  agent_query_channel_analytics: "bound",
  agent_query_channel_reach: "bound",
  agent_get_reporting_status: "bound",
  agent_get_reporting_traffic_sources: "bound",
  agent_get_publishing_calendar: "bound",
  agent_get_video_milestones: "bound",
  agent_get_stored_breakdowns: "bound",
  agent_get_stored_search_terms: "bound",
  agent_get_stored_suggested_sources: "bound",
  agent_get_experiment_results: "bound",
  agent_get_video_comments: "bound",
  agent_query_channel_breakdown: "bound",
  agent_query_video_analytics: "bound",
  agent_list_assets: "bound",
  agent_get_asset_context: "bound",
  agent_get_generation_provenance: "bound",
  agent_create_content_proposal: "bound",
  agent_get_content_proposal: "bound",
  agent_list_content_proposals: "bound",
  agent_register_external_artifact: "bound",
  agent_list_proposal_artifacts: "bound",
  agent_list_operations_files: "operator-only",
  agent_get_operations_file: "operator-only",
  agent_find_comparable_videos: "bound",
  agent_list_asset_performance: "bound",
  agent_get_channel_workspace: "bound",
  agent_list_logical_paths: "bound",
  agent_get_logical_path: "bound",
  agent_export_research_data: "bound",
  query_competitors: "bound",
  query_market_intelligence: "bound",
  query_market_overview: "bound",
  agent_list_market_records: "bound",
  agent_create_market_research_request: "bound",
  agent_create_collection_request: "bound",
  agent_get_collection_request: "bound",
  agent_get_collection_limits: "bound",
  agent_list_hypotheses: "bound",
  agent_get_hypothesis_trail: "bound",
  create_experiment_proposal: "bound",
  // Phase 14 slice 5 -- remote media generation: request/read/jobs only (approve/start/stop are Web-only, never registered).
  agent_list_media_templates: "bound",
  agent_request_media_session: "bound",
  agent_get_media_session: "bound",
  agent_get_media_limits: "bound",
  // BL-143 phase 3: read-only generation plans of the session's channel.
  agent_list_generation_plans: "bound",
  agent_get_generation_plan: "bound",
  agent_create_media_job: "bound",
  agent_get_media_job: "bound",
  agent_cancel_media_job: "bound",
  agent_release_media_session: "bound",
  // BL-215 (ADR 0048): the bound channel's worker log, read-only.
  agent_list_worker_actions: "bound",
  // BL-216 (ADR 0048): private/unlisted on the bound channel's own videos and playlists; public for a playlist only (owner msg 4782).
  agent_set_privacy: "bound",
  // BL-220 (RESTART_WHEN_IDLE_PLAN.md, ADR 0049): restart when idle -- the status, a worker's own hold and its release.
  agent_restart_status: "bound",
  agent_hold_restart: "bound",
  agent_release_hold: "bound",
  // BL-217 (WORKER_CAPABILITIES_PLAN.md stage 3): the Factory Operator's channel tools for the bound channel only (worker-factory-tools.ts).
  agent_plan_get: "bound",
  agent_plan_list: "bound",
  agent_plan_todo: "bound",
  agent_plan_create: "bound",
  agent_plan_import: "bound",
  agent_plan_update: "bound",
  agent_plan_close: "bound",
  agent_plan_report: "bound",
  agent_plan_clone_group: "bound",
  agent_plan_request_recheck: "bound",
  agent_plan_withdraw_recheck: "bound",
  agent_storyboard_get: "bound",
  agent_storyboard_list: "bound",
  agent_storyboard_create: "bound",
  agent_storyboard_update: "bound",
  agent_storyboard_submit: "bound",
  agent_storyboard_reply: "bound",
  agent_storyboard_attach_render: "bound",
  agent_video_create: "bound",
  agent_video_list: "bound",
  agent_video_get_cost: "bound",
  agent_jobs_list: "bound",
  agent_live_get_status: "bound",
  agent_live_map_sources: "bound",
  agent_live_save_localizations: "bound",
  // BL-223 (ADR 0050): the bound channel's branding draft (description, keywords, banner); never an apply.
  agent_channel_get_branding: "bound",
  agent_channel_save_branding: "bound",
  // BL-225 (ADR 0051): the bound channel's weekly publishing plan; saving a draft only, never an approval.
  agent_publishing_plan_save: "bound",
  agent_publishing_plan_get: "bound",
  agent_publishing_plan_list: "bound",
  agent_publishing_template_get: "bound",
  // BL-235: the worker's own channel's publishing coverage (a read).
  agent_publishing_coverage: "bound",
  // BL-227 (ADR 0052): a check report on a change set of the worker's own channel.
  agent_localization_report_checks: "bound",
  agent_localization_requests_list: "bound",
  agent_localization_request_claim: "bound",
  agent_localization_request_complete: "bound",
  agent_localization_request_fail: "bound",
  agent_gemini_get_job: "bound",
  // BL-218 (stage 4): paid work the Operator's way, within the owner's switches and limits, for the bound channel only.
  agent_factory_start_session: "bound",
  agent_factory_get_session: "bound",
  agent_factory_stop_session: "bound",
  agent_factory_create_job: "bound",
  agent_factory_get_job: "bound",
  agent_factory_cancel_job: "bound",
  agent_plan_run_stage: "bound",
  agent_plan_rerun: "bound",
  agent_gemini_get_status: "bound",
  agent_gemini_create_job: "bound",
  // BL-236 (ADR 0057): speech takes for the bound channel (paid, within each provider's switch and limits) and its voices (read).
  agent_speech_get_status: "bound",
  agent_speech_create_job: "bound",
  agent_speech_get_job: "bound",
  agent_voice_list: "bound",
  // BL-271 (ADR 0075): wait until one of the bound channel's operations (or a restart) is final -- a read over pinned deps.
  agent_wait: "bound",
  // BL-281 stage 3 (ADR 0078 §6): the bound channel's package changes check -- a read over pinned deps.
  agent_review_changes_check: "bound",
  // BL-161: the Producer role's own tools.
  producer_get_capabilities: "producer-only",
  producer_list_channels: "producer-only",
  producer_portfolio_overview: "producer-only",
  producer_upload_milestones: "producer-only",
  producer_live_analytics: "producer-only",
  producer_propose: "producer-only",
  producer_list_proposals: "producer-only",
  producer_mark_proposals_done: "producer-only",
  // BL-239 (ADR 0059): the Producer's upload queue tools -- on its endpoint only, never a channel worker's or the factory's.
  producer_upload_queue_list: "producer-only",
  producer_upload_queue_add: "producer-only",
  producer_upload_queue_move: "producer-only",
  producer_upload_queue_cancel: "producer-only",
  producer_video_thumbnail_replace: "producer-only",
  producer_video_metadata_update: "producer-only",
  producer_video_captions_add: "producer-only",
  // BL-267 (ADR 0073 §5): the Producer's weekly-plan tools -- on its endpoint only; the factory and workers get no move or propose tool.
  producer_week_template_get: "producer-only",
  producer_week_template_propose: "producer-only",
  producer_publishing_plan_get: "producer-only",
  producer_publishing_plan_list: "producer-only",
  producer_publishing_plan_move_slot: "producer-only",
  // BL-241 (ADR 0061): the Producer's clip review tools -- on its endpoint only; only the owner decides a clip (Web UI).
  producer_clip_review_submit: "producer-only",
  producer_clip_review_list: "producer-only",
  producer_clip_review_get: "producer-only",
  producer_clip_review_withdraw: "producer-only",
  // BL-272 (ADR 0076): the Producer's master still image review tools -- on its endpoint only; only the owner decides (Web UI).
  producer_image_review_submit: "producer-only",
  producer_image_review_list: "producer-only",
  producer_image_review_get: "producer-only",
  producer_image_review_withdraw: "producer-only",
  // BL-295 (ADR 0080): script-by-shot reviews -- the Producer's only; no channel worker or factory tool reviews scripts.
  producer_script_review_submit: "producer-only",
  producer_script_review_list: "producer-only",
  producer_script_review_get: "producer-only",
  producer_script_review_withdraw: "producer-only",
  // BL-296 (ADR 0081): voice castings -- the Producer's only; no channel worker or factory tool casts voices.
  producer_voice_casting_submit: "producer-only",
  producer_voice_casting_list: "producer-only",
  producer_voice_casting_get: "producer-only",
  producer_voice_casting_withdraw: "producer-only",
  // BL-271 (ADR 0075): the Producer's wait -- uploads and restarts only, on its endpoint only.
  producer_wait: "producer-only",
  // Package playlists (owner TG 4858/4859): a video's playlists on its channel -- a read, on the Producer's endpoint only.
  producer_video_playlists: "producer-only",
  // BL-279 (owner TG 4963/4964): the category fix (a YouTube write, METADATA_WRITE) and the publishing fields check (a read).
  producer_video_category_fix: "producer-only",
  producer_video_publishing_check: "producer-only",
  // BL-278 stage 2 (ADR 0077 decision 8): vidIQ research for the Producer only; never a channel agent or the factory.
  producer_vidiq_tools: "producer-only",
  producer_vidiq_call: "producer-only",
  producer_vidiq_balance: "producer-only",
  // BL-281 stage 3 (ADR 0078 §6): a package's changes check for any of the Producer's channels -- a read on its endpoint.
  producer_review_changes_check: "producer-only",
  // BL-290 (ADR 0079 Amendment 1): the Producer creates draft channels and rotates their keys (never on a channel or factory endpoint).
  producer_draft_channel_create: "producer-only",
  producer_draft_channel_rotate_key: "producer-only",
  // BL-292 (ADR 0019 amendment BL-292): competitor thumbnails into the channel's From YTM folder -- the Producer's endpoint only.
  producer_competitor_thumbnails_export: "producer-only",
});
