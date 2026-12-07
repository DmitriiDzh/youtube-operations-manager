// BL-292 (docs/roadmap/plans/COMPETITOR_THUMBNAILS_PLAN.md §4): the competitor thumbnail export. Every expected selection, order, file name,
// expiry and ratio below is worked out by hand from the fixture and the plan's criteria (AGENTS.md §L), never copied from a run.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, stat, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isPathInsideOrEqual, validateWorkspacePath } from "@/lib/local-path-validation/services";
import type { ThumbnailImageResult } from "@/lib/youtube-read-gateway";
import { createNodeExportFs, writeNewBinaryFile } from "./adapters/fs";
import { DomainError, type LedgerFileRecord, type OwnVideoForExport, type WatchlistContextForExport } from "./contracts";
import { createResearchExportServices } from "./services";
import { createCompetitorThumbnailServices, outlierRatio, type CompetitorThumbnailsDeps } from "./thumbnails";

const NOW = new Date("2026-12-07T12:00:00.000Z");
const PREFIX = "competitor-thumbnails-20261207T120000Z-ab12";
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([4, 0, 0, 0]), Buffer.from("WEBP")]);

type Row = WatchlistContextForExport["videoSnapshots"][number];
const row = (videoId: string, fields: Partial<Row>): Row => ({
  videoId,
  observedAt: "2026-12-06T00:00:00.000Z",
  viewCount: null,
  likeCount: null,
  commentCount: null,
  publishedAt: null,
  title: null,
  durationSeconds: null,
  source: "youtube.videos.list",
  ...fields,
});

function ctx(channelId: string, handleOrUrl: string | null, videoSnapshots: Row[]): WatchlistContextForExport {
  return {
    channel: { channelId, handleOrUrl },
    evidenceCount: 0,
    channelSnapshots: [],
    videoSnapshots,
    dataQualityFlags: [],
    collectionProgress: { maxVideosPerChannel: 50, publishedAfter: null, videosStored: 0, complete: false, completeReason: null },
  };
}

// Window: days 90 before 2026-12-07T12:00Z = from 2026-09-08T12:00Z.
const ALPHA = ctx("UCalpha", "@Alpha", [
  // A1: newest row has the views (1500) but no details; title / publishedAt / duration come from the older row -> both rows used,
  // oldest observation 12-01 -> expiry 2026-12-31T00:00Z.
  row("AAAAAAAAAA1", { observedAt: "2026-12-01T00:00:00.000Z", viewCount: 1000, title: "Old title", publishedAt: "2026-11-20T00:00:00.000Z", durationSeconds: 600 }),
  row("AAAAAAAAAA1", { observedAt: "2026-12-05T00:00:00.000Z", viewCount: 1500, source: "youtube.videos.batchGetStats" }),
  // A2: a Short, hostile title; expiry 2027-01-05T00:00Z.
  row("AAAAAAAAAA2", { viewCount: 5000, title: "=SUM(A1)", publishedAt: "2026-12-01T00:00:00.000Z", durationSeconds: 45 }),
  // A3: published before the window -> never selected, however many views.
  row("AAAAAAAAAA3", { viewCount: 99999, title: "Old hit", publishedAt: "2026-08-01T00:00:00.000Z", durationSeconds: 300 }),
  // A4: unknown duration -> neither shortsOnly nor longOnly keeps it.
  row("AAAAAAAAAA4", { viewCount: 300, title: "No duration", publishedAt: "2026-11-30T00:00:00.000Z" }),
]);
const BRAVO = ctx("UCbravo", null, [
  // B1: ties A2 on views; videoId breaks the tie (A2 first). Expiry 2027-01-03T00:00Z.
  row("BBBBBBBBBB1", { observedAt: "2026-12-04T00:00:00.000Z", viewCount: 5000, title: "Long one", publishedAt: "2026-11-01T00:00:00.000Z", durationSeconds: 200 }),
  // A stored id that is not a video id: never fetched, never in a file name (11 characters, path-like).
  row("../../x/y.z", { observedAt: "2026-12-04T00:00:00.000Z", viewCount: 10, title: "Bad id", publishedAt: "2026-11-02T00:00:00.000Z", durationSeconds: 100 }),
]);

const own = (videoId: string, fields: Partial<OwnVideoForExport>): OwnVideoForExport => ({
  videoId,
  publishedAt: "2026-11-10T00:00:00.000Z",
  privacyStatus: "public",
  title: `Own ${videoId}`,
  viewCount: null,
  likeCount: null,
  commentCount: null,
  durationSeconds: 300,
  lastSyncedAt: new Date("2026-12-07T06:00:00.000Z"),
  ...fields,
});
const OWN_VIDEOS = [
  own("OOOOOOOOOO1", { viewCount: 100, publishedAt: "2026-11-10T00:00:00.000Z" }),
  own("OOOOOOOOOO2", { viewCount: 300, publishedAt: "2026-11-15T00:00:00.000Z" }),
  own("OOOOOOOOOO3", { viewCount: 200, publishedAt: "2026-11-20T00:00:00.000Z" }),
  own("OOOOOOOOOO4", { viewCount: 9999, privacyStatus: "private" }),
  own("OOOOOOOOOO5", { viewCount: 5, publishedAt: "2026-01-01T00:00:00.000Z" }),
];

async function setup(overrides: Partial<CompetitorThumbnailsDeps> = {}, images: Record<string, ThumbnailImageResult> = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "ytm-thumbs-"));
  const workspace = path.join(root, "workspace");
  const appData = path.join(root, "appdata");
  await mkdir(workspace);
  await mkdir(appData);
  const ledger: LedgerFileRecord[] = [];
  const deleted: string[] = [];
  const fetched: string[] = [];
  const contexts = new Map([
    ["UCalpha", ALPHA],
    ["UCbravo", BRAVO],
  ]);
  let n = 0;
  const deps: CompetitorThumbnailsDeps = {
    now: () => NOW,
    randomSuffix: () => "ab12",
    newId: () => `id-${++n}`,
    getWorkspacePath: async () => workspace,
    isPathInsideOrEqual,
    validateWorkspacePath: (candidate) =>
      validateWorkspacePath(candidate, { appDataDir: appData, realpath, stat: async (p) => ({ isDirectory: (await stat(p)).isDirectory() }) }),
    listWatchlistChannelIds: async () => [...contexts.keys()],
    getWatchlistContext: async (id) => {
      const found = contexts.get(id);
      if (!found) throw new DomainError({ code: "RESEARCH_CHANNEL_NOT_AVAILABLE", message: "not visible", details: { channelId: id } });
      return found;
    },
    getOwnChannel: async (channelId) => ({ channelId, title: "Our Channel" }),
    listOwnVideos: async () => OWN_VIDEOS,
    fs: createNodeExportFs(),
    ledger: {
      insert: async (r) => void ledger.push(r),
      listExpired: async (at) => ledger.filter((r) => r.expiresAt && r.expiresAt <= at && !deleted.includes(r.id)),
      markDeleted: async (id) => void deleted.push(id),
    },
    assertImageReadsAllowed: async () => undefined,
    fetchThumbnail: async (videoId) => {
      fetched.push(videoId);
      return images[videoId] ?? { ok: true, bytes: JPEG, type: "jpeg", variant: "maxres" };
    },
    writeNewBinaryFile,
    ...overrides,
  };
  const fromYtm = () => path.join(workspace, "99 Data Exchange", "From YTM");
  const listFromYtm = async () => (await readdir(fromYtm()).catch(() => [] as string[])).sort();
  return { deps, workspace, ledger, deleted, fetched, contexts, fromYtm, listFromYtm, services: createCompetitorThumbnailServices(deps) };
}

const DEFAULT_IMAGES: Record<string, ThumbnailImageResult> = {
  AAAAAAAAAA1: { ok: false, error: "not_found", detail: "HTTP 404" },
  BBBBBBBBBB1: { ok: true, bytes: WEBP, type: "webp", variant: "hq" },
};

test("AC-CT-02/04/07/10/11: default selection, order, numbers, names and the CSV index, a failed image does not fail the batch", async () => {
  const { services, fetched, listFromYtm, workspace } = await setup({}, DEFAULT_IMAGES);
  const result = await services.exportCompetitorThumbnails({ channelId: "UCown" });
  const dir = path.join(await realpath(workspace), "99 Data Exchange", "From YTM");
  assert.equal(result.exportsDir, dir);
  // views desc, tie by id: A2 5000, B1 5000, A1 1500, A4 300, bad id 10; A3 is outside the 90 days.
  assert.deepEqual(
    result.items.map((i) => [i.number, i.videoId, i.status, i.error]),
    [
      [1, "AAAAAAAAAA2", "written", null],
      [2, "BBBBBBBBBB1", "written", null],
      [3, "AAAAAAAAAA1", "failed", "not_found"],
      [4, "AAAAAAAAAA4", "written", null],
      [5, "../../x/y.z", "failed", "invalid_video_id"],
    ]
  );
  assert.deepEqual(result.images, { written: 3, failed: 2 });
  assert.deepEqual(fetched.sort(), ["AAAAAAAAAA1", "AAAAAAAAAA2", "AAAAAAAAAA4", "BBBBBBBBBB1"], "the bad id is never fetched");
  assert.deepEqual(await listFromYtm(), [
    `${PREFIX}-001-AAAAAAAAAA2.jpg`,
    `${PREFIX}-002-BBBBBBBBBB1.webp`,
    `${PREFIX}-004-AAAAAAAAAA4.jpg`,
    `${PREFIX}-index.csv`,
  ]);
  assert.deepEqual([...(await readFile(path.join(dir, `${PREFIX}-002-BBBBBBBBBB1.webp`)))], [...WEBP]);
  assert.equal(result.index.length, 1);
  assert.equal(result.index[0].path, path.join(dir, `${PREFIX}-index.csv`));
  assert.equal(
    await readFile(result.index[0].path, "utf8"),
    "number,fileName,videoId,channel,channelId,ownChannel,title,publishedAt,observedAt,views,durationSeconds,outlierRatio,imageVariant,imageStatus,error\r\n" +
      `1,${PREFIX}-001-AAAAAAAAAA2.jpg,AAAAAAAAAA2,@Alpha,UCalpha,false,'=SUM(A1),2026-12-01T00:00:00.000Z,2026-12-06T00:00:00.000Z,5000,45,,maxres,written,\r\n` +
      `2,${PREFIX}-002-BBBBBBBBBB1.webp,BBBBBBBBBB1,UCbravo,UCbravo,false,Long one,2026-11-01T00:00:00.000Z,2026-12-04T00:00:00.000Z,5000,200,,hq,written,\r\n` +
      `3,,AAAAAAAAAA1,@Alpha,UCalpha,false,Old title,2026-11-20T00:00:00.000Z,2026-12-05T00:00:00.000Z,1500,600,,,failed,not_found\r\n` +
      `4,${PREFIX}-004-AAAAAAAAAA4.jpg,AAAAAAAAAA4,@Alpha,UCalpha,false,No duration,2026-11-30T00:00:00.000Z,2026-12-06T00:00:00.000Z,300,,,maxres,written,\r\n` +
      `5,,../../x/y.z,UCbravo,UCbravo,false,Bad id,2026-11-02T00:00:00.000Z,2026-12-04T00:00:00.000Z,10,100,,,failed,invalid_video_id\r\n`
  );
});

test("AC-CT-12: every written file has a ledger row with its own expiry; the index expires with its earliest competitor row", async () => {
  const { services, ledger } = await setup({}, DEFAULT_IMAGES);
  const result = await services.exportCompetitorThumbnails({ channelId: "UCown", formats: ["csv", "json"] });
  const expiry = Object.fromEntries(ledger.map((r) => [r.fileName, [r.dataset, r.format, r.expiresAt?.toISOString() ?? null]]));
  assert.deepEqual(expiry, {
    [`${PREFIX}-001-AAAAAAAAAA2.jpg`]: ["competitor_thumbnail_image", "jpg", "2027-01-05T00:00:00.000Z"],
    [`${PREFIX}-002-BBBBBBBBBB1.webp`]: ["competitor_thumbnail_image", "webp", "2027-01-03T00:00:00.000Z"],
    [`${PREFIX}-004-AAAAAAAAAA4.jpg`]: ["competitor_thumbnail_image", "jpg", "2027-01-05T00:00:00.000Z"],
    // A1's older row (12-01) supplied its title, so 2026-12-31 is the earliest.
    [`${PREFIX}-index.csv`]: ["competitor_thumbnail_index", "csv", "2026-12-31T00:00:00.000Z"],
    [`${PREFIX}-index.json`]: ["competitor_thumbnail_index", "json", "2026-12-31T00:00:00.000Z"],
  });
  assert.equal(result.expiresAt, "2026-12-31T00:00:00.000Z");
  assert.ok(ledger.every((r) => r.channelId === "UCown" && r.exportsDir === result.exportsDir));
  const json = JSON.parse(await readFile(result.index.find((f) => f.format === "json")!.path, "utf8"));
  assert.equal(json[0].title, "=SUM(A1)", "JSON keeps the text as stored");
});

test("AC-CT-12: a competitor row that is not API-sourced still expires (counted as observed at export time)", async () => {
  const { services, contexts, ledger } = await setup();
  contexts.clear();
  contexts.set("UCalpha", ctx("UCalpha", "@Alpha", [row("AAAAAAAAAA9", { viewCount: 1, publishedAt: "2026-12-01T00:00:00.000Z", source: "operator", observedAt: "2026-11-01T00:00:00.000Z" })]));
  await services.exportCompetitorThumbnails({ channelId: "UCown" });
  assert.deepEqual(ledger.map((r) => r.expiresAt?.toISOString()), ["2027-01-06T12:00:00.000Z", "2027-01-06T12:00:00.000Z"]);
});

test("AC-CT-03: shortsOnly keeps <= 180 s, longOnly keeps > 180 s, unknown duration is kept by neither; both together are refused", async () => {
  const shorts = await setup();
  const s = await shorts.services.exportCompetitorThumbnails({ channelId: "UCown", shortsOnly: true });
  assert.deepEqual(s.items.map((i) => i.videoId), ["AAAAAAAAAA2", "../../x/y.z"]);
  const longs = await setup();
  const l = await longs.services.exportCompetitorThumbnails({ channelId: "UCown", longOnly: true });
  assert.deepEqual(l.items.map((i) => i.videoId), ["BBBBBBBBBB1", "AAAAAAAAAA1"]);
  const both = await setup();
  await assert.rejects(both.services.exportCompetitorThumbnails({ channelId: "UCown", shortsOnly: true, longOnly: true }), (e: unknown) => (e as DomainError).code === "validation_failed");
  assert.deepEqual(await both.listFromYtm(), []);
});

test("AC-CT-04: sort publishedAt is newest first; limit applies after sorting; days narrows the window", async () => {
  const { services } = await setup();
  const result = await services.exportCompetitorThumbnails({ channelId: "UCown", sort: "publishedAt", limit: 3 });
  // 12-01 A2, 11-30 A4, 11-20 A1 (then 11-02 bad, 11-01 B1 cut by the limit).
  assert.deepEqual(result.items.map((i) => [i.number, i.videoId]), [[1, "AAAAAAAAAA2"], [2, "AAAAAAAAAA4"], [3, "AAAAAAAAAA1"]]);
  const narrow = await setup();
  // 10 days: from 2026-11-27T12:00Z -> A2 (12-01) and A4 (11-30) only.
  const r = await narrow.services.exportCompetitorThumbnails({ channelId: "UCown", days: 10 });
  assert.deepEqual(r.items.map((i) => i.videoId), ["AAAAAAAAAA2", "AAAAAAAAAA4"]);
});

test("AC-CT-14: our own public videos follow the competitors, without expiry, with a ratio to the median of our selection", async () => {
  const { services, ledger } = await setup();
  const result = await services.exportCompetitorThumbnails({ channelId: "UCown", includeOwnChannel: true, formats: ["json"] });
  // Own in the window and public: O1 100, O2 300, O3 200 -> median 200; O4 private, O5 outside 90 days.
  const ownItems = result.items.filter((i) => i.ownChannel);
  assert.deepEqual(ownItems.map((i) => [i.number, i.videoId]), [[6, "OOOOOOOOOO2"], [7, "OOOOOOOOOO3"], [8, "OOOOOOOOOO1"]]);
  const rows = JSON.parse(await readFile(result.index[0].path, "utf8"));
  assert.deepEqual(rows.filter((r: { ownChannel: boolean }) => r.ownChannel).map((r: { videoId: string; outlierRatio: number; channel: string }) => [r.videoId, r.outlierRatio, r.channel]), [
    ["OOOOOOOOOO2", 1.5, "Our Channel"],
    ["OOOOOOOOOO3", 1, "Our Channel"],
    ["OOOOOOOOOO1", 0.5, "Our Channel"],
  ]);
  assert.ok(rows.filter((r: { ownChannel: boolean }) => !r.ownChannel).every((r: { outlierRatio: unknown }) => r.outlierRatio === null), "AC-CT-15: no competitor ratio");
  for (const record of ledger.filter((r) => r.fileName.includes("-OOOOOOOOOO"))) assert.equal(record.expiresAt, null);
});

test("AC-CT-14: an own-only export (no watchlist rows) has an index without expiry", async () => {
  const { services, contexts, ledger } = await setup();
  contexts.clear();
  const result = await services.exportCompetitorThumbnails({ channelId: "UCown", includeOwnChannel: true });
  assert.equal(result.expiresAt, null);
  assert.ok(ledger.every((r) => r.expiresAt === null));
  assert.equal(result.images.written, 3);
});

test("outlierRatio: views over the median, 2 decimals; null under 3 known peers, for unknown views or a zero median", () => {
  assert.equal(outlierRatio(300, [100, 200, 300]), 1.5);
  assert.equal(outlierRatio(250, [100, 200, 300, 400]), 1); // median (200+300)/2
  assert.equal(outlierRatio(100, [300, 300, 300]), 0.33);
  assert.equal(outlierRatio(100, [100, 200, null]), null);
  assert.equal(outlierRatio(null, [1, 2, 3]), null);
  assert.equal(outlierRatio(5, [0, 0, 0]), null);
});

test("AC-CT-15: minRatio or sort ratio is refused (competitor_ratio_not_available) before anything is written", async () => {
  for (const input of [{ minRatio: 2 }, { sort: "ratio" }]) {
    const { services, ledger, listFromYtm, fetched } = await setup();
    await assert.rejects(services.exportCompetitorThumbnails({ channelId: "UCown", ...input }), (e: unknown) => (e as DomainError).code === "competitor_ratio_not_available");
    assert.equal(ledger.length, 0);
    assert.equal(fetched.length, 0);
    assert.deepEqual(await listFromYtm(), []);
  }
});

test("AC-CT-01/10: a caller-chosen path, folder or file name and out-of-range options are rejected; nothing lands outside From YTM", async () => {
  const { services, listFromYtm, workspace } = await setup();
  for (const extra of [{ path: "/tmp/x" }, { fileName: "../../evil.jpg" }, { dir: ".." }, { limit: 201 }, { days: 366 }, { limit: 0 }]) {
    await assert.rejects(services.exportCompetitorThumbnails({ channelId: "UCown", ...extra }), (e: unknown) => (e as DomainError).code === "validation_failed", JSON.stringify(extra));
  }
  assert.deepEqual(await listFromYtm(), []);
  await services.exportCompetitorThumbnails({ channelId: "UCown" });
  assert.deepEqual((await readdir(workspace)).sort(), ["99 Data Exchange"], "nothing else in the workspace");
  assert.ok((await listFromYtm()).every((name) => name.startsWith(PREFIX) && !name.includes("/")));
});

test("AC-CT-05: a watchlist channel not visible to this channel is refused before anything is written", async () => {
  const { services, ledger, fetched, listFromYtm } = await setup();
  await assert.rejects(services.exportCompetitorThumbnails({ channelId: "UCown", watchlistChannelIds: ["UCalpha", "UCforeign"] }), (e: unknown) => (e as DomainError).code === "RESEARCH_CHANNEL_NOT_AVAILABLE");
  assert.equal(ledger.length, 0);
  assert.equal(fetched.length, 0);
  assert.deepEqual(await listFromYtm(), []);
});

test("AC-CT-08: with Data API reads off the call is refused before any folder, file or ledger row", async () => {
  const { services, ledger, fetched, workspace } = await setup({
    assertImageReadsAllowed: async () => {
      throw new DomainError({ code: "data_api_reads_disabled", message: "off" });
    },
  });
  await assert.rejects(services.exportCompetitorThumbnails({ channelId: "UCown" }), (e: unknown) => (e as DomainError).code === "data_api_reads_disabled");
  assert.equal(ledger.length, 0);
  assert.equal(fetched.length, 0);
  assert.deepEqual(await readdir(workspace), []);
});

test("AC-CT-09: at most 4 image downloads run at once", async () => {
  const many = ctx(
    "UCalpha",
    "@Alpha",
    Array.from({ length: 12 }, (_, i) => row(`CCCCCCCCC${String(i).padStart(2, "0")}`, { viewCount: 100 + i, publishedAt: "2026-12-01T00:00:00.000Z" }))
  );
  let active = 0;
  let peak = 0;
  const { services, contexts } = await setup({
    fetchThumbnail: async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      return { ok: true, bytes: JPEG, type: "jpeg", variant: "maxres" };
    },
  });
  contexts.clear();
  contexts.set("UCalpha", many);
  const result = await services.exportCompetitorThumbnails({ channelId: "UCown" });
  assert.equal(result.images.written, 12);
  assert.equal(peak, 4);
});

test("AC-CT-17: no workspace folder, or a From YTM symlink out of the workspace, is refused and nothing is written outside", async () => {
  const none = await setup({ getWorkspacePath: async () => null });
  await assert.rejects(none.services.exportCompetitorThumbnails({ channelId: "UCown" }), (e: unknown) => (e as DomainError).code === "RESEARCH_EXPORT_WORKSPACE_NOT_CONFIGURED");
  assert.equal(none.ledger.length, 0);

  const linked = await setup();
  const outside = await mkdtemp(path.join(os.tmpdir(), "ytm-thumbs-outside-"));
  await mkdir(path.join(linked.workspace, "99 Data Exchange"));
  await symlink(outside, path.join(linked.workspace, "99 Data Exchange", "From YTM"));
  await assert.rejects(linked.services.exportCompetitorThumbnails({ channelId: "UCown" }), (e: unknown) => (e as DomainError).code === "RESEARCH_EXPORT_WORKSPACE_UNAVAILABLE");
  assert.deepEqual(await readdir(outside), []);
  assert.equal(linked.ledger.length, 0);
});

test("AC-CT-18: a failed image write is that item's failure (ledger row closed); a failed index write removes every file of the call", async () => {
  const imageFail = await setup({
    writeNewBinaryFile: async (p, data) => {
      if (p.includes("AAAAAAAAAA2")) throw new Error("disk full");
      await writeNewBinaryFile(p, data);
    },
  });
  const result = await imageFail.services.exportCompetitorThumbnails({ channelId: "UCown" });
  const a2 = result.items.find((i) => i.videoId === "AAAAAAAAAA2")!;
  assert.deepEqual([a2.status, a2.error, a2.fileName], ["failed", "write_failed", null]);
  const a2Record = imageFail.ledger.find((r) => r.fileName.includes("AAAAAAAAAA2"))!;
  assert.ok(imageFail.deleted.includes(a2Record.id));
  assert.ok(!(await imageFail.listFromYtm()).some((name) => name.includes("AAAAAAAAAA2")), "no leftover temp or image");

  const realFs = createNodeExportFs();
  const indexFail = await setup({ fs: { ...realFs, writeNewFile: async () => Promise.reject(new Error("read-only")) } });
  await assert.rejects(indexFail.services.exportCompetitorThumbnails({ channelId: "UCown" }), (e: unknown) => (e as DomainError).code === "RESEARCH_EXPORT_WRITE_FAILED");
  assert.deepEqual(await indexFail.listFromYtm(), []);
  assert.ok(indexFail.ledger.length > 0);
  for (const record of indexFail.ledger) assert.ok(indexFail.deleted.includes(record.id), record.fileName);
});

test("AC-CT-13: the existing ledger-only sweep deletes the competitor files once expired and keeps our own images", async () => {
  const { deps, services, listFromYtm } = await setup({}, DEFAULT_IMAGES);
  await services.exportCompetitorThumbnails({ channelId: "UCown", includeOwnChannel: true });
  const sweep = createResearchExportServices(deps);
  assert.deepEqual(await sweep.sweepExpiredExports(new Date("2026-12-30T23:59:59.000Z")), { deleted: 0, alreadyGone: 0, skipped: 0 });
  // 2026-12-31T00:00Z: the index only (its expiry is that instant).
  assert.deepEqual(await sweep.sweepExpiredExports(new Date("2026-12-31T00:00:00.000Z")), { deleted: 1, alreadyGone: 0, skipped: 0 });
  assert.ok(!(await listFromYtm()).includes(`${PREFIX}-index.csv`));
  // 2027-01-06: every competitor image (expiries 01-03 and 01-05); the three own images stay.
  assert.deepEqual(await sweep.sweepExpiredExports(new Date("2027-01-06T00:00:00.000Z")), { deleted: 3, alreadyGone: 0, skipped: 0 });
  assert.deepEqual(await listFromYtm(), [`${PREFIX}-006-OOOOOOOOOO2.jpg`, `${PREFIX}-007-OOOOOOOOOO3.jpg`, `${PREFIX}-008-OOOOOOOOOO1.jpg`]);
});

test("review finding 1: a recorded file that cannot be deleted on rollback keeps its ledger row open (the sweep deletes it later)", async () => {
  const realFs = createNodeExportFs();
  const busy = (p: string) => p.includes("AAAAAAAAAA2");
  // An image whose temp file is written, then the rename fails and the temp cannot be removed.
  const imageCase = await setup({
    fs: {
      ...realFs,
      rename: async (from, to) => (busy(from) ? Promise.reject(new Error("rename failed")) : realFs.rename(from, to)),
      unlink: async (p) => (busy(p) ? Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" })) : realFs.unlink(p)),
    },
  });
  const result = await imageCase.services.exportCompetitorThumbnails({ channelId: "UCown" });
  assert.equal(result.items.find((i) => i.videoId === "AAAAAAAAAA2")!.error, "write_failed");
  const stuck = imageCase.ledger.find((r) => r.fileName.includes("AAAAAAAAAA2"))!;
  assert.ok(!imageCase.deleted.includes(stuck.id), "row of the undeletable temp stays open");

  // The index fails: every file goes, except one image that cannot be deleted -- only its row stays open.
  const indexCase = await setup({
    fs: {
      ...realFs,
      writeNewFile: async () => Promise.reject(new Error("read-only")),
      unlink: async (p) => (busy(p) && !p.endsWith(".tmp") ? Promise.reject(Object.assign(new Error("busy"), { code: "EPERM" })) : realFs.unlink(p)),
    },
  });
  await assert.rejects(indexCase.services.exportCompetitorThumbnails({ channelId: "UCown" }), (e: unknown) => (e as DomainError).code === "RESEARCH_EXPORT_WRITE_FAILED");
  const open = indexCase.ledger.filter((r) => !indexCase.deleted.includes(r.id)).map((r) => r.fileName);
  assert.deepEqual(open, [`${PREFIX}-001-AAAAAAAAAA2.jpg`]);
  assert.deepEqual(await indexCase.listFromYtm(), [`${PREFIX}-001-AAAAAAAAAA2.jpg`]);
});

test("review finding 2: an image read that throws is that item's network_error; the other images and the index are still written", async () => {
  const { services, listFromYtm } = await setup({
    fetchThumbnail: async (videoId) => {
      if (videoId === "BBBBBBBBBB1") throw new Error("socket hang up");
      return { ok: true, bytes: JPEG, type: "jpeg", variant: "maxres" };
    },
  });
  const result = await services.exportCompetitorThumbnails({ channelId: "UCown" });
  const b1 = result.items.find((i) => i.videoId === "BBBBBBBBBB1")!;
  assert.deepEqual([b1.status, b1.error, b1.fileName], ["failed", "network_error", null]);
  assert.deepEqual(result.images, { written: 3, failed: 2 });
  assert.equal(result.index.length, 1);
  assert.deepEqual(await listFromYtm(), [`${PREFIX}-001-AAAAAAAAAA2.jpg`, `${PREFIX}-003-AAAAAAAAAA1.jpg`, `${PREFIX}-004-AAAAAAAAAA4.jpg`, `${PREFIX}-index.csv`]);
  assert.match(await readFile(result.index[0].path, "utf8"), /\r\n2,,BBBBBBBBBB1,UCbravo,UCbravo,false,Long one,.*,failed,network_error\r\n/);
});
