import type { AnalyticsCore } from "@/lib/analytics";
import { getOperationRegistry, runTrackedOperation } from "@/lib/operation-progress";

type ChannelWithCredentials = { channelId: string; credentialRef: { userId: string } };

export type AnalyticsFollowOnDeps = {
  core: Pick<AnalyticsCore, "runHistoryCatchUp" | "collectDueMilestones" | "collectDueBreakdowns" | "collectDueSearchTerms" | "collectDueSuggestedSources">;
  /** BL-171: the own-video comments (their own module, a Data API read), after the analytics steps. */
  collectDueComments?: (input: { credentialRef: { userId: string }; channelId: string }) => Promise<unknown>;
};

/**
 * What runs after an all-channels Analytics collection, in order, for the channels it handed back (BL-142's background part):
 * the BL-118 history catch-up of the channels with a gap, then -- per channel collected or current -- the BL-166 milestones, BL-168
 * breakdowns, BL-169 search terms, BL-191 suggested sources and the BL-171 comments. One owner for both callers (AGENTS.md §D): the
 * page's `auto-collect-all` route and the BL-284 server tick. It composes Analytics with the comments module, so it lives here
 * (AGENTS.md §M). Every step is best-effort and one channel failing never stops the next one: reads off, quota reserve, sign-in or
 * an outage count nothing, and the next run tries again.
 */
export async function runAnalyticsFollowOns(
  deps: AnalyticsFollowOnDeps,
  input: {
    catchUps: readonly ChannelWithCredentials[];
    milestones: readonly ChannelWithCredentials[];
    /** BL-284 review: asked before each step for each channel; true = stop (a server pass abandoned at its deadline). */
    shouldStop?: () => boolean;
  }
): Promise<void> {
  for (const { channelId, credentialRef } of input.catchUps) {
    if (input.shouldStop?.()) return;
    try {
      await runTrackedOperation({
        registry: getOperationRegistry(),
        kind: "analytics-backfill",
        channelId,
        title: "Collecting earlier analytics history",
        cancellable: false,
        work: (progress) => deps.core.runHistoryCatchUp({ credentialRef, channelId }, { progress }),
        messageFor: (done) => (done.ranCatchUp ? `${done.videosQueried} video(s) back-filled.` : "Nothing to back-fill."),
      });
    } catch {
      // Already running, reads switched off, quota reserve: planned again on the next run.
    }
  }
  const steps: Array<(target: ChannelWithCredentials) => Promise<unknown> | undefined> = [
    (target) => deps.core.collectDueMilestones(target),
    (target) => deps.core.collectDueBreakdowns(target),
    (target) => deps.core.collectDueSearchTerms(target),
    (target) => deps.core.collectDueSuggestedSources(target),
    (target) => deps.collectDueComments?.(target),
  ];
  for (const step of steps) {
    for (const target of input.milestones) {
      if (input.shouldStop?.()) return;
      try {
        await step({ channelId: target.channelId, credentialRef: target.credentialRef });
      } catch {
        // Nothing was counted; the next run tries again.
      }
    }
  }
}
