import assert from "node:assert/strict";
import test from "node:test";
import {
  importReachReport,
  markChannelSynced,
  saveChannelFormatMetrics,
  saveVideoContentFormat,
  saveCollectedVideoMilestone,
  upsertChannel,
  upsertReportingJob,
  upsertUserOAuthOnSignIn,
  upsertVideos,
  replaceDraftChannelRows,
} from "@/lib/db";
import { REACH_BASIC_REPORT_TYPE_ID } from "@/lib/reach-reports";
import { createProducerSessionDeps } from "./session-deps";

// BL-166 (docs/roadmap/plans/VIDEO_MILESTONES_PLAN.md AC-VM-07), the real wiring of `producer_upload_milestones` on this test process's
// isolated database: the stored milestone of an upload, its day-7 / day-28 windows (Pacific publish date) and the imported Reach
// over each window, for every connected channel. Lesson of BL-163: a service tested only through fakes can be wired to nothing.
// Every expected value below is computed by hand.

const USER = "user-sd";
const SYNCED = "UC_SD_SYNCED";
const NEVER_SYNCED = "UC_SD_NEVER";

const video = (videoId: string, channelId: string, publishedAt: string) => ({
  videoId,
  channelId,
  title: `Title ${videoId}`,
  description: "",
  publishedAt,
  privacyStatus: "public",
  defaultLanguage: null,
  defaultAudioLanguage: null,
  thumbnails: {},
  existingLocalizations: {},
  etag: null,
  durationSeconds: 7200,
});

test("AC-VM-07 (real wiring): stored milestones, their windows and the Reach of each window, per connected channel", async () => {
  await upsertUserOAuthOnSignIn({ userId: USER, name: "Owner", email: "owner@example.com", image: null, accessToken: null, refreshToken: null, tokenExpiry: null, scope: null });
  for (const channelId of [SYNCED, NEVER_SYNCED]) {
    await upsertChannel({ channelId, title: `Channel ${channelId}`, thumbnailUrl: null, uploadsPlaylistId: `UU${channelId}`, connectedUserId: USER });
  }
  await upsertVideos(
    [
      // 18:00 UTC = 10:00 Pacific on 2026-01-10: windows 01-10..01-16 and 01-10..02-06.
      video("sd-in", SYNCED, "2026-01-10T18:00:00Z"),
      // 2025-12-31 (UTC): before the range.
      video("sd-out", SYNCED, "2025-12-31T23:00:00Z"),
      // Scheduled (private): its publishedAt is the upload time, so it is not an upload yet.
      { ...video("sd-scheduled", SYNCED, "2026-01-15T10:00:00Z"), privacyStatus: "private" },
    ],
    new Date("2026-02-20T00:00:00Z")
  );
  await markChannelSynced(SYNCED, new Date("2026-02-20T00:00:00Z"));
  await saveCollectedVideoMilestone({
    videoId: "sd-in",
    milestoneDays: 7,
    channelId: SYNCED,
    windowStart: "2026-01-10",
    windowEnd: "2026-01-16",
    views: 50,
    estimatedMinutesWatched: 120.5,
    averageViewDuration: 144,
    averageViewPercentage: 2,
    retentionJson: "[]",
    at: new Date("2026-01-20T06:00:00Z"),
  });
  await upsertReportingJob({ channelId: SYNCED, reportTypeId: REACH_BASIC_REPORT_TYPE_ID, jobId: "job-sd", jobName: "reach", jobCreatedAt: "2026-01-01T00:00:00Z" });
  await importReachReport({
    channelId: SYNCED,
    reportTypeId: REACH_BASIC_REPORT_TYPE_ID,
    jobId: "job-sd",
    reportId: "rep-sd",
    startTime: "2026-01-10T08:00:00Z",
    endTime: "2026-01-21T08:00:00Z",
    createTime: "2026-01-22T00:00:00Z",
    rows: [
      { date: "2026-01-10", videoId: "sd-in", impressions: 100, ctr: 0.25 },
      { date: "2026-01-12", videoId: "sd-in", impressions: 300, ctr: 0.125 },
      { date: "2026-01-20", videoId: "sd-in", impressions: 1000, ctr: 0.5 },
      // Another video's day: never counted for sd-in.
      { date: "2026-01-11", videoId: "sd-out", impressions: 999, ctr: 0.9 },
    ],
  });

  const deps = createProducerSessionDeps({ tokenId: "producer-token", reverify: async () => {}, noteRecorded: () => {} });
  const result = (await deps.uploadMilestones({ startDate: "2026-01-01", endDate: "2026-01-31" })) as {
    source: string;
    channels: Array<{ channelId: string; reachState: string; uploads: Array<Record<string, unknown> & { milestones: Array<Record<string, unknown>> }> | null }>;
  };
  assert.equal(result.source, "local");
  const synced = result.channels.find((channel) => channel.channelId === SYNCED);
  const never = result.channels.find((channel) => channel.channelId === NEVER_SYNCED);
  assert.ok(synced && never, "both connected channels are listed");
  // BL-282 (PRD-REQ-0212 adds per-format blocks): never synced -> nothing per format either (null, never zero).
  assert.deepEqual(never, {
    channelId: NEVER_SYNCED,
    title: `Channel ${NEVER_SYNCED}`,
    reachState: "unavailable",
    reachError: null,
    uploads: null,
    byFormat: null,
    unknownFormatVideos: null,
  });
  assert.equal(synced.reachState, "ready");
  assert.equal(synced.uploads?.length, 1);
  const [upload] = synced.uploads!;
  assert.equal(upload.videoId, "sd-in");
  assert.equal(upload.durationSeconds, 7200);
  assert.deepEqual(upload.milestones[0], {
    milestoneDays: 7,
    windowStart: "2026-01-10",
    windowEnd: "2026-01-16",
    status: "collected",
    collectedAt: "2026-01-20T06:00:00.000Z",
    totals: { views: 50, estimatedMinutesWatched: 120.5, averageViewDuration: 144, averageViewPercentage: 2 },
    // 01-10 and 01-12: 400 impressions; clicks 25 + 37.5 = 62.5 -> 62.5 / 400.
    reach: { daysWithData: 2, impressions: 400, ctr: 0.15625 },
  });
  const day28 = upload.milestones[1] as { reach: { daysWithData: number; impressions: number; ctr: number } } & Record<string, unknown>;
  // Long past its due date (02-09) and not collected: due. Its Reach adds 01-20: 1400 impressions, clicks 562.5.
  assert.equal(day28.milestoneDays, 28);
  assert.equal(day28.windowStart, "2026-01-10");
  assert.equal(day28.windowEnd, "2026-02-06");
  assert.equal(day28.status, "due");
  assert.equal(day28.totals, null);
  assert.equal(day28.reach.daysWithData, 3);
  assert.equal(day28.reach.impressions, 1400);
  assert.ok(Math.abs(day28.reach.ctr - 562.5 / 1400) < 1e-12);
});

// BL-282 AC12 (docs/roadmap/plans/ANALYTICS_BY_FORMAT_PLAN.md §5; real wiring of `producer_portfolio_overview` on this test process's
// isolated database, after the test above stored its videos and Reach): per-format channel days and their coverage, Reach by each video's
// label and uploads by label reach the row. Values by hand: sd-in is labelled shorts; the per-format days of January hold 70 Shorts views
// and 4 channel-page subscribers (unknown).
test("BL-282 AC12 (real wiring): producer_portfolio_overview carries byFormat from the stored per-format days, labels and Reach", async () => {
  await saveVideoContentFormat({ channelId: SYNCED, videoId: "sd-in", format: "shorts", raw: "shorts", source: "analytics", at: new Date("2026-02-20T01:00:00Z") });
  await saveChannelFormatMetrics({
    channelId: SYNCED,
    startDate: "2026-01-01",
    endDate: "2026-01-31",
    rows: [
      { metricDate: "2026-01-10", contentTypeRaw: "shorts", metricName: "views", metricValue: 50 },
      { metricDate: "2026-01-11", contentTypeRaw: "shorts", metricName: "views", metricValue: 20 },
      { metricDate: "2026-01-11", contentTypeRaw: "creatorContentTypeUnspecified", metricName: "subscribersGained", metricValue: 4 },
    ],
    at: new Date("2026-02-20T02:00:00Z"),
  });
  const deps = createProducerSessionDeps({ tokenId: "producer-token", reverify: async () => {}, noteRecorded: () => {} });
  const result = (await deps.portfolioOverview({ startDate: "2026-01-01", endDate: "2026-01-31" })) as {
    channels: Array<{
      channelId: string;
      byFormat: Record<string, Record<string, number | null>> | null;
      formatCoverage: { daysInRange: number; daysCovered: number } | null;
      unknownFormatVideos: number | null;
    }>;
  };
  const synced = result.channels.find((channel) => channel.channelId === SYNCED)!;
  assert.equal(synced.byFormat!.shorts.views, 70);
  assert.equal(synced.byFormat!.regular.views, 0);
  assert.equal(synced.byFormat!.unknown.subscribersGained, 4);
  assert.deepEqual([synced.formatCoverage!.daysInRange, synced.formatCoverage!.daysCovered], [31, 31]);
  // Reach of January: sd-in (shorts) 100 + 300 + 1000 = 1400 impressions; sd-out (not labelled) 999 -> unknown.
  assert.equal(synced.byFormat!.shorts.impressions, 1400);
  assert.equal(synced.byFormat!.unknown.impressions, 999);
  // Uploads in January by the portfolio's existing rule (stored videos by UTC publish date): sd-in (shorts) and sd-scheduled (01-15,
  // not labelled -> unknown); sd-out is 2025-12-31.
  assert.equal(synced.byFormat!.shorts.uploads, 1);
  assert.equal(synced.byFormat!.unknown.uploads, 1);
  // Labelable unknown videos: sd-out (public, unlabelled); sd-scheduled is private, so it is not counted.
  assert.equal(synced.unknownFormatVideos, 1);
});

// BL-278 stage 2 (real wiring): the Producer session's `vidiq` reaches the vidIQ module through its dynamic import. On this test process's
// isolated database the module was never turned on, so each of the three entries answers vidiq_disabled (AC-VQ-2.6) before any key or
// network is touched.
test("BL-278 AC-VQ-2.6 (real wiring): the session's vidiq entries reach the module; with vidIQ off each is vidiq_disabled", async () => {
  const deps = createProducerSessionDeps({ tokenId: "producer-token", reverify: async () => {}, noteRecorded: () => {} });
  for (const run of [() => deps.vidiq.tools(), () => deps.vidiq.call({ tool: "vidiq_outliers", args: { keyword: "x" } }), () => deps.vidiq.balance({})]) {
    await assert.rejects(run(), (error: { code?: string }) => error.code === "vidiq_disabled");
  }
});

// BL-287 stage 2 (DRAFT_CHANNEL_PLAN.md §7.2, AC-DC-07 / 08), the real wiring: producer_list_channels' list is the connected channels and
// then only the ACTIVE drafts (a deleted or bound draft is never listed and never active); the portfolio still walks connected channels.
test("AC-DC-07 (real wiring): the Producer's channel list appends only active drafts; isActiveDraft follows the registry", async () => {
  const row = (id: string, title: string, extra: Record<string, string | null> = {}) => ({
    id, title, createdAt: "2026-12-03T00:00:00.000Z", createdVia: "web_ui", createdOn: null, researchTopicId: null, titleUpdatedAt: null, deletedAt: null, boundChannelId: null, boundAt: null, ...extra,
  });
  const ACTIVE = "ytmdraft-SdActiveSdActiveSdActi";
  const DELETED = "ytmdraft-SdDeletedSdDeletedSdDe";
  const BOUND = "ytmdraft-SdBoundSdBoundSdBoundS";
  await replaceDraftChannelRows([
    row(ACTIVE, "Pilot idea"),
    row(DELETED, "Deleted idea", { deletedAt: "2026-12-03T01:00:00.000Z" }),
    row(BOUND, "Bound idea", { boundChannelId: "UC_SD_SYNCED", boundAt: "2026-12-03T02:00:00.000Z" }),
  ]);
  const deps = createProducerSessionDeps({ tokenId: "producer-token", reverify: async () => {}, noteRecorded: () => {} });
  const listed = await deps.listChannels();
  const drafts = listed.filter((entry) => entry.channelId.startsWith("ytmdraft-"));
  // The requirement changed -- BL-290 (PRD-REQ-0220, PRODUCER_DRAFT_CREATE_PLAN.md D14, Producer API 1.43.0): a draft entry also says who
  // created it and its language. This row is only in the table (no registry record): the owner's, no language.
  assert.deepEqual(drafts, [{ channelId: ACTIVE, title: "Pilot idea", workspace: null, createdBy: "owner", language: null }]);
  assert.ok(listed.findIndex((entry) => entry.channelId === ACTIVE) === listed.length - 1, "drafts follow the connected channels");
  assert.equal(await deps.isActiveDraft?.(ACTIVE), true);
  for (const gone of [DELETED, BOUND, "ytmdraft-NotInTheRegistryAtAll_x", "UC_SD_SYNCED"]) assert.equal(await deps.isActiveDraft?.(gone), false, gone);
  assert.equal(await deps.resolveChannelUser(ACTIVE), null, "a draft never resolves to a Google user");
  const overview = (await deps.portfolioOverview({ startDate: "2026-11-01", endDate: "2026-11-30" })) as { channels: Array<{ channelId: string }> };
  assert.equal(overview.channels.some((channel) => channel.channelId.startsWith("ytmdraft-")), false, "the portfolio walks connected channels only");
});

// BL-292 (COMPETITOR_THUMBNAILS_PLAN.md AC-CT-05/12, real wiring on this process's isolated database): the session's thumbnail export runs in
// the channel's agent scope, so only the watchlist channel assigned to it is exported; the image comes through the injected fetch (never the
// network); the file lands in the channel's From YTM and its ledger row is in workspace_export_files with a 30-day expiry.
test("BL-292 (real wiring): competitor thumbnails of the channel's own watchlist assignment only, recorded in the ledger", async () => {
  const { mkdtemp, readdir, realpath } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const { addChannelRecordAssignment, insertMarketVideoSnapshot, insertResearchChannel, listExpiredWorkspaceExportFiles } = await import("@/lib/db");
  const { createChannelWorkspacesCore } = await import("@/lib/channel-workspaces");
  const user = "user-ct";
  const channelId = "UC_CT_OURS";
  await upsertUserOAuthOnSignIn({ userId: user, name: "Owner", email: "ct@example.com", image: null, accessToken: null, refreshToken: null, tokenExpiry: null, scope: null });
  await upsertChannel({ channelId, title: "Ours", thumbnailUrl: null, uploadsPlaylistId: `UU${channelId}`, connectedUserId: user });
  const workspace = await realpath(await mkdtemp(path.join(os.tmpdir(), "ytm-ct-ws-")));
  const set = await createChannelWorkspacesCore().setWorkspace({ channelId, path: workspace });
  assert.equal(set.configured, true);
  const published = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
  for (const [research, videoId] of [
    ["UCctAssigned00000000000", "assignedVid"],
    ["UCctForeign000000000000", "foreignVid1"],
  ] as const) {
    await insertResearchChannel({ id: research, handleOrUrl: null, reason: "test", createdVia: "test" });
    await insertMarketVideoSnapshot({ id: `snap-${videoId}`, researchChannelId: research, videoId, viewCount: 10, publishedAt: published, title: videoId, durationSeconds: 60, source: "youtube.videos.list", createdVia: "test" });
  }
  await addChannelRecordAssignment(channelId, "research_channel", "UCctAssigned00000000000");
  await addChannelRecordAssignment("UC_CT_OTHER", "research_channel", "UCctForeign000000000000");
  const fetched: string[] = [];
  const fakeFetch = (async (url: string | URL | Request) => {
    fetched.push(String(url));
    return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1]), { status: 200 });
  }) as typeof fetch;
  const deps = createProducerSessionDeps({ tokenId: "producer-token", reverify: async () => {}, noteRecorded: () => {} }, { competitorThumbnailsFetch: fakeFetch });
  const result = (await deps.competitorThumbnails!.export({ channelId }, { userId: user })) as { items: Array<{ videoId: string; status: string }>; exportsDir: string };
  assert.deepEqual(result.items.map((i) => [i.videoId, i.status]), [["assignedVid", "written"]]);
  assert.deepEqual(fetched, ["https://i.ytimg.com/vi/assignedVid/maxresdefault.jpg"]);
  assert.equal(result.exportsDir, path.join(workspace, "99 Data Exchange", "From YTM"));
  const files = (await readdir(result.exportsDir)).sort();
  assert.equal(files.length, 2);
  assert.match(files[0], /^competitor-thumbnails-\d{8}T\d{6}Z-[0-9a-f]{4}-001-assignedVid\.jpg$/);
  assert.match(files[1], /-index\.csv$/);
  const ledger = (await listExpiredWorkspaceExportFiles(new Date(Date.now() + 31 * 24 * 60 * 60 * 1000))).filter((r) => r.channelId === channelId);
  assert.deepEqual(ledger.map((r) => r.dataset).sort(), ["competitor_thumbnail_image", "competitor_thumbnail_index"]);
  assert.deepEqual(await listExpiredWorkspaceExportFiles(new Date(Date.now() + 29 * 24 * 60 * 60 * 1000)).then((rows) => rows.filter((r) => r.channelId === channelId)), []);
});
