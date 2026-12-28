import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createLibsqlClient } from "@/lib/libsql-client";
import { initializeDatabaseSchema, SYNC_FAMILIES } from "@/lib/db";
import { DRAFT_SYNC_FAMILY_CLASSES, DRAFT_TABLE_CLASSES } from "./inventory";

// BL-287 (DRAFT_CHANNEL_PLAN.md AC-DC-40, §5): the inventory is checked against a real, freshly migrated database and the build's
// family list -- never against a regex over db.ts. A new table or family without a class fails; a stale entry fails; a table with a
// `channel_id` column is `draft` or `youtube_only`; any other table whose columns name a channel must say why (a note).

async function realSchema(): Promise<Map<string, string[]>> {
  const dir = await mkdtemp(path.join(tmpdir(), "draft-inventory-"));
  const client = createLibsqlClient({ url: `file:${path.join(dir, "t.db")}` });
  try {
    await initializeDatabaseSchema(client);
    const tables = await client.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_%' ESCAPE '\\'");
    const schema = new Map<string, string[]>();
    for (const row of tables.rows) {
      const name = String(row.name);
      const columns = await client.execute(`PRAGMA table_info("${name.replace(/"/g, '""')}")`);
      schema.set(name, columns.rows.map((c) => String(c.name)));
    }
    return schema;
  } finally {
    client.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("AC-DC-40: every table of the migrated schema is classified, and no classified table is missing from it", async () => {
  const schema = await realSchema();
  const unclassified = [...schema.keys()].filter((t) => !Object.prototype.hasOwnProperty.call(DRAFT_TABLE_CLASSES, t)).sort();
  const stale = Object.keys(DRAFT_TABLE_CLASSES).filter((t) => !schema.has(t)).sort();
  assert.deepEqual(unclassified, [], "classify these tables in src/lib/draft-channels/inventory.ts");
  assert.deepEqual(stale, [], "these classified tables no longer exist");
});

test("AC-DC-40: a table with a channel_id column is draft or youtube_only; a not-channel-scoped table naming a channel has a note", async () => {
  const schema = await realSchema();
  const wrong: string[] = [];
  for (const [table, columns] of schema) {
    const entry = DRAFT_TABLE_CLASSES[table];
    if (!entry) continue;
    if (columns.includes("channel_id") && entry.class !== "draft" && entry.class !== "youtube_only") wrong.push(`${table}: has channel_id but is ${entry.class}`);
    if (entry.class === "not_channel_scoped" && columns.some((c) => c.includes("channel")) && !entry.note) wrong.push(`${table}: names a channel (${columns.filter((c) => c.includes("channel")).join(", ")}) without a note`);
  }
  assert.deepEqual(wrong, []);
});

// Stage 3b moved `video_edit_audit_events` from youtube_only to draft (history): the owner's package and image review decisions -- which
// a draft has since 3b -- are audited there under the channel id (DRAFT_CHANNEL_PLAN.md §7.4 correction). Before: 16 draft, 51 youtube_only.
// Review fix 4 (schema 134) moved `creative_assets` to draft: a draft's generated files are registered there (18 draft, 49 youtube_only).
// BL-293 (schema 135) added `clip_review_drafts`, a draft table (the owner's drafts on a draft channel's clips): 149 tables, 19 draft.
// BL-295 (schema 136) added `script_review_drafts`, a draft table (the owner's marks on a draft channel's script reviews): 150 tables, 20 draft.
// BL-300 (schema 137) added `gamedesign_agent_tokens` and `gamedesign_call_log`, neither with a channel_id: 152 tables, the rest unchanged.
// BL-302 (schema 138) added `gamedesign_voice_batches` and `gamedesign_voice_takes`, neither with a channel_id: 154 tables, the rest unchanged.
test("the measured inventory (review fixes): 154 tables (152 in db.ts migrations + draft_channels + schema_meta), 69 with channel_id (20 draft, 49 youtube_only)", async () => {
  const schema = await realSchema();
  const withChannelId = [...schema].filter(([, columns]) => columns.includes("channel_id")).map(([t]) => t);
  assert.equal(schema.size, 154);
  assert.equal(withChannelId.length, 69);
  assert.equal(withChannelId.filter((t) => DRAFT_TABLE_CLASSES[t].class === "draft").length, 20);
  assert.equal(withChannelId.filter((t) => DRAFT_TABLE_CLASSES[t].class === "youtube_only").length, 49);
});

test("AC-DC-40: every sync family is classified (the type forces it; this checks the runtime list), none stale", () => {
  assert.deepEqual([...SYNC_FAMILIES].sort(), Object.keys(DRAFT_SYNC_FAMILY_CLASSES).sort());
  assert.equal(DRAFT_SYNC_FAMILY_CLASSES.draft_channels, "registry");
});
