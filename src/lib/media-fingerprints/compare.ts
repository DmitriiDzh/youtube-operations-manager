import { PICTURE_HEIGHT, PICTURE_PIXELS, PICTURE_WIDTH, SOUND_BANDS, SOUND_DB_STEP, type ChangeSegment, type CompareResult, type CompareThresholds, type Fingerprint, type SegmentKind } from "./contracts";

// BL-281 stage 1 (plan §2.2, §3.2–§3.4, §9; AC-RC-01..07, 33..35): the pure comparison of two fingerprints of the same format. No I/O,
// no clock but `now` for the stats. The result lists the changed places on the NEW video's timeline.
//
// 1. Candidate offsets (old frame = new frame − offset): an 8×8 mean hash of a new frame every 0.5 s is matched against every old
//    frame; a distinctive match (close, and clearly better than any match more than 1 s away) votes for its offset. Offsets with two
//    or more votes (±1 frame), at most 24, plus 0, each widened by ±0.2 s for the picture and ±0.6 s for the sound.
// 2. Every 100 ms step of the new video is tested under every candidate: the picture frame at the step against the old frame at the
//    offset (±1 frame, or lying between two neighbouring old frames: motion); the 4 sound hops of the step against the old hops at
//    the offset, best of ±100 ms (encoder padding). Missing sound (none, or past its end) is silence.
// 3. A Viterbi path over the candidates, separately for the picture and the sound (the sound may shift against the picture), with a
//    cost for changing the offset; the path starts from offset 0, so a version that starts elsewhere has a jump at 0. A step that
//    does not match under its path's offset is changed; every offset jump of ≥ 2 frames (picture) or ≥ 0.2 s (sound) is a timing
//    change, widened to the stretch where both offsets fit (a cut in a still, silent stretch cannot be placed more exactly). Old
//    content left over after the new video's last frame is a trimmed ending (a timing change at the end).
// 4. Changed runs shorter than 0.3 s are dropped unless they are timing; runs closer than 1 s are merged.

export const DEFAULT_THRESHOLDS: CompareThresholds = Object.freeze({ pictureLevels: 12, picturePixels: 1, soundDb: 3.5 });

const STEP_SECONDS = 0.1;
const HOPS_PER_STEP = 4;
const SOUND_SEARCH_HOPS = 4;
const SWITCH_COST = 30;
const MIN_RUN_STEPS = 3;
const MERGE_GAP_STEPS = 10;
const VOTE_EVERY_SECONDS = 0.5;
const MAX_BASE_OFFSETS = 24;
const AMBIGUITY_CAP_STEPS = 1200; // 120 s each way
const PICTURE_MIN_JUMP_FRAMES = 2;
const SOUND_MIN_JUMP_STEPS = 2;
const TRIM_MIN_SECONDS = 0.3;

const KIND_PICTURE = 1;
const KIND_SOUND = 2;
const KIND_TIMING = 4;

type Hashes = { lo: Uint32Array; hi: Uint32Array; texture: Float32Array };

function hashFrames(fp: Fingerprint, frames: number[]): Hashes {
  const lo = new Uint32Array(frames.length);
  const hi = new Uint32Array(frames.length);
  const texture = new Float32Array(frames.length);
  const cells = new Float64Array(64);
  for (let n = 0; n < frames.length; n++) {
    cells.fill(0);
    const base = frames[n] * PICTURE_PIXELS;
    for (let y = 0; y < PICTURE_HEIGHT; y++) {
      const row = Math.floor((y * 8) / PICTURE_HEIGHT) * 8;
      for (let x = 0; x < PICTURE_WIDTH; x++) cells[row + Math.floor((x * 8) / PICTURE_WIDTH)] += fp.picture[base + y * PICTURE_WIDTH + x];
    }
    let mean = 0;
    for (let i = 0; i < 64; i++) mean += cells[i];
    mean /= 64;
    let l = 0;
    let h = 0;
    let deviation = 0;
    for (let i = 0; i < 64; i++) {
      deviation += Math.abs(cells[i] - mean);
      if (cells[i] > mean) {
        if (i < 32) l |= 1 << i;
        else h |= 1 << (i - 32);
      }
    }
    lo[n] = l >>> 0;
    hi[n] = h >>> 0;
    texture[n] = deviation / 64 / 30;
  }
  return { lo, hi, texture };
}

function popcount(x: number): number {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/** Step 1: the base offsets (in picture frames) the distinctive hash matches vote for, plus 0. */
function voteOffsets(oldFp: Fingerprint, newFp: Fingerprint): number[] {
  const fps = newFp.frameRate;
  const oldHashes = hashFrames(oldFp, Array.from({ length: oldFp.pictureFrames }, (_, i) => i));
  const sampled: number[] = [];
  for (let k = 0; ; k++) {
    const f = Math.round(k * VOTE_EVERY_SECONDS * fps);
    if (f >= newFp.pictureFrames) break;
    sampled.push(f);
  }
  const newHashes = hashFrames(newFp, sampled);
  const oneSecond = Math.max(1, Math.round(fps));
  const distances = new Uint8Array(oldFp.pictureFrames);
  const votes = new Map<number, number>();
  for (let n = 0; n < sampled.length; n++) {
    if (newHashes.texture[n] < 0.15) continue;
    const l = newHashes.lo[n];
    const h = newHashes.hi[n];
    let best = 99;
    let bestF = -1;
    for (let f = 0; f < oldFp.pictureFrames; f++) {
      const d = popcount(l ^ oldHashes.lo[f]) + popcount(h ^ oldHashes.hi[f]);
      distances[f] = d;
      if (d < best) {
        best = d;
        bestF = f;
      }
    }
    if (bestF < 0 || best > 4) continue;
    let second = 99;
    for (let f = 0; f < oldFp.pictureFrames; f++) if (Math.abs(f - bestF) > oneSecond && distances[f] < second) second = distances[f];
    if (second - best < 3) continue;
    const offset = sampled[n] - bestF;
    votes.set(offset, (votes.get(offset) ?? 0) + 1);
  }
  // Votes for neighbouring offsets (±1 frame: near-identical consecutive frames) count together; the strongest first.
  const scored = [...votes.keys()]
    .map((o) => ({ o, score: (votes.get(o - 1) ?? 0) + (votes.get(o) ?? 0) + (votes.get(o + 1) ?? 0), own: votes.get(o) ?? 0 }))
    .filter((v) => v.score >= 2)
    .sort((a, b) => b.score - a.score || b.own - a.own || Math.abs(a.o) - Math.abs(b.o));
  const base: number[] = [];
  for (const v of scored) {
    if (base.length >= MAX_BASE_OFFSETS) break;
    if (!base.some((o) => Math.abs(o - v.o) <= 1)) base.push(v.o);
  }
  if (!base.includes(0)) base.push(0);
  return base;
}

function widen(list: number[], radius: number): number[] {
  const set = new Set<number>();
  for (const o of list) for (let k = -radius; k <= radius; k++) set.add(o + k);
  return [...set].sort((a, b) => a - b);
}

function viterbi(steps: number, candidates: number[], ok: Uint8Array): Int32Array {
  const K = candidates.length;
  let cost = new Float64Array(K);
  // The path starts from offset 0: any other start costs one switch (a version that starts elsewhere has a jump at 0).
  for (let k = 0; k < K; k++) cost[k] = candidates[k] === 0 ? 0 : SWITCH_COST + 0.01 * Math.abs(candidates[k]);
  const back = new Int32Array(steps * K);
  let next = new Float64Array(K);
  for (let j = 0; j < steps; j++) {
    let bp = 0;
    for (let k = 1; k < K; k++) if (cost[k] < cost[bp]) bp = k;
    for (let k = 0; k < K; k++) {
      const stay = cost[k];
      const sw = cost[bp] + SWITCH_COST + 0.01 * Math.abs(candidates[k] - candidates[bp]);
      const local = ok[j * K + k] ? 0 : 1;
      if (j === 0 || stay <= sw) {
        next[k] = stay + local;
        back[j * K + k] = k;
      } else {
        next[k] = sw + local;
        back[j * K + k] = bp;
      }
    }
    [cost, next] = [next, cost];
  }
  let k = 0;
  for (let q = 1; q < K; q++) if (cost[q] < cost[k]) k = q;
  const path = new Int32Array(steps);
  for (let j = steps - 1; j >= 0; j--) {
    path[j] = k;
    k = back[j * K + k];
  }
  return path;
}

const round2 = (x: number) => Math.round(x * 100) / 100;

/** Compares two fingerprints of the same format and frame rate (AC-RC-34: a different rate is never compared). */
export function compareFingerprints(oldFp: Fingerprint, newFp: Fingerprint, thresholds: CompareThresholds = DEFAULT_THRESHOLDS, now: () => number = Date.now): CompareResult {
  const started = now();
  if (oldFp.formatVersion !== newFp.formatVersion) return { status: "unavailable", reason: "format_differs" };
  if (Math.abs(oldFp.frameRate - newFp.frameRate) > 0.01) return { status: "unavailable", reason: "frame_rate_differs" };
  const fps = newFp.frameRate;
  const framesPerStep = fps * STEP_SECONDS;
  const steps = Math.floor(newFp.pictureFrames / framesPerStep);
  if (steps === 0 || oldFp.pictureFrames === 0) return { status: "unavailable", reason: "empty" };
  const newFrameAt = (j: number) => Math.min(newFp.pictureFrames - 1, Math.round(j * framesPerStep));

  // --- picture test -------------------------------------------------------------------------------------------------------
  const levels = thresholds.pictureLevels;
  const maxPixels = thresholds.picturePixels;
  const A = oldFp.picture;
  const B = newFp.picture;
  const frameMatches = (i: number, jr: number): boolean => {
    if (i < 0 || i >= oldFp.pictureFrames) return false;
    const oa = i * PICTURE_PIXELS;
    const ob = jr * PICTURE_PIXELS;
    let c = 0;
    for (let p = 0; p < PICTURE_PIXELS; p++) {
      const d = A[oa + p] - B[ob + p];
      if ((d > levels || d < -levels) && ++c >= maxPixels) return false;
    }
    return true;
  };
  const between = (i0: number, jr: number): boolean => {
    if (i0 < 0 || i0 + 1 >= oldFp.pictureFrames) return false;
    const o0 = i0 * PICTURE_PIXELS;
    const o1 = o0 + PICTURE_PIXELS;
    const ob = jr * PICTURE_PIXELS;
    let c = 0;
    for (let p = 0; p < PICTURE_PIXELS; p++) {
      const x = A[o0 + p];
      const y = A[o1 + p];
      const v = B[ob + p];
      if ((v < (x < y ? x : y) - levels || v > (x > y ? x : y) + levels) && ++c >= maxPixels) return false;
    }
    return true;
  };
  const pictureOk = (j: number, d: number): boolean => {
    const jr = newFrameAt(j);
    const i = jr - d;
    return frameMatches(i, jr) || frameMatches(i - 1, jr) || frameMatches(i + 1, jr) || between(i - 1, jr) || between(i, jr);
  };

  // --- sound test (missing hops are silence: the floor byte 0) ---------------------------------------------------------------
  const soundLimit = thresholds.soundDb / SOUND_DB_STEP; // in stored steps
  const SA = oldFp.hasSound ? oldFp.sound : new Uint8Array(0);
  const SB = newFp.hasSound ? newFp.sound : new Uint8Array(0);
  const oldHops = SA.length / SOUND_BANDS;
  const newHops = SB.length / SOUND_BANDS;
  const at = (S: Uint8Array, hops: number, hop: number, band: number) => (hop >= 0 && hop < hops ? S[hop * SOUND_BANDS + band] : 0);
  const soundOk = (j: number, dSteps: number): boolean => {
    const bj = j * HOPS_PER_STEP;
    const base = (j - dSteps) * HOPS_PER_STEP;
    for (let t = -SOUND_SEARCH_HOPS; t <= SOUND_SEARCH_HOPS; t++) {
      let sum = 0;
      for (let q = 0; q < HOPS_PER_STEP; q++) for (let k = 0; k < SOUND_BANDS; k++) sum += Math.abs(at(SA, oldHops, base + t + q, k) - at(SB, newHops, bj + q, k));
      if (sum / (SOUND_BANDS * HOPS_PER_STEP) <= soundLimit) return true;
    }
    return false;
  };

  // --- candidates, ok tables, paths ------------------------------------------------------------------------------------------
  const base = voteOffsets(oldFp, newFp);
  const pictureCandidates = widen(base, Math.max(1, Math.round(0.2 * fps)));
  const soundCandidates = widen([...new Set(base.map((o) => Math.round(o / framesPerStep)))], 6);
  const okTable = (candidates: number[], test: (j: number, d: number) => boolean) => {
    const K = candidates.length;
    const ok = new Uint8Array(steps * K);
    for (let j = 0; j < steps; j++) for (let k = 0; k < K; k++) ok[j * K + k] = test(j, candidates[k]) ? 1 : 0;
    return ok;
  };
  const pOk = okTable(pictureCandidates, pictureOk);
  const sOk = okTable(soundCandidates, soundOk);
  const pPath = viterbi(steps, pictureCandidates, pOk);
  const sPath = viterbi(steps, soundCandidates, sOk);

  const kind = new Uint8Array(steps);
  const PK = pictureCandidates.length;
  const SK = soundCandidates.length;
  for (let j = 0; j < steps; j++) kind[j] = (pOk[j * PK + pPath[j]] ? 0 : KIND_PICTURE) | (sOk[j * SK + sPath[j]] ? 0 : KIND_SOUND);

  // Timing changes: every offset jump, widened to where both offsets fit.
  const markJumps = (path: Int32Array, candidates: number[], ok: Uint8Array, minJump: number) => {
    const K = candidates.length;
    const zero = candidates.indexOf(0);
    for (let j = 0; j < steps; j++) {
      const before = j === 0 ? zero : path[j - 1];
      const after = path[j];
      if (Math.abs(candidates[after] - candidates[before]) < minJump) continue;
      let s = j;
      while (s > 0 && j - s < AMBIGUITY_CAP_STEPS && ok[(s - 1) * K + after] && ok[(s - 1) * K + before]) s--;
      let e = j;
      while (e + 1 < steps && e - j < AMBIGUITY_CAP_STEPS && ok[(e + 1) * K + before] && ok[(e + 1) * K + after]) e++;
      for (let q = s; q <= e; q++) kind[q] |= KIND_TIMING;
    }
  };
  markJumps(pPath, pictureCandidates, pOk, PICTURE_MIN_JUMP_FRAMES);
  markJumps(sPath, soundCandidates, sOk, SOUND_MIN_JUMP_STEPS);

  // A trimmed ending: old frames left after the new video's last frame under the final offset.
  const endOffset = pictureCandidates[pPath[steps - 1]];
  const leftoverFrames = oldFp.pictureFrames - (newFp.pictureFrames - endOffset);
  const trimmed = leftoverFrames >= TRIM_MIN_SECONDS * fps;
  if (trimmed) kind[steps - 1] |= KIND_TIMING;

  // Runs, dropped when short (unless timing), merged when close.
  type Run = { s: number; e: number; bits: number };
  const runs: Run[] = [];
  for (let j = 0; j < steps; ) {
    if (!kind[j]) {
      j++;
      continue;
    }
    let e = j;
    let bits = 0;
    while (e < steps && kind[e]) bits |= kind[e++];
    if (e - j >= MIN_RUN_STEPS || bits & KIND_TIMING) runs.push({ s: j, e, bits });
    j = e;
  }
  const merged: Run[] = [];
  for (const r of runs) {
    const last = merged.at(-1);
    if (last && r.s - last.e <= MERGE_GAP_STEPS) {
      last.e = r.e;
      last.bits |= r.bits;
    } else merged.push({ ...r });
  }

  const duration = newFp.pictureFrames / fps;
  const pictureOffsetAt = (j: number) => (j < 0 ? 0 : pictureCandidates[pPath[Math.min(j, steps - 1)]]);
  const soundOffsetAt = (j: number) => (j < 0 ? 0 : soundCandidates[sPath[Math.min(j, steps - 1)]]);
  const segments: ChangeSegment[] = merged.map((r) => {
    const kinds: SegmentKind[] = [];
    if (r.bits & KIND_PICTURE) kinds.push("picture");
    if (r.bits & KIND_SOUND) kinds.push("sound");
    if (r.bits & KIND_TIMING) kinds.push("timing");
    const segment: ChangeSegment = { fromSeconds: round2(r.s * STEP_SECONDS), toSeconds: round2(Math.min(duration, r.e * STEP_SECONDS)), kinds };
    if (r.bits & KIND_TIMING) {
      // Net offset across the run: picture first; a sound-only shift when the picture's offset did not move.
      let netSeconds = (pictureOffsetAt(r.e) - pictureOffsetAt(r.s - 1)) / fps;
      if (netSeconds === 0) netSeconds = (soundOffsetAt(r.e) - soundOffsetAt(r.s - 1)) * STEP_SECONDS;
      if (trimmed && r.e === steps) netSeconds -= leftoverFrames / fps;
      if (netSeconds >= 0.05) segment.insertedSeconds = round2(netSeconds);
      else if (netSeconds <= -0.05) segment.removedSeconds = round2(-netSeconds);
    }
    return segment;
  });
  return { status: "ok", segments, stats: { pictureCandidates: PK, soundCandidates: SK, steps, ms: now() - started } };
}
