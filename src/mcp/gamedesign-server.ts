/**
 * BL-300 (ADR 0083; owner TG 5919): the GameDesign agent role's MCP server -- ElevenLabs sound effects ONLY. A closed list of four
 * tools; nothing about channels, YouTube, speech, music or voices is registered here, so the role cannot reach them by any name. The
 * paid path is the Factory Operator's (`elevenlabs-speech` `createSoundJob`, the same switch, key and credit limits), with the job
 * stored under the role's own reserved scope and actor; the role sees only the jobs it made.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { isDomainError } from "@/lib/shared-domain";

// The GameDesign API's own version, independent of every other role's. 1.0.0 (BL-300 stage 1) never left its feature branch: it handed
// the file over as base64 inside the tool answer. 1.1.0 (BL-300 stage 2, ADR 0083 §4): gamedesign_sfx_get_file answers metadata and a
// loopback download address instead (no `encoding` / `data`); the bytes come from GET /api/mcp/gamedesign/files/<jobId>.
export const GAMEDESIGN_API_VERSION = "1.1.0";

/** The download address of a job's file on this server (the same loopback origin and token as the MCP endpoint). */
export function gamedesignDownloadPath(jobId: string): string {
  return `/api/mcp/gamedesign/files/${encodeURIComponent(jobId)}`;
}

/** The name a file download is logged under on the role's card (it is a plain GET, not an MCP tool). */
export const GAMEDESIGN_DOWNLOAD_LOG_NAME = "gamedesign_sfx_download";

/** The role's whole tool list (the endpoint logs any other name as TOOL_NOT_FOUND). */
export const GAMEDESIGN_TOOL_NAMES: readonly string[] = ["gamedesign_sfx_get_status", "gamedesign_sfx_create_job", "gamedesign_sfx_get_job", "gamedesign_sfx_get_file"];

export type GamedesignSoundFile = { jobId: string; fileName: string; mimeType: string; bytes: number; sha256: string; data: Buffer };

export type GamedesignToolDeps = {
  sounds: {
    /** The ElevenLabs status read (`getStatus`), narrowed by `gamedesignStatusView` before the role sees it. */
    status(): Promise<Record<string, unknown>>;
    create(input: unknown): Promise<Record<string, unknown>>;
    getJob(jobId: string): Promise<Record<string, unknown>>;
    readFile(jobId: string): Promise<GamedesignSoundFile>;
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

const JOB_SHAPE =
  "Job: { jobId (el_...), requestId, kind: sfx, model, text (your prompt), params { durationSeconds, promptInfluence, loop, outputFormat }, status: queued | submitting | running | done | failed, chars (credits reserved or counted), chargedChars, outputs: [{ fileName, mimeType, bytes, sha256, durationSeconds }] when done, error, errorCode, createdAt, finishedAt }";

export function createGamedesignMcpServer(deps: GamedesignToolDeps): McpServer {
  const server = new McpServer({ name: "youtube-operations-manager-gamedesign", version: GAMEDESIGN_API_VERSION });

  function register<T extends z.ZodRawShape>(name: string, description: string, input: z.ZodObject<T>, run: (args: z.infer<z.ZodObject<T>>) => Promise<{ payload: Record<string, unknown>; target?: string | null }>) {
    server.registerTool(name, { description, inputSchema: input } as never, (async (args: unknown) => {
      const target = typeof record(args).jobId === "string" ? String(record(args).jobId).slice(0, 80) : null;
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

  return server;
}
