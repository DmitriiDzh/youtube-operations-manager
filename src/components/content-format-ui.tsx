"use client";

import { useCallback, useSyncExternalStore } from "react";
import type { ContentFormatBucket, ContentFormatFilter } from "@/lib/content-format";
import type { UiTextKey } from "@/lib/ui-text";
import { DEFAULT_FORMAT_VIEW, FORMAT_VIEWS, FORMAT_VIEW_STORAGE_KEY, storedFormatView, type ChartedFormat, type FormatView } from "./content-format-model";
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

const FORMAT_VIEW_KEYS: Record<FormatView, UiTextKey> = {
  all: "formats.view.all",
  shorts: "formats.view.shorts",
  regular: "formats.view.regular",
  live: "formats.view.live",
};

/** Set only when the browser refused to store the choice: it then lasts for this page only. */
let unstoredFormatView: FormatView | null = null;
const formatViewListeners = new Set<() => void>();

function readFormatView(): FormatView {
  if (unstoredFormatView) return unstoredFormatView;
  try {
    return storedFormatView(window.localStorage.getItem(FORMAT_VIEW_STORAGE_KEY)) ?? DEFAULT_FORMAT_VIEW;
  } catch {
    return DEFAULT_FORMAT_VIEW; // Blocked storage: the default applies.
  }
}

function subscribeFormatView(listener: () => void): () => void {
  formatViewListeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    formatViewListeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

/**
 * BL-298 (owner TG 5446): the screen's format choice, remembered per viewer (this browser's localStorage, one key for the Overview and
 * the Content tab). The server render and the first browser render use `DEFAULT_FORMAT_VIEW`; the remembered choice follows.
 */
export function useFormatView(): [FormatView, (view: FormatView) => void] {
  const view = useSyncExternalStore(subscribeFormatView, readFormatView, () => DEFAULT_FORMAT_VIEW);
  const choose = useCallback((next: FormatView) => {
    try {
      window.localStorage.setItem(FORMAT_VIEW_STORAGE_KEY, next);
      unstoredFormatView = null;
    } catch {
      unstoredFormatView = next; // A private window or blocked storage: the choice lasts for this page only.
    }
    formatViewListeners.forEach((listener) => listener());
  }, []);
  return [view, choose];
}

/**
 * BL-298 (owner TG 5446): one segmented control at the top of an Analytics screen -- All · Shorts · Long videos · Live streams --
 * that applies to every section of the screen. A format known to have nothing in the period stays selectable but is dimmed and says
 * so (its sections then show their empty state); it is never hidden.
 */
export function FormatViewSwitch({
  value,
  onChange,
  emptyFormats,
}: {
  value: FormatView;
  onChange: (value: FormatView) => void;
  emptyFormats?: ReadonlySet<ChartedFormat>;
}) {
  const { t } = useUiText();
  return (
    <div className="flex flex-wrap gap-1 rounded-lg border border-zinc-800 bg-zinc-900 p-1" role="group" aria-label={t("formats.view.label")}>
      {FORMAT_VIEWS.map((view) => {
        const empty = view !== "all" && Boolean(emptyFormats?.has(view));
        const selected = value === view;
        return (
          <button
            key={view}
            type="button"
            onClick={() => onChange(view)}
            aria-pressed={selected}
            title={empty ? t("formats.view.noData") : undefined}
            className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
              selected ? "bg-indigo-600 text-white" : empty ? "text-zinc-600 hover:text-zinc-400" : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            {t(FORMAT_VIEW_KEYS[view])}
            {empty && <span className="sr-only"> ({t("formats.view.noData")})</span>}
          </button>
        );
      })}
    </div>
  );
}
