// BL-282 (PRD-REQ-0212, docs/roadmap/plans/ANALYTICS_BY_FORMAT_PLAN.md §3.2): the single owner of "content format" -- Shorts, live
// streams (with their replays) and regular long videos. Pure: no I/O, no app imports, so analytics, reach, portfolio, comparable
// videos and the weekly report all depend on it and it depends on nothing (AGENTS.md §M).
//
// Raw values are stored exactly as YouTube Analytics returned them (`creatorContentType`) and mapped here on read, so a new YouTube
// value never needs a data migration: it simply reads as unknown (null) until this mapper learns it.

/** The three formats an analytics answer is split into. An unknown format is `null`, never guessed as `regular`. */
export const CONTENT_FORMATS = ["shorts", "live", "regular"] as const;
export type ContentFormat = (typeof CONTENT_FORMATS)[number];

/** The `contentFormat` filter of the API: a format, or `unknown` (videos/rows whose format is not known). */
export const CONTENT_FORMAT_FILTERS = [...CONTENT_FORMATS, "unknown"] as const;
export type ContentFormatFilter = (typeof CONTENT_FORMAT_FILTERS)[number];

/** The four buckets every per-format answer carries. */
export type ContentFormatBucket = ContentFormatFilter;
export const CONTENT_FORMAT_BUCKETS: readonly ContentFormatBucket[] = CONTENT_FORMAT_FILTERS;

/**
 * YouTube Analytics `creatorContentType` -> format, case-insensitive. Documented values (2026-12-01): SHORTS, LIVE_STREAM,
 * VIDEO_ON_DEMAND, STORY, UNSPECIFIED; seen live: lowerCamelCase `shorts`, `liveStream`, `videoOnDemand` and
 * `creatorContentTypeUnspecified` (plan §2.1). Only the on-demand value yields `regular`; STORY, the unspecified values, an empty
 * string or anything unrecognised yield `null`.
 */
export function contentFormatFromRaw(raw: string | null | undefined): ContentFormat | null {
  if (typeof raw !== "string") return null;
  const key = raw.replace(/[_\s-]/g, "").toLowerCase();
  if (key === "shorts") return "shorts";
  if (key === "livestream") return "live";
  if (key === "videoondemand") return "regular";
  return null;
}

export function bucketOf(format: ContentFormat | null | undefined): ContentFormatBucket {
  return format ?? "unknown";
}

/** Whether a stored label (null = unknown) matches a `contentFormat` filter. */
export function matchesContentFormat(format: ContentFormat | null | undefined, filter: ContentFormatFilter): boolean {
  return bucketOf(format) === filter;
}

export type VideoContentFormatLabel = {
  format: ContentFormat | null;
  /** The raw value that decided, as YouTube returned it; null when there were no rows. */
  raw: string | null;
  source: "analytics" | "app_broadcast" | null;
};

/**
 * The per-video label from one video's `creatorContentType` rows (views per raw value), plan §3.3: any live views -> `live` (the
 * request counts a stream's replay as live; YouTube also returns replay views as liveStream, §2.1); else the known value with the
 * most views (a tie goes to the first in `shorts`, `regular` order); only unknown rows -> null with the biggest unknown raw value;
 * no rows -> null with raw null. A video of a broadcast the app ran is `live` / `app_broadcast` whatever Analytics answers.
 * Duration, aspect ratio and `liveBroadcastContent` never decide.
 */
export function labelVideoContentFormat(args: {
  rows: ReadonlyArray<{ raw: string; views: number }>;
  appBroadcast?: boolean;
}): VideoContentFormatLabel {
  if (args.appBroadcast) {
    const liveRow = args.rows.find((row) => contentFormatFromRaw(row.raw) === "live");
    return { format: "live", raw: liveRow?.raw ?? null, source: "app_broadcast" };
  }
  const known = new Map<ContentFormat, { raw: string; views: number }>();
  let bestUnknown: { raw: string; views: number } | null = null;
  for (const row of args.rows) {
    const views = Number.isFinite(row.views) ? row.views : 0;
    const format = contentFormatFromRaw(row.raw);
    if (format === null) {
      if (bestUnknown === null || views > bestUnknown.views) bestUnknown = { raw: row.raw, views };
      continue;
    }
    const current = known.get(format);
    known.set(format, { raw: current?.raw ?? row.raw, views: (current?.views ?? 0) + views });
  }
  const live = known.get("live");
  if (live && live.views > 0) return { format: "live", raw: live.raw, source: "analytics" };
  let best: { format: ContentFormat; raw: string; views: number } | null = null;
  for (const format of ["shorts", "regular", "live"] as const) {
    const entry = known.get(format);
    if (entry && (best === null || entry.views > best.views)) best = { format, ...entry };
  }
  if (best) return { format: best.format, raw: best.raw, source: "analytics" };
  if (bestUnknown) return { format: null, raw: bestUnknown.raw, source: null };
  return { format: null, raw: null, source: null };
}

/** Days to wait before asking again after the n-th answer without a known format (1, 3, 7 days, then weekly). */
export function relabelDelayDays(attempts: number): number {
  if (attempts <= 1) return 1;
  if (attempts === 2) return 3;
  return 7;
}

export type LabelCandidate = {
  videoId: string;
  privacyStatus: string | null;
  publishedAt: string | null;
  liveBroadcastContent: string | null;
  removed: boolean;
  contentFormat: ContentFormat | null;
  checkedAt: Date | null;
  attempts: number;
};

/** Whether a video can be labelled now: public or unlisted, not upcoming, not removed (a private or scheduled one waits until public). */
export function isLabelable(video: Pick<LabelCandidate, "privacyStatus" | "liveBroadcastContent" | "removed">): boolean {
  return !video.removed && (video.privacyStatus === "public" || video.privacyStatus === "unlisted") && video.liveBroadcastContent !== "upcoming";
}

/**
 * The channel-level `unknownFormatVideos` (review of stage 1): stored videos that can be labelled (`isLabelable`) but have no format
 * yet. Private, scheduled, upcoming and removed videos are not counted: they are not asked until public, so they are not "missing".
 */
export function countUnlabelledVideos(videos: ReadonlyArray<Pick<LabelCandidate, "privacyStatus" | "liveBroadcastContent" | "removed" | "contentFormat">>): number {
  return videos.filter((video) => video.contentFormat === null && isLabelable(video)).length;
}

/** Per channel per collection run (plan §3.4); a channel with N unlabelled videos is labelled over ceil(N/100) runs. */
export const LABEL_REQUESTS_PER_RUN = 100;

/**
 * Which videos to ask Analytics for a label this run, plan §3.4: never a labelled one; only public or unlisted videos that are not
 * upcoming and not removed (a private or scheduled video is asked once it is public); never-asked videos first, newest first; then
 * those whose last answer had no known format and whose wait (`relabelDelayDays`) is over, longest-waiting first; at most `cap`.
 */
export function selectVideosToLabel(args: { videos: readonly LabelCandidate[]; now: Date; cap?: number }): string[] {
  const cap = args.cap ?? LABEL_REQUESTS_PER_RUN;
  const eligible = args.videos.filter((video) => video.contentFormat === null && isLabelable(video));
  const neverAsked = eligible
    .filter((video) => video.checkedAt === null)
    .sort((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? "") || a.videoId.localeCompare(b.videoId));
  const due = eligible
    .filter(
      (video) =>
        video.checkedAt !== null &&
        args.now.getTime() - video.checkedAt.getTime() >= relabelDelayDays(video.attempts) * 86_400_000,
    )
    .sort((a, b) => a.checkedAt!.getTime() - b.checkedAt!.getTime() || a.videoId.localeCompare(b.videoId));
  return [...neverAsked, ...due].slice(0, Math.max(0, cap)).map((video) => video.videoId);
}

export type FormatMetricTotals = Record<string, number>;
export type ByFormat<T> = Record<ContentFormatBucket, T>;

/** Sums channel per-format rows (raw content type, metric, value) into the four buckets; every bucket present, zero-filled. */
export function sumChannelRowsByFormat(
  rows: ReadonlyArray<{ contentTypeRaw: string; metricName: string; metricValue: number }>,
  metricNames: readonly string[],
): ByFormat<FormatMetricTotals> {
  const out = {} as ByFormat<FormatMetricTotals>;
  for (const bucket of CONTENT_FORMAT_BUCKETS) {
    out[bucket] = Object.fromEntries(metricNames.map((name) => [name, 0]));
  }
  for (const row of rows) {
    if (!metricNames.includes(row.metricName)) continue;
    const bucket = bucketOf(contentFormatFromRaw(row.contentTypeRaw));
    out[bucket][row.metricName] = (out[bucket][row.metricName] ?? 0) + row.metricValue;
  }
  return out;
}

/**
 * The impressions-weighted split of per-video reach rows by the video's label (plan AC10): a video not in the label map, or with a
 * null label, goes to `unknown`. Buckets add up to the total impressions exactly; CTR is clicks / impressions (null without
 * impressions with a CTR).
 */
export function splitReachByFormat(
  rows: ReadonlyArray<{ videoId: string; impressions: number; ctr: number | null }>,
  labels: ReadonlyMap<string, ContentFormat | null>,
): { byFormat: ByFormat<{ impressions: number; ctr: number | null; videos: number }>; unknownFormatVideos: number } {
  const acc = {} as ByFormat<{ impressions: number; weighted: number; ctrImpressions: number; videos: Set<string> }>;
  for (const bucket of CONTENT_FORMAT_BUCKETS) acc[bucket] = { impressions: 0, weighted: 0, ctrImpressions: 0, videos: new Set() };
  for (const row of rows) {
    const bucket = bucketOf(labels.get(row.videoId) ?? null);
    const entry = acc[bucket];
    entry.impressions += row.impressions;
    entry.videos.add(row.videoId);
    if (row.ctr !== null && Number.isFinite(row.ctr)) {
      entry.weighted += row.ctr * row.impressions;
      entry.ctrImpressions += row.impressions;
    }
  }
  const byFormat = {} as ByFormat<{ impressions: number; ctr: number | null; videos: number }>;
  for (const bucket of CONTENT_FORMAT_BUCKETS) {
    const entry = acc[bucket];
    byFormat[bucket] = {
      impressions: entry.impressions,
      ctr: entry.ctrImpressions > 0 ? entry.weighted / entry.ctrImpressions : null,
      videos: entry.videos.size,
    };
  }
  return { byFormat, unknownFormatVideos: acc.unknown.videos.size };
}

/** Every item in its format's bucket (null = `unknown`); every bucket present. */
export function groupByContentFormat<T>(items: readonly T[], formatOf: (item: T) => ContentFormat | null | undefined): ByFormat<T[]> {
  const out = {} as ByFormat<T[]>;
  for (const bucket of CONTENT_FORMAT_BUCKETS) out[bucket] = [];
  for (const item of items) out[bucketOf(formatOf(item))].push(item);
  return out;
}

export type MilestoneFormatSummary = {
  /** Distinct videos of this format among the items. */
  videos: number;
  /** Per milestone (7, 28, ...): how many are collected, and the sums of their window views and watch minutes (null when none). */
  milestones: Array<{ milestoneDays: number; collected: number; views: number | null; estimatedMinutesWatched: number | null }>;
};

/**
 * Milestones per format (PRD-REQ-0212 "a group must hold only one format"): only collected milestones are summed; averages are never
 * summed (a reader divides by `collected`). Every bucket and every milestone in `milestoneDays` is present.
 */
export function summarizeMilestonesByFormat(
  items: ReadonlyArray<{
    videoId: string;
    contentFormat: ContentFormat | null;
    milestoneDays: number;
    collected: boolean;
    views: number | null;
    estimatedMinutesWatched: number | null;
  }>,
  milestoneDays: readonly number[],
): ByFormat<MilestoneFormatSummary> {
  const groups = groupByContentFormat(items, (item) => item.contentFormat);
  const out = {} as ByFormat<MilestoneFormatSummary>;
  for (const bucket of CONTENT_FORMAT_BUCKETS) {
    const group = groups[bucket];
    out[bucket] = {
      videos: new Set(group.map((item) => item.videoId)).size,
      milestones: milestoneDays.map((days) => {
        const collected = group.filter((item) => item.milestoneDays === days && item.collected);
        const sum = (pick: (item: (typeof collected)[number]) => number | null) => {
          const values = collected.map(pick).filter((value): value is number => typeof value === "number" && Number.isFinite(value));
          return values.length === 0 ? null : values.reduce((total, value) => total + value, 0);
        };
        return { milestoneDays: days, collected: collected.length, views: sum((item) => item.views), estimatedMinutesWatched: sum((item) => item.estimatedMinutesWatched) };
      }),
    };
  }
  return out;
}
