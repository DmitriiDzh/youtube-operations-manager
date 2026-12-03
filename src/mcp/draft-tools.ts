import { assertBoundChannel, findDraftChannelArgument } from "@/lib/channel-identity";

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

/** Producer channel tools (the closed per-channel list of `producer-tools.ts`) that run for an active draft. */
export const DRAFT_OPEN_PRODUCER_CHANNEL_TOOLS: readonly string[] = Object.freeze(["agent_get_channel_workspace"]);

/** Producer-only tools that accept a draft `channelId` (none in stage 2; stage 3b: image review, the changes check, the wait tool). */
export const DRAFT_OPEN_PRODUCER_ONLY_TOOLS: readonly string[] = Object.freeze([
  "producer_image_review_submit",
  "producer_image_review_list",
  "producer_image_review_get",
  "producer_image_review_withdraw",
  "producer_review_changes_check",
  "producer_wait",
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
]);

/**
 * Factory tools that accept a draft channel id (none in stage 2; `factory_list_channels` takes no channel and lists drafts). Stage 3b:
 * the storyboard tools, the changes check and the wait tool.
 */
export const DRAFT_OPEN_FACTORY_TOOLS: readonly string[] = Object.freeze([
  ...STORYBOARD_TOOLS.map((tool) => `factory_storyboard_${tool}`),
  "factory_review_changes_check",
  "factory_wait",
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
