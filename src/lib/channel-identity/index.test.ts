import assert from "node:assert/strict";
import test from "node:test";
import { isDomainError } from "@/lib/shared-domain";
import { assertBoundChannel, isDraftChannelId, looksLikeDraftChannelId } from "./index";
import { newDraftChannelId } from "./new-id";

// BL-287 (DRAFT_CHANNEL_PLAN.md §8, ADR 0079 §1). Expected values written by hand from the plan: a draft id is
// `ytmdraft-` + 22 base64url characters, never `UC…`; anything naming a draft is refused with CHANNEL_NOT_BOUND.

const WELL_FORMED = "ytmdraft-AbCdEfGhIjKlMnOpQrSt_-";
const REAL = "UCabcdefghijklmnopqrstuv";

function refusedCode(channelId: string): string | null {
  try {
    assertBoundChannel(channelId);
    return null;
  } catch (error) {
    assert.ok(isDomainError(error));
    assert.deepEqual(error.details, { channelId });
    return error.code;
  }
}

test("AC-DC-04 negatives: not a draft -- UC ids, the empty string, the bare prefix, wrong length, foreign characters, non-strings", () => {
  for (const value of [REAL, "", "ytmdraft-", "ytmdraft-short", `${WELL_FORMED}x`, "ytmdraft-AbCdEfGhIjKlMnOpQrS+/=", ` ${WELL_FORMED}`, "YTMDRAFT-AbCdEfGhIjKlMnOpQrSt_-", null, undefined, 42]) {
    assert.equal(isDraftChannelId(value), false, String(value));
  }
});

test("AC-DC-04 positive: a well-formed draft id", () => {
  assert.equal(isDraftChannelId(WELL_FORMED), true);
});

test("AC-DC-10 base: assertBoundChannel refuses anything that names a draft, well-formed or not, any case, padded", () => {
  for (const value of [WELL_FORMED, "ytmdraft-", "ytmdraft-x", "YTMDRAFT-AbCdEfGhIjKlMnOpQrSt_-", `  ${WELL_FORMED}  `, "YtmDraft-anything"]) {
    assert.equal(refusedCode(value), "CHANNEL_NOT_BOUND", value);
    assert.equal(looksLikeDraftChannelId(value), true, value);
  }
});

test("assertBoundChannel lets a real channel id and a missing id through (the caller owns 'channel required')", () => {
  assert.equal(refusedCode(REAL), null);
  assert.equal(refusedCode("UC_test_channel"), null);
  assert.doesNotThrow(() => assertBoundChannel(null));
  assert.doesNotThrow(() => assertBoundChannel(undefined));
});

test("AC-DC-01: a new draft id is well formed, never starts with UC, and two are different", () => {
  const a = newDraftChannelId();
  const b = newDraftChannelId();
  assert.match(a, /^ytmdraft-[A-Za-z0-9_-]{22}$/);
  assert.equal(isDraftChannelId(a), true);
  assert.equal(a.startsWith("UC"), false);
  assert.notEqual(a, b);
});

test("AC-DC-01: the id is the 16 random bytes in base64url (fixed bytes give the fixed id)", () => {
  const id = newDraftChannelId(() => Buffer.alloc(16, 0xff));
  assert.equal(id, "ytmdraft-_____________________w");
});
