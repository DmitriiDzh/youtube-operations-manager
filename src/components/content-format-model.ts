import type { UiTextKey } from "@/lib/ui-text";

/**
 * BL-282 (PRD-REQ-0212; owner: combined totals only in an explicit «Все форматы» view, never by default) -- the Analytics page's
 * format view and the empty states of a per-format split. Pure, so the rules are tested without rendering.
 */
export type FormatView = "byFormat" | "allFormats";

/** Both the Overview and the Content tab open per format; the combined totals are only behind «All formats». */
export const DEFAULT_FORMAT_VIEW: FormatView = "byFormat";

export type ContentTabCard = "reachByFormat" | "trafficByFormat" | "reachAllFormats" | "trafficAllFormats" | "topVideos";

/** The Content tab's cards for a view: the combined Reach and traffic cards only in «All formats». */
export function contentTabCards(view: FormatView): ContentTabCard[] {
  return view === "byFormat" ? ["reachByFormat", "trafficByFormat", "topVideos"] : ["reachAllFormats", "trafficAllFormats", "topVideos"];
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
