import { EPISODE_STAGES, episodeKeyOf, type EpisodeEntry, type EpisodeStage } from "@/lib/review-items";

// BL-297 (ADR 0082, EPISODE_PAGE_PLAN.md §3): the episode view's pure rules -- rows from the review modules' entries and the status of
// each stage. No review module is imported: each one reports its own entries (subject at its latest non-withdrawn version, with its
// own status), the rule here only combines them.

/** What a stage chip shows: nothing yet, waits, approved, returned, or its module could not be read. */
export type EpisodeStageStatus = "none" | "pending" | "approved" | "returned" | "unavailable";

export type EpisodeStageView = {
  stage: EpisodeStage;
  status: EpisodeStageStatus;
  /** Subjects counted (0 when none or unavailable) and of them approved / pending / returned. */
  total: number;
  approved: number;
  pending: number;
  returned: number;
};

export type EpisodeRow = {
  /** The episode as shown: the id upper-cased (the group key, D1). */
  episodeId: string;
  stages: EpisodeStageView[];
};

export type EpisodeOverview = { channelId: string; episodes: EpisodeRow[]; unavailable: EpisodeStage[] };

/**
 * D5: none -> `none`; any returned -> `returned` (the Producer has something to fix, even if another item waits); else any pending ->
 * `pending`; else `approved`.
 */
export function stageStatusOf(entries: readonly Pick<EpisodeEntry, "status">[]): Exclude<EpisodeStageStatus, "unavailable"> {
  if (entries.length === 0) return "none";
  if (entries.some((e) => e.status === "returned")) return "returned";
  if (entries.some((e) => e.status === "pending")) return "pending";
  return "approved";
}

const naturalOrder = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/** Rows: one per distinct episode (upper-cased) across every stage, in natural order (EP-2 before EP-10); 7 stages each, in order. */
export function episodeRowsOf(entries: readonly EpisodeEntry[], unavailable: ReadonlySet<EpisodeStage>): EpisodeRow[] {
  const byEpisode = new Map<string, EpisodeEntry[]>();
  for (const entry of entries) {
    const key = episodeKeyOf(entry.episodeId);
    const list = byEpisode.get(key) ?? [];
    list.push(entry);
    byEpisode.set(key, list);
  }
  return [...byEpisode.keys()].sort(naturalOrder.compare).map((episodeId) => {
    const own = byEpisode.get(episodeId) ?? [];
    return {
      episodeId,
      stages: EPISODE_STAGES.map((stage) => {
        if (unavailable.has(stage)) return { stage, status: "unavailable" as const, total: 0, approved: 0, pending: 0, returned: 0 };
        const inStage = own.filter((e) => e.stage === stage);
        return {
          stage,
          status: stageStatusOf(inStage),
          total: inStage.length,
          approved: inStage.filter((e) => e.status === "approved").length,
          pending: inStage.filter((e) => e.status === "pending").length,
          returned: inStage.filter((e) => e.status === "returned").length,
        };
      }),
    };
  });
}
