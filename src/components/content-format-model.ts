import type { UiTextKey } from "@/lib/ui-text";

/** The content formats with their own charts (the same list as `CHARTED_FORMATS` in content-format-ui). */
export type ChartedFormat = "shorts" | "live" | "regular";

/**
 * BL-298 (owner TG 5446, replaces BL-282's «By format / All formats» pair) -- the Analytics screens' format switch: «All» (the
 * channel's combined figures) or ONE format at a time, each at full width -- never the three formats squeezed side by side. Pure, so
 * the rules are tested without rendering.
 */
export type FormatView = "all" | ChartedFormat;

/** The switch's options in the owner's order: All · Shorts · Long videos · Live streams. */
export const FORMAT_VIEWS: readonly FormatView[] = ["all", "shorts", "regular", "live"];

/**
 * BL-282's owner rule stays (combined totals only in an explicit «All» view, never by default): with no remembered choice a screen
 * opens on one fixed format, never on «All» and never on a choice that depends on what has loaded.
 */
export const DEFAULT_FORMAT_VIEW: FormatView = "shorts";

/** One remembered choice per viewer (this browser), shared by the Overview and the Content tab. */
export const FORMAT_VIEW_STORAGE_KEY = "ytom.analytics.formatView";

/** A remembered choice read back (localStorage text): one of `FORMAT_VIEWS`, else null (the default applies). */
export function storedFormatView(value: string | null): FormatView | null {
  return value !== null && (FORMAT_VIEWS as readonly string[]).includes(value) ? (value as FormatView) : null;
}

/** The format a view shows, or null for «All». */
export function viewFormat(view: FormatView): ChartedFormat | null {
  return view === "all" ? null : view;
}

/**
 * Where «All» takes each metric from: always the channel's own combined figures, never the three formats added up in the browser --
 * the channel total also holds what has no known format (unlabelled videos, subscriptions from the channel page).
 * - views / watch time / subscribers: the channel report (`overview.currentTotals` / `daily`), additive by YouTube's own definition;
 * - impressions: the sum of every stored Reach row (`reach.totals.impressions`);
 * - CTR: NOT additive -- weighted by impressions over every stored row (clicks / impressions, `weightedCtr`), never a mean of the
 *   formats' CTRs.
 */
export type CombinedSource = "channel_report" | "reach_sum" | "reach_weighted";

export function combinedSource(metric: "views" | "watchTimeHours" | "subscribers" | "impressions" | "ctr"): CombinedSource {
  if (metric === "impressions") return "reach_sum";
  if (metric === "ctr") return "reach_weighted";
  return "channel_report";
}

export type ContentTabCard = "reachAllFormats" | "trafficAllFormats" | "reachFormat" | "trafficFormat" | "topVideos";

/** The Content tab's cards for a view: the combined Reach and traffic cards only in «All», one format's cards otherwise. */
export function contentTabCards(view: FormatView): ContentTabCard[] {
  return view === "all" ? ["reachAllFormats", "trafficAllFormats", "topVideos"] : ["reachFormat", "trafficFormat", "topVideos"];
}

/**
 * Whether one format has figures, for the switch (a dimmed option) and the empty state: "empty" ONLY when the split is known
 * (`ready`) and that format's amount is 0 -- unreadable or not-yet-labelled formats are "unknown", never "no data".
 */
export type FormatAvailability = "has_data" | "empty" | "unknown";

export function formatAvailability(state: SplitState | null, amount: number | null | undefined): FormatAvailability {
  if (state !== "ready" || amount === null || amount === undefined) return "unknown";
  return amount === 0 ? "empty" : "has_data";
}

/**
 * Why a per-format split shows no figures, or "ready":
 * - `labels_unavailable`: the videos' stored formats could not be read (`content_format_unavailable`, or an answer without `byFormat`);
 * - `not_labelled_yet`: no video of any charted format is labelled while unlabelled ones exist -- the per-format figures are unknown,
 *   never shown as zero;
 * - `no_reports`: the Reporting files the split is made from are not imported yet;
 * - `load_failed`: the request itself failed.
 */
export type SplitState = "load_failed" | "no_reports" | "labels_unavailable" | "not_labelled_yet" | "ready";

export function splitState(input: {
  failed: boolean;
  errorCode?: string | null;
  reportsReady: boolean;
  byFormatPresent: boolean;
  /** Per charted format (shorts, live, regular): its labelled amount (videos, or views when videos are not counted); null = none. */
  knownAmounts: ReadonlyArray<number | null>;
  unknownFormatVideos?: number | null;
}): SplitState {
  if (input.errorCode === "content_format_unavailable") return "labels_unavailable";
  if (input.failed) return "load_failed";
  if (!input.reportsReady) return "no_reports";
  if (!input.byFormatPresent) return "labels_unavailable";
  if ((input.unknownFormatVideos ?? 0) > 0 && input.knownAmounts.every((amount) => (amount ?? 0) === 0)) return "not_labelled_yet";
  return "ready";
}

export const SPLIT_STATE_KEYS: Record<Exclude<SplitState, "ready">, UiTextKey> = {
  load_failed: "formats.split.loadFailed",
  no_reports: "formats.split.noReports",
  labels_unavailable: "formats.split.labelsUnavailable",
  not_labelled_yet: "formats.split.notLabelledYet",
};
