import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { CARDS, CH, cardOf, harness, png } from "@/test-support/script-reviews-harness";

// BL-295 review fix 4: the cost of one episode at full size -- 516 shots in 43 scenes, 10 versions of it (v1-v9 answered «ок», v10
// waiting with every shot carried over). A measurement, not a guard: it runs only with YTM_SCRIPT_REVIEW_MEASURE=1 and prints its
// numbers, with how long each submit held the process-wide lock (wall time varies with the machine and its load; the guards that
// cannot flake are the port-call counts in review-fixes.test.ts). Temporary root, in-memory store and draft table (the real store's
// read is not part of these numbers).

const MEASURE = process.env.YTM_SCRIPT_REVIEW_MEASURE === "1";
const SHOTS = 516;
const PER_SCENE = 12;
const VERSIONS = 10;
const FRAME_PAD = 256 * 1024;

const ids = Array.from({ length: SHOTS }, (_, i) => `SC-${String(Math.floor(i / PER_SCENE) + 1).padStart(2, "0")}.${String((i % PER_SCENE) + 1).padStart(2, "0")}`);

test("measure: 516 shots x 10 versions -- ownerGet, one frame, a mark, a scene send", { skip: !MEASURE && "set YTM_SCRIPT_REVIEW_MEASURE=1 to measure" }, async () => {
  const h = await harness();
  // Each frame a real PNG padded to ~256 KB after its end chunk (the header probe reads the start; the hash reads every byte).
  for (const id of ids) await writeFile(path.join(h.ws, cardOf(id).imagePath), Buffer.concat([png(64), randomBytes(FRAME_PAD)]));
  // How long each call holds the process-wide lock (every mark and send of the owner waits behind it).
  const held: number[] = [];
  const lock = h.ports.withLock;
  h.ports.withLock = (fn) =>
    lock(async () => {
      const t0 = performance.now();
      try {
        return await fn();
      } finally {
        held.push(Math.round((performance.now() - t0) * 10) / 10);
      }
    });
  const time = async <T>(fn: () => Promise<T>) => {
    const t0 = performance.now();
    const value = await fn();
    return { value, ms: Math.round((performance.now() - t0) * 10) / 10 };
  };
  const submits: Array<{ ms: number; lockMs: number }> = [];
  let last = "";
  for (let v = 1; v <= VERSIONS; v += 1) {
    // Another start of the first shot each version: another file (not a duplicate), the same content (timing is not content).
    await h.writeEpisode(ids.map((id, i) => cardOf(id, { note: `${id}: a line of dialogue`, start: i === 0 ? `0:0${v % 10}` : "0:02" })), CARDS, false);
    h.tick();
    held.length = 0;
    const submitted = await time(() => h.service.submit({ channelId: CH, episodeId: "EP-01", source: { kind: "shot_cards", path: CARDS } }, { tokenId: "t" }));
    submits.push({ ms: submitted.ms, lockMs: held[0] });
    last = submitted.value.review.reviewId;
    if (v < VERSIONS) {
      await h.service.saveDraft(CH, last, { stamp: null, marks: ids.map((shotId) => ({ shotId, verdict: "ok" as const })) });
      h.tick();
      await h.service.send(CH, last, { all: true }, "owner");
      h.tick();
    }
  }
  const get = await time(() => h.service.ownerGet(CH, last));
  assert.equal(get.value.shots.length, SHOTS);
  assert.ok(get.value.shots.every((s) => s.carriedFromVersion === VERSIONS - 1));
  const frame = await time(() => h.service.shotImage(CH, last, ids[300]));
  assert.ok(frame.value);
  const mark = await time(() => h.service.saveDraft(CH, last, { stamp: get.value.draftStamp, marks: [{ shotId: ids[0], verdict: "return", comment: "darker" }] }));
  const send = await time(() => h.service.send(CH, last, { sceneIds: ["SC-02"], approve: true }, "owner"));
  assert.equal(send.value.decision.scenes[0].status, "approved");
  const list = await time(() => h.service.ownerList(CH));
  console.log(
    JSON.stringify({ shots: SHOTS, versions: VERSIONS, submit: { first: submits[0], others: submits.slice(1) }, ownerGetMs: get.ms, shotImageMs: frame.ms, saveDraftMs: mark.ms, sceneSendMs: send.ms, ownerListMs: list.ms })
  );
});
