import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Client } from "@libsql/client";
import { createLibsqlClient } from "@/lib/libsql-client";
import { createIsolatedDb, deleteScriptReviewDraftShots, initializeDatabaseSchema, listScriptReviewDrafts, pruneScriptReviewDrafts, SCHEMA_MIGRATIONS, writeScriptReviewDrafts } from "@/lib/db";
import { SNAPSHOT_DEVICE_LOCAL_TABLES } from "@/lib/snapshot/contracts";

// BL-295 (SCRIPT_SHOT_REVIEW_PLAN.md §3, ADR 0080 decision 4): schema v136 adds `script_review_drafts` -- one row per (channel, review,
// shot), the owner's «ок» / «вернуть» with a comment until the scene is sent. Device-local: never in a snapshot.

async function withDb(run: (client: Client) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "db-script-review-drafts-"));
  const client = createLibsqlClient({ url: `file:${path.join(dir, "t.db")}` });
  try {
    await initializeDatabaseSchema(client);
    await run(client);
  } finally {
    client.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const sorted = <T extends { shotId: string }>(rows: T[]) => [...rows].sort((a, b) => a.shotId.localeCompare(b.shotId));

test("schema v136 exists, creates script_review_drafts, and the table is device-local", async () => {
  assert.ok(SCHEMA_MIGRATIONS.find((m) => m.version === 136));
  assert.ok(SNAPSHOT_DEVICE_LOCAL_TABLES.script_review_drafts);
  await withDb(async (client) => {
    const t = await client.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'script_review_drafts'");
    assert.equal(t.rows.length, 1);
  });
});

test("marks per (channel, review, shot): set, replace, remove; every remaining row of the review carries the latest save's time", async () => {
  await withDb(async (client) => {
    const database = createIsolatedDb(client);
    const t1 = new Date("2026-12-08T10:00:00Z");
    const t2 = new Date("2026-12-08T10:05:00Z");
    const t3 = new Date("2026-12-08T10:06:00Z");
    await writeScriptReviewDrafts("UC1", "scr_a", [{ shotId: "SC-01.01", verdict: "ok", comment: null }, { shotId: "SC-01.02", verdict: "return", comment: "darker" }], t1, database);
    await writeScriptReviewDrafts("UC2", "scr_a", [{ shotId: "SC-01.01", verdict: "ok", comment: null }], t1, database);
    await writeScriptReviewDrafts("UC1", "scr_a", [{ shotId: "SC-01.02", verdict: "return", comment: "lighter" }], t2, database);
    assert.deepEqual(sorted(await listScriptReviewDrafts("UC1", "scr_a", database)), [
      { shotId: "SC-01.01", verdict: "ok", comment: null, updatedAt: t2 },
      { shotId: "SC-01.02", verdict: "return", comment: "lighter", updatedAt: t2 },
    ]);
    // A removal moves the stamp too (the remaining row carries t3).
    await writeScriptReviewDrafts("UC1", "scr_a", [{ shotId: "SC-01.02", verdict: null, comment: null }], t3, database);
    assert.deepEqual(await listScriptReviewDrafts("UC1", "scr_a", database), [{ shotId: "SC-01.01", verdict: "ok", comment: null, updatedAt: t3 }]);
    assert.deepEqual(await listScriptReviewDrafts("UC2", "scr_a", database), [{ shotId: "SC-01.01", verdict: "ok", comment: null, updatedAt: t1 }]);
  });
});

test("a sent scene's shots are removed; prune keeps the listed (pending) reviews and other channels; an empty list prunes the channel", async () => {
  await withDb(async (client) => {
    const database = createIsolatedDb(client);
    const at = new Date("2026-12-08T10:00:00Z");
    await writeScriptReviewDrafts("UC1", "scr_a", [{ shotId: "SC-01.01", verdict: "ok", comment: null }, { shotId: "SC-02.01", verdict: "ok", comment: null }], at, database);
    await writeScriptReviewDrafts("UC1", "scr_b", [{ shotId: "SC-01.01", verdict: "ok", comment: null }], at, database);
    await writeScriptReviewDrafts("UC2", "scr_c", [{ shotId: "SC-01.01", verdict: "ok", comment: null }], at, database);
    await deleteScriptReviewDraftShots("UC1", "scr_a", ["SC-01.01"], database);
    assert.deepEqual((await listScriptReviewDrafts("UC1", "scr_a", database)).map((r) => r.shotId), ["SC-02.01"]);
    const later = new Date(at.getTime() + 1);
    assert.equal(await pruneScriptReviewDrafts("UC1", ["scr_a"], later, database), 1);
    assert.deepEqual(await listScriptReviewDrafts("UC1", "scr_b", database), []);
    assert.equal(await pruneScriptReviewDrafts("UC1", [], later, database), 1);
    assert.equal((await listScriptReviewDrafts("UC2", "scr_c", database)).length, 1);
  });
});

// BL-295 review fix 3 (the clip-reviews rule): only marks untouched since the cut-off go -- a mark written AT the cut-off or after it stays.
test("prune removes only marks updated strictly before the cut-off", async () => {
  await withDb(async (client) => {
    const database = createIsolatedDb(client);
    const old = new Date("2026-12-08T09:00:00Z");
    const cutoff = new Date("2026-12-08T10:00:00Z");
    await writeScriptReviewDrafts("UC1", "scr_old", [{ shotId: "SC-01.01", verdict: "ok", comment: null }], old, database);
    await writeScriptReviewDrafts("UC1", "scr_edge", [{ shotId: "SC-01.01", verdict: "ok", comment: null }], cutoff, database);
    await writeScriptReviewDrafts("UC1", "scr_new", [{ shotId: "SC-01.01", verdict: "return", comment: "x" }], new Date(cutoff.getTime() + 60_000), database);
    assert.equal(await pruneScriptReviewDrafts("UC1", [], cutoff, database), 1);
    assert.equal((await listScriptReviewDrafts("UC1", "scr_old", database)).length, 0);
    assert.equal((await listScriptReviewDrafts("UC1", "scr_edge", database)).length, 1);
    assert.equal((await listScriptReviewDrafts("UC1", "scr_new", database)).length, 1);
  });
});
