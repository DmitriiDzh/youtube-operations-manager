"use client";

import { stageLabelKey, type EpisodeFilter } from "./episodes-model";
import { useT } from "./ui-text-provider";

// BL-297 (ADR 0082, EPISODE_PAGE_PLAN.md D8): the bar a review tab shows while the episode view filters it. Its own file (AGENTS.md
// §M): the five review panels import only this and the pure `episodes-model`, never the episode view itself.

/** The bar a review shows while it is filtered to one episode (and stage), with «Показать все». */
export function EpisodeFilterBar({ filter, onClear, empty = false }: { filter: EpisodeFilter | null | undefined; onClear?: () => void; empty?: boolean }) {
  const t = useT();
  if (!filter) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-sky-800/60 bg-sky-950/30 px-3 py-2 text-sm text-sky-100" role="status">
      <span className="font-medium">{t("episodes.filter.label", { episode: filter.episodeId, stage: t(stageLabelKey(filter.stage)) })}</span>
      {empty ? <span className="text-sky-200/80">{t("episodes.filter.empty")}</span> : null}
      {onClear ? (
        <button type="button" onClick={onClear} className="ml-auto min-h-8 rounded-md border border-sky-700 px-3 text-sky-100 hover:bg-sky-900/60">
          {t("episodes.filter.clear")}
        </button>
      ) : null}
    </div>
  );
}
