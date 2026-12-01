import { useCallback, useEffect, useRef, useState } from "react";
import { computeDefaultPeriodRange } from "@/lib/analytics/period";
import { matchesContentFormat, type ContentFormat, type ContentFormatFilter } from "@/lib/content-format";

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
 * Ranks this channel's already-locally-collected videos by views in the selected period --
 * extracted from `channel-overview-panel.tsx`'s own original inline `fetchTopContent` (Slice C5,
 * docs/roadmap/plans/ANALYTICS_TAB_DEEP_PARITY_PLAN.md §3.4) so the Content tab's own "Top videos"
 * card can reuse the identical ranking logic (AGENTS.md §D) rather than a second copy. A local
 * read over already-collected `video_metrics_daily` rows, not a live Analytics API call -- same
 * data source Overview's own "Top content, this period" list already reads from.
 */
export function useTopVideos(channelId: string | null, periodDays: number, limit = 5, formatFilter: ContentFormatFilter | "all" = "all") {
  const [topVideos, setTopVideos] = useState<TopVideoRow[]>([]);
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
        setTopVideos([]);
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
      const ranked = rankTopVideos(
        [...viewsByVideo.entries()].map(([videoId, views]) => ({
          videoId,
          views,
          watchMinutes: minutesByVideo.get(videoId) ?? 0,
          title: videosById.get(videoId)?.title ?? videoId,
          thumbnail: Object.values(videosById.get(videoId)?.thumbnails ?? {})[0]?.url ?? null,
          contentFormat: videosById.get(videoId)?.contentFormat ?? null,
        })),
        limit,
        formatFilter
      );

      setTopVideos(ranked);
    } finally {
      if (requestId === latestRequestId.current) setLoading(false);
    }
  }, [channelId, periodDays, limit, formatFilter]);

  useEffect(() => {
    void fetchTopVideos();
  }, [fetchTopVideos]);

  return { topVideos, loading, refetch: fetchTopVideos };
}
