import assert from "node:assert/strict";
import test from "node:test";
import { reviewChangesCoverage, type DetectedSegment, type ReviewChangesState } from "./review-changes";
import { reviewChangesViewOf } from "./review-changes-view";

// BL-281 stage 4 (REVIEW_CHANGES_PLAN.md §5.6, AC-RC-24/29/30; owner TG 5311 answers 1-4): what the owner's screen shows of one
// package's changes state. Expected values are stated by hand from the plan: every well-formed timed agent entry is a row (✅ when a
// detected change is under it, ❔ when the program looked and found nothing, no mark when nothing was compared); a detected change
// without a comment is never dropped (⚠️); packaging differences are untimed rows with the agent's comment; malformed entries are
// counted, never shown as flags.

const BASELINE = { manifestSha256: "b".repeat(64), videoSha256: "e".repeat(64), decision: "returned" as const, decidedAt: "2026-11-14T10:00:00.000Z" };
const pic = (fromSeconds: number, toSeconds: number): DetectedSegment => ({ fromSeconds, toSeconds, kinds: ["picture"] });
const cut = (at: number, removedSeconds: number): DetectedSegment => ({ fromSeconds: at, toSeconds: at, kinds: ["timing"], removedSeconds });
const timed = (fromSeconds: number, toSeconds: number, areas: string[], text: string) => ({ fromSeconds, toSeconds, areas, text });
const ready = (segments: DetectedSegment[], reviewChanges: unknown, packagingDifferences: Parameters<typeof reviewChangesCoverage>[0]["packagingDifferences"] = []): ReviewChangesState => ({
  state: "ready",
  baseline: BASELINE,
  coverage: reviewChangesCoverage({ segments, reviewChanges, packagingDifferences }),
});

test("nothing to show: the gate off, a standing decision, a held package (checking)", () => {
  assert.equal(reviewChangesViewOf({ state: "not_required" }, []), null);
  assert.equal(reviewChangesViewOf({ state: "same_media" }, []), null);
  assert.equal(reviewChangesViewOf({ state: "checking", baseline: BASELINE, sinceMs: 0, untilMs: 1 }, []), null);
});

test("AC-RC-08: first review -- nothing to compare with, no rows", () => {
  assert.deepEqual(reviewChangesViewOf({ state: "first_review" }, [timed(1, 2, ["picture"], "x")]), { state: "first_review" });
});

test("TG 5311 answer 2: «сверка недоступна» keeps its reason; the agent's entries still show, with no ✅ / ❔ (nothing was compared)", () => {
  const view = reviewChangesViewOf({ state: "unavailable", reason: "check_timeout", baseline: BASELINE }, [timed(40, 45, ["sound"], "Тише музыка."), { areas: ["packaging"], fields: ["title"], text: "Короче заголовок." }, { text: "без областей" }]);
  assert.deepEqual(view, {
    state: "unavailable",
    reason: "check_timeout",
    baseline: { decision: "returned", decidedAt: BASELINE.decidedAt },
    rows: [{ id: "e0", fromSeconds: 40, toSeconds: 45, areas: ["sound"], text: "Тише музыка.", issueIds: [], mark: "unchecked", bands: [] }],
    packaging: [{ field: "title", mark: "unchecked", texts: ["Короче заголовок."], detail: null }],
    malformed: 1,
  });
  const noBaseline = reviewChangesViewOf({ state: "unavailable", reason: "no_baseline", baseline: null }, undefined);
  assert.deepEqual(noBaseline, { state: "unavailable", reason: "no_baseline", baseline: null, rows: [], packaging: [], malformed: 0 });
});

test("AC-RC-29 / AC-RC-24: ✅ an entry over a detected change, ❔ an entry with nothing under it; rows in time order, ids by the manifest's index", () => {
  const entries = [timed(300, 302, ["picture"], "Небо теплее."), { areas: ["picture"] }, timed(2, 9, ["picture"], "Холодильник закрыт.")];
  const view = reviewChangesViewOf(ready([pic(3, 8)], entries), entries);
  assert.equal(view?.state, "ready");
  if (view?.state !== "ready") return;
  assert.deepEqual(
    view.rows.map((r) => [r.id, r.fromSeconds, r.toSeconds, r.mark, r.text, r.bands]),
    [
      ["e2", 2, 9, "detected", "Холодильник закрыт.", [0]],
      ["e0", 300, 302, "nothing_detected", "Небо теплее.", []],
    ]
  );
  assert.deepEqual(view.bands, [{ fromSeconds: 3, toSeconds: 8, kinds: ["picture"], covered: true }]);
  assert.equal(view.malformed, 1);
});

test("a cut keeps its removed seconds on its band; issue ids stay on the row", () => {
  const entries = [{ ...timed(503, 503, ["timing"], "Убрал паузу."), issueIds: ["pr_1.2"] }];
  const view = reviewChangesViewOf(ready([cut(503, 4)], entries), entries);
  if (view?.state !== "ready") return assert.fail("ready");
  assert.deepEqual(view.bands, [{ fromSeconds: 503, toSeconds: 503, kinds: ["timing"], removedSeconds: 4, covered: true }]);
  assert.deepEqual(view.rows[0].issueIds, ["pr_1.2"]);
});

test("TG 5311 answer 1 (defensive): a detected change without a comment is a ⚠️ row, never dropped", () => {
  const view = reviewChangesViewOf(ready([pic(3, 8), pic(100, 104)], [timed(2, 9, ["picture"], "Холодильник.")]), [timed(2, 9, ["picture"], "Холодильник.")]);
  if (view?.state !== "ready") return assert.fail("ready");
  assert.deepEqual(view.rows.map((r) => [r.id, r.mark, r.text, r.areas]), [
    ["e0", "detected", "Холодильник.", ["picture"]],
    ["s1", "uncommented", null, ["picture"]],
  ]);
  assert.equal(view.bands[1].covered, false);
});

test("nothing changed besides answers: ready with no rows and no packaging", () => {
  const view = reviewChangesViewOf(ready([], undefined), undefined);
  assert.deepEqual(view, { state: "ready", baseline: { decision: "returned", decidedAt: BASELINE.decidedAt }, rows: [], bands: [], packaging: [], malformed: 0 });
});

test("AC-RC-30: packaging differences are untimed rows with the agent's comment and a short old → new; a field only an entry names is ❔", () => {
  const entries = [
    { areas: ["packaging"], fields: ["title", "tags"], text: "Короче заголовок, теги под тему." },
    { areas: ["packaging"], fields: ["chapters"], text: "Главы сдвинуты." },
    { areas: ["packaging"], fields: ["captions"], text: "Субтитры поправлены." },
  ];
  const before = { title: "Почему холодильник холодный — длинное название", description: "a", tags: ["кухня", "физика"], thumbnailSha256: "1".repeat(64), localizations: { en: { title: "Why" } }, captions: [] };
  const after = { title: "Почему холодильник холодный", description: "b", tags: ["физика", "холод"], thumbnailSha256: "2".repeat(64), localizations: { en: { title: "Why fridges" }, de: { title: "Warum" } }, captions: [] };
  const view = reviewChangesViewOf(ready([], entries, ["title", "description", "tags", "thumbnail", "localizations"]), entries, { before, after });
  if (view?.state !== "ready") return assert.fail("ready");
  assert.deepEqual(view.rows, [], "packaging is never a timed row or a flag");
  assert.deepEqual(view.packaging, [
    { field: "title", mark: "detected", texts: ["Короче заголовок, теги под тему."], detail: { field: "title", before: before.title, after: after.title } },
    { field: "description", mark: "detected", texts: ["Главы сдвинуты."], detail: null },
    { field: "tags", mark: "detected", texts: ["Короче заголовок, теги под тему."], detail: { field: "tags", added: ["холод"], removed: ["кухня"] } },
    { field: "thumbnail", mark: "uncommented", texts: [], detail: null },
    { field: "localizations", mark: "uncommented", texts: [], detail: { field: "localizations", languages: ["de", "en"] } },
    { field: "captions", mark: "nothing_detected", texts: ["Субтитры поправлены."], detail: null },
  ]);
});

// BL-281 review: the owner's screen reads the agent's entries LENIENTLY for display (plan §4) -- a malformed entry is still a row and
// a flag, marked «запись с ошибкой», in both states; it covers nothing (strict read). Hand-stated cases: a line break in the text (shown
// with a space), an unknown area next to a known one (the known one kept), a missing toSeconds (a point at fromSeconds).
const MALFORMED = [
  { fromSeconds: 10, toSeconds: 12, areas: ["picture"], text: "Первая строка\nвторая строка" },
  { fromSeconds: 40, toSeconds: 41, areas: ["picture", "colour"], text: "Цвет неба." },
  { fromSeconds: 70, areas: ["sound"], text: "Тише." },
];

test("a malformed entry shows as a row «запись с ошибкой» when the comparison is unavailable", () => {
  const view = reviewChangesViewOf({ state: "unavailable", reason: "check_failed", baseline: null }, MALFORMED);
  if (view?.state !== "unavailable") return assert.fail("unavailable");
  assert.deepEqual(view.rows.map((r) => [r.id, r.fromSeconds, r.toSeconds, r.areas, r.text, r.mark]), [
    ["e0", 10, 12, ["picture"], "Первая строка вторая строка", "malformed"],
    ["e1", 40, 41, ["picture"], "Цвет неба.", "malformed"],
    ["e2", 70, 70, ["sound"], "Тише.", "malformed"],
  ]);
  assert.equal(view.malformed, 3);
});

test("a malformed entry shows as a row «запись с ошибкой» in the ready state, over its detected band, and covers nothing", () => {
  const entries = [...MALFORMED, timed(100, 102, ["picture"], "Кружка.")];
  const view = reviewChangesViewOf(ready([pic(10.5, 11.5), pic(100.5, 101)], entries), entries);
  if (view?.state !== "ready") return assert.fail("ready");
  assert.deepEqual(view.rows.map((r) => [r.id, r.mark, r.bands]), [
    ["e0", "malformed", [0]],
    ["s0", "uncommented", [0]],
    ["e1", "malformed", []],
    ["e2", "malformed", []],
    ["e3", "detected", [1]],
  ]);
  assert.equal(view.bands[0].covered, false, "a malformed entry never covers");
});

test("a packaging field named only by a malformed entry is «запись с ошибкой»", () => {
  const entries = [{ areas: ["packaging"], fields: ["title", "colour"], text: "Заголовок." }];
  const view = reviewChangesViewOf(ready([], entries), entries);
  if (view?.state !== "ready") return assert.fail("ready");
  assert.deepEqual(view.packaging, [{ field: "title", mark: "malformed", texts: ["Заголовок."], detail: null }]);
});
