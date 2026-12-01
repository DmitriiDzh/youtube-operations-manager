import { PROVISIONAL_WINDOW_DAYS } from "./data-quality";
import type { GetChannelOverviewResult } from "./contracts";
import { bucketDailyRows, describePreviousPeriod, type ChannelBucket, type Granularity, type PreviousPeriodStatus } from "./granularity";
import { CONTENT_FORMAT_BUCKETS, type ContentFormatBucket } from "@/lib/content-format";
import type { ChannelFormatOverview, FormatTotals } from "./content-format-overview";

/**
 * What the Web UI's Overview needs on top of `getChannelOverview` (BL-120): where the numbers came from, whether the comparison period
 * existed, which days are still provisional, and week/month buckets for the chart. Pure -- built from an overview that was already read
 * and the channel's creation date, so it costs no extra API call.
 */
export type ChannelOverviewView = GetChannelOverviewResult & {
  channelStartDate: string | null;
  previousPeriod: { status: PreviousPeriodStatus; note: string };
  /** Days from this date on were collected inside YouTube's reporting lag and may still change. */
  provisionalFromDate: string;
  granularity: Granularity;
  /** `null` for `day` (use `daily`). */
  buckets: ChannelBucket[] | null;
};

export function buildChannelOverviewView(args: {
  overview: GetChannelOverviewResult;
  channelStartDate: string | null;
  granularity: Granularity;
  now: Date;
}): ChannelOverviewView {
  const { overview, channelStartDate, granularity, now } = args;
  return {
    ...overview,
    channelStartDate,
    previousPeriod: describePreviousPeriod({
      previousStartDate: overview.previousStartDate,
      previousEndDate: overview.previousEndDate,
      channelStartDate,
    }),
    provisionalFromDate: new Date(now.getTime() - PROVISIONAL_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10),
    granularity,
    buckets:
      granularity === "day"
        ? null
        : bucketDailyRows({ daily: overview.daily, granularity, startDate: overview.startDate, endDate: overview.endDate }),
  };
}

/** BL-282: one format's series and totals for the Overview's per-format charts (`points`: days, or week/month buckets by their start). */
export type FormatSeriesView = {
  totals: FormatTotals;
  /** Null when the comparison period was not read per format (never zeros). */
  previousTotals: FormatTotals | null;
  points: Array<{ date: string } & FormatTotals>;
};

/**
 * BL-282 (PRD-REQ-0212, ANALYTICS_BY_FORMAT_PLAN.md §4 stage 2): what the Overview's per-format charts need -- from
 * `getChannelFormatOverview` (stored per-format days; a live read only on the explicit refresh), bucketed like the all-formats chart.
 * `formats` is null when the per-format figures are unavailable (`reason` says why): the UI shows an empty state, never zeros.
 */
export type ChannelFormatOverviewView = {
  status: ChannelFormatOverview["status"];
  reason: ChannelFormatOverview["reason"];
  source: ChannelFormatOverview["source"];
  collectedAt: string | null;
  coveredRanges: Array<{ startDate: string; endDate: string }>;
  unknownFormatVideos: number | null;
  formats: Record<ContentFormatBucket, FormatSeriesView> | null;
};

export function buildChannelFormatOverviewView(args: {
  formats: ChannelFormatOverview;
  granularity: Granularity;
  startDate: string;
  endDate: string;
}): ChannelFormatOverviewView {
  const { formats, granularity, startDate, endDate } = args;
  const current = formats.status === "ok" ? formats.current : null;
  return {
    status: formats.status,
    reason: formats.reason,
    source: formats.source,
    collectedAt: formats.collectedAt,
    coveredRanges: formats.coveredRanges,
    unknownFormatVideos: formats.unknownFormatVideos,
    formats: current
      ? (Object.fromEntries(
          CONTENT_FORMAT_BUCKETS.map((bucket) => [
            bucket,
            {
              totals: current[bucket].totals,
              previousTotals: formats.previous ? formats.previous[bucket] : null,
              points:
                granularity === "day"
                  ? current[bucket].daily
                  : bucketDailyRows({ daily: current[bucket].daily, granularity, startDate, endDate }).map((b) => ({
                      date: b.periodStart,
                      views: b.views,
                      estimatedMinutesWatched: b.estimatedMinutesWatched,
                      subscribersGained: b.subscribersGained,
                      subscribersLost: b.subscribersLost,
                    })),
            },
          ])
        ) as Record<ContentFormatBucket, FormatSeriesView>)
      : null,
  };
}

/**
 * BL-282 AC8: how the Analytics page's overview route reads the per-format figures -- stored days only on page open, the one live
 * `day,creatorContentType` read only on the owner's explicit refresh. One definition, tested, so the route cannot drift into a live
 * call on every page open.
 */
export function pageFormatReadPolicy(refresh: boolean): { preferLocal: boolean; allowLive: boolean } {
  return { preferLocal: !refresh, allowLive: refresh };
}
