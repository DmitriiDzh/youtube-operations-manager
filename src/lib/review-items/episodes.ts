import { z } from "zod";

// BL-297 (ADR 0082, docs/roadmap/plans/EPISODE_PAGE_PLAN.md §1, §3): what the review queues share for the episode view -- the one
// episode id rule (the script reviews' pattern, BL-295), the group key (`EP-01` and `ep-01` are one episode) and the shape of an
// episode reader's entry. A shared module (AGENTS.md §M): it knows no feature module; each queue reports its own entries.

/** An episode id: `EP-01`, `S01E02`, `pilot` (the script reviews' rule, ≤ 40 characters). */
export const EPISODE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
export const episodeIdSchema = z.string().regex(EPISODE_ID_PATTERN);

/** The episode a row groups by: the id upper-cased (D1). */
export function episodeKeyOf(episodeId: string): string {
  return episodeId.toUpperCase();
}

/** The seven approval stages of an animated series, in the owner's order (TG 5443/5444). */
export const EPISODE_STAGES = ["script", "storyboard", "animatic", "design", "casting", "animation_test", "package"] as const;
export type EpisodeStage = (typeof EPISODE_STAGES)[number];

/** Which of its two stages an image serves (D2): storyboard pages (2) or characters, sets and props (4). */
export const IMAGE_EPISODE_STAGES = ["storyboard", "design"] as const;
export type ImageEpisodeStage = (typeof IMAGE_EPISODE_STAGES)[number];
/** Which of its two stages a clip serves (D2): the animatic (3) or an animation test (6). */
export const CLIP_EPISODE_STAGES = ["animatic", "animation_test"] as const;
export type ClipEpisodeStage = (typeof CLIP_EPISODE_STAGES)[number];

/** A subject's status at its latest non-withdrawn version, by its module's own rule (D5). */
export type EpisodeEntryStatus = "pending" | "approved" | "returned";

/**
 * One entry of an episode reader: a subject (a scene, a character, a package) at its latest non-withdrawn version. A module reports
 * only items that name an episode; withdrawn ones are left out (the earlier version, if any, then counts).
 */
export type EpisodeEntry = { episodeId: string; stage: EpisodeStage; subject: string; status: EpisodeEntryStatus };

/**
 * D2: an image's or a clip's episode fields are both present or both absent. Returns the message of the problem, or null. Used by the
 * submit schemas' refinements.
 */
export function episodePairProblem(value: { episodeId?: string; episodeStage?: string }): string | null {
  const hasId = value.episodeId !== undefined;
  const hasStage = value.episodeStage !== undefined;
  if (hasId && !hasStage) return "episodeId needs episodeStage (which of the two stages this item serves)";
  if (hasStage && !hasId) return "episodeStage needs episodeId";
  return null;
}

/**
 * The latest record of each subject, withdrawn ones left out (D5): `records` carry their subject, their time and whether they are
 * withdrawn; the newest non-withdrawn (by time, then by key) wins.
 */
export function latestPerSubject<T extends { subject: string; at: string; key: string; withdrawn: boolean }>(records: readonly T[]): T[] {
  const best = new Map<string, T>();
  for (const record of records) {
    if (record.withdrawn) continue;
    const known = best.get(record.subject);
    if (!known || record.at > known.at || (record.at === known.at && record.key > known.key)) best.set(record.subject, record);
  }
  return [...best.values()];
}
