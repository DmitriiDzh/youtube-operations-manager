"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { computeDefaultPeriodRange } from "@/lib/analytics/period";
import type { ChannelFormatOverviewView } from "@/lib/analytics/overview-view";
import type { UiTextKey } from "@/lib/ui-text";
import { AnalyticsLineChart, type LineChartPoint } from "./analytics-line-chart";
import { CHARTED_FORMATS, FORMAT_NAME_KEYS } from "./content-format-ui";
import { SPLIT_STATE_KEYS, splitState, type SplitState } from "./content-format-model";
import { useUiText } from "./ui-text-provider";

export type FormatChartMetric = "views" | "watchTimeHours" | "subscribers" | "impressions" | "ctr";

type ReachAnswer = {
  state: string;
  daily: Array<{ date: string; impressions: number; ctr: number | null }>;
  totals: { impressions: number; ctr: number | null };
  videos: Array<{ videoId: string }>;
  unknownFormatVideos?: number;
};
/** Per charted format: its stored Reach answer, or the failed request's error code (null when none came back). */
type ReachByFormat = Record<(typeof CHARTED_FORMATS)[number], ReachAnswer | { failed: true; errorCode: string | null }>;

const UNAVAILABLE_KEYS: Record<"not_collected" | "partially_collected" | "query_failed", UiTextKey> = {
  not_collected: "formats.unavailable.not_collected",
  partially_collected: "formats.unavailable.partially_collected",
  query_failed: "formats.unavailable.query_failed",
};

/**
 * BL-282 (PRD-REQ-0212, ANALYTICS_BY_FORMAT_PLAN.md §4 stage 2, AC15) -- the Overview's DEFAULT view: one chart per content format
 * (Shorts / live streams / regular videos), small multiples of the selected metric, never one mixed line (dataviz: a single series per
 * chart, the title names it, one hue). Views / watch time / subscribers come from the stored per-format channel days (`formats`, in the
 * overview answer -- no extra call); impressions / CTR from the stored Reach rows of each format's videos (three local reads of the
 * reach route, no YouTube call). A format with nothing in the period shows an empty state, never an error; per-format figures that
 * are not collected say why. The unknown bucket (unlabelled videos, channel-page subscribers) is reported as a count, not charted.
 */
export function FormatCharts({
  channelId,
  periodDays,
  metric,
  formats,
  formatValue,
  formatDate,
}: {
  channelId: string;
  periodDays: number;
  metric: FormatChartMetric;
  formats: ChannelFormatOverviewView | undefined;
  formatValue: (value: number) => string;
  formatDate: (date: string) => string;
}) {
  const { t, formatNumber } = useUiText();
  const reachMetric = metric === "impressions" || metric === "ctr";
  const reach = useReachByFormat(channelId, periodDays, reachMetric);
  const reachSplit = useMemo(() => reachSplitState(reach), [reach]);

  const series = useMemo(() => {
    const out = {} as Record<(typeof CHARTED_FORMATS)[number], { points: LineChartPoint[]; total: number | null; hasData: boolean }>;
    for (const format of CHARTED_FORMATS) {
      if (reachMetric) {
        const r = reach?.[format];
        if (!r || "failed" in r || r.state !== "ready" || reachSplit !== "ready") {
          out[format] = { points: [], total: null, hasData: false };
          continue;
        }
        const points = r.daily
          .filter((row) => metric === "impressions" || row.ctr !== null)
          .map((row) => ({ date: row.date, value: metric === "impressions" ? row.impressions : (row.ctr as number) * 100 }));
        const total = metric === "impressions" ? r.totals.impressions : r.totals.ctr === null ? null : r.totals.ctr * 100;
        out[format] = { points, total, hasData: r.totals.impressions > 0 };
        continue;
      }
      const view = formats?.formats?.[format];
      if (!view) {
        out[format] = { points: [], total: null, hasData: false };
        continue;
      }
      const valueOf = (row: { views: number; estimatedMinutesWatched: number; subscribersGained: number; subscribersLost: number }) =>
        metric === "watchTimeHours" ? row.estimatedMinutesWatched / 60 : metric === "subscribers" ? row.subscribersGained - row.subscribersLost : row.views;
      const totals = view.totals;
      out[format] = {
        points: view.points.map((row) => ({ date: row.date, value: valueOf(row) })),
        total: valueOf(totals),
        hasData: totals.views !== 0 || totals.estimatedMinutesWatched !== 0 || totals.subscribersGained !== 0 || totals.subscribersLost !== 0,
      };
    }
    return out;
  }, [formats, metric, reach, reachMetric, reachSplit]);

  const reachReady = !reachMetric || reachSplit === "ready";
  const unavailable = !reachMetric && (!formats || formats.formats === null);
  const unknown = formats?.formats?.unknown.totals ?? null;

  return (
    <div className="space-y-3">
      {unavailable ? (
        <p className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2 text-sm text-zinc-400">
          {t(UNAVAILABLE_KEYS[formats?.reason ?? "not_collected"] ?? "formats.unavailable.not_collected")}
        </p>
      ) : reachMetric && reachSplit !== "ready" && reachSplit !== null ? (
        <p className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2 text-sm text-zinc-400">{t(SPLIT_STATE_KEYS[reachSplit])}</p>
      ) : null}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
        {CHARTED_FORMATS.map((format) => {
          const entry = series[format];
          return (
            <section key={format} className="rounded-lg border border-zinc-800 bg-zinc-950/30 p-3" aria-label={t(FORMAT_NAME_KEYS[format])}>
              <div className="mb-2 flex items-baseline justify-between gap-2">
                <h5 className="text-sm font-medium text-zinc-200">{t(FORMAT_NAME_KEYS[format])}</h5>
                <span className="text-sm text-zinc-300">{entry.total === null ? "—" : formatValue(entry.total)}</span>
              </div>
              {entry.hasData ? (
                <AnalyticsLineChart data={entry.points} formatValue={formatValue} formatDate={formatDate} height={140} />
              ) : (
                <div className="flex h-[140px] items-center justify-center rounded-lg border border-zinc-800 bg-zinc-950/40 text-sm text-zinc-500">
                  {unavailable || !reachReady ? "—" : t("formats.empty")}
                </div>
              )}
            </section>
          );
        })}
      </div>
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

/** The stored Reach of each charted format's videos for the period (three local reads; only while an impressions / CTR chart is shown). */
function useReachByFormat(channelId: string, periodDays: number, enabled: boolean): ReachByFormat | null {
  const [loaded, setLoaded] = useState<{ key: string; value: ReachByFormat } | null>(null);
  const latest = useRef(0);
  const key = `${channelId}:${periodDays}`;
  useEffect(() => {
    if (!enabled) return;
    const requestId = ++latest.current;
    const { startDate, endDate } = computeDefaultPeriodRange(periodDays);
    void (async () => {
      const entries = await Promise.all(
        CHARTED_FORMATS.map(async (format) => {
          try {
            const res = await fetch(
              `/api/channels/${encodeURIComponent(channelId)}/reach?startDate=${startDate}&endDate=${endDate}&contentFormat=${format}`
            );
            if (res.ok) return [format, (await res.json()) as ReachAnswer] as const;
            const body = (await res.json().catch(() => null)) as { error?: string } | null;
            return [format, { failed: true as const, errorCode: body?.error ?? null }] as const;
          } catch {
            return [format, { failed: true as const, errorCode: null }] as const;
          }
        })
      );
      if (requestId === latest.current) setLoaded({ key: `${channelId}:${periodDays}`, value: Object.fromEntries(entries) as ReachByFormat });
    })();
  }, [channelId, periodDays, enabled]);
  return loaded && loaded.key === key ? loaded.value : null;
}

/**
 * Review of stage 2: why the per-format impressions / CTR are empty (null while loading). Unreadable labels, nothing labelled yet, no
 * Reach files and a failed request each say so; the three filtered answers share one `unknownFormatVideos` (counted before the filter).
 */
function reachSplitState(reach: ReachByFormat | null): SplitState | null {
  if (!reach) return null;
  const answers = CHARTED_FORMATS.map((format) => reach[format]);
  const failure = answers.find((answer): answer is { failed: true; errorCode: string | null } => "failed" in answer);
  const ready = answers.filter((answer): answer is ReachAnswer => !("failed" in answer));
  return splitState({
    failed: Boolean(failure),
    errorCode: failure?.errorCode ?? null,
    reportsReady: ready.length === answers.length && ready.every((answer) => answer.state === "ready"),
    byFormatPresent: true,
    knownAmounts: ready.map((answer) => answer.videos.length),
    unknownFormatVideos: ready[0]?.unknownFormatVideos ?? 0,
  });
}
