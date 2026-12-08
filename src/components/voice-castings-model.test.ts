import assert from "node:assert/strict";
import test from "node:test";
import { castingOf, variantOf } from "@/test-support/voice-castings-screen-fixtures";
import { audioSrcOf, decisionBody, durationLabel, errorTextKeyOf, pauseOthers, pickedVariantOf, pickReady, returnReady } from "./voice-castings-model";

// BL-296 (VOICE_CASTING_REVIEW_PLAN.md §3/§4, AC-VC-08/09/14): when the owner's two answers can be sent and what they carry -- a pick
// names exactly one variant whose file here is the submitted one (a comment optional); a return needs words and carries no variant.

test("AC-VC-14: «Отправить выбор» needs a pending casting, a chosen variant of it, and that variant's file OK here", () => {
  const casting = castingOf({}, [variantOf(0), variantOf(1, { file: "changed" }), variantOf(2, { file: "missing" })]);
  assert.equal(pickReady(casting, null), false);
  assert.equal(pickReady(casting, "v1"), true);
  assert.equal(pickReady(casting, "v2"), false);
  assert.equal(pickReady(casting, "v3"), false);
  assert.equal(pickReady(casting, "v9"), false);
  assert.equal(pickReady(castingOf({ status: "picked", pickedVariantId: "v1" }), "v1"), false);
});

test("AC-VC-09/14: «Вернуть» needs a pending casting and a comment that is not only spaces", () => {
  assert.equal(returnReady(castingOf(), ""), false);
  assert.equal(returnReady(castingOf(), "   \n"), false);
  assert.equal(returnReady(castingOf(), "моложе"), true);
  assert.equal(returnReady(castingOf({ status: "returned" }), "моложе"), false);
});

test("AC-VC-08/09: the answer's body -- a pick names one variant (comment trimmed or null); a return carries its comment and no variant", () => {
  assert.deepEqual(decisionBody("pick", "v2", "  теплее "), { action: "pick", variantId: "v2", comment: "теплее" });
  assert.deepEqual(decisionBody("pick", "v1", "  "), { action: "pick", variantId: "v1", comment: null });
  assert.deepEqual(decisionBody("return", "v2", " моложе "), { action: "return", comment: "моложе" });
});

test("AC-VC-14: the player's address is the owner's audio route; durations read m:ss; the picked variant is found by id", () => {
  assert.equal(audioSrcOf("/api/channels/UC_x/voice-castings", "vc_1", "v2"), "/api/channels/UC_x/voice-castings/vc_1/variants/v2/audio");
  assert.deepEqual([durationLabel(14.4), durationLabel(14.5), durationLabel(75), durationLabel(0)], ["0:14", "0:15", "1:15", "0:00"]);
  assert.equal(pickedVariantOf(castingOf({ status: "picked", pickedVariantId: "v2" }))?.letter, "B");
  assert.equal(pickedVariantOf(castingOf()), null);
});

test("a refused answer: known codes have their own words; anything else the generic line with the server's message", () => {
  assert.deepEqual(errorTextKeyOf({ error: "voice_casting_not_pending" }, 409), { key: "voiceCastings.error.notPending" });
  assert.deepEqual(errorTextKeyOf({ error: "voice_casting_file_changed" }, 409), { key: "voiceCastings.error.fileChanged" });
  assert.deepEqual(errorTextKeyOf({ error: "voice_casting_file_missing" }, 409), { key: "voiceCastings.error.fileMissing" });
  assert.deepEqual(errorTextKeyOf({ error: "validation_failed", message: "Invalid" }, 400), { key: "voiceCastings.error.generic", params: { message: "Invalid" } });
  assert.deepEqual(errorTextKeyOf({ error: "toString" }, 400), { key: "voiceCastings.error.generic", params: { message: "toString" } });
  assert.deepEqual(errorTextKeyOf({}, 500), { key: "voiceCastings.error.generic", params: { message: "500" } });
});

test("AC-VC-14: one plays at a time -- starting a player pauses every other playing one and leaves itself playing", () => {
  const player = (paused: boolean) => ({ paused, pauses: 0, pause() { this.paused = true; this.pauses += 1; } });
  const a = player(false);
  const b = player(true);
  const c = player(false);
  pauseOthers([a, b, c], c);
  assert.deepEqual([a.paused, a.pauses, b.pauses, c.paused, c.pauses], [true, 1, 0, false, 0]);
});
