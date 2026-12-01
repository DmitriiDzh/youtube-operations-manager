import { SOUND_BANDS, SOUND_DB_STEP, SOUND_FLOOR_DB, SOUND_HOP_SAMPLES, SOUND_SAMPLE_RATE, SOUND_WINDOW_SAMPLES } from "./contracts";

// BL-281 stage 1 (plan §2.2): the sound fingerprint -- mono 8 kHz s16le in, one row of 12 band levels per 25 ms hop out. Streaming
// (fed chunk by chunk from ffmpeg's stdout, keeps only the last window), pure.

const FFT_SIZE = 1024;
const BIN_HZ = SOUND_SAMPLE_RATE / FFT_SIZE;
/** Band edges in FFT bins: 12 log-spaced bands from 100 to 3800 Hz. */
const EDGES = Array.from({ length: SOUND_BANDS + 1 }, (_, i) => Math.round((100 * Math.pow(3800 / 100, i / SOUND_BANDS)) / BIN_HZ));
const HANN = Float64Array.from({ length: SOUND_WINDOW_SAMPLES }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (SOUND_WINDOW_SAMPLES - 1)));

const COS = Float64Array.from({ length: FFT_SIZE / 2 }, (_, k) => Math.cos((-2 * Math.PI * k) / FFT_SIZE));
const SIN = Float64Array.from({ length: FFT_SIZE / 2 }, (_, k) => Math.sin((-2 * Math.PI * k) / FFT_SIZE));

/** In-place radix-2 FFT of exactly FFT_SIZE points (twiddles from the tables above). */
function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len / 2;
    const step = n / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < half; k++) {
        const wr = COS[k * step];
        const wi = SIN[k * step];
        const ar = re[i + k + half];
        const ai = im[i + k + half];
        const xr = ar * wr - ai * wi;
        const xi = ar * wi + ai * wr;
        re[i + k + half] = re[i + k] - xr;
        im[i + k + half] = im[i + k] - xi;
        re[i + k] += xr;
        im[i + k] += xi;
      }
    }
  }
}

/** A band level in dB as the stored byte (0.5 dB steps above the floor, clamped). */
export function encodeDb(db: number): number {
  return Math.max(0, Math.min(255, Math.round((Math.max(SOUND_FLOOR_DB, db) - SOUND_FLOOR_DB) / SOUND_DB_STEP)));
}

export function decodeDb(byte: number): number {
  return SOUND_FLOOR_DB + byte * SOUND_DB_STEP;
}

/** The 12 band levels (dB) of one window of samples in [-1, 1]. Exported for tests. */
export function bandLevels(samples: Float64Array): number[] {
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  for (let i = 0; i < SOUND_WINDOW_SAMPLES; i++) re[i] = (samples[i] ?? 0) * HANN[i];
  fft(re, im);
  const out: number[] = [];
  for (let b = 0; b < SOUND_BANDS; b++) {
    let energy = 1e-9;
    for (let k = EDGES[b]; k < Math.max(EDGES[b + 1], EDGES[b] + 1); k++) energy += re[k] * re[k] + im[k] * im[k];
    out.push(Math.max(SOUND_FLOOR_DB, 10 * Math.log10(energy)));
  }
  return out;
}

/** Streaming analyzer: `push` s16le bytes as they arrive; `finish` returns hops × 12 bytes. */
export function createSoundBandsAnalyzer() {
  const rows: number[] = [];
  let carry: Buffer = Buffer.alloc(0);
  // Samples not yet consumed by a full window, as floats.
  let samples = new Float64Array(0);
  const window = new Float64Array(SOUND_WINDOW_SAMPLES);
  const consume = () => {
    let start = 0;
    while (samples.length - start >= SOUND_WINDOW_SAMPLES) {
      for (let i = 0; i < SOUND_WINDOW_SAMPLES; i++) window[i] = samples[start + i];
      for (const db of bandLevels(window)) rows.push(encodeDb(db));
      start += SOUND_HOP_SAMPLES;
    }
    samples = samples.slice(start);
  };
  return {
    push(chunk: Buffer): void {
      const bytes = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
      const whole = bytes.length - (bytes.length % 2);
      carry = Buffer.from(bytes.subarray(whole));
      const added = new Float64Array(samples.length + whole / 2);
      added.set(samples, 0);
      for (let i = 0; i < whole / 2; i++) added[samples.length + i] = bytes.readInt16LE(i * 2) / 32768;
      samples = added;
      consume();
    },
    finish(): { bands: Uint8Array; frames: number } {
      return { bands: Uint8Array.from(rows), frames: rows.length / SOUND_BANDS };
    },
  };
}
