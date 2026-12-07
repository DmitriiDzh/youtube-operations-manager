import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Client } from "@libsql/client";
import { createLibsqlClient } from "@/lib/libsql-client";
import { createIsolatedDb, deleteClipReviewDraft, getClipReviewDraft, initializeDatabaseSchema, pruneClipReviewDrafts, SCHEMA_MIGRATIONS, setClipReviewDraft } from "@/lib/db";
import { SNAPSHOT_DEVICE_LOCAL_TABLES } from "@/lib/snapshot/contracts";

// BL-293 (CLIP_REVIEWS_PLAN.md item 23, AC-LC-05): schema v135 adds `clip_review_drafts` -- one row per (channel, clip), replaced whole,
// removed on send, when emptied, or when the clip no longer waits. Device-local: never in a snapshot.

async function withDb(run: (client: Client) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "db-clip-review-drafts-"));
  const client = createLibsqlClient({ url: `file:${path.join(dir, "t.db")}` });
  try {
    await initializeDatabaseSchema(client);
    await run(client);
  } finally {
    client.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("schema v135 exists, creates clip_review_drafts, and the table is device-local", async () => {
  assert.ok(SCHEMA_MIGRATIONS.find((m) => m.version === 135));
  assert.ok(SNAPSHOT_DEVICE_LOCAL_TABLES.clip_review_drafts);
  await withDb(async (client) => {
    const t = await client.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'clip_review_drafts'");
    assert.equal(t.rows.length, 1);
  });
});

test("AC-LC-05: one draft per (channel, clip): a second save replaces it; another channel's is separate; delete removes one", async () => {
  await withDb(async (client) => {
    const database = createIsolatedDb(client);
    const t1 = new Date("2026-12-07T10:00:00Z");
    const t2 = new Date("2026-12-07T10:05:00Z");
    assert.equal(await getClipReviewDraft("UC1", "clip_a", database), null);
    await setClipReviewDraft("UC1", "clip_a", '[{"id":"a","atSeconds":57,"text":"SC-06"}]', t1, database);
    await setClipReviewDraft("UC1", "clip_a", '[{"id":"b","atSeconds":58,"text":"SC-07"}]', t2, database);
    await setClipReviewDraft("UC2", "clip_a", "[]", t1, database);
    assert.deepEqual(await getClipReviewDraft("UC1", "clip_a", database), { commentsJson: '[{"id":"b","atSeconds":58,"text":"SC-07"}]', updatedAt: t2 });
    await deleteClipReviewDraft("UC1", "clip_a", database);
    assert.equal(await getClipReviewDraft("UC1", "clip_a", database), null);
    assert.deepEqual(await getClipReviewDraft("UC2", "clip_a", database), { commentsJson: "[]", updatedAt: t1 });
  });
});

test("pruneClipReviewDrafts keeps the listed (waiting) clips, every other channel's drafts and drafts touched after the cut-off; an empty list prunes the channel", async () => {
  await withDb(async (client) => {
    const database = createIsolatedDb(client);
    const at = new Date("2026-12-07T10:00:00Z");
    const after = new Date("2026-12-07T11:00:00Z");
    for (const [c, clip] of [["UC1", "a"], ["UC1", "b"], ["UC2", "a"]] as const) await setClipReviewDraft(c, clip, "[]", at, database);
    // Review fix 1: a draft touched after the cut-off stays even when its clip is not listed.
    assert.equal(await pruneClipReviewDrafts("UC1", ["a"], new Date("2026-12-07T09:00:00Z"), database), 0);
    assert.equal(await pruneClipReviewDrafts("UC1", ["a"], after, database), 1);
    assert.ok(await getClipReviewDraft("UC1", "a", database));
    assert.equal(await getClipReviewDraft("UC1", "b", database), null);
    assert.ok(await getClipReviewDraft("UC2", "a", database));
    assert.equal(await pruneClipReviewDrafts("UC2", [], after, database), 1);
    assert.equal(await getClipReviewDraft("UC2", "a", database), null);
  });
});
