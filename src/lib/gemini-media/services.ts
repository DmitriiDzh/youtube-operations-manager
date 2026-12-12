import { createHash } from "node:crypto";
import path from "node:path";
import type { DeviceSecretSlot } from "@/lib/device-secrets";
import type { GeminiApiClient } from "@/lib/media-gateway";
import type { GeminiMediaJobStatusValue, StoredGeminiMediaJob } from "@/lib/db";
import {
  DEFAULT_GEMINI_MEDIA_SETTINGS,
  DomainError,
  GEMINI_ACTIVE_STATUSES,
  GEMINI_INPUT_EXTENSIONS,
  GEMINI_LIMITS,
  GEMINI_PRICES_AS_OF,
  isDomainError,
  geminiJobNotFound,
  ownEntry,
  resolveGeminiVideoModel,
  type GeminiCostBasis,
  type GeminiImageParams,
  type GeminiInputRole,
  type GeminiJobInput,
  type GeminiJobOutput,
  type GeminiJobStatus,
  type GeminiJobView,
  type GeminiKeyView,
  type GeminiLimitName,
  type GeminiMediaSettings,
  type GeminiPeerSpendReport,
  type GeminiRefusal,
  type GeminiSpend,
  type GeminiStoryboardGate,
  type GeminiStoryboardLink,
  type GeminiVideoLink,
  type GeminiVideoParams,
  type GeminiSpeechParams,
  type GeminiVoiceDesignParams,
  type GeminiVoiceResolver,
  type GeminiJobParams,
  GEMINI_SPEECH,
} from "./contracts";
import { audioFileOf } from "@/lib/shared-audio";
import { accountWideSpend, geminiKeyFingerprint } from "./account";
import { readImageHeader } from "@/lib/shared-image-header";
import { estimateImageUsd, estimateSpeechUsd, estimateVideoUsd, imageOutputsForEstimate, modelCatalog, speechCostFloor, speechCostFromUsage } from "./pricing";
import {
  checkImageInputSizes,
  checkJobRules,
  checkSpeechJobRules,
  createJobInputSchema,
  createSpeechJobInputSchema,
  designVoiceInputSchema,
  getJobsInputSchema,
  parseWithSchema,
  setKeyInputSchema,
  updateSettingsInputSchema,
  type CreateJobInput,
  type CreateSpeechJobInput,
} from "./schemas";

// BL-174 (GEMINI_MEDIA_PLAN.md §2.2–§2.7): the key, the owner's settings and limits, the spend, and job creation / reads.
// The worker that runs jobs is `./worker.ts` (same dependencies). Pure logic over injected ports; `./index.ts` wires the
// real database, gateway, file system and key file.

export type GeminiStore = {
  getSettingsJson(): Promise<string | null>;
  setSettingsJson(json: string): Promise<void>;
  insertJob(row: StoredGeminiMediaJob): Promise<boolean>;
  getJob(jobId: string): Promise<StoredGeminiMediaJob | null>;
  getJobByRequest(createdBy: string, requestId: string): Promise<StoredGeminiMediaJob | null>;
  listJobs(filter: { channelId?: string; statuses?: readonly GeminiMediaJobStatusValue[]; createdSince?: Date; storyboardId?: string; kinds?: readonly StoredGeminiMediaJob["kind"][]; limit: number }): Promise<StoredGeminiMediaJob[]>;
  updateJob(jobId: string, fromStatus: GeminiMediaJobStatusValue, set: Partial<StoredGeminiMediaJob>): Promise<boolean>;
};

export type GeminiApiPort = Pick<GeminiApiClient, "checkKey" | "generateImage" | "generateVideo" | "downloadVideo"> & Partial<Pick<GeminiApiClient, "generateSpeech" | "designVoice" | "generateNb3Image">>;

export type ResolvedInputFile = { path: string; bytes: number; identity?: { dev: number; ino: number } };

export type GeminiWorkspacePort = {
  /** The channel's real `99 Data Exchange/From YTM` folder (created if missing); `gemini_workspace_unavailable` otherwise. */
  resolveOutputRoot(channelId: string): Promise<string>;
  /** A file named relative to the channel's `Sent to YTM`, proven contained; `gemini_input_unavailable` otherwise. */
  resolveInput(channelId: string, relativePath: string): Promise<ResolvedInputFile>;
};

export type GeminiFilesPort = {
  /** Reads the file it was given, refusing one swapped in since it was resolved (dev/ino) or larger than `maxBytes`. */
  readInput(file: ResolvedInputFile, maxBytes: number): Promise<Buffer>;
  /** Writes through `<path>.part` + rename (creating the folder); returns the size and SHA-256 of what was written. */
  writeOutput(filePath: string, data: Buffer): Promise<{ bytes: number; sha256: string }>;
  writeManifest(filePath: string, manifest: unknown): Promise<void>;
};

export type GeminiMediaDeps = {
  store: GeminiStore;
  api: GeminiApiPort;
  /** BL-199 (ADR 0042): the Gemini key's slot in this computer's shared secret store (hint: the key's last 4 characters). */
  secret: DeviceSecretSlot;
  workspace: GeminiWorkspacePort;
  files: GeminiFilesPort;
  assets: {
    register(input: { channelId: string; assetType: "generated_image" | "generated_video" | "generated_audio"; referenceKind: "local_path"; referenceValue: string; title: string; provenance: Record<string, unknown> }): Promise<{ assetId: string }>;
    findByLocalPath(channelId: string, localPath: string): Promise<{ assetId: string } | null>;
  };
  device(): Promise<{ deviceId: string | null; hostname: string | null }>;
  /** A job is only for a channel connected on this computer (the ones `factory_list_channels` shows). */
  isChannelConnected(channelId: string): Promise<boolean>;
  isGatewayEnabled(): Promise<boolean>;
  clock: { now(): Date };
  generateId(): string;
  /** Serializes job creation process-wide (held on `globalThis` by `./index.ts`): two creates never both pass a limit. */
  withCreateLock<T>(run: () => Promise<T>): Promise<T>;
  /** BL-184 stage 2: no first/last-frame video from two different images without an approved storyboard (ADR 0038 §4). */
  storyboardGate: GeminiStoryboardGate;
  /** BL-194: which video a job is made for (absent: jobs are not linked to videos here, and a `videoNumber` is refused). */
  videoLink?: GeminiVideoLink;
  /**
   * BL-193 (ADR 0039): the other computers' latest Gemini spend reports (the sync-gateway `gemini-spend` family). Absent = no other
   * computer is known (tests); a read that fails counts the others as 0 and is logged, as RunPod's shared cap does (ADR 0028 §5).
   */
  peerSpendReports?(): Promise<GeminiPeerSpendReport[]>;
  /** BL-236 (ADR 0057): the channel's voice registry (absent: speech jobs are refused, `voice_registry_unavailable`). */
  voices?: GeminiVoiceResolver;
  log?(line: string): void;
};

/** BL-236: what a paid voice design gives back to the voice registry -- Google's voice id and its sample as a file to keep. */
export type GeminiDesignedVoice = {
  jobId: string;
  providerVoiceId: string;
  sample: { data: Buffer; extension: string; mimeType: string; sampleRateHz: number | null; durationSeconds: number | null };
  costUsd: number;
};

/** The model a voice design is priced at (Google names none for `POST /v1beta/voices`; the dearer speech model, never under-counted). */
export const GEMINI_VOICE_DESIGN_PRICE_MODEL = "gemini-3.8-flash-tts";

const round4 = (value: number) => Math.round(value * 10_000) / 10_000;

function startOfLocalDay(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

function startOfLocalMonth(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), 1);
}

function parseJson<T>(text: string | null, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/** Forgiving per field (like the media settings): a bad stored value falls back to its own default only. */
export function settingsFromJson(json: string | null): GeminiMediaSettings {
  const stored = parseJson<Record<string, unknown>>(json, {});
  const settings: GeminiMediaSettings = { ...DEFAULT_GEMINI_MEDIA_SETTINGS };
  for (const key of Object.keys(DEFAULT_GEMINI_MEDIA_SETTINGS) as Array<keyof GeminiMediaSettings>) {
    const parsed = updateSettingsInputSchema.safeParse({ [key]: stored[key] });
    if (parsed.success && parsed.data[key] !== undefined) (settings as Record<string, unknown>)[key] = parsed.data[key];
  }
  return settings;
}

export function jobView(row: StoredGeminiMediaJob): GeminiJobView {
  return {
    jobId: row.jobId,
    channelId: row.channelId,
    requestId: row.requestId ?? null,
    kind: row.kind,
    model: row.model,
    prompt: row.prompt,
    params: parseJson<GeminiJobParams>(row.paramsJson, { size: "", aspectRatio: "" }),
    inputs: parseJson<GeminiJobInput[]>(row.inputsJson, []),
    status: row.status,
    estimateUsd: row.estimateUsd,
    costUsd: row.costUsd ?? null,
    costBasis: (row.costBasis as GeminiCostBasis | null) ?? null,
    outputs: parseJson<GeminiJobOutput[]>(row.outputsJson, []),
    error: row.error ?? null,
    errorCode: row.errorCode ?? null,
    attempts: row.attempts,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    submittedAt: row.submittedAt ? row.submittedAt.toISOString() : null,
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
    storyboard: row.storyboardId && row.segmentId && row.storyboardVersion !== null ? { storyboardId: row.storyboardId, versionNumber: row.storyboardVersion, segmentId: row.segmentId } : null,
    video: row.video ?? null,
  };
}

/** What a job asks for, independent of when it was asked: the idempotency check of a repeated `requestId`. */
function requestHash(input: CreateJobInput): string {
  const canonical =
    input.kind === "image"
      ? {
          channelId: input.channelId,
          kind: input.kind,
          model: input.model,
          prompt: input.prompt,
          size: input.image?.size,
          aspectRatio: input.image?.aspectRatio,
          images: input.image?.inputs?.images ?? [],
          // BL-194: only when given, so a job asked for before video numbers keeps its hash.
          ...(input.videoNumber ? { videoNumber: input.videoNumber } : {}),
          // BL-299: likewise only when given (Nano Banana 3), so every earlier request keeps its hash.
          ...(input.image?.task !== undefined ? { task: input.image.task } : {}),
          ...(input.image?.background !== undefined ? { background: input.image.background } : {}),
          ...(input.image?.mimeType !== undefined ? { mimeType: input.image.mimeType } : {}),
          ...(input.image?.thinkingLevel !== undefined ? { thinkingLevel: input.image.thinkingLevel } : {}),
          ...(input.image?.inputs?.baseImage !== undefined ? { baseImage: input.image.inputs.baseImage, mask: input.image.inputs.mask ?? null } : {}),
        }
      : {
          channelId: input.channelId,
          kind: input.kind,
          model: input.model,
          prompt: input.prompt,
          resolution: input.video?.resolution,
          aspectRatio: input.video?.aspectRatio,
          durationSeconds: input.video?.durationSeconds,
          personGeneration: input.video?.personGeneration ?? null,
          firstFrame: input.video?.inputs?.firstFrame ?? null,
          lastFrame: input.video?.inputs?.lastFrame ?? null,
          referenceImages: input.video?.inputs?.referenceImages ?? [],
          // BL-184: only when given, so a job asked for before the storyboards keeps its hash (a replay still matches).
          ...(input.storyboardId ? { storyboardId: input.storyboardId, segmentId: input.segmentId } : {}),
          ...(input.videoNumber ? { videoNumber: input.videoNumber } : {}),
        };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/** BL-236: what a speech take asks for (the voice as GIVEN, so a retry with the same words matches), independent of when. */
function speechRequestHash(input: CreateSpeechJobInput): string {
  const canonical = {
    channelId: input.channelId,
    kind: "speech",
    model: input.model,
    voice: input.voice,
    text: input.text,
    style: input.style ?? null,
    ...(input.videoNumber ? { videoNumber: input.videoNumber } : {}),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/** The inputs a create names, in a fixed order, with their roles. */
export function namedInputs(input: { kind: string; image?: CreateJobInput["image"]; video?: CreateJobInput["video"] }): Array<{ role: GeminiInputRole; path: string }> {
  if (input.kind !== "image" && input.kind !== "video") return []; // BL-236: speech names no file (text only)
  if (input.kind === "image") {
    // BL-299: a mask edit's base image and mask first (Google's sample order: base, mask, then the prompt), then the references.
    const inputs = input.image?.inputs ?? {};
    return [
      ...(inputs.baseImage !== undefined ? [{ role: "base_image" as const, path: inputs.baseImage }] : []),
      ...(inputs.mask !== undefined ? [{ role: "mask" as const, path: inputs.mask }] : []),
      ...(inputs.images ?? []).map((p) => ({ role: "image" as const, path: p })),
    ];
  }
  const inputs = input.video?.inputs ?? {};
  return [
    ...(inputs.firstFrame ? [{ role: "first_frame" as const, path: inputs.firstFrame }] : []),
    ...(inputs.lastFrame ? [{ role: "last_frame" as const, path: inputs.lastFrame }] : []),
    ...(inputs.referenceImages ?? []).map((p) => ({ role: "reference" as const, path: p })),
  ];
}

export function createGeminiMediaServices(deps: GeminiMediaDeps) {
  const now = () => deps.clock.now();

  /** BL-194: the video a new job is made for (see `GeminiVideoLink`); without the port a given number is refused. */
  async function resolveVideo(input: { channelId: string; videoNumber: string | null; storyboardId: string | null }): Promise<string | null> {
    if (deps.videoLink) return deps.videoLink.resolve(input);
    if (input.videoNumber) throw new DomainError({ code: "video_not_found", message: "Video numbers are not available on this server", details: { videoNumber: input.videoNumber } });
    return null;
  }

  function inputUnavailable(relativePath: string, reason: string): DomainError {
    return new DomainError({ code: "gemini_input_unavailable", message: `Input ${relativePath}: ${reason}`, details: { path: relativePath, reason } });
  }

  async function getSettings(): Promise<GeminiMediaSettings> {
    return settingsFromJson(await deps.store.getSettingsJson());
  }

  /** "configured" = a key stored AND readable on this computer (ADR 0042 §4: a row with a missing key file is not configured). */
  async function keyView(): Promise<GeminiKeyView> {
    const [state, info] = await Promise.all([deps.secret.state(), deps.secret.info()]);
    if (!info) return { configured: false, keyHint: null, status: null, verifiedAt: null, updatedAt: null };
    const status = info.status === "ok" || info.status === "payment_required" ? info.status : null;
    return {
      configured: state === "set",
      keyHint: info.hints.keyHint ?? null,
      status,
      verifiedAt: info.verifiedAt ? new Date(info.verifiedAt).toISOString() : null,
      updatedAt: new Date(info.updatedAt).toISOString(),
    };
  }

  /** The stored key in clear, or `null` when none is stored. A key file that is missing or unusable fails closed. */
  async function readApiKey(): Promise<string | null> {
    return (await readApiKeyWithVersion())?.value ?? null;
  }

  /** The stored key and the version it was read at (a later status update lands only on that same key). */
  async function readApiKeyWithVersion(): Promise<{ value: string; version: string } | null> {
    try {
      return await deps.secret.readWithVersion();
    } catch (error) {
      if (isDomainError(error) && (error.code === "device_secret_unreadable" || error.code === "encryption_key_not_configured")) {
        throw new DomainError({ code: "encryption_key_not_configured", message: "The stored Gemini API key cannot be read on this computer; enter it again (Settings → Cloud APIs)." });
      }
      throw error;
    }
  }

  // BL-193: the fingerprint of the stored key, recomputed only when the stored key changes (its version, unique per save).
  let fingerprintCache: { version: string; value: string } | null = null;
  /** The stored key's fingerprint (ADR 0039), or null when no usable key is stored here (then nothing is shared). Never throws. */
  async function keyFingerprint(): Promise<string | null> {
    try {
      const info = await deps.secret.info();
      if (!info) return null;
      if (fingerprintCache && fingerprintCache.version === info.version) return fingerprintCache.value;
      const read = await readApiKeyWithVersion();
      if (!read) return null;
      const value = geminiKeyFingerprint(read.value);
      fingerprintCache = { version: read.version, value };
      return value;
    } catch {
      return null;
    }
  }

  /** BL-193: the same-key computers' spend added to this computer's (`local`); the others count 0 when they cannot be read. */
  async function accountSpend(local: { todayUsd: number; monthUsd: number }, at: Date): Promise<GeminiSpend["account"]> {
    const fingerprint = await keyFingerprint();
    let others: ReturnType<typeof accountWideSpend> = { otherTodayUsd: 0, otherMonthUsd: 0, otherComputers: [] };
    if (fingerprint && deps.peerSpendReports) {
      try {
        const [peers, device] = await Promise.all([deps.peerSpendReports(), deps.device()]);
        others = accountWideSpend({ peers, ownDeviceId: device.deviceId, ownFingerprint: fingerprint, dayStart: startOfLocalDay(at), monthStart: startOfLocalMonth(at), now: at });
      } catch (error) {
        deps.log?.(`[gemini-media] other computers' Gemini spend unknown, counted as 0: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { todayUsd: round4(local.todayUsd + others.otherTodayUsd), monthUsd: round4(local.monthUsd + others.otherMonthUsd), keyKnown: fingerprint !== null, otherComputers: others.otherComputers };
  }

  type CheckedGeminiKey = { apiKey: string; status: "ok" | "payment_required" };
  /** The key's format, then one free call to Google: a refused key throws; an empty prepaid balance (402) is accepted with its status. */
  async function checkKeyForImport(input: unknown): Promise<CheckedGeminiKey> {
    const { apiKey } = parseWithSchema(setKeyInputSchema, input, "Gemini API key");
    let status: "ok" | "payment_required" = "ok";
    try {
      await deps.api.checkKey(apiKey);
    } catch (error) {
      if (!(isDomainError(error) && error.code === "gemini_payment_required")) throw error;
      status = "payment_required";
    }
    return { apiKey, status };
  }
  async function storeCheckedKey(checked: CheckedGeminiKey): Promise<GeminiKeyView> {
    const { apiKey } = parseWithSchema(setKeyInputSchema, { apiKey: checked.apiKey }, "Gemini API key");
    await deps.secret.write(apiKey, { hints: { keyHint: apiKey.slice(-4) }, status: checked.status, verifiedAt: now().getTime() });
    return keyView();
  }

  async function spend(at: Date = now()): Promise<GeminiSpend> {
    const local = await localSpend(at);
    return { ...local, account: await accountSpend(local, at) };
  }

  /** This computer's own spend (what its spend report publishes for the others). */
  async function localSpend(at: Date = now()): Promise<Omit<GeminiSpend, "account">> {
    const dayStart = startOfLocalDay(at);
    const [thisMonth, active] = await Promise.all([
      deps.store.listJobs({ createdSince: startOfLocalMonth(at), limit: 100_000 }),
      deps.store.listJobs({ statuses: GEMINI_ACTIVE_STATUSES, limit: 100_000 }),
    ]);
    const isActive = (row: StoredGeminiMediaJob) => (GEMINI_ACTIVE_STATUSES as readonly string[]).includes(row.status);
    // An active job reserves its estimate -- or, once Google's counts are in (an Omni video still being downloaded, BL-179), what
    // it cost; a finished one counts what it cost (0 when Google charged nothing).
    const amount = (row: StoredGeminiMediaJob) => (isActive(row) ? (row.costUsd ?? row.estimateUsd) : (row.costUsd ?? 0));
    const sum = (rows: StoredGeminiMediaJob[]) => round4(rows.reduce((total, row) => total + amount(row), 0));
    return {
      todayUsd: sum(thisMonth.filter((row) => row.createdAt.getTime() >= dayStart.getTime())),
      monthUsd: sum(thisMonth),
      activeUsd: sum(active),
      activeJobs: active.length,
    };
  }

  function limitRefusal(settings: GeminiMediaSettings, current: GeminiSpend, estimateUsd: number): GeminiRefusal | null {
    const refuse = (limit: GeminiLimitName, message: string, details: Record<string, unknown>): GeminiRefusal => ({ code: "gemini_limit_exceeded", message, details: { limit, ...details, estimateUsd } });
    if (estimateUsd > settings.maxUsdPerJob) return refuse("per_job", `The job's estimate $${estimateUsd} is over the per-job limit $${settings.maxUsdPerJob}.`, { limitUsd: settings.maxUsdPerJob });
    // BL-193 (ADR 0039): the daily and monthly limits hold for the key -- every computer on it -- not for this computer alone.
    const today = current.account.todayUsd;
    const month = current.account.monthUsd;
    const otherToday = round4(today - current.todayUsd);
    const otherMonth = round4(month - current.monthUsd);
    const elsewhere = (amount: number) => (amount > 0 ? ` ($${amount} of it on your other computers)` : "");
    if (round4(today + estimateUsd) > settings.maxUsdPerDay) {
      return refuse("per_day", `$${today} spent or reserved today${elsewhere(otherToday)} + $${estimateUsd} is over the daily limit $${settings.maxUsdPerDay}.`, { limitUsd: settings.maxUsdPerDay, spentUsd: today, ...(otherToday > 0 ? { otherComputersUsd: otherToday } : {}) });
    }
    if (round4(month + estimateUsd) > settings.maxUsdPerMonth) {
      return refuse("per_month", `$${month} spent or reserved this month${elsewhere(otherMonth)} + $${estimateUsd} is over the monthly limit $${settings.maxUsdPerMonth}.`, { limitUsd: settings.maxUsdPerMonth, spentUsd: month, ...(otherMonth > 0 ? { otherComputersUsd: otherMonth } : {}) });
    }
    if (current.activeJobs + 1 > settings.maxActiveJobs) {
      return refuse("active_jobs", `${current.activeJobs} Gemini jobs are already queued or running (limit ${settings.maxActiveJobs}).`, { maxActiveJobs: settings.maxActiveJobs, activeJobs: current.activeJobs });
    }
    return null;
  }

  /** Resolves and reads every named input now (before anything is stored or sent), with the size bounds of §2.4. */
  async function readInputs(channelId: string, named: Array<{ role: GeminiInputRole; path: string }>): Promise<Array<GeminiJobInput & { data: Buffer }>> {
    const out: Array<GeminiJobInput & { data: Buffer }> = [];
    let total = 0;
    for (const { role, path: relativePath } of named) {
      const mimeType = ownEntry(GEMINI_INPUT_EXTENSIONS, path.extname(relativePath).slice(1).toLowerCase());
      if (!mimeType) throw inputUnavailable(relativePath, "only .png, .jpg, .jpeg and .webp images are accepted");
      const resolved = await deps.workspace.resolveInput(channelId, relativePath);
      if (resolved.bytes <= 0) throw inputUnavailable(relativePath, "the file is empty");
      if (resolved.bytes > GEMINI_LIMITS.inputBytes) throw inputUnavailable(relativePath, `the file is ${resolved.bytes} bytes, over ${GEMINI_LIMITS.inputBytes}`);
      total += resolved.bytes;
      if (total > GEMINI_LIMITS.inputTotalBytes) throw inputUnavailable(relativePath, `the inputs together are over ${GEMINI_LIMITS.inputTotalBytes} bytes`);
      let data: Buffer;
      try {
        data = await deps.files.readInput(resolved, GEMINI_LIMITS.inputBytes);
      } catch (error) {
        if (isDomainError(error)) throw error;
        throw inputUnavailable(relativePath, error instanceof Error ? error.message : String(error));
      }
      out.push({ role, path: relativePath, mimeType, bytes: data.length, sha256: createHash("sha256").update(data).digest("hex"), data });
    }
    return out;
  }

  function estimateOf(input: CreateJobInput, inputCount: number): number {
    const promptChars = input.prompt?.length ?? 0;
    return input.kind === "image"
      ? estimateImageUsd({ model: input.model, size: input.image!.size, promptChars, inputImages: inputCount, outputImages: imageOutputsForEstimate(input.image!.task, inputCount) })
      : estimateVideoUsd({ model: input.model, resolution: input.video!.resolution, durationSeconds: input.video!.durationSeconds, promptChars, inputImages: inputCount });
  }

  return {
    readApiKey,
    getSettings,
    spend,
    localSpend,
    keyFingerprint,

    async getKey(): Promise<GeminiKeyView> {
      return keyView();
    },

    /** Checks the key with Google first (AC-GM-01): a refused key is never stored; an empty balance (402) is stored with that status. */
    async setKey(input: unknown): Promise<GeminiKeyView> {
      const checked = await checkKeyForImport(input);
      return storeCheckedKey(checked);
    },

    /**
     * BL-193 (ADR 0039 §6): the stored key in clear for the shared cloud-credentials file (`src/lib/cloud-credentials-transfer`,
     * which encrypts it under the owner's password at once), or null when none is stored. Never returned by any route; a key
     * that cannot be decrypted here throws (`encryption_key_not_configured`).
     */
    exportKeyForTransfer: readApiKey,
    /** BL-193: an imported key, validated and checked with Google BEFORE anything is stored (a refused key throws). Stores nothing. */
    checkKeyForImport,
    /** BL-193: stores a key `checkKeyForImport` accepted, exactly like a typed one. */
    storeImportedKey: storeCheckedKey,

    async testKey(): Promise<GeminiKeyView> {
      const read = await readApiKeyWithVersion();
      if (!read) throw new DomainError({ code: "gemini_key_missing", message: "No Gemini API key is stored on this computer." });
      const apiKey = read.value;
      let status: "ok" | "payment_required" = "ok";
      try {
        await deps.api.checkKey(apiKey);
      } catch (error) {
        if (!(isDomainError(error) && error.code === "gemini_payment_required")) throw error;
        status = "payment_required";
      }
      // Only the status of the key that was checked: a key saved meanwhile (another tab) is never overwritten (review round 1).
      await deps.secret.setStatus(read.version, { status, verifiedAt: now().getTime() });
      return keyView();
    },

    /** Removes the stored key; the shared key file stays (ADR 0042 §4 -- it protects the other secrets too). */
    async clearKey(): Promise<GeminiKeyView> {
      await deps.secret.clear();
      return keyView();
    },

    async updateSettings(input: unknown): Promise<GeminiMediaSettings> {
      const patch = parseWithSchema(updateSettingsInputSchema, input, "Gemini settings");
      const next = { ...(await getSettings()), ...patch };
      await deps.store.setSettingsJson(JSON.stringify(next));
      return next;
    },

    /** The operator's read (`factory_gemini_get_status`): switch, key presence (never the key), limits, spend, models and prices. */
    async getStatus() {
      const [settings, key, current, gatewayEnabled] = await Promise.all([getSettings(), keyView(), spend(), deps.isGatewayEnabled()]);
      const { enabled, ...limits } = settings;
      return {
        enabled,
        keyConfigured: key.configured,
        keyHint: key.keyHint,
        keyStatus: key.status,
        gatewayEnabled,
        limits,
        spend: current,
        pricesAsOf: GEMINI_PRICES_AS_OF,
        models: modelCatalog(now()),
      };
    },

    /**
     * Creates a job (or, with `dryRun`, only answers what it would cost and whether it fits). Serialized process-wide so two
     * creates never both pass a limit (AC-GM-04). A repeated `requestId` with the same content returns the first job
     * (AC-GM-11), before any other check, so a retry after a lost answer never creates a second paid job.
     */
    async createJob(raw: unknown, actor: string) {
      const given = parseWithSchema(createJobInputSchema, raw, "Gemini job");
      // Owner TG 3700: a deprecated video id (gemini-omni-1.1-flash) is the model it stands for from here on: checked, estimated,
      // stored and sent as that model. A replay matches either the given or the resolved content, so a job created before the
      // alias (its hash names 1.1) is still returned for the same request.
      const input: CreateJobInput = given.kind === "video" ? { ...given, model: resolveGeminiVideoModel(given.model) } : given;
      const hash = requestHash(input);
      const givenHash = requestHash(given);
      return deps.withCreateLock(async () => {
        if (input.requestId && !input.dryRun) {
          const existing = await deps.store.getJobByRequest(actor, input.requestId);
          if (existing) {
            if (existing.requestHash !== hash && existing.requestHash !== givenHash) {
              throw new DomainError({ code: "gemini_request_exists", message: `Request id ${input.requestId} was already used for a different job (${existing.jobId}).`, details: { requestId: input.requestId, jobId: existing.jobId } });
            }
            return { job: jobView(existing), replayed: true };
          }
        }
        // After the replay (review, BL-180): a retry of a job whose model was removed since still returns that job.
        checkJobRules(input);
        const settings = await getSettings();
        const preconditionRefusal: GeminiRefusal | null = !settings.enabled
          ? { code: "gemini_disabled", message: "Generation through Gemini is turned off on this computer (Settings → Cloud APIs)." }
          : (await deps.secret.state()) !== "set"
            ? { code: "gemini_key_missing", message: "No Gemini API key is stored on this computer (Settings → Cloud APIs)." }
            : null;
        if (preconditionRefusal && !input.dryRun) throw new DomainError({ code: preconditionRefusal.code, message: preconditionRefusal.message });
        if (!(await deps.isChannelConnected(input.channelId))) {
          throw new DomainError({ code: "gemini_workspace_unavailable", message: `${input.channelId} is not a channel connected on this computer (factory_list_channels).`, details: { channelId: input.channelId } });
        }
        await deps.workspace.resolveOutputRoot(input.channelId);
        const inputs = await readInputs(input.channelId, namedInputs(input));
        // BL-299: the Nano Banana 3 rules that need the files' own sizes (mask = base size, upscale input bounds), still before
        // the estimate and any charge.
        checkImageInputSizes(input, inputs, readImageHeader);
        // BL-184 stage 2 (FO-REQ-0024 B4): the storyboard gate, with the frames' sha256 just read -- before the estimate, the limits
        // and any charge. A refusal ends a real create here; a dry-run reports it with the estimate (the Operator can probe).
        let storyboard: GeminiStoryboardLink | null = null;
        let storyboardRefusal: GeminiRefusal | null = null;
        if (input.kind === "video") {
          try {
            storyboard = await deps.storyboardGate.check({
              channelId: input.channelId,
              firstFrameSha256: inputs.find((i) => i.role === "first_frame")?.sha256 ?? null,
              lastFrameSha256: inputs.find((i) => i.role === "last_frame")?.sha256 ?? null,
              link: input.storyboardId && input.segmentId ? { storyboardId: input.storyboardId, segmentId: input.segmentId } : null,
            });
          } catch (error) {
            if (!input.dryRun || !isDomainError(error) || error.code !== "storyboard_not_approved") throw error;
            storyboardRefusal = { code: "storyboard_not_approved", message: error.message, details: error.details as Record<string, unknown> | undefined };
          }
        }
        // BL-194 (ADR 0040): the video this job is made for -- given, else its storyboard's. A given number that cannot be linked
        // refuses the job here, before the estimate, the limits and any charge.
        const video = await resolveVideo({ channelId: input.channelId, videoNumber: input.videoNumber ?? null, storyboardId: storyboard?.storyboardId ?? input.storyboardId ?? null });
        const estimateUsd = estimateOf(input, inputs.length);
        // Never compare a non-number against a limit: every comparison with NaN is false, so it would pass all of them.
        if (!Number.isFinite(estimateUsd) || estimateUsd <= 0) throw new DomainError({ code: "gemini_invalid_params", message: "No price is known for these settings.", details: { field: "model" } });
        const current = await spend();
        const refusal = preconditionRefusal ?? storyboardRefusal ?? limitRefusal(settings, current, estimateUsd);
        if (input.dryRun) return { dryRun: true, estimateUsd, allowed: refusal === null, refusal, spend: current };
        if (refusal) throw new DomainError({ code: refusal.code, message: refusal.message, details: refusal.details });
        const at = now();
        const params: GeminiImageParams | GeminiVideoParams =
          input.kind === "image"
            ? {
                size: input.image!.size,
                aspectRatio: input.image!.aspectRatio ?? null,
                // BL-299: Nano Banana 3 options, only when given (another model's params stay exactly { size, aspectRatio }).
                ...(input.image!.task !== undefined ? { task: input.image!.task } : {}),
                ...(input.image!.background !== undefined ? { background: input.image!.background } : {}),
                ...(input.image!.task === "layers" ? { mimeType: "image/png" as const } : input.image!.mimeType !== undefined ? { mimeType: input.image!.mimeType } : {}),
                ...(input.image!.thinkingLevel !== undefined ? { thinkingLevel: input.image!.thinkingLevel } : {}),
              }
            : {
                resolution: input.video!.resolution,
                aspectRatio: input.video!.aspectRatio,
                durationSeconds: input.video!.durationSeconds,
                ...(input.video!.personGeneration ? { personGeneration: input.video!.personGeneration } : {}),
              };
        const row: StoredGeminiMediaJob = {
          jobId: `gm_${deps.generateId()}`,
          channelId: input.channelId,
          requestId: input.requestId ?? null,
          requestHash: hash,
          kind: input.kind,
          model: input.model,
          // BL-299: an upscale has no prompt (Google refuses one); stored as "" (the column is NOT NULL) and never sent.
          prompt: input.prompt ?? "",
          paramsJson: JSON.stringify(params),
          inputsJson: JSON.stringify(inputs.map((i): GeminiJobInput => ({ role: i.role, path: i.path, mimeType: i.mimeType, bytes: i.bytes, sha256: i.sha256 }))),
          status: "queued",
          remoteName: null,
          estimateUsd,
          costUsd: null,
          costBasis: null,
          outputsJson: null,
          error: null,
          errorCode: null,
          attempts: 0,
          nextAttemptAt: null,
          createdBy: actor,
          createdAt: at,
          submittedAt: null,
          finishedAt: null,
          updatedAt: at,
          storyboardId: storyboard?.storyboardId ?? null,
          storyboardVersion: storyboard?.versionNumber ?? null,
          segmentId: storyboard?.segmentId ?? null,
          video,
        };
        if (!(await deps.store.insertJob(row))) {
          // Only a concurrent create with the same request id can get here (the lock makes it a cross-process race).
          throw new DomainError({ code: "gemini_request_exists", message: `Request id ${input.requestId} was just used.`, details: { requestId: input.requestId } });
        }
        return { job: jobView(row) };
      });
    },

    /**
     * BL-236 (FO-REQ-0050, ADR 0057): one speech take in an APPROVED voice of the channel (the registry resolves the name or id),
     * with the same switch, key, limits, lock, replay and dry-run as an image or video job. Text only: nothing is read from disk.
     */
    async createSpeechJob(raw: unknown, actor: string) {
      const input = parseWithSchema(createSpeechJobInputSchema, raw, "Gemini speech job");
      const hash = speechRequestHash(input);
      return deps.withCreateLock(async () => {
        if (input.requestId && !input.dryRun) {
          const existing = await deps.store.getJobByRequest(actor, input.requestId);
          if (existing) {
            if (existing.requestHash !== hash) {
              throw new DomainError({ code: "gemini_request_exists", message: `Request id ${input.requestId} was already used for a different job (${existing.jobId}).`, details: { requestId: input.requestId, jobId: existing.jobId } });
            }
            return { job: jobView(existing), replayed: true };
          }
        }
        checkSpeechJobRules(input);
        const settings = await getSettings();
        const preconditionRefusal: GeminiRefusal | null = !settings.enabled
          ? { code: "gemini_disabled", message: "Generation through Gemini is turned off on this computer (Settings → Cloud APIs)." }
          : (await deps.secret.state()) !== "set"
            ? { code: "gemini_key_missing", message: "No Gemini API key is stored on this computer (Settings → Cloud APIs)." }
            : null;
        if (preconditionRefusal && !input.dryRun) throw new DomainError({ code: preconditionRefusal.code, message: preconditionRefusal.message });
        if (!(await deps.isChannelConnected(input.channelId))) {
          throw new DomainError({ code: "gemini_workspace_unavailable", message: `${input.channelId} is not a channel connected on this computer (factory_list_channels).`, details: { channelId: input.channelId } });
        }
        await deps.workspace.resolveOutputRoot(input.channelId);
        if (!deps.voices) throw new DomainError({ code: "voice_registry_unavailable", message: "The channel voice registry is not available on this server." });
        // Before the estimate, the limits and any charge: only an approved voice of this channel speaks (a dry run reports it).
        let voice: GeminiSpeechParams["voice"] | null = null;
        let voiceRefusal: GeminiRefusal | null = null;
        try {
          voice = await deps.voices.resolve({ channelId: input.channelId, provider: "gemini", voice: input.voice });
        } catch (error) {
          if (!input.dryRun || !isDomainError(error) || error.code !== "voice_not_approved") throw error;
          voiceRefusal = { code: "voice_not_approved", message: error.message, details: error.details as Record<string, unknown> | undefined };
        }
        const video = await resolveVideo({ channelId: input.channelId, videoNumber: input.videoNumber ?? null, storyboardId: null });
        const estimateUsd = estimateSpeechUsd({ model: input.model, textChars: input.text.length, styleChars: input.style?.length ?? 0, at: now() });
        if (!Number.isFinite(estimateUsd) || estimateUsd <= 0) throw new DomainError({ code: "gemini_invalid_params", message: "No price is known for these settings.", details: { field: "model" } });
        const current = await spend();
        const refusal = preconditionRefusal ?? voiceRefusal ?? limitRefusal(settings, current, estimateUsd);
        if (input.dryRun) return { dryRun: true, estimateUsd, allowed: refusal === null, refusal, spend: current };
        if (refusal) throw new DomainError({ code: refusal.code, message: refusal.message, details: refusal.details });
        const at = now();
        const params: GeminiSpeechParams = { voice: voice!, style: input.style ?? null };
        const row: StoredGeminiMediaJob = {
          jobId: `gm_${deps.generateId()}`,
          channelId: input.channelId,
          requestId: input.requestId ?? null,
          requestHash: hash,
          kind: "speech",
          model: input.model,
          prompt: input.text,
          paramsJson: JSON.stringify(params),
          inputsJson: "[]",
          status: "queued",
          remoteName: null,
          estimateUsd,
          costUsd: null,
          costBasis: null,
          outputsJson: null,
          error: null,
          errorCode: null,
          attempts: 0,
          nextAttemptAt: null,
          createdBy: actor,
          createdAt: at,
          submittedAt: null,
          finishedAt: null,
          updatedAt: at,
          storyboardId: null,
          storyboardVersion: null,
          segmentId: null,
          video,
        };
        if (!(await deps.store.insertJob(row))) {
          throw new DomainError({ code: "gemini_request_exists", message: `Request id ${input.requestId} was just used.`, details: { requestId: input.requestId } });
        }
        return { job: jobView(row) };
      });
    },

    /**
     * BL-236 (ADR 0057): designs ONE voice from a description -- paid, so it passes the same switch, key and limits as a job and is
     * recorded as a `voice_design` job (its cost counts in the spend like any other). The voice registry calls this and keeps the
     * sample as a preview; nothing here touches the registry. No audio is ever sent (designed voices only).
     */
    async designVoice(raw: unknown, actor: string): Promise<GeminiDesignedVoice> {
      const input = parseWithSchema(designVoiceInputSchema, raw, "Gemini voice design");
      const sampleText = input.sampleText ?? GEMINI_SPEECH.defaultSampleText;
      if (!deps.api.designVoice) throw new DomainError({ code: "gemini_unavailable", message: "Voice design is not available on this server.", details: { outcome: "not_sent" } });
      const row = await deps.withCreateLock(async () => {
        const settings = await getSettings();
        if (!settings.enabled) throw new DomainError({ code: "gemini_disabled", message: "Generation through Gemini is turned off on this computer (Settings → Cloud APIs)." });
        if ((await deps.secret.state()) !== "set") throw new DomainError({ code: "gemini_key_missing", message: "No Gemini API key is stored on this computer (Settings → Cloud APIs)." });
        if (!(await deps.isChannelConnected(input.channelId))) {
          throw new DomainError({ code: "gemini_workspace_unavailable", message: `${input.channelId} is not a channel connected on this computer (factory_list_channels).`, details: { channelId: input.channelId } });
        }
        const estimateUsd = estimateSpeechUsd({ model: GEMINI_VOICE_DESIGN_PRICE_MODEL, textChars: sampleText.length, styleChars: input.description.length, at: now() });
        const refusal = limitRefusal(settings, await spend(), estimateUsd);
        if (refusal) throw new DomainError({ code: refusal.code, message: refusal.message, details: refusal.details });
        const at = now();
        const params: GeminiVoiceDesignParams = { description: input.description, sampleText, providerVoiceId: null };
        const inserted: StoredGeminiMediaJob = {
          jobId: `gm_${deps.generateId()}`,
          channelId: input.channelId,
          requestId: null,
          requestHash: createHash("sha256").update(JSON.stringify({ kind: "voice_design", channelId: input.channelId, description: input.description, sampleText })).digest("hex"),
          kind: "voice_design",
          model: GEMINI_VOICE_DESIGN_PRICE_MODEL,
          prompt: input.description,
          paramsJson: JSON.stringify(params),
          inputsJson: "[]",
          // Sent at once (never queued): `submitting` reserves its estimate; a stop mid-call is failed at it by the boot sweep.
          status: "submitting",
          remoteName: null,
          estimateUsd,
          costUsd: null,
          costBasis: null,
          outputsJson: null,
          error: null,
          errorCode: null,
          attempts: 1,
          nextAttemptAt: null,
          createdBy: actor,
          createdAt: at,
          submittedAt: at,
          finishedAt: null,
          updatedAt: at,
          storyboardId: null,
          storyboardVersion: null,
          segmentId: null,
          video: null,
        };
        await deps.store.insertJob(inserted);
        return inserted;
      });
      const failRow = async (errorCode: string, error: string, costUsd: number, costBasis: GeminiCostBasis) => {
        await deps.store.updateJob(row.jobId, "submitting", { status: "failed", errorCode, error: error.slice(0, 2000), costUsd, costBasis, finishedAt: now(), updatedAt: now() });
      };
      let apiKey: string | null;
      try {
        apiKey = await readApiKey();
      } catch (error) {
        await failRow("gemini_key_missing", error instanceof Error ? error.message : String(error), 0, "not_charged");
        throw error;
      }
      if (!apiKey) {
        await failRow("gemini_key_missing", "The Gemini API key was removed from this computer.", 0, "not_charged");
        throw new DomainError({ code: "gemini_key_missing", message: "No Gemini API key is stored on this computer (Settings → Cloud APIs)." });
      }
      let result: Awaited<ReturnType<NonNullable<GeminiApiPort["designVoice"]>>>;
      try {
        result = await deps.api.designVoice(apiKey, { description: input.description, sampleText, displayName: input.displayName });
      } catch (error) {
        // Provably unsent, or refused by Google: nothing charged. Sent and then lost: counted at its estimate (never under-counted).
        const details = isDomainError(error) ? ((error.details ?? {}) as Record<string, unknown>) : {};
        const charged = !isDomainError(error) || details.outcome === "unknown";
        await failRow(isDomainError(error) ? error.code : "gemini_unavailable", error instanceof Error ? error.message : String(error), charged ? row.estimateUsd : 0, charged ? "unknown_outcome" : "not_charged");
        throw error;
      }
      const at = row.submittedAt ?? row.createdAt;
      const sample = result.sample ? audioFileOf(result.sample, GEMINI_SPEECH.defaultSampleRateHz) : null;
      const counted = result.usage ? speechCostFromUsage(row.model, result.usage, sample?.durationSeconds ?? null, at) : null;
      const costUsd = counted ?? (sample?.durationSeconds != null ? Math.max(speechCostFloor(row.model, sample.durationSeconds, at), 0) : row.estimateUsd);
      const costBasis: GeminiCostBasis = counted !== null ? "usage" : "price_table";
      if (!result.voiceId || !sample) {
        await failRow("gemini_output_failed", `Google answered without ${!result.voiceId ? "a voice id" : "a sample"}; it may have been charged.`, Math.max(costUsd, row.estimateUsd), "unknown_outcome");
        throw new DomainError({ code: "gemini_unavailable", message: "Google designed no usable voice (no voice id or no sample in the answer).", details: { outcome: "answered", jobId: row.jobId } });
      }
      const params: GeminiVoiceDesignParams = { description: input.description, sampleText, providerVoiceId: result.voiceId };
      await deps.store.updateJob(row.jobId, "submitting", { status: "done", paramsJson: JSON.stringify(params), costUsd, costBasis, finishedAt: now(), updatedAt: now() });
      return { jobId: row.jobId, providerVoiceId: result.voiceId, sample, costUsd };
    },

    /** BL-184 stage 3 (B5): the channel's video jobs that render a storyboard's segments (its takes), newest first. */
    async listJobsByStoryboard(channelId: string, storyboardId: string): Promise<GeminiJobView[]> {
      return (await deps.store.listJobs({ channelId, storyboardId, limit: 500 })).map(jobView);
    },

    /**
     * BL-188 (SHARED_MEDIA_JOBS_PLAN.md §2.1): this computer's jobs for the shared list -- every unfinished job plus the newest
     * `limit` (all channels), newest first; the shared list cuts it to its own window.
     */
    async listJobsForShare(limit: number): Promise<GeminiJobView[]> {
      const [recent, open] = await Promise.all([deps.store.listJobs({ limit }), deps.store.listJobs({ statuses: GEMINI_ACTIVE_STATUSES, limit: 10_000 })]);
      const byId = new Map<string, StoredGeminiMediaJob>();
      for (const row of [...open, ...recent]) byId.set(row.jobId, row);
      return [...byId.values()].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.jobId < b.jobId ? 1 : -1)).map(jobView);
    },

    /**
     * BL-188 stage 2 (SHARED_MEDIA_JOBS_PLAN.md §2.5): the owner cancels a job that has not been sent to Google yet -- `queued`
     * becomes `failed` (`cancelled_by_owner`, nothing charged) by the same compare-and-set the worker uses to claim it, so a job is
     * either cancelled or sent, never both. Once sent (`submitting`, `running`) Google's work cannot be withdrawn here:
     * `gemini_cancel_too_late`; a finished job is left as it is.
     */
    async cancelJob(jobId: string): Promise<{ job: GeminiJobView }> {
      const row = await deps.store.getJob(jobId);
      if (!row) throw geminiJobNotFound(jobId);
      const at = now();
      const cancelled =
        row.status === "queued" &&
        (await deps.store.updateJob(jobId, "queued", { status: "failed", errorCode: "cancelled_by_owner", error: "Cancelled by the owner before it was sent to Google.", costUsd: 0, costBasis: "not_charged", nextAttemptAt: null, finishedAt: at, updatedAt: at }));
      if (!cancelled) {
        const current = (await deps.store.getJob(jobId)) ?? row;
        throw new DomainError({
          code: "gemini_cancel_too_late",
          message: current.status === "done" || current.status === "failed" ? `Job ${jobId} is already ${current.status}.` : `Job ${jobId} was already sent to Google; it cannot be cancelled now.`,
          details: { jobId, status: current.status },
        });
      }
      const after = await deps.store.getJob(jobId);
      return { job: jobView(after ?? row) };
    },

    /** One job by id, or the newest jobs (≤ 50) with optional channel / status filters. */
    async getJobs(raw: unknown) {
      const input = parseWithSchema(getJobsInputSchema, raw, "Gemini job query");
      if (input.jobId) {
        const row = await deps.store.getJob(input.jobId);
        if (!row) throw geminiJobNotFound(input.jobId);
        return { job: jobView(row) };
      }
      const rows = await deps.store.listJobs({
        ...(input.channelId ? { channelId: input.channelId } : {}),
        ...(input.status ? { statuses: [input.status as GeminiJobStatus] } : {}),
        ...(input.kinds ? { kinds: input.kinds } : {}),
        limit: input.limit ?? 20,
      });
      return { jobs: rows.map(jobView) };
    },
  };
}

export type GeminiMediaServices = ReturnType<typeof createGeminiMediaServices>;
