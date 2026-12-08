import type { EpisodeEntry, EpisodeStage } from "@/lib/review-items";
import { episodeRowsOf, type EpisodeOverview } from "./model";

// BL-297 (ADR 0082 §2-§3, EPISODE_PAGE_PLAN.md §5): the episode view's service. One port per review module; each is called on its own
// and a failure only marks that module's stages unavailable (AGENTS.md §M: the page keeps working when one review module fails).
// Read-only: it decides nothing and writes nothing.

export type EpisodeSource = {
  /** For the log only (e.g. "script-reviews"). */
  name: string;
  /** The stages this module reports; an entry of another stage is ignored. */
  stages: readonly EpisodeStage[];
  /** The module's entries for the channel (only items naming an episode). */
  entries(channelId: string): Promise<EpisodeEntry[]>;
  /** D4: whether an entry of this module makes the channel a series (the cheap store-backed modules; not the package scan). */
  signalsSeries: boolean;
};

export type EpisodeOverviewPorts = {
  sources: readonly EpisodeSource[];
  logger?: { error(payload: { event: string; context?: Record<string, unknown> }): void };
};

export function createEpisodeOverviewService(ports: EpisodeOverviewPorts) {
  async function read(channelId: string, sources: readonly EpisodeSource[]) {
    const settled = await Promise.allSettled(sources.map((source) => source.entries(channelId)));
    const entries: EpisodeEntry[] = [];
    const unavailable = new Set<EpisodeStage>();
    settled.forEach((result, index) => {
      const source = sources[index];
      if (result.status === "fulfilled") {
        entries.push(...result.value.filter((entry) => source.stages.includes(entry.stage)));
      } else {
        for (const stage of source.stages) unavailable.add(stage);
        ports.logger?.error({ event: "episode_overview.module_unavailable", context: { channelId, module: source.name, error: result.reason instanceof Error ? result.reason.message : String(result.reason) } });
      }
    });
    return { entries, unavailable };
  }

  /** The page: one row per episode with its 7 stages; a module that failed shows its stages as unavailable in every row. */
  async function overview(channelId: string): Promise<EpisodeOverview> {
    const { entries, unavailable } = await read(channelId, ports.sources);
    return { channelId, episodes: episodeRowsOf(entries, unavailable), unavailable: [...unavailable] };
  }

  /**
   * D4: the channel is a series once a store-backed review of it names an episode. A failing module never makes it one; `complete`
   * is false when one could not be read, so the screen keeps what it knew instead of hiding the tab of a series for a moment.
   */
  async function isSeries(channelId: string): Promise<{ series: boolean; complete: boolean }> {
    const { entries, unavailable } = await read(channelId, ports.sources.filter((source) => source.signalsSeries));
    return { series: entries.length > 0, complete: unavailable.size === 0 };
  }

  return { overview, isSeries };
}

export type EpisodeOverviewService = ReturnType<typeof createEpisodeOverviewService>;
