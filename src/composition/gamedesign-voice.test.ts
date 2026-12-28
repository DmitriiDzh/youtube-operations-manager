import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createKeyFile, type KeyFileAccess } from "@/lib/device-key-file";
import { createDeviceSecrets, createMemoryDeviceSecretStore } from "@/lib/device-secrets";
import type { StoredChannelVoice, StoredElevenlabsSpeechJob, StoredGamedesignVoiceBatch, StoredGamedesignVoiceTake } from "@/lib/db";
import { createElevenlabsSpeechServices, createElevenlabsWorker, type ElevenlabsSpeechDeps, type ElevenlabsStore } from "@/lib/elevenlabs-speech";
import { createGamedesignVoiceServices, gamedesignVoiceRoleSurface, type GamedesignVoiceAuditEntry, type GamedesignVoiceStore } from "@/lib/gamedesign-voice";
import { DomainError, isDomainError } from "@/lib/shared-domain";
import { createVoiceRegistryServices, createVoiceResolver, type VoiceStore } from "@/lib/voice-registry";
import { createAgentVoiceFiles } from "@/lib/voice-registry/adapters/files";
import { createGamedesignVoicePorts, gamedesignVoiceProviderPort, lazyGamedesignVoice } from "./gamedesign-voice";

// BL-302 (ADR 0084, GD_VOICE_PLAN.md §14) stage-2 acceptance, over the REAL `elevenlabs-speech` services and worker and the REAL voice
// registry (role scope) with in-memory stores and a fake ElevenLabs. Expected values are worked out by hand from the plan, never
// copied from a run. Fixture (plan §14): ElevenLabs ON, key stored (no voice switch of its own, owner's Q7), per job 2,000 / per day 10,000 / per month 30,000
// / active 5, nothing used; role voices "Guard" (vc_gva) and "Child" (vc_gvb) approved, vc_gvc a draft; channel UC1 has vc_1.

const KEY = "sk_live_TESTKEY_0123456789abcd";
const SCOPE = "agent:gamedesign";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function elevenlabsStore(): ElevenlabsStore & { jobs: Map<string, StoredElevenlabsSpeechJob> } {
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

function voiceStore(): VoiceStore & { rows: Map<string, StoredChannelVoice> } {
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

function batchStore(): GamedesignVoiceStore & { batches: Map<string, StoredGamedesignVoiceBatch>; takes: Map<string, StoredGamedesignVoiceTake> } {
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

const voiceRow = (voiceId: string, channelId: string, name: string, status: StoredChannelVoice["status"], providerVoiceId: string | null): StoredChannelVoice => ({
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
  createdBy: "gamedesign-voice",
  approvedAt: null,
  approvedBy: null,
  updatedAt: new Date(2026, 11, 1),
});

async function harness(options: { settings?: Record<string, unknown>; at?: Date } = {}) {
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
    },
    assets: { register: async () => assert.fail("no asset catalog for the role"), findByLocalPath: async () => null },
    device: async () => ({ deviceId: "dev-1", hostname: "mac" }),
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
  const speechJobs = () => [...elStore.jobs.values()].filter((j) => j.createdBy === "gamedesign-voice" && j.kind === "speech");
  return {
    root, clock, elStore, voices, calls, speech, worker, registry, store, audits, gd, speechJobs,
    /** The ElevenLabs worker runs every queued take (real worker, fake API). */
    runWorker: async () => {
      for (let i = 0; i < 5; i += 1) await Promise.all(await worker.tick());
    },
    /** Another computer's (or the Factory's) characters already used today. */
    useToday: (chars: number) => elStore.jobs.set(`el_used_${chars}`, { ...(speechJobs()[0] ?? {}), jobId: `el_used_${chars}`, channelId: "UC1", requestId: null, requestHash: "x", kind: "speech", model: "eleven_v4", text: "x", paramsJson: "{}", status: "done", chars, chargedChars: chars, estimateUsd: 0, costUsd: 0, costBasis: "list_price", outputsJson: "[]", error: null, errorCode: null, attempts: 1, nextAttemptAt: null, createdBy: "factory", createdAt: new Date(clock.at), submittedAt: new Date(clock.at), finishedAt: new Date(clock.at), updatedAt: new Date(clock.at), video: null }),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<Record<string, unknown>> {
  try {
    await promise;
  } catch (error) {
    assert.ok(isDomainError(error), String(error));
    assert.equal(error.code, code, error.message);
    return (error.details ?? {}) as Record<string, unknown>;
  }
  assert.fail(`expected ${code}`);
}

type Batch = { batch: { batchId: string; status: string; contentHash: string; quote: Record<string, unknown>; progress: Record<string, number>; pausedReason: string | null; failedReason: string | null }; takes?: Array<{ lineId: string; take: number; status: string; jobId: string | null; errorCode: string | null; voiceId: string | null }> };
const lines3 = (text = "x".repeat(10)) => ["L1", "L2", "L3"].map((lineId, i) => ({ lineId, voiceId: i === 2 ? "vc_gvb" : "vc_gva", text }));

test("AC-1/AC-2: the quote counts characters x takes as credits, per voice, and a dry run stores nothing; the hash is SHA-256 of the canonical content", async () => {
  const h = await harness();
  try {
    const input = { lines: [{ lineId: "L1", voiceId: "vc_gva", text: "Halt! Who goes there?" }, { lineId: "L2", voiceId: "vc_gva", text: "Run!" }], takes: 2 };
    const dry = (await h.gd.submitSpeech({ ...input, dryRun: true })) as { dryRun: boolean; allowed: boolean; quote: Record<string, unknown>; contentHash: string };
    assert.deepEqual([dry.allowed, dry.quote.characters, dry.quote.credits, dry.quote.takes, dry.quote.lines], [true, 50, 50, 4, 2]);
    assert.deepEqual(dry.quote.perVoice, [{ voiceId: "vc_gva", name: "Guard", lines: 2, characters: 50 }]);
    assert.deepEqual(dry.quote.fits, { perJob: true, today: true, thisMonth: true });
    assert.equal(h.store.batches.size + h.elStore.jobs.size, 0, "a dry run stores no batch and no job");
    // The canonical content, written out by hand (plan §5.1), and its SHA-256.
    const canonical = '{"schema":"gd-voice-batch/1","kind":"speech","model":"eleven_v4","outputFormat":"mp3_44100_128","voiceSettings":null,"seed":null,"takes":2,"lines":[{"lineId":"L1","voiceId":"vc_gva","providerVoiceId":"el_guard","text":"Halt! Who goes there?","characters":21},{"lineId":"L2","voiceId":"vc_gva","providerVoiceId":"el_guard","text":"Run!","characters":4}]}';
    assert.equal(dry.contentHash, sha(canonical));
    const stored = (await h.gd.submitSpeech(input)) as Batch;
    assert.deepEqual([stored.batch.status, stored.batch.contentHash], ["pending_approval", sha(canonical)]);
    // AC-2: the first use -- 141 lines, 4,230 characters (30 each), two takes: 8,460 credits, accepted.
    const first = (await h.gd.submitSpeech({ lines: Array.from({ length: 141 }, (_, i) => ({ lineId: `n${i}`, voiceId: "vc_gvb", text: "y".repeat(30) })), takes: 2 })) as Batch;
    assert.deepEqual([first.batch.quote.characters, first.batch.quote.credits, first.batch.quote.takes], [8_460, 8_460, 282]);
  } finally {
    await h.cleanup();
  }
});

test("AC-3/AC-22: a batch waiting for the owner sends nothing after any number of ticks (speech and design); the role has no tool that starts it", async () => {
  const h = await harness();
  try {
    await h.gd.submitSpeech({ lines: lines3() });
    await h.gd.submitDesign({ voices: [{ name: "Sentry", description: "a stern young sentry", previewText: "s".repeat(120) }] });
    for (let i = 0; i < 3; i += 1) await h.gd.tick();
    await h.runWorker();
    assert.equal(h.elStore.jobs.size, 0);
    assert.deepEqual(h.calls, []);
    assert.equal([...h.voices.rows.values()].filter((v) => v.channelId === SCOPE).length, 3, "no registry row made");
    assert.deepEqual(Object.keys(gamedesignVoiceRoleSurface(h.gd)).sort(), ["getBatch", "getStatus", "listBatches", "listVoices", "pick", "submitDesign", "submitSpeech", "withdraw"]);
  } finally {
    await h.cleanup();
  }
});

test("AC-4/AC-12: approval is bound to the shown hash, once; a stored change after approval fails the batch with nothing more sent; reject after approve is refused", async () => {
  const h = await harness();
  try {
    const a = (await h.gd.submitSpeech({ lines: lines3() })) as Batch;
    const b = (await h.gd.submitSpeech({ lines: lines3("x".repeat(9) + "y") })) as Batch;
    assert.notEqual(a.batch.contentHash, b.batch.contentHash, "one character changed is another batch");
    await expectCode(h.gd.approve(a.batch.batchId, { contentHash: b.batch.contentHash }, "owner"), "gamedesign_batch_changed");
    assert.equal(h.store.batches.get(a.batch.batchId)!.status, "pending_approval");
    const ok = (await h.gd.approve(a.batch.batchId, { contentHash: a.batch.contentHash }, "owner")) as Batch;
    const again = (await h.gd.approve(a.batch.batchId, { contentHash: a.batch.contentHash }, "owner")) as Batch;
    assert.deepEqual([ok.batch.status, again.batch.status, h.audits.length], ["approved", "approved", 1]);
    await expectCode(h.gd.reject(a.batch.batchId, {}, "owner"), "gamedesign_batch_invalid_state");
    // Two ticks at once: one job per take, never two (in flight at most 2).
    await Promise.all([h.gd.tick(), h.gd.tick()]);
    assert.equal(h.speechJobs().length, 2);
    // A stored line edited after the approval: nothing more is sent; the batch fails with gamedesign_batch_changed.
    const row = h.store.batches.get(a.batch.batchId)!;
    h.store.batches.set(a.batch.batchId, { ...row, contentJson: row.contentJson.replace('"text":"xxxxxxxxxx"', '"text":"xxxxxxxxxz"') });
    await h.gd.tick();
    const failed = (await h.gd.getBatch({ batchId: a.batch.batchId })) as Batch;
    assert.deepEqual([failed.batch.status, failed.batch.failedReason], ["failed", "gamedesign_batch_changed"]);
    assert.equal(h.speechJobs().length, 2);
    // 3 lines x 1 take: the one unsent take and the two queued (never sent) ones are cancelled.
    assert.equal(failed.takes!.filter((t) => t.status === "cancelled").length, 3, "the unsent take and the two queued ones are cancelled");
  } finally {
    await h.cleanup();
  }
});

test("AC-12: a restart between creating a job and storing its id replays the same job (deterministic request id)", async () => {
  const h = await harness();
  try {
    const a = (await h.gd.submitSpeech({ lines: [{ lineId: "L1", voiceId: "vc_gva", text: "Halt!" }] })) as Batch;
    await h.gd.approve(a.batch.batchId, { contentHash: a.batch.contentHash }, "owner");
    // The previous process created the job and died before storing its id.
    const made = (await h.speech.createJob({ voice: "vc_gva", text: "Halt!", model: "eleven_v4", outputFormat: "mp3_44100_128", requestId: `gdv-${a.batch.batchId}-L1-t1` }, "gamedesign-voice", { agentScope: "gamedesign", expectedProviderVoiceId: "el_guard" })) as { job: { jobId: string } };
    await h.gd.tick();
    const got = (await h.gd.getBatch({ batchId: a.batch.batchId })) as Batch;
    assert.equal(got.takes![0].jobId, made.job.jobId);
    assert.equal(h.speechJobs().length, 1);
    await h.runWorker();
    await h.gd.tick();
    assert.equal(((await h.gd.getBatch({ batchId: a.batch.batchId })) as Batch).batch.status, "done");
    assert.equal(h.calls.length, 1);
  } finally {
    await h.cleanup();
  }
});

test("AC-5: a voice archived after approval fails its takes (no job), the other voice's takes proceed, the batch ends done_with_errors", async () => {
  const h = await harness();
  try {
    const a = (await h.gd.submitSpeech({ lines: lines3(), takes: 1 })) as Batch;
    await h.gd.approve(a.batch.batchId, { contentHash: a.batch.contentHash }, "owner");
    const guard = h.voices.rows.get("vc_gva")!;
    h.voices.rows.set("vc_gva", { ...guard, status: "archived" });
    for (let i = 0; i < 3; i += 1) {
      await h.gd.tick();
      await h.runWorker();
    }
    await h.gd.tick();
    const got = (await h.gd.getBatch({ batchId: a.batch.batchId })) as Batch;
    assert.deepEqual(got.takes!.map((t) => [t.lineId, t.status, t.errorCode]), [["L1", "failed", "gamedesign_voice_changed"], ["L2", "failed", "gamedesign_voice_changed"], ["L3", "done", null]]);
    assert.equal(got.batch.status, "done_with_errors");
    assert.deepEqual(h.calls.map((c) => (c.request as { voiceId: string }).voiceId), ["el_child"]);
  } finally {
    await h.cleanup();
  }
});

test("AC-6/AC-8: the per-job limit applies to each line (301 over 300 refused, 300 accepted), the 500-character line cap, never the batch total; a batch over the month alone is refused", async () => {
  const h = await harness({ settings: { maxCharsPerJob: 300 } });
  const h2 = await harness();
  try {
    const over = await expectCode(h.gd.submitSpeech({ lines: [{ lineId: "big", voiceId: "vc_gva", text: "a".repeat(301) }] }), "elevenlabs_limit_exceeded");
    assert.deepEqual([over.limit, over.lineId], ["per_job", "big"]);
    assert.equal(((await h.gd.submitSpeech({ lines: [{ lineId: "big", voiceId: "vc_gva", text: "a".repeat(300) }] })) as Batch).batch.status, "pending_approval");
    const cap = await expectCode(h2.gd.submitSpeech({ lines: [{ lineId: "long", voiceId: "vc_gva", text: "a".repeat(501) }] }), "validation_failed");
    assert.equal(cap.lineId, "long");
    assert.equal(((await h2.gd.submitSpeech({ lines: [{ lineId: "long", voiceId: "vc_gva", text: "a".repeat(500) }] })) as Batch).batch.status, "pending_approval");
    // 8,460 credits is not refused by a 2,000 per-job limit (it holds per take).
    assert.equal(((await h2.gd.submitSpeech({ lines: Array.from({ length: 141 }, (_, i) => ({ lineId: `n${i}`, voiceId: "vc_gvb", text: "y".repeat(30) })), takes: 2 })) as Batch).batch.quote.credits, 8_460);
    // AC-8: month 30,000; 2 x 300 lines of 50 = 30,000 fits; a per-month limit of 5,000 refuses 8,460 at submit.
    const h3 = await harness({ settings: { maxCharsPerMonth: 5_000 } });
    try {
      const month = await expectCode(h3.gd.submitSpeech({ lines: Array.from({ length: 141 }, (_, i) => ({ lineId: `n${i}`, voiceId: "vc_gvb", text: "y".repeat(30) })), takes: 2 }), "elevenlabs_limit_exceeded");
      assert.equal(month.limit, "per_month");
      assert.equal(h3.store.batches.size, 0);
    } finally {
      await h3.cleanup();
    }
    await expectCode(h2.gd.submitSpeech({ lines: Array.from({ length: 300 }, (_, i) => ({ lineId: `m${i}`, voiceId: "vc_gvb", text: "y".repeat(67) })) }), "gamedesign_batch_too_large");
  } finally {
    await h.cleanup();
    await h2.cleanup();
  }
});

for (const [used, created, paused] of [[40, 6, false], [41, 5, true]] as const) {
  test(`AC-7: day cap 100, ${used} already used: ${created} of 6 ten-character takes created${paused ? ", then paused per_day until local midnight, never re-approved" : ""}`, async () => {
    const h = await harness({ settings: { maxCharsPerDay: 100 } });
    try {
      h.useToday(used);
      const a = (await h.gd.submitSpeech({ lines: lines3(), takes: 2 })) as Batch;
      assert.equal(a.batch.quote.credits, 60);
      await h.gd.approve(a.batch.batchId, { contentHash: a.batch.contentHash }, "owner");
      for (let i = 0; i < 4; i += 1) {
        await h.gd.tick();
        await h.runWorker();
      }
      await h.gd.tick();
      const got = (await h.gd.getBatch({ batchId: a.batch.batchId })) as Batch;
      assert.equal(h.speechJobs().length, created);
      assert.deepEqual([got.batch.status, got.batch.pausedReason], paused ? ["paused", "per_day"] : ["done", null]);
      if (paused) {
        h.clock.at = new Date(2026, 11, 16, 0, 0, 1);
        await h.gd.tick();
        await h.runWorker();
        await h.gd.tick();
        assert.equal(h.speechJobs().length, 6);
        assert.equal(((await h.gd.getBatch({ batchId: a.batch.batchId })) as Batch).batch.status, "done");
        assert.equal(h.audits.length, 1, "the approval is not repeated");
      }
    } finally {
      await h.cleanup();
    }
  });
}

test("plan §4: at most 2 of the role's takes in flight across ALL its batches; one active-job slot is always left to the others", async () => {
  const h = await harness();
  try {
    const a = (await h.gd.submitSpeech({ lines: lines3() })) as Batch;
    const b = (await h.gd.submitSpeech({ lines: lines3("v".repeat(10)) })) as Batch;
    for (const x of [a, b]) await h.gd.approve(x.batch.batchId, { contentHash: x.batch.contentHash }, "owner");
    await h.gd.tick();
    assert.equal(h.speechJobs().length, 2, "two approved batches still share the role's 2");
    await h.runWorker();
    // The Factory now holds 3 of the 5 active slots: the role may add 1 (3 + 1 = 4 = 5 - 1).
    const factory = (n: number) => {
      for (let i = 0; i < n; i += 1) h.elStore.jobs.set(`el_factory_${i}`, { ...h.speechJobs()[0], jobId: `el_factory_${i}`, channelId: "UC1", requestId: null, createdBy: "factory", status: "running", chars: 1 });
    };
    factory(3);
    await h.gd.tick();
    assert.equal(h.speechJobs().filter((j) => j.status === "queued").length, 1);
    // A 4th Factory job: no slot left for the role; with nothing of its own in flight the batch says why it waits.
    await h.runWorker();
    factory(4);
    await h.gd.tick();
    assert.equal(h.speechJobs().length, 3);
    const waiting = [await h.gd.getBatch({ batchId: a.batch.batchId }), await h.gd.getBatch({ batchId: b.batch.batchId })] as Batch[];
    assert.ok(waiting.some((x) => x.batch.pausedReason === "active_jobs"), JSON.stringify(waiting.map((x) => x.batch.pausedReason)));
  } finally {
    await h.cleanup();
  }
});

test("AC-14: a take whose credits differ from its quote is never created; the batch fails gamedesign_quote_mismatch", async () => {
  const h = await harness();
  try {
    const a = (await h.gd.submitSpeech({ lines: lines3() })) as Batch;
    await h.gd.approve(a.batch.batchId, { contentHash: a.batch.contentHash }, "owner");
    const key = `${a.batch.batchId}|L1|1`;
    h.store.takes.set(key, { ...h.store.takes.get(key)!, credits: 9 });
    await h.gd.tick();
    const got = (await h.gd.getBatch({ batchId: a.batch.batchId })) as Batch;
    assert.deepEqual([got.batch.status, got.batch.failedReason, h.speechJobs().length], ["failed", "gamedesign_quote_mismatch", 0]);
  } finally {
    await h.cleanup();
  }
});

test("AC-9/AC-10 (amended, owner's Q7): ElevenLabs off refuses submit/design/pick; approved batches pause (approve still allowed) and resume; queued takes follow the worker; no key pauses and resumes", async () => {
  const h = await harness();
  try {
    const a = (await h.gd.submitSpeech({ lines: lines3() })) as Batch;
    await h.gd.approve(a.batch.batchId, { contentHash: a.batch.contentHash }, "owner");
    await h.gd.tick();
    assert.equal(h.speechJobs().length, 2, "the role's in-flight cap: 2 of a's 3 takes queued");
    h.clock.at = new Date(h.clock.at.getTime() + 60_000);
    const p = (await h.gd.submitSpeech({ lines: lines3("p".repeat(10)) })) as Batch;
    await h.speech.updateSettings({ enabled: false });
    const before = h.store.batches.size;
    for (const call of [h.gd.submitSpeech({ lines: lines3() }), h.gd.submitDesign({ voices: [{ name: "Sentry", description: "a stern young sentry" }] }), h.gd.pick({ voiceId: "vc_gvc", previewId: "p1" })]) await expectCode(call, "elevenlabs_disabled");
    assert.equal(h.store.batches.size, before, "nothing stored");
    const dry = (await h.gd.submitSpeech({ lines: lines3(), dryRun: true })) as { allowed: boolean; refusal: { code: string } };
    assert.deepEqual([dry.allowed, dry.refusal.code], [false, "elevenlabs_disabled"]);
    // The owner's decision has no switch precondition; the approved batch waits paused like every other.
    assert.equal(((await h.gd.approve(p.batch.batchId, { contentHash: p.batch.contentHash }, "owner")) as Batch).batch.status, "approved");
    await h.gd.tick();
    const pausedA = (await h.gd.getBatch({ batchId: a.batch.batchId })) as Batch;
    const pausedP = (await h.gd.getBatch({ batchId: p.batch.batchId })) as Batch;
    assert.deepEqual([pausedA.batch.status, pausedA.batch.pausedReason, pausedP.batch.status, pausedP.batch.pausedReason, h.speechJobs().length], ["paused", "elevenlabs_disabled", "paused", "elevenlabs_disabled", 2]);
    // The two takes queued before the switch-off follow the ElevenLabs worker: failed, not charged, never re-sent by the batch.
    await h.runWorker();
    assert.equal(h.calls.length, 0, "nothing reaches ElevenLabs while the switch is off");
    await h.speech.updateSettings({ enabled: true });
    await h.gd.tick();
    const resumedA = (await h.gd.getBatch({ batchId: a.batch.batchId })) as Batch;
    assert.deepEqual(resumedA.takes!.map((t) => [t.lineId, t.status, t.errorCode]), [["L1", "failed", "elevenlabs_disabled"], ["L2", "failed", "elevenlabs_disabled"], ["L3", "created", null]]);
    assert.deepEqual([resumedA.batch.status, resumedA.batch.pausedReason, ((await h.gd.getBatch({ batchId: p.batch.batchId })) as Batch).batch.status, h.speechJobs().length], ["rendering", null, "rendering", 4]);

    // AC-10: no key → submit refused; the approved batch pauses with nothing sent and resumes once a key is stored.
    await h.speech.clearKey();
    await expectCode(h.gd.submitSpeech({ lines: lines3() }), "elevenlabs_key_missing");
    await h.gd.tick();
    assert.deepEqual([((await h.gd.getBatch({ batchId: p.batch.batchId })) as Batch).batch.pausedReason, h.speechJobs().length], ["elevenlabs_key_missing", 4]);
    await h.speech.setKey({ apiKey: KEY });
    await h.gd.tick();
    assert.deepEqual([((await h.gd.getBatch({ batchId: p.batch.batchId })) as Batch).batch.status, ((await h.gd.getBatch({ batchId: p.batch.batchId })) as Batch).batch.pausedReason], ["rendering", null]);
    for (let i = 0; i < 3; i += 1) {
      await h.runWorker();
      await h.gd.tick();
    }
    const endA = (await h.gd.getBatch({ batchId: a.batch.batchId })) as Batch;
    assert.deepEqual([endA.batch.status, endA.batch.progress.done, endA.batch.progress.failed, endA.batch.progress.chargedCredits], ["done_with_errors", 1, 2, 10]);
    assert.equal(((await h.gd.getBatch({ batchId: p.batch.batchId })) as Batch).batch.status, "done");
  } finally {
    await h.cleanup();
  }
});

test("AC-11: the role sees only its own batches and voices; a channel voice is unknown to it; a take's job is not an sfx job", async () => {
  const h = await harness();
  try {
    await expectCode(h.gd.getBatch({ batchId: "gdb_00000000000000ff" }), "gamedesign_batch_not_found");
    const a = (await h.gd.submitSpeech({ lines: [{ lineId: "L1", voiceId: "vc_gva", text: "Halt!" }] })) as Batch;
    const row = h.store.batches.get(a.batch.batchId)!;
    h.store.batches.set("gdb_00000000000000ee", { ...row, batchId: "gdb_00000000000000ee", role: "other" });
    await expectCode(h.gd.getBatch({ batchId: "gdb_00000000000000ee" }), "gamedesign_batch_not_found");
    assert.deepEqual(((await h.gd.listBatches({})) as { batches: Array<{ batchId: string }> }).batches.map((b) => b.batchId), [a.batch.batchId]);
    const listed = (await h.gd.listVoices({})) as { voices: Array<Record<string, unknown>> };
    assert.deepEqual(listed.voices.map((v) => v.voiceId).sort(), ["vc_gva", "vc_gvb", "vc_gvc"]);
    assert.ok(listed.voices.every((v) => !("providerVoiceId" in v) && !("createdBy" in v)));
    assert.equal((await expectCode(h.gd.submitSpeech({ lines: [{ lineId: "L1", voiceId: "vc_1", text: "Hi" }] }), "voice_not_approved")).voiceId, "vc_1");
    await expectCode(h.gd.submitSpeech({ lines: [{ lineId: "L1", voiceId: "vc_gvc", text: "Hi" }] }), "voice_not_approved");
    await h.gd.approve(a.batch.batchId, { contentHash: a.batch.contentHash }, "owner");
    await h.gd.tick();
    const jobId = ((await h.gd.getBatch({ batchId: a.batch.batchId })) as Batch).takes![0].jobId!;
    await expectCode(h.speech.getAgentSoundJob(jobId, "gamedesign", "gamedesign"), "elevenlabs_job_not_found");
    const text = JSON.stringify([await h.gd.getBatch({ batchId: a.batch.batchId }), await h.gd.getStatus(), listed]);
    for (const secret of ["el_guard", "estimateUsd", "costUsd", "localPath", "providerVoiceId", "createdBy", "agent:gamedesign", "gamedesign-voice"]) assert.ok(!text.includes(secret), secret);
  } finally {
    await h.cleanup();
  }
});

test("AC-13: an unanswered batch expires after 72 h (approve then refused); an approved one with unsent takes after 7 days becomes expired_unsent", async () => {
  const h = await harness();
  try {
    const a = (await h.gd.submitSpeech({ lines: lines3() })) as Batch;
    const b = (await h.gd.submitSpeech({ lines: lines3("z".repeat(10)) })) as Batch;
    await h.gd.approve(b.batch.batchId, { contentHash: b.batch.contentHash }, "owner");
    await h.speech.updateSettings({ enabled: false }); // b waits, paused
    h.clock.at = new Date(h.clock.at.getTime() + 72 * 3_600_000 - 1_000);
    await h.gd.tick();
    assert.equal(h.store.batches.get(a.batch.batchId)!.status, "pending_approval", "72 h - 1 s: still waiting");
    h.clock.at = new Date(h.clock.at.getTime() + 2_000);
    await h.gd.tick();
    assert.equal(h.store.batches.get(a.batch.batchId)!.status, "expired");
    await expectCode(h.gd.approve(a.batch.batchId, { contentHash: a.batch.contentHash }, "owner"), "gamedesign_batch_expired");
    h.clock.at = new Date(h.clock.at.getTime() + 4 * 24 * 3_600_000);
    await h.gd.tick();
    const got = (await h.gd.getBatch({ batchId: b.batch.batchId })) as Batch;
    assert.deepEqual([got.batch.status, got.takes!.map((t) => t.status).join(",")], ["expired_unsent", "cancelled,cancelled,cancelled"]);
  } finally {
    await h.cleanup();
  }
});

test("AC-16: withdraw before the decision → withdrawn (approve refused); after approval with 3 of 6 sent → stopped, the unsent 3 cancelled", async () => {
  const h = await harness();
  try {
    const a = (await h.gd.submitSpeech({ lines: lines3() })) as Batch;
    assert.equal(((await h.gd.withdraw({ batchId: a.batch.batchId })) as Batch).batch.status, "withdrawn");
    await expectCode(h.gd.approve(a.batch.batchId, { contentHash: a.batch.contentHash }, "owner"), "gamedesign_batch_invalid_state");
    const b = (await h.gd.submitSpeech({ lines: lines3("w".repeat(10)), takes: 2 })) as Batch;
    await h.gd.approve(b.batch.batchId, { contentHash: b.batch.contentHash }, "owner");
    await h.gd.tick();
    await h.runWorker(); // 2 sent and done
    await h.gd.tick(); // 2 more queued
    const third = h.speechJobs().find((j) => j.status === "queued")!;
    h.elStore.jobs.set(third.jobId, { ...third, status: "submitting" }); // the 3rd is already on its way to ElevenLabs
    const stopped = (await h.gd.withdraw({ batchId: b.batch.batchId })) as Batch;
    assert.equal(stopped.batch.status, "stopped");
    const takes = ((await h.gd.getBatch({ batchId: b.batch.batchId })) as Batch).takes!;
    assert.deepEqual([takes.filter((t) => t.status === "done").length, takes.filter((t) => t.status === "created").length, takes.filter((t) => t.status === "cancelled").length], [2, 1, 3]);
    await expectCode(h.gd.withdraw({ batchId: b.batch.batchId }), "gamedesign_batch_invalid_state");
  } finally {
    await h.cleanup();
  }
});

test("AC-21/AC-24: a design batch counts each voice's preview text once (120 + 150 = 270; no text = the default's length); names are unique per role, not across scopes", async () => {
  const h = await harness();
  try {
    const dry = (await h.gd.submitDesign({ voices: [{ name: "Sentry", description: "a stern young sentry", previewText: "s".repeat(120) }, { name: "Kid", description: "a cheeky small kid", previewText: "k".repeat(150) }], dryRun: true })) as { quote: Record<string, unknown> };
    assert.deepEqual([dry.quote.characters, dry.quote.credits, dry.quote.voices], [270, 270, 2]);
    assert.equal(h.store.batches.size, 0);
    const deflt = (await h.gd.submitDesign({ voices: [{ name: "Elder", description: "a slow wise elder" }], dryRun: true })) as { quote: Record<string, unknown> };
    assert.equal(deflt.quote.credits, 140);
    await expectCode(h.gd.submitDesign({ voices: [{ name: "guard", description: "another city guard" }] }), "voice_name_taken");
    await expectCode(h.gd.submitDesign({ voices: [{ name: "Twin", description: "the first twin" }, { name: "twin", description: "the second twin" }] }), "validation_failed");
    assert.equal(((await h.gd.submitDesign({ voices: [{ name: "Sumire", description: "same name as a channel voice" }] })) as Batch).batch.status, "pending_approval");
  } finally {
    await h.cleanup();
  }
});

test("AC-23/AC-25: an approved design calls ElevenLabs once per voice even with two ticks at once; a claim left by a crash is never re-sent; pick saves once", async () => {
  const h = await harness();
  try {
    const d = (await h.gd.submitDesign({ voices: [{ name: "Sentry", description: "a stern young sentry", previewText: "s".repeat(120) }, { name: "Kid", description: "a cheeky small kid", previewText: "k".repeat(150) }] })) as Batch;
    await h.gd.approve(d.batch.batchId, { contentHash: d.batch.contentHash }, "owner");
    await Promise.all([h.gd.tick(), h.gd.tick()]);
    assert.equal(h.calls.filter((c) => c.method === "designVoice").length, 2);
    const done = (await h.gd.getBatch({ batchId: d.batch.batchId })) as Batch;
    assert.equal(done.batch.status, "done");
    const sentry = done.takes!.find((t) => t.lineId === "d1")!.voiceId!;
    // AC-25: pick p2 → approved with p2, exactly one save call; a speech batch may name it; picking again or a channel voice is refused.
    const picked = (await h.gd.pick({ voiceId: sentry, previewId: "p2" })) as { voice: { status: string; approvedPreviewId: string } };
    assert.deepEqual([picked.voice.status, picked.voice.approvedPreviewId], ["approved", "p2"]);
    assert.equal(h.calls.filter((c) => c.method === "createVoiceFromDesign").length, 1);
    assert.equal(((await h.gd.submitSpeech({ lines: [{ lineId: "s1", voiceId: sentry, text: "Stop right there." }] })) as Batch).batch.status, "pending_approval");
    await expectCode(h.gd.pick({ voiceId: sentry, previewId: "p1" }), "voice_invalid_state");
    await expectCode(h.gd.pick({ voiceId: "vc_1", previewId: "p1" }), "voice_not_found");

    // A crash mid-call: the row was claimed (`sending`) and the process died. The next start marks it unknown, never calls again.
    const e = (await h.gd.submitDesign({ voices: [{ name: "Ghost", description: "a faint echoing ghost", previewText: "g".repeat(100) }] })) as Batch;
    await h.gd.approve(e.batch.batchId, { contentHash: e.batch.contentHash }, "owner");
    const key = `${e.batch.batchId}|d1|1`;
    h.store.takes.set(key, { ...h.store.takes.get(key)!, status: "sending", sentAt: new Date(h.clock.at) });
    assert.equal((await h.gd.recoverOnStart()).unknown, 1);
    await h.gd.tick();
    assert.equal(h.calls.filter((c) => c.method === "designVoice").length, 2);
    assert.equal(((await h.gd.getBatch({ batchId: e.batch.batchId })) as Batch).batch.status, "done_with_errors");
  } finally {
    await h.cleanup();
  }
});

test("AC-19: with 10 saved role voices the 11th pick is refused before anything is sent", async () => {
  const h = await harness();
  try {
    for (let i = 0; i < 8; i += 1) h.voices.rows.set(`vc_x${i}`, voiceRow(`vc_x${i}`, SCOPE, `Extra ${i}`, i === 7 ? "archived" : "approved", `el_x${i}`));
    const details = await expectCode(h.gd.pick({ voiceId: "vc_gvc", previewId: "p1" }), "gamedesign_voice_slots_ceiling");
    assert.deepEqual([details.voices, details.maxVoices], [10, 10]);
    assert.equal(h.calls.length, 0);
  } finally {
    await h.cleanup();
  }
});

test("§M: a voice module that fails to build answers gamedesign_voice_unavailable; the role's sound effects never pass through it", async () => {
  let builds = 0;
  const get = lazyGamedesignVoice(async () => {
    builds += 1;
    throw new Error("broken module");
  });
  await expectCode(get(), "gamedesign_voice_unavailable");
  await expectCode(get(), "gamedesign_voice_unavailable");
  assert.equal(builds, 2, "a failed build is retried next time, never cached");
  const h = await harness();
  try {
    const sfx = (await h.speech.createSoundJob({ text: "door creak", durationSeconds: 1 }, "gamedesign", "sfx", { agentScope: "gamedesign" })) as { job: { jobId: string } };
    await h.runWorker();
    assert.equal(((await h.speech.getAgentSoundJob(sfx.job.jobId, "gamedesign", "gamedesign")).job as { status: string }).status, "done");
  } finally {
    await h.cleanup();
  }
});
