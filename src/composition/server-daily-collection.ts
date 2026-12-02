import type { AnalyticsCore, AutoCollectChannelOutcome, EveningChannelOutcome } from "@/lib/analytics";
import { collectAfterDeviceSync } from "@/app/api/market-intelligence/collect-if-stale/sync-gate";
import { runTrackedOperation, type OperationRegistry } from "@/lib/operation-progress";
import { runAnalyticsFollowOns, type AnalyticsFollowOnDeps } from "./analytics-follow-ons";

/**
 * BL-284 (owner TG 2897, `docs/roadmap/plans/SERVER_DAILY_ANALYTICS_PLAN.md`): the daily collection no longer waits for a page.
 * `instrumentation.ts` ticks this every `SERVER_COLLECTION_TICK_MS` on the production server. A tick does what a page load does,
 * with no session:
 *
 * - Analytics: when a channel is due (`isAnyAutoCollectionDue`, local reads of the freshness gate only), the all-channels run of
 *   BL-142 with `sessionUserId: null, activeChannelId: null` -- every channel with its own connected user, the same quota-guarded
 *   functions, backoff and active-channel check -- then this computer's rows are published (so the other computer sees them as
 *   early as possible) and the follow-on steps the page runs after it follow (`runAnalyticsFollowOns`). When the BL-181 evening
 *   window is open and not settled, the evening re-collect of every channel. The one-run-at-a-time claim is the page routes' own
 *   (`beginAllChannelsRun`), so a page and a tick never collect side by side; the freshness gate in `collectMetrics` (one collection
 *   per boundary period) stays the one place that decides whether a channel is collected.
 * - Research (market intelligence, the competitor category backfill included): the route's own steps -- the read-only due check,
 *   device sync first, then `runCollectionIfStale` -- with the first usable Google user (`resolveResearchCredentialRef`).
 *
 * Nothing due -> no claim, no import, no API call. A daily state that does not resolve (quota reserve, a run that marked nothing)
 * is retried at most every `SERVER_DAILY_RETRY_MS` within one boundary period -- the background backoff's period, so the follow-on
 * steps (whose failures count attempts) never run more often than they would after a few page loads; a new boundary period starts
 * afresh. An unsettled evening at most every `SERVER_EVENING_RETRY_MS`. A pass longer than `SERVER_PASS_DEADLINE_MS` (a hung request)
 * gives the claim back, so collection does not stop until a restart. The two parts are independent (AGENTS.md §M).
 */

export const SERVER_COLLECTION_TICK_MS = 15 * 60_000;
/** After start: past the BL-196 startup window, so the first page load is never slowed by a collection. */
export const SERVER_COLLECTION_FIRST_TICK_MS = 4 * 60_000;
export const SERVER_DAILY_RETRY_MS = 6 * 60 * 60_000;
export const SERVER_EVENING_RETRY_MS = 60 * 60_000;
export const SERVER_PASS_DEADLINE_MS = 2 * 60 * 60_000;

export type ServerAnalyticsTickDeps = {
  analyticsReadsEnabled(): Promise<boolean>;
  core: Pick<
    AnalyticsCore,
    "getCurrentDailyBoundary" | "isAnyAutoCollectionDue" | "getEveningWindow" | "runAutoCollectionForChannels" | "runEveningCollectionForChannels"
  > &
    AnalyticsFollowOnDeps["core"];
  collectDueComments?: AnalyticsFollowOnDeps["collectDueComments"];
  beginRun(): boolean;
  endRun(): void;
  /** BL-151: the other computer's rows first; `pending` = still importing, collect on a later tick. */
  importPeers?(): Promise<{ imported: number; pending: boolean }>;
  publishLocal?(): Promise<unknown>;
  eveningMemo: { doneFor: string | null };
  isFinalEveningOutcome(outcome: EveningChannelOutcome): boolean;
  /**
   * Runs the pass as a registered operation (restart-when-idle waits for it); absent = run directly. `abandoned` fires when the pass
   * is given up at its deadline: the returned promise must then settle at once with the operation closed (`createPassTracker`),
   * even though the stuck work may not.
   */
  trackPass?<T>(work: () => Promise<T>, abandoned: AbortSignal): Promise<T>;
  /** Default `SERVER_PASS_DEADLINE_MS`; injectable for tests. */
  passDeadlineMs?: number;
  onIssue?(message: string): void;
  clock: { now(): Date };
};

export type ServerAnalyticsTickResult =
  | { skipped: "analytics_reads_disabled" | "nothing_due" | "run_in_progress" | "import_pending" | "deadline_exceeded" }
  | { skipped: null; daily: AutoCollectChannelOutcome[] | null; evening: EveningChannelOutcome[] | null };

export function createServerAnalyticsTick(deps: ServerAnalyticsTickDeps) {
  let lastDailyPassAt: number | null = null;
  let lastEveningPassAt: number | null = null;
  let boundaryOfLastPass: number | null = null;
  let deadlineLogged = false;
  const rested = (last: number | null, now: number, pause: number) => last === null || now - last >= pause;

  return {
    async tick(): Promise<ServerAnalyticsTickResult> {
      if (!(await deps.analyticsReadsEnabled())) return { skipped: "analytics_reads_disabled" };
      const now = deps.clock.now().getTime();
      // A new boundary period starts afresh: the retry pause only spaces passes within one period.
      const boundary = (await deps.core.getCurrentDailyBoundary()).getTime();
      if (boundaryOfLastPass !== null && boundary !== boundaryOfLastPass) lastDailyPassAt = null;
      const dailyDue = rested(lastDailyPassAt, now, SERVER_DAILY_RETRY_MS) && (await deps.core.isAnyAutoCollectionDue());
      const window = await deps.core.getEveningWindow();
      const eveningDate = window.open && window.localDate !== null && deps.eveningMemo.doneFor !== window.localDate ? window.localDate : null;
      const eveningDue = eveningDate !== null && rested(lastEveningPassAt, now, SERVER_EVENING_RETRY_MS);
      if (!dailyDue && !eveningDue) return { skipped: "nothing_due" };

      if (!deps.beginRun()) return { skipped: "run_in_progress" };
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        deps.endRun();
      };
      const publish = () => deps.publishLocal?.().catch(() => undefined);
      // Set at the deadline. A stuck pass that resumes after its claim was given away stops at the next channel boundary, so it never
      // races a newer pass through the gate (both could otherwise pass the gate for a channel before either marks it).
      const abandon = new AbortController();
      const shouldStop = () => abandon.signal.aborted;

      const pass = async (): Promise<ServerAnalyticsTickResult> => {
        let ran = false;
        try {
          if (deps.importPeers && (await deps.importPeers()).pending) return { skipped: "import_pending" };
          ran = true;
          let daily: AutoCollectChannelOutcome[] | null = null;
          let evening: EveningChannelOutcome[] | null = null;
          if (dailyDue) {
            lastDailyPassAt = now;
            boundaryOfLastPass = boundary;
            const result = await deps.core.runAutoCollectionForChannels({ sessionUserId: null, activeChannelId: null, which: "background", shouldStop });
            daily = result.channels;
            // Two computers: the collected rows go out before the long follow-ons, so the other computer's import sees them sooner.
            if (result.channels.some((c) => c.collection === "collected")) await publish();
            if (!shouldStop()) await runAnalyticsFollowOns({ core: deps.core, collectDueComments: deps.collectDueComments }, { ...result, shouldStop });
          }
          if (eveningDue && !shouldStop()) {
            lastEveningPassAt = now;
            evening = (await deps.core.runEveningCollectionForChannels({ sessionUserId: null, activeChannelId: null })).channels;
            if (evening.every(deps.isFinalEveningOutcome)) deps.eveningMemo.doneFor = eveningDate;
          }
          return { skipped: null, daily, evening };
        } finally {
          release();
          if (ran) await publish();
        }
      };

      const work = deps.trackPass ? deps.trackPass(pass, abandon.signal) : pass();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<"expired">((resolve) => {
        timer = setTimeout(() => resolve("expired"), deps.passDeadlineMs ?? SERVER_PASS_DEADLINE_MS);
        (timer as { unref?: () => void }).unref?.();
      });
      try {
        const winner = await Promise.race([work, expired]).catch((error: unknown) => {
          release(); // e.g. the operation could not be registered: the pass never ran, the claim must not stay held
          throw error;
        });
        if (winner !== "expired") {
          deadlineLogged = false;
          return winner;
        }
        // A hung request: give the claim back so the next tick (or a page) can collect, end the registered operation, and let the
        // stuck pass stop at its next channel boundary if it ever resumes.
        abandon.abort();
        release();
        // A tracked pass settles as soon as it is abandoned (its operation is closed then); wait for that, so the operation is no
        // longer active when this tick returns. An untracked stuck pass is left behind.
        if (deps.trackPass) await work.catch(() => undefined);
        else work.catch(() => undefined);
        if (!deadlineLogged) deps.onIssue?.("the collection pass exceeded its deadline; the run claim was released");
        deadlineLogged = true;
        return { skipped: "deadline_exceeded" };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** Under the operation registry's 3-minute heartbeat timeout, so a long pass is never swept as dead. */
export const PASS_HEARTBEAT_MS = 60_000;

/**
 * BL-284 review: the `trackPass` of production -- the pass as a registered, non-cancellable operation with a heartbeat. When the pass
 * is abandoned at its deadline, the heartbeat stops and the operation ends at once with an error (the stuck work is left behind), so
 * the registry does not report it active for good: restart-when-idle can restart and the next tick can register a pass again.
 */
export function createPassTracker(args: { registry: () => OperationRegistry; kind: string; channelId: string; title: string }) {
  return <T>(work: () => Promise<T>, abandoned: AbortSignal): Promise<T> =>
    runTrackedOperation({
      registry: args.registry(),
      kind: args.kind,
      channelId: args.channelId,
      title: args.title,
      cancellable: false,
      work: async (progress) => {
        const heartbeat = setInterval(() => progress.stage("collecting"), PASS_HEARTBEAT_MS);
        (heartbeat as { unref?: () => void }).unref?.();
        let stop: () => void = () => undefined;
        const abandonedNow = new Promise<never>((_, reject) => {
          stop = () => {
            clearInterval(heartbeat);
            reject(new Error("the pass was abandoned at its deadline"));
          };
        });
        if (abandoned.aborted) stop();
        else abandoned.addEventListener("abort", stop, { once: true });
        try {
          return await Promise.race([work(), abandonedNow]);
        } finally {
          clearInterval(heartbeat);
          abandoned.removeEventListener("abort", stop);
        }
      },
    });
}

/**
 * BL-284: whose credentials the research pass uses with no session -- the first usable of: the local auth context's user (MCP/CLI),
 * then each stored channel's connected Google user in turn. "Usable" = its credentials resolve for the read scope (`canUse`). The
 * pass reads only public data of the watchlist channels, so any of the owner's connected users serves (the page uses whoever is
 * signed in). Throws the last reason when none is usable (the pass is then skipped and logged).
 */
export async function resolveResearchCredentialRef(deps: {
  localAuthContextUserId(): Promise<string>;
  listChannelConnections(): Promise<Array<{ channelId: string; connectedUserId: string | null }>>;
  canUse(userId: string): Promise<void>;
}): Promise<{ userId: string }> {
  const candidates: string[] = [];
  let lastError: unknown = new Error("no Google user is connected");
  try {
    candidates.push(await deps.localAuthContextUserId());
  } catch (error) {
    lastError = error;
  }
  for (const { connectedUserId } of await deps.listChannelConnections()) {
    if (connectedUserId && !candidates.includes(connectedUserId)) candidates.push(connectedUserId);
  }
  for (const userId of candidates) {
    try {
      await deps.canUse(userId);
      return { userId };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

type ResearchCounts = { attempted: number; succeeded: number; failed: number; quotaLimited: number; unitsSpent: number };

export type ServerResearchTickDeps = {
  dataApiReadsEnabled(): Promise<boolean>;
  hasChannelsDue(): Promise<boolean>;
  /** `resolveResearchCredentialRef` in production; throws when no user is usable. */
  resolveCredentialRef(): Promise<{ userId: string }>;
  syncFirst(): Promise<{ allowed: true } | { allowed: false; reason: string }>;
  collect(input: { credentialRef: { userId: string } }): Promise<ResearchCounts>;
  onIssue?(message: string): void;
  clock: { now(): Date };
};

export type ServerResearchTickResult =
  | { skipped: "data_api_reads_disabled" | "nothing_due" | "no_google_user" | "resting" }
  | { skipped: "device_sync"; reason: string }
  | { skipped: "failed"; error: string }
  | ({ skipped: null } & ResearchCounts);

export function createServerResearchTick(deps: ServerResearchTickDeps) {
  let lastIssue: string | null = null;
  // After a pass that did nothing (nothing claimed, refused by device sync, no user, a failure) the next one waits SERVER_DAILY_RETRY_MS.
  let restUntil = 0;
  const issue = (message: string) => {
    if (message !== lastIssue) deps.onIssue?.(message);
    lastIssue = message;
  };
  const rest = () => {
    restUntil = deps.clock.now().getTime() + SERVER_DAILY_RETRY_MS;
  };
  return {
    async tick(): Promise<ServerResearchTickResult> {
      if (!(await deps.dataApiReadsEnabled())) return { skipped: "data_api_reads_disabled" };
      if (deps.clock.now().getTime() < restUntil) return { skipped: "resting" };
      // A failing check counts as due, as in the route (the safe path runs).
      if (!(await deps.hasChannelsDue().catch(() => true))) return { skipped: "nothing_due" };
      try {
        let credentialRef: { userId: string };
        try {
          credentialRef = await deps.resolveCredentialRef();
        } catch (error) {
          issue(`not collected: no usable Google user (${error instanceof Error ? error.message : String(error)})`);
          rest();
          return { skipped: "no_google_user" };
        }
        const result = await collectAfterDeviceSync({ syncFirst: deps.syncFirst, collect: () => deps.collect({ credentialRef }) });
        if ("skipped" in result) {
          rest();
          return { skipped: "device_sync", reason: result.reason };
        }
        if (result.attempted === 0) rest();
        lastIssue = null;
        return { skipped: null, ...result };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        issue(`failed: ${message}`);
        rest();
        return { skipped: "failed", error: message };
      }
    },
  };
}
