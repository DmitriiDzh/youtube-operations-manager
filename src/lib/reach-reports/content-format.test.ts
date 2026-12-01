import assert from "node:assert/strict";
import test from "node:test";
import { DomainError } from "./contracts";
import { createReachReportsServices, type ReachReportsDependencies } from "./services";

// BL-282 acceptance criterion 10 (docs/roadmap/plans/ANALYTICS_BY_FORMAT_PLAN.md §5), values by hand: Reach rows for X (shorts, 100
// impressions, CTR 10%), Y (format unknown, 50, 4%) and Z (not in this copy, 50, 2%) split into shorts = 100 at 10% and unknown = 100 at
// 3% (impressions-weighted: (50*4 + 50*2) / 100); the buckets add up to the 200 total; 2 unknown-format videos. The same rule for the
// Reporting traffic sources, where the channel-level remainder (no video) is `unknown` but never counted as a video. A filter keeps
// only that format's rows; without stored labels a filter is an error, never an unfiltered answer.

const LABELS = new Map<string, "shorts" | "live" | "regular" | null>([
  ["X", "shorts"],
  ["Y", null],
  ["R", "regular"],
]);
const IN = { credentialRef: { userId: "u1" }, channelId: "UC_X", startDate: "2026-10-10", endDate: "2026-10-11" };

type TrafficRow = { date: string; videoId: string; trafficSourceType: number; views: number; engagedViews: number; watchTimeMinutes: number };

function setup(opts: { labels?: boolean | "throws" | Map<string, "shorts" | "live" | "regular" | null>; trafficRows?: TrafficRow[] } = {}) {
  const deps = {
    authResolver: { resolve: async () => ({ credentialRef: { userId: "u1" }, accessToken: "t", scopeSet: new Set<string>() }) },
    reportingApi: {} as ReachReportsDependencies["reportingApi"],
    store: {
      async getJob() {
        return { jobId: "j", jobCreatedAt: "2026-10-01T00:00:00Z", lastCheckedAt: null };
      },
      async countImportedFiles() {
        return 1;
      },
      async getCoverage() {
        return { firstDate: "2026-10-01", lastDate: "2026-10-11", importedFiles: 1 };
      },
      async listDaily() {
        return [
          { date: "2026-10-10", videoId: "X", impressions: 100, ctr: 0.1 },
          { date: "2026-10-10", videoId: "Y", impressions: 50, ctr: 0.04 },
          { date: "2026-10-11", videoId: "Z", impressions: 50, ctr: 0.02 },
        ];
      },
    } as unknown as ReachReportsDependencies["store"],
    trafficSourceStore: {
      async listDaily() {
        if (opts.trafficRows) return opts.trafficRows;
        return [
          { date: "2026-10-10", videoId: "X", trafficSourceType: 5, views: 10, engagedViews: 10, watchTimeMinutes: 1 },
          { date: "2026-10-10", videoId: "R", trafficSourceType: 5, views: 7, engagedViews: 7, watchTimeMinutes: 4 },
          { date: "2026-10-10", videoId: "Y", trafficSourceType: 7, views: 3, engagedViews: 3, watchTimeMinutes: 2 },
          { date: "2026-10-10", videoId: "", trafficSourceType: 0, views: 2, engagedViews: 2, watchTimeMinutes: 0.5 },
        ];
      },
      async getCoverage() {
        return { firstDate: "2026-10-01", lastDate: "2026-10-11" };
      },
      async listFiles() {
        return [];
      },
    },
    ...(opts.labels === false
      ? {}
      : {
          contentFormatStore: {
            listVideoContentFormats: async () => {
              if (opts.labels === "throws") throw new Error("SQLITE_BUSY: database is locked");
              return opts.labels instanceof Map ? opts.labels : LABELS;
            },
          },
        }),
    channelAccess: {
      async assertActiveChannel({ channelId }: { channelId: string }) {
        if (channelId !== "UC_X") throw new DomainError({ code: "CHANNEL_NOT_ACTIVE", message: "not active" });
      },
    } as unknown as ReachReportsDependencies["channelAccess"],
    requiredScope: "scope",
    clock: { now: () => new Date("2026-10-13T12:00:00Z") },
  } satisfies ReachReportsDependencies;
  return createReachReportsServices(deps);
}

const close = (actual: number | null | undefined, expected: number) => assert.ok(actual !== null && actual !== undefined && Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`);

test("AC10 Reach: split by the video's stored format, impressions-weighted CTR, buckets add up to the total, 2 unknown-format videos", async () => {
  const result = await setup().getChannelReach(IN);
  assert.equal(result.totals.impressions, 200);
  assert.equal(result.byFormat?.shorts.impressions, 100);
  close(result.byFormat?.shorts.ctr, 0.1);
  assert.equal(result.byFormat?.unknown.impressions, 100);
  close(result.byFormat?.unknown.ctr, 0.03);
  assert.deepEqual(result.byFormat?.regular, { impressions: 0, ctr: null, videos: 0 });
  const sum = (["shorts", "live", "regular", "unknown"] as const).reduce((total, bucket) => total + result.byFormat![bucket].impressions, 0);
  assert.equal(sum, result.totals.impressions);
  assert.equal(result.unknownFormatVideos, 2);
});

test("AC10 Reach: contentFormat keeps only that format's rows (unknown = Y and Z)", async () => {
  const shorts = await setup().getChannelReach({ ...IN, contentFormat: "shorts" });
  assert.equal(shorts.contentFormat, "shorts");
  assert.equal(shorts.totals.impressions, 100);
  assert.deepEqual(shorts.videos.map((v) => v.videoId), ["X"]);
  assert.equal(shorts.byFormat, undefined);
  const unknown = await setup().getChannelReach({ ...IN, contentFormat: "unknown" });
  assert.equal(unknown.totals.impressions, 100);
  close(unknown.totals.ctr, 0.03);
  assert.equal(unknown.unknownFormatVideos, 2);
});

test("AC10 traffic sources: per format sums and codes; the remainder is unknown but not a video; a filter keeps one format", async () => {
  const result = await setup().getReportingTrafficSources(IN);
  assert.equal(result.byFormat?.shorts.views, 10);
  assert.equal(result.byFormat?.regular.views, 7);
  assert.equal(result.byFormat?.unknown.views, 5);
  assert.equal(result.byFormat?.live.views, null);
  assert.deepEqual(result.byFormat?.unknown.totals.map((t) => [t.trafficSourceType, t.views]), [[7, 3], [0, 2]]);
  assert.equal(result.unknownFormatVideos, 1);
  const total = result.totals.reduce((sum, t) => sum + (t.views ?? 0), 0);
  assert.equal(total, 22);
  assert.equal((result.byFormat?.shorts.views ?? 0) + (result.byFormat?.regular.views ?? 0) + (result.byFormat?.unknown.views ?? 0), total);

  const regular = await setup().getReportingTrafficSources({ ...IN, contentFormat: "regular" });
  assert.deepEqual(regular.totals.map((t) => [t.trafficSourceType, t.views]), [[5, 7]]);
  assert.equal(regular.contentFormat, "regular");
});

test("without stored labels: no byFormat, the answer is unchanged; a contentFormat filter is an error, never unfiltered rows", async () => {
  const result = await setup({ labels: false }).getChannelReach(IN);
  assert.equal(result.byFormat, undefined);
  assert.equal(result.totals.impressions, 200);
  await assert.rejects(() => setup({ labels: false }).getChannelReach({ ...IN, contentFormat: "shorts" }), (error: unknown) => (error as { code?: string }).code === "content_format_unavailable");
});

test("contentFormat 'video' is not a value -> validation error", async () => {
  await assert.rejects(() => setup().getChannelReach({ ...IN, contentFormat: "video" }), (error: unknown) => (error as { code?: string }).code === "validation_failed");
});

// Review of stage 1 (should-fix 1): unknowns are counted over the rows BEFORE the format filter, so a filtered answer says how much it
// may be missing. Right after release nothing is labelled: a Shorts answer is empty and must say 3 videos (X, Y, Z) have no format.
test("review: right after release (nothing labelled) a contentFormat answer reports the unknown videos it may be missing", async () => {
  const nothingLabelled = new Map<string, "shorts" | "live" | "regular" | null>([["X", null], ["Y", null], ["R", null]]);
  const reach = await setup({ labels: nothingLabelled }).getChannelReach({ ...IN, contentFormat: "shorts" });
  assert.equal(reach.totals.impressions, 0);
  assert.equal(reach.unknownFormatVideos, 3);
  // With labels: the Shorts answer still names the 2 unknown videos (Y, Z) of the range.
  assert.equal((await setup().getChannelReach({ ...IN, contentFormat: "shorts" })).unknownFormatVideos, 2);
  // Traffic: X, R, Y are real videos (the "" remainder is not one): 3 unknown before the filter.
  const traffic = await setup({ labels: nothingLabelled }).getReportingTrafficSources({ ...IN, contentFormat: "shorts" });
  assert.ok(traffic.unknownFormatVideos! > 0);
  assert.equal(traffic.unknownFormatVideos, 3);
});

// Review of stage 1 (minor 6): under a filter a failed label read is content_format_unavailable, never the raw store error; without a
// filter the answer stands without byFormat.
test("review: a failed label read under a filter -> content_format_unavailable; without a filter -> the answer without byFormat", async () => {
  for (const read of [
    () => setup({ labels: "throws" }).getChannelReach({ ...IN, contentFormat: "regular" }),
    () => setup({ labels: "throws" }).getReportingTrafficSources({ ...IN, contentFormat: "regular" }),
  ]) {
    await assert.rejects(read, (error: unknown) => (error as { code?: string }).code === "content_format_unavailable");
  }
  const result = await setup({ labels: "throws" }).getChannelReach(IN);
  assert.equal(result.byFormat, undefined);
  assert.equal(result.totals.impressions, 200);
});

// Review of stage 2 (should-fix 1): the per-format split runs on every Content-tab open over a year of rows (about 600k on WWE), so it
// must stay linear. 300k rows of one Shorts video under one traffic source: the bucket holds exactly 300k views, and the split answers
// well inside a page load (a per-row copy of the group made this take minutes).
test("review: the traffic split by format stays linear -- 300k rows of one source sum exactly and answer within a few seconds", async () => {
  const rows: TrafficRow[] = Array.from({ length: 300_000 }, (_, i) => ({
    date: "2026-10-10",
    videoId: "X",
    trafficSourceType: 24,
    views: 1,
    engagedViews: 1,
    watchTimeMinutes: i % 2,
  }));
  const started = Date.now();
  const result = await setup({ trafficRows: rows }).getReportingTrafficSources(IN);
  const elapsed = Date.now() - started;
  assert.equal(result.byFormat!.shorts.views, 300_000);
  assert.equal(result.byFormat!.shorts.totals.length, 1);
  assert.equal(result.byFormat!.shorts.totals[0].views, 300_000);
  assert.equal(result.byFormat!.regular.views, null);
  assert.ok(elapsed < 5_000, `took ${elapsed} ms`);
});
