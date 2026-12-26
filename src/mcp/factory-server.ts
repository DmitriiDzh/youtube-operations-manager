/**
 * The Factory Operator's MCP server (`docs/roadmap/plans/FACTORY_OPERATOR_ACCESS_PLAN.md` §2.4, slice F3).
 *
 * A server of its own, NOT a subset of `createMcpServer` (`src/mcp/server.ts`): it registers exactly the
 * tools in `FACTORY_TOOL_NAMES`, read-only, and everything it can reach arrives through the injected
 * `FactoryToolDeps` -- this file imports no domain module, no YouTube gateway, no database and no
 * channel-scope state. `src/mcp/factory-server.test.ts` fails the suite if the registered tool names
 * differ from that list, if a channel tool name is registered here, if a factory tool name is
 * classified for channel sessions, or if this file imports anything outside its allowlist.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { DomainError, isDomainError } from "@/lib/shared-domain";
import { looksLikeDraftChannelId } from "@/lib/channel-identity";
import { assertDraftToolOpen, assertOpenToolDraftActive, DRAFT_OPEN_FACTORY_TOOLS } from "./draft-tools";
import { isReportVCode, isStrictSCode, VIDEO_CODE_PATTERN } from "@/lib/shared-video-code";

/**
 * The factory API's own version (independent of the channel agents' `AGENT_API_VERSION`). 1.1.0 (BL-132, ADR 0025): the
 * media tools; 1.2.0 (BL-133, ADR 0026): GPU sessions within the owner's factory limits, jobs in them, the capacity log;
 * 1.3.0 (FO-REQ-0005): media refusals keep their codes (were `internal_error`), delete/adopt a local template, read the
 * factory settings, `targetName` on a pull -- and a pull now
 * lands under the file's base name by default (before: its repo path); files already on the volume stay where they are;
 * 1.4.0 (DEV-MSG-0001 / FO-MSG-0007): `factory_media_start_session` without `releaseWhenDone` follows the owner's setting
 * (before: false);
 * 1.5.0 (BL-143, ADR 0029): generation plans (`factory_plan_*`);
 * 1.6.0 (BL-153, FO-REQ-0008): validator-rejected attempts in the owner's review queue (`reviewRejected`);
 * 1.7.0 (BL-155, FO-REQ-0007): jobs carry `errorCode` (`media_gpu_host_incompatible` when the error says the host's CUDA driver
 * is too old), a start on incompatible hosts fails with `media_gpu_host_incompatible`, release-when-done of a session whose
 * every job failed stops with `all jobs failed (release when done)`, and the settings read shows `gpu.minCudaVersion`;
 * 1.8.0 (BL-157, FO-REQ-0009): `factory_plan_move` moves an active plan to another connected channel (its files checked in
 * that channel's Sent to YTM first, `checkOnly` to check only); the events `plan_moved` and `group_reviewed` (the owner's
 * verdicts finished a wave); the owner's wave note is `groups[].ownerNote` (the factory's stays `note`);
 * 1.9.0 (BL-159, FO-REQ-0011): `factory_media_start_session` takes `minCudaVersion` (a registry template may declare one too),
 * which may only raise the owner's setting; sessions show `minCudaVersion`, `usedMinCudaVersion` and `hostCudaVersion`, a
 * capacity-log `placed` entry shows `hostCudaVersion`, the settings read lists `gpu.cudaVersions`, and a job or plan run whose
 * template needs a newer host CUDA than the session's known host is refused with `media_gpu_host_incompatible`; a start's
 * `templateId` is looked up even when `gpu` is given (an unknown one is `media_template_not_found`); templates list `minCudaVersion`.
 */
// BL-172 (FO-REQ-0016, GPU_AVAILABILITY_PLAN.md): 1.10.0 -- the READ tools factory_media_get_gpu_availability (RunPod's GPU stock and
// price per datacenter now) and factory_media_list_gpu_availability_log (the stored 3-hourly snapshots); nothing else changes.
// BL-173 (FO-REQ-0017, PLAN_RECHECKS_PLAN.md): 1.11.0 -- the WRITE tools factory_plan_request_recheck / factory_plan_withdraw_recheck
// (a rated attempt sent back to the owner as a fixed version or a question), todo.rechecks, progress.rechecksOpen /
// groups[].counts.rechecks / rechecks[] (with currentFile), the events recheck_requested / recheck_answered / recheck_withdrawn and
// owner_verdict.recheckId; a move is refused while a re-check is open, a close withdraws them. Additive.
// BL-174 (GEMINI_MEDIA_PLAN.md §2.7): 1.12.0 -- images (Nano Banana) and video (Veo 3.1) through Google's Gemini API, paid per
// result, within the owner's limits: factory_gemini_get_status (READ), factory_gemini_create_job (WRITE; a dry-run is a read),
// factory_gemini_get_job (READ). Additive.
// BL-175 (FO-REQ-0018 §B-§D, VISUAL_REVIEW_PLAN.md §2.8): 1.13.0 -- the owner's picks ("this one of N") and "none fits" on
// image/video waves: plans/waves take reviewReasons, items pickTarget; markers take an optional region { x, y, r } (a pin);
// progress items gain pickTarget / picks / noneFits / notChosen and waves counts.picked / counts.noneFits; external attempts
// count as accepted; the events owner_pick / owner_unpick / owner_none_fits; group_reviewed counts picked and noneFits. Additive.
// BL-176 (FO-REQ-0019, LIVE_STREAMS_PLAN.md §3.4/§3.11, ADR 0036): 1.14.0 -- live streams: factory_live_get_status (READ: every
// stream on this computer and the ones other computers report, in fixed codes -- never a key, URL or error text) and
// factory_live_map_sources (WRITE, local only: which original file in the channel workspace is which published video; it only
// offers files, the owner builds the rotation and starts streams). Additive.
// BL-179 (FO-REQ-0021, GEMINI_OMNI_PLAN.md): 1.15.0 -- the video model gemini-omni-1.1-flash (text-to-video, first frame, first +
// last frame; priced by Google's token counts); the catalog's video entries gain frames, retiresOn and (Omni)
// usdPerMillionTokens; frames on a Veo model are refused before any call (gemini_invalid_params). Additive.
// BL-184 (FO-REQ-0024, STORYBOARD_PLAN.md §2.6): 1.16.0 -- storyboards reviewed before video: factory_storyboard_create /
// factory_storyboard_update / factory_storyboard_submit / factory_storyboard_reply (WRITE) and factory_storyboard_get /
// factory_storyboard_list (READ). The owner comments, requests changes and approves in the Web UI only. Additive.
// BL-188 (SHARED_MEDIA_JOBS_PLAN.md §2.7, owner msg 2806): 1.17.0 -- factory_jobs_list (READ): every computer's media jobs
// (RunPod and Gemini) in one list, with the computer and its report's age; codes only. The Operator still acts only on this
// computer's jobs. Additive.
// BL-189 (FO-REQ-0025 B, STORYBOARD_TAKES_PLAN.md §2.4): 1.18.0 -- factory_storyboard_attach_render (WRITE): the final file of the
// approved version with the take of each segment it uses, for the owner's verdict; factory_storyboard_get returns `renders`.
// Additive.
// BL-193 (ADR 0039, owner msgs 2864/2867): 1.19.0 -- the Gemini limits are shared by every computer on one Gemini key:
// factory_gemini_get_status's spend gains `account` (every computer on the key), and a create's per-day / per-month check counts the
// other computers' spend (a refusal's details gain `otherComputersUsd` when they spent something). The limits themselves are the
// same on every computer (synced). Additive in shape; a create that fitted this computer alone can now be refused.
// BL-194 stage 1 (VIDEO_COST_PLAN.md §2, ADR 0040): 1.20.0 -- video numbers from YT Manager: factory_video_create (WRITE: the next free
// Vn of a channel, local + synced) and factory_video_list (READ: every computer's numbers, the workspace's MMDD Vn folders, the
// registry and the uploads, with conflicts); an optional videoNumber on factory_media_create_job, factory_gemini_create_job,
// factory_storyboard_create / _update and factory_plan_create / _update; jobs, storyboards and plans show `video`. Stage 3:
// factory_video_get_cost (READ: one video's visual cost -- every RunPod and Gemini run on every computer). Additive.
// BL-180 (owner, Telegram msg 2902): 1.21.0 -- the three Veo 3.1 previews (veo-3.1-generate-preview, -fast-, -lite-) are removed
// from the Gemini catalog: factory_gemini_get_status no longer lists them and factory_gemini_create_job refuses them
// (gemini_invalid_params, field model). The only video model is gemini-omni-1.1-flash. Not additive: a Veo create now fails.
// BL-134 (FO-REQ-0028, ADR 0042): 1.22.0 -- factory_media_pull_model can pull from gated/private Hugging Face repos with the
// owner's read token stored on this computer (never readable through the API): new errors hf_token_missing (a gated repo, no
// token), hf_token_invalid (Hugging Face refused the token), hf_gate_not_accepted (details.repoUrl: accept the conditions there);
// a pull and factory_media_list_models show licenseId / licenseUrl from the repo card; factory_media_get_settings adds
// settings.hfToken "set" | "not set". Additive.
// BL-200 (FO-REQ-0029, ADR 0043): 1.23.0 -- pod runtime profiles: factory_media_list_runtimes / _get_runtime /
// _list_comfy_releases (READ) and factory_media_create_runtime (WRITE: a profile file on the volume; nothing built or charged);
// settings gain activeRuntimeId, factoryMayActivateRuntime, runtimeSourceAllowlist, runtimeTestMaxUsd. factory_media_start_session
// takes runtimeId? (default the active runtime; not built = media_runtime_not_ready before any pod); a session shows runtimeId and
// comfyVersion. factory_media_test_runtime (WRITE: a build if needed (cheapest GPU of the owner list), then a GPU session capped by runtimeTestMaxUsd, the node
// list against every template) and factory_media_activate_runtime (WRITE: a tested runtime, or null, while the owner's switch is
// on); a job or a factory session with templateId whose graph needs a node type the runtime's test did not find is refused with
// media_runtime_incompatible before any pod / upload. Additive (with no active runtime every session runs the built-in ComfyUI,
// as before).
// FO-REQ-0030 (BL-201): 1.24.0 -- a runtime test also checks each template's inputs against the runtime's node definitions
// (/object_info, no generation): test templates gain `invalid` [{ nodeId, classType, input, problem: required_missing |
// unknown_input | bad_value | out_of_range, allowed? }]; a template fails on any but unknown_input (a warning); media_runtime_incompatible
// also carries a template version's `invalid` from the runtime's last test. Additive in shape; a template that passed before can now
// fail its test or be refused.
// FO-REQ-0031 (same release, 1.24.0): a placed pod whose container has not started within settings.capacity.containerStartMinutes
// (default 3) is terminated then and the session is placed again up to containerStuckRetries times (default 1), else it fails with
// media_container_stuck; the capacity log gains result `container_stuck` and, on a placement that got ready, containerSeconds /
// bootSeconds; a session shows startStage (placed | pulling_image | comfy_booting | ready) and stageSince. The same limit ends a
// runtime build pod whose container does not start (built again on a new pod, same retry count).
// BL-205 (FO-REQ-0032, LIVE_SEGMENTS_PLAN.md): 1.25.0 -- factory_live_get_status gains `segments` (this computer's segment
// settings, the running segment, the last 30 days and failure stages; codes only). Additive.
// BL-206 (FO-REQ-0033, GPU_STATS_PLAN.md): 1.26.0 -- factory_media_get_gpu_stats (READ, local, no RunPod call): GPU availability
// per GPU × datacenter (snapshots, inStock, inStockShare, levels, byHourUtc, byWeekday) inside a from/to window with optional
// gpuTypeIds, dataCenterIds, hoursUtc and weekdays, and the sessions' GPU wait (median / p90 by nearest rank, failures apart,
// byCandidates, byGpu, failure reasons, the list with includeSessions); refuses from > to or a window over 90 days with
// invalid_request. The availability log is snapshotted every 15 minutes (was 3 hours; intervalHours 0.25) and stores datacenter
// rows only where the stock is not NONE -- factory_media_list_gpu_availability_log's rows no longer list per-datacenter NONE rows
// from then on (a missing row is NONE); its summary counts NONE as the GPU's snapshots − the other levels, so the numbers stay as
// before, and summary.snapshots is the snapshots taken in the range (the gpu/datacenter filters no longer narrow it). Sessions show
// firstApprovedAt, firstApprovedApproximate and gpuSkipped. Additive except the log's NONE rows.
// BL-207 (LIVE_LOCALIZATIONS_PLAN.md §2 stage 4, ADR 0045): 1.27.0 -- factory_live_save_localizations (WRITE, local only: the
// stream's translations of its title and description, one set per stream, written to every broadcast and segment after Start as
// part of the video settings; replace semantics, {} clears, any refused language refuses the whole call with every refusal in
// details.refused) and factory_live_get_status gains `localizations` (this computer only: the set, warnings and the last step, in
// codes). Additive.
// BL-208 (FO-REQ-0035, GPU_START_FIXES_PLAN.md): 1.28.0 -- factory_media_start_session's answer gains gpuSkipped [{ gpuTypeId, kind
// (stock | config), reason }] from one catalog read at start (null when it could not be read or the request is held); a start whose
// candidates were all skipped for a stock reason waits as waiting_capacity instead of failing; skip reasons name the bound
// ((Settings) / (session)); sessions' and stats' skipped entries carry kind. createPod sends RunPod's numeric gpu.minCudaVersion
// instead of the exact allowedCudaVersions list (hosts reporting CUDA 13.1/13.2 are no longer excluded). The availability log is
// snapshotted at every CUDA minimum in use (the Settings' and the installed templates'); factory_media_list_gpu_availability_log and
// factory_media_get_gpu_stats take an optional minCudaVersion (default: the Settings' minimum), read only that minimum's snapshots,
// echo it and list the minimums present in the range. Additive.
// BL-210 (CHANNEL_LOCALIZATIONS_PLAN.md, ADR 0047): 1.29.0 -- factory_channel_save_localizations (WRITE, local only: a channel's own
// name/description translations, one set per channel, replace semantics, {} clears, any refused language refuses the whole call
// with details.refused; title 1-30 characters, description 1-1000 characters) and factory_channel_get_localizations (READ: the stored
// set, the channel's translations on YouTube read now -- 1 quota unit, no write -- and the last apply in codes). Only the owner's
// «Применить» in the Web UI sends a set to YouTube; no tool reaches it. Additive.
// BL-220 (RESTART_WHEN_IDLE_PLAN.md, ADR 0049; FO-REQ-0038): 1.30.0 -- factory_restart_status (READ: the open restart request, what
// it waits for, the holds, the last restart, the quiet minutes, whether this computer runs as the system service; this call does not
// count as MCP activity for the quiet window), factory_hold_restart (WRITE, local: keep the server from restarting for 1-60 minutes,
// with a reason) and factory_release_hold (WRITE, local: end one of the Operator's own holds; another's is not_found). Additive.
// BL-221 (CONTENT_UX_PLAN.md stage B): 1.31.0 -- factory_video_list's videos gain youtubeVideoId (the YouTube video the number became:
// the folder's Vn_youtube.json, else this computer's upload, else video_registry.csv; null while unknown) and hasVideoFile (the folder
// holds the release video file) and uploading (an upload of the number is queued or running on this computer). A Vn_youtube.json may now also be the owner's link of a video uploaded outside the app
// (result "linked", linkedBy "owner"). Additive.
// BL-223 (CHANNEL_BRANDING_PLAN.md, ADR 0050; FO-REQ-0039): 1.32.0 -- factory_channel_get_branding (READ: the stored draft of the
// channel's description, keywords and banner, the channel on YouTube read now -- 1 quota unit, no write -- and the last apply in
// codes) and factory_channel_save_branding (WRITE, local only: replace semantics, {} clears; the banner a path relative to the
// channel's '99 Data Exchange/Sent to YTM/'; any refused field refuses the whole call with details.refused). Only the owner's
// «Применить» in the Web UI sends the draft to YouTube; no tool reaches it. Additive.
// BL-225 (WEEKLY_PUBLISHING_PLAN.md, ADR 0051; FO-REQ-0040): 1.33.0 -- factory_publishing_plan_save (WRITE, local: the channel's
// weekly plan, synced between the computers), factory_publishing_plan_get / factory_publishing_plan_list (READ). Agents draft;
// only the owner approves, revokes, vetoes and restores slots in the Web UI. Additive.
// BL-227 (LANGUAGES_REVIEW_PLAN.md, ADR 0052; FO-MSG-0025): 1.34.0 -- factory_localization_report_checks (WRITE, local only: a check
// report on a change set -- per (language, field) a verdict pass | warn | fail with its checks, an optional note and back-translation;
// append-only, the newest is current and shown to the owner on the review screen); stage 2 (same release): the owner's translation
// requests -- factory_localization_requests_list (READ), factory_localization_request_claim / _complete / _fail (WRITE, local). A
// request is claimed once (request_not_claimable otherwise) and completed with the change sets made for it. Nothing here approves,
// rejects or sends. Additive.
// BL-229 part B (MUSIC_LIBRARY_PLAN.md §3, ADR 0054 amendment 1; DEV-MSG-0009 / FO-RESP-0044): 1.35.0 -- plans take an optional
// reviewForm { fields } (factory_plan_create / _import / _update, null clears) and waves an optional genre { id, title, color, icon }
// and reviewForm (groups / upsertGroups; absent keeps, null clears); a field is { id, type: yes_no | scale_1_10 | choice, question,
// options? (choice only, 2-10 distinct), required? }, unknown keys inside stripped; field ids unique across the plan's form plus a
// wave's. The owner's verdict carries answers { fieldId: true | false | 1..10 | "<option>" }, shown in owner_verdict events
// (factory_plan_get). Additive.
// BL-230 (PRIVATE_RUNTIME_REPOS_PLAN.md, ADR 0043 amendment 1, owner msg 3689): 1.36.0 -- factory_media_create_runtime checks every
// github.com source on GitHub (ComfyUI's ref and each pack's commit), without a token first; a repository GitHub hides is
// runtime_repo_private_needs_token (no token stored here), runtime_repo_not_visible_to_token (the stored token cannot see it) or
// github_token_invalid / github_token_forbidden (403: no Contents read, or SSO not authorized); an unknown commit is not_found. The owner's GitHub read token is entered in the Web UI only and reaches only
// the runtime build pod; no tool sets, reads or shows it. Additive in shape; a create that passed before can now be refused.
// BL-233 (FO-REQ-0047): 1.37.0 -- factory_live_get_status gains `encoders` (this computer only: each stream encoder's helper
// state, ffmpeg's speed (average since its run began), recentSpeed (the last minute, while an upload runs), bitrate, target bitrate,
// output time and lag behind the clock, lagEstimated) and `upload` (whether an upload here is limited or held for the streams: limit
// none | limited | held, capMbps, guardMinutes, heldSince, heldForChannelId, ceilingReleasedAt, active; null when no upload runner
// runs in this process). Additive.
// BL-234 (FO-REQ-0048, ADR 0056): 1.38.0 -- factory_live_get_status gains `sources` (this computer only: per stream sourceMode
// videos | segments, the library's availability, the selected segments' count / playable count / minutes and, in segments mode, the
// segment playing with its title and the track playing from the sidecar). In segments mode `streams[].playing` is null (a segment is
// not a YouTube video). Only the owner switches the source, in the app: no tool does. Additive.
// BL-235 (owner msgs 3806/3807): 1.39.0 -- factory_publishing_coverage (READ, local): per day from today in the channel's time zone,
// covered | missing_translations | gap -- a day is covered when a video is published or scheduled on it with every tracked
// translation (the same answer as the Content calendar and «План недели»), with asOf (the synced copy's age). Additive.
// BL-236 (FO-REQ-0050, ADR 0057): 1.40.0 -- speech in a channel's designed voices through Gemini TTS or ElevenLabs, one
// provider-neutral surface: factory_speech_get_status (READ), factory_speech_create_job (WRITE, paid; a dryRun is a read),
// factory_speech_get_job (READ); the channel voice registry: factory_voice_list (READ), factory_voice_design (WRITE, paid: a voice from
// a text description, kept as a draft with its previews), factory_voice_pick (WRITE: relays the owner's pick of one preview -- named "pick", not "approve": no factory tool approves for
// anyone, AC-FO-09),
// factory_voice_update (WRITE: rename / archive). Designed voices only -- no tool takes audio. factory_gemini_create_job is unchanged
// (no speech there). Additive.
// BL-240 (owner msg 3998, ADR 0060): 1.41.0 -- factory_publishing_plan_save: slots gain replacesSlotId (the owner's approval of the
// slot also vetoes the replaced one); a vetoed slot without an upload may be removed (its veto outlives it, slot_id_removed); new
// reasons replaces_self / replaces_unknown; slot_vetoed is no longer returned. The plan's slots gain replaces and vetoed.replacedBy.
// Additive.
// BL-242 (owner msgs 4029/4030, ADR 0062): 1.42.0 -- the plan gains approvalStage (packaged | slot, the owner's: no tool sets it) and
// the state planned; a slot's approval gains awaiting_package (the packaged stage: no ready or uploaded package yet, nothing for the
// owner to approve, change it freely) and the slot gains fingerprint; package gains manifestSha256. Additive.
// BL-243 (owner msg 4039, ADR 0063): 1.43.0 -- a slot's statusCode gains video_deleted_on_youtube (status failed): its only package
// names a video the sync found removed on YouTube -- nothing to approve, no date; factory_video_list's videos gain existsOnChannel
// and removedAt (a deleted video still says how far its number got, but existsOnChannel false). Additive.
// BL-253 (FO-REQ-0054, docs/roadmap/plans/ELEVENLABS_SFX_MUSIC_PLAN.md): 1.45.0 -- factory_sfx_create_job and factory_music_create_job
// (ElevenLabs sound effects and music, paid, on the speech switch and limits, counted in credits); factory_speech_get_job returns
// their jobs (kind sfx | music). Additive.
// BL-257 (owner msgs 4514/4516, ADR 0070): 1.46.0 -- factory_publishing_plan_get / _list: a slot's package problems gain
// owner_review_pending / owner_review_returned (the owner reviews the channel's final packages in Media before they are ready) and
// the package gains reviewComment (his return comment: re-package with the change). No factory tool decides. Additive.
// BL-256 (owner msgs 4380/4383): 1.47.0 -- factory_publishing_plan_get / _list: a plan's and a slot's updatedBy may be owner (he moved
// a slot's day or time in the app, which revokes his approval of the old time). Additive.
// BL-261 (owner TG 3521 via the Operator): 1.48.0 -- factory_release_folder_rename (WRITE, local: a release package's folder and this
// computer's upload rows that name it; no YouTube call). Additive.
// BL-263 (PRD-REQ-0194, owner TG 2332/2334/4553/4555, ADR 0071): 1.49.0 -- video codes `V<n>` or `S<n>` (a WWE Short; the number is
// the factory's piece number) everywhere a video number is taken or returned; factory_video_create.video (an S code, reserved as given;
// video_number_taken when known, validation_failed v_numbers_are_given for a V); factory_video_list state recoded + recodedTo, series;
// new WRITE tool factory_release_recode (local: renames a Short's V package to its S code and moves this computer's records; no
// YouTube call) with the release_recode_* errors. Additive.
// BL-263 fix (owner TG 4584): 1.50.0 -- factory_release_recode no longer refuses an owner package-review approval (reason
// package_review gone): the owner's latest review decision is carried to the new manifest before anything changes; the result gains
// review: { carried }; release_recode_busy gains reason review_carry_failed. Additive.
// BL-265 (PRD-REQ-0195 B, ADR 0072): 1.51.0 -- the plan's packages (factory_publishing_plan_get) and the calendar gain `warnings`
// (codes that never block: chapters, test thumbnails -- bundle 2.5.45's split); the owner's package review gates the VIDEO (the mp4's
// sha256 + sizeBytes) only, so a re-package of only its packaging stays ready and a queued upload takes it; factory_release_recode
// copies only a decision made before BL-265 (a media decision follows the V -> S alias without a copy); wake files gain the status
// packaging_comment; upload rows gain the error codes media_changed / package_slot_changed. Additive.
// BL-267 (PRD-REQ-0195 A, owner TG 4569/4575/4630-4636, ADR 0073): 1.52.0 -- factory_publishing_template_get (READ: the channel's
// week template, week-template/1, and matchRules); plan slots gain dating { source, state, position?, heldBy? }, foreignPublishAt and
// movedFrom; updatedBy / movedFrom.by may be producer; factory_publishing_plan_save refuses slot_dated (the slot's video has a date on
// YouTube: only the owner or the Producer moves it); approvalStage is always packaged (retired); the owner approves one slot at a
// time; replacesSlotId holds nothing (no implied veto). Bundle 2.5.48 pins with it. Additive.
// BL-269 (FO-REQ-0055, owner TG 4590/4592/4660, ADR 0074): 1.53.0 -- yt-release-package/2 `captions: [{ language, file, name, sha256 }]`
// (one English .vtt/.srt, name "" allowed) is read and checked: factory_publishing_plan_get / the calendar's packages gain `captions`
// and the blocking problem codes captions_missing / captions_invalid (reason: channel_disabled, not_horizontal, orientation_unknown,
// count, language, name, size, sha256, format); the upload record yt-release-upload/1 gains videoSha256 (or null), videoSizeBytes and
// captions [{ trackId, language, name, sha256, at, by }]. The factory gets no caption-writing tool. Additive.
// BL-271 (WAIT_TOOLS_PLAN.md, ADR 0075; owner TG 3617/3618): 1.54.0 -- factory_wait (READ): block until one operation on this computer
// is final -- upload, media_session (until ready | ended), media_job, gemini_job, speech_job, sound_job, translation_request (until
// finished | claimed), storyboard_review, storyboard_render, restart (id or current) -- or timeoutSeconds passes (default 50, clamped
// 1-240), then answer { target, id, final, outcome, status, snapshot, waitedSeconds, nextCallHint? }; not counted as MCP activity for
// the restart's quiet window; returns at once on a restart or the server stopping. Additive.
// Owner TG 3700 (Google: gemini-omni-1.1-flash routes to 1.2 on 2026-12-03): 1.55.0 -- the video model is gemini-omni-1.2-flash
// (Google's 1.2 prices: video $12 per 1M tokens, 5,792 tokens/s at 720p and 8,688 at 1080p; about $0.07/s and $0.104/s);
// factory_gemini_create_job takes video.durationSeconds as any whole second 3-15 (4/6/8 still valid; with a lastFrame at most 10,
// Google's limit; else gemini_invalid_params, field video.durationSeconds); gemini-omni-1.1-flash stays accepted as a deprecated
// alias -- sent to Google and recorded on the job as gemini-omni-1.2-flash (a 1.1 create now returns job.model 1.2), and a
// replayed requestId of a job created as 1.1 still returns it; factory_gemini_get_status lists only 1.2, its video entries gain
// durationSeconds { min, max, maxWithLastFrame } and aliases. Additive in shape. Owner TG 4789: the default per-job limit is $2
// (was $1), so every clip fits, the largest (1080p 15 s) at about $1.58; a computer with a stored limit (its own or received
// through the shared Gemini settings) keeps it, and at $1 a 720p 15 s clip ($1.06) and 1080p clips of 10 s or more are refused
// with gemini_limit_exceeded per_job until the owner raises it.
// Owner TG 4817 (PACKAGE_REVIEW_PLAN.md AC-TC-08): 1.56.0 -- the plan's packages (factory_publishing_plan_get / _list) gain
// reviewTimedComments [{ atSeconds, time, text }]: the comments the owner bound to moments of the video in package review, sent with
// his standing approval or return; reviewComment also carries the notes of an approval (owner TG 4836) with reviewCommentKind returned |
// returned_timed | approved_notes; the wake file REVIEW-DECISION-package-… gains the section «Timed comments» and, for an approval with
// notes, the line «Notes: Одобрено с замечаниями на будущее» (non-blocking). Owner TG 4846: each timed comment is an ISSUE (id
// `<decisionId>.<n>`) that outlives the package version -- yt-release-package/2 gains the optional `reviewReplies: [{ issueId, status:
// fixed | not_fixed | partly, text, atSeconds? }]` the re-packager writes (read leniently, never a problem); the plan's packages gain
// reviewIssues (thread per issue) and reviewIssueCounts; the wake file gains the section «Issues». No tool added. Additive.
// Owner TG 2756 (via the Producer: "why approve Tropico's plan when we work by the template?"): 1.57.0 -- factory_publishing_plan_get
// / _list (and save's returned plan): a slot the owner-approved week template dates (dating.source template) reads approval
// approved_by_template instead of needs_approval -- nothing waits for the owner, its upload takes the template's date by itself;
// approved stays the owner's own approval only; PLAN_SHAPE now also describes dating and what counts.approved / needsApproval count.
// The dating rule and the upload gate are unchanged (presentation only). A new enum value of an existing field: additive.
// BL-281 stage 3 (REVIEW_CHANGES_PLAN.md §5.5, ADR 0078 §6): 1.58.0 -- factory_review_changes_check (READ, local): a package's changes
// since the owner's last decision on its video (detected segments with their coverage, packaging differences, every reviewChanges
// entry with its problems, state; a draft list tested for that answer only); factory_wait target review_changes; the plan's packages
// gain reviewChanges (counts); yt-release-package/2 documents reviewChanges; problem codes owner_review_changes_uncommented /
// owner_review_changes_checking. Additive. (BL-282 on its own branch takes no Factory bump.)
// BL-287 stage 2 (ADR 0079 §9, DRAFT_CHANNEL_PLAN.md §3.7): 1.59.0 -- factory_list_channels entries gain bound (true for a YouTube
// channel); the owner's active draft channels follow with bound: false and their workspace. Stage 3b (same unreleased version): the
// storyboard tools, factory_review_changes_check and factory_wait accept an active draft id. Stage 4 (same unreleased version): also
// factory_plan_* (not plan_move), factory_gemini_*, factory_speech_*, factory_music/sfx_create_job, factory_voice_*, factory_media
// session and job tools, factory_jobs_list, factory_video_create/list/get_cost, factory_publishing_plan_get/list/save and
// factory_publishing_template_get (every paid gate unchanged); an open tool naming a deleted or unknown draft answers CHANNEL_NOT_ACTIVE.
// Every other tool answers a draft in any …channelId argument with CHANNEL_NOT_BOUND before it runs. Additive.
// BL-291 (FO-REQ-0067, ADR 0057 Amendment 3): 1.60.0 -- factory_speech_create_job gains timestamps? (ElevenLabs only; Gemini refuses
// true): the take is fetched from /with-timestamps and its per-character timing saved next to it as take-1.<ext>.alignment.json
// (format elevenlabs-alignment/1); the job's output gains alignmentPath / alignmentLocalPath, its params timestamps. Additive; without
// the flag the request, the files and the job are exactly as before.
// BL-291 fix (ADR 0057 Amendment 3 note, 2026-12-07): 1.61.0 -- a timed take whose audio is usable is never thrown away over its timing:
// unusable timing from ElevenLabs, or a sidecar that cannot be written, saves the take without a sidecar (done, a plain take's money)
// and its output carries alignmentPath / alignmentLocalPath null and alignmentError (why). Additive (a new optional output field).
// BL-299 (FO-REQ-0071, owner TG 3881 via the Operator): 1.62.0 -- factory_gemini_create_job takes the image model gemini-nano-banana-3
// (Google's pages read 2026-12-12; the same token rates as 2.1, plus 8K at 11,340 tokens = $0.3402) with image.task? generate | layers
// | upscale | svg_layering, image.background? auto | transparent | opaque, image.mimeType? image/png | image/jpeg, image.thinkingLevel?
// minimal | medium | high, image.inputs.baseImage + image.inputs.mask (a mask edit), the aspect ratios 1:4 4:1 1:8 8:1; prompt and
// image.aspectRatio become optional in the shape (an upscale takes neither; every other job still needs both). A job keeps every part
// Google returns (outputs gain part: background | layer | svg | preview | upscaled; inputs gain the roles base_image | mask);
// factory_gemini_get_status's Nano Banana 3 entry gains options. Every other model refuses the new fields. Additive.
// Owner TG 4017 (the Operator's analysis TG 4016, 2026-12-26): 1.63.0 -- "no RunPod network volume" is an expected,
// informational state: factory_media_storage_status answers { storage: { state: "no_network_volume", reason: not_set | not_found,
// volumeId, severity: "info", message, hint } } (a present volume now carries state: "ok"); factory_media_list_models and
// factory_media_list_runtimes answer an empty list plus `volume` (that state) when their S3 listing fails because the volume is
// missing; factory_media_start_session is refused with media_no_network_volume (details { reason, volumeId, hint }) before any
// session or pod. A RunPod network failure stays an error (never reported as "no volume").
export const FACTORY_API_VERSION = "1.63.0";

/** The complete, explicit allowlist of tools. A new name must be added here deliberately, with its test. */
export const FACTORY_TOOL_NAMES = [
  "factory_get_capabilities",
  "factory_list_logical_paths",
  "factory_get_logical_path",
  "factory_list_channels",
  // BL-132 (docs/roadmap/plans/FACTORY_MEDIA_CONTROL_PLAN.md §2.6): models, storage and the template registry.
  "factory_media_storage_status",
  "factory_media_list_models",
  "factory_media_pull_model",
  "factory_media_get_pull",
  "factory_media_cancel_pull",
  "factory_media_delete_model",
  "factory_media_list_templates",
  "factory_media_sync_templates",
  // FO-REQ-0005: local templates the factory may remove or take over, and a read of the owner's factory settings.
  "factory_media_delete_template",
  "factory_media_adopt_template",
  "factory_media_get_settings",
  // BL-200 (FO-REQ-0029, ADR 0043): pod runtime profiles -- ComfyUI and node packs pinned to commits, on the network volume.
  "factory_media_list_runtimes",
  "factory_media_get_runtime",
  "factory_media_list_comfy_releases",
  "factory_media_create_runtime",
  "factory_media_test_runtime",
  "factory_media_activate_runtime",
  // BL-133 (docs/roadmap/plans/FACTORY_GPU_SESSIONS_PLAN.md §2.2/§2.5): sessions it starts itself, jobs in them, the capacity log.
  "factory_media_start_session",
  "factory_media_get_session",
  "factory_media_stop_session",
  "factory_media_create_job",
  "factory_media_get_job",
  "factory_media_cancel_job",
  "factory_media_capacity_log",
  // BL-172 (FO-REQ-0016): GPU stock per datacenter, now and as stored (every 15 minutes since BL-206).
  "factory_media_get_gpu_availability",
  "factory_media_list_gpu_availability_log",
  // BL-206 (FO-REQ-0033): availability and session-wait statistics from the stored data.
  "factory_media_get_gpu_stats",
  // BL-143 (ADR 0029): generation plans.
  "factory_plan_create",
  "factory_plan_import",
  "factory_plan_update",
  "factory_plan_close",
  "factory_plan_get",
  "factory_plan_list",
  "factory_plan_todo",
  "factory_plan_report",
  "factory_plan_run_stage",
  "factory_plan_rerun",
  "factory_plan_clone_group",
  // BL-157 (FO-REQ-0009 §4): a plan moves to another channel.
  "factory_plan_move",
  // BL-173 (FO-REQ-0017): a rated attempt goes back to the owner (a fixed version or a question), and is taken back.
  "factory_plan_request_recheck",
  "factory_plan_withdraw_recheck",
  // BL-174: images and video through Google's Gemini API (no server rented; paid per result, within the owner's limits).
  "factory_gemini_get_status",
  "factory_gemini_create_job",
  "factory_gemini_get_job",
  // BL-236: speech (Gemini TTS / ElevenLabs) and the channel voice registry.
  "factory_speech_get_status",
  "factory_speech_create_job",
  "factory_speech_get_job",
  // BL-253 (FO-REQ-0054): ElevenLabs sound effects and music.
  "factory_sfx_create_job",
  "factory_music_create_job",
  "factory_voice_list",
  "factory_voice_design",
  "factory_voice_pick",
  "factory_voice_update",
  // BL-176: live streams -- their status (read) and the map of videos to their original files (a local write).
  "factory_live_get_status",
  "factory_live_map_sources",
  // BL-207: the stream's title/description translations (a local write).
  "factory_live_save_localizations",
  // BL-210: a channel's own name/description translations -- the stored set and YouTube's (a read), saving the set (a local write).
  "factory_channel_get_localizations",
  "factory_channel_save_localizations",
  // BL-223: a channel's description, keywords and banner -- the draft and YouTube's (a read), saving the draft (a local write).
  "factory_channel_get_branding",
  "factory_channel_save_branding",
  // BL-225: the weekly publishing plan -- saving the draft (a local write, synced), one plan and the list (reads).
  "factory_publishing_plan_save",
  "factory_publishing_plan_get",
  "factory_publishing_plan_list",
  // BL-267: the channel's week template (a read; only the owner approves or edits it, in the Web UI).
  "factory_publishing_template_get",
  // BL-235: which days ahead are covered on YouTube (a video published or scheduled with every tracked translation), a read.
  "factory_publishing_coverage",
  // BL-261: rename a release package's folder under 04 Videos/ (local files and this computer's upload rows; no YouTube call).
  "factory_release_folder_rename",
  // BL-263: recode a WWE Short's package from its V code to its S code (local files and this computer's rows; no YouTube call).
  "factory_release_recode",
  "factory_localization_report_checks",
  "factory_localization_requests_list",
  "factory_localization_request_claim",
  "factory_localization_request_complete",
  "factory_localization_request_fail",
  // BL-184: storyboards -- versions, submitting for the owner's review, answers to the owner's comments; reads.
  "factory_storyboard_create",
  "factory_storyboard_update",
  "factory_storyboard_get",
  "factory_storyboard_list",
  "factory_storyboard_submit",
  "factory_storyboard_reply",
  // BL-189: the final file of an approved version, for the owner's verdict.
  "factory_storyboard_attach_render",
  // BL-188: every computer's media jobs in one read-only list.
  "factory_jobs_list",
  // BL-194: video numbers -- the next free Vn of a channel, and the channel's videos; stage 3: a video's visual cost.
  "factory_video_create",
  "factory_video_list",
  "factory_video_get_cost",
  // BL-220: restart when idle -- the status (a read), holding the restart and ending the Operator's own hold (local writes).
  "factory_restart_status",
  "factory_hold_restart",
  "factory_release_hold",
  // BL-271: wait until one operation on this computer is final (a read; not counted as MCP activity).
  "factory_wait",
  // BL-281 stage 3 (ADR 0078 §6): a package's changes since the owner's last decision (a read; it decides and writes nothing).
  "factory_review_changes_check",
] as const;

/**
 * The tools that change something (owner decision D1: no second approval in the Web UI; each is audited with the actor
 * `factory` and passes the device mutation gate first). Everything else in the list is a read. No tool sets a logical
 * path, a workspace or a token. Since BL-133 (ADR 0026) the factory starts GPU sessions -- approved by itself ONLY within
 * the owner's factory limits, otherwise left pending for the owner -- and runs jobs in the sessions it started.
 */
export const FACTORY_WRITE_TOOL_NAMES = [
  "factory_media_pull_model",
  "factory_media_cancel_pull",
  "factory_media_delete_model",
  "factory_media_sync_templates",
  "factory_media_delete_template",
  "factory_media_adopt_template",
  // BL-200: a new runtime profile (a file on the volume; nothing is built, started or charged), its test (a build and a
  // short GPU session, within the owner's limits) and making it active (only with the owner's switch on).
  "factory_media_create_runtime",
  "factory_media_test_runtime",
  "factory_media_activate_runtime",
  "factory_media_start_session",
  "factory_media_stop_session",
  "factory_media_create_job",
  "factory_media_cancel_job",
  "factory_plan_create",
  "factory_plan_import",
  "factory_plan_update",
  "factory_plan_close",
  "factory_plan_report",
  "factory_plan_run_stage",
  "factory_plan_rerun",
  "factory_plan_clone_group",
  // BL-157 (FO-REQ-0009 §4): a plan moves to another channel.
  "factory_plan_move",
  // BL-173 (FO-REQ-0017): re-checks of rated attempts.
  "factory_plan_request_recheck",
  "factory_plan_withdraw_recheck",
  // BL-174: a paid Gemini job (only within the owner's limits; a dry-run passes no gate).
  "factory_gemini_create_job",
  // BL-236: a paid speech take (a dry-run passes no gate), a paid voice design, the owner's relayed pick, a rename / archive.
  "factory_speech_create_job",
  // BL-253: a paid sound effect or music track (a dry-run passes no gate).
  "factory_sfx_create_job",
  "factory_music_create_job",
  "factory_voice_design",
  "factory_voice_pick",
  "factory_voice_update",
  // BL-176: the map of videos to original files (local only; nothing reaches YouTube, nothing starts a stream).
  "factory_live_map_sources",
  // BL-207: the stream's translations (local only; written to YouTube only by the app after the owner's Start).
  "factory_live_save_localizations",
  // BL-210: a channel's translations (local only; written to YouTube only by the owner's «Применить» in the Web UI).
  "factory_channel_save_localizations",
  // BL-223: a channel's branding draft (local only; written to YouTube only by the owner's «Применить» in the Web UI).
  "factory_channel_save_branding",
  // BL-225: a channel's weekly plan (synced to the other computers; only the owner approves it, in the Web UI).
  "factory_publishing_plan_save",
  // BL-261: a release folder's name (the folder moves; this computer's upload rows follow it).
  "factory_release_folder_rename",
  // BL-263: a Short's code V → S (files, manifest, records and this computer's rows; the others follow the recode alias).
  "factory_release_recode",
  // BL-227: a check report on a change set (synced with the set; only the owner approves or rejects, in the Web UI), and taking,
  // completing or failing the owner's translation request (synced; the sets it produces still wait for the owner).
  "factory_localization_report_checks",
  "factory_localization_request_claim",
  "factory_localization_request_complete",
  "factory_localization_request_fail",
  // BL-184: storyboard versions, submissions and answers (synced to the other computers; nothing is generated or charged).
  "factory_storyboard_create",
  "factory_storyboard_update",
  "factory_storyboard_submit",
  "factory_storyboard_reply",
  // BL-189: the Operator's final file of an approved version (a record; nothing is generated or charged).
  "factory_storyboard_attach_render",
  // BL-194: reserves the next video number of a channel (local and synced; nothing is generated, charged or sent to YouTube).
  "factory_video_create",
  // BL-220: a restart hold and its release (local only; they keep this computer's server from restarting, nothing else).
  "factory_hold_restart",
  "factory_release_hold",
] as const;

/** BL-220: a status poll must not keep the quiet window open forever, so it is not counted as an MCP call (`mcp_tool_calls`). */
// BL-271 (ADR 0075): factory_wait neither -- a long or repeated wait must never keep the quiet window open.
const UNCOUNTED_TOOLS: ReadonlySet<string> = new Set(["factory_restart_status", "factory_wait"]);

export type FactoryChannelEntry = {
  channelId: string;
  title: string;
  /** This device's production-workspace path for the channel, or `configured:false`. */
  workspace: { configured: false } | { configured: true; path: string };
};

/** Everything the factory tools can reach. Wired in `src/app/api/mcp/factory/route.ts`, its channel part in `src/mcp/factory-channel-deps.ts` (BL-217; also used, channel-pinned, by the workers). */
export type FactoryToolDeps = {
  readLogicalPath(input: unknown): Promise<{ name: string; path: string }>;
  listLogicalPaths(): Promise<
    Array<{ name: string; description: string; configured: false } | { name: string; description: string; configured: true; path: string }>
  >;
  listChannels(): Promise<FactoryChannelEntry[]>;
  /** Counts a real tool invocation for the Settings traffic stats (`mcp_tool_calls`). */
  recordOutcome(outcome: "allowed" | "blocked"): Promise<void>;
  /** BL-132: the media core's factory-facing actions (wired in the route; every write is recorded with actor `factory`). */
  media: {
    storageStatus(): Promise<Record<string, unknown>>;
    listModels(): Promise<Record<string, unknown>>;
    pullModel(input: { repoId: string; file: string; folder: string; revision?: string; sha256: string; targetName?: string }): Promise<Record<string, unknown>>;
    getPull(input: { pullId?: string }): Promise<Record<string, unknown>>;
    cancelPull(input: { pullId: string }): Promise<Record<string, unknown>>;
    deleteModel(input: { key: string }): Promise<Record<string, unknown>>;
    listTemplates(): Promise<Record<string, unknown>>;
    syncTemplates(input: { dryRun: boolean }): Promise<Record<string, unknown>>;
    // FO-REQ-0005.
    deleteTemplate(input: { templateId: string }): Promise<Record<string, unknown>>;
    adoptTemplate(input: { templateId: string; newTemplateId: string }): Promise<Record<string, unknown>>;
    getSettings(): Promise<Record<string, unknown>>;
    // BL-200.
    listRuntimes(): Promise<Record<string, unknown>>;
    getRuntime(input: { runtimeId: string }): Promise<Record<string, unknown>>;
    listComfyReleases(): Promise<Record<string, unknown>>;
    createRuntime(input: Record<string, unknown>): Promise<Record<string, unknown>>;
    testRuntime(input: { runtimeId: string; templateIds?: string[]; channelId?: string }): Promise<Record<string, unknown>>;
    setActiveRuntime(input: { runtimeId: string | null }): Promise<Record<string, unknown>>;
    // BL-133.
    startSession(input: { channelId: string; maxMinutes?: number; maxUsd?: number; templateId?: string; gpu?: { candidates: string[]; minVramGb?: number | null; maxPricePerHr?: number | null }; releaseWhenDone?: boolean; planId?: string; minCudaVersion?: string; runtimeId?: string | null }): Promise<Record<string, unknown>>;
    /** BL-218 review: `channelId` (a worker's pinned call only; not in the factory tool's input) filters before the 20-row cut. */
    getSession(input: { sessionId?: string; channelId?: string }): Promise<Record<string, unknown>>;
    endSession(input: { sessionId: string }): Promise<Record<string, unknown>>;
    createJob(input: { sessionId: string; templateId: string; params: Record<string, string | number | boolean>; planId?: string; itemKey?: string; seed?: number; storyboardId?: string; segmentId?: string; videoNumber?: string }): Promise<Record<string, unknown>>;
    getJob(input: { jobId?: string; sessionId?: string }): Promise<Record<string, unknown>>;
    cancelJob(input: { jobId: string }): Promise<Record<string, unknown>>;
    capacityLog(input: { since?: string; gpuTypeId?: string; limit?: number }): Promise<Record<string, unknown>>;
    // BL-172 (FO-REQ-0016 A).
    gpuAvailability(input: { gpuTypeIds?: string[]; dataCenterIds?: string[]; minVramGb?: number; minCudaVersion?: string }): Promise<Record<string, unknown>>;
    gpuAvailabilityLog(input: { since?: string; until?: string; gpuTypeId?: string; dataCenterId?: string; limit?: number; summary?: boolean; minCudaVersion?: string }): Promise<Record<string, unknown>>;
    // BL-206 (FO-REQ-0033).
    gpuStats(input: { from?: string; to?: string; gpuTypeIds?: string[]; dataCenterIds?: string[]; hoursUtc?: { from: number; to: number }; weekdays?: number[]; includeSessions?: boolean; minCudaVersion?: string }): Promise<Record<string, unknown>>;
  };
  /** BL-143 (ADR 0029): the generation plans core; it validates every input strictly itself. */
  plans: {
    create(input: unknown): Promise<Record<string, unknown>>;
    importPlan(input: unknown): Promise<Record<string, unknown>>;
    update(input: unknown): Promise<Record<string, unknown>>;
    close(input: unknown): Promise<Record<string, unknown>>;
    get(input: unknown): Promise<Record<string, unknown>>;
    list(input: unknown): Promise<Record<string, unknown>>;
    todo(input: unknown): Promise<Record<string, unknown>>;
    report(input: unknown): Promise<Record<string, unknown>>;
    runStage(input: unknown): Promise<Record<string, unknown>>;
    rerun(input: unknown): Promise<Record<string, unknown>>;
    cloneGroup(input: unknown): Promise<Record<string, unknown>>;
    move(input: unknown): Promise<Record<string, unknown>>;
    /** BL-173: open a re-check of a rated attempt; withdraw an open one. */
    requestRecheck(input: unknown): Promise<Record<string, unknown>>;
    withdrawRecheck(input: unknown): Promise<Record<string, unknown>>;
  };
  /** BL-174: the Gemini media module (it validates every input strictly itself, and enforces the owner's switch and limits). */
  gemini: {
    getStatus(): Promise<Record<string, unknown>>;
    createJob(input: unknown): Promise<Record<string, unknown>>;
    getJobs(input: unknown): Promise<Record<string, unknown>>;
  };
  /**
   * BL-236 (ADR 0057): speech through Gemini TTS or ElevenLabs (`src/composition/speech.ts`; each provider module validates its
   * input strictly and enforces its owner's switch and limits).
   */
  speech: {
    getStatus(): Promise<Record<string, unknown>>;
    createJob(input: unknown): Promise<Record<string, unknown>>;
    getJobs(input: unknown): Promise<Record<string, unknown>>;
    /** BL-253 (FO-REQ-0054): an ElevenLabs sound effect or music track (the module validates every field and its limits). */
    createSound(kind: "sfx" | "music", input: unknown): Promise<Record<string, unknown>>;
  };
  /** BL-236: the channel voice registry (the module validates every input strictly and checks the voice is the channel's). */
  voices: {
    list(input: unknown): Promise<Record<string, unknown>>;
    design(input: unknown): Promise<Record<string, unknown>>;
    approve(input: unknown): Promise<Record<string, unknown>>;
    update(input: unknown): Promise<Record<string, unknown>>;
  };
  /** BL-176: live streams (the module validates every input strictly itself). */
  live: {
    getStatus(input: { channelId?: string }): Promise<Record<string, unknown>>;
    mapSources(input: { channelId: string; items: Array<{ videoId: string; file: string }> }): Promise<Record<string, unknown>>;
    /** BL-207: replace the stream's translations (the module validates every language; nothing is half-saved). */
    setLocalizations(input: { channelId: string; localizations: Record<string, { title: string; description: string }> }): Promise<Record<string, unknown>>;
  };
  /**
   * BL-210: a channel's own translations (the channel-localizations module validates every language itself). Its Operator surface
   * has no apply: nothing here reaches a YouTube write.
   */
  channelLocalizations: {
    get(input: { channelId: string }): Promise<Record<string, unknown>>;
    save(input: { channelId: string; localizations: Record<string, { title: string; description: string }> }): Promise<Record<string, unknown>>;
  };
  /**
   * BL-223 (ADR 0050): a channel's description, keywords and banner draft (the channel-branding module validates every field
   * itself). Its agent surface has no apply: nothing here reaches a YouTube write. `by`: the Operator, or a channel's worker.
   */
  channelBranding: {
    get(input: { channelId: string }): Promise<Record<string, unknown>>;
    save(input: { channelId: string; description?: string; keywords?: string[]; bannerFile?: string; keepBanner?: boolean }, by?: "factory" | "worker"): Promise<Record<string, unknown>>;
  };
  /**
   * BL-225 (ADR 0051): the weekly publishing plan (the publishing-plans module validates every input strictly itself). Its agents'
   * surface has no decision: nothing here approves, revokes, vetoes or restores a slot. `by`: the Operator, or a channel's worker.
   */
  publishingPlans: {
    save(input: unknown, by?: "factory" | "worker"): Promise<Record<string, unknown>>;
    get(input: unknown): Promise<Record<string, unknown>>;
    list(input: unknown): Promise<Record<string, unknown>>;
    /** BL-267 (ADR 0073 §1): the channel's week template in force, the pending proposal and the match rules -- read-only. */
    templateGet(input: unknown): Promise<Record<string, unknown>>;
  };
  /**
   * BL-235: the shared publishing coverage of a channel (`@/lib/publishing-coverage`, with the channel's zone): the module validates
   * the input strictly itself. A local read.
   */
  publishingCoverage: {
    get(input: { channelId: string; days?: number }): Promise<Record<string, unknown>>;
  };
  /** BL-261: rename a release package's folder (`@/lib/publishing` createReleaseFolderRenameCore; the module checks every rule). */
  releaseFolders: {
    rename(input: { channelId: string; video: string; newName: string; dryRun?: boolean }): Promise<Record<string, unknown>>;
    /** BL-263: recode a Short's package from its V code to its S code (`@/lib/publishing` createReleaseRecodeCore checks every rule). */
    recode(input: { channelId: string; video: string; newCode: string; dryRun?: boolean }): Promise<Record<string, unknown>>;
  };
  /** BL-227 (ADR 0052): check reports on change sets (the localization-review module validates every input itself). `by`: the Operator or a worker. */
  localizationChecks: {
    report(input: unknown, by?: "factory" | "worker"): Promise<Record<string, unknown>>;
    /** Stage 2: the owner's translation requests (the module validates every input itself). */
    listRequests(input: unknown): Promise<Record<string, unknown>>;
    claimRequest(input: unknown, by?: "factory" | "worker"): Promise<Record<string, unknown>>;
    completeRequest(input: unknown, by?: "factory" | "worker"): Promise<Record<string, unknown>>;
    failRequest(input: unknown, by?: "factory" | "worker"): Promise<Record<string, unknown>>;
  };
  /** BL-184: storyboards (the module validates every input strictly itself; every write is the Operator's). */
  storyboards: {
    create(input: unknown): Promise<Record<string, unknown>>;
    update(input: unknown): Promise<Record<string, unknown>>;
    get(input: unknown): Promise<Record<string, unknown>>;
    list(input: unknown): Promise<Record<string, unknown>>;
    submit(input: unknown): Promise<Record<string, unknown>>;
    reply(input: unknown): Promise<Record<string, unknown>>;
    /** BL-189: the final file of the approved version (the route checks each pick against the takes on every computer). */
    attachRender(input: unknown): Promise<Record<string, unknown>>;
  };
  /** BL-194 (ADR 0040): video numbers (the video-projects module validates every input strictly itself). */
  videos: {
    create(input: unknown): Promise<Record<string, unknown>>;
    list(input: unknown): Promise<Record<string, unknown>>;
    /** BL-194 stage 3 (ADR 0041): one video's visual cost on every computer (the video-costs module validates strictly itself). */
    cost(input: unknown): Promise<Record<string, unknown>>;
  };
  /** BL-188: every computer's media jobs, read-only (the pool module filters and bounds them). */
  jobs: {
    list(input: { channelId?: string; source?: "runpod" | "gemini"; mediaKind?: "audio" | "image" | "video"; status?: string; planId?: string; limit?: number }): Promise<Record<string, unknown>>;
  };
  /** BL-220 (ADR 0049): restart when idle, with the Operator as the hold owner `factory` (the module validates every input itself). */
  restart: {
    status(): Promise<Record<string, unknown>>;
    hold(input: { minutes: unknown; reason: unknown }): Promise<Record<string, unknown>>;
    release(input: { holdId: unknown }): Promise<Record<string, unknown>>;
  };
  /**
   * BL-271 (WAIT_TOOLS_PLAN.md §3.2, ADR 0075): the wait core over every target's read (`@/composition/wait-targets`). `scope`: null for
   * the Operator; a channel worker's pinned deps confine every call to its channel (another channel's id answers not_found).
   */
  wait: {
    waitFor(input: unknown, scope: { channelId: string | null }): Promise<Record<string, unknown>>;
  };
  /**
   * BL-281 stage 3 (ADR 0078 §6): the changes check (`@/composition/review-changes-check`; it validates the input itself). Read-only:
   * it never decides, toggles, writes or extracts.
   */
  reviewChanges: {
    check(input: unknown): Promise<Record<string, unknown>>;
  };
  /** The same local gate every mutating channel tool passes (operation lock, recovery mode); throws when not allowed. */
  assertMutationAllowed(): Promise<void>;
};

export type FactoryToolContract = { description: string; inputSchema: z.ZodTypeAny };

export type FactoryServerOptions = {
  /** The verified session of THIS request. Absent means "no valid token": ZERO tools are registered. */
  session?: { tokenId: string; reverify(): Promise<void> } | null;
  connectionEnabled?: boolean;
  /**
   * BL-217 (WORKER_CAPABILITIES_PLAN.md stage 3): instead of registering the tools, hand each one's contract and handler to the
   * caller -- the channel workers' MCP server re-exposes a closed subset under `agent_*` names, with channel-pinned `deps`. The
   * handler is the tool's own (input checks, errors as `{ ok: false, error }`), without this server's token re-check and call
   * counting: the caller's own session wrapper does both. Nothing is registered on this server then.
   */
  collect?: (name: (typeof FACTORY_TOOL_NAMES)[number], contract: FactoryToolContract, handler: (args: unknown) => Promise<ToolResponse>) => void;
};

type ToolResponse = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

/** BL-271: the wait tool's contract text (factory_wait; the workers' agent_wait is the same tool). */
const WAIT_TOOL_TEXT =
  "Wait until ONE operation on this computer is final, without polling (1.54.0): { target, id, channelId?, storyboardId?, until?, timeoutSeconds? (default 50, clamped to 1-240) } -> { target, id (the resolved id), final, outcome, status, snapshot (what the matching get tool shows, minus large fields), waitedSeconds, nextCallHint? }. It reads the target at once (one already final answers immediately), then every 5 s (uploads 10 s; translation requests and storyboards 15 s), and answers ONCE: when the operation is final, or when timeoutSeconds passed (final: false, outcome still_running, the last status -- never an error). Act only on final: true. It also answers early, with final: false: outcome restarting (a restart of this server started), server_stopping (the server is stopping), blocked (an upload paused for auth or live_writes_off: only the owner can fix it), not_in_review (a storyboard draft never submitted). MCP clients kill a call after their own tool timeout (Claude Code: about 60 s unless the server entry sets a higher timeout; Codex: tool_timeout_sec), so keep timeoutSeconds under it; for anything longer use the CLI, run as a background shell command: npm --prefix <app folder> run --silent wait -- <target> <id> [--channel <channelId>] [--storyboard <storyboardId>] [--until <until>] [--timeout <seconds, default 14400>] with this endpoint's token in the environment variable YTOM_TOKEN (or --token-env <VAR>) -- it prints one JSON line when final and exits 0 succeeded, 1 failed, 2 otherwise. Read-only and local: no YouTube call, no write, no paid call; this call does not count as MCP activity for the restart's quiet window. This computer only (another computer's job or upload is not_found).";
const WAIT_TOOL_OUTCOMES =
  "Outcomes: succeeded; failed; partly_failed (a translation request partly_done, or an upload done with an errorCode); cancelled; rejected (a media session the owner rejected); changes_requested (a storyboard or render); expired (a restart request after 24 h); still_running; blocked; not_in_review; restarting; server_stopping. Errors: not_found (no such id here -- or not yours: the same answer), invalid_request (e.g. until on a target that takes none, a missing channelId / storyboardId), target_unavailable (the target's module cannot be read now), no_restart_request (restart current with nothing open; details.serverStartedAt and details.lastRestart).";

/**
 * BL-281 stage 3 (REVIEW_CHANGES_PLAN.md §5.5, ADR 0078 §6): the changes check's contract text -- factory_review_changes_check, the
 * workers' agent_review_changes_check (the same tool) and producer_review_changes_check share it. Contract only (AGENTS.md §B).
 */
export const REVIEW_CHANGES_CHECK_TEXT =
  "The changes of a release package since the owner's last review decision (approved or returned) on its video, checked against the package's reviewChanges -- READ-ONLY: it never decides, approves, writes the manifest or the review, or changes the hold. Input: { channelId, video (the video code, e.g. V31; a V code recoded to an S code finds the S package), changes? (a DRAFT reviewChanges list, at most 200 entries, tested INSTEAD of the manifest's list for this answer only) }. Output: { channelId, video, manifestSha256, state, reason?, jobId? and wait? (while checking: pass target review_changes, id, channelId to the wait tool), checkingUntil? (ISO: the hold gives up then), baseline: { videoSha256, decision: approved | returned, decidedAt } | null, current: { videoSha256 (the manifest's), sizeBytes, fileSha256? (the file found when it differs) }, changesSource: draft | manifest, segments: [{ id (s1, s2, ...), fromSeconds, toSeconds (on the NEW video; equal for a timing point), kinds (picture | sound | timing), removedSeconds?, insertedSeconds?, covered, coveredBy (entry indexes), missingKinds }], packaging: [{ field (title | description | tags | thumbnail | localizations | captions), covered, coveredBy }] (untimed), entries: [{ index, valid, problems (not_object | areas_missing | area_unknown | packaging_mixed | fields_missing | field_unknown | times_on_packaging | from_invalid | to_invalid | to_before_from | text_missing | text_too_long | text_control | over_limit; advisory on a valid entry: text_repeated), kind: timed | packaging | null, tight (timed: at most a segment under it's length + 10 s, or at least 25 % of its range detected), segments (the segment ids under it, +-1 s), nothingDetected (a well-formed timed entry with nothing detected under it: shown to the owner as a flag, never holds) }], listProblem: not_array | null, uncovered (uncoveredSegments + uncoveredPackaging; above 0 holds the package), uncoveredSegments, uncoveredPackaging, held: owner_review_changes_uncommented | owner_review_changes_checking | null (the package scan's hold, always from the manifest ON DISK -- a draft never changes it) }. States: not_required (the channel's owner review is off), uploaded (no package of the video waits for upload), first_review (no decision on this video yet), same_media (a decision stands for these mp4 bytes), no_baseline (the decided mp4 was never fingerprinted on this computer: «сверка недоступна», not held), checking (the comparison is not stored yet; the background job runs it, minutes per hour of video), ready (segments and coverage above), unavailable with reason frame_rate_differs | format_differs | empty | compare_failed | check_failed | check_timeout | no_video_sha256 | file_differs_from_manifest (the package folder's mp4 is not the bytes the manifest's sha256 / sizeBytes state: write the manifest first) | video_missing. Coverage rule: a segment is covered when each of its kinds is answered by a well-formed timed entry overlapping it within 1 s and tight against it, with a fitting area (picture <- picture | on_screen_text | subtitles; sound <- sound; timing <- timing | picture | sound); a packaging difference by a packaging entry naming the field (chapters answers description); reviewReplies never cover. The comparison is cached by the two mp4s' SHA-256; coverage is computed on every call. Errors: CHANNEL_NOT_ACTIVE, review_changes_video_not_found, package_no_workspace, package_workspace_unavailable, validation_failed (a bad video code, changes not a list or over 200 entries, or two not-uploaded packages naming the video).";

function successResult(payload: Record<string, unknown>): ToolResponse {
  return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
}

/**
 * FO-REQ-0005 item 1: the device mutation gate every write tool passes first throws `OperationLockError` /
 * `RecoveryModeError` -- deliberately not DomainErrors (`src/mcp/server.ts` maps the same two). This file may not import
 * them (§2.5(3) allowlist), so they are recognised by exactly their two documented codes on an `Error` -- never "any
 * object with a string code", which would also echo a raw driver error (SQLITE_BUSY) as if it were a stable code.
 */
const MUTATION_GATE_CODES = new Set(["operation_lock_held", "device_in_recovery_mode"]);

function mutationGateShape(error: unknown): { code: string; message: string; details: unknown } | null {
  if (!(error instanceof Error)) return null;
  const { code, details } = error as Error & { code?: unknown; details?: unknown };
  return typeof code === "string" && MUTATION_GATE_CODES.has(code) ? { code, message: error.message, details } : null;
}

function errorResult(error: unknown, toolName?: string): ToolResponse {
  // `isDomainError`, never `instanceof` (FO-REQ-0005 item 1, the real cause; same fix as 23cab7d for src/mcp/server.ts):
  // the media core lives on globalThis and is first built by the instrumentation bundle, so its errors are another
  // bundle's DomainError class -- `instanceof` failed and every media refusal came back as `internal_error`.
  const known = isDomainError(error) ? { code: error.code, message: error.message, details: error.details } : mutationGateShape(error);
  // An unexpected error is still reported to the role only as `internal_error`, but logged here so it can be diagnosed
  // (FO-REQ-0005: one such answer left no trace at all).
  if (!known) console.error(`[factory-mcp] ${toolName ?? "tool"} failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  const shape = known ?? { code: "internal_error", message: "internal error" };
  return { content: [{ type: "text", text: JSON.stringify({ ok: false, error: shape }) }], isError: true };
}

const emptyInput = z.object({}).strict();
const getLogicalPathInput = z.object({ name: z.string().min(1).max(64) }).strict();
// BL-132 inputs. The media core validates them again (repo id, folder, path safety); these keep the contract explicit.
const pullModelInput = z
  .object({
    repoId: z.string().min(3).max(200),
    file: z.string().min(1).max(500),
    folder: z.string().min(1).max(64),
    revision: z.string().min(1).max(200).optional(),
    /** FO-REQ-0005: the file name under models/<folder>/ (default: the base name of `file`). */
    targetName: z.string().min(1).max(200).optional(),
    /** Required here (owner decision D2): the request carries the expected hash. */
    sha256: z.string().regex(/^[0-9a-fA-F]{64}$/, "64 hex characters"),
  })
  .strict();
const pullIdInput = z.object({ pullId: z.string().min(1).max(64) }).strict();
const optionalPullIdInput = z.object({ pullId: z.string().min(1).max(64).optional() }).strict();
// BL-200: the shapes only; the media core validates every field strictly (allow-list, commits, pins).
const runtimeIdInput = z.object({ runtimeId: z.string().min(1).max(64) }).strict();
const createRuntimeInput = z
  .object({
    runtimeId: z.string().min(1).max(64),
    name: z.string().max(120).optional(),
    description: z.string().max(1000).optional(),
    comfy: z.object({ repo: z.string().max(300).optional(), ref: z.string().min(1).max(200) }).strict(),
    customNodes: z.array(z.object({ repo: z.string().max(300), commit: z.string().max(64) }).strict()).max(50).optional(),
    pip: z.array(z.string().max(200)).max(100).optional(),
  })
  .strict();
const testRuntimeInput = z
  .object({
    runtimeId: z.string().min(1).max(64),
    templateIds: z.array(z.string().min(1).max(64)).max(200).optional(),
    channelId: z.string().min(1).max(64).optional(),
  })
  .strict();
const setActiveRuntimeInput = z.object({ runtimeId: z.string().min(1).max(64).nullable() }).strict();
const modelKeyInput = z.object({ key: z.string().min(1).max(1000) }).strict();
const syncInput = z.object({ dryRun: z.boolean().optional() }).strict();
const templateIdInput = z.object({ templateId: z.string().min(1).max(64) }).strict();
const adoptTemplateInput = z.object({ templateId: z.string().min(1).max(64), newTemplateId: z.string().min(2).max(63) }).strict();
// BL-133 inputs (the media core validates again).
const gpuPlanInput = z
  .object({
    candidates: z.array(z.string().min(1).max(128)).min(1).max(10),
    minVramGb: z.number().int().min(1).max(1024).nullable().optional(),
    maxPricePerHr: z.number().gt(0).max(1000).nullable().optional(),
  })
  .strict();
export const startSessionInput = z
  .object({
    channelId: z.string().min(1).max(64),
    maxMinutes: z.number().int().min(1).max(1440).optional(),
    maxUsd: z.number().gt(0).max(10_000).optional(),
    templateId: z.string().min(1).max(64).optional(),
    gpu: gpuPlanInput.optional(),
    releaseWhenDone: z.boolean().optional(),
    /** BL-143: the generation plan this session works for (its whole cost counts there). */
    planId: z.string().min(2).max(80).optional(),
    /** BL-159: the session's own minimum host CUDA version (only raises the owner's setting). The shape is checked here; the
     * media core accepts only the versions RunPod knows (gpu.cudaVersions). */
    minCudaVersion: z.string().regex(/^\d{1,2}\.\d{1,2}$/).optional(),
    /** BL-200 (1.23.0): the pod runtime profile to run; absent = the active one, null = the image's built-in ComfyUI. */
    runtimeId: z.string().regex(/^[a-z0-9][a-z0-9-]{2,62}$/).nullable().optional(),
  })
  .strict();
const sessionIdInput = z.object({ sessionId: z.string().min(1).max(64) }).strict();
const optionalSessionIdInput = z.object({ sessionId: z.string().min(1).max(64).optional() }).strict();
const createJobInput = z
  .object({
    sessionId: z.string().min(1).max(64),
    templateId: z.string().min(1).max(64),
    params: z.record(z.string().min(1).max(64), z.union([z.string().max(20_000), z.number(), z.boolean()])).default({}),
    /** BL-143: the plan attempt this job is (all three, or none). */
    planId: z.string().min(2).max(80).optional(),
    itemKey: z.string().min(1).max(120).optional(),
    seed: z.number().int().min(0).optional(),
    /** BL-184 stage 2: the storyboard segment this video renders (both, or neither). */
    storyboardId: z.string().min(1).max(40).optional(),
    segmentId: z.string().min(1).max(40).optional(),
    /** BL-194: the channel's video number this job is for (omitted: its storyboard's, else its plan's). */
    videoNumber: z.string().min(1).max(12).optional(),
  })
  .strict();
const getJobInput = z.object({ jobId: z.string().min(1).max(64).optional(), sessionId: z.string().min(1).max(64).optional() }).strict();
const jobIdInput = z.object({ jobId: z.string().min(1).max(64) }).strict();
const capacityLogInput = z
  .object({ since: z.string().datetime().optional(), gpuTypeId: z.string().min(1).max(128).optional(), limit: z.number().int().min(1).max(500).optional() })
  .strict();
// BL-172: the shape only; the media core checks the CUDA version against its own list.
export const gpuAvailabilityInput = z
  .object({
    gpuTypeIds: z.array(z.string().min(1).max(128)).min(1).max(50).optional(),
    dataCenterIds: z.array(z.string().min(1).max(32)).min(1).max(50).optional(),
    minVramGb: z.number().int().min(0).max(1024).optional(),
    minCudaVersion: z.string().regex(/^\d{1,2}\.\d$/, "a CUDA version such as 12.8").optional(),
  })
  .strict();
const gpuAvailabilityLogInput = z
  .object({
    since: z.string().datetime({ offset: true }).optional(),
    until: z.string().datetime({ offset: true }).optional(),
    gpuTypeId: z.string().min(1).max(128).optional(),
    dataCenterId: z.string().min(1).max(32).optional(),
    limit: z.number().int().min(1).max(5000).optional(),
    summary: z.boolean().optional(),
    /** BL-208 (1.28.0): the CUDA minimum whose snapshots are read; the media core accepts only gpu.cudaVersions. */
    minCudaVersion: z.string().regex(/^\d{1,2}\.\d$/, "a CUDA version such as 12.8").optional(),
  })
  .strict();

// BL-206: the boundary copy of the media core's `gpuStatsInputSchema` (media-generation/schemas.ts) -- this file may import no domain
// module (§2.5(3)), so the shape is repeated here, as for the other factory tools, and factory-server.test.ts checks that both accept
// and refuse exactly the same inputs. The core also checks that from/to fit together (invalid_request).
export const gpuStatsInput = z
  .object({
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    gpuTypeIds: z.array(z.string().min(1).max(128)).min(1).max(50).optional(),
    dataCenterIds: z.array(z.string().min(1).max(32)).min(1).max(50).optional(),
    hoursUtc: z.object({ from: z.number().int().min(0).max(23), to: z.number().int().min(1).max(24) }).strict().optional(),
    weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7).optional(),
    includeSessions: z.boolean().optional(),
    /** BL-208 (1.28.0): the CUDA minimum whose availability snapshots are counted; the media core accepts only gpu.cudaVersions. */
    minCudaVersion: z.string().regex(/^\d{1,2}\.\d$/, "a CUDA version such as 12.8").optional(),
  })
  .strict();

function parseInput<T>(schema: z.ZodType<T>, args: unknown): T {
  const parsed = schema.safeParse(args ?? {});
  if (!parsed.success) {
    throw new DomainError({
      code: "validation_failed",
      message: "Invalid MCP tool input",
      details: parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message, code: issue.code })),
    });
  }
  return parsed.data;
}

export function createFactoryMcpServer(deps: FactoryToolDeps, options: FactoryServerOptions = {}) {
  const connectionEnabled = options.connectionEnabled ?? true;
  const session = options.session ?? null;

  const server = new McpServer({ name: "youtube-operations-manager-factory", version: FACTORY_API_VERSION });

  function registerTool(
    name: (typeof FACTORY_TOOL_NAMES)[number],
    config: { description: string; inputSchema: z.ZodTypeAny },
    handler: (args: unknown) => Promise<ToolResponse>
  ) {
    if (options.collect) {
      options.collect(name, config, async (args: unknown) => {
        try {
          return await handler(args);
        } catch (error) {
          return errorResult(error, name);
        }
      });
      return;
    }
    if (!connectionEnabled || !session) return;
    const counted = async (args: unknown): Promise<ToolResponse> => {
      try {
        await session.reverify();
      } catch (error) {
        await deps.recordOutcome("blocked");
        // Only a real "token not accepted" is reported as an invalid token. A database failure while re-verifying must not
        // tell the role its (perfectly good) token was revoked (same rule as the endpoint's own 503).
        return errorResult(isDomainError(error) && error.code === "AGENT_TOKEN_INVALID" ? error : new Error("token verification unavailable"));
      }
      // BL-287 stage 2 (ADR 0079 §3): a draft id in any `…channelId` argument reaches only a tool open for drafts (stage 3b: storyboards,
      // the changes check, the wait tool) --
      // CHANNEL_NOT_BOUND before the handler. A channel worker's copy of a factory tool is gated by its own endpoint (src/mcp/server.ts).
      try {
        assertDraftToolOpen(name, DRAFT_OPEN_FACTORY_TOOLS, args);
        // BL-287 stage 4 (RISK-166): an open tool runs only for a draft active here (CHANNEL_NOT_ACTIVE otherwise).
        await assertOpenToolDraftActive(args);
      } catch (error) {
        await deps.recordOutcome("blocked");
        return errorResult(error, name);
      }
      if (!UNCOUNTED_TOOLS.has(name)) await deps.recordOutcome("allowed");
      try {
        return await handler(args);
      } catch (error) {
        return errorResult(error, name);
      }
    };
    server.registerTool(name, config as never, counted as never);
  }

  registerTool(
    "factory_get_capabilities",
    {
      description:
        "Report this endpoint's factory API version, the tools actually callable by the Factory Operator role, the permissions this token holds (READ and WRITE) and which tools write. Call this first. A local read; no channel scoping, no YouTube call.",
      inputSchema: emptyInput,
    },
    async () =>
      successResult({
        role: "factory_operator",
        factoryApiVersion: FACTORY_API_VERSION,
        tools: [...FACTORY_TOOL_NAMES],
        permissions: ["READ", "WRITE"],
        writeTools: [...FACTORY_WRITE_TOOL_NAMES],
      })
  );

  registerTool(
    "factory_list_logical_paths",
    {
      description:
        "List every logical path defined in this app with THIS computer's value: { name, description, configured, path }. configured:false means no folder is set on this computer (never an empty path). Paths are text only: this app never opens or lists anything inside a folder. Read-only.",
      inputSchema: emptyInput,
    },
    async () => successResult({ paths: await deps.listLogicalPaths() })
  );

  registerTool(
    "factory_get_logical_path",
    {
      description:
        "Get one logical path's value on THIS computer by name. Fails with LOGICAL_PATH_NOT_CONFIGURED_ON_DEVICE when the path exists but no folder is set on this computer (never returns an empty path), and with LOGICAL_PATH_NOT_FOUND for an unknown name. Read-only: a path can only be set by the operator in the app's Settings.",
      inputSchema: getLogicalPathInput,
    },
    async (args) => {
      const parsed = getLogicalPathInput.safeParse(args);
      if (!parsed.success) {
        throw new DomainError({
          code: "validation_failed",
          message: "Invalid MCP tool input",
          details: parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message, code: issue.code })),
        });
      }
      return successResult(await deps.readLogicalPath(parsed.data));
    }
  );

  registerTool(
    "factory_list_channels",
    {
      description:
        "List the channels connected to this app: { channelId, title, workspace, bound } where workspace is this computer's production-workspace folder path for the channel or { configured:false }. Contains no credentials, account identities, videos or analytics. Read-only. Since 1.59.0 (BL-287) every entry has `bound`: true for a YouTube channel; the owner's active draft channels follow with `bound: false` -- a channel idea with no YouTube channel yet, id `ytmdraft-` + 22 characters. Only the storyboard tools, factory_review_changes_check and factory_wait accept an active draft id (the owner reviews its storyboards and release packages; its package review is always on); every other tool answers CHANNEL_NOT_BOUND for it, and nothing is ever read from or written to YouTube for a draft.",
      inputSchema: emptyInput,
    },
    async () =>
      successResult({ channels: (await deps.listChannels()).map((channel) => ({ ...channel, bound: !looksLikeDraftChannelId(channel.channelId) })) })
  );

  // -- BL-132: media models, storage and the template registry (FACTORY_MEDIA_CONTROL_PLAN.md §2.6) ------------------

  registerTool(
    "factory_media_storage_status",
    {
      description:
        "The RunPod network volume that holds the media models: { storage: { state: 'ok', volumeId, dataCenterId, sizeGb, usedGb, freeGb, monthlyUsd } } as RunPod reports it (RunPod bills the rented size). 1.63.0: with no volume -- none set, or RunPod answers 404 for the set id (deleted) -- an expected, informational answer instead of an error: { storage: { state: 'no_network_volume', reason: 'not_set' | 'not_found', volumeId, severity: 'info', message, hint } }; a RunPod network failure is still an error. Read-only; at most one RunPod API call.",
      inputSchema: emptyInput,
    },
    async () => successResult(await deps.media.storageStatus())
  );

  // BL-200 (FO-REQ-0029, ADR 0043): pod runtime profiles.
  registerTool(
    "factory_media_list_runtimes",
    {
      description:
        "List the pod runtime profiles on the network volume (1.23.0): { runtimes: [{ runtimeId, name, comfy: { repo, commit, ref }, customNodes: [{ repo, commit }], pip, createdAt, createdBy, status: created | building | build_failed | built | test_failed | tested, active, ready (the build's .ready marker on the volume -- without it the runtime is not built), build, test: { ok, testedAt, comfyVersion, nodeCount, templates, costUsd, bootSeconds } }], activeRuntimeId, volume? }. activeRuntimeId null = the image's built-in ComfyUI. With no RunPod network volume (none set, or deleted on RunPod) the list is empty and volume carries the informational state { state: 'no_network_volume', reason: 'not_set' | 'not_found', volumeId, severity: 'info', message, hint } (1.63.0). Read-only.",
      inputSchema: emptyInput,
    },
    async () => successResult(await deps.media.listRuntimes())
  );

  registerTool(
    "factory_media_get_runtime",
    {
      description:
        "One runtime profile with its test result per template ({ runtime: { ...profile, templates: [{ templateId, version, ok, missing: [node types], invalid: [{ nodeId, classType, input, problem, allowed? }] (1.24.0) }] }, builds: [its builds on this computer: status running | built | failed | timeout, error], tests: [its tests: status building | starting | passed | failed, sessionId, error, costUsd, bootSeconds] }). Read-only.",
      inputSchema: runtimeIdInput,
    },
    async (args) => successResult(await deps.media.getRuntime(parseInput(runtimeIdInput, args)))
  );

  registerTool(
    "factory_media_list_comfy_releases",
    {
      description: "ComfyUI's newest releases on GitHub ({ repo, releases: [{ tag, name, publishedAt, prerelease }] }), for choosing comfy.ref. Read-only.",
      inputSchema: emptyInput,
    },
    async () => successResult(await deps.media.listComfyReleases())
  );

  registerTool(
    "factory_media_create_runtime",
    {
      description:
        "Create a pod runtime profile (1.23.0): { runtimeId (3-63 lower-case letters, digits, '-'), name?, description?, comfy: { repo? (default https://github.com/comfyanonymous/ComfyUI), ref (a tag or branch, resolved to its exact commit now, or an exact 40-hex commit) }, customNodes?: [{ repo, commit (exactly 40 hex) }], pip?: ['name==version'; torch, torchvision and torchaudio come from the pod image and cannot be pinned] }; two node packs may not share a folder (repository) name. Every repository must be HTTPS and under the owner's allowed sources (Servers → Setup; settings.runtimeSourceAllowlist in factory_media_get_settings), otherwise validation_failed lists the refused ones. 1.36.0: every github.com repository's ref or commit is then checked on GitHub -- an unknown commit, tag or branch is not_found; a repository GitHub does not show without a token (private, or absent) is runtime_repo_private_needs_token (details.repo) when the owner has stored no GitHub token on this computer -- ask the owner to enter a read-only GitHub token with access to it in Settings → Cloud APIs, then create again --, runtime_repo_not_visible_to_token when the stored token cannot see it either (the owner gives the token access to that repository), github_token_invalid when GitHub refuses the token (expired or revoked: the owner enters a new one), github_token_forbidden when GitHub answers 403 to the token (the owner gives it Contents: Read-only on that repository or authorizes it for the organization's SSO). The build of such a runtime clones private github.com repositories with that token; you never see or pass it. A profile is never edited: the same runtimeId twice is refused -- create a new one. Nothing is built, started or charged here. Recorded as created by the Factory Operator.",
      inputSchema: createRuntimeInput,
    },
    async (args) => {
      const input = parseInput(createRuntimeInput, args);
      await deps.assertMutationAllowed();
      return successResult({ runtime: await deps.media.createRuntime(input) });
    }
  );

  registerTool(
    "factory_media_test_runtime",
    {
      description:
        "Test a pod runtime profile (1.23.0; input check 1.24.0): { runtimeId, templateIds? (default: every registry template), channelId? (the connected channel the test session is booked to; default: the first connected one) }. Returns at once with { test: { testId, status: building | starting | passed | failed, ... } }; the server advances it about once a minute -- poll factory_media_get_runtime (its `tests`). Steps: a runtime that is not built is built first on a pod of the cheapest GPU of the owner's list in the volume's datacenter (~10 min, about $0.05-0.15; the GPU is not used); then a short GPU session on the runtime under YOUR factory limits, its USD cap = the owner's runtimeTestMaxUsd ($0.5 by default) and its minutes what that buys at the GPU's price (3-15 min); once ComfyUI answers, its node types (/object_info) and version (/system_stats) are read, every template's graph is checked for node types the runtime lacks and (1.24.0) for inputs its nodes do not accept -- a required input not set (by value, link or a template parameter), a list value not allowed, a number out of range or of the wrong type; an input the node does not declare is only a warning -- the session is stopped, and the result is kept beside the profile (factory_media_get_runtime: templates [{ templateId, version, ok, missing, invalid }], comfyVersion, costUsd, bootSeconds). The test passes when every checked template has all its nodes and no blocking input problem (anything but unknown_input). No generation is run. A session held by a limit fails the test (nothing is billed).",
      inputSchema: testRuntimeInput,
    },
    async (args) => {
      const input = parseInput(testRuntimeInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.media.testRuntime(input));
    }
  );

  registerTool(
    "factory_media_activate_runtime",
    {
      description:
        "Make a pod runtime the default for new sessions (1.23.0): { runtimeId } -- only a runtime whose test against EVERY registry template passed (status tested, a test without templateIds; otherwise media_runtime_not_ready), and only while the owner's switch 'The Operator may make a runtime active' is on (settings.factoryMayActivateRuntime; off = media_runtime_activation_disabled -- you can still create and test). { runtimeId: null } = the image's built-in ComfyUI. Rollback = set the previous runtimeId (returned as previousRuntimeId). Sessions already running keep their runtime. Recorded with who and when.",
      inputSchema: setActiveRuntimeInput,
    },
    async (args) => {
      const input = parseInput(setActiveRuntimeInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.media.setActiveRuntime(input));
    }
  );

  registerTool(
    "factory_media_list_models",
    {
      description:
        "List the model files on the network volume: { models: [{ key, folder, name, bytes, lastModified, sha256, usedBy: [{ templateId, version, source }] }], registry, registryError, volume? }. With no RunPod network volume (none set, or deleted on RunPod) the list is empty and volume carries the informational state { state: 'no_network_volume', reason: 'not_set' | 'not_found', volumeId, severity: 'info', message, hint } (1.63.0). sha256 is the hash verified by a pull on this computer (null if unknown). usedBy includes local (owner-imported) templates (source 'owner'). Read-only.",
      inputSchema: emptyInput,
    },
    async () => successResult(await deps.media.listModels())
  );

  registerTool(
    "factory_media_pull_model",
    {
      description:
        "Put one model file from a Hugging Face repository on the network volume (public, or gated/private when the owner stored a read token on this computer and accepted the repo's conditions -- 1.22.0): { repoId, file, folder, revision?, sha256, targetName? }. sha256 is REQUIRED. The file lands at models/<folder>/<targetName>; targetName defaults to the base name of file (the repo's sub-folders are dropped: file 'split_files/vae/x.safetensors' with folder 'vae' -> models/vae/x.safetensors). Give targetName (one file name: letters, digits, '.', '_', '+', '-') when that key is taken, e.g. two repos' model.safetensors. Before any pod starts the file is checked on Hugging Face (exists, readable -- a gated repo without a token is hf_token_missing, a refused token hf_token_invalid, conditions not accepted hf_gate_not_accepted with details.repoUrl --, its declared SHA-256 equals yours, fits in the free space); then a small CPU pod downloads that exact commit, hashes it and moves it into place only if the hash matches (otherwise nothing is left). Refused while GPU sessions use the volume (media_session_conflict) or another pull runs; an existing file is never overwritten. Returns { pull } with expectedBytes and licenseId / licenseUrl from the repo card; track it with factory_media_get_pull. The token is never shown. Costs a few cents of CPU time plus storage. Recorded as requested by the Factory Operator.",
      inputSchema: pullModelInput,
    },
    async (args) => {
      const input = parseInput(pullModelInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.media.pullModel(input));
    }
  );

  registerTool(
    "factory_media_get_pull",
    {
      description:
        "One model pull by pullId ({ pull }), or the recent pulls ({ pulls }) without it. A pull is running, done (sha256 verified), failed (with the reason, e.g. a hash mismatch) or timeout. Read-only.",
      inputSchema: optionalPullIdInput,
    },
    async (args) => successResult(await deps.media.getPull(parseInput(optionalPullIdInput, args)))
  );

  registerTool(
    "factory_media_cancel_pull",
    {
      description: "Cancel a running model pull: { pullId }. Its pod is terminated and nothing is left under models/. Recorded as done by the Factory Operator.",
      inputSchema: pullIdInput,
    },
    async (args) => {
      const input = parseInput(pullIdInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.media.cancelPull(input));
    }
  );

  registerTool(
    "factory_media_delete_model",
    {
      description:
        "Delete one model file from the network volume: { key } (a models/ key from factory_media_list_models). Refused with media_model_in_use while any template uses it (registry, installed or local), with media_template_registry_unavailable when the template registry cannot be read on this computer, and while sessions or a pull use the volume. There is no undo except pulling it again. Recorded as done by the Factory Operator.",
      inputSchema: modelKeyInput,
    },
    async (args) => {
      const input = parseInput(modelKeyInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.media.deleteModel(input));
    }
  );

  registerTool(
    "factory_media_list_templates",
    {
      description:
        "List this computer's media workflow templates: { templates: [{ templateId, version, source ('factory' from the registry, 'owner' = local), name, description, parameters, models, modelsMissing, minCudaVersion (1.9.0: the lowest host CUDA the template needs, null = none), updatedAt }], lastSync }. modelsMissing = declared models not on the volume (null when the volume could not be listed). Read-only.",
      inputSchema: emptyInput,
    },
    async () => successResult(await deps.media.listTemplates())
  );

  registerTool(
    "factory_media_sync_templates",
    {
      description:
        "Sync this computer's factory templates from the template registry folder (logical path media_templates): { dryRun? }. Returns { result: { outcome, installed, updated, removed, unchanged, pending, invalid } }. A lower version, or the same version with other content, is refused; an unreadable index changes nothing; a listed file not there yet is pending; local templates are never touched, except one you adopted (factory_media_adopt_template), which is removed once its registry template is installed. The app also checks the registry by itself every minute. Recorded as done by the Factory Operator.",
      inputSchema: syncInput,
    },
    async (args) => {
      const input = parseInput(syncInput, args);
      if (!input.dryRun) await deps.assertMutationAllowed();
      return successResult(await deps.media.syncTemplates({ dryRun: input.dryRun ?? false }));
    }
  );

  // -- FO-REQ-0005: local (owner-imported) templates, and the owner's factory settings ----------------------------------

  registerTool(
    "factory_media_delete_template",
    {
      description:
        "Delete one LOCAL (owner-imported, source 'owner') workflow template from this computer: { templateId } -> { deleted: true }. Agree it with the owner in chat first; there is no second approval and no undo. A registry template (source 'factory') is refused (media_template_invalid): remove it from the registry index instead. Unknown id -> media_template_not_found. Its models are then no longer 'usedBy' it. Recorded as done by the Factory Operator (Web UI: Servers → Models, recent actions).",
      inputSchema: templateIdInput,
    },
    async (args) => {
      const input = parseInput(templateIdInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.media.deleteTemplate(input));
    }
  );

  registerTool(
    "factory_media_adopt_template",
    {
      description:
        "Take a LOCAL template over into the template registry: { templateId (the local one), newTemplateId (registry id: 2-63 lower-case letters, digits, '-') } -> { localTemplateId, templateId, fileName, indexEntry, template, status }. Nothing is written to the registry by the app: write `template` exactly as <registry>/<fileName> (version 1; models declared from the graph's loader nodes, sha256 not set -- add it if you want it checked) and add indexEntry to index.json. status 'pending': the local copy stays (and keeps protecting its models) until a sync installs newTemplateId, then it is removed. status 'adopted': newTemplateId was already installed with the same graph and parameters, the local copy is removed now. The local copy is only ever removed when the installed registry template has the same graph and parameters; an id already installed with other content is refused (media_template_invalid), and a sync that finds other content under the id keeps the local copy and lists it under invalid. A template that would not pass the registry checks as it is (e.g. a free-text model parameter) is refused with media_template_invalid, details.problems and details.template. Calling it again returns the same file. Agree it with the owner first; recorded as done by the Factory Operator.",
      inputSchema: adoptTemplateInput,
    },
    async (args) => {
      const input = parseInput(adoptTemplateInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.media.adoptTemplate(input));
    }
  );

  registerTool(
    "factory_media_get_settings",
    {
      description:
        "Read the owner's factory settings (Servers → Setup) without a session: { settings: { factorySessionsEnabled, limits: { maxUsdPerSession, maxMinutesPerSession, maxUsdPerDay, maxUsdPerMonth }, spentOrReservedUsd: { today, thisMonth } (your sessions' spend plus what open ones may still spend up to their caps -- what a start is checked against), device: { maxUsdPerDay, spentTodayUsd (this computer only; a start also counts other computers on the same RunPod account), maxConcurrentSessions, idleMinutes }, gpu: { gpuTypeId, fallbackIds, minVramGb, maxPricePerHr, onDemandPricePerHr, cloudType, minCudaVersion (1.7.0: the lowest host CUDA a pod may land on, null = any), cudaVersions (1.9.0: the values a minimum may take, ascending) }, capacity: { retrySeconds, waitMinutes }, hfToken: 'set' | 'not set' (1.22.0: a Hugging Face read token is stored and readable on this computer; never its value) } }. Days and months are this computer's local calendar. No secrets. Read-only, no RunPod call.",
      inputSchema: emptyInput,
    },
    async () => successResult(await deps.media.getSettings())
  );

  // -- BL-133: GPU sessions within the owner's factory limits, jobs in them, the capacity log ---------------------------

  registerTool(
    "factory_media_start_session",
    {
      description:
        "Start a GPU session yourself: { channelId (the connected channel whose workspace receives the outputs), maxMinutes?, maxUsd? (both default to the owner's factory per-session limits), templateId? (use that registry template's GPU list and its minCudaVersion) | gpu? { candidates: [GPU type ids in order], minVramGb?, maxPricePerHr? }, minCudaVersion? (1.9.0: one of gpu.cudaVersions; this session's own minimum host CUDA, wins over the template's; it may only RAISE the owner's minimum -- a lower value is used as the owner's), releaseWhenDone? (true = the pod stops by itself one minute after the last job finished, stopReason 'released after last job ...'; false = it stays up until the idle timeout or your stop; omitted = the owner's setting, on by default), runtimeId? (1.23.0: the pod runtime profile to run -- see factory_media_list_runtimes; omitted = the active runtime, null = the image's built-in ComfyUI; a runtime that is not built is refused with media_runtime_not_ready before any pod or session exists; the session shows runtimeId and, once running, comfyVersion) }. Within ALL of the owner's factory limits (the switch, per session, the factory's day and month) and the device's own limits, it is approved by you and the pod starts at once -> { session, approved: true }. Otherwise it is created pending for the owner -> { session, approved: false, heldBy: which limit }. 1.28.0: both answers carry gpuSkipped: [{ gpuTypeId, kind, reason }] -- the candidates the start skips before any try, from one RunPod catalog read made at start: kind 'stock' (not in RunPod's catalog, or not offered in the volume's datacenter) or 'config' (VRAM under the minimum, price over the cap, no price under a cap; the reason names the bound: '(Settings)' or '(session)'); [] = none skipped, null = the catalog could not be read, or the request is held (nothing starts; a request held by the factory limits reads no catalog, one held by a device limit may already have read it once). GPUs are tried in order in the volume's datacenter; if none can be placed -- or every candidate was skipped and at least one skip is 'stock' (the catalog is often wrong; nothing is tried, the next round re-reads it) -- the session waits as waiting_capacity (no pod, no cost) and is retried every 30 s until the owner's wait limit, then fails with media_no_capacity; the waiting and failure texts name the skipped candidates and their reasons. Only 'config' skips with no candidate left fail at once (media_session_start_failed). 1.24.0: a pod whose container has not started within settings.capacity.containerStartMinutes of its placement (default 3 min: a host without the image cached, or a faulty one) is terminated then -- not after the whole start budget -- logged container_stuck in the capacity log, and the session is placed again up to containerStuckRetries times (default 1), else it fails with media_container_stuck; while it starts the session shows startStage (placed | pulling_image | comfy_booting | ready) and stageSince. Pods are placed only on hosts whose CUDA driver supports the higher of the owner's minimum (gpu.minCudaVersion in factory_media_get_settings, 12.8 by default) and the session's own (1.9.0); before running, the host is checked again (its CUDA version, and a cuda device in ComfyUI) -- an incompatible pod is terminated and placed again at most twice, then the session fails with media_gpu_host_incompatible (1.7.0). With release-when-done, a session whose every job failed stops with stopReason 'all jobs failed (release when done)' (1.7.0). Poll factory_media_get_session. With no RunPod network volume (none set, or deleted on RunPod) the start is refused with media_no_network_volume (1.63.0; details { reason: 'not_set' | 'not_found', volumeId, hint }) before any session or pod, also when templateId is given.",
      inputSchema: startSessionInput,
    },
    async (args) => {
      const input = parseInput(startSessionInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.media.startSession(input));
    }
  );

  registerTool(
    "factory_media_get_session",
    {
      description:
        "One of YOUR sessions by sessionId ({ session }: status pending|approved|waiting_capacity|starting|running|stopping|done|failed|rejected|interrupted, approvedBy, gpuTypeId it got, costPerHr, capacity { attempts, nextAttemptAt, waitUntil }, usdCharged, error, minCudaVersion (the session's own, null = the owner's only), usedMinCudaVersion (the minimum its last placement attempt used; null = no filter, or none attempted yet -- the start's own answer may still show null), hostCudaVersion (the current pod's host CUDA, null = not known yet) -- 1.9.0), or your recent sessions ({ sessions }). Sessions you did not start are not visible. Read-only.",
      inputSchema: optionalSessionIdInput,
    },
    async (args) => successResult(await deps.media.getSession(parseInput(optionalSessionIdInput, args)))
  );

  registerTool(
    "factory_media_stop_session",
    {
      description: "End a session YOU started: { sessionId }. A pending one is withdrawn, a waiting one ends at no cost, a starting/running pod is terminated. Stop as soon as your jobs are done.",
      inputSchema: sessionIdInput,
    },
    async (args) => {
      const input = parseInput(sessionIdInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.media.endSession(input));
    }
  );

  registerTool(
    "factory_media_create_job",
    {
      description:
        "Submit a generation job to one of YOUR running sessions: { sessionId, templateId, params }. The same contract as the channel agents' agent_create_media_job (parameters validated first; image/audio/video inputs are paths relative to the session channel's 99 Data Exchange/Sent to YTM/; outputs and manifest.json land in that channel's From YTM/media/<jobId>/). A template whose minCudaVersion is above the session host's known CUDA is refused with media_gpu_host_incompatible before anything runs (1.9.0). Poll factory_media_get_job. BL-184 (1.16.0): a video whose first and last frames are two different images needs an approved storyboard: give storyboardId + segmentId of the approved latest version, its segment's from/to keyframes being exactly the two frames (same files by sha256); otherwise storyboard_not_approved (details.reason: no_link | not_found | not_approved | segment_not_found | frames_mismatch) and nothing is sent or charged. One image (a first frame only, or the same file as both) never needs one. A template's first/last frames are its image parameters tagged role: first_frame / last_frame in the registry (a template without roles is not seen as first/last-frame). The job shows storyboard { storyboardId, versionNumber, segmentId } or null. BL-194 (1.20.0): videoNumber? (a video of the session's channel, e.g. 'V49', from factory_video_create / factory_video_list) -- omitted, the job takes its storyboard's video, else its plan's; the job shows video ('V49' or null = not linked). A number the channel cannot link is refused before anything is sent or charged: video_not_found (unknown or cancelled) or video_in_dispute (two computers reserved it).",
      inputSchema: createJobInput,
    },
    async (args) => {
      const input = parseInput(createJobInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.media.createJob(input));
    }
  );

  registerTool(
    "factory_media_get_job",
    {
      description: "One job of YOUR sessions by jobId ({ job }), or the jobs of one of your sessions ({ jobs }, sessionId required then). Same job shape as the channel tools, including the live `progress` from ComfyUI while a job generates (BL-144), plus errorCode (1.7.0): 'media_gpu_host_incompatible' when the job's error says the GPU host's CUDA driver is too old ('CUDA driver version is insufficient', 'NVIDIA driver on your system is too old'; start a new session, the pod's host could not run the image), else null -- also for 'no kernel image is available', a GPU-architecture mismatch another host of that GPU type repeats. Read-only.",
      inputSchema: getJobInput,
    },
    async (args) => successResult(await deps.media.getJob(parseInput(getJobInput, args)))
  );

  registerTool(
    "factory_media_cancel_job",
    {
      description: "Cancel a queued or generating job of YOUR sessions: { jobId }. Never stops the session.",
      inputSchema: jobIdInput,
    },
    async (args) => {
      const input = parseInput(jobIdInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.media.cancelJob(input));
    }
  );

  registerTool(
    "factory_media_capacity_log",
    {
      description:
        "Every pod start attempt on this computer, newest first: { attempts: [{ at, sessionId, datacenterId, gpuTypeId, pricePerHr, result: placed|no_capacity|error, detail, hostCudaVersion (1.9.0: on a placed entry, the host's CUDA once known; else null) }] } -- { since? (ISO time), gpuTypeId?, limit? (default 100, max 500) }. Kept 90 days. Use it to judge whether a GPU is usually available. Read-only.",
      inputSchema: capacityLogInput,
    },
    async (args) => successResult(await deps.media.capacityLog(parseInput(capacityLogInput, args)))
  );

  registerTool(
    "factory_media_get_gpu_availability",
    {
      description:
        "RunPod's GPU stock and price per datacenter NOW (BL-172): two live catalog reads, no pod, no cost, always Secure Cloud (network volumes exist only there). { availability: { checkedAt, cloud (\"SECURE\"), volumeDataCenterId (the configured volume's), minVramGb, minCudaVersion, gpus: [{ gpuTypeId, displayName, vramGb, pricePerHr (Secure on-demand USD/h for one GPU, per GPU type -- RunPod gives no per-datacenter price), stock (overall: NONE|LOW|MEDIUM|HIGH), cudaAvailable (a CUDA version >= minCudaVersion has capacity now -- for the GPU type as a whole, not per datacenter; with a minimum RunPod lists only versions at or above it, so none listed = false; null only without a minimum, when RunPod lists no version), dataCenters: [{ dataCenterId, stock, networkVolume (RunPod offers network volumes there), s3Api }] }], dataCenters: [{ dataCenterId, region, countryCode, networkVolumeTypes (STANDARD / HIGH_PERFORMANCE; empty = none), s3Api }] } } -- { gpuTypeIds?, dataCenterIds?, minVramGb? (default: the Settings minimum, 24 when unset), minCudaVersion? (default: the Settings' minimum; the stock is counted on hosts with at least that CUDA) }. A datacenter missing from a GPU's list had no stock for it; a GPU's list keeps RunPod's order, the top-level datacenters are sorted by id. `s3Api` is RunPod's documented S3 endpoint list (YT Manager reaches a volume only over S3; storage status confirms it once a volume exists there). Stock can change between this read and a pod start; the capacity log of real attempts stays the ground truth. Needs the media gateway on and RunPod configured. Read-only.",
      inputSchema: gpuAvailabilityInput,
    },
    async (args) => successResult(await deps.media.gpuAvailability(parseInput(gpuAvailabilityInput, args)))
  );

  registerTool(
    "factory_media_list_gpu_availability_log",
    {
      description:
        "RunPod's GPU stock as THIS computer stored it every 15 minutes (1.26.0; every 3 hours before), kept 90 days (BL-172, BL-206). Each snapshot: for every GPU of 24 GB or more (Secure Cloud, read with one CUDA minimum -- 1.28.0: one snapshot per minimum in use, the Settings' and every installed template's, all at the same time), one overall row (dataCenterId \"*\", always) and one row per datacenter that offers network volumes where the GPU's stock there was not NONE -- 1.26.0: a datacenter without a row in a snapshot was NONE there (snapshots before 1.26.0 also stored those NONE rows). { log: { intervalHours (0.25), retentionDays, lastSnapshotAt (of the minimum read), minCudaVersion (1.28.0: the CUDA minimum read, null = none), minCudaVersions (the minimums with snapshots in the range, ascending; null = none), rows: [{ at, gpuTypeId, dataCenterId, stock (NONE|LOW|MEDIUM|HIGH; null = RunPod gave no level), pricePerHr (the GPU type's Secure on-demand USD/h), minCudaVersion }] } }, newest first -- or, with summary: true, { log: { …, summary: { snapshots (the snapshots taken in the range; gpuTypeId/dataCenterId do not narrow it), firstAt, lastAt, entries: [{ gpuTypeId, dataCenterId, snapshots (the snapshots the GPU was read in), stock: { HIGH?: n, MEDIUM?: n, LOW?: n, NONE?: n, UNKNOWN?: n } }] } } } counted over every matching row, NONE = the GPU's snapshots − its other levels there (the same numbers as when NONE was stored). A GPU × datacenter that was NONE in every snapshot of the range has no entry, unless both gpuTypeId and dataCenterId are given. For hours, weekdays and session waits use factory_media_get_gpu_stats. -- { since?, until? (ISO date-times), gpuTypeId?, dataCenterId?, limit? (1–5000, default 1000; rows only), summary?, minCudaVersion? (1.28.0: one of gpu.cudaVersions; default the Settings' minimum -- every row and count is of that minimum's snapshots only) }. Snapshots are taken only while the media gateway is on and RunPod is configured; each computer keeps its own log. Read-only, local, no RunPod call.",
      inputSchema: gpuAvailabilityLogInput,
    },
    async (args) => successResult(await deps.media.gpuAvailabilityLog(parseInput(gpuAvailabilityLogInput, args)))
  );

  registerTool(
    "factory_media_get_gpu_stats",
    {
      description:
        "GPU availability and session-wait statistics from what THIS computer stored (1.26.0, BL-206): the 15-minute availability snapshots and its media sessions. Local and read-only -- never calls RunPod, costs nothing. { stats: { from, to, hoursUtc, weekdays, intervalMinutes (15), minCudaVersion (1.28.0: the CUDA minimum whose snapshots are counted, null = none), minCudaVersions (the minimums with snapshots in the window, ascending), snapshots (taken in the window, of that minimum), availability: [{ gpuTypeId, dataCenterId (\"*\" = RunPod's overall stock), snapshots (those the GPU was read in), inStock (a level LOW/MEDIUM/HIGH), inStockShare (0..1, null without snapshots), unknown (listed there without a level: neither in stock nor NONE), stock: { HIGH?, MEDIUM?, LOW?, NONE?, UNKNOWN? }, byHourUtc: [24 × { snapshots, inStockShare }] (index = UTC hour), byWeekday: [7 × { snapshots, inStockShare }] (index 0 = Monday) }], sessions: { count, ready, failed, stopped (ended before ready otherwise: a stop, a reject, an app restart), open, failureRate (failed / (ready + failed)), medianWaitMinutes, p90WaitMinutes (nearest rank over the ready sessions; failures excluded), approximateWaits (sessions from before 1.26.0: their first approval is their earliest capacity attempt), failures: { reason: n } (the code the error starts with before ':', e.g. media_no_capacity; any other text is 'other'), byCandidates: [{ candidates, ...the same counts }], byGpu: [{ gpuTypeId (obtained), ready, medianWaitMinutes, p90WaitMinutes }], list?: [{ sessionId, requestedBy, status, outcome: ready|failed|stopped|open, candidates, datacenterId, firstApprovedAt, waitApproximate, readyAt, waitMinutes (ready − first approval; a capacity retry or re-placement does not restart it), gpuTypeId, capacityAttempts, skipped: [{ gpuTypeId, reason, kind? }] (candidates the first placement skipped before any try, e.g. not offered in the volume's datacenter; kind stock | config from 1.28.0, absent on older records; null = not recorded), failureReason, usdCharged }] (newest first, at most 500), listTruncated? } } } -- { from?, to? (ISO date-times; default the last 7 days to now; at most 90 days, from after to or a longer window = invalid_request), gpuTypeIds?, dataCenterIds? (a named datacenter without stock gets an all-NONE entry per GPU; \"*\" adds the overall rows, which are listed by default only without dataCenterIds), hoursUtc?: { from 0-23, to 1-24 } (UTC, to exclusive; from > to wraps past midnight), weekdays? [1 = Monday … 7 = Sunday], includeSessions? (default false), minCudaVersion? (1.28.0: one of gpu.cudaVersions; default the Settings' minimum) }. Hours and weekdays filter the snapshots by their time and the sessions by their first approval; sessions are those first approved in the window, every requester (owner and factory), filtered by datacenter and by GPU (a candidate or the GPU obtained). Candidates: the ordered, de-duplicated list a start tries -- the session's own plan, else the Settings' GPU and fallback list as they are now; null when its stored plan is unreadable.",
      inputSchema: gpuStatsInput,
    },
    async (args) => successResult(await deps.media.gpuStats(parseInput(gpuStatsInput, args)))
  );

  // -- BL-143 (ADR 0029): generation plans. The plans core validates every field strictly (bounds, patterns); the schemas
  // here only name the top-level fields. Writes pass the device mutation gate and are recorded as done by the factory.

  const planWrite = (name: (typeof FACTORY_TOOL_NAMES)[number], description: string, schema: z.ZodTypeAny, call: (input: unknown) => Promise<Record<string, unknown>>) =>
    registerTool(name, { description, inputSchema: schema }, async (args) => {
      const input = parseInput(schema, args);
      await deps.assertMutationAllowed();
      return successResult(await call(input));
    });
  const planRead = (name: (typeof FACTORY_TOOL_NAMES)[number], description: string, schema: z.ZodTypeAny, call: (input: unknown) => Promise<Record<string, unknown>>) =>
    registerTool(name, { description, inputSchema: schema }, async (args) => successResult(await call(parseInput(schema, args))));

  const loose = z.array(z.object({}).passthrough());
  planWrite(
    "factory_plan_create",
    "Create a generation plan on this computer: { planId (2-80 letters, digits, '.', '_', '-'; yours, unique here), title, channelId (a connected channel; its workspace gets the outputs), budget?: { usd?, gpuMinutes? } (a warning only), note?, stages: [{ stageId, title, kind: in_app | external | owner_review }] (at most one in_app -- fed by the plan's jobs -- and one owner_review), groups?: [{ groupId, title?, dependsOn?, note? }] (waves), items?: [{ itemKey, groupId?, templateId?, templateLabel?, variant?, targetCount, mode?: fixed | until_accepted, maxAttempts?, params? (job params as in create_job), seeds?, storyboard? ({ storyboardId, segmentId }, 1.16.0: the storyboard segment the item's videos render; every job a run creates from it names it to the storyboard gate, as factory_media_create_job does) }], references?: [{ id, label, file (relative to the channel's '99 Data Exchange/Sent to YTM/', e.g. 'reference/koto-01.mp3'), lufs?, lra?, truePeak? }] (reference tracks for the owner's A/B listening, up to 50; 1.13.0: also pictures and clips -- png/jpg/webp/mp4/webm, e.g. a cast sheet, a style plate, a base frame -- which the owner compares with a picture or clip side by side, as a wipe or as the difference; a file may also be 'From YTM/gemini/<jobId>/<file>', a Gemini output in place), reviewRejected?: boolean (1.6.0: validator-rejected attempts that can be played -- an auditionFile or a job of the plan -- also wait for the owner's review; default false), reviewReasons?: [string] (1.13.0: the reason chips the owner's review offers, <= 20, each <= 60 characters, recorded as written; a wave's own groups[].reviewReasons win; without a list the screen offers its defaults for the media kind: images, video or music) } -> { plan, progress }. 1.35.0 (BL-229): reviewForm?: { fields: [{ id (<= 64 letters, digits, '.', '_', '-'), type: yes_no | scale_1_10 | choice, question (<= 200), options? (choice only: 2-10 distinct, each <= 60), required? }] } (<= 20 fields; the general questions of the owner's review; keys you add inside a field, e.g. rule, fails_when, fails_below, are dropped, never stored) and groups[].genre?: { id, title (<= 100), color ('#rrggbb'), icon (one emoji: <= 2 graphemes, <= 16 characters) } and groups[].reviewForm? (the genre's questions, asked after the plan's); a field id is unique across the plan's form plus each wave's (plan_invalid otherwise; two waves may share one). A wave with a genre shows the plan's reviewReasons AND its own as two rows of chips; the owner's verdict then carries answers (see factory_plan_get). 1.13.0: items[].pickTarget (1..targetCount) = how many attempts the owner picks for the item; default 1 for fixed, targetCount for until_accepted. Errors: plan_invalid (id taken, unknown channel, duplicate ids, unknown group, pickTarget outside 1..targetCount), validation_failed. BL-194 (1.20.0): videoNumber? (a video of the plan's channel, e.g. 'V49') -- the plan's jobs take it unless they name another or their storyboard has one; the plan shows video ('V49' or null); refusals video_not_found, video_in_dispute.",
    z.object({ planId: z.string(), title: z.string(), channelId: z.string(), videoNumber: z.string().nullable().optional(), budget: z.object({}).passthrough().optional(), note: z.string().nullable().optional(), stages: loose, groups: loose.optional(), items: loose.optional(), references: loose.optional(), reviewRejected: z.boolean().optional(), reviewReasons: z.array(z.string()).optional(), reviewForm: z.object({}).passthrough().optional() }).strict(),
    (input) => deps.plans.create(input)
  );
  planWrite(
    "factory_plan_import",
    "Import a plan file in the ytm-generation-plan/1 format: { plan: <the file's JSON object> } -> { plan, progress, linkedJobs, importedResults }. Item templateId strings are kept as labels (templateLabel). A top-level reviewRejected: boolean is kept (1.6.0); 1.13.0: a top-level reviewReasons, groups[].reviewReasons and items[].pickTarget too; 1.35.0: a top-level reviewForm and groups[].genre / groups[].reviewForm, as in factory_plan_create. A generate result 'job:<id>' naming a job of this channel that is in no plan is linked to the plan (its live state then counts); other attempts are kept as imported rows. The planId must be new here.",
    z.object({ plan: z.object({}).passthrough() }).strict(),
    (input) => deps.plans.importPlan(input)
  );
  planWrite(
    "factory_plan_update",
    "Change an active plan: { planId, title?, note?, budget?, addStages?, upsertGroups? (an existing groupId is replaced), upsertItems? (an existing itemKey is replaced; its attempts stay), removeStageIds?, removeGroupIds?, removeItemKeys?, upsertReferences? (an existing id is replaced; a reference file may be a picture or clip, and 1.13.0 a 'From YTM/gemini/<jobId>/<file>' Gemini output in place), removeReferenceIds?, reviewRejected? (1.6.0: true = validator-rejected attempts that can be played also wait for the owner's review; 1.13.0: switching it off -- or removing a stage -- withdraws the owner's pick of an attempt that leaves the queue, owner_unpick reason left_queue), reviewReasons? (1.13.0: the plan's reason chips; null removes them; upsertGroups[].reviewReasons sets a wave's, null removes it; upsertItems[].pickTarget), reviewForm? (1.35.0: the plan's questions; null removes them; upsertGroups[].genre and upsertGroups[].reviewForm set a wave's, null removes, absent keeps -- chips and questions may change at any time, mid-review included; the rules are factory_plan_create's) } -> { plan, progress }. A stage or item with attempts or results cannot be removed; a group with items cannot be removed (plan_invalid).",
    z
      .object({
        planId: z.string(),
        title: z.string().optional(),
        note: z.string().nullable().optional(),
        videoNumber: z.string().nullable().optional(),
        budget: z.object({}).passthrough().optional(),
        addStages: loose.optional(),
        upsertGroups: loose.optional(),
        upsertItems: loose.optional(),
        removeStageIds: z.array(z.string()).optional(),
        removeGroupIds: z.array(z.string()).optional(),
        removeItemKeys: z.array(z.string()).optional(),
        upsertReferences: loose.optional(),
        removeReferenceIds: z.array(z.string()).optional(),
        reviewRejected: z.boolean().optional(),
        reviewReasons: z.array(z.string()).nullable().optional(),
        reviewForm: z.object({}).passthrough().nullable().optional(),
      })
      .strict(),
    (input) => deps.plans.update(input)
  );
  planWrite(
    "factory_plan_move",
    "Move an active plan to another channel connected on this computer (1.8.0): { planId, channelId, checkOnly?: boolean } -> { planId, from, to, checked, missing, missingCount, unfinishedJobs, moved }. Copy the plan's files into the new channel's '99 Data Exchange/Sent to YTM/' first (1.13.0: a 'From YTM/gemini/<jobId>/...' file to the same folder of the new channel's '99 Data Exchange/From YTM/'): every auditionFile reported on the plan, the file of every open re-check and accepted revision (1.11.0) and every reference file is checked there (checked = how many distinct files; missing lists up to 500 of the missingCount not found). checkOnly: true only checks and changes nothing. Without it, a missing file or an unfinished job of the plan (queued or running) refuses the move with plan_invalid (details: checked, missing, missingCount / unfinishedJobs) and nothing changes. After the move, the auditionFiles and references play from the new channel; an attempt with no auditionFile plays its job's output from the channel the job ran on; runs and plan-linked sessions need the new channel. Jobs, sessions, results, verdicts, events and spend stay with the plan (same planId). Event plan_moved { from, to, checked }. A plan with an open re-check does not move (1.11.0: plan_invalid, details.reason recheck_open -- withdraw it or wait for the owner's answer). Errors: plan_closed, plan_invalid (same channel, channel not connected, no workspace folder, files missing, unfinished jobs, an open re-check), plan_not_found.",
    z.object({ planId: z.string(), channelId: z.string(), checkOnly: z.boolean().optional() }).strict(),
    (input) => deps.plans.move(input)
  );
  planWrite(
    "factory_plan_close",
    "Close a plan: { planId, status: completed | cancelled, note? } -> { plan, progress }. Only the status changes: running jobs, sessions and files are not touched (cancel jobs with factory_media_cancel_job); open re-checks are withdrawn (1.11.0: event recheck_withdrawn { recheckId, reason: plan_closed }). A closed plan refuses every change (plan_closed).",
    z.object({ planId: z.string(), status: z.string(), note: z.string().nullable().optional() }).strict(),
    (input) => deps.plans.close(input)
  );
  planRead(
    "factory_plan_get",
    "One plan with its derived progress and events: { planId, since? (ISO time: only events after it) } -> { plan, progress: { stages: [counts planned/queued/running/done/failed/interrupted/cancelled/accepted/rejected], groups (1.13.0: counts.picked, counts.noneFits), items (attempts, generated, accepted, rejected, open, waitingReview, missing; 1.13.0: pickTarget, picks: [{ attemptRef, device, at, note }], noneFits: { note, device, at, attempts } | null, notChosen -- attempts without a verdict that no longer wait because the item has its picks or a 'none fits' covering them; never counted as rejected; picked attempts count as accepted, and attempts only external stages report count in attempts/accepted/missing), spend: { usd, gpuMinutes, sessions }, budget: { usd, usedShare, warnings: ['80'|'100'] }, eta: { seconds, gpuTypeId, samples }, notices: [stage_complete | budget_80 | budget_100 | plan_complete | attempts_exhausted { count } | review_waiting { count, passed, rejected } (1.6.0: rejected ones wait only with the plan's reviewRejected)] }, events: [{ at, kind, actor, details }], more, cursor }. Events are the oldest first at or after since; the cursor looks back a minute (some events are stamped just before they are stored) and times have one-second resolution, so events repeat across calls -- drop what you already have. more = true means call again with the cursor at once. If more than 500 events share one second, the excess of that second is skipped. Events: job_created/done/failed/interrupted/cancelled, session_started/ready/stopped (stopReason), result_reported, owner_verdict (rating, reasons, markers, note; overridesValidator: true when the owner accepted an attempt an earlier stage rejected; 1.35.0: answers { fieldId: true | false | 1..10 | an option string } -- the owner's answers to the plan's and the attempt's wave's reviewForm, absent when none; a verdict the owner gives without the required answers, or with an unknown id, a wrong type, a value outside 1..10 or an unknown option, is refused in the app, so every stored answer fits the form as it was then; an answer whose question you removed before a verdict from the other computer was applied is dropped), group_note, group_reviewed { groupId, accepted, rejected, overridesValidator, picked, noneFits } (1.8.0: the owner's verdicts took the wave's waiting count to zero -- recorded once per completion; 1.13.0: picks and 'none fits' finish a wave too, picked/noneFits count them), owner_pick { itemKey, attemptRef, device, note?, overridesValidator?, reviewSeconds? } / owner_unpick { itemKey, attemptRef, device, reason: withdrawn | moved | rejected | none_fits | left_queue } / owner_none_fits { itemKey, device, note, attempts, reviewSeconds? } or { itemKey, device, cleared: true } (1.13.0: the owner picked one attempt of N -- not a verdict: no result row, no owner_verdict; an attempt is never both picked and rejected; reviewSeconds? on owner_pick, owner_none_fits, owner_verdict and recheck_answered = the owner's seconds on the attempt -- a pick or none fits: on the item's attempts -- before deciding, counted while the review tab was visible and the owner active; absent = not measured; ignored on unpick and clear), peer_pick { pickId, fromDevice, itemKey, attemptRef?, action, unchanged? | superseded?, reason? } (1.13.0: a pick given on the other computer was weighed here), rerun_requested, plan_moved { from, to, checked } (1.8.0), recheck_requested { recheckId, kind, itemKey, attemptRef, title } / recheck_answered { recheckId, kind, itemKey, attemptRef, kept, result, device, note? (a kept answer's note), replaced? (true: a newer verdict from the other computer became the answer of an already answered re-check) } / recheck_withdrawn { recheckId, itemKey, attemptRef, note?, reason? } (1.11.0; owner_verdict carries recheckId when it answers a re-check, and a kept answer gives no owner_verdict), plan_*. 1.11.0: progress.rechecksOpen and groups[].counts.rechecks count the open re-checks (never part of waitingReview); progress.rechecks lists every re-check { recheckId, itemKey, attemptRef, kind, title, note, auditionFile, markers, checks, metrics, previousVerdict, status: open | answered | withdrawn, openedAt, closedAt, answer: { result, kept, rating, reasons, markers, note, device, at } | null, withdrawNote, closeReason, currentFile } -- currentFile = the file the attempt plays now: the auditionFile of its newest revision the owner accepted, else its latest reported auditionFile (null = only its job output); deliver that file. Groups carry ownerNote (1.8.0: the owner's note on the wave; note is the factory's context, never overwritten by the owner). In-app counts are read from the jobs themselves. Read-only.",
    z.object({ planId: z.string(), since: z.string().optional() }).strict(),
    (input) => deps.plans.get(input)
  );
  planRead(
    "factory_plan_list",
    "This computer's plans with their progress: { status?: active | completed | cancelled, channelId? } -> { plans: [{ plan, progress }] }. Read-only.",
    z.object({ status: z.string().optional(), channelId: z.string().optional() }).strict(),
    (input) => deps.plans.list(input)
  );
  planRead(
    "factory_plan_todo",
    "What is left in a plan: { planId } -> { short: [{ itemKey, groupId, missing, mode }] (attempts still needed), waitingReview: [{ itemKey, attemptRef, validator: passed | rejected }] (passed the stage before owner review -- or, with the plan's reviewRejected, was rejected there and can be played -- and has no verdict yet; 1.13.0: nor a pick, nor an item decided without it), rerun: [{ itemKey, attemptRef, state: failed | interrupted }] (only while the item is short), rechecks: [{ recheckId, kind, itemKey, attemptRef, openedAt }] (1.11.0: the open re-checks, oldest first -- waiting for the owner apart from waitingReview) }. Read-only.",
    z.object({ planId: z.string() }).strict(),
    (input) => deps.plans.todo(input)
  );
  planWrite(
    "factory_plan_report",
    "Report results of external stages (post-process, validator) or a verdict you relay from chat, in bulk: { planId, rows: [{ stageId (not the in_app stage), itemKey, attemptRef ('job:<jobId>' of the generate job), result: done | failed | accepted | rejected, note? (<= 2000), auditionFile? (the file the owner should hear: a path relative to the channel workspace's '99 Data Exchange/Sent to YTM/'; 1.13.0: or 'From YTM/gemini/<jobId>/<file>' -- a Gemini job's output, reviewed where it is, no copy), checks?: [{ id, label?, value?, unit?, threshold?, pass, severity: info | warn | fail, atSeconds?: [start, end], detail? (<= 200) }] (<= 50), metrics? (<= 50 keys; 1.13.0: fps -- a clip's frame rate for frame steps -- and loop: true -- a clip meant to loop, which gets the seam tools: the last second into the first, five passes in a row, the last and the first frame), rating? (1-10), reasons?, markers?: [{ start, end?, note?, region? (1.13.0: a pin on a picture, { x, y, r } each 0..1 -- x of the width, y of the height, r of the shorter side; for an image start 0, for a video the frame at start) }], referenceIds? (<= 5 ids of the plan's references nearest to this attempt, e.g. your nearest library tracks: the owner's A/B offers them first) }] (<= 200 rows) } -> { stored }. One row per (plan, stage, item, attempt): a repeat replaces it -- except the owner's own verdict, which a relayed owner_review row never replaces (plan_mismatch). All rows are checked first; one bad row stores nothing (plan_mismatch / validation_failed). Each row is recorded as reported by the factory. 1.13.0: rows of an attempt that only external stages report (e.g. an image or clip made outside the app, with a png/jpg/webp/mp4/webm auditionFile) count in the item's attempts, accepted and missing like the app's own jobs; the owner reviews images and video in the same screen. A picked attempt loses its pick when a relayed owner_review row rejects or fails it (owner_unpick reason rejected) or a row of the stage before the review fails or rejects it so it leaves the owner's queue (reason left_queue).",
    z.object({ planId: z.string(), rows: loose }).strict(),
    (input) => deps.plans.report(input)
  );
  planWrite(
    "factory_plan_run_stage",
    "Create the jobs a plan still needs, in one of YOUR running sessions for the plan's channel: { planId, sessionId, itemKeys? | groupId? (default: every item) } -> { created: [{ itemKey, jobId, seed }], skipped: [{ itemKey, missing, reason }], stoppedAt }. Per item: fixed -- up to what the target still misses; until_accepted -- as many as the target still misses (accepted + pending counted), within maxAttempts. An item that lists seeds gets one job per unused seed (a failed or interrupted attempt frees its seed) and is never run without one: when its seeds run out it is listed in skipped. An item without seeds gets that many jobs. At most 200 jobs per call (more: plan_mismatch; run per group or item). Runs of one plan are serialized. Each job gets the item's params, plus its seed in the template's 'seed' parameter. Every job is checked first (session running, yours, the plan's channel and not another plan's; template and params valid); any problem refuses all (plan_mismatch) and creates nothing -- except a template whose minCudaVersion is above the session host's known CUDA, refused with media_gpu_host_incompatible (1.9.0: start a session with that minimum). Input files (image/audio/video params from Sent to YTM) are checked only when each job is created. If creating a job fails after the checks (e.g. ComfyUI down), the jobs before it exist and stoppedAt says where it stopped. The session is linked to the plan for its spend. Nothing ever runs without this call.",
    z.object({ planId: z.string(), sessionId: z.string(), itemKeys: z.array(z.string()).optional(), groupId: z.string().optional() }).strict(),
    (input) => deps.plans.runStage(input)
  );
  planWrite(
    "factory_plan_rerun",
    "One more attempt of one item in one of YOUR running sessions: { planId, sessionId, itemKey, seed? (a seed you give is used as given, even one used before; default: the item's next unused seed; an item that lists seeds and has none left is refused) } -> { created, skipped, stoppedAt }. Same checks as factory_plan_run_stage; an until_accepted item at maxAttempts is refused.",
    z.object({ planId: z.string(), sessionId: z.string(), itemKey: z.string(), seed: z.number().int().optional() }).strict(),
    (input) => deps.plans.rerun(input)
  );
  planWrite(
    "factory_plan_clone_group",
    "Build the next wave from a group: { planId, groupId, newGroupId, title?, paramsPatch? (merged into every copied item's params), seeds? (replace the copied seeds) } -> { plan, progress }. Items are copied as '<newGroupId>/<rest of the key>' with no attempts or results; the new group dependsOn the source. 1.35.0: the new group also takes the source's genre, reviewForm and reviewReasons (a re-run of a batch keeps its genre review).",
    z.object({ planId: z.string(), groupId: z.string(), newGroupId: z.string(), title: z.string().optional(), paramsPatch: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(), seeds: z.array(z.number().int()).optional() }).strict(),
    (input) => deps.plans.cloneGroup(input)
  );
  // BL-173 (FO-REQ-0017, PLAN_RECHECKS_PLAN.md §2.2): re-checks. The top-level fields are named and strict here; the plans core
  // checks every bound.
  planWrite(
    "factory_plan_request_recheck",
    "Send an attempt the owner already rated back to the owner (1.11.0): { planId, itemKey, attemptRef, recheckId (yours: letters, digits, '.', '_', '-', <= 120, unique in the plan), kind: revision | question, title (<= 60: the short reason the owner sees, e.g. 'резкость' or 'голос на 0:25'), note (<= 1000: what was wrong and what changed, or the question), auditionFile? (revision only and required: the fixed file, relative to the channel's '99 Data Exchange/Sent to YTM/', or 1.13.0 'From YTM/gemini/<jobId>/<file>' -- a Gemini output in place; a question plays the attempt's current file), markers?: [{ start, end?, note?, region? (1.13.0: a pin { x, y, r }, 0..1) }] (<= 50, the spots to check), checks? / metrics? (the validator's results for the fixed file, as in factory_plan_report rows) } -> { recheck }. Stored apart from the result rows: the attempt's rows and verdicts do not change. The owner sees it in Review under 'Re-checks', apart from the waves (not in waitingReview; an answer records group_reviewed only when it writes the attempt's first review row), and answers with a verdict -- which becomes the attempt's verdict; an accepted revision becomes its currentFile -- or, for a question, keeps the verdict with a note. Every answer goes into the verdict history with the recheckId (factory_plan_get events: recheck_answered, owner_verdict { recheckId }). The same recheckId with the same content again returns the stored re-check (a safe retry); with other content plan_recheck_exists. Refused: plan_not_found; plan_closed; plan_mismatch (unknown item or attempt; no verdict yet -- details.reason not_rated, it is in the queue already; an open re-check on the attempt -- recheck_open, withdraw it first; a revision without auditionFile; a question with one); plan_invalid (the file is not in Sent to YTM (or, for a 'From YTM/gemini/<jobId>/' path, in that Gemini job's folder) -- file_missing; not a type the player plays -- unsupported_type; no workspace folder). Do not report the fixed file as a factory_plan_report row: at the same key it would replace the original's row.",
    z
      .object({
        planId: z.string(),
        itemKey: z.string(),
        attemptRef: z.string(),
        recheckId: z.string(),
        kind: z.enum(["revision", "question"]),
        title: z.string(),
        note: z.string(),
        auditionFile: z.string().optional(),
        markers: loose.optional(),
        checks: loose.optional(),
        metrics: z.record(z.string(), z.union([z.number(), z.string(), z.boolean(), z.null()])).optional(),
      })
      .strict(),
    (input) => deps.plans.requestRecheck(input)
  );
  planWrite(
    "factory_plan_withdraw_recheck",
    "Take an open re-check back (1.11.0): { planId, recheckId, note? (<= 1000) } -> { recheck }. It leaves the owner's queue on every computer; event recheck_withdrawn { recheckId, itemKey, attemptRef, note? }. An answered or withdrawn re-check is refused with plan_recheck_closed (details.status); an unknown one with plan_mismatch; an unknown plan with plan_not_found, a closed one with plan_closed.",
    z.object({ planId: z.string(), recheckId: z.string(), note: z.string().optional() }).strict(),
    (input) => deps.plans.withdrawRecheck(input)
  );

  // -- BL-174 (GEMINI_MEDIA_PLAN.md §2.7): Google's Gemini API. The module validates every field (per-model rules, bounds);
  // the schemas here name the fields so the operator sees them. No tool sets the key, the switch or the limits (Web only).

  const relativePath = z.string().min(1).max(500);
  const geminiCreateInput = z
    .object({
      channelId: z.string().min(1).max(64),
      kind: z.enum(["image", "video"]),
      model: z.string().min(1).max(80),
      // BL-299 (1.62.0): optional only for a Nano Banana 3 upscale, which takes none; every other job still needs one (superRefine below).
      prompt: z.string().min(1).max(10_000).optional(),
      requestId: z.string().min(1).max(120).optional(),
      dryRun: z.boolean().optional(),
      image: z
        .object({
          size: z.string().max(10),
          // BL-299 (1.62.0): left out only for a Nano Banana 3 upscale (Google keeps each image's ratio).
          aspectRatio: z.string().max(10).optional(),
          // BL-299 (1.62.0): Nano Banana 3 only -- the module validates every value and refuses them on other models.
          task: z.string().max(20).optional(),
          background: z.string().max(20).optional(),
          mimeType: z.string().max(20).optional(),
          thinkingLevel: z.string().max(20).optional(),
          inputs: z.object({ images: z.array(relativePath).max(14).optional(), baseImage: relativePath.optional(), mask: relativePath.optional() }).strict().optional(),
        })
        .strict()
        .optional(),
      video: z
        .object({
          resolution: z.string().max(10),
          aspectRatio: z.string().max(10),
          durationSeconds: z.number().int(),
          personGeneration: z.enum(["allow_all", "allow_adult"]).optional(),
          inputs: z.object({ firstFrame: relativePath.optional(), lastFrame: relativePath.optional(), referenceImages: z.array(relativePath).max(3).optional() }).strict().optional(),
        })
        .strict()
        .optional(),
      /** BL-184 stage 2: the storyboard segment this video renders (both, or neither). */
      storyboardId: z.string().min(1).max(40).optional(),
      segmentId: z.string().min(1).max(40).optional(),
      /** BL-194: the channel's video number this job is for (`video` is the video's settings); omitted: its storyboard's. */
      videoNumber: z.string().min(1).max(12).optional(),
    })
    .strict()
    .superRefine((input, ctx) => {
      // BL-299 review: a missing prompt or image aspect ratio is validation_failed exactly as before 1.62.0, except for an image
      // upscale (only Nano Banana 3 has one: the module refuses an upscale on any other model, again as validation_failed).
      if (input.kind === "image" && input.image?.task?.toLowerCase() === "upscale") return;
      const missing = (path: Array<string>) => ctx.addIssue({ code: "invalid_type", expected: "string", input: undefined, path, message: "Invalid input: expected string, received undefined" });
      if (input.prompt === undefined) missing(["prompt"]);
      if (input.image !== undefined && input.image.aspectRatio === undefined) missing(["image", "aspectRatio"]);
    });
  const geminiGetJobInput = z
    .object({
      jobId: z.string().min(1).max(80).optional(),
      channelId: z.string().min(1).max(64).optional(),
      status: z.enum(["queued", "submitting", "running", "done", "failed"]).optional(),
      limit: z.number().int().min(1).max(50).optional(),
    })
    .strict();

  registerTool(
    "factory_gemini_get_status",
    {
      description:
        "Images and video through Google's Gemini API (1.12.0; no server is rented, each result is paid): what you may do now. -> { enabled (the owner's switch, off by default), keyConfigured, keyHint (last 4 characters only), keyStatus ('ok' | 'payment_required': the Google prepaid balance is empty), gatewayEnabled (the owner's 'Media gateway' toggle), limits: { maxUsdPerJob, maxUsdPerDay, maxUsdPerMonth, maxActiveJobs }, spend: { todayUsd, monthUsd (finished jobs' costs + active jobs' estimates, this computer's local day/month), activeUsd, activeJobs, account (1.19.0): { todayUsd, monthUsd (this computer plus every other computer that uses the SAME Gemini key, from their spend reports -- what the per-day and per-month limits are checked against), keyKnown (false = no usable key here: only this computer counts), otherComputers: [{ deviceId, hostname, todayUsd, monthUsd, updatedAt, stale }] } }, pricesAsOf, models: [image: { model, label, sizes, usdPerImage, usdPerMillionTokens, options? (1.62.0, Nano Banana 3 only: { aspectRatios, tasks, backgrounds, mimeTypes, thinkingLevels, mask, upscaleSizes, maxInputImages, layers: { min, max } }) } | video: { model, label, resolutions, usdPerSecond (Omni: an estimate, billed by tokens), referenceImages, frames (first/last frames accepted), retiresOn (Google's shutdown date, YYYY-MM-DD, or null), usdPerMillionTokens? (Omni), durationSeconds (1.55.0: { min, max, maxWithLastFrame } whole seconds), aliases (1.55.0: deprecated ids accepted for this model) }] }. Since 1.55.0 the only video model is gemini-omni-1.2-flash; gemini-omni-1.1-flash is a deprecated alias of it (accepted by factory_gemini_create_job, sent and recorded as 1.2; Google routes 1.1 to 1.2 from 2026-12-03). The Veo 3.1 previews were removed in 1.21.0. Limits and spend are per computer. Read-only.",
      inputSchema: emptyInput,
    },
    async () => successResult(await deps.gemini.getStatus())
  );

  registerTool(
    "factory_gemini_create_job",
    {
      description:
        "Generate ONE image (Nano Banana) or ONE video (Gemini Omni) for a channel through Google's Gemini API, paid per result (1.12.0; Omni 1.15.0; Veo removed 1.21.0; Omni 1.2 1.55.0): { channelId, kind: 'image' | 'video', model, prompt, requestId? (yours, <= 120 letters/digits/'.'/'_'/'-': the same id with the same content returns the first job -- use it to retry safely; with other content gemini_request_exists), dryRun? (true: only { dryRun, estimateUsd, allowed, refusal, spend } -- nothing stored, no gate), image?: { size: '1K' | '2K' | '4K' | '8K' (uppercase K; Nano Banana 2 Lite: 1K only; 8K: Nano Banana 3 only), aspectRatio: 1:1 2:3 3:2 3:4 4:3 4:5 5:4 9:16 16:9 21:9 (Nano Banana 3 also 1:4 4:1 1:8 8:1), inputs?: { images: [up to 14 reference/edit images], baseImage?, mask? (Nano Banana 3) }, task?, background?, mimeType?, thinkingLevel? (Nano Banana 3, see below) }, video?: { resolution: '720p' | '1080p', aspectRatio: '16:9' | '9:16', durationSeconds: a whole number 3-15 (1.55.0; was 4 | 6 | 8; with a lastFrame at most 10), inputs?: { firstFrame?, lastFrame? (needs firstFrame) } } } -> { job } (status 'queued'; the app sends it within seconds). ONE image or video per job: the estimate and the per-job limit assume one image, so do not ask for several in one prompt (Google would make and charge each) -- except Nano Banana 3's tasks, priced for what they return: layers as 6 images, upscale one per input image, svg_layering as 7 (the SVG as 6 + its preview). A missing prompt, or an image block without aspectRatio, is validation_failed on every model and task except a Nano Banana 3 upscale (which takes neither). Image models: gemini-nano-banana-2.1, gemini-3.1-flash-lite-image, gemini-3-pro-image, gemini-nano-banana-3 (1.62.0); video: gemini-omni-1.2-flash (1.55.0; text-to-video, first frame, first + last frame -- a loop: the same file as both; one synchronous call, priced by Google's token counts, about $0.07 per second at 720p and $0.104 at 1080p; gemini-omni-1.1-flash is a deprecated alias, sent and recorded as 1.2) -- see factory_gemini_get_status for prices. The default per-job limit is $2 (1.55.0; was $1), which every clip fits (the largest, 1080p 15 s, about $1.58); where the owner's stored limit is $1, a 720p 15 s clip ($1.06) and 1080p clips of 10 s or more are refused with gemini_limit_exceeded per_job until the owner raises it. Input images are paths relative to the channel's 99 Data Exchange/Sent to YTM/ (png, jpg, jpeg, webp; <= 7 MB each, <= 12 MB together). Outputs and manifest.json land in the channel's 99 Data Exchange/From YTM/gemini/<jobId>/. Refusals: gemini_disabled (the owner's switch is off), gemini_key_missing, gemini_limit_exceeded (details.limit: per_job | per_day | per_month | active_jobs, with limitUsd, spentUsd, estimateUsd; since 1.19.0 per_day / per_month spentUsd is every computer on the same Gemini key, with otherComputersUsd when the others spent something), gemini_invalid_params (details.field), gemini_input_unavailable, gemini_workspace_unavailable, gemini_request_exists, validation_failed. Poll factory_gemini_get_job. Recorded as done by the Factory Operator. BL-184 (1.16.0): a video whose first and last frames are two different images needs an approved storyboard: give storyboardId + segmentId of the approved latest version, its segment's from/to keyframes being exactly the two frames (same files by sha256); otherwise storyboard_not_approved (details.reason: no_link | not_found | not_approved | segment_not_found | frames_mismatch) and nothing is sent or charged. One image (a first frame only, or the same file as both) never needs one. Checked after the inputs are read and before the estimate; a dryRun reports it as refusal. The job shows storyboard { storyboardId, versionNumber, segmentId } or null. BL-194 (1.20.0): videoNumber? (a video of the channel, e.g. 'V49'; `video` stays the video's settings) -- omitted, the job takes its storyboard's video; the job shows video ('V49' or null). A number the channel cannot link is refused before the estimate and any charge: video_not_found or video_in_dispute. BL-299 (1.62.0, FO-REQ-0071): gemini-nano-banana-3 (Google's pages read 2026-12-12; same token rates as 2.1: $0.0336 1K, $0.0504 2K, $0.1134 4K, $0.3402 8K per image; one call through the Interactions API with a 10-minute timeout) takes, in image: task? 'generate' (default) | 'layers' (split the ONE given image into 3-6 full-canvas PNG layers, layer 0 the inpainted background; name the layers in the prompt; PNG forced; background only auto; priced for 6 images) | 'upscale' (1-14 images, NO prompt, NO aspectRatio, size 2K | 4K | 8K, one result per image in input order; 8K needs a 2K-tier input: more than 2,048 patches of 32x32 px or a long side >= 4,096 px; each side 16-16384 px, <= 8192x8192 pixels, within 1:8-8:1) | 'svg_layering' (a layered SVG with live text plus a flattened PNG preview; no background, no mimeType; the estimate counts the SVG as 6 images + the preview -- Google gives no SVG token count, the cost is Google's); background? 'auto' | 'transparent' (PNG only: with mimeType image/jpeg refused) | 'opaque'; mimeType? 'image/png' | 'image/jpeg' (Google's default is JPEG for an opaque result); thinkingLevel? 'minimal' | 'medium' (Google's default) | 'high' (not with upscale); inputs.baseImage + inputs.mask (a mask edit, task generate only: the mask a PNG by content, exactly the base image's size, white = editable, black = kept; a JPEG base image with an EXIF orientation other than 1 (rotated or mirrored) is refused, gemini_invalid_params image.inputs.baseImage -- whether Google matches the mask to its stored or displayed pixels is UNVERIFIED: save it upright or as PNG; both count toward the 14 images; references beside a mask are allowed but UNVERIFIED -- Google's sample has none). Values in any letter case (TRANSPARENT = transparent). Any of these on another model: gemini_invalid_params naming the field; every rule above is checked before anything is stored or charged (the mask edit's base-image bounds, 512x512 to the 2K patch budget, are left to Google). Outputs keep every part in Google's order as image-<n>.<png|jpg|svg>, each with part: background | layer (layers), svg | preview (svg_layering), upscaled (upscale); the job's costUsd is Google's token count for the whole call, never below the table price of its raster images at the size asked for -- an upscale's too (4K $0.1134, 8K $0.3402 per result); without Google's counts that table price, and a layered SVG the larger of its preview's table price and the job's estimate (costBasis price_table either way). A 503 is retried like every 5xx; no streaming and no region choice (neither is documented on Google's Gemini API pages).",
      inputSchema: geminiCreateInput,
    },
    async (args) => {
      const input = parseInput(geminiCreateInput, args);
      if (!input.dryRun) await deps.assertMutationAllowed();
      return successResult(await deps.gemini.createJob(input));
    }
  );

  registerTool(
    "factory_gemini_get_job",
    {
      description:
        "One Gemini job by jobId -> { job }, or the newest jobs -> { jobs } (optional channelId, status, limit <= 50, default 20) (1.12.0). Job: { jobId, channelId, requestId, kind, model, prompt, params, inputs: [{ role (1.62.0: also base_image | mask), path, mimeType, bytes, sha256 }], status: queued | submitting | running (a video Google is still making) | done | failed, estimateUsd, costUsd, costBasis: usage (Google's token counts) | price_table (no counts: the table price, or for an Omni video or a layered SVG the job's table-based estimate) | not_charged | unknown_outcome (sent, then lost: counted at its estimate), outputs: [{ path (relative to From YTM, e.g. gemini/<jobId>/image-1.png), localPath, kind, mimeType, bytes, sha256, assetId, note, part? (1.62.0, Nano Banana 3: background | layer | svg | preview | upscaled) }], error, errorCode (gemini_blocked: change the prompt; gemini_invalid_request; gemini_rate_limited / gemini_unavailable after 3 attempts; gemini_payment_required; gemini_key_invalid; gemini_key_missing; gemini_disabled; gemini_input_changed; gemini_timeout; gemini_interrupted; gemini_expired; gemini_output_failed; media_gateway_disabled), attempts, createdBy, createdAt, submittedAt, finishedAt }. Unknown id: gemini_job_not_found. BL-236 (1.40.0): kind may also be speech (a take, see factory_speech_get_job) or voice_design (a paid voice design, recorded so it counts in the spend). Read-only.",
      inputSchema: geminiGetJobInput,
    },
    async (args) => successResult(await deps.gemini.getJobs(parseInput(geminiGetJobInput, args)))
  );

  // -- BL-236 (FO-REQ-0050, ADR 0057): speech and the channel voice registry. The modules validate every field; the schemas here
  // name them. No tool sets a key, a switch or a limit, and no tool takes audio (designed voices only, never cloned).

  const speechProvider = z.enum(["gemini", "elevenlabs"]);
  const speechCreateInput = z
    .object({
      provider: speechProvider,
      channelId: z.string().min(1).max(64),
      voice: z.string().min(1).max(80),
      text: z.string().min(1).max(10_000),
      model: z.string().min(1).max(80).optional(),
      style: z.string().min(1).max(1000).optional(),
      outputFormat: z.string().min(1).max(40).optional(),
      requestId: z.string().min(1).max(120).optional(),
      dryRun: z.boolean().optional(),
      videoNumber: z.string().min(1).max(12).optional(),
      timestamps: z.boolean().optional(),
    })
    .strict();
  const speechGetJobInput = z
    .object({
      jobId: z.string().min(1).max(80).optional(),
      provider: speechProvider.optional(),
      channelId: z.string().min(1).max(64).optional(),
      status: z.enum(["queued", "submitting", "running", "done", "failed"]).optional(),
      limit: z.number().int().min(1).max(50).optional(),
    })
    .strict();
  const voiceListInput = z.object({ channelId: z.string().min(1).max(64), provider: speechProvider.optional(), includeArchived: z.boolean().optional() }).strict();
  const voiceDesignInput = z
    .object({
      channelId: z.string().min(1).max(64),
      provider: speechProvider,
      name: z.string().min(1).max(60),
      description: z.string().min(1).max(1000),
      previewText: z.string().min(1).max(1000).optional(),
      previews: z.number().int().min(1).max(3).optional(),
      model: z.string().min(1).max(80).optional(),
    })
    .strict();
  const voiceApproveInput = z.object({ channelId: z.string().min(1).max(64), voiceId: z.string().min(1).max(90), previewId: z.string().min(1).max(4) }).strict();
  const voiceUpdateInput = z.object({ channelId: z.string().min(1).max(64), voiceId: z.string().min(1).max(90), name: z.string().min(1).max(60).optional(), archived: z.literal(true).optional() }).strict();

  registerTool(
    "factory_speech_get_status",
    {
      description:
        "Speech (TTS) through Gemini or ElevenLabs (1.40.0; 1.44.0 accountLimit / monthlyLimit): what you may do now, per provider. -> { providers: { gemini: { units: 'usd', enabled (the owner's Gemini switch, shared with images/video), keyConfigured, keyHint (last 4), keyStatus, gatewayEnabled, limits: { maxUsdPerJob, maxUsdPerDay, maxUsdPerMonth, maxActiveJobs } (the Gemini limits, shared with images/video), spend (as factory_gemini_get_status), models: [{ model, label, audioTokensPerSecond, usdPerMinute, usdPerMillionTokens: { input, audioOutput }, pricesChangeAt (the announced doubling, 2027-01-01), usdPerMillionTokensAfterChange, maxTextChars }], defaultModel, sampleRateHz (24000: Google's own, not resampled), outputFile }, elevenlabs: { units: 'characters', enabled (its own switch, off by default), keyConfigured, keyHint (last 4), keyStatus, gatewayEnabled, limits: { maxCharsPerJob, maxCharsPerDay, maxCharsPerMonth, maxActiveJobs }, outputFormat (the owner's on this computer, default mp3_44100_128), outputFormats, usage: { todayChars, monthChars, activeChars, activeJobs, todayUsd, monthUsd (this computer; list-price estimate, the subscription pays), account: { todayChars, monthChars, todayUsd, monthUsd (this computer plus every other computer on the SAME ElevenLabs key -- what the per-day limit (and the per-month one while no account threshold is stored) are checked against), keyKnown, otherComputers: [{ deviceId, hostname, todayChars, monthChars, todayUsd, monthUsd, updatedAt, stale }] } }, accountLimit (1.44.0: the ElevenLabs account's subscription as last read on this computer -- { tier, characterLimit, characterCount, nextResetAt, readAt } -- or null; characterLimit is the monthly threshold, read at start, before a take when older than 10 minutes, after the reset date), monthlyLimit (1.44.0: what the per-month check uses now: { source: 'elevenlabs_account' | 'settings' (no account threshold stored: the owner's maxCharsPerMonth), limitChars, usedChars, resetAt }), pricesAsOf, defaultModel, models: [{ model, label, usdPer1kChars, maxChars }], designModel } } } -- a provider that cannot be read shows { available: false, errorCode }. Both providers' limits are shared by every computer (the switch and ElevenLabs' output format stay per computer), and their day / month spend is summed over the computers on the same key. Never a key. Read-only.",
      inputSchema: emptyInput,
    },
    async () => successResult(await deps.speech.getStatus())
  );

  registerTool(
    "factory_speech_create_job",
    {
      description:
        "Speak ONE take of text in an APPROVED voice of the channel (1.40.0), paid: { provider: 'gemini' | 'elevenlabs', channelId, voice (the voice's name or voiceId from factory_voice_list -- approved, this channel, this provider), text (Gemini <= 2500 characters; ElevenLabs <= 5000, eleven_v3 and the owner's per-take limit (default 2000) may be lower -- so one take finishes within the call's time limit; a 60 s story is about 900 English characters -- one take, no stitching), model? (Gemini: gemini-3.8-flash-tts (default) | gemini-3.8-flash-lite-tts; ElevenLabs: eleven_v4 (default) | eleven_v3 | eleven_multilingual_v2 | eleven_flash_v2_5), style? (Gemini only: a natural-language direction, e.g. 'like a bedtime story, warm and slow'; ElevenLabs refuses it -- write audio tags such as [whispers] [laughs] [pause] into the text instead), outputFormat? (ElevenLabs only: mp3_44100_128 (default; the owner's setting) | mp3_44100_192 | mp3_44100_96 | mp3_44100_64 | pcm_24000 | pcm_44100 | pcm_48000 (saved as WAV) -- a higher format may need a higher ElevenLabs plan), requestId? (yours: the same id with the same take returns the first job; other content: gemini_request_exists / elevenlabs_request_exists), dryRun? (true: only the estimate -- Gemini { estimateUsd, allowed, refusal, spend }; ElevenLabs { chars, estimateUsd, allowed, refusal, usage } -- nothing stored), videoNumber? ('V49'), timestamps? (1.60.0, ElevenLabs only; Gemini refuses true with gemini_invalid_params: true = the take also gets ElevenLabs' per-character timing, saved next to it as take-1.<mp3|wav>.alignment.json = { format: 'elevenlabs-alignment/1', take, take_sha256 (the saved take's), voice_id, model_id, alignment: { characters, character_start_times_seconds, character_end_times_seconds }, normalized_alignment (same shape, or null) }, and the job's output names it (alignmentPath); 1.61.0: a charged take is never thrown away over its timing -- if ElevenLabs' timing cannot be used or the sidecar cannot be written, the take is saved without it, alignmentPath null and alignmentError saying why; same characters and limits; without it the take is exactly as before) } -> { provider, job } (status queued; sent within seconds). Output in the channel's 99 Data Exchange/From YTM/<gemini|elevenlabs>/<jobId>/take-1.<wav|mp3> with manifest.json written last (kind speech, the sample rate and length); review it with factory_plan_report auditionFile 'From YTM/<provider>/<jobId>/take-1.wav'. Gemini: a WAV at Google's own 24 kHz, priced by Google's token counts and never below the file's length (25 audio tokens a second); ElevenLabs: limits in characters (a Japanese character is one), cost the characters at the list price. Refusals: voice_not_approved (details.reason: not_found | draft | archived | other_provider), gemini_disabled / elevenlabs_disabled (the owner's switch), gemini_key_missing / elevenlabs_key_missing, gemini_limit_exceeded (USD) / elevenlabs_limit_exceeded (details.limit per_job | per_day | per_month | active_jobs, with limitChars, usedChars (every computer on the key), otherComputersChars, chars; per_month also source 'elevenlabs_account' | 'settings' and resetAt (1.44.0)), gemini_invalid_params / elevenlabs_invalid_params (details.field), gemini_workspace_unavailable / elevenlabs_workspace_unavailable, video_not_found, validation_failed. No audio is ever taken: designed voices only. Recorded as done by the Factory Operator.",
      inputSchema: speechCreateInput,
    },
    async (args) => {
      const input = parseInput(speechCreateInput, args);
      if (!input.dryRun) await deps.assertMutationAllowed();
      return successResult(await deps.speech.createJob(input));
    }
  );

  registerTool(
    "factory_speech_get_job",
    {
      description:
        "One speech job by jobId (gm_… Gemini, el_… ElevenLabs) -> { provider, job }, or the newest speech jobs and voice designs -> { jobs: [{ provider, ...job }] } (optional provider, channelId, status, limit <= 50, default 20; newest first) (1.40.0). Job (Gemini): as factory_gemini_get_job with kind speech | voice_design, prompt = the text, params { voice: { voiceId, name, providerVoiceId }, style } and outputs [{ path, kind: audio, mimeType, bytes, sha256, sampleRateHz, durationSeconds, assetId }]; (ElevenLabs): { jobId, channelId, requestId, kind: speech | voice_design, model, text, params { voice, outputFormat, timestamps? }, status, chars, chargedChars, estimateUsd, costUsd, costBasis: list_price | not_charged | unknown_outcome, outputs (1.60.0: a take asked with timestamps also has alignmentPath / alignmentLocalPath, its timing sidecar; 1.61.0: when the take was saved without one -- ElevenLabs' timing unusable, or the sidecar not writable -- both are null and alignmentError says why; with a path, alignmentError means normalized_alignment was dropped (null in the sidecar), the job still done and counted as a plain take; only an answer without usable audio is refused before anything is saved: elevenlabs_unavailable, counted as charged, not retried), error, errorCode (elevenlabs_blocked, elevenlabs_invalid_request, elevenlabs_rate_limited / elevenlabs_unavailable after 3 attempts, elevenlabs_payment_required (plan or characters), elevenlabs_key_invalid, elevenlabs_key_missing, elevenlabs_disabled, elevenlabs_interrupted, elevenlabs_output_failed, media_gateway_disabled), attempts, createdBy, createdAt, submittedAt, finishedAt, video }. Unknown id: gemini_job_not_found / elevenlabs_job_not_found. Read-only.",
      inputSchema: speechGetJobInput,
    },
    async (args) => successResult(await deps.speech.getJobs(parseInput(speechGetJobInput, args)))
  );

  // -- BL-253 (FO-REQ-0054, docs/roadmap/plans/ELEVENLABS_SFX_MUSIC_PLAN.md): ElevenLabs sound effects and music, on the speech switch
  // and limits. The module validates every field; the schemas here name them.
  const sfxCreateInput = z
    .object({
      channelId: z.string().min(1).max(64),
      text: z.string().min(1).max(1000),
      durationSeconds: z.number().optional(),
      promptInfluence: z.number().optional(),
      loop: z.boolean().optional(),
      outputFormat: z.string().min(1).max(40).optional(),
      requestId: z.string().min(1).max(120).optional(),
      dryRun: z.boolean().optional(),
      videoNumber: z.string().min(1).max(12).optional(),
    })
    .strict();
  const musicCreateInput = z
    .object({
      channelId: z.string().min(1).max(64),
      prompt: z.string().min(1).max(2000),
      durationSeconds: z.number(),
      forceInstrumental: z.boolean().optional(),
      outputFormat: z.string().min(1).max(40).optional(),
      requestId: z.string().min(1).max(120).optional(),
      dryRun: z.boolean().optional(),
      videoNumber: z.string().min(1).max(12).optional(),
    })
    .strict();
  const SOUND_COMMON =
    "Paid, on the owner's ElevenLabs switch and the same limits as speech (factory_speech_get_status elevenlabs: maxCharsPerJob / per day / per month (the account threshold) / active jobs, counted in ElevenLabs credits = characters). outputFormat? as speech (default the owner's mp3_44100_128; pcm_* saved as WAV). requestId? (the same id with the same request returns the first job; other content: elevenlabs_request_exists), dryRun? (true: { dryRun, kind, credits, estimateUsd, allowed, refusal, usage }, nothing sent or stored), videoNumber? ('V49') -> { provider: 'elevenlabs', job } (status queued; sent within seconds). Follow it with factory_speech_get_job { jobId } (kind sfx | music). The manifest.json (written last) records kind, prompt, params, model and the account tier (for SOURCES.md). Refusals: elevenlabs_disabled, elevenlabs_key_missing, elevenlabs_limit_exceeded (details.limit per_job | per_day | per_month | active_jobs), validation_failed (an out-of-range field), elevenlabs_workspace_unavailable, video_not_found. Terms (ElevenLabs): sound-effect output only combined with other material, never standalone; no building a music library for others from the output. Recorded as done by the Factory Operator.";

  registerTool(
    "factory_sfx_create_job",
    {
      description: `ONE sound effect through ElevenLabs Sound Effects (1.45.0, model eleven_text_to_sound_v2): { channelId, text (the sound, e.g. 'soft felt ding, short, warm'; <= 1000 characters), durationSeconds? (0.5-30; omitted: ElevenLabs picks it -- 1,200 credits (30 s) are reserved against the limits until it finishes, then it is counted at 40 per second of the result; give it for a pack of short sounds so the reservations do not crowd the daily limit), promptInfluence? (0-1, default 0.3: higher follows the prompt more literally), loop? (a seamless loop), ... } Credits: 40 per second (1.2 s = 48). Output: 99 Data Exchange/From YTM/elevenlabs/<jobId>/sfx-1.<mp3|wav>. ${SOUND_COMMON}`,
      inputSchema: sfxCreateInput,
    },
    async (args) => {
      const input = parseInput(sfxCreateInput, args);
      if (!input.dryRun) await deps.assertMutationAllowed();
      return successResult(await deps.speech.createSound("sfx", input));
    }
  );

  registerTool(
    "factory_music_create_job",
    {
      description: `ONE music track through ElevenLabs Music (1.45.0, model music_v2_5): { channelId, prompt (mood, instruments, tempo, structure; no artist names or song titles -- ElevenLabs Music terms; <= 2000 characters), durationSeconds (10-180: a longer track would not come back within the call's time limit), forceInstrumental? (default true: no vocals), ... } Credits: about 900 per minute (90 s = 1,350) -- the owner's per-job limit (default 2,000) allows about 2 minutes; list price $0.15 per minute. Output: 99 Data Exchange/From YTM/elevenlabs/<jobId>/music-1.<mp3|wav>. ${SOUND_COMMON}`,
      inputSchema: musicCreateInput,
    },
    async (args) => {
      const input = parseInput(musicCreateInput, args);
      if (!input.dryRun) await deps.assertMutationAllowed();
      return successResult(await deps.speech.createSound("music", input));
    }
  );

  const VOICE_SHAPE =
    "Voice: { voiceId, channelId, name, provider: gemini | elevenlabs, providerVoiceId (what the provider speaks with; null for a draft), description, model, status: draft | approved | archived, previews: [{ previewId (p1..p3), file (relative to the channel's 99 Data Exchange/From YTM/, e.g. elevenlabs/voices/<voiceId>/preview-1.mp3 -- play it in place, or report it as an auditionFile 'From YTM/<file>'), mimeType, bytes, sha256, sampleRateHz, durationSeconds, providerRef, jobId (the paid design) }], approvedPreviewId, createdAt, createdBy, approvedAt, approvedBy, updatedAt }.";

  registerTool(
    "factory_voice_list",
    { description: `A channel's designed voices on this computer (1.40.0): { channelId, provider?, includeArchived? (default false) } -> { voices } (newest first). ${VOICE_SHAPE} Read-only, local.`, inputSchema: voiceListInput },
    async (args) => successResult(await deps.voices.list(parseInput(voiceListInput, args)))
  );

  registerTool(
    "factory_voice_design",
    {
      description: `Design a voice for a channel from a TEXT DESCRIPTION (1.40.0), paid: { channelId, provider: gemini | elevenlabs, name (<= 60; unique per channel and provider among voices not archived -- voice_name_taken, checked before anything is paid), description (10-1000 characters, e.g. 'young adult woman ~20, soft warm voice, calm, slightly playful, clear neutral English, cozy storyteller' -- an ADULT voice; never a real person, a seiyuu or an existing character), previewText? (what the previews say; ElevenLabs: 100-1000 characters), previews? (1-3; default ElevenLabs 3 from one call, Gemini 1 -- each Gemini preview is its own designed voice and its own paid design; Google keeps a designed voice about a year, at most 200 per project), model? } -> { voice } (status draft, its previews saved as files in From YTM/<provider>/voices/<voiceId>/). Paid through the provider's own switch, key and limits and recorded as a voice_design job (factory_speech_get_job). The voice speaks only after the owner approves one preview (in the app, or relayed with factory_voice_pick). No audio is taken: designed, never cloned. Refusals: voice_name_taken, gemini_disabled / elevenlabs_disabled, *_key_missing, *_limit_exceeded, voice_registry_unavailable (no workspace folder), validation_failed. ${VOICE_SHAPE}`,
      inputSchema: voiceDesignInput,
    },
    async (args) => {
      const input = parseInput(voiceDesignInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.voices.design(input));
    }
  );

  registerTool(
    "factory_voice_pick",
    {
      description: `Relay the OWNER's pick of a draft voice's preview (1.40.0) -- only what the owner chose: { channelId, voiceId, previewId } -> { voice } (approved; ElevenLabs saves the chosen design as a voice of the account and its voice_id becomes providerVoiceId; Gemini keeps the preview's voice id). Refusals: voice_not_found (another channel's voice, or no such preview id on a draft), voice_invalid_state (not a draft), elevenlabs_key_missing. Recorded as approved by the Factory Operator. ${VOICE_SHAPE}`,
      inputSchema: voiceApproveInput,
    },
    async (args) => {
      const input = parseInput(voiceApproveInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.voices.approve(input));
    }
  );

  registerTool(
    "factory_voice_update",
    {
      description: `Rename or archive a channel's voice (1.40.0): { channelId, voiceId, name? (unique per channel and provider among voices not archived), archived?: true } -> { voice }. An archived voice no longer speaks and frees its name; it cannot be changed or brought back. Refusals: voice_not_found, voice_name_taken, voice_invalid_state (archived). Local only. ${VOICE_SHAPE}`,
      inputSchema: voiceUpdateInput,
    },
    async (args) => {
      const input = parseInput(voiceUpdateInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.voices.update(input));
    }
  );

  // -- BL-176 (LIVE_STREAMS_PLAN.md §3.4/§3.11): live streams. Reads the module's fixed-code status; the map is a local write.
  const liveStatusInput = z.object({ channelId: z.string().min(1).max(64).optional() }).strict();
  const liveMapInput = z
    .object({
      channelId: z.string().min(1).max(64),
      items: z.array(z.object({ videoId: z.string().regex(/^[A-Za-z0-9_-]{11}$/), file: z.string().min(1).max(500) }).strict()).min(1).max(200),
    })
    .strict();
  // BL-207: the shape only (language → { title, description }); the live-streams validator checks every code and bound.
  const liveLocalizationsInput = z
    .object({
      channelId: z.string().min(1).max(64),
      localizations: z.record(z.string().min(1).max(32), z.object({ title: z.string(), description: z.string() }).strict()),
    })
    .strict();

  registerTool(
    "factory_live_get_status",
    {
      description:
        "Live streams (1.14.0): every 24/7 stream on THIS computer and the ones other computers report (about 1-2 minutes behind), optionally for one channelId -> { streams: [{ device: { deviceId, hostName, thisComputer }, updatedAt, channelId, state: off | ended_by_youtube (start a new broadcast in the app) | starting | live | replaying (the next video is not on the Mac: the copied ones are replayed) | no_source | reconnecting, since (ISO, when the owner turned it on), playing: { index, total, videoId } | null, health: { lifeCycleStatus, streamStatus, healthStatus, issueTypes: [YouTube's configurationIssues types] } | null (polled every 5 minutes), lastInterruption: { at, cause: encoder_exit | source_missing | pass_end | replay_end } | null, viewers }], segments (1.25.0, this computer only): [{ channelId, enabled, lengthMinutes, switchHourUtc, recordingsPlaylist: { id, title } | null, current: { broadcastId, startedAt, switchDueAt } | null, segments: [{ broadcastId, startedAt, endedAt, overlapMs, rotation: [videoId], recording: none | recorded, playlist: none | pending | added | failed }] (last 30 days, newest first), failures: [{ at, stage: authorize | insert | bind | go_live | handover }], lastSwitchedAt }], localizations (1.27.0, this computer only): [{ channelId, localizations: { <language>: { title, description } } | null, problem: invalid_stored | null, warnings: [video_settings_not_saved | video_settings_invalid (the set is written only as part of the saved video settings) | baseline_language_in_set (the channel's base language is now in the set: the step fails on every broadcast until it is removed) | no_baseline (the channel has no base language: nothing is written)], lastStep: { at, broadcastId, ok, skipped?: fields_failed | stream_stopped | broadcast_replaced, failure?: read_back_mismatch | failed } | null }], encoders (1.37.0, this computer only): [{ channelId, helperState (running | replaying | restarting | waiting_for_source | starting | null = no fresh status), running (sending now), sampledAt, speed (ffmpeg's speed, the average since its run began; 1.0 = real time), recentSpeed (over the last minute, measured only while an upload runs here, else null), bitrateKbps (sent), targetBitrateKbps (the encoder's setting: the stream's own or this computer's), outTimeSeconds, lagSeconds (how far the output is behind the clock in this run; growing = the link starves), lagEstimated (true: from the speed, for an encoder started before 1.37.0) }], upload (1.37.0): { active (an upload is being sent or held here now), limit: none | limited (at capMbps while a stream here is on) | held (no new chunk: a stream sent below 0.97x for guardMinutes; released at 0.99x for a minute, or after 30 minutes at most), capMbps (0 = no limit), guardMinutes (0 = never held), heldSince, heldForChannelId, ceilingReleasedAt } | null, sources (1.38.0, this computer only): [{ channelId, sourceMode: videos (the rotation of published videos) | segments (the owner's selection from the channel's segment library, 04 Videos/Live Segments/seg-<seq>.mp4 + .json sidecar; then streams[].playing is null), library: { available, reason: workspace_not_configured | workspace_unavailable (the drive is away) | library_missing | null } | null (null in videos mode: not looked at; in segments mode read at most every 30 s), selection: { segments (selected), playable (their last check passed), minutes (of the playable ones) }, current: { seq, title, offsetSeconds, track (the sidecar track playing at that offset, or null) } | null (videos mode, or not playing) }] }. Only the owner switches the source and chooses segments, in the app; nothing in the library is ever deleted by the app. While «Перезапуск эфира» is on, the app itself switches the broadcast before 12 h (the owner's setting). Streams run only on the Mac running the app as its system service; only the owner starts, stops or edits a broadcast, in the app. Never a key, URL or error text. Read-only, local (no YouTube call).",
      inputSchema: liveStatusInput,
    },
    async (args) => successResult(await deps.live.getStatus(parseInput(liveStatusInput, args)))
  );

  registerTool(
    "factory_live_map_sources",
    {
      description:
        "Tell the app which original file is which published video, for live streams (1.14.0): { channelId (connected here, with a workspace folder), items: [{ videoId (11 characters), file (a path relative to the channel workspace, '/' between folders, e.g. '04 Videos/10 October/1013 V47/V47 Japan Countryside Music.mp4') }] (1-200) } -> { results: [{ videoId, file, status: accepted | refused, reason?, detail? }] }. Each item is checked: the video is this channel's and public now (YouTube is asked: one read per call), the file is a regular file inside the workspace (no '..', no absolute path, no symlink out), and its duration is within 1 s of the video's, with AAC sound at 44.1/48 kHz, at most 2 channels. reason: not_channel_video | private | unlisted | scheduled | not_found | unknown | file_unavailable | no_video_stream | audio_unsupported | duration_unknown | duration_mismatch. Accepted items are stored (a later call replaces a video's file). The map only offers files: the owner builds the rotation and starts streams in the app; nothing here reaches a broadcast. Refused without a workspace folder: live_stream_workspace_unavailable. Passes the device mutation gate; recorded as done by the Factory Operator.",
      inputSchema: liveMapInput,
    },
    async (args) => {
      const input = parseInput(liveMapInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.live.mapSources(input));
    }
  );

  registerTool(
    "factory_live_save_localizations",
    {
      description:
        "Set the translations of a live stream's title and description (1.27.0): { channelId (a stream on THIS computer), localizations: { <language>: { title, description } } } -> { localizations (the stored set), warnings: [{ code: video_settings_not_saved | video_settings_invalid | baseline_language_in_set | no_baseline, message, language? }] }. One set per stream: every broadcast and every segment gets it, written after Start right after the video's fields (and only when they were written), as part of the stream's saved video settings -- without them nothing is written (a warning, not a refusal); likewise a set holding the channel's current base language (baseline_language_in_set, with language) or a channel without a base language (no_baseline) is saved with a warning, never written. The set REPLACES the stored one; {} clears it. A language must be an exact YouTube code (pt-BR, not pt-br: details give a hint), never the channel's base language; title 1-100 characters after trimming, description required, 1-5000 bytes, neither with < or >; at most 50 languages. Languages not in the set are left as they are on YouTube (nothing is deleted). Any refused language refuses the whole call (validation_failed, details.refused: [{ language, reason: unsupported_language | baseline_language | not_an_entry | title_empty | title_too_long | title_angle_brackets | description_empty | description_too_long | description_angle_brackets, message, hint? }]) and nothing is saved. No stream here: live_stream_not_found. Local only, no YouTube call; passes the device mutation gate; recorded as done by the Factory Operator.",
      inputSchema: liveLocalizationsInput,
    },
    async (args) => {
      const input = parseInput(liveLocalizationsInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.live.setLocalizations(input));
    }
  );

  // -- BL-210 (CHANNEL_LOCALIZATIONS_PLAN.md §5, ADR 0047): a channel's own translations. The shape only; the module checks every code
  // and bound. The save passes the device mutation gate; neither tool can send anything to YouTube.
  const channelRefInput = z.object({ channelId: z.string().min(1).max(64) }).strict();
  const channelLocalizationsInput = z
    .object({
      channelId: z.string().min(1).max(64),
      localizations: z.record(z.string().min(1).max(32), z.object({ title: z.string(), description: z.string() }).strict()),
    })
    .strict();

  registerTool(
    "factory_channel_get_localizations",
    {
      description:
        "A channel's own name and description translations (1.29.0): { channelId (connected on THIS computer) } -> { channelId, stored: { localizations: { <language>: { title, description } } | null, problem: invalid_stored | null, baselineLanguage (the channel's base language here, null = none), updatedAt, updatedBy: owner | factory | null }, live: { defaultLanguage (brandingSettings.channel.defaultLanguage; null = not set: nothing can be applied until the owner sets it in YouTube Studio), localizations: { <language>: { title, description } } } | null (read from YouTube now: channels.list, 1 quota unit, nothing written), liveUnavailable: null | <code> (why live is null, e.g. data_api_reads_disabled, channel_not_connected, youtube_quota_exceeded), lastApply: { at, ok, languages (written), writes (0 or 1), failure?: read_back_mismatch | failed, code? (failed: the error code) } | null }. Only the owner's «Применить» in the app sends the stored set to YouTube. Never a token or error text.",
      inputSchema: channelRefInput,
    },
    async (args) => successResult(await deps.channelLocalizations.get(parseInput(channelRefInput, args)))
  );

  registerTool(
    "factory_channel_save_localizations",
    {
      description:
        "Save a channel's own name and description translations on THIS computer (1.29.0): { channelId (connected here), localizations: { <language>: { title, description } } } -> { localizations (the stored set) }. One set per channel; it REPLACES the stored one, {} clears it. A language must be an exact YouTube code (pt-BR, not pt-br: details give a hint), never the channel's base language; title 1-30 characters after trimming (the documented channel-title limit), description required, 1-1000 characters, neither with < or >; at most 50 languages. Any refused language refuses the whole call (validation_failed, details.refused: [{ language, reason: unsupported_language | baseline_language | not_an_entry | title_empty | title_too_long | title_angle_brackets | description_empty | description_too_long | description_angle_brackets, message, hint? }]) and nothing is saved. Not connected here: channel_not_connected. Local only: NOTHING is sent to YouTube -- the owner reviews and applies it in the app (languages not in the set stay as they are; nothing is deleted). Passes the device mutation gate; recorded as done by the Factory Operator.",
      inputSchema: channelLocalizationsInput,
    },
    async (args) => {
      const input = parseInput(channelLocalizationsInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.channelLocalizations.save(input));
    }
  );

  // -- BL-223 (CHANNEL_BRANDING_PLAN.md §5, ADR 0050): a channel's description, keywords and banner. The shape only; the module
  // checks every limit. The save passes the device mutation gate; neither tool can send anything to YouTube.
  const channelBrandingInput = z
    .object({
      channelId: z.string().min(1).max(64),
      description: z.string().max(10_000).optional(),
      keywords: z.array(z.string().max(500)).max(500).optional(),
      bannerFile: z.string().min(1).max(500).optional(),
      keepBanner: z.boolean().optional(),
    })
    .strict();

  registerTool(
    "factory_channel_get_branding",
    {
      description:
        "A channel's own description, keywords and banner (1.32.0): { channelId (connected on THIS computer) } -> { channelId, stored: { draft: { description?, keywords?: [string], banner?: { sha256, bytes, width, height, mimeType } } | null, problem: invalid_stored | null, updatedAt, updatedBy: owner | factory | worker | null }, live: { title, avatarUrl, customUrl, description, keywords: [string], country, defaultLanguage, unsubscribedTrailer, bannerUrl } | null (read from YouTube now: channels.list, 1 quota unit, nothing written), liveUnavailable: null | <code> (why live is null, e.g. data_api_reads_disabled, channel_not_connected, youtube_quota_exceeded), lastApply: { at, ok, fields: [description | keywords | banner] (written), writes (0-2), bannerUrl, failure?: read_back_mismatch | banner_uploaded_not_set | written_unverified (the update was written, its check failed) | failed, code? (the error code) } | null }. The name and the avatar cannot be changed through the API (YouTube Studio only). Only the owner's «Применить» in the app sends the draft to YouTube. Never a token, a path or error text.",
      inputSchema: channelRefInput,
    },
    async (args) => successResult(await deps.channelBranding.get(parseInput(channelRefInput, args)))
  );

  registerTool(
    "factory_channel_save_branding",
    {
      description:
        "Save a channel's description, keywords and banner as a draft on THIS computer (1.32.0): { channelId (connected here), description? (the channel description in its base language; '' clears it on YouTube; <= 1000 characters, no < or >), keywords? ([string]: written space-separated, a keyword with a space in double quotes; no double quotation mark inside a keyword; <= 500 characters all together with the spaces and quotes; [] clears them), bannerFile? (a JPEG or PNG relative to the channel workspace's '99 Data Exchange/Sent to YTM/', e.g. 'branding/banner.png' -- no .. or absolute path; <= 6 MB, at least 2048x1152, exactly 16:9, 2560x1440 recommended; copied into the app on save), keepBanner? (true: keep the banner already in the draft) } -> { draft }. One draft per channel; it REPLACES the stored one ({} clears it); a field left out stays as it is on YouTube. Any refused field refuses the whole call (validation_failed, details.refused: [{ field: description | keywords | banner, reason: not_a_string | description_too_long | description_angle_brackets | keywords_not_a_list | keyword_empty | keyword_quote | keywords_too_long | banner_path_invalid | banner_unavailable | banner_not_jpeg_or_png | banner_unreadable | banner_too_large | banner_too_small | banner_not_16_9 | banner_exif_rotated (a JPEG with an EXIF orientation other than 1), message }]) and nothing is saved. Not connected here: channel_not_connected. Local only: NOTHING is sent to YouTube -- the owner reviews and applies it in the app (the name, avatar, country, default language and trailer are never changed). Passes the device mutation gate.",
      inputSchema: channelBrandingInput,
    },
    async (args) => {
      const input = parseInput(channelBrandingInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.channelBranding.save(input));
    }
  );

  // -- BL-225 (FO-REQ-0040, WEEKLY_PUBLISHING_PLAN.md stage 1 item 5, ADR 0051): the weekly publishing plan. The schemas here name
  // the fields (strict: no approval or veto field exists); the publishing-plans module checks every rule. The save passes the device
  // mutation gate; nothing reaches YouTube.
  const planSlotInput = z
    .object({
      slotId: z.string().min(1).max(40),
      date: z.string().max(10),
      publishAt: z.string().max(16),
      lengthHint: z.string().max(40).nullable().optional(),
      note: z.string().max(500).nullable().optional(),
      replacesSlotId: z.string().min(1).max(40).nullable().optional(),
    })
    .strict();
  const planSaveInput = z
    .object({
      channelId: z.string().min(1).max(64),
      weekStart: z.string().max(10),
      timeZone: z.string().min(1).max(64).optional(),
      slots: z.array(planSlotInput).max(28).optional(),
      removeSlotIds: z.array(z.string().min(1).max(40)).max(28).optional(),
    })
    .strict();
  const planRefInput = z.object({ channelId: z.string().min(1).max(64), weekStart: z.string().max(10) }).strict();
  const planListInput = z.object({ channelId: z.string().min(1).max(64), limit: z.number().int().min(1).max(52).optional() }).strict();
  const PLAN_SHAPE =
    "Plan: { channelId, weekStart (a Monday), weekEnd (its Sunday), timeZone, approvalStage (1.42.0): packaged (the owner approves each slot together with its package: one approval per video; the default) | slot (he approves empty slots) -- set by the owner only, state: empty | planned (1.42.0, packaged stage: nothing waits for the owner but a live future slot still waits for its package) | awaiting_approval (a future slot not vetoed waits for the owner) | approved | past, counts: { slots, approved (1.57.0: dated by the plan -- approval approved or approved_by_template), needsApproval (slots that really wait for the owner; never one the template dates), vetoed }, firstRelease (UTC, the earliest slot not vetoed, or null), createdAt, createdBy: factory | worker, updatedAt, updatedBy (factory | worker | owner -- 1.47.0: the owner moved a slot's day or time in the app; his move revokes his approvals of the slot's earlier content, so saving an old time back does not restore them; he may approve the new time in the same step), slots: [{ slotId, date, publishAt (local wall time 'YYYY-MM-DDTHH:MM' in timeZone), publishAtUtc, lengthHint, note, contentHash (packaged stage: with the package fingerprint appended), approval: approved (the owner's own approval: his explicit date) | approved_by_template (1.57.0, owner TG 2756: no owner approval needed -- the owner-approved week template dates the slot: dating.source template and dating.state dated or will_date; its upload gets the template's date by itself, nothing to wait for; earlier versions said needs_approval here. A template slot whose video carries a foreign date (dating.state foreign_date: set elsewhere, e.g. in Studio) keeps its earlier approval value and that YouTube date until an explicit move; a released one keeps its earlier value too) | needs_approval (waits for the owner: off the template, a taken template position, or his media review -- see dating.state) | awaiting_package (1.42.0, packaged stage: no ready -- no problems -- or uploaded package names the slot yet; not counted as waiting; your changes to it unlock nothing), dating (1.52.0): { source: template | owner | null (what dates the slot), state: dated | will_date | on_template_awaiting_package | awaiting_media_review | off_template | position_taken | foreign_date | vetoed | released, position?, heldBy? }, fingerprint (1.42.0: { video, manifestSha256, videoId|null } the approval names in the packaged stage -- another manifest, another video or a changed slot needs the owner again; a slot takes an already uploaded video when its package names the slot) | null, approvedAt, changedAfterApproval: { previous: { date, publishAt, lengthHint, note, timeZone }, approvedAt, changedAt, changedBy } | null (the owner approved other content: he must approve the change; changedBy owner since 1.47.0 -- he moved it himself and did not approve the new time), replaces: { slotId, weekStart, publishAt, video, vetoed, released, found } | null (1.41.0: the slot this one replaces), vetoed: { at, device, replacedBy? (1.41.0: vetoed by the owner's approval of that replacing slot) } | null, status: planned | built (a yt-release-package/2 names the slot, not ready yet, its video there) | packaged (that package is ready; or uploaded private without a date) | uploading | scheduled (private with the slot's date on the video) | published | failed (statusCode: the upload's code, or the step that kept the date off: localizations_failed | localizations_mismatch | thumbnail_failed | playlist_failed | read_back_mismatch | publish_at_failed | publish_at_too_soon | plan_scheduled_failed | plan_unscheduled_failed; since 1.43.0 video_deleted_on_youtube -- the slot's only package names a video the channel sync found removed on YouTube: no date, nothing to approve (approval awaiting_package), an earlier approval of it does not count; a new package for the slot replaces it) | vetoed, statusCode, videoId (upload statuses come from the computer that uploads -- the one with the automatic-upload switch on), package: { video, title, durationSeconds, languages: [code], containsSyntheticMedia (the package's, else the channel setting), thumbnailPath, testThumbnails (count), problems: [code], manifestSha256 (1.42.0), reviewComment? (1.46.0: the owner's return comment from package review; 1.56.0: also the general comment of his standing APPROVAL -- notes for future videos, non-blocking), reviewCommentKind? (1.56.0, present with reviewComment: returned | returned_timed -- the return's comment is only its timed comments and follow-ups written out (see reviewTimedComments / reviewIssues) | approved_notes -- the video stays approved, take the notes into account in the next videos), reviewTimedComments? (1.56.0: the comments the owner bound to moments of the video in package review, sent with his standing decision -- approved or returned: [{ atSeconds (one decimal), time ('m:ss', 'h:mm:ss' past an hour), text }] sorted by time; absent when none), reviewIssues? (1.56.0, owner TG 4846: his issues on this video across its package versions -- [{ id, atSeconds, time, state: open | resolved | noted (made with an approval: notes for the future), thread: [{ by: owner | agent, kind? (owner: opened | follow_up | resolved), status? (agent: fixed | not_fixed | partly), text, atSeconds?, time?, at (null: an answer in this package not decided on yet) }] }]; answer each in the next package's reviewReplies), reviewIssueCounts? ({ open, resolved, noted }), reviewChanges? (BL-281: only while the package is not uploaded and in review for an mp4 change -- { state: uncommented (held: a detected change or packaging difference has no reviewChanges entry; see factory_review_changes_check) | checking (held while the comparison runs) | covered (waits for the owner) | unavailable (not held), reason?, segments, uncoveredSegments, packagingDifferences, uncoveredPackaging }) } | null, youtubePublishAt (1.42.0: the date the video of its current package carries on YouTube, or null), duplicateVideo (1.42.0: another counting approval names the same video number -- no date is given), released (its time has passed), createdAt, updatedAt, updatedBy }] sorted by time } (get only: slots).";

  registerTool(
    "factory_publishing_plan_save",
    {
      description: `Save a channel's weekly publishing plan as a draft for the owner (1.33.0): { channelId (connected here), weekStart ('YYYY-MM-DD', a Monday), timeZone? (IANA, e.g. 'Asia/Tokyo': the channel's time; required for a new plan; changing it re-times every slot), slots?: [{ slotId (1-40 of letters, digits, '_', '-'; yours), date ('YYYY-MM-DD', within weekStart..weekStart+6), publishAt ('YYYY-MM-DDTHH:MM', the channel's local time on that date), lengthHint? (<= 40, e.g. '≈ 3 ч'), note? (<= 500), replacesSlotId? (1.41.0: the slot of this channel, any week, that this one replaces -- e.g. a new video's slot replacing the old video's; part of what the owner approves, and his approval of this slot also vetoes that one) }] (<= 28 in a plan; each slot is given WHOLE -- an omitted lengthHint/note/replacesSlotId is none; a slot not named stays as it is), removeSlotIds?: [slotId] } -> { plan, changed: [slotId], unlocked: [slotId] (were approved, now need the owner again), removed: [slotId] }. A new or changed slot must be in the future; a slot sent unchanged is a no-op. Changing ANY field of an approved slot (or the plan's timeZone) drops its approval: the owner approves it again. A slot with a standing approval cannot be removed (the owner vetoes it instead), nor one whose video is on YouTube; a vetoed slot without an upload can (1.41.0, also one approved before the veto) -- its veto outlives it: a package naming it is never uploaded and its id cannot be used again. A slot id is unique across the channel's weeks; a vetoed slot stays vetoed whatever you change. You cannot approve: only the owner approves the week or a slot, revokes, vetoes and restores, in the app (Контент → «План недели»), on either computer; the plan is synced between the computers (a minute or two). Any refused field refuses the whole call and nothing is saved: validation_failed with details.refused: [{ slotId?, field: weekStart | timeZone | slots | date | publishAt | removeSlotIds | replacesSlotId, reason: week_start_invalid | week_start_not_monday | time_zone_required | time_zone_invalid | too_many_slots | duplicate_slot | date_invalid | outside_week | publish_at_invalid (malformed, or a time the clock skips) | date_mismatch | in_past | unknown_slot | slot_approved (an approval stands, also of content changed since) | slot_uploaded | slot_id_in_other_week (a slot id is unique in the channel) | slot_id_removed (a removed vetoed slot's id) | replaces_self | replaces_unknown (no slot with that id in the channel) | replaces_cycle (that slot replaces this one) }]. Not connected here: publishing_plan_channel_unavailable. Nothing is sent to YouTube. Passes the device mutation gate. ${PLAN_SHAPE}`,
      inputSchema: planSaveInput,
    },
    async (args) => {
      const input = parseInput(planSaveInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.publishingPlans.save(input));
    }
  );

  const releaseFolderRenameInput = z
    // BL-263: the V spellings accepted before (`V\d{1,6}`, legacy `V07` included) plus a strict S -- never narrower than BL-261.
    .object({ channelId: z.string().min(1).max(64), video: z.string().refine((v) => isReportVCode(v) || isStrictSCode(v), "a video code such as V65 or S14"), newName: z.string().min(1).max(120), dryRun: z.boolean().optional() })
    .strict();
  registerTool(
    "factory_release_folder_rename",
    {
      description:
        "Rename one release package's folder under 04 Videos/ (1.48.0): { channelId (connected here), video ('V65'), newName (the new folder name only, e.g. '1115 V1 Short': at most 120 characters, none of \\ / : * ? \" < > |, no leading/trailing space or trailing dot, must contain the video number as a word), dryRun? } -> { dryRun, video, from, to (folders relative to the workspace), uploads (this computer's upload rows naming the folder: rewritten, or to rewrite), changed (false: already that name), readBack: verified | mismatch | null }. The whole folder moves within its month folder (manifest, video, thumbnails, the upload record); this computer's upload rows that name it -- queued or finished -- are rewritten to the new folder in one transaction, and if that fails the folder is moved back. The manifest and its SHA-256 do not change, so reviews, approvals and plan slots stay as they are. Refusals: release_folder_not_found (no package of that video, or not under 04 Videos/, or not a real folder), release_folder_ambiguous (packages of that video in several folders), release_folder_name_invalid (details.reason: video | length | characters | edges | missing_video), release_folder_target_exists, release_folder_busy (details.reason: upload_here -- being sent, processed, finished or paused on this computer; upload_elsewhere -- another computer reports an unfinished upload of it; cross_post -- a cross-post is uploading its file). No YouTube call. Passes the device mutation gate. Run dryRun first.",
      inputSchema: releaseFolderRenameInput,
    },
    async (args) => {
      const input = parseInput(releaseFolderRenameInput, args);
      if (!input.dryRun) await deps.assertMutationAllowed();
      return successResult(await deps.releaseFolders.rename(input));
    }
  );

  const releaseRecodeInput = z
    .object({ channelId: z.string().min(1).max(64), video: z.string().regex(VIDEO_CODE_PATTERN), newCode: z.string().regex(VIDEO_CODE_PATTERN), dryRun: z.boolean().optional() })
    .strict();
  registerTool(
    "factory_release_recode",
    {
      description:
        "Recode one WWE Short's release package from its V code to its S code (1.49.0, BL-263; 1.50.0, owner TG 4584: the owner's package-review decision is carried to the new manifest instead of refusing, result field review, release_recode_busy reasons manifest_changed and review_carry_failed; local only -- NO YouTube call: the video's title, description and metadata on YouTube are untouched): { channelId (connected here), video ('V14': a V code), newCode ('S12': an S code), dryRun? } -> { dryRun, video, newCode, from, to (the release folder relative to the workspace, '<MMDD> V14 Short' -> '<MMDD> S12 Short'), files: [{ from, to }] (renamed inside the folder: every file whose name starts with the code followed by '_', ' ' or '.' -- V14_release.json, V14_YouTube_Title_Description.txt, V14_CrossPost.json, V14_Tags.txt, V14_youtube.json, V14_cost.json, 'V14 <Channel>.mp4' -- the thumbnails Thumbnail_V14(_A..Z|_base).jpg/.jpeg/.png and Thumbnail_V14_A.logo.json, and work/V14_* scratch files; the code is matched as a whole token, so V1 never touches V12's files; localizations/*.json and other names stay), manifest: { fields (the manifest fields rewritten: video, files.video, files.thumbnail, thumbnails[i].file and any other field naming a renamed file -- never title, description, localizations or tags), oldSha256, newSha256 }, records: { youtube, cost } (V14_youtube.json / V14_cost.json present: only their top-level video changes; videoId stays), rows: { uploads, reservations, jobs, plans, storyboards, socialJobs, orientation } (this computer's rows that move), frame (vertical | horizontal | null: unknown is allowed), peerLinks: [{ deviceId, hostName, kind: reservation | cost_run, count }] (other computers' own rows naming V14: not edited, they follow the recode alias), changed, readBack: verified | mismatch | null (mismatch: STOP and inspect the folder, the rows and factory_video_list before anything else; readBackProblems lists the failed checks: package_not_found | leftover_names | rows | video_list | old_folder_exists | review_carry (1.50.0)), recoveredFrom? (the journal of an earlier crashed recode of this channel, undone first), clearedJournals? (journals of FINISHED recodes left behind, removed -- never undone), warnings? (e.g. journal_not_removed: <path> after a finished recode), review? (1.50.0, real runs only: { carried: approved | returned | null } -- the owner's latest package-review decision on the old manifest, carried to the new one (the answer of the copy after the folder step); null: there was none) }. PRECONDITION (hard): both computers must run this build (Factory API 1.49.0 or later) before the first real run -- an older build refuses this computer's reports once they hold an S code (version 2) and keeps a frozen copy of them; this tool cannot see the other computer's build, so check its version first (Settings -> О программе / factory_restart_status on each). In one go, with a journal and backups written first: the files are renamed, the manifest and records rewritten, the folder renamed, then in ONE transaction this computer's upload rows (code, paths, the new manifest SHA-256; the video id stays, so the package stays uploaded/tried and is never offered again), reservations (V14 cancelled with replacedBy S12, S12 in work with V14's working title), media/Gemini/speech job and plan links, finished cross-post jobs and the orientation memo; the storyboards linked to V14 follow. Any failure undoes every done step (release_recode_busy, details.step); a failed undo answers release_recode_rollback_failed with details.journal. The other computer learns it by sync: factory_video_list there shows V14 state recoded with recodedTo S12 (never in dispute; no new links: video_not_found reason recoded; it still counts toward the next V, so the next long video is the highest V ever known + 1). The package gets a new manifest SHA-256 (the mp4 and thumbnail bytes stay); since 1.50.0 (owner TG 4584) the owner's latest package-review decision -- an approval with its thumbnail hash and original time, or a return with its comment -- is copied to the new manifest after every check passed and before anything changes, so it is neither lost nor re-asked (1.51.0: only a decision made before BL-265, keyed by the manifest; a decision on the video itself -- its mp4 sha256 + size -- follows the V -> S recode alias with no copy, and review.carried still names it), and copied again after the folder step so a decision he made during the recode is the one that stands (that second copy failing never undoes the recode: warning review_carry_failed and readBackProblems review_carry); a weekly-plan approval made with the uploaded video's id keeps counting, one made before the upload asks the owner again (no date changes). Refusals: release_recode_invalid (details.field video | newCode), release_recode_not_found (no package of that video in this channel's workspace, not under 04 Videos/<month>/, not a real folder, or the channel is not connected / has no workspace), release_recode_ambiguous (several packages of that video), release_recode_not_short (details.reason folder -- no ' Short' suffix, i.e. a long video; horizontal -- the frame is horizontal), release_recode_target_exists (details.source reservation | folder | upload | registry, or details.to / details.file: a target name exists), release_recode_busy (details.reason upload_here -- sent, processed, finished, paused or leased here; upload_queued -- queued here, not started; job_running -- a media/Gemini/speech job linked to the video is not finished; cross_post | live_rotation | video_list_unavailable | step_failed (details.step) | recovery_pending -- an unfinished recode journal of this channel exists: a dry run is refused, the next real call undoes it first (details.journal); factory_video_list lists such journals in pendingRecodes; review_carry_failed (1.50.0) -- the owner's package-review document cannot be read or written here: nothing changed, try again; manifest_changed (1.50.0) -- the manifest file changed between the scan and the read (the factory rewrote it): nothing changed, run again), release_recode_elsewhere (another computer reports an upload row of the video, finished included: run it on that computer), release_recode_approval_standing (details.reason plan_slot -- the owner approved the weekly-plan slot of the not-uploaded package; plan_slot_date -- an approved slot and the uploaded video has no date yet; since 1.50.0 a package-review approval is no refusal), release_recode_rollback_failed. Published videos are recoded too. Passes the device mutation gate. Factory endpoint only. Run dryRun first.",
      inputSchema: releaseRecodeInput,
    },
    async (args) => {
      const input = parseInput(releaseRecodeInput, args);
      if (!input.dryRun) await deps.assertMutationAllowed();
      return successResult(await deps.releaseFolders.recode(input));
    }
  );

  registerTool(
    "factory_publishing_plan_get",
    {
      description: `One weekly publishing plan with every slot, its approval, veto and status (1.33.0): { channelId, weekStart } -> { plan }. The owner's decisions made on another computer appear after a sync (a minute or two). Refusals: publishing_plan_not_found, publishing_plan_channel_unavailable. Read-only. ${PLAN_SHAPE}`,
      inputSchema: planRefInput,
    },
    async (args) => successResult(await deps.publishingPlans.get(parseInput(planRefInput, args)))
  );

  registerTool(
    "factory_publishing_plan_list",
    {
      description: "A channel's weekly publishing plans, newest week first (1.33.0): { channelId, limit? (1-52, default 12: the newest weeks) } -> { plans: [the plan's fields without slots] }. Read-only.",
      inputSchema: planListInput,
    },
    async (args) => successResult(await deps.publishingPlans.list(parseInput(planListInput, args)))
  );

  // BL-267 (ADR 0073 §1, plan §3.10, Operator Op1/Op4): the channel's week template, read-only -- bundle 2.5.48 reads exactly
  // template.days[*][*].kind/hours/publishTimeUtc, horizonWeeks, displayTimeZone and matchRules.
  const templateRefInput = z.object({ channelId: z.string().min(1).max(64) }).strict();
  registerTool(
    "factory_publishing_template_get",
    {
      description:
        "A channel's week template (1.52.0): { channelId } -> { template: { format: 'week-template/1', channelId, versionId, contentHash, horizonWeeks (informational: how far ahead to plan), displayTimeZone (display only), days: { mon..sun?: [{ kind: long | short, hours? (long only: the length bucket), publishTimeUtc ('HH:MM' UTC) }] }, by, at } | null (none in force: nothing is dated by a template), proposal (the Producer's newest proposal the owner has not decided) | null, matchRules: { shortMaxSeconds: 180, hoursTolerance: 0.1, time: exact_minute_utc, position: first_created } }. Times and weekdays are UTC. A slot gets its date from the template when its UTC weekday and exact minute match an entry, its package fits the entry's kind (short <= 180 s; long with hours within ±10 % of hours x 3600; an S code over 180 s matches nothing), the package is ready or uploaded and, on a channel whose owner reviews its packages, he approved its media; two slots of one kind on one position: the first created takes it (place one slot per position). Only the owner approves, edits or withdraws a template (Web UI). Refusals: publishing_plan_channel_unavailable. Read-only.",
      inputSchema: templateRefInput,
    },
    async (args) => successResult(await deps.publishingPlans.templateGet(parseInput(templateRefInput, args)))
  );

  // -- BL-235 (owner msgs 3806/3807): the one answer to "is this publishing day covered", from the synced copy. A read.
  const coverageInput = z.object({ channelId: z.string().min(1).max(64), days: z.number().int().min(1).max(30).optional() }).strict();
  registerTool(
    "factory_publishing_coverage",
    {
      description:
        "Which publishing days of a channel are covered on YouTube (1.39.0) -- the same answer as the owner's Content calendar and «План недели»: { channelId, days? (1-30, default 7) } -> { channelId, asOf (when this computer last synced the channel's videos, ISO 8601; null = never: do not trust the days), timeZone, timeZoneSource: publishing_plan (the zone of the channel's newest weekly plan) | owner (no plan: the owner's own zone) | utc, trackedLanguages, channelLanguage, from, to, days: [{ date (YYYY-MM-DD in timeZone, from today there), status: covered | missing_translations | gap, videoIds (the day's releases -- published, scheduled, published_pending -- time order), missingLanguages ([] unless missing_translations: the languages the day's most complete video lacks), videos: [{ videoId, title, kind: published | scheduled | published_pending | overdue | unlisted | live_recording, at (ISO 8601), missingLanguages }] }], summary: { covered, missingTranslations, gaps, coveredDaysInARow (covered days one after another from today; 0 when today is not) } }. Rule: a day is covered when a release viewers see is on it -- published (public, at its publish time), scheduled (private with a future publishAt) or published_pending (its publishAt passed less than 24 h ago while this copy still shows it private: YouTube published it, the next sync shows it) -- AND it has every required translation -- the channel's tracked languages (Languages tab) minus the video's own language, read against the channel's language, each with a non-empty title and, where the original has a description, a non-empty description. missing_translations: such a video is there but none has them all. gap: none -- an unlisted video, the recording of a live broadcast this app ran (live_recording), an overdue video (publishAt passed 24 h ago or more, still not public in the copy), a private upload without a date or a live/upcoming broadcast never covers (the first three are listed in `videos` for information). No tracked languages: nothing is required. Approvals of the weekly plan do not count here. Unknown channel (not synced on this computer): not_found. A LOCAL read, never a YouTube call; the copy is refreshed when the owner's dashboard loads or he syncs.",
      inputSchema: coverageInput,
    },
    async (args) => successResult(await deps.publishingCoverage.get(parseInput(coverageInput, args)))
  );

  // -- BL-227 (LANGUAGES_REVIEW_PLAN.md §5, ADR 0052): check reports on change sets. The module checks every bound itself.
  const reportChecksInput = z
    .object({
      channelId: z.string().min(1).max(64),
      changeSetId: z.string().min(1).max(64),
      entries: z.array(z.object({}).passthrough()).min(1).max(200),
    })
    .strict();
  registerTool(
    "factory_localization_report_checks",
    {
      description:
        "Attach a check report to a translation change set (1.34.0), shown to the owner on the review screen (Языки) next to the app's own checks: { channelId, changeSetId, entries: [{ language, field: title | description, verdict: pass | warn | fail, checks: [{ id (1-64), result: pass | warn | fail, detail (<= 500) }] (<= 50), note? (<= 1000, shown under the language), backTranslation? (<= 6000, shown folded) }] (1-200) } -> { reportId, reportedAt, replaced (the report this one replaces as current, or null) }. Call it again after a re-check: every report is kept, the newest is current. Each entry must name a language and field the set has a change for, else validation_failed with details.entries; a set that is not this channel's: not_found. A report decides nothing: only the owner approves, rejects and sends, in the app; the owner's decision is recorded next to your verdict. Nothing is sent to YouTube. Passes the device mutation gate.",
      inputSchema: reportChecksInput,
    },
    async (args) => {
      const input = parseInput(reportChecksInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.localizationChecks.report(input));
    }
  );

  // -- BL-227 stage 2 (LANGUAGES_REVIEW_PLAN.md §7a): the owner's translation requests. The module checks every bound itself.
  const REQUEST_SHAPE =
    "Request: { requestId, videoIds, languages, mode: fill_missing (only languages the video lacks) | redo (replace these languages), fields: both | title | description, note (the owner's, or null), redoOfChangeId (the rejected change a redo replaces, or null), status: requested | in_progress | done | partly_done | failed | cancelled, overdue (3 h unclaimed, or 3 h claimed without a result), claimedBy: factory | worker | null, claimedAt, results: [{ videoId, changeSetId }], failReason, createdAt, updatedAt }. Read the source text from the video itself (agent_get_video_context / factory tools); make one change set per video with ai_localization_create_change_set.";
  const requestListInput = z.object({ channelId: z.string().min(1).max(64), status: z.enum(["requested", "in_progress", "done", "partly_done", "failed", "cancelled"]).optional() }).strict();
  const requestRefInput = z.object({ channelId: z.string().min(1).max(64), requestId: z.string().min(1).max(64) }).strict();
  const requestCompleteInput = z
    .object({ channelId: z.string().min(1).max(64), requestId: z.string().min(1).max(64), results: z.array(z.object({ videoId: z.string(), changeSetId: z.string() }).strict()).min(1).max(200) })
    .strict();
  const requestFailInput = z.object({ channelId: z.string().min(1).max(64), requestId: z.string().min(1).max(64), reason: z.string().min(1).max(1000) }).strict();
  registerTool(
    "factory_localization_requests_list",
    {
      description: `The owner's translation requests of a channel, newest first (1.34.0): { channelId, status? } -> { requests }. Poll it to find new work (status requested). Read-only. ${REQUEST_SHAPE}`,
      inputSchema: requestListInput,
    },
    async (args) => successResult(await deps.localizationChecks.listRequests(parseInput(requestListInput, args)))
  );
  registerTool(
    "factory_localization_request_claim",
    {
      description: `Take a requested translation request before working on it (1.34.0): { channelId, requestId } -> { request } (status in_progress, claimedBy you). Only one claim wins: a request that is not requested any more answers request_not_claimable with details.status / claimedBy; unknown: not_found. Passes the device mutation gate. ${REQUEST_SHAPE}`,
      inputSchema: requestRefInput,
    },
    async (args) => {
      const input = parseInput(requestRefInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.localizationChecks.claimRequest(input));
    }
  );
  registerTool(
    "factory_localization_request_complete",
    {
      description: `Hand in the change sets you made for a request you claimed (1.34.0): { channelId, requestId, results: [{ videoId, changeSetId }] } -> { request } (done when every requested video has a set, else partly_done). Each set must be this channel's and hold changes of that video (validation_failed with details.refused); not your claim, or not in progress: request_not_claimable. The sets still wait for the owner's review; nothing is sent. Passes the device mutation gate. ${REQUEST_SHAPE}`,
      inputSchema: requestCompleteInput,
    },
    async (args) => {
      const input = parseInput(requestCompleteInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.localizationChecks.completeRequest(input));
    }
  );
  registerTool(
    "factory_localization_request_fail",
    {
      description: `Give up on a request you claimed, with the reason the owner sees (1.34.0): { channelId, requestId, reason (1-1000) } -> { request } (status failed). Not your claim, or not in progress: request_not_claimable. Passes the device mutation gate. ${REQUEST_SHAPE}`,
      inputSchema: requestFailInput,
    },
    async (args) => {
      const input = parseInput(requestFailInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.localizationChecks.failRequest(input));
    }
  );

  // -- BL-184 (FO-REQ-0024, STORYBOARD_PLAN.md §2.6): storyboards. The schemas here name the fields; the storyboards module checks
  // every bound and rule (ids, the chain of segments, the files). Writes pass the device mutation gate.
  const storyboardContent = {
    title: z.string(),
    loop: z.boolean(),
    keyframes: z.array(z.object({}).passthrough()),
    segments: z.array(z.object({}).passthrough()),
    props: z.array(z.object({}).passthrough()).optional(),
    notes: z.string().nullable().optional(),
  };
  const storyboardRef = z.object({ channelId: z.string(), storyboardId: z.string() }).strict();
  const storyboardWrite = (name: (typeof FACTORY_TOOL_NAMES)[number], description: string, schema: z.ZodTypeAny, call: (input: unknown) => Promise<Record<string, unknown>>) =>
    registerTool(name, { description, inputSchema: schema }, async (args) => {
      const input = parseInput(schema, args);
      await deps.assertMutationAllowed();
      return successResult(await call(input));
    });
  const STORYBOARD_SHAPE =
    "Storyboard: { storyboardId, channelId, title, planId, video (1.20.0: 'V49' or null), state: draft | in_review | changes_requested | approved, latestVersion, keyframes, segments (counts of the latest version), loop, createdAt, createdBy, submittedAt (of the latest version, or null), lastDecision ({ kind: approved | changes_requested, versionNumber, at, by, device, note } on the latest version, or null), openComments, updatedAt, picks ({ <versionNumber>: { <segmentId>: { source: media | gemini, jobId, device, at } } }: the owner's take per segment, made on any computer), renders (1.18.0: [{ renderId, versionNumber, file, sha256, bytes, picks: { segmentId: { source, jobId } }, notes, createdAt, device, state: in_review | approved | changes_requested, decisions: [{ id, kind, by, device, at, note }] }], newest first; get only), versions: [{ number, createdAt, title, loop, keyframes: [{ id, file, sha256, bytes, caption, parentKeyframeId }], segments: [{ id, fromKeyframeId, toKeyframeId, action, durationSeconds, model, settings, estimateUsd }], props: [{ id, name, kind, cells }], notes }], submissions: [{ versionNumber, at }], decisions: [...], comments: [{ id, versionNumber, target: { kind: storyboard } | { kind: keyframe, keyframeId, region ({ x, y, r } 0..1, a pin) or null } | { kind: segment, segmentId } | { kind: prop, propId, keyframeId }, author: owner | operator, device, text, createdAt, state: open | resolved, stateChangedAt, stateChangedBy, replies: [{ id, author, device, text, createdAt }] }] }.";

  storyboardWrite(
    "factory_storyboard_create",
    `Create a storyboard (1.16.0): the keyframes of a video loop, the segment of video between each two of them and a prop table, for the owner to review and approve BEFORE any video is generated. { channelId (connected here, with a workspace folder), storyboardId? (yours, 1-40 letters/digits/'_'/'-'; default sb_<random>), planId? (a generation plan it belongs to), title (<= 200), loop (true: the last keyframe goes back to the first), keyframes: [{ id (1-40 letters/digits/'_'/'-'), file (a path relative to the channel's '99 Data Exchange/': 'Sent to YTM/...' or a job's output in place, 'From YTM/gemini/<jobId>/...' or 'From YTM/media/<jobId>/...'), caption? (<= 200), parentKeyframeId? (another keyframe it was made from) }] (2-24, in order), segments: [{ id, fromKeyframeId, toKeyframeId, action (what happens; <= 4000), durationSeconds (> 0, <= 600), model? (<= 200), settings? ({ name: string | number | boolean }), estimateUsd? }] -- exactly one for each neighbouring pair K0->K1, K1->K2, ... and, with loop, the last back to the first; props?: [{ id, name (<= 200), kind: object | character, cells: { keyframeId: its state there (<= 200) } }] (<= 40), notes? (<= 4000), videoNumber? (1.20.0: the channel's video it is for, e.g. 'V49' from factory_video_create; jobs of its segments take it) } -> { storyboard } (version 1, state draft). Each file must exist in the channel's exchange folders on this computer; its sha256 and size are frozen in the version. Keep a version's files unchanged once it uses them: write a new version's images to a new folder (e.g. bar/v2/). Nothing is generated or charged. Refusals: validation_failed (details.field and the id), storyboard_file_unavailable (details.keyframeId, reason), storyboard_channel_unavailable, video_not_found / video_in_dispute (videoNumber). ${STORYBOARD_SHAPE}`,
    z.object({ channelId: z.string(), storyboardId: z.string().optional(), planId: z.string().nullable().optional(), videoNumber: z.string().nullable().optional(), ...storyboardContent }).strict(),
    (input) => deps.storyboards.create(input)
  );
  storyboardWrite(
    "factory_storyboard_update",
    "Change a storyboard (1.16.0): { channelId, storyboardId, and the whole content again as in factory_storyboard_create (title, loop, keyframes, segments, props?, notes?) } -> { storyboard, changed, versionNumber }. A content change -- a text, a cell, a keyframe file, or a file's bytes -- makes the next version (v2, v3, ...); the same content again changes nothing (changed: false). Older versions stay readable with their comments. A new version is not approved: it is a draft until you submit it, so an approval never carries over to edited content. Refusals: as factory_storyboard_create, and storyboard_not_found. BL-194 (1.20.0): videoNumber? -- a video of the channel ('V49') or null to remove it, absent keeps it; changing it makes no new version.",
    z.object({ channelId: z.string(), storyboardId: z.string(), videoNumber: z.string().nullable().optional(), ...storyboardContent }).strict(),
    (input) => deps.storyboards.update(input)
  );
  storyboardWrite(
    "factory_storyboard_submit",
    "Put the latest version of a storyboard in the owner's review (1.16.0): { channelId, storyboardId } -> { storyboard, alreadySubmitted }. The state becomes in_review and the owner sees it in Media. Submitting the same version again changes nothing. The owner then comments (on the storyboard, a keyframe with a pin, a segment or a prop cell) and requests changes or approves -- in the Web UI only, on the latest version only. Refusals: storyboard_not_found, storyboard_channel_unavailable.",
    storyboardRef,
    (input) => deps.storyboards.submit(input)
  );
  storyboardWrite(
    "factory_storyboard_reply",
    "Answer an owner's comment on a storyboard and/or resolve it (1.16.0): { channelId, storyboardId, commentId, text? (<= 4000; your reply in its thread), resolve? (true: resolved, false: open again) } (text or resolve required) -> { storyboard, replyId (or null) }. Refusals: storyboard_not_found, storyboard_comment_not_found, validation_failed.",
    z.object({ channelId: z.string(), storyboardId: z.string(), commentId: z.string(), text: z.string().optional(), resolve: z.boolean().optional() }).strict(),
    (input) => deps.storyboards.reply(input)
  );
  storyboardWrite(
    "factory_storyboard_attach_render",
    "Attach your final file of a storyboard version for the owner's verdict (1.18.0; FO-REQ-0025 B): { channelId, storyboardId, versionNumber (the APPROVED LATEST version), file (a video -- .mp4, .mov, .m4v, .webm -- relative to the channel's '99 Data Exchange/': 'Sent to YTM/...' or a job's output 'From YTM/media/<jobId>/...' / 'From YTM/gemini/<jobId>/...'; on this computer), picks? ({ <segmentId>: { source: media | gemini, jobId } }: the take of each segment the file uses -- each a take of exactly that segment and version, made on any computer; omitted: the owner's current picks of that version are recorded), notes? (<= 4000) } -> { storyboard, renderId }. The file's sha256 and size are frozen; keep it unchanged afterwards (a re-render goes to a new file and a new attach). Each call adds a render; none is edited. The owner plays it under «Ролик целиком» on either computer and approves it or requests changes; read the verdict in factory_storyboard_get's renders[].state and decisions. Nothing is generated or charged. Refusals: storyboard_not_approved (details.reason not_approved, state, latestVersion), storyboard_not_found, storyboard_file_unavailable (details.reason), storyboard_channel_unavailable, validation_failed (details.field: file | picks, with segmentId).",
    z.object({ channelId: z.string(), storyboardId: z.string(), versionNumber: z.number(), file: z.string(), picks: z.record(z.string(), z.object({}).passthrough()).optional(), notes: z.string().nullable().optional() }).strict(),
    (input) => deps.storyboards.attachRender(input)
  );
  const storyboardListInput = z.object({ channelId: z.string(), state: z.enum(["draft", "in_review", "changes_requested", "approved"]).optional() }).strict();
  registerTool(
    "factory_storyboard_get",
    { description: `One storyboard with every version, the owner's comments (with pins and threads), submissions and decisions (1.16.0): { channelId, storyboardId } -> { storyboard }. The storyboards are synced between the computers, so comments and decisions made on another computer appear here after a sync (a minute or two). Read-only. ${STORYBOARD_SHAPE}`, inputSchema: storyboardRef },
    async (args) => successResult(await deps.storyboards.get(parseInput(storyboardRef, args)))
  );
  registerTool(
    "factory_storyboard_list",
    {
      description:
        "A channel's storyboards, newest activity first (1.16.0): { channelId, state? } -> { storyboards: [the storyboard's summary fields, without versions, submissions, decisions and comments] }. state: draft (not submitted yet), in_review (waiting for the owner), changes_requested (read the open comments with factory_storyboard_get, then factory_storyboard_update and factory_storyboard_submit), approved (the latest version may be rendered). Read-only.",
      inputSchema: storyboardListInput,
    },
    async (args) => successResult(await deps.storyboards.list(parseInput(storyboardListInput, args)))
  );

  // -- BL-194 (VIDEO_COST_PLAN.md §2 stage 1, ADR 0040): video numbers. The video-projects module checks every bound and rule.
  const VIDEO_SHAPE =
    "Video: { channelId, video ('V49', or 1.49.0 'S14' -- a Short), number (49), series (1.49.0: 'V' | 'S'), workingTitle, state: in_work | packaged (Vn_release.json, or an upload under way) | published (Vn_youtube.json, the registry, or a finished upload -- how far the number got here, NOT that the video is still on YouTube: read existsOnChannel) | cancelled | recoded (1.49.0: factory_release_recode moved this V to the S code in recodedTo; never in dispute, no youtubeVideoId, refuses new links with video_not_found reason recoded, still counts toward the next V), recodedTo (1.49.0: that S code, else null), sources: [reservation | folder | registry | upload], folder (the MMDD Vn folder relative to the workspace, once made) , createdAt / deviceId / hostName / thisComputer (the reservation: when and on which computer; null for a video known only from the workspace or uploads), conflict: null | { reservations: [{ deviceId, hostName, thisComputer, reservedAt, workingTitle, state, replacedBy }] (the winner first), winnerDeviceId, thisComputerInvolved, thisComputerLoses, suggestedVideo }, youtubeVideoId (1.31.0), existsOnChannel (1.43.0: false -- a completed owner sync found that video removed on YouTube, i.e. deleted; true -- in the synced copy as of a completed removed check that could have seen it; null -- unknown: no video id, not in the copy yet, or no check completed), removedAt (1.43.0: when the sync found it removed, ISO, else null) }.";
  const videoCreateInput = z.object({ channelId: z.string().min(1).max(64), workingTitle: z.string().max(200).nullable().optional(), video: z.string().regex(VIDEO_CODE_PATTERN).optional() }).strict();
  const videoListInput = z.object({ channelId: z.string().min(1).max(64), state: z.enum(["in_work", "packaged", "published", "cancelled", "recoded"]).optional() }).strict();
  registerTool(
    "factory_video_create",
    {
      description: `Start a new video and get its number (1.20.0): { channelId (connected here, with a readable workspace folder), workingTitle? (<= 200) } -> { video }. The number is one above the highest Vn of the channel known from every source: the MMDD Vn folders in '04 Videos', video_registry.csv, this computer's uploads and the numbers every computer reserved (cancelled ones included -- a number is never given twice). Use it for the video's MMDD Vn folder (the date part is still set when it is published) and pass it as videoNumber to jobs, storyboards and plans. The number is reserved on this computer and reaches the others by sync (a minute or two): if another computer gave out the same number meanwhile, factory_video_list shows a conflict on both; the earlier reservation keeps it and the owner moves the other to the next number in the Web UI -- nothing is renumbered by itself and nothing can be linked to the number until then (video_in_dispute). Nothing is generated, charged or sent to YouTube. 1.49.0 (BL-263): video? -- a Short's code 'S<n>' (the factory's piece number, S-0014 -> 'S14'; no leading zero, at most six digits), reserved as given instead of the next V; S codes never raise the next V. A given S already known on the channel from any source (any computer's reservation, cancelled ones included; a MMDD Sn folder; an upload row here; an Sn_youtube.json; the registry) is refused with video_number_taken (details.source: reservation | folder | upload | upload_record | registry); a given V is refused with validation_failed (details.reason v_numbers_are_given: V numbers are YT Manager's). Two computers reserving the same S offline show a conflict without suggestedVideo (an S is never renumbered; cancel one reservation). Only the Factory Operator gives an S: a channel worker's agent_video_create refuses video (validation_failed, reason s_codes_factory_only). Refusals: video_workspace_unavailable (the channel is not connected here, or its workspace folder cannot be read -- no number is given then), video_number_taken, validation_failed. ${VIDEO_SHAPE}`,
      inputSchema: videoCreateInput,
    },
    async (args) => {
      const input = parseInput(videoCreateInput, args);
      // BL-263 (AC-SC-08): a given V is refused before the gate and the module -- V numbers are YT Manager's own.
      if (input.video !== undefined && !input.video.startsWith("S")) {
        throw new DomainError({ code: "validation_failed", message: "Only an S code can be given; V numbers are given by YT Manager (leave video out).", details: { field: "video", reason: "v_numbers_are_given" } });
      }
      await deps.assertMutationAllowed();
      return successResult(await deps.videos.create(input));
    }
  );
  registerTool(
    "factory_video_list",
    {
      description: `A channel's videos by number, highest first (1.20.0): { channelId, state? } -> { channelId, videos: [video], workspace: ok | not_configured | unavailable (without a readable workspace the folders and the registry are missing from the list), nextVideo (what factory_video_create would give now; null without a readable workspace), pendingRecodes (1.49.0: [{ journal, video, newCode, startedAt, done }] -- unfinished factory_release_recode journals of the channel; while one exists its V and S take no new link (video_not_found reason recode_pending) and the S is not given (video_number_taken source recode_pending); the next real factory_release_recode call undoes it) }. Every computer's reservations (about 1-2 minutes behind), the workspace's MMDD Vn folders (an empty one included), video_registry.csv and this computer's uploads. Read-only, local. ${VIDEO_SHAPE}`,
      inputSchema: videoListInput,
    },
    async (args) => successResult(await deps.videos.list(parseInput(videoListInput, args)))
  );
  const videoCostInput = z.object({ channelId: z.string().min(1).max(64), video: z.string().regex(VIDEO_CODE_PATTERN) }).strict();
  registerTool(
    "factory_video_get_cost",
    {
      description:
        "The visual cost of one video (1.20.0, BL-194 stage 3): { channelId (connected here), video ('V49') } -> { channelId, video, totals: { runpodUsd, geminiUsd, totalUsd, runs, estimated (true when any run's cost is not final) }, runs: [{ runId ('runpod:<jobId>' | 'gemini:<jobId>' | 'session:<sessionId>' -- a RunPod session that ran no job), source: runpod | gemini, kind: job | session, label (the template or the Gemini model), mediaKind, storyboardId, storyboardVersion, segmentId, planId, status: done | failed | cancelled | active, result: chosen (the owner's take of its storyboard segment, or a take a render uses) | rejected (another take of a segment) | failed | active | test (outside any storyboard segment) | session, usd, basis (RunPod: measured | estimated -- its share of the session's charge from ComfyUI's real GPU times or from estimated ones -- | pending, 0 while its session runs; Gemini: usage | price_table | not_charged | unknown_outcome | estimate while it runs), estimate, overheadUsd (RunPod: the part of the share that is pod start / idle time), gpuSeconds, createdAt, finishedAt, deviceId, hostName, thisComputer }] (newest first), computers: [{ deviceId, hostName, thisComputer, updatedAt (of its report; null for this computer) }] }. Every RunPod and Gemini run linked to the video on every computer (the others' about 1-2 minutes behind): a RunPod session's charge is split across its jobs in proportion to their GPU seconds, so the jobs add up to the charge. The same figure is written to Vn_cost.json next to Vn_release.json when the video is uploaded. Refusals: video_costs_unavailable (the channel is not connected here), validation_failed. Read-only, local; no prompt, path or key.",
      inputSchema: videoCostInput,
    },
    async (args) => successResult(await deps.videos.cost(parseInput(videoCostInput, args)))
  );

  // -- BL-188 (SHARED_MEDIA_JOBS_PLAN.md §2.7): every computer's media jobs, read-only.
  const jobsListInput = z
    .object({
      channelId: z.string().min(1).max(64).optional(),
      source: z.enum(["runpod", "gemini"]).optional(),
      mediaKind: z.enum(["audio", "image", "video"]).optional(),
      status: z.string().regex(/^[a-z_]{1,32}$/).optional(),
      planId: z.string().min(1).max(80).optional(),
      limit: z.number().int().min(1).max(500).optional(),
    })
    .strict();
  registerTool(
    "factory_jobs_list",
    {
      description:
        "Every computer's media jobs in one list (1.17.0): this computer's and the ones other computers report (about 1-2 minutes behind) -- RunPod/ComfyUI jobs and Gemini jobs. { channelId?, source?: runpod | gemini, mediaKind?: audio | image | video, status? (runpod: queued | submitted | generating | done | failed | cancelled; gemini: queued | submitting | running | done | failed), planId?, limit? (1-500, default 100) } -> { devices: [{ deviceId, hostName, thisComputer, updatedAt, reportAgeSeconds, stale (no report for over 5 minutes) }], jobs: [{ jobId, source, channelId, mediaKind, status, createdBy, label (template and version, or the Gemini model), sessionId, progress, plan: { planId, itemKey, seed } | null, storyboard: { storyboardId, versionNumber, segmentId } | null, costUsd (Gemini; null for RunPod), costIsEstimate, errorCode, createdAt, submittedAt, finishedAt, outputs (paths relative to the channel's 99 Data Exchange/), device: { deviceId, hostName, thisComputer }, reportAgeSeconds, stale }] (newest first), total, truncated }. Unfinished jobs and jobs finished in the last 7 days. Codes only: never a prompt, parameters, input paths or a provider's error text (read this computer's own job in full with factory_media_get_job / factory_gemini_get_job). Another computer's job is shown, not controlled: its own computer runs, cancels and charges it. Read-only, local.",
      inputSchema: jobsListInput,
    },
    async (args) => successResult(await deps.jobs.list(parseInput(jobsListInput, args)))
  );

  // -- BL-220 (RESTART_WHEN_IDLE_PLAN.md, ADR 0049): restart when idle. The module checks every bound itself (validation_failed).
  const RESTART_SHAPE =
    "Status: { request: { id, status: open | restarting, requestedBy: owner | developer, requestedAt, ... } | null, waitingFor: [{ kind: media_session | media_job | gemini_job | elevenlabs_job (1.40.0) | upload | live_stream | operation_lock | operation | batch | hold | mcp_quiet | check_failed, count, ids (at most 5), until (when it ends by itself, or null) }], holds: [{ holdId, heldBy: factory | owner | worker:<channelId>, reason, createdAt, until, active }], lastRestart: { finishedAt, fromVersion, toVersion, fromSchema, toSchema, waitedMinutes, requestedBy } | null, quietMinutes (1-30, default 3), serviceMode }.";
  const holdRestartInput = z.object({ minutes: z.number(), reason: z.string() }).strict();
  const releaseHoldInput = z.object({ holdId: z.string() }).strict();
  registerTool(
    "factory_restart_status",
    {
      description: `Restart when idle on this computer (1.30.0): {} -> status. While a request is open (the owner's button, or the developer's script) the server checks every 15 s and restarts itself (a graceful stop; the system service starts the new build) once waitingFor is empty: no unfinished media session, no media job queued/submitted/generating/transferring, no Gemini job queued/submitting/running, no ElevenLabs take queued/submitting/running (1.40.0), no upload being sent, no live stream starting/stopping/switching (a running stream does not count), no operation lock or running operation/Batch, no active hold, and no MCP call in the last quietMinutes. A request still open after 24 h expires. This call itself does not count as an MCP call for the quiet window, so polling it never delays a restart. Read-only, local. ${RESTART_SHAPE}`,
      inputSchema: emptyInput,
    },
    async () => successResult(await deps.restart.status())
  );
  registerTool(
    "factory_hold_restart",
    {
      description:
        "Keep this computer's server from restarting while you work (1.30.0): { minutes (whole, 1-60), reason (1-200 characters) } -> { hold: { holdId, heldBy: factory, reason, createdAt, until, active } }. The hold ends by itself at `until`, or earlier with factory_release_hold; several holds can be active at once, and the owner can end any of them. Use it before a long step that must not be cut (for example a run you start and then watch). It only delays a restart; it never starts one. Refusals: validation_failed (minutes outside 1-60, no reason). Local only.",
      inputSchema: holdRestartInput,
    },
    async (args) => {
      const input = parseInput(holdRestartInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.restart.hold(input));
    }
  );
  registerTool(
    "factory_release_hold",
    {
      description:
        "End one of your own restart holds early (1.30.0): { holdId } -> { hold, released (false when it had already ended) }. A hold set by someone else (a channel worker, the owner) is not_found. Local only.",
      inputSchema: releaseHoldInput,
    },
    async (args) => {
      const input = parseInput(releaseHoldInput, args);
      await deps.assertMutationAllowed();
      return successResult(await deps.restart.release(input));
    }
  );

  // -- BL-271 (WAIT_TOOLS_PLAN.md §3.2, ADR 0075): wait until one operation is final, without polling. A read: no YouTube call, no
  // write, no mutation gate; not counted as MCP activity (UNCOUNTED_TOOLS). The core checks the input again (invalid_request) and clamps
  // timeoutSeconds, so it is not bounded here.
  const waitInput = z
    .object({
      target: z.enum(["upload", "media_session", "media_job", "gemini_job", "speech_job", "sound_job", "translation_request", "storyboard_review", "storyboard_render", "restart", "review_changes"]),
      id: z.string().min(1).max(128),
      channelId: z.string().min(1).max(64).optional(),
      storyboardId: z.string().min(1).max(64).optional(),
      until: z.enum(["ready", "ended", "finished", "claimed"]).optional(),
      timeoutSeconds: z.number().optional(),
    })
    .strict();
  registerTool(
    "factory_wait",
    {
      description: `${WAIT_TOOL_TEXT} Targets and ids: upload (uploadId from the upload lists, or the video code with channelId -- the newest upload row of that video here; done is succeeded, done with snapshot.errorCode verify_mismatch / step_failed / publish_at_too_soon is partly_failed); media_session (sessionId; until ready = running and ready, the default, or ended = done); media_job, gemini_job (gm_...), speech_job (gm_... / el_...), sound_job (el_..., sfx / music) (jobId); translation_request (requestId, channelId required; until finished, the default, or claimed); storyboard_review (storyboardId, channelId required); storyboard_render (renderId, channelId and storyboardId required); restart (a restart request id, or current: the request open or restarting now); review_changes (the video code, channelId required: final when factory_review_changes_check is no longer checking -- ready, first_review and same_media succeeded, no_baseline and unavailable failed, uploaded and not_required not_in_review; snapshot: state, reason, held, segments, uncovered, uncoveredSegments, uncoveredPackaging, checkingUntil, baseline). ${WAIT_TOOL_OUTCOMES}`,
      inputSchema: waitInput,
    },
    async (args) => successResult(await deps.wait.waitFor(parseInput(waitInput, args), { channelId: null }))
  );

  // -- BL-281 stage 3 (REVIEW_CHANGES_PLAN.md §5.5, ADR 0078 §6): the changes check. A read: no YouTube call, no write, no mutation gate.
  // `changes` entries stay unknown here: a malformed entry is part of the answer (its problems), never a refused call (AC-RC-18).
  const reviewChangesInput = z
    .object({
      channelId: z.string().min(1).max(64),
      video: z.string().min(1).max(32),
      changes: z.array(z.unknown()).max(200).optional(),
    })
    .strict();
  registerTool(
    "factory_review_changes_check",
    { description: REVIEW_CHANGES_CHECK_TEXT, inputSchema: reviewChangesInput },
    async (args) => successResult(await deps.reviewChanges.check(parseInput(reviewChangesInput, args)))
  );

  return server;
}
