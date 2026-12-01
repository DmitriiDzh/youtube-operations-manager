// BL-281 stage 1 (docs/roadmap/plans/REVIEW_CHANGES_PLAN.md §5.1, ADR 0078 §5): picture and sound fingerprints of a video, stored
// as files keyed by the video's SHA-256, and the pure comparison of two of them. A shared leaf (AGENTS.md §M): no reviews, packages,
// channels or database here -- the composition layer decides which videos to fingerprint and keeps the index rows.

export * from "./contracts";
export { compareFingerprints, DEFAULT_THRESHOLDS } from "./compare";
export { createFingerprintWriter, decodeFingerprint, FingerprintFileError, readFingerprintFile } from "./file-format";
export { extractFingerprint, FingerprintExtractError, parseStreamProbe, pictureArgs, soundArgs } from "./extract";
export type { ExtractErrorCode, ExtractOptions, ExtractResult } from "./extract";
export { bandLevels, createSoundBandsAnalyzer, decodeDb, encodeDb } from "./sound-bands";
export { COMPARE_TIMEOUT_MS, COMPARE_WORKER_SCRIPT, compareFingerprintFiles, CompareOffThreadError } from "./off-thread";
export type { CompareOffThreadErrorCode, FingerprintFilePair } from "./off-thread";
