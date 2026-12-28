/**
 * The app-wide shared kernel (architecture audit 2026-10-01, M1): `DomainError` and the one
 * `DomainErrorCode` union, schema/parse helpers, the id generator, and the credential reference
 * types. Previously lived inside the `video-metadata` FEATURE module, which made 30+ modules --
 * including both YouTube gateways -- depend on a feature (an 8-module dependency knot). Moved here
 * verbatim; `src/lib/video-metadata/contracts.ts` re-exports every name unchanged.
 */
import { randomUUID } from "node:crypto";
import { z, type ZodError, type ZodType } from "zod";

export function createIdGenerator() {
  return () => randomUUID();
}

export type CredentialRef =
  | { userId: string }
  | {
      accessToken: string;
      refreshToken?: string;
      tokenExpiry?: number;
      scope?: string;
    };

export type DomainErrorCode =
  | "unauthorized"
  // BL-251 (REMOTE_ACCESS_PLAN.md): access from the owner's other devices over Tailscale.
  | "remote_access_disabled"
  | "remote_access_locked"
  | "remote_access_mac_only"
  | "remote_access_bad_password"
  | "validation_failed"
  // BL-206 (GPU_STATS_PLAN.md AC-GS-08): a request whose fields are each valid but do not fit together (e.g. from after to).
  | "invalid_request"
  | "target_language_unresolvable"
  | "not_found"
  | "transcript_unavailable"
  | "generation_failed"
  | "update_failed"
  | "AUTH_CALLBACK_INVALID"
  | "AUTH_REFRESH_TOKEN_MISSING"
  | "AUTH_USER_NOT_FOUND"
  | "AUTH_SCOPE_INSUFFICIENT"
  | "WRITE_CHANNEL_REQUIRED"
  | "WRITE_CHANNEL_MISMATCH"
  | "WRITE_CHANNEL_UNRESOLVED"
  | "CHANNEL_NOT_ACTIVE"
  // BL-287 (ADR 0079): a draft channel id where a YouTube channel is needed; a draft id the registry does not know.
  | "CHANNEL_NOT_BOUND"
  | "DRAFT_CHANNEL_NOT_FOUND"
  | "change_not_approvable"
  | "batch_invalid_selection"
  | "batch_not_found"
  | "batch_already_running"
  | "send_nothing_to_send"
  | "send_merge_conflicts"
  | "send_untitled_translations"
  | "send_unpaired_language_move"
  | "request_not_claimable"
  | "duplicate_target_in_row"
  | "send_already_in_progress"
  | "ledger_row_not_found"
  | "ledger_invalid_transition"
  | "video_locked"
  | "attempt_already_resolved"
  | "attempt_already_active"
  | "change_approval_invalid"
  | "default_language_missing"
  | "backup_item_failed"
  | "backup_infrastructure_unavailable"
  | "live_writes_disabled"
  | "data_api_reads_disabled"
  // Phase 13 (docs/roadmap/plans/PHASE_13_PLAN.md): the RSS feed and Wikipedia read categories.
  | "youtube_feed_reads_disabled"
  | "youtube_feed_invalid_channel"
  | "youtube_feed_unavailable"
  | "wikipedia_reads_disabled"
  | "wikipedia_unavailable"
  | "reporting_reads_disabled"
  | "reporting_report_malformed"
  | "reporting_job_not_found"
  | "reporting_download_rejected"
  | "analytics_reads_disabled"
  | "analytics_data_current"
  | "content_format_unavailable"
  | "youtube_quota_exceeded"
  | "quota_insufficient"
  | "quota_unknown"
  | "provider_not_configured"
  | "generation_invalid_target_language"
  | "generation_no_proposals"
  | "encryption_key_not_configured"
  | "device_secret_unreadable"
  | "hf_token_missing"
  | "hf_token_invalid"
  | "hf_gate_not_accepted"
  | "github_unavailable"
  // BL-252 (ADR 0068): the social gateway (cross-posting).
  | "social_not_configured"
  | "social_approval_stale"
  | "social_account_mismatch"
  | "social_posting_disabled"
  | "social_https_required"
  | "social_unavailable"
  | "social_token_invalid"
  | "social_rate_limited"
  | "social_request_rejected"
  | "github_token_missing"
  | "github_token_invalid"
  | "github_token_forbidden"
  // BL-231 (WEEKLY_BUILD_BUTTON_PLAN.md): the factory's weekly build cannot run on this computer now (details.code says why),
  // a build job is already running, or the factory script failed / answered something unreadable.
  | "weekly_build_unavailable"
  | "weekly_build_job_running"
  | "weekly_build_failed"
  | "weekly_build_bad_dates"
  // BL-267 (ADR 0073 §7, owner O7): «Собрать неделю по шаблону» -- NO_TEMPLATE: no template in force; REFUSED: the job's own
  // refusal (details.code: no_template | week_has_plan | outside_horizon | job_running).
  | "weekly_build_no_template"
  | "weekly_build_refused"
  | "runtime_repo_private_needs_token"
  | "runtime_repo_not_visible_to_token"
  | "media_runtime_incompatible"
  | "media_runtime_not_ready"
  | "media_no_network_volume"
  | "media_runtime_activation_disabled"
  | "media_container_stuck"
  | "capability_not_supported"
  | "endpoint_not_allowed"
  | "connection_disabled"
  | "no_fields_to_update"
  | "publish_at_requires_private"
  | "publish_at_already_published"
  | "publish_at_too_soon"
  // BL-182 stage 2: approving release-package uploads.
  | "upload_package_not_ready"
  | "upload_package_changed"
  | "upload_already_queued"
  // BL-192: the owner's own release package (Content → «Публикация» → «Новый пакет»).
  | "package_no_workspace"
  | "package_workspace_unavailable"
  | "package_folder_invalid"
  | "package_file_invalid"
  | "package_no_video"
  | "package_no_thumbnail"
  // BL-225 stage 2 (owner msg 3511 answer 4): the chosen thumbnail is over 2 MB, or is not a JPEG/PNG -- refused when the package is made.
  | "package_thumbnail_too_large"
  | "package_thumbnail_not_image"
  | "package_duration_unknown"
  | "package_no_baseline"
  | "package_title_empty"
  | "package_exists"
  | "package_held"
  | "publishing_settings_changed"
  // BL-279 (owner TG 4963/4964): the channel's publishing settings were never saved in YT Manager -- no upload is queued with the
  // built-in defaults (WWE went up as Music with captions off); a category fix needs the category itself saved.
  | "publishing_settings_not_saved"
  | "upload_daily_limit"
  // Owner msg 2753: a package's tags and the channel's own tags together pass YouTube's 500 characters (details.video).
  | "upload_tags_too_long"
  | "video_details_conflict"
  | "device_unavailable"
  | "deletion_targets_default_language"
  | "divergent_document_lineage"
  | "crdt_conflict_open"
  | "channel_not_connected"
  // Phase 7 (Agent Operations Interface, docs/AGENT_OPERATIONS_INTERFACE.md) -- structured
  // errors an external operational agent needs to make a deterministic decision on, per that
  // document's own §27 "Failure behavior" requirement. Shared here (not a separate error type)
  // so every domain module's existing DomainError handling (toolErrorResult, CLI serializeError,
  // API route catch blocks) already knows how to surface these without new plumbing.
  | "CAPABILITY_NOT_AVAILABLE"
  | "DATA_NOT_SYNCED"
  | "ANALYTICS_STALE"
  | "CHANNEL_NOT_AUTHORIZED"
  | "ASSET_NOT_AVAILABLE"
  | "CONTENT_PROPOSAL_NOT_AVAILABLE"
  | "INVALID_CONTEXT_REQUEST"
  | "DRAFT_VALIDATION_FAILED"
  | "APPROVAL_REQUIRED"
  | "EXECUTION_NOT_AUTHORIZED"
  // Phase 7 slice I (owner spec §3/§30, operations-workspace path surfacing). Distinct from
  // "not configured" (which is not an error -- see `OperationsWorkspaceListResult`/
  // `OperationsWorkspaceFileResult`'s own `configured: false` discriminant): these two cover the
  // "configured, but something about the actual request/directory is wrong" cases.
  | "OPERATIONS_WORKSPACE_UNAVAILABLE"
  | "OPERATIONS_FILE_NOT_AVAILABLE"
  // Phase 11 (docs/roadmap/plans/PHASE_11_PLAN.md) -- per-channel workspace path. INVALID: the
  // operator-supplied path failed set-time validation. CHANNEL_NOT_CONNECTED: the channelId is not
  // one of this installation's connected channels (never "does not exist" vs. "not connected").
  | "CHANNEL_WORKSPACE_PATH_INVALID"
  | "CHANNEL_WORKSPACE_CHANNEL_NOT_CONNECTED"
  // BL-272 (review): the path is inside, equal to or around another connected channel's workspace folder on this device.
  | "CHANNEL_WORKSPACE_NESTED"
  // BL-290 (PRODUCER_DRAFT_CREATE_PLAN.md §4, ADR 0079 Amendment 1): the Producer creates a draft channel and its key file.
  | "DRAFT_WORKSPACE_PATH_INVALID"
  | "DRAFT_WORKSPACE_OUTSIDE_ROOT"
  | "DRAFT_WORKSPACE_ROOT_UNKNOWN"
  | "DRAFT_WORKSPACE_RESERVED"
  | "DRAFT_CHANNEL_TITLE_TAKEN"
  | "DRAFT_CHANNEL_LIMIT"
  | "DRAFT_TOKEN_DIR_UNSAFE"
  | "DRAFT_TOKEN_FILE_NAME_INVALID"
  | "DRAFT_TOKEN_FILE_CONFLICT"
  | "DRAFT_TOKEN_FILE_WRITE_FAILED"
  | "DRAFT_CREATE_INCOMPLETE"
  // Phase 14 (docs/roadmap/plans/PHASE_14_PLAN.md) -- remote media generation on RunPod/ComfyUI.
  // NOT_CONFIGURED: no credentials/settings on this device (the feature is simply off, AC-P14-01).
  // GATEWAY_DISABLED: the operator's "Media gateway" toggle is off. CREDENTIALS_INVALID: RunPod or
  // the S3 API rejected the stored key (401/403), or a test call failed. *_UNAVAILABLE: the
  // external service answered with an error or did not answer. SETTINGS_INVALID: a value that is
  // syntactically fine but not in the live catalog / inconsistent (AC-P14-19).
  | "media_generation_not_configured"
  | "media_gateway_disabled"
  | "media_credentials_invalid"
  | "media_settings_invalid"
  | "runpod_api_unavailable"
  | "runpod_forbidden"
  | "runpod_s3_unavailable"
  | "comfyui_unavailable"
  | "comfyui_rejected"
  // Phase 14 slice 2 -- generation sessions (one pod, approved by a human, always terminated).
  | "media_session_not_found"
  | "media_session_conflict"
  | "media_session_invalid_state"
  | "media_daily_cap_reached"
  | "media_session_start_failed"
  // BL-133: no GPU candidate could be placed in the volume's datacenter within the capacity wait.
  | "media_no_capacity"
  // BL-155: every placement landed on a host whose CUDA driver is too old (or with no CUDA device); also a job's errorCode.
  | "media_gpu_host_incompatible"
  // Phase 14 slice 3 -- workflow templates, jobs and the exchange folder.
  | "media_template_not_found"
  | "media_template_invalid"
  | "media_job_not_found"
  | "media_job_invalid_state"
  | "media_job_params_invalid"
  | "media_workspace_unavailable"
  // BL-132 (docs/roadmap/plans/FACTORY_MEDIA_CONTROL_PLAN.md) -- factory control of models, storage, templates, job inputs.
  // HUGGINGFACE_UNAVAILABLE: the Hub did not answer. MODEL_NOT_FOUND: no such repo/revision/file. MODEL_GATED: a gated or
  // private repo (no HF token in this phase). MODEL_HASH_MISMATCH: the requested SHA-256 differs from the Hub's or from the
  // downloaded bytes. VOLUME_FULL: the file is larger than the volume's free space. MODEL_IN_USE: a template uses the file.
  // TEMPLATE_REGISTRY_UNAVAILABLE: the registry folder is not configured/readable on this device. INPUT_UNAVAILABLE: a job
  // input file failed its checks or could not be uploaded.
  | "huggingface_unavailable"
  | "media_model_not_found"
  | "media_model_gated"
  | "media_model_hash_mismatch"
  | "media_volume_full"
  | "media_model_in_use"
  | "media_template_registry_unavailable"
  | "media_input_unavailable"
  // BL-143 (ADR 0029) generation plans: unknown plan; a write on a completed/cancelled plan; a report, job or run that does
  // not fit the plan (stage kind, item, channel, session, template); a plan definition that is not valid as a whole.
  | "plan_not_found"
  | "plan_closed"
  | "plan_mismatch"
  | "plan_invalid"
  // BL-157 (SERVERS_MEDIA_PLAN.md AC-TC-04): the attempt already has a verdict and the request did not say `replace`.
  | "plan_verdict_exists"
  // BL-173 (PLAN_RECHECKS_PLAN.md §2.2/§2.3): a re-check id already used for other content; a re-check that is no longer open.
  | "plan_recheck_exists"
  | "plan_recheck_closed"
  // BL-229 part B (MUSIC_LIBRARY_PLAN.md §3): a verdict's review-form answers -- an id not in the attempt's form, a value of the
  // wrong type, outside 1..10, not one of the options, or a required question left unanswered.
  | "plan_answer_unknown_field"
  | "plan_answer_wrong_type"
  | "plan_answer_out_of_range"
  | "plan_answer_unknown_option"
  | "plan_answer_required"
  // BL-174 (GEMINI_MEDIA_PLAN.md §2.6): Google's Gemini API through the `gemini-media` module.
  | "gemini_disabled"
  | "gemini_key_missing"
  // BL-193 (ADR 0039 §6): an export of the cloud-keys file with no readable key on this computer.
  | "cloud_credentials_not_configured"
  | "gemini_key_invalid"
  | "gemini_payment_required"
  | "gemini_limit_exceeded"
  | "gemini_request_exists"
  | "gemini_job_not_found"
  // BL-220 (RESTART_WHEN_IDLE_PLAN.md AC-RI-07): only the macOS system service can restart itself (launchd starts the next run).
  | "restart_needs_service"
  // BL-228 (SYSTEM_TOPIC_PLAN.md, ADR 0053): the System topic's listening switch outside the Mac service, or without its token/ids.
  | "system_topic_needs_service"
  | "system_topic_incomplete"
  | "system_topic_disabled"
  | "system_topic_request_not_found"
  | "system_topic_request_state"
  // BL-188 stage 2: a Gemini job already sent to Google (or finished) cannot be cancelled.
  | "gemini_cancel_too_late"
  // BL-188 stage 2: an action on another computer's job or session that cannot be sent (the computer, job or session is not
  // in its report, or the job has ended).
  | "media_job_command_invalid"
  | "gemini_input_unavailable"
  | "gemini_workspace_unavailable"
  | "gemini_invalid_params"
  | "gemini_unavailable"
  | "gemini_rate_limited"
  | "gemini_request_rejected"
  // BL-236 (FO-REQ-0050, ADR 0057): speech, the channel voice registry and ElevenLabs.
  | "voice_not_approved"
  | "voice_not_found"
  | "voice_name_taken"
  | "voice_invalid_state"
  | "voice_registry_unavailable"
  | "elevenlabs_disabled"
  | "elevenlabs_key_missing"
  | "elevenlabs_key_invalid"
  | "elevenlabs_payment_required"
  | "elevenlabs_limit_exceeded"
  | "elevenlabs_request_exists"
  | "elevenlabs_job_not_found"
  // BL-300 (ADR 0083): an agent role's file hand-over.
  | "elevenlabs_job_not_done"
  | "elevenlabs_file_too_large"
  | "elevenlabs_output_failed"
  | "elevenlabs_invalid_params"
  | "elevenlabs_input_unavailable"
  | "elevenlabs_workspace_unavailable"
  | "elevenlabs_unavailable"
  | "elevenlabs_rate_limited"
  | "elevenlabs_request_rejected"
  // BL-302 (ADR 0084, GD_VOICE_PLAN.md §3): the GameDesign voice batches.
  | "gamedesign_voice_disabled"
  | "gamedesign_voice_unavailable"
  | "gamedesign_batch_too_large"
  | "gamedesign_pending_limit"
  | "gamedesign_batch_not_found"
  | "gamedesign_batch_request_exists"
  | "gamedesign_batch_invalid_state"
  | "gamedesign_batch_changed"
  | "gamedesign_batch_expired"
  | "gamedesign_voice_slots_ceiling"
  // BL-278 (ADR 0077, VIDIQ_INTEGRATION_PLAN.md): the vidIQ gateway (allowlist, drift, transport) and vidiq-research (switch, key,
  // budget, ledger). `vidiq_tool_error` is a ledger code only (a tool answered isError).
  | "vidiq_disabled"
  | "vidiq_key_missing"
  | "vidiq_key_invalid"
  | "vidiq_tool_not_allowed"
  | "vidiq_tool_missing"
  | "vidiq_schema_drift"
  | "vidiq_args_invalid"
  | "vidiq_cost_changed"
  | "vidiq_annotation_drift"
  | "vidiq_canonical_id_required"
  | "vidiq_rate_limited"
  | "vidiq_unavailable"
  | "vidiq_outcome_unknown"
  | "vidiq_answered_error"
  | "vidiq_result_too_large"
  | "vidiq_budget_exhausted"
  | "vidiq_insufficient_credits"
  | "vidiq_job_unknown"
  | "vidiq_tool_error"
  // BL-278 stage 2: the caller's maxCredits is below the stated cost (refused before the budget); `vidiq_job_failed` /
  // `vidiq_job_expired` are ledger codes only (a poll reported the job failed or expired).
  | "vidiq_max_credits_exceeded"
  | "vidiq_job_failed"
  | "vidiq_job_expired"
  // Review 2026-11-29: a poll of a job that already completed (its result is in the cache under the starting call).
  | "vidiq_job_completed"
  // BL-176 (docs/roadmap/plans/LIVE_STREAMS_PLAN.md) -- VIDEO_REFUSED: a video cannot enter a live-stream rotation (not public,
  // not this channel's, its file missing or unusable); details.reason says which. WORKSPACE_UNAVAILABLE: the channel has no
  // usable workspace folder on this computer. NOT_FOUND: the video is not in the channel's rotation.
  | "live_stream_video_refused"
  | "live_stream_workspace_unavailable"
  | "live_stream_video_not_found"
  // BL-234 (review item 1b): a stream is switched to segments only with at least one selected segment that passed its check.
  | "live_stream_no_ready_segments"
  // BL-234 (re-review): and back to videos only with at least one rotation video that passed its check.
  | "live_stream_no_ready_videos"
  // BL-207 (LIVE_LOCALIZATIONS_PLAN.md AC-LL-10): the channel has no live stream on this computer (nothing to attach translations to).
  | "live_stream_not_found"
  // HOST_UNSUPPORTED: the module can be switched on only on the Mac running as the system service (ADR 0036 §1).
  | "live_streams_host_unsupported"
  // BL-184 (docs/roadmap/plans/STORYBOARD_PLAN.md, ADR 0038) -- storyboards. NOT_FOUND: no storyboard with this id in the
  // channel. COMMENT_NOT_FOUND: no comment with this id in it. FILE_UNAVAILABLE: a keyframe file is not in the channel's exchange
  // folders on this computer (details.keyframeId, reason). CHANNEL_UNAVAILABLE: the channel is not connected here or has no
  // workspace folder. VERSION_NOT_LATEST: an owner action names a version that is no longer the latest (reload).
  // NOT_SUBMITTED: a decision on a version the Operator has not submitted yet.
  | "storyboard_not_found"
  | "storyboard_comment_not_found"
  | "storyboard_render_not_found"
  | "storyboard_file_unavailable"
  | "storyboard_channel_unavailable"
  | "storyboard_version_not_latest"
  | "storyboard_not_submitted"
  // NOT_APPROVED (stage 2, the gate): a first/last-frame video from two different images without an approved storyboard, or one
  // naming a storyboard segment that is not approved or whose keyframes are not the job's frames (details.reason).
  | "storyboard_not_approved"
  // BL-225 (WEEKLY_PUBLISHING_PLAN.md, ADR 0051) -- weekly publishing plans. NOT_FOUND: no plan for the week / no such slot;
  // CHANNEL_UNAVAILABLE: the channel is not connected on this computer; CHANGED: a slot's content differs from what the owner was
  // shown (or a revoke names a slot that is not approved); SLOT_VETOED: an approval names a vetoed slot; SLOT_PAST: the slot's time
  // has passed (it can no longer be approved, vetoed or restored).
  | "publishing_plan_not_found"
  | "publishing_plan_slot_not_found"
  | "publishing_plan_channel_unavailable"
  | "publishing_plan_changed"
  | "publishing_plan_slot_vetoed"
  | "publishing_plan_slot_not_packaged"
  | "publishing_plan_slot_past"
  | "publishing_plan_slot_too_soon"
  // BL-267 (WEEK_TEMPLATE_PLAN.md, ADR 0073): TEMPLATE_NOT_FOUND: no such template version; ALREADY_PUBLISHED: a move of a video that
  // is not private; MOVE_NOT_HERE: a dated video with no finished upload row on this computer; VIDEO_MISSING: YouTube has no such
  // video; MOVE_YOUTUBE_UNAVAILABLE: Live writes or Data API reads are off (a dated video's move writes at once).
  | "publishing_plan_template_not_found"
  | "publishing_plan_already_published"
  | "publishing_plan_move_not_here"
  | "publishing_plan_video_missing"
  | "publishing_plan_move_youtube_unavailable"
  // BL-267 review 2026-11-16: MOVE_YOUTUBE_FAILED: the new date was not read back verified on YouTube -- the plan was not changed (#2);
  // MOVE_UPLOAD_ACTIVE: this computer still uploads the slot's video (#10).
  | "publishing_plan_move_youtube_failed"
  | "publishing_plan_move_upload_active"
  | "release_folder_not_found"
  | "release_folder_ambiguous"
  | "release_folder_name_invalid"
  | "release_folder_target_exists"
  | "release_folder_busy"
  // BL-263 (SHORT_VIDEO_CODE_PLAN.md §6.1, ADR 0071 §4): factory_release_recode's refusals. INVALID: not a V / not a strict S;
  // NOT_SHORT: no « Short» folder or a horizontal frame; TARGET_EXISTS: the S code or a target name is known; BUSY: an upload,
  // cross-post or live rotation uses it (or a step failed and was undone); ELSEWHERE: another computer reports an upload row of it;
  // APPROVAL_STANDING: an owner approval still has an upload or a date to give; ROLLBACK_FAILED: a failed step could not be undone.
  | "release_recode_invalid"
  | "release_recode_not_found"
  | "release_recode_ambiguous"
  | "release_recode_not_short"
  | "release_recode_target_exists"
  | "release_recode_busy"
  | "release_recode_elsewhere"
  | "release_recode_approval_standing"
  | "release_recode_rollback_failed"
  // BL-241 (CLIP_REVIEWS_PLAN.md, ADR 0061) -- clips for review. NOT_FOUND: no such clip in the channel; NOT_PENDING: the clip is
  // decided or withdrawn (details.status); WORKSPACE_UNAVAILABLE: no workspace folder here; FILE_UNAVAILABLE: the path is not a
  // regular file strictly inside the workspace (details.reason); NOT_VIDEO: not .mp4/.webm; DURATION_OUT_OF_RANGE: not 5-2700 s (BL-293; was 5-300 s);
  // PROBE_UNAVAILABLE: the duration cannot be measured here; TOO_MANY_PENDING / DUPLICATE: the queue's limits; FILE_MISSING /
  // FILE_CHANGED: an approval while this computer's copy is not the submitted file.
  | "clip_review_not_found"
  | "clip_review_not_pending"
  | "clip_review_draft_changed"
  | "clip_review_workspace_unavailable"
  | "clip_review_file_unavailable"
  | "clip_review_not_video"
  | "clip_review_duration_out_of_range"
  | "clip_review_probe_unavailable"
  | "clip_review_too_many_pending"
  | "clip_review_duplicate"
  | "clip_review_file_missing"
  | "clip_review_file_changed"
  // BL-272 (ADR 0076): a clip's `approvedImageId` names no image of the channel (IMAGE_NOT_FOUND) or one not approved
  // (IMAGE_NOT_APPROVED, details.status).
  | "clip_review_image_not_found"
  | "clip_review_image_not_approved"
  // BL-272 (ADR 0076) -- master still images for review, as the clips: NOT_FOUND, NOT_PENDING, WORKSPACE_UNAVAILABLE,
  // FILE_UNAVAILABLE (details.reason), NOT_IMAGE (not .png/.jpg/.jpeg, its header another format, unreadable, too large or an odd
  // size), TOO_MANY_PENDING / DUPLICATE / BATCH_FULL (the queue's limits), REQUEST_CONFLICT (a known requestId with another
  // request), FILE_MISSING / FILE_CHANGED (an approval while this computer's copy is not the submitted file).
  | "image_review_not_found"
  | "image_review_not_pending"
  | "image_review_workspace_unavailable"
  | "image_review_file_unavailable"
  | "image_review_not_image"
  | "image_review_too_many_pending"
  | "image_review_duplicate"
  | "image_review_batch_full"
  | "image_review_request_conflict"
  | "image_review_file_missing"
  | "image_review_file_changed"
  // BL-295 (ADR 0080, SCRIPT_SHOT_REVIEW_PLAN.md §2) -- script-by-shot reviews. Submit: WORKSPACE_UNAVAILABLE, FILE_UNAVAILABLE (the
  // source missing, not a regular file or too large), PATH_OUTSIDE (the source or a frame escapes the channel folder: details.shot),
  // CARDS_INVALID (details: index, shot, field), NO_SHOTS (an empty cards file), EMPTY (a text without paragraphs), IMAGE_INVALID (a
  // frame that is not PNG/JPEG by its header or of an odd size: details.shot), DUPLICATE / TOO_MANY_PENDING / REQUEST_CONFLICT. The
  // owner: NOT_FOUND, NOT_PENDING (withdrawn), SHOT_NOT_FOUND, SOURCE_CHANGED (YTM's copy is not the pinned one), IMAGE_CHANGED /
  // IMAGE_MISSING (an «ок» while this computer's frame is not the submitted one), DRAFT_CHANGED (a save on a stale stamp),
  // SCENE_ALREADY_SENT, SCENE_NOT_ALL_OK («Одобрить сцену» with a shot not «ок»), NOTHING_TO_SEND.
  | "script_review_not_found"
  | "script_review_not_pending"
  | "script_review_workspace_unavailable"
  | "script_review_file_unavailable"
  | "script_review_path_outside"
  | "script_review_cards_invalid"
  | "script_review_no_shots"
  | "script_review_empty"
  | "script_review_image_invalid"
  | "script_review_duplicate"
  | "script_review_too_many_pending"
  | "script_review_request_conflict"
  | "script_review_shot_not_found"
  | "script_review_source_changed"
  | "script_review_image_changed"
  | "script_review_image_missing"
  | "script_review_draft_changed"
  | "script_review_scene_already_sent"
  | "script_review_scene_not_all_ok"
  | "script_review_nothing_to_send"
  // BL-296 (ADR 0081, VOICE_CASTING_REVIEW_PLAN.md §2) -- voice castings. Submit: WORKSPACE_UNAVAILABLE, FILE_UNAVAILABLE (a variant
  // missing, outside the channel folder or not a regular file: details.variant, details.reason), NOT_AUDIO (another extension, no
  // audio stream, 1-300 s, 50 MiB), PROBE_UNAVAILABLE (no ffprobe here: fail closed), VARIANT_DUPLICATE (the same file twice),
  // DUPLICATE (the character already waits), TOO_MANY_PENDING, REQUEST_CONFLICT. The owner: NOT_FOUND, NOT_PENDING, VARIANT_NOT_FOUND,
  // FILE_MISSING / FILE_CHANGED (a pick while this computer's file of that variant is not the submitted one).
  | "voice_casting_not_found"
  | "voice_casting_not_pending"
  | "voice_casting_workspace_unavailable"
  | "voice_casting_file_unavailable"
  | "voice_casting_not_audio"
  | "voice_casting_probe_unavailable"
  | "voice_casting_variant_duplicate"
  | "voice_casting_duplicate"
  | "voice_casting_too_many_pending"
  | "voice_casting_request_conflict"
  | "voice_casting_variant_not_found"
  | "voice_casting_file_missing"
  | "voice_casting_file_changed"
  // BL-257 (ADR 0070, PACKAGE_REVIEW_PLAN.md) -- the owner's review of a final release package. NOT_FOUND: no package of the channel
  // with this manifest SHA-256 here; UPLOADED: already on YouTube (nothing to review); NO_SHA256: the manifest states no video
  // `sha256`; VIDEO_MISSING / VIDEO_MISMATCH: this computer's mp4 is not there or does not hash to it; THUMBNAIL_MISSING: no default
  // thumbnail file to approve with; WORKSPACE_UNAVAILABLE: the channel's packages cannot be read here.
  | "package_review_not_found"
  | "package_review_uploaded"
  | "package_review_changes_held"
  | "package_review_required_for_draft"
  | "package_review_no_sha256"
  | "package_review_video_missing"
  | "package_review_video_mismatch"
  | "package_review_thumbnail_missing"
  | "package_review_workspace_unavailable"
  | "package_review_draft_changed"
  | "package_review_issue_unknown"
  // BL-281 stage 3 (ADR 0078 §6): the agents' changes check names a video no release package of the channel names here.
  | "review_changes_video_not_found"
  // BL-246 (ADR 0065, CLIP_REVIEWS_PLAN.md items 11-16): the owner's comment attachments. TOO_MANY: more than 10 in a decision;
  // TOO_LARGE: over 50 MiB; TYPE_NOT_ALLOWED: an extension not on the list; TYPE_MISMATCH: the declared type or the first bytes are
  // not the extension's kind; UPLOAD_*: a staged upload unknown here / of another clip, a piece not continuing it, the arrived file not
  // the browser's (SHA-256), not finished; WRITE_FAILED: the channel folder could not take the files (nothing recorded);
  // NOT_FOUND / MISSING / CHANGED: serving one -- no such attachment (or a stored path outside its decision folder), not on this
  // computer yet, a different file here.
  | "clip_attachment_too_many"
  | "clip_attachment_too_large"
  | "clip_attachment_type_not_allowed"
  | "clip_attachment_type_mismatch"
  | "clip_attachment_upload_unknown"
  | "clip_attachment_upload_offset"
  | "clip_attachment_upload_corrupt"
  | "clip_attachment_upload_incomplete"
  | "clip_attachment_write_failed"
  | "clip_attachment_not_found"
  | "clip_attachment_missing"
  | "clip_attachment_changed"
  // Review #5 (BL-225): a package whose plan slot already has an upload on this computer.
  | "upload_slot_taken"
  // BL-239 (UPLOAD_QUEUE_CONTROL_PLAN.md, ADR 0059) -- the upload queue's control. NOT_FOUND: no upload with that id on this computer
  // for the named channel; NOT_MOVABLE / NOT_CANCELLABLE: the row is not `queued` (it started, finished or was cancelled);
  // QUEUE_CHANGED: a queued row started or was cancelled while the move was made (nothing moved); AUTO_SWITCH_OFF: the Producer adds
  // only on the computer whose automatic-upload switch is on; NO_SHA256: the manifest has no top-level `sha256`; VIDEO_MISMATCH: the
  // video's size or SHA-256 is not the manifest's; SLOT_VETOED: the package's plan slot is vetoed; ALREADY_TRIED: this manifest
  // version already had an upload here that was not a Producer cancel (it stays the owner's).
  | "upload_not_found"
  | "upload_not_movable"
  | "upload_not_cancellable"
  | "upload_queue_changed"
  | "upload_auto_switch_off"
  | "upload_package_no_sha256"
  | "upload_video_mismatch"
  | "upload_slot_vetoed"
  | "upload_already_tried"
  // BL-194 stage 1 (docs/roadmap/plans/VIDEO_COST_PLAN.md, ADR 0040) -- video numbers. NOT_FOUND: no such video of the channel
  // that can be linked (unknown, or cancelled). IN_DISPUTE: two computers reserved the number; nothing is linked to it until the
  // losing computer takes another. WORKSPACE_UNAVAILABLE: the channel is not connected here, or its workspace folder (where the
  // factory's `MMDD Vn` folders are) cannot be read, so no number is given.
  | "video_not_found"
  // BL-255 (ADR 0069): replacing an uploaded video's thumbnail -- the file is not a JPEG/PNG under `04 Videos/` of at most 2 MB;
  // the video is another channel's; this computer's upload of the video has not yet run its own thumbnail step.
  | "thumbnail_file_invalid"
  | "video_not_in_channel"
  | "thumbnail_step_pending"
  // BL-265 (ADR 0072 §5, MEDIA_GATE_PLAN.md §3.4): the packaging fix after upload -- the package has no upload record naming a video;
  // its texts break YouTube's limits; the video is not on YouTube (any more); this computer's upload of it has not finished its
  // read-back; a field differs on YouTube from both what the upload sent and the package (the Producer never overrides one).
  | "package_metadata_not_uploaded"
  | "package_metadata_invalid"
  | "video_missing"
  | "upload_steps_pending"
  | "package_metadata_conflict"
  // Owner TG 4839/4842 (ADR 0072 amendment 1): a package translation differs on YouTube from both the upload and the package -- the
  // whole translations call is refused, for the owner too (no override).
  | "package_localizations_conflict"
  // Review fix 2: the package was re-packaged between the preview and the apply.
  | "package_metadata_manifest_changed"
  // BL-269 (ADR 0074): the captions writer -- the package's captions break a rule (details.reason) or its file is missing; an English
  // track is already there (foreign, or the app's own with another file) and the call is no explicit overwrite; an overwrite finds
  // more than one English track, only a forced one, or a draft; the previewed track is no longer the one to replace; the channel's
  // grant lacks youtube.force-ssl; this computer's upload of the video is still running its steps; the package states no captions.
  | "captions_invalid"
  | "captions_missing"
  | "captions_foreign_track"
  | "captions_own_track_differs"
  | "captions_track_ambiguous"
  | "captions_track_forced"
  | "captions_track_draft"
  | "captions_track_changed"
  | "captions_scope_missing"
  | "captions_step_pending"
  | "captions_upload_unfinished"
  | "captions_not_in_package"
  | "video_in_dispute"
  // BL-263 (ADR 0071 §2): a given S code is already known on the channel (details.source).
  | "video_number_taken"
  // BL-221: «Привязать к видео» -- the number already has its YouTube video, or that video is already another number's.
  | "video_already_linked"
  // BL-221: «Привязать к видео» refused while this computer uploads the number.
  | "video_upload_in_progress"
  | "video_workspace_unavailable"
  | "video_costs_unavailable"
  // Research export (docs/roadmap/plans/RESEARCH_EXPORT_PLAN.md) -- NOT_CONFIGURED: the channel has no workspace folder on this
  // device (the operator sets it in Settings). UNAVAILABLE: the folder (or its exports/ subfolder) failed re-validation at export
  // time. WRITE_FAILED: a file could not be written; nothing from that call is left behind.
  // A Change Set was created but not every one of its changes could be read back (see changesets/services.ts persistChangeSet).
  | "change_set_incomplete"
  // BL-210 (CHANNEL_LOCALIZATIONS_PLAN.md): the channel has no `brandingSettings.channel.defaultLanguage` (set once in YouTube Studio,
  // owner msg 3350); its two default-language fields disagree; YouTube lists an own-language translation differing from the base
  // text; the stored set changed since the owner previewed it. Nothing is written in any case.
  | "channel_default_language_not_set"
  | "default_language_mismatch"
  | "own_language_in_live"
  | "localizations_changed"
  // BL-223 (CHANNEL_BRANDING_PLAN.md, ADR 0050): the stored branding draft changed since the owner previewed it (nothing written);
  // the banner was uploaded but the brandingSettings update failed (the channel keeps its old banner).
  | "branding_changed"
  | "banner_uploaded_not_set"
  // BL-223 review #2: the brandingSettings update succeeded, then the audit or the read-back failed (written, not verified).
  | "written_unverified"
  | "RESEARCH_EXPORT_WORKSPACE_NOT_CONFIGURED"
  | "RESEARCH_EXPORT_WORKSPACE_UNAVAILABLE"
  | "RESEARCH_EXPORT_WRITE_FAILED"
  // BL-292 (COMPETITOR_THUMBNAILS_PLAN.md D6/D8): the competitor ratio is not built; a stored id that is not a video id never reaches a URL.
  | "competitor_ratio_not_available"
  | "invalid_video_id"
  // Phase 12 (docs/roadmap/plans/PHASE_12_PLAN.md) -- channel-bound agent sessions.
  // INVALID: missing/unknown/revoked token (never distinguishes which). CHANNEL_NOT_CONNECTED: the
  // operator tried to issue a token for a channel that is not connected. IDENTITY_MISMATCH: the
  // channel's recorded Google identity does not currently own that channel live. CREDENTIAL_OVERRIDE:
  // an agent session tried to supply its own credentialRef/--userId/--accessToken. OPERATOR_ONLY:
  // an agent session invoked something reserved for the operator.
  | "AGENT_TOKEN_INVALID"
  | "AGENT_TOKEN_CHANNEL_NOT_CONNECTED"
  | "AGENT_TOKEN_IDENTITY_MISMATCH"
  | "AGENT_SESSION_CREDENTIAL_OVERRIDE"
  | "AGENT_SESSION_OPERATOR_ONLY"
  // ADR 0048 (BL-215): a channel-bound agent asked to make something public -- that stays the owner's.
  | "AGENT_PUBLIC_NOT_ALLOWED"
  // BL-216: a channel agent asked to change the privacy of a scheduled video, or of the channel's current live broadcast.
  | "AGENT_SCHEDULE_OWNER_ONLY"
  | "AGENT_LIVE_BROADCAST_OWNER_ONLY"
  // BL-130 (docs/roadmap/plans/AGENT_TOKEN_IMPORT_PLAN.md) -- an operator importing an already-issued
  // token on another device. MALFORMED: not a token of this kind (wrong prefix, length, alphabet).
  // LEGACY_FORMAT: a channel token issued before channel ids were embedded -- reissue it instead.
  // CHANNEL_MISMATCH: the token's embedded channel is not the channel it is being imported into.
  // REVOKED: this device already revoked that token; a revoked token stays revoked here.
  | "AGENT_TOKEN_IMPORT_MALFORMED"
  | "AGENT_TOKEN_IMPORT_LEGACY_FORMAT"
  | "AGENT_TOKEN_CHANNEL_MISMATCH"
  | "AGENT_TOKEN_IMPORT_REVOKED"
  // Owner-reported: the generic "Connection failed" Cloud Connection callback message gave no way
  // to tell "Google rejected the token exchange" (most often: docs/decisions/0008-cloud-connection.md's
  // separate `/api/cloud-connection/callback` redirect URI was never added to the OAuth client's own
  // "Authorized redirect URIs" in Google Cloud Console) apart from every other callback failure.
  | "CLOUD_CONNECTION_TOKEN_EXCHANGE_FAILED"
  // Phase 9 slice 1 (docs/roadmap/plans/PHASE_9_PLAN.md) -- market-research watchlist.
  | "RESEARCH_CHANNEL_ALREADY_WATCHED"
  | "RESEARCH_CHANNEL_NOT_AVAILABLE"
  // Phase 9 slice 9C (docs/roadmap/plans/PHASE_9_SLICE_9C_PLAN.md) -- discovery.
  | "MARKET_INTELLIGENCE_QUOTA_DISABLED"
  | "MARKET_INTELLIGENCE_QUOTA_EXCEEDED"
  | "DISCOVERY_CANDIDATE_NOT_FOUND"
  | "DISCOVERY_CANDIDATE_ALREADY_PROMOTED"
  // Phase 9 slice 9E (docs/roadmap/plans/PHASE_9_SLICE_9E_PLAN.md) -- topics & trends.
  | "TOPIC_NOT_FOUND"
  | "TOPIC_ALREADY_EXISTS"
  | "TOPIC_ASSIGNMENT_ALREADY_EXISTS"
  | "TREND_CANDIDATE_NOT_FOUND"
  // Phase 9 slice 9G, part B (docs/roadmap/plans/PHASE_9_SLICE_9G_PART_B_PLAN.md) -- agent-created
  // research requests.
  | "RESEARCH_REQUEST_NOT_FOUND"
  | "RESEARCH_REQUEST_NOT_PENDING"
  // Agent-created collection requests (docs/decisions/0021-agent-collection-requests.md).
  | "COLLECTION_REQUEST_NOT_FOUND"
  | "COLLECTION_REQUEST_NOT_PENDING"
  // Phase 10 slice 1 (docs/roadmap/plans/PHASE_10_SLICE_1_PLAN.md) -- Decision & Experiment
  // Engine, manual-entry record-keeping foundation.
  | "HYPOTHESIS_NOT_FOUND"
  | "EXPERIMENT_NOT_FOUND"
  | "EXPERIMENT_INVALID_TRANSITION"
  | "EXPERIMENT_NOT_OBSERVABLE"
  // Phase 10 slice 5 (docs/roadmap/plans/PHASE_10_SLICE_5_PLAN.md) -- execution of an approved
  // localization-type experiment via the existing Change Set/Batch pipeline.
  | "EXPERIMENT_NOT_EXECUTABLE"
  | "EXPERIMENT_MUST_USE_EXECUTE"
  | "EXPERIMENT_CHANGE_SET_NOT_FOUND"
  | "EXPERIMENT_CHANGE_SET_CHANNEL_MISMATCH"
  | "EXPERIMENT_CHANGE_SET_TOO_LARGE"
  | "EXPERIMENT_CHANGE_SET_NO_ELIGIBLE_CHANGES"
  // BL-170 (docs/roadmap/plans/EXPERIMENT_ARMS_PLAN.md) -- videos linked to an experiment's arms.
  | "EXPERIMENT_ARM_CHANNEL_REQUIRED"
  | "EXPERIMENT_ARMS_FROZEN"
  | "EXPERIMENT_ARM_VIDEO_NOT_FOUND"
  | "EXPERIMENT_ARM_VIDEO_ALREADY_LINKED"
  | "EXPERIMENT_ARMS_FULL"
  | "EXPERIMENT_ARM_VIDEO_NOT_LINKED"
  // Factory Operator access (docs/roadmap/plans/FACTORY_OPERATOR_ACCESS_PLAN.md) -- logical path
  // registry. NOT_FOUND also covers a name an agent is not allowed to see (indistinguishable).
  // NOT_CONFIGURED_ON_DEVICE: the path exists but has no value on THIS machine.
  | "LOGICAL_PATH_NOT_FOUND"
  | "LOGICAL_PATH_ALREADY_EXISTS"
  | "LOGICAL_PATH_VALUE_INVALID"
  | "LOGICAL_PATH_NOT_CONFIGURED_ON_DEVICE"
  // BL-163 (docs/roadmap/plans/WATCHLIST_HYGIENE_PROPOSALS_PLAN.md §2.C) -- agent proposals the owner approves or rejects.
  | "AGENT_PROPOSAL_NOT_FOUND"
  | "AGENT_PROPOSAL_NOT_PENDING"
  | "AGENT_PROPOSAL_DUPLICATE"
  | "AGENT_PROPOSAL_NOT_APPLICABLE"
  | "AGENT_PROPOSAL_CHANNEL_NOT_ACTIVE"
  // BL-271 (WAIT_TOOLS_PLAN.md §3.2): a wait target whose module cannot be read, and `restart current` with no request.
  | "target_unavailable"
  | "no_restart_request";

export type DomainErrorShape = {
  code: DomainErrorCode;
  message: string;
  details?: unknown;
};

export class DomainError extends Error {
  readonly code: DomainErrorCode;
  readonly details?: unknown;

  constructor({ code, message, details }: DomainErrorShape) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.details = details;
  }
}

/**
 * Structural, not only `instanceof` (Phase 14 slice 6, found live): a core cached on `globalThis` (the media core, built
 * first by `src/instrumentation.ts`) throws the `DomainError` class of ANOTHER Next.js bundle, so a route's own
 * `instanceof DomainError` is false and a 409 became a 500 "internal_error". Name + string code identify it either way.
 */
export function isDomainError(value: unknown): value is DomainError {
  if (value instanceof DomainError) return true;
  return value instanceof Error && value.name === "DomainError" && typeof (value as { code?: unknown }).code === "string";
}

export function formatZodError(error: ZodError) {
  return error.issues.map((issue) => ({
    path: issue.path.join("."),
    message: issue.message,
    code: issue.code,
  }));
}

export function parseWithSchema<T>(schema: ZodType<T>, payload: unknown, context: string): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new DomainError({
      code: "validation_failed",
      message: `Invalid ${context}`,
      details: formatZodError(parsed.error),
    });
  }

  return parsed.data;
}

export function mapUnknownError(error: unknown, fallbackCode: DomainErrorCode): DomainError {
  if (isDomainError(error)) return error;

  return new DomainError({
    code: fallbackCode,
    message: error instanceof Error ? error.message : "Unknown error",
  });
}

export type ResolvedCredentials = {
  credentialRef: CredentialRef;
  accessToken: string;
  refreshToken?: string;
  tokenExpiry?: number;
  scopeSet: Set<string>;
};

/**
 * A real calendar date as YYYY-MM-DD (2026-02-31 and 2026-13-01 are refused, not rolled over). The one definition for tool inputs that
 * take dates (the Producer's upload milestones and portfolio overview, BL-168's stored breakdowns).
 */
export const calendarDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "a date as YYYY-MM-DD")
  .refine((value) => {
    const time = Date.parse(`${value}T00:00:00Z`);
    return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === value;
  }, "not a calendar date");
