// BL-281 stage 1 test support: synthetic fingerprints (no ffmpeg) built from an edit list over deterministic "sources", so the
// comparison's cases (inserts, cuts, replaced picture or sound, still stretches, shifted sound) are stated by hand in seconds.
// A source is textured, moving animation-like picture (a smooth noise texture panned slowly, a new texture every few seconds) and
// speech-like band levels. Used only by tests.

import { FINGERPRINT_FORMAT_VERSION, PICTURE_HEIGHT, PICTURE_PIXELS, PICTURE_WIDTH, SOUND_BANDS, SOUND_HOP_SECONDS, type Fingerprint } from "@/lib/media-fingerprints";

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TEX_W = 192;
const TEX_H = 108;
const SCENE_SECONDS = 4;

/** A smooth noise texture (values 30..225), blurred so neighbouring pixels differ by a few levels. */
function texture(seed: number): Float32Array {
  const rnd = mulberry32(seed);
  let t = Float32Array.from({ length: TEX_W * TEX_H }, () => rnd() * 255);
  for (let pass = 0; pass < 3; pass++) {
    const out = new Float32Array(t.length);
    for (let y = 0; y < TEX_H; y++)
      for (let x = 0; x < TEX_W; x++) {
        let s = 0;
        let n = 0;
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++) {
            const yy = Math.min(TEX_H - 1, Math.max(0, y + dy));
            const xx = Math.min(TEX_W - 1, Math.max(0, x + dx));
            s += t[yy * TEX_W + xx];
            n++;
          }
        out[y * TEX_W + x] = s / n;
      }
    t = out;
  }
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of t) {
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  return t.map((v) => 30 + ((v - lo) / (hi - lo)) * 195);
}

export type SyntheticSource = {
  frame(tSeconds: number): Uint8Array;
  bands(tSeconds: number): number[];
};

/** A moving, textured source; `seed` makes another, unrelated one. */
export function movingSource(seed: number): SyntheticSource {
  const textures = new Map<number, Float32Array>();
  const tex = (scene: number) => {
    let t = textures.get(scene);
    if (!t) {
      t = texture(seed * 1000 + scene);
      textures.set(scene, t);
      if (textures.size > 8) textures.delete(textures.keys().next().value as number);
    }
    return t;
  };
  const frames = new Map<number, Uint8Array>();
  const frameAt = (tSeconds: number) => {
    const key = Math.round(tSeconds * 30_000);
    let f = frames.get(key);
    if (!f) {
      f = render(tSeconds);
      frames.set(key, f);
    }
    return f;
  };
  function render(tSeconds: number): Uint8Array {
    {
      const scene = Math.floor(tSeconds / SCENE_SECONDS);
      const local = tSeconds - scene * SCENE_SECONDS;
      const rnd = mulberry32(seed * 7919 + scene);
      const vx = (rnd() - 0.5) * 24; // texture pixels per second
      const vy = (rnd() - 0.5) * 12;
      const x0 = 40 + local * vx;
      const y0 = 30 + local * vy;
      const t = tex(scene);
      const out = new Uint8Array(PICTURE_PIXELS);
      for (let y = 0; y < PICTURE_HEIGHT; y++)
        for (let x = 0; x < PICTURE_WIDTH; x++) {
          const fx = x0 + x * 1.5;
          const fy = y0 + y * 1.5;
          const ix = Math.floor(fx);
          const iy = Math.floor(fy);
          const ax = fx - ix;
          const ay = fy - iy;
          const g = (xx: number, yy: number) => t[Math.min(TEX_H - 1, Math.max(0, yy)) * TEX_W + Math.min(TEX_W - 1, Math.max(0, xx))];
          const v = g(ix, iy) * (1 - ax) * (1 - ay) + g(ix + 1, iy) * ax * (1 - ay) + g(ix, iy + 1) * (1 - ax) * ay + g(ix + 1, iy + 1) * ax * ay;
          out[y * PICTURE_WIDTH + x] = Math.round(v);
        }
      return out;
    }
  }
  return {
    frame: frameAt,
    bands(tSeconds) {
      // Syllable-like bursts: each band follows its own slow and fast modulation, about −45..−5 dB.
      return Array.from({ length: SOUND_BANDS }, (_, b) => {
        const r = mulberry32(seed * 31 + b);
        const f1 = 0.3 + r() * 0.7;
        const f2 = 3 + r() * 4;
        const p1 = r() * 6.28;
        const p2 = r() * 6.28;
        return -25 + 12 * Math.sin(2 * Math.PI * f1 * tSeconds + p1) + 8 * Math.sin(2 * Math.PI * f2 * tSeconds + p2) - b;
      });
    },
  };
}

/** A still frame and silence (a held title card). */
export function stillSource(seed: number): SyntheticSource {
  const frame = movingSource(seed).frame(1.234);
  return { frame: () => frame, bands: () => Array.from({ length: SOUND_BANDS }, () => -60) };
}

export type Piece = { source: SyntheticSource; from: number; to: number };

export type BuildOptions = {
  fps?: number;
  /** The picture's edit list on the new timeline. */
  picture: Piece[];
  /** The sound's edit list (default: the picture's). */
  sound?: Piece[];
  /** Added to every pixel: deterministic noise of ± this many levels (a re-encode). */
  pictureNoise?: number;
  /** Added to every band: noise of ± this many dB (a re-encode). */
  soundNoiseDb?: number;
  /** Changes a frame after it is sampled (new-timeline seconds). */
  editFrame?: (t: number, frame: Uint8Array) => void;
  seed?: number;
};

function sample<T>(pieces: Piece[], step: number, at: (source: SyntheticSource, t: number) => T): T[] {
  const out: T[] = [];
  let timeline = 0;
  for (const piece of pieces) {
    const length = piece.to - piece.from;
    const start = Math.ceil(timeline / step - 1e-9);
    const end = Math.ceil((timeline + length) / step - 1e-9);
    for (let k = start; k < end; k++) out.push(at(piece.source, piece.from + (k * step - timeline)));
    timeline += length;
  }
  return out;
}

export function buildFingerprint(options: BuildOptions): Fingerprint {
  const fps = options.fps ?? 30;
  const rnd = mulberry32(options.seed ?? 99);
  const frames = sample(options.picture, 1 / fps, (s, t) => Uint8Array.from(s.frame(t)));
  frames.forEach((frame, k) => {
    options.editFrame?.(k / fps, frame);
    if (options.pictureNoise)
      for (let p = 0; p < frame.length; p++) frame[p] = Math.max(0, Math.min(255, frame[p] + Math.round((rnd() * 2 - 1) * options.pictureNoise)));
  });
  const picture = new Uint8Array(frames.length * PICTURE_PIXELS);
  frames.forEach((f, k) => picture.set(f, k * PICTURE_PIXELS));
  const hops = sample(options.sound ?? options.picture, SOUND_HOP_SECONDS, (s, t) => s.bands(t));
  const sound = new Uint8Array(hops.length * SOUND_BANDS);
  hops.forEach((row, k) =>
    row.forEach((db, b) => {
      const noisy = db + (options.soundNoiseDb ? (rnd() * 2 - 1) * options.soundNoiseDb : 0);
      sound[k * SOUND_BANDS + b] = Math.max(0, Math.min(255, Math.round((Math.max(-60, noisy) + 60) * 2)));
    })
  );
  return {
    formatVersion: FINGERPRINT_FORMAT_VERSION,
    frameRate: fps,
    picture,
    pictureFrames: frames.length,
    sound,
    soundFrames: hops.length,
    hasSound: hops.length > 0,
    durationSeconds: frames.length / fps,
  };
}
