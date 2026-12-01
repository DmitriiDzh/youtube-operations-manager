import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { drizzle } from "drizzle-orm/libsql";
import { createLibsqlClient } from "@/lib/libsql-client";
import {
  getEarliestChannelMetricDate,
  initializeDatabaseSchema,
  listChannelFormatCoverage,
  listChannelFormatMetricsInRange,
  listVideoContentFormats,
  listVideoContentFormatStates,
  saveChannelDailyMetric,
  saveChannelFormatMetrics,
  saveVideoContentFormat,
  SCHEMA_MIGRATIONS,
  type AppDb,
} from "@/lib/db";

// BL-282 (ANALYTICS_BY_FORMAT_PLAN.md §4 stage 1 step 2; ADR 0002: additive only) on a real migrated temporary database: v130 adds the
// videos' content-format columns (NULL = unknown for every existing row, never guessed) and the per-format channel table with its
// coverage; it converges when run again; a label write is scoped to the channel.

async function withDb(run: (database: AppDb, client: ReturnType<typeof createLibsqlClient>) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "db-content-format-"));
  const client = createLibsqlClient({ url: `file:${path.join(dir, "test.db")}` });
  try {
    await initializeDatabaseSchema(client);
    await run(drizzle(client) as unknown as AppDb, client);
  } finally {
    client.close();
    await rm(dir, { recursive: true, force: true });
  }
}

async function seedVideo(client: ReturnType<typeof createLibsqlClient>, channelId: string, videoId: string) {
  await client.execute({ sql: "INSERT OR IGNORE INTO channels (id, title, uploads_playlist_id) VALUES (?, 't', 'UU')", args: [channelId] });
  await client.execute({
    sql: "INSERT INTO videos (id, channel_id, title, description, published_at, privacy_status, thumbnails_json, localizations_json, last_synced_at) VALUES (?, ?, 't', 'd', '2026-11-01T00:00:00Z', 'public', '{}', '{}', unixepoch())",
    args: [videoId, channelId],
  });
}

test("v130: a v129 database gains the columns and tables; existing videos read unknown; running again is harmless", () =>
  withDb(async (database, client) => {
    for (const column of ["content_format", "content_format_raw", "content_format_source", "content_format_checked_at", "content_format_attempts"]) {
      await client.execute(`ALTER TABLE videos DROP COLUMN ${column}`);
    }
    await client.execute("DROP TABLE channel_format_metrics_daily");
    await client.execute("DROP TABLE channel_format_coverage");
    await seedVideo(client, "UC1", "v1");
    const migration = SCHEMA_MIGRATIONS.find((m) => m.version === 130)!;
    await migration.apply(client);
    await migration.apply(client);
    const [state] = await listVideoContentFormatStates("UC1", database);
    assert.equal(state.contentFormat, null);
    assert.equal(state.checkedAt, null);
    assert.equal(state.attempts, 0);
    const names = (await client.execute("SELECT name FROM sqlite_master WHERE type = 'table'")).rows.map((r) => String(r.name));
    assert.ok(names.includes("channel_format_metrics_daily"));
    assert.ok(names.includes("channel_format_coverage"));
  }));

test("a label write counts the attempt and is scoped to the channel", () =>
  withDb(async (database, client) => {
    await seedVideo(client, "UC1", "v1");
    await seedVideo(client, "UC2", "v2");
    const at = new Date("2026-12-02T10:00:00Z");
    await saveVideoContentFormat({ channelId: "UC1", videoId: "v1", format: null, raw: null, source: null, at }, database);
    await saveVideoContentFormat({ channelId: "UC1", videoId: "v1", format: "shorts", raw: "shorts", source: "analytics", at }, database);
    // Another channel's video is never touched through UC1.
    await saveVideoContentFormat({ channelId: "UC1", videoId: "v2", format: "live", raw: "liveStream", source: "analytics", at }, database);
    const [v1] = await listVideoContentFormatStates("UC1", database);
    assert.equal(v1.contentFormat, "shorts");
    assert.equal(v1.attempts, 2);
    assert.equal(v1.checkedAt?.getTime(), at.getTime());
    assert.equal((await listVideoContentFormats("UC2", database)).get("v2"), null);

    assert.equal((await listVideoContentFormats("UC1", database)).get("v1"), "shorts");
  }));

test("per-format channel rows: a reread range replaces its rows, coverage records the range, the earliest all-formats day is found", () =>
  withDb(async (database) => {
    const at = new Date("2026-12-02T10:00:00Z");
    await saveChannelFormatMetrics(
      {
        channelId: "UC1",
        startDate: "2026-11-01",
        endDate: "2026-11-02",
        rows: [
          { metricDate: "2026-11-01", contentTypeRaw: "shorts", metricName: "views", metricValue: 10 },
          { metricDate: "2026-11-02", contentTypeRaw: "videoOnDemand", metricName: "views", metricValue: 4 },
        ],
        at,
      },
      database,
    );
    await saveChannelFormatMetrics(
      { channelId: "UC1", startDate: "2026-11-02", endDate: "2026-11-02", rows: [{ metricDate: "2026-11-02", contentTypeRaw: "shorts", metricName: "views", metricValue: 7 }], at },
      database,
    );
    const rows = await listChannelFormatMetricsInRange("UC1", { startDate: "2026-11-01", endDate: "2026-11-30" }, database);
    assert.deepEqual(rows, [
      { metricDate: "2026-11-01", contentTypeRaw: "shorts", metricName: "views", metricValue: 10 },
      { metricDate: "2026-11-02", contentTypeRaw: "shorts", metricName: "views", metricValue: 7 },
    ]);
    assert.equal((await listChannelFormatCoverage("UC1", database)).length, 2);
    assert.equal(await getEarliestChannelMetricDate("UC1", database), null);
    await saveChannelDailyMetric({ channelId: "UC1", metricDate: "2026-10-05", metricName: "views", metricValue: 3 }, database);
    assert.equal(await getEarliestChannelMetricDate("UC1", database), "2026-10-05");
  }));
