import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { buildChannelFormatOverviewView, pageFormatReadPolicy } from "./overview-view";
import type { ChannelFormatOverview } from "./content-format-overview";

// BL-282 AC15 (docs/roadmap/plans/ANALYTICS_BY_FORMAT_PLAN.md §5; PRD-REQ-0212 "separate charts"), by hand: the Overview's per-format
// charts get each format's own series, bucketed like the all-formats chart (Monday-Sunday weeks); unavailable figures give no series
// (an empty state, never zeros). 2026-11-30 is a Monday: the range 11-30 .. 12-13 is two calendar weeks.
const zero = { views: 0, estimatedMinutesWatched: 0, subscribersGained: 0, subscribersLost: 0 };
const day = (date: string, views: number) => ({ date, ...zero, views });
const RANGE = { startDate: "2026-11-30", endDate: "2026-12-13" };

function overview(): ChannelFormatOverview {
  return {
    status: "ok",
    reason: null,
    source: "local",
    previousStartDate: "2026-11-16",
    previousEndDate: "2026-11-29",
    collectedAt: "2026-12-14T06:00:00.000Z",
    coveredRanges: [{ startDate: "2026-11-01", endDate: "2026-12-13" }],
    current: {
      shorts: { daily: [day("2026-11-30", 100), day("2026-12-01", 50), day("2026-12-07", 7)], totals: { ...zero, views: 157 } },
      live: { daily: [], totals: zero },
      regular: { daily: [day("2026-12-02", 12)], totals: { ...zero, views: 12 } },
      unknown: { daily: [], totals: { ...zero, subscribersGained: 4 } },
    },
    previous: { shorts: { ...zero, views: 90 }, live: zero, regular: zero, unknown: zero },
    unknownFormatVideos: 3,
  };
}

test("BL-282 AC15: each format has its own series; week buckets sum each format separately", () => {
  const daily = buildChannelFormatOverviewView({ formats: overview(), granularity: "day", ...RANGE });
  assert.deepEqual(daily.formats!.shorts.points.map((p) => [p.date, p.views]), [["2026-11-30", 100], ["2026-12-01", 50], ["2026-12-07", 7]]);
  assert.equal(daily.formats!.shorts.totals.views, 157);
  assert.equal(daily.formats!.shorts.previousTotals!.views, 90);
  assert.equal(daily.unknownFormatVideos, 3);
  const weekly = buildChannelFormatOverviewView({ formats: overview(), granularity: "week", ...RANGE });
  assert.deepEqual(weekly.formats!.shorts.points.map((p) => [p.date, p.views]), [["2026-11-30", 150], ["2026-12-07", 7]]);
  assert.deepEqual(weekly.formats!.regular.points.map((p) => [p.date, p.views]), [["2026-11-30", 12], ["2026-12-07", 0]]);
  // A music channel's empty format: present with a zero series, so the chart shows its empty state (not an error).
  assert.deepEqual(weekly.formats!.live.points.map((p) => p.views), [0, 0]);
});

test("BL-282 AC15: per-format figures unavailable -> no series and the reason, never zeros", () => {
  const view = buildChannelFormatOverviewView({
    formats: { ...overview(), status: "unavailable", reason: "not_collected", source: null, current: null, previous: null },
    granularity: "day",
    ...RANGE,
  });
  assert.equal(view.formats, null);
  assert.equal(view.reason, "not_collected");
});

// BL-282 AC8 ("no extra live YouTube calls on page open", PRD-REQ-0212 notes): the overview route reads the per-format figures from
// stored days on page open; only the owner's explicit refresh may make the one live per-format read.
test("BL-282 AC8: page open reads stored per-format days only; the explicit refresh allows the one live read", () => {
  assert.deepEqual(pageFormatReadPolicy(false), { preferLocal: true, allowLive: false });
  assert.deepEqual(pageFormatReadPolicy(true), { preferLocal: false, allowLive: true });
});

// Review of stage 2 (finding 8): AC8 also needs the route to USE that policy -- the overview route's per-format read takes its live
// permission only from pageFormatReadPolicy(refresh), so a page open (no ?refresh=1) can never make the live per-format call. A source
// check, like the gateway inventories: the route file is the contract here.
test("BL-282 AC8: the overview route's per-format read takes its live permission only from pageFormatReadPolicy(refresh)", () => {
  const route = readFileSync(path.join(process.cwd(), "src/app/api/channels/[channelId]/analytics/overview/route.ts"), "utf8");
  const call = route.match(/\.getChannelFormatOverview\(\{([^}]*)\}\)/);
  assert.ok(call, "the route reads the per-format overview");
  assert.match(call![1], /\.\.\.pageFormatReadPolicy\(refresh\)/);
  assert.doesNotMatch(call![1], /allowLive|preferLocal/, "no own live permission next to the policy");
  assert.match(route, /const refresh = url\.searchParams\.get\("refresh"\) === "1";/);
});
