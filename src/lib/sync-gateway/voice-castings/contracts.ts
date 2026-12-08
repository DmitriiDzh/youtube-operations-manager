import { DomainError, isDomainError } from "@/lib/shared-domain";

export { DomainError, isDomainError };

// BL-296 (ADR 0081, VOICE_CASTING_REVIEW_PLAN.md §2): a channel's voice castings for review, the same on every computer -- the
// image-reviews family's shape (ADR 0076 §1). One Automerge document per channel; castings and decisions are two flat maps that exist
// from the genesis, so two computers that each add a casting or a decision merge instead of one replacing the other: a casting is
// assigned whole once under its id and never edited, a decision under a fresh id. The status is derived by the voice-castings
// module; this family stores.

/** One candidate voice of a casting: an audio file already in the channel folder, named relative to the workspace root. */
export type VoiceCastingVariant = {
  /** `v1`, `v2`… in the order the Producer gave them (shown A, B, C, D). */
  variantId: string;
  /** Relative to the channel workspace root, `/` between folders (never an absolute path). */
  audioPath: string;
  /** The Producer's label ("Nova"), or null. */
  label: string | null;
  /** This variant's own text when it differs from the casting's test text, or null. */
  text: string | null;
  note: string | null;
  sizeBytes: number;
  sha256: string;
  durationSeconds: number;
};

/** One submitted casting: a character and its 2-4 candidate voices. */
export type VoiceCastingRecord = {
  castingId: string;
  channelId: string;
  /** The character the voice is cast for, e.g. "PLAYER-A". */
  character: string;
  /** The lines every variant reads, or null. */
  testText: string | null;
  note: string | null;
  variants: VoiceCastingVariant[];
  /** The Producer's idempotency key, or null. */
  requestId: string | null;
  submittedAt: string;
  /** The Producer token that submitted it. */
  submittedBy: string;
  /** The computer it was submitted on (host name), or null. */
  device: string | null;
  /** BL-297 (ADR 0082 §1): the episode the casting belongs to. Optional and additive (an older build ignores it). */
  episodeId?: string;
};

/** The owner picks one variant or returns the casting; the Producer withdraws. */
export type VoiceCastingDecisionKind = "picked" | "returned" | "withdrawn";

/** A decision on one casting; never edited. */
export type VoiceCastingDecision = {
  id: string;
  castingId: string;
  kind: VoiceCastingDecisionKind;
  by: "owner" | "producer";
  /** The picked variant on `picked`; null otherwise. */
  variantId: string | null;
  /** The owner's words: required on `returned`, optional on `picked`, null on a withdrawal. */
  comment: string | null;
  device: string | null;
  at: string;
};

export type VoiceCastingsDocument = {
  format: "ytm-voice-castings";
  version: 1;
  channelId: string;
  /** By casting id. */
  castings: Record<string, VoiceCastingRecord>;
  /** By decision id. */
  decisions: Record<string, VoiceCastingDecision>;
};

/** The whole document as plain data (empty maps for a channel without a document yet). */
export type VoiceCastingsSnapshot = Pick<VoiceCastingsDocument, "castings" | "decisions">;

export type MergeResult = { newConflicts: [] };

/** The owner's decision kinds (the earliest of these decides a casting); a Producer withdrawal counts only without one. */
export const VOICE_CASTING_OWNER_KINDS: readonly VoiceCastingDecisionKind[] = Object.freeze(["picked", "returned"]);
