import { DomainError, isDomainError } from "@/lib/shared-domain";
import { assertMediaGatewayAuthorized, type Authorize } from "./authorization";
import { transportOutcome } from "./gemini-api";
import { jsonRequest, type JsonResponse } from "./http";
import { asNumber, asRecord, asString } from "./json";

// ---------------------------------------------------------------------------
// BL-236 (FO-REQ-0050, ADR 0057) -- the single funnel for ElevenLabs' API (`api.elevenlabs.io`): one speech take in a saved
// voice, a voice designed from a text description (Voice Design v3) and saving one of its previews as a voice, and the
// subscription's character usage (also the key check). Every request checks the "Media gateway" toggle and records an
// `elevenlabs_api` traffic event first. The API key is a per-call argument (the `elevenlabs-speech` module decrypts it), sent
// only in the `xi-api-key` header and only to this exact origin; no redirect is followed.
//
// UNVERIFIED (no call was made while building; the owner makes the first paid one): the endpoints and field names follow the
// Operator's research R-0005 and ElevenLabs' public API reference as it describes them -- `POST /v1/text-to-speech/{voice_id}`
// (`text`, `model_id`, `?output_format=`), `POST /v1/text-to-voice/design` (`voice_description`, `model_id: eleven_ttv_v3`,
// `text` / `auto_generate_text`; answer `previews[].{audio_base_64, generated_voice_id, media_type, duration_secs}`),
// `POST /v1/text-to-voice` (`voice_name`, `voice_description`, `generated_voice_id` → `voice_id`) and
// `GET /v1/user/subscription` (`tier`, `character_count`, `character_limit`, `next_character_count_reset_unix`). The parsers
// accept camelCase twins and missing fields.
// BL-291 (FO-REQ-0067, ADR 0057 Amendment 3), equally UNVERIFIED until the first real call: `POST /v1/text-to-speech/{voice_id}/with-timestamps`
// (same `text`, `model_id`, `?output_format=`) answers JSON `{ audio_base64, alignment, normalized_alignment }`, each alignment
// `{ characters[], character_start_times_seconds[], character_end_times_seconds[] }` (public API reference, read 2026-12-06: both
// alignments optional and nullable). An answer without usable audio is refused whole as `elevenlabs_unavailable` with outcome
// "unknown" (it was charged: never retried). Usable audio is never thrown away over its timing (fix 2026-12-07, ADR 0057 Amendment 3
// note): `alignment` missing, or either alignment malformed (arrays missing, of other lengths, a character not a string, a time not a
// finite number), returns the audio with `alignment: null`, `normalizedAlignment: null` and `alignmentError` saying why; the caller
// saves the take without a sidecar. `normalized_alignment` alone may be absent (null) with a usable `alignment`.
//
// Deliberately absent: any voice cloning (the voices "add" endpoint, instant or professional cloning, speech-to-speech). The owner
// allows designed voices only; `no-clone.test.ts` fails the suite if such a function appears in any gateway child.
//
// Errors carry `details.outcome` like the Gemini child: "answered", "not_sent" (provably never reached ElevenLabs) or "unknown".
// ---------------------------------------------------------------------------

export const ELEVENLABS_API_BASE_URL = "https://api.elevenlabs.io";
const KEY_CHECK_TIMEOUT_MS = 30_000;
/** Review item 9: under fetch's own 300 s wait for response headers; one take is at most 5,000 characters (`elevenlabs-speech`). */
export const ELEVENLABS_SPEECH_TIMEOUT_MS = 270_000;
/** A 10,000-character take is a few minutes of audio; 100 MB is far above any real answer and stops an endless stream. */
export const ELEVENLABS_MAX_AUDIO_BYTES = 100 * 1024 * 1024;

/**
 * BL-302 (ADR 0084): a take's voice settings as ElevenLabs' text-to-speech reference names them (`voice_settings { stability,
 * similarity_boost, style, use_speaker_boost, speed }`, read 2026-12-28; the reference gives no numeric ranges -- UNVERIFIED, the
 * caller bounds them). Only the fields given are sent.
 */
export type ElevenlabsVoiceSettings = { stability?: number; similarityBoost?: number; style?: number; speed?: number; useSpeakerBoost?: boolean };

/** BL-302: `voiceSettings` and `seed` (0-4294967295; determinism not guaranteed by ElevenLabs) are optional and sent only when given. */
export type ElevenlabsSpeechRequest = { voiceId: string; text: string; modelId: string; outputFormat: string; voiceSettings?: ElevenlabsVoiceSettings | null; seed?: number | null };

/** BL-302: the JSON body of a speech take (`text`, `model_id`, and `voice_settings` / `seed` only when the request carries them). */
export function elevenlabsSpeechBody(request: ElevenlabsSpeechRequest): Record<string, unknown> {
  const body: Record<string, unknown> = { text: request.text, model_id: request.modelId };
  const settings = request.voiceSettings;
  if (settings) {
    const sent: Record<string, unknown> = {};
    if (settings.stability !== undefined) sent.stability = settings.stability;
    if (settings.similarityBoost !== undefined) sent.similarity_boost = settings.similarityBoost;
    if (settings.style !== undefined) sent.style = settings.style;
    if (settings.useSpeakerBoost !== undefined) sent.use_speaker_boost = settings.useSpeakerBoost;
    if (settings.speed !== undefined) sent.speed = settings.speed;
    if (Object.keys(sent).length > 0) body.voice_settings = sent;
  }
  if (request.seed !== undefined && request.seed !== null) body.seed = request.seed;
  return body;
}

/** BL-291: ElevenLabs' per-character timing of a take, as it answered it (seconds from the take's start). */
export type ElevenlabsCharacterAlignment = { characters: string[]; characterStartTimesSeconds: number[]; characterEndTimesSeconds: number[] };

export type ElevenlabsSpeechResult = {
  audio: { mimeType: string; data: Buffer };
  /** The characters ElevenLabs says it charged (its `character-cost` / `x-character-count` header), or null when it gave none. */
  chargedChars: number | null;
  requestId: string | null;
};

/**
 * BL-291: a take with its timing (`/with-timestamps`). `normalizedAlignment` null when ElevenLabs sent none. When the timing cannot
 * be used, `alignment` and `normalizedAlignment` are null and `alignmentError` says why (the audio is still the take); otherwise
 * `alignmentError` is null.
 */
export type ElevenlabsTimedSpeechResult = ElevenlabsSpeechResult & { alignment: ElevenlabsCharacterAlignment | null; normalizedAlignment: ElevenlabsCharacterAlignment | null; alignmentError: string | null };

export type ElevenlabsTiming = Pick<ElevenlabsTimedSpeechResult, "alignment" | "normalizedAlignment" | "alignmentError">;

/**
 * BL-291 fix: the timing of a `/with-timestamps` answer whose audio is usable. `alignment` missing or malformed: both null and
 * `alignmentError` says why. A usable `alignment` with a malformed `normalized_alignment` keeps the alignment (review item 3):
 * `normalizedAlignment` null and `alignmentError` naming the normalized one.
 */
export function elevenlabsTimingOf(answer: Record<string, unknown>): ElevenlabsTiming {
  const unusable = (alignmentError: string) => ({ alignment: null, normalizedAlignment: null, alignmentError });
  const alignment = parseElevenlabsAlignment(answer.alignment);
  if ("absent" in alignment) return unusable("alignment is missing");
  if ("invalid" in alignment) return unusable(`alignment: ${alignment.invalid}`);
  const normalized = parseElevenlabsAlignment(answer.normalized_alignment ?? answer.normalizedAlignment);
  if ("invalid" in normalized) return { alignment: alignment.alignment, normalizedAlignment: null, alignmentError: `normalized_alignment: ${normalized.invalid}` };
  return { alignment: alignment.alignment, normalizedAlignment: "alignment" in normalized ? normalized.alignment : null, alignmentError: null };
}

/** BL-291 fix: the two parsing steps of a timed answer, replaceable by tests only (to prove a throw in either never loses the take). */
export type ElevenlabsTimedAnswerParsers = { decodeAudio: (encoded: string) => Buffer | null; timingOf: (answer: Record<string, unknown>) => ElevenlabsTiming };

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);

/** BL-253: a sound effect (POST /v1/sound-generation). Duration null = ElevenLabs picks it from the prompt. */
export type ElevenlabsSoundRequest = { text: string; modelId: string; outputFormat: string; durationSeconds: number | null; promptInfluence: number | null; loop: boolean };
/** BL-253: a music track (POST /v1/music) from a prompt. */
export type ElevenlabsMusicRequest = { prompt: string; modelId: string; outputFormat: string; durationMs: number; forceInstrumental: boolean };

export type ElevenlabsVoiceDesignRequest = { description: string; text: string | null; modelId: string; outputFormat: string };

export type ElevenlabsVoiceDesignResult = {
  /** `mimeType` null when ElevenLabs named none (the caller knows the format it asked for). */
  previews: Array<{ generatedVoiceId: string; mimeType: string | null; data: Buffer; durationSeconds: number | null }>;
  /** The text the previews speak (ElevenLabs' own when it generated it). */
  text: string | null;
};

export type ElevenlabsSubscription = { tier: string | null; characterCount: number | null; characterLimit: number | null; nextResetAt: string | null };

type Fetch = typeof fetch;

/** BL-291: base64 is 4/3 of the audio; the alignment arrays are small beside it. An answer over this is never read whole. */
export const ELEVENLABS_MAX_TIMED_ANSWER_BYTES = Math.ceil((ELEVENLABS_MAX_AUDIO_BYTES * 4) / 3) + 16 * 1024 * 1024;

/**
 * BL-291: one alignment of a `/with-timestamps` answer (snake_case or camelCase), or a reason it is unusable. `undefined` / `null` in
 * = `{ absent: true }`. Every array must be there with the same length, characters strings, times finite numbers. Deliberately no
 * ordering or sign check (the reference says only "list of doubles"): a charged take is not thrown away over a rounding quirk.
 */
export function parseElevenlabsAlignment(value: unknown): { alignment: ElevenlabsCharacterAlignment } | { absent: true } | { invalid: string } {
  if (value === undefined || value === null) return { absent: true };
  if (typeof value !== "object" || Array.isArray(value)) return { invalid: "not an object" };
  const record = value as Record<string, unknown>;
  const characters = record.characters;
  const starts = record.character_start_times_seconds ?? record.characterStartTimesSeconds;
  const ends = record.character_end_times_seconds ?? record.characterEndTimesSeconds;
  if (!Array.isArray(characters) || !Array.isArray(starts) || !Array.isArray(ends)) return { invalid: "characters, character_start_times_seconds and character_end_times_seconds must all be arrays" };
  if (starts.length !== characters.length || ends.length !== characters.length) return { invalid: `array lengths differ (characters ${characters.length}, starts ${starts.length}, ends ${ends.length})` };
  if (!characters.every((c) => typeof c === "string")) return { invalid: "a character is not a string" };
  const time = (n: unknown) => typeof n === "number" && Number.isFinite(n);
  for (let i = 0; i < characters.length; i++) {
    if (!time(starts[i]) || !time(ends[i])) return { invalid: `character ${i} has no valid time` };
  }
  return { alignment: { characters: [...(characters as string[])], characterStartTimesSeconds: [...(starts as number[])], characterEndTimesSeconds: [...(ends as number[])] } };
}

/** BL-291: strict base64 (standard alphabet, padded or not); null when it is not, or decodes to nothing. */
function decodeBase64(text: string): Buffer | null {
  const compact = text.replace(/\s+/g, "");
  if (!compact || compact.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return null;
  const data = Buffer.from(compact, "base64");
  return data.length > 0 ? data : null;
}

/** ElevenLabs' error body: `{ detail: { status, message } }` or `{ detail: "text" }`. */
function elevenlabsError(body: unknown): { status: string | null; message: string | null } {
  const detail = asRecord(body).detail;
  if (typeof detail === "string") return { status: null, message: detail };
  const record = asRecord(detail);
  return { status: asString(record.status)?.toLowerCase() ?? asString(record.code)?.toLowerCase() ?? null, message: asString(record.message) };
}

const PAYMENT_STATUSES = new Set(["quota_exceeded", "insufficient_credits", "payment_required", "subscription_required", "free_users_not_allowed"]);
const BLOCKED_MARKERS = ["moderation", "blocked", "safety", "violat", "terms"];

function count(value: unknown): number | null {
  if (typeof value === "string" && /^\d{1,12}$/.test(value)) return Number(value);
  const n = asNumber(value);
  return n !== null && Number.isFinite(n) && n >= 0 ? n : null;
}

export function createElevenlabsApiClient(args: { fetchImpl?: Fetch; authorize?: Authorize; baseUrl?: string; timedAnswerParsers?: Partial<ElevenlabsTimedAnswerParsers> } = {}) {
  const parsers: ElevenlabsTimedAnswerParsers = { decodeAudio: decodeBase64, timingOf: elevenlabsTimingOf, ...args.timedAnswerParsers };
  const fetchImpl = args.fetchImpl ?? fetch;
  const authorize = args.authorize ?? assertMediaGatewayAuthorized;
  const baseUrl = (args.baseUrl ?? ELEVENLABS_API_BASE_URL).replace(/\/$/, "");

  async function authorized(context: Record<string, unknown>): Promise<void> {
    try {
      await authorize("elevenlabs_api");
    } catch (error) {
      if (isDomainError(error)) throw error;
      throw new DomainError({ code: "elevenlabs_unavailable", message: `The request was not sent: ${error instanceof Error ? error.message : String(error)}`, details: { ...context, outcome: "not_sent" } });
    }
  }

  function unavailable(context: Record<string, unknown>) {
    return (stage: "request" | "read", detail: string, status?: number, cause?: unknown) => {
      const outcome = transportOutcome(stage, cause);
      return new DomainError({
        code: "elevenlabs_unavailable",
        message: outcome === "not_sent" ? `ElevenLabs could not be reached: ${detail}` : `The ElevenLabs request was sent but no answer was read (${detail}); it may have been completed and charged.`,
        details: { ...context, outcome, ...(status !== undefined ? { status } : {}) },
      });
    };
  }

  function failure(response: { status: number; body: unknown }, context: Record<string, unknown>): DomainError {
    const said = elevenlabsError(response.body);
    const details = { ...context, outcome: "answered" as const, status: response.status, providerStatus: said.status };
    const text = said.message ? `: ${said.message.slice(0, 300)}` : "";
    if (response.status === 402 || (said.status !== null && PAYMENT_STATUSES.has(said.status))) {
      return new DomainError({ code: "elevenlabs_payment_required", message: `ElevenLabs refused for the plan or its characters (HTTP ${response.status})${text}`, details });
    }
    if (response.status === 401 || response.status === 403) return new DomainError({ code: "elevenlabs_key_invalid", message: `ElevenLabs refused the API key (HTTP ${response.status})${text}`, details });
    if (response.status === 429) return new DomainError({ code: "elevenlabs_rate_limited", message: `ElevenLabs answered 429 (rate or concurrency limit)${text}`, details });
    if (response.status === 408 || response.status >= 500) return new DomainError({ code: "elevenlabs_unavailable", message: `ElevenLabs answered HTTP ${response.status}${text}`, details });
    const blocked = BLOCKED_MARKERS.some((marker) => (said.status ?? "").includes(marker));
    return new DomainError({ code: "elevenlabs_request_rejected", message: `ElevenLabs rejected the request (HTTP ${response.status})${text}`, details: { ...details, blocked } });
  }

  async function callJson(apiKey: string, method: string, pathAndQuery: string, context: Record<string, unknown>, options: { body?: unknown; timeoutMs: number }): Promise<Record<string, unknown>> {
    await authorized(context);
    const response: JsonResponse = await jsonRequest({
      fetchImpl,
      url: `${baseUrl}${pathAndQuery}`,
      method,
      headers: { accept: "application/json", "xi-api-key": apiKey, ...(options.body === undefined ? {} : { "content-type": "application/json" }) },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      timeoutMs: options.timeoutMs,
      redirect: "error",
      unavailable: unavailable(context),
    });
    if (!response.ok) throw failure(response, context);
    return asRecord(response.body);
  }

  /** A POST whose answer is audio (binary): speech, a sound effect, music. Review item 6: an answer over the cap is never read whole. */
  async function audioCall(apiKey: string, url: string, body: Record<string, unknown>, context: Record<string, unknown>): Promise<ElevenlabsSpeechResult> {
    await authorized(context);
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: { accept: "audio/*, application/json", "xi-api-key": apiKey, "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(ELEVENLABS_SPEECH_TIMEOUT_MS),
      });
    } catch (error) {
      throw unavailable(context)("request", error instanceof Error ? error.message : String(error), undefined, error);
    }
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    // Review item 6: an answer over the cap is never read whole. ElevenLabs made (and charged) it: not retried, counted at its estimate.
    const oversized = (bytes: number) =>
      new DomainError({ code: "elevenlabs_unavailable", message: `The audio is ${bytes} bytes, over the ${ELEVENLABS_MAX_AUDIO_BYTES}-byte limit; it was not saved (it may have been charged).`, details: { ...context, outcome: "unknown", oversized: true, status: response.status } });
    const declared = Number(response.headers.get("content-length") ?? "");
    if (response.ok && Number.isFinite(declared) && declared > ELEVENLABS_MAX_AUDIO_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw oversized(declared);
    }
    let data: Buffer;
    try {
      data = Buffer.from(await response.arrayBuffer());
    } catch (error) {
      throw unavailable(context)("read", error instanceof Error ? error.message : String(error), response.status, error);
    }
    if (!response.ok || contentType.includes("application/json")) {
      let said: unknown = null;
      try {
        said = JSON.parse(data.toString("utf8"));
      } catch {
        said = null;
      }
      if (response.ok) throw new DomainError({ code: "elevenlabs_unavailable", message: "ElevenLabs answered with JSON, not audio; it may have been charged.", details: { ...context, outcome: "unknown", status: response.status } });
      throw failure({ status: response.status, body: said }, context);
    }
    if (data.length > ELEVENLABS_MAX_AUDIO_BYTES) throw oversized(data.length);
    const charged = count(response.headers.get("character-cost") ?? response.headers.get("x-character-count"));
    return { audio: { mimeType: contentType.split(";")[0] || "audio/mpeg", data }, chargedChars: charged, requestId: response.headers.get("request-id") };
  }

  /**
   * BL-291: a POST whose 200 answer is JSON carrying the audio in base64 and its timing (`/with-timestamps`). The same caps and errors
   * as `audioCall`; an answer without usable audio is refused (outcome "unknown": it was made and charged); usable audio with unusable
   * timing comes back with `alignmentError` instead.
   */
  async function timedAudioCall(apiKey: string, url: string, body: Record<string, unknown>, context: Record<string, unknown>, outputFormat: string): Promise<ElevenlabsTimedSpeechResult> {
    await authorized(context);
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: { accept: "application/json", "xi-api-key": apiKey, "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(ELEVENLABS_SPEECH_TIMEOUT_MS),
      });
    } catch (error) {
      throw unavailable(context)("request", error instanceof Error ? error.message : String(error), undefined, error);
    }
    const unusable = (detail: string, extra: Record<string, unknown> = {}) =>
      new DomainError({ code: "elevenlabs_unavailable", message: `ElevenLabs answered the timed take but it cannot be used (${detail}); nothing was saved (it may have been charged).`, details: { ...context, outcome: "unknown", status: response.status, ...extra } });
    const declared = Number(response.headers.get("content-length") ?? "");
    if (response.ok && Number.isFinite(declared) && declared > ELEVENLABS_MAX_TIMED_ANSWER_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw unusable(`${declared} bytes, over the ${ELEVENLABS_MAX_TIMED_ANSWER_BYTES}-byte limit`, { oversized: true });
    }
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      throw unavailable(context)("read", error instanceof Error ? error.message : String(error), response.status, error);
    }
    // BL-291 fix (review item 1a): reading the answer up to its decoded audio. Any throw that is not already one of this module's
    // errors (an engine limit on a huge answer, a parser defect) becomes `unusable` -- never a bare error out of the gateway.
    let answer: Record<string, unknown>;
    let data: Buffer;
    try {
      let said: unknown = null;
      try {
        said = JSON.parse(text);
      } catch {
        said = null;
      }
      if (!response.ok) throw failure({ status: response.status, body: said }, context);
      if (Buffer.byteLength(text) > ELEVENLABS_MAX_TIMED_ANSWER_BYTES) throw unusable("over the size limit", { oversized: true });
      if (said === null || typeof said !== "object" || Array.isArray(said)) throw unusable("the answer is not a JSON object");
      answer = said as Record<string, unknown>;
      const encoded = asString(answer.audio_base64) ?? asString(answer.audioBase64);
      const decoded = encoded ? parsers.decodeAudio(encoded) : null;
      if (!decoded) throw unusable("audio_base64 is missing or not base64");
      if (decoded.length > ELEVENLABS_MAX_AUDIO_BYTES) throw unusable(`the audio is ${decoded.length} bytes, over the ${ELEVENLABS_MAX_AUDIO_BYTES}-byte limit`, { oversized: true });
      data = decoded;
    } catch (error) {
      if (isDomainError(error)) throw error;
      throw unusable(`the answer could not be read: ${errorText(error)}`);
    }
    // The JSON answer names no audio type: an mp3 format is audio/mpeg; pcm_* is wrapped by the caller from the format it asked.
    const mimeType = outputFormat.startsWith("mp3_") ? "audio/mpeg" : outputFormat.startsWith("pcm_") ? "audio/pcm" : "application/octet-stream";
    // BL-291 fix (review item 1b): from here the audio is the paid take and is always returned. A throw while reading the timing or
    // the charge header becomes `alignmentError` (timing dropped); a charge that could not be read is null (the caller then counts the
    // take's own characters, never fewer).
    let timing: ElevenlabsTiming;
    try {
      timing = parsers.timingOf(answer);
    } catch (error) {
      timing = { alignment: null, normalizedAlignment: null, alignmentError: `the timing could not be read: ${errorText(error)}` };
    }
    let charged: number | null = null;
    let requestId: string | null = null;
    try {
      charged = count(response.headers.get("character-cost") ?? response.headers.get("x-character-count"));
      requestId = response.headers.get("request-id");
    } catch {
      // Headers are plain strings; nothing here is expected to throw. If it ever does, the take is still returned (see above).
    }
    return { audio: { mimeType, data }, chargedChars: charged, requestId, ...timing };
  }

  return {
    /** The key check and the account's character usage in one free read. 401/403 → `elevenlabs_key_invalid`. */
    async getSubscription(apiKey: string): Promise<ElevenlabsSubscription> {
      const body = await callJson(apiKey, "GET", "/v1/user/subscription", { call: "user.subscription" }, { timeoutMs: KEY_CHECK_TIMEOUT_MS });
      const reset = count(body.next_character_count_reset_unix ?? body.nextCharacterCountResetUnix);
      return {
        tier: asString(body.tier),
        characterCount: count(body.character_count ?? body.characterCount),
        characterLimit: count(body.character_limit ?? body.characterLimit),
        nextResetAt: reset !== null ? new Date(reset * 1000).toISOString() : null,
      };
    },

    /** One take in a saved voice; the answer is the audio itself (binary). Never retried here. */
    async textToSpeech(apiKey: string, request: ElevenlabsSpeechRequest): Promise<ElevenlabsSpeechResult> {
      const context = { call: "text_to_speech", model: request.modelId, outputFormat: request.outputFormat };
      const url = `${baseUrl}/v1/text-to-speech/${encodeURIComponent(request.voiceId)}?output_format=${encodeURIComponent(request.outputFormat)}`;
      return audioCall(apiKey, url, elevenlabsSpeechBody(request), context);
    },

    /**
     * BL-291: one take with its per-character timing (`/with-timestamps`): the same request as `textToSpeech`, a JSON answer. Never
     * retried here; an answer without usable audio is refused whole (nothing returned to save); unusable timing is `alignmentError`.
     */
    async textToSpeechWithTimestamps(apiKey: string, request: ElevenlabsSpeechRequest): Promise<ElevenlabsTimedSpeechResult> {
      const context = { call: "text_to_speech.with_timestamps", model: request.modelId, outputFormat: request.outputFormat };
      const url = `${baseUrl}/v1/text-to-speech/${encodeURIComponent(request.voiceId)}/with-timestamps?output_format=${encodeURIComponent(request.outputFormat)}`;
      return timedAudioCall(apiKey, url, elevenlabsSpeechBody(request), context, request.outputFormat);
    },

    /** BL-253: one sound effect; the answer is the audio itself. Never retried here. */
    async soundGeneration(apiKey: string, request: ElevenlabsSoundRequest): Promise<ElevenlabsSpeechResult> {
      const context = { call: "sound_generation", model: request.modelId, outputFormat: request.outputFormat };
      const body: Record<string, unknown> = { text: request.text, model_id: request.modelId };
      if (request.durationSeconds !== null) body.duration_seconds = request.durationSeconds;
      if (request.promptInfluence !== null) body.prompt_influence = request.promptInfluence;
      if (request.loop) body.loop = true;
      return audioCall(apiKey, `${baseUrl}/v1/sound-generation?output_format=${encodeURIComponent(request.outputFormat)}`, body, context);
    },

    /** BL-253: one music track from a prompt; the answer is the audio itself. Never retried here. */
    async composeMusic(apiKey: string, request: ElevenlabsMusicRequest): Promise<ElevenlabsSpeechResult> {
      const context = { call: "music_compose", model: request.modelId, outputFormat: request.outputFormat };
      const body = { prompt: request.prompt, music_length_ms: request.durationMs, force_instrumental: request.forceInstrumental, model_id: request.modelId };
      return audioCall(apiKey, `${baseUrl}/v1/music?output_format=${encodeURIComponent(request.outputFormat)}`, body, context);
    },



    /** Voice Design v3: previews of a voice made from a description (no audio is sent: designed, never cloned). */
    async designVoice(apiKey: string, request: ElevenlabsVoiceDesignRequest): Promise<ElevenlabsVoiceDesignResult> {
      const body = await callJson(apiKey, "POST", `/v1/text-to-voice/design?output_format=${encodeURIComponent(request.outputFormat)}`, { call: "text_to_voice.design", model: request.modelId }, {
        timeoutMs: ELEVENLABS_SPEECH_TIMEOUT_MS,
        body: { voice_description: request.description, model_id: request.modelId, ...(request.text ? { text: request.text } : { auto_generate_text: true }) },
      });
      const previews: ElevenlabsVoiceDesignResult["previews"] = [];
      for (const preview of Array.isArray(body.previews) ? body.previews.map(asRecord) : []) {
        const id = asString(preview.generated_voice_id) ?? asString(preview.generatedVoiceId);
        const audio = asString(preview.audio_base_64) ?? asString(preview.audioBase64);
        if (!id || !audio) continue;
        previews.push({ generatedVoiceId: id, mimeType: (asString(preview.media_type) ?? asString(preview.mediaType))?.toLowerCase() ?? null, data: Buffer.from(audio, "base64"), durationSeconds: asNumber(preview.duration_secs ?? preview.durationSecs) });
      }
      return { previews, text: asString(body.text) };
    },

    /** Saves one designed preview as a voice of the account; answers its `voice_id`. */
    async createVoiceFromDesign(apiKey: string, request: { name: string; description: string; generatedVoiceId: string }): Promise<{ voiceId: string }> {
      const body = await callJson(apiKey, "POST", "/v1/text-to-voice", { call: "text_to_voice.create" }, {
        timeoutMs: KEY_CHECK_TIMEOUT_MS,
        body: { voice_name: request.name, voice_description: request.description, generated_voice_id: request.generatedVoiceId },
      });
      const voiceId = asString(body.voice_id) ?? asString(body.voiceId);
      if (!voiceId) throw new DomainError({ code: "elevenlabs_unavailable", message: "ElevenLabs saved the voice but gave no voice_id.", details: { outcome: "answered" } });
      return { voiceId };
    },
  };
}

export type ElevenlabsApiClient = ReturnType<typeof createElevenlabsApiClient>;
