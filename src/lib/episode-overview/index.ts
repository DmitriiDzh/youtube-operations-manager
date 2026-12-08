// BL-297 (ADR 0082, EPISODE_PAGE_PLAN.md): the episode view of an animated series -- read-only aggregation of the review modules'
// episode entries. A feature module of its own (AGENTS.md §M): it imports no review module; the composition
// (`src/composition/episode-overview.ts`) wires each module's episode reader in as a port.
export { createEpisodeOverviewService, type EpisodeOverviewPorts, type EpisodeOverviewService, type EpisodeSource } from "./service";
export { episodeRowsOf, stageStatusOf, type EpisodeOverview, type EpisodeRow, type EpisodeStageStatus, type EpisodeStageView } from "./model";
