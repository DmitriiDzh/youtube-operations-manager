"use client";

import type { ContentFormatBucket, ContentFormatFilter } from "@/lib/content-format";
import type { UiTextKey } from "@/lib/ui-text";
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

export function FormatFilterSelect({
  value,
  onChange,
}: {
  value: ContentFormatFilter | "all";
  onChange: (value: ContentFormatFilter | "all") => void;
}) {
  const { t } = useUiText();
  return (
    <label className="flex items-center gap-2 text-xs text-zinc-500">
      {t("formats.filter.label")}
      <select
        value={value}
        onChange={(event) => onChange(event.target.value as ContentFormatFilter | "all")}
        className="rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-zinc-200"
      >
        <option value="all">{t("formats.filter.all")}</option>
        {(["shorts", "live", "regular", "unknown"] as const).map((bucket) => (
          <option key={bucket} value={bucket}>
            {t(FORMAT_NAME_KEYS[bucket])}
          </option>
        ))}
      </select>
    </label>
  );
}
