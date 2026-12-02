import { beginAllChannelsRun, createAnalyticsCore, endAllChannelsRun, eveningDoneMemo, isFinalEveningOutcome } from "@/lib/analytics";
import { getAnalyticsDataSync, importPeersFirst } from "@/lib/analytics-data-sync";
import { createCliAuthService } from "@/lib/cli-auth";
import { getAnalyticsReadsEnabled, getDataApiReadsEnabled } from "@/lib/db";
import { getDeviceSyncRunner } from "@/lib/device-sync";
import { createMarketIntelligenceCore } from "@/lib/market-intelligence";
import { createDefaultLogger } from "@/lib/shared-logger";
import { createVideoCommentsCore } from "@/lib/video-comments";
import { syncFirstWithTimeout } from "@/app/api/market-intelligence/collect-if-stale/sync-gate";
import { listChannelConnections } from "@/lib/channel-fanout";
import { createServerAnalyticsTick, createServerResearchTick, resolveResearchCredentialRef } from "./server-daily-collection";

/**
 * BL-284: the production wiring of the server tick (`server-daily-collection.ts`), started by `instrumentation.ts`. The Analytics
 * part and the research part run one after another (the page chains them the same way), each in its own try, so one failing never
 * stops the other (AGENTS.md §M). A pass that ran is logged once with its outcome; a channel's reason is logged by the Analytics
 * core once per reason.
 */
export function createServerDailyCollectionCore() {
  const logger = createDefaultLogger();
  const analyticsCore = createAnalyticsCore();
  const comments = createVideoCommentsCore();
  const research = createMarketIntelligenceCore();
  const analytics = createServerAnalyticsTick({
    analyticsReadsEnabled: () => getAnalyticsReadsEnabled(),
    core: analyticsCore,
    collectDueComments: (input) => comments.collectDueComments(input),
    beginRun: beginAllChannelsRun,
    endRun: endAllChannelsRun,
    importPeers: importPeersFirst,
    publishLocal: () => getAnalyticsDataSync().publishLocal(),
    eveningMemo: eveningDoneMemo,
    isFinalEveningOutcome,
    clock: { now: () => new Date() },
  });
  const researchTick = createServerResearchTick({
    dataApiReadsEnabled: () => getDataApiReadsEnabled(),
    hasChannelsDue: () => research.hasChannelsDue(),
    resolveCredentialRef: () =>
      resolveResearchCredentialRef({
        localAuthContextUserId: async () => {
          const ref = await createCliAuthService().resolveEffectiveCredentialRef({});
          if (!("userId" in ref)) throw new Error("the local auth context has no user");
          return ref.userId;
        },
        listChannelConnections,
      }),
    syncFirst: () => syncFirstWithTimeout(() => getDeviceSyncRunner().syncBeforeBackgroundWrite()),
    collect: (input) => research.runCollectionIfStale(input),
    onIssue: (message) => logger.info({ event: "market_intelligence.server_collect", context: { message } }),
  });

  return {
    async tick(): Promise<void> {
      try {
        const result = await analytics.tick();
        if (result.skipped === null) {
          logger.info({
            event: "analytics.server_collect",
            context: {
              daily: result.daily?.map((c) => `${c.channelId}:${c.collection}`).join(",") ?? null,
              evening: result.evening?.map((c) => `${c.channelId}:${c.outcome}`).join(",") ?? null,
            },
          });
        }
      } catch (error) {
        logger.info({ event: "analytics.server_collect", context: { error: error instanceof Error ? error.message : String(error) } });
      }
      try {
        const result = await researchTick.tick();
        if (result.skipped === null && result.attempted > 0) {
          logger.info({ event: "market_intelligence.server_collect", context: { attempted: result.attempted, succeeded: result.succeeded, failed: result.failed } });
        }
      } catch (error) {
        logger.info({ event: "market_intelligence.server_collect", context: { error: error instanceof Error ? error.message : String(error) } });
      }
    },
  };
}
