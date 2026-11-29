import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { type Client } from "@libsql/client";
import { createLibsqlClient } from "@/lib/libsql-client";
import { initializeDatabaseSchema, SCHEMA_MIGRATIONS } from "@/lib/db";
import { copyDatabaseConsistently } from "@/lib/db-backup";
import { migrateStagedCopy, scrubDatabaseCopy } from "@/lib/snapshot";
import { SNAPSHOT_TRANSFERRED_TABLES } from "@/lib/snapshot/contracts";
import { API_DATA_RETENTION_DAYS, purgeExpiredApiData } from "@/lib/youtube-data-policy";
import { YOUTUBE_DATA_CLASSIFICATION } from "@/lib/youtube-data-policy/contracts";
import { withTempDir } from "@/test-support/temp-dir";

// Owner TG 2761 (Producer request, 2026-11-29): schema v129 adds market_video_snapshots.category_id -- YouTube's raw
// snippet.categoryId of a watchlist video. Requirements (by hand, not from the implementation): additive and nullable, so a row
// stored before v129 reads NULL ("not captured", never a guessed value); the column is part of the row, so the 30-day retention of
// other channels' API data (YouTube API Developer Policies III.E.4.d) deletes it with the row; it travels with the device snapshot.

const DAY_S = 24 * 60 * 60;

async function withDb(run: (client: Client, dir: string) => Promise<void>) {
  await withTempDir("db-market-video-category-", async (dir) => {
    const client = createLibsqlClient({ url: `file:${path.join(dir, "t.db")}` });
    try {
      await initializeDatabaseSchema(client);
      await run(client, dir);
    } finally {
      client.close();
    }
  });
}

const columns = async (client: Client) => (await client.execute("PRAGMA table_info(market_video_snapshots)")).rows.map((r) => String(r.name));

/** Puts the database back to its v128 shape (no category_id) with one row stored then. */
async function makeV128WithRow(client: Client) {
  await client.execute("ALTER TABLE market_video_snapshots DROP COLUMN category_id");
  await client.execute("INSERT INTO research_channels (id, reason, created_via) VALUES ('UCold', 'r', 'web_ui')");
  await client.execute({
    sql: "INSERT INTO market_video_snapshots (id, research_channel_id, video_id, observed_at, view_count, source, created_via) VALUES ('old', 'UCold', 'v1', ?, 5, 'youtube.videos.list', 'web_ui')",
    args: [Math.floor(Date.now() / 1000)],
  });
  await client.execute("UPDATE schema_meta SET value = '128' WHERE key = 'schema_version'");
}

test("v129: a fresh database has market_video_snapshots.category_id (TEXT, nullable)", () =>
  withDb(async (client) => {
    assert.ok(SCHEMA_MIGRATIONS.find((m) => m.version === 129));
    const info = (await client.execute("PRAGMA table_info(market_video_snapshots)")).rows.find((r) => r.name === "category_id");
    assert.ok(info, "category_id exists");
    assert.equal(String(info.type).toUpperCase(), "TEXT");
    assert.equal(Number(info.notnull), 0);
  }));

test("v129: a v128 database gains category_id, its stored rows read NULL (not captured) and are otherwise untouched; running again is harmless", () =>
  withDb(async (client) => {
    await makeV128WithRow(client);
    assert.ok(!(await columns(client)).includes("category_id"), "precondition: v128 shape");
    await initializeDatabaseSchema(client);
    assert.ok((await columns(client)).includes("category_id"));
    const row = (await client.execute("SELECT category_id, view_count FROM market_video_snapshots WHERE id = 'old'")).rows[0];
    assert.deepEqual([row.category_id, Number(row.view_count)], [null, 5]);
    // The duplicate-column guard: re-running the migration over a database that already has the column does not fail.
    await client.execute("UPDATE schema_meta SET value = '128' WHERE key = 'schema_version'");
    await initializeDatabaseSchema(client);
    assert.equal((await columns(client)).filter((c) => c === "category_id").length, 1);
  }));

test("v129 retention: an API-sourced video snapshot older than 30 days is deleted with its categoryId; a fresh one keeps it", () =>
  withDb(async (client) => {
    const classification = YOUTUBE_DATA_CLASSIFICATION.market_video_snapshots;
    assert.equal(classification?.kind, "non_authorized");
    assert.equal(classification?.kind === "non_authorized" ? classification.clockColumn : null, "observed_at");
    // Whole rows expire (no column of this table survives expiry), so nothing of the category can outlive the window.
    assert.equal(classification?.kind === "non_authorized" ? (classification.keepDecisionWhere ?? null) : "x", null);

    const now = new Date("2026-11-29T12:00:00Z");
    const nowS = Math.floor(now.getTime() / 1000);
    await client.execute("INSERT INTO research_channels (id, reason, created_via) VALUES ('UCx', 'r', 'web_ui')");
    for (const [id, ageDays] of [["expired", API_DATA_RETENTION_DAYS + 1], ["fresh", API_DATA_RETENTION_DAYS - 1]] as const) {
      await client.execute({
        sql: "INSERT INTO market_video_snapshots (id, research_channel_id, video_id, observed_at, view_count, category_id, source, created_via) VALUES (?, 'UCx', 'vid', ?, 5, '10', 'youtube.videos.list', 'web_ui')",
        args: [id, nowS - ageDays * DAY_S],
      });
    }
    await purgeExpiredApiData(client, now);
    const rows = (await client.execute("SELECT id, category_id FROM market_video_snapshots ORDER BY id")).rows.map((r) => [String(r.id), r.category_id]);
    assert.deepEqual(rows, [["fresh", "10"]]);
  }));

test("v129 device snapshot: market_video_snapshots is transferred, and a snapshot stamped 128 migrates with its rows reading categoryId NULL", () =>
  withDb(async (client, dir) => {
    assert.ok((SNAPSHOT_TRANSFERRED_TABLES as readonly string[]).includes("market_video_snapshots"));
    await makeV128WithRow(client);
    const staged = path.join(dir, "staged.db");
    await copyDatabaseConsistently(client, staged);
    await scrubDatabaseCopy(client, staged);
    await migrateStagedCopy(staged);
    const copy = createLibsqlClient({ url: `file:${staged}` });
    try {
      const rows = (await copy.execute("SELECT id, category_id FROM market_video_snapshots")).rows.map((r) => [String(r.id), r.category_id]);
      assert.deepEqual(rows, [["old", null]]);
    } finally {
      copy.close();
    }
  }));
