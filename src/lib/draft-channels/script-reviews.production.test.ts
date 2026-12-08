import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { getReviewNotifyCore } from "@/composition/review-notify";
import { createBootstrapConfigStore } from "@/lib/bootstrap-config";
import { appDataPaths, getGatewayTrafficLast24h, replaceDraftChannelRows, setChannelWorkspacePath } from "@/lib/db";
import { createScriptReviewsOwnerCore, createScriptReviewsProducerCore } from "@/lib/script-reviews";
import { png } from "@/test-support/script-reviews-harness";

// BL-295 (SCRIPT_SHOT_REVIEW_PLAN.md §2 "Draft channels", AC-SR-25a; BL-287 / ADR 0079). The production wiring on this test process's
// own isolated database (the test runner moves app data to a temporary folder): on an ACTIVE draft channel the Producer's submit
// succeeds, the owner marks and sends a scene, and the REVIEW-DECISION file lands in the Inbox found from the draft's folder; a deleted
// or unknown draft is refused (CHANNEL_NOT_ACTIVE). Expected answers by hand from the plan; nothing reaches a gateway.

const RESPAWN = "ytmdraft-ScriptScriptScriptScri";
const GONE = "ytmdraft-GoneScriptGoneScriptGo";
const UNKNOWN = "ytmdraft-NotInTheRegistryScript";
const BOUND = "ytmdraft-BoundScriptBoundScript";

function draftRow(id: string, title: string, gone = false, boundChannelId: string | null = null) {
  return { id, title, createdAt: "2026-12-08T00:00:00.000Z", createdVia: "web_ui", createdOn: null, researchTopicId: null, titleUpdatedAt: null, deletedAt: gone ? "2026-12-08T01:00:00.000Z" : null, boundChannelId, boundAt: boundChannelId ? "2026-12-08T02:00:00.000Z" : null };
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  return "resolved";
}

test("AC-SR-25a: on an active draft the submit succeeds, the owner sends a scene and the decision file reaches the Inbox; a deleted, bound or unknown draft is refused", async () => {
  await replaceDraftChannelRows([draftRow(RESPAWN, "Respawn"), draftRow(GONE, "Deleted idea", true), draftRow(BOUND, "Bound idea", false, "UCboundBoundBoundBound0001")]);
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "draft-script-reviews-")));
  const respawn = path.join(root, "05 Respawn");
  const inbox = path.join(root, "00 YT Producer", "Inbox");
  const shots = path.join(respawn, "10 Episodes", "EP-01", "shots");
  await mkdir(shots, { recursive: true });
  await mkdir(path.join(respawn, "99 Data Exchange", "To Producer"), { recursive: true });
  await mkdir(inbox, { recursive: true });
  const cards = ["SC-01.01", "SC-01.02"].map((shot) => ({ shot, scene: "SC-01", imagePath: `10 Episodes/EP-01/shots/${shot}.png`, startSeconds: 2.5, seconds: 1, approx: false, action: "", lines: [{ speaker: "PIP", text: `line ${shot}`, kind: "dialogue", delivery: null }] }));
  for (const card of cards) await writeFile(path.join(respawn, card.imagePath), png(48));
  await writeFile(path.join(respawn, "99 Data Exchange", "To Producer", "ep01-shot-cards.json"), JSON.stringify(cards));
  const { deviceId } = await createBootstrapConfigStore(appDataPaths.bootstrapConfigPath).ensureExists();
  await setChannelWorkspacePath(deviceId, RESPAWN, respawn);
  await setChannelWorkspacePath(deviceId, GONE, respawn);
  await setChannelWorkspacePath(deviceId, BOUND, respawn);
  const before = JSON.stringify(await getGatewayTrafficLast24h());

  const producer = createScriptReviewsProducerCore();
  const input = (channelId: string) => ({ channelId, episodeId: "EP-01", source: { kind: "shot_cards", path: "99 Data Exchange/To Producer/ep01-shot-cards.json" }, requestId: `ep01-${channelId}` });
  assert.equal(await code(producer.submit(input(GONE), { tokenId: "tok" })), "CHANNEL_NOT_ACTIVE");
  assert.equal(await code(producer.submit(input(UNKNOWN), { tokenId: "tok" })), "CHANNEL_NOT_ACTIVE");
  assert.equal(await code(producer.submit(input(BOUND), { tokenId: "tok" })), "CHANNEL_NOT_ACTIVE", "a bound draft is no longer a draft here");
  assert.equal(await code(producer.list({ channelId: GONE })), "CHANNEL_NOT_ACTIVE");

  const { review, missingImages } = await producer.submit(input(RESPAWN), { tokenId: "tok" });
  assert.equal(review.channelId, RESPAWN);
  assert.deepEqual(missingImages, []);
  const owner = createScriptReviewsOwnerCore();
  const view = await owner.ownerGet(RESPAWN, review.reviewId);
  assert.equal(view.copy, "ok");
  assert.deepEqual(view.shots.map((s) => [s.shotId, s.frame]), [["SC-01.01", "ok"], ["SC-01.02", "ok"]]);
  await owner.saveDraft(RESPAWN, review.reviewId, { stamp: null, marks: [{ shotId: "SC-01.01", verdict: "ok" }, { shotId: "SC-01.02", verdict: "return", comment: "slower" }] });
  const { decision } = await owner.send(RESPAWN, review.reviewId, { sceneIds: ["SC-01"] }, "owner-user");
  assert.equal(decision.scenes[0].status, "returned");
  assert.equal((await producer.get({ channelId: RESPAWN, reviewId: review.reviewId })).scenes[0].shots[1].comment, "slower");

  const notify = getReviewNotifyCore();
  await notify.updateSettings({ enabled: true, inboxPath: null });
  const result = await notify.tick();
  assert.deepEqual(result.errors, []);
  const name = `REVIEW-DECISION-script-${review.reviewId}-${decision.id}.md`;
  assert.ok((await readdir(inbox)).includes(name), `${name} in the Inbox (${JSON.stringify(result)})`);
  const text = await readFile(path.join(inbox, name), "utf8");
  assert.ok(text.includes(RESPAWN), "the notice names the draft id");
  // BL-295 final fix 3 (the Producer's request): the shot heads its bullet; its line and the comment are sub-bullets of their own.
  assert.ok(text.includes("- `SC-01.02` · 0:02\n  - Line: PIP (dialogue): line SC-01.02\n  - Owner's comment: slower\n"), text);
  assert.equal(JSON.stringify(await getGatewayTrafficLast24h()), before, "no YouTube (or any gateway) call");
});
