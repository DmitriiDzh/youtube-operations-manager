import assert from "node:assert/strict";
import test from "node:test";
import { encryptSecret, decryptSecret } from "@/lib/shared-crypto";
import type { ComfyUiClient, RunpodApiClient, RunpodGpuType, RunpodPod } from "@/lib/media-gateway";
import { DomainError, MEDIA_SESSION_ACTIVE_STATUSES, DEFAULT_MEDIA_SETTINGS, isDomainError, type MediaSettings } from "./contracts";
import { createMediaSessionServices, type MediaSessionStore, type StoredSessionRow } from "./sessions";
import { createMemoryVolumeLockStore, createVolumeLock } from "./volume-lock";

/**
 * A lock whose holder is "active" exactly while held (no cross-module staleness check in these unit tests). Slice 6:
 * `activeSessions` is the database's "no active session" guard on an exclusive insert.
 */
function testLock(opts: { heldBy?: string; activeSessions?: () => number } = {}) {
  const store = createMemoryVolumeLockStore({ activeSessions: opts.activeSessions });
  if (opts.heldBy) void store.tryAcquire(opts.heldBy, new Date(0)); // an old, active holder
  return { lock: createVolumeLock({ store, isHolderActive: async () => true }), store };
}

// Expected behaviour from docs/roadmap/plans/PHASE_14_PLAN.md §2.3 and §4 (AC-P14-03, -04, -05,
// -06, -07, -08, -09, -17), written before this module. Expected numbers are computed by hand from
// the stated formulas (estimate = costPerHr × maxMinutes / 60; usd = seconds × costPerHr / 3600).

const KEY = Buffer.alloc(32, 5);
const READY_SETTINGS: MediaSettings = {
  ...DEFAULT_MEDIA_SETTINGS,
  datacenterId: "EU-RO-1",
  gpuTypeId: "NVIDIA GeForce RTX 4090",
  networkVolumeId: "vol-eu",
  templateId: "tpl1",
  gpuOnDemandPricePerHr: 0.6,
  maxUsdPerDay: 10,
  defaultMaxMinutes: 60,
  idleMinutes: 10,
  watchIntervalSeconds: 60,
};

const TERMINAL = new Set(["done", "failed", "rejected", "interrupted"]);

// The same set the database guard uses (BL-133 added `waiting_capacity`: no pod, but it keeps its concurrency slot).
const ACTIVE = new Set<string>(MEDIA_SESSION_ACTIVE_STATUSES);

/** `lockHeld` stands in for the approve UPDATE's "no exclusive volume-lock row" guard (slice 6). */
function memorySessionStore(opts: { lockHeld?: () => boolean } = {}) {
  const rows = new Map<string, StoredSessionRow>();
  const store: MediaSessionStore = {
    async insert(row) {
      const stored = { ...row, createdAt: row.createdAt ?? new Date() };
      rows.set(row.id, stored);
      return stored;
    },
    async get(id) {
      return rows.get(id) ?? null;
    },
    async listOpen() {
      return [...rows.values()].filter((r) => !TERMINAL.has(r.status));
    },
    async approve(id, set, maxActive) {
      const row = rows.get(id);
      if (!row || row.status !== "pending") return null;
      if ([...rows.values()].filter((r) => ACTIVE.has(r.status)).length >= maxActive) return null;
      if (opts.lockHeld?.()) return null;
      const next = { ...row, ...set, status: "approved" as const };
      rows.set(id, next);
      return next;
    },
    async list(limit, channelId) {
      return [...rows.values()].filter((r) => !channelId || r.channelId === channelId).slice(-limit).reverse();
    },
    async listBillableSince(since) {
      return [...rows.values()].filter((r) => r.startedAt && (r.stoppedAt === null || r.startedAt >= since || r.stoppedAt >= since));
    },
    async transition(id, from, set) {
      const row = rows.get(id);
      if (!row || !from.includes(row.status)) return null;
      const next = { ...row, ...set };
      rows.set(id, next);
      return next;
    },
    async touchActivity(id, at) {
      const row = rows.get(id);
      if (row && row.status === "running") rows.set(id, { ...row, lastActivityAt: at });
    },
    async markSeenAlive(id, at) {
      const row = rows.get(id);
      if (row && !TERMINAL.has(row.status)) rows.set(id, { ...row, lastSeenAliveAt: at });
    },
  };
  return { store, rows };
}

type PodState = { status: string; costPerHr: number };

function fakeRunpod(
  opts: {
    /** RunPod answers 404 for the configured network volume (deleted in the console). */
    noVolume?: boolean;
    /** The volume read itself fails (RunPod unreachable). */
    volumeReadFails?: boolean;
    createFails?: boolean;
    runningAfterPolls?: number;
    terminateSticks?: boolean;
    containerNeverStarts?: boolean;
    /** FO-REQ-0031: the first N pods created never start their container (a host without the image); later ones do. */
    stuckPods?: number;
    capacity?: (input: { gpu?: { id: string } }) => boolean;
    /** BL-133 review: createPod creates the pod but its answer is lost (a timeout) for these GPUs. */
    createThenLoseAnswer?: (input: { gpu?: { id: string } }) => boolean;
    /** BL-133 review: listPods answers [] for the first N calls (RunPod's listing lagging behind a just-created pod), then the truth. */
    listLagCalls?: number;
    /**
     * BL-155: the host CUDA version a RUNNING pod's answer carries (`cudaVersion`, REST v2, owner msg 2093; default 12.9, a
     * compatible host); null = the answer does not say. Each RUNNING answer is one read (`hostCuda:<id>`).
     */
    hostCuda?: (podId: string) => string | null;
    /** BL-159 (AC-SC-02): the host CUDA version the createPod answer itself already carries; absent by default. */
    createAnswerCuda?: string;
    /** BL-155 review: the pod's $/h by GPU type (default 0.69). */
    podPrice?: (gpuId: string) => number;
    /** BL-155 review 4: a RUNNING pod reports no runtime (image still downloading) for its first N RUNNING polls. */
    uptimeAfterRunningPolls?: number;
    /** BL-159 review: called as each createPod begins (0 = the first), to look at the session row between placements. */
    onCreate?: (index: number) => void;
    /** BL-206: the GPU catalog listGpuTypes answers (read at each start); absent = no catalog (the call fails, as before). */
    catalog?: () => RunpodGpuType[];
  } = {}
) {
  const createInputs: Array<{ gpu?: { id: string; allowedCudaVersions?: string[]; minCudaVersion?: string }; env?: Record<string, string> }> = [];
  const runningPolls = new Map<string, number>();
  const names = new Map<string, { name: string; gpu: string }>();
  let listCalls = 0;
  const pods = new Map<string, PodState>();
  const calls: string[] = [];
  let created = 0;
  let polls = 0;
  const hostCudaOf = (id: string): { cudaVersion?: string | null } => {
    if (pods.get(id)?.status !== "RUNNING") return {};
    calls.push(`hostCuda:${id}`);
    return { cudaVersion: opts.hostCuda ? opts.hostCuda(id) : "12.9" };
  };
  const pod = (id: string): RunpodPod => ({
    id,
    name: "ytm",
    status: pods.get(id)?.status ?? "TERMINATED",
    costPerHr: pods.get(id)?.costPerHr ?? null,
    dataCenterId: "EU-RO-1",
    gpuTypeId: "NVIDIA GeForce RTX 4090",
    gpuCount: 1,
    networkVolumeIds: ["vol-eu"],
    ports: null,
    // Like the live API: `RUNNING` + a runtime once the container is up; `containerNeverStarts` = RUNNING with no runtime.
    ...hostCudaOf(id),
    containerUptimeSec: pods.get(id)?.status === "RUNNING" && !opts.containerNeverStarts && Number(id.slice(3)) > (opts.stuckPods ?? 0) && (runningPolls.get(id) ?? 0) > (opts.uptimeAfterRunningPolls ?? 0) ? 5 : null,
    env: {},
    createdAt: null,
    startedAt: null,
    raw: {},
  });
  const client = {
    ...(opts.catalog ? { listGpuTypes: async () => opts.catalog!() } : {}),
    // The configured volume exists (the session start reads it, owner 2026-12-26); `noVolume` = RunPod's 404 for it.
    async getNetworkVolume(id: string) {
      calls.push(`getNetworkVolume:${id}`);
      if (opts.noVolume) return null;
      if (opts.volumeReadFails) throw new Error("fetch failed: ECONNRESET");
      return { id, name: "models", dataCenterId: "EU-RO-1", sizeGb: 150, usedSizeGb: null, createdAt: null };
    },
    async createPod(input: { env?: Record<string, string>; gpu?: { id: string; allowedCudaVersions?: string[]; minCudaVersion?: string } }) {
      opts.onCreate?.(createInputs.length);
      createInputs.push(input);
      calls.push(`createPod:${input.gpu?.id ?? ""}`);
      calls.push("createPod");
      // BL-133 changed what a failed createPod means: "no capacity" and 5xx now WAIT for capacity; only a fatal answer
      // (balance, permission, a bad request) ends the start at once -- which is what these Phase-14 tests are about.
      if (opts.createFails) {
        const { DomainError } = await import("./contracts");
        throw new DomainError({ code: "runpod_api_unavailable", message: "RunPod API returned HTTP 422: the request body is not valid", details: { status: 422 } });
      }
      if (opts.capacity && opts.capacity(input as { gpu?: { id: string } })) {
        const { DomainError } = await import("./contracts");
        throw new DomainError({ code: "runpod_api_unavailable", message: "RunPod API returned HTTP 400: This GPU and data center combination could not be placed.", details: { status: 400 } });
      }
      created++;
      const id = `pod${created}`;
      pods.set(id, { status: "PROVISIONING", costPerHr: opts.podPrice ? opts.podPrice(input.gpu?.id ?? "") : 0.69 });
      names.set(id, { name: (input as { name?: string }).name ?? "ytm", gpu: input.gpu?.id ?? "" });
      if (opts.createThenLoseAnswer?.(input)) throw new Error("RunPod API request failed: The operation was aborted due to timeout");
      calls.push(`env:${input.env?.COMFY_TOKEN ?? ""}`);
      return { ...pod(id), ...(opts.createAnswerCuda ? { cudaVersion: opts.createAnswerCuda } : {}) };
    },
    async getPod(id: string) {
      calls.push(`getPod:${id}`);
      const state = pods.get(id);
      if (!state) return null;
      if (state.status === "PROVISIONING") {
        polls++;
        if (polls >= (opts.runningAfterPolls ?? 1)) state.status = "RUNNING";
      }
      if (state.status === "RUNNING") runningPolls.set(id, (runningPolls.get(id) ?? 0) + 1);
      return pod(id);
    },
    async terminatePod(id: string) {
      calls.push(`terminate:${id}`);
      // `terminateSticks`: the DELETE is accepted but the container lingers; a DELETE for a pod that is already gone is a
      // 404 (alreadyGone) in both modes, as RunPod answers.
      if (opts.terminateSticks) return { terminated: true as const, alreadyGone: !pods.has(id) };
      const existed = pods.delete(id);
      return { terminated: true as const, alreadyGone: !existed };
    },
    async listPods() {
      listCalls++;
      if (opts.listLagCalls === undefined || listCalls <= opts.listLagCalls) return [];
      return [...pods.entries()]
        .filter(([, st]) => st.status !== "TERMINATED")
        .map(([id]) => ({ ...pod(id), name: names.get(id)?.name ?? "ytm", gpuTypeId: names.get(id)?.gpu ?? "NVIDIA GeForce RTX 4090" }));
    },
  } as unknown as RunpodApiClient;
  return { client, calls, pods, createInputs, setStatus: (id: string, status: string) => pods.set(id, { ...(pods.get(id) ?? { costPerHr: 0.69 }), status }) };
}

/** ComfyUI's documented `/system_stats` shape on a GPU host (BL-155 checks for a `cuda` device with VRAM). */
const CUDA_STATS = { system: { os: "posix", python_version: "3.12" }, devices: [{ name: "cuda:0 NVIDIA GeForce RTX 4090 : cudaMallocAsync", type: "cuda", index: 0, vram_total: 25_386_352_640, vram_free: 24_000_000_000 }] };

function fakeComfy(opts: { readyAfter?: number; never?: boolean; stats?: (baseUrl: string) => Record<string, unknown> } = {}) {
  let attempts = 0;
  const created: Array<{ baseUrl: string; token: string }> = [];
  const factory = (args: { baseUrl: string; token: string }) => {
    created.push(args);
    return {
      async getSystemStats() {
        attempts++;
        if (opts.never || attempts < (opts.readyAfter ?? 1)) {
          const { DomainError } = await import("./contracts");
          throw new DomainError({ code: "comfyui_unavailable", message: "ComfyUI returned HTTP 502" });
        }
        return opts.stats ? opts.stats(args.baseUrl) : CUDA_STATS;
      },
    } as unknown as ComfyUiClient;
  };
  return { factory, created };
}

function fixture(opts: {
  /** BL-159 review: the capacity-log record with this index (0 = the first) fails, as a DB hiccup would. */
  capacityRecordFailsAt?: number;
  settings?: Partial<MediaSettings>;
  ready?: boolean;
  runpod?: ReturnType<typeof fakeRunpod>;
  comfy?: ReturnType<typeof fakeComfy>;
  now?: Date;
  jobSummary?: (sessionId: string) => Promise<{ total: number; open: number; failed: number; lastFinishedAt: Date | null }>;
  accountWide?: (now: Date, localPodIds: string[], options?: { fresh?: boolean; spendOnly?: boolean }) => Promise<{ otherActiveSessions: number; otherSpentTodayUsd: number }>;
  /** BL-155 review 3: the proxy URL builder (default: a fixed test host). */
  proxyUrl?: (podId: string, port: number) => string;
  /** FO-REQ-0031: the whole start budget (default 60 s), to see the container limit act before it. */
  startMs?: number;
  /** BL-200: pod runtime support (`.ready` per runtime id, script uploads counted). */
  runtimes?: { isReady(runtimeId: string): Promise<boolean>; ensurePodScripts(): Promise<unknown> };
} = {}) {
  const capacityLog: Array<{ sessionId?: string; gpuTypeId: string; result: string; detail: string | null; hostCudaVersion?: string | null; containerSeconds?: number | null; bootSeconds?: number | null }> = [];
  let recordCalls = 0;
  const events: Array<{ actor: string; action: string; subject: string; details?: Record<string, unknown> }> = [];
  const settings = { ...READY_SETTINGS, ...opts.settings };
  const runpod = opts.runpod ?? fakeRunpod();
  const comfy = opts.comfy ?? fakeComfy();
  // The two stores see each other the way the two guarded SQL statements do (slice 6).
  let lockStore: ReturnType<typeof createMemoryVolumeLockStore> | null = null;
  const mem = memorySessionStore({ lockHeld: () => lockStore?.current() != null });
  let now = opts.now ?? new Date("2026-10-05T10:00:00Z");
  const missing = opts.ready === false ? ["network volume"] : [];
  let idCounter = 0;
  const lock = testLock({ activeSessions: () => [...mem.rows.values()].filter((r) => ACTIVE.has(r.status)).length });
  lockStore = lock.store;
  const services = createMediaSessionServices({
    store: mem.store,
    base: {
      getSettings: async () => settings,
      getOverview: async () => ({ ready: missing.length === 0, missing, gatewayEnabled: true }),
      resolveRunpodClient: async () => runpod.client,
      sealSecret: async (text) => encryptSecret(text, KEY),
      openSecret: async (payload) => decryptSecret(payload, KEY),
    },
    createComfyClient: comfy.factory,
    comfyUiProxyBaseUrl: opts.proxyUrl ?? ((podId, port) => `https://${podId}-${port}.example.test`),
    generateId: () => `session-${++idCounter}`,
    generateToken: () => "tok-abc",
    clock: { now: () => now },
    // Sleeping advances the fake clock, so start/stop timeouts are deterministic.
    sleep: async (ms) => {
      now = new Date(now.getTime() + ms);
    },
    timeouts: { startMs: opts.startMs ?? 60_000, pollMs: 5_000, stopMs: 20_000 },
    volumeLock: lock.lock,
    ...(opts.jobSummary ? { jobSummary: opts.jobSummary } : {}),
    ...(opts.accountWide ? { accountWide: opts.accountWide } : {}),
    ...(opts.runtimes ? { runtimes: opts.runtimes } : {}),
    capacityLog: {
      // Like the DB helper: the entry's id (here its index) comes back, and the host's CUDA is set on that entry.
      record: async (a) => {
        if (recordCalls++ === opts.capacityRecordFailsAt) throw new Error("database is locked");
        return capacityLog.push({ sessionId: a.sessionId, gpuTypeId: a.gpuTypeId, result: a.result, detail: a.detail, hostCudaVersion: a.hostCudaVersion ?? null }) - 1;
      },
      setHostCuda: async (attemptId, host) => {
        const entry = capacityLog[attemptId];
        if (entry) entry.hostCudaVersion = host;
      },
      setTimings: async (attemptId, timings) => {
        const entry = capacityLog[attemptId];
        if (entry) Object.assign(entry, timings);
      },
    },
    events: { record: async (e) => void events.push(e) },
    awaitCapacityRetries: true,
  });
  /** AC-P14-18 observed directly: can a model pull take the volume right now? (It takes and gives back a probe lock.) */
  const pullCanTakeVolume = async (): Promise<boolean> => {
    try {
      await lock.lock.acquire("pull:probe");
    } catch {
      return false;
    }
    await lock.lock.release("pull:probe");
    return true;
  };
  return { services, mem, runpod, comfy, lock: lock.store, volumeLock: lock.lock, pullCanTakeVolume, settings, capacityLog, events, advance: (ms: number) => (now = new Date(now.getTime() + ms)), getNow: () => now };
}

/**
 * Slice 6: `watchTick` returns one result per open session (concurrent sessions, owner 2026-10-05). The tests written
 * for a single session read that one result; with no open session there is none ("none", as before).
 */
async function tick1(services: { watchTick(): Promise<Array<{ action: string; sessionId: string | null; reason: string | null }>> }) {
  return (await services.watchTick())[0] ?? { action: "none", sessionId: null, reason: null };
}

const operatorRequest = { channelId: "UC1", requestedBy: "operator" as const };

// -- AC-P14-03 -------------------------------------------------------------------------------------

test("AC-P14-03: the estimate is costPerHr × maxMinutes/60, computed locally with zero RunPod calls; fitsToday compares with the remaining cap", async () => {
  const { services, runpod } = fixture();
  const session = await services.requestSession({ ...operatorRequest, maxMinutes: 30 });
  assert.equal(session.estimateUsd, 0.3); // 0.6 $/h × 0.5 h
  assert.equal(session.fitsToday, true);
  assert.equal(session.status, "pending");
  assert.equal(session.costPerHr, 0.6);
  assert.deepEqual(runpod.calls, []);
});

test("AC-P14-03: a request that does not fit today is still created, flagged fitsToday=false; the default length comes from settings", async () => {
  const { services } = fixture({ settings: { maxUsdPerDay: 0.5, defaultMaxMinutes: 120 } });
  const session = await services.requestSession(operatorRequest);
  assert.equal(session.maxMinutes, 120);
  assert.equal(session.estimateUsd, 1.2);
  assert.equal(session.fitsToday, false);
});

test("a request is refused when the feature is not ready or the GPU price is unknown", async () => {
  const notReady = fixture({ ready: false });
  await assert.rejects(notReady.services.requestSession(operatorRequest), (e: unknown) => isDomainError(e) && e.code === "media_generation_not_configured");
  const noPrice = fixture({ settings: { gpuOnDemandPricePerHr: null } });
  await assert.rejects(noPrice.services.requestSession(operatorRequest), (e: unknown) => isDomainError(e) && e.code === "media_settings_invalid");
});

// -- AC-P14-05 -------------------------------------------------------------------------------------

// AC-P14-05 ("one non-terminal session per device") was superseded by the owner on 2026-10-05 (Telegram msgs 1549/1551/
// 1553, PHASE_14_PLAN.md §5.2): agents may request several sessions at once; the bound moved to approve
// (`maxConcurrentSessions`, AC-P14-22). The old test asserted the request-time conflict the requirement no longer has.
test("AC-P14-22: several requests may be pending at once; approves pass up to maxConcurrentSessions, the next is media_session_conflict with no pod", async () => {
  const f = fixture({ settings: { maxConcurrentSessions: 2, maxUsdPerDay: 100 } });
  const a = await f.services.requestSession(operatorRequest);
  const b = await f.services.requestSession({ ...operatorRequest, channelId: "UC2" });
  const c = await f.services.requestSession(operatorRequest);
  assert.equal(f.mem.rows.size, 3);
  assert.equal((await f.services.approveAndStartSession({ sessionId: a.sessionId })).status, "running");
  assert.equal((await f.services.approveAndStartSession({ sessionId: b.sessionId })).status, "running");
  const podsBefore = f.runpod.calls.filter((c) => c === "createPod").length;
  await assert.rejects(
    f.services.approveAndStartSession({ sessionId: c.sessionId }),
    (e: unknown) => isDomainError(e) && e.code === "media_session_conflict" && /2 of 2 concurrent sessions/.test(e.message)
  );
  assert.equal(f.mem.rows.get(c.sessionId)!.status, "pending");
  assert.equal(f.runpod.calls.filter((c) => c === "createPod").length, podsBefore, "no pod for the refused approve");
  const limits = await f.services.getLimits();
  assert.equal(limits.maxConcurrentSessions, 2);
  assert.equal(limits.activeSessionCount, 2);
  assert.deepEqual(limits.openSessions.map((s) => s.sessionId), [a.sessionId, b.sessionId, c.sessionId]);
  assert.equal(limits.openSession?.sessionId, a.sessionId);
  // A finished session frees its place.
  await f.services.stopSession({ sessionId: a.sessionId });
  assert.equal((await f.services.approveAndStartSession({ sessionId: c.sessionId })).status, "running");
});

test("AC-P14-22: two approves racing for the last place -- exactly one wins, the other is refused and creates no pod", async () => {
  const f = fixture({ settings: { maxConcurrentSessions: 1, maxUsdPerDay: 100 } });
  const a = await f.services.requestSession(operatorRequest);
  const b = await f.services.requestSession(operatorRequest);
  const [ra, rb] = await Promise.allSettled([f.services.approveSession({ sessionId: a.sessionId }), f.services.approveSession({ sessionId: b.sessionId })]);
  const won = [ra, rb].filter((r) => r.status === "fulfilled");
  assert.equal(won.length, 1);
  const lost = [ra, rb].find((r) => r.status === "rejected") as PromiseRejectedResult;
  assert.ok(isDomainError(lost.reason) && lost.reason.code === "media_session_conflict");
  await (won[0] as PromiseFulfilledResult<{ started: Promise<unknown> }>).value.started;
  assert.equal(f.runpod.calls.filter((c) => c === "createPod").length, 1);
});

test("AC-P14-24: approveSession returns at once with status approved; the start continues in the background and its failure lands on the row", async () => {
  const ok = fixture({ runpod: fakeRunpod({ runningAfterPolls: 3 }) });
  const requested = await ok.services.requestSession(operatorRequest);
  const { session, started } = await ok.services.approveSession({ sessionId: requested.sessionId, approvedByUserId: "u1" });
  assert.equal(session.status, "approved");
  assert.equal((await started).status, "running");
  assert.equal(ok.mem.rows.get(requested.sessionId)!.status, "running");

  const failing = fixture({ runpod: fakeRunpod({ createFails: true }) });
  const r2 = await failing.services.requestSession(operatorRequest);
  const approved = await failing.services.approveSession({ sessionId: r2.sessionId });
  assert.equal(approved.session.status, "approved");
  await assert.rejects(approved.started, (e: unknown) => isDomainError(e) && e.code === "media_session_start_failed");
  const row = failing.mem.rows.get(r2.sessionId)!;
  assert.equal(row.status, "failed");
  assert.match(row.error ?? "", /pod creation failed/);
});

test("§5.2 daily cap with concurrent sessions: spent + what the other active sessions may still spend + this estimate must fit", async () => {
  // 0.6 $/h × 60 min = $0.60 estimate each, cap $1.50, a few seconds of live spend (rounds to $0.00):
  //   first:  0 spent + 0 reserved    + 0.60 = 0.60 ≤ 1.50 -> approved
  //   second: 0 spent + 0.60 reserved + 0.60 = 1.20 ≤ 1.50 -> approved
  //   third:  0 spent + 1.20 reserved + 0.60 = 1.80 > 1.50 -> media_daily_cap_reached
  const f = fixture({ settings: { maxConcurrentSessions: 4, maxUsdPerDay: 1.5 } });
  const a = await f.services.requestSession(operatorRequest);
  const b = await f.services.requestSession(operatorRequest);
  const c = await f.services.requestSession(operatorRequest);
  await f.services.approveAndStartSession({ sessionId: a.sessionId });
  await f.services.approveAndStartSession({ sessionId: b.sessionId });
  await assert.rejects(f.services.approveAndStartSession({ sessionId: c.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_daily_cap_reached" && /reserved by the other active sessions/.test(e.message));
  assert.equal(f.mem.rows.get(c.sessionId)!.status, "pending");
});

// BL-138 (owner, msg 1739): devices on one RunPod account share the limits. Expected values by hand from that requirement.
test("BL-138: other devices' live session pods take slots of the same concurrency limit", async () => {
  // limit 3, two pods of the other device: one slot here; the second approve is refused naming the other devices.
  const f = fixture({ settings: { maxConcurrentSessions: 3, maxUsdPerDay: 100 }, accountWide: async () => ({ otherActiveSessions: 2, otherSpentTodayUsd: 0 }) });
  const a = await f.services.requestSession(operatorRequest);
  const b = await f.services.requestSession(operatorRequest);
  assert.equal((await f.services.approveAndStartSession({ sessionId: a.sessionId })).status, "running");
  await assert.rejects(
    f.services.approveAndStartSession({ sessionId: b.sessionId }),
    (e: unknown) => isDomainError(e) && e.code === "media_session_conflict" && /3 of 3 concurrent sessions/.test(e.message) && /2 on your other devices/.test(e.message)
  );
  assert.equal(f.mem.rows.get(b.sessionId)!.status, "pending");
  // The other device using all slots: nothing can be approved here, and no pod is created.
  const g = fixture({ settings: { maxConcurrentSessions: 2, maxUsdPerDay: 100 }, accountWide: async () => ({ otherActiveSessions: 2, otherSpentTodayUsd: 0 }) });
  const c = await g.services.requestSession(operatorRequest);
  await assert.rejects(g.services.approveAndStartSession({ sessionId: c.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_session_conflict");
  assert.equal(g.runpod.calls.filter((x) => x === "createPod").length, 0);
});

test("BL-138: the other devices' spend today counts against the daily cap at approve", async () => {
  // cap $1.50, other devices spent $1.00 today, this estimate $0.60: 1.00 + 0 + 0.60 = 1.60 > 1.50 -> refused.
  const f = fixture({ settings: { maxConcurrentSessions: 4, maxUsdPerDay: 1.5 }, accountWide: async () => ({ otherActiveSessions: 0, otherSpentTodayUsd: 1 }) });
  const a = await f.services.requestSession(operatorRequest);
  await assert.rejects(
    f.services.approveAndStartSession({ sessionId: a.sessionId }),
    (e: unknown) => isDomainError(e) && e.code === "media_daily_cap_reached" && /\$1 of it on your other devices/.test(e.message)
  );
  // $0.80 spent elsewhere: 0.80 + 0.60 = 1.40 <= 1.50 -> approved.
  const g = fixture({ settings: { maxConcurrentSessions: 4, maxUsdPerDay: 1.5 }, accountWide: async () => ({ otherActiveSessions: 0, otherSpentTodayUsd: 0.8 }) });
  const b = await g.services.requestSession(operatorRequest);
  assert.equal((await g.services.approveAndStartSession({ sessionId: b.sessionId })).status, "running");
});

test("BL-138: the watcher stops a running session once this device's plus the other devices' spend reaches the daily cap", async () => {
  let others = 0;
  const f = fixture({ settings: { maxConcurrentSessions: 4, maxUsdPerDay: 1.5 }, accountWide: async () => ({ otherActiveSessions: 0, otherSpentTodayUsd: others }) });
  const s = await startRunning(f);
  f.advance(60_000);
  assert.equal((await f.services.watchTick()).find((r) => r.sessionId === s.sessionId)?.action, "none");
  others = 1.5; // another device on the account used up the day's cap
  const results = await f.services.watchTick();
  const mine = results.find((r) => r.sessionId === s.sessionId);
  assert.match(mine?.reason ?? "", /daily cap reached/);
});

test("BL-138 review: a pod of a session this device stopped today is passed as this device's own, and the approve asks for a fresh pod list", async () => {
  const seen: Array<{ localPodIds: string[]; fresh: boolean }> = [];
  const f = fixture({
    settings: { maxConcurrentSessions: 1, maxUsdPerDay: 100 },
    accountWide: async (_now, localPodIds, options) => {
      seen.push({ localPodIds, fresh: options?.fresh ?? false });
      return { otherActiveSessions: 0, otherSpentTodayUsd: 0 };
    },
  });
  const a = await startRunning(f);
  const podA = f.mem.rows.get(a.sessionId)!.podId!;
  await f.services.stopSession({ sessionId: a.sessionId });
  const b = await f.services.requestSession(operatorRequest);
  seen.length = 0;
  assert.equal((await f.services.approveAndStartSession({ sessionId: b.sessionId })).status, "running");
  assert.ok(seen.length > 0 && seen[0].fresh, "the approve's check is fresh");
  assert.ok(seen[0].localPodIds.includes(podA), "the stopped session's pod is this device's, never another device's slot");
});

test("BL-193: the limits show today's spend on the whole RunPod account -- this device's plus the other devices' -- with this device's part kept", async () => {
  // Owner msgs 2864/2867: the header's "today" is account-wide. Others reported $1.25; this device spent nothing yet → $1.25 / $0 / $1.25.
  const asked: Array<{ fresh: boolean; spendOnly: boolean }> = [];
  const f = fixture({
    settings: { maxConcurrentSessions: 4, maxUsdPerDay: 10 },
    accountWide: async (_now, _local, options) => {
      asked.push({ fresh: options?.fresh ?? false, spendOnly: options?.spendOnly ?? false });
      return { otherActiveSessions: 3, otherSpentTodayUsd: 1.25 };
    },
  });
  const limits = await f.services.getLimits();
  assert.deepEqual([limits.accountSpentTodayUsd, limits.spentTodayUsd, limits.otherDevicesSpentTodayUsd], [1.25, 0, 1.25]);
  assert.deepEqual(asked, [{ fresh: false, spendOnly: true }], "a polled read asks only for the reported spend, never RunPod's pod list");
  // Unreadable: the others count 0 and the read still answers (best effort, ADR 0028 §5).
  const g = fixture({ settings: { maxConcurrentSessions: 4, maxUsdPerDay: 10 }, accountWide: async () => { throw new Error("reports unreadable"); } });
  const fallback = await g.services.getLimits();
  assert.deepEqual([fallback.accountSpentTodayUsd, fallback.otherDevicesSpentTodayUsd], [0, 0]);
});

test("BL-138: an unreadable other-devices figure counts as 0 (best effort), never blocks approves", async () => {
  const f = fixture({ settings: { maxConcurrentSessions: 1, maxUsdPerDay: 100 }, accountWide: async () => { throw new Error("RunPod down"); } });
  const a = await f.services.requestSession(operatorRequest);
  assert.equal((await f.services.approveAndStartSession({ sessionId: a.sessionId })).status, "running");
});

test("AC-P14-23: a model pull cannot take the volume while any session is active, and can once none is", async () => {
  const f = fixture({ settings: { maxConcurrentSessions: 2, maxUsdPerDay: 100 } });
  const a = await startRunning(f);
  const b = await startRunning(f);
  assert.equal(await f.pullCanTakeVolume(), false);
  await f.services.stopSession({ sessionId: a.sessionId });
  assert.equal(await f.pullCanTakeVolume(), false, "one session still active");
  await f.services.stopSession({ sessionId: b.sessionId });
  assert.equal(await f.pullCanTakeVolume(), true);
});

test("slice 6: the watcher, boot sweep and shutdown act on EVERY open session", async () => {
  const f = fixture({ settings: { maxConcurrentSessions: 3, maxUsdPerDay: 100, idleMinutes: 10 } });
  const a = await startRunning(f, { maxMinutes: 600 });
  const b = await startRunning(f, { maxMinutes: 600 });
  const pending = await f.services.requestSession(operatorRequest);
  f.advance(11 * 60_000);
  const ticks = await f.services.watchTick();
  assert.deepEqual(ticks.map((t) => [t.sessionId, t.action]), [[a.sessionId, "stopped"], [b.sessionId, "stopped"], [pending.sessionId, "none"]]);
  assert.equal(await f.services.hasOpenPod(), false);

  const g = fixture({ settings: { maxConcurrentSessions: 3, maxUsdPerDay: 100 } });
  const c = await startRunning(g);
  const d = await startRunning(g);
  assert.equal(await g.services.hasOpenPod(), true);
  assert.deepEqual((await g.services.stopForShutdown()).stopped.sort(), [c.sessionId, d.sessionId].sort());

  const h = fixture({ settings: { maxConcurrentSessions: 3, maxUsdPerDay: 100 } });
  const e1 = await startRunning(h);
  const e2 = await startRunning(h);
  assert.deepEqual((await h.services.bootSweep()).swept, [e1.sessionId, e2.sessionId]);
  assert.equal(h.mem.rows.get(e1.sessionId)!.status, "interrupted");
  assert.equal(h.mem.rows.get(e2.sessionId)!.status, "interrupted");
});

// -- AC-P14-04 / start -----------------------------------------------------------------------------

test("AC-P14-04: approve runs the preconditions before any transition -- a used-up cap leaves the request pending and creates no pod", async () => {
  const { services, runpod, mem } = fixture({ settings: { maxUsdPerDay: 0.1 } });
  // A finished session today already spent more than the cap.
  mem.rows.set("old", {
    ...(await services.requestSession({ ...operatorRequest, maxMinutes: 10 }).then(() => mem.rows.get("session-1")!)),
    id: "old",
    status: "done",
    startedAt: new Date("2026-10-05T08:00:00Z"),
    stoppedAt: new Date("2026-10-05T09:00:00Z"),
    secondsUsed: 3600,
    usdCharged: 0.69,
  });
  await assert.rejects(services.approveAndStartSession({ sessionId: "session-1", approvedByUserId: "u1" }), (e: unknown) => isDomainError(e) && e.code === "media_daily_cap_reached");
  assert.equal(mem.rows.get("session-1")?.status, "pending");
  assert.ok(!runpod.calls.includes("createPod"));
});

test("approve: pending -> approved -> starting -> running; the pod gets the token, the session gets the proxy URL, costPerHr from the pod, startedAt = creation time", async () => {
  const runpod = fakeRunpod({ runningAfterPolls: 2 });
  const comfy = fakeComfy({ readyAfter: 2 });
  const { services, mem, getNow } = fixture({ runpod, comfy });
  const stages: string[] = [];
  const requested = await services.requestSession({ ...operatorRequest, maxMinutes: 45 });
  const t0 = getNow();
  const running = await services.approveAndStartSession({ sessionId: requested.sessionId, approvedByUserId: "u1", onStage: (s) => stages.push(s) });
  assert.equal(running.status, "running");
  assert.equal(running.podId, "pod1");
  assert.equal(running.comfyUiProxyUrl, "https://pod1-8189.example.test");
  assert.equal(running.costPerHr, 0.69);
  assert.equal(running.startedAt, t0.toISOString());
  assert.ok(running.readyAt && running.readyAt > running.startedAt);
  assert.equal(running.lastActivityAt, running.readyAt);
  assert.ok(runpod.calls.includes("env:tok-abc"));
  assert.deepEqual(comfy.created, [{ baseUrl: "https://pod1-8189.example.test", token: "tok-abc" }]);
  assert.deepEqual(stages, ["Creating the pod", "Waiting for the pod to run", "Waiting for ComfyUI to answer"]);
  // The token is stored encrypted and never in the public shape.
  const row = mem.rows.get(requested.sessionId)!;
  assert.ok(row.tokenCiphertext && row.tokenCiphertext !== "tok-abc");
  assert.ok(!JSON.stringify(running).includes("tok-abc"));
  const client = await services.comfyClientForSession(requested.sessionId);
  assert.ok(client);
  assert.equal(comfy.created[1].token, "tok-abc");
});

test("AC-P14-07: a start that never becomes ready terminates the pod and ends the session failed, pod confirmed gone", async () => {
  const runpod = fakeRunpod();
  const comfy = fakeComfy({ never: true });
  const { services, mem } = fixture({ runpod, comfy });
  const requested = await services.requestSession(operatorRequest);
  await assert.rejects(services.approveAndStartSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_session_start_failed");
  const row = mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "failed");
  assert.ok(runpod.calls.includes("terminate:pod1"));
  assert.equal(runpod.pods.has("pod1"), false);
  assert.ok(row.secondsUsed !== null && row.secondsUsed >= 60);
  assert.match(row.error ?? "", /start failed/);
});

test("a pod creation failure ends the session failed with the reason and no pod", async () => {
  const runpod = fakeRunpod({ createFails: true });
  const { services, mem } = fixture({ runpod });
  const requested = await services.requestSession(operatorRequest);
  await assert.rejects(services.approveAndStartSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_session_start_failed");
  const row = mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "failed");
  assert.equal(row.podId, null);
  assert.equal(row.usdCharged, 0);
  assert.match(row.error ?? "", /pod creation failed/);
});

test("approve of a non-pending session is media_session_invalid_state; reject only from pending", async () => {
  const { services } = fixture();
  const requested = await services.requestSession(operatorRequest);
  const rejected = await services.rejectSession({ sessionId: requested.sessionId, reason: "not now" });
  assert.equal(rejected.status, "rejected");
  await assert.rejects(services.approveAndStartSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_session_invalid_state");
  await assert.rejects(services.rejectSession({ sessionId: requested.sessionId, reason: "again" }), (e: unknown) => isDomainError(e) && e.code === "media_session_invalid_state");
  await assert.rejects(services.getSession({ sessionId: "nope" }), (e: unknown) => isDomainError(e) && e.code === "media_session_not_found");
});

// -- AC-P14-06 / AC-P14-17 (watcher, cost) ---------------------------------------------------------

async function startRunning(f: ReturnType<typeof fixture>, request: Record<string, unknown> = {}) {
  const requested = await f.services.requestSession({ ...operatorRequest, ...request });
  return f.services.approveAndStartSession({ sessionId: requested.sessionId, approvedByUserId: "u1" });
}

test("AC-P14-06: the watcher terminates on idle ≥ idleMinutes; activity restarts the idle clock", async () => {
  const f = fixture({ settings: { idleMinutes: 10 } });
  const running = await startRunning(f, { maxMinutes: 600 });
  f.advance(9 * 60_000);
  assert.equal((await tick1(f.services)).action, "none");
  await f.services.touchActivity(running.sessionId);
  f.advance(9 * 60_000);
  assert.equal((await tick1(f.services)).action, "none");
  f.advance(2 * 60_000);
  const tick = await tick1(f.services);
  assert.equal(tick.action, "stopped");
  assert.match(tick.reason ?? "", /idle/);
  const row = f.mem.rows.get(running.sessionId)!;
  assert.equal(row.status, "done");
  assert.equal(f.runpod.pods.has("pod1"), false);
});

test("AC-P14-06: the watcher terminates at maxMinutes and at maxUsd", async () => {
  const byMinutes = fixture({ settings: { idleMinutes: 1000 } });
  const a = await startRunning(byMinutes, { maxMinutes: 30 });
  byMinutes.advance(29 * 60_000);
  assert.equal((await tick1(byMinutes.services)).action, "none");
  byMinutes.advance(2 * 60_000);
  const tickA = await tick1(byMinutes.services);
  assert.equal(tickA.action, "stopped");
  assert.match(tickA.reason ?? "", /max minutes/);
  assert.equal(byMinutes.mem.rows.get(a.sessionId)!.status, "done");

  const byUsd = fixture({ settings: { idleMinutes: 1000 } });
  const b = await startRunning(byUsd, { maxMinutes: 600, maxUsd: 0.5 });
  // 0.69 $/h: $0.5 is reached after ~43.5 min.
  byUsd.advance(40 * 60_000);
  assert.equal((await tick1(byUsd.services)).action, "none");
  byUsd.advance(5 * 60_000);
  const tickB = await tick1(byUsd.services);
  assert.equal(tickB.action, "stopped");
  assert.match(tickB.reason ?? "", /max USD/);
  assert.equal(byUsd.mem.rows.get(b.sessionId)!.status, "done");
});

test("AC-P14-17: usdCharged = secondsUsed × costPerHr / 3600 from pod creation to confirmed termination; the live value counts while running", async () => {
  const f = fixture({ settings: { idleMinutes: 1000 } });
  const running = await startRunning(f, { maxMinutes: 600 });
  f.advance(30 * 60_000);
  const live = await f.services.getSession({ sessionId: running.sessionId });
  assert.ok(live.secondsUsed !== null && live.secondsUsed >= 1800);
  const stopped = await f.services.stopSession({ sessionId: running.sessionId, reason: "done for today" });
  assert.equal(stopped.status, "done");
  assert.equal(stopped.stopReason, "done for today");
  // seconds: 30 min + the start polls (5 s each) = 1805 s at 0.69 $/h -> $0.35 (rounded to cents)
  assert.equal(stopped.secondsUsed, 1805);
  assert.equal(stopped.usdCharged, Math.round(((1805 * 0.69) / 3600) * 100) / 100);
  const limits = await f.services.getLimits();
  assert.equal(limits.spentTodayUsd, stopped.usdCharged);
  assert.equal(limits.openSession, null);
});

test("AC-P14-07: a pod found EXITED is terminated and the session marked interrupted; a vanished pod marks interrupted; the app never calls stop", async () => {
  const exited = fixture();
  const a = await startRunning(exited);
  exited.runpod.setStatus("pod1", "EXITED");
  const tickA = await tick1(exited.services);
  assert.equal(tickA.action, "interrupted");
  assert.equal(exited.mem.rows.get(a.sessionId)!.status, "interrupted");
  assert.ok(exited.runpod.calls.includes("terminate:pod1"));
  assert.ok(!Object.keys(exited.runpod.client).includes("stopPod"));

  const gone = fixture();
  const b = await startRunning(gone);
  gone.runpod.pods.delete("pod1");
  const tickB = await tick1(gone.services);
  assert.equal(tickB.action, "interrupted");
  assert.equal(gone.mem.rows.get(b.sessionId)!.status, "interrupted");
});

test("AC-P14-07: when the API cannot confirm termination the session stays stopping and the watcher retries", async () => {
  const runpod = fakeRunpod({ terminateSticks: true });
  const f = fixture({ runpod, settings: { idleMinutes: 1 } });
  const running = await startRunning(f, { maxMinutes: 600 });
  f.advance(2 * 60_000);
  const tick = await tick1(f.services);
  assert.equal(tick.action, "retried_stop");
  assert.equal(f.mem.rows.get(running.sessionId)!.status, "stopping");
  assert.equal((await f.services.getLimits()).openSession?.status, "stopping");
  // Later the pod really goes away.
  f.runpod.pods.delete("pod1");
  const retry = await tick1(f.services);
  assert.equal(retry.action, "stopped");
  assert.equal(f.mem.rows.get(running.sessionId)!.status, "done");
});

// -- AC-P14-08 / AC-P14-09 -------------------------------------------------------------------------

test("AC-P14-08: the boot sweep terminates a pod left by a dead process and marks the session interrupted; a pending request stays", async () => {
  const f = fixture();
  const running = await startRunning(f);
  const swept = await f.services.bootSweep();
  assert.deepEqual(swept, { swept: [running.sessionId] });
  const row = f.mem.rows.get(running.sessionId)!;
  assert.equal(row.status, "interrupted");
  assert.equal(f.runpod.pods.has("pod1"), false);
  assert.ok(row.usdCharged !== null);

  const pendingOnly = fixture();
  await pendingOnly.services.requestSession(operatorRequest);
  assert.deepEqual(await pendingOnly.services.bootSweep(), { swept: [] });
  assert.equal((await pendingOnly.services.getLimits()).openSession?.status, "pending");
});

test("AC-P14-09: shutdown terminates the running pod first (bounded) and never throws", async () => {
  const f = fixture();
  const running = await startRunning(f);
  // Slice 6: `stopped` lists every session whose termination was confirmed (several may run at once).
  assert.deepEqual(await f.services.stopForShutdown(), { stopped: [running.sessionId] });
  assert.equal(f.mem.rows.get(running.sessionId)!.status, "done");
  assert.equal(f.mem.rows.get(running.sessionId)!.stopReason, "application shutdown");
  assert.deepEqual(await f.services.stopForShutdown(), { stopped: [] });

  const sticky = fixture({ runpod: fakeRunpod({ terminateSticks: true }) });
  const s = await startRunning(sticky);
  assert.deepEqual(await sticky.services.stopForShutdown(), { stopped: [] });
  assert.equal(sticky.mem.rows.get(s.sessionId)!.status, "stopping");
});

test("stopSession on a pending session is invalid; after done, comfyClientForSession is refused", async () => {
  const f = fixture();
  const requested = await f.services.requestSession(operatorRequest);
  await assert.rejects(f.services.stopSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_session_invalid_state");
  await f.services.approveAndStartSession({ sessionId: requested.sessionId });
  await f.services.stopSession({ sessionId: requested.sessionId });
  await assert.rejects(f.services.comfyClientForSession(requested.sessionId), (e: unknown) => isDomainError(e) && e.code === "media_session_invalid_state");
});

test("AC-P14-18: approve is refused while a model pull is writing to the volume; the request stays pending and no pod is created", async () => {
  const runpod = fakeRunpod();
  const mem = memorySessionStore();
  let now = new Date("2026-10-05T10:00:00Z");
  const services = createMediaSessionServices({
    store: mem.store,
    base: {
      getSettings: async () => READY_SETTINGS,
      getOverview: async () => ({ ready: true, missing: [], gatewayEnabled: true }),
      resolveRunpodClient: async () => runpod.client,
      sealSecret: async (text) => encryptSecret(text, KEY),
      openSecret: async (payload) => decryptSecret(payload, KEY),
    },
    createComfyClient: fakeComfy().factory,
    comfyUiProxyBaseUrl: (podId, port) => `https://${podId}-${port}.example.test`,
    generateId: () => "session-pull",
    generateToken: () => "tok",
    clock: { now: () => now },
    sleep: async (ms) => {
      now = new Date(now.getTime() + ms);
    },
    volumeLock: testLock({ heldBy: "pull:p1" }).lock, // a running model pull holds the volume lock
  });
  const requested = await services.requestSession(operatorRequest);
  await assert.rejects(services.approveAndStartSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_session_conflict" && /model pull \(p1\)/.test(e.message));
  const row = mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "pending");
  assert.equal(row.approvedAt, null);
  assert.equal(row.tokenCiphertext, null);
  assert.ok(!runpod.calls.includes("createPod"));
});

// -- review round 1 (2026-10-05) ------------------------------------------------------------------

test("review: approve is refused when the session's own estimate does not fit today's remaining cap (AC-P14-17: daily totals drive the cap)", async () => {
  const f = fixture({ settings: { maxUsdPerDay: 1 } });
  // 0.6 $/h × 120 min = $1.20 > $1 cap, nothing spent yet.
  const requested = await f.services.requestSession({ ...operatorRequest, maxMinutes: 120 });
  assert.equal(requested.fitsToday, false);
  await assert.rejects(f.services.approveAndStartSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_daily_cap_reached");
  assert.equal(f.mem.rows.get(requested.sessionId)?.status, "pending");
  assert.ok(!f.runpod.calls.includes("createPod"));
});

test("review: the watcher terminates a running session once the day's total spend reaches the daily cap", async () => {
  // Cap $0.42; the request's estimate (0.6 $/h × 40 min = $0.40) fits, but the pod's real price is 0.69 $/h.
  const f = fixture({ settings: { maxUsdPerDay: 0.42, idleMinutes: 1000 } });
  const running = await startRunning(f, { maxMinutes: 40 });
  f.advance(35 * 60_000); // 0.69 $/h × 35 min ≈ $0.40 < $0.42
  assert.equal((await tick1(f.services)).action, "none");
  f.advance(3 * 60_000); // ≈ $0.44 ≥ $0.42, still under maxMinutes (40)
  const tick = await tick1(f.services);
  assert.equal(tick.action, "stopped");
  assert.match(tick.reason ?? "", /daily cap/);
  assert.equal(f.mem.rows.get(running.sessionId)!.status, "done");
});

test("review: a RunPod outage while polling the new pod never leaves it behind -- terminated and the session failed", async () => {
  // Review round 17: a single blip is tolerated (see the round-17 test); it takes a RUN of failures to abort -- and then
  // the pod is still terminated, never left behind.
  const runpod = fakeRunpod();
  const original = runpod.client.getPod.bind(runpod.client);
  let polls = 0;
  (runpod.client as { getPod: (id: string) => Promise<unknown> }).getPod = async (id: string) => {
    polls++;
    if (polls <= 5) {
      const { DomainError } = await import("./contracts");
      throw new DomainError({ code: "runpod_api_unavailable", message: "RunPod API returned HTTP 502" });
    }
    return original(id);
  };
  const f = fixture({ runpod });
  const requested = await f.services.requestSession(operatorRequest);
  await assert.rejects(f.services.approveAndStartSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_session_start_failed");
  const row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "failed");
  assert.equal(row.podId, "pod1");
  assert.ok(runpod.calls.includes("terminate:pod1"));
  assert.equal(runpod.pods.has("pod1"), false);
});

test("review: when termination cannot be confirmed after a failed start, the session stays `stopping` with the pod recorded, and the watcher retries", async () => {
  const runpod = fakeRunpod({ terminateSticks: true });
  const comfy = fakeComfy({ never: true });
  const f = fixture({ runpod, comfy });
  const requested = await f.services.requestSession(operatorRequest);
  await assert.rejects(f.services.approveAndStartSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_session_start_failed");
  const row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "stopping");
  assert.equal(row.podId, "pod1");
  assert.equal((await f.services.getLimits()).openSession?.status, "stopping");
  f.runpod.pods.delete("pod1");
  assert.equal((await tick1(f.services)).action, "stopped");
  // Review round 6: AC-P14-07 says a start that fails ends the session `failed` -- the earlier expectation of `done`
  // here described the defect (a retried stop defaulting to `done`), not the requirement.
  assert.equal(f.mem.rows.get(requested.sessionId)!.status, "failed");
});

test("review: an operator Stop during the start wait is not overwritten by the start loop's own failure path", async () => {
  const runpod = fakeRunpod({ runningAfterPolls: 3 });
  const f = fixture({ runpod });
  const requested = await f.services.requestSession(operatorRequest);
  const original = runpod.client.getPod.bind(runpod.client);
  let stopped = false;
  (runpod.client as { getPod: (id: string) => Promise<unknown> }).getPod = async (id: string) => {
    if (!stopped) {
      stopped = true;
      await f.services.stopSession({ sessionId: requested.sessionId, reason: "stopped by operator" }); // the Web Stop button, mid-start
    }
    return original(id);
  };
  // Review round 19: an intentional Stop while starting is the session's outcome, not a start failure -- the approve
  // request resolves with that outcome instead of reporting an error.
  const outcome = await f.services.approveAndStartSession({ sessionId: requested.sessionId });
  assert.equal(outcome.status, "done");
  const row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "done");
  assert.equal(row.stopReason, "stopped by operator");
  assert.equal(runpod.pods.has("pod1"), false);
});

// -- review round 2 (2026-10-05) ------------------------------------------------------------------

test("review 2: the boot sweep never frees the slot while the pod's termination is unconfirmed -- the session goes to `stopping` with its podId and the watcher retries", async () => {
  const runpod = fakeRunpod({ terminateSticks: true });
  const f = fixture({ runpod });
  const running = await startRunning(f);
  assert.deepEqual(await f.services.bootSweep(), { swept: [running.sessionId] });
  const row = f.mem.rows.get(running.sessionId)!;
  assert.equal(row.status, "stopping");
  assert.equal(row.podId, "pod1");
  assert.equal((await f.services.getLimits()).openSession?.sessionId, running.sessionId);
  f.runpod.pods.delete("pod1");
  assert.equal((await tick1(f.services)).action, "stopped");
  // Review round 6: AC-P14-08 says a session reconciled by the boot sweep is `interrupted`; the earlier `done` here
  // was the defect (the retry lost the sweep's outcome), not the requirement.
  assert.equal(f.mem.rows.get(running.sessionId)!.status, "interrupted");

  const unreachable = fixture();
  const s = await startRunning(unreachable);
  (unreachable.runpod.client as { terminatePod: (id: string) => Promise<unknown> }).terminatePod = async () => {
    throw new Error("RunPod API returned HTTP 502");
  };
  await unreachable.services.bootSweep();
  assert.equal(unreachable.mem.rows.get(s.sessionId)!.status, "stopping");
});

test("review 2: the estimate is min(price × minutes / 60, maxUsd), so a tight maxUsd fits the daily cap", async () => {
  const f = fixture({ settings: { maxUsdPerDay: 1 } });
  const session = await f.services.requestSession({ ...operatorRequest, maxMinutes: 600, maxUsd: 0.8 });
  assert.equal(session.estimateUsd, 0.8); // 0.6 × 10 h = $6 capped by maxUsd
  assert.equal(session.fitsToday, true);
  const started = await f.services.approveAndStartSession({ sessionId: session.sessionId });
  assert.equal(started.status, "running");
});

test("review 2: today's spend includes a session that started before midnight and is still open or stopped today", async () => {
  const f = fixture({ now: new Date("2026-10-05T23:30:00Z"), settings: { idleMinutes: 1000 } });
  const a = await startRunning(f, { maxMinutes: 600 });
  f.advance(2 * 60 * 60_000); // now 01:30 next day, A still running: 0.69 × 2 h ≈ $1.38
  const limits = await f.services.getLimits();
  assert.ok(limits.spentTodayUsd >= 1.3, `spent today should include the open session, got ${limits.spentTodayUsd}`);
  await f.services.stopSession({ sessionId: a.sessionId });
  const after = await f.services.getLimits();
  assert.ok(after.spentTodayUsd >= 1.3, "a session stopped today still counts");
});

test("review 2: a pod created but never written as `starting` is still recorded (podId, startedAt, cost) on the failed row", async () => {
  const f = fixture();
  const requested = await f.services.requestSession(operatorRequest);
  const originalTransition = f.mem.store.transition;
  let failedOnce = false;
  f.mem.store.transition = async (id, from, set) => {
    if (set.status === "starting" && !failedOnce) {
      failedOnce = true;
      throw new Error("SQLITE_BUSY");
    }
    return originalTransition(id, from, set);
  };
  f.advance(60_000);
  await assert.rejects(f.services.approveAndStartSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_session_start_failed");
  const row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "failed");
  assert.equal(row.podId, "pod1");
  assert.ok(row.startedAt);
  assert.equal(row.costPerHr, 0.69);
  assert.ok((row.secondsUsed ?? 0) >= 0 && row.usdCharged !== null);
  assert.equal(f.runpod.pods.has("pod1"), false);
});

// -- review round 3 (2026-10-05) ------------------------------------------------------------------

test("review 3: a pod created before the `starting` write (process died in between) is found by its deterministic name at boot and terminated", async () => {
  const runpod = fakeRunpod();
  const f = fixture({ runpod });
  const requested = await f.services.requestSession(operatorRequest);
  // Simulate the crash: the pod exists under the session's name, the row is still `approved` with no podId.
  await runpod.client.createPod({ name: `ytm-media-${requested.sessionId.slice(0, 8)}` } as never);
  (runpod.client as { listPods: () => Promise<unknown[]> }).listPods = async () => [{ id: "pod1", name: `ytm-media-${requested.sessionId.slice(0, 8)}`, status: "RUNNING" }];
  f.mem.rows.set(requested.sessionId, { ...f.mem.rows.get(requested.sessionId)!, status: "approved", approvedAt: new Date() });
  assert.deepEqual(await f.services.bootSweep(), { swept: [requested.sessionId] });
  assert.equal(f.mem.rows.get(requested.sessionId)!.status, "interrupted");
  assert.equal(f.mem.rows.get(requested.sessionId)!.podId, "pod1");
  assert.equal(runpod.pods.has("pod1"), false);
});

// -- review round 5 (2026-10-05) ------------------------------------------------------------------

test("review 5: a createPod call that fails after RunPod created the pod continues with the pod found by its name (never an orphan)", async () => {
  const runpod = fakeRunpod();
  const f = fixture({ runpod });
  const requested = await f.services.requestSession(operatorRequest);
  const originalCreate = runpod.client.createPod.bind(runpod.client);
  (runpod.client as { createPod: (input: unknown) => Promise<unknown> }).createPod = async (input: unknown) => {
    await originalCreate(input as never); // RunPod did create it...
    throw new Error("RunPod API request failed: The operation was aborted due to timeout"); // ...but the response was lost
  };
  (runpod.client as { listPods: () => Promise<unknown[]> }).listPods = async () => [{ id: "pod1", name: `ytm-media-${requested.sessionId.slice(0, 8)}`, status: "RUNNING" }];
  const running = await f.services.approveAndStartSession({ sessionId: requested.sessionId });
  assert.equal(running.status, "running");
  assert.equal(running.podId, "pod1");
});

test("review 5: a pod that dies while ComfyUI is booting aborts the start within one poll, not after the whole budget", async () => {
  const runpod = fakeRunpod();
  const comfy = fakeComfy({ never: true });
  const f = fixture({ runpod, comfy });
  const requested = await f.services.requestSession(operatorRequest);
  const original = runpod.client.getPod.bind(runpod.client);
  let polls = 0;
  (runpod.client as { getPod: (id: string) => Promise<unknown> }).getPod = async (id: string) => {
    polls++;
    if (polls === 3) runpod.setStatus("pod1", "ERROR");
    return original(id);
  };
  const before = f.getNow().getTime();
  await assert.rejects(f.services.approveAndStartSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_session_start_failed");
  assert.ok(f.getNow().getTime() - before < 60_000, "aborted well before the 60 s test budget");
  const row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "failed");
  assert.match(row.error ?? "", /pod ERROR while waiting for ComfyUI/);
});

// -- review round 6 (2026-10-05) ------------------------------------------------------------------

test("review 6: a session left `starting` by an approve request that died is reconciled by the watcher once unmistakably abandoned -- pod terminated, session failed, cost recorded", async () => {
  const f = fixture();
  const requested = await f.services.requestSession(operatorRequest);
  // The approving request died right after the `starting` write (a non-DomainError escaped): pod1 bills, nobody polls it.
  await f.runpod.client.createPod({ name: `ytm-media-${requested.sessionId.slice(0, 8)}`, env: {} } as never);
  f.mem.rows.set(requested.sessionId, { ...f.mem.rows.get(requested.sessionId)!, status: "starting", podId: "pod1", approvedAt: f.getNow(), startedAt: f.getNow(), costPerHr: 0.69 });
  // Inside the start budget (60 s) + stop budget (20 s) + grace (300 s, review round 9) the approve may still be running: hands off.
  f.advance(370_000);
  assert.equal((await tick1(f.services)).action, "none");
  assert.equal(f.mem.rows.get(requested.sessionId)!.status, "starting");
  assert.ok(f.runpod.pods.has("pod1"));
  // Past it, the pod can only be an orphan.
  f.advance(20_000);
  const tick = await tick1(f.services);
  assert.equal(tick.action, "stopped");
  assert.match(tick.reason ?? "", /start abandoned/);
  const row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "failed");
  assert.equal(f.runpod.pods.has("pod1"), false);
  assert.equal(row.secondsUsed, 390);
  assert.equal(row.usdCharged, 0.07); // 390 s × 0.69 / 3600 = 0.07475
  assert.equal(await f.services.hasOpenPod(), false, "the idle shutdown is no longer blocked");
});

test("review 6: an `approved` row without podId is never moved to `stopping` while RunPod is unreachable -- the deterministic-name search is kept for a later tick/boot, then the pod is found and terminated", async () => {
  const f = fixture();
  const requested = await f.services.requestSession(operatorRequest);
  const pod = await f.runpod.client.createPod({ name: `ytm-media-${requested.sessionId.slice(0, 8)}`, env: {} } as never);
  f.mem.rows.set(requested.sessionId, { ...f.mem.rows.get(requested.sessionId)!, status: "approved", approvedAt: f.getNow() });
  (f.runpod.client as { listPods: () => Promise<unknown[]> }).listPods = async () => [{ ...pod, name: `ytm-media-${requested.sessionId.slice(0, 8)}`, status: "RUNNING" }];
  const listPods = f.runpod.client.listPods;
  (f.runpod.client as { listPods: () => Promise<unknown[]> }).listPods = async () => {
    throw new Error("RunPod API returned HTTP 503");
  };
  // Boot while RunPod is down.
  assert.deepEqual(await f.services.bootSweep(), { swept: [requested.sessionId] });
  let row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "approved", "stays approved so the name search still triggers");
  assert.equal(row.podId, null);
  assert.match(row.error ?? "", /could not check RunPod/);
  assert.equal(await f.services.hasOpenPod(), true, "the slot stays taken while a pod may bill");
  // A watcher tick with RunPod still down (and the row already abandoned by age): still deferred, nothing finished.
  f.advance(10 * 60_000);
  assert.equal((await tick1(f.services)).action, "none");
  assert.equal(f.mem.rows.get(requested.sessionId)!.status, "approved");
  // RunPod is back: the pod is found by name, terminated, the cost recorded.
  (f.runpod.client as { listPods: () => Promise<unknown[]> }).listPods = listPods;
  const tick = await tick1(f.services);
  assert.equal(tick.action, "stopped");
  row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "failed");
  assert.equal(row.podId, "pod1");
  assert.equal(f.runpod.pods.has("pod1"), false);
});

test("review 6: a stop retried from `stopping` finishes with the outcome it was started for -- `failed` for an aborted start, `done` with the original reason for an operator/watcher stop swept at boot", async () => {
  // Aborted start whose termination could not be confirmed -> stopping; the retry must NOT report `done`.
  const runpod = fakeRunpod({ terminateSticks: true });
  const f = fixture({ runpod, comfy: fakeComfy({ never: true }) });
  const requested = await f.services.requestSession(operatorRequest);
  await assert.rejects(f.services.approveAndStartSession({ sessionId: requested.sessionId }));
  assert.equal(f.mem.rows.get(requested.sessionId)!.status, "stopping");
  f.runpod.pods.delete("pod1");
  await tick1(f.services);
  const aborted = f.mem.rows.get(requested.sessionId)!;
  assert.equal(aborted.status, "failed");
  assert.match(aborted.stopReason ?? "", /start failed/);
  assert.equal(aborted.readyAt, null);

  // Watcher stop (max USD) whose termination hung -> stopping; a restart's boot sweep keeps the reason and ends `done`.
  const g = fixture({ runpod: fakeRunpod({ terminateSticks: true }) });
  const running = await startRunning(g, { maxMinutes: 600, maxUsd: 0.05 });
  g.advance(10 * 60_000); // 600 s × 0.69 / 3600 = 0.115 ≥ 0.05
  assert.equal((await tick1(g.services)).action, "retried_stop");
  assert.equal(g.mem.rows.get(running.sessionId)!.status, "stopping");
  g.runpod.pods.delete("pod1");
  await g.services.bootSweep();
  const swept = g.mem.rows.get(running.sessionId)!;
  assert.equal(swept.status, "done");
  assert.equal(swept.stopReason, "max USD reached ($0.05)");
});

test("review 6: a pod found EXITED whose termination cannot be confirmed keeps the session `stopping` (podId kept) and ends `interrupted` once confirmed", async () => {
  const f = fixture({ runpod: fakeRunpod({ terminateSticks: true }) });
  const running = await startRunning(f);
  f.runpod.setStatus("pod1", "EXITED");
  assert.equal((await tick1(f.services)).action, "retried_stop");
  assert.equal(f.mem.rows.get(running.sessionId)!.status, "stopping");
  f.runpod.pods.delete("pod1");
  assert.equal((await tick1(f.services)).action, "stopped");
  assert.equal(f.mem.rows.get(running.sessionId)!.status, "interrupted");
});

test("review 6: listSessions filters by channel in the store query, so a channel's sessions are found behind any number of another channel's", async () => {
  const f = fixture();
  const mine = await f.services.requestSession({ channelId: "UC_A", requestedBy: "operator" });
  await f.services.rejectSession({ sessionId: mine.sessionId, reason: "later" });
  for (let i = 0; i < 60; i++) {
    const other = await f.services.requestSession({ channelId: "UC_B", requestedBy: "operator" });
    await f.services.rejectSession({ sessionId: other.sessionId, reason: "x" });
  }
  const page = await f.services.listSessions(50);
  assert.ok(!page.some((s) => s.channelId === "UC_A"), "a capped page without the filter would hide it");
  const filtered = await f.services.listSessions(20, "UC_A");
  assert.deepEqual(filtered.map((s) => s.sessionId), [mine.sessionId]);
});

// -- review round 7 (2026-10-05) ------------------------------------------------------------------

test("review 7: a pod found ALREADY gone at the boot sweep is billed until the app last saw it alive, not until the reboot (AC-P14-08/17); a pod still alive is billed to its confirmed termination", async () => {
  const f = fixture();
  const running = await startRunning(f); // startedAt = T0; the start loop's one 5 s poll puts readiness at T0+5s
  const started = f.mem.rows.get(running.sessionId)!.startedAt!.getTime();
  assert.equal(f.getNow().getTime(), started + 5_000);
  f.advance(5 * 60_000);
  assert.equal((await tick1(f.services)).action, "none"); // the watcher sees the pod alive at T0+5s+5min
  assert.equal(f.mem.rows.get(running.sessionId)!.lastSeenAliveAt?.getTime(), started + 305_000);
  // The process dies; the operator kills the pod by hand a minute later; the server comes back 6 hours on.
  f.runpod.pods.delete("pod1");
  f.advance(6 * 60 * 60_000);
  await f.services.bootSweep();
  const row = f.mem.rows.get(running.sessionId)!;
  assert.equal(row.status, "interrupted");
  assert.equal(row.secondsUsed, 305, "305 s seen alive, not 6 h");
  assert.equal(row.usdCharged, 0.06); // 305 × 0.69 / 3600 = 0.0585
  assert.match(row.error ?? "", /already gone; billed until it was last seen alive/);
  assert.ok((await f.services.getLimits()).remainingTodayUsd > 9, "the daily cap is not eaten by phantom hours");

  // Contrast: the pod is still running at the sweep -> billed to the confirmed termination (now).
  const g = fixture();
  const alive = await startRunning(g);
  g.advance(6 * 60 * 60_000);
  await g.services.bootSweep();
  assert.equal(g.mem.rows.get(alive.sessionId)!.secondsUsed, 6 * 3600 + 5); // the 5 s start poll + 6 h
});

test("review 7: the watcher's 'pod disappeared' closes the window at the previous sighting, and an operator Stop of a vanished pod does the same", async () => {
  const f = fixture();
  const running = await startRunning(f);
  f.advance(60_000);
  await tick1(f.services); // seen alive at startedAt + 5 s (start poll) + 60 s
  f.runpod.pods.delete("pod1");
  f.advance(30 * 60_000);
  assert.equal((await tick1(f.services)).action, "interrupted");
  assert.equal(f.mem.rows.get(running.sessionId)!.secondsUsed, 65);

  const g = fixture();
  const stopped = await startRunning(g);
  g.advance(120_000);
  await tick1(g.services);
  g.runpod.pods.delete("pod1");
  g.advance(10 * 60_000);
  const s = await g.services.stopSession({ sessionId: stopped.sessionId, reason: "stopped by operator" });
  assert.equal(s.status, "done");
  assert.equal(s.secondsUsed, 125); // 5 s start poll + 120 s
});

// -- review round 8 (2026-10-05) ------------------------------------------------------------------

// Slice 6: a session holds the volume by being active (shared), no longer by a lock row of its own; the assertions now
// observe the requirement itself (AC-P14-18: can a model pull take the volume?) instead of the row's owner.
test("review 8/9 (AC-P14-18 as a constraint): the session holds the volume from its `approved` write until it is terminal, on every exit path", async () => {
  // Running session: held; after the watcher stops it: released.
  const f = fixture();
  const running = await startRunning(f);
  assert.equal(await f.pullCanTakeVolume(), false);
  await f.services.stopSession({ sessionId: running.sessionId });
  assert.equal(await f.pullCanTakeVolume(), true);

  // A failed start (pod creation refused) releases it; a start whose pod lingers keeps it until the retry confirms.
  const g = fixture({ runpod: fakeRunpod({ createFails: true }) });
  const r1 = await g.services.requestSession(operatorRequest);
  await assert.rejects(g.services.approveAndStartSession({ sessionId: r1.sessionId }));
  assert.equal(await g.pullCanTakeVolume(), true);
  const h = fixture({ runpod: fakeRunpod({ terminateSticks: true }), comfy: fakeComfy({ never: true }) });
  const r2 = await h.services.requestSession(operatorRequest);
  await assert.rejects(h.services.approveAndStartSession({ sessionId: r2.sessionId }));
  assert.equal(h.mem.rows.get(r2.sessionId)!.status, "stopping");
  assert.equal(await h.pullCanTakeVolume(), false, "the pod may still write the volume");
  h.runpod.pods.delete("pod1");
  await tick1(h.services);
  assert.equal(await h.pullCanTakeVolume(), true);

  // The boot sweep's terminal write releases it too; a rejected pending request never held it.
  const i = fixture();
  const swept = await startRunning(i);
  await i.services.bootSweep();
  assert.equal(i.mem.rows.get(swept.sessionId)!.status, "interrupted");
  assert.equal(await i.pullCanTakeVolume(), true);
  const pending = await i.services.requestSession(operatorRequest);
  await i.services.rejectSession({ sessionId: pending.sessionId, reason: "no" });
  assert.equal(await i.pullCanTakeVolume(), true);
});

test("review 9: when createPod fails AND RunPod cannot be asked whether the pod exists, the session stays `approved` (slot and volume lock kept) and the watcher's later name search settles it -- never a freed slot on a guess", async () => {
  const f = fixture();
  const requested = await f.services.requestSession(operatorRequest);
  (f.runpod.client as unknown as { createPod: () => Promise<unknown> }).createPod = async () => {
    f.runpod.calls.push("createPod");
    throw new Error("RunPod API timed out");
  };
  let listPodsDown = true;
  const pod = { id: "pod9", name: `ytm-media-${requested.sessionId.slice(0, 8)}`, status: "RUNNING", costPerHr: 0.69, createdAt: null };
  (f.runpod.client as { listPods: () => Promise<unknown[]> }).listPods = async () => {
    if (listPodsDown) throw new Error("RunPod API returned HTTP 503");
    return [pod];
  };
  f.runpod.pods.set("pod9", { status: "RUNNING", costPerHr: 0.69 });
  await assert.rejects(f.services.approveAndStartSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_session_start_failed" && /could not confirm/.test(e.message));
  let row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "approved");
  assert.equal(row.podId, null);
  assert.match(row.error ?? "", /could not be asked whether the pod exists/);
  assert.equal(await f.pullCanTakeVolume(), false);
  assert.equal((await f.services.getLimits()).openSession?.sessionId, requested.sessionId, "the slot is NOT freed");
  // Later, RunPod answers: the watcher's abandoned-start path finds the pod by name and terminates it.
  listPodsDown = false;
  f.advance(10 * 60_000);
  const tick = await tick1(f.services);
  assert.equal(tick.action, "stopped");
  row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "failed");
  assert.equal(row.podId, "pod9");
  assert.equal(f.runpod.pods.has("pod9"), false);
  assert.equal(await f.pullCanTakeVolume(), true);
});

// -- review round 11 (2026-10-05) -----------------------------------------------------------------

test("review 11: approve is refused when Settings → Media changed the GPU/datacenter/price since the request -- the estimate, the cap check and the record would describe a different pod than the one billed", async () => {
  const settings = { ...READY_SETTINGS };
  const runpod = fakeRunpod();
  const mem = memorySessionStore();
  let now = new Date("2026-10-05T10:00:00Z");
  const services = createMediaSessionServices({
    store: mem.store,
    base: {
      getSettings: async () => settings,
      getOverview: async () => ({ ready: true, missing: [], gatewayEnabled: true }),
      resolveRunpodClient: async () => runpod.client,
      sealSecret: async (text) => encryptSecret(text, KEY),
      openSecret: async (payload) => decryptSecret(payload, KEY),
    },
    createComfyClient: fakeComfy().factory,
    comfyUiProxyBaseUrl: (podId, port) => `https://${podId}-${port}.example.test`,
    generateId: () => "session-1",
    generateToken: () => "tok",
    clock: { now: () => now },
    sleep: async (ms) => {
      now = new Date(now.getTime() + ms);
    },
    timeouts: { startMs: 60_000, pollMs: 5_000, stopMs: 20_000 },
    volumeLock: testLock().lock,
  });
  const requested = await services.requestSession(operatorRequest); // estimated at the 4090's $0.6/h
  settings.gpuTypeId = "NVIDIA H100 80GB HBM3";
  settings.gpuOnDemandPricePerHr = 4;
  await assert.rejects(services.approveAndStartSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_settings_invalid" && /changed since this request/.test(e.message));
  assert.equal(mem.rows.get(requested.sessionId)!.status, "pending");
  assert.ok(!runpod.calls.includes("createPod"));
  // Requested again under the new settings: approved with the H100's price on the record.
  await services.rejectSession({ sessionId: requested.sessionId, reason: "settings changed" });
  const again = await services.requestSession(operatorRequest);
  assert.equal(again.costPerHr, 4);
  const running = await services.approveAndStartSession({ sessionId: again.sessionId });
  assert.equal(running.status, "running");
});

test("review 11: a Stop whose terminate throws leaves the session `stopping` WITH the cause on the row (the watcher retries and the card can say why)", async () => {
  const f = fixture();
  const running = await startRunning(f);
  (f.runpod.client as unknown as { terminatePod: () => Promise<unknown> }).terminatePod = async () => {
    throw new Error("RunPod API returned HTTP 502");
  };
  await assert.rejects(f.services.stopSession({ sessionId: running.sessionId }), (e: unknown) => e instanceof Error && /HTTP 502/.test(e.message));
  const row = f.mem.rows.get(running.sessionId)!;
  assert.equal(row.status, "stopping");
  assert.match(row.error ?? "", /terminate failed: RunPod API returned HTTP 502; the watcher retries/);
});

// -- review round 12 (2026-10-05) -----------------------------------------------------------------

test("review 12: holdsVolumeLock is true only for a session past its `approved` write (a pending one never holds the volume, so a lock it left behind is stale)", async () => {
  const f = fixture();
  const requested = await f.services.requestSession(operatorRequest);
  assert.equal(await f.services.holdsVolumeLock(requested.sessionId), false);
  assert.equal(await f.services.holdsVolumeLock("nope"), false);
  const running = await f.services.approveAndStartSession({ sessionId: requested.sessionId });
  assert.equal(await f.services.holdsVolumeLock(running.sessionId), true);
  await f.services.stopSession({ sessionId: running.sessionId });
  assert.equal(await f.services.holdsVolumeLock(running.sessionId), false);
});

// -- review round 13 (2026-10-05) -----------------------------------------------------------------

test("review 13: every successful pod poll during the START wait marks the pod seen alive, so a pod that vanishes mid-start after a crash is billed to its last sighting, not 0 s (AC-P14-17)", async () => {
  const runpod = fakeRunpod({ runningAfterPolls: 3 });
  const f = fixture({ runpod, comfy: fakeComfy({ never: true }) });
  const requested = await f.services.requestSession(operatorRequest);
  // Snapshot the row as it is mid-start (5th pod poll): that is what a process dying right there would leave behind.
  const original = runpod.client.getPod.bind(runpod.client);
  let polls = 0;
  let midStart: StoredSessionRow | null = null;
  (runpod.client as { getPod: (id: string) => Promise<unknown> }).getPod = async (id: string) => {
    if (++polls === 5) midStart = { ...f.mem.rows.get(requested.sessionId)! };
    return original(id);
  };
  await assert.rejects(f.services.approveAndStartSession({ sessionId: requested.sessionId })); // ComfyUI never answers: start fails
  assert.ok(midStart, "the snapshot was taken");
  const row = midStart as unknown as StoredSessionRow;
  assert.equal(row.status, "starting");
  assert.ok(row.lastSeenAliveAt && row.startedAt && row.lastSeenAliveAt.getTime() > row.startedAt.getTime(), "seen alive during the start polls");
  // Replay the crash: the row is as snapshotted, the pod was later killed by hand, the server reboots hours later.
  f.mem.rows.set(requested.sessionId, row);
  f.runpod.pods.delete("pod1");
  f.advance(3 * 60 * 60_000);
  await f.services.bootSweep();
  const swept = f.mem.rows.get(requested.sessionId)!;
  assert.equal(swept.status, "interrupted");
  assert.ok((swept.secondsUsed ?? 0) >= 15 && (swept.secondsUsed ?? 0) < 3600, `billed to the last sighting, got ${swept.secondsUsed}`);
});

test("review 14: an operator Stop on a row already `stopping` retries the terminate but keeps the row's own outcome and reason (an aborted start still ends `failed`)", async () => {
  const runpod = fakeRunpod({ terminateSticks: true });
  const f = fixture({ runpod, comfy: fakeComfy({ never: true }) });
  const requested = await f.services.requestSession(operatorRequest);
  await assert.rejects(f.services.approveAndStartSession({ sessionId: requested.sessionId }));
  const stopping = f.mem.rows.get(requested.sessionId)!;
  assert.equal(stopping.status, "stopping");
  assert.equal(stopping.stoppingOutcome, "failed");
  f.runpod.pods.delete("pod1");
  const stopped = await f.services.stopSession({ sessionId: requested.sessionId, reason: "stopped by operator" });
  assert.equal(stopped.status, "failed");
  assert.match(stopped.stopReason ?? "", /start failed/);
});

test("review 14: an `approved` row whose approve request died has an operator Stop: the pod is searched by name and terminated now; while RunPod cannot be asked the slot is kept and the operator is told", async () => {
  const f = fixture();
  const requested = await f.services.requestSession(operatorRequest);
  const pod = { id: "pod9", name: `ytm-media-${requested.sessionId.slice(0, 8)}`, status: "RUNNING", costPerHr: 0.69, createdAt: null };
  f.runpod.pods.set("pod9", { status: "RUNNING", costPerHr: 0.69 });
  let runpodDown = true;
  (f.runpod.client as { listPods: () => Promise<unknown[]> }).listPods = async () => {
    if (runpodDown) throw new Error("RunPod API returned HTTP 503");
    return [pod];
  };
  f.mem.rows.set(requested.sessionId, { ...f.mem.rows.get(requested.sessionId)!, status: "approved", approvedAt: f.getNow(), error: "pod creation failed (timeout) and RunPod could not be asked whether the pod exists" });
  await f.lock.tryAcquire(`session:${requested.sessionId}`, f.getNow());
  await assert.rejects(f.services.stopSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "runpod_api_unavailable");
  assert.equal(f.mem.rows.get(requested.sessionId)!.status, "approved", "the slot is kept while the pod may exist");
  runpodDown = false;
  const stopped = await f.services.stopSession({ sessionId: requested.sessionId });
  assert.equal(stopped.status, "failed");
  assert.equal(stopped.podId, "pod9");
  assert.equal(f.runpod.pods.has("pod9"), false);
  assert.equal(f.lock.current(), null);
  assert.equal((await f.services.getLimits()).openSession, null);
});

// -- review round 15 (2026-10-05) -----------------------------------------------------------------

test("review 15: a concurrent second approve of the same session that loses the `approved` transition must NOT release the volume lock the winner relies on", async () => {
  const f = fixture({ runpod: fakeRunpod({ runningAfterPolls: 3 }) });
  const requested = await f.services.requestSession(operatorRequest);
  // Make the first approve's `approved` write slow enough for a second approve to get past the preconditions.
  // Slice 6: the `approved` write is the store's guarded `approve`.
  const originalApprove = f.mem.store.approve.bind(f.mem.store);
  let firstApprovedWrite: Promise<unknown> | null = null;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => (release = r));
  (f.mem.store as { approve: typeof originalApprove }).approve = async (id, set, max) => {
    if (firstApprovedWrite === null) {
      firstApprovedWrite = gate;
      await gate;
    }
    return originalApprove(id, set, max);
  };
  const first = f.services.approveAndStartSession({ sessionId: requested.sessionId });
  await new Promise((r) => setTimeout(r, 0));
  const second = f.services.approveAndStartSession({ sessionId: requested.sessionId }); // the retried POST
  await new Promise((r) => setTimeout(r, 0));
  release();
  const [a, b] = await Promise.allSettled([first, second]);
  const winner = a.status === "fulfilled" ? a : b;
  assert.equal(winner.status, "fulfilled");
  assert.equal(f.mem.rows.get(requested.sessionId)!.status, "running");
  assert.equal(await f.pullCanTakeVolume(), false, "the running session still holds the volume");
});

test("review 15: Stop on an `approved` row is refused while its approve request may still be inside createPod (no error on the row, not yet abandoned by age)", async () => {
  const f = fixture();
  const requested = await f.services.requestSession(operatorRequest);
  f.mem.rows.set(requested.sessionId, { ...f.mem.rows.get(requested.sessionId)!, status: "approved", approvedAt: f.getNow() });
  await assert.rejects(f.services.stopSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_session_invalid_state" && /still creating the pod/.test(e.message));
  assert.equal(f.mem.rows.get(requested.sessionId)!.status, "approved");
  // Abandoned by age: the manual override works (no pod of its name exists -> failed, slot freed).
  f.advance(10 * 60_000);
  const stopped = await f.services.stopSession({ sessionId: requested.sessionId });
  assert.equal(stopped.status, "failed");
});

test("review 15: a pod created after the session was stopped meanwhile, whose terminate cannot be confirmed, is written onto the row (podId, cost, how to terminate it) instead of being forgotten", async () => {
  const runpod = fakeRunpod({ terminateSticks: true });
  const f = fixture({ runpod });
  const requested = await f.services.requestSession(operatorRequest);
  const originalCreate = runpod.client.createPod.bind(runpod.client);
  (runpod.client as unknown as { createPod: (i: unknown) => Promise<unknown> }).createPod = async (input) => {
    const pod = await originalCreate(input as never);
    // The operator's Stop lands while createPod is in flight: the row is already abandoned by its error text.
    f.mem.rows.set(requested.sessionId, { ...f.mem.rows.get(requested.sessionId)!, error: "pod creation failed (timeout) and RunPod could not be asked" });
    await f.services.stopSession({ sessionId: requested.sessionId });
    return pod;
  };
  await assert.rejects(f.services.approveAndStartSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_session_invalid_state");
  const row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "failed");
  assert.equal(row.podId, "pod1", "the late pod is recorded on the terminal row");
  assert.match(row.error ?? "", /terminate it by hand \(media pod-terminate pod1\)/);
});

// -- review round 17 (2026-10-05) -----------------------------------------------------------------

test("review 17: one transient RunPod failure during the readiness wait is tolerated (the pod is NOT terminated); a run of five is not", async () => {
  const runpod = fakeRunpod({ runningAfterPolls: 2 });
  const f = fixture({ runpod });
  const original = runpod.client.getPod.bind(runpod.client);
  let calls = 0;
  (runpod.client as { getPod: (id: string) => Promise<unknown> }).getPod = async (id: string) => {
    if (++calls === 2) throw new Error("RunPod API returned HTTP 502"); // one blip while the pod boots
    return original(id);
  };
  const running = await startRunning(f);
  assert.equal(running.status, "running");
  assert.ok(f.runpod.pods.has("pod1"), "the healthy pod was never terminated");

  const flaky = fakeRunpod();
  const g = fixture({ runpod: flaky });
  (flaky.client as unknown as { getPod: () => Promise<unknown> }).getPod = async () => {
    throw new Error("RunPod API returned HTTP 502");
  };
  const requested = await g.services.requestSession(operatorRequest);
  await assert.rejects(g.services.approveAndStartSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_session_start_failed" && /HTTP 502/.test(e.message));
  // RunPod is still down, so the terminate cannot be CONFIRMED: the row stays `stopping` with the pod recorded (never
  // freed on a guess); once RunPod answers, the watcher finishes it `failed`.
  const row = g.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "stopping");
  assert.equal(row.podId, "pod1");
  (flaky.client as unknown as { getPod: (id: string) => Promise<unknown> }).getPod = async () => null;
  assert.equal((await tick1(g.services)).action, "stopped");
  assert.equal(g.mem.rows.get(requested.sessionId)!.status, "failed");
});

test("review 17: the boot sweep moves a running session to `stopping` BEFORE terminating, so nothing reads it as running while the terminate is confirmed", async () => {
  const f = fixture({ runpod: fakeRunpod({ terminateSticks: true }) });
  const running = await startRunning(f);
  const seen: string[] = [];
  const originalTerminate = f.runpod.client.terminatePod.bind(f.runpod.client);
  (f.runpod.client as unknown as { terminatePod: (id: string) => Promise<unknown> }).terminatePod = async (id: string) => {
    seen.push(f.mem.rows.get(running.sessionId)!.status);
    return originalTerminate(id);
  };
  await f.services.bootSweep();
  assert.deepEqual(seen, ["stopping"], "the row was `stopping` when RunPod was asked to terminate");
  assert.equal(f.mem.rows.get(running.sessionId)!.status, "stopping"); // unconfirmed -> stays stopping for the watcher
});

// -- review round 18 (2026-10-05) -----------------------------------------------------------------

test("review 18: a pod the watcher cannot GET is terminated through DELETE-then-confirm, never marked gone on the strength of one 404; a `done` stop of an already-gone pod carries no error", async () => {
  const f = fixture();
  await startRunning(f);
  // One transient 404 on a live pod: the watcher sends DELETE (idempotent) rather than freeing the slot on trust.
  const original = f.runpod.client.getPod.bind(f.runpod.client);
  let lies = 1;
  (f.runpod.client as { getPod: (id: string) => Promise<unknown> }).getPod = async (id: string) => (lies-- > 0 ? null : original(id));
  const tick = await tick1(f.services);
  assert.equal(tick.action, "interrupted");
  assert.ok(f.runpod.calls.includes("terminate:pod1"), "DELETE was sent");
  assert.equal(f.runpod.pods.has("pod1"), false, "the live pod was really terminated, not left billing");

  // Operator Stop of a pod terminated by hand: `done`, the gone-note with the reason, no error text.
  const g = fixture();
  const stopped = await startRunning(g);
  g.runpod.pods.delete("pod1");
  const s = await g.services.stopSession({ sessionId: stopped.sessionId, reason: "stopped by operator" });
  assert.equal(s.status, "done");
  assert.equal(s.error, null);
  assert.match(s.stopReason ?? "", /stopped by operator \(pod was already gone/);
});

test("review 18: an abandoned `approved` row with an adopted orphan pod is `stopping` while its terminate is confirmed (a concurrent Stop resumes it, never a second reconcile), and an unparsable createdAt never makes the cost NaN", async () => {
  const f = fixture({ runpod: fakeRunpod({ terminateSticks: true }) });
  const requested = await f.services.requestSession(operatorRequest);
  f.mem.rows.set(requested.sessionId, { ...f.mem.rows.get(requested.sessionId)!, status: "approved", approvedAt: f.getNow(), error: "pod creation failed and RunPod could not be asked" });
  f.runpod.pods.set("pod7", { status: "RUNNING", costPerHr: 0.69 });
  (f.runpod.client as { listPods: () => Promise<unknown[]> }).listPods = async () => [{ id: "pod7", name: `ytm-media-${requested.sessionId.slice(0, 8)}`, status: "RUNNING", costPerHr: 0.69, createdAt: "not-a-date" }];
  const seen: string[] = [];
  const originalTerminate = f.runpod.client.terminatePod.bind(f.runpod.client);
  (f.runpod.client as unknown as { terminatePod: (id: string) => Promise<unknown> }).terminatePod = async (id: string) => {
    seen.push(f.mem.rows.get(requested.sessionId)!.status);
    return originalTerminate(id);
  };
  await f.services.stopSession({ sessionId: requested.sessionId }).catch(() => undefined);
  assert.deepEqual(seen, ["stopping"], "already `stopping` when RunPod was asked to terminate");
  const row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "stopping");
  assert.equal(row.podId, "pod7");
  assert.ok(row.startedAt && Number.isFinite(row.startedAt.getTime()), "a bad createdAt fell back to a real timestamp");
  f.runpod.pods.delete("pod7");
  await tick1(f.services);
  const done = f.mem.rows.get(requested.sessionId)!;
  assert.equal(done.status, "failed");
  assert.ok(Number.isFinite(done.usdCharged ?? NaN) && Number.isFinite(done.secondsUsed ?? NaN), "never NaN");
});

// -- review round 19 (2026-10-05) -----------------------------------------------------------------

test("review 19: a stop whose DELETE went through but whose confirm failed is billed, on the retry, to the moment of that DELETE -- not to the last sighting, and not as 'vanished on its own'", async () => {
  const f = fixture();
  const running = await startRunning(f);
  f.advance(60_000);
  await tick1(f.services); // seen alive at +65 s
  f.advance(10 * 60_000); // the stop is pressed 10 min later
  // DELETE succeeds, the confirm GET throws once (RunPod 502).
  const originalGet = f.runpod.client.getPod.bind(f.runpod.client);
  let failConfirm = true;
  (f.runpod.client as { getPod: (id: string) => Promise<unknown> }).getPod = async (id: string) => {
    if (failConfirm) {
      failConfirm = false;
      throw new Error("RunPod API returned HTTP 502");
    }
    return originalGet(id);
  };
  const deleteAt = f.getNow();
  await assert.rejects(f.services.stopSession({ sessionId: running.sessionId, reason: "stopped by operator" }));
  const stopping = f.mem.rows.get(running.sessionId)!;
  assert.equal(stopping.status, "stopping");
  assert.equal(stopping.terminateSentAt?.getTime(), deleteAt.getTime());
  f.advance(2 * 60_000); // the watcher retries two minutes later; the pod is gone (our DELETE did it)
  assert.equal((await tick1(f.services)).action, "stopped");
  const done = f.mem.rows.get(running.sessionId)!;
  assert.equal(done.status, "done");
  assert.equal(done.stoppedAt?.getTime(), deleteAt.getTime(), "billed to our DELETE");
  assert.equal(done.secondsUsed, 5 + 60 + 600);
  assert.equal(done.stopReason, "stopped by operator");
  assert.ok(!/already gone/.test(done.stopReason ?? ""), "no 'vanished on its own' note");
});

test("review 19: a pod created after the row was ended by another party, whose terminate IS confirmed, is still written onto that row with its billed seconds (never a pod on no row)", async () => {
  const f = fixture();
  const requested = await f.services.requestSession(operatorRequest);
  const originalCreate = f.runpod.client.createPod.bind(f.runpod.client);
  (f.runpod.client as unknown as { createPod: (i: unknown) => Promise<unknown> }).createPod = async (input) => {
    const pod = await originalCreate(input as never);
    f.mem.rows.set(requested.sessionId, { ...f.mem.rows.get(requested.sessionId)!, error: "pod creation failed and RunPod could not be asked" });
    await f.services.stopSession({ sessionId: requested.sessionId }); // ends it `failed` with no pod
    f.advance(30_000);
    return pod;
  };
  await assert.rejects(f.services.approveAndStartSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_session_invalid_state");
  const row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "failed");
  assert.equal(row.podId, "pod1");
  assert.ok((row.secondsUsed ?? 0) >= 30, `billed ${row.secondsUsed} s`);
  assert.ok((row.usdCharged ?? 0) > 0);
  assert.match(row.error ?? "", /was terminated \(\d+ s billed\)/);
  assert.equal(f.runpod.pods.has("pod1"), false);
});

// -- review round 20 (2026-10-05) -----------------------------------------------------------------

test("review 20: the boot sweep's DELETE is recorded (terminateSentAt), so a retry that finds the pod gone bills the crash-to-reboot hours to our DELETE, not to the last pre-crash sighting", async () => {
  const f = fixture({ runpod: fakeRunpod({ terminateSticks: true }) });
  const running = await startRunning(f);
  f.advance(60_000);
  await tick1(f.services); // last sighting before the crash: +65 s
  f.advance(4 * 60 * 60_000); // the process was dead for four hours; the pod ran the whole time
  const rebootDelete = f.getNow();
  await f.services.bootSweep(); // DELETE goes through, confirm does not (the container lingers)
  const stopping = f.mem.rows.get(running.sessionId)!;
  assert.equal(stopping.status, "stopping");
  assert.equal(stopping.terminateSentAt?.getTime(), rebootDelete.getTime());
  f.runpod.pods.delete("pod1"); // gone by the next tick (our DELETE did it)
  f.advance(60_000);
  assert.equal((await tick1(f.services)).action, "stopped");
  const done = f.mem.rows.get(running.sessionId)!;
  assert.equal(done.status, "interrupted");
  assert.equal(done.secondsUsed, 5 + 60 + 4 * 3600, "billed to the reboot DELETE, four hours included");
});

test("review 20: a watcher stop that races an operator Stop never relabels the operator's deliberate `done` as `interrupted`", async () => {
  const f = fixture({ runpod: fakeRunpod({ terminateSticks: true }) });
  const running = await startRunning(f);
  // The operator's Stop lands first (its terminate is not confirmed -> `stopping`, done/'stopped by operator').
  await assert.rejects(f.services.stopSession({ sessionId: running.sessionId, reason: "stopped by operator" }).then(() => { throw new Error("expected stopping"); }), () => true).catch(() => undefined);
  const first = f.mem.rows.get(running.sessionId)!;
  assert.equal(first.status, "stopping");
  assert.equal(first.stoppingOutcome, "done");
  // The watcher, which had read the row as running a moment earlier, now finds the pod gone and runs ITS stop.
  f.runpod.pods.delete("pod1");
  await tick1(f.services);
  const done = f.mem.rows.get(running.sessionId)!;
  assert.equal(done.status, "done");
  assert.equal(done.stopReason, "stopped by operator");
  assert.equal(done.error, null);
});

// -- review round 21 (2026-10-05) -----------------------------------------------------------------

test("review 21: the boot sweep honors a DELETE an earlier attempt recorded (terminateSentAt) -- billed to it, no 'vanished on its own' note", async () => {
  const f = fixture();
  const running = await startRunning(f);
  f.advance(60_000);
  await tick1(f.services); // seen alive at +65 s
  f.advance(30_000);
  const deletedAt = f.getNow();
  // An earlier attempt's DELETE went through (recorded) and the process died before any terminal write; the pod is gone.
  f.mem.rows.set(running.sessionId, { ...f.mem.rows.get(running.sessionId)!, terminateSentAt: deletedAt });
  f.runpod.pods.delete("pod1");
  f.advance(3 * 60 * 60_000);
  await f.services.bootSweep();
  const row = f.mem.rows.get(running.sessionId)!;
  assert.equal(row.status, "interrupted");
  assert.equal(row.stoppedAt?.getTime(), deletedAt.getTime());
  assert.equal(row.secondsUsed, 5 + 60 + 30);
  assert.ok(!/already gone/.test(row.error ?? ""));
});

// -- slice 0 (2026-10-05): RUNNING is not "container up" -------------------------------------------

test("slice 0: a pod reported RUNNING whose container never starts (runtime null) is NOT waited on as ComfyUI -- the start times out saying the container never started, and the pod is terminated", async () => {
  const comfy = fakeComfy();
  const f = fixture({ runpod: fakeRunpod({ containerNeverStarts: true }), comfy });
  const requested = await f.services.requestSession(operatorRequest);
  const stages: string[] = [];
  await assert.rejects(
    f.services.approveAndStartSession({ sessionId: requested.sessionId, onStage: (s) => stages.push(s) }),
    (e: unknown) => isDomainError(e) && e.code === "media_session_start_failed" && /container never started/.test(e.message)
  );
  assert.ok(stages.includes("Downloading the image and starting the container"));
  assert.ok(!stages.includes("Waiting for ComfyUI to answer"), "ComfyUI is never polled before the container is up");
  assert.equal(f.mem.rows.get(requested.sessionId)!.status, "failed");
  assert.equal(f.runpod.pods.has("pod1"), false);
});

// Independent review before the dev merge (PHASE_14_PLAN.md §5.2: "the watcher stops every active session once the day's
// total reaches the cap"): a session still starting has a pod that bills, so the cap stops it too.
test("§5.2: once today's cap is reached the watcher stops a session that is still starting (its pod already bills)", async () => {
  const f = fixture({ settings: { maxUsdPerDay: 1, maxConcurrentSessions: 2 } });
  const requested = await f.services.requestSession(operatorRequest);
  f.runpod.pods.set("podS", { status: "RUNNING", costPerHr: 0.69 });
  const now = f.getNow();
  f.mem.rows.set(requested.sessionId, { ...f.mem.rows.get(requested.sessionId)!, status: "starting", podId: "podS", startedAt: now, approvedAt: now, costPerHr: 0.69 });
  // An earlier session today already spent $1.20 > the $1 cap.
  f.mem.rows.set("old", { ...f.mem.rows.get(requested.sessionId)!, id: "old", status: "done", podId: "podOld", startedAt: new Date(now.getTime() - 3 * 3600_000), stoppedAt: new Date(now.getTime() - 3600_000), usdCharged: 1.2, secondsUsed: 7200 });
  const ticks = await f.services.watchTick();
  const tick = ticks.find((t) => t.sessionId === requested.sessionId)!;
  assert.equal(tick.action, "stopped");
  assert.match(tick.reason ?? "", /daily cap/);
  assert.equal(f.mem.rows.get(requested.sessionId)!.status, "done");
  assert.equal(f.runpod.pods.has("podS"), false);
});

// -- BL-135 (ADR 0023 amendment 2, owner 2026-10-06): the channel ends its own session; "release when done" ------------
// Expected from the owner's decision: an agent may only STOP spending -- withdraw its pending request or stop its own
// running pod -- never another channel's, never approve/start; with releaseWhenDone the watcher stops the pod one minute
// after the session's last job finished (counted from the last activity too), and never while a job is open.

test("BL-135: releaseSession stops this channel's running session (pod terminated, done) and withdraws a pending one", async () => {
  const f = fixture({ settings: { idleMinutes: 1000 } });
  const running = await startRunning(f, { maxMinutes: 60 });
  const released = await f.services.releaseSession({ sessionId: running.sessionId, channelId: "UC1" });
  assert.equal(released.status, "done");
  assert.match(released.stopReason ?? "", /released by the channel agent/);
  assert.equal(f.runpod.pods.has("pod1"), false);
  const pending = await f.services.requestSession({ ...operatorRequest, requestedBy: "agent" });
  const withdrawn = await f.services.releaseSession({ sessionId: pending.sessionId, channelId: "UC1" });
  assert.equal(withdrawn.status, "rejected");
  assert.match(withdrawn.stopReason ?? "", /withdrawn/);
});

test("BL-135: another channel's session is not found, a finished one is refused, and release never starts anything", async () => {
  const f = fixture({ settings: { idleMinutes: 1000 } });
  const running = await startRunning(f, { maxMinutes: 60 });
  await assert.rejects(f.services.releaseSession({ sessionId: running.sessionId, channelId: "UC_OTHER" }), (e: unknown) => isDomainError(e) && e.code === "media_session_not_found");
  assert.equal(f.mem.rows.get(running.sessionId)?.status, "running", "untouched");
  await f.services.releaseSession({ sessionId: running.sessionId, channelId: "UC1" });
  await assert.rejects(f.services.releaseSession({ sessionId: running.sessionId, channelId: "UC1" }), (e: unknown) => isDomainError(e) && e.code === "media_session_invalid_state");
});

test("BL-135: with releaseWhenDone the watcher stops the pod one minute after the last job finished -- never while a job is open, never without a job", async () => {
  let summary = { total: 0, open: 0, failed: 0, lastFinishedAt: null as Date | null };
  const f = fixture({ settings: { idleMinutes: 1000 }, jobSummary: async () => summary });
  const pending = await f.services.requestSession({ ...operatorRequest, maxMinutes: 600, releaseWhenDone: true });
  assert.equal(pending.releaseWhenDone, true);
  const { started } = await f.services.approveSession({ sessionId: pending.sessionId });
  await started;
  f.advance(5 * 60_000);
  assert.equal((await tick1(f.services)).action, "none", "no job yet: keep waiting for the first one");
  summary = { total: 1, open: 1, failed: 0, lastFinishedAt: null };
  f.advance(5 * 60_000);
  assert.equal((await tick1(f.services)).action, "none", "a job is running");
  summary = { total: 1, open: 0, failed: 0, lastFinishedAt: f.getNow() };
  f.advance(59_000);
  assert.equal((await tick1(f.services)).action, "none", "inside the minute");
  f.advance(2_000);
  const tick = await tick1(f.services);
  assert.equal(tick.action, "stopped");
  // FO-MSG-0007: the session record tells an automatic release apart from a stop or an app shutdown.
  assert.match(tick.reason ?? "", /^released after last job/);
  assert.match(f.mem.rows.get(pending.sessionId)?.stopReason ?? "", /^released after last job \(1 min/);
  assert.equal(f.runpod.pods.has("pod1"), false);
});

test("BL-135: activity after the last finish (a new job being submitted) restarts the minute; a session without the flag is not released", async () => {
  const summary = { total: 2, open: 0, failed: 0, lastFinishedAt: new Date("2026-10-05T09:00:00Z") };
  const flagged = fixture({ settings: { idleMinutes: 1000 }, jobSummary: async () => summary });
  const p = await flagged.services.requestSession({ ...operatorRequest, maxMinutes: 600, releaseWhenDone: true });
  await (await flagged.services.approveSession({ sessionId: p.sessionId })).started;
  await flagged.services.touchActivity(p.sessionId);
  flagged.advance(30_000);
  assert.equal((await tick1(flagged.services)).action, "none");
  flagged.advance(31_000);
  assert.equal((await tick1(flagged.services)).action, "stopped");

  // Owner msgs 1807/1810: the owner's own request without the flag now follows the Setup setting (on by default), so
  // "without the flag" is checked with that setting off -- the requirement this assertion protects is unchanged.
  const plain = fixture({ settings: { idleMinutes: 1000, ownerReleaseWhenDone: false }, jobSummary: async () => summary });
  const q = await plain.services.requestSession({ ...operatorRequest, maxMinutes: 600 });
  await (await plain.services.approveSession({ sessionId: q.sessionId })).started;
  plain.advance(10 * 60_000);
  assert.equal((await tick1(plain.services)).action, "none");
});

// -- BL-133 (FACTORY_GPU_SESSIONS_PLAN.md §2.3/§2.4, AC-FG-04/05/06; owner answers 2026-10-06: retry every 30 s, wait 30 min) --
// Expected from the plan: the device GPU then its fallback list are tried in order; "could not be placed" moves on and is
// logged; nobody placeable = `waiting_capacity` with NO pod, retried by the watcher, failed with media_no_capacity after the
// wait; a waiting session holds its concurrency slot and can be stopped or released for free.

const FIVE = "NVIDIA GeForce RTX 5090";
const FOUR = "NVIDIA GeForce RTX 4090";

test("AC-FG-04: the first GPU 'could not be placed' -> the fallback is created; the row records what it got; the log has both attempts", async () => {
  const runpod = fakeRunpod({ capacity: (input) => input.gpu?.id === FOUR });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR, gpuFallbackIds: [FIVE] } });
  const requested = await f.services.requestSession(operatorRequest);
  const running = await f.services.approveAndStartSession({ sessionId: requested.sessionId });
  assert.equal(running.status, "running");
  assert.equal(running.gpuTypeId, FIVE);
  assert.deepEqual(f.capacityLog.map((a) => [a.gpuTypeId, a.result]), [[FOUR, "no_capacity"], [FIVE, "placed"]]);
  assert.deepEqual(runpod.calls.filter((c) => c.startsWith("createPod:")), [`createPod:${FOUR}`, `createPod:${FIVE}`]);
});

test("AC-FG-05: nobody placeable -> waiting_capacity with no pod; the watcher retries only when due; capacity returns -> running", async () => {
  let full = true;
  const runpod = fakeRunpod({ capacity: () => full });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR, gpuFallbackIds: [FIVE], capacityRetrySeconds: 30, capacityWaitMinutes: 30, idleMinutes: 1000 } });
  const requested = await f.services.requestSession(operatorRequest);
  const waiting = await f.services.approveAndStartSession({ sessionId: requested.sessionId });
  assert.equal(waiting.status, "waiting_capacity");
  assert.equal(waiting.podId, null);
  assert.equal(waiting.capacity?.attempts, 1);
  assert.equal(f.runpod.pods.size, 0, "no pod, nothing billed");
  f.advance(10_000);
  assert.equal((await tick1(f.services)).action, "none", "not due yet");
  f.advance(25_000);
  const retry = await tick1(f.services);
  assert.equal(retry.action, "retried_start");
  assert.equal(f.mem.rows.get(requested.sessionId)?.status, "waiting_capacity");
  assert.equal(f.mem.rows.get(requested.sessionId)?.capacityAttempts, 2);
  full = false;
  f.advance(31_000);
  await tick1(f.services);
  const row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "running");
  assert.equal(row.error, null);
});

test("AC-FG-05: after the capacity wait the session fails with media_no_capacity; a stop or a release while waiting ends it for free", async () => {
  const runpod = fakeRunpod({ capacity: () => true });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR, capacityRetrySeconds: 30, capacityWaitMinutes: 2 } });
  const a = await f.services.requestSession(operatorRequest);
  await f.services.approveAndStartSession({ sessionId: a.sessionId });
  f.advance(3 * 60_000);
  const tick = await tick1(f.services);
  assert.equal(tick.action, "stopped");
  const failed = f.mem.rows.get(a.sessionId)!;
  assert.equal(failed.status, "failed");
  assert.match(failed.error ?? "", /media_no_capacity/);
  assert.equal(failed.usdCharged, 0);

  const g = fixture({ runpod: fakeRunpod({ capacity: () => true }), settings: { gpuTypeId: FOUR } });
  const b = await g.services.requestSession(operatorRequest);
  await g.services.approveAndStartSession({ sessionId: b.sessionId });
  assert.equal((await g.services.stopSession({ sessionId: b.sessionId })).status, "done");
  const c = await g.services.requestSession(operatorRequest);
  await g.services.approveAndStartSession({ sessionId: c.sessionId });
  assert.equal((await g.services.releaseSession({ sessionId: c.sessionId, channelId: "UC1" })).status, "done");
});

test("BL-133: a waiting session holds its concurrency slot; the boot sweep leaves it to the watcher", async () => {
  const f = fixture({ runpod: fakeRunpod({ capacity: () => true }), settings: { gpuTypeId: FOUR, maxConcurrentSessions: 1 } });
  const a = await f.services.requestSession(operatorRequest);
  await f.services.approveAndStartSession({ sessionId: a.sessionId });
  const b = await f.services.requestSession(operatorRequest);
  await assert.rejects(f.services.approveSession({ sessionId: b.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_session_conflict");
  await f.services.bootSweep();
  assert.equal(f.mem.rows.get(a.sessionId)?.status, "waiting_capacity");
});

test("AC-FG-04: a request's own GPU plan replaces the device list", async () => {
  const runpod = fakeRunpod();
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR, gpuFallbackIds: [FIVE] } });
  const requested = await f.services.requestSession({ ...operatorRequest, gpu: { candidates: ["NVIDIA L40S"] } });
  assert.deepEqual(requested.gpuPlan, { candidates: ["NVIDIA L40S"], minVramGb: null, maxPricePerHr: null });
  await f.services.approveAndStartSession({ sessionId: requested.sessionId });
  assert.deepEqual(runpod.calls.filter((c) => c.startsWith("createPod:")), ["createPod:NVIDIA L40S"]);
});

// -- BL-133 G2 (plan §2.1/§2.2, AC-FG-01/02/03/09; owner defaults O2: $2 + 60 min per session, $5/day, $50/month, switch) ----

const FACTORY_ON = { factorySessionsEnabled: true, factoryMaxUsdPerSession: 2, factoryMaxMinutesPerSession: 60, factoryMaxUsdPerDay: 5, factoryMaxUsdPerMonth: 50 };
async function settle() {
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
}

// The switch is ON by default (owner, 2026-10-06 msg 1683); this test turns it off.
test("AC-FG-02: with the factory switch off a factory start only creates a pending request for the owner; no pod", async () => {
  const f = fixture({ settings: { factorySessionsEnabled: false } });
  const result = await f.services.factoryStartSession({ channelId: "UC1" });
  assert.equal(result.approved, false);
  assert.match(result.heldBy ?? "", /switched off/);
  assert.equal(result.session.status, "pending");
  assert.equal(result.session.requestedBy, "factory");
  assert.equal(f.runpod.pods.size, 0);
  assert.deepEqual(f.events.map((e) => [e.actor, e.action]), [["factory", "session_held_for_owner"]]);
});

test("AC-FG-01: within every limit the factory's start is approved BY THE FACTORY and the pod starts with no owner click; caps default to the factory limits", async () => {
  const f = fixture({ settings: FACTORY_ON });
  const result = await f.services.factoryStartSession({ channelId: "UC1", releaseWhenDone: true });
  assert.equal(result.approved, true);
  await settle();
  const row = f.mem.rows.get(result.session.sessionId)!;
  assert.equal(row.approvedBy, "factory");
  assert.equal(row.requestedBy, "factory");
  assert.equal(row.maxMinutes, 60);
  assert.equal(row.maxUsd, 2);
  assert.equal(row.status, "running");
  assert.deepEqual(f.events.map((e) => [e.actor, e.action]), [["factory", "session_started"]]);
});

test("AC-FG-02: over the factory's per-session minutes or USD, its day or its month, the start waits for the owner and names the limit", async () => {
  const minutes = fixture({ settings: FACTORY_ON });
  assert.match((await minutes.services.factoryStartSession({ channelId: "UC1", maxMinutes: 90 })).heldBy ?? "", /90 min is over the factory's 60 min/);
  const usd = fixture({ settings: FACTORY_ON });
  assert.match((await usd.services.factoryStartSession({ channelId: "UC1", maxUsd: 3 })).heldBy ?? "", /\$3 is over the factory's \$2/);

  const day = fixture({ settings: FACTORY_ON });
  assert.equal((await day.services.factoryStartSession({ channelId: "UC1" })).approved, true);
  assert.equal((await day.services.factoryStartSession({ channelId: "UC1" })).approved, true);
  const third = await day.services.factoryStartSession({ channelId: "UC1" });
  assert.equal(third.approved, false, "2 + 2 reserved + 2 > 5");
  assert.match(third.heldBy ?? "", /factory's day would reach \$6/);
  assert.equal(third.session.status, "pending");

  const month = fixture({ settings: { ...FACTORY_ON, factoryMaxUsdPerMonth: 3 } });
  assert.equal((await month.services.factoryStartSession({ channelId: "UC1" })).approved, true);
  assert.match((await month.services.factoryStartSession({ channelId: "UC1" })).heldBy ?? "", /factory's month would reach \$4/);
});

test("AC-FG-02: a DEVICE limit (the owner's daily cap) also holds a factory start for the owner instead of failing it", async () => {
  const f = fixture({ settings: { ...FACTORY_ON, maxUsdPerDay: 0.1 } });
  const result = await f.services.factoryStartSession({ channelId: "UC1" });
  assert.equal(result.approved, false);
  assert.match(result.heldBy ?? "", /spend cap/);
  assert.equal(result.session.status, "pending");
  assert.equal(f.runpod.pods.size, 0);
});

test("AC-FG-03: the factory stops only sessions it started; the owner can still stop them; a held request is withdrawn", async () => {
  const f = fixture({ settings: FACTORY_ON });
  const mine = await f.services.factoryStartSession({ channelId: "UC1" });
  await settle();
  const owners = await f.services.requestSession(operatorRequest);
  await assert.rejects(f.services.factoryStopSession({ sessionId: owners.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_session_not_found");
  const stopped = await f.services.factoryStopSession({ sessionId: mine.session.sessionId });
  assert.equal(stopped.status, "done");
  assert.match(stopped.stopReason ?? "", /Factory Operator/);
  const held = await f.services.factoryStartSession({ channelId: "UC1", maxMinutes: 600 });
  assert.equal((await f.services.factoryStopSession({ sessionId: held.session.sessionId })).status, "rejected");
});

test("AC-FG-03/07: getFactorySession sees only sessions the factory started", async () => {
  const f = fixture({ settings: FACTORY_ON });
  const mine = await f.services.factoryStartSession({ channelId: "UC1" });
  const owners = await f.services.requestSession(operatorRequest);
  assert.equal((await f.services.getFactorySession({ sessionId: mine.session.sessionId })).requestedBy, "factory");
  await assert.rejects(f.services.getFactorySession({ sessionId: owners.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_session_not_found");
  await assert.rejects(f.services.getFactorySession({ sessionId: "nope" }), (e: unknown) => isDomainError(e) && e.code === "media_session_not_found");
});

// -- BL-133 independent review fixes ------------------------------------------------------------------------------------

test("review (high): the factory's day limit counts its sessions still being created or waiting for capacity (reserved up to their cap)", async () => {
  const f = fixture({ runpod: fakeRunpod({ capacity: () => true }), settings: { ...FACTORY_ON, factoryMaxUsdPerDay: 3 } });
  const first = await f.services.factoryStartSession({ channelId: "UC1" });
  assert.equal(first.approved, true);
  await settle();
  assert.equal(f.mem.rows.get(first.session.sessionId)?.status, "waiting_capacity", "no pod, no startedAt -- but it may still spend $2");
  const second = await f.services.factoryStartSession({ channelId: "UC1" });
  assert.equal(second.approved, false);
  assert.match(second.heldBy ?? "", /factory's day would reach \$4/);
});

test("review: a pod created behind a lost answer (timeout) is found before the next candidate is tried -- never a second pod", async () => {
  const runpod = fakeRunpod({ createThenLoseAnswer: (input) => input.gpu?.id === FOUR, listLagCalls: 1 });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR, gpuFallbackIds: [FIVE] } });
  const requested = await f.services.requestSession(operatorRequest);
  const running = await f.services.approveAndStartSession({ sessionId: requested.sessionId });
  assert.equal(running.status, "running");
  assert.equal(running.podId, "pod1", "the first, lost-answer pod is adopted");
  assert.equal(running.gpuTypeId, FOUR, "recorded as the GPU that pod really has");
  assert.deepEqual(runpod.calls.filter((c) => c.startsWith("createPod:")), [`createPod:${FOUR}`], "no createPod for the fallback");
});

test("review: switching factory sessions off ends a waiting factory session at no cost; a datacenter change ends any waiting session", async () => {
  const settingsRef = { ...FACTORY_ON };
  const f = fixture({ runpod: fakeRunpod({ capacity: () => true }), settings: settingsRef });
  const started = await f.services.factoryStartSession({ channelId: "UC1" });
  await settle();
  f.settings.factorySessionsEnabled = false;
  f.advance(31_000);
  const tick = await tick1(f.services);
  assert.equal(tick.action, "stopped");
  const row = f.mem.rows.get(started.session.sessionId)!;
  assert.equal(row.status, "failed");
  assert.match(row.error ?? "", /switched off/);
  assert.equal(row.usdCharged, 0);
});

test("review: the session's USD cap stops a pod that is still starting (a dear GPU must not overshoot before 'running')", async () => {
  const runpod = fakeRunpod();
  const f = fixture({ runpod, settings: { idleMinutes: 1000 } });
  const requested = await f.services.requestSession({ ...operatorRequest, maxUsd: 0.005 });
  // A pod that has been booting for 50 s at $0.69/h (~$0.0096 so far), still `starting` (inside this fixture's start window).
  runpod.pods.set("podX", { status: "RUNNING", costPerHr: 0.69 });
  const row = f.mem.rows.get(requested.sessionId)!;
  f.mem.rows.set(requested.sessionId, { ...row, status: "starting", podId: "podX", costPerHr: 0.69, approvedAt: new Date(f.getNow().getTime() - 50_000), startedAt: new Date(f.getNow().getTime() - 50_000) });
  const tick = await tick1(f.services);
  assert.match(tick.reason ?? "", /max USD reached \(\$0.005\) while starting/);
  assert.equal(runpod.pods.has("podX"), false, "terminated");
});

test("owner 2026-10-06 (msg 1683): factory sessions are switched ON by default", async () => {
  const { DEFAULT_MEDIA_SETTINGS: defaults } = await import("./contracts");
  assert.equal(defaults.factorySessionsEnabled, true);
});

// Owner, Telegram 2026-10-06 (msgs 1807/1810, variant 1): "Stop the pod by itself one minute after the session's last
// job finished" moves from the Sessions request form to a saved setting in Production → Setup, on by default.
// Changed requirement (DEV-MSG-0001 / FO-MSG-0007, owner 2026-10-07 msg 1939): the setting is the default of EVERY request
// without the flag -- agents' and the factory's too (before: owner only); an explicit true/false always wins.
test("owner release-when-done setting: every request without the flag follows it (default on), an explicit flag wins", async () => {
  const byDefault = fixture({});
  assert.equal((await byDefault.services.requestSession({ ...operatorRequest })).releaseWhenDone, true, "default: on");
  const off = fixture({ settings: { ownerReleaseWhenDone: false } });
  assert.equal((await off.services.requestSession({ ...operatorRequest })).releaseWhenDone, false, "setting off");
  assert.equal((await off.services.requestSession({ ...operatorRequest, releaseWhenDone: true })).releaseWhenDone, true, "explicit flag wins");
  const on = fixture({ settings: { ownerReleaseWhenDone: true } });
  assert.equal((await on.services.requestSession({ ...operatorRequest, requestedBy: "agent" })).releaseWhenDone, true, "agent without the flag");
  assert.equal((await on.services.requestSession({ ...operatorRequest, requestedBy: "factory" })).releaseWhenDone, true, "factory without the flag");
  assert.equal((await on.services.requestSession({ ...operatorRequest, requestedBy: "agent", releaseWhenDone: false })).releaseWhenDone, false, "an agent's explicit false wins");
  assert.equal((await off.services.requestSession({ ...operatorRequest, requestedBy: "factory" })).releaseWhenDone, false, "setting off: factory without the flag");
  const factory = fixture({ settings: { ...FACTORY_ON, ownerReleaseWhenDone: true } });
  assert.equal((await factory.services.factoryStartSession({ channelId: "UC1" })).session.releaseWhenDone, true, "a factory start without the flag");
  assert.equal((await factory.services.factoryStartSession({ channelId: "UC1", releaseWhenDone: false })).session.releaseWhenDone, false, "a factory probe start keeps its pod");
});

// -- FO-REQ-0005 item 4: the owner's factory settings, readable by the factory without a session ---------------------------
// Expected values are the settings given to the fixture and the factory's own reservation rule (an open factory session
// counts with its full USD cap -- the same number a start is checked against, AC-FG-02).

test("FO-REQ-0005: getFactorySettings shows the switch, the limits, the GPU choices and the factory's spent-or-reserved day/month; no secret", async () => {
  const f = fixture({
    runpod: fakeRunpod({ capacity: () => true }),
    settings: { ...FACTORY_ON, gpuTypeId: FOUR, gpuFallbackIds: [FIVE], gpuMinVramGb: 24, gpuMaxPricePerHr: 1.2, capacityRetrySeconds: 30, capacityWaitMinutes: 20, maxUsdPerDay: 10, maxConcurrentSessions: 3, idleMinutes: 10 },
  });
  const before = await f.services.getFactorySettings();
  assert.equal(before.factorySessionsEnabled, true);
  assert.deepEqual(before.limits, { maxUsdPerSession: 2, maxMinutesPerSession: 60, maxUsdPerDay: 5, maxUsdPerMonth: 50 });
  assert.deepEqual(before.spentOrReservedUsd, { today: 0, thisMonth: 0 });
  assert.deepEqual(before.gpu.fallbackIds, [FIVE]);
  assert.equal(before.gpu.gpuTypeId, FOUR);
  assert.equal(before.gpu.minVramGb, 24);
  assert.equal(before.gpu.maxPricePerHr, 1.2);
  assert.equal(before.gpu.minCudaVersion, "12.8", "BL-155: the owner's minimum CUDA (default 12.8) is part of the factory's settings read");
  // FO-REQ-0031 adds the stuck-container limit and retries (defaults 3 min, 1) to the same block.
  assert.deepEqual(before.capacity, { retrySeconds: 30, waitMinutes: 20, containerStartMinutes: 3, containerStuckRetries: 1 });
  assert.deepEqual({ maxUsdPerDay: before.device.maxUsdPerDay, maxConcurrentSessions: before.device.maxConcurrentSessions, idleMinutes: before.device.idleMinutes }, { maxUsdPerDay: 10, maxConcurrentSessions: 3, idleMinutes: 10 });

  // One factory start waiting for capacity reserves its $2 cap; an owner request is not the factory's spend.
  const started = await f.services.factoryStartSession({ channelId: "UC1" });
  assert.equal(started.approved, true);
  await settle();
  await f.services.requestSession(operatorRequest);
  const after = await f.services.getFactorySettings();
  assert.deepEqual(after.spentOrReservedUsd, { today: 2, thisMonth: 2 });
  assert.doesNotMatch(JSON.stringify(after), /apiKey|secret|token|password/i);
});

// -- BL-155 (docs/roadmap/plans/CUDA_HOSTS_PLAN.md, AC-CU-01/02/03; FO-REQ-0007) ----------------------------------------
// Expected from the plan, written before the code: every pod creation asks RunPod for hosts whose driver supports CUDA ≥ the
// minimum (12.8 by default -> 12.8, 12.9, 13.0); after RUNNING the host's CUDA is read and ComfyUI must report a cuda device
// with VRAM; a mismatch terminates the pod, logs `error` with the reason and places again (at most 2 extra placements), then
// the session fails with media_gpu_host_incompatible. An unknown host version does not block. With release-when-done, a
// session whose every job failed says so in its stopReason.

// BL-208 fix I (GPU_START_FIXES_PLAN.md AC-SF-12) changed AC-CU-01's means, not its intent: RunPod matches allowedCudaVersions
// EXACTLY (v2 openapi, POST /pods), so the list 12.8/12.9/13.0 excluded hosts reporting 13.1/13.2; the minimum is now sent as
// RunPod's numeric gpu.minCudaVersion, and never together with allowedCudaVersions (RunPod answers 400 to both).
test("AC-CU-01 / AC-SF-12: every createPod carries gpu.minCudaVersion = the minimum (12.8) and no allowedCudaVersions", async () => {
  const f = fixture({ settings: { gpuTypeId: FOUR, gpuFallbackIds: [FIVE] }, runpod: fakeRunpod({ capacity: (input) => input.gpu?.id === FOUR }) });
  const running = await startRunning(f);
  assert.equal(running.status, "running");
  assert.deepEqual(
    f.runpod.createInputs.map((i) => [i.gpu?.id, i.gpu?.minCudaVersion, "allowedCudaVersions" in (i.gpu ?? {})]),
    [
      [FOUR, "12.8", false],
      [FIVE, "12.8", false],
    ]
  );
});

test("AC-CU-01: with no minimum (null) createPod sends no CUDA filter -- today's behaviour", async () => {
  const f = fixture({ settings: { minCudaVersion: null } });
  await startRunning(f);
  assert.equal(f.runpod.createInputs.length, 1);
  assert.equal("allowedCudaVersions" in (f.runpod.createInputs[0].gpu ?? {}), false);
  assert.equal("minCudaVersion" in (f.runpod.createInputs[0].gpu ?? {}), false, "BL-208 AC-SF-12: no minimum sends neither filter");
  // BL-159 (FO-REQ-0011 §2.3, AC-SC-02) changed this requirement: the host's CUDA is now read with or without a minimum so the
  // session can show it (BL-155 read it only when a minimum was set) -- it still never filters or blocks without one.
  assert.equal(f.runpod.calls.some((c) => c.startsWith("hostCuda:")), true, "the host is read to be shown");
});

test("AC-CU-01: no host with a matching driver is answered like no capacity -- the fallback list, then waiting_capacity (no pod)", async () => {
  const f = fixture({ settings: { gpuTypeId: FOUR, gpuFallbackIds: [FIVE] }, runpod: fakeRunpod({ capacity: (input) => Boolean((input as { gpu?: { minCudaVersion?: string } }).gpu?.minCudaVersion) }) }); // BL-208 AC-SF-12: the filter is minCudaVersion
  const waiting = await startRunning(f);
  assert.equal(waiting.status, "waiting_capacity");
  assert.equal(waiting.podId, null);
  assert.deepEqual(f.capacityLog.map((a) => [a.gpuTypeId, a.result]), [[FOUR, "no_capacity"], [FIVE, "no_capacity"]]);
});

test("AC-CU-02: a host whose CUDA is below the minimum -> pod terminated, capacity log `error` with the reason, a new placement runs", async () => {
  const runpod = fakeRunpod({ hostCuda: (podId) => (podId === "pod1" ? "12.4" : "12.8") });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR } });
  const running = await startRunning(f);
  assert.equal(running.status, "running");
  assert.equal(running.podId, "pod2");
  assert.equal(runpod.pods.has("pod1"), false, "the old-driver pod is gone");
  assert.deepEqual(
    f.capacityLog.map((a) => [a.gpuTypeId, a.result, a.detail]),
    [
      [FOUR, "placed", null],
      [FOUR, "error", "CUDA driver too old: host 12.4 < 12.8"],
      [FOUR, "placed", null],
    ]
  );
  // pod1 is confirmed gone BEFORE pod2 is created (never two pods of one session at once).
  const creates = runpod.calls.map((c, i) => [c, i] as const).filter(([c]) => c.startsWith("createPod:"));
  assert.ok(runpod.calls.indexOf("terminate:pod1") < creates[1][1]);
  // The session is billed from the first pod's creation (nothing of pod1's time is dropped).
  assert.equal(running.startedAt, "2026-10-05T10:00:00.000Z");
  assert.equal(running.error, null);
});

test("AC-CU-02: ComfyUI reporting no cuda device -> 'no CUDA device', terminated, placed again", async () => {
  const comfy = fakeComfy({ stats: (baseUrl) => (baseUrl.includes("pod1-") ? { system: {}, devices: [{ name: "cpu", type: "cpu", index: null, vram_total: 0 }] } : CUDA_STATS) });
  const runpod = fakeRunpod();
  const f = fixture({ runpod, comfy, settings: { gpuTypeId: FOUR } });
  const running = await startRunning(f);
  assert.equal(running.status, "running");
  assert.equal(running.podId, "pod2");
  assert.equal(runpod.pods.has("pod1"), false);
  assert.deepEqual(f.capacityLog.map((a) => [a.result, a.detail]), [["placed", null], ["error", "no CUDA device"], ["placed", null]]);
});

test("AC-CU-02: three incompatible hosts (the first + 2 extra placements) -> failed with media_gpu_host_incompatible, every pod gone", async () => {
  const runpod = fakeRunpod({ hostCuda: () => "12.4", runningAfterPolls: 3 });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR } });
  const requested = await f.services.requestSession(operatorRequest);
  await assert.rejects(f.services.approveAndStartSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_gpu_host_incompatible");
  const row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "failed");
  assert.match(row.error ?? "", /^media_gpu_host_incompatible: .*CUDA driver too old: host 12\.4 < 12\.8/);
  assert.equal(runpod.pods.size, 0, "no pod left behind");
  assert.equal(runpod.createInputs.length, 3, "1 + at most 2 extra placements");
  assert.deepEqual(f.capacityLog.map((a) => a.result), ["placed", "error", "placed", "error", "placed", "error"]);
  // Billed from pod1's creation (10:00:00) to the last confirmed termination: pod1 reached RUNNING after two 5 s polls, the
  // later pods at once (the fake's poll counter is shared), so 10 s in all.
  assert.equal(row.startedAt?.toISOString(), "2026-10-05T10:00:00.000Z");
  assert.equal(row.secondsUsed, 10);
});

test("AC-CU-02: an unknown host CUDA version (the pod answer does not say) does not block the start", async () => {
  const runpod = fakeRunpod({ hostCuda: () => null });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR } });
  const running = await startRunning(f);
  assert.equal(running.status, "running");
  assert.equal(running.podId, "pod1");
  assert.equal(runpod.createInputs.length, 1);
  assert.deepEqual(f.capacityLog.map((a) => a.result), ["placed"]);
});

test("AC-CU-02: when the incompatible pod's termination cannot be confirmed, no second pod is created -- the session stays stopping for the watcher", async () => {
  const runpod = fakeRunpod({ hostCuda: () => "12.4", terminateSticks: true });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR } });
  const requested = await f.services.requestSession(operatorRequest);
  await assert.rejects(f.services.approveAndStartSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_gpu_host_incompatible");
  const row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "stopping");
  assert.equal(row.podId, "pod1");
  assert.equal(row.stoppingOutcome, "failed");
  assert.equal(runpod.createInputs.length, 1, "never a second pod next to one that may still bill");
});

test("AC-CU-03: release-when-done of a session whose every job failed says 'all jobs failed'; a mixed one keeps today's text", async () => {
  for (const [failed, expected] of [
    [3, "all jobs failed (release when done)"],
    [2, "released after last job (1 min after the last job finished)"],
  ] as const) {
    const summary = { total: 3, open: 0, failed, lastFinishedAt: new Date("2026-10-05T09:00:00Z") };
    const f = fixture({ settings: { idleMinutes: 1000 }, jobSummary: async () => summary });
    const p = await f.services.requestSession({ ...operatorRequest, maxMinutes: 600, releaseWhenDone: true });
    await (await f.services.approveSession({ sessionId: p.sessionId })).started;
    f.advance(61_000);
    const tick = await tick1(f.services);
    assert.equal(tick.action, "stopped");
    assert.equal(tick.reason, expected);
    assert.equal(f.mem.rows.get(p.sessionId)?.stopReason, expected);
  }
});

// -- BL-155 independent review round 1 -------------------------------------------------------------------------------------
// Expected: one billing window per start spans every placement, so it is priced at the DEAREST pod it held (never the last,
// cheaper one); a crash-reconcile keeps the window's earlier start and price; a start is bounded by maxMinutes like a running
// session; a rejected RunPod key during the host read ends the start (the pod terminated) instead of being taken as "unknown".

test("BL-155 review: after a re-placement on a cheaper GPU the session keeps the dearer price -- running and failed alike", async () => {
  const price = (id: string) => (id === FOUR ? 2.0 : 0.5);
  // FOUR ($2.0/h) lands on an old host and has no capacity afterwards; FIVE ($0.5/h) is placed instead.
  let fourPlaced = 0;
  const capacity = (input: { gpu?: { id: string } }) => input.gpu?.id === FOUR && fourPlaced++ > 0;
  const ok = fixture({ runpod: fakeRunpod({ podPrice: price, capacity, hostCuda: (podId) => (podId === "pod1" ? "12.4" : "12.8") }), settings: { gpuTypeId: FOUR, gpuFallbackIds: [FIVE] } });
  const running = await startRunning(ok);
  assert.equal(running.status, "running");
  assert.equal(running.gpuTypeId, FIVE);
  assert.equal(running.costPerHr, 2.0);

  fourPlaced = 0;
  const bad = fixture({ runpod: fakeRunpod({ podPrice: price, capacity, hostCuda: () => "12.4" }), settings: { gpuTypeId: FOUR, gpuFallbackIds: [FIVE] } });
  const requested = await bad.services.requestSession(operatorRequest);
  await assert.rejects(bad.services.approveAndStartSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_gpu_host_incompatible");
  const row = bad.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "failed");
  assert.equal(row.costPerHr, 2.0, "the last pod was $0.5/h, but the window also held the $2.0/h pod");

  fourPlaced = 0;
  const sticky = fixture({ runpod: fakeRunpod({ podPrice: price, capacity, hostCuda: (podId) => (podId === "pod1" ? "12.4" : "12.0") }), settings: { gpuTypeId: FOUR, gpuFallbackIds: [FIVE] } });
  // The second (cheaper) pod's terminate cannot be confirmed: the `stopping` row still carries the dearer price.
  const stickyReq = await sticky.services.requestSession(operatorRequest);
  const terminate = sticky.runpod.client.terminatePod.bind(sticky.runpod.client);
  (sticky.runpod.client as { terminatePod: (id: string) => Promise<unknown> }).terminatePod = async (id: string) => (id === "pod1" ? terminate(id) : { terminated: true, alreadyGone: false });
  await assert.rejects(sticky.services.approveAndStartSession({ sessionId: stickyReq.sessionId }));
  const stopping = sticky.mem.rows.get(stickyReq.sessionId)!;
  assert.equal(stopping.status, "stopping");
  assert.equal(stopping.podId, "pod2");
  assert.equal(stopping.costPerHr, 2.0);
});

test("BL-155 review: a crash-reconciled approved row (mid re-placement) keeps its earlier start and dearer price when the orphan pod is found", async () => {
  const f = fixture();
  const requested = await f.services.requestSession(operatorRequest);
  const name = `ytm-media-${requested.sessionId.slice(0, 8)}`;
  const pod = await f.runpod.client.createPod({ name, env: {} } as never);
  const firstPodAt = new Date("2026-10-05T09:50:00Z");
  // The row as a re-placement leaves it: back to `approved`, the window open since the first pod at $2.0/h; the new pod
  // ($0.69/h) was created at 10:00 just before the process died.
  f.mem.rows.set(requested.sessionId, { ...f.mem.rows.get(requested.sessionId)!, status: "approved", approvedAt: f.getNow(), startedAt: firstPodAt, costPerHr: 2.0, podId: null });
  (f.runpod.client as { listPods: () => Promise<unknown[]> }).listPods = async () => [{ ...pod, name, status: "RUNNING", createdAt: "2026-10-05T10:00:00Z" }];
  await f.services.bootSweep();
  const row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "interrupted", "AC-P14-08: what a dead process left is interrupted at boot");
  assert.equal(row.podId, "pod1");
  assert.equal(row.startedAt?.toISOString(), "2026-10-05T09:50:00.000Z", "min(window start, orphan creation)");
  assert.equal(row.costPerHr, 2.0, "max(window price, orphan price)");
  // 10 min at $2.0/h, billed to the boot sweep (10:00): 600 s.
  assert.equal(row.secondsUsed, 600);
  assert.equal(row.usdCharged, 0.33);
});

test("BL-155 review: the watcher stops a session still starting once maxMinutes have passed since its first pod", async () => {
  const f = fixture({ settings: { idleMinutes: 1000, maxUsdPerDay: 1000 } });
  const requested = await f.services.requestSession({ ...operatorRequest, maxMinutes: 60 });
  const pod = await f.runpod.client.createPod({ name: "x", env: {} } as never);
  // A start on its third placement: the window opened 61 min ago, the current placement 1 min ago (not abandoned).
  f.mem.rows.set(requested.sessionId, { ...f.mem.rows.get(requested.sessionId)!, status: "starting", podId: pod.id, startedAt: new Date(f.getNow().getTime() - 61 * 60_000), approvedAt: new Date(f.getNow().getTime() - 60_000), costPerHr: 0.01 });
  const tick = await tick1(f.services);
  assert.equal(tick.action, "stopped");
  assert.equal(tick.reason, "max minutes reached (60) while starting");
  assert.equal(f.runpod.pods.has(pod.id), false);

  // Under the limit: nothing happens.
  const g = fixture({ settings: { idleMinutes: 1000, maxUsdPerDay: 1000 } });
  const r2 = await g.services.requestSession({ ...operatorRequest, maxMinutes: 60 });
  const p2 = await g.runpod.client.createPod({ name: "y", env: {} } as never);
  g.mem.rows.set(r2.sessionId, { ...g.mem.rows.get(r2.sessionId)!, status: "starting", podId: p2.id, startedAt: new Date(g.getNow().getTime() - 59 * 60_000), approvedAt: new Date(g.getNow().getTime() - 60_000), costPerHr: 0.01 });
  assert.equal((await tick1(g.services)).action, "none");
});

test("BL-155 review: each re-placement's `starting` row restarts approvedAt at that placement (the abandoned-start clock)", async () => {
  const runpod = fakeRunpod({ hostCuda: (podId) => (podId === "pod1" ? "12.4" : "12.8"), runningAfterPolls: 3 });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR } });
  const running = await startRunning(f);
  assert.equal(running.podId, "pod2");
  // pod1 reached RUNNING after two 5 s polls (10:00:10) and was replaced then; pod2 was placed at 10:00:10.
  assert.equal(running.startedAt, "2026-10-05T10:00:00.000Z");
  assert.equal(running.approvedAt, "2026-10-05T10:00:10.000Z");
});

// -- BL-155 independent review round 2 -------------------------------------------------------------------------------------
// Expected: a row left `approved` by a re-placement (window open since the first pod, no live pod recorded) that is reconciled
// with no orphan found bills to the last confirmed DELETE of its earlier pod (else its last sighting) -- never to the moment
// of the reconcile, which may be hours later (the machine was off, RunPod was down).
test("BL-155 review 2: a re-placement row reconciled with no pod found is billed to the last terminate (or sighting), not to now", async () => {
  for (const [terminateSentAt, expectedStop, expectedSeconds] of [
    [new Date("2026-10-05T09:10:30Z"), "2026-10-05T09:10:30.000Z", 630],
    [null, "2026-10-05T09:10:00.000Z", 600],
  ] as const) {
    const f = fixture();
    const requested = await f.services.requestSession(operatorRequest);
    f.mem.rows.set(requested.sessionId, {
      ...f.mem.rows.get(requested.sessionId)!,
      status: "approved",
      approvedAt: new Date("2026-10-05T09:10:30Z"),
      startedAt: new Date("2026-10-05T09:00:00Z"),
      lastSeenAliveAt: new Date("2026-10-05T09:10:00Z"),
      terminateSentAt,
      costPerHr: 2.0,
      podId: null,
    });
    f.advance(5 * 60 * 60_000); // the machine was off for five hours
    await f.services.bootSweep();
    const row = f.mem.rows.get(requested.sessionId)!;
    assert.equal(row.status, "interrupted");
    assert.equal(row.stoppedAt?.toISOString(), expectedStop);
    assert.equal(row.secondsUsed, expectedSeconds);
  }
});

test("BL-155 review 2: the re-placement's next pod starts with no stale terminateSentAt from the pod it replaced", async () => {
  const runpod = fakeRunpod({ hostCuda: (podId) => (podId === "pod1" ? "12.4" : "12.8") });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR } });
  const running = await startRunning(f);
  assert.equal(running.podId, "pod2");
  assert.equal(f.mem.rows.get(running.sessionId)?.terminateSentAt, null);
});

// -- BL-155 independent review round 3 -------------------------------------------------------------------------------------
// Expected: a row that carries the REPLACED pod's DELETE time (kept through a re-placement for the crash case) must never bill a
// NEW pod's window to that old time. Wherever a new pod's facts are put on the row, the old DELETE time goes with them, and the
// new pod counts as seen alive when it was found / created -- so a later "already gone" closes the window no earlier than that.

async function replacementRowWithOrphan(terminateFirst: "throws" | "gone") {
  const f = fixture();
  const requested = await f.services.requestSession(operatorRequest);
  const name = `ytm-media-${requested.sessionId.slice(0, 8)}`;
  const pod = await f.runpod.client.createPod({ name, env: {} } as never);
  // Left by a re-placement + crash: window open since 09:00, pod1 DELETEd at 09:10:30 (T1); P2 created at 09:20, found at boot (10:00).
  f.mem.rows.set(requested.sessionId, {
    ...f.mem.rows.get(requested.sessionId)!,
    status: "approved",
    approvedAt: new Date("2026-10-05T09:10:30Z"),
    startedAt: new Date("2026-10-05T09:00:00Z"),
    lastSeenAliveAt: new Date("2026-10-05T09:10:00Z"),
    terminateSentAt: new Date("2026-10-05T09:10:30Z"),
    costPerHr: 0.69,
    podId: null,
  });
  (f.runpod.client as { listPods: () => Promise<unknown[]> }).listPods = async () => [{ ...pod, name, status: "RUNNING", createdAt: "2026-10-05T09:20:00Z" }];
  const terminate = f.runpod.client.terminatePod.bind(f.runpod.client);
  let calls = 0;
  (f.runpod.client as { terminatePod: (id: string) => Promise<unknown> }).terminatePod = async (id: string) => {
    calls++;
    if (calls === 1 && terminateFirst === "throws") throw new Error("RunPod API request failed: timeout");
    if (terminateFirst === "gone") {
      f.runpod.pods.delete(id); // RunPod already lost it: a 404
      return { terminated: true, alreadyGone: true };
    }
    return terminate(id);
  };
  return { f, sessionId: requested.sessionId, podId: pod.id };
}

test("BL-155 review 3: an orphan of a re-placement row whose first terminate fails, then is found gone, is billed past its creation -- never to the replaced pod's DELETE", async () => {
  const { f, sessionId, podId } = await replacementRowWithOrphan("throws");
  await f.services.bootSweep();
  let row = f.mem.rows.get(sessionId)!;
  assert.equal(row.status, "stopping");
  assert.equal(row.podId, podId);
  assert.equal(row.terminateSentAt, null, "the replaced pod's DELETE time does not describe this pod");
  // Later the pod is gone on its own (404): the window closes at its last sighting -- the boot listing at 10:00.
  f.runpod.pods.delete(podId);
  f.advance(30 * 60_000);
  await tick1(f.services);
  row = f.mem.rows.get(sessionId)!;
  assert.equal(row.status, "interrupted");
  assert.equal(row.stoppedAt?.toISOString(), "2026-10-05T10:00:00.000Z");
  assert.ok(row.stoppedAt! >= new Date("2026-10-05T09:20:00Z"));
});

test("BL-155 review 3: the same orphan found already gone in a single pass (404) is billed to its sighting at boot, not to the old DELETE", async () => {
  const { f, sessionId } = await replacementRowWithOrphan("gone");
  await f.services.bootSweep();
  const row = f.mem.rows.get(sessionId)!;
  assert.equal(row.status, "interrupted");
  assert.equal(row.stoppedAt?.toISOString(), "2026-10-05T10:00:00.000Z");
  assert.equal(row.secondsUsed, 3600);
});

test("BL-155 review 3: a re-placement pod aborted before its `starting` write, terminate unconfirmed, is never billed to the replaced pod's DELETE", async () => {
  // pod1 (old host) is DELETEd at 10:00:10 (T1); its gone-confirmation takes a minute, so pod2 is placed at 10:01:10.
  const runpod = fakeRunpod({ hostCuda: () => "12.4", runningAfterPolls: 3 });
  const f = fixture({
    runpod,
    settings: { gpuTypeId: FOUR },
    proxyUrl: (podId, port) => {
      if (podId === "pod2") throw new Error("database is locked");
      return `https://${podId}-${port}.example.test`;
    },
  });
  const getPod = runpod.client.getPod.bind(runpod.client);
  let slowConfirm = true;
  (runpod.client as { getPod: (id: string) => Promise<unknown> }).getPod = async (id: string) => {
    if (id === "pod1" && !runpod.pods.has("pod1") && slowConfirm) {
      slowConfirm = false;
      f.advance(60_000);
    }
    return getPod(id);
  };
  const terminate = runpod.client.terminatePod.bind(runpod.client);
  (runpod.client as { terminatePod: (id: string) => Promise<unknown> }).terminatePod = async (id: string) => {
    if (id === "pod2") throw new Error("RunPod API request failed: timeout");
    return terminate(id);
  };
  const requested = await f.services.requestSession(operatorRequest);
  await assert.rejects(f.services.approveAndStartSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_session_start_failed");
  let row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "stopping");
  assert.equal(row.podId, "pod2");
  assert.equal(row.terminateSentAt, null);
  // The retry finds pod2 already gone: closed at its creation (its only sighting), not at pod1's DELETE (10:00:10).
  runpod.pods.delete("pod2");
  (runpod.client as { terminatePod: (id: string) => Promise<unknown> }).terminatePod = terminate;
  f.advance(10 * 60_000);
  await tick1(f.services);
  row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "failed");
  assert.equal(row.stoppedAt?.toISOString(), "2026-10-05T10:01:10.000Z");
});

// -- BL-155 independent review round 4 -------------------------------------------------------------------------------------
// Expected (AC-CU-02): an unknown host version does not block -- but "unknown" is decided only once the container is up; until
// then a failed or empty read is asked again on the next poll. A re-placement that cannot create a new pod ends the session
// (never a wait), billed from the first pod's creation to the confirmed terminate of the last one.

test("BL-155 review 4: a pod answer without the host CUDA while the image downloads is asked again; a later 12.4 still terminates and re-places", async () => {
  let pod1Reads = 0;
  const runpod = fakeRunpod({
    uptimeAfterRunningPolls: 2,
    hostCuda: (podId) => {
      if (podId !== "pod1") return "12.8";
      pod1Reads++;
      return pod1Reads <= 2 ? null : "12.4";
    },
  });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR } });
  const running = await startRunning(f);
  assert.equal(running.status, "running");
  assert.equal(running.podId, "pod2");
  assert.equal(pod1Reads, 3);
  assert.deepEqual(f.capacityLog.map((a) => [a.result, a.detail]), [["placed", null], ["error", "CUDA driver too old: host 12.4 < 12.8"], ["placed", null]]);
});

test("BL-155 review 4: a host version still unknown once the container is up is unknown -- the start continues", async () => {
  const runpod = fakeRunpod({ uptimeAfterRunningPolls: 2, hostCuda: () => null });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR } });
  const running = await startRunning(f);
  assert.equal(running.status, "running");
  assert.equal(running.podId, "pod1");
  // The host's CUDA now comes with every pod answer (no separate read to count, owner msgs 3226-3229): it stays unknown.
  assert.equal(running.hostCudaVersion, null);
});

async function replacementThatCannotCreate(second: "no_capacity" | "fatal") {
  const runpod = fakeRunpod({ hostCuda: () => "12.4", runningAfterPolls: 3 });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR, gpuFallbackIds: [FIVE] } });
  const create = runpod.client.createPod.bind(runpod.client);
  let creates = 0;
  (runpod.client as { createPod: (input: unknown) => Promise<unknown> }).createPod = async (input: unknown) => {
    if (++creates === 1) return create(input as never);
    f.advance(60_000); // each refused create takes a minute: "now" moves past the confirmed terminate
    throw second === "no_capacity"
      ? new DomainError({ code: "runpod_api_unavailable", message: "RunPod API returned HTTP 400: There are no longer any instances available with the requested specifications. Please refresh and try again.", details: { status: 400 } })
      : new DomainError({ code: "runpod_api_unavailable", message: "RunPod API returned HTTP 402: insufficient balance", details: { status: 402 } });
  };
  const requested = await f.services.requestSession(operatorRequest);
  return { f, runpod, requested };
}

test("BL-155 review 4: after an incompatible host, no capacity for every candidate ends the session failed (media_gpu_host_incompatible), never waiting; billed to the confirmed terminate", async () => {
  const { f, runpod, requested } = await replacementThatCannotCreate("no_capacity");
  await assert.rejects(f.services.approveAndStartSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_gpu_host_incompatible");
  const row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "failed");
  assert.match(row.error ?? "", /^media_gpu_host_incompatible: CUDA driver too old: host 12\.4 < 12\.8; no other host could be placed/);
  // pod1 created 10:00:00, RUNNING after two 5 s polls, terminate confirmed 10:00:10; the two refused creates took 2 min.
  assert.equal(row.startedAt?.toISOString(), "2026-10-05T10:00:00.000Z");
  assert.equal(row.stoppedAt?.toISOString(), "2026-10-05T10:00:10.000Z");
  assert.equal(row.secondsUsed, 10);
  assert.equal(runpod.pods.size, 0);
  assert.deepEqual(f.capacityLog.map((a) => [a.gpuTypeId, a.result]), [[FOUR, "placed"], [FOUR, "error"], [FOUR, "no_capacity"], [FIVE, "no_capacity"]]);
});

test("BL-155 review 4: after an incompatible host, a fatal createPod answer ends the session failed (media_session_start_failed), billed to the confirmed terminate", async () => {
  const { f, requested } = await replacementThatCannotCreate("fatal");
  await assert.rejects(f.services.approveAndStartSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_session_start_failed");
  const row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "failed");
  assert.match(row.error ?? "", /^pod creation failed: .*402/);
  assert.equal(row.stoppedAt?.toISOString(), "2026-10-05T10:00:10.000Z");
  assert.equal(row.secondsUsed, 10);
});

// Owner, Telegram 2026-10-08 (msg 2093): RunPod's own pod answer carries the host's CUDA (`cudaVersion`, seen live: "13.0").
// RunPod retires the legacy GraphQL API in early 2027 (owner msg 3226-3229): the pod answer is now the only source.
test("BL-155: the host CUDA from the pod answer decides; the client has no GraphQL CUDA read", async () => {
  const fromPod = fakeRunpod({ hostCuda: (podId) => (podId === "pod1" ? "12.4" : "13.0") });
  const f = fixture({ runpod: fromPod, settings: { gpuTypeId: FOUR } });
  const running = await startRunning(f);
  assert.equal(running.status, "running");
  assert.equal(running.podId, "pod2");
  assert.deepEqual(f.capacityLog.map((a) => [a.result, a.detail]), [["placed", null], ["error", "CUDA driver too old: host 12.4 < 12.8"], ["placed", null]]);
  assert.equal("getPodHostCudaVersion" in fromPod.client, false);
});

// -- BL-159 (docs/roadmap/plans/PER_SESSION_CUDA_PLAN.md, AC-SC-01/02/03; FO-REQ-0011) ----------------------------------
// Expected from the plan and the owner's decision (msgs 2188-2189: the operator may only RAISE the minimum, the owner's setting
// is the floor), written before the tests: the minimum a placement uses is the higher of the owner's and the session's own
// (owner 12.8: session 13.0 -> 13.0, session 12.4 -> 12.8, none -> 12.8; owner none: session 13.0 -> 13.0). The call's value
// wins over the template's. The host's CUDA is read with or without a minimum and shown on the session and on the capacity
// log's `placed` entry; a re-placement clears it until the new host is known.

// BL-208 fix I (AC-SF-12): the minimum a placement used is now sent as gpu.minCudaVersion (one value), no longer as the exact list
// allowedCudaVersions (the expected lists below became their lowest value: [12.8, 12.9, 13.0] -> 12.8, [13.0] -> 13.0).
const allowedOf = (f: ReturnType<typeof fixture>) => f.runpod.createInputs.map((i) => i.gpu?.minCudaVersion ?? null);

// The fake's hosts answer 12.9 by default; a 13.0 minimum needs a 13.0 host to reach running.
const cuda13 = () => fakeRunpod({ hostCuda: () => "13.0" });

test("AC-SC-01: a factory start with minCudaVersion 13.0 places only on CUDA 13.0 hosts and shows the minimum it used", async () => {
  const f = fixture({ runpod: cuda13(), settings: FACTORY_ON });
  const result = await f.services.factoryStartSession({ channelId: "UC1", minCudaVersion: "13.0" });
  assert.equal(result.approved, true);
  await settle();
  assert.deepEqual(allowedOf(f), ["13.0"]);
  const session = await f.services.getFactorySession({ sessionId: result.session.sessionId });
  assert.equal(session.minCudaVersion, "13.0");
  assert.equal(session.usedMinCudaVersion, "13.0");
});

test("AC-SC-01: a session's minimum below the owner's is clamped to the owner's (12.4 -> 12.8), never refused", async () => {
  const f = fixture({ settings: FACTORY_ON });
  const result = await f.services.factoryStartSession({ channelId: "UC1", minCudaVersion: "12.4" });
  assert.equal(result.approved, true);
  await settle();
  assert.deepEqual(allowedOf(f), ["12.8"]);
  const session = await f.services.getFactorySession({ sessionId: result.session.sessionId });
  assert.equal(session.status, "running");
  assert.equal(session.minCudaVersion, "12.4", "what was asked stays visible");
  assert.equal(session.usedMinCudaVersion, "12.8", "what was used is the owner's floor");
});

test("AC-SC-01: without a session value the owner's setting applies as before (12.8); with no owner setting the session's alone (13.0)", async () => {
  const plain = fixture({ settings: FACTORY_ON });
  const a = await plain.services.factoryStartSession({ channelId: "UC1" });
  await settle();
  assert.deepEqual(allowedOf(plain), ["12.8"]);
  const sa = await plain.services.getFactorySession({ sessionId: a.session.sessionId });
  assert.equal(sa.minCudaVersion, null);
  assert.equal(sa.usedMinCudaVersion, "12.8");

  const noOwner = fixture({ runpod: cuda13(), settings: { ...FACTORY_ON, minCudaVersion: null } });
  const b = await noOwner.services.factoryStartSession({ channelId: "UC1", minCudaVersion: "13.0" });
  await settle();
  assert.deepEqual(allowedOf(noOwner), ["13.0"]);
  assert.equal((await noOwner.services.getFactorySession({ sessionId: b.session.sessionId })).usedMinCudaVersion, "13.0");
});

test("AC-SC-01: a template's minimum applies when the call gives none; the call's value wins over the template's, also when lower", async () => {
  const fromTemplate = fixture({ runpod: cuda13(), settings: FACTORY_ON });
  await fromTemplate.services.factoryStartSession({ channelId: "UC1", templateMinCudaVersion: "13.0" });
  await settle();
  assert.deepEqual(allowedOf(fromTemplate), ["13.0"]);

  const callWins = fixture({ runpod: cuda13(), settings: FACTORY_ON });
  const started = await callWins.services.factoryStartSession({ channelId: "UC1", minCudaVersion: "12.9", templateMinCudaVersion: "13.0" });
  await settle();
  assert.deepEqual(allowedOf(callWins), ["12.9"]);
  assert.equal((await callWins.services.getFactorySession({ sessionId: started.session.sessionId })).minCudaVersion, "12.9");
});

test("AC-SC-01: the host check uses the session's minimum -- a 12.9 host under a 13.0 session is terminated and placed again", async () => {
  const runpod = fakeRunpod({ hostCuda: (podId) => (podId === "pod1" ? "12.9" : "13.0") });
  const f = fixture({ runpod, settings: { ...FACTORY_ON, gpuTypeId: FOUR } });
  const result = await f.services.factoryStartSession({ channelId: "UC1", minCudaVersion: "13.0" });
  await settle();
  const session = await f.services.getFactorySession({ sessionId: result.session.sessionId });
  assert.equal(session.status, "running");
  assert.equal(session.podId, "pod2");
  assert.equal(runpod.pods.has("pod1"), false);
  assert.deepEqual(f.capacityLog.map((a) => [a.result, a.detail]), [["placed", null], ["error", "CUDA driver too old: host 12.9 < 13.0"], ["placed", null]]);
});

test("AC-SC-02: the host's CUDA is shown on the running session and on the capacity log's placed entry, read even without a minimum", async () => {
  for (const minCudaVersion of ["12.8", null] as const) {
    const runpod = fakeRunpod({ hostCuda: () => "12.9" });
    const f = fixture({ runpod, settings: { gpuTypeId: FOUR, minCudaVersion } });
    const running = await startRunning(f);
    assert.equal(running.status, "running");
    assert.equal(running.hostCudaVersion, "12.9", `minimum ${minCudaVersion}`);
    assert.equal(running.usedMinCudaVersion, minCudaVersion);
    assert.deepEqual(f.capacityLog.map((a) => [a.result, a.hostCudaVersion]), [["placed", "12.9"]]);
  }
});

test("AC-SC-02: a host CUDA named by the create answer is on the placed entry at once", async () => {
  // The RUNNING answers name no version, so only the create answer can put 13.0 on the placed entry.
  const runpod = fakeRunpod({ createAnswerCuda: "13.0", hostCuda: () => null });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR } });
  const running = await startRunning(f);
  assert.equal(running.status, "running");
  assert.deepEqual(f.capacityLog.map((a) => [a.result, a.hostCudaVersion]), [["placed", "13.0"]]);
});

test("AC-SC-02: after a re-placement the session shows the NEW host's CUDA, and each placed entry its own host", async () => {
  const runpod = fakeRunpod({ hostCuda: (podId) => (podId === "pod1" ? "12.4" : "12.8") });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR } });
  const running = await startRunning(f);
  assert.equal(running.podId, "pod2");
  assert.equal(running.hostCudaVersion, "12.8");
  assert.deepEqual(f.capacityLog.map((a) => [a.result, a.hostCudaVersion]), [["placed", "12.4"], ["error", null], ["placed", "12.8"]]);
});

test("AC-SC-02: an unknown host CUDA stays null on the session and the placed entry, and does not block", async () => {
  const runpod = fakeRunpod({ hostCuda: () => null });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR } });
  const running = await startRunning(f);
  assert.equal(running.status, "running");
  assert.equal(running.hostCudaVersion, null);
  assert.deepEqual(f.capacityLog.map((a) => [a.result, a.hostCudaVersion]), [["placed", null]]);
});

test("AC-SC-03: the factory's settings read lists the accepted CUDA versions, ascending", async () => {
  const f = fixture({ settings: FACTORY_ON });
  const settings = await f.services.getFactorySettings();
  assert.deepEqual(settings.gpu.cudaVersions, ["11.8", "12.0", "12.1", "12.2", "12.3", "12.4", "12.5", "12.6", "12.7", "12.8", "12.9", "13.0"]);
});

test("AC-SC-01: a minimum that is not an accepted version is refused at input, and nothing is created", async () => {
  const f = fixture({ settings: FACTORY_ON });
  for (const bad of ["12.85", "14.0", "13", ""]) {
    await assert.rejects(f.services.requestSession({ ...operatorRequest, minCudaVersion: bad }), (e: unknown) => isDomainError(e), bad);
  }
  assert.equal(f.mem.rows.size, 0);
});


// -- BL-159 review fixes -------------------------------------------------------------------------------------------------

test("AC-SC-01 (review): a session waiting for capacity already shows the minimum its createPod calls asked for", async () => {
  // `capacity` true = "no capacity" for that createPod (the fake's convention): no 13.0 host can be placed.
  const f = fixture({ runpod: fakeRunpod({ capacity: () => true }), settings: FACTORY_ON });
  const result = await f.services.factoryStartSession({ channelId: "UC1", minCudaVersion: "13.0" });
  await settle();
  const session = await f.services.getFactorySession({ sessionId: result.session.sessionId });
  assert.equal(session.status, "waiting_capacity");
  assert.equal(session.podId, null);
  assert.equal(session.usedMinCudaVersion, "13.0", "the reason no host was found is visible");
});

test("AC-SC-02 (review): between placements the session shows no host CUDA -- the dead pod's host is gone before the next pod is created", async () => {
  const seenBeforeCreate: Array<string | null | undefined> = [];
  let f: ReturnType<typeof fixture> | null = null;
  const runpod = fakeRunpod({
    hostCuda: (podId) => (podId === "pod1" ? "12.4" : "12.8"),
    onCreate: () => {
      const row = f ? [...f.mem.rows.values()][0] : undefined;
      seenBeforeCreate.push(row ? (row.hostCudaVersion ?? null) : undefined);
    },
  });
  f = fixture({ runpod, settings: { gpuTypeId: FOUR } });
  const running = await startRunning(f);
  assert.equal(running.podId, "pod2");
  assert.deepEqual(seenBeforeCreate, [null, null], "before pod1: nothing known; before pod2: pod1's 12.4 already cleared");
  assert.equal(running.hostCudaVersion, "12.8");
});

test("AC-SC-02 (review): when a placement's own log entry could not be written, its host CUDA never lands on an earlier placement's entry", async () => {
  // Records: 0 = pod1 placed, 1 = pod1 error (12.4 too old), 2 = pod2 placed -- this one fails (best effort, the start goes on).
  const runpod = fakeRunpod({ hostCuda: (podId) => (podId === "pod1" ? "12.4" : "12.8") });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR }, capacityRecordFailsAt: 2 });
  const running = await startRunning(f);
  assert.equal(running.podId, "pod2");
  assert.equal(running.hostCudaVersion, "12.8", "the session still shows its real host");
  assert.deepEqual(f.capacityLog.map((a) => [a.result, a.hostCudaVersion]), [["placed", "12.4"], ["error", null]], "pod1's entry keeps 12.4");
});

// -- BL-200 (POD_RUNTIMES_PLAN.md AC-RT-04, ADR 0043) ----------------------------------------------------------------------
// A session on a runtime passes YTM_RUNTIME_ID in env and never a secret besides its own COMFY_TOKEN; a runtime that is not
// built is refused before any pod (and before any session row); absent = the active runtime, null = the built-in ComfyUI.

function runtimeSupport(ready: Set<string>) {
  let uploads = 0;
  return { support: { isReady: async (id: string) => ready.has(id), ensurePodScripts: async () => void uploads++ }, uploads: () => uploads };
}
const STATS_0410 = { ...CUDA_STATS, system: { ...CUDA_STATS.system, comfyui_version: "0.41.0" } };

test("AC-RT-04: a session on a built runtime gets YTM_RUNTIME_ID (and only its own token) and shows the runtime and ComfyUI version", async () => {
  const rt = runtimeSupport(new Set(["comfy-0410-flux3"]));
  const f = fixture({ runtimes: rt.support, comfy: fakeComfy({ stats: () => STATS_0410 }) });
  const pending = await f.services.requestSession({ ...operatorRequest, runtimeId: "comfy-0410-flux3" });
  assert.equal(pending.runtimeId, "comfy-0410-flux3");
  const running = await f.services.approveAndStartSession({ sessionId: pending.sessionId });
  assert.equal(running.status, "running");
  assert.deepEqual(f.runpod.createInputs[0].env, { COMFY_TOKEN: "tok-abc", YTM_RUNTIME_ID: "comfy-0410-flux3" });
  assert.equal(running.runtimeId, "comfy-0410-flux3");
  assert.equal(running.comfyVersion, "0.41.0");
  assert.equal(rt.uploads(), 1, "the pod-side scripts are put on the volume before the pod");
});

test("AC-RT-04: a runtime that is not built is refused with media_runtime_not_ready before any session row or pod", async () => {
  const rt = runtimeSupport(new Set());
  const f = fixture({ runtimes: rt.support });
  await assert.rejects(f.services.requestSession({ ...operatorRequest, runtimeId: "comfy-0410-flux3" }), (e: unknown) => isDomainError(e) && e.code === "media_runtime_not_ready");
  assert.equal(f.mem.rows.size, 0);
  assert.equal(f.runpod.createInputs.length, 0);
});

test("AC-RT-04: a pending session whose runtime stopped being built is refused at approve, before any pod", async () => {
  const ready = new Set(["comfy-0410-flux3"]);
  const f = fixture({ runtimes: runtimeSupport(ready).support });
  const pending = await f.services.requestSession({ ...operatorRequest, runtimeId: "comfy-0410-flux3" });
  ready.delete("comfy-0410-flux3");
  await assert.rejects(f.services.approveAndStartSession({ sessionId: pending.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_runtime_not_ready");
  assert.equal(f.runpod.createInputs.length, 0);
  assert.equal(f.mem.rows.get(pending.sessionId)?.status, "pending");
});

test("BL-200: no runtimeId = the active runtime; null = the image's built-in ComfyUI (no YTM_RUNTIME_ID); no active runtime = built-in", async () => {
  const active = fixture({ runtimes: runtimeSupport(new Set(["comfy-0410-flux3"])).support, settings: { activeRuntimeId: "comfy-0410-flux3" } });
  assert.equal((await active.services.requestSession(operatorRequest)).runtimeId, "comfy-0410-flux3");
  const builtIn = await active.services.requestSession({ ...operatorRequest, runtimeId: null });
  assert.equal(builtIn.runtimeId, null);
  await active.services.approveAndStartSession({ sessionId: builtIn.sessionId });
  assert.deepEqual(active.runpod.createInputs[0].env, { COMFY_TOKEN: "tok-abc" });

  const none = fixture();
  const session = await none.services.requestSession(operatorRequest);
  assert.equal(session.runtimeId, null);
  const running = await none.services.approveAndStartSession({ sessionId: session.sessionId });
  assert.deepEqual(none.runpod.createInputs[0].env, { COMFY_TOKEN: "tok-abc" });
  assert.equal(running.comfyVersion, null, "the default stats report no comfyui_version");
});

// -- FO-REQ-0031 (stuck container: give up early, place again, show the stage) ---------------------------------------------------
// Expected from the request: a placed pod whose container does not run within containerStartMinutes is terminated at that limit
// (not at the whole start budget), logged `container_stuck`, and the session is placed again up to containerStuckRetries times,
// else it fails with media_container_stuck; usdCharged covers only the short wait; the start's stage is on the session.

test("FO-REQ-0031: a container that never starts is terminated at the 3-min limit, logged container_stuck, and the session is placed again and runs", async () => {
  const f = fixture({ runpod: fakeRunpod({ stuckPods: 1 }), startMs: 8 * 60_000, settings: { containerStartMinutes: 3, containerStuckRetries: 1 } });
  const pending = await f.services.requestSession(operatorRequest);
  const t0 = f.getNow().getTime();
  const running = await f.services.approveAndStartSession({ sessionId: pending.sessionId });
  assert.equal(running.status, "running");
  assert.equal(running.podId, "pod2");
  assert.ok(f.runpod.calls.includes("terminate:pod1"));
  const stuckEntry = f.capacityLog.find((e) => e.result === "container_stuck");
  assert.ok(stuckEntry && /did not start within 3 min/.test(stuckEntry.detail ?? ""));
  assert.deepEqual(f.capacityLog.map((e) => e.result), ["placed", "container_stuck", "placed"]);
  assert.ok(f.getNow().getTime() - t0 < 5 * 60_000, "the whole start took under 5 min, not the 8-min budget");
  assert.equal(running.startStage, "ready");
  assert.equal(typeof f.capacityLog[2].containerSeconds, "number");
  assert.equal(typeof f.capacityLog[2].bootSeconds, "number");
});

test("FO-REQ-0031: when every host tried is stuck, the session fails with media_container_stuck after containerStuckRetries re-placements", async () => {
  const f = fixture({ runpod: fakeRunpod({ stuckPods: 5 }), startMs: 8 * 60_000, settings: { containerStartMinutes: 2, containerStuckRetries: 1 } });
  const pending = await f.services.requestSession(operatorRequest);
  const t0 = f.getNow().getTime();
  await assert.rejects(f.services.approveAndStartSession({ sessionId: pending.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_container_stuck");
  const row = f.mem.rows.get(pending.sessionId)!;
  assert.equal(row.status, "failed");
  assert.match(row.error ?? "", /container_stuck/);
  assert.deepEqual(f.capacityLog.map((e) => e.result), ["placed", "container_stuck", "placed", "container_stuck"]);
  assert.ok(f.runpod.calls.includes("terminate:pod1") && f.runpod.calls.includes("terminate:pod2"));
  assert.ok(f.getNow().getTime() - t0 < 6 * 60_000, "two 2-min waits, not two 8-min budgets");
  assert.ok((row.usdCharged ?? 1) < (0.69 * 6) / 60, "billed only the short waits");
});

test("FO-REQ-0031: while starting, the session shows its stage (placed → pulling_image → comfy_booting → ready) with stageSince", async () => {
  const seen: Array<string | null> = [];
  const f = fixture({ runpod: fakeRunpod({ uptimeAfterRunningPolls: 2 }) });
  const pending = await f.services.requestSession(operatorRequest);
  const origTransition = f.mem.store.transition;
  f.mem.store.transition = async (id, from, set) => {
    if ("startStage" in set) seen.push(set.startStage ?? null);
    return origTransition(id, from, set);
  };
  const running = await f.services.approveAndStartSession({ sessionId: pending.sessionId });
  assert.deepEqual([...new Set(seen)], ["placed", "pulling_image", "comfy_booting", "ready"]);
  assert.equal(running.startStage, "ready");
  assert.ok(running.stageSince);
});

// FO-REQ-0031 review: a slow but healthy container (up before the limit) is never given up; with no retries allowed a stuck one ends
// the start at once; a stuck pod does not use up the incompatible-host re-placements.
test("FO-REQ-0031: a container that starts just before the limit is kept; containerStuckRetries 0 fails at the first stuck pod", async () => {
  // uptimeAfterRunningPolls 30: RUNNING from the first poll, the container up after 30 more polls of 5 s = 2.5 min (< 3 min).
  const slow = fixture({ runpod: fakeRunpod({ uptimeAfterRunningPolls: 30 }), startMs: 8 * 60_000, settings: { containerStartMinutes: 3 } });
  const pending = await slow.services.requestSession(operatorRequest);
  const running = await slow.services.approveAndStartSession({ sessionId: pending.sessionId });
  assert.equal(running.status, "running");
  assert.deepEqual(slow.capacityLog.map((e) => e.result), ["placed"]);

  const none = fixture({ runpod: fakeRunpod({ stuckPods: 5 }), startMs: 8 * 60_000, settings: { containerStartMinutes: 2, containerStuckRetries: 0 } });
  const p2 = await none.services.requestSession(operatorRequest);
  await assert.rejects(none.services.approveAndStartSession({ sessionId: p2.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_container_stuck" && /Servers → Setup/.test(e.message));
  assert.deepEqual(none.capacityLog.map((e) => e.result), ["placed", "container_stuck"]);
});

// -- BL-206 (FO-REQ-0033, GPU_STATS_PLAN.md §3, AC-GS-05 / AC-GS-07; written before the code) --------------------------------------
// The first approval is written once and never moved by a capacity retry or a re-placement (approvedAt is); the candidates the
// first placement skipped before any try are stored with their reason and shown on the session.

function catalogGpu(id: string, memoryInGb: number, dataCenters: string[]): RunpodGpuType {
  return {
    id,
    displayName: id,
    memoryInGb,
    secureCloud: true,
    communityCloud: false,
    onDemandPricePerHr: 0.69,
    spotPricePerHr: null,
    estimatedAvailability: "LOW",
    dataCenters: dataCenters.map((dc) => ({ id: dc, countryCode: null, estimatedAvailability: "LOW" })),
    cudaVersions: [],
  };
}

test("AC-GS-05: a capacity retry moves approvedAt to the retry (10:20), firstApprovedAt stays at the approval (10:00)", async () => {
  let full = true;
  const f = fixture({ runpod: fakeRunpod({ capacity: () => full }), settings: { gpuTypeId: FOUR, capacityRetrySeconds: 20 * 60, capacityWaitMinutes: 60, idleMinutes: 1000 } });
  const requested = await f.services.requestSession(operatorRequest);
  assert.equal(requested.firstApprovedAt, null, "pending: not approved yet");
  const waiting = await f.services.approveAndStartSession({ sessionId: requested.sessionId });
  assert.equal(waiting.status, "waiting_capacity");
  assert.equal(waiting.firstApprovedAt, "2026-10-05T10:00:00.000Z");
  f.advance(20 * 60_000);
  full = false;
  assert.equal((await tick1(f.services)).action, "retried_start");
  const row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "running");
  assert.ok(row.approvedAt && row.approvedAt.getTime() >= new Date("2026-10-05T10:20:00Z").getTime(), "the retry restarted approvedAt");
  assert.equal(row.firstApprovedAt?.toISOString(), "2026-10-05T10:00:00.000Z");
  assert.equal(row.firstApprovedApproximate, false);
});

test("AC-GS-05: a re-placement after an incompatible host moves approvedAt, never firstApprovedAt", async () => {
  let advance: (ms: number) => void = () => undefined;
  let advanced = false;
  // Reading pod1's host moves the fake clock 10 s, so the second placement's own time is visible.
  const runpod = fakeRunpod({
    hostCuda: (podId) => {
      if (podId === "pod1" && !advanced) {
        advanced = true;
        advance(10_000);
      }
      return podId === "pod1" ? "12.4" : "12.8";
    },
  });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR } });
  advance = f.advance;
  const running = await startRunning(f);
  assert.equal(running.podId, "pod2", "placed again");
  assert.equal(running.approvedAt, "2026-10-05T10:00:10.000Z", "approvedAt moved to the second placement");
  assert.equal(running.firstApprovedAt, "2026-10-05T10:00:00.000Z");
});

test("AC-GS-07: a candidate not offered in the volume's datacenter is stored as skipped with its reason and shown on the session; a retry keeps the first record", async () => {
  let fiveOffered = ["US-IL-1"];
  let full = true;
  const runpod = fakeRunpod({ capacity: () => full, catalog: () => [catalogGpu(FOUR, 24, ["EU-RO-1"]), catalogGpu(FIVE, 32, fiveOffered)] });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR, gpuFallbackIds: [FIVE], capacityRetrySeconds: 30, capacityWaitMinutes: 60, idleMinutes: 1000 } });
  const requested = await f.services.requestSession(operatorRequest);
  const waiting = await f.services.approveAndStartSession({ sessionId: requested.sessionId });
  assert.equal(waiting.status, "waiting_capacity");
  // BL-208 (GPU_START_FIXES_PLAN.md §E, FO-MSG-0020): every skip now carries its kind (a datacenter skip is `stock`).
  const expected = [{ gpuTypeId: FIVE, kind: "stock", reason: "not offered in EU-RO-1 (the volume's datacenter)" }];
  assert.deepEqual(waiting.gpuSkipped, expected);
  // The catalog changes before the retry: the retry skips nothing, the first placement's record stays.
  fiveOffered = ["EU-RO-1"];
  full = false;
  f.advance(31_000);
  assert.equal((await tick1(f.services)).action, "retried_start");
  assert.equal(f.mem.rows.get(requested.sessionId)?.status, "running");
  assert.deepEqual(JSON.parse(f.mem.rows.get(requested.sessionId)?.gpuSkippedJson ?? "null"), expected);
});

test("AC-GS-07: when no candidate qualifies the session fails and the skipped list is still stored; a first placement that skips nothing stores []", async () => {
  // BL-208 (GPU_START_FIXES_PLAN.md §E AC-SF-01/03, FO-MSG-0020): a datacenter-only skip now WAITS for capacity, so the "no candidate
  // qualifies -> failed" case is a bound (config) skip -- the 24 GB 4090 under a 32 GB Settings minimum; skips carry their kind.
  const f = fixture({ runpod: fakeRunpod({ catalog: () => [catalogGpu(FOUR, 24, ["EU-RO-1"])] }), settings: { gpuTypeId: FOUR, gpuMinVramGb: 32 } });
  const requested = await f.services.requestSession(operatorRequest);
  await assert.rejects(f.services.approveAndStartSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_session_start_failed");
  const failed = f.mem.rows.get(requested.sessionId)!;
  assert.equal(failed.status, "failed");
  assert.deepEqual(JSON.parse(failed.gpuSkippedJson ?? "null"), [{ gpuTypeId: FOUR, kind: "config", reason: "24 GB VRAM is under the 32 GB minimum (Settings)" }]);

  const g = fixture({ runpod: fakeRunpod({ catalog: () => [catalogGpu(FOUR, 24, ["EU-RO-1"])] }), settings: { gpuTypeId: FOUR } });
  const running = await startRunning(g);
  assert.equal(running.status, "running");
  assert.deepEqual(running.gpuSkipped, []);
});

test("BL-206 review: an unreadable catalog records no skipped list; the first retry that reads the catalog records it", async () => {
  let catalogUp = false;
  let full = true;
  const runpod = fakeRunpod({
    capacity: () => full,
    catalog: () => {
      if (!catalogUp) throw new Error("RunPod catalog unavailable");
      return [catalogGpu(FOUR, 24, ["EU-RO-1"]), catalogGpu(FIVE, 32, ["US-IL-1"])];
    },
  });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR, gpuFallbackIds: [FIVE], capacityRetrySeconds: 30, capacityWaitMinutes: 60, idleMinutes: 1000 } });
  const requested = await f.services.requestSession(operatorRequest);
  const waiting = await f.services.approveAndStartSession({ sessionId: requested.sessionId });
  assert.equal(waiting.status, "waiting_capacity");
  assert.equal(waiting.gpuSkipped, null, "no catalog: nothing could be checked, nothing recorded");
  catalogUp = true;
  full = false;
  f.advance(31_000);
  assert.equal((await tick1(f.services)).action, "retried_start");
  // BL-208 (GPU_START_FIXES_PLAN.md §E, FO-MSG-0020): the stored skip carries its kind.
  assert.deepEqual(JSON.parse(f.mem.rows.get(requested.sessionId)?.gpuSkippedJson ?? "null"), [{ gpuTypeId: FIVE, kind: "stock", reason: "not offered in EU-RO-1 (the volume's datacenter)" }]);
});

// -- BL-208 (docs/roadmap/plans/GPU_START_FIXES_PLAN.md §E/§D, AC-SF-01..05/07; FO-MSG-0020), written before the code ----------------
// A start whose candidates were all skipped for a STOCK reason (RunPod's catalog) waits for capacity instead of failing; bound
// (config) skips still fail at once; an empty catalog is read like an unreadable one; the factory start answers gpuSkipped.

const NOT_IN_EU = "not offered in EU-RO-1 (the volume's datacenter)";

test("AC-SF-01: the catalog lists the 4090 without EU-RO-1 (volume in EU-RO-1), plan = [4090] -> waiting_capacity, no createPod, the error names the datacenter", async () => {
  const runpod = fakeRunpod({ catalog: () => [catalogGpu(FOUR, 24, ["US-IL-1"])] });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR, capacityRetrySeconds: 30, capacityWaitMinutes: 30 } });
  const requested = await f.services.requestSession({ ...operatorRequest, gpu: { candidates: [FOUR] } });
  const waiting = await f.services.approveAndStartSession({ sessionId: requested.sessionId });
  assert.equal(waiting.status, "waiting_capacity");
  assert.equal(waiting.podId, null);
  assert.deepEqual(runpod.createInputs, [], "a stock-skipped candidate is never tried with createPod");
  assert.equal(waiting.capacity?.attempts, 1);
  assert.match(waiting.error ?? "", /not offered in EU-RO-1/);
  assert.equal(waiting.error, `waiting for capacity: ${FOUR} skipped: ${NOT_IN_EU}`);
  assert.deepEqual(waiting.gpuSkipped, [{ gpuTypeId: FOUR, kind: "stock", reason: NOT_IN_EU }]);
});

test("AC-SF-02: with an empty catalog ([]) createPod is tried for the 4090, as with an unreadable catalog; nothing is recorded as skipped", async () => {
  const runpod = fakeRunpod({ catalog: () => [] });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR } });
  const requested = await f.services.requestSession({ ...operatorRequest, gpu: { candidates: [FOUR] } });
  const running = await f.services.approveAndStartSession({ sessionId: requested.sessionId });
  assert.equal(running.status, "running");
  assert.deepEqual(runpod.calls.filter((c) => c.startsWith("createPod:")), [`createPod:${FOUR}`]);
  assert.equal(running.gpuSkipped, null, "an empty catalog checked nothing");
});

test("AC-SF-03: only price-cap skips (4090 at $0.69 under a $0.50 Settings cap) fail at once with media_session_start_failed, as before", async () => {
  const runpod = fakeRunpod({ catalog: () => [catalogGpu(FOUR, 24, ["EU-RO-1"])] });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR, gpuMaxPricePerHr: 0.5 } });
  const requested = await f.services.requestSession({ ...operatorRequest, gpu: { candidates: [FOUR] } });
  await assert.rejects(
    f.services.approveAndStartSession({ sessionId: requested.sessionId }),
    (e: unknown) => isDomainError(e) && e.code === "media_session_start_failed" && /\$0\.69\/h is over the \$0\.5\/h cap \(Settings\)/.test(e.message)
  );
  const row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "failed");
  assert.equal(row.capacityAttempts ?? 0, 0, "never waited");
  assert.deepEqual(runpod.createInputs, []);
});

test("AC-SF-04: waiting as in AC-SF-01, the next round's catalog lists EU-RO-1 -> createPod is sent and the pod is placed", async () => {
  let dcs = ["US-IL-1"];
  const runpod = fakeRunpod({ catalog: () => [catalogGpu(FOUR, 24, dcs)] });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR, capacityRetrySeconds: 30, capacityWaitMinutes: 30, idleMinutes: 1000 } });
  const requested = await f.services.requestSession({ ...operatorRequest, gpu: { candidates: [FOUR] } });
  assert.equal((await f.services.approveAndStartSession({ sessionId: requested.sessionId })).status, "waiting_capacity");
  dcs = ["EU-RO-1"];
  f.advance(31_000);
  assert.equal((await tick1(f.services)).action, "retried_start");
  const row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "running");
  assert.equal(row.podId, "pod1");
  assert.deepEqual(runpod.calls.filter((c) => c.startsWith("createPod:")), [`createPod:${FOUR}`]);
});

test("AC-SF-05: waiting as in AC-SF-01 past capacityWaitMinutes -> failed media_no_capacity, the message naming the datacenter reason", async () => {
  const runpod = fakeRunpod({ catalog: () => [catalogGpu(FOUR, 24, ["US-IL-1"])] });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR, capacityRetrySeconds: 30, capacityWaitMinutes: 2 } });
  const requested = await f.services.requestSession({ ...operatorRequest, gpu: { candidates: [FOUR] } });
  await f.services.approveAndStartSession({ sessionId: requested.sessionId });
  // Rounds every 30 s keep it waiting (each re-reads the catalog); past the 2 min it fails.
  for (let i = 0; i < 3; i++) {
    f.advance(31_000);
    await tick1(f.services);
    assert.equal(f.mem.rows.get(requested.sessionId)?.status, "waiting_capacity");
  }
  f.advance(2 * 60_000);
  assert.equal((await tick1(f.services)).action, "stopped");
  const row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "failed");
  assert.match(row.error ?? "", /^media_no_capacity: /);
  assert.match(row.error ?? "", /not offered in EU-RO-1/);
  assert.deepEqual(runpod.createInputs, []);
  assert.equal(row.usdCharged, 0);
});

test("BL-208 §E: a mix -- the 5090 skipped for the datacenter, the 4090 'could not be placed' -> waiting; the text names both", async () => {
  const runpod = fakeRunpod({ capacity: () => true, catalog: () => [catalogGpu(FOUR, 24, ["EU-RO-1"]), catalogGpu(FIVE, 32, ["US-IL-1"])] });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR, gpuFallbackIds: [FIVE] } });
  const requested = await f.services.requestSession(operatorRequest);
  const waiting = await f.services.approveAndStartSession({ sessionId: requested.sessionId });
  assert.equal(waiting.status, "waiting_capacity");
  assert.equal(
    waiting.error,
    `waiting for capacity: ${FOUR}: RunPod API returned HTTP 400: This GPU and data center combination could not be placed.; ${FIVE} skipped: ${NOT_IN_EU}`
  );
});

test("BL-208 §E: only config skips fail at once; no candidate left with a config skip AND a stock skip -> waiting (one skip is stock)", async () => {
  const runpod = fakeRunpod({ catalog: () => [catalogGpu(FOUR, 24, ["US-IL-1"]), catalogGpu(FIVE, 32, ["EU-RO-1"])] });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR, gpuFallbackIds: [FIVE], gpuMinVramGb: 40 } });
  const requested = await f.services.requestSession(operatorRequest);
  // The 4090 is under the 40 GB minimum (config) before its datacenter is looked at; the 5090 too -- both config: fails at once.
  await assert.rejects(f.services.approveAndStartSession({ sessionId: requested.sessionId }), (e: unknown) => isDomainError(e) && e.code === "media_session_start_failed");
  assert.equal(f.mem.rows.get(requested.sessionId)?.status, "failed");
  const g = fixture({
    runpod: fakeRunpod({ catalog: () => [catalogGpu(FOUR, 24, ["EU-RO-1"]), catalogGpu(FIVE, 48, ["US-IL-1"])] }),
    settings: { gpuTypeId: FOUR, gpuFallbackIds: [FIVE], gpuMinVramGb: 40 },
  });
  const other = await g.services.requestSession(operatorRequest);
  const mixed = await g.services.approveAndStartSession({ sessionId: other.sessionId });
  assert.equal(mixed.status, "waiting_capacity", "4090: config (24 GB < 40), 5090: stock (not in EU-RO-1)");
  assert.deepEqual(
    mixed.gpuSkipped?.map((s) => [s.gpuTypeId, s.kind]),
    [
      [FOUR, "config"],
      [FIVE, "stock"],
    ]
  );
});

test("AC-SF-07: factory_media_start_session's answer carries gpuSkipped with kind and reason for a skipped 5090, from one catalog read", async () => {
  let catalogReads = 0;
  const runpod = fakeRunpod({
    catalog: () => {
      catalogReads += 1;
      return [catalogGpu(FOUR, 24, ["EU-RO-1"]), { ...catalogGpu(FIVE, 32, ["EU-RO-1"]), onDemandPricePerHr: 1.19 }];
    },
  });
  const f = fixture({ runpod, settings: { ...FACTORY_ON, gpuTypeId: FOUR, gpuFallbackIds: [FIVE], gpuMaxPricePerHr: 1 } });
  const result = await f.services.factoryStartSession({ channelId: "UC1" });
  assert.equal(result.approved, true);
  assert.deepEqual(result.gpuSkipped, [{ gpuTypeId: FIVE, kind: "config", reason: "$1.19/h is over the $1/h cap (Settings)" }]);
  await settle();
  assert.equal(f.mem.rows.get(result.session.sessionId)?.status, "running");
  assert.equal(catalogReads, 1, "the start used the catalog the answer was built from");
});

test("AC-SF-07: gpuSkipped is null when the catalog cannot be read, and for a request held for the owner (no RunPod call)", async () => {
  const unreadable = fixture({
    runpod: fakeRunpod({
      catalog: () => {
        throw new Error("RunPod catalog unavailable");
      },
    }),
    settings: { ...FACTORY_ON, gpuTypeId: FOUR },
  });
  const started = await unreadable.services.factoryStartSession({ channelId: "UC1" });
  assert.equal(started.approved, true);
  assert.equal(started.gpuSkipped, null);
  let reads = 0;
  const held = fixture({
    runpod: fakeRunpod({
      catalog: () => {
        reads += 1;
        return [catalogGpu(FOUR, 24, ["EU-RO-1"])];
      },
    }),
    settings: { factorySessionsEnabled: false, gpuTypeId: FOUR },
  });
  const pending = await held.services.factoryStartSession({ channelId: "UC1" });
  assert.equal(pending.approved, false);
  assert.equal(pending.gpuSkipped, null);
  assert.equal(reads, 0);
  await settle();
});

// -- BL-208 fix I (GPU_START_FIXES_PLAN.md AC-SF-12): RunPod v2 POST /pods -- allowedCudaVersions matches exactly, minCudaVersion is
// the lowest acceptable host CUDA compared numerically; the two are mutually exclusive. Hosts report 13.2 today.

test("AC-SF-12: a 13.0 minimum sends gpu.minCudaVersion '13.0' and no allowedCudaVersions; a 13.2 host passes the host check and runs", async () => {
  const runpod = fakeRunpod({ hostCuda: () => "13.2" });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR, minCudaVersion: "13.0" } });
  const running = await startRunning(f);
  assert.equal(running.status, "running");
  assert.deepEqual(runpod.createInputs.map((i) => i.gpu), [{ id: FOUR, count: 1, minCudaVersion: "13.0" }]);
  assert.equal(running.hostCudaVersion, "13.2");
  assert.deepEqual(f.capacityLog.map((a) => a.result), ["placed"], "never terminated as incompatible");
});

test("AC-SF-12: no minimum sends neither minCudaVersion nor allowedCudaVersions", async () => {
  const runpod = fakeRunpod({ hostCuda: () => "13.2" });
  const f = fixture({ runpod, settings: { gpuTypeId: FOUR, minCudaVersion: null } });
  assert.equal((await startRunning(f)).status, "running");
  assert.deepEqual(runpod.createInputs.map((i) => i.gpu), [{ id: FOUR, count: 1 }]);
});

// -- FO-REQ-0035 follow-up (owner msg 3340, 2026-10-21): an abandoned start keeps the approve request's own error -----------------
// Session d1d0b8fa: createPod got RunPod's "HTTP 500: authentication failed.", the name check failed too, and the watcher later closed
// the row as "still approved 10 min after approval (the approving request did not finish)" -- the cause was lost. Expected: the
// watcher's reason carries the stored error; a row WITHOUT one keeps the old wording.

test("FO-REQ-0035 follow-up: the watcher closes an abandoned start with the approve request's own error in the reason", async () => {
  const f = fixture();
  const requested = await f.services.requestSession(operatorRequest);
  const stored = "pod creation failed (RunPod API returned HTTP 500: authentication failed.) and RunPod could not be asked whether the pod exists (HTTP 500)";
  f.mem.rows.set(requested.sessionId, { ...f.mem.rows.get(requested.sessionId)!, status: "approved", approvedAt: f.getNow(), error: stored });
  f.advance(10 * 60_000);
  const tick = await tick1(f.services);
  assert.equal(tick.action, "stopped");
  assert.equal(tick.reason, `start abandoned after: ${stored} (closed 10 min after approval, once RunPod confirmed no pod exists)`);
  const row = f.mem.rows.get(requested.sessionId)!;
  assert.equal(row.status, "failed");
  assert.match(row.error ?? "", /HTTP 500: authentication failed/);
});

// Requirement (owner OK TG 4017, 2026-12-26): start_session without a network volume is refused with a clear reason and
// the hint, before any session row or pod exists; a RunPod network error is not reported as "no volume". AC-P14-03: a
// plain request stays local (zero RunPod calls), so the check lives in the Factory's start and in the approve.
const factoryStart = { channelId: "UC1" };
test("a Factory start without a network volume is refused with media_no_network_volume before any row or pod", async () => {
  const gone = fixture({ runpod: fakeRunpod({ noVolume: true }) });
  await assert.rejects(gone.services.factoryStartSession(factoryStart), (e: unknown) => isDomainError(e) && e.code === "media_no_network_volume" && (e.details as { reason?: string }).reason === "not_found");
  assert.equal(gone.runpod.createInputs.length, 0);
  assert.deepEqual(await gone.services.listSessions(), []);
  const unset = fixture({ settings: { networkVolumeId: null } });
  await assert.rejects(unset.services.factoryStartSession(factoryStart), (e: unknown) => isDomainError(e) && e.code === "media_no_network_volume" && (e.details as { reason?: string }).reason === "not_set" && /RunPod console/.test(e.message));
  assert.deepEqual(unset.runpod.calls, []);
  const unreachable = fixture({ runpod: fakeRunpod({ volumeReadFails: true }) });
  await assert.rejects(unreachable.services.factoryStartSession(factoryStart), (e: unknown) => !(isDomainError(e) && e.code === "media_no_network_volume") && /ECONNRESET/.test(String((e as Error).message)));
});

test("a Factory start whose volume disappears between the request and the approve surfaces media_no_network_volume and leaves no pending row", async () => {
  const runpod = fakeRunpod();
  const f = fixture({ runpod });
  let reads = 0;
  (runpod.client as { getNetworkVolume: (id: string) => Promise<unknown> }).getNetworkVolume = async (id: string) =>
    ++reads === 1 ? { id, name: "models", dataCenterId: "EU-RO-1", sizeGb: 150, usedSizeGb: null, createdAt: null } : null;
  await assert.rejects(f.services.factoryStartSession(factoryStart), (e: unknown) => isDomainError(e) && e.code === "media_no_network_volume");
  assert.equal(runpod.createInputs.length, 0);
  assert.equal((await f.services.listSessions()).filter((x) => x.status === "pending").length, 0);
});

test("approving a pending session after the volume was deleted is refused with media_no_network_volume; no pod is created", async () => {
  const runpod = fakeRunpod();
  const f = fixture({ runpod });
  const session = await f.services.requestSession(operatorRequest);
  (runpod.client as { getNetworkVolume: (id: string) => Promise<unknown> }).getNetworkVolume = async () => null;
  const error = await f.services.approveAndStartSession({ sessionId: session.sessionId }).then(() => null, (e: unknown) => e as { code?: string; message?: string });
  assert.equal(error?.code, "media_no_network_volume", String(error?.message));
  assert.equal(runpod.createInputs.length, 0);
});
