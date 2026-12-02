import { beginAllChannelsRun, createAnalyticsCore, endAllChannelsRun, eveningDoneMemo, isFinalEveningOutcome } from "@/lib/analytics";
import { getAnalyticsDataSync, importPeersFirst } from "@/lib/analytics-data-sync";
import { YOUTUBE_READ_SCOPE } from "@/lib/auth";
import { listChannelConnections } from "@/lib/channel-fanout";
import { createCliAuthService } from "@/lib/cli-auth";
import { getAnalyticsReadsEnabled, getDataApiReadsEnabled } from "@/lib/db";
import { getDeviceSyncRunner } from "@/lib/device-sync";
import { resolveGoogleCredentials } from "@/lib/google-credentials";
import { createMarketIntelligenceCore } from "@/lib/market-intelligence";
import { getOperationRegistry, runTrackedOperation } from "@/lib/operation-progress";
import { createDefaultLogger } from "@/lib/shared-logger";
import { createVideoCommentsCore } from "@/lib/video-comments";
import { syncFirstWithTimeout } from "@/app/api/market-intelligence/collect-if-stale/sync-gate";
import { SERVER_PASS_DEADLINE_MS, createServerAnalyticsTick, createServerResearchTick, resolveResearchCredentialRef } from "./server-daily-collection";

/** The pass's registered operation: not a channel of its own (every channel runs in it), so no channel's progress overlay lists it. */
// The existing kind, so the activity indicator labels it "Analytics collection"; the channel id keeps it apart from a per-channel run.
const PASS_OPERATION_KIND = "analytics-collect";
const PASS_OPERATION_CHANNEL = "all-channels";
/** Under the registry's 3-minute heartbeat timeout, so a long pass is never swept as dead. */
const PASS_HEARTBEAT_MS = 60_000;

/**
 * BL-284: the production wiring of the server tick (`server-daily-collection.ts`), started by `instrumentation.ts`. The Analytics
 * part and the research part run one after another (the page chains them the same way), each in its own try, so one failing never
 * stops the other (AGENTS.md §M). The Analytics pass is a registered, non-cancellable operation, so restart-when-idle and the idle
 * stop wait for it (the history catch-up inside it keeps its own per-channel operation, a different kind). A pass that ran is logged
 * once with its outcome; repeated errors are logged once per message.
 */
export function createServerDailyCollectionCore() {
  const logger = createDefaultLogger();
  const analyticsCore = createAnalyticsCore();
  const comments = createVideoCommentsCore();
  const research = createMarketIntelligenceCore();
  let lastAnalyticsError: string | null = null;
  let researchDeadlineLogged = false;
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
    trackPass: (work) =>
      runTrackedOperation({
        registry: getOperationRegistry(),
        kind: PASS_OPERATION_KIND,
        channelId: PASS_OPERATION_CHANNEL,
        title: "Daily analytics collection",
        cancellable: false,
        work: async (progress) => {
          const heartbeat = setInterval(() => progress.stage("collecting"), PASS_HEARTBEAT_MS);
          heartbeat.unref();
          try {
            return await work();
          } finally {
            clearInterval(heartbeat);
          }
        },
      }),
    onIssue: (message) => logger.info({ event: "analytics.server_collect", context: { message } }),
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
        canUse: async (userId) => {
          await resolveGoogleCredentials({ credentialRef: { userId }, requiredScopes: [YOUTUBE_READ_SCOPE] });
        },
      }),
    syncFirst: () => syncFirstWithTimeout(() => getDeviceSyncRunner().syncBeforeBackgroundWrite()),
    collect: (input) => research.runCollectionIfStale(input),
    onIssue: (message) => logger.info({ event: "market_intelligence.server_collect", context: { message } }),
    clock: { now: () => new Date() },
  });

  return {
    async tick(): Promise<void> {
      try {
        const result = await analytics.tick();
        lastAnalyticsError = null;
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
        const message = error instanceof Error ? error.message : String(error);
        if (message !== lastAnalyticsError) logger.info({ event: "analytics.server_collect", context: { error: message } });
        lastAnalyticsError = message;
      }
      // The research tick catches and logs (once per message) its own failures. A hung request is not waited for past the pass
      // deadline, so the next tick still runs (the research pass holds no claim to give back).
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<"expired">((resolve) => {
        timer = setTimeout(() => resolve("expired"), SERVER_PASS_DEADLINE_MS);
        timer.unref();
      });
      const outcome = await Promise.race([researchTick.tick().catch(() => null), expired]).finally(() => clearTimeout(timer));
      if (outcome === "expired") {
        if (!researchDeadlineLogged) logger.info({ event: "market_intelligence.server_collect", context: { message: "the research pass exceeded its deadline" } });
        researchDeadlineLogged = true;
        return;
      }
      researchDeadlineLogged = false;
      const result = outcome;
      if (result && result.skipped === null && result.attempted > 0) {
        logger.info({ event: "market_intelligence.server_collect", context: { attempted: result.attempted, succeeded: result.succeeded, failed: result.failed } });
      }
    },
  };
}
