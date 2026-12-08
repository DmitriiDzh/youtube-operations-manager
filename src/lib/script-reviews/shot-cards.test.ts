import assert from "node:assert/strict";
import test from "node:test";
import { shotReadoutOf, shotTextOf, startLabelOf } from "./model";
import { contentHashOf, parseShotCards, parseShotCardsJson, splitParagraphs } from "./shot-cards";

// BL-295 (SCRIPT_SHOT_REVIEW_PLAN.md §1, §8 AC-SR-02..09; the Producer's field spec of 2026-12-08 via the coordinator). Expected values
// are written by hand from the plan and the spec -- never from the parser's output. A refusal names the card index and the field.

/** Today's card shape (the seven fields of `run.py`'s file before the new fields). */
const card = (shot: string, extra: Record<string, unknown> = {}) => ({
  shot,
  scene: shot.split(".")[0],
  imagePath: `10 Episodes/EP-01/board-v2-shots/shots/${shot}.png`,
  start: "0:02",
  seconds: 1.0,
  approx: false,
  note: `${shot} · 0:02 · 1.0 s`,
  ...extra,
});

function refusal(run: () => unknown): { code: string; details: { index: number | null; shot: string | null; field: string | null } } {
  try {
    run();
  } catch (error) {
    return error as never;
  }
  return assert.fail("expected a refusal");
}

test("AC-SR-02: 3000 cards are accepted, 3001 refuse (count); 40 and 41 both pass (no image-review batch cap)", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => card(`SC-01.${i}`));
  assert.equal(parseShotCards(many(3000)).shots.length, 3000);
  assert.equal(parseShotCards(many(40)).shots.length, 40);
  assert.equal(parseShotCards(many(41)).shots.length, 41);
  const tooMany = refusal(() => parseShotCards(many(3001)));
  assert.equal(tooMany.code, "script_review_cards_invalid");
  assert.equal(tooMany.details.field, "cards");
});

test("file order is shot order; scenes in order of first appearance; a later approx start earlier than the one before is accepted", () => {
  const parsed = parseShotCards([
    card("SC-20.38c", { startSeconds: 1025.4, approx: true }),
    card("SC-20.39", { startSeconds: 1024.3, approx: true }),
    card("SC-03.01", { startSeconds: 5 }),
    card("SC-20.40", { startSeconds: 1030 }),
  ]);
  assert.deepEqual(parsed.shots.map((s) => s.shotId), ["SC-20.38c", "SC-20.39", "SC-03.01", "SC-20.40"]);
  assert.deepEqual(parsed.shots.map((s) => s.startSeconds), [1025.4, 1024.3, 5, 1030]);
  assert.deepEqual(parsed.scenes, ["SC-20", "SC-03"]);
});

test("AC-SR-03: a card with only note shows it verbatim (speaker lines and [action] kept); a card with lines shows them and ignores note", () => {
  const note = "SC-07.05 · 3:10 · 2.0 s\nPLAYER-A: Left!\nPLAYER-B: No, right!\n[action] both run.";
  const [onlyNote, withLines] = parseShotCards([
    card("SC-07.05", { note }),
    card("SC-07.06", { note: "ignored header", lines: [{ speaker: "PLAYER-A", text: "Left!" }, { speaker: "PLAYER-B", text: "No, right!" }] }),
  ]).shots;
  assert.deepEqual(shotTextOf(onlyNote), { mode: "note", note });
  assert.equal(shotReadoutOf(onlyNote), note);
  assert.deepEqual(shotTextOf(withLines), {
    mode: "structured",
    lines: [
      { speaker: "PLAYER-A", text: "Left!", kind: null, delivery: null },
      { speaker: "PLAYER-B", text: "No, right!", kind: null, delivery: null },
    ],
    action: null,
  });
  assert.equal(shotReadoutOf(withLines), "PLAYER-A: Left!\nPLAYER-B: No, right!");
});

test("AC-SR-04: an unknown field is ignored, named once in ignoredFields and not kept on the shot", () => {
  const parsed = parseShotCards([card("SC-01.01", { camera: "wide" }), card("SC-01.02", { camera: "close" })]);
  assert.deepEqual(parsed.ignoredFields, ["camera"]);
  assert.equal(Object.hasOwn(parsed.shots[0], "camera"), false);
});

test("Producer spec 2026-12-08: episodeId and requestId in a card are unknown card fields (ignored, named); a line's unknown field too", () => {
  const parsed = parseShotCards([card("SC-01.01", { episodeId: "EP-01", requestId: "ep01-card-SC-01.01", lines: [{ speaker: "PIP", text: "Hi", mood: "x" }] })]);
  assert.deepEqual(parsed.ignoredFields, ["episodeId", "lines[].mood", "requestId"]);
});

test("Producer spec 2026-12-08: speaker null, delivery null, kind any short label, action \"\" = no action (falls back to lines, then note)", () => {
  const [narrator, series, emptyAction, emptyActionNoLines] = parseShotCards([
    card("SC-01.01", { startSeconds: 2.5, action: "", lines: [{ speaker: "NARRATOR", text: "Once upon a time.", kind: "voiceover", delivery: null }] }),
    card("SC-20.33", { startSeconds: 990.1, action: "", lines: [{ speaker: null, text: "SERIES: the hero falls", kind: "series", delivery: null }] }),
    card("SC-01.02", { action: "", lines: [{ speaker: "PIP's BOOK", text: "Chapter one", kind: "insert", delivery: "read aloud" }] }),
    card("SC-01.03", { action: "", lines: [], note: "the old note" }),
  ]).shots;
  assert.deepEqual(narrator.lines, [{ speaker: "NARRATOR", text: "Once upon a time.", kind: "voiceover", delivery: null }]);
  assert.equal(narrator.action, null);
  assert.deepEqual(series.lines, [{ speaker: null, text: "SERIES: the hero falls", kind: "series", delivery: null }]);
  assert.equal(shotReadoutOf(series), "(series) SERIES: the hero falls");
  assert.equal(shotReadoutOf(emptyAction), "PIP's BOOK (insert, read aloud): Chapter one");
  assert.deepEqual(shotTextOf(emptyActionNoLines), { mode: "note", note: "the old note" });
  // A kind outside the Producer's six values is still a label (the plan: ≤ 20 characters, shown as a small label).
  assert.equal(parseShotCards([card("SC-01.04", { lines: [{ speaker: "A", text: "x", kind: "whisper" }] })]).shots[0].lines[0].kind, "whisper");
});

test("AC-SR-05: each wrong value refuses the whole file with the card index and field", () => {
  const cases: Array<[string, unknown[], number, string]> = [
    ['seconds: "2.5"', [card("SC-01.01"), card("SC-01.02", { seconds: "2.5" })], 1, "seconds"],
    ["seconds: -1", [card("SC-01.01", { seconds: -1 })], 0, "seconds"],
    ["seconds: 601", [card("SC-01.01", { seconds: 601 })], 0, "seconds"],
    ["duplicate shot", [card("SC-01.01"), card("SC-01.02"), card("SC-01.01")], 2, "shot"],
    ['shot: "SC 01"', [card("SC 01")], 0, "shot"],
    ['lines: [{ speaker: "A", text: "" }]', [card("SC-01.01", { lines: [{ speaker: "A", text: "" }] })], 0, "lines[0].text"],
    ["scene missing", [{ ...card("SC-01.01"), scene: undefined }], 0, "scene"],
    ["imagePath a number", [card("SC-01.01", { imagePath: 5 })], 0, "imagePath"],
    ["no start at all", [{ ...card("SC-01.01"), start: undefined }], 0, "startSeconds"],
    ["start not m:ss", [card("SC-01.01", { start: "2m24" })], 0, "start"],
    ["startSeconds negative", [card("SC-01.01", { startSeconds: -0.1 })], 0, "startSeconds"],
    ["approx a string", [card("SC-01.01", { approx: "yes" })], 0, "approx"],
    ["action a number", [card("SC-01.01", { action: 3 })], 0, "action"],
    ["note over 4000", [card("SC-01.01", { note: "x".repeat(4001) })], 0, "note"],
    ["note with a control character", [card("SC-01.01", { note: "a\u0007b" })], 0, "note"],
    ["speaker with a line break", [card("SC-01.01", { lines: [{ speaker: "A\nB", text: "x" }] })], 0, "lines[0].speaker"],
    ["delivery over 80", [card("SC-01.01", { lines: [{ speaker: "A", text: "x", delivery: "d".repeat(81) }] })], 0, "lines[0].delivery"],
    ["kind over 20", [card("SC-01.01", { lines: [{ speaker: "A", text: "x", kind: "k".repeat(21) }] })], 0, "lines[0].kind"],
    ["21 lines", [card("SC-01.01", { lines: Array.from({ length: 21 }, () => ({ speaker: "A", text: "x" })) })], 0, "lines"],
    ["lines not an array", [card("SC-01.01", { lines: "A: x" })], 0, "lines"],
  ];
  for (const [label, cards, index, field] of cases) {
    const error = refusal(() => parseShotCards(cards));
    assert.equal(error.code, "script_review_cards_invalid", label);
    assert.equal(error.details.index, index, label);
    assert.equal(error.details.field, field, label);
  }
});

test("AC-SR-05 boundaries: seconds 0 with approx, 600, a 2000-character line text, 40-character ids and a line break in note pass", () => {
  const id40 = `S${"x".repeat(39)}`;
  const parsed = parseShotCards([
    card("SC-01.01", { seconds: 0, approx: true }),
    card("SC-01.02", { seconds: 600, lines: [{ speaker: "A".repeat(80), text: "t".repeat(2000) }] }),
    { ...card("SC-01.03"), shot: id40, scene: id40, note: "line one\nline two" },
  ]);
  assert.equal(parsed.shots[0].seconds, 0);
  assert.equal(parsed.shots[0].approx, true);
  assert.equal(parsed.shots[1].seconds, 600);
  assert.equal(parsed.shots[2].note, "line one\nline two");
  assert.equal(refusal(() => parseShotCards([{ ...card("SC-01.03"), shot: `${id40}y` }])).details.field, "shot");
});

test("AC-SR-06: start 2:24 and startSeconds 144 give the same start; approx shows ≈2:24 · ≈0.7 s; both fields present -> startSeconds wins", () => {
  const [a, b, c] = parseShotCards([card("SC-01.01", { start: "2:24", seconds: 0.7, approx: true }), { ...card("SC-01.02"), start: undefined, startSeconds: 144 }, card("SC-01.03", { start: "0:02", startSeconds: 2.5 })]).shots;
  assert.equal(a.startSeconds, 144);
  assert.equal(b.startSeconds, 144);
  // The start label is the module's; the duration is shown by the screen in the owner's language (script-reviews-panel.test.ts, AC-SR-06).
  assert.equal(startLabelOf(a), "≈2:24");
  assert.equal(a.seconds, 0.7);
  assert.equal(a.approx, true);
  assert.equal(startLabelOf(b), "2:24");
  assert.equal(c.startSeconds, 2.5);
  assert.equal(parseShotCards([card("SC-01.01", { start: "1:02:03" })]).shots[0].startSeconds, 3723);
});

test("AC-SR-07: a card with no lines, action or note (or note of spaces) is accepted and has no text", () => {
  const [bare, spaces] = parseShotCards([{ ...card("SC-01.01"), note: undefined }, card("SC-01.02", { note: "   " })]).shots;
  assert.deepEqual(shotTextOf(bare), { mode: "none" });
  assert.deepEqual(shotTextOf(spaces), { mode: "none" });
});

test("AC-SR-08: an empty array -> script_review_no_shots; a text of blank lines only -> script_review_empty", () => {
  assert.equal(refusal(() => parseShotCards([])).code, "script_review_no_shots");
  assert.equal(refusal(() => parseShotCards({ format: "ytm-shot-cards/1", cards: [] })).code, "script_review_no_shots");
  assert.equal(refusal(() => splitParagraphs("\n  \n\t\n")).code, "script_review_empty");
});

test("AC-SR-09: paragraphs split on blank lines, trimmed, numbered P-001...; a # heading stays literal text", () => {
  const parsed = splitParagraphs("A\n\n\nB\n  \nC");
  assert.deepEqual(parsed.shots.map((s) => [s.shotId, s.note]), [["P-001", "A"], ["P-002", "B"], ["P-003", "C"]]);
  assert.deepEqual(parsed.scenes, ["TEXT"]);
  assert.equal(splitParagraphs("# Title\n\nText").shots[0].note, "# Title");
  assert.equal(splitParagraphs("one\r\ntwo\r\n\r\nthree").shots[0].note, "one\ntwo");
  assert.equal(refusal(() => splitParagraphs("p".repeat(8001))).details.field, "text");
  assert.equal(splitParagraphs("p".repeat(8000)).shots.length, 1);
});

test("the envelope and the bare array are both accepted; anything else refuses; envelope extras are ignored and named", () => {
  assert.equal(parseShotCards({ format: "ytm-shot-cards/1", cards: [card("SC-01.01")], producer: "run.py" }).ignoredFields[0], "producer");
  for (const bad of [{ cards: [card("SC-01.01")] }, { format: "ytm-shot-cards/2", cards: [card("SC-01.01")] }, "cards", 5, null]) {
    assert.equal(refusal(() => parseShotCards(bad)).code, "script_review_cards_invalid");
  }
  assert.equal(refusal(() => parseShotCardsJson("{ not json")).code, "script_review_cards_invalid");
  assert.equal(parseShotCardsJson(`﻿${JSON.stringify([card("SC-01.01")])}`).shots.length, 1);
});

test("contentHash: the same for an ignored field and for action \"\" vs absent; different when a text or the frame changes", () => {
  const [plain, withExtra, emptyAction] = parseShotCards([card("SC-01.01"), card("SC-01.02", { camera: "x" }), card("SC-01.03", { action: "" })]).shots;
  const img = "a".repeat(64);
  const same = [plain, withExtra, emptyAction].map((s) => contentHashOf({ ...s, note: "n" }, img));
  assert.equal(new Set(same).size, 1);
  assert.match(same[0], /^[0-9a-f]{64}$/);
  assert.notEqual(contentHashOf({ ...plain, note: "n2" }, img), same[0]);
  assert.notEqual(contentHashOf({ ...plain, note: "n" }, "b".repeat(64)), same[0]);
  assert.notEqual(contentHashOf({ ...plain, note: "n" }, null), same[0]);
});
