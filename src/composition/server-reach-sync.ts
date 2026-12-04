import type { ScheduledReachChannelOutcome } from "@/lib/reach-reports";

/**
 * BL-288 (owner TG 5391/5394): the Reporting API sync (Reach, basic user activity, traffic sources) is the server's once-a-day job,
 * independent of any browser window. `instrumentation.ts` ticks this on the production server at each slot of
 * `src/lib/reach-reports/schedule.ts` (06:00 and 18:00 UTC, a little after), at least hourly, and once shortly after start (the
 * catch-up). The schedule itself is decided per channel and report type from the stored attempt rows inside
 * `syncScheduledReachReports`; this tick only adds the server's own gates, in the order the BL-284 ticks use:
 *
 * - the Settings "Reporting reads" toggle off -> nothing at all (no attempt row is written, so no slot is marked served);
 * - nothing due (local reads only) -> no import, no Google call;
 * - the other computer's rows first (BL-151: Reach files and check times are shared, so a channel the other computer synced this
 *   morning is not due here); still importing -> wait for the next tick, nothing recorded;
 * - then the sync, as a registered operation (restart-when-idle waits for it), and this computer's rows out.
 *
 * Paused during an import / migration and in recovery mode by `instrumentation.ts`'s device gate, like the other loops. A pass longer than
 * `REACH_PASS_DEADLINE_MS` (a hung request: googleapis has no timeout here) is given up like BL-284's: its operation ends at once, so
 * restart-when-idle is not blocked, and the next tick may run again.
 */

export const REACH_PASS_DEADLINE_MS = 60 * 60_000;

export type ServerReachTickDeps = {
  reportingReadsEnabled(): Promise<boolean>;
  isAnyDue(): Promise<boolean>;
  importPeers?(): Promise<{ imported: number; pending: boolean }>;
  /** `signal` fires when the pass is given up at its deadline: the sync frees its channels then (`syncScheduledReachReports`). */
  sync(signal: AbortSignal): Promise<{ channels: ScheduledReachChannelOutcome[] }>;
  publishLocal?(): Promise<unknown>;
  /** Runs the sync as a registered operation; absent = run directly. `abandoned` fires at the deadline: the operation must end then. */
  trackPass?<T>(work: () => Promise<T>, abandoned: AbortSignal): Promise<T>;
  /** Default `REACH_PASS_DEADLINE_MS`; injectable for tests. */
  passDeadlineMs?: number;
};

export type ServerReachTickResult =
  | { skipped: "reporting_reads_disabled" | "nothing_due" | "import_pending" | "deadline_exceeded" }
  | { skipped: null; channels: ScheduledReachChannelOutcome[] };

export function createServerReachTick(deps: ServerReachTickDeps) {
  return {
    async tick(): Promise<ServerReachTickResult> {
      if (!(await deps.reportingReadsEnabled())) return { skipped: "reporting_reads_disabled" };
      // A failing check counts as due (the safe path runs; the sync decides per channel again).
      if (!(await deps.isAnyDue().catch(() => true))) return { skipped: "nothing_due" };
      if (deps.importPeers && (await deps.importPeers()).pending) return { skipped: "import_pending" };
      const abandon = new AbortController();
      const work = deps.trackPass ? deps.trackPass(() => deps.sync(abandon.signal), abandon.signal) : deps.sync(abandon.signal);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<"expired">((resolve) => {
        timer = setTimeout(() => resolve("expired"), deps.passDeadlineMs ?? REACH_PASS_DEADLINE_MS);
        (timer as { unref?: () => void }).unref?.();
      });
      try {
        const winner = await Promise.race([work, expired]);
        if (winner === "expired") {
          abandon.abort();
          work.catch(() => undefined);
          return { skipped: "deadline_exceeded" };
        }
        if (winner.channels.some((c) => c.outcome === "synced")) await deps.publishLocal?.().catch(() => undefined);
        return { skipped: null, channels: winner.channels };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
