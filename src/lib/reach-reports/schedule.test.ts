import assert from "node:assert/strict";
import test from "node:test";
import { latestDailySlot, msUntilNextReachTick, nextReachRun, reachRunDue } from "./schedule";

// BL-288 (owner TG 5391/5394), expected values written by hand from the requirement: the server syncs every channel once a day at
// 06:00 UTC; one retry at 18:00 UTC only when the morning run brought no new report day; a server that was down or asleep at the
// slot catches up on its next tick.

const at = (iso: string) => new Date(iso);
const state = (lastAttemptAt: string | null, newDaySinceDailySlot = false) => ({ lastAttemptAt: lastAttemptAt ? at(lastAttemptAt) : null, newDaySinceDailySlot });

test("the daily slot is 06:00 UTC: before it the previous day's slot counts, from it today's", () => {
  assert.equal(latestDailySlot(at("2026-10-03T05:59:59.999Z")).toISOString(), "2026-10-02T06:00:00.000Z");
  assert.equal(latestDailySlot(at("2026-10-03T06:00:00.000Z")).toISOString(), "2026-10-03T06:00:00.000Z");
  assert.equal(latestDailySlot(at("2026-10-03T23:59:59.000Z")).toISOString(), "2026-10-03T06:00:00.000Z");
  // Across a month end.
  assert.equal(latestDailySlot(at("2026-11-01T02:00:00Z")).toISOString(), "2026-10-31T06:00:00.000Z");
});

test("06:00: due when the last attempt is older than the slot, not one second earlier; never synced is always due", () => {
  // Yesterday's morning run brought a new day, so no retry was owed.
  assert.equal(reachRunDue(at("2026-10-03T05:59:59Z"), state("2026-10-02T06:00:30Z", true)), null);
  assert.equal(reachRunDue(at("2026-10-03T06:00:00Z"), state("2026-10-02T06:00:30Z", true)), "daily");
  // Yesterday's retry was owed but missed (the server was off at 18:00): caught up before the next 06:00.
  assert.equal(reachRunDue(at("2026-10-03T05:59:59Z"), state("2026-10-02T06:00:30Z")), "retry");
  assert.equal(reachRunDue(at("2026-10-03T06:00:00Z"), state("2026-10-03T05:59:59Z")), "daily");
  assert.equal(reachRunDue(at("2026-10-03T06:00:01Z"), state("2026-10-03T06:00:00Z")), null, "an attempt exactly at the slot serves it");
  assert.equal(reachRunDue(at("2026-10-03T03:00:00Z"), state(null)), "daily");
});

test("18:00: one retry only when the morning run brought no new report day; it serves the retry slot", () => {
  const morning = "2026-10-03T06:01:00Z";
  assert.equal(reachRunDue(at("2026-10-03T17:59:59Z"), state(morning)), null);
  assert.equal(reachRunDue(at("2026-10-03T18:00:00Z"), state(morning)), "retry");
  assert.equal(reachRunDue(at("2026-10-03T18:00:00Z"), state(morning, true)), null, "a new day came: no retry");
  assert.equal(reachRunDue(at("2026-10-03T23:00:00Z"), state("2026-10-03T18:00:00Z")), null, "the retry ran");
  assert.equal(reachRunDue(at("2026-10-04T05:59:00Z"), state("2026-10-03T18:00:05Z")), null, "nothing more until the next 06:00");
});

test("catch-up: a server that missed the slot (down or asleep) finds it unserved on its first tick", () => {
  // Down all day yesterday and this morning; starts at 03:00 -- yesterday's 06:00 slot was never served.
  assert.equal(reachRunDue(at("2026-10-03T03:00:00Z"), state("2026-10-01T18:00:00Z")), "daily");
  // Asleep from 05:00 to 20:00: the 06:00 run happens at 20:00 as the daily run (the retry slot is then already served by it).
  assert.equal(reachRunDue(at("2026-10-03T20:00:00Z"), state("2026-10-02T18:00:30Z")), "daily");
  assert.equal(reachRunDue(at("2026-10-03T21:00:00Z"), state("2026-10-03T20:00:00Z")), null);
});

test("the next run: now when due, 18:00 while the morning brought no new day, else the next 06:00", () => {
  assert.equal(nextReachRun(at("2026-10-03T10:00:00Z"), state("2026-10-03T06:01:00Z")).toISOString(), "2026-10-03T18:00:00.000Z");
  assert.equal(nextReachRun(at("2026-10-03T10:00:00Z"), state("2026-10-03T06:01:00Z", true)).toISOString(), "2026-10-04T06:00:00.000Z");
  assert.equal(nextReachRun(at("2026-10-03T19:00:00Z"), state("2026-10-03T18:00:10Z")).toISOString(), "2026-10-04T06:00:00.000Z");
  assert.equal(nextReachRun(at("2026-10-03T10:00:00Z"), state("2026-10-02T06:01:00Z")).toISOString(), "2026-10-03T10:00:00.000Z");
  assert.equal(nextReachRun(at("2026-10-03T03:00:00Z"), state("2026-10-02T18:00:10Z")).toISOString(), "2026-10-03T06:00:00.000Z");
});

test("the tick timer: 30 s after the next 06:00 / 18:00 slot, never more than an hour away", () => {
  const minutes = (ms: number) => ms / 60_000;
  assert.equal(minutes(msUntilNextReachTick(at("2026-10-03T05:30:00Z"))), 30.5);
  assert.equal(minutes(msUntilNextReachTick(at("2026-10-03T05:00:00Z"))), 60, "capped at an hour");
  assert.equal(msUntilNextReachTick(at("2026-10-03T06:00:10Z")), 20_000, "inside the slot's grace: this slot's tick");
  assert.equal(msUntilNextReachTick(at("2026-10-03T17:59:00Z")), 90_000);
  assert.equal(minutes(msUntilNextReachTick(at("2026-10-03T18:00:31Z"))), 60);
  assert.equal(minutes(msUntilNextReachTick(at("2026-10-03T23:30:00Z"))), 60);
  assert.equal(msUntilNextReachTick(at("2026-10-04T05:59:45Z")), 45_000);
});
