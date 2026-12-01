import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { drizzle } from "drizzle-orm/libsql";
import { type Client } from "@libsql/client";
import { createLibsqlClient } from "@/lib/libsql-client";
import {
  getMediaFingerprintRows,
  getMediaFingerprintSource,
  getReviewChangeDiff,
  initializeDatabaseSchema,
  listMediaFingerprintRows,
  listMediaFingerprintSourceKeys,
  listMediaFingerprintSourcePackaging,
  listReviewChangeDiffsForNew,
  listMediaFingerprintSources,
  listReviewChangeDiffs,
  pruneMediaFingerprintIndex,
  putMediaFingerprintRow,
  putReviewChangeDiff,
  recordMediaFingerprintSource,
  requeueRunningMediaFingerprints,
  SCHEMA_MIGRATIONS,
  touchMediaFingerprintRows,
  type AppDb,
  type MediaFingerprintRow,
} from "@/lib/db";
import { SNAPSHOT_DEVICE_LOCAL_TABLES, SNAPSHOT_TRANSFERRED_TABLES } from "@/lib/snapshot/contracts";
import { YOUTUBE_DATA_CLASSIFICATION } from "@/lib/youtube-data-policy/contracts";

// BL-281 stage 1 (REVIEW_CHANGES_PLAN.md §5.2, ADR 0078 §5): schema v131 adds three device-local tables -- the fingerprint index by
// mp4 SHA-256, the manifests seen with their packaging snapshot, and cached comparisons by sha pair. Nothing is transferred to the
// other computer and none of it is YouTube API data. Expected values by hand from the plan.

const TABLES = ["media_fingerprints", "media_fingerprint_sources", "review_change_diffs"];

async function withDb(run: (client: Client) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "db-media-fingerprints-"));
  const client = createLibsqlClient({ url: `file:${path.join(dir, "t.db")}` });
  try {
    await initializeDatabaseSchema(client);
    await run(client);
  } finally {
    client.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const SHA = (c: string) => c.repeat(64);
const row = (sha: string, extra: Partial<MediaFingerprintRow> = {}): MediaFingerprintRow => ({
  videoSha256: sha,
  sizeBytes: 1000,
  formatVersion: 1,
  state: "queued",
  errorCode: null,
  attempts: 0,
  durationSeconds: null,
  frameRate: null,
  fileName: null,
  bytes: null,
  extractMs: null,
  createdAt: new Date(1_000),
  updatedAt: new Date(1_000),
  lastSeenAt: new Date(1_000),
  ...extra,
});

test("schema v131 exists; its three tables are device-local, never transferred, and classified as not API data", async () => {
  assert.ok(SCHEMA_MIGRATIONS.find((m) => m.version === 131));
  for (const name of TABLES) {
    assert.ok(SNAPSHOT_DEVICE_LOCAL_TABLES[name], `${name} device-local`);
    assert.ok(!(SNAPSHOT_TRANSFERRED_TABLES as readonly string[]).includes(name), `${name} not transferred`);
    assert.equal(YOUTUBE_DATA_CLASSIFICATION[name]?.kind, "not_api_data", name);
  }
  await withDb(async (client) => {
    const names = (await client.execute("SELECT name FROM sqlite_master WHERE type = 'table'")).rows.map((r) => String(r.name));
    for (const name of TABLES) assert.ok(names.includes(name), name);
    const columns = (await client.execute("PRAGMA table_info(media_fingerprints)")).rows.map((r) => String(r.name)).sort();
    assert.deepEqual(columns, ["attempts", "bytes", "created_at", "duration_seconds", "error_code", "extract_ms", "file_name", "format_version", "frame_rate", "last_seen_at", "size_bytes", "state", "updated_at", "video_sha256"]);
  });
});

test("v131 on a v130 database: the tables are added; running the migration again is harmless", async () => {
  await withDb(async (client) => {
    for (const name of TABLES) await client.execute(`DROP TABLE ${name}`);
    await client.execute("UPDATE schema_meta SET value = '130' WHERE key = 'schema_version'");
    await initializeDatabaseSchema(client);
    await SCHEMA_MIGRATIONS.find((m) => m.version === 131)!.apply(client);
    const names = (await client.execute("SELECT name FROM sqlite_master WHERE type = 'table'")).rows.map((r) => String(r.name));
    for (const name of TABLES) assert.ok(names.includes(name), name);
  });
});

test("fingerprint rows: upsert keeps the first created_at; touch moves last_seen_at; a running row is queued again at boot", async () => {
  await withDb(async (client) => {
    const database = drizzle(client) as unknown as AppDb;
    await putMediaFingerprintRow(row(SHA("a"), { state: "running" }), database);
    await putMediaFingerprintRow(row(SHA("a"), { state: "ready", fileName: `${SHA("a")}.fp1`, createdAt: new Date(9_000), updatedAt: new Date(9_000) }), database);
    await putMediaFingerprintRow(row(SHA("b"), { state: "running" }), database);
    let [a] = await getMediaFingerprintRows([SHA("a")], database);
    assert.equal(a.state, "ready");
    assert.equal(a.createdAt.getTime(), 1_000);
    assert.equal(a.updatedAt.getTime(), 9_000);
    await touchMediaFingerprintRows([SHA("a")], new Date(20_000), database);
    [a] = await getMediaFingerprintRows([SHA("a")], database);
    assert.equal(a.lastSeenAt.getTime(), 20_000);
    assert.equal(await requeueRunningMediaFingerprints(new Date(30_000), database), 1);
    const [b] = await getMediaFingerprintRows([SHA("b")], database);
    assert.equal(b.state, "queued");
    assert.deepEqual(await getMediaFingerprintRows([], database), []);
  });
});

test("sources: the first sight's packaging snapshot stays; a later sight only moves last_seen_at", async () => {
  await withDb(async (client) => {
    const database = drizzle(client) as unknown as AppDb;
    const source = { channelId: "UC1", manifestSha256: SHA("m"), videoCode: "V31", videoSha256: SHA("a"), sizeBytes: 5, packagingJson: '{"title":"First"}', firstSeenAt: new Date(1_000), lastSeenAt: new Date(1_000) };
    await recordMediaFingerprintSource(source, database);
    await recordMediaFingerprintSource({ ...source, packagingJson: '{"title":"Other"}', firstSeenAt: new Date(5_000), lastSeenAt: new Date(5_000) }, database);
    const stored = await getMediaFingerprintSource("UC1", SHA("m"), database);
    assert.equal(stored?.packagingJson, '{"title":"First"}');
    assert.equal(stored?.firstSeenAt.getTime(), 1_000);
    assert.equal(stored?.lastSeenAt.getTime(), 5_000);
    assert.equal(await getMediaFingerprintSource("UC2", SHA("m"), database), null);
  });
});

test("diffs: cached by (old, new, format); a recomputation replaces the result", async () => {
  await withDb(async (client) => {
    const database = drizzle(client) as unknown as AppDb;
    await putReviewChangeDiff({ oldSha256: SHA("a"), newSha256: SHA("b"), formatVersion: 1, resultJson: '{"status":"ok","segments":[]}', computedAt: new Date(1_000) }, database);
    await putReviewChangeDiff({ oldSha256: SHA("a"), newSha256: SHA("b"), formatVersion: 1, resultJson: '{"status":"unavailable"}', computedAt: new Date(2_000) }, database);
    assert.equal((await getReviewChangeDiff(SHA("a"), SHA("b"), 1, database))?.resultJson, '{"status":"unavailable"}');
    assert.equal(await getReviewChangeDiff(SHA("b"), SHA("a"), 1, database), null);
    assert.equal(await getReviewChangeDiff(SHA("a"), SHA("b"), 2, database), null);
  });
});

// BL-281 stage 2: the hold's whole-table reads and the pruning -- an mp4 leaves the index with every comparison that names it and
// with its manifest snapshots last seen before the cutoff; a snapshot seen since stays.
test("lists by channel / format; pruning removes the mp4's row and comparisons, and old snapshots of mp4s without a row", async () => {
  await withDb(async (client) => {
    const database = drizzle(client) as unknown as AppDb;
    const T = (ms: number) => new Date(ms);
    for (const sha of ["a", "b", "c"]) await putMediaFingerprintRow(row(SHA(sha), { state: "ready" }), database);
    const source = (channelId: string, manifest: string, video: string, lastSeenAt: number) =>
      recordMediaFingerprintSource({ channelId, manifestSha256: SHA(manifest), videoCode: "V1", videoSha256: SHA(video), sizeBytes: 1, packagingJson: "{}", firstSeenAt: T(1000), lastSeenAt: T(lastSeenAt) }, database);
    await source("UC1", "1", "a", 1000);
    await source("UC1", "2", "a", 9000);
    await source("UC1", "3", "b", 1000);
    await source("UC2", "4", "a", 1000);
    const diff = (o: string, n: string, formatVersion = 1) => putReviewChangeDiff({ oldSha256: SHA(o), newSha256: SHA(n), formatVersion, resultJson: "{}", computedAt: T(1) }, database);
    await diff("a", "b");
    await diff("b", "a");
    await diff("b", "c");
    await diff("b", "c", 2);
    assert.deepEqual((await listMediaFingerprintSources("UC1", database)).map((r) => r.manifestSha256).sort(), [SHA("1"), SHA("2"), SHA("3")]);
    assert.equal((await listReviewChangeDiffs(1, database)).length, 3);
    assert.equal((await listMediaFingerprintRows(database)).length, 3);
    const counts = await pruneMediaFingerprintIndex({ videoSha256s: [SHA("a")], sourcesSeenBefore: T(5000) }, database);
    assert.deepEqual(counts, { fingerprints: 1, diffs: 2, sources: 2 });
    assert.deepEqual((await listMediaFingerprintRows(database)).map((r) => r.videoSha256).sort(), [SHA("b"), SHA("c")]);
    assert.deepEqual((await listReviewChangeDiffs(1, database)).map((d) => `${d.oldSha256[0]}>${d.newSha256[0]}`), ["b>c"]);
    // The snapshot seen after the cutoff stays (its manifest may still be a decision's baseline); the other channel's old one went.
    assert.deepEqual((await listMediaFingerprintSources("UC1", database)).map((r) => r.manifestSha256).sort(), [SHA("2"), SHA("3")]);
    assert.deepEqual(await listMediaFingerprintSources("UC2", database), []);
    assert.deepEqual(await pruneMediaFingerprintIndex({ videoSha256s: [], sourcesSeenBefore: T(5000) }, database), { fingerprints: 0, diffs: 0, sources: 0 });
    // A snapshot of an mp4 never fingerprinted here goes once it is past the cutoff; one seen since stays.
    await source("UC1", "5", "9", 1000);
    await source("UC1", "6", "9", 9000);
    assert.deepEqual(await pruneMediaFingerprintIndex({ videoSha256s: [], sourcesSeenBefore: T(5000) }, database), { fingerprints: 0, diffs: 0, sources: 1 });
    assert.deepEqual((await listMediaFingerprintSources("UC1", database)).map((r) => r.manifestSha256).sort(), [SHA("2"), SHA("3"), SHA("6")]);
  });
});

// BL-281 review (load): the hold reads the channel's snapshot keys without packaging, the packaging of only the manifests asked for,
// and only the comparisons whose new side is one of the given mp4s (of the given format).
test("narrow reads: snapshot keys, packaging by manifest, comparisons by their new side", async () => {
  await withDb(async (client) => {
    const database = drizzle(client) as unknown as AppDb;
    const src = (channelId: string, m: string, v: string) => ({ channelId, manifestSha256: SHA(m), videoCode: "V1", videoSha256: SHA(v), sizeBytes: 1, packagingJson: `{"title":"${m}"}`, firstSeenAt: new Date(1_000), lastSeenAt: new Date(1_000) });
    await recordMediaFingerprintSource(src("UC1", "1", "a"), database);
    await recordMediaFingerprintSource(src("UC1", "2", "b"), database);
    await recordMediaFingerprintSource(src("UC2", "3", "c"), database);
    assert.deepEqual((await listMediaFingerprintSourceKeys("UC1", database)).map((k) => [k.manifestSha256, k.videoSha256]).sort(), [[SHA("1"), SHA("a")], [SHA("2"), SHA("b")]]);
    assert.deepEqual([...(await listMediaFingerprintSourcePackaging("UC1", [SHA("2"), SHA("3")], database))], [[SHA("2"), '{"title":"2"}']]);
    assert.deepEqual([...(await listMediaFingerprintSourcePackaging("UC1", [], database))], []);
    const diff = (o: string, n: string, formatVersion = 1) => putReviewChangeDiff({ oldSha256: SHA(o), newSha256: SHA(n), formatVersion, resultJson: "{}", computedAt: new Date(1_000) }, database);
    await diff("a", "b");
    await diff("b", "c");
    await diff("a", "b", 2);
    assert.deepEqual((await listReviewChangeDiffsForNew(1, [SHA("b")], database)).map((d) => [d.oldSha256, d.newSha256]), [[SHA("a"), SHA("b")]]);
    assert.deepEqual(await listReviewChangeDiffsForNew(1, [], database), []);
  });
});
