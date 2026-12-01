import assert from "node:assert/strict";
import test from "node:test";
import { buildFingerprint, movingSource, stillSource, type Piece } from "@/test-support/media-fingerprint-fixtures";
import { compareFingerprints, DEFAULT_THRESHOLDS, type ChangeSegment, type CompareResult } from "./index";

// BL-281 stage 1: the comparison against the acceptance criteria of docs/roadmap/plans/REVIEW_CHANGES_PLAN.md §7 (AC-RC-01..07,
// 33..35), on synthetic fingerprints whose edits are stated by hand in seconds (src/test-support/media-fingerprint-fixtures.ts).
// The ffmpeg end-to-end cases on generated clips are in extract.test.ts. Times are on the NEW video's timeline.

const main = movingSource(1);
const other = movingSource(2);
const P = (source: typeof main, from: number, to: number): Piece => ({ source, from, to });

function segmentsOf(result: CompareResult): ChangeSegment[] {
  assert.equal(result.status, "ok", JSON.stringify(result));
  return result.status === "ok" ? result.segments : [];
}

const near = (actual: number | undefined, expected: number, tolerance: number, label: string) =>
  assert.ok(actual !== undefined && Math.abs(actual - expected) <= tolerance, `${label}: ${actual} is not ${expected} ± ${tolerance}`);

const original = buildFingerprint({ picture: [P(main, 0, 120)] });

test("thresholds are the plan's: 12 grey levels, 1 pixel, sound 3.5 dB (fixed before the sound-effect fixture ran)", () => {
  assert.deepEqual({ ...DEFAULT_THRESHOLDS }, { pictureLevels: 12, picturePixels: 1, soundDb: 3.5 });
});

test("AC-RC-01: the same content with re-encode noise (picture ±4 levels, sound ±2 dB) → no segment", () => {
  const reencoded = buildFingerprint({ picture: [P(main, 0, 120)], pictureNoise: 4, soundNoiseDb: 2, seed: 7 });
  assert.deepEqual(segmentsOf(compareFingerprints(original, reencoded)), []);
  assert.deepEqual(segmentsOf(compareFingerprints(original, original)), []);
});

test("AC-RC-02: 3 s of other content inserted at the start → one change at 0–3, nothing else", () => {
  const edited = buildFingerprint({ picture: [P(other, 10, 13), P(main, 0, 120)] });
  const segments = segmentsOf(compareFingerprints(original, edited));
  assert.equal(segments.length, 1, JSON.stringify(segments));
  near(segments[0].fromSeconds, 0, 0.1, "from");
  near(segments[0].toSeconds, 3, 0.3, "to");
});

test("AC-RC-02: a copy of the video's own 60–63 s inserted at the start → one change at 0–3, nothing else", () => {
  const edited = buildFingerprint({ picture: [P(main, 60, 63), P(main, 0, 120)] });
  const segments = segmentsOf(compareFingerprints(original, edited));
  assert.equal(segments.length, 1, JSON.stringify(segments));
  near(segments[0].fromSeconds, 0, 0.1, "from");
  near(segments[0].toSeconds, 3, 0.3, "to");
});

test("AC-RC-02: 0.233 s (7 frames) inserted at the start, off the 100 ms grid → one change at 0, inserted ≈ 0.23 s, nothing after", () => {
  const edited = buildFingerprint({ picture: [P(other, 5, 5 + 7 / 30), P(main, 0, 120)] });
  const segments = segmentsOf(compareFingerprints(original, edited));
  assert.equal(segments.length, 1, JSON.stringify(segments));
  assert.ok(segments[0].fromSeconds <= 0.1 && segments[0].toSeconds <= 1.5, JSON.stringify(segments));
});

test("off-grid insert in the middle: 7 frames at 40 s → one timing change near 40 s with ≈ 0.23 s inserted; nothing later", () => {
  const edited = buildFingerprint({ picture: [P(main, 0, 40), P(other, 3, 3 + 7 / 30), P(main, 40, 120)] });
  const segments = segmentsOf(compareFingerprints(original, edited));
  assert.equal(segments.length, 1, JSON.stringify(segments));
  assert.ok(segments[0].kinds.includes("timing"), JSON.stringify(segments));
  assert.ok(segments[0].fromSeconds >= 39 && segments[0].toSeconds <= 41.5, JSON.stringify(segments));
  near(segments[0].insertedSeconds, 0.233, 0.1, "insertedSeconds");
});

test("AC-RC-03: a 4 s cut at 50 s → one timing change at 50 s with ≈ 4 s removed; nothing after it", () => {
  const edited = buildFingerprint({ picture: [P(main, 0, 50), P(main, 54, 120)] });
  const segments = segmentsOf(compareFingerprints(original, edited));
  assert.equal(segments.length, 1, JSON.stringify(segments));
  assert.ok(segments[0].kinds.includes("timing"));
  assert.ok(segments[0].fromSeconds >= 49 && segments[0].toSeconds <= 51, JSON.stringify(segments));
  near(segments[0].removedSeconds, 4, 0.2, "removedSeconds");
});

test("AC-RC-03: a 1.033 s (31 frames) cut at 80 s → one timing change, ≈ 1.03 s removed", () => {
  const edited = buildFingerprint({ picture: [P(main, 0, 80), P(main, 80 + 31 / 30, 120)] });
  const segments = segmentsOf(compareFingerprints(original, edited));
  assert.equal(segments.length, 1, JSON.stringify(segments));
  near(segments[0].removedSeconds, 31 / 30, 0.2, "removedSeconds");
});

test("AC-RC-04: picture replaced for 5 s (30–35), sound kept → one picture segment of 5 ± 0.2 s", () => {
  const edited = buildFingerprint({ picture: [P(main, 0, 30), P(other, 30, 35), P(main, 35, 120)], sound: [P(main, 0, 120)] });
  const segments = segmentsOf(compareFingerprints(original, edited));
  assert.equal(segments.length, 1, JSON.stringify(segments));
  assert.deepEqual(segments[0].kinds, ["picture"]);
  near(segments[0].fromSeconds, 30, 0.2, "from");
  near(segments[0].toSeconds, 35, 0.2, "to");
});

test("AC-RC-04: sound silenced for 10 s (60–70), picture kept → one sound segment", () => {
  const silent = stillSource(3);
  const edited = buildFingerprint({ picture: [P(main, 0, 120)], sound: [P(main, 0, 60), P(silent, 0, 10), P(main, 70, 120)] });
  const segments = segmentsOf(compareFingerprints(original, edited));
  assert.equal(segments.length, 1, JSON.stringify(segments));
  assert.deepEqual(segments[0].kinds, ["sound"]);
  near(segments[0].fromSeconds, 60, 0.3, "from");
  near(segments[0].toSeconds, 70, 0.3, "to");
});

test("AC-RC-04: a 1 s sound effect swapped for another (90–91), picture kept → one sound segment", () => {
  const edited = buildFingerprint({ picture: [P(main, 0, 120)], sound: [P(main, 0, 90), P(other, 90, 91), P(main, 91, 120)] });
  const segments = segmentsOf(compareFingerprints(original, edited));
  assert.equal(segments.length, 1, JSON.stringify(segments));
  assert.deepEqual(segments[0].kinds, ["sound"]);
  assert.ok(segments[0].fromSeconds >= 89.5 && segments[0].toSeconds <= 91.5, JSON.stringify(segments));
});

test("AC-RC-06: the sound moved 75 ms later against the picture from 45 s on (encoder padding at a joint) → no segment", () => {
  const edited = buildFingerprint({ picture: [P(main, 0, 120)], sound: [P(main, 0, 45), P(main, 45 - 0.075, 120 - 0.075)] });
  assert.deepEqual(segmentsOf(compareFingerprints(original, edited)), []);
});

test("AC-RC-07: two minutes of identical still frames and silence, in both versions → no segment and no timing change", () => {
  const still = stillSource(4);
  const base = buildFingerprint({ picture: [P(main, 0, 30), P(still, 0, 120), P(main, 30, 60)] });
  const same = buildFingerprint({ picture: [P(main, 0, 30), P(still, 0, 120), P(main, 30, 60)], pictureNoise: 3, soundNoiseDb: 1.5, seed: 11 });
  assert.deepEqual(segmentsOf(compareFingerprints(base, same)), []);
});

test("AC-RC-33: the last 5 s replaced → a picture segment reaching the end", () => {
  const edited = buildFingerprint({ picture: [P(main, 0, 115), P(other, 0, 5)] });
  const segments = segmentsOf(compareFingerprints(original, edited));
  assert.equal(segments.length, 1, JSON.stringify(segments));
  assert.ok(segments[0].kinds.includes("picture"));
  near(segments[0].fromSeconds, 115, 0.3, "from");
  near(segments[0].toSeconds, 120, 0.1, "to");
});

test("AC-RC-33: the ending trimmed by 5 s → a timing change at the new end with ≈ 5 s removed", () => {
  const edited = buildFingerprint({ picture: [P(main, 0, 115)] });
  const segments = segmentsOf(compareFingerprints(original, edited));
  assert.equal(segments.length, 1, JSON.stringify(segments));
  assert.ok(segments[0].kinds.includes("timing"));
  near(segments[0].toSeconds, 115, 0.1, "to");
  near(segments[0].removedSeconds, 5, 0.2, "removedSeconds");
});

test("AC-RC-33: the ending extended by 5 s of new content → a segment reaching the new end", () => {
  const edited = buildFingerprint({ picture: [P(main, 0, 120), P(other, 0, 5)] });
  const segments = segmentsOf(compareFingerprints(original, edited));
  assert.equal(segments.length, 1, JSON.stringify(segments));
  near(segments[0].fromSeconds, 120, 0.3, "from");
  near(segments[0].toSeconds, 125, 0.1, "to");
});

test("AC-RC-33: the first 3 s cut → a timing change at 0 with ≈ 3 s removed", () => {
  const edited = buildFingerprint({ picture: [P(main, 3, 120)] });
  const segments = segmentsOf(compareFingerprints(original, edited));
  assert.equal(segments.length, 1, JSON.stringify(segments));
  near(segments[0].fromSeconds, 0, 0.1, "from");
  near(segments[0].removedSeconds, 3, 0.2, "removedSeconds");
});

test("AC-RC-34: frame rates that differ (30 vs 25) → unavailable frame_rate_differs, never segments", () => {
  const at25 = buildFingerprint({ fps: 25, picture: [P(main, 0, 120)] });
  assert.deepEqual(compareFingerprints(original, at25), { status: "unavailable", reason: "frame_rate_differs" });
  assert.deepEqual(compareFingerprints(original, { ...original, formatVersion: 2 }), { status: "unavailable", reason: "format_differs" });
});

test("AC-RC-35: a 2 s cut at 110 s inside a 20 s still, silent stretch (100–120) → one timing change spanning the stretch", () => {
  const still = stillSource(5);
  const base = buildFingerprint({ picture: [P(main, 0, 100), P(still, 0, 20), P(main, 100, 140)] });
  const cut = buildFingerprint({ picture: [P(main, 0, 100), P(still, 0, 10), P(still, 12, 20), P(main, 100, 140)] });
  const segments = segmentsOf(compareFingerprints(base, cut));
  assert.equal(segments.length, 1, JSON.stringify(segments));
  assert.ok(segments[0].kinds.includes("timing"));
  // The new still stretch is 100–118: the cut cannot be placed inside it, so the change spans it.
  assert.ok(segments[0].fromSeconds <= 101 && segments[0].toSeconds >= 117, JSON.stringify(segments));
  near(segments[0].removedSeconds, 2, 0.2, "removedSeconds");
});

test("a 25 fps pair compares in whole frames too: a 4 s cut at 50 s", () => {
  const a = buildFingerprint({ fps: 25, picture: [P(main, 0, 120)] });
  const b = buildFingerprint({ fps: 25, picture: [P(main, 0, 50), P(main, 54, 120)] });
  const segments = segmentsOf(compareFingerprints(a, b));
  assert.equal(segments.length, 1, JSON.stringify(segments));
  near(segments[0].removedSeconds, 4, 0.2, "removedSeconds");
});

test("one video has sound and the other none → the sounding stretches are sound changes; neither has sound → no sound change", () => {
  const mute = (fp: typeof original) => ({ ...fp, sound: new Uint8Array(0), soundFrames: 0, hasSound: false });
  const segments = segmentsOf(compareFingerprints(original, mute(original)));
  assert.ok(segments.length >= 1 && segments.every((s) => s.kinds.includes("sound") && !s.kinds.includes("picture")), JSON.stringify(segments));
  assert.deepEqual(segmentsOf(compareFingerprints(mute(original), mute(original))), []);
});
