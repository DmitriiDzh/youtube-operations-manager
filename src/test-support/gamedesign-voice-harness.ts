import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createKeyFile, type KeyFileAccess } from "@/lib/device-key-file";
import { createDeviceSecrets, createMemoryDeviceSecretStore } from "@/lib/device-secrets";
import type { StoredChannelVoice, StoredElevenlabsSpeechJob, StoredGamedesignVoiceBatch, StoredGamedesignVoiceTake } from "@/lib/db";
import { createElevenlabsSpeechServices, createElevenlabsWorker, ELEVENLABS_AGENT_FILE_MAX_BYTES, readAgentOutputFile, type ElevenlabsSpeechDeps, type ElevenlabsStore } from "@/lib/elevenlabs-speech";
import { createGamedesignVoiceServices, type GamedesignVoiceAuditEntry, type GamedesignVoiceStore } from "@/lib/gamedesign-voice";
import { DomainError, isDomainError } from "@/lib/shared-domain";
import { createAgentVoiceFiles, createVoiceRegistryServices, createVoiceResolver, type VoiceStore } from "@/lib/voice-registry";
import { createGamedesignVoiceFiles, createGamedesignVoicePorts, GAMEDESIGN_VOICE_JOB_ACTOR, gamedesignVoiceProviderPort } from "@/composition/gamedesign-voice";

// BL-302 (ADR 0084, GD_VOICE_PLAN.md §14): the acceptance fixture shared by the composition tests and the role's MCP tool tests -- the
// REAL `elevenlabs-speech` services and worker and the REAL voice registry (role scope) over in-memory stores and a fake ElevenLabs.
// Fixture (plan §14): ElevenLabs ON, key stored (no voice switch of its own, owner's Q7), per job 2,000 / per day 10,000 / per month
// 30,000 / active 5, nothing used; role voices "Guard" (vc_gva) and "Child" (vc_gvb) approved, vc_gvc a draft; channel UC1 has vc_1.

export const KEY = "sk_live_TESTKEY_0123456789abcd";
export const SCOPE = "agent:gamedesign";
/** This computer's name in the fixture (AC-17: never in a role answer). */
export const HOSTNAME = "studio-mac-7";
export const sha = (text: string) => createHash("sha256").update(text).digest("hex");

export function elevenlabsStore(): ElevenlabsStore & { jobs: Map<string, StoredElevenlabsSpeechJob> } {
  const jobs = new Map<string, StoredElevenlabsSpeechJob>();
  let settings: string | null = null;
  let account: string | null = null;
  return {
    jobs,
    getSettingsJson: async () => settings,
    setSettingsJson: async (json) => void (settings = json),
    getAccountJson: async () => account,
    setAccountJson: async (json) => void (account = json),
    async insertJob(row) {
      if (row.requestId && [...jobs.values()].some((j) => j.createdBy === row.createdBy && j.requestId === row.requestId)) return false;
      jobs.set(row.jobId, { ...row });
      return true;
    },
    getJob: async (jobId) => jobs.get(jobId) ?? null,
    getJobByRequest: async (createdBy, requestId) => [...jobs.values()].find((j) => j.createdBy === createdBy && j.requestId === requestId) ?? null,
    async listJobs(filter) {
      return [...jobs.values()]
        .filter((j) => (filter.channelId === undefined || j.channelId === filter.channelId) && (filter.statuses === undefined || filter.statuses.includes(j.status)) && (filter.createdSince === undefined || j.createdAt >= filter.createdSince))
        .slice(0, filter.limit)
        .map((j) => ({ ...j }));
    },
    async updateJob(jobId, fromStatus, set) {
      const job = jobs.get(jobId);
      if (!job || job.status !== fromStatus) return false;
      jobs.set(jobId, { ...job, ...set });
      return true;
    },
  };
}

export function voiceStore(): VoiceStore & { rows: Map<string, StoredChannelVoice> } {
  const rows = new Map<string, StoredChannelVoice>();
  return {
    rows,
    async insert(row) {
      if ([...rows.values()].some((r) => r.channelId === row.channelId && r.provider === row.provider && r.status !== "archived" && r.name.toLowerCase() === row.name.toLowerCase())) return false;
      rows.set(row.voiceId, { ...row });
      return true;
    },
    get: async (voiceId) => rows.get(voiceId) ?? null,
    list: async (filter) => [...rows.values()].filter((r) => r.channelId === filter.channelId && (filter.provider === undefined || r.provider === filter.provider)).map((r) => ({ ...r })),
    async update(voiceId, fromStatus, set) {
      const row = rows.get(voiceId);
      if (!row || row.status !== fromStatus) return false;
      rows.set(voiceId, { ...row, ...set });
      return true;
    },
  };
}

export function batchStore(): GamedesignVoiceStore & { batches: Map<string, StoredGamedesignVoiceBatch>; takes: Map<string, StoredGamedesignVoiceTake> } {
  const batches = new Map<string, StoredGamedesignVoiceBatch>();
  const takes = new Map<string, StoredGamedesignVoiceTake>();
  const key = (t: { batchId: string; lineId: string; take: number }) => `${t.batchId}|${t.lineId}|${t.take}`;
  return {
    batches,
    takes,
    async insertBatch(batch, rows) {
      if (batch.requestId && [...batches.values()].some((b) => b.role === batch.role && b.requestId === batch.requestId)) return false;
      batches.set(batch.batchId, { ...batch });
      for (const t of rows) takes.set(key(t), { ...t });
      return true;
    },
    getBatch: async (id) => (batches.has(id) ? { ...batches.get(id)! } : null),
    getBatchByRequest: async (role, requestId) => [...batches.values()].find((b) => b.role === role && b.requestId === requestId) ?? null,
    listBatches: async (f) => [...batches.values()].filter((b) => b.role === f.role && (!f.statuses || f.statuses.includes(b.status))).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, f.limit).map((b) => ({ ...b })),
    async updateBatch(id, from, set) {
      const b = batches.get(id);
      if (!b || !from.statuses.includes(b.status)) return false;
      if (from.contentHash !== undefined && b.contentHash !== from.contentHash) return false;
      if (from.expiresAfter !== undefined && !(b.expiresAt.getTime() > from.expiresAfter.getTime())) return false;
      batches.set(id, { ...b, ...set });
      return true;
    },
    listTakes: async (id) => [...takes.values()].filter((t) => t.batchId === id).map((t) => ({ ...t })),
    async updateTake(k, fromStatus, set) {
      const t = takes.get(key(k));
      if (!t || t.status !== fromStatus) return false;
      takes.set(key(k), { ...t, ...set });
      return true;
    },
  };
}

export const voiceRow = (voiceId: string, channelId: string, name: string, status: StoredChannelVoice["status"], providerVoiceId: string | null): StoredChannelVoice => ({
  voiceId,
  channelId,
  name,
  provider: "elevenlabs",
  providerVoiceId,
  description: `${name}, a designed voice`,
  model: "eleven_ttv_v3",
  status,
  previewsJson: JSON.stringify([1, 2, 3].map((n) => ({ previewId: `p${n}`, file: `elevenlabs/voices/${voiceId}/preview-${n}.mp3`, mimeType: "audio/mpeg", bytes: 2, sha256: "0".repeat(64), sampleRateHz: 44_100, durationSeconds: 4, providerRef: `gen_${voiceId}_${n}`, jobId: null }))),
  approvedPreviewId: status === "approved" ? "p1" : null,
  error: null,
  createdAt: new Date(2026, 11, 1),
  createdBy: GAMEDESIGN_VOICE_JOB_ACTOR,
  approvedAt: null,
  approvedBy: null,
  updatedAt: new Date(2026, 11, 1),
});

/** `designGate`: awaited inside the fake ElevenLabs design call (after it is recorded), so a test can hold a design call open. */
export async function harness(options: { settings?: Record<string, unknown>; at?: Date; designGate?: () => Promise<void> } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "gd-voice-"));
  let keyFileText: string | null = null;
  const keyAccess: KeyFileAccess = { read: async () => keyFileText, write: async (c) => void (keyFileText = JSON.stringify(c)), remove: async () => void (keyFileText = null), randomBytes: (n) => Buffer.alloc(n, 9) };
  const clock = { at: options.at ?? new Date(2026, 11, 15, 15, 0, 0) };
  const elStore = elevenlabsStore();
  const voices = voiceStore();
  for (const row of [voiceRow("vc_gva", SCOPE, "Guard", "approved", "el_guard"), voiceRow("vc_gvb", SCOPE, "Child", "approved", "el_child"), voiceRow("vc_gvc", SCOPE, "Witch", "draft", null), voiceRow("vc_1", "UC1", "Sumire", "approved", "el_sumire")]) voices.rows.set(row.voiceId, row);
  const calls: Array<{ method: string; request: unknown }> = [];
  let id = 0;
  const deps: ElevenlabsSpeechDeps = {
    store: elStore,
    api: {
      getSubscription: async () => ({ tier: "starter", characterCount: 0, characterLimit: null, nextResetAt: null }),
      async textToSpeech(_key, request) {
        calls.push({ method: "textToSpeech", request });
        return { audio: { mimeType: "audio/mpeg", data: Buffer.from(`ID3-${request.text}`) }, chargedChars: null, requestId: "r" };
      },
      textToSpeechWithTimestamps: async () => assert.fail("no timing for the role"),
      soundGeneration: async (_key, request) => (calls.push({ method: "soundGeneration", request }), { audio: { mimeType: "audio/mpeg", data: Buffer.from("ID3-sfx") }, chargedChars: null, requestId: "s" }),
      composeMusic: async () => assert.fail("no music"),
      async designVoice(_key, request) {
        calls.push({ method: "designVoice", request });
        await options.designGate?.();
        return { previews: [1, 2, 3].map((n) => ({ generatedVoiceId: `gen${calls.length}_${n}`, mimeType: "audio/mpeg", data: Buffer.from(`P${n}`), durationSeconds: 4 })), text: null };
      },
      async createVoiceFromDesign(_key, request) {
        calls.push({ method: "createVoiceFromDesign", request });
        return { voiceId: `saved_${request.generatedVoiceId}` };
      },
    },
    secret: createDeviceSecrets({ store: createMemoryDeviceSecretStore(), keyFile: createKeyFile(keyAccess, (detail) => new DomainError({ code: "encryption_key_not_configured", message: detail })) }).slot("elevenlabs"),
    workspace: {
      resolveOutputRoot: async () => assert.fail("no channel output for the role"),
      async resolveAgentOutputRoot(scope) {
        const dir = path.join(root, "agent-sounds", scope);
        await mkdir(dir, { recursive: true });
        return dir;
      },
    },
    files: {
      async writeOutput(p, data) {
        await mkdir(path.dirname(p), { recursive: true });
        await writeFile(p, data);
        return { bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") };
      },
      async writeManifest(p, manifest) {
        await mkdir(path.dirname(p), { recursive: true });
        await writeFile(p, JSON.stringify(manifest));
      },
      removeOutput: async (p) => rm(p, { force: true }),
      readOutput: readAgentOutputFile,
    },
    assets: { register: async () => assert.fail("no asset catalog for the role"), findByLocalPath: async () => null },
    device: async () => ({ deviceId: "dev-1", hostname: HOSTNAME }),
    isChannelConnected: async () => true,
    isGatewayEnabled: async () => true,
    voices: { resolve: (input) => createVoiceResolver(voices).resolve(input) },
    clock: { now: () => new Date(clock.at) },
    generateId: () => `id${++id}`,
    withCreateLock: (() => {
      let tail: Promise<unknown> = Promise.resolve();
      return <T>(run: () => Promise<T>) => {
        const result = tail.then(run, run);
        tail = result.catch(() => undefined);
        return result as Promise<T>;
      };
    })(),
  };
  const speech = createElevenlabsSpeechServices(deps);
  const worker = createElevenlabsWorker(deps);
  await speech.setKey({ apiKey: KEY });
  await speech.updateSettings({ enabled: true, maxCharsPerJob: 2_000, maxCharsPerDay: 10_000, maxCharsPerMonth: 30_000, maxActiveJobs: 5, ...(options.settings ?? {}) });
  calls.length = 0;
  let rid = 0;
  const registry = createVoiceRegistryServices({ store: voices, files: createAgentVoiceFiles(async () => path.join(root, "agent-sounds", "gamedesign")), providers: { elevenlabs: gamedesignVoiceProviderPort(async () => speech) }, clock: { now: () => new Date(clock.at) }, generateId: () => `gd${++rid}`, scope: SCOPE });
  const catalog = { models: ["eleven_v4", "eleven_v3", "eleven_multilingual_v2", "eleven_flash_v2_5"], defaultModel: "eleven_v4", designModel: "eleven_ttv_v3", outputFormats: ["mp3_44100_128", "mp3_44100_192", "mp3_44100_96", "mp3_44100_64"], defaultPreviewText: "D".repeat(140) };
  const ports = createGamedesignVoicePorts({ speech: async () => speech, registry: async () => registry, catalog });
  const store = batchStore();
  const audits: GamedesignVoiceAuditEntry[] = [];
  let hex = 0;
  let tail: Promise<unknown> = Promise.resolve();
  const gd = createGamedesignVoiceServices({
    store,
    ...ports,
    audit: async (entry) => void audits.push(entry),
    assertDeviceAvailable: async () => undefined,
    clock: { now: () => new Date(clock.at) },
    generateHexId: () => (++hex).toString(16).padStart(16, "0"),
    withLock: <T>(run: () => Promise<T>) => {
      const result = tail.then(run, run);
      tail = result.catch(() => undefined);
      return result as Promise<T>;
    },
    log: () => undefined,
  });
  const speechJobs = () => [...elStore.jobs.values()].filter((j) => j.createdBy === GAMEDESIGN_VOICE_JOB_ACTOR && j.kind === "speech");
  /** The role's voice files (done takes, previews) over the same speech service and registry, as the routes read them. */
  const voiceFiles = createGamedesignVoiceFiles({ speech: async () => speech, registry: async () => registry, roleRoot: async () => path.join(root, "agent-sounds", "gamedesign"), read: readAgentOutputFile, maxBytes: ELEVENLABS_AGENT_FILE_MAX_BYTES });
  return {
    root, clock, elStore, voices, calls, speech, worker, registry, store, audits, gd, speechJobs, voiceFiles,
    /** The ElevenLabs worker runs every queued take (real worker, fake API). */
    runWorker: async () => {
      for (let i = 0; i < 5; i += 1) await Promise.all(await worker.tick());
    },
    /** Another computer's (or the Factory's) characters already used today. */
    useToday: (chars: number) => elStore.jobs.set(`el_used_${chars}`, { ...(speechJobs()[0] ?? {}), jobId: `el_used_${chars}`, channelId: "UC1", requestId: null, requestHash: "x", kind: "speech", model: "eleven_v4", text: "x", paramsJson: "{}", status: "done", chars, chargedChars: chars, estimateUsd: 0, costUsd: 0, costBasis: "list_price", outputsJson: "[]", error: null, errorCode: null, attempts: 1, nextAttemptAt: null, createdBy: "factory", createdAt: new Date(clock.at), submittedAt: new Date(clock.at), finishedAt: new Date(clock.at), updatedAt: new Date(clock.at), video: null }),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

export async function expectCode(promise: Promise<unknown>, code: string): Promise<Record<string, unknown>> {
  try {
    await promise;
  } catch (error) {
    assert.ok(isDomainError(error), String(error));
    assert.equal(error.code, code, error.message);
    return (error.details ?? {}) as Record<string, unknown>;
  }
  assert.fail(`expected ${code}`);
}

