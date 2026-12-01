// BL-282 (PRD-REQ-0212, docs/roadmap/plans/ANALYTICS_BY_FORMAT_PLAN.md §3.6): the channel's totals per content format for a period and
// its comparison period -- from the stored per-format channel days when they cover the period, else (only on an explicit live path:
// `refresh`, or stored data not covering) ONE live `day,creatorContentType` request for both periods. Never called on page open.
import {
  CONTENT_FORMAT_BUCKETS,
  bucketOf,
  contentFormatFromRaw,
  type ByFormat,
  type ContentFormatBucket,
} from "@/lib/content-format";
import { CHANNEL_OVERVIEW_METRIC_NAMES } from "./contracts";
import { uncoveredRanges } from "./content-format-collection";
import { zeroFillDailySeries } from "./period";

export type FormatTotals = { views: number; estimatedMinutesWatched: number; subscribersGained: number; subscribersLost: number };
export type FormatDailyRow = { date: string } & FormatTotals;

const zeroTotals = (): FormatTotals => ({ views: 0, estimatedMinutesWatched: 0, subscribersGained: 0, subscribersLost: 0 });

export type ChannelFormatOverview = {
  /** `ok`: `current` holds every bucket. `unavailable`: no per-format figures (see `reason`), never zeros in their place. */
  status: "ok" | "unavailable";
  reason: null | "not_collected" | "partially_collected" | "query_failed";
  /**
   * With `query_failed`: the live read's own error code when it had one (e.g. `analytics_reads_disabled`, `youtube_quota_exceeded`),
   * so a caller can pass it through instead of a generic failure (review of stage 1); null otherwise.
   */
  errorCode?: string | null;
  errorMessage?: string | null;
  source: "local" | "live" | null;
  /** The comparison period (the same length, just before `startDate`). */
  previousStartDate: string;
  previousEndDate: string;
  /** When the stored per-format days were last read (local source; null otherwise). */
  collectedAt: string | null;
  /** The ranges whose per-format channel days are stored (local reads), oldest first. */
  coveredRanges: Array<{ startDate: string; endDate: string }>;
  current: ByFormat<{ daily: FormatDailyRow[]; totals: FormatTotals }> | null;
  /** Null when the comparison period is not covered per format (never zero). */
  previous: ByFormat<FormatTotals> | null;
  /** Stored videos that can be labelled (public / unlisted, not upcoming, not removed) with no format yet (null when the store cannot tell). */
  unknownFormatVideos: number | null;
};

/** Sums raw per-format rows of `from`..`to` into the four buckets, with each bucket's day series (zero-filled like the all-formats one). */
export function bucketFormatRows(
  rows: ReadonlyArray<{ metricDate: string; contentTypeRaw: string; metricName: string; metricValue: number }>,
  from: string,
  to: string,
): ByFormat<{ daily: FormatDailyRow[]; totals: FormatTotals }> {
  const byBucket = new Map<ContentFormatBucket, Map<string, FormatTotals>>();
  for (const bucket of CONTENT_FORMAT_BUCKETS) byBucket.set(bucket, new Map());
  for (const row of rows) {
    if (row.metricDate < from || row.metricDate > to) continue;
    if (!(CHANNEL_OVERVIEW_METRIC_NAMES as readonly string[]).includes(row.metricName)) continue;
    const days = byBucket.get(bucketOf(contentFormatFromRaw(row.contentTypeRaw)))!;
    const day = days.get(row.metricDate) ?? zeroTotals();
    day[row.metricName as keyof FormatTotals] += row.metricValue;
    days.set(row.metricDate, day);
  }
  const out = {} as ByFormat<{ daily: FormatDailyRow[]; totals: FormatTotals }>;
  for (const bucket of CONTENT_FORMAT_BUCKETS) {
    const days = [...byBucket.get(bucket)!.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, totals]) => ({ date, ...totals }));
    const totals = days.reduce((sum, day) => {
      for (const name of CHANNEL_OVERVIEW_METRIC_NAMES) sum[name] += day[name];
      return sum;
    }, zeroTotals());
    out[bucket] = { daily: zeroFillDailySeries(days, from, (date) => ({ date, ...zeroTotals() })), totals };
  }
  return out;
}

/**
 * Whether the stored per-format days cover `from`..`to` for comparison with the stored all-formats days: days before the channel or
 * before the first stored all-formats day, and days after the last stored all-formats day, have no all-formats data either and need
 * no per-format read; every other day must lie in a covered range.
 */
export function formatRangeCovered(args: {
  from: string;
  to: string;
  coverage: ReadonlyArray<{ startDate: string; endDate: string }>;
  earliestStored: string | null;
  latestStored: string | null;
  channelStartDate: string | null;
}): boolean {
  if (args.earliestStored === null || args.latestStored === null) return args.coverage.length > 0 && uncoveredRanges({ startDate: args.from, endDate: args.to }, args.coverage).length === 0;
  const starts = [args.from, args.earliestStored, ...(args.channelStartDate ? [args.channelStartDate] : [])].sort();
  const start = starts[starts.length - 1];
  const end = args.to < args.latestStored ? args.to : args.latestStored;
  if (start > end) return true;
  return uncoveredRanges({ startDate: start, endDate: end }, args.coverage).length === 0;
}
