// BL-282 acceptance criteria 3, 7 and 9 (docs/roadmap/plans/ANALYTICS_BY_FORMAT_PLAN.md §5), with a fake Analytics query and an
// in-memory store. Expected counts are written by hand from the plan.
import assert from "node:assert/strict";
import test from "node:test";
import { collectContentFormats, splitIntoPieces, uncoveredRanges, type ContentFormatStore } from "./content-format-collection";

type Call = { dimensions: string; startDate: string; endDate: string; filters?: string };

function memoryStore(init: { earliest: string | null; videos?: Array<{ videoId: string; publishedAt?: string; privacyStatus?: string }>; broadcasts?: string[] }) {
  const coverage: Array<{ startDate: string; endDate: string }> = [];
  const channelRows: Array<{ metricDate: string; contentTypeRaw: string; metricName: string; metricValue: number }> = [];
  const labels = new Map<string, { format: string | null; source: string | null; checkedAt: Date | null; attempts: number }>();
  for (const v of init.videos ?? []) labels.set(v.videoId, { format: null, source: null, checkedAt: null, attempts: 0 });
  const store: ContentFormatStore = {
    async saveChannelFormatMetrics(input) {
      coverage.push({ startDate: input.startDate, endDate: input.endDate });
      channelRows.push(...input.rows);
    },
    async listCoverage() {
      return coverage;
    },
    async getEarliestChannelMetricDate() {
      return init.earliest;
    },
    async listVideoStates() {
      return (init.videos ?? []).map((v) => {
        const l = labels.get(v.videoId)!;
        return {
          videoId: v.videoId,
          privacyStatus: v.privacyStatus ?? "public",
          publishedAt: v.publishedAt ?? "2026-11-01T12:00:00Z",
          liveBroadcastContent: "none",
          removed: false,
          contentFormat: l.format as never,
          contentFormatSource: l.source,
          checkedAt: l.checkedAt,
          attempts: l.attempts,
        };
      });
    },
    async listAppBroadcastIds() {
      return init.broadcasts ?? [];
    },
    async saveVideoLabel(input) {
      const l = labels.get(input.videoId)!;
      labels.set(input.videoId, { format: input.format, source: input.source, checkedAt: input.at, attempts: l.attempts + 1 });
    },
  };
  return { store, coverage, channelRows, labels };
}

const credentials = { accessToken: "x" } as never;
const logger = { error: () => {} };

function run(
  mem: ReturnType<typeof memoryStore>,
  calls: Call[],
  answer: (call: Call) => Array<{ dimensionValues: string[]; metrics: Record<string, number> }>,
  now = new Date("2026-12-02T12:00:00Z"),
) {
  return collectContentFormats(
    {
      store: mem.store,
      clock: { now: () => now },
      logger,
      queryChannelBreakdownReport: async (args) => {
        const call = { dimensions: args.dimensions, startDate: args.startDate, endDate: args.endDate, filters: args.filters };
        calls.push(call);
        return answer(call);
      },
    },
    { credentials, channelId: "UC1", startDate: "2026-11-04", endDate: "2026-12-01" },
  );
}

test("range helpers: gaps outside the covered ranges; pieces of at most 365 days", () => {
  assert.deepEqual(uncoveredRanges({ startDate: "2026-01-01", endDate: "2026-01-31" }, [{ startDate: "2026-01-10", endDate: "2026-01-20" }]), [
    { startDate: "2026-01-01", endDate: "2026-01-09" },
    { startDate: "2026-01-21", endDate: "2026-01-31" },
  ]);
  assert.deepEqual(uncoveredRanges({ startDate: "2026-01-01", endDate: "2026-01-31" }, [{ startDate: "2025-12-01", endDate: "2026-02-01" }]), []);
  assert.equal(splitIntoPieces({ startDate: "2024-01-01", endDate: "2026-06-30" }).length, 3);
  assert.deepEqual(splitIntoPieces({ startDate: "2026-01-01", endDate: "2026-01-01" }), [{ startDate: "2026-01-01", endDate: "2026-01-01" }]);
});

// AC7 as amended by the review of stage 1 (coordinator decision 2026-12-01: cap the backfill pieces per run at 2, newest first, so the
// format step stays short): the 1-year pieces of the old stored days are read over consecutive runs, then only the window.
test("AC7: stored channel days without per-format days get the ranged backfill in 1-year pieces, at most 2 per run, newest first; then only the window", async () => {
  // Earliest stored channel day 2024-06-01; the window starts 2026-11-04: 2024-06-01..2026-11-03 is 886 days -> 3 pieces:
  // 2024-06-01..2025-05-31, 2025-06-01..2026-05-31, 2026-06-01..2026-11-03.
  const mem = memoryStore({ earliest: "2024-06-01" });
  const first: Call[] = [];
  await run(mem, first, () => [{ dimensionValues: ["2026-11-05", "shorts"], metrics: { views: 10 } }]);
  const channelCalls = first.filter((c) => c.dimensions === "day,creatorContentType");
  assert.deepEqual(channelCalls[0], { dimensions: "day,creatorContentType", startDate: "2026-11-04", endDate: "2026-12-01", filters: undefined });
  assert.deepEqual(channelCalls.slice(1).map((c) => [c.startDate, c.endDate]), [["2026-06-01", "2026-11-03"], ["2025-06-01", "2026-05-31"]]);

  const second: Call[] = [];
  await run(mem, second, () => []);
  assert.deepEqual(second.map((c) => [c.startDate, c.endDate]), [["2026-11-04", "2026-12-01"], ["2024-06-01", "2025-05-31"]]);

  const third: Call[] = [];
  await run(mem, third, () => []);
  assert.deepEqual(third.map((c) => [c.startDate, c.endDate]), [["2026-11-04", "2026-12-01"]]);
});

test("AC7: 250 unlabelled videos -> 100, 100, 50 labelling requests over three runs, then none", async () => {
  const videos = Array.from({ length: 250 }, (_, i) => ({ videoId: `v${i}` }));
  const mem = memoryStore({ earliest: null, videos });
  const perRun: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const calls: Call[] = [];
    await run(mem, calls, (call) => (call.filters ? [{ dimensionValues: ["videoOnDemand"], metrics: { views: 3 } }] : []));
    perRun.push(calls.filter((c) => c.filters).length);
  }
  assert.deepEqual(perRun, [100, 100, 50, 0]);
  assert.ok([...mem.labels.values()].every((l) => l.format === "regular"));
});

test("labelling request: creatorContentType for one video, from one day before its publish date to the window end", async () => {
  const mem = memoryStore({ earliest: null, videos: [{ videoId: "s1", publishedAt: "2026-11-20T08:00:00Z" }] });
  const calls: Call[] = [];
  await run(mem, calls, (call) => (call.filters ? [{ dimensionValues: ["shorts"], metrics: { views: 433 } }] : []));
  assert.deepEqual(calls.find((c) => c.filters), { dimensions: "creatorContentType", startDate: "2026-11-19", endDate: "2026-12-01", filters: "video==s1" });
  assert.equal(mem.labels.get("s1")!.format, "shorts");
});

test("AC3: an app-run broadcast is live / app_broadcast without a request; a private video is not asked", async () => {
  const mem = memoryStore({ earliest: null, videos: [{ videoId: "b1" }, { videoId: "p1", privacyStatus: "private" }], broadcasts: ["b1", "not-synced"] });
  const calls: Call[] = [];
  const result = await run(mem, calls, () => []);
  assert.equal(calls.filter((c) => c.filters).length, 0);
  assert.deepEqual({ format: mem.labels.get("b1")!.format, source: mem.labels.get("b1")!.source }, { format: "live", source: "app_broadcast" });
  assert.equal(mem.labels.get("p1")!.checkedAt, null);
  assert.equal(result.labelsFromBroadcasts, 1);
});

test("AC2: a video with no rows stays unknown, is stamped and asked again only after a day", async () => {
  const mem = memoryStore({ earliest: null, videos: [{ videoId: "v1" }] });
  await run(mem, [], () => []);
  assert.equal(mem.labels.get("v1")!.format, null);
  assert.equal(mem.labels.get("v1")!.attempts, 1);
  const sameDay: Call[] = [];
  await run(mem, sameDay, () => [], new Date("2026-12-02T20:00:00Z"));
  assert.equal(sameDay.filter((c) => c.filters).length, 0);
  const nextDay: Call[] = [];
  await run(mem, nextDay, () => [], new Date("2026-12-03T13:00:00Z"));
  assert.equal(nextDay.filter((c) => c.filters).length, 1);
});

test("AC9: the per-format and labelling requests fail -> nothing thrown, labels stay null, no coverage recorded, labelling stops after 3 failures", async () => {
  const mem = memoryStore({ earliest: "2026-01-01", videos: Array.from({ length: 10 }, (_, i) => ({ videoId: `v${i}` })) });
  const calls: Call[] = [];
  const result = await collectContentFormats(
    {
      store: mem.store,
      clock: { now: () => new Date("2026-12-02T12:00:00Z") },
      logger,
      queryChannelBreakdownReport: async (args) => {
        calls.push({ dimensions: args.dimensions, startDate: args.startDate, endDate: args.endDate, filters: args.filters });
        throw new Error("The query is not supported.");
      },
    },
    { credentials, channelId: "UC1", startDate: "2026-11-04", endDate: "2026-12-01" },
  );
  assert.equal(mem.coverage.length, 0);
  assert.equal(result.channelRequests, 1); // no backfill after a failed window read
  assert.equal(result.labelRequestsFailed, 3);
  assert.ok([...mem.labels.values()].every((l) => l.format === null));
});

// Review of stage 1 (should-fix 2, AC9): a hung request gives up after the per-request timeout -- the step finishes, nothing is stored
// for it, labelling goes on to the next video.
test("AC9: a hung per-format or labelling request times out; the step finishes and stores nothing for it", async () => {
  const mem = memoryStore({ earliest: null, videos: [{ videoId: "v1" }, { videoId: "v2" }] });
  const started = Date.now();
  const result = await collectContentFormats(
    {
      store: mem.store,
      clock: { now: () => new Date("2026-12-02T12:00:00Z") },
      logger,
      requestTimeoutMs: 20,
      queryChannelBreakdownReport: async (args) =>
        args.filters === "video==v2" ? [{ dimensionValues: ["shorts"], metrics: { views: 5 } }] : new Promise<never>(() => {}),
    },
    { credentials, channelId: "UC1", startDate: "2026-11-04", endDate: "2026-12-01" },
  );
  assert.ok(Date.now() - started < 5_000);
  assert.equal(result.channelRequestsFailed, 1);
  assert.equal(mem.coverage.length, 0);
  assert.equal(result.labelRequestsFailed, 1);
  assert.equal(mem.labels.get("v1")!.format, null);
  assert.equal(mem.labels.get("v2")!.format, "shorts");
});
