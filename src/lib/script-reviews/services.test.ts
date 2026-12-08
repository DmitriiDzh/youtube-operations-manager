import assert from "node:assert/strict";
import { appendFile, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { CARDS, CH, OTHER, SHOTS_DIR, cardOf, codeOf, harness, png } from "@/test-support/script-reviews-harness";

// BL-295 (SCRIPT_SHOT_REVIEW_PLAN.md §2-§5, AC-SR-10..25b). Expected outcomes written by hand from the plan's acceptance criteria;
// negatives and boundaries first where the plan names them. Real files in a temporary root; no real database, no network.

const SC01 = ["SC-01.01", "SC-01.02", "SC-01.03"];
const SC02 = ["SC-02.01", "SC-02.02", "SC-02.03", "SC-02.04", "SC-02.05"];
const SC03 = ["SC-03.01", "SC-03.02"];
const episode = () => [...SC01, ...SC02, ...SC03].map((id) => cardOf(id));
const submitInput = (extra: Record<string, unknown> = {}) => ({ channelId: CH, episodeId: "EP-01", source: { kind: "shot_cards", path: CARDS }, ...extra });
const tok = { tokenId: "producer-token" };

async function submitted(extraCards?: Array<Record<string, unknown>>) {
  const h = await harness();
  await h.writeEpisode(extraCards ?? episode());
  const result = await h.service.submit(submitInput(), tok);
  return { h, result, reviewId: result.review.reviewId };
}

// --- submit --------------------------------------------------------------------------------------------------------------------

test("submit: every shot in file order, scenes in order of first appearance, version 1, YTM's copy under From YTM; the Producer's file untouched", async () => {
  const { h, result, reviewId } = await submitted();
  assert.equal(result.replayed, false);
  assert.deepEqual(result.ignoredFields, []);
  assert.deepEqual(result.missingImages, []);
  assert.equal(result.review.version, 1);
  assert.equal(result.review.status, "pending");
  assert.equal(result.review.shotCount, 10);
  assert.deepEqual(result.review.scenes.map((s) => [s.sceneId, s.shots, s.status]), [["SC-01", 3, "pending"], ["SC-02", 5, "pending"], ["SC-03", 2, "pending"]]);
  assert.equal(result.review.copy.path, `99 Data Exchange/From YTM/script-reviews/${reviewId}/cards.json`);
  const copy = JSON.parse(await readFile(path.join(h.ws, result.review.copy.path), "utf8"));
  assert.deepEqual(copy.shots.map((s: { shotId: string }) => s.shotId), [...SC01, ...SC02, ...SC03]);
  assert.equal(JSON.parse(await readFile(path.join(h.ws, CARDS), "utf8")).length, 10);
  assert.equal(result.review.source.path, CARDS);
  assert.match(result.review.source.sha256, /^[0-9a-f]{64}$/);
});

test("AC-SR-10: a frame path escaping the channel folder refuses the whole submit (path_outside, naming the shot); nothing stored, no copy", async () => {
  const h = await harness();
  await h.writeEpisode(episode());
  await writeFile(path.join(h.other, SHOTS_DIR, "x.png"), png(32));
  await writeFile(path.join(h.root, "outside.png"), png(32));
  await symlink(path.join(h.root, "outside.png"), path.join(h.ws, SHOTS_DIR, "link-out.png"));
  await symlink(path.join(h.other, SHOTS_DIR), path.join(h.ws, "other-shots"));
  const cases: Array<[string, string]> = [
    ["../06 Other/x.png", "SC-01.02"],
    [path.join(h.root, "outside.png"), "SC-01.02"],
    [`${SHOTS_DIR}/link-out.png`, "SC-01.02"],
    ["other-shots/x.png", "SC-01.02"],
    ["other-shots/not-there.png", "SC-01.02"],
  ];
  for (const [imagePath, shot] of cases) {
    const cards = episode().map((c) => (c.shot === shot ? { ...c, imagePath } : c));
    await writeFile(path.join(h.ws, CARDS), JSON.stringify(cards));
    const error = await h.service.submit(submitInput(), tok).then(
      () => null,
      (e) => e
    );
    assert.equal(error?.code, "script_review_path_outside", imagePath);
    assert.equal(error.details.shot, shot, imagePath);
  }
  assert.deepEqual(h.snap(CH).reviews, {});
  assert.deepEqual(await readdir(path.join(h.ws, "99 Data Exchange", "From YTM", "script-reviews")).catch(() => []), []);
});

test("AC-SR-10: a source path escaping the channel folder is path_outside; a missing source is file_unavailable", async () => {
  const h = await harness();
  await writeFile(path.join(h.other, "cards.json"), JSON.stringify(episode()));
  assert.equal(await codeOf(h.service.submit(submitInput({ source: { kind: "shot_cards", path: "../06 Other/cards.json" } }), tok)), "script_review_path_outside");
  assert.equal(await codeOf(h.service.submit(submitInput({ source: { kind: "shot_cards", path: "99 Data Exchange/To Producer/none.json" } }), tok)), "script_review_file_unavailable");
});

test("AC-SR-11: one PNG missing -> the submit succeeds with missingImages; «ок» on it is text-only and the send marks it imageless", async () => {
  const h = await harness();
  await h.writeEpisode(episode());
  await rm(path.join(h.ws, SHOTS_DIR, "SC-01.03.png"));
  const result = await h.service.submit(submitInput(), tok);
  assert.deepEqual(result.missingImages, ["SC-01.03"]);
  const reviewId = result.review.reviewId;
  const view = await h.service.ownerGet(CH, reviewId);
  assert.equal(view.shots.find((s) => s.shotId === "SC-01.03")?.frame, "none");
  assert.equal(await h.service.shotImage(CH, reviewId, "SC-01.03"), null);
  await h.service.saveDraft(CH, reviewId, { stamp: null, marks: SC01.map((shotId) => ({ shotId, verdict: "ok" })) });
  const { decision } = await h.service.send(CH, reviewId, { sceneIds: ["SC-01"], approve: true }, "owner");
  assert.deepEqual(decision.scenes[0].shots.map((s) => [s.shotId, s.verdict, s.imageless]), [["SC-01.01", "ok", false], ["SC-01.02", "ok", false], ["SC-01.03", "ok", true]]);
  assert.equal(decision.scenes[0].status, "approved");
});

test("AC-SR-12: a .png that is a JPEG, a .png that is text, and a frame that is not .png/.jpg each refuse image_invalid naming the shot", async () => {
  const h = await harness();
  await h.writeEpisode(episode());
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, ...Array(64).fill(0)]);
  for (const [name, bytes] of [["SC-02.02.png", jpeg], ["SC-02.02.png", Buffer.from("not an image")]] as const) {
    await writeFile(path.join(h.ws, SHOTS_DIR, name), bytes);
    const error = await h.service.submit(submitInput(), tok).then(() => null, (e) => e);
    assert.equal(error?.code, "script_review_image_invalid");
    assert.equal(error.details.shot, "SC-02.02");
  }
  await writeFile(path.join(h.ws, SHOTS_DIR, "SC-02.02.png"), png(32));
  await writeFile(path.join(h.ws, SHOTS_DIR, "SC-02.02.gif"), png(32));
  await writeFile(path.join(h.ws, CARDS), JSON.stringify(episode().map((c) => (c.shot === "SC-02.02" ? { ...c, imagePath: `${SHOTS_DIR}/SC-02.02.gif` } : c))));
  assert.equal(await codeOf(h.service.submit(submitInput(), tok)), "script_review_image_invalid");
  assert.deepEqual(h.snap(CH).reviews, {});
});

test("AC-SR-13: channel not available here -> CHANNEL_NOT_ACTIVE; no workspace -> workspace_unavailable; a paused device -> the gate's refusal", async () => {
  const notHere = await harness({ connected: [] });
  assert.equal(await codeOf(notHere.service.submit(submitInput(), tok)), "CHANNEL_NOT_ACTIVE");
  assert.equal(await codeOf(notHere.service.list({ channelId: CH })), "CHANNEL_NOT_ACTIVE");
  const noFolder = await harness({ workspaces: { [CH]: null } });
  assert.equal(await codeOf(noFolder.service.submit(submitInput(), tok)), "script_review_workspace_unavailable");
  const paused = await harness();
  await paused.writeEpisode(episode());
  paused.pause(true);
  assert.equal(await codeOf(paused.service.submit(submitInput(), tok)), "operation_lock_held");
  assert.deepEqual(paused.snap(CH).reviews, {});
});

test("AC-SR-14: the same requestId twice -> the same review, replayed; the same id with another source -> request_conflict", async () => {
  const h = await harness();
  await h.writeEpisode(episode());
  const first = await h.service.submit(submitInput({ requestId: "ep01-v1" }), tok);
  const again = await h.service.submit(submitInput({ requestId: "ep01-v1" }), tok);
  assert.equal(again.replayed, true);
  assert.equal(again.review.reviewId, first.review.reviewId);
  assert.equal(Object.keys(h.snap(CH).reviews).length, 1);
  assert.equal(await codeOf(h.service.submit(submitInput({ requestId: "ep01-v1", source: { kind: "text", path: CARDS } }), tok)), "script_review_request_conflict");
});

test("submit input is strict: a verdict or an unknown field cannot ride along (validation_failed)", async () => {
  const h = await harness();
  await h.writeEpisode(episode());
  assert.equal(await codeOf(h.service.submit(submitInput({ verdict: "ok" }), tok)), "validation_failed");
  assert.equal(await codeOf(h.service.submit(submitInput({ episodeId: "EP 01" }), tok)), "validation_failed");
});

test("AC-SR-25b: after SC-03 is returned a file with only SC-03 submits as v2; v1 stays as sent; the same unchanged file again -> duplicate", async () => {
  const { h, reviewId } = await submitted();
  await h.service.saveDraft(CH, reviewId, { stamp: null, marks: [{ shotId: "SC-03.01", verdict: "return", comment: "darker" }] });
  await h.service.send(CH, reviewId, { sceneIds: ["SC-03"] }, "owner");
  await writeFile(path.join(h.ws, CARDS), JSON.stringify(SC03.map((id) => cardOf(id, { note: `${id} reworked` }))));
  const v2 = await h.service.submit(submitInput(), tok);
  assert.equal(v2.review.version, 2);
  assert.deepEqual(v2.review.scenes.map((s) => s.sceneId), ["SC-03"]);
  const v1 = await h.service.get({ channelId: CH, reviewId });
  assert.equal(v1.scenes.find((s) => s.sceneId === "SC-03")?.status, "returned");
  assert.equal(await codeOf(h.service.submit(submitInput(), tok)), "script_review_duplicate");
});

test("at most 20 pending reviews per channel: the 21st -> too_many_pending", async () => {
  const h = await harness();
  for (let i = 0; i < 21; i++) {
    await h.writeEpisode([cardOf("SC-01.01", { note: `version ${i}` })]);
    const code = await codeOf(h.service.submit(submitInput({ episodeId: `EP-${i}` }), tok));
    assert.equal(code, i < 20 ? "resolved" : "script_review_too_many_pending", String(i));
  }
});

test("a text source is split into paragraphs (one group TEXT, no frames)", async () => {
  const h = await harness();
  await writeFile(path.join(h.ws, "script.md"), "# EP-01\n\nPIP: Hello.\n\n\nThe troll swings.");
  const { review } = await h.service.submit(submitInput({ source: { kind: "text", path: "script.md" } }), tok);
  assert.deepEqual(review.scenes.map((s) => [s.sceneId, s.shots]), [["TEXT", 3]]);
  const view = await h.service.ownerGet(CH, review.reviewId);
  assert.equal(view.kind, "text");
  assert.deepEqual(view.shots.map((s) => [s.shotId, s.note, s.frame]), [["P-001", "# EP-01", "none"], ["P-002", "PIP: Hello.", "none"], ["P-003", "The troll swings.", "none"]]);
  await writeFile(path.join(h.ws, "script.pdf"), "PIP: Hello.");
  assert.equal(await codeOf(h.service.submit(submitInput({ episodeId: "EP-03", source: { kind: "text", path: "script.pdf" } }), tok)), "script_review_file_unavailable");
  await writeFile(path.join(h.ws, "blank.txt"), "\n \n");
  assert.equal(await codeOf(h.service.submit(submitInput({ episodeId: "EP-02", source: { kind: "text", path: "blank.txt" } }), tok)), "script_review_empty");
});

// --- the owner -----------------------------------------------------------------------------------------------------------------

test("AC-SR-15: a review id of channel B asked under channel A is not_found and reveals nothing", async () => {
  const { h, reviewId } = await submitted();
  assert.equal(await codeOf(h.service.ownerGet(OTHER, reviewId)), "script_review_not_found");
  assert.equal(await codeOf(h.service.saveDraft(OTHER, reviewId, { stamp: null, marks: [{ shotId: "SC-01.01", verdict: "ok" }] })), "script_review_not_found");
  assert.equal(await codeOf(h.service.send(OTHER, reviewId, { all: true }, "owner")), "script_review_not_found");
  assert.equal(await codeOf(h.service.get({ channelId: OTHER, reviewId })), "script_review_not_found");
  assert.deepEqual((await h.service.ownerList(OTHER)).reviews, []);
});

test("AC-SR-16: the Producer's file overwritten after submit -> the submitted text still shows; YTM's copy changed by one byte -> refused", async () => {
  const { h, reviewId, result } = await submitted();
  await writeFile(path.join(h.ws, CARDS), JSON.stringify([cardOf("SC-09.01", { note: "a new run" })]));
  const view = await h.service.ownerGet(CH, reviewId);
  assert.equal(view.copy, "ok");
  assert.equal(view.shots[0].note, "SC-01.01 note");
  assert.equal(view.firstUnseenShotId, "SC-01.01");
  await appendFile(path.join(h.ws, result.review.copy.path), " ");
  const changed = await h.service.ownerGet(CH, reviewId);
  assert.equal(changed.copy, "changed");
  assert.deepEqual(changed.shots, []);
  assert.equal(await codeOf(h.service.saveDraft(CH, reviewId, { stamp: null, marks: [{ shotId: "SC-01.01", verdict: "return", comment: "x" }] })), "script_review_source_changed");
  assert.equal(await codeOf(h.service.send(CH, reviewId, { sceneIds: ["SC-01"] }, "owner")), "script_review_source_changed");
});

test("AC-SR-17: a frame changed after submit is not served and «ок» on it refuses image_changed; «вернуть» is allowed", async () => {
  const { h, reviewId } = await submitted();
  await writeFile(path.join(h.ws, SHOTS_DIR, "SC-01.02.png"), png(32, 0x10));
  assert.equal(await h.service.shotImage(CH, reviewId, "SC-01.02"), null);
  assert.ok(await h.service.shotImage(CH, reviewId, "SC-01.01"));
  assert.equal((await h.service.ownerGet(CH, reviewId)).shots[1].frame, "changed");
  assert.equal(await codeOf(h.service.saveDraft(CH, reviewId, { stamp: null, marks: [{ shotId: "SC-01.02", verdict: "ok" }] })), "script_review_image_changed");
  const saved = await h.service.saveDraft(CH, reviewId, { stamp: null, marks: [{ shotId: "SC-01.02", verdict: "return", comment: "the frame is wrong" }] });
  assert.deepEqual(saved.marks.map((m) => [m.shotId, m.verdict, m.comment]), [["SC-01.02", "return", "the frame is wrong"]]);
  await rm(path.join(h.ws, SHOTS_DIR, "SC-01.03.png"));
  assert.equal(await codeOf(h.service.saveDraft(CH, reviewId, { stamp: saved.draftStamp, marks: [{ shotId: "SC-01.03", verdict: "ok" }] })), "script_review_image_missing");
});

test("AC-SR-18: «вернуть» without a comment, «ок» with a comment and a 2001-character comment are refused", async () => {
  const { h, reviewId } = await submitted();
  for (const mark of [{ shotId: "SC-01.01", verdict: "return" }, { shotId: "SC-01.01", verdict: "return", comment: "   " }, { shotId: "SC-01.01", verdict: "ok", comment: "but" }, { shotId: "SC-01.01", verdict: "return", comment: "x".repeat(2001) }]) {
    assert.equal(await codeOf(h.service.saveDraft(CH, reviewId, { stamp: null, marks: [mark] })), "validation_failed", JSON.stringify(mark).slice(0, 60));
  }
  assert.equal(await codeOf(h.service.saveDraft(CH, reviewId, { stamp: null, marks: [{ shotId: "SC-01.01", verdict: "return", comment: "x".repeat(2000) }] })), "resolved");
  assert.equal(await codeOf(h.service.saveDraft(CH, reviewId, { stamp: null, marks: [{ shotId: "SC-99.01", verdict: "ok" }] })), "script_review_shot_not_found");
});

test("AC-SR-19: «Одобрить сцену» refuses while a shot is unseen or commented; with every shot «ок» it sends approved", async () => {
  const { h, reviewId } = await submitted();
  let stamp = (await h.service.saveDraft(CH, reviewId, { stamp: null, marks: [{ shotId: "SC-01.01", verdict: "ok" }, { shotId: "SC-01.02", verdict: "ok" }] })).draftStamp;
  assert.equal(await codeOf(h.service.send(CH, reviewId, { sceneIds: ["SC-01"], approve: true }, "owner")), "script_review_scene_not_all_ok");
  h.tick();
  stamp = (await h.service.saveDraft(CH, reviewId, { stamp, marks: [{ shotId: "SC-01.03", verdict: "return", comment: "no" }] })).draftStamp;
  assert.equal(await codeOf(h.service.send(CH, reviewId, { sceneIds: ["SC-01"], approve: true }, "owner")), "script_review_scene_not_all_ok");
  h.tick();
  await h.service.saveDraft(CH, reviewId, { stamp, marks: [{ shotId: "SC-01.03", verdict: "ok" }] });
  const { decision, review } = await h.service.send(CH, reviewId, { sceneIds: ["SC-01"], approve: true }, "owner");
  assert.equal(decision.scenes[0].status, "approved");
  assert.equal(review.scenes[0].status, "approved");
  assert.equal(h.notified(), 1);
  assert.equal(h.audits[0].reviewId, reviewId);
});

test("AC-SR-20: «Отправить сцену» with 2 commented and 3 unseen sends returned with those verdicts; the scene is then read-only", async () => {
  const { h, reviewId } = await submitted();
  await h.service.saveDraft(CH, reviewId, {
    stamp: null,
    marks: [
      { shotId: "SC-02.01", verdict: "return", comment: "too long" },
      { shotId: "SC-02.03", verdict: "return", comment: "wrong speaker" },
    ],
  });
  const { decision } = await h.service.send(CH, reviewId, { sceneIds: ["SC-02"] }, "owner");
  assert.equal(decision.scenes[0].status, "returned");
  assert.deepEqual(
    decision.scenes[0].shots.map((s) => [s.shotId, s.verdict, s.comment]),
    [["SC-02.01", "return", "too long"], ["SC-02.02", "unseen", null], ["SC-02.03", "return", "wrong speaker"], ["SC-02.04", "unseen", null], ["SC-02.05", "unseen", null]]
  );
  assert.deepEqual(decision.scenes[0].shots.filter((s) => s.verdict === "return").map((s) => [s.start, s.text]), [["0:02", "SC-02.01 note"], ["0:02", "SC-02.03 note"]]);
  assert.equal(await codeOf(h.service.saveDraft(CH, reviewId, { stamp: null, marks: [{ shotId: "SC-02.02", verdict: "return", comment: "late" }] })), "script_review_scene_already_sent");
  assert.equal(await codeOf(h.service.send(CH, reviewId, { sceneIds: ["SC-02"] }, "owner")), "script_review_scene_already_sent");
  const view = await h.service.ownerGet(CH, reviewId);
  assert.equal(view.shots.find((s) => s.shotId === "SC-02.01")?.sent?.comment, "too long");
});

test("AC-SR-22: «Отправить серию» sends every unsent scene with a mark in ONE record; a scene without marks stays; nothing to send refuses", async () => {
  const { h, reviewId } = await submitted();
  assert.equal(await codeOf(h.service.send(CH, reviewId, { all: true }, "owner")), "script_review_nothing_to_send");
  await h.service.saveDraft(CH, reviewId, { stamp: null, marks: [{ shotId: "SC-01.01", verdict: "ok" }, { shotId: "SC-03.02", verdict: "return", comment: "cut" }] });
  const { decision, review } = await h.service.send(CH, reviewId, { all: true }, "owner");
  assert.deepEqual(decision.scenes.map((s) => [s.sceneId, s.status]), [["SC-01", "returned"], ["SC-03", "returned"]]);
  assert.equal(Object.keys(h.snap(CH).decisions).length, 1);
  assert.deepEqual(review.scenes.map((s) => s.status), ["returned", "pending", "returned"]);
  assert.equal(review.status, "pending");
});

test("AC-SR-23: producer_script_review_get returns the deciding send's verdicts, comments and texts per shot", async () => {
  const { h, reviewId } = await submitted([cardOf("SC-01.01", { lines: [{ speaker: "PIP", text: "Wait.", kind: "dialogue", delivery: null }], start: "2:24", approx: true }), cardOf("SC-01.02")]);
  await h.service.saveDraft(CH, reviewId, { stamp: null, marks: [{ shotId: "SC-01.01", verdict: "return", comment: "louder" }, { shotId: "SC-01.02", verdict: "ok" }] });
  await h.service.send(CH, reviewId, { sceneIds: ["SC-01"] }, "owner");
  const got = await h.service.get({ channelId: CH, reviewId });
  assert.equal(got.scenes[0].status, "returned");
  assert.equal(got.scenes[0].device, "Mac");
  assert.deepEqual(got.scenes[0].shots.map((s) => [s.shotId, s.verdict, s.comment, s.text]), [["SC-01.01", "return", "louder", "PIP (dialogue): Wait."], ["SC-01.02", "ok", null, null]]);
  const sent = Object.values(h.snap(CH).decisions)[0].scenes[0].shots[0];
  assert.equal(sent.start, "≈2:24");
  assert.equal(await codeOf(h.service.get({ channelId: CH, reviewId, sceneId: "SC-77" })), "script_review_not_found");
});

test("AC-SR-24: a withdrawal after SC-01 was sent keeps SC-01 decided; the other scenes become withdrawn and cannot be marked", async () => {
  const { h, reviewId } = await submitted();
  await h.service.saveDraft(CH, reviewId, { stamp: null, marks: SC01.map((shotId) => ({ shotId, verdict: "ok" })) });
  await h.service.send(CH, reviewId, { sceneIds: ["SC-01"], approve: true }, "owner");
  h.tick();
  const { review } = await h.service.withdraw({ channelId: CH, reviewId });
  assert.deepEqual(review.scenes.map((s) => [s.sceneId, s.status]), [["SC-01", "approved"], ["SC-02", "withdrawn"], ["SC-03", "withdrawn"]]);
  assert.equal(review.status, "withdrawn");
  assert.equal(await codeOf(h.service.saveDraft(CH, reviewId, { stamp: null, marks: [{ shotId: "SC-02.01", verdict: "return", comment: "x" }] })), "script_review_not_pending");
  assert.equal(await codeOf(h.service.withdraw({ channelId: CH, reviewId })), "script_review_not_pending");
  assert.equal(await codeOf(h.service.send(CH, reviewId, { all: true }, "owner")), "script_review_nothing_to_send");
});

test("AC-SR-25: marks persist between reads; a save on an older stamp -> draft_changed; a sent scene's rows are removed, others stay", async () => {
  const { h, reviewId } = await submitted();
  const first = await h.service.saveDraft(CH, reviewId, { stamp: null, marks: [{ shotId: "SC-01.01", verdict: "ok" }, { shotId: "SC-02.01", verdict: "return", comment: "x" }] });
  const reread = await h.service.ownerGet(CH, reviewId);
  assert.equal(reread.draftStamp, first.draftStamp);
  assert.deepEqual(reread.shots.filter((s) => s.mark).map((s) => [s.shotId, s.mark?.verdict]), [["SC-01.01", "ok"], ["SC-02.01", "return"]]);
  assert.equal(reread.firstUnseenShotId, "SC-01.02");
  const second = await h.service.saveDraft(CH, reviewId, { stamp: first.draftStamp, marks: [{ shotId: "SC-01.01", verdict: null }] });
  assert.notEqual(second.draftStamp, first.draftStamp);
  assert.equal(await codeOf(h.service.saveDraft(CH, reviewId, { stamp: first.draftStamp, marks: [{ shotId: "SC-01.02", verdict: "ok" }] })), "script_review_draft_changed");
  assert.equal(await codeOf(h.service.saveDraft(CH, reviewId, { stamp: null, marks: [{ shotId: "SC-01.02", verdict: "ok" }] })), "script_review_draft_changed");
  await h.service.saveDraft(CH, reviewId, { stamp: second.draftStamp, marks: [{ shotId: "SC-01.01", verdict: "ok" }] });
  await h.service.send(CH, reviewId, { sceneIds: ["SC-01"] }, "owner");
  assert.deepEqual([...h.draftRows.values()].map((r) => r.shotId), ["SC-02.01"]);
});

test("the owner's list prunes marks of reviews that no longer wait; the badge counts pending reviews from the document only", async () => {
  const { h, reviewId } = await submitted();
  await h.service.saveDraft(CH, reviewId, { stamp: null, marks: [{ shotId: "SC-02.01", verdict: "return", comment: "x" }] });
  assert.deepEqual(await h.service.ownerWaiting(CH), { waiting: 1 });
  await h.service.withdraw({ channelId: CH, reviewId });
  // Review fix 3 (the requirement changed: the clip-reviews rule): only marks untouched for more than 60 minutes are pruned.
  h.tick(61 * 60_000);
  const listed = await h.service.ownerList(CH);
  assert.equal(listed.waiting, 0);
  assert.equal(h.draftRows.size, 0);
});

test("YTM's copy missing on this computer (the folder not synced yet): the review shows no text and cannot be marked", async () => {
  const { h, reviewId, result } = await submitted();
  await rm(path.dirname(path.join(h.ws, result.review.copy.path)), { recursive: true });
  assert.equal((await h.service.ownerGet(CH, reviewId)).copy, "missing");
  assert.equal(await codeOf(h.service.saveDraft(CH, reviewId, { stamp: null, marks: [{ shotId: "SC-01.01", verdict: "return", comment: "x" }] })), "script_review_file_unavailable");
});

test("AC-SR-03/06/07 (stage 2): each shot on the owner's screen carries its start as shown, its first speaker and which text it shows", async () => {
  const { h, reviewId } = await submitted([
    cardOf("SC-01.01", { start: "2:24", approx: true, seconds: 0.7, note: "PLAYER-A: hi\n[action] runs" }),
    cardOf("SC-01.02", { startSeconds: 144, start: undefined, lines: [{ speaker: null, text: "(тишина)", kind: "insert" }, { speaker: "PLAYER-B", text: "вперёд", delivery: "шёпотом" }] }),
    cardOf("SC-01.03", { note: "   " }),
  ]);
  const view = await h.service.ownerGet(CH, reviewId);
  assert.deepEqual(
    view.shots.map((s) => [s.shotId, s.startLabel, s.speaker, s.textMode]),
    [
      ["SC-01.01", "≈2:24", null, "note"],
      ["SC-01.02", "2:24", "PLAYER-B", "structured"],
      ["SC-01.03", "0:02", null, "none"],
    ]
  );
});
