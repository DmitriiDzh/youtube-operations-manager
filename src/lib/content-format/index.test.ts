// BL-282 acceptance criteria 1-3 and 10 (docs/roadmap/plans/ANALYTICS_BY_FORMAT_PLAN.md §5). Expected values are written by hand from
// the plan and PRD-REQ-0212, not from the implementation.
import assert from "node:assert/strict";
import test from "node:test";
import {
  contentFormatFromRaw,
  labelVideoContentFormat,
  matchesContentFormat,
  selectVideosToLabel,
  splitReachByFormat,
  sumChannelRowsByFormat,
  type LabelCandidate,
  countUnlabelledVideos,
  groupByContentFormat,
} from ".";

test("AC1: raw creatorContentType maps case-insensitively; only the on-demand value is regular", () => {
  assert.equal(contentFormatFromRaw("SHORTS"), "shorts");
  assert.equal(contentFormatFromRaw("shorts"), "shorts");
  assert.equal(contentFormatFromRaw("LIVE_STREAM"), "live");
  assert.equal(contentFormatFromRaw("liveStream"), "live");
  assert.equal(contentFormatFromRaw("VIDEO_ON_DEMAND"), "regular");
  assert.equal(contentFormatFromRaw("videoOnDemand"), "regular");
  for (const raw of ["STORY", "story", "UNSPECIFIED", "creatorContentTypeUnspecified", "", "somethingNew", null, undefined]) {
    assert.equal(contentFormatFromRaw(raw), null, String(raw));
  }
});

test("AC2: a video's label from its rows", () => {
  assert.deepEqual(labelVideoContentFormat({ rows: [{ raw: "VIDEO_ON_DEMAND", views: 500 }] }), { format: "regular", raw: "VIDEO_ON_DEMAND", source: "analytics" });
  assert.equal(labelVideoContentFormat({ rows: [{ raw: "SHORTS", views: 1000 }] }).format, "shorts");
  assert.equal(labelVideoContentFormat({ rows: [{ raw: "LIVE_STREAM", views: 30 }, { raw: "VIDEO_ON_DEMAND", views: 400 }] }).format, "live");
  assert.equal(labelVideoContentFormat({ rows: [{ raw: "SHORTS", views: 900 }, { raw: "VIDEO_ON_DEMAND", views: 100 }] }).format, "shorts");
  assert.deepEqual(labelVideoContentFormat({ rows: [{ raw: "UNSPECIFIED", views: 10 }] }), { format: null, raw: "UNSPECIFIED", source: null });
  assert.deepEqual(labelVideoContentFormat({ rows: [{ raw: "creatorContentTypeUnspecified", views: 10 }] }), {
    format: null,
    raw: "creatorContentTypeUnspecified",
    source: null,
  });
  assert.deepEqual(labelVideoContentFormat({ rows: [] }), { format: null, raw: null, source: null });
});

test("AC3: an app-run broadcast is live / app_broadcast, even when Analytics says on-demand or has no rows", () => {
  assert.deepEqual(labelVideoContentFormat({ rows: [], appBroadcast: true }), { format: "live", raw: null, source: "app_broadcast" });
  assert.equal(labelVideoContentFormat({ rows: [{ raw: "VIDEO_ON_DEMAND", views: 50 }], appBroadcast: true }).format, "live");
  assert.equal(labelVideoContentFormat({ rows: [{ raw: "VIDEO_ON_DEMAND", views: 50 }], appBroadcast: true }).source, "app_broadcast");
});

const NOW = new Date("2026-12-10T12:00:00Z");
const DAY = 86_400_000;
function candidate(over: Partial<LabelCandidate> & { videoId: string }): LabelCandidate {
  return {
    privacyStatus: "public",
    publishedAt: "2026-11-01T12:00:00Z",
    liveBroadcastContent: "none",
    removed: false,
    contentFormat: null,
    checkedAt: null,
    attempts: 0,
    ...over,
  };
}

test("AC2/AC3: a labelled video is never asked again; private, scheduled, upcoming and removed videos are not asked", () => {
  const picked = selectVideosToLabel({
    now: NOW,
    videos: [
      candidate({ videoId: "labelled", contentFormat: "shorts", checkedAt: new Date(NOW.getTime() - 30 * DAY), attempts: 1 }),
      candidate({ videoId: "private", privacyStatus: "private" }),
      candidate({ videoId: "upcoming", liveBroadcastContent: "upcoming" }),
      candidate({ videoId: "removed", removed: true }),
      candidate({ videoId: "fresh" }),
    ],
  });
  assert.deepEqual(picked, ["fresh"]);
});

test("AC3: an empty answer is asked again after 1, 3, 7 days, then weekly; never ahead of a never-asked video", () => {
  const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
  const picked = selectVideosToLabel({
    now: NOW,
    videos: [
      candidate({ videoId: "once-12h", checkedAt: ago(0.5), attempts: 1 }),
      candidate({ videoId: "once-1d", checkedAt: ago(1), attempts: 1 }),
      candidate({ videoId: "twice-2d", checkedAt: ago(2), attempts: 2 }),
      candidate({ videoId: "twice-3d", checkedAt: ago(3), attempts: 2 }),
      candidate({ videoId: "thrice-6d", checkedAt: ago(6), attempts: 3 }),
      candidate({ videoId: "thrice-7d", checkedAt: ago(7), attempts: 3 }),
      candidate({ videoId: "many-6d", checkedAt: ago(6), attempts: 6 }),
      candidate({ videoId: "many-8d", checkedAt: ago(8), attempts: 6 }),
      candidate({ videoId: "new-old", publishedAt: "2026-10-01T00:00:00Z" }),
      candidate({ videoId: "new-newest", publishedAt: "2026-12-01T00:00:00Z" }),
    ],
  });
  // Never-asked first, newest first; then due retries, longest-waiting first.
  assert.deepEqual(picked, ["new-newest", "new-old", "many-8d", "thrice-7d", "twice-3d", "once-1d"]);
});

test("AC7: 250 unlabelled videos are asked 100, 100, 50 over three runs, then none", () => {
  const videos = Array.from({ length: 250 }, (_, i) => candidate({ videoId: `v${String(i).padStart(3, "0")}` }));
  const labelled = new Set<string>();
  const counts: number[] = [];
  for (let run = 0; run < 4; run += 1) {
    const picked = selectVideosToLabel({
      now: NOW,
      videos: videos.map((v) => (labelled.has(v.videoId) ? { ...v, contentFormat: "regular" as const, checkedAt: NOW, attempts: 1 } : v)),
    });
    counts.push(picked.length);
    picked.forEach((id) => labelled.add(id));
  }
  assert.deepEqual(counts, [100, 100, 50, 0]);
});

test("filter matching: unknown matches only null labels", () => {
  assert.equal(matchesContentFormat(null, "unknown"), true);
  assert.equal(matchesContentFormat(null, "regular"), false);
  assert.equal(matchesContentFormat("shorts", "shorts"), true);
  assert.equal(matchesContentFormat("shorts", "unknown"), false);
});

test("AC4: channel rows sum per bucket; every bucket present; the four add up to the total", () => {
  const rows = [
    { contentTypeRaw: "shorts", metricName: "views", metricValue: 600 },
    { contentTypeRaw: "shorts", metricName: "views", metricValue: 400 },
    { contentTypeRaw: "videoOnDemand", metricName: "views", metricValue: 400 },
    { contentTypeRaw: "UNSPECIFIED", metricName: "views", metricValue: 5 },
  ];
  const byFormat = sumChannelRowsByFormat(rows, ["views"]);
  assert.deepEqual(byFormat, { shorts: { views: 1000 }, live: { views: 0 }, regular: { views: 400 }, unknown: { views: 5 } });
  assert.equal(byFormat.shorts.views + byFormat.live.views + byFormat.regular.views + byFormat.unknown.views, 1405);
});

test("AC10: reach split by label, impressions-weighted CTR, unknown counts videos missing from videos too", () => {
  const labels = new Map<string, "shorts" | "live" | "regular" | null>([
    ["X", "shorts"],
    ["Y", null],
  ]);
  const { byFormat, unknownFormatVideos } = splitReachByFormat(
    [
      { videoId: "X", impressions: 100, ctr: 0.1 },
      { videoId: "Y", impressions: 50, ctr: 0.04 },
      { videoId: "Z", impressions: 50, ctr: 0.02 },
    ],
    labels,
  );
  assert.equal(byFormat.shorts.impressions, 100);
  assert.ok(Math.abs((byFormat.shorts.ctr ?? 0) - 0.1) < 1e-12);
  assert.equal(byFormat.unknown.impressions, 100);
  assert.ok(Math.abs((byFormat.unknown.ctr ?? 0) - 0.03) < 1e-12);
  assert.equal(byFormat.regular.impressions + byFormat.live.impressions + byFormat.shorts.impressions + byFormat.unknown.impressions, 200);
  assert.equal(byFormat.regular.ctr, null);
  assert.equal(unknownFormatVideos, 2);
});

// Review of stage 1 (minor 5): the channel-level unknown count holds only videos that can be labelled (public / unlisted, not upcoming,
// not removed): private and scheduled videos are not asked until public (criterion 3), so they are not "missing" a format.
test("countUnlabelledVideos: only labelable videos without a format", () => {
  const v = (privacyStatus: string, contentFormat: "shorts" | null, extra: { removed?: boolean; liveBroadcastContent?: string } = {}) => ({
    privacyStatus,
    contentFormat,
    removed: extra.removed ?? false,
    liveBroadcastContent: extra.liveBroadcastContent ?? "none",
  });
  assert.equal(
    countUnlabelledVideos([
      v("public", null), // counted
      v("unlisted", null), // counted
      v("public", "shorts"), // labelled
      v("private", null), // private: not asked yet
      v("public", null, { liveBroadcastContent: "upcoming" }), // scheduled stream / premiere
      v("public", null, { removed: true }), // removed on YouTube
    ]),
    2
  );
  assert.equal(countUnlabelledVideos([]), 0);
});

// PRD-REQ-0212 "a group must hold only one format": grouping puts every item in exactly one bucket, null in `unknown`.
test("groupByContentFormat: every bucket present, null goes to unknown, nothing guessed as regular", () => {
  const grouped = groupByContentFormat([{ id: 1, f: "shorts" as const }, { id: 2, f: null }, { id: 3, f: undefined }], (item) => item.f);
  assert.deepEqual(grouped, { shorts: [{ id: 1, f: "shorts" }], live: [], regular: [], unknown: [{ id: 2, f: null }, { id: 3, f: undefined }] });
});
