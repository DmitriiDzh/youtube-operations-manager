import { assertBoundChannel, findDraftChannelArgument } from "@/lib/channel-identity";
import { isActiveDraftChannel } from "@/lib/draft-channels/active";
import { DomainError } from "@/lib/shared-domain";

/**
 * BL-287 stage 2 (ADR 0079 §3 and §9, DRAFT_CHANNEL_PLAN.md §3.7): which agent tools run for a draft channel. Default deny: a tool
 * call that names a draft (a draft session of a channel worker, or a draft id in any `…channelId` argument on the Producer and Factory
 * endpoints) runs only when the tool is in the open list of its endpoint; every other tool answers `CHANNEL_NOT_BOUND` before its
 * handler runs -- so a YouTube tool never reaches a credential, a network call or a stored YouTube read for a draft, and a tool added
 * later is closed for drafts until someone opens it deliberately. Each later stage opens the production tools it makes draft-aware
 * (stage 3: owner package review, image review, storyboards; stage 4: the rest of DRAFT_CHANNEL_PLAN.md §4.1).
 *
 * Open in stage 2: only reads that need no YouTube channel -- the channel's workspace folder and the instance-level reads.
 * Stage 3b (DRAFT_CHANNEL_PLAN.md §7.4) adds the tools that feed the owner's reviews of a draft: image review (Producer), storyboards
 * (Factory and the channel worker), the changes check of a release package (all three) and the wait tool (all three: every target reads
 * this computer's local rows or documents; a draft has no upload, so an upload target answers not_found). A release package itself
 * has no tool: it is the manifest the factory writes in the draft's folder; its status reaches the Producer as the owner's
 * REVIEW-DECISION notices and through the changes check. Each module behind these tools is local (no Google client, no network) and
 * takes a draft only while it is active here (`draft-channels.isChannelAvailableHere`).
 */

/** BL-287 stage 3b: the storyboard tools of the Factory (each has a worker copy `agent_storyboard_*`). */
const STORYBOARD_TOOLS = ["create", "update", "get", "list", "submit", "reply", "attach_render"] as const;

/**
 * BL-287 stage 4 (DRAFT_CHANNEL_PLAN.md §7.5): the generation-plan tools of the Factory (each has a worker copy `agent_plan_*`). Not
 * `factory_plan_move` (it moves a plan to another channel; closed for drafts both ways: this gate sees only the destination
 * `channelId`, so a draft SOURCE plan -- named only by its planId -- is refused by `generation-plans.movePlan` itself, review fix 1).
 */
const PLAN_TOOLS = ["create", "import", "update", "close", "get", "list", "todo", "report", "run_stage", "rerun", "clone_group", "request_recheck", "withdraw_recheck"] as const;

/**
 * BL-287 stage 4: the production tools a draft needs beyond the reviews -- music and other generation plans, Gemini, speech and the
 * voice registry, GPU sessions and jobs, video numbers and costs, the weekly plan and week template (local documents, never a YouTube
 * date: the plan's YouTube move is the Producer's/owner's only and refuses a draft). Each paid tool keeps every gate it has for a
 * channel (the owner's switch, the key, the per-job / day / month limits, the factory limits): the draft only becomes an accepted
 * channel id; no new spend path. Kept closed: the plan move between channels, the calendar coverage (YouTube copy and uploads), the
 * release folder rename / recode (publishing's upload records), the runtime test (books to a connected channel), every YouTube tool.
 */
const FACTORY_STAGE4_TOOLS = [
  ...PLAN_TOOLS.map((tool) => `factory_plan_${tool}`),
  "factory_gemini_create_job",
  "factory_gemini_get_job",
  "factory_gemini_get_status",
  "factory_speech_create_job",
  "factory_speech_get_job",
  "factory_speech_get_status",
  "factory_music_create_job",
  "factory_sfx_create_job",
  "factory_voice_list",
  "factory_voice_design",
  "factory_voice_pick",
  "factory_voice_update",
  "factory_media_start_session",
  "factory_media_get_session",
  "factory_media_stop_session",
  "factory_media_create_job",
  "factory_media_get_job",
  "factory_media_cancel_job",
  "factory_jobs_list",
  "factory_video_create",
  "factory_video_list",
  "factory_video_get_cost",
  "factory_publishing_plan_get",
  "factory_publishing_plan_list",
  "factory_publishing_plan_save",
  "factory_publishing_template_get",
] as const;

/** BL-287 stage 4: the channel worker's copies (`agent_*`) of the Factory tools above that a worker has, plus its plan reads. */
const AGENT_STAGE4_TOOLS = [
  ...PLAN_TOOLS.map((tool) => `agent_plan_${tool}`),
  "agent_list_generation_plans",
  "agent_get_generation_plan",
  "agent_gemini_create_job",
  "agent_gemini_get_job",
  "agent_gemini_get_status",
  "agent_speech_create_job",
  "agent_speech_get_job",
  "agent_speech_get_status",
  "agent_voice_list",
  "agent_factory_start_session",
  "agent_factory_get_session",
  "agent_factory_stop_session",
  "agent_factory_create_job",
  "agent_factory_get_job",
  "agent_factory_cancel_job",
  "agent_jobs_list",
  "agent_video_create",
  "agent_video_list",
  "agent_video_get_cost",
  "agent_publishing_plan_get",
  "agent_publishing_plan_list",
  "agent_publishing_plan_save",
  "agent_publishing_template_get",
] as const;

/** Producer channel tools (the closed per-channel list of `producer-tools.ts`) that run for an active draft. */
export const DRAFT_OPEN_PRODUCER_CHANNEL_TOOLS: readonly string[] = Object.freeze([
  "agent_get_channel_workspace",
  // Stage 4: the generation plans (music and the rest), read-only, under the draft's agent user.
  "agent_list_generation_plans",
  "agent_get_generation_plan",
]);

/** Producer-only tools that accept a draft `channelId` (none in stage 2; stage 3b: image review, the changes check, the wait tool). */
export const DRAFT_OPEN_PRODUCER_ONLY_TOOLS: readonly string[] = Object.freeze([
  "producer_image_review_submit",
  "producer_image_review_list",
  "producer_image_review_get",
  "producer_image_review_withdraw",
  // BL-295 (ADR 0080, SCRIPT_SHOT_REVIEW_PLAN.md §2): the script-by-shot reviews (the owner reviews a draft's episode script).
  "producer_script_review_submit",
  "producer_script_review_list",
  "producer_script_review_get",
  "producer_script_review_withdraw",
  // BL-296 (ADR 0081, VOICE_CASTING_REVIEW_PLAN.md §2): voice castings (the owner casts a draft series' voices).
  "producer_voice_casting_submit",
  "producer_voice_casting_list",
  "producer_voice_casting_get",
  "producer_voice_casting_withdraw",
  "producer_review_changes_check",
  "producer_wait",
  // Stage 4: clip reviews, the weekly plan reads and the week template (read and proposal; the owner decides in the Web UI). Not the
  // slot move (it can move a date on YouTube).
  "producer_clip_review_submit",
  "producer_clip_review_list",
  "producer_clip_review_get",
  "producer_clip_review_withdraw",
  "producer_publishing_plan_get",
  "producer_publishing_plan_list",
  "producer_week_template_get",
  "producer_week_template_propose",
]);

/** Tools a channel worker holding a draft token can call (everything else answers `CHANNEL_NOT_BOUND`). */
export const DRAFT_OPEN_AGENT_TOOLS: readonly string[] = Object.freeze([
  "agent_get_capabilities",
  "agent_get_channel_workspace",
  "channel_list",
  "agent_list_logical_paths",
  "agent_get_logical_path",
  // Stage 3b: the worker copies of the Factory's storyboard tools, the changes check and the wait tool (own channel only, as always).
  ...STORYBOARD_TOOLS.map((tool) => `agent_storyboard_${tool}`),
  "agent_review_changes_check",
  "agent_wait",
  ...AGENT_STAGE4_TOOLS,
]);

/**
 * Factory tools that accept a draft channel id (none in stage 2; `factory_list_channels` takes no channel and lists drafts). Stage 3b:
 * the storyboard tools, the changes check and the wait tool.
 */
export const DRAFT_OPEN_FACTORY_TOOLS: readonly string[] = Object.freeze([
  ...STORYBOARD_TOOLS.map((tool) => `factory_storyboard_${tool}`),
  "factory_review_changes_check",
  "factory_wait",
  ...FACTORY_STAGE4_TOOLS,
]);

/**
 * Throws `CHANNEL_NOT_BOUND` (`channel-identity.assertBoundChannel`, details `{ channelId }`) when the call names a draft and the tool is
 * not open for drafts on this endpoint. `sessionChannelId` is the channel of a worker's own session (a draft token), if any.
 */
export function assertDraftToolOpen(
  name: string,
  open: readonly string[],
  args: unknown,
  sessionChannelId: string | null = null
): void {
  if (open.includes(name)) return;
  assertBoundChannel(sessionChannelId);
  assertBoundChannel(findDraftChannelArgument(args));
}

/**
 * BL-287 stage 4 (RISK-166): an open tool on the Producer or Factory endpoint that names a draft runs only for a draft active on this
 * computer -- a deleted, bound or unknown draft id answers `CHANNEL_NOT_ACTIVE` before the handler, whatever the module behind the tool
 * would check (some find a channel only through its workspace row). A channel worker needs no such check: its draft token verifies only
 * while the draft is active, and its tools are pinned to its own channel.
 */
export async function assertOpenToolDraftActive(args: unknown, isActive: (channelId: string) => Promise<boolean> = isActiveDraftChannel): Promise<void> {
  const draft = findDraftChannelArgument(args);
  if (draft === null || (await isActive(draft))) return;
  throw new DomainError({
    code: "CHANNEL_NOT_ACTIVE",
    message: "This draft channel is not active on this computer (deleted, bound or unknown) -- the channel list names the ones you can use.",
    details: { channelId: draft },
  });
}
