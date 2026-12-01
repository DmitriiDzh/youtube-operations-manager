"use client";

import type { ContentFormatBucket, ContentFormatFilter } from "@/lib/content-format";
import type { UiTextKey } from "@/lib/ui-text";
import type { FormatView } from "./content-format-model";
import { useUiText } from "./ui-text-provider";

/**
 * BL-282 (PRD-REQ-0212): the Analytics page's shared pieces for content formats -- the format names and the format filter of the
 * video tables. Names come from UI text keys in every language (BL-152); an unknown format is its own value, never shown as regular.
 */
export const FORMAT_NAME_KEYS: Record<ContentFormatBucket, UiTextKey> = {
  shorts: "formats.name.shorts",
  live: "formats.name.live",
  regular: "formats.name.regular",
  unknown: "formats.name.unknown",
};

/** The formats with their own chart, in the order the page shows them. */
export const CHARTED_FORMATS = ["shorts", "live", "regular"] as const;

/** The video tables' format filter: a segmented button group like the page's other filters (period, granularity). */
export function FormatFilterSelect({
  value,
  onChange,
}: {
  value: ContentFormatFilter | "all";
  onChange: (value: ContentFormatFilter | "all") => void;
}) {
  const { t } = useUiText();
  const options: Array<{ key: ContentFormatFilter | "all"; labelKey: UiTextKey }> = [
    { key: "all", labelKey: "formats.filter.all" },
    ...(["shorts", "live", "regular", "unknown"] as const).map((bucket) => ({ key: bucket, labelKey: FORMAT_NAME_KEYS[bucket] })),
  ];
  return (
    <div className="flex flex-wrap gap-1 rounded-lg border border-zinc-800 bg-zinc-950/40 p-0.5" role="group" aria-label={t("formats.filter.label")}>
      {options.map((option) => (
        <button
          key={option.key}
          type="button"
          onClick={() => onChange(option.key)}
          aria-pressed={value === option.key}
          className={`rounded-md px-2.5 py-0.5 text-xs font-medium transition-colors ${
            value === option.key ? "bg-indigo-600 text-white" : "text-zinc-400 hover:text-zinc-200"
          }`}
        >
          {t(option.labelKey)}
        </button>
      ))}
    </div>
  );
}

/**
 * BL-282: the «By format / All formats» switch of the Overview and the Content tab (both open per format, `DEFAULT_FORMAT_VIEW`); the
 * combined totals appear only in «All formats».
 */
export function FormatViewToggle({ value, onChange }: { value: FormatView; onChange: (value: FormatView) => void }) {
  const { t } = useUiText();
  return (
    <div className="flex gap-1 rounded-lg border border-zinc-800 bg-zinc-900 p-1" role="group" aria-label={t("formats.view.label")}>
      {(["byFormat", "allFormats"] as const).map((view) => (
        <button
          key={view}
          type="button"
          onClick={() => onChange(view)}
          aria-pressed={value === view}
          className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
            value === view ? "bg-indigo-600 text-white" : "text-zinc-400 hover:text-zinc-200"
          }`}
        >
          {t(view === "byFormat" ? "formats.view.byFormat" : "formats.view.allFormats")}
        </button>
      ))}
    </div>
  );
}
