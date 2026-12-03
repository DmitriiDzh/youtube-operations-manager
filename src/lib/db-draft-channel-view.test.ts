import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { type Client } from "@libsql/client";
import { createLibsqlClient } from "@/lib/libsql-client";
import { initializeDatabaseSchema, rebuildEditorialProfilesWithoutChannelForeignKey, SCHEMA_CURRENT_VERSION, SCHEMA_MIGRATIONS } from "@/lib/db";
import { readSchemaVersion } from "@/lib/schema-versioning";

// BL-287 stage 3 (DRAFT_CHANNEL_PLAN.md §3.3/§3.4, AC-DC-27, AC-DC-42): schema 133 adds `users.open_draft_id` (additive) and rebuilds
// `channel_editorial_profiles` without its foreign key to `channels(id)`, so a draft channel can hold an editorial profile. Expected by
// hand from the plan: every existing row survives unchanged (count and every column compared), a second run changes nothing, a failed
// rebuild leaves the old table exactly as it was, and after the rebuild a draft id can be stored with foreign keys on.

const DRAFT = "ytmdraft-AbCdEfGhIjKlMnOpQrSt_-";

async function withDb(run: (client: Client) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "db-draft-view-"));
  const client = createLibsqlClient({ url: `file:${path.join(dir, "t.db")}` });
  try {
    await initializeDatabaseSchema(client);
    await run(client);
  } finally {
    client.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const OLD_TABLE = `CREATE TABLE channel_editorial_profiles (
  channel_id TEXT PRIMARY KEY REFERENCES channels(id),
  version INTEGER NOT NULL DEFAULT 1,
  target_audience TEXT,
  tone_notes TEXT,
  terminology_notes TEXT,
  title_constraints TEXT,
  description_constraints TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
)`;

const ROWS: Array<[string, number, string | null, string | null, string | null, string | null, string | null, number]> = [
  ["UCaaaaaaaaaaaaaaaaaaaaaa", 7, "Дети 6–9 лет", "тёплый, «без сарказма»", null, "≤ 70 знаков", "line1\nline2", 1_764_000_000],
  ["UCbbbbbbbbbbbbbbbbbbbbbb", 1, null, null, null, null, null, 1],
  ["UCcccccccccccccccccccccc", 42, "", "emoji 🎬 and 'quotes'", "term=Begriff", "", "x".repeat(5000), 2_000_000_000],
];

/** Turns a migrated database back into what schema 132 left: the editorial table with its FK, rows in it, no `open_draft_id`. */
async function makeSchema132(client: Client) {
  await client.execute("DROP TABLE channel_editorial_profiles");
  await client.execute(OLD_TABLE);
  await client.execute("ALTER TABLE users DROP COLUMN open_draft_id");
  for (const row of ROWS) {
    await client.execute({ sql: "INSERT INTO channels (id, title, uploads_playlist_id) VALUES (?, 'c', 'UU')", args: [row[0]] });
    await client.execute({ sql: "INSERT INTO channel_editorial_profiles VALUES (?, ?, ?, ?, ?, ?, ?, ?)", args: row });
  }
  await client.execute("UPDATE schema_meta SET value = '132' WHERE key = 'schema_version'");
}

const tableSql = async (client: Client) =>
  String((await client.execute("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'channel_editorial_profiles'")).rows[0]?.sql ?? "");
const allRows = async (client: Client) =>
  (await client.execute("SELECT * FROM channel_editorial_profiles ORDER BY channel_id")).rows.map((r) => Array.from(r as unknown as unknown[]));
const userColumns = async (client: Client) => (await client.execute("PRAGMA table_info(users)")).rows.map((r) => String(r.name));

test("schema 133 exists; a fresh database has open_draft_id and an editorial table with no FK", async () => {
  assert.ok(SCHEMA_MIGRATIONS.find((m) => m.version === 133));
  // Schema 134 (BL-287 review fix 4, creative_assets) came after: 133 is no longer the newest.
  assert.ok(SCHEMA_CURRENT_VERSION >= 133);
  await withDb(async (client) => {
    assert.equal(await readSchemaVersion(client), SCHEMA_CURRENT_VERSION);
    assert.ok((await userColumns(client)).includes("open_draft_id"));
    assert.doesNotMatch(await tableSql(client), /references/i);
  });
});

test("AC-DC-42: upgrading 132 → 133 keeps every editorial profile row unchanged and drops only the FK", async () => {
  await withDb(async (client) => {
    await makeSchema132(client);
    assert.match(await tableSql(client), /references channels/i);
    const before = await allRows(client);
    assert.equal(before.length, ROWS.length);
    await initializeDatabaseSchema(client);
    assert.equal(await readSchemaVersion(client), SCHEMA_CURRENT_VERSION);
    assert.doesNotMatch(await tableSql(client), /references/i);
    assert.deepEqual(await allRows(client), before);
    // By hand: the rows are exactly the ones written above, column for column.
    assert.deepEqual(await allRows(client), ROWS.map((r) => [...r]));
    assert.ok((await userColumns(client)).includes("open_draft_id"));
    // With foreign keys on (the app connection's setting), a draft id is now accepted; before the rebuild it was refused.
    await client.execute("PRAGMA foreign_keys = ON");
    await client.execute({ sql: "INSERT INTO channel_editorial_profiles (channel_id, version, updated_at) VALUES (?, 1, 5)", args: [DRAFT] });
    assert.equal((await allRows(client)).length, ROWS.length + 1);
  });
});

test("negative: before the rebuild a draft id is refused by the FK (the reason for 133)", async () => {
  await withDb(async (client) => {
    await makeSchema132(client);
    await client.execute("PRAGMA foreign_keys = ON");
    await assert.rejects(client.execute({ sql: "INSERT INTO channel_editorial_profiles (channel_id, version, updated_at) VALUES (?, 1, 5)", args: [DRAFT] }), /FOREIGN KEY/i);
  });
});

test("a second run finds nothing to do and changes nothing", async () => {
  await withDb(async (client) => {
    await makeSchema132(client);
    await initializeDatabaseSchema(client);
    const after = await allRows(client);
    assert.equal(await rebuildEditorialProfilesWithoutChannelForeignKey(client), "not_needed");
    await initializeDatabaseSchema(client);
    assert.deepEqual(await allRows(client), after);
  });
});

test("negative: a rebuild that fails part-way rolls back and leaves the old table, its FK and its rows exactly as they were", async () => {
  await withDb(async (client) => {
    await makeSchema132(client);
    const before = await allRows(client);
    const oldSql = await tableSql(client);
    // A leftover copy table (as if a crash had happened between statements without a transaction) makes the CREATE fail.
    await client.execute("CREATE TABLE channel_editorial_profiles_bl287 (x TEXT)");
    await assert.rejects(rebuildEditorialProfilesWithoutChannelForeignKey(client));
    assert.equal(await tableSql(client), oldSql);
    assert.deepEqual(await allRows(client), before);
    // The boot path stops at 132 and retries on the next start (the stamp only moves after a migration succeeds).
    await assert.rejects(initializeDatabaseSchema(client));
    assert.equal(await readSchemaVersion(client), 132);
    assert.deepEqual(await allRows(client), before);
  });
});

test("negative: a stored table with a column the copy does not know is refused before anything changes (no silent data loss)", async () => {
  await withDb(async (client) => {
    await makeSchema132(client);
    await client.execute("ALTER TABLE channel_editorial_profiles ADD COLUMN extra_notes TEXT");
    await client.execute("UPDATE channel_editorial_profiles SET extra_notes = 'keep me'");
    const before = await allRows(client);
    await assert.rejects(rebuildEditorialProfilesWithoutChannelForeignKey(client), /unexpected columns/);
    assert.match(await tableSql(client), /references channels/i);
    assert.deepEqual(await allRows(client), before);
  });
});
