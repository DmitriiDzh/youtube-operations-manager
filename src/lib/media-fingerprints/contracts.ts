// BL-281 stage 1 (docs/roadmap/plans/REVIEW_CHANGES_PLAN.md §2.2, §3.3, §5.1; ADR 0078 §5): pure types and the fingerprint format.
// A shared leaf (AGENTS.md §M): it knows videos and their fingerprints, never reviews, packages or channels.

/**
 * Format v1 (plan §3.3): picture 64×36 grey (area scaling) at the source frame rate, at most 30 fps; sound mono 8 kHz in 12
 * log-spaced bands from 100 to 3800 Hz, a 100 ms Hann window every 25 ms, −60 dB floor. A different format is a new version: a
 * stored fingerprint of another version is recomputed, never compared with this one.
 */
export const FINGERPRINT_FORMAT_VERSION = 1;
/** Failed extractions of one mp4 after which it is not tried again (the job's bound; the hold then reads «сверка недоступна»). */
export const FINGERPRINT_MAX_ATTEMPTS = 3;
export const PICTURE_WIDTH = 64;
export const PICTURE_HEIGHT = 36;
export const PICTURE_PIXELS = PICTURE_WIDTH * PICTURE_HEIGHT;
export const MAX_PICTURE_FPS = 30;
export const SOUND_SAMPLE_RATE = 8000;
export const SOUND_BANDS = 12;
export const SOUND_WINDOW_SAMPLES = 800; // 100 ms
export const SOUND_HOP_SAMPLES = 200; // 25 ms
export const SOUND_HOP_SECONDS = SOUND_HOP_SAMPLES / SOUND_SAMPLE_RATE;
export const SOUND_FLOOR_DB = -60;
/** Stored band levels are bytes: (dB − floor) × 2, i.e. 0.5 dB steps from −60 dB up to +67.5 dB. */
export const SOUND_DB_STEP = 0.5;

/** A decoded fingerprint (in memory). */
export type Fingerprint = {
  formatVersion: number;
  /** The picture sampling rate (the source's, at most 30). */
  frameRate: number;
  /** Frames × 2304 grey bytes, row by row. */
  picture: Uint8Array;
  pictureFrames: number;
  /** Hops × 12 band bytes (see `SOUND_DB_STEP`); empty when the video has no sound. */
  sound: Uint8Array;
  soundFrames: number;
  hasSound: boolean;
  /** The container's duration as ffprobe reported it, else derived from the picture frames. */
  durationSeconds: number;
};

/** What the fingerprint file's header states (the format's own fields, no path, no channel). */
export type FingerprintHeader = {
  formatVersion: number;
  videoSha256: string;
  frameRate: number;
  durationSeconds: number;
  hasSound: boolean;
  soundFrames: number;
};

export type SegmentKind = "picture" | "sound" | "timing";

/**
 * One changed place on the NEW video's timeline. `timing`: the offset between the two versions changed here (a cut or an insert);
 * its range spans where the change cannot be placed more exactly (a cut inside a still, silent stretch spans the stretch). Net
 * removed / inserted seconds across the segment, when the offset differs before and after it.
 */
export type ChangeSegment = {
  fromSeconds: number;
  toSeconds: number;
  kinds: SegmentKind[];
  removedSeconds?: number;
  insertedSeconds?: number;
};

export type CompareResult =
  | { status: "ok"; segments: ChangeSegment[]; stats: CompareStats }
  | { status: "unavailable"; reason: "frame_rate_differs" | "format_differs" | "empty" };

export type CompareStats = {
  pictureCandidates: number;
  soundCandidates: number;
  steps: number;
  ms: number;
};

/** The sensitivity (plan §2.2, §3.4, AC-RC-04): fixed per format version; never tuned per pair. */
export type CompareThresholds = {
  /** A pixel differs when its grey level differs by more than this (0–255). */
  pictureLevels: number;
  /** A frame differs when at least this many pixels differ. */
  picturePixels: number;
  /** A 100 ms sound step differs when the mean band difference exceeds this (dB). */
  soundDb: number;
};
