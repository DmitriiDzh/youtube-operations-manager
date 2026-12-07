import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { type Client } from "@libsql/client";
import { createLibsqlClient } from "@/lib/libsql-client";
import { initializeDatabaseSchema, rebuildCreativeAssetsWithoutChannelForeignKey, SCHEMA_CURRENT_VERSION, SCHEMA_MIGRATIONS } from "@/lib/db";
import { createAssetCatalogCore } from "@/lib/asset-catalog";
import { readSchemaVersion } from "@/lib/schema-versioning";

// BL-287 review fix 4 (ADR 0079 §5, DRAFT_CHANNEL_PLAN.md §7.6): Gemini / ElevenLabs / GPU outputs of a draft channel are registered in
// `creative_assets`, whose `channel_id REFERENCES channels(id)` refused a draft id (never a `channels` row) with foreign keys on -- the
// job then finished with assetId null and an error note. Schema 134 rebuilds the table without that one foreign key. Expected by hand:
// every row survives unchanged (all columns compared), `linked_video_id REFERENCES videos(id)` and both indexes stay, the
// `content_proposal_artifacts` rows that reference assets stay valid (foreign key check empty), the connection's foreign_keys setting is
// what it was, a second run changes nothing, a failed rebuild leaves the old table exactly as it was, an unknown column is refused.

const DRAFT = "ytmdraft-AbCdEfGhIjKlMnOpQrSt_-";
const CH = "UCaaaaaaaaaaaaaaaaaaaaaa";

async function withDb(run: (client: Client, dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "db-assets-draft-"));
  const client = createLibsqlClient({ url: `file:${path.join(dir, "t.db")}` });
  try {
    await initializeDatabaseSchema(client);
    await run(client, dir);
  } finally {
    client.close();
    await rm(dir, { recursive: true, force: true });
  }
}

// The table exactly as schema 15 created it (+ the schema 56 index).
const OLD_TABLE =
  "CREATE TABLE creative_assets (" +
  "id TEXT PRIMARY KEY, " +
  "channel_id TEXT NOT NULL REFERENCES channels(id), " +
  "asset_type TEXT NOT NULL, " +
  "reference_kind TEXT NOT NULL, " +
  "reference_value TEXT NOT NULL, " +
  "title TEXT, " +
  "description TEXT, " +
  "linked_video_id TEXT REFERENCES videos(id), " +
  "provenance_json TEXT, " +
  "created_at INTEGER NOT NULL DEFAULT (unixepoch()))";

const ROWS: Array<[string, string, string, string, string, string | null, string | null, string | null, string | null, number]> = [
  ["a1", CH, "image", "local_path", "/ws/05 Ch/99 Data Exchange/From YTM/gemini/j1/out.png", "Кадр «один»", null, null, '{"jobId":"j1"}', 1_764_000_000],
  ["a2", CH, "audio", "url", "https://example.invalid/a.mp3", null, "line1\nline2 🎬", null, null, 1],
  ["a3", CH, "video", "local_path", "/ws/x 'quoted'.mp4", "", "", null, "{}", 2_000_000_000],
];

/** Turns a migrated database back into what schema 133 left: the asset table with its channel FK, rows in it, an artifact naming a1. */
async function makeSchema133(client: Client) {
  await client.execute("PRAGMA foreign_keys = OFF");
  await client.execute("DROP TABLE creative_assets");
  await client.execute(OLD_TABLE);
  await client.execute("CREATE INDEX creative_assets_channel_id_idx ON creative_assets(channel_id)");
  await client.execute("CREATE INDEX creative_assets_reference_idx ON creative_assets(channel_id, reference_kind, reference_value)");
  await client.execute("PRAGMA foreign_keys = ON");
  await client.execute({ sql: "INSERT INTO channels (id, title, uploads_playlist_id) VALUES (?, 'c', 'UU')", args: [CH] });
  for (const row of ROWS) await client.execute({ sql: "INSERT INTO creative_assets VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", args: row });
  await client.execute({ sql: "INSERT INTO content_proposals (id, channel_id, created_via) VALUES ('p1', ?, 'agent')", args: [CH] });
  await client.execute("INSERT INTO content_proposal_artifacts (id, proposal_id, asset_id, created_via) VALUES ('art1', 'p1', 'a1', 'agent')");
  await client.execute("UPDATE schema_meta SET value = '133' WHERE key = 'schema_version'");
}

const tableSql = async (client: Client) => String((await client.execute("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'creative_assets'")).rows[0]?.sql ?? "");
const indexes = async (client: Client) => (await client.execute("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'creative_assets' AND name NOT LIKE 'sqlite_%' ORDER BY name")).rows.map((r) => String(r.name));
const allRows = async (client: Client) => (await client.execute("SELECT * FROM creative_assets ORDER BY id")).rows.map((r) => Array.from(r as unknown as unknown[]));
const foreignKeysOn = async (client: Client) => Number((await client.execute("PRAGMA foreign_keys")).rows[0]?.[0]) === 1;

test("schema 134 exists (current until BL-293's 135); a fresh database's creative_assets has no FK to channels but keeps the videos FK and both indexes", async () => {
  assert.ok(SCHEMA_MIGRATIONS.find((m) => m.version === 134));
  // Schema 135 (BL-293, clip_review_drafts) came after: 134 is no longer the newest.
  assert.ok(SCHEMA_CURRENT_VERSION >= 134);
  await withDb(async (client) => {
    assert.equal(await readSchemaVersion(client), SCHEMA_CURRENT_VERSION);
    assert.doesNotMatch(await tableSql(client), /references\s+channels/i);
    assert.match(await tableSql(client), /linked_video_id TEXT REFERENCES videos\(id\)/i);
    assert.deepEqual(await indexes(client), ["creative_assets_channel_id_idx", "creative_assets_reference_idx"]);
  });
});

test("negative: before the rebuild a draft id is refused by the FK (the reason for 134)", async () => {
  await withDb(async (client) => {
    await makeSchema133(client);
    await assert.rejects(client.execute({ sql: "INSERT INTO creative_assets (id, channel_id, asset_type, reference_kind, reference_value) VALUES ('d1', ?, 'image', 'local_path', '/x')", args: [DRAFT] }), /FOREIGN KEY/i);
  });
});

test("upgrading 133 → 134 with foreign keys on keeps every row and the artifact link, drops only the channel FK, restores the setting", async () => {
  await withDb(async (client) => {
    await makeSchema133(client);
    assert.match(await tableSql(client), /references channels/i);
    assert.equal(await foreignKeysOn(client), true);
    await initializeDatabaseSchema(client);
    assert.equal(await readSchemaVersion(client), SCHEMA_CURRENT_VERSION);
    assert.doesNotMatch(await tableSql(client), /references\s+channels/i);
    assert.match(await tableSql(client), /linked_video_id TEXT REFERENCES videos\(id\)/i);
    // By hand: exactly the rows written above, column for column.
    assert.deepEqual(await allRows(client), ROWS.map((r) => [...r]));
    assert.deepEqual(await indexes(client), ["creative_assets_channel_id_idx", "creative_assets_reference_idx"]);
    assert.equal(await foreignKeysOn(client), true, "foreign keys are on again");
    assert.deepEqual((await client.execute("PRAGMA foreign_key_check")).rows, [], "no dangling reference anywhere");
    assert.equal((await client.execute("SELECT asset_id FROM content_proposal_artifacts WHERE id = 'art1'")).rows[0]?.asset_id, "a1");
    // The artifact's FK still points at the rebuilt table: an unknown asset id is refused.
    await assert.rejects(client.execute("INSERT INTO content_proposal_artifacts (id, proposal_id, asset_id, created_via) VALUES ('art2', 'p1', 'nope', 'agent')"), /FOREIGN KEY/i);
    // A draft id is accepted now.
    await client.execute({ sql: "INSERT INTO creative_assets (id, channel_id, asset_type, reference_kind, reference_value) VALUES ('d1', ?, 'image', 'local_path', '/x')", args: [DRAFT] });
  });
});

test("a second run finds nothing to do and changes nothing; a missing table is not_needed", async () => {
  await withDb(async (client) => {
    await makeSchema133(client);
    await initializeDatabaseSchema(client);
    const after = await allRows(client);
    assert.equal(await rebuildCreativeAssetsWithoutChannelForeignKey(client), "not_needed");
    await initializeDatabaseSchema(client);
    assert.deepEqual(await allRows(client), after);
    await client.execute("PRAGMA foreign_keys = OFF");
    await client.execute("DROP TABLE creative_assets");
    assert.equal(await rebuildCreativeAssetsWithoutChannelForeignKey(client), "not_needed");
  });
});

test("negative: a rebuild that fails part-way rolls back and leaves the old table, its FK, its indexes and its rows; foreign keys back on", async () => {
  await withDb(async (client) => {
    await makeSchema133(client);
    const before = await allRows(client);
    const oldSql = await tableSql(client);
    await client.execute("CREATE TABLE creative_assets_bl287 (x TEXT)");
    await assert.rejects(rebuildCreativeAssetsWithoutChannelForeignKey(client));
    assert.equal(await tableSql(client), oldSql);
    assert.deepEqual(await allRows(client), before);
    assert.deepEqual(await indexes(client), ["creative_assets_channel_id_idx", "creative_assets_reference_idx"]);
    assert.equal(await foreignKeysOn(client), true);
    await assert.rejects(initializeDatabaseSchema(client));
    assert.equal(await readSchemaVersion(client), 133);
    assert.deepEqual(await allRows(client), before);
  });
});

test("negative: a stored table with a column the copy does not know is refused before anything changes (no silent data loss)", async () => {
  await withDb(async (client) => {
    await makeSchema133(client);
    await client.execute("ALTER TABLE creative_assets ADD COLUMN extra TEXT");
    await client.execute("UPDATE creative_assets SET extra = 'keep me'");
    const before = await allRows(client);
    await assert.rejects(rebuildCreativeAssetsWithoutChannelForeignKey(client), /unexpected columns/);
    assert.match(await tableSql(client), /references channels/i);
    assert.deepEqual(await allRows(client), before);
  });
});

test("the asset catalog registers a draft's generated file on the real wiring (what Gemini / ElevenLabs / GPU jobs call)", async () => {
  // The suite's own test database (HOME is a temporary folder): migrated to the current schema by the app's boot path.
  const asset = await createAssetCatalogCore().registerAsset({ channelId: DRAFT, assetType: "generated_image", referenceKind: "local_path", referenceValue: "/ws/05 Respawn/99 Data Exchange/From YTM/gemini/j9/out.png", provenance: { jobId: "j9" } });
  assert.equal(asset.channelId, DRAFT);
  const found = await createAssetCatalogCore().findAssetByReference({ channelId: DRAFT, referenceKind: "local_path", referenceValue: "/ws/05 Respawn/99 Data Exchange/From YTM/gemini/j9/out.png" });
  assert.equal(found?.assetId, asset.assetId);
});
