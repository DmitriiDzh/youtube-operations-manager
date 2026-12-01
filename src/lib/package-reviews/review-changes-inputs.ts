import type { DetectedSegment, ReviewChangesInputs } from "./review-changes";

// BL-281 stage 2 (REVIEW_CHANGES_PLAN.md §5.2-§5.3): the hold's inputs built from this computer's recorded rows (schema 131), as
// plain data. Pure apart from `observed`, the process's memory of when a read first met an mp4 or a manifest the job has not
// recorded yet -- so the checking bound holds without a row (a restart starts that clock again; it is bounded either way).

type SourceRow = { manifestSha256: string; videoSha256: string; packagingJson: string; firstSeenAt: Date };
type FingerprintRow = { videoSha256: string; formatVersion: number; state: string; attempts: number };
type DiffRow = { oldSha256: string; newSha256: string; resultJson: string };

/** The bound on remembered first reads (one entry per package version; never reached in practice). */
const OBSERVED_LIMIT = 5000;

/** A stored segment of the expected shape (a damaged row reads as `compare_failed`: never a hold, never a silently dropped change). */
function isStoredSegment(value: unknown): boolean {
  const s = value as Partial<DetectedSegment> | null;
  return (
    !!s &&
    typeof s.fromSeconds === "number" &&
    typeof s.toSeconds === "number" &&
    Number.isFinite(s.fromSeconds) &&
    Number.isFinite(s.toSeconds) &&
    s.toSeconds >= s.fromSeconds &&
    Array.isArray(s.kinds) &&
    s.kinds.length > 0 &&
    s.kinds.every((k) => k === "picture" || k === "sound" || k === "timing")
  );
}

function parse(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export function reviewChangesInputsOf(input: {
  channelId: string;
  sources: readonly SourceRow[];
  fingerprints: readonly FingerprintRow[];
  diffs: readonly DiffRow[];
  observed: Map<string, number>;
  /** BL-281 review: the current thumbnail hash of manifests read now (absent: the snapshot's). */
  currentThumbnails?: ReadonlyMap<string, string | null>;
  formatVersion: number;
  maxAttempts: number;
  now: number;
}): ReviewChangesInputs {
  const { channelId, observed, now } = input;
  const observe = (id: string) => {
    const at = observed.get(id);
    if (at !== undefined) return at;
    if (observed.size >= OBSERVED_LIMIT) observed.clear();
    observed.set(id, now);
    return now;
  };
  const byManifest = new Map(input.sources.map((s) => [s.manifestSha256, s]));
  const firstByVideo = new Map<string, number>();
  for (const s of input.sources) firstByVideo.set(s.videoSha256, Math.min(firstByVideo.get(s.videoSha256) ?? Infinity, s.firstSeenAt.getTime()));
  // A row of another fingerprint format is none: it is recomputed, never compared (plan §5.1).
  const fpBySha = new Map(input.fingerprints.filter((r) => r.formatVersion === input.formatVersion).map((r) => [r.videoSha256, r]));
  const diffByPair = new Map(input.diffs.map((d) => [`${d.oldSha256}>${d.newSha256}`, d.resultJson]));
  return {
    sourceOf(manifestSha256) {
      const s = byManifest.get(manifestSha256);
      return s ? { videoSha256: s.videoSha256, packaging: parse(s.packagingJson), firstSeenAtMs: s.firstSeenAt.getTime() } : null;
    },
    firstSeenOfVideo: (videoSha256) => firstByVideo.get(videoSha256) ?? observe(`${channelId}\nv\n${videoSha256}`),
    firstSeenOfManifest: (manifestSha256) => byManifest.get(manifestSha256)?.firstSeenAt.getTime() ?? observe(`${channelId}\nm\n${manifestSha256}`),
    fingerprint(videoSha256) {
      const r = fpBySha.get(videoSha256);
      return r && (r.state === "queued" || r.state === "running" || r.state === "ready" || r.state === "failed") ? { state: r.state, attempts: r.attempts } : null;
    },
    diff(oldSha256, newSha256) {
      const json = diffByPair.get(`${oldSha256}>${newSha256}`);
      if (json === undefined) return null;
      const value = parse(json) as { status?: unknown; segments?: unknown; reason?: unknown } | null;
      if (value?.status === "ok" && Array.isArray(value.segments) && value.segments.every(isStoredSegment)) return { status: "ok", segments: value.segments as DetectedSegment[] };
      return { status: "unavailable", reason: value?.status === "unavailable" && typeof value.reason === "string" ? value.reason : "compare_failed" };
    },
    currentThumbnailSha256: (manifestSha256) => (input.currentThumbnails?.has(manifestSha256) ? input.currentThumbnails.get(manifestSha256)! : undefined),
    maxAttempts: input.maxAttempts,
    now,
  };
}
