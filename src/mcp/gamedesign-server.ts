/**
 * BL-300 (ADR 0083; owner TG 5919): the GameDesign agent role's MCP server -- ElevenLabs sound effects, and since BL-302 (ADR 0084;
 * owner TG 7063/7075) voice lines in batches the OWNER approves. A closed list of twelve tools; nothing about channels, YouTube or
 * music is registered here, so the role cannot reach them by any name. The sfx path is the Factory Operator's (`elevenlabs-speech`
 * `createSoundJob`, the same switch, key and credit limits), stored under the role's own reserved scope and actor. The voice tools
 * reach only the `gamedesign-voice` role surface (no decision, no stop, no runner), built lazily per call: a module that fails
 * answers `gamedesign_voice_unavailable` and the four sfx tools never touch it (AGENTS.md §M).
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { GamedesignVoiceRoleSurface } from "@/lib/gamedesign-voice";
import { DomainError, isDomainError } from "@/lib/shared-domain";

// The GameDesign API's own version, independent of every other role's. 1.0.0 (BL-300 stage 1) never left its feature branch: it handed
// the file over as base64 inside the tool answer. 1.1.0 (BL-300 stage 2, ADR 0083 §4): gamedesign_sfx_get_file answers metadata and a
// loopback download address instead (no `encoding` / `data`); the bytes come from GET /api/mcp/gamedesign/files/<jobId>. 1.2.0
// (BL-302, ADR 0084, additive): the eight gamedesign_voice_* tools; the files route also serves the role's done speech takes and a
// preview route serves its voices' previews.
export const GAMEDESIGN_API_VERSION = "1.2.0";

/** The download address of a job's file on this server (the same loopback origin and token as the MCP endpoint). */
export function gamedesignDownloadPath(jobId: string): string {
  return `/api/mcp/gamedesign/files/${encodeURIComponent(jobId)}`;
}

/** The download address of a preview of one of the role's voices (the same gate as the files route). */
export function gamedesignPreviewPath(voiceId: string, previewId: string): string {
  return `/api/mcp/gamedesign/voices/${encodeURIComponent(voiceId)}/previews/${encodeURIComponent(previewId)}`;
}

/** The names a file download is logged under on the role's card (a plain GET, not an MCP tool). */
export const GAMEDESIGN_DOWNLOAD_LOG_NAME = "gamedesign_sfx_download";
export const GAMEDESIGN_VOICE_DOWNLOAD_LOG_NAME = "gamedesign_voice_download";
export const GAMEDESIGN_PREVIEW_DOWNLOAD_LOG_NAME = "gamedesign_voice_preview_download";

export const GAMEDESIGN_VOICE_TOOL_NAMES: readonly string[] = [
  "gamedesign_voice_get_status",
  "gamedesign_voice_list",
  "gamedesign_voice_design_submit",
  "gamedesign_voice_pick",
  "gamedesign_voice_batch_submit",
  "gamedesign_voice_batch_get",
  "gamedesign_voice_batch_list",
  "gamedesign_voice_batch_withdraw",
];

/** The role's whole tool list (the endpoint logs any other name as TOOL_NOT_FOUND). */
export const GAMEDESIGN_TOOL_NAMES: readonly string[] = ["gamedesign_sfx_get_status", "gamedesign_sfx_create_job", "gamedesign_sfx_get_job", "gamedesign_sfx_get_file", ...GAMEDESIGN_VOICE_TOOL_NAMES];

export type GamedesignSoundFile = { jobId: string; fileName: string; mimeType: string; bytes: number; sha256: string; data: Buffer };

export type GamedesignVoiceFileMeta = { fileName: string; mimeType: string; bytes: number; sha256: string };

export type GamedesignToolDeps = {
  sounds: {
    /** The ElevenLabs status read (`getStatus`), narrowed by `gamedesignStatusView` before the role sees it. */
    status(): Promise<Record<string, unknown>>;
    create(input: unknown): Promise<Record<string, unknown>>;
    getJob(jobId: string): Promise<Record<string, unknown>>;
    readFile(jobId: string): Promise<GamedesignSoundFile>;
  };
  voice: {
    /** The role's voice surface, built on first use (a failure → `gamedesign_voice_unavailable`; the sfx tools never call it). */
    surface(): Promise<GamedesignVoiceRoleSurface>;
    /** A done speech take's stored file (name, type, size, SHA-256), or null when the job is not a done take of the role. */
    takeMeta(jobId: string): Promise<GamedesignVoiceFileMeta | null>;
  };
  /** The device mutation gate (recovery mode, operation lock), as every Factory write passes it first. */
  assertMutationAllowed(): Promise<void>;
  /** Re-checks the token before each call (a token revoked mid-request stops the next call). */
  reverify(): Promise<void>;
  /** Logs one call (allowed or refused) on the role's card. Best effort. */
  recordCall(entry: { tool: string; outcome: "ok" | "error"; errorCode: string | null; target: string | null }): Promise<void>;
  /** Tells the endpoint the call was logged here (so it does not log it again as refused). */
  noteRecorded(tool: string): void;
  /** This server's loopback origin as the request reached it (e.g. http://127.0.0.1:3000), for the download address. */
  origin: string;
};

type ToolResponse = { content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? (value as Record<string, unknown>) : {});
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/**
 * What the role may know of ElevenLabs (an allowlist): the owner's switch, whether a key exists, the shared credit limits and what is
 * used and left. Never the key hint, other computers' names, prices or models.
 */
export function gamedesignStatusView(status: Record<string, unknown>): Record<string, unknown> {
  const limits = record(status.limits);
  const usage = record(status.usage);
  const account = record(usage.account);
  const monthly = record(status.monthlyLimit);
  const limitChars = num(monthly.limitChars);
  const usedChars = num(monthly.usedChars);
  return {
    enabled: status.enabled === true,
    keyConfigured: status.keyConfigured === true,
    gatewayEnabled: status.gatewayEnabled === true,
    units: "credits",
    creditsPerSecond: 40,
    limits: { maxCreditsPerJob: num(limits.maxCharsPerJob), maxCreditsPerDay: num(limits.maxCharsPerDay), maxCreditsPerMonth: num(limits.maxCharsPerMonth), maxActiveJobs: num(limits.maxActiveJobs) },
    used: { todayCredits: num(account.todayChars) ?? num(usage.todayChars), monthCredits: num(account.monthChars) ?? num(usage.monthChars), activeJobs: num(usage.activeJobs) },
    month: { limitCredits: limitChars, usedCredits: usedChars, leftCredits: limitChars !== null && usedChars !== null ? Math.max(0, limitChars - usedChars) : null, resetAt: typeof monthly.resetAt === "string" ? monthly.resetAt : null },
    outputFormats: Array.isArray(status.outputFormats) ? status.outputFormats : [],
  };
}

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);
const fileNameOf = (value: unknown): string | null => {
  const name = str(value)?.split(/[\\/]/).pop();
  return name ? name : null;
};

/**
 * What the role may know of one of its jobs (an allowlist, ADR 0083 §1): the prompt, params, status, credits and each output's file
 * name, type, size and sha256. Never a price (`estimateUsd`/`costUsd`), an absolute path (`localPath`), the actor or the reserved
 * scope id.
 */
export function gamedesignJobView(job: unknown): Record<string, unknown> {
  const row = record(job);
  const params = record(row.params);
  return {
    jobId: str(row.jobId),
    requestId: str(row.requestId),
    kind: str(row.kind),
    model: str(row.model),
    text: str(row.text),
    params: { durationSeconds: num(params.durationSeconds), promptInfluence: num(params.promptInfluence), loop: params.loop === true, outputFormat: str(params.outputFormat) },
    status: str(row.status),
    chars: num(row.chars),
    chargedChars: num(row.chargedChars),
    outputs: (Array.isArray(row.outputs) ? row.outputs : []).map((entry) => {
      const output = record(entry);
      return { fileName: fileNameOf(output.path) ?? fileNameOf(output.localPath), mimeType: str(output.mimeType), bytes: num(output.bytes), sha256: str(output.sha256), durationSeconds: num(output.durationSeconds) };
    }),
    error: str(row.error),
    errorCode: str(row.errorCode),
    createdAt: str(row.createdAt),
    finishedAt: str(row.finishedAt),
  };
}

/**
 * The role's answer to a create (an allowlist, ADR 0083 §1). A dry run: what it would count and whether it fits, plus the credits used
 * in the same shape as `gamedesignStatusView` -- never the module's `usage` (other computers' names and ids, USD spend) or a price. A
 * made (or replayed) job: `gamedesignJobView`.
 */
export function gamedesignCreateView(answer: Record<string, unknown>): Record<string, unknown> {
  if (answer.dryRun === true) {
    const usage = record(answer.usage);
    const account = record(usage.account);
    const refusal = answer.refusal && typeof answer.refusal === "object" ? record(answer.refusal) : null;
    const limit = refusal ? str(record(refusal.details).limit) : null;
    return {
      dryRun: true,
      credits: num(answer.credits),
      ...(typeof answer.creditsNote === "string" ? { creditsNote: answer.creditsNote } : {}),
      allowed: answer.allowed === true,
      refusal: refusal ? { code: str(refusal.code), message: str(refusal.message), ...(limit ? { details: { limit } } : {}) } : null,
      used: { todayCredits: num(account.todayChars) ?? num(usage.todayChars), monthCredits: num(account.monthChars) ?? num(usage.monthChars), activeJobs: num(usage.activeJobs) },
    };
  }
  return { provider: "elevenlabs", job: gamedesignJobView(answer.job), ...(answer.replayed === true ? { replayed: true } : {}) };
}


// -- BL-302: the voice tools' answers (allowlists, ADR 0084 §7 / plan §3: credits and characters, never USD, an absolute path, the
// ElevenLabs voice id, the actor, the reserved scope id, other computers or the key hint) --------------------------------------------

const pick = (value: unknown, keys: readonly string[]): Record<string, unknown> => {
  const row = record(value);
  return Object.fromEntries(keys.map((key) => [key, row[key] ?? null]));
};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export function gamedesignVoiceStatusView(status: unknown): Record<string, unknown> {
  const row = record(status);
  return {
    elevenlabsEnabled: row.elevenlabsEnabled === true,
    keyConfigured: row.keyConfigured === true,
    limits: pick(row.limits, ["maxCreditsPerJob", "maxCreditsPerDay", "maxCreditsPerMonth", "maxActiveJobs"]),
    used: pick(row.used, ["todayCredits", "monthCredits", "activeJobs"]),
    month: pick(row.month, ["limitCredits", "usedCredits", "leftCredits", "resetAt"]),
    role: pick(row.role, ["voices", "maxVoices", "pendingBatches", "maxPendingBatches"]),
    batchLimits: pick(row.batchLimits, ["maxLines", "maxTakes", "maxTakesPerBatch", "maxLineChars", "maxBatchCredits"]),
    models: list(row.models).filter((m) => typeof m === "string"),
    defaultModel: str(row.defaultModel),
    outputFormats: list(row.outputFormats).filter((f) => typeof f === "string"),
  };
}

export function gamedesignVoiceView(voice: unknown, origin: string): Record<string, unknown> {
  const row = record(voice);
  const voiceId = str(row.voiceId) ?? "";
  return {
    ...pick(row, ["voiceId", "name", "description", "status", "model", "approvedPreviewId", "createdAt"]),
    previews: list(row.previews).map((entry) => {
      const preview = pick(entry, ["previewId", "fileName", "mimeType", "bytes", "sha256", "durationSeconds"]);
      const downloadPath = gamedesignPreviewPath(voiceId, String(preview.previewId ?? ""));
      return { ...preview, downloadPath, downloadUrl: `${origin}${downloadPath}` };
    }),
  };
}

function quoteView(quote: unknown): Record<string, unknown> {
  const row = record(quote);
  return {
    ...pick(row, ["kind", "lines", "takes", "voices", "characters", "credits", "creditsBasis", "model", "outputFormat", "usedToday", "usedThisMonth"]),
    perVoice: list(row.perVoice).map((entry) => pick(entry, ["voiceId", "name", "lines", "characters"])),
    fits: pick(row.fits, ["perJob", "today", "thisMonth"]),
    limits: pick(row.limits, ["maxCreditsPerJob", "maxCreditsPerDay", "maxCreditsPerMonth"]),
  };
}

export function gamedesignBatchView(batch: unknown): Record<string, unknown> {
  const row = record(batch);
  return {
    ...pick(row, ["batchId", "kind", "status", "note", "contentHash", "createdAt", "expiresAt", "pausedReason", "failedReason"]),
    quote: quoteView(row.quote),
    decision: row.decision ? pick(row.decision, ["status", "comment", "at"]) : null,
    progress: pick(row.progress, ["takes", "done", "failed", "cancelled", "pending", "chargedCredits"]),
  };
}

function refusalView(refusal: unknown): Record<string, unknown> | null {
  if (!refusal || typeof refusal !== "object") return null;
  const row = record(refusal);
  const details = record(row.details);
  return { code: str(row.code), message: str(row.message), ...(typeof details.limit === "string" ? { details: pick(details, ["limit", "lineId", "credits", "limitCredits"]) } : {}) };
}

/** A submit's answer: the dry run (quote, hash, whether it may be stored now) or the stored batch (`replayed` for a repeated request id). */
export function gamedesignSubmitView(answer: unknown): Record<string, unknown> {
  const row = record(answer);
  if (row.dryRun === true) return { dryRun: true, allowed: row.allowed === true, refusal: refusalView(row.refusal), quote: quoteView(row.quote), contentHash: str(row.contentHash) };
  return { batch: gamedesignBatchView(row.batch), ...(row.replayed === true ? { replayed: true } : {}) };
}

const TAKE_KEYS = ["lineId", "take", "status", "jobId", "voiceId", "credits", "chargedCredits", "errorCode"] as const;

function success(payload: Record<string, unknown>): ToolResponse {
  return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
}

const MUTATION_GATE_CODES = new Set(["operation_lock_held", "device_in_recovery_mode"]);

function errorShape(error: unknown): { code: string; message: string; details?: unknown } {
  if (isDomainError(error)) return { code: error.code, message: error.message, details: error.details };
  if (error instanceof Error && MUTATION_GATE_CODES.has(String((error as { code?: unknown }).code))) return { code: String((error as { code?: unknown }).code), message: error.message };
  console.error(`[gamedesign-mcp] tool failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  return { code: "internal_error", message: "internal error" };
}

const jobIdInput = z.object({ jobId: z.string().min(1).max(80) }).strict();
// The role names no channel and no video: the server sets the role's own scope. The module validates every field and its range again.
const createInput = z
  .object({
    text: z.string().min(1).max(1000),
    durationSeconds: z.number().optional(),
    promptInfluence: z.number().optional(),
    loop: z.boolean().optional(),
    outputFormat: z.string().min(1).max(40).optional(),
    requestId: z.string().min(1).max(120).optional(),
    dryRun: z.boolean().optional(),
  })
  .strict();


// The voice tools' inputs: shapes only (strict: no field takes audio, a file, a URL, a channel or a video); the module validates every
// field and its range again (`gamedesign-voice/schemas.ts`), so its refusals are the authoritative ones.
const optionalText = (max: number) => z.string().max(max).optional();
const voiceDesignInput = z
  .object({
    voices: z.array(z.object({ name: z.string().max(200), description: z.string().max(2000), previewText: optionalText(2000) }).strict()).max(20),
    model: optionalText(80),
    note: optionalText(2000),
    requestId: optionalText(200),
    dryRun: z.boolean().optional(),
  })
  .strict();
const voiceBatchInput = z
  .object({
    lines: z.array(z.object({ lineId: z.string().max(80), voiceId: z.string().max(200), text: z.string().max(2000) }).strict()).max(1000),
    takes: z.number().optional(),
    model: optionalText(80),
    outputFormat: optionalText(40),
    voiceSettings: z.object({ stability: z.number().optional(), similarityBoost: z.number().optional(), style: z.number().optional(), speed: z.number().optional(), useSpeakerBoost: z.boolean().optional() }).strict().optional(),
    seed: z.number().optional(),
    note: optionalText(2000),
    requestId: optionalText(200),
    dryRun: z.boolean().optional(),
  })
  .strict();
const batchIdInput = z.object({ batchId: z.string().min(1).max(80) }).strict();
const voicePickInput = z.object({ voiceId: z.string().min(1).max(200), previewId: z.string().min(1).max(10) }).strict();
const voiceListInput = z.object({ status: z.enum(["draft", "approved", "archived"]).optional() }).strict();
const batchListInput = z.object({ status: z.string().max(40).optional(), limit: z.number().optional() }).strict();

const BATCH_SHAPE =
  "Batch: { batchId (gdb_...), kind: design | speech, status: pending_approval | approved | rendering | paused | done | done_with_errors | stopped | expired_unsent | failed | rejected | withdrawn | expired, note, quote { kind, lines, takes, voices, characters, credits (1 credit per character, an upper bound), creditsBasis, perVoice [{ voiceId, name, lines, characters }], model, outputFormat, fits { perJob, today, thisMonth }, usedToday, usedThisMonth, limits }, contentHash (what the owner approves; display only), createdAt, expiresAt (the owner's answer is due by then: 72 h), decision { status, comment, at } | null, progress { takes, done, failed, cancelled, pending, chargedCredits }, pausedReason (per_job | per_day | per_month | active_jobs | elevenlabs_disabled | elevenlabs_key_missing: resumes by itself within 7 days of the approval) | null, failedReason | null }";
const VOICE_SHAPE =
  "Voice: { voiceId, name, description, status: draft | approved | archived, model, previews: [{ previewId (p1-p3), fileName, mimeType, bytes, sha256, durationSeconds, downloadPath, downloadUrl }], approvedPreviewId, createdAt }";
const DOWNLOAD_NOTE =
  "Download a file yourself, never through an answer: curl -sf -H \"Authorization: Bearer $YTM_GAMEDESIGN_TOKEN\" -o <your file> <downloadUrl> (the same token as this endpoint), then check sha256 (shasum -a 256).";
const SUBMIT_REFUSALS =
  "Refusals: validation_failed, elevenlabs_disabled (the owner's ElevenLabs switch; it governs voice work too), elevenlabs_key_missing, elevenlabs_limit_exceeded (details.limit per_job + lineId, or per_month when the batch alone is over the month), gamedesign_batch_too_large, gamedesign_pending_limit (10 batches already wait), gamedesign_batch_request_exists (same requestId, other content), gamedesign_voice_unavailable, operation_lock_held / device_in_recovery_mode.";

const JOB_SHAPE =
  "Job: { jobId (el_...), requestId, kind: sfx, model, text (your prompt), params { durationSeconds, promptInfluence, loop, outputFormat }, status: queued | submitting | running | done | failed, chars (credits reserved or counted), chargedChars, outputs: [{ fileName, mimeType, bytes, sha256, durationSeconds }] when done, error, errorCode, createdAt, finishedAt }";

export function createGamedesignMcpServer(deps: GamedesignToolDeps): McpServer {
  const server = new McpServer({ name: "youtube-operations-manager-gamedesign", version: GAMEDESIGN_API_VERSION });

  function register<T extends z.ZodRawShape>(name: string, description: string, input: z.ZodObject<T>, run: (args: z.infer<z.ZodObject<T>>) => Promise<{ payload: Record<string, unknown>; target?: string | null }>) {
    server.registerTool(name, { description, inputSchema: input } as never, (async (args: unknown) => {
      const named = record(args).jobId ?? record(args).batchId ?? record(args).voiceId;
      const target = typeof named === "string" ? named.slice(0, 80) : null;
      let response: ToolResponse;
      let outcome: { outcome: "ok" | "error"; errorCode: string | null; target: string | null };
      try {
        await deps.reverify();
        const parsed = input.parse(args);
        const result = await run(parsed);
        response = success(result.payload);
        outcome = { outcome: "ok", errorCode: null, target: result.target ?? target };
      } catch (error) {
        const shape = error instanceof z.ZodError ? { code: "validation_failed", message: error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ") } : errorShape(error);
        response = { content: [{ type: "text", text: JSON.stringify({ ok: false, error: shape }) }], isError: true };
        outcome = { outcome: "error", errorCode: shape.code, target };
      }
      deps.noteRecorded(name);
      await deps.recordCall({ tool: name, ...outcome }).catch(() => undefined);
      return response;
    }) as never);
  }

  register(
    "gamedesign_sfx_get_status",
    `ElevenLabs sound effects: what you may do now (${GAMEDESIGN_API_VERSION}). {} -> { enabled (the owner's ElevenLabs switch), keyConfigured, gatewayEnabled, units: credits, creditsPerSecond (40), limits: { maxCreditsPerJob, maxCreditsPerDay, maxCreditsPerMonth, maxActiveJobs } (the owner's, shared with every other user of the key), used: { todayCredits, monthCredits, activeJobs }, month: { limitCredits, usedCredits, leftCredits, resetAt }, outputFormats }. Read-only.`,
    z.object({}).strict(),
    async () => ({ payload: gamedesignStatusView(await deps.sounds.status()) })
  );

  register(
    "gamedesign_sfx_create_job",
    `ONE sound effect through ElevenLabs Sound Effects, PAID from the owner's credits: { text (the sound, e.g. 'soft felt ding, short, warm'; <= 1000 characters), durationSeconds? (0.5-30; omitted: ElevenLabs picks it and 1,200 credits are reserved until it finishes), promptInfluence? (0-1, default 0.3), loop? (a seamless loop), outputFormat? (mp3_44100_128 default | mp3_44100_192 | mp3_44100_96 | mp3_44100_64 | pcm_24000 | pcm_44100 | pcm_48000 saved as WAV), requestId? (yours: the same id with the same request returns the first job; other content: elevenlabs_request_exists), dryRun? (true: { dryRun, credits, creditsNote?, allowed, refusal: { code, message, details? { limit } } | null, used: { todayCredits, monthCredits, activeJobs } } only, nothing sent) } -> { provider: 'elevenlabs', job, replayed? } (status queued; sent within seconds). Credits: 40 per second. Then poll gamedesign_sfx_get_job and download the file as gamedesign_sfx_get_file says. Refusals: elevenlabs_disabled (the owner's switch), elevenlabs_key_missing, elevenlabs_limit_exceeded (details.limit per_job | per_day | per_month | active_jobs), validation_failed, operation_lock_held / device_in_recovery_mode. Terms (ElevenLabs): use the sounds inside your own work, never as a standalone sound library for others. ${JOB_SHAPE}`,
    createInput,
    async (args) => {
      if (!args.dryRun) await deps.assertMutationAllowed();
      const answer = gamedesignCreateView(await deps.sounds.create(args));
      return { payload: answer, target: typeof record(answer.job).jobId === "string" ? String(record(answer.job).jobId) : null };
    }
  );

  register(
    "gamedesign_sfx_get_job",
    `One of YOUR sound-effect jobs by jobId -> { job }. Another role's or channel's job, or an unknown id: elevenlabs_job_not_found. Read-only. ${JOB_SHAPE}`,
    jobIdInput,
    async (args) => ({ payload: { job: gamedesignJobView((await deps.sounds.getJob(args.jobId)).job) }, target: args.jobId })
  );

  register(
    "gamedesign_sfx_get_file",
    "Where to download the finished audio file of one of YOUR done sound-effect jobs: { jobId } -> { jobId, fileName (sfx-1.mp3 | sfx-1.wav), mimeType, bytes, sha256, downloadPath (/api/mcp/gamedesign/files/<jobId>), downloadUrl (the same on this server) }. Download it yourself, never by copying bytes through this answer: curl -sf -H \"Authorization: Bearer $YTM_GAMEDESIGN_TOKEN\" -o <your file> <downloadUrl> (the same token as this endpoint, read from your environment; the answer is the raw file with its Content-Type), then check sha256 (shasum -a 256). Files over 4 MiB (4194304 bytes) are refused with elevenlabs_file_too_large (ask for a shorter sound or an mp3 format). Refusals (here and on the download): elevenlabs_job_not_found (not yours or unknown), elevenlabs_job_not_done (still running or failed), elevenlabs_file_too_large, elevenlabs_output_failed (the file is gone). Read-only.",
    jobIdInput,
    async (args) => {
      const file = await deps.sounds.readFile(args.jobId);
      const downloadPath = gamedesignDownloadPath(file.jobId);
      return { payload: { jobId: file.jobId, fileName: file.fileName, mimeType: file.mimeType, bytes: file.bytes, sha256: file.sha256, downloadPath, downloadUrl: `${deps.origin}${downloadPath}` }, target: args.jobId };
    }
  );

  // -- BL-302: voice lines in batches the OWNER approves (ADR 0084). Every paid call is made by the server's runner, only for a batch
  // the owner approved in the Web UI; no tool here approves, stops or starts one. ------------------------------------------------

  async function voice(): Promise<GamedesignVoiceRoleSurface> {
    try {
      return await deps.voice.surface();
    } catch (error) {
      if (isDomainError(error) && error.code === "gamedesign_voice_unavailable") throw error;
      throw new DomainError({ code: "gamedesign_voice_unavailable", message: "GameDesign voice work is not available on this server right now." });
    }
  }

  register(
    "gamedesign_voice_get_status",
    `Voice lines: what you may do now (${GAMEDESIGN_API_VERSION}). {} -> { elevenlabsEnabled (the owner's ElevenLabs switch: it governs voice work too), keyConfigured, limits { maxCreditsPerJob (each take, one line), maxCreditsPerDay, maxCreditsPerMonth, maxActiveJobs } (the owner's, shared with every other user of the key), used { todayCredits, monthCredits, activeJobs }, month { limitCredits, usedCredits, leftCredits, resetAt }, role { voices (saved), maxVoices, pendingBatches, maxPendingBatches }, batchLimits { maxLines, maxTakes (per line), maxTakesPerBatch, maxLineChars, maxBatchCredits }, models, defaultModel, outputFormats (mp3 only) }. Read-only.`,
    z.object({}).strict(),
    async () => ({ payload: gamedesignVoiceStatusView(await (await voice()).getStatus()) })
  );

  register(
    "gamedesign_voice_list",
    `YOUR designed voices: { status? (draft | approved | archived; omitted: draft and approved) } -> { voices }. A draft voice has three previews to listen to (${DOWNLOAD_NOTE}); pick one with gamedesign_voice_pick before a speech batch may name it. Read-only. ${VOICE_SHAPE}`,
    voiceListInput,
    async (args) => {
      const answer = record(await (await voice()).listVoices(args));
      return { payload: { voices: list(answer.voices).map((v) => gamedesignVoiceView(v, deps.origin)) } };
    }
  );

  register(
    "gamedesign_voice_design_submit",
    `Ask the OWNER to approve designing new voices from text descriptions (ElevenLabs Voice Design; PAID: each voice's preview text in characters, three previews per voice). { voices: [{ name (unique among your voices), description (10-1000: the voice in words), previewText? (100-500 characters spoken in the previews; omitted: a default text) }] (1-5), note? (for the owner, <= 500), requestId? (the same id with the same content returns the first batch), dryRun? (true: { dryRun, allowed, refusal, quote, contentHash } only, nothing stored) } -> { batch, replayed? } with status pending_approval. NOTHING is sent until the owner approves it in YT Manager; then each voice appears in gamedesign_voice_list as a draft with three previews. Poll gamedesign_voice_batch_get. ${SUBMIT_REFUSALS} ${BATCH_SHAPE}`,
    voiceDesignInput,
    async (args) => {
      if (!args.dryRun) await deps.assertMutationAllowed();
      const answer = gamedesignSubmitView(await (await voice()).submitDesign(args));
      return { payload: answer, target: str(record(answer.batch).batchId) };
    }
  );

  register(
    "gamedesign_voice_pick",
    `Keep one preview of YOUR draft voice: { voiceId, previewId (p1 | p2 | p3) } -> { voice } now approved (a speech batch may name it). Free in credits, but it saves the voice in the owner's ElevenLabs account and takes one of its shared voice slots: the limit is 10 saved voices for you (archived ones count); only the owner can change it, ask him. Refusals: voice_not_found (not yours), voice_invalid_state (not a draft), gamedesign_voice_slots_ceiling, elevenlabs_disabled, elevenlabs_key_missing, elevenlabs_unavailable (e.g. the account has no free slot), gamedesign_voice_unavailable, operation_lock_held / device_in_recovery_mode. ${VOICE_SHAPE}`,
    voicePickInput,
    async (args) => {
      await deps.assertMutationAllowed();
      const answer = record(await (await voice()).pick(args));
      return { payload: { voice: gamedesignVoiceView(answer.voice, deps.origin) }, target: args.voiceId };
    }
  );

  register(
    "gamedesign_voice_batch_submit",
    `Ask the OWNER to approve voicing lines with YOUR approved voices (ElevenLabs text to speech; PAID: each take counts its line's characters as credits). { lines: [{ lineId (1-40 of A-Z a-z 0-9 . _ -, unique), voiceId (an approved voice of yours), text (1-500 characters; audio tags such as [whispers] count) }] (1-300), takes? (1-3 per line, default 1), model? (gamedesign_voice_get_status models), outputFormat? (mp3 only), voiceSettings? { stability, similarityBoost, style (0-1), speed (0.7-1.2), useSpeakerBoost }, seed? (0-4294967295; take n uses seed + n - 1), note? (for the owner), requestId?, dryRun? (true: { dryRun, allowed, refusal, quote, contentHash } only, nothing stored) } -> { batch, replayed? } with status pending_approval. NOTHING is sent until the owner approves this exact batch and price in YT Manager; it cannot be edited (a change is a new batch). After the approval the server voices it take by take within the owner's limits (a take over a limit pauses the batch until it fits); poll gamedesign_voice_batch_get and download each done take. ${SUBMIT_REFUSALS} Also voice_not_approved (a draft, archived or unknown voice). ${BATCH_SHAPE}`,
    voiceBatchInput,
    async (args) => {
      if (!args.dryRun) await deps.assertMutationAllowed();
      const answer = gamedesignSubmitView(await (await voice()).submitSpeech(args));
      return { payload: answer, target: str(record(answer.batch).batchId) };
    }
  );

  register(
    "gamedesign_voice_batch_get",
    `One of YOUR batches: { batchId } -> { batch, takes: [{ lineId (design: d1-d5), take, status: pending | sending | created | done | failed | unknown_outcome | cancelled, jobId, voiceId (design: the new voice), credits, chargedCredits, errorCode, and for a done speech take fileName, mimeType, bytes, sha256, downloadPath, downloadUrl }] }. ${DOWNLOAD_NOTE} A failed or cancelled take is never sent again by this batch: voicing it is a new batch. Another role's or an unknown batch: gamedesign_batch_not_found. Read-only. ${BATCH_SHAPE}`,
    batchIdInput,
    async (args) => {
      const answer = record(await (await voice()).getBatch(args));
      const batch = gamedesignBatchView(answer.batch);
      const takes = await Promise.all(
        list(answer.takes).map(async (entry) => {
          const take = pick(entry, TAKE_KEYS);
          const jobId = str(take.jobId);
          const file = batch.kind === "speech" && take.status === "done" && jobId ? await deps.voice.takeMeta(jobId) : null;
          if (!file || !jobId) return take;
          const downloadPath = gamedesignDownloadPath(jobId);
          return { ...take, fileName: file.fileName, mimeType: file.mimeType, bytes: file.bytes, sha256: file.sha256, downloadPath, downloadUrl: `${deps.origin}${downloadPath}` };
        })
      );
      return { payload: { batch, takes }, target: args.batchId };
    }
  );

  register(
    "gamedesign_voice_batch_list",
    `YOUR batches, newest first: { status?, limit? (1-50, default 20) } -> { batches } (no takes; gamedesign_voice_batch_get for those). Read-only. ${BATCH_SHAPE}`,
    batchListInput,
    async (args) => ({ payload: { batches: list(record(await (await voice()).listBatches(args)).batches).map(gamedesignBatchView) } })
  );

  register(
    "gamedesign_voice_batch_withdraw",
    `Withdraw one of YOUR batches: { batchId } -> { batch }. Before the owner's answer: withdrawn (he can no longer approve it). After the approval: stopped -- no new take is sent, takes not yet sent are cancelled (nothing charged), takes already sent finish and count. Refusals: gamedesign_batch_not_found, gamedesign_batch_invalid_state (already finished, rejected or expired), gamedesign_voice_unavailable, operation_lock_held / device_in_recovery_mode. ${BATCH_SHAPE}`,
    batchIdInput,
    async (args) => {
      await deps.assertMutationAllowed();
      return { payload: { batch: gamedesignBatchView(record(await (await voice()).withdraw(args)).batch) }, target: args.batchId };
    }
  );

  return server;
}
