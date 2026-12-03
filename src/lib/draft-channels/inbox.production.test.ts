import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { deflateSync } from "node:zlib";
import { getReviewNotifyCore, reviewNotifyWorkspaceRoot } from "@/composition/review-notify";
import { createBootstrapConfigStore } from "@/lib/bootstrap-config";
import { createImageReviewsOwnerCore, createImageReviewsProducerCore } from "@/lib/image-reviews";
import { createChannelConnectionsCore } from "@/lib/channel-connections";
import { appDataPaths, rawSqlClient, replaceDraftChannelRows, setChannelWorkspacePath } from "@/lib/db";

// BL-287 stage 4 (DRAFT_CHANNEL_PLAN.md §7.4 "still missing" / §7.5; AC-DC-28): the review-notify writer finds the Producer's Inbox
// from the workspace root even when this computer has only a draft and no connected channel -- the root is the one parent of every
// channel's AND every active draft's folder (05 Respawn next to 00 YT Producer). Expected by hand: the root is the temporary YouTube
// root; after the owner approves a still on the draft, one tick writes a REVIEW-DECISION file into 00 YT Producer/Inbox naming the
// draft id. A deleted draft's folder never counts.

const RESPAWN = "ytmdraft-InboxInboxInboxInboxIn";
const GONE = "ytmdraft-GoneInboxGoneInboxGone";

function draftRow(id: string, title: string, gone = false) {
  return { id, title, createdAt: "2026-12-03T00:00:00.000Z", createdVia: "web_ui", createdOn: null, researchTopicId: null, titleUpdatedAt: null, deletedAt: gone ? "2026-12-03T01:00:00.000Z" : null, boundChannelId: null, boundAt: null };
}

/** A PNG of `side` x `side` pixels (one grey colour), so the image review's own probe reads a real image. */
function png(side: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const b of bytes) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header[8] = 8; // bit depth
  header[9] = 0; // greyscale
  const rows = Buffer.alloc(side * (side + 1), 0x80);
  for (let y = 0; y < side; y += 1) rows[y * (side + 1)] = 0; // filter byte of each row
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

test("Inbox root without a connected channel: the draft's folder gives the root; the owner's decision on the draft reaches the Inbox", async () => {
  await replaceDraftChannelRows([draftRow(RESPAWN, "Respawn"), draftRow(GONE, "Deleted idea", true)]);
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "draft-inbox-")));
  const elsewhere = await realpath(await mkdtemp(path.join(tmpdir(), "draft-inbox-elsewhere-")));
  const respawn = path.join(root, "05 Respawn");
  const inbox = path.join(root, "00 YT Producer", "Inbox");
  await mkdir(path.join(respawn, "03 Images", "Scenes", "E01"), { recursive: true });
  await mkdir(inbox, { recursive: true });
  await writeFile(path.join(respawn, "03 Images", "Scenes", "E01", "E01_hero.png"), png(64));
  const { deviceId } = await createBootstrapConfigStore(appDataPaths.bootstrapConfigPath).ensureExists();
  await setChannelWorkspacePath(deviceId, RESPAWN, respawn);
  // A deleted draft's stored folder in another parent would make the root ambiguous if it counted -- it does not.
  await setChannelWorkspacePath(deviceId, GONE, path.join(elsewhere, "06 Gone"));
  assert.deepEqual(await createChannelConnectionsCore().listConnectedChannels(), [], "no connected channel on this computer");
  assert.equal(await reviewNotifyWorkspaceRoot(), root);

  const producer = createImageReviewsProducerCore();
  const { image } = await producer.submit({ channelId: RESPAWN, sceneId: "E01", imagePath: "03 Images/Scenes/E01/E01_hero.png", requestId: "inbox-e01" }, { tokenId: "tok" });
  await createImageReviewsOwnerCore().decide(RESPAWN, image.imageId, { action: "approve" }, "owner-user");

  const notify = getReviewNotifyCore();
  await notify.updateSettings({ enabled: true, inboxPath: null });
  const result = await notify.tick();
  assert.deepEqual(result.errors, []);
  const files = (await readdir(inbox)).filter((name) => !name.startsWith("."));
  assert.equal(files.length >= 1, true, `a file was written into the Inbox (${JSON.stringify(result)})`);
  const texts = await Promise.all(files.map((name) => readFile(path.join(inbox, name), "utf8")));
  assert.ok(texts.some((text) => text.includes(RESPAWN)), "the notice names the draft id");
});

// BL-287 review fix 5: a draft folder outside the YouTube root (anywhere else on the disk) must not switch the Inbox off for every
// channel. Expected by hand: with a connected channel's folder set, the root is that folder's parent whatever the drafts' folders are;
// the drafts' folders give the root only when no connected channel has a folder here.
test("Inbox root with a connected channel: its folder's parent wins; a draft folder elsewhere does not make the root ambiguous", async () => {
  const CONNECTED = "UCinboxRootConnectedChan1";
  await replaceDraftChannelRows([draftRow(RESPAWN, "Respawn")]);
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "draft-inbox-root-")));
  const elsewhere = await realpath(await mkdtemp(path.join(tmpdir(), "draft-inbox-other-")));
  await rawSqlClient.execute({ sql: "INSERT OR IGNORE INTO users (id, email) VALUES ('inbox-root-user', 'r@example.invalid')", args: [] });
  await rawSqlClient.execute({ sql: "INSERT OR REPLACE INTO channels (id, title, uploads_playlist_id, connected_user_id) VALUES (?, 'Connected', 'UU', 'inbox-root-user')", args: [CONNECTED] });
  try {
    const { deviceId } = await createBootstrapConfigStore(appDataPaths.bootstrapConfigPath).ensureExists();
    await setChannelWorkspacePath(deviceId, CONNECTED, path.join(root, "01 Connected"));
    await setChannelWorkspacePath(deviceId, RESPAWN, path.join(elsewhere, "05 Respawn"));
    assert.equal(await reviewNotifyWorkspaceRoot(), root, "the connected channel's root, not null");
    // Only the drafts count while no connected channel has a folder here.
    await rawSqlClient.execute({ sql: "DELETE FROM channel_workspaces WHERE channel_id = ?", args: [CONNECTED] });
    assert.equal(await reviewNotifyWorkspaceRoot(), elsewhere);
  } finally {
    await rawSqlClient.execute({ sql: "DELETE FROM channel_workspaces WHERE channel_id = ?", args: [CONNECTED] });
    await rawSqlClient.execute({ sql: "DELETE FROM channels WHERE id = ?", args: [CONNECTED] });
  }
});
