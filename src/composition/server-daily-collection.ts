import type { AnalyticsCore, AutoCollectChannelOutcome, EveningChannelOutcome } from "@/lib/analytics";
import { collectAfterDeviceSync } from "@/app/api/market-intelligence/collect-if-stale/sync-gate";
import { runAnalyticsFollowOns, type AnalyticsFollowOnDeps } from "./analytics-follow-ons";

/**
 * BL-284 (owner TG 2897, `docs/roadmap/plans/SERVER_DAILY_ANALYTICS_PLAN.md`): the daily collection no longer waits for a page.
 * `instrumentation.ts` ticks this every `SERVER_COLLECTION_TICK_MS` on the production server. A tick does what a page load does,
 * with no session:
 *
 * - Analytics: when a channel's daily boundary passed (`isAnyAutoCollectionDue`, local reads only), the all-channels run of BL-142
 *   with `sessionUserId: null, activeChannelId: null` -- every channel with its own connected user, the same quota-guarded
 *   functions, backoff and active-channel check -- then the follow-on steps the page runs after it (`runAnalyticsFollowOns`). When
 *   the BL-181 evening window is open and not settled, the evening re-collect of every channel. The one-run-at-a-time claim is the
 *   page routes' own (`beginAllChannelsRun`), so a page and a tick never collect side by side; the freshness gate in
 *   `collectMetrics` stays the one place that decides whether a channel is collected.
 * - Research (market intelligence, the competitor category backfill included): the route's own steps -- the read-only due check,
 *   device sync first, then `runCollectionIfStale` -- with the active local auth context's credentials (the MCP/CLI identity).
 *
 * Nothing due -> no claim, no import, no API call. A due state that does not resolve is retried at most every
 * `SERVER_COLLECTION_RETRY_MS`. The two parts are independent (AGENTS.md §M): one failing never stops the other.
 */

export const SERVER_COLLECTION_TICK_MS = 15 * 60_000;
/** After start: past the BL-196 startup window, so the first page load is never slowed by a collection. */
export const SERVER_COLLECTION_FIRST_TICK_MS = 4 * 60_000;
export const SERVER_COLLECTION_RETRY_MS = 60 * 60_000;

export type ServerAnalyticsTickDeps = {
  analyticsReadsEnabled(): Promise<boolean>;
  core: Pick<AnalyticsCore, "isAnyAutoCollectionDue" | "getEveningWindow" | "runAutoCollectionForChannels" | "runEveningCollectionForChannels"> &
    AnalyticsFollowOnDeps["core"];
  collectDueComments?: AnalyticsFollowOnDeps["collectDueComments"];
  beginRun(): boolean;
  endRun(): void;
  /** BL-151: the other computer's rows first; `pending` = still importing, collect on a later tick. */
  importPeers?(): Promise<{ imported: number; pending: boolean }>;
  publishLocal?(): Promise<unknown>;
  eveningMemo: { doneFor: string | null };
  isFinalEveningOutcome(outcome: EveningChannelOutcome): boolean;
  clock: { now(): Date };
};

export type ServerAnalyticsTickResult =
  | { skipped: "analytics_reads_disabled" | "nothing_due" | "run_in_progress" | "import_pending" }
  | { skipped: null; daily: AutoCollectChannelOutcome[] | null; evening: EveningChannelOutcome[] | null };

export function createServerAnalyticsTick(deps: ServerAnalyticsTickDeps) {
  let lastDailyPassAt: number | null = null;
  let lastEveningPassAt: number | null = null;
  const rested = (last: number | null, now: number) => last === null || now - last >= SERVER_COLLECTION_RETRY_MS;

  return {
    async tick(): Promise<ServerAnalyticsTickResult> {
      if (!(await deps.analyticsReadsEnabled())) return { skipped: "analytics_reads_disabled" };
      const now = deps.clock.now().getTime();
      const dailyDue = rested(lastDailyPassAt, now) && (await deps.core.isAnyAutoCollectionDue());
      const window = await deps.core.getEveningWindow();
      const eveningDate = window.open && window.localDate !== null && deps.eveningMemo.doneFor !== window.localDate ? window.localDate : null;
      const eveningDue = eveningDate !== null && rested(lastEveningPassAt, now);
      if (!dailyDue && !eveningDue) return { skipped: "nothing_due" };

      if (!deps.beginRun()) return { skipped: "run_in_progress" };
      let ran = false;
      try {
        if (deps.importPeers && (await deps.importPeers()).pending) return { skipped: "import_pending" };
        ran = true;
        let daily: AutoCollectChannelOutcome[] | null = null;
        let evening: EveningChannelOutcome[] | null = null;
        if (dailyDue) {
          lastDailyPassAt = now;
          const result = await deps.core.runAutoCollectionForChannels({ sessionUserId: null, activeChannelId: null, which: "background" });
          daily = result.channels;
          await runAnalyticsFollowOns({ core: deps.core, collectDueComments: deps.collectDueComments }, result);
        }
        if (eveningDue) {
          lastEveningPassAt = now;
          evening = (await deps.core.runEveningCollectionForChannels({ sessionUserId: null, activeChannelId: null })).channels;
          if (evening.every(deps.isFinalEveningOutcome)) deps.eveningMemo.doneFor = eveningDate;
        }
        return { skipped: null, daily, evening };
      } finally {
        deps.endRun();
        if (ran) await deps.publishLocal?.().catch(() => undefined);
      }
    },
  };
}

type ResearchCounts = { attempted: number; succeeded: number; failed: number; quotaLimited: number; unitsSpent: number };

export type ServerResearchTickDeps = {
  dataApiReadsEnabled(): Promise<boolean>;
  hasChannelsDue(): Promise<boolean>;
  /** The active local auth context (MCP/CLI); throws when there is none. */
  resolveCredentialRef(): Promise<{ userId: string }>;
  syncFirst(): Promise<{ allowed: true } | { allowed: false; reason: string }>;
  collect(input: { credentialRef: { userId: string } }): Promise<ResearchCounts>;
  onIssue?(message: string): void;
};

export type ServerResearchTickResult =
  | { skipped: "data_api_reads_disabled" | "nothing_due" | "no_local_auth_context" }
  | { skipped: "device_sync"; reason: string }
  | ({ skipped: null } & ResearchCounts);

export function createServerResearchTick(deps: ServerResearchTickDeps) {
  let lastIssue: string | null = null;
  const issue = (message: string) => {
    if (message !== lastIssue) deps.onIssue?.(message);
    lastIssue = message;
  };
  return {
    async tick(): Promise<ServerResearchTickResult> {
      if (!(await deps.dataApiReadsEnabled())) return { skipped: "data_api_reads_disabled" };
      // A failing check counts as due, as in the route (the safe path runs).
      if (!(await deps.hasChannelsDue().catch(() => true))) return { skipped: "nothing_due" };
      let credentialRef: { userId: string };
      try {
        credentialRef = await deps.resolveCredentialRef();
      } catch (error) {
        issue(`not collected: no local auth context (${error instanceof Error ? error.message : String(error)})`);
        return { skipped: "no_local_auth_context" };
      }
      const result = await collectAfterDeviceSync({ syncFirst: deps.syncFirst, collect: () => deps.collect({ credentialRef }) });
      if ("skipped" in result) return { skipped: "device_sync", reason: result.reason };
      lastIssue = null;
      return { skipped: null, ...result };
    },
  };
}
