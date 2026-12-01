import {
  entryOverlaps,
  lenientReviewChangesIndexed,
  strictReviewChanges,
  type DetectedSegment,
  type PackagingDifferenceField,
  type ReviewChangePackagingField,
  type ReviewChangesState,
  type ReviewChangesUnavailableReason,
  type ReviewChangeTimedArea,
} from "./review-changes";

// BL-281 stage 4 (docs/roadmap/plans/REVIEW_CHANGES_PLAN.md §5.6, AC-RC-29/30; owner TG 5304/5308/5311): what the owner's review
// screen shows of the changes since his last decision on the video, as plain data built from the package's changes state. Pure.
// Every well-formed timed agent entry is a row and a timeline flag (TG 5311 answer 4): ✅ when the program detected a change under it,
// ❔ when it looked and found nothing, no mark when nothing could be compared («сверка недоступна»). A detected segment no entry
// covers holds the package, so the owner never sees one -- if one ever reaches him, it is a ⚠️ row, never dropped. Packaging
// differences are their own untimed rows (TG 5311 answer 3), with the old → new value only where it is short (the title, the tags,
// the languages); the old thumbnail file is overwritten in place, so it is only said to be replaced.

/**
 * ✅ detected and commented · ❔ commented, nothing detected · ⚠️ detected, no comment · `unchecked` -- nothing was compared ·
 * `malformed` -- «запись с ошибкой»: shown as the lenient read gives it (plan §4), counted for nothing.
 */
export type ReviewChangeMark = "detected" | "nothing_detected" | "uncommented" | "unchecked" | "malformed";

export type ReviewChangeBand = {
  fromSeconds: number;
  toSeconds: number;
  kinds: DetectedSegment["kinds"];
  removedSeconds?: number;
  insertedSeconds?: number;
  covered: boolean;
};

export type ReviewChangeRow = {
  /** `e<index>` -- the entry's place in the manifest's list; `s<index>` -- a detected segment no entry covers. */
  id: string;
  fromSeconds: number;
  toSeconds: number;
  /** The entry's areas; for an uncovered segment, the kinds the program detected. */
  areas: Array<ReviewChangeTimedArea | DetectedSegment["kinds"][number]>;
  /** The agent's comment; null for an uncovered segment. */
  text: string | null;
  issueIds: string[];
  mark: ReviewChangeMark;
  /** The detected bands under this row (indexes into `bands`). */
  bands: number[];
};

export type PackagingChangeDetail =
  | { field: "title"; before: string; after: string }
  | { field: "tags"; added: string[]; removed: string[] }
  | { field: "localizations" | "captions"; languages: string[] };

export type PackagingChangeRow = {
  field: PackagingDifferenceField | "chapters";
  mark: ReviewChangeMark;
  /** The agent's comments naming this field (a `chapters` entry also answers a description difference). */
  texts: string[];
  detail: PackagingChangeDetail | null;
};

export type PackageReviewChangesView =
  | { state: "first_review" }
  | { state: "unavailable"; reason: ReviewChangesUnavailableReason; baseline: { decision: "approved" | "returned"; decidedAt: string } | null; rows: ReviewChangeRow[]; packaging: PackagingChangeRow[]; malformed: number }
  | { state: "ready"; baseline: { decision: "approved" | "returned"; decidedAt: string }; rows: ReviewChangeRow[]; bands: ReviewChangeBand[]; packaging: PackagingChangeRow[]; malformed: number };

/** The packaging snapshots (`media_fingerprint_sources.packaging_json`) of the decided version and of this one, for the short details. */
export type PackagingSnapshots = { before: unknown; after: unknown } | null;

const PACKAGING_ORDER: ReadonlyArray<PackagingChangeRow["field"]> = ["title", "description", "chapters", "tags", "thumbnail", "localizations", "captions"];
const byTime = (a: ReviewChangeRow, b: ReviewChangeRow) => a.fromSeconds - b.fromSeconds || a.toSeconds - b.toSeconds || a.id.localeCompare(b.id, "en", { numeric: true });

/**
 * The screen's view of one package's changes state. Null when there is nothing to say: the gate is off, the media has a standing
 * decision (not in review for a change), or the package is held (`checking`; a held package is never listed for the owner anyway).
 */
export function reviewChangesViewOf(s: ReviewChangesState, reviewChanges: unknown, snapshots: PackagingSnapshots = null): PackageReviewChangesView | null {
  if (s.state === "first_review") return { state: "first_review" };
  if (s.state !== "unavailable" && s.state !== "ready") return null;
  // Display reads leniently (plan §4: a malformed field is never hidden from the owner); the marks come from the strict read, by the
  // entry's place in the manifest's list, so coverage and display line up.
  const read = strictReviewChanges(reviewChanges);
  const broken = new Set(read.entries.filter((e) => e.entry === null).map((e) => e.index));
  const shown = lenientReviewChangesIndexed(reviewChanges);
  const malformed = broken.size;
  if (s.state === "unavailable") {
    const rows: ReviewChangeRow[] = shown.flatMap(({ index, entry }) =>
      entry.kind === "timed" ? [{ id: `e${index}`, fromSeconds: entry.fromSeconds, toSeconds: entry.toSeconds, areas: entry.areas, text: entry.text, issueIds: entry.issueIds, mark: broken.has(index) ? ("malformed" as const) : ("unchecked" as const), bands: [] }] : []
    );
    const packaging = packagingRows([], shown, broken, snapshots, "unchecked");
    return { state: "unavailable", reason: s.reason, baseline: s.baseline ? { decision: s.baseline.decision, decidedAt: s.baseline.decidedAt } : null, rows: rows.sort(byTime), packaging, malformed };
  }
  const c = s.coverage;
  const bands: ReviewChangeBand[] = c.segments.map((x) => ({
    fromSeconds: x.fromSeconds,
    toSeconds: x.toSeconds,
    kinds: x.kinds,
    ...(x.removedSeconds !== undefined ? { removedSeconds: x.removedSeconds } : {}),
    ...(x.insertedSeconds !== undefined ? { insertedSeconds: x.insertedSeconds } : {}),
    covered: x.covered,
  }));
  const coverageOf = new Map(c.entries.map((e) => [e.index, e]));
  const rows: ReviewChangeRow[] = [];
  for (const { index, entry } of shown) {
    if (entry.kind !== "timed") continue;
    if (broken.has(index)) {
      const under = c.segments.flatMap((x) => (entryOverlaps(entry, x) ? [x.index] : []));
      rows.push({ id: `e${index}`, fromSeconds: entry.fromSeconds, toSeconds: entry.toSeconds, areas: entry.areas, text: entry.text, issueIds: entry.issueIds, mark: "malformed", bands: under });
      continue;
    }
    const under = coverageOf.get(index)?.segments ?? [];
    rows.push({ id: `e${index}`, fromSeconds: entry.fromSeconds, toSeconds: entry.toSeconds, areas: entry.areas, text: entry.text, issueIds: entry.issueIds, mark: under.length > 0 ? "detected" : "nothing_detected", bands: under });
  }
  // Defensive (TG 5311 answer 1 holds such a package): a detected change without a comment is shown, never dropped.
  for (const x of c.segments) if (!x.covered) rows.push({ id: `s${x.index}`, fromSeconds: x.fromSeconds, toSeconds: x.toSeconds, areas: x.kinds, text: null, issueIds: [], mark: "uncommented", bands: [x.index] });
  const packaging = packagingRows(c.packaging, shown, broken, snapshots, "nothing_detected");
  return { state: "ready", baseline: { decision: s.baseline.decision, decidedAt: s.baseline.decidedAt }, rows: rows.sort(byTime), bands, packaging, malformed };
}

/**
 * One row per packaging field that differs or that an agent entry names. `entryOnly` -- the mark of a field named by an entry but
 * not found different (`nothing_detected`), or not compared at all (`unchecked`).
 */
function packagingRows(
  differences: ReadonlyArray<{ field: PackagingDifferenceField; covered: boolean }>,
  entries: ReturnType<typeof lenientReviewChangesIndexed>,
  broken: ReadonlySet<number>,
  snapshots: PackagingSnapshots,
  entryOnly: "nothing_detected" | "unchecked"
): PackagingChangeRow[] {
  const named = new Map<ReviewChangePackagingField, string[]>();
  /** Fields named only by malformed entries: shown «запись с ошибкой». */
  const namedValid = new Set<ReviewChangePackagingField>();
  for (const { index, entry } of entries) {
    if (entry.kind !== "packaging") continue;
    for (const f of entry.fields) {
      named.set(f, [...(named.get(f) ?? []), entry.text]);
      if (!broken.has(index)) namedValid.add(f);
    }
  }
  const differing = new Set(differences.map((d) => d.field));
  const rows: PackagingChangeRow[] = differences.map((d) => {
    // A `chapters` entry answers a description difference (the coverage rule's mapping), so its text shows on that row.
    const texts = [...(named.get(d.field) ?? []), ...(d.field === "description" ? (named.get("chapters") ?? []) : [])];
    return { field: d.field, mark: d.covered ? "detected" : "uncommented", texts: [...new Set(texts)], detail: detailOf(d.field, snapshots) };
  });
  for (const [field, texts] of named) {
    if (differing.has(field as PackagingDifferenceField) || (field === "chapters" && differing.has("description"))) continue;
    rows.push({ field, mark: namedValid.has(field) ? entryOnly : "malformed", texts: [...new Set(texts)], detail: null });
  }
  return rows.sort((a, b) => PACKAGING_ORDER.indexOf(a.field) - PACKAGING_ORDER.indexOf(b.field));
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const TITLE_SHOWN = 200;
const LIST_SHOWN = 30;

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** The short old → new of a field, where it is cheap and short (never the descriptions themselves). */
function detailOf(field: PackagingDifferenceField, snapshots: PackagingSnapshots): PackagingChangeDetail | null {
  if (!snapshots || !isObject(snapshots.before) || !isObject(snapshots.after)) return null;
  const a = snapshots.before;
  const b = snapshots.after;
  if (field === "title") return { field, before: String(a.title ?? "").slice(0, TITLE_SHOWN), after: String(b.title ?? "").slice(0, TITLE_SHOWN) };
  if (field === "tags") {
    const before = new Set(stringList(a.tags));
    const after = new Set(stringList(b.tags));
    return { field, added: [...after].filter((t) => !before.has(t)).slice(0, LIST_SHOWN), removed: [...before].filter((t) => !after.has(t)).slice(0, LIST_SHOWN) };
  }
  if (field === "localizations") {
    const la = isObject(a.localizations) ? a.localizations : {};
    const lb = isObject(b.localizations) ? b.localizations : {};
    const languages = [...new Set([...Object.keys(la), ...Object.keys(lb)])].filter((l) => JSON.stringify(la[l] ?? null) !== JSON.stringify(lb[l] ?? null)).sort();
    return { field, languages: languages.slice(0, LIST_SHOWN) };
  }
  if (field === "captions") {
    const of = (value: unknown) => new Map((Array.isArray(value) ? value : []).filter(isObject).map((c) => [String(c.language ?? ""), typeof c.sha256 === "string" ? c.sha256.toLowerCase() : ""]));
    const ca = of(a.captions);
    const cb = of(b.captions);
    const languages = [...new Set([...ca.keys(), ...cb.keys()])].filter((l) => ca.get(l) !== cb.get(l)).sort();
    return { field, languages: languages.slice(0, LIST_SHOWN) };
  }
  return null;
}
