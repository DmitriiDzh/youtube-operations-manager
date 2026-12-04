import { getAnalyticsDataSync, importPeersFirst } from "@/lib/analytics-data-sync";
import { getReportingReadsEnabled } from "@/lib/db";
import { getOperationRegistry } from "@/lib/operation-progress";
import { createReachReportsCore } from "@/lib/reach-reports";
import { createDefaultLogger } from "@/lib/shared-logger";
import { createPassTracker } from "./server-daily-collection";
import { createServerReachTick } from "./server-reach-sync";

/** The registered operation of a pass: every channel runs in it, so it is not any one channel's (no progress overlay lists it). */
export const REACH_SYNC_OPERATION_KIND = "reach-sync";
const REACH_SYNC_OPERATION_CHANNEL = "all-channels";

/**
 * BL-288: the production wiring of the server's daily Reporting sync (`server-reach-sync.ts`), started by `instrumentation.ts`. A
 * pass that ran is logged once with each channel's outcome; the same error is logged once until it changes.
 */
export function createServerReachSyncCore() {
  const logger = createDefaultLogger();
  const reach = createReachReportsCore();
  let lastError: string | null = null;
  // BL-284's tracker: a heartbeat under the registry's 3-minute timeout, so a long first sync (many files) is never swept as dead.
  const track = createPassTracker({ registry: getOperationRegistry, kind: REACH_SYNC_OPERATION_KIND, channelId: REACH_SYNC_OPERATION_CHANNEL, title: "Daily reach reports sync" });
  const tick = createServerReachTick({
    reportingReadsEnabled: () => getReportingReadsEnabled(),
    isAnyDue: () => reach.isAnyScheduledSyncDue(),
    importPeers: importPeersFirst,
    sync: (signal) => reach.syncScheduledReachReports({ signal }),
    publishLocal: () => getAnalyticsDataSync().publishLocal(),
    trackPass: (work, abandoned) => track(work, abandoned),
  });
  return {
    async tick(): Promise<void> {
      try {
        const result = await tick.tick();
        lastError = null;
        if (result.skipped === "deadline_exceeded") {
          logger.info({ event: "reach.server_sync", context: { message: "the sync pass exceeded its deadline and was given up" } });
        }
        if (result.skipped === null) {
          logger.info({
            event: "reach.server_sync",
            context: {
              channels: result.channels
                .filter((c) => !(c.outcome === "skipped" && (c.reason === "not_due" || c.reason === "draft")))
                .map((c) => `${c.channelId}:${c.outcome === "skipped" ? c.reason : c.outcome}`)
                .join(","),
            },
          });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message !== lastError) logger.info({ event: "reach.server_sync", context: { error: message } });
        lastError = message;
      }
    },
  };
}
