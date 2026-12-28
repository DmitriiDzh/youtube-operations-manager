import { createHash } from "node:crypto";
import type { StoredGamedesignVoiceBatch, StoredGamedesignVoiceTake } from "@/lib/db";
import {
  DomainError,
  GAMEDESIGN_CREDITS_BASIS,
  GAMEDESIGN_RUNNING_STATUSES,
  GAMEDESIGN_SETTLING_STATUSES,
  GAMEDESIGN_VOICE_DEFAULTS as D,
  GAMEDESIGN_VOICE_LIMITS as L,
  GAMEDESIGN_VOICE_ROLE,
  GAMEDESIGN_VOICE_RUNNER as R,
  batchNotFound,
  isDomainError,
  type GamedesignBatchContent,
  type GamedesignBatchStatus,
  type GamedesignBatchView,
  type GamedesignDesignContent,
  type GamedesignFailedReason,
  type GamedesignPausedReason,
  type GamedesignQuote,
  type GamedesignRoleVoice,
  type GamedesignSpeechContent,
  type GamedesignSpeechPort,
  type GamedesignTakeStatus,
  type GamedesignTakeView,
  type GamedesignVoicesPort,
} from "./contracts";
import {
  approveInputSchema,
  batchIdInputSchema,
  designBatchInputSchema,
  listBatchesInputSchema,
  listVoicesInputSchema,
  parseWithSchema,
  pickInputSchema,
  rejectInputSchema,
  speechBatchInputSchema,
} from "./schemas";

// BL-302 (ADR 0084, GD_VOICE_PLAN.md §4-§6): submit + quote + SHA-256 of the canonical content, the owner's decision bound to that
// hash (once, only from pending_approval, before expiry), withdraw / stop, and the runner step that renders ONLY the stored content
// of an approved batch, take by take, within the owner's caps. Pure logic over injected ports; `src/composition/gamedesign-voice.ts`
// wires the real ones.

export type GamedesignVoiceStore = {
  insertBatch(batch: StoredGamedesignVoiceBatch, takes: StoredGamedesignVoiceTake[]): Promise<boolean>;
  getBatch(batchId: string): Promise<StoredGamedesignVoiceBatch | null>;
  getBatchByRequest(role: string, requestId: string): Promise<StoredGamedesignVoiceBatch | null>;
  listBatches(filter: { role: string; statuses?: readonly string[]; limit: number }): Promise<StoredGamedesignVoiceBatch[]>;
  updateBatch(batchId: string, from: { statuses: readonly string[]; contentHash?: string; expiresAfter?: Date }, set: Partial<StoredGamedesignVoiceBatch>): Promise<boolean>;
  listTakes(batchId: string): Promise<StoredGamedesignVoiceTake[]>;
  updateTake(key: { batchId: string; lineId: string; take: number }, fromStatus: string, set: Partial<StoredGamedesignVoiceTake>): Promise<boolean>;
};

export type GamedesignVoiceAuditEntry = { batchId: string; action: "approved" | "rejected" | "stopped" | "withdrawn"; by: string; at: string; contentHash: string; credits: number; comment: string | null };

export type GamedesignVoiceDeps = {
  store: GamedesignVoiceStore;
  speech: GamedesignSpeechPort;
  voices: GamedesignVoicesPort;
  /** The owner's decisions in the app's audit log (`gamedesign_voice:<batchId>`); a failing audit after the decision is only logged. */
  audit(entry: GamedesignVoiceAuditEntry): Promise<void>;
  /** The device mutation gate (`operation_lock_held` / `device_in_recovery_mode`) before every local write except a dry run. */
  assertDeviceAvailable(): Promise<void>;
  clock: { now(): Date };
  /** 16 lowercase hex characters (the batch id is `gdb_<hex>`). */
  generateHexId(): string;
  /** One at a time in this process: submits, decisions and runner steps. */
  withLock<T>(run: () => Promise<T>): Promise<T>;
  log?(line: string): void;
};

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
/** Characters as ElevenLabs counts them: Unicode code points, audio tags included. */
const charCount = (text: string) => [...text].length;
const sameName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "accent" }) === 0;
const SPEECH_TAKE_STATUSES_IN_FLIGHT = new Set(["queued", "submitting", "running"]);
/** Seeds are 0..4294967295; take n sends seed + n - 1. */
const MAX_SEED = 4294967295;
/** A createJob refusal that no retry changes: it throws before inserting anything, so the take fails with charged 0. */
const PERMANENT_TAKE_CODES = new Set(["validation_failed", "voice_registry_unavailable"]);
const PAUSE_CODES: Record<string, GamedesignPausedReason> = { elevenlabs_disabled: "elevenlabs_disabled", elevenlabs_key_missing: "elevenlabs_key_missing" };

function parseJson<T>(text: string | null, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/** The deterministic ElevenLabs request id of one take: a crash, a restart or a double tick never makes a second paid take. */
export function takeRequestId(batchId: string, lineId: string, take: number): string {
  return `gdv-${batchId}-${lineId}-t${take}`;
}

export function createGamedesignVoiceServices(deps: GamedesignVoiceDeps) {
  const now = () => deps.clock.now();
  const log = (line: string) => deps.log?.(`[gamedesign-voice] ${line}`);

  async function ownBatch(batchId: string): Promise<StoredGamedesignVoiceBatch> {
    const row = await deps.store.getBatch(batchId);
    if (!row || row.role !== GAMEDESIGN_VOICE_ROLE) throw batchNotFound(batchId);
    return row;
  }

  function view(row: StoredGamedesignVoiceBatch, takes: StoredGamedesignVoiceTake[]): GamedesignBatchView {
    const count = (statuses: GamedesignTakeStatus[]) => takes.filter((t) => (statuses as string[]).includes(t.status)).length;
    const decided = row.decidedAt && (row.approvedHash || row.status === "rejected");
    return {
      batchId: row.batchId,
      kind: row.kind as GamedesignBatchView["kind"],
      status: row.status as GamedesignBatchStatus,
      note: row.note ?? null,
      quote: parseJson<GamedesignQuote>(row.quoteJson, {} as GamedesignQuote),
      contentHash: row.contentHash,
      createdAt: row.createdAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
      decision: decided ? { status: row.approvedHash ? "approved" : "rejected", comment: row.decisionComment ?? null, at: row.decidedAt!.toISOString() } : null,
      progress: {
        takes: takes.length,
        done: count(["done"]),
        failed: count(["failed", "unknown_outcome"]),
        cancelled: count(["cancelled"]),
        pending: count(["pending", "sending", "created"]),
        chargedCredits: takes.reduce((sum, t) => sum + (t.status === "done" ? (t.chargedCredits ?? t.credits) : 0), 0),
      },
      pausedReason: (row.pausedReason as GamedesignPausedReason | null) ?? null,
      failedReason: (row.failedReason as GamedesignFailedReason | null) ?? null,
    };
  }

  function takeView(t: StoredGamedesignVoiceTake): GamedesignTakeView {
    return { lineId: t.lineId, take: t.take, status: t.status as GamedesignTakeStatus, jobId: t.jobId ?? null, voiceId: t.voiceId ?? null, credits: t.credits, chargedCredits: t.chargedCredits ?? null, errorCode: t.errorCode ?? null };
  }

  async function batchView(row: StoredGamedesignVoiceBatch, withTakes: boolean) {
    const takes = await deps.store.listTakes(row.batchId);
    return { batch: view(row, takes), ...(withTakes ? { takes: takes.map(takeView) } : {}) };
  }

  // -- submit ---------------------------------------------------------------------------------------------------------------------

  type Limits = Awaited<ReturnType<GamedesignSpeechPort["limits"]>>;

  function preconditionRefusal(limits: Limits): { code: "elevenlabs_disabled" | "elevenlabs_key_missing"; message: string } | null {
    if (!limits.elevenlabsEnabled) return { code: "elevenlabs_disabled", message: "Speech through ElevenLabs is turned off on this computer (Settings → Cloud APIs)." };
    if (!limits.keyConfigured) return { code: "elevenlabs_key_missing", message: "No ElevenLabs API key is stored on this computer (Settings → Cloud APIs)." };
    return null;
  }

  function quoteOf(args: { kind: "speech" | "design"; lines: number; takes: number; voices: number; credits: number; perVoice: GamedesignQuote["perVoice"]; model: string; outputFormat: string | null; limits: Limits }): GamedesignQuote {
    const { limits } = args;
    return {
      kind: args.kind,
      lines: args.lines,
      takes: args.takes,
      voices: args.voices,
      characters: args.credits,
      credits: args.credits,
      creditsBasis: GAMEDESIGN_CREDITS_BASIS,
      perVoice: args.perVoice,
      model: args.model,
      outputFormat: args.outputFormat,
      fits: { perJob: true, today: limits.todayCredits + args.credits <= limits.maxCreditsPerDay, thisMonth: limits.monthUsedCredits + args.credits <= limits.monthLimitCredits },
      usedToday: limits.todayCredits,
      usedThisMonth: limits.monthUsedCredits,
      limits: { maxCreditsPerJob: limits.maxCreditsPerJob, maxCreditsPerDay: limits.maxCreditsPerDay, maxCreditsPerMonth: limits.monthLimitCredits },
    };
  }

  function tooLarge(message: string, details: Record<string, unknown>): DomainError {
    return new DomainError({ code: "gamedesign_batch_too_large", message, details });
  }

  /** Stores a quoted batch (or answers the dry run); the caps the whole batch can never meet are refused here. */
  async function storeBatch(args: { kind: "speech" | "design"; content: GamedesignBatchContent; quote: GamedesignQuote; takes: Array<{ lineId: string; take: number; credits: number }>; note: string | null; requestId: string | null; dryRun: boolean; limits: Limits }) {
    const contentJson = JSON.stringify(args.content);
    const contentHash = sha256(contentJson);
    const precondition = preconditionRefusal(args.limits);
    if (args.quote.credits > args.limits.monthLimitCredits) {
      const refusal = { code: "elevenlabs_limit_exceeded" as const, message: `The batch alone is ${args.quote.credits} credits, over the month's limit of ${args.limits.monthLimitCredits}; it could never finish.`, details: { limit: "per_month", credits: args.quote.credits, limitCredits: args.limits.monthLimitCredits } };
      if (args.dryRun) return { dryRun: true, allowed: false, refusal, quote: args.quote, contentHash };
      throw new DomainError(refusal);
    }
    if (args.dryRun) return { dryRun: true, allowed: precondition === null, refusal: precondition, quote: args.quote, contentHash };
    if (precondition) throw new DomainError(precondition);
    const requestHash = sha256(JSON.stringify({ contentHash, note: args.note }));
    return deps.withLock(async () => {
      if (args.requestId) {
        const existing = await deps.store.getBatchByRequest(GAMEDESIGN_VOICE_ROLE, args.requestId);
        if (existing) {
          if (existing.requestHash !== requestHash) throw new DomainError({ code: "gamedesign_batch_request_exists", message: `Request id ${args.requestId} was already used for a different batch (${existing.batchId}).`, details: { requestId: args.requestId, batchId: existing.batchId } });
          return { ...(await batchView(existing, false)), replayed: true };
        }
      }
      const pending = await deps.store.listBatches({ role: GAMEDESIGN_VOICE_ROLE, statuses: ["pending_approval"], limit: 1000 });
      const at = now();
      const live = pending.filter((b) => b.expiresAt.getTime() > at.getTime());
      if (live.length >= D.maxPendingBatches) throw new DomainError({ code: "gamedesign_pending_limit", message: `${live.length} batches already wait for the owner's answer (at most ${D.maxPendingBatches}); withdraw one or wait.`, details: { pending: live.length, max: D.maxPendingBatches } });
      const batchId = `gdb_${deps.generateHexId()}`;
      const row: StoredGamedesignVoiceBatch = {
        batchId,
        role: GAMEDESIGN_VOICE_ROLE,
        kind: args.kind,
        status: "pending_approval",
        requestId: args.requestId,
        requestHash,
        contentJson,
        contentHash,
        quoteJson: JSON.stringify(args.quote),
        note: args.note,
        createdAt: at,
        expiresAt: new Date(at.getTime() + D.pendingTtlMs),
        decidedAt: null,
        decidedBy: null,
        decisionComment: null,
        approvedHash: null,
        approvedCredits: null,
        pausedReason: null,
        failedReason: null,
        finishedAt: null,
        updatedAt: at,
      };
      const takes: StoredGamedesignVoiceTake[] = args.takes.map((t) => ({
        batchId,
        lineId: t.lineId,
        take: t.take,
        requestId: args.kind === "speech" ? takeRequestId(batchId, t.lineId, t.take) : null,
        jobId: null,
        voiceId: null,
        status: "pending",
        credits: t.credits,
        chargedCredits: null,
        errorCode: null,
        sentAt: null,
        updatedAt: at,
      }));
      if (!(await deps.store.insertBatch(row, takes))) throw new DomainError({ code: "gamedesign_batch_request_exists", message: `Request id ${args.requestId} was just used.`, details: { requestId: args.requestId } });
      return batchView(row, false);
    });
  }

  async function submitSpeech(raw: unknown) {
    const input = parseWithSchema(speechBatchInputSchema, raw, "voice batch");
    if (!input.dryRun) await deps.assertDeviceAvailable();
    const catalog = deps.speech.catalog();
    const model = input.model ?? catalog.defaultModel;
    if (!catalog.models.includes(model)) throw new DomainError({ code: "validation_failed", message: `${model} is not a speech model here (${catalog.models.join(", ")}).`, details: { field: "model" } });
    const outputFormat = input.outputFormat ?? catalog.outputFormats[0];
    if (!catalog.outputFormats.includes(outputFormat)) throw new DomainError({ code: "validation_failed", message: `${outputFormat} is not offered; mp3 formats only (${catalog.outputFormats.join(", ")}).`, details: { field: "outputFormat" } });
    const takesPerLine = input.takes ?? 1;
    if (input.seed !== undefined && input.seed !== null && input.seed + takesPerLine - 1 > MAX_SEED) {
      throw new DomainError({ code: "validation_failed", message: `Take n uses seed + n - 1; seed ${input.seed} with ${takesPerLine} takes goes over ${MAX_SEED}.`, details: { field: "seed", maxSeed: MAX_SEED } });
    }
    const limits = await deps.speech.limits();
    const approved = new Map((await deps.voices.list()).filter((v) => v.status === "approved" && v.providerVoiceId).map((v) => [v.voiceId, v]));
    const lines: GamedesignSpeechContent["lines"] = [];
    for (const line of input.lines) {
      const voice = approved.get(line.voiceId);
      if (!voice) throw new DomainError({ code: "voice_not_approved", message: `The voice ${line.voiceId} is not an approved voice of this role (gamedesign_voice_list).`, details: { lineId: line.lineId, voiceId: line.voiceId } });
      const characters = charCount(line.text);
      if (characters > L.maxLineChars) throw new DomainError({ code: "validation_failed", message: `Line ${line.lineId} is ${characters} characters; at most ${L.maxLineChars} per line.`, details: { lineId: line.lineId, characters, maxLineChars: L.maxLineChars } });
      if (characters > limits.maxCreditsPerJob) throw new DomainError({ code: "elevenlabs_limit_exceeded", message: `Line ${line.lineId} is ${characters} characters, over the per-job limit of ${limits.maxCreditsPerJob} (each take is one job).`, details: { limit: "per_job", lineId: line.lineId, chars: characters, limitChars: limits.maxCreditsPerJob } });
      lines.push({ lineId: line.lineId, voiceId: voice.voiceId, providerVoiceId: voice.providerVoiceId!, text: line.text, characters });
    }
    const totalTakes = lines.length * takesPerLine;
    const credits = lines.reduce((sum, l) => sum + l.characters, 0) * takesPerLine;
    if (totalTakes > L.maxTakes) throw tooLarge(`${totalTakes} takes; at most ${L.maxTakes} in one batch.`, { takes: totalTakes, maxTakes: L.maxTakes });
    if (credits > L.maxBatchCredits) throw tooLarge(`${credits} credits; at most ${L.maxBatchCredits} in one batch.`, { credits, maxBatchCredits: L.maxBatchCredits });
    const content: GamedesignSpeechContent = {
      schema: "gd-voice-batch/1",
      kind: "speech",
      model,
      outputFormat,
      voiceSettings: input.voiceSettings ?? null,
      seed: input.seed ?? null,
      takes: takesPerLine,
      lines,
    };
    const perVoice = new Map<string, GamedesignQuote["perVoice"][number]>();
    for (const line of lines) {
      const entry = perVoice.get(line.voiceId) ?? { voiceId: line.voiceId, name: approved.get(line.voiceId)!.name, lines: 0, characters: 0 };
      entry.lines += 1;
      entry.characters += line.characters * takesPerLine;
      perVoice.set(line.voiceId, entry);
    }
    const quote = quoteOf({ kind: "speech", lines: lines.length, takes: totalTakes, voices: perVoice.size, credits, perVoice: [...perVoice.values()], model, outputFormat, limits });
    const takes = lines.flatMap((l) => Array.from({ length: takesPerLine }, (_, i) => ({ lineId: l.lineId, take: i + 1, credits: l.characters })));
    return storeBatch({ kind: "speech", content, quote, takes, note: input.note || null, requestId: input.requestId ?? null, dryRun: input.dryRun === true, limits });
  }

  async function submitDesign(raw: unknown) {
    const input = parseWithSchema(designBatchInputSchema, raw, "voice design batch");
    if (!input.dryRun) await deps.assertDeviceAvailable();
    const catalog = deps.speech.catalog();
    for (let i = 0; i < input.voices.length; i += 1) {
      for (let j = 0; j < i; j += 1) {
        if (sameName(input.voices[i].name, input.voices[j].name)) throw new DomainError({ code: "validation_failed", message: `Two voices of the batch are named "${input.voices[i].name}".`, details: { name: input.voices[i].name } });
      }
    }
    const taken = (await deps.voices.list()).filter((v) => v.status !== "archived");
    for (const voice of input.voices) {
      const clash = taken.find((v) => sameName(v.name, voice.name));
      if (clash) throw new DomainError({ code: "voice_name_taken", message: `This role already has a voice named "${clash.name}".`, details: { name: voice.name } });
    }
    const limits = await deps.speech.limits();
    const voices: GamedesignDesignContent["voices"] = input.voices.map((v, i) => {
      const previewText = v.previewText ?? catalog.defaultPreviewText;
      return { designId: `d${i + 1}`, name: v.name, description: v.description, previewText, characters: charCount(previewText) };
    });
    for (const v of voices) {
      if (v.characters > limits.maxCreditsPerJob) throw new DomainError({ code: "elevenlabs_limit_exceeded", message: `The preview text of ${v.name} is ${v.characters} characters, over the per-job limit of ${limits.maxCreditsPerJob}.`, details: { limit: "per_job", lineId: v.designId, chars: v.characters, limitChars: limits.maxCreditsPerJob } });
    }
    const credits = voices.reduce((sum, v) => sum + v.characters, 0);
    const content: GamedesignDesignContent = { schema: "gd-voice-design/1", kind: "design", model: catalog.designModel, previews: L.designPreviews, voices };
    const quote = quoteOf({ kind: "design", lines: 0, takes: voices.length, voices: voices.length, credits, perVoice: voices.map((v) => ({ voiceId: null, name: v.name, lines: 0, characters: v.characters })), model: catalog.designModel, outputFormat: null, limits });
    return storeBatch({ kind: "design", content, quote, takes: voices.map((v) => ({ lineId: v.designId, take: 1, credits: v.characters })), note: input.note || null, requestId: input.requestId ?? null, dryRun: input.dryRun === true, limits });
  }

  // -- the owner's decision, withdraw, stop -------------------------------------------------------------------------------------

  const APPROVED_FAMILY: readonly string[] = ["approved", "rendering", "paused", "done", "done_with_errors", "stopped", "expired_unsent", "failed"];

  async function expirePending(row: StoredGamedesignVoiceBatch, at: Date): Promise<boolean> {
    return deps.store.updateBatch(row.batchId, { statuses: ["pending_approval"] }, { status: "expired", finishedAt: at, updatedAt: at });
  }

  function expiredError(batchId: string): DomainError {
    return new DomainError({ code: "gamedesign_batch_expired", message: `Batch ${batchId} expired before it was approved; the agent submits it again.`, details: { batchId } });
  }

  function invalidState(row: StoredGamedesignVoiceBatch, action: string): DomainError {
    return new DomainError({ code: "gamedesign_batch_invalid_state", message: `Batch ${row.batchId} is ${row.status}; it cannot be ${action} now.`, details: { batchId: row.batchId, status: row.status } });
  }

  async function audit(entry: GamedesignVoiceAuditEntry): Promise<void> {
    try {
      await deps.audit(entry);
    } catch (error) {
      log(`the ${entry.action} of ${entry.batchId} is stored but its audit entry failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function approve(batchId: string, raw: unknown, by: string) {
    const input = parseWithSchema(approveInputSchema, raw, "approval");
    await deps.assertDeviceAvailable();
    // No switch precondition (owner's Q7, 28.12): approved while ElevenLabs is off, the batch waits `paused` until it is back on.
    return deps.withLock(async () => {
      const row = await ownBatch(batchId);
      const at = now();
      if (APPROVED_FAMILY.includes(row.status)) return batchView(row, false); // a second «Одобрить» changes nothing
      if (row.status === "expired") throw expiredError(batchId);
      if (row.status !== "pending_approval") throw invalidState(row, "approved");
      if (row.expiresAt.getTime() <= at.getTime()) {
        await expirePending(row, at);
        throw expiredError(batchId);
      }
      // The screen's hash, and the stored content itself, must both still be the quoted batch.
      if (input.contentHash !== row.contentHash || sha256(row.contentJson) !== row.contentHash) {
        throw new DomainError({ code: "gamedesign_batch_changed", message: `Batch ${batchId} is not the content shown; reload it.`, details: { batchId } });
      }
      const credits = parseJson<GamedesignQuote>(row.quoteJson, {} as GamedesignQuote).credits;
      const set = { status: "approved", decidedAt: at, decidedBy: by, approvedHash: row.contentHash, approvedCredits: credits, updatedAt: at };
      if (!(await deps.store.updateBatch(batchId, { statuses: ["pending_approval"], contentHash: input.contentHash, expiresAfter: at }, set))) {
        const fresh = await ownBatch(batchId);
        if (APPROVED_FAMILY.includes(fresh.status)) return batchView(fresh, false);
        if (fresh.status === "expired" || fresh.expiresAt.getTime() <= at.getTime()) throw expiredError(batchId);
        throw invalidState(fresh, "approved");
      }
      await audit({ batchId, action: "approved", by, at: at.toISOString(), contentHash: row.contentHash, credits, comment: null });
      return batchView({ ...row, ...set }, false);
    });
  }

  async function reject(batchId: string, raw: unknown, by: string) {
    const input = parseWithSchema(rejectInputSchema, raw, "rejection");
    await deps.assertDeviceAvailable();
    return deps.withLock(async () => {
      const row = await ownBatch(batchId);
      const at = now();
      if (row.status === "rejected") return batchView(row, false);
      if (row.status === "expired") throw expiredError(batchId);
      if (row.status !== "pending_approval") throw invalidState(row, "rejected");
      if (row.expiresAt.getTime() <= at.getTime()) {
        await expirePending(row, at);
        throw expiredError(batchId);
      }
      const set = { status: "rejected", decidedAt: at, decidedBy: by, decisionComment: input.comment || null, finishedAt: at, updatedAt: at };
      if (!(await deps.store.updateBatch(batchId, { statuses: ["pending_approval"] }, set))) throw invalidState(await ownBatch(batchId), "rejected");
      await audit({ batchId, action: "rejected", by, at: at.toISOString(), contentHash: row.contentHash, credits: 0, comment: input.comment || null });
      return batchView({ ...row, ...set }, false);
    });
  }

  /** Cancels what was not sent: pending rows `cancelled`; queued jobs cancelled at ElevenLabs' module (a sent one finishes and counts). */
  async function cancelUnsent(batchId: string, at: Date): Promise<void> {
    for (const take of await deps.store.listTakes(batchId)) {
      const key = { batchId, lineId: take.lineId, take: take.take };
      if (take.status === "pending") await deps.store.updateTake(key, "pending", { status: "cancelled", chargedCredits: 0, updatedAt: at });
      else if (take.status === "created" && take.jobId) {
        let cancelled = false;
        try {
          cancelled = await deps.speech.cancelTake(take.jobId);
        } catch (error) {
          log(`take ${take.jobId} could not be cancelled: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (cancelled) await deps.store.updateTake(key, "created", { status: "cancelled", chargedCredits: 0, errorCode: "cancelled", updatedAt: at });
      }
    }
  }

  async function stopRunning(row: StoredGamedesignVoiceBatch, at: Date, status: "stopped" | "expired_unsent"): Promise<boolean> {
    if (!(await deps.store.updateBatch(row.batchId, { statuses: GAMEDESIGN_RUNNING_STATUSES }, { status, pausedReason: null, finishedAt: at, updatedAt: at }))) return false;
    await cancelUnsent(row.batchId, at);
    return true;
  }

  async function withdraw(raw: unknown) {
    const { batchId } = parseWithSchema(batchIdInputSchema, raw, "batch");
    await deps.assertDeviceAvailable();
    return deps.withLock(async () => {
      const row = await ownBatch(batchId);
      const at = now();
      if (row.status === "pending_approval") {
        if (!(await deps.store.updateBatch(batchId, { statuses: ["pending_approval"] }, { status: "withdrawn", finishedAt: at, updatedAt: at }))) throw invalidState(await ownBatch(batchId), "withdrawn");
      } else if ((GAMEDESIGN_RUNNING_STATUSES as readonly string[]).includes(row.status)) {
        if (!(await stopRunning(row, at, "stopped"))) throw invalidState(await ownBatch(batchId), "withdrawn");
      } else throw invalidState(row, "withdrawn");
      await audit({ batchId, action: "withdrawn", by: GAMEDESIGN_VOICE_ROLE, at: at.toISOString(), contentHash: row.contentHash, credits: 0, comment: null });
      return batchView(await ownBatch(batchId), false);
    });
  }

  async function stop(batchId: string, by: string) {
    await deps.assertDeviceAvailable();
    return deps.withLock(async () => {
      const row = await ownBatch(batchId);
      if (row.status === "stopped") return batchView(row, false);
      const at = now();
      if (!(GAMEDESIGN_RUNNING_STATUSES as readonly string[]).includes(row.status) || !(await stopRunning(row, at, "stopped"))) throw invalidState(await ownBatch(batchId), "stopped");
      await audit({ batchId, action: "stopped", by, at: at.toISOString(), contentHash: row.contentHash, credits: 0, comment: null });
      return batchView(await ownBatch(batchId), false);
    });
  }

  // -- the runner ----------------------------------------------------------------------------------------------------------------

  async function setBatch(row: StoredGamedesignVoiceBatch, set: Partial<StoredGamedesignVoiceBatch>): Promise<void> {
    if (row.status === set.status && (set.pausedReason === undefined || set.pausedReason === row.pausedReason)) return;
    if (await deps.store.updateBatch(row.batchId, { statuses: [row.status] }, { ...set, updatedAt: now() })) Object.assign(row, set);
  }

  /** Created speech takes follow their ElevenLabs job: done (charged), failed, or cancelled (never sent). */
  async function syncTakes(row: StoredGamedesignVoiceBatch, takes: StoredGamedesignVoiceTake[]): Promise<number> {
    let inFlight = 0;
    for (const take of takes) {
      if (take.status !== "created" || !take.jobId) continue;
      let job: Awaited<ReturnType<GamedesignSpeechPort["getTake"]>>;
      try {
        job = await deps.speech.getTake(take.jobId);
      } catch (error) {
        log(`take ${take.jobId} of ${row.batchId} could not be read: ${error instanceof Error ? error.message : String(error)}`);
        inFlight += 1;
        continue;
      }
      const key = { batchId: row.batchId, lineId: take.lineId, take: take.take };
      const at = now();
      if (SPEECH_TAKE_STATUSES_IN_FLIGHT.has(job.status)) inFlight += 1;
      else if (job.status === "done") {
        const set = { status: "done", chargedCredits: job.chargedCredits ?? take.credits, updatedAt: at };
        if (await deps.store.updateTake(key, "created", set)) Object.assign(take, set);
      } else {
        const set = job.notCharged && job.errorCode === "cancelled_by_owner" ? { status: "cancelled", chargedCredits: 0, errorCode: "cancelled", updatedAt: at } : { status: "failed", chargedCredits: job.notCharged ? 0 : null, errorCode: job.errorCode ?? "elevenlabs_unavailable", updatedAt: at };
        if (await deps.store.updateTake(key, "created", set)) Object.assign(take, set);
      }
    }
    return inFlight;
  }

  async function failBatch(row: StoredGamedesignVoiceBatch, reason: GamedesignFailedReason, at: Date): Promise<void> {
    if (await deps.store.updateBatch(row.batchId, { statuses: GAMEDESIGN_RUNNING_STATUSES }, { status: "failed", failedReason: reason, pausedReason: null, finishedAt: at, updatedAt: at })) {
      await cancelUnsent(row.batchId, at);
      log(`batch ${row.batchId} failed its integrity check (${reason}); nothing more is sent`);
    }
  }

  /** What may still be spent: charged + reserved + this take never exceeds the approved credits. */
  function committedCredits(takes: StoredGamedesignVoiceTake[]): number {
    return takes.reduce((sum, t) => sum + (["created", "sending", "done", "unknown_outcome"].includes(t.status) ? t.credits : 0), 0);
  }

  function capPause(limits: Limits, credits: number): GamedesignPausedReason | null {
    if (credits > limits.maxCreditsPerJob) return "per_job";
    if (limits.todayCredits + credits > limits.maxCreditsPerDay) return "per_day";
    if (limits.monthUsedCredits + credits > limits.monthLimitCredits) return "per_month";
    return null;
  }

  /** `budget.inFlight`: the ROLE's takes queued or running across all its batches (≤ 2 together, not per batch). */
  async function renderSpeech(row: StoredGamedesignVoiceBatch, content: GamedesignSpeechContent, takes: StoredGamedesignVoiceTake[], budget: { inFlight: number }): Promise<GamedesignPausedReason | null> {
    const limits = await deps.speech.limits();
    const precondition = preconditionRefusal(limits);
    if (precondition) return PAUSE_CODES[precondition.code];
    const voices = new Map((await deps.voices.list()).map((v) => [v.voiceId, v]));
    const order = new Map(content.lines.map((l, i) => [l.lineId, i]));
    const pending = takes.filter((t) => t.status === "pending" && t.take >= 1 && t.take <= content.takes).sort((a, b) => (order.get(a.lineId) ?? 0) - (order.get(b.lineId) ?? 0) || a.take - b.take);
    for (const take of pending) {
      if (budget.inFlight >= R.maxRoleInFlight) return null;
      if (limits.activeJobs >= limits.maxActiveJobs - R.slotsLeftToOthers) return budget.inFlight === 0 ? "active_jobs" : null;
      const line = content.lines.find((l) => l.lineId === take.lineId);
      const key = { batchId: row.batchId, lineId: take.lineId, take: take.take };
      const at = now();
      if (!line || take.credits !== line.characters || take.credits !== charCount(line.text) || committedCredits(takes) + take.credits > (row.approvedCredits ?? 0)) {
        await failBatch(row, "gamedesign_quote_mismatch", at);
        return null;
      }
      const voice = voices.get(line.voiceId);
      if (!voice || voice.status !== "approved" || voice.providerVoiceId !== line.providerVoiceId) {
        if (await deps.store.updateTake(key, "pending", { status: "failed", chargedCredits: 0, errorCode: "gamedesign_voice_changed", updatedAt: at })) take.status = "failed";
        continue;
      }
      const cap = capPause(limits, take.credits);
      if (cap) return cap;
      let created: { jobId: string; replayed: boolean };
      try {
        created = await deps.speech.createTake({ requestId: take.requestId ?? takeRequestId(row.batchId, take.lineId, take.take), voiceId: line.voiceId, providerVoiceId: line.providerVoiceId, text: line.text, model: content.model, outputFormat: content.outputFormat, voiceSettings: content.voiceSettings, seed: content.seed === undefined || content.seed === null ? content.seed : content.seed + take.take - 1 });
      } catch (error) {
        if (!isDomainError(error)) throw error;
        if (error.code === "elevenlabs_limit_exceeded") {
          const limit = String((error.details as Record<string, unknown> | undefined)?.limit ?? "per_day");
          return (["per_job", "per_day", "per_month", "active_jobs"].includes(limit) ? limit : "per_day") as GamedesignPausedReason;
        }
        if (PAUSE_CODES[error.code]) return PAUSE_CODES[error.code];
        if (error.code === "voice_not_approved" || error.code === "elevenlabs_request_exists") {
          const errorCode = error.code === "voice_not_approved" ? "gamedesign_voice_changed" : error.code;
          if (await deps.store.updateTake(key, "pending", { status: "failed", chargedCredits: 0, errorCode, updatedAt: at })) take.status = "failed";
          continue;
        }
        if (PERMANENT_TAKE_CODES.has(error.code)) {
          // createJob throws before it inserts anything: the take is final (charged 0), the next take goes on.
          if (await deps.store.updateTake(key, "pending", { status: "failed", chargedCredits: 0, errorCode: error.code, updatedAt: at })) take.status = "failed";
          log(`take ${key.lineId}/${key.take} of ${row.batchId} failed: ${error.code} ${error.message}`);
          continue;
        }
        // Anything else (a folder, the module): the take stays pending; its request id makes the retry safe.
        log(`take ${key.lineId}/${key.take} of ${row.batchId} not created yet: ${error.code} ${error.message}`);
        return null;
      }
      if (await deps.store.updateTake(key, "pending", { status: "created", jobId: created.jobId, updatedAt: at })) {
        take.status = "created";
        take.jobId = created.jobId;
      }
      budget.inFlight += 1;
      limits.activeJobs += 1;
      limits.todayCredits += take.credits;
      limits.monthUsedCredits += take.credits;
    }
    return null;
  }

  /** One voice of a design batch claimed for its inline call (made OUTSIDE the module lock by `designOutsideLock`). */
  type DesignCall = { key: { batchId: string; lineId: string; take: number }; credits: number; voice: { name: string; description: string; previewText: string } };
  type DesignOutcome = { ok: true; voiceId: string; jobId: string | null } | { ok: false; error: unknown };

  /**
   * Under the module lock: checks the next pending voice and claims it (`pending → sending`, ADR 0053's send rule) -- the call itself
   * is the caller's, outside the lock (risk (a): a design call may take up to 270 s). `mayClaim` false: another design call of this
   * process is in flight, so this batch's voices wait for the next step (design calls stay one at a time).
   */
  async function renderDesign(row: StoredGamedesignVoiceBatch, content: GamedesignDesignContent, takes: StoredGamedesignVoiceTake[], mayClaim: boolean): Promise<{ pause: GamedesignPausedReason | null; call: DesignCall | null }> {
    const limits = await deps.speech.limits();
    const precondition = preconditionRefusal(limits);
    if (precondition) return { pause: PAUSE_CODES[precondition.code], call: null };
    for (const take of takes.filter((t) => t.status === "pending")) {
      const voice = content.voices.find((v) => v.designId === take.lineId);
      const key = { batchId: row.batchId, lineId: take.lineId, take: take.take };
      const at = now();
      if (!voice || take.credits !== voice.characters || take.credits !== charCount(voice.previewText) || committedCredits(takes) + take.credits > (row.approvedCredits ?? 0)) {
        await failBatch(row, "gamedesign_quote_mismatch", at);
        return { pause: null, call: null };
      }
      const cap = capPause(limits, take.credits);
      if (cap) return { pause: cap, call: null };
      // A name taken meanwhile fails this voice before any call (the registry would refuse it too, before paying).
      if ((await deps.voices.list()).some((v) => v.status !== "archived" && sameName(v.name, voice.name))) {
        if (await deps.store.updateTake(key, "pending", { status: "failed", chargedCredits: 0, errorCode: "voice_name_taken", updatedAt: at })) take.status = "failed";
        continue;
      }
      if (!mayClaim) return { pause: null, call: null };
      // ADR 0053's send rule: the row is claimed BEFORE the inline call; a claim found later is an unknown outcome, never re-sent.
      if (!(await deps.store.updateTake(key, "pending", { status: "sending", sentAt: at, updatedAt: at }))) continue;
      take.status = "sending";
      return { pause: null, call: { key, credits: take.credits, voice: { name: voice.name, description: voice.description, previewText: voice.previewText } } };
    }
    return { pause: null, call: null };
  }

  const isRunning = (status: string) => (GAMEDESIGN_RUNNING_STATUSES as readonly string[]).includes(status);

  /**
   * Under the module lock again, after the call: stores its outcome (conditional on the claim), then -- re-reading the batch, which
   * the owner may have stopped or which may have expired meanwhile -- claims the batch's next voice, or settles the batch. Answers the
   * next claimed call, or null.
   */
  async function recordDesign(call: DesignCall, outcome: DesignOutcome): Promise<DesignCall | null> {
    const { key } = call;
    if (outcome.ok) {
      await deps.store.updateTake(key, "sending", { status: "done", voiceId: outcome.voiceId, jobId: outcome.jobId, chargedCredits: call.credits, updatedAt: now() });
    } else {
      const { error } = outcome;
      const code = isDomainError(error) ? error.code : "elevenlabs_unavailable";
      const details = isDomainError(error) ? (error.details as Record<string, unknown> | undefined) : undefined;
      if (code === "elevenlabs_limit_exceeded" || PAUSE_CODES[code]) {
        // Refused by the caps or the switch before anything was sent: the voice waits for its turn again -- unless the batch was
        // stopped (or ran out of time) meanwhile: then it is cancelled, never left pending in a finished batch.
        const row = await deps.store.getBatch(key.batchId);
        if (row && isRunning(row.status)) {
          await deps.store.updateTake(key, "sending", { status: "pending", sentAt: null, updatedAt: now() });
          const limit = String(details?.limit ?? "per_day");
          const reason = PAUSE_CODES[code] ?? ((["per_job", "per_day", "per_month", "active_jobs"].includes(limit) ? limit : "per_day") as GamedesignPausedReason);
          await setBatch(row, { status: "paused", pausedReason: reason });
        } else {
          await deps.store.updateTake(key, "sending", { status: "cancelled", sentAt: null, chargedCredits: 0, errorCode: "cancelled", updatedAt: now() });
        }
        return null;
      }
      const notSent = code === "voice_name_taken" || code === "validation_failed" || details?.outcome === "not_sent";
      const status = notSent || details?.outcome === "answered" ? "failed" : "unknown_outcome";
      await deps.store.updateTake(key, "sending", { status, errorCode: code, chargedCredits: notSent ? 0 : null, updatedAt: now() });
      log(`design ${key.lineId} of ${key.batchId}: ${status} (${code})`);
    }
    const row = await deps.store.getBatch(key.batchId);
    if (!row || !isRunning(row.status)) return null; // stopped, expired or failed meanwhile: nothing more is sent
    return runBatch(row, await deps.store.listTakes(row.batchId), { inFlight: 0 }, true);
  }

  /** In this process, a design call is in flight (claimed under the lock, made outside it): the next one waits for it. */
  let designing = false;

  /**
   * Risk (a) of stage 3: a design batch's inline calls (up to 5 × 270 s) run OUTSIDE the module lock -- claimed under it, called
   * without it, recorded under it again -- so the owner's approve / reject / stop and the role's submit / pick / withdraw never wait
   * behind a design call. One voice after another, each claimed right before its own call.
   */
  async function designOutsideLock(first: DesignCall): Promise<void> {
    let call: DesignCall | null = first;
    try {
      while (call) {
        const current: DesignCall = call;
        let outcome: DesignOutcome;
        try {
          const designed = await deps.voices.design(current.voice);
          outcome = { ok: true, voiceId: designed.voiceId, jobId: designed.jobId };
        } catch (error) {
          outcome = { ok: false, error };
        }
        call = await deps.withLock(async () => {
          const next = await recordDesign(current, outcome);
          if (!next) designing = false;
          return next;
        });
      }
    } catch (error) {
      // A store failure: a claim left `sending` becomes an unknown outcome at a later step (never sent again).
      designing = false;
      log(`design step failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function finishIfDone(row: StoredGamedesignVoiceBatch, takes: StoredGamedesignVoiceTake[]): Promise<void> {
    if (takes.some((t) => ["pending", "sending", "created"].includes(t.status))) return;
    const at = now();
    const status = takes.every((t) => t.status === "done") ? "done" : "done_with_errors";
    if (await deps.store.updateBatch(row.batchId, { statuses: GAMEDESIGN_RUNNING_STATUSES }, { status, pausedReason: null, finishedAt: at, updatedAt: at })) row.status = status;
  }

  /** Follows a batch's sent takes; answers its takes and how many of them are still queued or running at ElevenLabs. */
  async function prepareBatch(row: StoredGamedesignVoiceBatch): Promise<{ takes: StoredGamedesignVoiceTake[]; inFlight: number }> {
    const takes = await deps.store.listTakes(row.batchId);
    const inFlight = row.kind === "speech" ? await syncTakes(row, takes) : 0;
    return { takes, inFlight };
  }

  /** Advances one batch under the module lock; answers the design call it claimed (made outside the lock by the caller), or null. */
  async function runBatch(row: StoredGamedesignVoiceBatch, takes: StoredGamedesignVoiceTake[], budget: { inFlight: number }, mayClaimDesign = false): Promise<DesignCall | null> {
    const at = now();
    // A design claim older than the call window (or found at a start, `recoverOnStart`) is never sent again.
    for (const take of takes.filter((t) => t.status === "sending" && (!t.sentAt || at.getTime() - t.sentAt.getTime() >= R.designCallWindowMs))) {
      if (await deps.store.updateTake({ batchId: row.batchId, lineId: take.lineId, take: take.take }, "sending", { status: "unknown_outcome", errorCode: "unknown_outcome", updatedAt: at })) take.status = "unknown_outcome";
    }
    if (!isRunning(row.status)) return null; // settling: only its sent takes are followed
    if (row.decidedAt && at.getTime() >= row.decidedAt.getTime() + D.renderWindowMs) {
      await stopRunning(row, at, "expired_unsent");
      return null;
    }
    // The stored content must still be exactly what the owner approved.
    if (!row.approvedHash || row.contentHash !== row.approvedHash || sha256(row.contentJson) !== row.approvedHash) {
      await failBatch(row, "gamedesign_batch_changed", at);
      return null;
    }
    const content = parseJson<GamedesignBatchContent | null>(row.contentJson, null);
    if (!content || content.kind !== row.kind) {
      await failBatch(row, "gamedesign_batch_changed", at);
      return null;
    }
    let pause: GamedesignPausedReason | null;
    let call: DesignCall | null = null;
    if (content.kind === "speech") pause = await renderSpeech(row, content, takes, budget);
    else ({ pause, call } = await renderDesign(row, content, takes, mayClaimDesign));
    if (!isRunning(row.status)) return call;
    const fresh = await deps.store.getBatch(row.batchId);
    if (!fresh || !isRunning(fresh.status)) return call;
    const freshTakes = await deps.store.listTakes(row.batchId);
    if (!pause) await finishIfDone(fresh, freshTakes); // a claimed voice is `sending`: not finished
    if (!isRunning(fresh.status)) return call;
    if (pause) await setBatch(fresh, { status: "paused", pausedReason: pause });
    else if (fresh.status !== "rendering" || fresh.pausedReason) await setBatch(fresh, { status: "rendering", pausedReason: null });
    return call;
  }

  /** One runner step: expire unanswered batches, then advance every approved one (and follow the takes of stopped ones). */
  async function tick(): Promise<{ batches: number }> {
    const step = await deps.withLock(async () => {
      const at = now();
      for (const row of await deps.store.listBatches({ role: GAMEDESIGN_VOICE_ROLE, statuses: ["pending_approval"], limit: 1000 })) {
        if (row.expiresAt.getTime() <= at.getTime()) await expirePending(row, at);
      }
      const rows = await deps.store.listBatches({ role: GAMEDESIGN_VOICE_ROLE, statuses: [...GAMEDESIGN_RUNNING_STATUSES, ...GAMEDESIGN_SETTLING_STATUSES], limit: 200 });
      // The role's in-flight cap holds across ALL its batches; the oldest approval is served first.
      rows.sort((a, b) => (a.decidedAt?.getTime() ?? 0) - (b.decidedAt?.getTime() ?? 0));
      const prepared = new Map<string, { takes: StoredGamedesignVoiceTake[]; inFlight: number }>();
      for (const row of rows) {
        try {
          prepared.set(row.batchId, await prepareBatch(row));
        } catch (error) {
          log(`batch ${row.batchId} takes could not be followed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      // Settling batches (stopped / failed / expired_unsent) are followed only while a sent take is still open.
      for (const row of rows) {
        if (!(GAMEDESIGN_SETTLING_STATUSES as readonly string[]).includes(row.status)) continue;
        const open = prepared.get(row.batchId)?.takes.some((t) => t.status === "created" || t.status === "sending");
        if (!open) prepared.delete(row.batchId);
      }
      const budget = { inFlight: [...prepared.values()].reduce((sum, p) => sum + p.inFlight, 0) };
      let call: DesignCall | null = null;
      for (const row of rows) {
        const ready = prepared.get(row.batchId);
        if (!ready) continue;
        try {
          const claimed = await runBatch(row, ready.takes, budget, !designing && !call);
          if (claimed) {
            call = claimed;
            designing = true;
          }
        } catch (error) {
          log(`batch ${row.batchId} step failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return { batches: rows.length, call };
    });
    // Outside the lock: the claimed voice's inline call (and the batch's next voices, each claimed under the lock in turn).
    if (step.call) await designOutsideLock(step.call);
    return { batches: step.batches };
  }

  /** At a server start: a design claim left `sending` by the previous process is an unknown outcome (never sent again). */
  async function recoverOnStart(): Promise<{ unknown: number }> {
    return deps.withLock(async () => {
      let unknown = 0;
      const at = now();
      for (const row of await deps.store.listBatches({ role: GAMEDESIGN_VOICE_ROLE, statuses: [...GAMEDESIGN_RUNNING_STATUSES, ...GAMEDESIGN_SETTLING_STATUSES], limit: 1000 })) {
        for (const take of await deps.store.listTakes(row.batchId)) {
          if (take.status === "sending" && (await deps.store.updateTake({ batchId: row.batchId, lineId: take.lineId, take: take.take }, "sending", { status: "unknown_outcome", errorCode: "unknown_outcome", updatedAt: at }))) unknown += 1;
        }
      }
      return { unknown };
    });
  }

  // -- reads ---------------------------------------------------------------------------------------------------------------------

  function roleVoiceView(v: GamedesignRoleVoice) {
    return {
      voiceId: v.voiceId,
      name: v.name,
      description: v.description,
      status: v.status,
      model: v.model,
      previews: v.previews.map((p) => ({ previewId: p.previewId, fileName: p.file.split("/").pop() ?? p.file, mimeType: p.mimeType, bytes: p.bytes, sha256: p.sha256, durationSeconds: p.durationSeconds })),
      approvedPreviewId: v.approvedPreviewId,
      createdAt: v.createdAt,
    };
  }

  async function savedVoiceCount(voices: GamedesignRoleVoice[]): Promise<number> {
    // A voice saved at ElevenLabs keeps its account slot even when archived here (the owner deletes it there).
    return voices.filter((v) => v.providerVoiceId).length;
  }

  return {
    async getStatus() {
      const [limits, voices, pending] = await Promise.all([deps.speech.limits(), deps.voices.list(), deps.store.listBatches({ role: GAMEDESIGN_VOICE_ROLE, statuses: ["pending_approval"], limit: 1000 })]);
      const catalog = deps.speech.catalog();
      const at = now();
      return {
        elevenlabsEnabled: limits.elevenlabsEnabled,
        keyConfigured: limits.keyConfigured,
        limits: { maxCreditsPerJob: limits.maxCreditsPerJob, maxCreditsPerDay: limits.maxCreditsPerDay, maxCreditsPerMonth: limits.monthLimitCredits, maxActiveJobs: limits.maxActiveJobs },
        used: { todayCredits: limits.todayCredits, monthCredits: limits.monthUsedCredits, activeJobs: limits.activeJobs },
        month: { limitCredits: limits.monthLimitCredits, usedCredits: limits.monthUsedCredits, leftCredits: Math.max(0, limits.monthLimitCredits - limits.monthUsedCredits), resetAt: limits.monthResetAt },
        role: { voices: await savedVoiceCount(voices), maxVoices: D.maxRoleVoices, pendingBatches: pending.filter((b) => b.expiresAt.getTime() > at.getTime()).length, maxPendingBatches: D.maxPendingBatches },
        batchLimits: { maxLines: L.maxLines, maxTakes: L.maxTakesPerLine, maxTakesPerBatch: L.maxTakes, maxLineChars: L.maxLineChars, maxBatchCredits: L.maxBatchCredits },
        models: catalog.models,
        defaultModel: catalog.defaultModel,
        outputFormats: catalog.outputFormats,
      };
    },

    async listVoices(raw: unknown) {
      const input = parseWithSchema(listVoicesInputSchema, raw ?? {}, "voice list");
      const voices = (await deps.voices.list()).filter((v) => (input.status ? v.status === input.status : v.status !== "archived"));
      return { voices: voices.map(roleVoiceView) };
    },

    submitSpeech,
    submitDesign,

    /** The role picks one preview of its draft voice (free in credits; one account voice slot), under the role's ceiling. */
    async pick(raw: unknown) {
      const input = parseWithSchema(pickInputSchema, raw, "voice pick");
      await deps.assertDeviceAvailable();
      return deps.withLock(async () => {
        const voices = await deps.voices.list();
        const voice = voices.find((v) => v.voiceId === input.voiceId);
        if (!voice) throw new DomainError({ code: "voice_not_found", message: `No voice ${input.voiceId} of this role.`, details: { voiceId: input.voiceId } });
        if (voice.status !== "draft") throw new DomainError({ code: "voice_invalid_state", message: `Voice ${voice.voiceId} is ${voice.status}; only a draft is picked.`, details: { voiceId: voice.voiceId, status: voice.status } });
        // Saving is free in credits but it is the role's ElevenLabs work: the owner's ElevenLabs switch and key apply too.
        const precondition = preconditionRefusal(await deps.speech.limits());
        if (precondition) throw new DomainError(precondition);
        const saved = await savedVoiceCount(voices);
        if (saved >= D.maxRoleVoices) throw new DomainError({ code: "gamedesign_voice_slots_ceiling", message: `This role already saved ${saved} voices (the limit is ${D.maxRoleVoices} voices, archived ones included); only the owner can change it, ask him.`, details: { voices: saved, maxVoices: D.maxRoleVoices } });
        return { voice: roleVoiceView(await deps.voices.pick({ voiceId: input.voiceId, previewId: input.previewId })) };
      });
    },

    async getBatch(raw: unknown) {
      const { batchId } = parseWithSchema(batchIdInputSchema, raw, "batch");
      return batchView(await ownBatch(batchId), true);
    },

    async listBatches(raw: unknown) {
      const input = parseWithSchema(listBatchesInputSchema, raw ?? {}, "batch list");
      const rows = await deps.store.listBatches({ role: GAMEDESIGN_VOICE_ROLE, ...(input.status ? { statuses: [input.status] } : {}), limit: input.limit ?? 20 });
      return { batches: await Promise.all(rows.map(async (row) => (await batchView(row, false)).batch)) };
    },

    withdraw,

    // -- the owner only (Web UI routes, stage 4) ----------------------------------------------------------------------------------
    /** The full batch for the owner's screen: the stored lines and voices (names), the quote and the hash he approves. */
    async ownerGetBatch(batchId: string) {
      const row = await ownBatch(batchId);
      const content = parseJson<GamedesignBatchContent | null>(row.contentJson, null);
      const names = new Map((await deps.voices.list()).map((v) => [v.voiceId, v.name]));
      const lines = content?.kind === "speech" ? content.lines.map((l) => ({ lineId: l.lineId, voiceId: l.voiceId, voiceName: names.get(l.voiceId) ?? null, text: l.text, characters: l.characters })) : [];
      const voices = content?.kind === "design" ? content.voices.map((v) => ({ designId: v.designId, name: v.name, description: v.description, previewText: v.previewText, characters: v.characters })) : [];
      return { ...(await batchView(row, true)), lines, voices, settings: content?.kind === "speech" ? { model: content.model, outputFormat: content.outputFormat, voiceSettings: content.voiceSettings, seed: content.seed, takes: content.takes } : { model: content?.model ?? null } };
    },
    approve,
    reject,
    stop,

    // -- the runner (the server's loop, stage 3) ----------------------------------------------------------------------------------
    tick,
    recoverOnStart,
  };
}

export type GamedesignVoiceServices = ReturnType<typeof createGamedesignVoiceServices>;

/** The role's surface (its MCP endpoint only): no decision, no stop, no runner. */
export function gamedesignVoiceRoleSurface(service: GamedesignVoiceServices) {
  const { getStatus, listVoices, submitSpeech, submitDesign, pick, getBatch, listBatches, withdraw } = service;
  return { getStatus, listVoices, submitSpeech, submitDesign, pick, getBatch, listBatches, withdraw };
}

/** The owner's surface (the Web UI's routes only): the decision and stop (no switch of its own: the ElevenLabs switch, Q7). */
export function gamedesignVoiceOwnerSurface(service: GamedesignVoiceServices) {
  const { listBatches, ownerGetBatch, approve, reject, stop, getStatus, listVoices } = service;
  return { listBatches, getBatch: ownerGetBatch, approve, reject, stop, getStatus, listVoices };
}

export type GamedesignVoiceRoleSurface = ReturnType<typeof gamedesignVoiceRoleSurface>;
export type GamedesignVoiceOwnerSurface = ReturnType<typeof gamedesignVoiceOwnerSurface>;
