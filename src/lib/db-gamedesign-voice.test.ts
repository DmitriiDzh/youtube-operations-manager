import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { drizzle } from "drizzle-orm/libsql";
import { createLibsqlClient } from "@/lib/libsql-client";
import {
  getGamedesignVoiceBatch,
  getGamedesignVoiceBatchByRequest,
  getGamedesignVoiceSettingsJson,
  initializeDatabaseSchema,
  insertChannelVoice,
  insertGamedesignVoiceBatch,
  listChannelVoices,
  listGamedesignVoiceBatches,
  listGamedesignVoiceTakes,
  setGamedesignVoiceSettingsJson,
  updateGamedesignVoiceBatch,
  updateGamedesignVoiceTake,
  type AppDb,
  type StoredGamedesignVoiceBatch,
  type StoredGamedesignVoiceTake,
} from "@/lib/db";

// BL-302 (ADR 0084, GD_VOICE_PLAN.md §5/§9), schema v138 on real libSQL: a batch and its takes insert together; a role's request id is
// unique (no request id: any number); the owner's approval is ONE compare-and-set that holds only from pending_approval, with the hash
// the screen showed and before the expiry; takes move only from the status read. The role's voices live in channel_voices under the
// reserved scope id (no foreign key to channels).

const t0 = new Date("2026-12-28T12:00:00.000Z");
const HASH = "a".repeat(64);

const batch = (batchId: string, requestId: string | null): StoredGamedesignVoiceBatch => ({
  batchId,
  role: "gamedesign",
  kind: "speech",
  status: "pending_approval",
  requestId,
  requestHash: requestId ? "r".repeat(64) : null,
  contentJson: "{}",
  contentHash: HASH,
  quoteJson: "{}",
  note: null,
  createdAt: t0,
  expiresAt: new Date(t0.getTime() + 72 * 3_600_000),
  decidedAt: null,
  decidedBy: null,
  decisionComment: null,
  approvedHash: null,
  approvedCredits: null,
  pausedReason: null,
  failedReason: null,
  finishedAt: null,
  updatedAt: t0,
});

const take = (batchId: string, n: number): StoredGamedesignVoiceTake => ({ batchId, lineId: `L${Math.ceil(n / 3)}`, take: ((n - 1) % 3) + 1, requestId: `gdv-${batchId}-L${n}`, jobId: null, voiceId: null, status: "pending", credits: 10, chargedCredits: null, errorCode: null, sentAt: null, updatedAt: t0 });

async function withDb(run: (db: AppDb) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "db-gd-voice-"));
  const client = createLibsqlClient({ url: `file:${path.join(dir, "test.db")}` });
  try {
    await initializeDatabaseSchema(client);
    await run(drizzle(client) as unknown as AppDb);
  } finally {
    client.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("v138: a batch with 900 takes inserts in one go; a role's request id is unique, batches without one are not", async () => {
  await withDb(async (db) => {
    const takes = Array.from({ length: 900 }, (_, i) => take("gdb_0000000000000001", i + 1));
    assert.equal(await insertGamedesignVoiceBatch(batch("gdb_0000000000000001", "req-1"), takes, db), true);
    assert.equal((await listGamedesignVoiceTakes("gdb_0000000000000001", db)).length, 900);
    assert.equal(await insertGamedesignVoiceBatch(batch("gdb_0000000000000002", "req-1"), [take("gdb_0000000000000002", 1)], db), false);
    assert.equal(await getGamedesignVoiceBatch("gdb_0000000000000002", db), null, "the refused batch left nothing");
    assert.equal((await listGamedesignVoiceTakes("gdb_0000000000000002", db)).length, 0, "nor any take");
    assert.equal(await insertGamedesignVoiceBatch(batch("gdb_0000000000000003", null), [], db), true);
    assert.equal(await insertGamedesignVoiceBatch(batch("gdb_0000000000000004", null), [], db), true);
    assert.equal((await getGamedesignVoiceBatchByRequest("gamedesign", "req-1", db))?.batchId, "gdb_0000000000000001");
    assert.equal(await getGamedesignVoiceBatchByRequest("other", "req-1", db), null);
    assert.equal((await listGamedesignVoiceBatches({ role: "gamedesign", statuses: ["pending_approval"], limit: 10 }, db)).length, 3);
  });
});

test("v138: the approval compare-and-set -- wrong hash, past the expiry, right, a second time → false, false, true, false", async () => {
  await withDb(async (db) => {
    await insertGamedesignVoiceBatch(batch("gdb_00000000000000a1", null), [take("gdb_00000000000000a1", 1)], db);
    const approve = (contentHash: string, at: Date) => updateGamedesignVoiceBatch("gdb_00000000000000a1", { statuses: ["pending_approval"], contentHash, expiresAfter: at }, { status: "approved", approvedHash: contentHash, decidedAt: at, updatedAt: at }, db);
    assert.equal(await approve("b".repeat(64), t0), false);
    assert.equal(await approve(HASH, new Date(t0.getTime() + 72 * 3_600_000)), false, "at the expiry it is too late");
    assert.equal(await approve(HASH, new Date(t0.getTime() + 72 * 3_600_000 - 1)), true);
    assert.equal(await approve(HASH, new Date(t0.getTime() + 1)), false, "only once");
    assert.equal((await getGamedesignVoiceBatch("gdb_00000000000000a1", db))?.status, "approved");
    const key = { batchId: "gdb_00000000000000a1", lineId: "L1", take: 1 };
    assert.equal(await updateGamedesignVoiceTake(key, "created", { status: "done" }, db), false);
    assert.equal(await updateGamedesignVoiceTake(key, "pending", { status: "created", jobId: "el_1" }, db), true);
    assert.equal(await updateGamedesignVoiceTake(key, "pending", { status: "created", jobId: "el_2" }, db), false);
    assert.equal((await listGamedesignVoiceTakes("gdb_00000000000000a1", db))[0].jobId, "el_1");
  });
});

test("v138: the voice switch is a device setting (unset: null); a role voice is stored under the reserved scope id", async () => {
  await withDb(async (db) => {
    assert.equal(await getGamedesignVoiceSettingsJson(db), null);
    await setGamedesignVoiceSettingsJson(JSON.stringify({ enabled: true }), db);
    assert.equal(await getGamedesignVoiceSettingsJson(db), '{"enabled":true}');
    const at = new Date(t0);
    assert.equal(await insertChannelVoice({ voiceId: "vc_role1", channelId: "agent:gamedesign", name: "Guard", provider: "elevenlabs", providerVoiceId: null, description: "a gruff guard", model: null, status: "draft", previewsJson: "[]", approvedPreviewId: null, error: null, createdAt: at, createdBy: "gamedesign-voice", approvedAt: null, approvedBy: null, updatedAt: at }, db), true);
    assert.deepEqual((await listChannelVoices({ channelId: "agent:gamedesign" }, db)).map((v) => v.voiceId), ["vc_role1"]);
  });
});
