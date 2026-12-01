import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PackageReviewChangesView } from "@/lib/package-reviews/review-changes-view";
import { createTranslator } from "@/lib/ui-text";
import { ReviewChangesList } from "./package-review-changes";
import { changeFlagTone, changeLabel, changesStateLine, changeStops, changeWindows, nextChangeStop, onlyChangesStep } from "./package-review-changes-model";
import { playerKeyAction } from "./visual-review-model";

// BL-281 stage 4 (REVIEW_CHANGES_PLAN.md §5.6, AC-RC-29/30; owner TG 5304/5308/5311): the walk through the changes on the owner's
// review screen. Expected values are stated by hand from the requirement: «следующее изменение» goes to the next change start in time
// order and stops paused there; «предыдущее» back; «только изменения» plays each change with 2 s before and after and skips the rest;
// the state line says one of: N changes all commented / сверка недоступна (reason) / first review / no changes besides the answers.
// The list shows ✅ / ❔ rows with their time ranges (clickable), packaging rows without timecodes; texts exist in every language.

const row = (id: string, fromSeconds: number, toSeconds: number, mark: "detected" | "nothing_detected" | "uncommented" | "unchecked" | "malformed", text: string | null = "x") => ({ id, fromSeconds, toSeconds, areas: ["picture" as const], text, issueIds: [], mark, bands: mark === "detected" ? [0] : [] });
const READY: PackageReviewChangesView = {
  state: "ready",
  baseline: { decision: "returned", decidedAt: "2026-11-14T10:00:00.000Z" },
  rows: [row("e0", 2, 9, "detected", "Холодильник закрыт."), row("e1", 300, 302, "nothing_detected", "Небо теплее.")],
  bands: [{ fromSeconds: 3, toSeconds: 8.5, kinds: ["picture"], covered: true }],
  packaging: [{ field: "title", mark: "detected", texts: ["Короче заголовок."], detail: { field: "title", before: "Длинный старый", after: "Короткий" } }],
  malformed: 0,
};

test("AC-RC-29: «следующее / предыдущее изменение» walk the change starts in order, past the one the playhead sits on", () => {
  const stops = changeStops([{ fromSeconds: 300 }, { fromSeconds: 2 }, { fromSeconds: 34.2 }, { fromSeconds: 2 }]);
  assert.deepEqual(stops, [2, 34.2, 300]);
  assert.equal(nextChangeStop(stops, 0, 1), 2);
  assert.equal(nextChangeStop(stops, 2, 1), 34.2, "sitting on a change: next goes to the following one");
  assert.equal(nextChangeStop(stops, 34.3, 1), 300);
  assert.equal(nextChangeStop(stops, 300, 1), null, "after the last: none");
  assert.equal(nextChangeStop(stops, 300, -1), 34.2);
  assert.equal(nextChangeStop(stops, 40, -1), 34.2);
  assert.equal(nextChangeStop(stops, 2, -1), null, "before the first: none");
  assert.equal(nextChangeStop([], 10, 1), null);
});

test("AC-RC-29: «только изменения» plays each change ±2 s (never before 0), merging close ones, and skips the rest", () => {
  const windows = changeWindows(READY);
  assert.deepEqual(windows, [
    { start: 0, end: 11 },
    { start: 298, end: 304 },
  ]);
  assert.deepEqual(onlyChangesStep(5, windows), { kind: "stay" });
  assert.deepEqual(onlyChangesStep(11, windows), { kind: "jump", to: 298 }, "the end of a window jumps to the next one");
  assert.deepEqual(onlyChangesStep(150, windows), { kind: "jump", to: 298 });
  assert.deepEqual(onlyChangesStep(304, windows), { kind: "end" }, "after the last window: stop");
  assert.deepEqual(changeWindows({ state: "first_review" }), []);
  assert.deepEqual(changeWindows(null), []);
  // A point change (a cut) still gets its 4 s window.
  assert.deepEqual(changeWindows({ ...READY, rows: [row("e0", 503, 503, "detected")], bands: [] }), [{ start: 501, end: 505 }]);
});

test("the flags: Δ numbers in time order; ✅ and unchecked teal, ❔ dashed, ⚠️ red", () => {
  assert.deepEqual([changeLabel(0), changeLabel(9)], ["Δ1", "Δ10"]);
  assert.deepEqual(["detected", "unchecked", "nothing_detected", "uncommented"].map((m) => changeFlagTone(m as "detected")), ["change", "change", "changeQuestion", "changeMissing"]);
});

test("the state line: all commented / сверка недоступна / first review / nothing besides the answers / (defensive) missing", () => {
  const ru = createTranslator("ru");
  const say = (view: PackageReviewChangesView) => {
    const line = changesStateLine(view)!;
    return ru(line.key, line.key === "packageReviews.changes.state.unavailable" ? { reason: ru("packageReviews.changes.reason.no_baseline") } : line.params);
  };
  assert.equal(say(READY), "Изменения: 3, все прокомментированы.", "two timed changes and one packaging change");
  assert.equal(say({ state: "first_review" }), "Первая проверка — сравнивать не с чем.");
  assert.match(say({ state: "unavailable", reason: "no_baseline", baseline: null, rows: [], packaging: [], malformed: 0 }), /^Сверка недоступна: прошлая версия не сохранилась/);
  assert.equal(say({ ...READY, rows: [], bands: [], packaging: [] }), "Изменений, кроме ответов на замечания, нет.");
  assert.equal(say({ ...READY, rows: [...READY.rows, row("s0", 50, 55, "uncommented", null)] }), "Изменения: 4, без комментария агента: 1.");
  assert.equal(changesStateLine(null), null);
});

const render = (view: PackageReviewChangesView) =>
  renderToStaticMarkup(createElement(ReviewChangesList, { view, issues: [], active: null, onSeek: () => undefined, thumbnailSrc: "/thumb", formatWhen: (iso: string) => iso }));

test("AC-RC-29: the list shows ✅ / ❔ rows with their time ranges as buttons, in order; the packaging row has no timecode", () => {
  const html = render(READY);
  assert.deepEqual([...html.matchAll(/data-change="([^"]+)" data-mark="([^"]+)"/g)].map((m) => [m[1], m[2]]), [["e0", "detected"], ["e1", "nothing_detected"]]);
  assert.match(html, /<button[^>]*>0:02\.0–0:09\.0<\/button>/);
  assert.match(html, /<button[^>]*>5:00\.0–5:02\.0<\/button>/);
  assert.match(html, /Холодильник закрыт\./);
  assert.match(html, /The program found no change here/, "❔ is said in words too");
  const packaging = html.slice(html.indexOf("data-packaging="));
  assert.match(packaging, /data-packaging="title" data-mark="detected"/);
  assert.doesNotMatch(packaging, /<button/, "no timecode, nothing to seek");
  assert.match(packaging, /Длинный старый/);
  assert.match(packaging, /Короче заголовок\./);
});

test("AC-RC-29: «сверка недоступна» with its reason, first review and no changes each render their line; a ⚠️ row says there is no comment", () => {
  assert.match(render({ state: "unavailable", reason: "check_failed", baseline: null, rows: [], packaging: [], malformed: 0 }), /data-changes-state="unavailable"[^>]*>Comparison unavailable: the comparison failed\./);
  assert.match(render({ state: "first_review" }), /data-changes-state="first_review"[^>]*>First review: nothing to compare with\./);
  assert.match(render({ ...READY, rows: [], bands: [], packaging: [] }), /No changes besides the answers to your issues\./);
  const missing = render({ ...READY, rows: [row("s0", 50, 55, "uncommented", null)] });
  assert.match(missing, /data-change="s0" data-mark="uncommented"/);
  assert.match(missing, /No comment from the agent/);
});

test("AC-RC-29: every text of the changes exists in every interface language", () => {
  const en = createTranslator("en");
  const ru = createTranslator("ru");
  for (const key of ["packageReviews.changes.title", "packageReviews.changes.nav.next", "packageReviews.changes.nav.prev", "packageReviews.changes.nav.only", "packageReviews.changes.packaging.title", "packageReviews.changes.keysHint"] as const) {
    assert.notEqual(en(key), key);
    assert.notEqual(ru(key), key);
    assert.notEqual(ru(key), en(key));
  }
});

// N / P: next / previous change -- free keys (← → Space K < > are taken), by the key's place so a Russian layout works, only on a screen
// that asks for them, in full screen, with the focus or as the only open video, never while typing.
test("AC-RC-29: N / P step through the changes", () => {
  const page = { tag: "BODY", editable: false };
  const alone = { full: false, focused: false, alone: true, seekKeys: true, changeKeys: true };
  assert.deepEqual(playerKeyAction({ key: "n", code: "KeyN", shiftKey: false }, page, alone), { kind: "change", direction: 1 });
  assert.deepEqual(playerKeyAction({ key: "з", code: "KeyP", shiftKey: false }, page, alone), { kind: "change", direction: -1 });
  assert.deepEqual(playerKeyAction({ key: "т", code: "KeyN", shiftKey: false }, page, { ...alone, alone: false, full: true }), { kind: "change", direction: 1 });
  assert.equal(playerKeyAction({ key: "n", code: "KeyN", shiftKey: false }, { tag: "INPUT", editable: false }, alone), null, "typing a comment");
  assert.equal(playerKeyAction({ key: "n", code: "KeyN", shiftKey: false }, page, { ...alone, changeKeys: false }), null, "a screen without changes");
  assert.equal(playerKeyAction({ key: "n", code: "KeyN", shiftKey: false }, page, { ...alone, alone: false }), null, "another video open, nothing focused");
  assert.equal(playerKeyAction({ key: "N", code: "KeyN", shiftKey: true }, page, alone), null);
  assert.equal(playerKeyAction({ key: "n", code: "KeyN", shiftKey: false, metaKey: true }, page, alone), null);
  // The existing keys are unchanged.
  assert.deepEqual(playerKeyAction({ key: "ArrowRight", code: "ArrowRight", shiftKey: false }, page, alone), { kind: "seek", delta: 5 });
});

test("BL-281 review: a malformed entry renders as a row and says «запись с ошибкой»; its flag is dashed", () => {
  const html = render({ state: "unavailable", reason: "check_failed", baseline: null, rows: [row("e0", 70, 70, "malformed", "Тише.")], packaging: [], malformed: 1 });
  assert.match(html, /data-change="e0" data-mark="malformed"/);
  assert.match(html, /Тише\./);
  assert.match(html, /entry with an error/);
  assert.equal(changeFlagTone("malformed"), "changeQuestion");
  assert.notEqual(createTranslator("ru")("packageReviews.changes.malformedRow"), "packageReviews.changes.malformedRow");
});
