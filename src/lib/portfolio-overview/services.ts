import { CONTENT_FORMAT_BUCKETS, bucketOf, sumChannelRowsByFormat, type ContentFormatBucket } from "@/lib/content-format";
import type { PortfolioChannelRow, PortfolioChannelSource, PortfolioFormatFigures, PortfolioOverview, PortfolioRange } from "./contracts";

const METRIC_FIELDS = {
  views: "views",
  watchMinutes: "estimatedMinutesWatched",
  subscribersGained: "subscribersGained",
  subscribersLost: "subscribersLost",
} as const;

function sumMetric(source: PortfolioChannelSource, range: PortfolioRange, metricName: string): number | null {
  const rows = source.metrics.filter((row) => row.metricName === metricName && row.metricDate >= range.startDate && row.metricDate <= range.endDate);
  return rows.length === 0 ? null : rows.reduce((total, row) => total + row.metricValue, 0);
}

/** Days from `startDate` to `endDate`, inclusive (0 when reversed). */
function daysBetween(startDate: string, endDate: string): number {
  const days = Math.round((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86_400_000) + 1;
  return Number.isFinite(days) && days > 0 ? days : 0;
}

function utcDay(publishedAt: string): string | null {
  const time = Date.parse(publishedAt);
  return Number.isNaN(time) ? null : new Date(time).toISOString().slice(0, 10);
}

/**
 * BL-282 (PRD-REQ-0212): the row per content format. Views / watch minutes / subscribers sum the per-format channel days stored in the
 * range (null when no day of the range was read per format; a covered day without a row is a real zero, YouTube omits zero rows);
 * impressions / CTR are Reach split by each video's stored label (null when Reach has no day in the range); uploads count the range's
 * uploads by label (null when never synced). Null `byFormat` when the source carries no per-format data at all.
 */
function buildFormatFigures(source: PortfolioChannelSource, range: PortfolioRange, reachDays: number, inRange: (publishedAt: string) => boolean) {
  if (!source.formats) return { byFormat: null, formatCoverage: null };
  const coveredRanges = source.formats.coveredRanges
    .map((covered) => ({
      startDate: covered.startDate > range.startDate ? covered.startDate : range.startDate,
      endDate: covered.endDate < range.endDate ? covered.endDate : range.endDate,
    }))
    .filter((covered) => covered.startDate <= covered.endDate)
    .sort((a, b) => a.startDate.localeCompare(b.startDate));
  const daysCovered = coveredRanges.reduce((total, covered) => total + daysBetween(covered.startDate, covered.endDate), 0);
  const isCovered = (day: string) => coveredRanges.some((covered) => day >= covered.startDate && day <= covered.endDate);
  const sums = sumChannelRowsByFormat(
    source.formats.rows.filter((row) => isCovered(row.metricDate)),
    Object.values(METRIC_FIELDS)
  );
  const uploadsByBucket = new Map<ContentFormatBucket, number>(CONTENT_FORMAT_BUCKETS.map((bucket) => [bucket, 0]));
  for (const video of source.videoFormats ?? []) {
    if (inRange(video.publishedAt)) uploadsByBucket.set(bucketOf(video.contentFormat), uploadsByBucket.get(bucketOf(video.contentFormat))! + 1);
  }
  const reach = reachDays > 0 ? source.reachByFormat ?? null : null;
  const byFormat = {} as Record<ContentFormatBucket, PortfolioFormatFigures>;
  for (const bucket of CONTENT_FORMAT_BUCKETS) {
    const figure = (name: string) => (daysCovered > 0 ? sums[bucket][name] : null);
    byFormat[bucket] = {
      views: figure(METRIC_FIELDS.views),
      watchMinutes: figure(METRIC_FIELDS.watchMinutes),
      subscribersGained: figure(METRIC_FIELDS.subscribersGained),
      subscribersLost: figure(METRIC_FIELDS.subscribersLost),
      impressions: reach ? reach[bucket].impressions : null,
      ctr: reach ? reach[bucket].ctr : null,
      uploads: source.lastVideoSyncAt === null || !source.videoFormats ? null : uploadsByBucket.get(bucket)!,
    };
  }
  return { byFormat, formatCoverage: { daysInRange: daysBetween(range.startDate, range.endDate), daysCovered, coveredRanges } };
}

/** Adds up one channel's stored data for the range (pure). */
export function buildPortfolioRow(source: PortfolioChannelSource, range: PortfolioRange): PortfolioChannelRow {
  const days = new Set(source.metrics.filter((row) => row.metricDate >= range.startDate && row.metricDate <= range.endDate).map((row) => row.metricDate));
  const hasData = days.size > 0;
  const reachDays = source.reach?.state === "ready" ? source.reach.daysWithData : 0;
  const inRange = (publishedAt: string) => {
    const day = utcDay(publishedAt);
    return day !== null && day >= range.startDate && day <= range.endDate;
  };
  return {
    channelId: source.channelId,
    title: source.title,
    analytics: {
      daysWithData: days.size,
      views: hasData ? sumMetric(source, range, METRIC_FIELDS.views) : null,
      watchMinutes: hasData ? sumMetric(source, range, METRIC_FIELDS.watchMinutes) : null,
      subscribersGained: hasData ? sumMetric(source, range, METRIC_FIELDS.subscribersGained) : null,
      subscribersLost: hasData ? sumMetric(source, range, METRIC_FIELDS.subscribersLost) : null,
    },
    reach: {
      state: source.reach ? source.reach.state : "unavailable",
      daysWithData: reachDays,
      impressions: reachDays > 0 ? source.reach!.impressions : null,
      ctr: reachDays > 0 ? source.reach!.ctr : null,
    },
    uploads:
      source.lastVideoSyncAt === null
        ? null
        : source.videoPublishedAt.filter(inRange).length,
    freshness: {
      lastVideoSyncAt: source.lastVideoSyncAt?.toISOString() ?? null,
      lastAnalyticsCollectedAt: source.lastAnalyticsCollectedAt?.toISOString() ?? null,
      reachCoveredThrough: source.reach?.coveredThrough ?? null,
    },
    ...buildFormatFigures(source, range, reachDays, inRange),
    unknownFormatVideos: source.unknownFormatVideos ?? null,
  };
}

export type PortfolioOverviewDeps = {
  listChannels(): Promise<Array<{ channelId: string; title: string }>>;
  loadChannel(channel: { channelId: string; title: string }, range: PortfolioRange): Promise<PortfolioChannelSource>;
};

export function createPortfolioOverviewServices(deps: PortfolioOverviewDeps) {
  return {
    /** Every connected channel's row for the range, in the order the channels are listed. */
    async getOverview(range: PortfolioRange): Promise<PortfolioOverview> {
      const channels = await deps.listChannels();
      const sources = await Promise.all(channels.map((channel) => deps.loadChannel(channel, range)));
      return { ...range, source: "local", channels: sources.map((source) => buildPortfolioRow(source, range)) };
    },
  };
}

export type PortfolioOverviewServices = ReturnType<typeof createPortfolioOverviewServices>;
