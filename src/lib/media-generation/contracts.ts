import type { JobLiveProgress } from "./job-progress";
import {
  DomainError,
  isDomainError,
  parseWithSchema,
  formatZodError,
  type DomainErrorCode,
  type DomainErrorShape,
} from "@/lib/shared-domain";

export type { DomainErrorCode, DomainErrorShape };
export { DomainError, isDomainError, parseWithSchema, formatZodError };

// ---------------------------------------------------------------------------
// Phase 14 -- remote media generation (docs/roadmap/plans/PHASE_14_PLAN.md). Slice 1 owns the
// credentials (entered in Settings, encrypted with a per-device key file, §2.9), the settings
// blob (§2.6), and typed access to the RunPod catalog/volumes/pods through `media-gateway`.
// Sessions and jobs are later slices. Nothing here ever returns a secret to a caller.
// ---------------------------------------------------------------------------

/** The pod port the token proxy listens on (scripts/media/pod/Caddyfile); ComfyUI itself stays on 127.0.0.1:8188. */
export const COMFY_PROXY_PORT = 8189;
/** Characters of the RunPod key kept in plaintext for recognition in the UI ("rpa_ab12…"). */
export const RUNPOD_KEY_PREFIX_LENGTH = 8;

export type MediaCredentialsStatus =
  | { configured: false; reason: "no_credentials" | "key_file_missing" | "key_file_invalid" }
  | {
      configured: true;
      runpodKeyPrefix: string;
      s3AccessKeyId: string | null;
      verifiedAt: string | null;
      updatedAt: string;
    };

export type MediaCloudType = "SECURE" | "COMMUNITY";

/** BL-172: how long the GPU availability log (every 15 minutes since BL-206) keeps a snapshot (pruned on insert). */
export const GPU_AVAILABILITY_LOG_RETENTION_DAYS = 90;

export type MediaSettings = {
  datacenterId: string | null;
  gpuTypeId: string | null;
  cloudType: MediaCloudType;
  networkVolumeId: string | null;
  templateId: string | null;
  /** Daily spend cap in USD across all sessions (AC-P14-03/17). */
  maxUsdPerDay: number;
  /** Default `maxMinutes` for a new session request. */
  defaultMaxMinutes: number;
  /** A running session with no non-terminal job for this long is terminated (AC-P14-06). */
  idleMinutes: number;
  /** How often the watcher checks a running session (owner decision D2: operator-set). */
  watchIntervalSeconds: number;
  /**
   * Slice 6 (owner, Telegram 2026-10-05, msgs 1549/1551/1553): how many sessions may hold a pod at once
   * (`approved|starting|running|stopping`), each its own pod on the shared volume. Pending requests are not bounded.
   */
  maxConcurrentSessions: number;
  /** The chosen GPU's on-demand $/h as the catalog reported it when the GPU was saved -- the
   * local price a session estimate uses with zero RunPod calls (AC-P14-03). */
  gpuOnDemandPricePerHr: number | null;
  // -- BL-133 (docs/roadmap/plans/FACTORY_GPU_SESSIONS_PLAN.md) ---------------------------------------------------------
  /** Further GPU types tried in order when the chosen one cannot be placed (also for the owner's own sessions, O5). */
  gpuFallbackIds: string[];
  /** A candidate with less VRAM is never tried (null = no minimum). */
  gpuMinVramGb: number | null;
  /** A candidate dearer than this is never tried (null = no cap). */
  gpuMaxPricePerHr: number | null;
  /** While no candidate can be placed, the start is retried this often (owner: 30 s) ... */
  capacityRetrySeconds: number;
  /** ... for at most this long, then the session fails with `media_no_capacity`. */
  capacityWaitMinutes: number;
  /**
   * FO-REQ-0031: a placed pod whose container has not started within this many minutes (a host without the image cached, or a
   * faulty one) is terminated -- not after the whole start budget -- and the session is placed again (also a runtime build pod).
   */
  containerStartMinutes: number;
  /** FO-REQ-0031: how many times such a stuck start is placed again before the session fails with `media_container_stuck`. */
  containerStuckRetries: number;
  /** Master switch for sessions the Factory Operator starts itself (on by default, owner 2026-10-06 msg 1683). */
  factorySessionsEnabled: boolean;
  /** A factory start is approved by itself only within ALL of these (owner defaults, O2); above them it waits for the owner. */
  factoryMaxUsdPerSession: number;
  factoryMaxMinutesPerSession: number;
  factoryMaxUsdPerDay: number;
  factoryMaxUsdPerMonth: number;
  /** Owner, Telegram 2026-10-06 (msgs 1807/1810): the owner's OWN session requests (Servers → Sessions) are stopped by
   * themselves one minute after their last job finished (BL-135 releaseWhenDone). Since DEV-MSG-0001 (owner 2026-10-07 msg 1939)
   * it is the default of EVERY request that omits the flag -- agents' and the factory's too; an explicit flag wins. */
  ownerReleaseWhenDone: boolean;
  /**
   * BL-155 (docs/roadmap/plans/CUDA_HOSTS_PLAN.md, FO-REQ-0007): the lowest host-driver CUDA version a session pod may land on
   * (the template image is `...-cuda12.8`). Every createPod asks RunPod for `gpu.minCudaVersion` = it (BL-208 fix I; before that an
   * exact `allowedCudaVersions` list), and the start checks the host before `running`. null = no filter (the behaviour before BL-155).
   */
  minCudaVersion: MediaCudaVersion | null;
  // -- BL-200 (FO-REQ-0029, ADR 0043, docs/roadmap/plans/POD_RUNTIMES_PLAN.md) -------------------------------------------
  /** The pod runtime profile new sessions use; null = the image's built-in ComfyUI (the behaviour before BL-200). */
  activeRuntimeId: string | null;
  /** The Operator may make a tested profile active itself (owner answer А: on by default); off = only the owner does. */
  factoryMayActivateRuntime: boolean;
  /** Repo URL prefixes a profile's ComfyUI and node packs may come from (HTTPS, case-insensitive; owner answer Б). */
  runtimeSourceAllowlist: string[];
  /** The most one profile test (build + GPU check) may cost (owner answer В: $0.5). */
  runtimeTestMaxUsd: number;
};

/** BL-200: the allow-list a fresh install starts with (owner answer Б, Telegram 2026-10-18 msg 3018). */
export const DEFAULT_RUNTIME_SOURCE_ALLOWLIST: readonly string[] = Object.freeze([
  "https://github.com/comfyanonymous/",
  "https://github.com/Comfy-Org/",
  "https://github.com/kijai/",
  "https://github.com/ltdrdata/",
  "https://huggingface.co/",
]);

/** BL-155: the CUDA versions RunPod's create-pod `allowedCudaVersions` accepts (docs.runpod.io POST /pods, 2026-10-08). */
export const MEDIA_CUDA_VERSIONS = Object.freeze(["11.8", "12.0", "12.1", "12.2", "12.3", "12.4", "12.5", "12.6", "12.7", "12.8", "12.9", "13.0"] as const);
export type MediaCudaVersion = (typeof MEDIA_CUDA_VERSIONS)[number];

export const DEFAULT_MEDIA_SETTINGS: MediaSettings = Object.freeze({
  datacenterId: null,
  gpuTypeId: null,
  cloudType: "SECURE",
  networkVolumeId: null,
  templateId: null,
  maxUsdPerDay: 10,
  defaultMaxMinutes: 60,
  idleMinutes: 10,
  watchIntervalSeconds: 60,
  maxConcurrentSessions: 3,
  gpuOnDemandPricePerHr: null,
  gpuFallbackIds: [],
  gpuMinVramGb: null,
  gpuMaxPricePerHr: null,
  capacityRetrySeconds: 30,
  capacityWaitMinutes: 30,
  containerStartMinutes: 3,
  containerStuckRetries: 1,
  factorySessionsEnabled: true,
  factoryMaxUsdPerSession: 2,
  factoryMaxMinutesPerSession: 60,
  factoryMaxUsdPerDay: 5,
  factoryMaxUsdPerMonth: 50,
  ownerReleaseWhenDone: true,
  minCudaVersion: "12.8",
  activeRuntimeId: null,
  factoryMayActivateRuntime: true,
  runtimeSourceAllowlist: [...DEFAULT_RUNTIME_SOURCE_ALLOWLIST],
  runtimeTestMaxUsd: 0.5,
});

/** BL-200: a pod runtime profile id (also its folder on the volume). */
export const RUNTIME_ID_PATTERN = /^[a-z0-9][a-z0-9-]{2,62}$/;

/** Bounds of `maxConcurrentSessions` (slice 6): at least one, at most four pods at a time. */
export const MAX_CONCURRENT_SESSIONS_RANGE = Object.freeze({ min: 1, max: 4 });

/** A session holding (or about to hold) a pod: the statuses `maxConcurrentSessions` counts. */
export const MEDIA_SESSION_ACTIVE_STATUSES = ["approved", "waiting_capacity", "starting", "running", "stopping"] as const;

/** Network-volume price used for the Settings estimate only (docs.runpod.io/storage/network-volumes, 2026-10-05). */
export const NETWORK_VOLUME_USD_PER_GB_MONTH = 0.07;

export type MediaGenerationOverview = {
  credentials: MediaCredentialsStatus;
  settings: MediaSettings;
  gatewayEnabled: boolean;
  /** True when a session could be started: credentials + datacenter + GPU + volume + template. */
  ready: boolean;
  /** Human-readable names of what is still missing when `ready` is false. */
  missing: string[];
};

// -- sessions (slice 2, PHASE_14_PLAN.md §2.3) ---------------------------------------------------

/** The ONE list of session statuses and its terminal subset (review round 21): `db.ts` imports these for the column enum and for freeing the open slot. */
/**
 * BL-133: `waiting_capacity` = approved, but no GPU candidate could be placed; no pod exists (nothing is billed), the start is
 * retried every `capacityRetrySeconds` until `capacityWaitMinutes`, and the session keeps its concurrency slot meanwhile.
 */
export const MEDIA_SESSION_STATUSES = ["pending", "approved", "waiting_capacity", "starting", "running", "stopping", "done", "failed", "rejected", "interrupted"] as const;
export type MediaSessionStatus = (typeof MEDIA_SESSION_STATUSES)[number];
export type MediaSessionRequester = "operator" | "agent" | "factory";
/** BL-133: an ordered list of GPU types to try, optionally bounded by VRAM and price (a request's or a template's). */
export type MediaGpuPlan = { candidates: string[]; minVramGb: number | null; maxPricePerHr: number | null };
/** BL-133: one createPod attempt as the capacity log records it. */
/** `hostCudaVersion` (BL-159): on a `placed` entry, the host's CUDA once known (from the create answer or the host check); else null. */
/** `container_stuck` (FO-REQ-0031): placed, but its container never started within `containerStartMinutes`; terminated. */
export type MediaCapacityResult = "placed" | "no_capacity" | "error" | "container_stuck";
/** `containerSeconds` / `bootSeconds` (FO-REQ-0031): on a `placed` entry whose session got ready -- placement to a running container, and
 * from there to ComfyUI answering; null otherwise. */
export type MediaCapacityAttempt = { at: string; sessionId: string; datacenterId: string | null; gpuTypeId: string; pricePerHr: number | null; result: MediaCapacityResult; detail: string | null; hostCudaVersion: string | null; containerSeconds: number | null; bootSeconds: number | null };
/** FO-REQ-0031: where a session's start is. */
export type MediaStartStage = "placed" | "pulling_image" | "comfy_booting" | "ready";
export const MEDIA_SESSION_TERMINAL_STATUSES: readonly MediaSessionStatus[] = ["done", "failed", "rejected", "interrupted"];
export const MEDIA_SESSION_NON_TERMINAL_STATUSES: readonly MediaSessionStatus[] = MEDIA_SESSION_STATUSES.filter((s) => !MEDIA_SESSION_TERMINAL_STATUSES.includes(s));

/** Public shape -- never the proxy token. */
export type MediaSession = {
  sessionId: string;
  channelId: string;
  status: MediaSessionStatus;
  /** BL-133: `factory` = started by the Factory Operator through its own endpoint. */
  requestedBy: MediaSessionRequester;
  /** BL-133: who approved it -- `owner` (Web) or `factory` (within the owner's factory limits); null while pending. */
  approvedBy: "owner" | "factory" | null;
  /** BL-133: the GPU candidates this session was asked to try (null = the device's GPU + its fallback list). */
  gpuPlan: MediaGpuPlan | null;
  /** BL-159: the session's own minimum host CUDA version (from the start call, else its template); null = the owner's setting only. */
  minCudaVersion: string | null;
  /** BL-159: the minimum the last placement attempt used -- the higher of the owner's setting and the session's own; null = no
   * filter, or no placement attempted yet (a pending session; the immediate answer of a start). */
  usedMinCudaVersion: string | null;
  /** BL-159: the CUDA version of the current pod's host (RunPod: the highest CUDA its driver supports); null = not known yet. */
  hostCudaVersion: string | null;
  /** FO-REQ-0031: the start's stage while it starts (`ready` once running); null before a pod or for sessions before v98. */
  startStage: MediaStartStage | null;
  stageSince: string | null;
  /** BL-200 (ADR 0043): the pod runtime profile this session runs; null = the image's built-in ComfyUI. */
  runtimeId: string | null;
  /** BL-200: the ComfyUI version the session's /system_stats reported once ready; null until then (or not reported). */
  comfyVersion: string | null;
  /** BL-133: while `waiting_capacity` -- when the next start attempt is due and when the wait ends. */
  capacity: { attempts: number; nextAttemptAt: string | null; waitUntil: string | null } | null;
  reason: string | null;
  maxMinutes: number;
  maxUsd: number | null;
  /** Upper bound at request time: `costPerHr × maxMinutes / 60` (AC-P14-03). */
  estimateUsd: number;
  fitsToday: boolean;
  costPerHr: number | null;
  gpuTypeId: string | null;
  datacenterId: string | null;
  podId: string | null;
  comfyUiProxyUrl: string | null;
  createdAt: string;
  /** Moves with each re-placement and capacity retry (the start budget is measured from it); `firstApprovedAt` does not. */
  approvedAt: string | null;
  /** BL-206: the first approval -- the real wait is readyAt − firstApprovedAt; null while pending (or never approved). */
  firstApprovedAt: string | null;
  /** BL-206: true when `firstApprovedAt` is the earliest capacity attempt of a session from before schema v100 (approximate). */
  firstApprovedApproximate: boolean;
  /** BL-206: the GPU candidates the first placement skipped before any try, with the reason; null = no placement recorded. */
  gpuSkipped: Array<{ gpuTypeId: string; reason: string; kind?: "stock" | "config" }> | null;
  startedAt: string | null;
  readyAt: string | null;
  lastActivityAt: string | null;
  stoppedAt: string | null;
  /** Pod creation -> confirmed termination (AC-P14-17); for a running session, the live value. */
  secondsUsed: number | null;
  usdCharged: number | null;
  stopReason: string | null;
  error: string | null;
  /** BL-135: stop the pod by itself once every job of the session is finished and none followed for a minute. */
  releaseWhenDone: boolean;
  /** BL-143 (ADR 0029): the generation plan this session works for (its whole cost counts there); null = none. */
  planId: string | null;
};

/**
 * FO-REQ-0005 item 4: the owner's factory settings as the Factory Operator may read them (`factory_media_get_settings`).
 * Limits, spend and GPU choices only -- no key, token or credential is part of `MediaSettings` or of this view.
 */
export type MediaFactorySettingsView = {
  factorySessionsEnabled: boolean;
  limits: { maxUsdPerSession: number; maxMinutesPerSession: number; maxUsdPerDay: number; maxUsdPerMonth: number };
  /** What the factory's sessions spent, plus what its open ones may still spend up to their caps -- the numbers a start is checked against. */
  spentOrReservedUsd: { today: number; thisMonth: number };
  /** The device-wide limits every session (owner's and factory's) is also held to. `spentTodayUsd` is THIS device's spend only
   * (a start also counts other devices on the same RunPod account, BL-138). */
  device: { maxUsdPerDay: number; spentTodayUsd: number; maxConcurrentSessions: number; idleMinutes: number };
  /** `minCudaVersion` since BL-155 (Factory API 1.7.0): the lowest host-driver CUDA a pod may land on; null = no filter.
   * `cudaVersions` since BL-159 (Factory API 1.9.0): the values a minimum may take, ascending. */
  gpu: { gpuTypeId: string | null; fallbackIds: string[]; minVramGb: number | null; maxPricePerHr: number | null; onDemandPricePerHr: number | null; cloudType: MediaCloudType; minCudaVersion: string | null; cudaVersions: string[] };
  /** `containerStartMinutes` / `containerStuckRetries`: FO-REQ-0031 (Factory API 1.24.0). */
  capacity: { retrySeconds: number; waitMinutes: number; containerStartMinutes: number; containerStuckRetries: number };
};

export type MediaSessionLimits = {
  maxUsdPerDay: number;
  /** THIS device's spend today (what its media-sessions report publishes; unchanged since Phase 14). */
  spentTodayUsd: number;
  /**
   * BL-193 (owner msgs 2864/2867): today's spend on the RunPod account -- this device plus the other devices on the same account
   * (their reports, ADR 0028 §5): the figure the daily cap is checked against and the one the Servers header shows.
   */
  accountSpentTodayUsd: number;
  /** BL-193: the part of `accountSpentTodayUsd` spent on the other devices (0 when the account is unknown or no report is readable). */
  otherDevicesSpentTodayUsd: number;
  remainingTodayUsd: number;
  defaultMaxMinutes: number;
  idleMinutes: number;
  watchIntervalSeconds: number;
  /** Every non-terminal session on this device (pending included), oldest first (slice 6). */
  openSessions: MediaSession[];
  /** The first of `openSessions` -- kept for Agent API < 3.4 callers. */
  openSession: MediaSession | null;
  maxConcurrentSessions: number;
  /** Sessions currently holding a pod (`approved|starting|running|stopping`). */
  activeSessionCount: number;
  ready: boolean;
  missing: string[];
};

// -- workflow templates and jobs (slice 3, PHASE_14_PLAN.md §2.4, owner decision D7) ------------------

export type MediaParameterType = "string" | "text" | "number" | "integer" | "boolean" | "enum" | MediaInputParameterType;

/**
 * BL-132 (plan §2.4): a job INPUT file -- the job value is a path relative to the channel workspace's
 * `99 Data Exchange/Sent to YTM/`; the file is uploaded for that job and the targeted loader input gets its name.
 */
export type MediaInputParameterType = "image" | "audio" | "video";
export const MEDIA_INPUT_PARAMETER_TYPES: readonly MediaInputParameterType[] = ["image", "audio", "video"];
/** Owner answer O5: 500 MB per input (the S3 single-PUT limit too). */
export const MEDIA_INPUT_MAX_BYTES = 500 * 1024 * 1024;
/** Extensions accepted when a parameter declares no `accept` list. */
export const MEDIA_INPUT_DEFAULT_ACCEPT: Readonly<Record<MediaInputParameterType, readonly string[]>> = {
  image: [".png", ".jpg", ".jpeg", ".webp"],
  audio: [".wav", ".mp3", ".flac", ".ogg", ".m4a"],
  video: [".mp4", ".webm", ".mov", ".mkv"],
};

export function isInputParameterType(type: string): type is MediaInputParameterType {
  return (MEDIA_INPUT_PARAMETER_TYPES as readonly string[]).includes(type);
}

/** One input file of a job as uploaded to the volume (`exchange/in/<jobId>-<parameter>-<name>`). */
export type MediaJobInput = { parameter: string; sourcePath: string; remoteKey: string; bytes: number; sha256: string; uploadedAt: string; remoteDeleted: boolean };

/** One value an agent may set on an imported graph: which node input it writes, with its bounds. */
export type MediaTemplateParameter = {
  name: string;
  type: MediaParameterType;
  nodeId: string;
  input: string;
  required: boolean;
  default: string | number | boolean | null;
  min: number | null;
  max: number | null;
  enum: string[] | null;
  description: string | null;
  /** BL-132 input types only: accepted extensions (lower-case, with the dot); absent = the type's default list. */
  accept?: string[] | null;
  /** BL-132 input types only: size limit in bytes (≤ 500 MB); absent = 500 MB. */
  maxBytes?: number | null;
  /** BL-184 stage 2: an image input that is the video's first or last frame (set by the Operator); absent = neither. */
  role?: MediaFrameRole | null;
};

export type MediaFrameRole = "first_frame" | "last_frame";

/** BL-184 stage 2 (ADR 0038 §4): what a video job records once the storyboard gate let it through with a link. */
export type MediaStoryboardLink = { storyboardId: string; versionNumber: number; segmentId: string };

/**
 * BL-184 stage 2: the storyboard gate, injected (`./index.ts` wires the storyboards module's; this module knows nothing else about
 * storyboards, AGENTS.md §M). It lets a job through -- with the link to record, or null -- or throws `storyboard_not_approved`.
 */
/**
 * BL-194 (ADR 0040): which video a new job is made for, injected (`./index.ts` wires the shared video-projects module). An explicit
 * number that cannot be linked throws (nothing is created); an inherited one that cannot be linked gives null.
 */
export type MediaVideoLink = {
  resolve(input: { channelId: string; videoNumber?: string | null; storyboardId?: string | null; planId?: string | null }): Promise<string | null>;
};

export type MediaStoryboardGate = {
  check(input: { channelId: string; firstFrameSha256: string | null; lastFrameSha256: string | null; link: { storyboardId: string; segmentId: string } | null }): Promise<MediaStoryboardLink | null>;
};

/** The model folders on the network volume (`models/<folder>/`), the ComfyUI `extra_model_paths.yaml` names. */
export const MEDIA_MODEL_FOLDERS = ["checkpoints", "diffusion_models", "text_encoders", "vae", "loras", "clip_vision", "audio_encoders", "upscale_models", "controlnet", "embeddings"] as const;
export type MediaModelFolder = (typeof MEDIA_MODEL_FOLDERS)[number];

/** A model a template loads (BL-132): declared in a registry template's `models`, derived from a local template's graph. */
export type MediaModelReference = { folder: MediaModelFolder | null; file: string; sha256: string | null };

export type MediaWorkflowTemplate = {
  templateId: string;
  name: string;
  version: number;
  description: string | null;
  /** BL-132: `owner` = imported by hand on this device (local), `factory` = installed from the factory template registry. */
  source: "owner" | "factory";
  /** BL-132: a factory template's declared models; for a local template, the literal model names its loader nodes use. */
  models: MediaModelReference[];
  /** BL-133: the GPUs a registry template asks for (null = none declared). */
  gpu: MediaGpuPlan | null;
  /** BL-159: the lowest host CUDA version a registry template needs (null = none declared). */
  minCudaVersion: string | null;
  parameters: MediaTemplateParameter[];
  /** Node ids whose `filename_prefix` is rewritten to `<jobId>/...` so outputs land in the job's folder. */
  outputNodeIds: string[];
  nodeCount: number;
  createdAt: string;
  updatedAt: string;
  /** BL-184 stage 3: what the template makes, by its save nodes (video before audio before image); null = not recognised. */
  mediaKind: MediaKind | null;
};

export type MediaKind = "audio" | "image" | "video";

/**
 * BL-184 stage 3 (follow-up): a job's kind for Media's kind tabs -- its template's kind, or, when the template is gone or not
 * recognised, the kind of the files it produced (video before audio before image); null = not known (shown under every tab).
 */
export function jobMediaKind(templateKind: MediaKind | null | undefined, outputFilenames: readonly string[]): MediaKind | null {
  if (templateKind) return templateKind;
  const kinds = new Set<MediaKind>();
  for (const name of outputFilenames) {
    const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
    if (["mp4", "webm", "mov", "mkv", "gif", "m4v"].includes(ext)) kinds.add("video");
    else if (["wav", "mp3", "flac", "ogg", "m4a", "opus", "aac"].includes(ext)) kinds.add("audio");
    else if (["png", "jpg", "jpeg", "webp"].includes(ext)) kinds.add("image");
  }
  return kinds.has("video") ? "video" : kinds.has("audio") ? "audio" : kinds.has("image") ? "image" : null;
}

/** BL-132 (plan §2.5): one audit row as shown in the Web UI and the factory tools. */
export type MediaControlEventView = { at: string; actor: "owner" | "factory" | "sync"; action: string; subject: string; details: Record<string, unknown> | null };

/** BL-132 (plan §2.2): the network volume as RunPod reports it. RunPod bills the rented size. */
/**
 * BL-136 (owner, Telegram 2026-10-06, msg 1709): what occupies the volume, summed from one S3 listing of the whole volume --
 * RunPod's volume API does not report used space. `modelsBytes` counts every object under `models/` (including the
 * Hugging Face cache and folder markers: they take space too), `exchangeBytes` everything under `exchange/`.
 */
export type MediaVolumeUsage = { totalBytes: number; modelsBytes: number; exchangeBytes: number; otherBytes: number; objectCount: number };
/**
 * "No RunPod network volume" (owner, 2026-12-26): none is set, or RunPod answers 404 for the set id. An expected,
 * informational state (`severity: "info"`), answered by the storage/model/runtime reads instead of an error; a session
 * start is refused with `media_no_network_volume` carrying the same reason and hint. See `network-volume.ts`.
 */
export type MediaNoNetworkVolume = { state: "no_network_volume"; reason: "not_set" | "not_found"; volumeId: string | null; severity: "info"; message: string; hint: string };
export type MediaStorageAnswer = MediaStorageStatus | MediaNoNetworkVolume;
export type MediaStorageStatus = { state: "ok"; volumeId: string; dataCenterId: string | null; sizeGb: number; usedGb: number | null; freeGb: number | null; monthlyUsd: number };

/**
 * BL-132 (plan §2.2, owner addition A1): which templates use which model file. `registry` = whether the factory template
 * registry could be read on this device; when it could not, a factory deletion is refused (fail closed).
 */
export type MediaModelUsage = {
  registry: "ok" | "unavailable";
  registryError: string | null;
  users: Array<{ key: string; templateId: string; version: number; source: "factory" | "owner" | "registry" }>;
};

/** A model file on the volume with its verified hash (when a pull recorded one) and the templates that use it. */
export type MediaModelEntry = {
  key: string;
  folder: string;
  name: string;
  bytes: number;
  lastModified: string | null;
  sha256: string | null;
  /** BL-134: the licence the pull recorded from the repo card (null when unknown or none). */
  licenseId: string | null;
  licenseUrl: string | null;
  usedBy: Array<{ templateId: string; version: number; source: "factory" | "owner" | "registry" }>;
};

/** BL-132: what started a template-registry sync (`auto` = the 60 s check found a change). */
export type MediaTemplateSyncTrigger = "auto" | "factory" | "owner";

/** BL-132 (plan §2.3): what a sync did -- or, for a dry run, would do. `unavailable` = the registry could not be read: nothing changed. */
export type MediaTemplateSyncResult = {
  at: string;
  trigger: MediaTemplateSyncTrigger;
  dryRun: boolean;
  outcome: "ok" | "unavailable";
  error: string | null;
  installed: Array<{ templateId: string; version: number }>;
  updated: Array<{ templateId: string; from: number; to: number }>;
  removed: Array<{ templateId: string; version: number }>;
  unchanged: Array<{ templateId: string; version: number }>;
  /** Listed in the index, file not there yet (a file sync still copying): the installed version, if any, stays. */
  pending: Array<{ templateId: string; version: number }>;
  /** Refused with the reason; the installed version, if any, stays. */
  invalid: Array<{ templateId: string; version: number; reason: string }>;
};

export type MediaJobStatus = "queued" | "submitted" | "generating" | "transferring" | "done" | "failed" | "cancelled";
export const MEDIA_JOB_TERMINAL_STATUSES: readonly MediaJobStatus[] = ["done", "failed", "cancelled"];

export type MediaJobOutput = {
  nodeId: string;
  /** ComfyUI's output kind (`images`, `audio`, `gifs`, ...). */
  kind: string;
  filename: string;
  subfolder: string;
  remoteKey: string;
  /** Absolute path under `<workspace>/99 Data Exchange/From YTM/media/<jobId>/`, once pulled. */
  localPath: string | null;
  bytes: number | null;
  sha256: string | null;
  remoteDeleted: boolean;
  assetId: string | null;
  /** Set when the file could not be pulled or was outside the job's folder. */
  note: string | null;
};

export type MediaJob = {
  jobId: string;
  sessionId: string;
  channelId: string;
  templateId: string;
  templateVersion: number;
  params: Record<string, string | number | boolean>;
  status: MediaJobStatus;
  createdBy: "operator" | "agent" | "factory";
  promptId: string | null;
  outputs: MediaJobOutput[];
  assetIds: string[];
  error: string | null;
  createdAt: string;
  submittedAt: string | null;
  finishedAt: string | null;
  /** BL-132: the job's input files as uploaded to the volume (empty when the template has no input parameter). */
  inputs?: MediaJobInput[];
  /**
   * BL-144: live progress from ComfyUI's own execution events, present only while this device watches the job's
   * generation (job-progress.ts). Never estimated.
   */
  progress?: JobLiveProgress;
  /** BL-143 (ADR 0029): the generation plan attempt this job is; null = not part of a plan. */
  plan: { planId: string; stageId: string | null; itemKey: string | null; seed: number | null } | null;
  /** BL-184 stage 2: the storyboard segment this video renders and the approved version it was let through on (null = none). */
  storyboard: MediaStoryboardLink | null;
  /** BL-194 (ADR 0040): the channel's video number this job is made for (given, or its storyboard's / plan's); null = not linked. */
  video: string | null;
};

/** Where this job's outputs are written locally, relative to the From YTM folder. */
export const MEDIA_OUTPUT_SUBDIR = "media";
/**
 * FO-REQ-0002: the file written LAST into `media/<jobId>/` once the job is final (`done`, or `failed` with a folder).
 * Reserved: an output with this name at the job's top level is never pulled over it.
 */
export const MEDIA_JOB_MANIFEST_FILE = "manifest.json";

/** `manifest.json` content (FO-REQ-0002). An explicit allowlist: no credentials, account identities, pod or billing data. */
export type MediaJobManifest = {
  schema: "ytm.media-job-manifest";
  schemaVersion: 1;
  jobId: string;
  sessionId: string;
  channelId: string;
  status: "done" | "failed";
  error: string | null;
  template: { templateId: string; templateVersion: number; name: string | null };
  params: Record<string, string | number | boolean>;
  createdBy: "operator" | "agent" | "factory";
  createdAt: string;
  submittedAt: string | null;
  finishedAt: string;
  device: { deviceId: string | null; hostname: string | null };
  /**
   * BL-194 (ADR 0040/0041): the channel's video number this job is made for (`V49`), null = not linked. Its share of the session's
   * RunPod charge is known only once the session has ended, so it is not here: `Vn_cost.json` next to the release package has it.
   */
  video: string | null;
  /** Delivered files; `path` is relative to `media/<jobId>/`, always with `/` separators. */
  outputs: Array<{ path: string; kind: "image" | "audio" | "video" | "other"; comfyKind: string; nodeId: string; bytes: number; sha256: string; assetId: string | null; note: string | null }>;
  /** Outputs ComfyUI produced that are NOT in the folder, with the reason. */
  missing: Array<{ nodeId: string; comfyKind: string; filename: string; subfolder: string; note: string | null }>;
};
/** The volume prefix ComfyUI writes to (`--output-directory /workspace/exchange`) and the only prefix the janitor touches. */
export const EXCHANGE_PREFIX = "exchange/";
/** Reference inputs for ComfyUI (`--input-directory /workspace/exchange/in`); never cleaned by the janitor. */
export const EXCHANGE_INPUT_PREFIX = "exchange/in/";

export type MediaCredentialsTestResult = {
  runpod: { ok: true } | { ok: false; message: string };
  s3: { ok: true } | { ok: false; message: string } | { skipped: true; reason: string };
  verifiedAt: string | null;
};
