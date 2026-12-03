import assert from "node:assert/strict";
import test from "node:test";
import { reviewNotifyChannels } from "@/composition/review-notify";
import { rawSqlClient, replaceDraftChannelRows } from "@/lib/db";
import { isActiveDraftChannel, withActiveDraftIds } from "./active";

// BL-287 review fix 6: a draft registry read failure must not stop the real channels' work -- the six per-channel sync families'
// channel lists (`withActiveDraftIds`) and the Inbox writer's channel list (`reviewNotifyChannels`) go on with the real channels only,
// and the failure is logged once until a read succeeds again. The gates stay fail-closed: `isActiveDraftChannel` still throws, so a
// draft is never taken for active when the registry cannot be read. Expected by hand from the finding.

const DRAFT = "ytmdraft-FailFailFailFailFailFa";
const REAL = "UCregistryFailureChannel1";

const row = { id: DRAFT, title: "Idea", createdAt: "2026-12-03T00:00:00.000Z", createdVia: "web_ui", createdOn: null, researchTopicId: null, titleUpdatedAt: null, deletedAt: null, boundChannelId: null, boundAt: null };

test("withActiveDraftIds: a failing registry read leaves the real channels' list as it is", async () => {
  const failing = async () => {
    throw new Error("SQLITE_BUSY");
  };
  assert.deepEqual(await withActiveDraftIds([REAL, "UCother"], failing), [REAL, "UCother"]);
  assert.deepEqual(await withActiveDraftIds([REAL], async () => [{ draftId: DRAFT, title: "Idea" }]), [REAL, DRAFT]);
});

test("the read failure is logged once until a read succeeds again", async () => {
  const { listActiveDraftChannelsOrNone } = await import("./active");
  const logged: string[] = [];
  const log = (message: string) => void logged.push(message);
  const failing = async () => {
    throw new Error("disk I/O error");
  };
  assert.deepEqual(await listActiveDraftChannelsOrNone(failing, log), []);
  assert.deepEqual(await listActiveDraftChannelsOrNone(failing, log), []);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /disk I\/O error/);
  assert.deepEqual(await listActiveDraftChannelsOrNone(async () => [], log), []);
  await listActiveDraftChannelsOrNone(failing, log);
  assert.equal(logged.length, 2, "logged again after a success in between");
});

test("real wiring: with the registry table unreadable, the Inbox writer still lists the connected channel and the families their channels; the gate throws", async () => {
  await rawSqlClient.execute({ sql: "INSERT OR IGNORE INTO users (id, email) VALUES ('registry-fail-user', 'f@example.invalid')", args: [] });
  await rawSqlClient.execute({ sql: "INSERT OR REPLACE INTO channels (id, title, uploads_playlist_id, connected_user_id) VALUES (?, 'Real', 'UU', 'registry-fail-user')", args: [REAL] });
  await replaceDraftChannelRows([row]);
  await rawSqlClient.execute("ALTER TABLE draft_channels RENAME TO draft_channels_hidden_for_test");
  try {
    const channels = await reviewNotifyChannels();
    assert.deepEqual(channels.map((c) => c.channelId), [REAL]);
    assert.deepEqual(await withActiveDraftIds([REAL]), [REAL]);
    await assert.rejects(isActiveDraftChannel(DRAFT), "the gate does not answer 'not active' or 'active' on a read failure");
  } finally {
    await rawSqlClient.execute("ALTER TABLE draft_channels_hidden_for_test RENAME TO draft_channels");
    await rawSqlClient.execute({ sql: "DELETE FROM channels WHERE id = ?", args: [REAL] });
  }
});
