import path from "node:path";
import { earliestDecidingRecord, latestPerSubject, type EpisodeEntry } from "@/lib/review-items";
import { VOICE_CASTING_OWNER_KINDS, type VoiceCastingsSnapshot } from "@/lib/sync-gateway";
import { VOICE_CASTING_AUDIO_TYPES, type VoiceCastingDecision, type VoiceCastingRecord, type VoiceCastingStatus, type VoiceCastingView } from "./contracts";

// BL-296 (ADR 0081): pure rules. The status is derived from the decisions, never stored (ADR 0061 §5): the earliest owner decision
// (picked, returned) counts, a Producer withdrawal only without one -- the shared `review-items` deciding rule.

export function decidingCastingRecord(castingId: string, decisions: readonly VoiceCastingDecision[]): VoiceCastingDecision | null {
  return earliestDecidingRecord(
    decisions.filter((d) => d.castingId === castingId),
    VOICE_CASTING_OWNER_KINDS
  );
}

/** A, B, C, D by position. */
export function variantLetter(index: number): string {
  return String.fromCharCode(65 + index);
}

/** The character a casting is for, compared trimmed and case-insensitive (one pending casting per character). */
export function characterKey(character: string): string {
  return character.trim().toLocaleLowerCase("en");
}

/** The casting's round: 1 + the castings of the same character in this channel submitted before it. */
export function roundOf(casting: VoiceCastingRecord, all: readonly VoiceCastingRecord[]): number {
  const key = characterKey(casting.character);
  const earlier = all.filter(
    (c) => c.castingId !== casting.castingId && c.channelId === casting.channelId && characterKey(c.character) === key && (c.submittedAt < casting.submittedAt || (c.submittedAt === casting.submittedAt && c.castingId < casting.castingId))
  );
  return earlier.length + 1;
}

export function castingViewOf(casting: VoiceCastingRecord, decisions: readonly VoiceCastingDecision[], all: readonly VoiceCastingRecord[]): VoiceCastingView {
  const record = decidingCastingRecord(casting.castingId, decisions);
  const status: VoiceCastingStatus = record ? record.kind : "pending";
  return {
    castingId: casting.castingId,
    channelId: casting.channelId,
    character: casting.character,
    round: roundOf(casting, all),
    testText: casting.testText,
    note: casting.note,
    variants: casting.variants.map((variant, index) => ({ ...variant, letter: variantLetter(index) })),
    requestId: casting.requestId,
    submittedAt: casting.submittedAt,
    device: casting.device,
    status,
    pickedVariantId: record?.kind === "picked" ? record.variantId : null,
    comment: record?.by === "owner" ? record.comment : null,
    decidedAt: record?.at ?? null,
    decidedOn: record?.device ?? null,
    decisionId: record?.id ?? null,
    episodeId: typeof casting.episodeId === "string" ? casting.episodeId : null,
  };
}

/**
 * BL-297 (ADR 0082 §3, EPISODE_PAGE_PLAN.md D5): the episode view's entries -- per episode and character the latest casting naming
 * that episode and not withdrawn, with its status (`picked` counts as approved). Pure: the store's snapshot only.
 */
export function castingEpisodeEntriesOf(snapshot: VoiceCastingsSnapshot, channelId: string): EpisodeEntry[] {
  const decisions = Object.values(snapshot.decisions);
  const candidates = Object.values(snapshot.castings)
    .filter((casting) => casting.channelId === channelId && typeof casting.episodeId === "string")
    .map((casting) => {
      const record = decidingCastingRecord(casting.castingId, decisions);
      return { casting, kind: record?.kind ?? "pending", subject: `${casting.episodeId!.toUpperCase()}|${characterKey(casting.character)}`, at: casting.submittedAt, key: casting.castingId, withdrawn: record?.kind === "withdrawn" };
    });
  return latestPerSubject(candidates).map(({ casting, kind, subject }) => ({
    episodeId: casting.episodeId!,
    stage: "casting",
    subject,
    status: kind === "picked" ? "approved" : kind === "returned" ? "returned" : "pending",
  }));
}

/** Pending first, oldest first (the queue); then the rest, newest first. */
export function sortCastingViews<T extends Pick<VoiceCastingView, "status" | "submittedAt" | "castingId">>(views: readonly T[]): T[] {
  const pending = views.filter((v) => v.status === "pending").sort((a, b) => a.submittedAt.localeCompare(b.submittedAt) || a.castingId.localeCompare(b.castingId));
  const rest = views.filter((v) => v.status !== "pending").sort((a, b) => b.submittedAt.localeCompare(a.submittedAt) || a.castingId.localeCompare(b.castingId));
  return [...pending, ...rest];
}

/** The audio type the browser is told for this file, by its extension; null for anything that is not a variant kind. */
export function audioTypeOf(filePath: string): string | null {
  return VOICE_CASTING_AUDIO_TYPES[path.extname(filePath).toLowerCase()] ?? null;
}
