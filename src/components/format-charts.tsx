"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { computeDefaultPeriodRange } from "@/lib/analytics/period";
import type { ChannelFormatOverviewView } from "@/lib/analytics/overview-view";
import type { UiTextKey } from "@/lib/ui-text";
import { AnalyticsLineChart, type LineChartPoint } from "./analytics-line-chart";
import { FORMAT_NAME_KEYS } from "./content-format-ui";
import { SPLIT_STATE_KEYS, type ChartedFormat, type SplitState } from "./content-format-model";
import { useUiText } from "./ui-text-provider";

export type FormatChartMetric = "views" | "watchTimeHours" | "subscribers" | "impressions" | "ctr";

type ReachAnswer = {
  state: string;
  daily: Array<{ date: string; impressions: number; ctr: number | null }>;
  totals: { impressions: number; ctr: number | null };
};
type ReachLoad = ReachAnswer | { failed: true; errorCode: string | null };

const UNAVAILABLE_KEYS: Record<"not_collected" | "partially_collected" | "query_failed", UiTextKey> = {
  not_collected: "formats.unavailable.not_collected",
  partially_collected: "formats.unavailable.partially_collected",
  query_failed: "formats.unavailable.query_failed",
};

/**
 * BL-298 (owner TG 5446; was BL-282's three small multiples side by side) -- the Overview's chart for ONE content format at full size:
 * the selected metric of the format chosen in the screen's switch (dataviz: a single series, the title names it, one hue). Views /
 * watch time / subscribers come from the stored per-format channel days (`formats`, in the overview answer -- no extra call);
 * impressions / CTR from the stored Reach rows of that format's videos (one local read of the reach route, no YouTube call).
 * `reachSplit` is the split state of the unfiltered Reach answer, so "not labelled yet" is judged over all formats, not just this one.
 * A format with nothing in the period shows an empty state, never an error; per-format figures that are not collected say why. The
 * unknown bucket (unlabelled videos, channel-page subscribers) is reported as a count, not charted.
 */
export function FormatCharts({
  channelId,
  periodDays,
  format,
  metric,
  formats,
  reachSplit,
  reloadKey,
  formatValue,
  formatDate,
}: {
  channelId: string;
  periodDays: number;
  format: ChartedFormat;
  metric: FormatChartMetric;
  formats: ChannelFormatOverviewView | undefined;
  reachSplit: SplitState | null;
  /** Bumped after a collection (which also reloads the unfiltered Reach): the format's Reach read is made again. */
  reloadKey: number;
  formatValue: (value: number) => string;
  formatDate: (date: string) => string;
}) {
  const { t, formatNumber } = useUiText();
  const reachMetric = metric === "impressions" || metric === "ctr";
  const reach = useFormatReach(channelId, periodDays, format, reachMetric, reloadKey);
  const loadFailed = reachMetric && reach !== null && "failed" in reach;
  const split: SplitState | null = loadFailed
    ? reach && "failed" in reach && reach.errorCode === "content_format_unavailable"
      ? "labels_unavailable"
      : "load_failed"
    : reachSplit;

  const entry = useMemo((): { points: LineChartPoint[]; total: number | null; hasData: boolean } => {
    if (reachMetric) {
      if (!reach || "failed" in reach || reach.state !== "ready" || split !== "ready") return { points: [], total: null, hasData: false };
      const points = reach.daily
        .filter((row) => metric === "impressions" || row.ctr !== null)
        .map((row) => ({ date: row.date, value: metric === "impressions" ? row.impressions : (row.ctr as number) * 100 }));
      const total = metric === "impressions" ? reach.totals.impressions : reach.totals.ctr === null ? null : reach.totals.ctr * 100;
      return { points, total, hasData: reach.totals.impressions > 0 };
    }
    const view = formats?.formats?.[format];
    if (!view) return { points: [], total: null, hasData: false };
    const valueOf = (row: { views: number; estimatedMinutesWatched: number; subscribersGained: number; subscribersLost: number }) =>
      metric === "watchTimeHours" ? row.estimatedMinutesWatched / 60 : metric === "subscribers" ? row.subscribersGained - row.subscribersLost : row.views;
    const totals = view.totals;
    return {
      points: view.points.map((row) => ({ date: row.date, value: valueOf(row) })),
      total: valueOf(totals),
      hasData: totals.views !== 0 || totals.estimatedMinutesWatched !== 0 || totals.subscribersGained !== 0 || totals.subscribersLost !== 0,
    };
  }, [format, formats, metric, reach, reachMetric, split]);

  const reachReady = !reachMetric || split === "ready";
  const unavailable = !reachMetric && (!formats || formats.formats === null);
  const unknown = formats?.formats?.unknown.totals ?? null;
  const loading = reachMetric && split === "ready" && reach === null;

  return (
    <div className="space-y-3">
      {unavailable ? (
        <p className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2 text-sm text-zinc-400">
          {t(UNAVAILABLE_KEYS[formats?.reason ?? "not_collected"] ?? "formats.unavailable.not_collected")}
        </p>
      ) : reachMetric && split !== "ready" && split !== null ? (
        <p className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2 text-sm text-zinc-400">{t(SPLIT_STATE_KEYS[split])}</p>
      ) : null}
      <section aria-label={t(FORMAT_NAME_KEYS[format])}>
        <div className="mb-2 flex items-baseline justify-between gap-2">
          <h5 className="text-sm font-medium text-zinc-200">{t(FORMAT_NAME_KEYS[format])}</h5>
          <span className="text-sm text-zinc-300">{entry.total === null ? "—" : formatValue(entry.total)}</span>
        </div>
        {entry.hasData ? (
          <AnalyticsLineChart data={entry.points} formatValue={formatValue} formatDate={formatDate} />
        ) : (
          <div className="flex h-[180px] items-center justify-center rounded-lg border border-zinc-800 bg-zinc-950/40 text-sm text-zinc-500">
            {loading ? t("common.loading") : unavailable || !reachReady ? "—" : t("formats.emptyFormat", { format: t(FORMAT_NAME_KEYS[format]) })}
          </div>
        )}
      </section>
      {!reachMetric && formats && (
        <div className="space-y-1 text-xs text-zinc-500">
          {typeof formats.unknownFormatVideos === "number" && formats.unknownFormatVideos > 0 && (
            <p>{t("formats.unknownVideos", { count: formats.unknownFormatVideos })}</p>
          )}
          {unknown && (unknown.views > 0 || unknown.subscribersGained > 0) && (
            <p>{t("formats.unknownActivity", { views: formatNumber(unknown.views), subscribers: formatNumber(unknown.subscribersGained) })}</p>
          )}
        </div>
      )}
    </div>
  );
}

/** The stored Reach of one format's videos for the period (one local read; only while an impressions / CTR chart is shown). */
function useFormatReach(channelId: string, periodDays: number, format: ChartedFormat, enabled: boolean, reloadKey: number): ReachLoad | null {
  const [loaded, setLoaded] = useState<{ key: string; value: ReachLoad } | null>(null);
  const latest = useRef(0);
  const key = `${channelId}:${periodDays}:${format}`;
  useEffect(() => {
    if (!enabled) return;
    const requestId = ++latest.current;
    const { startDate, endDate } = computeDefaultPeriodRange(periodDays);
    void (async () => {
      let value: ReachLoad;
      try {
        const res = await fetch(
          `/api/channels/${encodeURIComponent(channelId)}/reach?startDate=${startDate}&endDate=${endDate}&contentFormat=${format}`
        );
        if (res.ok) value = (await res.json()) as ReachAnswer;
        else {
          const body = (await res.json().catch(() => null)) as { error?: string } | null;
          value = { failed: true, errorCode: body?.error ?? null };
        }
      } catch {
        value = { failed: true, errorCode: null };
      }
      if (requestId === latest.current) setLoaded({ key: `${channelId}:${periodDays}:${format}`, value });
    })();
  }, [channelId, periodDays, format, enabled, reloadKey]);
  return loaded && loaded.key === key ? loaded.value : null;
}
