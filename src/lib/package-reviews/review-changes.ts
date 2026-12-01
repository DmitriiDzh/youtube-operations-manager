import { OWNER_REVIEW_CHANGES_CHECKING, OWNER_REVIEW_CHANGES_UNCOMMENTED, type OwnerReviewState, type ReviewKey } from "./contracts";
import { decisionsOfVideo } from "./issues";
import { ownerReviewProblemOf, standingDecision, type OwnerReviewProblem } from "./model";

// BL-281 stage 2 (docs/roadmap/plans/REVIEW_CHANGES_PLAN.md §4, §5.3, §5.4; ADR 0078 §1-§4): the changes since the owner's last
// review -- the manifest's `reviewChanges` read (strictly for coverage, leniently for display), the coverage rule, the packaging
// differences, the hold state of one package and the gate with the hold composed in. Pure: the detected segments, the fingerprint
// index and the packaging snapshots arrive as plain data (`ReviewChangesInputs`); this module imports no fingerprint code
// (AGENTS.md §M). The hold is a promise about what the owner sees first, never a safety gate: whatever goes wrong here, the package is
// `owner_review_pending` as before (ADR 0078 §2), and only the owner's approval makes it ready.

export const REVIEW_CHANGE_TIMED_AREAS = ["picture", "sound", "on_screen_text", "subtitles", "timing"] as const;
export const REVIEW_CHANGE_PACKAGING_FIELDS = ["title", "description", "tags", "thumbnail", "localizations", "captions", "chapters"] as const;
export type ReviewChangeTimedArea = (typeof REVIEW_CHANGE_TIMED_AREAS)[number];
export type ReviewChangePackagingField = (typeof REVIEW_CHANGE_PACKAGING_FIELDS)[number];
/** The packaging fields the program compares (chapters live in the description: a `chapters` entry covers a description difference). */
export type PackagingDifferenceField = Exclude<ReviewChangePackagingField, "chapters">;

export const REVIEW_CHANGES_LIMITS = Object.freeze({
  entries: 200,
  text: 2000,
  maxSeconds: 24 * 3600,
  /** An entry overlaps a segment within this margin on both sides (§5.4). */
  overlapSeconds: 1,
  /**
   * BL-281 review (coordinator's rule, 2026-12-01): an entry covers a segment only when it is at most the segment's length plus this
   * slack, or when `tightShare` of its own range is detected change -- so tiles of 30 s laid over small changes do not count.
   */
  tightSlackSeconds: 10,
  tightShare: 0.25,
  /** A timing point (a cut or an insert placed exactly) counts as this much detected change for the tight rule. */
  timingPointSeconds: 1,
  /** The comparison may hold a package this long since this computer first saw its mp4 (§5.3 step 3); then «сверка недоступна». */
  checkingMs: 60 * 60_000,
});

/** No control characters at all, line breaks included (plan §4: one line, like a timed comment). */
const TEXT_CONTROL = /[\u0000-\u001f\u007f]/;

export type TimedChangeEntry = { kind: "timed"; fromSeconds: number; toSeconds: number; areas: ReviewChangeTimedArea[]; text: string; issueIds: string[] };
export type PackagingChangeEntry = { kind: "packaging"; fields: ReviewChangePackagingField[]; text: string };
export type ReviewChangeEntry = TimedChangeEntry | PackagingChangeEntry;

export type ReviewChangeEntryProblem =
  | "not_object"
  | "areas_missing"
  | "area_unknown"
  | "packaging_mixed"
  | "fields_missing"
  | "field_unknown"
  | "times_on_packaging"
  | "from_invalid"
  | "to_invalid"
  | "to_before_from"
  | "text_missing"
  | "text_too_long"
  | "text_control"
  | "over_limit"
  /** Advisory, on a well-formed entry: the same text as another entry (it still covers what it covers). */
  | "text_repeated";

/** One entry as the strict read saw it: `entry` null -- malformed, it covers nothing (`problems` say why). */
export type StrictChangeEntry = { index: number; entry: ReviewChangeEntry | null; problems: ReviewChangeEntryProblem[] };

const normalText = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const round1 = (n: number) => Math.round(n * 10) / 10;
const ISSUE_ID = /^[A-Za-z0-9_.-]{1,64}$/;

function readText(value: unknown, problems: ReviewChangeEntryProblem[]): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (text === "") problems.push("text_missing");
  else if (text.length > REVIEW_CHANGES_LIMITS.text) problems.push("text_too_long");
  else if (TEXT_CONTROL.test(text)) problems.push("text_control");
  return text;
}

function readSeconds(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > REVIEW_CHANGES_LIMITS.maxSeconds) return null;
  return round1(value);
}

function strictEntry(raw: unknown, index: number): StrictChangeEntry {
  const problems: ReviewChangeEntryProblem[] = [];
  if (!isObject(raw)) return { index, entry: null, problems: ["not_object"] };
  const areas = Array.isArray(raw.areas) ? raw.areas : null;
  if (!areas || areas.length === 0) problems.push("areas_missing");
  const text = readText(raw.text, problems);
  if (areas && areas.includes("packaging")) {
    if (areas.some((a) => a !== "packaging")) problems.push("packaging_mixed");
    if (raw.fromSeconds !== undefined || raw.toSeconds !== undefined) problems.push("times_on_packaging");
    const fields = Array.isArray(raw.fields) ? raw.fields : null;
    if (!fields || fields.length === 0) problems.push("fields_missing");
    else if (fields.some((f) => !(REVIEW_CHANGE_PACKAGING_FIELDS as readonly unknown[]).includes(f))) problems.push("field_unknown");
    if (problems.length > 0) return { index, entry: null, problems };
    return { index, entry: { kind: "packaging", fields: [...new Set(fields as ReviewChangePackagingField[])], text }, problems };
  }
  if (areas && areas.length > 0 && areas.some((a) => !(REVIEW_CHANGE_TIMED_AREAS as readonly unknown[]).includes(a))) problems.push("area_unknown");
  const from = readSeconds(raw.fromSeconds);
  const to = readSeconds(raw.toSeconds);
  if (from === null) problems.push("from_invalid");
  if (to === null) problems.push("to_invalid");
  if (from !== null && to !== null && to < from) problems.push("to_before_from");
  if (problems.length > 0) return { index, entry: null, problems };
  // Unknown ids are ignored (plan §4): only the issue-id shape is kept.
  const issueIds = Array.isArray(raw.issueIds) ? [...new Set(raw.issueIds.filter((id): id is string => typeof id === "string" && ISSUE_ID.test(id)))] : [];
  return { index, entry: { kind: "timed", fromSeconds: from!, toSeconds: to!, areas: [...new Set(areas as ReviewChangeTimedArea[])], text, issueIds }, problems };
}

/**
 * The strict read for coverage (plan §4, AC-RC-18): every entry with what is wrong with it; a malformed one covers nothing. Absent:
 * no entries. Not an array: no entries and `problem` set. Entries past the 200th are listed as `over_limit` and cover nothing.
 */
export function strictReviewChanges(value: unknown): { entries: StrictChangeEntry[]; problem: "not_array" | null } {
  if (value === undefined || value === null) return { entries: [], problem: null };
  if (!Array.isArray(value)) return { entries: [], problem: "not_array" };
  return {
    entries: value.map((raw, index) => (index >= REVIEW_CHANGES_LIMITS.entries ? { index, entry: null, problems: ["over_limit"] } : strictEntry(raw, index))),
    problem: null,
  };
}

/**
 * The lenient read for display and the package scan (plan §4; like `reviewReplies`, AC-IS-03): never a problem; what can be shown is
 * kept -- unknown areas and fields dropped, a missing end read as the start, a text cut at 2000 characters with its control characters
 * replaced. An entry with nothing left to show is dropped.
 */
export function lenientReviewChanges(value: unknown): ReviewChangeEntry[] {
  return lenientReviewChangesIndexed(value).map(({ entry }) => entry);
}

/** The lenient read with each kept entry's place in the manifest's list (the strict read's index), for the owner's screen. */
export function lenientReviewChangesIndexed(value: unknown): Array<{ index: number; entry: ReviewChangeEntry }> {
  if (!Array.isArray(value)) return [];
  const out: Array<{ index: number; entry: ReviewChangeEntry }> = [];
  for (const [index, raw] of value.slice(0, REVIEW_CHANGES_LIMITS.entries).entries()) {
    if (!isObject(raw) || !Array.isArray(raw.areas)) continue;
    const text = (typeof raw.text === "string" ? raw.text.trim() : "").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, REVIEW_CHANGES_LIMITS.text);
    if (text === "") continue;
    if (raw.areas.includes("packaging")) {
      const fields = Array.isArray(raw.fields) ? raw.fields.filter((f): f is ReviewChangePackagingField => (REVIEW_CHANGE_PACKAGING_FIELDS as readonly unknown[]).includes(f)) : [];
      if (fields.length > 0) out.push({ index, entry: { kind: "packaging", fields: [...new Set(fields)], text } });
      continue;
    }
    const areas = raw.areas.filter((a): a is ReviewChangeTimedArea => (REVIEW_CHANGE_TIMED_AREAS as readonly unknown[]).includes(a));
    const from = readSeconds(raw.fromSeconds);
    if (areas.length === 0 || from === null) continue;
    const toRead = readSeconds(raw.toSeconds);
    const to = toRead !== null && toRead >= from ? toRead : from;
    const issueIds = Array.isArray(raw.issueIds) ? [...new Set(raw.issueIds.filter((id): id is string => typeof id === "string" && ISSUE_ID.test(id)))] : [];
    out.push({ index, entry: { kind: "timed", fromSeconds: from, toSeconds: to, areas: [...new Set(areas)], text, issueIds } });
  }
  return out;
}

/** A detected change as the comparison stored it (`media-fingerprints`' `ChangeSegment`, as plain data). Times on the NEW video. */
export type DetectedSegment = {
  fromSeconds: number;
  toSeconds: number;
  kinds: Array<"picture" | "sound" | "timing">;
  removedSeconds?: number;
  insertedSeconds?: number;
};

/** Which entry areas answer which detected kind (§5.4). */
const AREAS_FOR_KIND: Record<DetectedSegment["kinds"][number], readonly ReviewChangeTimedArea[]> = {
  picture: ["picture", "on_screen_text", "subtitles"],
  sound: ["sound"],
  timing: ["timing", "picture", "sound"],
};

const isPoint = (s: DetectedSegment) => s.toSeconds - s.fromSeconds < 1e-9;

/** The detected change inside [from, to], in seconds: the union of the segments, a timing point counted as 1 s around its time. */
function detectedWithin(segments: readonly DetectedSegment[], from: number, to: number): number {
  const half = REVIEW_CHANGES_LIMITS.timingPointSeconds / 2;
  const spans = segments
    .map((s) => (isPoint(s) ? [s.fromSeconds - half, s.toSeconds + half] : [s.fromSeconds, s.toSeconds]))
    .map(([a, b]) => [Math.max(a, from), Math.min(b, to)] as const)
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let total = 0;
  let end = -Infinity;
  for (const [a, b] of spans) {
    if (b <= end) continue;
    total += b - Math.max(a, end);
    end = b;
  }
  return total;
}

/** The share rule (§5.4 (b)): at least 25 % of the entry's range is detected change (a point entry trivially passes). */
function sharePasses(entry: Pick<TimedChangeEntry, "fromSeconds" | "toSeconds">, segments: readonly DetectedSegment[]): boolean {
  const length = entry.toSeconds - entry.fromSeconds;
  if (length <= 0) return true;
  return detectedWithin(segments, entry.fromSeconds, entry.toSeconds) >= REVIEW_CHANGES_LIMITS.tightShare * length;
}

/** A segment's length for the length rule: a timing point counts as `timingPointSeconds`, like in the share rule. */
const segmentLength = (s: Pick<DetectedSegment, "fromSeconds" | "toSeconds">) => Math.max(s.toSeconds - s.fromSeconds, REVIEW_CHANGES_LIMITS.timingPointSeconds);

/**
 * §5.4 tight, for one entry against one segment it overlaps (BL-281 review): (a) the entry is at most the segment's length + 10 s, or
 * (b) at least 25 % of the entry's range is detected change. A 0:00–end comment, or 30 s tiles over 1 s changes, cover nothing; a
 * large real rework under one long entry passes by (b) (accepted residual risk, RISK-164).
 */
export function entryTightFor(entry: Pick<TimedChangeEntry, "fromSeconds" | "toSeconds">, segment: Pick<DetectedSegment, "fromSeconds" | "toSeconds">, segments: readonly DetectedSegment[]): boolean {
  if (entry.toSeconds - entry.fromSeconds <= segmentLength(segment) + REVIEW_CHANGES_LIMITS.tightSlackSeconds) return true;
  return sharePasses(entry, segments);
}

/**
 * An entry's own tightness for the check tool: tight against at least one segment it overlaps; with nothing under it, at most the
 * slack long (it then covers nothing anyway -- a ❔ flag).
 */
export function isTightEntry(entry: Pick<TimedChangeEntry, "fromSeconds" | "toSeconds">, segments: readonly DetectedSegment[]): boolean {
  const under = segments.filter((s) => entryOverlaps(entry, s));
  if (under.length === 0) return entry.toSeconds - entry.fromSeconds <= REVIEW_CHANGES_LIMITS.tightSlackSeconds + REVIEW_CHANGES_LIMITS.timingPointSeconds;
  return under.some((s) => entryTightFor(entry, s, segments));
}

/** §5.4 overlap: `[from − 1 s, to + 1 s]` meets the segment (a point segment at t: `from − 1 ≤ t ≤ to + 1`). */
export function entryOverlaps(entry: Pick<TimedChangeEntry, "fromSeconds" | "toSeconds">, segment: Pick<DetectedSegment, "fromSeconds" | "toSeconds">): boolean {
  const m = REVIEW_CHANGES_LIMITS.overlapSeconds;
  return entry.fromSeconds - m <= segment.toSeconds && segment.fromSeconds <= entry.toSeconds + m;
}

export type SegmentCoverage = DetectedSegment & {
  index: number;
  covered: boolean;
  /** The entries (their indexes in the manifest's list) that answer at least one of its kinds. */
  coveredBy: number[];
  /** Its kinds no qualifying entry answers ([] when covered). */
  missingKinds: DetectedSegment["kinds"];
};

export type EntryCoverage = {
  index: number;
  valid: boolean;
  problems: ReviewChangeEntryProblem[];
  kind: "timed" | "packaging" | null;
  /** Timed: the tight rule's answer; null for a malformed or packaging entry. */
  tight: boolean | null;
  /** Timed: the segments under it (overlap only); packaging: []. */
  segments: number[];
  /** ❔ -- a well-formed timed entry with no detected segment under it (still a flag for the owner, never a hold; AC-RC-24). */
  nothingDetected: boolean;
};

export type PackagingDifferenceCoverage = { field: PackagingDifferenceField; covered: boolean; coveredBy: number[] };

export type ReviewChangesCoverage = {
  segments: SegmentCoverage[];
  entries: EntryCoverage[];
  packaging: PackagingDifferenceCoverage[];
  /** Uncovered segments plus uncovered packaging differences: anything above 0 holds the package. */
  uncovered: number;
  listProblem: "not_array" | null;
};

/**
 * The coverage rule (§5.4, AC-RC-17..25, AC-RC-30): a segment is covered when each of its kinds is answered by a well-formed, tight
 * timed entry that overlaps it (±1 s) with a fitting area -- one entry or several. A packaging difference is covered by a well-formed
 * packaging entry naming its field (`chapters` answers `description`). `reviewReplies` are not an input: they never cover (AC-RC-25).
 */
export function reviewChangesCoverage(input: { segments: readonly DetectedSegment[]; reviewChanges: unknown; packagingDifferences: readonly PackagingDifferenceField[] }): ReviewChangesCoverage {
  const read = strictReviewChanges(input.reviewChanges);
  const timed = read.entries.flatMap((e) => (e.entry?.kind === "timed" ? [{ index: e.index, entry: e.entry }] : []));
  const segments: SegmentCoverage[] = input.segments.map((segment, index) => {
    const qualifying = timed.filter((t) => entryOverlaps(t.entry, segment) && entryTightFor(t.entry, segment, input.segments));
    const coveredBy = new Set<number>();
    const missingKinds = segment.kinds.filter((kind) => {
      const answering = qualifying.filter((t) => t.entry.areas.some((a) => AREAS_FOR_KIND[kind].includes(a)));
      answering.forEach((t) => coveredBy.add(t.index));
      return answering.length === 0;
    });
    return { ...segment, index, covered: segment.kinds.length > 0 && missingKinds.length === 0, coveredBy: [...coveredBy].sort((a, b) => a - b), missingKinds };
  });
  // BL-281 review: the same comment repeated on several entries (a pasted tile) is named for the agent; it changes no coverage.
  const textCounts = new Map<string, number>();
  for (const e of read.entries) if (e.entry) textCounts.set(normalText(e.entry.text), (textCounts.get(normalText(e.entry.text)) ?? 0) + 1);
  const repeated = (text: string): ReviewChangeEntryProblem[] => ((textCounts.get(normalText(text)) ?? 0) > 1 ? ["text_repeated"] : []);
  const entries: EntryCoverage[] = read.entries.map((e) => {
    if (!e.entry) return { index: e.index, valid: false, problems: e.problems, kind: null, tight: null, segments: [], nothingDetected: false };
    if (e.entry.kind === "packaging") return { index: e.index, valid: true, problems: repeated(e.entry.text), kind: "packaging", tight: null, segments: [], nothingDetected: false };
    const entry = e.entry;
    const under = input.segments.flatMap((s, i) => (entryOverlaps(entry, s) ? [i] : []));
    return { index: e.index, valid: true, problems: repeated(entry.text), kind: "timed", tight: isTightEntry(entry, input.segments), segments: under, nothingDetected: under.length === 0 };
  });
  const packagingEntries = read.entries.flatMap((e) => (e.entry?.kind === "packaging" ? [{ index: e.index, fields: e.entry.fields }] : []));
  const packaging = [...new Set(input.packagingDifferences)].map((field) => {
    const coveredBy = packagingEntries.filter((p) => p.fields.includes(field) || (field === "description" && p.fields.includes("chapters"))).map((p) => p.index);
    return { field, covered: coveredBy.length > 0, coveredBy };
  });
  const uncovered = segments.filter((s) => !s.covered).length + packaging.filter((p) => !p.covered).length;
  return { segments, entries, packaging, uncovered, listProblem: read.problem };
}

/**
 * The packaging fields that differ between two snapshots (`media_fingerprint_sources.packaging_json`, plan §2.3). Only what can be
 * told counts: the thumbnail by its file's SHA-256 (unknown on either side -- no difference), captions by language and file hash,
 * translations and tags by content. Title and description as written.
 */
export function packagingDifferences(before: unknown, after: unknown): PackagingDifferenceField[] {
  const a = isObject(before) ? before : {};
  const b = isObject(after) ? after : {};
  const out: PackagingDifferenceField[] = [];
  if (String(a.title ?? "") !== String(b.title ?? "")) out.push("title");
  if (String(a.description ?? "") !== String(b.description ?? "")) out.push("description");
  if (canonical(a.tags ?? []) !== canonical(b.tags ?? [])) out.push("tags");
  const ta = typeof a.thumbnailSha256 === "string" ? a.thumbnailSha256 : null;
  const tb = typeof b.thumbnailSha256 === "string" ? b.thumbnailSha256 : null;
  if (ta !== null && tb !== null && ta !== tb) out.push("thumbnail");
  if (canonical(a.localizations ?? null) !== canonical(b.localizations ?? null)) out.push("localizations");
  const captions = (value: unknown) =>
    (Array.isArray(value) ? value : [])
      .filter(isObject)
      .map((c) => `${String(c.language ?? "")}\n${typeof c.sha256 === "string" ? c.sha256.toLowerCase() : ""}`)
      .sort()
      .join("|");
  if (captions(a.captions) !== captions(b.captions)) out.push("captions");
  return out;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isObject(value))
    return `{${Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(",")}}`;
  return JSON.stringify(value ?? null);
}

/** What this computer recorded, as plain data (the composition reads the device-local rows; schema 131). */
export type ReviewChangesInputs = {
  /** The mp4 and packaging snapshot a manifest stated when this computer first saw it. */
  sourceOf(manifestSha256: string): { videoSha256: string; packaging: unknown; firstSeenAtMs: number } | null;
  /** When this computer first saw this mp4 named by any package of the channel (the checking clock), else null. */
  firstSeenOfVideo(videoSha256: string): number | null;
  /** When this computer first saw this manifest (its snapshot row, else the first read that met it), else null. */
  firstSeenOfManifest(manifestSha256: string): number | null;
  /** The fingerprint index row of an mp4 (already of the current format, else null). */
  fingerprint(videoSha256: string): { state: "queued" | "running" | "ready" | "failed"; attempts: number } | null;
  /** The stored comparison of two mp4s (current format), else null. */
  diff(oldSha256: string, newSha256: string): { status: "ok"; segments: DetectedSegment[] } | { status: "unavailable"; reason: string } | null;
  /**
   * BL-281 review: the thumbnail's SHA-256 of this manifest's cover as it is NOW (a cover overwritten after the manifest), undefined
   * when not known (the snapshot's is used). Only the current side reads it; the baseline keeps its first-sight snapshot.
   */
  currentThumbnailSha256?(manifestSha256: string): string | null | undefined;
  /** Failed extractions after which an mp4 is not tried again. */
  maxAttempts: number;
  now: number;
};

export type ReviewChangesUnavailableReason = "no_baseline" | "no_video_sha256" | "check_failed" | "check_timeout" | "frame_rate_differs" | "format_differs" | "empty" | "compare_failed";

export type ReviewChangesBaseline = { manifestSha256: string; videoSha256: string; decision: "approved" | "returned"; decidedAt: string };

export type ReviewChangesState =
  /** The channel's owner review is off: nothing to compare. */
  | { state: "not_required" }
  /** A standing decision covers this mp4 (approved or returned), or the baseline is the very same mp4: not in review for a change. */
  | { state: "same_media" }
  /** No gate decision on this video yet (AC-RC-08). */
  | { state: "first_review" }
  | { state: "unavailable"; reason: ReviewChangesUnavailableReason; baseline: ReviewChangesBaseline | null }
  | { state: "checking"; baseline: ReviewChangesBaseline; sinceMs: number; untilMs: number }
  | { state: "ready"; baseline: ReviewChangesBaseline; coverage: ReviewChangesCoverage };

/** The key with the manifest's raw `reviewChanges` (read strictly here). */
export type ReviewChangesKey = ReviewKey & { reviewChanges?: unknown };

/**
 * The baseline (§5.3 step 1): the owner's latest approval or return on this video (its code or a BL-263 recode alias), and the mp4
 * it was made on -- the decision's `videoSha256`, else the mp4 its manifest stated when this computer saw it. Null: no gate decision
 * on this video. `videoSha256` null: a decision whose mp4 this computer never knew.
 */
export function reviewChangesBaselineOf(state: Pick<OwnerReviewState, "decisions" | "aliases">, video: string | null, sourceOf: ReviewChangesInputs["sourceOf"]): { decision: OwnerReviewState["decisions"][number]; videoSha256: string | null } | null {
  if (!video) return null;
  const decision = decisionsOfVideo(state.decisions, video, state.aliases).at(-1);
  if (!decision) return null;
  return { decision, videoSha256: decision.videoSha256 ?? sourceOf(decision.manifestSha256)?.videoSha256 ?? null };
}

/**
 * The changes state of one package (§5.3): first review, same media, «сверка недоступна» with its reason (never a hold, ADR 0078 §2),
 * checking (at most `checkingMs` since this computer first saw the mp4), or ready with the coverage of every detected segment and
 * every packaging difference. `inputs` null -- nothing recorded can be read here: unavailable.
 */
export function reviewChangesStateOf(state: OwnerReviewState, key: ReviewChangesKey, inputs: ReviewChangesInputs | null): ReviewChangesState {
  if (!state.required) return { state: "not_required" };
  if (standingDecision(state, key)) return { state: "same_media" };
  const found = reviewChangesBaselineOf(state, key.video, inputs ? inputs.sourceOf : () => null);
  if (!found) return { state: "first_review" };
  if (!inputs || found.videoSha256 === null) return { state: "unavailable", reason: "no_baseline", baseline: null };
  const baseline: ReviewChangesBaseline = { manifestSha256: found.decision.manifestSha256, videoSha256: found.videoSha256, decision: found.decision.kind === "approved" ? "approved" : "returned", decidedAt: found.decision.at };
  if (key.videoSha256 === null) return { state: "unavailable", reason: "no_video_sha256", baseline };
  // The same mp4 under another key (a legacy manifest-only decision): not in review for a media change, so nothing is held.
  if (found.videoSha256 === key.videoSha256) return { state: "same_media" };
  if (inputs.fingerprint(found.videoSha256)?.state !== "ready") return { state: "unavailable", reason: "no_baseline", baseline };
  const sinceMs = inputs.firstSeenOfVideo(key.videoSha256) ?? inputs.now;
  const untilMs = sinceMs + REVIEW_CHANGES_LIMITS.checkingMs;
  const waitOrTimeout = (): ReviewChangesState => (inputs.now < untilMs ? { state: "checking", baseline, sinceMs, untilMs } : { state: "unavailable", reason: "check_timeout", baseline });
  const diff = inputs.diff(found.videoSha256, key.videoSha256);
  if (!diff) {
    const current = inputs.fingerprint(key.videoSha256);
    if (current?.state === "failed" && current.attempts >= inputs.maxAttempts) return { state: "unavailable", reason: "check_failed", baseline };
    return waitOrTimeout();
  }
  if (diff.status !== "ok") return { state: "unavailable", reason: knownReason(diff.reason), baseline };
  // The packaging of the version decided on and of this manifest (§2.3). This manifest's snapshot is recorded by the job's next pass
  // (a rewritten manifest -- e.g. one that just gained the agent's entries); until then the package waits (bounded like the comparison,
  // from the manifest's first sight). The baseline's snapshot missing (decided before this computer recorded it): nothing to compare.
  const before = inputs.sourceOf(found.decision.manifestSha256);
  const after = key.manifestSha256 ? inputs.sourceOf(key.manifestSha256) : null;
  if (before && !after) return waitOrTimeoutFor(key, inputs, baseline);
  // A snapshot whose packaging could not be read is no difference (never a false hold).
  const fresh = key.manifestSha256 ? inputs.currentThumbnailSha256?.(key.manifestSha256) : undefined;
  const afterPackaging = after && isObject(after.packaging) && fresh !== undefined ? { ...after.packaging, thumbnailSha256: fresh } : after?.packaging;
  const differences = before && after && isObject(before.packaging) && isObject(afterPackaging) ? packagingDifferences(before.packaging, afterPackaging) : [];
  return { state: "ready", baseline, coverage: reviewChangesCoverage({ segments: diff.segments, reviewChanges: key.reviewChanges, packagingDifferences: differences }) };
}

/** A manifest whose snapshot is not recorded yet: checking, bounded from when this computer first saw that manifest (or now). */
function waitOrTimeoutFor(key: ReviewChangesKey, inputs: ReviewChangesInputs, baseline: ReviewChangesBaseline): ReviewChangesState {
  // BL-281 review: never unbounded -- a key without a manifest is bounded by its mp4's first sighting (the comparison's own clock).
  const sinceMs = (key.manifestSha256 ? inputs.firstSeenOfManifest(key.manifestSha256) : key.videoSha256 ? inputs.firstSeenOfVideo(key.videoSha256) : null) ?? inputs.now;
  const untilMs = sinceMs + REVIEW_CHANGES_LIMITS.checkingMs;
  return inputs.now < untilMs ? { state: "checking", baseline, sinceMs, untilMs } : { state: "unavailable", reason: "check_timeout", baseline };
}

const UNAVAILABLE: readonly ReviewChangesUnavailableReason[] = ["frame_rate_differs", "format_differs", "empty", "compare_failed"];
const knownReason = (reason: string): ReviewChangesUnavailableReason => ((UNAVAILABLE as readonly string[]).includes(reason) ? (reason as ReviewChangesUnavailableReason) : "compare_failed");

/** The hold a changes state puts on a package that would otherwise wait for the owner (§5.3), else null. */
export function reviewChangesHoldOf(s: ReviewChangesState): ReviewChangesHold | null {
  if (s.state === "checking") return { code: OWNER_REVIEW_CHANGES_CHECKING };
  if (s.state === "ready" && s.coverage.uncovered > 0) return { code: OWNER_REVIEW_CHANGES_UNCOMMENTED, params: { uncovered: s.coverage.uncovered, segments: s.coverage.segments.length } };
  return null;
}

export type ReviewChangesHold = { code: typeof OWNER_REVIEW_CHANGES_CHECKING } | { code: typeof OWNER_REVIEW_CHANGES_UNCOMMENTED; params: { uncovered: number; segments: number } };

/**
 * BL-281 stage 3 (plan §5.5 "The plan package"): the counts of one package's changes state for the weekly plan, so the Producer sees
 * why a slot waits -- `uncommented` (held: something detected is not covered), `checking` (held: the comparison runs), `covered`
 * (every detected change and packaging difference covered: waits for the owner as before), `unavailable` («сверка недоступна» with its
 * reason: shown to the owner, not held). Null when the package is not in review for an mp4 change (gate off, first review, same media).
 */
export type ReviewChangesSummary = {
  state: "uncommented" | "checking" | "covered" | "unavailable";
  reason?: ReviewChangesUnavailableReason;
  segments: number;
  uncoveredSegments: number;
  packagingDifferences: number;
  uncoveredPackaging: number;
};

export function reviewChangesSummaryOf(s: ReviewChangesState): ReviewChangesSummary | null {
  const none = { segments: 0, uncoveredSegments: 0, packagingDifferences: 0, uncoveredPackaging: 0 };
  if (s.state === "checking") return { state: "checking", ...none };
  if (s.state === "unavailable") return { state: "unavailable", reason: s.reason, ...none };
  if (s.state !== "ready") return null;
  const c = s.coverage;
  const uncoveredSegments = c.segments.filter((x) => !x.covered).length;
  const uncoveredPackaging = c.packaging.filter((x) => !x.covered).length;
  return {
    state: uncoveredSegments + uncoveredPackaging > 0 ? "uncommented" : "covered",
    segments: c.segments.length,
    uncoveredSegments,
    packagingDifferences: c.packaging.length,
    uncoveredPackaging,
  };
}

/**
 * The package scan's gate port with the hold composed in (ADR 0078 §1-§2; AC-RC-15 by construction): the owner's rule answers first,
 * and only its `owner_review_pending` may become a hold code -- an approval (null) or a return is never touched, and nothing here can
 * return null for a package the rule holds. Any failure of the changes read leaves `owner_review_pending` (the hold fails open).
 */
export function reviewGateWithChanges(state: OwnerReviewState, inputs: ReviewChangesInputs | null) {
  return {
    required: state.required,
    problemOf(key: ReviewChangesKey): OwnerReviewProblem | ReviewChangesHold | null {
      const base = ownerReviewProblemOf(state, key);
      if (base?.code !== "owner_review_pending" || !inputs) return base;
      try {
        return reviewChangesHoldOf(reviewChangesStateOf(state, key, inputs)) ?? base;
      } catch {
        return base;
      }
    },
  };
}
