import { useCallback, useEffect, useRef, useState } from "react";
import { computeDefaultPeriodRange } from "@/lib/analytics/period";
import { bucketOf, matchesContentFormat, type ContentFormat, type ContentFormatBucket, type ContentFormatFilter } from "@/lib/content-format";

type MetricRow = { videoId: string; metricDate: string; metricName: string; metricValue: number };
type SyncedVideo = { videoId: string; title: string; thumbnails: Record<string, { url: string }>; contentFormat?: ContentFormat | null };

/** BL-282: `contentFormat` is the video's stored format (null = unknown, or the video is not in this copy). */
export type TopVideoRow = { videoId: string; title: string; thumbnail: string | null; views: number; watchMinutes: number; contentFormat: ContentFormat | null };

/**
 * BL-282: ranks by views and keeps `limit` rows -- the format filter is applied BEFORE the limit, so "Shorts" shows the top Shorts, not
 * the Shorts among the overall top. Pure, exported for its test.
 */
export function rankTopVideos(
  rows: ReadonlyArray<TopVideoRow>,
  limit: number,
  formatFilter: ContentFormatFilter | "all" = "all"
): TopVideoRow[] {
  return rows
    .filter((row) => formatFilter === "all" || matchesContentFormat(row.contentFormat, formatFilter))
    .slice()
    .sort((a, b) => b.views - a.views)
    .slice(0, limit);
}

/**
 * BL-298: the period's views of every video summed per format bucket (an unknown or missing format counts as `unknown`), over ALL rows --
 * before any format filter or limit. Pure, exported for its test.
 */
export function sumViewsByFormat(rows: ReadonlyArray<Pick<TopVideoRow, "views" | "contentFormat">>): Record<ContentFormatBucket, number> {
  const out: Record<ContentFormatBucket, number> = { shorts: 0, live: 0, regular: 0, unknown: 0 };
  for (const row of rows) out[bucketOf(row.contentFormat)] += row.views;
  return out;
}

/**
 * Ranks this channel's already-locally-collected videos by views in the selected period --
 * extracted from `channel-overview-panel.tsx`'s own original inline `fetchTopContent` (Slice C5,
 * docs/roadmap/plans/ANALYTICS_TAB_DEEP_PARITY_PLAN.md §3.4) so the Content tab's own "Top videos"
 * card can reuse the identical ranking logic (AGENTS.md §D) rather than a second copy. A local
 * read over already-collected `video_metrics_daily` rows, not a live Analytics API call -- same
 * data source Overview's own "Top content, this period" list already reads from.
 */
export function useTopVideos(channelId: string | null, periodDays: number, limit = 5, formatFilter: ContentFormatFilter | "all" = "all") {
  // BL-298: the rows are kept with the request they answer and handed out only while that is still what is asked for, so switching
  // the format (or period) never shows the previous format's rows under the new label while the new ones load.
  const requestKey = `${channelId}:${periodDays}:${limit}:${formatFilter}`;
  const [result, setResult] = useState<{ key: string; rows: TopVideoRow[] } | null>(null);
  // The per-format views do not depend on the filter: kept per channel and period, so a format switch does not blank them.
  const viewsKey = `${channelId}:${periodDays}`;
  const [views, setViews] = useState<{ key: string; byFormat: Record<ContentFormatBucket, number> | null } | null>(null);
  const [loading, setLoading] = useState(false);

  // Independent review round 2 (2026-09-26): a plain effect-scoped `cancelled` flag (the pattern
  // `AnalyticsBreakdownCard` uses) does not protect the exposed `refetch()` -- it is called from
  // outside this hook's own effect (`channel-overview-panel.tsx`'s `handleCollect`, after a
  // multi-second `collectMetrics` run), so a period switch that starts and resolves its own fetch
  // while an earlier `refetch()` is still in flight could let the stale `refetch()` response
  // overwrite the newer period's data. A shared request-sequence ref covers both call paths: only
  // the response from whichever call started last is ever applied.
  const latestRequestId = useRef(0);

  const fetchTopVideos = useCallback(async () => {
    if (!channelId) return;
    const requestId = ++latestRequestId.current;
    const key = `${channelId}:${periodDays}:${limit}:${formatFilter}`;
    setLoading(true);
    try {
      const { startDate, endDate } = computeDefaultPeriodRange(periodDays);
      const [metricsRes, videosRes] = await Promise.all([
        fetch(`/api/channels/${encodeURIComponent(channelId)}/analytics`),
        fetch(`/api/channels/${encodeURIComponent(channelId)}/videos`),
      ]);
      const metricsData = await metricsRes.json();
      const videosData = await videosRes.json();
      if (requestId !== latestRequestId.current) return; // a newer request has since started
      if (!metricsRes.ok || !videosRes.ok || !Array.isArray(metricsData.rows) || !Array.isArray(videosData.videos)) {
        setResult({ key, rows: [] });
        setViews({ key: `${channelId}:${periodDays}`, byFormat: null });
        return;
      }

      const viewsByVideo = new Map<string, number>();
      const minutesByVideo = new Map<string, number>();
      for (const row of metricsData.rows as MetricRow[]) {
        if (row.metricDate < startDate || row.metricDate > endDate) continue;
        if (row.metricName === "views") viewsByVideo.set(row.videoId, (viewsByVideo.get(row.videoId) ?? 0) + row.metricValue);
        else if (row.metricName === "estimatedMinutesWatched") minutesByVideo.set(row.videoId, (minutesByVideo.get(row.videoId) ?? 0) + row.metricValue);
      }

      const videosById = new Map((videosData.videos as SyncedVideo[]).map((v) => [v.videoId, v]));
      const all: TopVideoRow[] = [...viewsByVideo.entries()].map(([videoId, views]) => ({
          videoId,
          views,
          watchMinutes: minutesByVideo.get(videoId) ?? 0,
          title: videosById.get(videoId)?.title ?? videoId,
          thumbnail: Object.values(videosById.get(videoId)?.thumbnails ?? {})[0]?.url ?? null,
          contentFormat: videosById.get(videoId)?.contentFormat ?? null,
        }));
      setResult({ key, rows: rankTopVideos(all, limit, formatFilter) });
      setViews({ key: `${channelId}:${periodDays}`, byFormat: sumViewsByFormat(all) });
    } finally {
      if (requestId === latestRequestId.current) setLoading(false);
    }
  }, [channelId, periodDays, limit, formatFilter]);

  useEffect(() => {
    void fetchTopVideos();
  }, [fetchTopVideos]);

  const current = result && result.key === requestKey ? result : null;
  return {
    topVideos: current?.rows ?? [],
    /** The period's views per format bucket over all videos (null until loaded or when the read failed). */
    viewsByFormat: views && views.key === viewsKey ? views.byFormat : null,
    loading: loading || (channelId !== null && !current),
    refetch: fetchTopVideos,
  };
}
