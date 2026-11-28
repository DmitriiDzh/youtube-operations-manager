import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { type Client } from "@libsql/client";
import { createLibsqlClient } from "@/lib/libsql-client";
import {
  createIsolatedDb,
  deleteVidiqCacheEntry,
  getVidiqCacheEntry,
  initializeDatabaseSchema,
  insertVidiqLedgerRow,
  listVidiqLedgerRows,
  listVidiqPendingJobCache,
  findVidiqPollableJob,
  putVidiqCacheEntry,
  SCHEMA_MIGRATIONS,
  updateVidiqLedgerRow,
} from "@/lib/db";
import { SNAPSHOT_DEVICE_LOCAL_TABLES } from "@/lib/snapshot/contracts";
import { purgeExpiredApiData } from "@/lib/youtube-data-policy";
import { YOUTUBE_DATA_CLASSIFICATION } from "@/lib/youtube-data-policy/contracts";

// BL-278 stage 2 (VIDIQ_INTEGRATION_PLAN.md §5 "Schema (stage 2, additive)", AC-VQ-2.3; ADR 0077 decision 6): schema v128 adds
// `vidiq_cache` -- cache_key (primary key), tool, args_canonical, result_json, credits_used, fetched_at, expires_at (at most fetched_at
// + 30 days, enforced by a CHECK) -- device-local, classified non_authorized with clock fetched_at so the existing 30-day retention
// pass and the backup scrub cover it, and never part of the research export. Expected values by hand from the plan.

const DAY_S = 24 * 60 * 60;

async function withDb(run: (client: Client) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "db-vidiq-cache-"));
  const client = createLibsqlClient({ url: `file:${path.join(dir, "t.db")}` });
  try {
    await initializeDatabaseSchema(client);
    await run(client);
  } finally {
    client.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const entry = (key: string, fetchedAt: Date, ttlDays: number, extra: Partial<Parameters<typeof putVidiqCacheEntry>[0]> = {}) => ({
  cacheKey: key,
  tool: "vidiq_outliers",
  argsCanonical: '{"keyword":"x"}',
  resultJson: '{"videos":[]}',
  creditsUsed: 5,
  fetchedAt,
  expiresAt: new Date(fetchedAt.getTime() + ttlDays * DAY_S * 1000),
  ...extra,
});

test("schema v128 exists and creates vidiq_cache with the plan's columns; device-local; non_authorized with clock fetched_at", async () => {
  assert.ok(SCHEMA_MIGRATIONS.find((m) => m.version === 128));
  assert.ok(SNAPSHOT_DEVICE_LOCAL_TABLES.vidiq_cache, "device-local");
  const c = YOUTUBE_DATA_CLASSIFICATION.vidiq_cache;
  assert.equal(c?.kind, "non_authorized");
  assert.equal(c?.kind === "non_authorized" ? c.clockColumn : null, "fetched_at");
  await withDb(async (client) => {
    const columns = (await client.execute("PRAGMA table_info(vidiq_cache)")).rows.map((r) => String(r.name)).sort();
    assert.deepEqual(columns, ["args_canonical", "cache_key", "credits_used", "expires_at", "fetched_at", "result_json", "tool"].sort());
    const pk = (await client.execute("PRAGMA table_info(vidiq_cache)")).rows.filter((r) => Number(r.pk) > 0).map((r) => String(r.name));
    assert.deepEqual(pk, ["cache_key"]);
  });
});

test("the CHECK refuses a row that would live past fetched_at + 30 days (or expire before it was fetched)", async () => {
  await withDb(async (client) => {
    const fetched = 1_790_000_000; // seconds
    await client.execute({ sql: "INSERT INTO vidiq_cache (cache_key, tool, args_canonical, result_json, credits_used, fetched_at, expires_at) VALUES ('ok', 't', '{}', '{}', 0, ?, ?)", args: [fetched, fetched + 30 * DAY_S] });
    await assert.rejects(client.execute({ sql: "INSERT INTO vidiq_cache (cache_key, tool, args_canonical, result_json, credits_used, fetched_at, expires_at) VALUES ('long', 't', '{}', '{}', 0, ?, ?)", args: [fetched, fetched + 30 * DAY_S + 1] }));
    await assert.rejects(client.execute({ sql: "INSERT INTO vidiq_cache (cache_key, tool, args_canonical, result_json, credits_used, fetched_at, expires_at) VALUES ('neg', 't', '{}', '{}', 0, ?, ?)", args: [fetched, fetched] }));
  });
});

test("put, get and delete; a put replaces the same key and deletes every other row already expired", async () => {
  await withDb(async (client) => {
    const database = createIsolatedDb(client);
    const t0 = new Date("2026-11-26T15:00:00Z");
    await putVidiqCacheEntry(entry("a", t0, 1), database);
    await putVidiqCacheEntry(entry("b", t0, 7, { tool: "vidiq_similar_channels" }), database);
    const a = await getVidiqCacheEntry("a", database);
    assert.equal(a?.fetchedAt.getTime(), t0.getTime());
    assert.equal(a?.expiresAt.getTime(), t0.getTime() + DAY_S * 1000);
    assert.equal(a?.resultJson, '{"videos":[]}');
    const t2 = new Date(t0.getTime() + 2 * DAY_S * 1000);
    await putVidiqCacheEntry(entry("c", t2, 1), database);
    assert.equal(await getVidiqCacheEntry("a", database), null, "expired a was deleted on write");
    assert.ok(await getVidiqCacheEntry("b", database));
    await putVidiqCacheEntry(entry("b", t2, 7, { resultJson: '{"new":1}' }), database);
    assert.equal((await getVidiqCacheEntry("b", database))?.resultJson, '{"new":1}');
    await deleteVidiqCacheEntry("b", database);
    assert.equal(await getVidiqCacheEntry("b", database), null);
  });
});

test("a pending job placeholder (result_json null) is listed per tool and is never mistaken for an answer", async () => {
  await withDb(async (client) => {
    const database = createIsolatedDb(client);
    const t0 = new Date("2026-11-26T15:00:00Z");
    await putVidiqCacheEntry(entry("p", t0, 1, { tool: "vidiq_comment_insights", resultJson: null }), database);
    await putVidiqCacheEntry(entry("q", t0, 1, { tool: "vidiq_comment_insights" }), database);
    assert.deepEqual((await listVidiqPendingJobCache("vidiq_comment_insights", database)).map((r) => r.cacheKey), ["p"]);
    assert.equal((await getVidiqCacheEntry("p", database))?.resultJson, null);
  });
});

test("a job is pollable while job_pending, or failed with its charge not yet refunded; not once refunded (credits 0)", async () => {
  await withDb(async (client) => {
    const database = createIsolatedDb(client);
    const at = new Date("2026-11-26T15:00:00Z");
    const id = await insertVidiqLedgerRow({ at, caller: "producer", tool: "vidiq_comment_insights", argsSha256: "a".repeat(64), statedCost: 5, creditsUsed: 5, outcome: "job_pending", errorCode: null, jobId: "job-1", balanceAfter: null }, database);
    assert.equal((await findVidiqPollableJob("job-1", database))?.id, id);
    await updateVidiqLedgerRow(id, { outcome: "failed", errorCode: "vidiq_job_failed" }, database);
    assert.equal((await findVidiqPollableJob("job-1", database))?.id, id, "the refund is still pending");
    await updateVidiqLedgerRow(id, { creditsUsed: 0 }, database);
    assert.equal(await findVidiqPollableJob("job-1", database), null);
    await updateVidiqLedgerRow(id, { outcome: "ok", errorCode: null, creditsUsed: 5 }, database);
    assert.equal(await findVidiqPollableJob("job-1", database), null, "a completed job is done");
    assert.equal(await findVidiqPollableJob("job-unknown", database), null);
  });
});

test("the ledger list can be narrowed to one caller (before the limit)", async () => {
  await withDb(async (client) => {
    const database = createIsolatedDb(client);
    const now = new Date("2026-11-26T15:00:00Z");
    for (let i = 0; i < 3; i++) await insertVidiqLedgerRow({ at: new Date(now.getTime() - (10 + i) * 60_000), caller: "producer", tool: "vidiq_outliers", argsSha256: "a".repeat(64), statedCost: 0, creditsUsed: 0, outcome: "refused", errorCode: null, jobId: null, balanceAfter: null }, database);
    for (let i = 0; i < 3; i++) await insertVidiqLedgerRow({ at: new Date(now.getTime() - i * 60_000), caller: "owner", tool: "vidiq_outliers", argsSha256: "a".repeat(64), statedCost: 0, creditsUsed: 0, outcome: "refused", errorCode: null, jobId: null, balanceAfter: null }, database);
    const rows = await listVidiqLedgerRows({ limit: 2, now, caller: "producer" }, database);
    assert.deepEqual(rows.map((r) => r.caller), ["producer", "producer"]);
  });
});

test("AC-VQ-2.3: the real 30-day retention pass deletes a cache row fetched 31 days ago and keeps one fetched 29 days ago", async () => {
  await withDb(async (client) => {
    const database = createIsolatedDb(client);
    const now = new Date("2026-11-26T15:00:00Z");
    const old = new Date(now.getTime() - 31 * DAY_S * 1000);
    const recent = new Date(now.getTime() - 29 * DAY_S * 1000);
    await putVidiqCacheEntry(entry("old", old, 30), database);
    await putVidiqCacheEntry(entry("recent", recent, 30), database);
    await purgeExpiredApiData(client, now);
    assert.equal(await getVidiqCacheEntry("old", database), null);
    assert.ok(await getVidiqCacheEntry("recent", database));
  });
});

test("AC-VQ-2.3: vidiq_cache is not part of the research export", async () => {
  const dir = path.join(process.cwd(), "src", "lib", "research-export");
  for (const name of await readdir(dir)) {
    if (!name.endsWith(".ts") || name.includes(".test.")) continue;
    assert.doesNotMatch(await readFile(path.join(dir, name), "utf8"), /vidiq/i, name);
  }
});
