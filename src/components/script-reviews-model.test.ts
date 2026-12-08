import assert from "node:assert/strict";
import test from "node:test";
import {
  canApproveScene,
  canSendScene,
  errorTextKeyOf,
  NETWORK_ERROR,
  isTypingTarget,
  movedIndex,
  okBlockOf,
  pickReview,
  returnReady,
  sceneGroupsOf,
  seriesSendOf,
  shotKeyAction,
  shotStatusOf,
  startIndexOf,
  textPreviewOf,
  unsavedCommentsOf,
} from "./script-reviews-model";
import { episodeOf, reviewOf, shotOf } from "@/test-support/script-reviews-screen-fixtures";

// BL-295 (SCRIPT_SHOT_REVIEW_PLAN.md §4, AC-SR-19/20/26/27/29; the owner-confirmed shape relayed by the Producer 2026-12-08). Expected
// values are written by hand from the plan and the brief, not read off the implementation.

test("AC-SR-27: ← / → move to the previous / next shot, Home / End to the first / last; nothing else moves", () => {
  const key = (k: string) => shotKeyAction({ key: k, typing: false, modifier: false, blocked: false });
  assert.deepEqual(key("ArrowLeft"), { type: "move", to: "previous" });
  assert.deepEqual(key("ArrowRight"), { type: "move", to: "next" });
  assert.deepEqual(key("Home"), { type: "move", to: "first" });
  assert.deepEqual(key("End"), { type: "move", to: "last" });
  for (const other of ["ArrowUp", "ArrowDown", "Enter", " ", "a", "PageDown", "Escape"]) assert.equal(key(other), null, other);
});

test("AC-SR-27: while the comment field has focus the arrows move the caret, not the shot; a modifier or an open list / confirmation blocks too", () => {
  for (const k of ["ArrowLeft", "ArrowRight", "Home", "End"]) {
    assert.equal(shotKeyAction({ key: k, typing: true, modifier: false, blocked: false }), null, `${k} typing`);
    assert.equal(shotKeyAction({ key: k, typing: false, modifier: true, blocked: false }), null, `${k} modifier`);
    assert.equal(shotKeyAction({ key: k, typing: false, modifier: false, blocked: true }), null, `${k} blocked`);
  }
  assert.equal(isTypingTarget({ tagName: "TEXTAREA" }), true);
  assert.equal(isTypingTarget({ tagName: "input" }), true);
  assert.equal(isTypingTarget({ tagName: "SELECT" }), true);
  assert.equal(isTypingTarget({ tagName: "DIV", isContentEditable: true }), true);
  assert.equal(isTypingTarget({ tagName: "BUTTON" }), false);
  assert.equal(isTypingTarget({ tagName: "BODY" }), false);
  assert.equal(isTypingTarget(null), false);
});

test("moving stays inside the review: no shot before the first or after the last", () => {
  assert.equal(movedIndex(0, 516, "previous"), 0);
  assert.equal(movedIndex(0, 516, "next"), 1);
  assert.equal(movedIndex(515, 516, "next"), 515);
  assert.equal(movedIndex(37, 516, "first"), 0);
  assert.equal(movedIndex(37, 516, "last"), 515);
  assert.equal(movedIndex(3, 0, "next"), 0);
});

test("AC-SR-26: a review opens on its first unseen shot (the module's choice), else on the first shot", () => {
  const shots = [shotOf("SC-01.01"), shotOf("SC-01.02"), shotOf("SC-01.03")];
  assert.equal(startIndexOf({ shots, firstUnseenShotId: "SC-01.03" }), 2);
  assert.equal(startIndexOf({ shots, firstUnseenShotId: null }), 0);
  assert.equal(startIndexOf({ shots, firstUnseenShotId: "SC-09.99" }), 0);
});

test("the list chip of a shot: «не смотрел» without a mark, «ок», «комментарий» for «вернуть», «отправлено» once its scene is sent", () => {
  assert.equal(shotStatusOf(shotOf("A")), "unseen");
  assert.equal(shotStatusOf(shotOf("A", { mark: { shotId: "A", verdict: "ok", comment: null, updatedAt: "t" } })), "ok");
  assert.equal(shotStatusOf(shotOf("A", { mark: { shotId: "A", verdict: "return", comment: "x", updatedAt: "t" } })), "comment");
  assert.equal(shotStatusOf(shotOf("A", { sent: { shotId: "A", verdict: "ok", comment: null, contentHash: "h", imageless: false, start: null, text: null } })), "sent");
});

const ok = (id: string) => shotOf(id, { mark: { shotId: id, verdict: "ok", comment: null, updatedAt: "t" } });
const commented = (id: string) => shotOf(id, { mark: { shotId: id, verdict: "return", comment: "дольше", updatedAt: "t" } });

test("AC-SR-19: «Одобрить сцену» only when every shot of the scene is «ок» -- not with one unseen, not with one commented", () => {
  const allOk = sceneGroupsOf(reviewOf([ok("SC-01.01"), ok("SC-01.02"), ok("SC-01.03")]));
  assert.equal(canApproveScene(allOk[0]), true);
  const oneUnseen = sceneGroupsOf(reviewOf([ok("SC-01.01"), shotOf("SC-01.02"), ok("SC-01.03")]));
  assert.equal(canApproveScene(oneUnseen[0]), false);
  const oneCommented = sceneGroupsOf(reviewOf([ok("SC-01.01"), commented("SC-01.02"), ok("SC-01.03")]));
  assert.equal(canApproveScene(oneCommented[0]), false);
  // «Отправить сцену» works on a waiting scene as it is (unseen shots are reported as unseen).
  assert.equal(canSendScene(oneUnseen[0]), true);
});

test("AC-SR-20 / AC-SR-24: a sent or withdrawn scene is read-only -- no approve, no send, no «ок», no «вернуть»", () => {
  for (const status of ["approved", "returned", "withdrawn"] as const) {
    const [group] = sceneGroupsOf(reviewOf([ok("SC-01.01")], { "SC-01": status }));
    assert.equal(group.readOnly, true, status);
    assert.equal(canApproveScene(group), false, status);
    assert.equal(canSendScene(group), false, status);
    assert.equal(okBlockOf({ frame: "ok" }, group.readOnly, ""), "read_only", status);
    assert.equal(returnReady("комментарий", group.readOnly), false, status);
  }
});

test("AC-SR-11/17/18: «ок» needs the submitted frame here (a shot with no frame at submit is «ок» on its text) and an empty comment; «вернуть» needs a comment ≤ 2000", () => {
  assert.equal(okBlockOf({ frame: "ok" }, false, ""), null);
  assert.equal(okBlockOf({ frame: "none" }, false, ""), null);
  assert.equal(okBlockOf({ frame: "changed" }, false, ""), "frame_changed");
  assert.equal(okBlockOf({ frame: "missing" }, false, ""), "frame_missing");
  assert.equal(okBlockOf({ frame: "ok" }, false, "  убрать прохожего "), "has_comment");
  assert.equal(okBlockOf({ frame: "ok" }, false, "   "), null);
  assert.equal(returnReady("", false), false);
  assert.equal(returnReady("   \n ", false), false);
  assert.equal(returnReady("дольше держать", false), true);
  assert.equal(returnReady("x".repeat(2000), false), true);
  assert.equal(returnReady("x".repeat(2001), false), false);
});

test("scenes in order of first appearance, shots in array order with their review index, progress counted per scene", () => {
  const groups = sceneGroupsOf(reviewOf([ok("SC-02.01"), shotOf("SC-01.01"), commented("SC-02.02"), ok("SC-01.02")]));
  assert.deepEqual(
    groups.map((g) => [g.sceneId, g.shots.map((s) => [s.shot.shotId, s.index]), g.counts]),
    [
      ["SC-02", [["SC-02.01", 0], ["SC-02.02", 2]], { total: 2, ok: 1, carried: 0, comment: 1, unseen: 0 }],
      ["SC-01", [["SC-01.01", 1], ["SC-01.02", 3]], { total: 2, ok: 1, carried: 0, comment: 0, unseen: 1 }],
    ]
  );
});

test("AC-SR-22: «Отправить серию» carries every waiting scene with at least one mark -- not a sent one, not one without marks", () => {
  const review = reviewOf([ok("SC-01.01"), shotOf("SC-01.02"), shotOf("SC-02.01"), commented("SC-03.01"), ok("SC-03.02"), ok("SC-04.01")], { "SC-04": "approved" });
  assert.deepEqual(seriesSendOf(sceneGroupsOf(review)), { scenes: ["SC-01", "SC-03"], ok: 2, comment: 1, unseen: 1 });
});

// Stage 3 (plan §7 item 3, AC-SR-25c, open question 7): a carried-over «ок» shows «ок · из v<n>», counts as «ок» for «Одобрить
// сцену» (that button is the confirmation), yields to the owner's own mark, and never makes «Отправить серию» pick a scene by itself.
const carried = (id: string, version = 1) => shotOf(id, { carriedFromVersion: version });

test("AC-SR-25c: a carried-over «ок» is its own chip while he has no mark; his mark or a send wins over it", () => {
  assert.equal(shotStatusOf(carried("A")), "carried");
  assert.equal(shotStatusOf({ ...carried("A"), mark: { shotId: "A", verdict: "return", comment: "x", updatedAt: "2026-12-08T10:00:00.000Z" } }), "comment");
  assert.equal(shotStatusOf({ ...carried("A"), mark: { shotId: "A", verdict: "ok", comment: null, updatedAt: "2026-12-08T10:00:00.000Z" } }), "ok");
  assert.equal(shotStatusOf(shotOf("A")), "unseen");
});

test("AC-SR-25c: a scene of only carried-over shots can be approved; one changed (unseen) shot blocks «Одобрить сцену»", () => {
  const [allCarried, oneChanged] = sceneGroupsOf(reviewOf([carried("SC-01.01"), carried("SC-01.02", 2), carried("SC-02.01"), shotOf("SC-02.02")]));
  assert.deepEqual(allCarried.counts, { total: 2, ok: 2, carried: 2, comment: 0, unseen: 0 });
  assert.equal(canApproveScene(allCarried), true);
  assert.deepEqual(oneChanged.counts, { total: 2, ok: 1, carried: 1, comment: 0, unseen: 1 });
  assert.equal(canApproveScene(oneChanged), false);
});

test("AC-SR-25c: «Отправить серию» picks scenes by his own marks only; carried shots of a picked scene count as «ок»", () => {
  const review = reviewOf([carried("SC-01.01"), carried("SC-01.02"), carried("SC-02.01"), ok("SC-02.02"), shotOf("SC-02.03")]);
  assert.deepEqual(seriesSendOf(sceneGroupsOf(review)), { scenes: ["SC-02"], ok: 2, comment: 0, unseen: 1 });
  assert.deepEqual(seriesSendOf(sceneGroupsOf(reviewOf([carried("SC-01.01")]))), { scenes: [], ok: 0, comment: 0, unseen: 0 });
});

test("AC-SR-29: 516 shots in 22 scenes form 22 groups holding all 516 shots -- no cap", () => {
  const groups = sceneGroupsOf(episodeOf(516, 22));
  assert.equal(groups.length, 22);
  assert.equal(groups.reduce((n, g) => n + g.shots.length, 0), 516);
  assert.equal(groups.at(-1)?.shots.at(-1)?.index, 515);
});

test("a list row's preview: the first line, else the action, else the note on one line; nothing for a shot without text", () => {
  assert.equal(textPreviewOf(shotOf("A", { textMode: "structured", lines: [{ speaker: "PLAYER-A", text: "Go\nnow", kind: null, delivery: null }] })), "Go now");
  assert.equal(textPreviewOf(shotOf("A", { textMode: "structured", lines: [], action: "runs" })), "runs");
  assert.equal(textPreviewOf(shotOf("A", { textMode: "note", note: "PLAYER-A: hi\n[action] runs" })), "PLAYER-A: hi [action] runs");
  assert.equal(textPreviewOf(shotOf("A", { textMode: "none", note: null })), "");
  assert.equal(textPreviewOf(shotOf("A", { textMode: "note", note: "x".repeat(200) }), 10), `${"x".repeat(9)}…`);
});

test("the tab shows the chosen review while it exists, else the first waiting one, else the first", () => {
  const list = [
    { reviewId: "a", status: "answered" as const },
    { reviewId: "b", status: "pending" as const },
  ];
  assert.equal(pickReview(list, "a"), "a");
  assert.equal(pickReview(list, "gone"), "b");
  assert.equal(pickReview(list, null), "b");
  assert.equal(pickReview([{ reviewId: "a", status: "answered" }], null), "a");
  assert.equal(pickReview([], null), null);
});

test("a comment typed but not saved with «вернуть» (or edited after) holds the send: the shot is named; a saved, cleared or untouched field is not", () => {
  const groups = sceneGroupsOf(
    reviewOf([commented("SC-01.01"), ok("SC-01.02"), shotOf("SC-01.03"), shotOf("SC-01.04"), commented("SC-02.01")], { "SC-02": "returned" })
  );
  // SC-01.01 saved «дольше» and the field shows it; SC-01.02 «ок» with an empty field; SC-01.03 typed, not saved; SC-01.04 untouched;
  // SC-02.01 typed in a sent scene (read-only, nothing to send).
  assert.deepEqual(unsavedCommentsOf(groups, { "SC-01.01": " дольше ", "SC-01.02": "", "SC-01.03": "убрать прохожего", "SC-02.01": "x" }), ["SC-01.03"]);
  assert.deepEqual(unsavedCommentsOf(groups, { "SC-01.01": "дольше держать" }), ["SC-01.01"]);
  assert.deepEqual(unsavedCommentsOf(groups, { "SC-01.02": "но фон темнее" }), ["SC-01.02"]);
  assert.deepEqual(unsavedCommentsOf(groups, {}), []);
});

// BL-295 review fix 6: no English word inside a translated message -- a request with no answer shows its own translated text.
test("review fix 6: no answer -> the no-connection text (no server word in it); a known code -> its text; else the generic text with the message", () => {
  assert.deepEqual(errorTextKeyOf({ error: NETWORK_ERROR }, 0), { key: "scriptReviews.error.network" });
  assert.deepEqual(errorTextKeyOf({ error: "script_review_scene_already_sent", message: "Scene SC-01 was already sent" }, 409), { key: "scriptReviews.error.alreadySent" });
  assert.deepEqual(errorTextKeyOf({ error: "script_review_workspace_unavailable", message: "no folder" }, 409), { key: "scriptReviews.error.generic", params: { message: "no folder" } });
  assert.deepEqual(errorTextKeyOf({}, 500), { key: "scriptReviews.error.generic", params: { message: "500" } });
  assert.deepEqual(errorTextKeyOf({ error: "toString" }, 400), { key: "scriptReviews.error.generic", params: { message: "toString" } });
});
