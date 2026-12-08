import assert from "node:assert/strict";
import test from "node:test";
import type { ScriptReviewDecision, ScriptReviewRecord } from "./contracts";
import { carryOverOf, decidingSceneRecord, firstUnseenShotId, reviewStatusOf, reviewViewOf } from "./model";

// BL-295 (SCRIPT_SHOT_REVIEW_PLAN.md §3, AC-SR-21/24): a scene's decision is its EARLIEST owner send (time, then id); a later send of
// the same scene from the other computer is kept and does not count; a withdrawal counts only for scenes no send covers.

const review: ScriptReviewRecord = {
  reviewId: "scr_1",
  channelId: "UC1",
  episodeId: "EP-01",
  version: 1,
  title: null,
  note: null,
  source: { kind: "shot_cards", path: "c.json", sizeBytes: 1, sha256: "a".repeat(64) },
  copy: { path: "x/cards.json", sizeBytes: 1, sha256: "b".repeat(64) },
  shots: [
    { shotId: "SC-01.01", sceneId: "SC-01", image: { path: "a.png", sizeBytes: 1, sha256: "c".repeat(64) }, contentHash: "h1" },
    { shotId: "SC-02.01", sceneId: "SC-02", image: null, contentHash: "h2" },
    { shotId: "SC-01.02", sceneId: "SC-01", image: null, contentHash: "h3" },
  ],
  submittedAt: "2026-12-08T10:00:00.000Z",
  submittedBy: "tok",
  device: "Mac",
  requestId: null,
};

const sent = (id: string, at: string, sceneId: string, status: "approved" | "returned", by: "owner" | "producer" = "owner"): ScriptReviewDecision => ({
  id,
  reviewId: "scr_1",
  kind: by === "owner" ? "sent" : "withdrawn",
  by,
  at,
  device: id,
  scenes: by === "owner" ? [{ sceneId, status, shots: [] }] : [],
});

test("AC-SR-21: the earlier of two sends of the same scene decides, whichever arrived first; equal times fall to the smaller id", () => {
  const later = sent("s_b", "2026-12-08T11:00:00.000Z", "SC-01", "approved");
  const earlier = sent("s_c", "2026-12-08T10:30:00.000Z", "SC-01", "returned");
  assert.equal(decidingSceneRecord("scr_1", "SC-01", [later, earlier])?.id, "s_c");
  assert.equal(decidingSceneRecord("scr_1", "SC-01", [earlier, later])?.id, "s_c");
  const tieA = sent("s_a", "2026-12-08T10:30:00.000Z", "SC-01", "approved");
  assert.equal(decidingSceneRecord("scr_1", "SC-01", [earlier, tieA])?.id, "s_a");
  assert.equal(decidingSceneRecord("scr_1", "SC-02", [earlier, later]), null, "a send of SC-01 does not decide SC-02");
});

test("AC-SR-24: a withdrawal decides only scenes no send covers, even when the send came later; another review's records never count", () => {
  const withdrawal = sent("w_1", "2026-12-08T10:00:00.000Z", "", "approved", "producer");
  const lateSend = sent("s_1", "2026-12-08T12:00:00.000Z", "SC-01", "approved");
  const otherReview = { ...sent("s_x", "2026-12-08T09:00:00.000Z", "SC-02", "approved"), reviewId: "scr_2" };
  const view = reviewViewOf(review, [withdrawal, lateSend, otherReview]);
  assert.deepEqual(view.scenes.map((s) => [s.sceneId, s.status, s.shots]), [["SC-01", "approved", 2], ["SC-02", "withdrawn", 1]]);
  assert.equal(view.status, "withdrawn");
  assert.deepEqual(view.missingImages, ["SC-02.01", "SC-01.02"]);
});

test("the review's status: pending while a scene waits, answered when every scene was sent, withdrawn otherwise", () => {
  assert.equal(reviewStatusOf([{ status: "approved" }, { status: "pending" }]), "pending");
  assert.equal(reviewStatusOf([{ status: "approved" }, { status: "returned" }]), "answered");
  assert.equal(reviewStatusOf([{ status: "approved" }, { status: "withdrawn" }]), "withdrawn");
});

test("AC-SR-26 (core): the start shot is the first without a mark and not sent; the first shot when every one is", () => {
  const ids = ["a", "b", "c"];
  assert.equal(firstUnseenShotId(ids, new Set(["a"]), new Set()), "b");
  assert.equal(firstUnseenShotId(ids, new Set(["b"]), new Set(["a"])), "c");
  assert.equal(firstUnseenShotId(ids, new Set(["a", "b"]), new Set(["c"])), "a");
  assert.equal(firstUnseenShotId([], new Set(), new Set()), null);
});

// Stage 3, carry-over (plan §7 item 3, AC-SR-25c): expected values written by hand from the plan -- only an earlier version's deciding
// «ок» carries; a «вернуть», an unsent or non-deciding answer, another episode or channel never does.

const versionOf = (reviewId: string, version: number, extra: Partial<ScriptReviewRecord> = {}): ScriptReviewRecord => ({ ...review, reviewId, version, ...extra });
const answer = (id: string, reviewId: string, at: string, shots: Array<[string, "ok" | "return" | "unseen", string]>): ScriptReviewDecision => ({
  id,
  reviewId,
  kind: "sent",
  by: "owner",
  at,
  device: "Mac",
  scenes: [
    {
      sceneId: "SC-01",
      status: shots.every(([, v]) => v === "ok") ? "approved" : "returned",
      shots: shots.map(([shotId, verdict, contentHash]) => ({ shotId, verdict, comment: verdict === "return" ? "x" : null, contentHash, imageless: false, start: null, text: null })),
    },
  ],
});
const asObject = (map: Map<string, number>) => Object.fromEntries([...map.entries()].sort());

test("carry-over: the newest earlier version that answered a hash decides; «вернуть» carries nothing; `unseen` is no answer", () => {
  const v1 = versionOf("scr_v1", 1);
  const v2 = versionOf("scr_v2", 2);
  const v3 = versionOf("scr_v3", 3);
  const decisions = [
    answer("s1", "scr_v1", "2026-12-08T10:00:00.000Z", [["SC-01.01", "ok", "h1"], ["SC-01.02", "ok", "h3"], ["SC-01.03", "ok", "h4"]]),
    answer("s2", "scr_v2", "2026-12-08T11:00:00.000Z", [["SC-01.01", "ok", "h1"], ["SC-01.02", "return", "h3"], ["SC-01.03", "unseen", "h4"]]),
  ];
  assert.deepEqual(asObject(carryOverOf(v3, [v1, v2, v3], decisions)), { h1: 2, h4: 1 });
  assert.deepEqual(asObject(carryOverOf(v2, [v1, v2, v3], decisions)), { h1: 1, h3: 1, h4: 1 }, "only LOWER versions count");
  assert.deepEqual(asObject(carryOverOf(v1, [v1, v2, v3], decisions)), {});
});

test("carry-over: only a scene's deciding send counts; a later send of the same scene, a withdrawal and a pending scene never do", () => {
  const v1 = versionOf("scr_v1", 1);
  const v2 = versionOf("scr_v2", 2);
  const deciding = answer("s_a", "scr_v1", "2026-12-08T10:00:00.000Z", [["SC-01.01", "return", "h1"], ["SC-01.02", "unseen", "h3"]]);
  const later = answer("s_b", "scr_v1", "2026-12-08T12:00:00.000Z", [["SC-01.01", "ok", "h1"], ["SC-01.02", "ok", "h3"]]);
  assert.deepEqual(asObject(carryOverOf(v2, [v1, v2], [later, deciding])), {});
  const withdrawal: ScriptReviewDecision = { id: "w", reviewId: "scr_v1", kind: "withdrawn", by: "producer", at: "2026-12-08T09:00:00.000Z", device: null, scenes: [] };
  assert.deepEqual(asObject(carryOverOf(v2, [v1, v2], [withdrawal])), {});
  assert.deepEqual(asObject(carryOverOf(v2, [v1, v2], [])), {});
});

test("carry-over: within one version a «вернуть» beats an «ок» of the same hash, whatever the shot order", () => {
  const v1 = versionOf("scr_v1", 1);
  const v2 = versionOf("scr_v2", 2);
  for (const order of [["ok", "return"], ["return", "ok"]] as const) {
    const decisions = [answer("s1", "scr_v1", "2026-12-08T10:00:00.000Z", [["P-001", order[0], "same"], ["P-002", order[1], "same"]])];
    assert.deepEqual(asObject(carryOverOf(v2, [v1, v2], decisions)), {}, order.join(","));
  }
});

test("carry-over: never from another episode or another channel's review", () => {
  const v2 = versionOf("scr_v2", 2);
  const otherEpisode = versionOf("scr_e2", 1, { episodeId: "EP-02" });
  const otherChannel = versionOf("scr_c2", 1, { channelId: "UC2" });
  const decisions = [answer("s1", "scr_e2", "2026-12-08T10:00:00.000Z", [["SC-01.01", "ok", "h1"]]), answer("s2", "scr_c2", "2026-12-08T10:00:00.000Z", [["SC-01.01", "ok", "h1"]])];
  assert.deepEqual(asObject(carryOverOf(v2, [otherEpisode, otherChannel, v2], decisions)), {});
});
