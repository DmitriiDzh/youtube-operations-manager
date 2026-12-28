import { DomainError, isDomainError } from "@/lib/shared-domain";

export { DomainError, isDomainError };

// ---------------------------------------------------------------------------
// BL-302 (ADR 0084, docs/roadmap/plans/GD_VOICE_PLAN.md; owner TG 7063/7075): the GameDesign role's paid ElevenLabs voice work in
// BATCHES that run only after the owner approves exactly their stored content and price. A feature module (AGENTS.md §M): it
// imports no other feature module; ElevenLabs (through `elevenlabs-speech`, agent scope) and the role's voices (through
// `voice-registry`, the reserved scope) are injected ports, wired in `src/composition/gamedesign-voice.ts`. Switched off (the
// default) or failing, nothing else is affected: the role's sound effects never pass through here.
// ---------------------------------------------------------------------------

/** The agent role whose batches these are (the `role` column; a batch of another role is "not found"). */
export const GAMEDESIGN_VOICE_ROLE = "gamedesign";
/** ADR 0084 §4: the actor batch jobs run under -- a request-id namespace apart from the role's own sfx actor `gamedesign`. */
export const GAMEDESIGN_VOICE_ACTOR = "gamedesign-voice";

/**
 * The owner's answers to GD_VOICE_PLAN.md §12 are not in yet (2026-12-28): these are the plan's DEFAULTS, one constant each.
 * Q1 (no voice conversion) is structural: no conversion function exists anywhere (`no-clone.test.ts`). Q2 (voice design is its own
 * approved batch) is the `design` batch kind. Q4 (approval from the phone) is the owner routes' gate (stage 4). Q5 (rendering starts
 * on approval) is the runner's rule: an approved batch is picked up by the next tick.
 */
export const GAMEDESIGN_VOICE_DEFAULTS = Object.freeze({
  /** Q7: the voice switch exists and is OFF until the owner turns it on (device-local). */
  enabled: false,
  /** Q6: a batch waits 72 h for the owner's answer ... */
  pendingTtlMs: 72 * 60 * 60_000,
  /** ... and an approved one sends takes for 7 days after the approval. */
  renderWindowMs: 7 * 24 * 60 * 60_000,
  /** Q3: the GD agent picks its voices itself, at most 10 saved voices (each takes an account voice slot). */
  maxRoleVoices: 10,
  maxPendingBatches: 10,
});

/** GD_VOICE_PLAN.md §4 bounds (constants of this module). */
export const GAMEDESIGN_VOICE_LIMITS = Object.freeze({
  maxLines: 300,
  maxTakesPerLine: 3,
  maxTakes: 900,
  maxBatchCredits: 20_000,
  maxLineChars: 500,
  maxDesignVoices: 5,
  /** Voice Design v3: three previews per call; counted once per call (as `elevenlabs-speech` `designVoice` does). */
  designPreviews: 3,
  /**
   * ElevenLabs asks 100-1000 characters of preview text; the voice registry keeps at most 500 (and a description of at least 10
   * characters). A batch takes the intersection so an approved design never fails at render on the registry's bounds.
   */
  previewTextMinChars: 100,
  previewTextMaxChars: 500,
  descriptionMinChars: 10,
  descriptionMaxChars: 1000,
  nameMaxChars: 60,
  noteMaxChars: 500,
  listMax: 50,
});

/** ≤ 2 of the role's takes queued or running, and one active-job slot always left to the Factory Operator and the channels. */
export const GAMEDESIGN_VOICE_RUNNER = Object.freeze({
  maxRoleInFlight: 2,
  slotsLeftToOthers: 1,
  /** A design row still `sending` after this long (or found at a start) is an unknown outcome: never sent again. */
  designCallWindowMs: 15 * 60_000,
});

export const GAMEDESIGN_BATCH_KINDS = ["design", "speech"] as const;
export type GamedesignBatchKind = (typeof GAMEDESIGN_BATCH_KINDS)[number];

export const GAMEDESIGN_BATCH_STATUSES = [
  "pending_approval",
  "approved",
  "rendering",
  "paused",
  "done",
  "done_with_errors",
  "stopped",
  "expired_unsent",
  "failed",
  "rejected",
  "withdrawn",
  "expired",
] as const;
export type GamedesignBatchStatus = (typeof GAMEDESIGN_BATCH_STATUSES)[number];
/** Approved and not finished: the runner works on these. */
export const GAMEDESIGN_RUNNING_STATUSES: readonly GamedesignBatchStatus[] = ["approved", "rendering", "paused"];
/** Finished after an approval: takes already sent may still finish (and count). */
export const GAMEDESIGN_SETTLING_STATUSES: readonly GamedesignBatchStatus[] = ["stopped", "expired_unsent", "failed"];

export type GamedesignTakeStatus = "pending" | "sending" | "created" | "done" | "failed" | "cancelled" | "unknown_outcome";

/**
 * Why an approved batch waits (it resumes by itself once the reason is gone, within the render window). `per_job`: the owner lowered
 * the per-job limit under a take after the approval -- nothing over it is sent; it waits like the others (plan §4: "a take refused
 * by a cap pauses the batch"; the plan named no render-time per-job case).
 */
export type GamedesignPausedReason = "per_job" | "per_day" | "per_month" | "active_jobs" | "elevenlabs_disabled" | "elevenlabs_key_missing";
export type GamedesignFailedReason = "gamedesign_batch_changed" | "gamedesign_quote_mismatch";

export type GamedesignVoiceSettingsValue = { stability?: number; similarityBoost?: number; style?: number; speed?: number; useSpeakerBoost?: boolean };

/** The canonical, immutable content of a speech batch (its SHA-256 is what the owner approves). */
export type GamedesignSpeechContent = {
  schema: "gd-voice-batch/1";
  kind: "speech";
  model: string;
  outputFormat: string;
  voiceSettings: GamedesignVoiceSettingsValue | null;
  seed: number | null;
  takes: number;
  lines: Array<{ lineId: string; voiceId: string; providerVoiceId: string; text: string; characters: number }>;
};

/** The canonical content of a design batch: one voice per row (`designId` d1…d5). */
export type GamedesignDesignContent = {
  schema: "gd-voice-design/1";
  kind: "design";
  model: string;
  previews: number;
  voices: Array<{ designId: string; name: string; description: string; previewText: string; characters: number }>;
};

export type GamedesignBatchContent = GamedesignSpeechContent | GamedesignDesignContent;

export type GamedesignQuoteLimits = { maxCreditsPerJob: number; maxCreditsPerDay: number; maxCreditsPerMonth: number };

export type GamedesignQuote = {
  kind: GamedesignBatchKind;
  lines: number;
  takes: number;
  voices: number;
  characters: number;
  credits: number;
  creditsBasis: string;
  perVoice: Array<{ voiceId: string | null; name: string; lines: number; characters: number }>;
  model: string;
  outputFormat: string | null;
  fits: { perJob: boolean; today: boolean; thisMonth: boolean };
  usedToday: number;
  usedThisMonth: number;
  limits: GamedesignQuoteLimits;
};

export const GAMEDESIGN_CREDITS_BASIS = "1 credit per character (upper bound)";

/** What the role (and the owner) sees of a batch: never USD, a path, an ElevenLabs voice id, the actor or another computer. */
export type GamedesignBatchView = {
  batchId: string;
  kind: GamedesignBatchKind;
  status: GamedesignBatchStatus;
  note: string | null;
  quote: GamedesignQuote;
  contentHash: string;
  createdAt: string;
  expiresAt: string;
  decision: { status: "approved" | "rejected"; comment: string | null; at: string } | null;
  progress: { takes: number; done: number; failed: number; cancelled: number; pending: number; chargedCredits: number };
  pausedReason: GamedesignPausedReason | null;
  failedReason: GamedesignFailedReason | null;
};

export type GamedesignTakeView = { lineId: string; take: number; status: GamedesignTakeStatus; jobId: string | null; voiceId: string | null; credits: number; chargedCredits: number | null; errorCode: string | null };

/** A role voice as the registry keeps it (the composition maps the registry's view; `providerVoiceId` never leaves this module). */
export type GamedesignRoleVoice = {
  voiceId: string;
  name: string;
  description: string;
  status: "draft" | "approved" | "archived";
  providerVoiceId: string | null;
  model: string | null;
  previews: Array<{ previewId: string; file: string; mimeType: string; bytes: number; sha256: string; durationSeconds: number | null }>;
  approvedPreviewId: string | null;
  createdAt: string;
};

/** The ElevenLabs side as this module needs it (the `elevenlabs-speech` module in agent scope, wired by the composition). */
export type GamedesignSpeechPort = {
  catalog(): { models: string[]; defaultModel: string; designModel: string; outputFormats: string[]; defaultPreviewText: string };
  /** Switch, key presence and the owner's caps with the use they are checked against (every computer on the key). */
  limits(): Promise<{
    elevenlabsEnabled: boolean;
    keyConfigured: boolean;
    maxCreditsPerJob: number;
    maxCreditsPerDay: number;
    maxActiveJobs: number;
    todayCredits: number;
    monthLimitCredits: number;
    monthUsedCredits: number;
    monthResetAt: string | null;
    activeJobs: number;
  }>;
  /** One take (idempotent by `requestId`); refuses unless the voice still resolves to `providerVoiceId`. */
  createTake(input: { requestId: string; voiceId: string; providerVoiceId: string; text: string; model: string; outputFormat: string; voiceSettings: GamedesignVoiceSettingsValue | null; seed: number | null }): Promise<{ jobId: string; replayed: boolean }>;
  getTake(jobId: string): Promise<{ status: "queued" | "submitting" | "running" | "done" | "failed"; chargedCredits: number | null; notCharged: boolean; errorCode: string | null }>;
  /** Cancels the role's own take not yet sent; false when too late (it then finishes and counts). */
  cancelTake(jobId: string): Promise<boolean>;
};

/** The role's voices (the `voice-registry` in the reserved scope). `design` is PAID (inline); `pick` saves one preview (free). */
export type GamedesignVoicesPort = {
  list(): Promise<GamedesignRoleVoice[]>;
  design(input: { name: string; description: string; previewText: string }): Promise<{ voiceId: string; jobId: string | null }>;
  pick(input: { voiceId: string; previewId: string }): Promise<GamedesignRoleVoice>;
};

export function batchNotFound(batchId: string): DomainError {
  return new DomainError({ code: "gamedesign_batch_not_found", message: `No voice batch ${batchId} of this role.`, details: { batchId } });
}

export function voiceDisabled(): DomainError {
  return new DomainError({ code: "gamedesign_voice_disabled", message: "GameDesign voice work is turned off on this computer (the owner's «Озвучка GameDesign» switch)." });
}
