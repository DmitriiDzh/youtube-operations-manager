import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DomainError, isDomainError } from "@/lib/shared-domain";
import { assertMediaGatewayAuthorized, type Authorize } from "./authorization";
import { createLongWaitFetch, jsonRequest, type JsonResponse } from "./http";
import { asNumber, asRecord, asString } from "./json";

// ---------------------------------------------------------------------------
// BL-174 (docs/roadmap/plans/GEMINI_MEDIA_PLAN.md §1.1, §2.1) -- the single funnel for Google's Gemini API
// (`generativelanguage.googleapis.com`): Nano Banana images and Omni video through the Interactions API, the generated
// video's download, and a key check (BL-180 removed Veo's `predictLongRunning` + operation polling). Every request checks the
// "Media gateway" toggle and records a `gemini_api` traffic event first. The API key is a per-call argument (the
// `gemini-media` module decrypts it), sent only in the `x-goog-api-key` header and only to the Gemini host -- a download
// redirect to any other host is followed without it.
//
// Errors carry `details.outcome`: "answered" (Google replied), "not_sent" (the connection never reached Google: safe to
// retry, nothing charged) or "unknown" (sent, then timed out or broke: Google may have finished and charged).
// ---------------------------------------------------------------------------

export const GEMINI_API_BASE_URL = "https://generativelanguage.googleapis.com";
const KEY_CHECK_TIMEOUT_MS = 30_000;
export const GEMINI_IMAGE_TIMEOUT_MS = 5 * 60_000;
/** BL-179: an Omni video is generated within the one call -- Google documents no time; 8 s of video took minutes in its demos. */
export const GEMINI_INTERACTIONS_VIDEO_TIMEOUT_MS = 15 * 60_000;
/**
 * BL-236: one speech take (at most 2,500 characters, `GEMINI_SPEECH.maxTextChars`) or one designed voice with its sample. Review item 9:
 * 6 minutes, sent through the long-wait transport (fetch alone gives up after 300 s without response headers, as for Omni).
 */
export const GEMINI_SPEECH_TIMEOUT_MS = 6 * 60_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const MAX_REDIRECTS = 5;
/** A video clip is at most 8 s; 500 MB is far above any real one and stops an endless stream. */
export const GEMINI_MAX_VIDEO_BYTES = 500 * 1024 * 1024;

/** Google's generation-blocked codes (Interactions API errors page) and Veo/generateContent block reasons, lower-cased. */
export const GEMINI_BLOCKED_CODES: ReadonlySet<string> = new Set([
  "safety",
  "recitation",
  "language",
  "prohibited_content",
  "spii",
  "blocklist",
  "image_safety",
  "image_prohibited_content",
  "image_recitation",
  "image_other",
  "content_blocked",
  "no_image",
]);

/**
 * Connection failures that prove the request never reached Google (so nothing can have been charged): no address, refused,
 * unreachable, a connect timeout (undici's own, before any byte is sent), and the TLS handshake / certificate failures by name
 * (review round 1). An exact list, never a prefix: a TLS record error on an established connection (`ERR_SSL_DECRYPTION_…`) can
 * come after the request was sent, and a resend would make a second paid image (review round 2).
 */
const NOT_SENT_CAUSES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ERR_INVALID_URL",
  "UND_ERR_CONNECT_TIMEOUT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_REVOKED",
  "CERT_UNTRUSTED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "ERR_TLS_HANDSHAKE_TIMEOUT",
  "ERR_SSL_WRONG_VERSION_NUMBER",
]);

function provesNotSent(code: string): boolean {
  return NOT_SENT_CAUSES.has(code);
}

export type GeminiOutcome = "answered" | "not_sent" | "unknown";

export type GeminiInlineImage = { mimeType: string; dataBase64: string };

export type GeminiImageRequest = {
  model: string;
  prompt: string;
  images: GeminiInlineImage[];
  aspectRatio: string;
  imageSize: string;
};

/**
 * BL-299 (FO-REQ-0071): one Nano Banana 3 request, the shape of Google's image-generation page (read 2026-12-12,
 * https://aistudio.google.com/docs/image-generation): the images first (a mask edit's base image and mask tagged with
 * `annotations: [{ type: "image_metadata", reference_type }]`), then the text (none for an upscale); `response_format { type:
 * "image", aspect_ratio? (none for an upscale), image_size, mime_type?, background? }`; `generation_config { thinking_level?,
 * image_config?: { task } }` (`task` "upscale" | "svg_layering"; a layer split sends none); `response_modalities: ["text",
 * "image"]` where Google's samples send it (SVG layering and mask edits); the `Api-Revision: 2026-05-20` header every sample sends.
 */
export type GeminiNb3ImageRequest = {
  model: string;
  /** null = no text block (an upscale). */
  prompt: string | null;
  images: Array<GeminiInlineImage & { referenceType?: "base_image" | "mask" }>;
  /** null = no aspect_ratio (an upscale). */
  aspectRatio: string | null;
  imageSize: string;
  mimeType?: string;
  background?: string;
  thinkingLevel?: string;
  /** Google's `generation_config.image_config.task`. */
  task?: "upscale" | "svg_layering";
  responseModalities?: string[];
  apiRevision: string;
  timeoutMs: number;
};

export type GeminiUsage = {
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  /** Output tokens per modality (`image`, `text`, …), lower-cased; empty when Google did not split them. */
  outputByModality: Record<string, number>;
};

export type GeminiImageResult = {
  /** The final images (thought-step interim images are skipped). */
  images: Array<{ mimeType: string; data: Buffer }>;
  usage: GeminiUsage | null;
  status: string | null;
  /** A block code Google gave (lower-cased), or `null`. */
  blockReason: string | null;
};

/** BL-179: one Omni video through the Interactions API (synchronous). `frames` in order: the start frame, then the end frame. */
export type GeminiInteractionsVideoRequest = {
  model: string;
  prompt: string;
  frames: GeminiInlineImage[];
  aspectRatio: string;
  resolution: string;
  durationSeconds: number;
};

/**
 * BL-236 (FO-REQ-0050, ADR 0057): one speech take through the Interactions API with a designed voice. UNVERIFIED against Google's
 * own reference (no call was made while building it; the owner makes the first paid one): the request field names
 * (`response_format.type = "audio"`, `speech_config.voice`, `speech_config.style`) follow the Operator's research R-0005 and the
 * speech-generation page it cites; the parser below accepts every documented answer shape it knows of.
 */
export type GeminiSpeechRequest = {
  model: string;
  text: string;
  /** The designed voice's id as Google returned it (e.g. `voices/voice_abc`). */
  voice: string;
  /** A natural-language direction ("tell this like a bedtime story"), optional. */
  style: string | null;
};

export type GeminiSpeechResult = {
  /** The audio as Google sent it: raw PCM (`audio/L16;codec=pcm;rate=24000`) or a container (`audio/wav`); null = none came back. */
  audio: { mimeType: string; data: Buffer } | null;
  usage: GeminiUsage | null;
  status: string | null;
  blockReason: string | null;
};

/** BL-236: a voice designed from a text description (`POST /v1beta/voices`, `type: "prompted"`). UNVERIFIED field names, as above. */
export type GeminiVoiceDesignRequest = { description: string; sampleText: string; displayName: string };

export type GeminiVoiceDesignResult = {
  /** The persistent voice id to speak with (Google keeps a designed voice about a year; at most 200 per project). */
  voiceId: string | null;
  sample: { mimeType: string; data: Buffer } | null;
  usage: GeminiUsage | null;
};

export type GeminiInteractionsVideoResult = {
  /** The final video: inline bytes, or a Files API URI to download (Google may deliver either). `null` = none came back. */
  video: { mimeType: string; data: Buffer } | { mimeType: string; uri: string } | null;
  usage: GeminiUsage | null;
  status: string | null;
  blockReason: string | null;
};

type Fetch = typeof fetch;

/** How far down a `.cause` chain is looked (undici's are 1-2 deep). */
const MAX_CAUSE_DEPTH = 16;

/**
 * BL-291 fix: an error and its `.cause` chain, outermost first -- at most MAX_CAUSE_DEPTH links, each object once. The chain is data
 * from the HTTP stack: a loop (`a.cause = a`) or a very deep one must never become a RangeError (Maximum call stack size exceeded)
 * thrown out of a transport-error handler instead of its DomainError (the recursive walk before this did exactly that). `truncated`:
 * the walk stopped on a loop or the depth limit, so the chain was not seen whole (the outcome is then never "not_sent").
 */
function causeChain(error: unknown): { links: Array<{ name?: unknown; code?: unknown; cause?: unknown }>; truncated: boolean } {
  const links: Array<{ name?: unknown; code?: unknown; cause?: unknown }> = [];
  const seen = new Set<object>();
  let current: unknown = error;
  while (current && typeof current === "object") {
    if (seen.has(current) || links.length >= MAX_CAUSE_DEPTH) return { links, truncated: true };
    seen.add(current);
    const record = current as { name?: unknown; code?: unknown; cause?: unknown };
    links.push(record);
    current = record.cause;
  }
  return { links, truncated: false };
}

function errorCodeOf(error: unknown): string | null {
  const withCode = causeChain(error).links.find((record) => typeof record.code === "string");
  return withCode ? (withCode.code as string) : null;
}

/** The innermost transport cause, for the job's error text (FO-MSG-0014 Q3: "fetch failed" alone says nothing). */
function causeText(error: unknown): string | null {
  let current: unknown = error;
  let text: string | null = null;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth += 1) {
    const record = current as { code?: unknown; message?: unknown; cause?: unknown };
    const code = typeof record.code === "string" ? record.code : null;
    const message = typeof record.message === "string" ? record.message : null;
    if (depth > 0 && (code || message)) text = [code, message].filter(Boolean).join(": ");
    current = record.cause;
  }
  return text ? text.slice(0, 200) : null;
}

/** undici's own waits (headers, body) are timeouts too -- they fire after 300 s whatever the AbortSignal (BL-179 review). */
const TIMEOUT_CODES = new Set(["UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "ETIMEDOUT"]);

function isTimeout(error: unknown): boolean {
  return causeChain(error).links.some((record) => record.name === "TimeoutError" || record.name === "AbortError" || (typeof record.code === "string" && TIMEOUT_CODES.has(record.code)));
}

/** The outcome of a transport failure: provably not sent, or unknown. */
export function transportOutcome(stage: "request" | "read", cause: unknown): GeminiOutcome {
  if (stage === "read" || isTimeout(cause)) return "unknown";
  // BL-291 fix (review): a chain not seen whole is not provably unsent -- never retried, so never charged twice.
  if (causeChain(cause).truncated) return "unknown";
  const code = errorCodeOf(cause);
  return code !== null && provesNotSent(code) ? "not_sent" : "unknown";
}

/** Google's error body: `{error:{code,message}}` (Interactions: `code` a snake_case string) or the classic `{error:{code:400,status,details:[{reason}]}}`. */
function googleError(body: unknown): { code: string | null; message: string | null; reason: string | null } {
  const error = asRecord(asRecord(body).error);
  const code = asString(error.code) ?? asString(error.status);
  const details = Array.isArray(error.details) ? error.details.map(asRecord) : [];
  const reason = details.map((d) => asString(d.reason)).find((r) => r !== null) ?? null;
  return { code: code ? code.toLowerCase() : null, message: asString(error.message), reason };
}

function safeUrlForError(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "(invalid url)";
  }
}

export function createGeminiApiClient(args: { fetchImpl?: Fetch; longWaitFetchImpl?: Fetch; authorize?: Authorize; baseUrl?: string } = {}) {
  const fetchImpl = args.fetchImpl ?? fetch;
  // BL-179 (review blocker): fetch gives up after 300 s without response headers whatever the signal; the Omni call (minutes)
  // goes through `node:https` instead. Its answer is the base64 video: bounded at the video cap's base64 size plus 1 MB.
  const longWaitFetchImpl =
    args.longWaitFetchImpl ?? args.fetchImpl ?? createLongWaitFetch({ maxBodyBytes: Math.ceil((GEMINI_MAX_VIDEO_BYTES * 4) / 3) + 1024 * 1024 });
  const authorize = args.authorize ?? assertMediaGatewayAuthorized;
  const baseUrl = (args.baseUrl ?? GEMINI_API_BASE_URL).replace(/\/$/, "");
  // The key goes to this exact origin only (scheme, host and port): an http:// hop to the same host never carries it.
  const geminiOrigin = new URL(baseUrl).origin;

  /** The gateway toggle first; anything else that fails before the request is sent is provably unsent (review round 1). */
  async function authorized(context: Record<string, unknown>): Promise<void> {
    try {
      await authorize("gemini_api");
    } catch (error) {
      if (isDomainError(error)) throw error;
      throw new DomainError({ code: "gemini_unavailable", message: `The request was not sent: ${error instanceof Error ? error.message : String(error)}`, details: { ...context, outcome: "not_sent" } });
    }
  }

  function unavailable(context: Record<string, unknown>) {
    return (stage: "request" | "read", rawDetail: string, status?: number, cause?: unknown) => {
      const outcome = transportOutcome(stage, cause);
      const inner = causeText(cause);
      const detail = inner && !rawDetail.includes(inner) ? `${rawDetail}; cause ${inner}` : rawDetail;
      return new DomainError({
        code: "gemini_unavailable",
        message:
          outcome === "not_sent"
            ? `The Gemini API could not be reached: ${detail}`
            : `The Gemini API request was sent but no answer was read (${detail}); Google may have completed it.`,
        details: { ...context, outcome, timedOut: isTimeout(cause), ...(status !== undefined ? { status } : {}) },
      });
    };
  }

  /** Maps an HTTP answer that is not OK to the module's error; `keyCheck` treats a 400 as a bad key (Google's `API_KEY_INVALID`). */
  function failure(response: JsonResponse, context: Record<string, unknown>, keyCheck = false): DomainError {
    const google = googleError(response.body);
    const details = { ...context, outcome: "answered" as const, status: response.status, googleCode: google.code, reason: google.reason };
    const said = google.message ? `: ${google.message.slice(0, 300)}` : "";
    if (response.status === 401 || response.status === 403 || google.reason === "API_KEY_INVALID" || (keyCheck && response.status === 400)) {
      return new DomainError({ code: "gemini_key_invalid", message: `Google refused the API key (HTTP ${response.status})${said}`, details });
    }
    if (response.status === 402) {
      return new DomainError({ code: "gemini_payment_required", message: `Google answered 402: the prepaid balance of the billing account is empty${said}`, details });
    }
    if (response.status === 429) {
      return new DomainError({ code: "gemini_rate_limited", message: `Google answered 429 (rate or quota limit)${said}`, details });
    }
    if (response.status === 408 || response.status >= 500) {
      return new DomainError({ code: "gemini_unavailable", message: `The Gemini API answered HTTP ${response.status}${said}`, details });
    }
    const blocked = google.code !== null && GEMINI_BLOCKED_CODES.has(google.code);
    return new DomainError({
      code: "gemini_request_rejected",
      message: blocked ? `Google blocked the generation (${google.code})${said}` : `The Gemini API rejected the request (HTTP ${response.status})${said}`,
      details: { ...details, blocked },
    });
  }

  async function call(
    apiKey: string,
    method: string,
    pathAndQuery: string,
    context: Record<string, unknown>,
    options: { body?: unknown; timeoutMs: number; keyCheck?: boolean; longWait?: boolean; extraHeaders?: Record<string, string> }
  ): Promise<unknown> {
    await authorized(context);
    const response = await jsonRequest({
      fetchImpl: options.longWait ? longWaitFetchImpl : fetchImpl,
      url: `${baseUrl}${pathAndQuery}`,
      method,
      headers: { accept: "application/json", "x-goog-api-key": apiKey, ...(options.body === undefined ? {} : { "content-type": "application/json" }), ...(options.extraHeaders ?? {}) },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      timeoutMs: options.timeoutMs,
      // The API never redirects; a redirect must not carry the key anywhere (fetch keeps custom headers across hosts).
      redirect: "error",
      unavailable: unavailable(context),
    });
    if (!response.ok) throw failure(response, context, options.keyCheck);
    return response.body;
  }

  /** A token count: a non-negative integer, or its decimal string (int64 counters may travel as strings). */
  function tokenCount(value: unknown): number | null {
    if (typeof value === "string" && /^\d{1,15}$/.test(value)) return Number(value);
    const n = asNumber(value);
    return n !== null && Number.isInteger(n) && n >= 0 ? n : null;
  }

  /**
   * Google's token counts, or `null` when none of the documented ones could be read -- an object that merely exists (a renamed
   * field, an unreadable value) is not "Google's counts" and must never price a call at 0 (review round 2).
   */
  function usageOf(value: unknown): GeminiUsage | null {
    const usage = asRecord(value);
    const outputByModality: Record<string, number> = {};
    for (const entry of Array.isArray(usage.output_tokens_by_modality) ? usage.output_tokens_by_modality.map(asRecord) : []) {
      const modality = asString(entry.modality);
      const tokens = tokenCount(entry.tokens);
      if (modality && tokens !== null) outputByModality[modality.toLowerCase()] = (outputByModality[modality.toLowerCase()] ?? 0) + tokens;
    }
    const input = tokenCount(usage.total_input_tokens);
    const output = tokenCount(usage.total_output_tokens);
    const thought = tokenCount(usage.total_thought_tokens);
    if (input === null && output === null && thought === null && Object.keys(outputByModality).length === 0) return null;
    return { inputTokens: input ?? 0, outputTokens: output ?? 0, thoughtTokens: thought ?? 0, outputByModality };
  }

  /** The final image blocks of an Interactions answer: `steps[]` (since the May 2026 revision), falling back to the legacy `outputs[]`. */
  function finalImages(body: Record<string, unknown>): Array<{ mimeType: string; data: Buffer }> {
    const blocks: Array<Record<string, unknown>> = [];
    const steps = Array.isArray(body.steps) ? body.steps.map(asRecord) : null;
    if (steps) {
      for (const step of steps) {
        if (asString(step.type) !== "model_output") continue; // thought steps hold interim images, user_input the prompt
        for (const block of Array.isArray(step.content) ? step.content.map(asRecord) : []) blocks.push(block);
      }
    } else if (Array.isArray(body.outputs)) {
      for (const block of body.outputs.map(asRecord)) blocks.push(block);
    }
    const images: Array<{ mimeType: string; data: Buffer }> = [];
    for (const block of blocks) {
      if (asString(block.type) !== "image") continue;
      const data = asString(block.data);
      if (!data) continue; // a `uri` delivery is never requested
      images.push({ mimeType: (asString(block.mime_type) ?? "image/png").toLowerCase(), data: Buffer.from(data, "base64") });
    }
    return images;
  }

  /**
   * A Files API reference as a download URL (review item 4): `files/<id>` or `…/v1beta/files/<id>` (the file's metadata) become
   * `<base>/v1beta/files/<id>:download?alt=media`; anything else is kept as given (the worker refuses a non-http(s) one).
   */
  function downloadUriOf(uri: string): string {
    const bare = /^files\/([A-Za-z0-9_-]+)$/.exec(uri);
    if (bare) return `${baseUrl}/v1beta/files/${bare[1]}:download?alt=media`;
    try {
      const parsed = new URL(uri);
      const metadata = /^\/v1beta\/files\/([A-Za-z0-9_-]+)$/.exec(parsed.pathname);
      if (parsed.origin === geminiOrigin && metadata) return `${geminiOrigin}/v1beta/files/${metadata[1]}:download?alt=media`;
    } catch {
      // not an absolute URL: kept as given
    }
    return uri;
  }

  /** The final video block of an Interactions answer (`steps[]` model output; legacy `outputs[]`): inline data, or a URI. */
  function finalVideo(body: Record<string, unknown>): GeminiInteractionsVideoResult["video"] {
    const blocks: Array<Record<string, unknown>> = [];
    const steps = Array.isArray(body.steps) ? body.steps.map(asRecord) : null;
    if (steps) {
      for (const step of steps) {
        if (asString(step.type) !== "model_output") continue;
        for (const block of Array.isArray(step.content) ? step.content.map(asRecord) : []) blocks.push(block);
      }
    } else if (Array.isArray(body.outputs)) {
      for (const block of body.outputs.map(asRecord)) blocks.push(block);
    }
    for (const block of blocks) {
      if (asString(block.type) !== "video") continue;
      const mimeType = (asString(block.mime_type) ?? "video/mp4").toLowerCase();
      const data = asString(block.data);
      if (data) return { mimeType, data: Buffer.from(data, "base64") };
      const uri = asString(block.uri);
      if (uri) return { mimeType, uri: downloadUriOf(uri) };
    }
    return null;
  }

  /** The model-output blocks of an Interactions answer: `steps[]` (since May 2026), falling back to the legacy `outputs[]`. */
  function outputBlocks(body: Record<string, unknown>): Array<Record<string, unknown>> {
    const blocks: Array<Record<string, unknown>> = [];
    const steps = Array.isArray(body.steps) ? body.steps.map(asRecord) : null;
    if (steps) {
      for (const step of steps) {
        if (asString(step.type) !== "model_output") continue;
        for (const block of Array.isArray(step.content) ? step.content.map(asRecord) : []) blocks.push(block);
      }
    } else if (Array.isArray(body.outputs)) {
      for (const block of body.outputs.map(asRecord)) blocks.push(block);
    }
    return blocks;
  }

  /**
   * BL-236: the audio of an answer, tolerant (UNVERIFIED shapes): an Interactions `audio` block (`data` + `mime_type`), else the
   * classic generateContent `candidates[0].content.parts[].inlineData` / `inline_data`. Several audio blocks (a long text split
   * by Google) are joined only when they are all the same raw PCM format; otherwise the first is kept.
   */
  function finalAudio(body: Record<string, unknown>): { mimeType: string; data: Buffer } | null {
    const found: Array<{ mimeType: string; data: Buffer }> = [];
    for (const block of outputBlocks(body)) {
      if (asString(block.type) !== "audio") continue;
      const data = asString(block.data);
      if (data) found.push({ mimeType: (asString(block.mime_type) ?? asString(block.mimeType) ?? "audio/L16;codec=pcm;rate=24000").toLowerCase(), data: Buffer.from(data, "base64") });
    }
    if (found.length === 0) {
      const candidates = Array.isArray(body.candidates) ? body.candidates.map(asRecord) : [];
      const parts = candidates.length > 0 ? asRecord(candidates[0].content).parts : null;
      for (const part of Array.isArray(parts) ? parts.map(asRecord) : []) {
        const inline = asRecord(part.inlineData ?? part.inline_data);
        const data = asString(inline.data);
        const mime = asString(inline.mimeType) ?? asString(inline.mime_type);
        if (data && (mime === null || mime.toLowerCase().startsWith("audio/"))) found.push({ mimeType: (mime ?? "audio/L16;codec=pcm;rate=24000").toLowerCase(), data: Buffer.from(data, "base64") });
      }
    }
    if (found.length === 0) return null;
    if (found.length > 1 && found.every((a) => a.mimeType === found[0].mimeType && !a.mimeType.includes("wav"))) {
      // Review item 5: each block is cut to whole 16-bit frames before joining -- an odd byte at a block's end would shift every
      // sample after it (noise). Raw PCM from Gemini is 16-bit; channels from the mime (default 1).
      const channels = Number(/channels=(\d)/.exec(found[0].mimeType)?.[1] ?? "1") || 1;
      const align = 2 * channels;
      return { mimeType: found[0].mimeType, data: Buffer.concat(found.map((a) => a.data.subarray(0, a.data.length - (a.data.length % align)))) };
    }
    return found[0];
  }

  /** BL-236: the generateContent-style counts too (`usageMetadata`), mapped onto the Interactions names (UNVERIFIED for TTS). */
  function speechUsageOf(body: Record<string, unknown>): GeminiUsage | null {
    const direct = usageOf(body.usage);
    if (direct) return direct;
    const meta = asRecord(body.usageMetadata ?? body.usage_metadata);
    const input = tokenCount(meta.promptTokenCount ?? meta.prompt_token_count);
    const output = tokenCount(meta.candidatesTokenCount ?? meta.candidates_token_count);
    const thought = tokenCount(meta.thoughtsTokenCount ?? meta.thoughts_token_count);
    if (input === null && output === null && thought === null) return null;
    return { inputTokens: input ?? 0, outputTokens: output ?? 0, thoughtTokens: thought ?? 0, outputByModality: {} };
  }

  return {
    /** The key check: one `models.list` page. 400/401/403 → `gemini_key_invalid`; 402 → `gemini_payment_required` (the key itself is valid). */
    async checkKey(apiKey: string): Promise<void> {
      await call(apiKey, "GET", "/v1beta/models?pageSize=1", { call: "models.list" }, { timeoutMs: KEY_CHECK_TIMEOUT_MS, keyCheck: true });
    },

    /** One Interactions call, synchronous (`store:false`: Google keeps nothing for later retrieval). */
    async generateImage(apiKey: string, request: GeminiImageRequest): Promise<GeminiImageResult> {
      const context = { call: "interactions.create", model: request.model };
      const body = asRecord(
        await call(apiKey, "POST", "/v1beta/interactions", context, {
          timeoutMs: GEMINI_IMAGE_TIMEOUT_MS,
          body: {
            model: request.model,
            input: [
              { type: "text", text: request.prompt },
              ...request.images.map((image) => ({ type: "image", mime_type: image.mimeType, data: image.dataBase64 })),
            ],
            response_format: { type: "image", aspect_ratio: request.aspectRatio, image_size: request.imageSize },
            store: false,
          },
        })
      );
      const errors = Array.isArray(body.errors) ? body.errors.map(asRecord) : [];
      const blockCode = errors.map((e) => asString(e.code)?.toLowerCase() ?? null).find((c) => c !== null && GEMINI_BLOCKED_CODES.has(c)) ?? null;
      return { images: finalImages(body), usage: usageOf(body.usage), status: asString(body.status), blockReason: blockCode };
    },

    /**
     * BL-299 (FO-REQ-0071): one Nano Banana 3 call, synchronous (`store:false`), through the long-wait transport (Google asks for a
     * client timeout of 300 s or more for layers, SVG, 4K and 8K; plain fetch gives up at 300 s without headers). The answer keeps
     * every final image block in order -- a layer split's background and layers, an SVG (`image/svg+xml`) and its PNG preview, one
     * upscaled image per input. Other models keep `generateImage`, unchanged.
     */
    async generateNb3Image(apiKey: string, request: GeminiNb3ImageRequest): Promise<GeminiImageResult> {
      const context = { call: "interactions.create", model: request.model };
      const generationConfig = {
        ...(request.thinkingLevel !== undefined ? { thinking_level: request.thinkingLevel } : {}),
        ...(request.task !== undefined ? { image_config: { task: request.task } } : {}),
      };
      const responseFormat = {
        type: "image",
        ...(request.aspectRatio !== null ? { aspect_ratio: request.aspectRatio } : {}),
        image_size: request.imageSize,
        ...(request.mimeType !== undefined ? { mime_type: request.mimeType } : {}),
        ...(request.background !== undefined ? { background: request.background } : {}),
      };
      const body = asRecord(
        await call(apiKey, "POST", "/v1beta/interactions", context, {
          timeoutMs: request.timeoutMs,
          longWait: true,
          extraHeaders: { "api-revision": request.apiRevision },
          body: {
            model: request.model,
            input: [
              ...request.images.map((image) => ({
                type: "image",
                mime_type: image.mimeType,
                data: image.dataBase64,
                ...(image.referenceType ? { annotations: [{ type: "image_metadata", reference_type: image.referenceType }] } : {}),
              })),
              ...(request.prompt !== null ? [{ type: "text", text: request.prompt }] : []),
            ],
            ...(request.responseModalities ? { response_modalities: request.responseModalities } : {}),
            ...(Object.keys(generationConfig).length > 0 ? { generation_config: generationConfig } : {}),
            response_format: responseFormat,
            store: false,
          },
        })
      );
      const errors = Array.isArray(body.errors) ? body.errors.map(asRecord) : [];
      const blockCode = errors.map((e) => asString(e.code)?.toLowerCase() ?? null).find((c) => c !== null && GEMINI_BLOCKED_CODES.has(c)) ?? null;
      return { images: finalImages(body), usage: usageOf(body.usage), status: asString(body.status), blockReason: blockCode };
    },

    /**
     * BL-179 (FO-REQ-0021): one Omni video, synchronous -- the answer carries it (https://ai.google.dev/gemini-api/docs/omni).
     * Frames go first, in order (start, then end) with `video_config.task = image_to_video`: Google's reference reads the first
     * image as the starting frame and an optional second one as the ending frame. `store:false` (as for images): Google keeps
     * nothing; `delivery: inline`, so the answer itself is the video.
     * Owner TG 3700 (Omni 1.2, https://aistudio.google.com/docs/omni read 2026-11-23): the body is unchanged -- `model`, the
     * `input` array, `response_format { type: "video", duration: "<n>s" (3-15), resolution, aspect_ratio }`. UNVERIFIED: the page
     * names only `delivery="uri"` (for videos over 4 MB), never "inline" (RISK-127); a URI answer is collected by the poll.
     */
    async generateVideo(apiKey: string, request: GeminiInteractionsVideoRequest): Promise<GeminiInteractionsVideoResult> {
      const context = { call: "interactions.create", model: request.model };
      const body = asRecord(
        await call(apiKey, "POST", "/v1beta/interactions", context, {
          timeoutMs: GEMINI_INTERACTIONS_VIDEO_TIMEOUT_MS,
          longWait: true,
          body: {
            model: request.model,
            input: [
              ...request.frames.map((image) => ({ type: "image", mime_type: image.mimeType, data: image.dataBase64 })),
              { type: "text", text: request.prompt },
            ],
            ...(request.frames.length > 0 ? { generation_config: { video_config: { task: "image_to_video" } } } : {}),
            response_format: {
              type: "video",
              aspect_ratio: request.aspectRatio,
              resolution: request.resolution,
              duration: `${request.durationSeconds}s`,
              delivery: "inline",
            },
            store: false,
          },
        })
      );
      const errors = Array.isArray(body.errors) ? body.errors.map(asRecord) : [];
      const blockCode = errors.map((e) => asString(e.code)?.toLowerCase() ?? null).find((c) => c !== null && GEMINI_BLOCKED_CODES.has(c)) ?? null;
      return { video: finalVideo(body), usage: usageOf(body.usage), status: asString(body.status), blockReason: blockCode };
    },

    /**
     * BL-236 (FO-REQ-0050): one speech take with a designed voice, synchronous (`store:false`: Google keeps nothing). The request
     * shape is UNVERIFIED (see `GeminiSpeechRequest`). There is deliberately no function here that clones or replicates a voice
     * from recorded audio (owner: designed voices only); `no-clone.test.ts` keeps it that way.
     */
    async generateSpeech(apiKey: string, request: GeminiSpeechRequest): Promise<GeminiSpeechResult> {
      const context = { call: "interactions.create", model: request.model, modality: "audio" };
      const body = asRecord(
        await call(apiKey, "POST", "/v1beta/interactions", context, {
          timeoutMs: GEMINI_SPEECH_TIMEOUT_MS,
          longWait: true,
          body: {
            model: request.model,
            input: [{ type: "text", text: request.text }],
            response_format: { type: "audio" },
            speech_config: { voice: request.voice, ...(request.style ? { style: request.style } : {}) },
            store: false,
          },
        })
      );
      const errors = Array.isArray(body.errors) ? body.errors.map(asRecord) : [];
      const blockCode = errors.map((e) => asString(e.code)?.toLowerCase() ?? null).find((c) => c !== null && GEMINI_BLOCKED_CODES.has(c)) ?? null;
      return { audio: finalAudio(body), usage: speechUsageOf(body), status: asString(body.status), blockReason: blockCode };
    },

    /**
     * BL-236: designs ONE voice from a text description (`POST /v1beta/voices`, `type: "prompted"`) and returns its persistent id
     * with the sample Google spoke. UNVERIFIED field names: the id is read from `voice_id`, `id` or `name`; the sample from
     * `sample_audio`, `sample`, `preview` or `audio` (`data` + `mime_type`).
     */
    async designVoice(apiKey: string, request: GeminiVoiceDesignRequest): Promise<GeminiVoiceDesignResult> {
      const context = { call: "voices.create", type: "prompted" };
      const body = asRecord(
        await call(apiKey, "POST", "/v1beta/voices", context, {
          timeoutMs: GEMINI_SPEECH_TIMEOUT_MS,
          longWait: true,
          body: { type: "prompted", display_name: request.displayName, description: request.description, sample_text: request.sampleText },
        })
      );
      const voice = asRecord(body.voice ?? body);
      const voiceId = asString(voice.voice_id) ?? asString(voice.voiceId) ?? asString(voice.id) ?? asString(voice.name);
      let sample: GeminiVoiceDesignResult["sample"] = null;
      for (const key of ["sample_audio", "sampleAudio", "sample", "preview", "audio"]) {
        const block = asRecord(voice[key] ?? body[key]);
        const data = asString(block.data);
        if (data) {
          sample = { mimeType: (asString(block.mime_type) ?? asString(block.mimeType) ?? "audio/L16;codec=pcm;rate=24000").toLowerCase(), data: Buffer.from(data, "base64") };
          break;
        }
      }
      return { voiceId, sample, usage: speechUsageOf(body) };
    },

    /**
     * Streams a generated video to `destinationPath` through `<path>.part` + rename and returns its size and SHA-256.
     * Redirects are followed by hand: the key goes only to the Gemini host, never to a redirect target elsewhere; only https.
     */
    async downloadVideo(apiKey: string, uri: string, destinationPath: string): Promise<{ bytes: number; sha256: string }> {
      const context = { call: "video.download", uri: safeUrlForError(uri) };
      let url = uri;
      let response: Response | null = null;
      let lastHostIsGemini = true;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          throw new DomainError({ code: "gemini_unavailable", message: "The video URI is not a valid URL.", details: { ...context, outcome: "answered" } });
        }
        // https only -- plain http only for the configured base itself (a local test server).
        if (parsed.protocol !== "https:" && parsed.origin !== geminiOrigin) {
          throw new DomainError({ code: "gemini_unavailable", message: "The video URI is not https; it was not followed.", details: { ...context, outcome: "answered" } });
        }
        await authorized(context);
        const toGemini = parsed.origin === geminiOrigin;
        lastHostIsGemini = toGemini;
        const headers: Record<string, string> = toGemini ? { "x-goog-api-key": apiKey } : {};
        try {
          response = await fetchImpl(parsed.toString(), { method: "GET", headers, redirect: "manual", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
        } catch (error) {
          throw unavailable(context)("request", error instanceof Error ? error.message : String(error), undefined, error);
        }
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get("location");
          await response.body?.cancel().catch(() => undefined);
          if (!location) throw new DomainError({ code: "gemini_unavailable", message: `The video download redirected (HTTP ${response.status}) without a location.`, details: { ...context, outcome: "answered" } });
          url = new URL(location, parsed).toString();
          response = null;
          continue;
        }
        break;
      }
      if (!response) throw new DomainError({ code: "gemini_unavailable", message: "The video download redirected too many times.", details: { ...context, outcome: "answered" } });
      if (!response.ok || !response.body) {
        let body: unknown = null;
        try {
          const text = await response.text();
          body = text ? JSON.parse(text) : null;
        } catch {
          body = null;
        }
        // A signed storage URL that refuses is not a statement about the API key.
        if (!lastHostIsGemini && (response.status === 401 || response.status === 403)) {
          throw new DomainError({ code: "gemini_unavailable", message: `The video's storage host refused the download (HTTP ${response.status}).`, details: { ...context, outcome: "answered", status: response.status } });
        }
        throw failure({ status: response.status, ok: false, body, retryAfter: null }, context);
      }
      // A JSON answer is a metadata page or an error, never the video (review item 4: it would be saved as video-1.mp4).
      if ((response.headers.get("content-type") ?? "").toLowerCase().includes("application/json")) {
        await response.body.cancel().catch(() => undefined);
        throw new DomainError({ code: "gemini_unavailable", message: "The video download answered with JSON, not a video file.", details: { ...context, outcome: "answered", status: response.status, notAVideo: true } });
      }
      const declared = Number(response.headers.get("content-length") ?? "");
      if (Number.isFinite(declared) && declared > GEMINI_MAX_VIDEO_BYTES) {
        await response.body.cancel().catch(() => undefined);
        throw new DomainError({ code: "gemini_unavailable", message: `The video is ${declared} bytes, over the ${GEMINI_MAX_VIDEO_BYTES}-byte limit.`, details: { ...context, outcome: "answered" } });
      }
      try {
        await mkdir(path.dirname(destinationPath), { recursive: true });
      } catch (error) {
        await response.body.cancel().catch(() => undefined);
        throw error;
      }
      const tmpPath = `${destinationPath}.part`;
      let bytes = 0;
      const hash = createHash("sha256");
      try {
        await rm(tmpPath, { force: true });
        const counting = new Transform({
          transform(chunk: Buffer, _encoding, done) {
            bytes += chunk.length;
            if (bytes > GEMINI_MAX_VIDEO_BYTES) {
              done(new DomainError({ code: "gemini_unavailable", message: `The video passed the ${GEMINI_MAX_VIDEO_BYTES}-byte limit.`, details: { ...context, outcome: "answered" } }));
              return;
            }
            hash.update(chunk);
            done(null, chunk);
          },
        });
        await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>), counting, createWriteStream(tmpPath, { flags: "wx" }));
        await rename(tmpPath, destinationPath);
      } catch (error) {
        await rm(tmpPath, { force: true });
        if (isDomainError(error)) throw error;
        throw unavailable(context)("read", error instanceof Error ? error.message : String(error), response.status, error);
      }
      return { bytes, sha256: hash.digest("hex") };
    },
  };
}

export type GeminiApiClient = ReturnType<typeof createGeminiApiClient>;
