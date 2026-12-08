import assert from "node:assert/strict";
import test from "node:test";
import { clipEpisodeEntriesOf } from "@/lib/clip-reviews";
import { imageEpisodeEntriesOf, imageViewOf } from "@/lib/image-reviews";
import type { EpisodeEntry } from "@/lib/review-items";
import { scriptEpisodeEntriesOf } from "@/lib/script-reviews";
import type { ClipReviewClip, ClipReviewDecision, ImageReviewDecision, ImageReviewImage, ScriptReviewDecision, ScriptReviewRecord, VoiceCastingDecision, VoiceCastingRecord } from "@/lib/sync-gateway";
import { castingEpisodeEntriesOf } from "@/lib/voice-castings";

// BL-297 (docs/roadmap/plans/EPISODE_PAGE_PLAN.md §3, AC-EP-03/04/11). Each review module's episode reader, on hand-made store
// snapshots: one entry per subject at its latest non-withdrawn version, with the module's own status mapped to approved / pending /
// returned (approved_with_note and picked count as approved). Expected values are written from the plan's table, not from the code.

const CH = "UC_series";
const OTHER = "UC_other";

const statusOf = (entries: EpisodeEntry[]) => entries.map((e) => `${e.episodeId}|${e.stage}|${e.status}`).sort();

function image(id: string, at: string, extra: Partial<ImageReviewImage> = {}): ImageReviewImage {
  return { imageId: id, channelId: CH, sceneId: "P1", imagePath: `${id}.png`, note: "", batchId: null, requestId: null, width: 1000, height: 3000, sizeBytes: 1, sha256: "a".repeat(64), submittedAt: at, submittedBy: "tok", device: null, ...extra };
}
function imageDecision(imageId: string, kind: ImageReviewDecision["kind"], at = "2026-12-08T12:00:00.000Z"): ImageReviewDecision {
  return { id: `d-${imageId}-${kind}`, imageId, kind, by: kind === "withdrawn" ? "producer" : "owner", comment: kind === "approved" || kind === "withdrawn" ? null : "note", device: null, at };
}

test("AC-EP-03/04: images -- latest per (episode, stage, scene) wins; approved_with_note counts as approved; withdrawn falls back; untagged and other channels are ignored", () => {
  const images: Record<string, ImageReviewImage> = {
    // EP-01 storyboard P1: v1 returned, v2 approved with a note -> approved.
    a1: image("a1", "2026-12-08T10:00:00.000Z", { episodeId: "EP-01", episodeStage: "storyboard" }),
    a2: image("a2", "2026-12-08T11:00:00.000Z", { episodeId: "ep-01", episodeStage: "storyboard" }),
    // EP-01 design P1 (same scene, other stage): pending.
    b1: image("b1", "2026-12-08T10:00:00.000Z", { episodeId: "EP-01", episodeStage: "design" }),
    // EP-02 storyboard P1: v1 returned, v2 withdrawn -> v1 counts (returned).
    c1: image("c1", "2026-12-08T10:00:00.000Z", { episodeId: "EP-02", episodeStage: "storyboard" }),
    c2: image("c2", "2026-12-08T11:00:00.000Z", { episodeId: "EP-02", episodeStage: "storyboard" }),
    // EP-03: only a withdrawn image -> no entry.
    d1: image("d1", "2026-12-08T10:00:00.000Z", { episodeId: "EP-03", episodeStage: "design" }),
    // Untagged, and another channel's tagged image: never entries.
    e1: image("e1", "2026-12-08T10:00:00.000Z"),
    f1: image("f1", "2026-12-08T10:00:00.000Z", { channelId: OTHER, episodeId: "EP-01", episodeStage: "storyboard" }),
  };
  const decisions = Object.fromEntries(
    [imageDecision("a1", "returned"), imageDecision("a2", "approved_with_note"), imageDecision("c1", "returned"), imageDecision("c2", "withdrawn"), imageDecision("d1", "withdrawn"), imageDecision("f1", "returned")].map((d) => [d.id, d])
  );
  const entries = imageEpisodeEntriesOf({ images, decisions }, CH);
  assert.deepEqual(statusOf(entries), ["EP-01|design|pending", "EP-02|storyboard|returned", "ep-01|storyboard|approved"].sort());
});

function clip(id: string, at: string, extra: Partial<ClipReviewClip> = {}): ClipReviewClip {
  return { clipId: id, channelId: CH, sceneId: "S1", clipPath: `${id}.mp4`, note: "n", startSec: null, endSec: null, durationSeconds: 30, sizeBytes: 1, sha256: "b".repeat(64), submittedAt: at, submittedBy: "tok", device: null, ...extra };
}
function clipDecision(clipId: string, kind: ClipReviewDecision["kind"]): ClipReviewDecision {
  return { id: `d-${clipId}`, clipId, kind, by: kind === "withdrawn" ? "producer" : "owner", comment: kind === "returned" ? "fix" : null, device: null, at: "2026-12-08T12:00:00.000Z" };
}

test("AC-EP-03: clips -- the newest version of a scene decides (v1 returned, v2 pending -> pending); the animatic and the tests are separate stages", () => {
  const clips = {
    v1: clip("v1", "2026-12-08T09:00:00.000Z", { episodeId: "EP-01", episodeStage: "animatic" }),
    v2: clip("v2", "2026-12-08T10:00:00.000Z", { episodeId: "EP-01", episodeStage: "animatic" }),
    t1: clip("t1", "2026-12-08T10:00:00.000Z", { sceneId: "walk", episodeId: "EP-01", episodeStage: "animation_test" }),
  };
  const decisions = { "d-v1": clipDecision("v1", "returned"), "d-t1": clipDecision("t1", "approved") };
  assert.deepEqual(statusOf(clipEpisodeEntriesOf({ clips, decisions }, CH)), ["EP-01|animatic|pending", "EP-01|animation_test|approved"]);
});

function casting(id: string, character: string, at: string, episodeId?: string): VoiceCastingRecord {
  return { castingId: id, channelId: CH, character, testText: null, note: null, variants: [], requestId: null, submittedAt: at, submittedBy: "tok", device: null, ...(episodeId ? { episodeId } : {}) };
}
function castingDecision(castingId: string, kind: VoiceCastingDecision["kind"]): VoiceCastingDecision {
  return { id: `d-${castingId}`, castingId, kind, by: kind === "withdrawn" ? "producer" : "owner", variantId: kind === "picked" ? "v1" : null, comment: kind === "returned" ? "older" : null, device: null, at: "2026-12-08T12:00:00.000Z" };
}

test("AC-EP-03/04: castings -- per character the latest decides (v1 returned, v2 picked -> approved); picked counts as approved; untagged ignored", () => {
  const castings = {
    a: casting("a", "PLAYER-A", "2026-12-08T09:00:00.000Z", "EP-01"),
    b: casting("b", "player-a", "2026-12-08T10:00:00.000Z", "EP-01"),
    c: casting("c", "BOSS", "2026-12-08T10:00:00.000Z", "EP-01"),
    d: casting("d", "NPC", "2026-12-08T10:00:00.000Z"),
  };
  const decisions = { "d-a": castingDecision("a", "returned"), "d-b": castingDecision("b", "picked"), "d-d": castingDecision("d", "returned") };
  assert.deepEqual(statusOf(castingEpisodeEntriesOf({ castings, decisions }, CH)), ["EP-01|casting|approved", "EP-01|casting|pending"]);
});

function review(id: string, episodeId: string, version: number, scenes: string[]): ScriptReviewRecord {
  return {
    reviewId: id,
    channelId: CH,
    episodeId,
    version,
    title: null,
    note: null,
    source: { kind: "shot_cards", path: "x.json", sizeBytes: 1, sha256: "c".repeat(64) },
    copy: { path: "y.json", sizeBytes: 1, sha256: "d".repeat(64) },
    shots: scenes.map((sceneId, i) => ({ shotId: `${sceneId}.${i}`, sceneId, image: null, contentHash: "e".repeat(64) })),
    submittedAt: `2026-12-08T0${version}:00:00.000Z`,
    submittedBy: "tok",
    device: null,
    requestId: null,
  };
}
const send = (reviewId: string, scenes: Array<[string, "approved" | "returned"]>, id = `s-${reviewId}`): ScriptReviewDecision => ({
  id,
  reviewId,
  kind: "sent",
  by: "owner",
  at: "2026-12-08T12:00:00.000Z",
  device: null,
  scenes: scenes.map(([sceneId, status]) => ({ sceneId, status, shots: [] })),
});
const withdrawal = (reviewId: string): ScriptReviewDecision => ({ id: `w-${reviewId}`, reviewId, kind: "withdrawn", by: "producer", at: "2026-12-08T13:00:00.000Z", device: null, scenes: [] });

test("AC-EP-03: script -- the episode's latest version decides, one entry per scene; a wholly withdrawn latest falls back to the earlier version", () => {
  const reviews = {
    // EP-01: v1 returned in SC-01; v2 pending in both scenes -> only v2 counts.
    r1: review("r1", "EP-01", 1, ["SC-01"]),
    r2: review("r2", "EP-01", 2, ["SC-01", "SC-02"]),
    // EP-02: v1 approved; v2 withdrawn -> v1 counts.
    r3: review("r3", "EP-02", 1, ["SC-01"]),
    r4: review("r4", "EP-02", 2, ["SC-01"]),
    // EP-03: v1 with SC-01 approved and SC-02 returned in one send.
    r5: review("r5", "EP-03", 1, ["SC-01", "SC-02"]),
    // EP-04: only a withdrawn version -> no entry.
    r6: review("r6", "EP-04", 1, ["SC-01"]),
  };
  const decisions = Object.fromEntries(
    [send("r1", [["SC-01", "returned"]]), send("r3", [["SC-01", "approved"]]), withdrawal("r4"), send("r5", [["SC-01", "approved"], ["SC-02", "returned"]]), withdrawal("r6")].map((d) => [d.id, d])
  );
  assert.deepEqual(statusOf(scriptEpisodeEntriesOf({ reviews, decisions }, CH)), [
    "EP-01|script|pending",
    "EP-01|script|pending",
    "EP-02|script|approved",
    "EP-03|script|approved",
    "EP-03|script|returned",
  ]);
  // Another channel's reviews are never read.
  assert.deepEqual(scriptEpisodeEntriesOf({ reviews, decisions }, OTHER), []);
});

// Review fix (coordinator, BL-297 item 6): a record from the other computer's document is read without a schema -- a malformed episode
// field reads as no episode and never throws (the image module must not turn «недоступно» over one bad record).
test("AC-EP-05: images -- a malformed synced episodeId / episodeStage is no episode, never a throw; the valid ones still count", () => {
  const images = {
    ok: image("ok", "2026-12-08T10:00:00.000Z", { episodeId: "EP-01", episodeStage: "design" }),
    n: image("n", "2026-12-08T10:00:00.000Z", { episodeId: 7 as unknown as string, episodeStage: "design" }),
    o: image("o", "2026-12-08T10:00:00.000Z", { episodeId: { x: 1 } as unknown as string, episodeStage: "storyboard" }),
    s: image("s", "2026-12-08T10:00:00.000Z", { episodeId: "EP-02", episodeStage: "animatic" as unknown as "design" }),
    p: image("p", "2026-12-08T10:00:00.000Z", { episodeId: "EP 03", episodeStage: "design" }),
    i: image("i", "2026-12-08T10:00:00.000Z", { episodeId: "EP-04" }),
  };
  assert.deepEqual(statusOf(imageEpisodeEntriesOf({ images, decisions: {} }, CH)), ["EP-01|design|pending"]);
  for (const id of ["n", "o", "s", "p", "i"]) {
    const view = imageViewOf(images[id as keyof typeof images], []);
    assert.deepEqual([view.episodeId, view.episodeStage], [null, null], id);
  }
});
