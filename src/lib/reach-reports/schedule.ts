/**
 * BL-288 (owner TG 5391/5394): the Reporting API sync is a once-a-day job of the server, no longer a step of the web start. Pure
 * time rules only; the server tick (`src/composition/server-reach-sync.ts`) and `syncScheduledReachReports` apply them to the
 * stored attempt rows, so a restart, a sleeping Mac or a second computer all read the same answer.
 *
 * - The daily run: every connected channel, each report type, once per day at `REACH_DAILY_HOUR_UTC` (06:00 UTC). A type is due when
 *   its last attempt (any outcome, on this computer or -- for Reach -- the other one) is older than the latest 06:00 UTC slot. That
 *   one rule also gives the catch-up: a server that was down or asleep at 06:00 finds the slot unserved on its next tick.
 * - The retry: one more run at `REACH_RETRY_HOUR_UTC` (18:00 UTC) for a type whose daily run brought no new report day (Google had
 *   not made the newest day's file yet, or the run failed). A regenerated file of an older day is not a new day.
 */

export const REACH_DAILY_HOUR_UTC = 6;
export const REACH_RETRY_HOUR_UTC = 18;
/** The server ticks at each slot and at least this often, so a Mac that slept through a slot catches up within the hour. */
export const REACH_TICK_MAX_GAP_MS = 60 * 60_000;
/** The first tick after the server starts: past the BL-196 startup window, so the first page load is never slowed. */
export const REACH_FIRST_TICK_MS = 5 * 60_000;
/** A tick is armed this long after a slot's exact time, so a timer firing a hair early still lands inside the slot. */
const SLOT_GRACE_MS = 30_000;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

function utcMidnight(now: Date): number {
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
}

/** The latest daily slot (06:00 UTC) at or before `now`. */
export function latestDailySlot(now: Date): Date {
  const today = utcMidnight(now) + REACH_DAILY_HOUR_UTC * HOUR_MS;
  return new Date(now.getTime() >= today ? today : today - DAY_MS);
}

/** The retry slot (18:00 UTC) that belongs to a daily slot. */
export function retrySlotOf(dailySlot: Date): Date {
  return new Date(dailySlot.getTime() + (REACH_RETRY_HOUR_UTC - REACH_DAILY_HOUR_UTC) * HOUR_MS);
}

export type ReachTypeScheduleState = {
  /** The type's last sync attempt, whatever its outcome; null = never. */
  lastAttemptAt: Date | null;
  /** Whether a report day newer than any stored before the latest daily slot has been stored since that slot. */
  newDaySinceDailySlot: boolean;
};

export type ReachRunKind = "daily" | "retry";

/** Whether one channel's report type is due now, and why; null = not due. */
export function reachRunDue(now: Date, state: ReachTypeScheduleState): ReachRunKind | null {
  const daily = latestDailySlot(now);
  if (state.lastAttemptAt === null || state.lastAttemptAt.getTime() < daily.getTime()) return "daily";
  const retry = retrySlotOf(daily);
  if (now.getTime() >= retry.getTime() && state.lastAttemptAt.getTime() < retry.getTime() && !state.newDaySinceDailySlot) return "retry";
  return null;
}

/**
 * When the server will next look at this type: `now` when it is due (the next tick runs it), else the retry slot when the daily run
 * brought no new day yet, else the next daily slot.
 */
export function nextReachRun(now: Date, state: ReachTypeScheduleState): Date {
  if (reachRunDue(now, state) !== null) return now;
  const daily = latestDailySlot(now);
  const retry = retrySlotOf(daily);
  if (now.getTime() < retry.getTime() && !state.newDaySinceDailySlot) return retry;
  return new Date(daily.getTime() + DAY_MS);
}

/** Milliseconds until the next tick: just after the next slot (06:00 or 18:00 UTC), and never more than `REACH_TICK_MAX_GAP_MS`. */
export function msUntilNextReachTick(now: Date): number {
  const daily = latestDailySlot(now);
  const slots = [daily.getTime(), retrySlotOf(daily).getTime(), daily.getTime() + DAY_MS];
  const next = slots.find((slot) => slot + SLOT_GRACE_MS > now.getTime()) as number;
  return Math.min(next + SLOT_GRACE_MS - now.getTime(), REACH_TICK_MAX_GAP_MS);
}
