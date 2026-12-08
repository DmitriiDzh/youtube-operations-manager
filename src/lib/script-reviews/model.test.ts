import assert from "node:assert/strict";
import test from "node:test";
import type { ScriptReviewDecision, ScriptReviewRecord } from "./contracts";
import { decidingSceneRecord, firstUnseenShotId, reviewStatusOf, reviewViewOf } from "./model";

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
