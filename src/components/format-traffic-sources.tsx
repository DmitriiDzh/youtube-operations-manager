"use client";

import { useEffect, useRef, useState } from "react";
import { computeDefaultPeriodRange } from "@/lib/analytics/period";
import type { UiTextKey } from "@/lib/ui-text";
import { CHARTED_FORMATS, FORMAT_NAME_KEYS } from "./content-format-ui";
import { SPLIT_STATE_KEYS, splitState, type ChartedFormat } from "./content-format-model";
import { LoadingIndicator } from "./operation-progress";
import { useUiText } from "./ui-text-provider";

type TrafficPoint = { trafficSourceType: number; views: number | null };
type TrafficAnswer = {
  state: "no_job" | "waiting_for_first_report" | "ready";
  byFormat?: Record<"shorts" | "live" | "regular" | "unknown", { views: number | null; totals: TrafficPoint[] }>;
  unknownFormatVideos?: number;
};

const TOP_SOURCES = 10;
/** The Reporting API traffic-source codes with a UI text key (`formats.traffic.code.<n>`); any other code is named by its number. */
const NAMED_CODES = new Set([0, 1, 3, 4, 5, 7, 8, 9, 11, 14, 17, 18, 19, 20, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32]);

/**
 * BL-282 (PRD-REQ-0212, ANALYTICS_BY_FORMAT_PLAN.md §4 stage 2) and BL-298 (owner TG 5446: one format at full width, not three columns
 * side by side) -- the traffic sources of the format chosen in the tab's switch: the stored Reporting API traffic-source rows split by
 * each video's format (the `reach/traffic-sources` route, a local read, no YouTube call). The format lists its top sources with their
 * share of that format's views -- shares are within one format, never across formats. The unknown bucket (views without a known video)
 * is stated as a number underneath. Whether the split is ready is judged over all formats (the answer carries every bucket).
 */
export function FormatTrafficSources({ channelId, periodDays, format }: { channelId: string; periodDays: number; format: ChartedFormat }) {
  const { t, formatNumber } = useUiText();
  const [loaded, setLoaded] = useState<{ key: string; answer: TrafficAnswer | null; errorCode?: string | null } | null>(null);
  const latest = useRef(0);
  const key = `${channelId}:${periodDays}`;

  useEffect(() => {
    const requestId = ++latest.current;
    const { startDate, endDate } = computeDefaultPeriodRange(periodDays);
    void (async () => {
      try {
        const res = await fetch(`/api/channels/${encodeURIComponent(channelId)}/reach/traffic-sources?startDate=${startDate}&endDate=${endDate}`);
        const body = (await res.json().catch(() => null)) as (TrafficAnswer & { error?: string }) | null;
        const answer = res.ok ? body : null;
        if (requestId === latest.current) setLoaded({ key: `${channelId}:${periodDays}`, answer, errorCode: res.ok ? null : (body?.error ?? null) });
      } catch {
        if (requestId === latest.current) setLoaded({ key: `${channelId}:${periodDays}`, answer: null });
      }
    })();
  }, [channelId, periodDays]);

  const current = loaded && loaded.key === key ? loaded : null;
  const answer = current?.answer ?? null;
  // Review of stage 2: an empty split says why -- unreadable labels, nothing labelled yet, no Reporting files, a failed request.
  const state = current
    ? splitState({
        failed: !answer,
        errorCode: current.errorCode,
        reportsReady: answer?.state === "ready",
        byFormatPresent: Boolean(answer?.byFormat),
        knownAmounts: CHARTED_FORMATS.map((format) => answer?.byFormat?.[format].views ?? null),
        unknownFormatVideos: answer?.unknownFormatVideos,
      })
    : null;
  const byFormat = state === "ready" ? answer?.byFormat : undefined;
  const sourceName = (code: number) =>
    NAMED_CODES.has(code) ? t(`formats.traffic.code.${code}` as UiTextKey) : t("formats.traffic.otherCode", { code: String(code) });

  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900 p-4">
      <h4 className="mb-1 text-sm font-medium text-zinc-300">{t("formats.traffic.title")}</h4>
      <p className="mb-3 text-xs text-zinc-500">{t("formats.traffic.note")}</p>
      {!current ? (
        <LoadingIndicator className="text-sm text-zinc-500" />
      ) : !byFormat ? (
        <p className="text-sm text-zinc-500">{t(SPLIT_STATE_KEYS[state === "ready" || state === null ? "load_failed" : state])}</p>
      ) : (
        <>
          {(() => {
            const bucket = byFormat[format];
            const total = bucket.views ?? 0;
            const rows = bucket.totals.filter((row) => (row.views ?? 0) > 0).slice(0, TOP_SOURCES);
            return (
              <section aria-label={t(FORMAT_NAME_KEYS[format])}>
                <div className="mb-2 flex items-baseline justify-between gap-2">
                  <h5 className="text-sm font-medium text-zinc-200">{t(FORMAT_NAME_KEYS[format])}</h5>
                  <span className="text-xs text-zinc-400">{t("chart.value.views", { count: total })}</span>
                </div>
                {rows.length === 0 ? (
                  <p className="text-sm text-zinc-500">{t("formats.emptyFormat", { format: t(FORMAT_NAME_KEYS[format]) })}</p>
                ) : (
                  <ul className="space-y-2">
                    {rows.map((row) => {
                      const share = total > 0 ? ((row.views ?? 0) / total) * 100 : 0;
                      return (
                        <li key={row.trafficSourceType} className="text-sm">
                          <div className="flex justify-between gap-2 text-zinc-300">
                            <span className="truncate">{sourceName(row.trafficSourceType)}</span>
                            <span className="shrink-0 text-zinc-400">
                              {formatNumber(row.views ?? 0)} · {t("analytics.percent", { value: formatNumber(share, { maximumFractionDigits: 1 }) })}
                            </span>
                          </div>
                          <div className="mt-1 h-1.5 rounded-full bg-zinc-800">
                            <div className="h-1.5 rounded-full bg-indigo-400" style={{ width: `${Math.max(2, share)}%` }} />
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            );
          })()}
          {(byFormat.unknown.views ?? 0) > 0 && (
            <p className="mt-2 text-xs text-zinc-500">
              {t("formats.traffic.unknownLine", { name: t(FORMAT_NAME_KEYS.unknown), views: t("chart.value.views", { count: byFormat.unknown.views ?? 0 }) })}
            </p>
          )}
        </>
      )}
    </div>
  );
}
