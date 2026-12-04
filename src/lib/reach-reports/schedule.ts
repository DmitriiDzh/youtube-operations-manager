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
/**
 * The server ticks at each slot and at least this often. macOS timers do not count the time asleep, so after a wake the next tick
 * comes at most this long later (review of BL-288: an hour was too long for the catch-up); a tick with nothing due reads only a few
 * local rows.
 */
export const REACH_TICK_MAX_GAP_MS = 5 * 60_000;
/** The largest per-computer delay of a slot's tick (`deviceSlotOffsetMs`); well before 07:00 UTC. */
export const REACH_DEVICE_OFFSET_MAX_MS = 15 * 60_000;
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

/**
 * BL-288 review: a computer's own delay of each slot's tick, 0 up to (not including) `REACH_DEVICE_OFFSET_MAX_MS`, stable for its
 * device id (FNV-1a), so two computers do not both download at 06:00:30 -- the later one first imports the earlier one's Reach rows
 * and check times (BL-151) and finds Reach already served. Only the tick moves; the due rule keeps the 06:00 / 18:00 slots.
 */
export function deviceSlotOffsetMs(deviceId: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < deviceId.length; i += 1) {
    hash ^= deviceId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return (hash % (REACH_DEVICE_OFFSET_MAX_MS / 1_000)) * 1_000;
}

/**
 * Milliseconds until the next tick: just after the next slot (06:00 or 18:00 UTC) plus this computer's `offsetMs`, and never more
 * than `REACH_TICK_MAX_GAP_MS`.
 */
export function msUntilNextReachTick(now: Date, offsetMs = 0): number {
  const daily = latestDailySlot(now);
  const slots = [daily.getTime(), retrySlotOf(daily).getTime(), daily.getTime() + DAY_MS].map((slot) => slot + offsetMs + SLOT_GRACE_MS);
  const next = slots.find((tick) => tick > now.getTime()) as number;
  return Math.min(next - now.getTime(), REACH_TICK_MAX_GAP_MS);
}

/**
 * BL-288 review: whether `now` is still inside this computer's delay after the latest slot (06:00 or 18:00 UTC). The server skips such
 * a tick (the 5-minute timer can fire right after a slot), so the computer with the larger offset runs after the other one's rows
 * have had time to arrive.
 */
export function insideDeviceDelay(now: Date, offsetMs: number): boolean {
  const daily = latestDailySlot(now);
  const retry = retrySlotOf(daily);
  const latestSlot = now.getTime() >= retry.getTime() ? retry : daily;
  return now.getTime() - latestSlot.getTime() < offsetMs;
}
