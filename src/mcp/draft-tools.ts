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
 */

/** Producer channel tools (the closed per-channel list of `producer-tools.ts`) that run for an active draft. */
export const DRAFT_OPEN_PRODUCER_CHANNEL_TOOLS: readonly string[] = Object.freeze(["agent_get_channel_workspace"]);

/** Producer-only tools that accept a draft `channelId`. None in stage 2. */
export const DRAFT_OPEN_PRODUCER_ONLY_TOOLS: readonly string[] = Object.freeze([]);

/** Tools a channel worker holding a draft token can call (everything else answers `CHANNEL_NOT_BOUND`). */
export const DRAFT_OPEN_AGENT_TOOLS: readonly string[] = Object.freeze([
  "agent_get_capabilities",
  "agent_get_channel_workspace",
  "channel_list",
  "agent_list_logical_paths",
  "agent_get_logical_path",
]);

/** Factory tools that accept a draft channel id. None in stage 2 (`factory_list_channels` takes no channel and lists drafts). */
export const DRAFT_OPEN_FACTORY_TOOLS: readonly string[] = Object.freeze([]);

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
