import { DomainError, isDomainError } from "@/lib/shared-domain";

export { DomainError, isDomainError };

// ---------------------------------------------------------------------------
// BL-236 (FO-REQ-0050, ADR 0057, docs/roadmap/plans/SUMIRE_VOICE_PLAN.md stage S4): speech through ElevenLabs -- one take of text
// in an APPROVED designed voice of the channel, run by the Factory Operator (or a channel's worker) within the owner's limits. A
// feature module shaped like `gemini-media` (AGENTS.md §M): it reaches ElevenLabs only through the media gateway's
// `elevenlabs-api.ts`, knows voices only through an injected resolver, and imports no other feature module. Switched off (the
// default) it generates and charges nothing: no take or design is sent. Review item 10: the only calls it still makes then are the
// owner's own free ones -- checking a key when it is saved or tested, reading the account's characters on the Settings card on
// request, and saving an approved voice -- each only with a stored key and the media gateway on. BL-250: the automatic reads of the
// account (at start, before a take, after the reset date) happen only with the switch ON.
//
// Owner decisions (Telegram 2026-10-29 msgs 3814-3817): the cheapest subscription -- limits are counted in CHARACTERS (per job,
// per day, per month) plus the active jobs, not in dollars; the dollar figure is a list-price estimate for the spend views only.
// The output format is whatever the plan allows (default mp3_44100_128, settable).
// ---------------------------------------------------------------------------

/** UNVERIFIED: model ids and list prices from R-0005 (read 2026-10-29); `eleven_v4` is the id R-0005 implies for Eleven v4. */
export const ELEVENLABS_PRICES_AS_OF = "2026-10-29";

export type ElevenlabsModelSpec = { label: string; usdPer1kChars: number; maxChars: number };

export const ELEVENLABS_SPEECH_MODELS: Readonly<Record<string, ElevenlabsModelSpec>> = Object.freeze({
  eleven_v4: { label: "Eleven v4", usdPer1kChars: 0.08, maxChars: 10_000 },
  eleven_v3: { label: "Eleven v3", usdPer1kChars: 0.08, maxChars: 5_000 },
  eleven_multilingual_v2: { label: "Eleven Multilingual v2", usdPer1kChars: 0.08, maxChars: 10_000 },
  eleven_flash_v2_5: { label: "Eleven Flash v2.5", usdPer1kChars: 0.04, maxChars: 10_000 },
});

export const ELEVENLABS_DEFAULT_MODEL = "eleven_v4";
/** Voice Design v3 (the only design model used here). */
export const ELEVENLABS_DESIGN_MODEL = "eleven_ttv_v3";

/**
 * BL-253 (FO-REQ-0054, docs/roadmap/plans/ELEVENLABS_SFX_MUSIC_PLAN.md): sound effects and music. Credits from the ElevenLabs site (read
 * 2026-11-14): sound effects "40 credits per second when duration is specified" (capabilities/sound-effects); automatic duration is not
 * priced there, so a job reserves the 30 s maximum and is counted afterwards at 40 x the file's length; music "Eleven Music 900
 * credits per minute" (pricing FAQ, approximate). Credits are what the character limits count. `music_v1` is deprecated (31.01.2027).
 */
export const ELEVENLABS_SFX_MODEL = "eleven_text_to_sound_v2";
export const ELEVENLABS_MUSIC_MODEL = "music_v2_5";
export const ELEVENLABS_AUDIO_PRICES_AS_OF = "2026-11-14";
export const ELEVENLABS_SFX = Object.freeze({ creditsPerSecond: 40, minSeconds: 0.5, maxSeconds: 30, promptMaxChars: 1000 });
/** maxSeconds 180 (review): a track must come back inside the call's 270 s timeout; the factory's use is 60-120 s. */
export const ELEVENLABS_MUSIC = Object.freeze({ creditsPerMinute: 900, minSeconds: 10, maxSeconds: 180, promptMaxChars: 2000, usdPerMinute: 0.15 });
/** List-price USD per credit for the spend views (the subscription pays): Eleven v4's per-character price. */
export const ELEVENLABS_USD_PER_CREDIT = 0.08 / 1000;

/** Credits a sound effect is counted at: 40/s of the given length, else the 30 s maximum reserved until its length is known. */
export function sfxCredits(durationSeconds: number | null): number {
  return Math.ceil(ELEVENLABS_SFX.creditsPerSecond * (durationSeconds ?? ELEVENLABS_SFX.maxSeconds));
}

/** List-price USD of a music track (ElevenLabs API pricing: $0.15 per minute), from its credits. */
export function musicUsd(credits: number): number {
  return Math.ceil(((credits / ELEVENLABS_MUSIC.creditsPerMinute) * ELEVENLABS_MUSIC.usdPerMinute) * 10_000) / 10_000;
}

/**
 * Seconds of a constant-bitrate mp3 from its size and the format's bitrate (`mp3_44100_128` → 128 kbps); null when the format names
 * none. ElevenLabs encodes at the requested bitrate, so this is close enough to count an automatic-length sound effect (capped at its
 * reservation anyway).
 */
export function mp3SecondsOf(format: string, bytes: number): number | null {
  const m = /^mp3_\d+_(\d+)$/.exec(format);
  return m ? (bytes * 8) / (Number(m[1]) * 1000) : null;
}

/** Credits a music track is counted at: 900 per minute of its length. */
export function musicCredits(durationSeconds: number): number {
  return Math.ceil((ELEVENLABS_MUSIC.creditsPerMinute * durationSeconds) / 60);
}

/** The output formats offered (ElevenLabs names; mp3 at 44.1 kHz 128 kbps is on every paid plan, the others may need a higher one). */
export const ELEVENLABS_OUTPUT_FORMATS = ["mp3_44100_128", "mp3_44100_192", "mp3_44100_96", "mp3_44100_64", "pcm_24000", "pcm_44100", "pcm_48000"] as const;
export type ElevenlabsOutputFormat = (typeof ELEVENLABS_OUTPUT_FORMATS)[number];

export const ELEVENLABS_LIMITS = Object.freeze({
  /**
   * Review item 9: one take must finish inside the call's timeout (`ELEVENLABS_SPEECH_TIMEOUT_MS`, 4.5 min -- under fetch's own 300 s
   * wait for response headers). ElevenLabs renders several times faster than real time; 5,000 characters is ~5.5 min of English audio
   * (~15 min of Japanese), so it is capped here below the models' 10,000 and the owner's default per-take limit is 2,000. A 60 s story
   * is ~900 English characters.
   */
  maxTextChars: 5_000,
  /** ElevenLabs asks for 100-1000 characters of preview text; this default is spoken when none is given. */
  defaultPreviewText:
    "Hello, and welcome back! I'm so glad you're here. Let me tell you a little story tonight, something warm and quiet, just for the two of us.",
  previewTextMinChars: 100,
  previewTextMaxChars: 1000,
  descriptionMaxChars: 1000,
  maxPreviews: 3,
  maxAttempts: 3,
  retryBackoffMs: [30_000, 120_000],
  inFlightPerProcess: 2,
  staleSubmittingMs: 15 * 60_000,
  listMax: 50,
});

export const ELEVENLABS_OUTPUT_SUBDIR = "elevenlabs";
export const ELEVENLABS_MANIFEST_FILE = "manifest.json";

export type ElevenlabsSettings = {
  /** The owner's switch for THIS computer. Off by default. */
  enabled: boolean;
  maxCharsPerJob: number;
  maxCharsPerDay: number;
  maxCharsPerMonth: number;
  maxActiveJobs: number;
  outputFormat: ElevenlabsOutputFormat;
};

export const DEFAULT_ELEVENLABS_SETTINGS: ElevenlabsSettings = Object.freeze({
  enabled: false,
  maxCharsPerJob: 2_000,
  maxCharsPerDay: 10_000,
  maxCharsPerMonth: 30_000,
  maxActiveJobs: 5,
  outputFormat: "mp3_44100_128",
});

/** BL-236 (owner msg 3823): the settings every computer shares. The switch and the output format stay per computer. */
export const ELEVENLABS_SHARED_LIMIT_FIELDS = ["maxCharsPerJob", "maxCharsPerDay", "maxCharsPerMonth", "maxActiveJobs"] as const satisfies readonly (keyof ElevenlabsSettings)[];
export type ElevenlabsSharedLimitField = (typeof ELEVENLABS_SHARED_LIMIT_FIELDS)[number];

/** BL-236: another computer on the SAME ElevenLabs key (same fingerprint), as its latest spend report shows it. */
export type ElevenlabsPeerUsage = { deviceId: string; hostname: string | null; todayChars: number; monthChars: number; todayUsd: number; monthUsd: number; updatedAt: string; stale: boolean };

/** BL-236: a peer's spend report as elevenlabs-speech reads it (the sync-gateway `elevenlabs-spend` report, structurally). */
export type ElevenlabsPeerSpendReport = { deviceId: string; hostname: string | null; keyFingerprint: string | null; updatedAt: string; usedTodayChars: number; usedMonthChars: number; spentTodayUsd: number; spentMonthUsd: number };

/** BL-236: every computer on this key -- what the per-day and per-month character limits are checked against. */
export type ElevenlabsAccountUsage = { todayChars: number; monthChars: number; todayUsd: number; monthUsd: number; keyKnown: boolean; otherComputers: ElevenlabsPeerUsage[] };

export const ELEVENLABS_JOB_STATUSES = ["queued", "submitting", "running", "done", "failed"] as const;
export type ElevenlabsJobStatus = (typeof ELEVENLABS_JOB_STATUSES)[number];
export const ELEVENLABS_ACTIVE_STATUSES: readonly ElevenlabsJobStatus[] = ["queued", "submitting", "running"];

/** `list_price`: ElevenLabs' characters at the list price (the subscription pays; an estimate for the spend views). */
export type ElevenlabsCostBasis = "list_price" | "not_charged" | "unknown_outcome";

export type ElevenlabsJobOutput = {
  /** Relative to the channel's `99 Data Exchange/From YTM/`: `elevenlabs/<jobId>/take-1.mp3`. */
  path: string;
  localPath: string;
  kind: "audio";
  mimeType: string;
  bytes: number;
  sha256: string;
  sampleRateHz: number | null;
  durationSeconds: number | null;
  assetId: string | null;
  note: string | null;
  /**
   * BL-291: only for a take asked with `timestamps`: its timing sidecar, relative to From YTM (`elevenlabs/<jobId>/take-1.mp3.alignment.json`).
   * Fix 2026-12-07: null (both) when the take was saved without one, `alignmentError` then saying why (ElevenLabs' timing unusable, or
   * the sidecar could not be written). With a path, `alignmentError` means the sidecar is there but its `normalized_alignment` was
   * dropped (null) for that reason. A take without `timestamps` has none of the three.
   */
  alignmentPath?: string | null;
  alignmentLocalPath?: string | null;
  alignmentError?: string;
};

/** BL-291: `timestamps` is present (true) only when the take was asked with its timing; absent otherwise (older jobs unchanged). */
/**
 * BL-302 (ADR 0084): an agent role's take may carry voice settings and a seed (sent to ElevenLabs as `voice_settings` / `seed`);
 * both are absent on every other take (older jobs unchanged).
 */
export type ElevenlabsTakeVoiceSettings = { stability?: number; similarityBoost?: number; style?: number; speed?: number; useSpeakerBoost?: boolean };
export type ElevenlabsSpeechParams = { voice: { voiceId: string; name: string; providerVoiceId: string }; outputFormat: ElevenlabsOutputFormat; timestamps?: true; voiceSettings?: ElevenlabsTakeVoiceSettings; seed?: number };
/** BL-253: `text` of the job is the sound prompt. */
export type ElevenlabsSfxParams = { durationSeconds: number | null; promptInfluence: number | null; loop: boolean; outputFormat: ElevenlabsOutputFormat };
/** BL-253: `text` of the job is the music prompt. */
export type ElevenlabsMusicParams = { durationSeconds: number; forceInstrumental: boolean; outputFormat: ElevenlabsOutputFormat };
export type ElevenlabsJobKind = "speech" | "voice_design" | "sfx" | "music";
export type ElevenlabsDesignParams = { description: string; previewText: string; previews: number };

export type ElevenlabsJobView = {
  jobId: string;
  channelId: string;
  requestId: string | null;
  kind: ElevenlabsJobKind;
  model: string;
  text: string;
  params: ElevenlabsSpeechParams | ElevenlabsDesignParams | ElevenlabsSfxParams | ElevenlabsMusicParams;
  status: ElevenlabsJobStatus;
  /** The characters this job is counted at against the limits (the text's; once charged, what ElevenLabs reported). */
  chars: number;
  chargedChars: number | null;
  estimateUsd: number;
  costUsd: number | null;
  costBasis: ElevenlabsCostBasis | null;
  outputs: ElevenlabsJobOutput[];
  error: string | null;
  errorCode: string | null;
  attempts: number;
  createdBy: string;
  createdAt: string;
  submittedAt: string | null;
  finishedAt: string | null;
  video: string | null;
};

export type ElevenlabsUsage = {
  /** THIS computer's characters (finished jobs' charged characters + active jobs' characters), its local day and month. */
  todayChars: number;
  monthChars: number;
  activeChars: number;
  activeJobs: number;
  /** The list-price USD of the same (an estimate; the subscription pays). */
  todayUsd: number;
  monthUsd: number;
  /** BL-236 (owner msg 3823): this computer plus every other computer on the same key (from their spend reports). */
  account: ElevenlabsAccountUsage;
};

export type ElevenlabsKeyView = { configured: boolean; keyHint: string | null; status: "ok" | "payment_required" | null; verifiedAt: string | null; updatedAt: string | null };

export type ElevenlabsLimitName = "per_job" | "per_day" | "per_month" | "active_jobs";

/**
 * BL-250 (owner msgs 4203/4205/4207, docs/roadmap/plans/ELEVENLABS_ACCOUNT_LIMIT_PLAN.md): the account's subscription as last read on
 * THIS computer -- its `characterLimit` is the monthly threshold ("храним как наш порог"). ElevenLabs counts credits; a take costs at
 * most its text length, so text lengths are an upper bound for what is not yet charged.
 */
export type ElevenlabsAccountSnapshot = {
  tier: string | null;
  characterLimit: number;
  characterCount: number;
  nextResetAt: string | null;
  readAt: string;
  keyFingerprint: string;
};

/** BL-250: what the monthly check uses now: the account's threshold, or the owner's number when no snapshot exists for this key. */
export type ElevenlabsMonthlyLimit = {
  source: "elevenlabs_account" | "settings";
  limitChars: number;
  usedChars: number;
  resetAt: string | null;
  /** Only for source "settings": the other computers' share of usedChars. */
  otherComputersChars?: number;
};

export const ELEVENLABS_ACCOUNT_REFRESH = Object.freeze({
  /** A take or a design reads the account first when the stored snapshot is older than this (msg 4206). */
  beforeJobMaxAgeMs: 10 * 60_000,
  /** How far back to look for this computer's jobs submitted after a read (a job may wait in the queue). */
  jobLookbackMs: 7 * 24 * 60 * 60_000,
});

export type ElevenlabsRefusal = { code: "elevenlabs_limit_exceeded" | "elevenlabs_disabled" | "elevenlabs_key_missing" | "voice_not_approved"; message: string; details?: Record<string, unknown> };

/** The registry's resolver as this module sees it (injected; the shared `voice-registry`). */
export type ElevenlabsVoiceResolver = {
  resolve(input: { channelId: string; provider: "elevenlabs"; voice: string }): Promise<{ voiceId: string; name: string; providerVoiceId: string }>;
};

export type ElevenlabsJobManifest = {
  schema: "ytm.elevenlabs-job-manifest";
  schemaVersion: 1;
  jobId: string;
  channelId: string;
  kind: "speech" | "sfx" | "music";
  model: string;
  /** The spoken text (speech) or the prompt (sfx, music). */
  text: string;
  /** Speech only. */
  voice?: { voiceId: string; name: string; providerVoiceId: string };
  /** BL-253: sfx / music parameters as sent, and the account tier last read (BL-250), for the terms' records. */
  params?: ElevenlabsSfxParams | ElevenlabsMusicParams;
  tier?: string | null;
  outputFormat: string;
  status: "done";
  chars: number;
  chargedChars: number | null;
  estimateUsd: number;
  costUsd: number;
  costBasis: ElevenlabsCostBasis;
  createdBy: string;
  createdAt: string;
  submittedAt: string | null;
  finishedAt: string;
  device: { deviceId: string | null; hostname: string | null };
  video: string | null;
  outputs: Array<{ path: string; kind: "audio"; mimeType: string; bytes: number; sha256: string; sampleRateHz: number | null; durationSeconds: number | null; assetId: string | null; note: string | null; alignmentPath?: string | null; alignmentError?: string }>;
};

/** BL-291: the sidecar format name; a reader refuses a different one. */
export const ELEVENLABS_ALIGNMENT_FORMAT = "elevenlabs-alignment/1";
export const ELEVENLABS_ALIGNMENT_SUFFIX = ".alignment.json";

type AlignmentArrays = { characters: string[]; character_start_times_seconds: number[]; character_end_times_seconds: number[] };

/**
 * BL-291 (FO-REQ-0067): `<take file name>.alignment.json`, next to the take. `take_sha256` is the saved file's (for pcm_* the WAV's);
 * `voice_id` the ElevenLabs voice id the take was spoken in; the alignments in ElevenLabs' own snake_case shape, times in seconds from
 * the start of the take; `normalized_alignment` null when ElevenLabs sent none. Never the key.
 */
export type ElevenlabsAlignmentSidecar = {
  format: typeof ELEVENLABS_ALIGNMENT_FORMAT;
  take: string;
  take_sha256: string;
  voice_id: string;
  model_id: string;
  alignment: AlignmentArrays;
  normalized_alignment: AlignmentArrays | null;
};

export function ownEntry<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/** Characters as ElevenLabs counts them: Unicode code points (a Japanese character is one), tags included. */
export function charCount(text: string): number {
  return [...text].length;
}

export function elevenlabsJobNotFound(jobId: string): DomainError {
  return new DomainError({ code: "elevenlabs_job_not_found", message: `No ElevenLabs job ${jobId} on this computer.`, details: { jobId } });
}

export function elevenlabsInvalidParams(field: string, message: string): DomainError {
  return new DomainError({ code: "elevenlabs_invalid_params", message, details: { field } });
}

/**
 * BL-300 (ADR 0083): an agent ROLE with no channel (the GameDesign agent) may make sound effects on the same switch, key and limits.
 * Its jobs are stored under a reserved channel id that no YouTube channel or draft can have (a colon); only the server sets it, never
 * a caller (`createSoundJob`'s `agentScope` option), and its output goes to an app-data folder, not to a channel's workspace.
 */
export const ELEVENLABS_AGENT_SCOPES = ["gamedesign"] as const;
export type ElevenlabsAgentScope = (typeof ELEVENLABS_AGENT_SCOPES)[number];

export function agentScopeChannelId(scope: ElevenlabsAgentScope): string {
  return `agent:${scope}`;
}

export function agentScopeOfChannelId(channelId: string): ElevenlabsAgentScope | null {
  return ELEVENLABS_AGENT_SCOPES.find((scope) => agentScopeChannelId(scope) === channelId) ?? null;
}

/** BL-300: the largest finished file an agent role is handed (a 30 s pcm_48000 WAV is about 2.9 MB). */
export const ELEVENLABS_AGENT_FILE_MAX_BYTES = 4 * 1024 * 1024;
