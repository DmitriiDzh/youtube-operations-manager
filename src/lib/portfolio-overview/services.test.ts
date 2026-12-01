import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { drizzle } from "drizzle-orm/libsql";
import { createLibsqlClient } from "@/lib/libsql-client";
import { initializeDatabaseSchema, insertProducerCallLogEntry, listProducerCallLogEntries, type AppDb } from "@/lib/db";
import type { PortfolioChannelSource } from "./contracts";
import { buildPortfolioRow, createPortfolioOverviewServices } from "./services";

// Expected values from docs/roadmap/plans/PRODUCER_ROLE_PLAN.md §3 (AC-PR-08: sums of stored rows, computed by hand below; a source
// with nothing stored is null, never zero) and FO-REQ-0012 §2.3 (views, watch time, subscribers, impressions, CTR, uploads,
// freshness side by side). AC-PR-09's log retention (90 days) on a real database at the end.

const RANGE = { startDate: "2026-10-01", endDate: "2026-10-07" };

const tropico: PortfolioChannelSource = {
  channelId: "UC_T",
  title: "Tropico Jazz",
  metrics: [
    { metricDate: "2026-10-01", metricName: "views", metricValue: 120 },
    { metricDate: "2026-10-02", metricName: "views", metricValue: 80 },
    { metricDate: "2026-10-01", metricName: "estimatedMinutesWatched", metricValue: 300 },
    { metricDate: "2026-10-02", metricName: "estimatedMinutesWatched", metricValue: 150.5 },
    { metricDate: "2026-10-02", metricName: "subscribersGained", metricValue: 3 },
    { metricDate: "2026-10-02", metricName: "subscribersLost", metricValue: 1 },
    // Outside the range: never counted.
    { metricDate: "2026-09-30", metricName: "views", metricValue: 1000 },
  ],
  reach: { state: "ready", impressions: 5400, ctr: 0.042, coveredThrough: "2026-10-05", daysWithData: 5 },
  videoPublishedAt: ["2026-09-30T23:59:59Z", "2026-10-01T00:00:00Z", "2026-10-07T23:00:00Z", "2026-10-08T00:00:01Z", "not a date"],
  lastVideoSyncAt: new Date("2026-10-08T09:00:00Z"),
  lastAnalyticsCollectedAt: new Date("2026-10-08T06:00:00Z"),
};

const japan: PortfolioChannelSource = {
  channelId: "UC_J",
  title: "Rural Japan Music",
  metrics: [],
  reach: { state: "waiting_for_first_report", impressions: 0, ctr: null, coveredThrough: null, daysWithData: 0 },
  videoPublishedAt: [],
  lastVideoSyncAt: null,
  lastAnalyticsCollectedAt: null,
};

test("AC-PR-08: a channel's row adds up its stored data for the range", () => {
  assert.deepEqual(buildPortfolioRow(tropico, RANGE), {
    channelId: "UC_T",
    title: "Tropico Jazz",
    // 120 + 80 views; 300 + 150.5 minutes; days with data: 10-01 and 10-02.
    analytics: { daysWithData: 2, views: 200, watchMinutes: 450.5, subscribersGained: 3, subscribersLost: 1 },
    reach: { state: "ready", daysWithData: 5, impressions: 5400, ctr: 0.042 },
    // 10-01 00:00 and 10-07 23:00 are inside; 09-30 23:59:59, 10-08 and the unreadable date are not.
    uploads: 2,
    freshness: { lastVideoSyncAt: "2026-10-08T09:00:00.000Z", lastAnalyticsCollectedAt: "2026-10-08T06:00:00.000Z", reachCoveredThrough: "2026-10-05" },
    // BL-282 (PRD-REQ-0212 adds per-format blocks): a source without per-format data has no per-format figures, never zeros.
    byFormat: null,
    formatCoverage: null,
    unknownFormatVideos: null,
  });
});

// Review round 1: the first version reported Reach "ready" with no day in the range as 0 impressions, and a never-synced channel as
// 0 uploads -- both against this criterion's own "null, never zero"; the expectations below follow the criterion.
test("AC-PR-08: nothing stored is null, never zero; Reach that is not ready shows no figures", () => {
  assert.deepEqual(buildPortfolioRow(japan, RANGE), {
    channelId: "UC_J",
    title: "Rural Japan Music",
    analytics: { daysWithData: 0, views: null, watchMinutes: null, subscribersGained: null, subscribersLost: null },
    reach: { state: "waiting_for_first_report", daysWithData: 0, impressions: null, ctr: null },
    // Never synced on this device: unknown, not zero.
    uploads: null,
    freshness: { lastVideoSyncAt: null, lastAnalyticsCollectedAt: null, reachCoveredThrough: null },
    // BL-282 (PRD-REQ-0212 adds per-format blocks): no per-format data given -> null, never zero.
    byFormat: null,
    formatCoverage: null,
    unknownFormatVideos: null,
  });
  assert.deepEqual(buildPortfolioRow({ ...japan, reach: null }, RANGE).reach, { state: "unavailable", daysWithData: 0, impressions: null, ctr: null });
  // Reach imported, but no imported day falls in the range (e.g. before the job started): no figure, not 0 impressions.
  const readyButEmpty = buildPortfolioRow({ ...japan, reach: { state: "ready", impressions: 0, ctr: null, coveredThrough: "2026-09-20", daysWithData: 0 } }, RANGE);
  assert.deepEqual(readyButEmpty.reach, { state: "ready", daysWithData: 0, impressions: null, ctr: null });
  // Synced, with no video published in the range: a real zero.
  assert.equal(buildPortfolioRow({ ...japan, lastVideoSyncAt: new Date("2026-10-08T00:00:00Z") }, RANGE).uploads, 0);
  // A metric absent on days that have others is null too (no subscribers rows at all): not zero.
  const viewsOnly = buildPortfolioRow({ ...japan, metrics: [{ metricDate: "2026-10-03", metricName: "views", metricValue: 7 }] }, RANGE);
  assert.deepEqual(viewsOnly.analytics, { daysWithData: 1, views: 7, watchMinutes: null, subscribersGained: null, subscribersLost: null });
});

// BL-282 AC12 (docs/roadmap/plans/ANALYTICS_BY_FORMAT_PLAN.md §5, PRD-REQ-0212 "per channel: shorts / live / regular, each with views,
// watch minutes, subs, impressions, CTR, uploads"). Figures written by hand from the fixture rows below.
const NOVEMBER = { startDate: "2026-11-01", endDate: "2026-11-30" };
const wweFormatRows = [
  { metricDate: "2026-11-02", contentTypeRaw: "shorts", metricName: "views", metricValue: 5000 },
  { metricDate: "2026-11-20", contentTypeRaw: "shorts", metricName: "views", metricValue: 3127 },
  { metricDate: "2026-11-02", contentTypeRaw: "shorts", metricName: "estimatedMinutesWatched", metricValue: 1679 },
  { metricDate: "2026-11-02", contentTypeRaw: "shorts", metricName: "subscribersGained", metricValue: 13 },
  { metricDate: "2026-11-03", contentTypeRaw: "videoOnDemand", metricName: "views", metricValue: 60 },
  { metricDate: "2026-11-03", contentTypeRaw: "videoOnDemand", metricName: "estimatedMinutesWatched", metricValue: 79 },
  // Channel-page subscribers: YouTube gives them no format (plan §2.1) -> unknown.
  { metricDate: "2026-11-05", contentTypeRaw: "creatorContentTypeUnspecified", metricName: "subscribersGained", metricValue: 4 },
  { metricDate: "2026-11-05", contentTypeRaw: "creatorContentTypeUnspecified", metricName: "subscribersLost", metricValue: 1 },
  // Outside the range: never counted.
  { metricDate: "2026-10-31", contentTypeRaw: "shorts", metricName: "views", metricValue: 999 },
];
const wwe: PortfolioChannelSource = {
  channelId: "UC_W",
  title: "WWE",
  metrics: [
    { metricDate: "2026-11-02", metricName: "views", metricValue: 5000 },
    { metricDate: "2026-11-03", metricName: "views", metricValue: 60 },
    { metricDate: "2026-11-20", metricName: "views", metricValue: 3127 },
    { metricDate: "2026-11-02", metricName: "estimatedMinutesWatched", metricValue: 1758 },
    { metricDate: "2026-11-02", metricName: "subscribersGained", metricValue: 17 },
    { metricDate: "2026-11-05", metricName: "subscribersLost", metricValue: 1 },
  ],
  reach: { state: "ready", impressions: 200, ctr: 0.07, coveredThrough: "2026-11-28", daysWithData: 28 },
  videoPublishedAt: ["2026-11-02T10:00:00Z", "2026-11-03T10:00:00Z", "2026-11-04T10:00:00Z", "2026-10-30T10:00:00Z"],
  lastVideoSyncAt: new Date("2026-12-01T09:00:00Z"),
  lastAnalyticsCollectedAt: new Date("2026-12-01T06:00:00Z"),
  formats: { rows: wweFormatRows, coveredRanges: [{ startDate: "2026-11-01", endDate: "2026-11-30" }] },
  reachByFormat: {
    shorts: { impressions: 150, ctr: 0.08, videos: 1 },
    live: { impressions: 0, ctr: null, videos: 0 },
    regular: { impressions: 30, ctr: 0.05, videos: 1 },
    unknown: { impressions: 20, ctr: 0.03, videos: 1 },
  },
  videoFormats: [
    { publishedAt: "2026-11-02T10:00:00Z", contentFormat: "shorts" },
    { publishedAt: "2026-11-03T10:00:00Z", contentFormat: "regular" },
    { publishedAt: "2026-11-04T10:00:00Z", contentFormat: null },
    { publishedAt: "2026-10-30T10:00:00Z", contentFormat: "shorts" },
  ],
  unknownFormatVideos: 1,
};

test("BL-282 AC12: per-format blocks with the five figures and uploads; shorts views equal the stored per-format days", () => {
  const row = buildPortfolioRow(wwe, NOVEMBER);
  assert.deepEqual(row.byFormat, {
    // 5000 + 3127 views (10-31 is outside), 1679 minutes, 13 subscribers; one Short uploaded in November (10-30 is outside).
    shorts: { views: 8127, watchMinutes: 1679, subscribersGained: 13, subscribersLost: 0, impressions: 150, ctr: 0.08, uploads: 1 },
    // Covered days without a row are real zeros (YouTube omits zero rows).
    live: { views: 0, watchMinutes: 0, subscribersGained: 0, subscribersLost: 0, impressions: 0, ctr: null, uploads: 0 },
    regular: { views: 60, watchMinutes: 79, subscribersGained: 0, subscribersLost: 0, impressions: 30, ctr: 0.05, uploads: 1 },
    unknown: { views: 0, watchMinutes: 0, subscribersGained: 4, subscribersLost: 1, impressions: 20, ctr: 0.03, uploads: 1 },
  });
  assert.deepEqual(row.formatCoverage, { daysInRange: 30, daysCovered: 30, coveredRanges: [{ startDate: "2026-11-01", endDate: "2026-11-30" }] });
  assert.equal(row.unknownFormatVideos, 1);
  // The all-formats totals stay as they were, labelled by their own fields.
  assert.equal(row.analytics.views, 8187);
  assert.equal(row.uploads, 3);
  // Mixed channel sums: views and subscribers of the four buckets add up to the all-formats totals; uploads add up exactly.
  const formats = Object.values(row.byFormat!);
  assert.equal(formats.reduce((total, figures) => total + figures.views!, 0), row.analytics.views);
  assert.equal(formats.reduce((total, figures) => total + figures.subscribersGained!, 0), row.analytics.subscribersGained);
  assert.equal(formats.reduce((total, figures) => total + figures.uploads!, 0), row.uploads);
  assert.equal(formats.reduce((total, figures) => total + figures.impressions!, 0), row.reach.impressions);
});

test("BL-282 AC6/AC12: a music channel with only regular videos -- regular has the data, shorts and live are zero, no error", () => {
  const music: PortfolioChannelSource = {
    ...tropico,
    formats: {
      rows: [
        { metricDate: "2026-10-01", contentTypeRaw: "videoOnDemand", metricName: "views", metricValue: 120 },
        { metricDate: "2026-10-02", contentTypeRaw: "videoOnDemand", metricName: "views", metricValue: 80 },
        { metricDate: "2026-10-01", contentTypeRaw: "videoOnDemand", metricName: "estimatedMinutesWatched", metricValue: 300 },
        { metricDate: "2026-10-02", contentTypeRaw: "videoOnDemand", metricName: "estimatedMinutesWatched", metricValue: 150.5 },
        { metricDate: "2026-10-02", contentTypeRaw: "videoOnDemand", metricName: "subscribersGained", metricValue: 2 },
        { metricDate: "2026-10-02", contentTypeRaw: "creatorContentTypeUnspecified", metricName: "subscribersGained", metricValue: 1 },
        { metricDate: "2026-10-02", contentTypeRaw: "creatorContentTypeUnspecified", metricName: "subscribersLost", metricValue: 1 },
      ],
      coveredRanges: [{ startDate: "2026-09-01", endDate: "2026-10-07" }],
    },
    reachByFormat: null,
    videoFormats: [{ publishedAt: "2026-10-01T00:00:00Z", contentFormat: "regular" }, { publishedAt: "2026-10-07T23:00:00Z", contentFormat: "regular" }],
    unknownFormatVideos: 0,
  };
  const row = buildPortfolioRow(music, RANGE);
  // Regular equals the old totals for views and minutes; regular + unknown equals the old subscriber totals (3 gained, 1 lost).
  assert.deepEqual(row.byFormat!.regular, { views: 200, watchMinutes: 450.5, subscribersGained: 2, subscribersLost: 0, impressions: null, ctr: null, uploads: 2 });
  assert.deepEqual(row.byFormat!.unknown, { views: 0, watchMinutes: 0, subscribersGained: 1, subscribersLost: 1, impressions: null, ctr: null, uploads: 0 });
  assert.deepEqual(row.byFormat!.shorts, { views: 0, watchMinutes: 0, subscribersGained: 0, subscribersLost: 0, impressions: null, ctr: null, uploads: 0 });
  assert.deepEqual(row.byFormat!.live, row.byFormat!.shorts);
  assert.equal(row.unknownFormatVideos, 0);
  // Coverage clipped to the range: 10-01..10-07.
  assert.deepEqual(row.formatCoverage, { daysInRange: 7, daysCovered: 7, coveredRanges: [{ startDate: "2026-10-01", endDate: "2026-10-07" }] });
});

test("BL-282 AC6 negative: no day of the range read per format -> null figures with the coverage, never zero; rows outside coverage ignored", () => {
  const notCovered = buildPortfolioRow(
    { ...wwe, formats: { rows: wweFormatRows, coveredRanges: [{ startDate: "2026-12-01", endDate: "2026-12-31" }] } },
    NOVEMBER
  );
  for (const figures of Object.values(notCovered.byFormat!)) {
    assert.equal(figures.views, null);
    assert.equal(figures.watchMinutes, null);
    assert.equal(figures.subscribersGained, null);
    assert.equal(figures.subscribersLost, null);
  }
  assert.deepEqual(notCovered.formatCoverage, { daysInRange: 30, daysCovered: 0, coveredRanges: [] });
  // Partly covered: only the covered days count (11-01..11-02 holds the 5000 Shorts views of 11-02; 11-20 is not covered).
  const partly = buildPortfolioRow({ ...wwe, formats: { rows: wweFormatRows, coveredRanges: [{ startDate: "2026-10-25", endDate: "2026-11-02" }] } }, NOVEMBER);
  assert.equal(partly.byFormat!.shorts.views, 5000);
  assert.equal(partly.formatCoverage!.daysCovered, 2);
  // Reach without a day in the range: no impressions per format either (as the all-formats `reach`).
  const noReach = buildPortfolioRow({ ...wwe, reach: { state: "ready", impressions: 0, ctr: null, coveredThrough: "2026-10-01", daysWithData: 0 } }, NOVEMBER);
  assert.equal(noReach.byFormat!.shorts.impressions, null);
  // Never synced: uploads per format are unknown, not zero.
  assert.equal(buildPortfolioRow({ ...wwe, lastVideoSyncAt: null }, NOVEMBER).byFormat!.shorts.uploads, null);
});

test("AC-PR-08: the overview has one row per connected channel, in the listed order", async () => {
  const loaded: string[] = [];
  const services = createPortfolioOverviewServices({
    listChannels: async () => [
      { channelId: "UC_J", title: "Rural Japan Music" },
      { channelId: "UC_T", title: "Tropico Jazz" },
    ],
    loadChannel: async (channel, range) => {
      loaded.push(`${channel.channelId}:${range.startDate}..${range.endDate}`);
      return channel.channelId === "UC_T" ? tropico : japan;
    },
  });
  const overview = await services.getOverview(RANGE);
  assert.equal(overview.source, "local");
  assert.deepEqual(overview.channels.map((row) => row.channelId), ["UC_J", "UC_T"]);
  assert.deepEqual(loaded.sort(), ["UC_J:2026-10-01..2026-10-07", "UC_T:2026-10-01..2026-10-07"]);
});

test("AC-PR-09 (real database, v72): the Producer call log keeps 90 days, newest first", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "producer-call-log-"));
  const client = createLibsqlClient({ url: `file:${path.join(dir, "test.db")}` });
  try {
    await initializeDatabaseSchema(client);
    const database = drizzle(client) as unknown as AppDb;
    const day = 24 * 60 * 60_000;
    const now = new Date("2026-10-09T12:00:00Z");
    await insertProducerCallLogEntry({ at: new Date(now.getTime() - 91 * day), tool: "old", channelId: "UC_T", outcome: "ok", errorCode: null }, database);
    await insertProducerCallLogEntry({ at: new Date(now.getTime() - 89 * day), tool: "kept", channelId: null, outcome: "error", errorCode: "CHANNEL_NOT_ACTIVE" }, database);
    await insertProducerCallLogEntry({ at: now, tool: "agent_query_channel_reach", channelId: "UC_J", outcome: "ok", errorCode: null }, database);
    // Read at the test's own `now`: the read drops rows past the retention by its clock (the real one by default), so with the
    // fixed dates above the 89-day row fell out once the real date passed 2026-10-10 12:00 UTC.
    const entries = await listProducerCallLogEntries(10, database, now);
    assert.deepEqual(
      entries.map((entry) => [entry.tool, entry.channelId, entry.outcome, entry.errorCode]),
      [
        ["agent_query_channel_reach", "UC_J", "ok", null],
        ["kept", null, "error", "CHANNEL_NOT_ACTIVE"],
      ]
    );
  } finally {
    client.close();
    await rm(dir, { recursive: true, force: true });
  }
});
