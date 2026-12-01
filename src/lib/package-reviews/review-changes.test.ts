import assert from "node:assert/strict";
import test from "node:test";
import type { OwnerReviewState, PackageReviewDecision } from "./contracts";
import {
  lenientReviewChanges,
  packagingDifferences,
  REVIEW_CHANGES_LIMITS,
  reviewChangesCoverage,
  reviewChangesStateOf,
  reviewChangesSummaryOf,
  reviewGateWithChanges,
  strictReviewChanges,
  type DetectedSegment,
  type ReviewChangesInputs,
  type ReviewChangesKey,
} from "./review-changes";

// BL-281 stage 2: the coverage rule, the strict/lenient read, the packaging differences and the hold, against
// docs/roadmap/plans/REVIEW_CHANGES_PLAN.md §4, §5.3, §5.4 and AC-RC-08..15, AC-RC-17..25, AC-RC-30. Every expected value is stated by
// hand from the plan; segments are plain data as the comparison stores them.

const pic = (fromSeconds: number, toSeconds: number): DetectedSegment => ({ fromSeconds, toSeconds, kinds: ["picture"] });
const snd = (fromSeconds: number, toSeconds: number): DetectedSegment => ({ fromSeconds, toSeconds, kinds: ["sound"] });
const cut = (at: number, removedSeconds: number): DetectedSegment => ({ fromSeconds: at, toSeconds: at, kinds: ["timing"], removedSeconds });
const timed = (fromSeconds: number, toSeconds: number, areas: string[], text = "Поправил это место.") => ({ fromSeconds, toSeconds, areas, text });
const covers = (segments: DetectedSegment[], reviewChanges: unknown) => reviewChangesCoverage({ segments, reviewChanges, packagingDifferences: [] });

test("AC-RC-17: entry 2:00–2:10 `picture` over a picture segment 2:03–2:06 → covered", () => {
  const c = covers([pic(123, 126)], [timed(120, 130, ["picture"])]);
  assert.equal(c.uncovered, 0);
  assert.deepEqual(c.segments[0].coveredBy, [0]);
  assert.equal(c.entries[0].nothingDetected, false);
});

test("AC-RC-18: malformed entries cover nothing and are listed with their reason; the lenient read never throws", () => {
  const list = [
    { fromSeconds: 120, toSeconds: 130, areas: ["picture"] }, // no text
    timed(130, 120, ["picture"]), // to < from
    timed(120, 130, ["colour"]), // unknown area only
    timed(120, 130, ["picture"], "x".repeat(2001)), // text over 2000
    timed(120, 130, ["picture"], "строка\nвторая"), // a control character (a line break)
    "not an object",
    null,
    { areas: ["packaging"], fields: ["title"], text: "t", fromSeconds: 1 }, // times on a packaging entry
    { areas: ["packaging", "picture"], fields: ["title"], text: "t" }, // packaging mixed with a timed area
    { areas: ["packaging"], fields: ["music"], text: "t" }, // unknown field
    { areas: [], fromSeconds: 120, toSeconds: 130, text: "t" }, // no area
    timed(-1, 130, ["picture"]), // negative start
    timed(120, 86_401, ["picture"]), // past 24 h
  ];
  const c = covers([pic(123, 126)], list);
  assert.equal(c.uncovered, 1);
  assert.equal(c.segments[0].covered, false);
  assert.deepEqual(
    c.entries.map((e) => [e.valid, e.problems]),
    [
      [false, ["text_missing"]],
      [false, ["to_before_from"]],
      [false, ["area_unknown"]],
      [false, ["text_too_long"]],
      [false, ["text_control"]],
      [false, ["not_object"]],
      [false, ["not_object"]],
      [false, ["times_on_packaging"]],
      [false, ["packaging_mixed"]],
      [false, ["field_unknown"]],
      [false, ["areas_missing"]],
      [false, ["from_invalid"]],
      [false, ["to_invalid"]],
    ]
  );
  assert.doesNotThrow(() => lenientReviewChanges(list));
  assert.deepEqual(lenientReviewChanges("not a list"), []);
  // Not a list at all: no entries, every segment uncovered, the list's own problem named.
  const notList = covers([pic(123, 126)], { fromSeconds: 120 });
  assert.equal(notList.listProblem, "not_array");
  assert.equal(notList.uncovered, 1);
});

test("the strict read takes at most 200 entries; the 201st is listed as over_limit and covers nothing", () => {
  const list = [...Array.from({ length: 200 }, () => timed(0, 1, ["sound"])), timed(500, 505, ["picture"])];
  const read = strictReviewChanges(list);
  assert.equal(read.entries.length, 201);
  assert.deepEqual(read.entries[200].problems, ["over_limit"]);
  assert.equal(covers([pic(501, 503)], list).uncovered, 1);
});

test("the lenient read shows what can be shown: unknown areas dropped, a missing end is the start, long text cut", () => {
  const shown = lenientReviewChanges([
    { fromSeconds: 10, areas: ["picture", "colour"], text: "a" },
    { fromSeconds: 10, toSeconds: 20, areas: ["colour"], text: "b" },
    { areas: ["packaging"], fields: ["title", "music"], text: "c" },
    timed(1, 2, ["sound"], "y".repeat(2500)),
  ]);
  assert.deepEqual(shown[0], { kind: "timed", fromSeconds: 10, toSeconds: 10, areas: ["picture"], text: "a", issueIds: [] });
  assert.deepEqual(shown[1], { kind: "packaging", fields: ["title"], text: "c" });
  assert.equal(shown[2].text.length, 2000);
  assert.equal(shown.length, 3);
});

test("AC-RC-19: entry 1:00–1:20 over a segment at 3:00–3:05 → uncovered; the entry is ❔ (nothing detected under it)", () => {
  const c = covers([pic(180, 185)], [timed(60, 80, ["picture"])]);
  assert.equal(c.uncovered, 1);
  assert.equal(c.entries[0].nothingDetected, true);
});

test("overlap margin is exactly ±1 s: a point entry 1 s before the segment covers it, 1.1 s before does not", () => {
  assert.equal(covers([pic(180, 185)], [timed(179, 179, ["picture"])]).uncovered, 0);
  assert.equal(covers([pic(180, 185)], [timed(186, 186, ["picture"])]).uncovered, 0);
  assert.equal(covers([pic(180, 185)], [timed(178.9, 178.9, ["picture"])]).uncovered, 1);
  assert.equal(covers([pic(180, 185)], [timed(186.1, 190, ["picture"])]).uncovered, 1);
});

test("AC-RC-20: a blanket 0:00–end entry with 26.8 s detected in 927 s covers nothing", () => {
  const segments = [pic(0, 8.6), pic(34.2, 52.4)];
  const c = covers(segments, [timed(0, 927, ["picture", "sound", "timing"], "Всё поправил.")]);
  assert.equal(c.uncovered, 2);
  assert.equal(c.entries[0].tight, false);
  assert.equal(c.entries[0].nothingDetected, false);
});

test("AC-RC-21: a long entry over a long real change (≥ 25 % of its range) covers it; a 60 s entry with 10 s detected does not", () => {
  const long = covers([pic(485, 860)], [timed(480, 870, ["picture"], "Объяснения 8:00–14:30 на простом фоне.")]);
  assert.equal(long.uncovered, 0);
  assert.equal(long.entries[0].tight, true);
  // 60.1 s entry (over the 30 s rule) with 10 s detected = 16.6 % < 25 %.
  const thin = covers([pic(100, 110)], [timed(80, 140.1, ["picture"])]);
  assert.equal(thin.entries[0].tight, false);
  assert.equal(thin.uncovered, 1);
  // Changed requirement (BL-281 review, the coordinator's rule 2026-12-01, replacing "≤ 30 s is always tight"): an entry covers a
  // segment when it is at most the segment's length + 10 s, or 25 % of it is detected. 30 s over a 1 s change: neither.
  assert.equal(covers([pic(100, 101)], [timed(90, 120, ["picture"])]).uncovered, 1);
  // 11 s over a 1 s change = 1 + 10: covered.
  assert.equal(covers([pic(100, 101)], [timed(95, 106, ["picture"])]).uncovered, 0);
  // 40 s with exactly 10 s detected = 25 %: tight.
  assert.equal(covers([pic(100, 110)], [timed(90, 130, ["picture"])]).uncovered, 0);
});

test("AC-RC-22: a sound-only segment with a picture-only entry is uncovered; with `sound` it is covered", () => {
  assert.equal(covers([snd(400, 410)], [timed(400, 410, ["picture"])]).uncovered, 1);
  assert.equal(covers([snd(400, 410)], [timed(400, 410, ["sound"])]).uncovered, 0);
  // on_screen_text and subtitles answer a picture change, never a sound change.
  assert.equal(covers([pic(400, 410)], [timed(400, 410, ["on_screen_text"])]).uncovered, 0);
  assert.equal(covers([pic(400, 410)], [timed(400, 410, ["subtitles"])]).uncovered, 0);
  assert.equal(covers([snd(400, 410)], [timed(400, 410, ["subtitles"])]).uncovered, 1);
});

test("a picture+sound segment needs both a picture-family and a sound area -- one entry or two", () => {
  const both: DetectedSegment = { fromSeconds: 0, toSeconds: 8.6, kinds: ["picture", "sound"] };
  const onlyPicture = covers([both], [timed(0, 8.5, ["picture"])]);
  assert.equal(onlyPicture.uncovered, 1);
  assert.deepEqual(onlyPicture.segments[0].missingKinds, ["sound"]);
  assert.equal(covers([both], [timed(0, 8.5, ["picture", "sound"])]).uncovered, 0);
  const two = covers([both], [timed(0, 1.2, ["sound"], "Звук двери."), timed(0, 8.5, ["picture"])]);
  assert.equal(two.uncovered, 0);
  assert.deepEqual(two.segments[0].coveredBy, [0, 1]);
});

test("AC-RC-23: a cut at 8:23 is covered by a point entry at 8:23 `timing` (±1 s); `picture` or `sound` answer a timing change too", () => {
  assert.equal(covers([cut(503, 4)], [timed(503, 503, ["timing"], "Убрал 4 с паузы.")]).uncovered, 0);
  assert.equal(covers([cut(503, 4)], [timed(504, 504, ["timing"])]).uncovered, 0);
  assert.equal(covers([cut(503, 4)], [timed(504.2, 504.2, ["timing"])]).uncovered, 1);
  assert.equal(covers([cut(503, 4)], [timed(500, 505, ["picture"])]).uncovered, 0);
  assert.equal(covers([cut(503, 4)], [timed(500, 505, ["on_screen_text"])]).uncovered, 1);
  // A shifted video: 3 s inserted at the start is one change at 0–3 (stage 1), covered by an entry there; nothing after it.
  assert.equal(covers([{ fromSeconds: 0, toSeconds: 3, kinds: ["picture", "sound"] }], [timed(0, 3, ["picture", "sound"], "Вставил 3 с заставки.")]).uncovered, 0);
});

test("AC-RC-24: an entry with no detected segment under it is a ❔ flag and never holds", () => {
  const c = covers([], [timed(300, 305, ["picture"], "Цвет стены чуть теплее.")]);
  assert.equal(c.uncovered, 0);
  assert.equal(c.entries[0].nothingDetected, true);
  assert.equal(c.entries[0].valid, true);
});

test("AC-RC-30: packaging differences are compared by content; a `packaging` entry naming the field covers it", () => {
  const before = { title: "A", description: "D", tags: ["x"], thumbnail: "t.jpg", thumbnailSha256: "a".repeat(64), localizations: { de: { title: "A", description: "D" } }, captions: [{ language: "en", name: "", sha256: "c".repeat(64) }] };
  assert.deepEqual(packagingDifferences(before, { ...before }), []);
  // The thumbnail by its bytes: the same file name with new bytes differs; a new name with the same bytes does not; unknown on either side does not.
  assert.deepEqual(packagingDifferences(before, { ...before, thumbnailSha256: "b".repeat(64) }), ["thumbnail"]);
  assert.deepEqual(packagingDifferences(before, { ...before, thumbnail: "other.jpg" }), []);
  assert.deepEqual(packagingDifferences(before, { ...before, thumbnailSha256: null }), []);
  // Translations by content (key order does not matter), captions by language + file hash (the track name does not matter).
  assert.deepEqual(packagingDifferences(before, { ...before, localizations: { de: { description: "D", title: "A" } } }), []);
  assert.deepEqual(packagingDifferences(before, { ...before, localizations: { de: { title: "B", description: "D" } } }), ["localizations"]);
  assert.deepEqual(packagingDifferences(before, { ...before, captions: [{ language: "en", name: "English", sha256: "c".repeat(64) }] }), []);
  assert.deepEqual(packagingDifferences(before, { ...before, captions: [{ language: "en", name: "", sha256: "d".repeat(64) }] }), ["captions"]);
  assert.deepEqual(packagingDifferences(before, { ...before, title: "B", tags: ["x", "y"], description: "E" }), ["title", "description", "tags"]);

  const c = reviewChangesCoverage({ segments: [], reviewChanges: [{ areas: ["packaging"], fields: ["title"], text: "Короче заголовок." }, { areas: ["packaging"], fields: ["chapters"], text: "Главы." }], packagingDifferences: ["title", "description", "thumbnail"] });
  assert.deepEqual(
    c.packaging.map((p) => [p.field, p.covered]),
    [
      ["title", true],
      ["description", true],
      ["thumbnail", false],
    ]
  );
  assert.equal(c.uncovered, 1);
  // A timed entry never covers a packaging difference.
  assert.equal(reviewChangesCoverage({ segments: [], reviewChanges: [timed(0, 5, ["picture"])], packagingDifferences: ["title"] }).uncovered, 1);
});

// ---- The hold (§5.3) ---------------------------------------------------------------------------------------------------------

const SHA = (c: string) => c.repeat(64);
const NOW = Date.parse("2026-12-01T12:00:00Z");
let seq = 0;
const decision = (kind: "approved" | "returned", fields: Partial<PackageReviewDecision>): PackageReviewDecision => ({
  id: `pr_${++seq}`,
  manifestSha256: SHA("1"),
  video: "V31",
  thumbnailSha256: null,
  kind,
  comment: kind === "returned" ? "Холодильник открыт." : null,
  by: "owner",
  device: "mac",
  at: new Date(NOW - 86_400_000 + seq).toISOString(),
  seq,
  ...fields,
});
const gateState = (decisions: PackageReviewDecision[], aliases: Record<string, string> = {}): OwnerReviewState => ({ required: true, decisions, aliases: new Map(Object.entries(aliases)) });
const OLD = SHA("a");
const NEW = SHA("b");
const returnedOld = decision("returned", { manifestSha256: SHA("1"), videoSha256: OLD, videoSizeBytes: 100 });
const key = (extra: Partial<ReviewChangesKey> = {}): ReviewChangesKey => ({ manifestSha256: SHA("2"), video: "V31", videoSha256: NEW, videoSizeBytes: 120, ...extra });
const packaging = { title: "A", description: "D", tags: ["x"], thumbnailSha256: SHA("t"), localizations: null, captions: [] };

type World = {
  sources?: Record<string, { videoSha256: string; packaging?: unknown; firstSeenAtMs?: number }>;
  fingerprints?: Record<string, { state: "queued" | "running" | "ready" | "failed"; attempts?: number }>;
  diffs?: Record<string, { status: "ok"; segments: DetectedSegment[] } | { status: "unavailable"; reason: string }>;
  firstSeen?: Record<string, number>;
  now?: number;
};
const inputs = (w: World): ReviewChangesInputs => ({
  sourceOf: (m) => {
    const s = w.sources?.[m];
    return s ? { videoSha256: s.videoSha256, packaging: "packaging" in s ? s.packaging : packaging, firstSeenAtMs: s.firstSeenAtMs ?? NOW - 3_600_000 } : null;
  },
  firstSeenOfVideo: (v) => w.firstSeen?.[v] ?? null,
  firstSeenOfManifest: (m) => w.firstSeen?.[`m:${m}`] ?? null,
  fingerprint: (v) => (w.fingerprints?.[v] ? { state: w.fingerprints[v].state, attempts: w.fingerprints[v].attempts ?? 0 } : null),
  diff: (o, n) => w.diffs?.[`${o}>${n}`] ?? null,
  maxAttempts: 3,
  now: w.now ?? NOW,
});
// A world where the baseline and the new mp4 were both fingerprinted and compared, both manifests' snapshots recorded.
const compared = (segments: DetectedSegment[], over: World = {}): World => ({
  sources: { [SHA("1")]: { videoSha256: OLD }, [SHA("2")]: { videoSha256: NEW } },
  fingerprints: { [OLD]: { state: "ready" }, [NEW]: { state: "ready" } },
  diffs: { [`${OLD}>${NEW}`]: { status: "ok", segments } },
  firstSeen: { [NEW]: NOW - 5 * 60_000 },
  ...over,
});
const problemOf = (state: OwnerReviewState, w: World | null, k: ReviewChangesKey = key()) => reviewGateWithChanges(state, w ? inputs(w) : null).problemOf(k);

test("AC-RC-08: first review (no gate decision on this video) → no comparison, no hold", () => {
  const state = gateState([decision("returned", { video: "V30", videoSha256: OLD, videoSizeBytes: 100 })]);
  assert.deepEqual(reviewChangesStateOf(state, key(), inputs(compared([pic(1, 5)]))), { state: "first_review" });
  assert.deepEqual(problemOf(state, compared([pic(1, 5)])), { code: "owner_review_pending" });
});

test("AC-RC-09: no baseline (its mp4 never fingerprinted here, or a legacy manifest-only decision with no known mp4) → «сверка недоступна», pending", () => {
  const state = gateState([returnedOld]);
  const notFingerprinted = compared([pic(1, 5)], { fingerprints: { [NEW]: { state: "ready" } } });
  assert.deepEqual(reviewChangesStateOf(state, key(), inputs(notFingerprinted)), { state: "unavailable", reason: "no_baseline", baseline: { manifestSha256: SHA("1"), videoSha256: OLD, decision: "returned", decidedAt: returnedOld.at } });
  assert.deepEqual(problemOf(state, notFingerprinted), { code: "owner_review_pending" });
  const failedBaseline = compared([pic(1, 5)], { fingerprints: { [OLD]: { state: "failed", attempts: 3 }, [NEW]: { state: "ready" } } });
  assert.equal((reviewChangesStateOf(state, key(), inputs(failedBaseline)) as { reason?: string }).reason, "no_baseline");
  // A legacy decision keyed by its manifest only, whose manifest this computer never recorded.
  const legacy = gateState([decision("returned", { manifestSha256: SHA("9") })]);
  assert.deepEqual(reviewChangesStateOf(legacy, key(), inputs(compared([pic(1, 5)]))), { state: "unavailable", reason: "no_baseline", baseline: null });
  assert.deepEqual(problemOf(legacy, compared([pic(1, 5)])), { code: "owner_review_pending" });
  // Nothing recorded can be read on this computer at all.
  assert.deepEqual(problemOf(state, null), { code: "owner_review_pending" });
});

test("a legacy manifest-only decision finds its mp4 through the manifest snapshot recorded here", () => {
  const legacy = gateState([decision("returned", { manifestSha256: SHA("1") })]);
  assert.deepEqual(problemOf(legacy, compared([pic(1, 5)])), { code: "owner_review_changes_uncommented", params: { uncovered: 1, segments: 1 } });
  // ... and when that manifest stated the very same mp4, the package is not in review for a media change: nothing held.
  const same = compared([pic(1, 5)], { sources: { [SHA("1")]: { videoSha256: NEW }, [SHA("2")]: { videoSha256: NEW } } });
  assert.deepEqual(reviewChangesStateOf(legacy, key(), inputs(same)), { state: "same_media" });
  assert.deepEqual(problemOf(legacy, same), { code: "owner_review_pending" });
});

test("AC-RC-10: the same media as the standing decision (also through a BL-263 recode alias) → no comparison, no hold", () => {
  const approved = decision("approved", { manifestSha256: SHA("1"), video: "V31", videoSha256: NEW, videoSizeBytes: 120 });
  assert.deepEqual(reviewChangesStateOf(gateState([approved]), key(), inputs(compared([pic(1, 5)]))), { state: "same_media" });
  assert.equal(problemOf(gateState([approved]), compared([pic(1, 5)])), null);
  // The recode V31 -> S4 renamed the files; the bytes are the same: the approval follows the alias, nothing compared.
  assert.equal(problemOf(gateState([approved], { V31: "S4" }), compared([pic(1, 5)]), key({ video: "S4" })), null);
  // A return of the same mp4 stays a return.
  const returnedSame = decision("returned", { videoSha256: NEW, videoSizeBytes: 120 });
  assert.equal(problemOf(gateState([returnedSame]), compared([pic(1, 5)]))?.code, "owner_review_returned");
});

test("a recoded video's new mp4 is compared against the decision made under its old code", () => {
  const state = gateState([decision("returned", { video: "V31", videoSha256: OLD, videoSizeBytes: 100 })], { V31: "S4" });
  assert.deepEqual(problemOf(state, compared([pic(1, 5)]), key({ video: "S4" })), { code: "owner_review_changes_uncommented", params: { uncovered: 1, segments: 1 } });
});

test("AC-RC-11/12: an uncovered segment holds the package; with every segment covered it waits for the owner as today", () => {
  const state = gateState([returnedOld]);
  const world = compared([pic(0, 8.6), pic(34.2, 52.4)]);
  assert.deepEqual(problemOf(state, world, key({ reviewChanges: [timed(0, 8.5, ["picture"])] })), { code: "owner_review_changes_uncommented", params: { uncovered: 1, segments: 2 } });
  assert.deepEqual(problemOf(state, world, key({ reviewChanges: [timed(0, 8.5, ["picture"]), timed(34, 52, ["picture"])] })), { code: "owner_review_pending" });
});

test("AC-RC-25: the manifest's reviewReplies never cover a segment (only reviewChanges is read)", () => {
  const state = gateState([returnedOld]);
  const k = { ...key(), reviewReplies: [{ issueId: "pr_1.1", status: "fixed", text: "Закрыл.", atSeconds: 2 }] } as ReviewChangesKey;
  assert.equal(problemOf(state, compared([pic(1, 5)]), k)?.code, "owner_review_changes_uncommented");
});

test("AC-RC-13: while the comparison runs the package is held as checking; after 60 min or on failure «сверка недоступна», pending", () => {
  const state = gateState([returnedOld]);
  const running = compared([], { diffs: {}, fingerprints: { [OLD]: { state: "ready" }, [NEW]: { state: "running" } } });
  assert.deepEqual(problemOf(state, running), { code: "owner_review_changes_checking" });
  const st = reviewChangesStateOf(state, key(), inputs(running));
  assert.equal(st.state, "checking");
  assert.equal(st.state === "checking" && st.untilMs - st.sinceMs, 60 * 60_000);
  // Nothing recorded for the new mp4 yet (the job has not seen it): checking from now.
  assert.deepEqual(problemOf(state, compared([], { diffs: {}, firstSeen: {}, fingerprints: { [OLD]: { state: "ready" } } })), { code: "owner_review_changes_checking" });
  // 59:59 after first sight: still checking; at 60:00: unavailable.
  const at = (ms: number) => compared([], { diffs: {}, fingerprints: { [OLD]: { state: "ready" }, [NEW]: { state: "queued" } }, firstSeen: { [NEW]: NOW - ms } });
  assert.equal(problemOf(state, at(REVIEW_CHANGES_LIMITS.checkingMs - 1000))?.code, "owner_review_changes_checking");
  assert.deepEqual(problemOf(state, at(REVIEW_CHANGES_LIMITS.checkingMs)), { code: "owner_review_pending" });
  assert.equal((reviewChangesStateOf(state, key(), inputs(at(REVIEW_CHANGES_LIMITS.checkingMs))) as { reason?: string }).reason, "check_timeout");
  // The new mp4's extraction failed for good: unavailable at once.
  const failed = compared([], { diffs: {}, fingerprints: { [OLD]: { state: "ready" }, [NEW]: { state: "failed", attempts: 3 } } });
  assert.equal((reviewChangesStateOf(state, key(), inputs(failed)) as { reason?: string }).reason, "check_failed");
  assert.deepEqual(problemOf(state, failed), { code: "owner_review_pending" });
  // A failure that will be retried keeps it checking (bounded).
  assert.equal(problemOf(state, compared([], { diffs: {}, fingerprints: { [OLD]: { state: "ready" }, [NEW]: { state: "failed", attempts: 1 } } }))?.code, "owner_review_changes_checking");
  // A comparison that could not be made (frame rates differ, AC-RC-34; or failed) never holds.
  for (const reason of ["frame_rate_differs", "compare_failed", "something_new"]) {
    const w = compared([], { diffs: { [`${OLD}>${NEW}`]: { status: "unavailable", reason } } });
    assert.deepEqual(problemOf(state, w), { code: "owner_review_pending" });
  }
});

test("AC-RC-14: an approved package whose mp4 changed before upload is pending again and compared against the approved mp4", () => {
  const state = gateState([decision("approved", { videoSha256: OLD, videoSizeBytes: 100 })]);
  const st = reviewChangesStateOf(state, key(), inputs(compared([snd(400, 410)])));
  assert.equal(st.state, "ready");
  assert.equal(st.state === "ready" && st.baseline.decision, "approved");
  assert.equal(st.state === "ready" && st.baseline.videoSha256, OLD);
  assert.equal(problemOf(state, compared([snd(400, 410)]))?.code, "owner_review_changes_uncommented");
});

test("the latest gate decision on the video is the baseline (an approval after a return)", () => {
  const MID = SHA("c");
  const state = gateState([decision("returned", { manifestSha256: SHA("0"), videoSha256: OLD, videoSizeBytes: 100 }), decision("approved", { manifestSha256: SHA("1"), videoSha256: MID, videoSizeBytes: 110 })]);
  const w = compared([pic(1, 5)], { fingerprints: { [MID]: { state: "ready" }, [NEW]: { state: "ready" } }, diffs: { [`${MID}>${NEW}`]: { status: "ok", segments: [] } }, sources: { [SHA("1")]: { videoSha256: MID }, [SHA("2")]: { videoSha256: NEW } } });
  const st = reviewChangesStateOf(state, key(), inputs(w));
  assert.equal(st.state === "ready" && st.baseline.videoSha256, MID);
  assert.deepEqual(problemOf(state, w), { code: "owner_review_pending" });
});

test("AC-RC-15: the hold never makes a package ready -- every input 'covered' and no approval: owner_review_pending", () => {
  const state = gateState([returnedOld]);
  assert.deepEqual(problemOf(state, compared([])), { code: "owner_review_pending" });
  assert.deepEqual(problemOf(state, compared([pic(1, 5)]), key({ reviewChanges: [timed(1, 5, ["picture"])] })), { code: "owner_review_pending" });
  // A channel without the gate: no problem at all, as before (and nothing compared).
  assert.equal(reviewGateWithChanges({ required: false, decisions: [], aliases: new Map() }, inputs(compared([pic(1, 5)]))).problemOf(key()), null);
  // A failing read of what was recorded: pending, never null.
  const broken: ReviewChangesInputs = { ...inputs(compared([pic(1, 5)])), diff: () => { throw new Error("db"); } };
  assert.deepEqual(reviewGateWithChanges(state, broken).problemOf(key()), { code: "owner_review_pending" });
});

test("AC-RC-30: a packaging difference holds a package in review for an mp4 change until a `packaging` entry names it", () => {
  const state = gateState([returnedOld]);
  const changedTitle = (over: World = {}) => compared([], { sources: { [SHA("1")]: { videoSha256: OLD, packaging }, [SHA("2")]: { videoSha256: NEW, packaging: { ...packaging, title: "B" } } }, ...over });
  // New bytes, no detected segment, a title difference: held.
  assert.deepEqual(problemOf(state, changedTitle()), { code: "owner_review_changes_uncommented", params: { uncovered: 1, segments: 0 } });
  assert.deepEqual(problemOf(state, changedTitle(), key({ reviewChanges: [{ areas: ["packaging"], fields: ["title"], text: "Новый заголовок." }] })), { code: "owner_review_pending" });
  // A packaging-only re-package (the same mp4, approved): never back in review, never held (ADR 0072).
  const approvedNew = gateState([decision("approved", { videoSha256: NEW, videoSizeBytes: 120 })]);
  assert.equal(problemOf(approvedNew, changedTitle()), null);
  // The baseline's snapshot was never recorded here: nothing to compare, no packaging hold.
  assert.deepEqual(problemOf(state, compared([], { sources: { [SHA("2")]: { videoSha256: NEW, packaging: { ...packaging, title: "B" } } } })), { code: "owner_review_pending" });
});

test("a rewritten manifest whose snapshot is not recorded yet waits (bounded), never reaches the owner and then disappears", () => {
  const state = gateState([returnedOld]);
  const rewritten = (firstSeenMs: number | null) =>
    compared([pic(1, 5)], { sources: { [SHA("1")]: { videoSha256: OLD } }, firstSeen: { [NEW]: NOW - 2 * 3_600_000, ...(firstSeenMs !== null ? { [`m:${SHA("2")}`]: firstSeenMs } : {}) } });
  const k = key({ reviewChanges: [timed(1, 5, ["picture"])] });
  assert.equal(problemOf(state, rewritten(null), k)?.code, "owner_review_changes_checking");
  assert.equal(problemOf(state, rewritten(NOW - 60_000), k)?.code, "owner_review_changes_checking");
  assert.deepEqual(problemOf(state, rewritten(NOW - REVIEW_CHANGES_LIMITS.checkingMs), k), { code: "owner_review_pending" });
});

// ---- BL-281 stage 3: the plan package's counts (plan §5.5) -------------------------------------------------------------------

test("stage 3: the plan package's counts -- uncommented / covered with segments and packaging apart, checking, unavailable, none", () => {
  const state = gateState([returnedOld]);
  const titled = compared([pic(0, 8.6), pic(34.2, 52.4)], { sources: { [SHA("1")]: { videoSha256: OLD, packaging }, [SHA("2")]: { videoSha256: NEW, packaging: { ...packaging, title: "B" } } } });
  const of = (w: World, k: ReviewChangesKey = key()) => reviewChangesSummaryOf(reviewChangesStateOf(state, k, inputs(w)));
  // Two picture segments, one covered; the title changed, not covered: 1 + 1 uncovered.
  assert.deepEqual(of(titled, key({ reviewChanges: [timed(0, 8.5, ["picture"])] })), { state: "uncommented", segments: 2, uncoveredSegments: 1, packagingDifferences: 1, uncoveredPackaging: 1 });
  assert.deepEqual(of(titled, key({ reviewChanges: [timed(0, 8.5, ["picture"]), timed(34, 52, ["picture"]), { areas: ["packaging"], fields: ["title"], text: "Новый заголовок." }] })), {
    state: "covered",
    segments: 2,
    uncoveredSegments: 0,
    packagingDifferences: 1,
    uncoveredPackaging: 0,
  });
  assert.deepEqual(of(compared([], { diffs: {}, fingerprints: { [OLD]: { state: "ready" }, [NEW]: { state: "running" } } })), { state: "checking", segments: 0, uncoveredSegments: 0, packagingDifferences: 0, uncoveredPackaging: 0 });
  assert.deepEqual(of(compared([], { fingerprints: { [NEW]: { state: "ready" } } })), { state: "unavailable", reason: "no_baseline", segments: 0, uncoveredSegments: 0, packagingDifferences: 0, uncoveredPackaging: 0 });
  // Not in review for an mp4 change: nothing to show.
  assert.equal(reviewChangesSummaryOf({ state: "first_review" }), null);
  assert.equal(reviewChangesSummaryOf({ state: "same_media" }), null);
  assert.equal(reviewChangesSummaryOf({ state: "not_required" }), null);
});


// BL-281 review (the coordinator's rule, 2026-12-01): an entry covers a segment only if it overlaps it (±1 s), its area fits, and
// EITHER it is at most the segment's length + 10 s OR at least 25 % of its own range is detected change. Hand-stated cases below.
test("tiling: 31 tiles of 30 s over a 927 s video with five 1 s changes cover none of them", () => {
  const segments = [pic(100, 101), pic(250, 251), pic(400, 401), pic(600, 601), pic(800, 801)];
  const tiles = Array.from({ length: 31 }, (_, i) => timed(i * 30, Math.min(927, i * 30 + 30), ["picture"], `Правка ${i + 1}.`));
  const c = covers(segments, tiles);
  assert.equal(c.uncovered, 5);
  assert.ok(c.segments.every((s) => !s.covered));
});

test("tiling on a Short: two 30 s tiles over 1 s changes are rejected; entries hugging the changes pass", () => {
  const segments = [pic(10, 11), pic(40, 41)];
  assert.equal(covers(segments, [timed(0, 30, ["picture"], "Первая половина."), timed(30, 60, ["picture"], "Вторая половина.")]).uncovered, 2);
  assert.equal(covers(segments, [timed(9.5, 11.5, ["picture"], "Кружка."), timed(40, 41, ["picture"], "Тень.")]).uncovered, 0);
});

test("honest tight entries still pass: 0:34–0:52 over 0:34.2–0:52.4; 5:00–5:02 over a 1 s change; a point entry on a cut", () => {
  assert.equal(covers([pic(34.2, 52.4)], [timed(34, 52, ["picture"], "Персонаж А.")]).uncovered, 0);
  assert.equal(covers([pic(300.5, 301.5)], [timed(300, 302, ["picture"], "Небо.")]).uncovered, 0);
  assert.equal(covers([cut(503, 4)], [timed(503, 503, ["timing"], "Пауза.")]).uncovered, 0);
});

test("a large real rework under one long entry passes by the 25 % rule (accepted residual risk, RISK-164)", () => {
  assert.equal(covers([pic(485, 860)], [timed(480, 870, ["picture"], "Объяснения на простом фоне.")]).uncovered, 0);
});

test("the same text on several entries is named for the agent (text_repeated) and changes no coverage", () => {
  const c = covers([pic(10, 11)], [timed(9.5, 11.5, ["picture"], "Поправил."), timed(200, 201, ["picture"], " поправил. "), timed(300, 301, ["sound"], "Другое.")]);
  assert.deepEqual(c.entries.map((e) => [e.valid, e.problems]), [[true, ["text_repeated"]], [true, ["text_repeated"]], [true, []]]);
  assert.equal(c.uncovered, 0);
});

// BL-281 review: «checking» never lasts without a bound -- a key without a manifest (no snapshot can ever be recorded for it) waits at
// most 60 minutes from its mp4's first sighting, then «сверка недоступна» (check_timeout), never a hold.
test("a key without a manifest is bounded by its mp4's first sighting: checking, then check_timeout", () => {
  const state = gateState([returnedOld]);
  const k = key({ manifestSha256: null });
  const early = reviewChangesStateOf(state, k, inputs(compared([pic(1, 5)], { firstSeen: { [NEW]: NOW - 10 * 60_000 } })));
  assert.deepEqual(early, { state: "checking", baseline: { manifestSha256: SHA("1"), videoSha256: OLD, decision: "returned", decidedAt: returnedOld.at }, sinceMs: NOW - 10 * 60_000, untilMs: NOW + 50 * 60_000 });
  const late = reviewChangesStateOf(state, k, inputs(compared([pic(1, 5)], { firstSeen: { [NEW]: NOW - 61 * 60_000 } })));
  assert.deepEqual(late, { state: "unavailable", reason: "check_timeout", baseline: { manifestSha256: SHA("1"), videoSha256: OLD, decision: "returned", decidedAt: returnedOld.at } });
});

// BL-281 review: the current side's thumbnail is the cover as it is NOW -- a cover overwritten after the manifest (same manifest, new
// bytes) is a packaging difference; the baseline keeps its first-sight snapshot; an unknown current hash is no difference.
test("a thumbnail overwritten after the manifest is listed; the baseline keeps its first-sight snapshot", () => {
  const state = gateState([returnedOld]);
  const fresh = (hash: string | null | undefined) => ({ ...inputs(compared([])), currentThumbnailSha256: (m: string) => (m === SHA("2") ? hash : undefined) });
  const changed = reviewChangesStateOf(state, key(), fresh(SHA("u")));
  assert.equal(changed.state, "ready");
  assert.deepEqual(changed.state === "ready" && changed.coverage.packaging.map((p) => p.field), ["thumbnail"]);
  const same = reviewChangesStateOf(state, key(), fresh(undefined));
  assert.deepEqual(same.state === "ready" && same.coverage.packaging, []);
  const unknown = reviewChangesStateOf(state, key(), fresh(null));
  assert.deepEqual(unknown.state === "ready" && unknown.coverage.packaging, [], "an unknown hash on either side is no difference");
});

test("a snapshot whose packaging could not be read is no difference (never a false hold)", () => {
  const w = compared([], { sources: { [SHA("1")]: { videoSha256: OLD, packaging: null }, [SHA("2")]: { videoSha256: NEW } } });
  const s = reviewChangesStateOf(gateState([returnedOld]), key(), inputs(w));
  assert.deepEqual(s.state === "ready" && s.coverage.packaging, []);
});
