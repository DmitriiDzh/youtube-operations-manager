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

// BL-281 stage 1 (REVIEW_CHANGES_PLAN.md §5.2, ADR 0078 §5): schema v130 adds three device-local tables -- the fingerprint index by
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

test("schema v130 exists; its three tables are device-local, never transferred, and classified as not API data", async () => {
  assert.ok(SCHEMA_MIGRATIONS.find((m) => m.version === 130));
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

test("v130 on a v129 database: the tables are added; running the migration again is harmless", async () => {
  await withDb(async (client) => {
    for (const name of TABLES) await client.execute(`DROP TABLE ${name}`);
    await client.execute("UPDATE schema_meta SET value = '129' WHERE key = 'schema_version'");
    await initializeDatabaseSchema(client);
    await SCHEMA_MIGRATIONS.find((m) => m.version === 130)!.apply(client);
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
