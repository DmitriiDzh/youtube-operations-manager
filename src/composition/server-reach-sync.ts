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
 * Paused during an import / migration and in recovery mode by `instrumentation.ts`'s device gate, like the other loops.
 */

export type ServerReachTickDeps = {
  reportingReadsEnabled(): Promise<boolean>;
  isAnyDue(): Promise<boolean>;
  importPeers?(): Promise<{ imported: number; pending: boolean }>;
  sync(): Promise<{ channels: ScheduledReachChannelOutcome[] }>;
  publishLocal?(): Promise<unknown>;
  /** Runs the sync as a registered operation; absent = run directly. */
  trackPass?<T>(work: () => Promise<T>): Promise<T>;
};

export type ServerReachTickResult =
  | { skipped: "reporting_reads_disabled" | "nothing_due" | "import_pending" }
  | { skipped: null; channels: ScheduledReachChannelOutcome[] };

export function createServerReachTick(deps: ServerReachTickDeps) {
  return {
    async tick(): Promise<ServerReachTickResult> {
      if (!(await deps.reportingReadsEnabled())) return { skipped: "reporting_reads_disabled" };
      // A failing check counts as due (the safe path runs; the sync decides per channel again).
      if (!(await deps.isAnyDue().catch(() => true))) return { skipped: "nothing_due" };
      if (deps.importPeers && (await deps.importPeers()).pending) return { skipped: "import_pending" };
      const { channels } = deps.trackPass ? await deps.trackPass(() => deps.sync()) : await deps.sync();
      if (channels.some((c) => c.outcome === "synced")) await deps.publishLocal?.().catch(() => undefined);
      return { skipped: null, channels };
    },
  };
}
