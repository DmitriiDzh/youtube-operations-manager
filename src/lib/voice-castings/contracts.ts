import { DomainError, isDomainError } from "@/lib/shared-domain";
import type { VoiceCastingDecision, VoiceCastingRecord, VoiceCastingVariant, VoiceCastingsSnapshot } from "@/lib/sync-gateway";

export { DomainError, isDomainError };
export type { VoiceCastingDecision, VoiceCastingRecord, VoiceCastingVariant };

// BL-296 (ADR 0081, docs/roadmap/plans/VOICE_CASTING_REVIEW_PLAN.md; owner TG 5443/5444, stage 5 of the animated-series approvals):
// voice casting. The Producer submits a character's 2-4 candidate voices -- audio files already in the channel's folder, reading the
// same test lines; only the owner picks exactly one (an optional comment) or returns them all (a comment required), in the Web UI
// (Медиа → «Кастинг»). A feature module of its own (AGENTS.md §M): no other feature module, no Google client, no network -- the
// files, the probe, the channel check and the store are ports. The image-reviews pattern (ADR 0076); the deciding rule, the file
// rule and the text rule are shared through `src/lib/review-items/`.

export const VOICE_CASTING_LIMITS = Object.freeze({
  character: 80,
  testText: 4000,
  note: 2000,
  label: 80,
  variantText: 4000,
  variantNote: 1000,
  comment: 2000,
  audioPath: 500,
  key: 80,
  /** 2-3 is the usual case; one spare so a fourth candidate is not refused. */
  minVariants: 2,
  maxVariants: 4,
  /** Pending castings per channel at most. */
  pending: 50,
  /** A 10-30 s voice sample is well under a few MB even as WAV; anything this large is not one. */
  maxBytes: 50 * 1024 * 1024,
  /** The duration bound only catches a wrong file (10-30 s is typical). */
  minSeconds: 1,
  maxSeconds: 300,
  listDefault: 50,
  listMax: 200,
});

/** The audio kinds a variant may be, by extension, with the type the browser is told (each plays in Safari and Chrome). */
export const VOICE_CASTING_AUDIO_TYPES: Readonly<Record<string, string>> = Object.freeze({
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
});

export type VoiceCastingStatus = "pending" | "picked" | "returned" | "withdrawn";

/** A variant as the Producer reads it (and the owner, with `file`); never an absolute path. */
export type VoiceCastingVariantView = VoiceCastingVariant & {
  /** A, B, C, D by position. */
  letter: string;
};

/** A casting as the Producer reads it. */
export type VoiceCastingView = {
  castingId: string;
  channelId: string;
  character: string;
  /** 1 + the number of earlier castings of the same character in this channel (the owner sees `v<n>`). */
  round: number;
  testText: string | null;
  note: string | null;
  variants: VoiceCastingVariantView[];
  requestId: string | null;
  submittedAt: string;
  device: string | null;
  status: VoiceCastingStatus;
  /** The picked variant on `picked`; null otherwise. */
  pickedVariantId: string | null;
  /** The owner's words: always on `returned`, when he wrote one on `picked`; null otherwise. */
  comment: string | null;
  decidedAt: string | null;
  decidedOn: string | null;
  decisionId: string | null;
  /** BL-297 (ADR 0082): the episode the Producer named at submit, else null. */
  episodeId: string | null;
};

/** This computer's copy of a variant: the submitted file, missing here, or a different file now. */
export type VoiceFileState = "ok" | "missing" | "changed";

/**
 * The owner's list entry. `file` is checked (resolved and hashed) only for a pending casting's variants -- the only ones he can pick;
 * an answered or withdrawn casting's variants are `null` (the list never re-hashes the channel's history).
 */
export type OwnerVoiceCastingView = Omit<VoiceCastingView, "variants"> & { variants: Array<VoiceCastingVariantView & { file: VoiceFileState | null }> };

/** A file the ports resolved inside the channel workspace (absolute: never sent to the browser or an agent). */
export type ResolvedVoiceFile = { path: string; bytes: number };

/** What ffprobe read of an audio file; null when it could not read it. */
export type AudioProbe = { hasAudio: boolean; durationSeconds: number | null };

export type VoiceCastingsPorts = {
  store: {
    read(channelId: string): Promise<VoiceCastingsSnapshot>;
    addCasting(channelId: string, casting: VoiceCastingRecord): Promise<void>;
    addDecision(channelId: string, decision: VoiceCastingDecision): Promise<void>;
  };
  /** Whether the channel is connected on this computer, or an active draft of it (BL-287). */
  isChannelConnected(channelId: string): Promise<boolean>;
  /** This computer's workspace folder of the channel, or null when none is set. */
  workspace(channelId: string): Promise<string | null>;
  /** The shared workspace rule (`review-items.resolveReviewFile`): a regular file strictly inside the workspace's real path. */
  resolveFile(workspace: string, relativePath: string): Promise<({ ok: true } & ResolvedVoiceFile) | { ok: false; reason: string }>;
  /**
   * The file's audio by ffprobe: null when ffprobe could not read it; throws `voice_casting_probe_unavailable` when this computer has
   * no ffprobe (fail closed: the owner never gets an unchecked file).
   */
  probeAudio(absolutePath: string): Promise<AudioProbe | null>;
  /** The file's SHA-256 (hex). */
  hashFile(absolutePath: string): Promise<string>;
  /** Throws while the app is paused for a device handoff or recovery (the device mutation gate). */
  assertDeviceAvailable(): Promise<void>;
  deviceLabel(): Promise<string | null>;
  now(): Date;
  randomId(): string;
  withLock<T>(fn: () => Promise<T>): Promise<T>;
  /** An owner decision, recorded on the computer it was made on. */
  audit(entry: { channelId: string; castingId: string; detail: Record<string, unknown> }): Promise<void>;
  /** ADR 0066: "the owner just decided" -- the review-notify writer runs in a moment. Optional, never awaited. */
  notifyOwnerDecision?(): void;
  /** A failure after the decision is stored (audit, nudge): logged, never reported as a failed decision (BL-295 review fix 2). */
  logError?(event: string, context: Record<string, unknown>, error: unknown): void;
};
