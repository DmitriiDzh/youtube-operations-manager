import assert from "node:assert/strict";
import test from "node:test";
import {
  computeDefaultAutoCollectionRange,
  computeNextRefreshAt,
  isAnalyticsCollectionStale,
  mostRecentBoundary,
  isValidIanaTimezone,
  isValidLocalTimeOfDay,
} from "./staleness";

// Every expected value below is computed by hand from the owner's own rule
// (docs/roadmap/plans/PHASE_8_PLAN.md §10 item 3, quoted in staleness.ts's doc comment) --
// never derived by calling isAnalyticsCollectionStale itself and copying its output (AGENTS.md §L).

test("isAnalyticsCollectionStale: never collected before -> stale", () => {
  assert.equal(
    isAnalyticsCollectionStale({
      now: new Date("2026-09-22T15:00:00Z"),
      lastAutoCollectedAt: null,
      timezone: "UTC",
      localTime: "12:00",
    }),
    true
  );
});

test("isAnalyticsCollectionStale: last run today at 11:59 local, boundary 12:00 -> stale (before boundary)", () => {
  assert.equal(
    isAnalyticsCollectionStale({
      now: new Date("2026-09-22T20:00:00Z"),
      lastAutoCollectedAt: new Date("2026-09-22T11:59:00Z"),
      timezone: "UTC",
      localTime: "12:00",
    }),
    true
  );
});

test("isAnalyticsCollectionStale: last run today at 12:06 local, boundary 12:00 -> fresh (after boundary)", () => {
  assert.equal(
    isAnalyticsCollectionStale({
      now: new Date("2026-09-22T20:00:00Z"),
      lastAutoCollectedAt: new Date("2026-09-22T12:06:00Z"),
      timezone: "UTC",
      localTime: "12:00",
    }),
    false
  );
});

test("isAnalyticsCollectionStale: last run exactly at the boundary -> fresh (not strictly before)", () => {
  assert.equal(
    isAnalyticsCollectionStale({
      now: new Date("2026-09-22T20:00:00Z"),
      lastAutoCollectedAt: new Date("2026-09-22T12:05:00Z"),
      timezone: "UTC",
      localTime: "12:05",
    }),
    false
  );
});

// Changed 2026-12-02 (BL-284 review; the owner's rule "раз в сутки... шлюзы не должны позволять повторный вызов", one collection per
// boundary period). The old expectation here was "stale regardless of boundary": a run yesterday after the boundary counted as stale
// after midnight, so a channel could be collected twice in one boundary period (after midnight, then after the boundary).
test("isAnalyticsCollectionStale: last run yesterday at 23:00, now 01:00 before the 12:00 boundary -> fresh (same boundary period)", () => {
  assert.equal(
    isAnalyticsCollectionStale({
      now: new Date("2026-09-22T01:00:00Z"),
      lastAutoCollectedAt: new Date("2026-09-21T23:00:00Z"),
      timezone: "UTC",
      localTime: "12:00",
    }),
    false
  );
});

test("BL-284: around midnight and the boundary (UTC) -- stale only when the last run is before the most recent boundary instant", () => {
  const stale = (now: string, last: string) =>
    isAnalyticsCollectionStale({ now: new Date(now), lastAutoCollectedAt: new Date(last), timezone: "UTC", localTime: "12:00" });
  // Before today's boundary the most recent boundary is yesterday's 12:00Z.
  assert.equal(stale("2026-09-23T01:00:00Z", "2026-09-22T13:00:00Z"), false);
  assert.equal(stale("2026-09-23T11:59:00Z", "2026-09-22T12:00:00Z"), false, "a run exactly at yesterday's boundary belongs to it");
  assert.equal(stale("2026-09-23T01:00:00Z", "2026-09-22T11:00:00Z"), true, "a run before yesterday's boundary");
  // At today's boundary instant the period turns.
  assert.equal(stale("2026-09-23T12:00:00Z", "2026-09-22T13:00:00Z"), true);
  assert.equal(stale("2026-09-23T12:30:00Z", "2026-09-23T12:10:00Z"), false);
  // A run two days ago is stale at any hour.
  assert.equal(stale("2026-09-23T01:00:00Z", "2026-09-21T13:00:00Z"), true);
});

test("BL-284: mostRecentBoundary in Europe/Helsinki across both DST changes (hand-computed offsets)", () => {
  // Autumn: DST ends 2026-10-25 04:00 EEST -> 03:00 EET. 08:00Z on 25.10 is 10:00 EET, before 12:05: the boundary is 24.10 12:05 EEST
  // (UTC+3) = 09:05Z.
  assert.equal(mostRecentBoundary({ now: new Date("2026-10-25T08:00:00Z"), timezone: "Europe/Helsinki", localTime: "12:05" }).toISOString(), "2026-10-24T09:05:00.000Z");
  // 10:10Z on 25.10 is 12:10 EET: today's 12:05 EET (UTC+2) = 10:05Z.
  assert.equal(mostRecentBoundary({ now: new Date("2026-10-25T10:10:00Z"), timezone: "Europe/Helsinki", localTime: "12:05" }).toISOString(), "2026-10-25T10:05:00.000Z");
  // Spring: DST starts 2026-03-29 03:00 EET -> 04:00 EEST. 08:00Z on 29.03 is 11:00 EEST: the boundary is 28.03 12:05 EET = 10:05Z.
  assert.equal(mostRecentBoundary({ now: new Date("2026-03-29T08:00:00Z"), timezone: "Europe/Helsinki", localTime: "12:05" }).toISOString(), "2026-03-28T10:05:00.000Z");
  // And the gate with it: a run at 09:10Z on 24.10 (12:10 EEST) is fresh at 08:00Z on 25.10, one at 09:00Z (12:00 EEST) is stale.
  const stale = (now: string, last: string) =>
    isAnalyticsCollectionStale({ now: new Date(now), lastAutoCollectedAt: new Date(last), timezone: "Europe/Helsinki", localTime: "12:05" });
  assert.equal(stale("2026-10-25T08:00:00Z", "2026-10-24T09:10:00Z"), false);
  assert.equal(stale("2026-10-25T08:00:00Z", "2026-10-24T09:00:00Z"), true);
  assert.equal(stale("2026-10-25T10:10:00Z", "2026-10-24T09:10:00Z"), true);
});

test("BL-284: computeNextRefreshAt before today's boundary is today's boundary", () => {
  assert.equal(computeNextRefreshAt({ now: new Date("2026-09-22T08:00:00Z"), timezone: "UTC", localTime: "12:00" }).toISOString(), "2026-09-22T12:00:00.000Z");
});

test("isAnalyticsCollectionStale: lastAutoCollectedAt in the future (clock skew) -> never stale", () => {
  assert.equal(
    isAnalyticsCollectionStale({
      now: new Date("2026-09-22T01:00:00Z"),
      lastAutoCollectedAt: new Date("2026-09-23T01:00:00Z"),
      timezone: "UTC",
      localTime: "12:00",
    }),
    false
  );
});

// The owner's own stated concern (msg 356 item 6): "время... может меняться в зимнее/летнее
// время" (the boundary must respect real DST transitions, not a fixed UTC offset). Same UTC wall
// clock (16:00Z) collected-at time, same boundary ("12:00" local New York time), same relative
// "now" offset (+4h) -- but the two calendar dates fall on opposite sides of America/New_York's
// DST rule, so the *same* inputs (differing only by date) must produce *different* results if the
// zone's real DST rule is actually being applied, not a hardcoded UTC-4 or UTC-5 offset.
test("isAnalyticsCollectionStale: respects real DST transitions for America/New_York, not a fixed offset", () => {
  // January -- EST, UTC-5. 16:00Z -> 11:00 local -- before the 12:00 boundary.
  assert.equal(
    isAnalyticsCollectionStale({
      now: new Date("2026-01-15T20:00:00Z"),
      lastAutoCollectedAt: new Date("2026-01-15T16:00:00Z"),
      timezone: "America/New_York",
      localTime: "12:00",
    }),
    true,
    "EST: 16:00Z is 11:00 local, before the noon boundary -> stale"
  );

  // July -- EDT, UTC-4. The SAME 16:00Z is now 12:00 local exactly -- at the boundary, not before.
  assert.equal(
    isAnalyticsCollectionStale({
      now: new Date("2026-07-15T20:00:00Z"),
      lastAutoCollectedAt: new Date("2026-07-15T16:00:00Z"),
      timezone: "America/New_York",
      localTime: "12:00",
    }),
    false,
    "EDT: the same 16:00Z is 12:00 local exactly, at the boundary -> fresh"
  );
});

test("isValidLocalTimeOfDay accepts HH:MM, rejects malformed input", () => {
  assert.equal(isValidLocalTimeOfDay("12:05"), true);
  assert.equal(isValidLocalTimeOfDay("00:00"), true);
  assert.equal(isValidLocalTimeOfDay("23:59"), true);
  assert.equal(isValidLocalTimeOfDay("24:00"), false);
  assert.equal(isValidLocalTimeOfDay("12:60"), false);
  assert.equal(isValidLocalTimeOfDay("12"), false);
  assert.equal(isValidLocalTimeOfDay("noon"), false);
  assert.equal(isValidLocalTimeOfDay(""), false);
});

test("computeDefaultAutoCollectionRange: ends yesterday, spans rangeDays, in UTC", () => {
  const { startDate, endDate } = computeDefaultAutoCollectionRange({
    now: new Date("2026-09-22T15:00:00Z"),
    timezone: "UTC",
    rangeDays: 7,
  });
  assert.equal(endDate, "2026-09-21");
  assert.equal(startDate, "2026-09-14");
});

test("computeDefaultAutoCollectionRange: uses the timezone's own local calendar date, not UTC's", () => {
  // 2026-09-22T02:00:00Z is still 2026-09-21 local in America/Los_Angeles (UTC-7 in September,
  // PDT) -- "yesterday" from that local date is 2026-09-20, not 2026-09-21 (which UTC would give).
  const { startDate, endDate } = computeDefaultAutoCollectionRange({
    now: new Date("2026-09-22T02:00:00Z"),
    timezone: "America/Los_Angeles",
    rangeDays: 7,
  });
  assert.equal(endDate, "2026-09-20");
  assert.equal(startDate, "2026-09-13");
});

test("computeDefaultAutoCollectionRange: rolls over a month/year boundary correctly", () => {
  const { startDate, endDate } = computeDefaultAutoCollectionRange({
    now: new Date("2027-01-03T12:00:00Z"),
    timezone: "UTC",
    rangeDays: 7,
  });
  assert.equal(endDate, "2027-01-02");
  assert.equal(startDate, "2026-12-26");
});

// Owner instruction, 2026-09-22: "Надо возращать сообщение что актуальная на сегодня информация
// и новая будет доступна через столько-то времени". Every expected value here is computed by
// hand from the zone's own documented UTC offset (matching this file's own established
// discipline, AGENTS.md §L), never derived by calling computeNextRefreshAt and copying its output.
test("computeNextRefreshAt: UTC -- next refresh is tomorrow's local date at the boundary time, as an absolute instant", () => {
  const result = computeNextRefreshAt({
    now: new Date("2026-09-22T13:00:00Z"),
    timezone: "UTC",
    localTime: "12:00",
  });
  assert.equal(result.toISOString(), "2026-09-23T12:00:00.000Z");
});

test("computeNextRefreshAt: respects real DST transitions for America/New_York, not a fixed offset", () => {
  // January -- EST, UTC-5. Tomorrow (Jan 16) at 12:00 EST = 17:00Z.
  assert.equal(
    computeNextRefreshAt({
      now: new Date("2026-01-15T20:00:00Z"),
      timezone: "America/New_York",
      localTime: "12:00",
    }).toISOString(),
    "2026-01-16T17:00:00.000Z"
  );

  // July -- EDT, UTC-4. Tomorrow (Jul 16) at 12:00 EDT = 16:00Z.
  assert.equal(
    computeNextRefreshAt({
      now: new Date("2026-07-15T20:00:00Z"),
      timezone: "America/New_York",
      localTime: "12:00",
    }).toISOString(),
    "2026-07-16T16:00:00.000Z"
  );
});

// The real edge case the iterative offset-correction exists for: `now` (March 7, still EST,
// UTC-5) and the TARGET day (March 8, the real 2026 US spring-forward date -- clocks jump from
// 02:00 EST to 03:00 EDT) sit on opposite sides of the transition. The boundary (12:00, well
// after the 2am jump) falls in EDT (UTC-4) on the target day even though `now` itself is still
// in EST -- a correction based on *today's* offset instead of the target day's own would compute
// 2026-03-08T17:00:00Z (off by exactly the 1h DST jump) instead of the correct 16:00Z.
test("computeNextRefreshAt: uses the TARGET day's own offset, not the offset of the day `now` falls on, across a spring-forward transition", () => {
  const result = computeNextRefreshAt({
    now: new Date("2026-03-07T20:00:00Z"), // March 7, still EST (UTC-5)
    timezone: "America/New_York",
    localTime: "12:00",
  });
  assert.equal(result.toISOString(), "2026-03-08T16:00:00.000Z");
});

test("isValidIanaTimezone accepts real zones, rejects garbage without throwing", () => {
  assert.equal(isValidIanaTimezone("UTC"), true);
  assert.equal(isValidIanaTimezone("America/New_York"), true);
  assert.equal(isValidIanaTimezone("Europe/Moscow"), true);
  assert.equal(isValidIanaTimezone("Not/A_Real_Zone"), false);
  assert.equal(isValidIanaTimezone(""), false);
});
