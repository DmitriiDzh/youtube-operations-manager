"use client";

import { useCallback, useEffect, useState } from "react";
import { SkeletonLines } from "./busy-feedback";
import {
  chipStyleOf,
  EPISODE_PAIRED_STAGES,
  stageLabelKey,
  stageNumberOf,
  statusLabelKey,
  type EpisodeFilter,
  type EpisodeOverviewDto,
  type EpisodeRowDto,
  type EpisodeStageDto,
} from "./episodes-model";
import { useT } from "./ui-text-provider";

// BL-297 (ADR 0082, EPISODE_PAGE_PLAN.md §4): Медиа → «Эпизоды» -- one compact row per episode of an animated series with its 7
// approval stages; a chip opens that stage's review filtered to the episode. Read-only: nothing is decided here.

const FLAG_POLL_MS = 5 * 60_000;
const FLAG_RETRY_MS = 15_000;

/** BL-297 (D4): whether the active channel is a series (a review of it names an episode); null while unknown. Its own cheap read. */
export function useSeriesChannel(channelId: string | null): boolean | null {
  const [series, setSeries] = useState<{ channelId: string; value: boolean } | null>(null);
  useEffect(() => {
    if (!channelId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // A full answer: again in 5 minutes (a first episode-linked item arriving by sync turns the view on without a reload). A failed or
    // incomplete read: again soon (FLAG_RETRY_MS), so `/media/episodes` does not wait minutes behind a loading line.
    const read = async () => {
      let next = FLAG_POLL_MS;
      try {
        const res = await fetch(`/api/channels/${encodeURIComponent(channelId)}/episodes?view=flag`);
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as { series?: unknown; complete?: unknown };
        if (cancelled) return;
        const value = body.series === true;
        if (body.complete === false) next = FLAG_RETRY_MS;
        // A "no" while a review module could not be read keeps what was known (a series' tab never blinks away on a failed read).
        setSeries((current) => (!value && body.complete === false && current?.channelId === channelId ? current : { channelId, value }));
      } catch {
        next = FLAG_RETRY_MS;
      }
      if (!cancelled) timer = setTimeout(() => void read(), next);
    };
    void read();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [channelId]);
  return channelId && series?.channelId === channelId ? series.value : null;
}

function StageChip({ row, stage, onOpen, wide = false }: { row: EpisodeRowDto; stage: EpisodeStageDto; onOpen: (filter: EpisodeFilter) => void; wide?: boolean }) {
  const t = useT();
  const style = chipStyleOf(stage.status);
  const number = stageNumberOf(stage.stage);
  const status = t(statusLabelKey(stage.status));
  const counts = stage.total > 0 ? t("episodes.counts", { approved: stage.approved, total: stage.total }) : null;
  return (
    <button
      type="button"
      onClick={() => onOpen({ episodeId: row.episodeId, stage: stage.stage })}
      title={counts ? `${status} · ${counts}` : status}
      aria-label={`${t("episodes.chipLabel", { episode: row.episodeId, number, stage: t(stageLabelKey(stage.stage)), status })}${counts ? `. ${counts}` : ""}`}
      className={`${wide ? "col-span-2 sm:col-span-1 " : ""}flex min-h-10 min-w-0 flex-col justify-center rounded-md border px-2 py-1 text-left leading-tight hover:brightness-125 focus-visible:outline focus-visible:outline-2 focus-visible:outline-sky-400 ${style.className}`}
    >
      <span className="truncate text-[11px] text-zinc-400">
        {number} · {t(stageLabelKey(stage.stage))}
      </span>
      <span className="truncate text-xs font-semibold">
        <span aria-hidden>{style.mark}</span> {status}
        {stage.total > 1 ? <span className="font-normal text-zinc-400"> · {stage.approved}/{stage.total}</span> : null}
      </span>
    </button>
  );
}

/** One episode: its id, then the 7 chips; stages 2 and 3 joined in one frame (D6). Wraps to two rows on a phone. */
export function EpisodeRow({ row, onOpen }: { row: EpisodeRowDto; onOpen: (filter: EpisodeFilter) => void }) {
  const t = useT();
  // On a phone (2 columns) the script chip takes the first row alone, so the joined pair starts a row of its own.
  const chip = (stage: EpisodeStageDto) => <StageChip key={stage.stage} row={row} stage={stage} onOpen={onOpen} wide={stage.stage === "script"} />;
  const paired = row.stages.filter((s) => EPISODE_PAIRED_STAGES.includes(s.stage));
  const firstPaired = row.stages.findIndex((s) => EPISODE_PAIRED_STAGES.includes(s.stage));
  return (
    <li className="flex flex-col gap-2 rounded-lg border border-zinc-800 bg-zinc-950/60 p-2 lg:flex-row lg:items-center">
      <div className="w-20 shrink-0 font-mono text-sm font-semibold text-zinc-100">{row.episodeId}</div>
      <div className="grid min-w-0 flex-1 grid-cols-2 gap-1.5 sm:grid-cols-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,2.1fr)_repeat(4,minmax(0,1fr))]">
        {row.stages.map((stage, index) => {
          if (EPISODE_PAIRED_STAGES.includes(stage.stage)) {
            if (index !== firstPaired) return null;
            return (
              <div key="pair" className="col-span-2 rounded-md border border-dashed border-zinc-700 p-1 sm:col-span-2 xl:col-span-1" title={t("episodes.pair")}>
                <div className="grid grid-cols-2 gap-1">
                  {paired.map((s) => (
                    <StageChip key={s.stage} row={row} stage={s} onOpen={onOpen} />
                  ))}
                </div>
              </div>
            );
          }
          return chip(stage);
        })}
      </div>
    </li>
  );
}

export function EpisodesPanel({ channelId, visible, onOpen }: { channelId: string | null; visible: boolean; onOpen: (filter: EpisodeFilter) => void }) {
  const t = useT();
  const [overview, setOverview] = useState<EpisodeOverviewDto | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const base = channelId ? `/api/channels/${encodeURIComponent(channelId)}/episodes` : null;

  const load = useCallback(async () => {
    if (!base) return;
    try {
      const res = await fetch(base);
      if (!res.ok) throw new Error(String(res.status));
      setOverview((await res.json()) as EpisodeOverviewDto);
      setLoadError(null);
    } catch {
      setLoadError(t("episodes.loadFailed"));
    }
  }, [base, t]);

  // While visible: now, then every minute (the reviews and the owner's answers on the other computer arrive by sync).
  useEffect(() => {
    if (!visible) return;
    void load();
    const id = setInterval(() => void load(), 60_000);
    return () => clearInterval(id);
  }, [visible, load]);

  if (!channelId) return null;
  const current = overview?.channelId === channelId ? overview : null;
  return (
    <section className="min-w-0 space-y-4 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="text-base font-semibold text-zinc-100">{t("episodes.title")}</h2>
          <p className="max-w-3xl text-sm text-zinc-400">{t("episodes.help")}</p>
        </div>
        <button type="button" onClick={() => void load()} className="rounded-md border border-zinc-700 px-3 py-1 text-sm text-zinc-300 hover:bg-zinc-800">
          {t("episodes.refresh")}
        </button>
      </header>
      {loadError && <p className="text-sm text-red-400">{loadError}</p>}
      {!current && !loadError && <SkeletonLines lines={3} />}
      {current && current.unavailable.length > 0 && <p className="text-sm text-amber-300">{t("episodes.unavailableNote")}</p>}
      {current && current.episodes.length === 0 && <p className="text-sm text-zinc-500">{t("episodes.empty")}</p>}
      {current && current.episodes.length > 0 && (
        <ul className="space-y-2">
          {current.episodes.map((row) => (
            <EpisodeRow key={row.episodeId} row={row} onOpen={onOpen} />
          ))}
        </ul>
      )}
    </section>
  );
}
