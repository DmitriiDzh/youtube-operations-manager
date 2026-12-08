import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { CARDS, CH, OTHER, SHOTS_DIR, cardOf, harness, png } from "@/test-support/script-reviews-harness";

// BL-295 stage 3 (SCRIPT_SHOT_REVIEW_PLAN.md §7 item 3, AC-SR-25c, open question 7): a new version of the same episode pre-marks
// «ок · из v<n>» every shot whose content (text + frame) equals a shot the owner SENT «ок» in an earlier version. Expected values are
// written by hand from the plan and the brief: changed text or a changed frame gets none; a returned shot, an unsent draft, another
// episode or another channel gives none; the v1 -> v2 -> v3 chain uses the latest sent answer. The carried «ок» counts as «ок» for
// «Одобрить сцену» (the plan: "for you to confirm with «Одобрить сцену»"), the owner can change it, and «Отправить серию» never sweeps
// out a scene of only carried-over shots. Real files in a temporary root, real submits; no database, no network.

const SC01 = ["SC-01.01", "SC-01.02", "SC-01.03"];
const SC02 = ["SC-02.01", "SC-02.02"];
const SC03 = ["SC-03.01"];
const ALL = [...SC01, ...SC02, ...SC03];
const tok = { tokenId: "producer-token" };
const submitInput = (extra: Record<string, unknown> = {}) => ({ channelId: CH, episodeId: "EP-01", source: { kind: "shot_cards", path: CARDS }, ...extra });
const carriedOf = (view: { shots: Array<{ shotId: string; carriedFromVersion: number | null }> }) => Object.fromEntries(view.shots.map((s) => [s.shotId, s.carriedFromVersion]));

/**
 * v1 of EP-01: SC-01 sent all «ок» (approved); SC-02 sent with SC-02.01 «вернуть» and SC-02.02 «ок» (returned); SC-03 marked «ок» in
 * the draft but never sent.
 */
async function answeredV1() {
  const h = await harness();
  await h.writeEpisode(ALL.map((id) => cardOf(id)));
  const v1 = (await h.service.submit(submitInput(), tok)).review.reviewId;
  await h.service.saveDraft(CH, v1, {
    stamp: null,
    marks: [...SC01.map((shotId) => ({ shotId, verdict: "ok" as const })), { shotId: "SC-02.01", verdict: "return" as const, comment: "darker" }, { shotId: "SC-02.02", verdict: "ok" as const }, { shotId: "SC-03.01", verdict: "ok" as const }],
  });
  h.tick();
  await h.service.send(CH, v1, { sceneIds: ["SC-01"], approve: true }, "owner");
  h.tick();
  await h.service.send(CH, v1, { sceneIds: ["SC-02"] }, "owner");
  h.tick();
  return { h, v1 };
}

async function submitVersion(h: Awaited<ReturnType<typeof harness>>, cards: Array<Record<string, unknown>>, frames = false) {
  await h.writeEpisode(cards, CARDS, frames);
  h.tick();
  return (await h.service.submit(submitInput(), tok)).review;
}

test("AC-SR-25c: the same hash carries «ок · из v1»; changed text, a changed frame, a returned shot and an unsent draft carry nothing", async () => {
  const { h } = await answeredV1();
  // The frame of SC-01.03 is replaced by another picture (another size, so the hash cache cannot hold the old one).
  await writeFile(path.join(h.ws, SHOTS_DIR, "SC-01.03.png"), png(40));
  const v2 = await submitVersion(h, ALL.map((id) => (id === "SC-01.02" ? cardOf(id, { note: "SC-01.02 note, reworded" }) : cardOf(id))));
  assert.equal(v2.version, 2);
  const view = await h.service.ownerGet(CH, v2.reviewId);
  assert.deepEqual(carriedOf(view), {
    "SC-01.01": 1, // unchanged, sent «ок» in v1
    "SC-01.02": null, // its text changed
    "SC-01.03": null, // its frame changed
    "SC-02.01": null, // sent «вернуть» in v1
    "SC-02.02": 1, // unchanged, sent «ок» in v1 (its scene was returned, the shot itself was «ок»)
    "SC-03.01": null, // only an unsent draft «ок» in v1
  });
  // A carried shot has no mark of the owner's own: his draft stays empty until he acts.
  assert.ok(view.shots.every((s) => s.mark === null));
  assert.equal(view.firstUnseenShotId, "SC-01.02", "the review opens on the first shot that is not carried over");
});

test("AC-SR-25c: another episode's or another channel's «ок» on the same content carries nothing", async () => {
  const h = await harness();
  const cards = SC01.map((id) => cardOf(id));
  // EP-02 v1 in this channel and EP-01 v1 in the other channel, both sent all «ок», on exactly this content.
  await h.writeEpisode(cards);
  const ep2 = (await h.service.submit(submitInput({ episodeId: "EP-02" }), tok)).review.reviewId;
  await h.service.saveDraft(CH, ep2, { stamp: null, marks: SC01.map((shotId) => ({ shotId, verdict: "ok" as const })) });
  await h.service.send(CH, ep2, { all: true }, "owner");
  await mkdir(path.join(h.other, "99 Data Exchange", "To Producer"), { recursive: true });
  for (const id of SC01) await writeFile(path.join(h.other, SHOTS_DIR, `${id}.png`), png(32));
  await writeFile(path.join(h.other, CARDS), JSON.stringify(cards));
  const other = (await h.service.submit(submitInput({ channelId: OTHER }), tok)).review.reviewId;
  await h.service.saveDraft(OTHER, other, { stamp: null, marks: SC01.map((shotId) => ({ shotId, verdict: "ok" as const })) });
  await h.service.send(OTHER, other, { all: true }, "owner");
  // EP-01 v1 here (other text), then EP-01 v2 with exactly the content answered elsewhere.
  await submitVersion(h, SC01.map((id) => cardOf(id, { note: `${id} first draft` })));
  const v2 = await submitVersion(h, cards);
  assert.equal(v2.version, 2);
  assert.deepEqual(carriedOf(await h.service.ownerGet(CH, v2.reviewId)), { "SC-01.01": null, "SC-01.02": null, "SC-01.03": null });
});

test("AC-SR-25c: v1 -> v2 -> v3 uses the latest sent answer: «вернуть» in v2 ends a v1 «ок»; a v2 «ок» carries «из v2»", async () => {
  const { h } = await answeredV1();
  const v2 = await submitVersion(h, SC01.map((id) => cardOf(id)));
  assert.deepEqual(carriedOf(await h.service.ownerGet(CH, v2.reviewId)), { "SC-01.01": 1, "SC-01.02": 1, "SC-01.03": 1 });
  // The owner changes his mind on SC-01.02 in v2 and sends the scene: the two carried shots go out «ок».
  await h.service.saveDraft(CH, v2.reviewId, { stamp: null, marks: [{ shotId: "SC-01.02", verdict: "return", comment: "too long" }] });
  const { decision } = await h.service.send(CH, v2.reviewId, { sceneIds: ["SC-01"] }, "owner");
  assert.equal(decision.scenes[0].status, "returned");
  assert.deepEqual(decision.scenes[0].shots.map((s) => [s.shotId, s.verdict]), [["SC-01.01", "ok"], ["SC-01.02", "return"], ["SC-01.03", "ok"]]);
  const v3 = await submitVersion(h, SC01.map((id) => cardOf(id)));
  assert.equal(v3.version, 3);
  assert.deepEqual(carriedOf(await h.service.ownerGet(CH, v3.reviewId)), { "SC-01.01": 2, "SC-01.02": null, "SC-01.03": 2 });
});

test("AC-SR-25c: «Одобрить сцену» confirms a scene of only carried-over shots (approved, every shot «ок»); nothing is sent by itself", async () => {
  const { h, v1 } = await answeredV1();
  // The unchanged file again needs v1 withdrawn first (a pending duplicate is refused); v1's sent scenes stay decided and carry.
  await h.service.withdraw({ channelId: CH, reviewId: v1 });
  const v2 = await submitVersion(h, ALL.map((id) => cardOf(id)));
  assert.equal((await h.service.get({ channelId: CH, reviewId: v2.reviewId })).scenes.find((s) => s.sceneId === "SC-01")?.status, "pending");
  const { decision } = await h.service.send(CH, v2.reviewId, { sceneIds: ["SC-01"], approve: true }, "owner");
  assert.equal(decision.scenes[0].status, "approved");
  assert.deepEqual(decision.scenes[0].shots.map((s) => [s.shotId, s.verdict, s.comment]), SC01.map((id) => [id, "ok", null]));
  // SC-02 has a carried «ок» and a shot returned in v1 (unseen now): «Одобрить сцену» refuses, as for any scene not all «ок».
  const error = await h.service.send(CH, v2.reviewId, { sceneIds: ["SC-02"], approve: true }, "owner").then(() => null, (e) => e);
  assert.equal(error?.code, "script_review_scene_not_all_ok");
  assert.deepEqual(error.details.notOk, ["SC-02.01"]);
});

test("AC-SR-25c: the owner can change a carried-over mark before sending; clearing his own mark brings the carried «ок» back", async () => {
  const { h } = await answeredV1();
  const v2 = (await submitVersion(h, SC01.map((id) => cardOf(id)))).reviewId;
  const saved = await h.service.saveDraft(CH, v2, { stamp: null, marks: [{ shotId: "SC-01.01", verdict: "return", comment: "cut earlier" }] });
  let view = await h.service.ownerGet(CH, v2);
  const changed = view.shots.find((s) => s.shotId === "SC-01.01");
  assert.equal(changed?.mark?.verdict, "return", "his own mark wins over the carried one");
  const cleared = await h.service.saveDraft(CH, v2, { stamp: saved.draftStamp, marks: [{ shotId: "SC-01.01", verdict: null }] });
  assert.deepEqual(cleared.marks, []);
  view = await h.service.ownerGet(CH, v2);
  assert.equal(view.shots.find((s) => s.shotId === "SC-01.01")?.mark, null);
  assert.equal(view.shots.find((s) => s.shotId === "SC-01.01")?.carriedFromVersion, 1);
});

test("AC-SR-25c: «Отправить серию» picks scenes by the owner's own marks only; carried shots in a chosen scene go out «ок»", async () => {
  const { h, v1 } = await answeredV1();
  await h.service.withdraw({ channelId: CH, reviewId: v1 });
  const v2 = (await submitVersion(h, ALL.map((id) => cardOf(id)))).reviewId;
  // Nothing of his own yet: SC-01 is all carried, SC-02 half carried -- neither is swept out.
  const nothing = await h.service.send(CH, v2, { all: true }, "owner").then(() => null, (e) => e);
  assert.equal(nothing?.code, "script_review_nothing_to_send");
  await h.service.saveDraft(CH, v2, { stamp: null, marks: [{ shotId: "SC-02.01", verdict: "ok" }] });
  const { decision } = await h.service.send(CH, v2, { all: true }, "owner");
  assert.deepEqual(decision.scenes.map((s) => [s.sceneId, s.status]), [["SC-02", "approved"]]);
  assert.deepEqual(decision.scenes[0].shots.map((s) => [s.shotId, s.verdict]), [["SC-02.01", "ok"], ["SC-02.02", "ok"]]);
  const after = await h.service.get({ channelId: CH, reviewId: v2 });
  assert.deepEqual(after.scenes.map((s) => [s.sceneId, s.status]), [["SC-01", "pending"], ["SC-02", "approved"], ["SC-03", "pending"]]);
});

test("AC-SR-25c: a carried «ок» needs this computer's frame -- with the frame gone here the shot is unseen and a send reports it so", async () => {
  const { h } = await answeredV1();
  const v2 = (await submitVersion(h, SC01.map((id) => cardOf(id)))).reviewId;
  await rm(path.join(h.ws, SHOTS_DIR, "SC-01.01.png"));
  const view = await h.service.ownerGet(CH, v2);
  assert.equal(view.shots.find((s) => s.shotId === "SC-01.01")?.frame, "missing");
  assert.deepEqual(carriedOf(view), { "SC-01.01": null, "SC-01.02": 1, "SC-01.03": 1 });
  const { decision } = await h.service.send(CH, v2, { sceneIds: ["SC-01"] }, "owner");
  assert.deepEqual(decision.scenes[0].shots.map((s) => [s.shotId, s.verdict]), [["SC-01.01", "unseen"], ["SC-01.02", "ok"], ["SC-01.03", "ok"]]);
  assert.equal(decision.scenes[0].status, "returned");
});
