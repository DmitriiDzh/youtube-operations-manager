import type { UiTextKey } from "@/lib/ui-text";
import type { MediaTab } from "./section-tabs";

// BL-297 (ADR 0082, EPISODE_PAGE_PLAN.md §4): the pure part of Медиа → «Эпизоды» -- which review tab each stage opens, the episode
// filter the target review applies, and what a chip shows. The rows and statuses come from the server (the episode-overview module).

export type EpisodeStage = "script" | "storyboard" | "animatic" | "design" | "casting" | "animation_test" | "package";
export type EpisodeStageStatus = "none" | "pending" | "approved" | "returned" | "unavailable";
export type EpisodeStageDto = { stage: EpisodeStage; status: EpisodeStageStatus; total: number; approved: number; pending: number; returned: number };
export type EpisodeRowDto = { episodeId: string; stages: EpisodeStageDto[] };
export type EpisodeOverviewDto = { channelId: string; episodes: EpisodeRowDto[]; unavailable: EpisodeStage[] };

/** The owner's order (TG 5443/5444) and the number shown on each chip. */
export const EPISODE_STAGE_ORDER: readonly EpisodeStage[] = ["script", "storyboard", "animatic", "design", "casting", "animation_test", "package"];

/** Which existing review each stage opens (the plan's table). */
export const EPISODE_STAGE_TABS: Readonly<Record<EpisodeStage, MediaTab>> = {
  script: "script",
  storyboard: "stills",
  animatic: "clips",
  design: "stills",
  casting: "casting",
  animation_test: "clips",
  package: "packages",
};

/** D6: stages 2 and 3 are one approval for the Producer -- one joined pair on the row. */
export const EPISODE_PAIRED_STAGES: readonly EpisodeStage[] = ["storyboard", "animatic"];

/** The filter a stage chip hands to its review: the episode (compared in any case) and, for stills and clips, the stage. */
export type EpisodeFilter = { episodeId: string; stage: EpisodeStage };

/** Only the items of the filter's episode (and, where items carry a stage, of its stage); every item without a filter. */
export function filterByEpisode<T extends { episodeId?: string | null; episodeStage?: string | null }>(items: readonly T[], filter: EpisodeFilter | null | undefined): T[] {
  if (!filter) return [...items];
  const key = filter.episodeId.toUpperCase();
  return items.filter((item) => typeof item.episodeId === "string" && item.episodeId.toUpperCase() === key && (item.episodeStage === undefined || item.episodeStage === filter.stage));
}

export const stageLabelKey = (stage: EpisodeStage): UiTextKey => `episodes.stage.${stage}` as UiTextKey;
export const statusLabelKey = (status: EpisodeStageStatus): UiTextKey => `episodes.status.${status}` as UiTextKey;
export const stageNumberOf = (stage: EpisodeStage): number => EPISODE_STAGE_ORDER.indexOf(stage) + 1;

/** The chip's colour and mark by status (the text says it too: never colour alone). */
export function chipStyleOf(status: EpisodeStageStatus): { className: string; mark: string } {
  switch (status) {
    case "approved":
      return { className: "border-emerald-700/70 bg-emerald-950/40 text-emerald-200", mark: "✓" };
    case "pending":
      return { className: "border-amber-600/70 bg-amber-950/40 text-amber-200", mark: "●" };
    case "returned":
      return { className: "border-red-700/70 bg-red-950/40 text-red-200", mark: "↩" };
    case "unavailable":
      return { className: "border-zinc-700 bg-zinc-900 text-zinc-500 border-dashed", mark: "?" };
    default:
      return { className: "border-zinc-800 bg-zinc-950 text-zinc-500", mark: "–" };
  }
}
