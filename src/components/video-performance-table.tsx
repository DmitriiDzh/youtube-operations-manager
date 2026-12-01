"use client";

import { formatCtr, formatImpressions } from "@/lib/reach-reports/reach-format";
import { formatWatchTimeHours } from "@/lib/analytics/period";
import type { ReachSummary } from "./use-reach-summary";
import type { ContentFormatFilter } from "@/lib/content-format";
import { FORMAT_NAME_KEYS, FormatFilterSelect } from "./content-format-ui";
import type { TopVideoRow } from "./use-top-videos";
import { LoadingIndicator } from "./operation-progress";
import { useUiText } from "./ui-text-provider";

/**
 * BL-120 -- one row per video with what the owner looks at together: views and watch time (stored Analytics data) next to thumbnail impressions
 * and CTR (stored Reach data). A video without a Reach row in the period shows a dash, never zero. Reach lists only the top videos by
 * impressions, so a quieter video may show a dash even though it has some.
 */
export function VideoPerformanceTable({
  rows,
  reach,
  loading,
  onSelectVideo,
  formatFilter,
  onFormatFilterChange,
}: {
  rows: TopVideoRow[];
  reach: ReachSummary | null;
  loading: boolean;
  onSelectVideo?: (videoId: string) => void;
  /** BL-282: the format filter (applied by the caller before the row limit) and its control. */
  formatFilter?: ContentFormatFilter | "all";
  onFormatFilterChange?: (value: ContentFormatFilter | "all") => void;
}) {
  const { t, formatNumber, language } = useUiText();
  const reachByVideo = new Map((reach?.videos ?? []).map((video) => [video.videoId, video]));
  const reachReady = reach?.state === "ready";

  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-medium text-zinc-300">{t("content.topVideos.title")}</h4>
        {formatFilter !== undefined && onFormatFilterChange && <FormatFilterSelect value={formatFilter} onChange={onFormatFilterChange} />}
      </div>
      {loading ? (
        <LoadingIndicator className="text-sm text-zinc-500" />
      ) : rows.length === 0 ? (
        <p className="text-sm text-zinc-500">{t("content.topVideos.empty")}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-zinc-500">
                <th className="py-1 font-medium">{t("content.column.video")}</th>
                <th className="py-1 font-medium">{t("formats.column")}</th>
                <th className="py-1 text-right font-medium">{t("content.column.views")}</th>
                <th className="py-1 text-right font-medium">{t("content.topVideos.watchTimeHours")}</th>
                <th className="py-1 text-right font-medium">{t("content.topVideos.impressions")}</th>
                <th className="py-1 text-right font-medium">{t("content.topVideos.ctr")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const r = reachByVideo.get(row.videoId);
                return (
                  <tr
                    key={row.videoId}
                    className={`border-t border-zinc-800 text-zinc-300 ${onSelectVideo ? "cursor-pointer hover:bg-zinc-800/40" : ""}`}
                    onClick={onSelectVideo ? () => onSelectVideo(row.videoId) : undefined}
                  >
                    <td className="py-1.5">
                      <div className="flex items-center gap-3">
                        {row.thumbnail ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={row.thumbnail} alt="" className="h-9 w-16 shrink-0 rounded object-cover" />
                        ) : (
                          <div className="h-9 w-16 shrink-0 rounded bg-zinc-800" />
                        )}
                        <span className="min-w-0 max-w-[24rem] truncate" title={row.title}>
                          {row.title}
                        </span>
                      </div>
                    </td>
                    <td className="py-1.5 text-xs text-zinc-400">{t(FORMAT_NAME_KEYS[row.contentFormat ?? "unknown"])}</td>
                    <td className="py-1.5 text-right">{formatNumber(row.views)}</td>
                    <td className="py-1.5 text-right">{formatWatchTimeHours(row.watchMinutes, language)}</td>
                    <td className="py-1.5 text-right">{reachReady && r ? formatImpressions(r.impressions, language) : "—"}</td>
                    <td className="py-1.5 text-right">{reachReady && r ? formatCtr(r.ctr, language) : "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
