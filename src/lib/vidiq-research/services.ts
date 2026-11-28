import { createHash } from "node:crypto";
import type { DeviceSecretSlot } from "@/lib/device-secrets";
import { DomainError, isDomainError } from "@/lib/shared-domain";
import {
  costRuleOf,
  pinnedCostsOf,
  pinnedInputSchemaWithoutUserGoal,
  structuredBodyOf,
  VIDIQ_ALLOWED_TOOLS,
  VIDIQ_CONTRACT_DATE,
  VIDIQ_TOOL_TTL_SECONDS,
  type LiveCheckedCall,
  type VidiqBalance,
  type VidiqDriftReport,
  type VidiqGateway,
  type VidiqToolName,
} from "@/lib/vidiq-gateway";
import {
  VIDIQ_BALANCE_MAX_AGE_MS,
  VIDIQ_DEFAULT_MONTHLY_BUDGET,
  VIDIQ_MAX_MONTHLY_BUDGET,
  VIDIQ_PENDING_STALE_MS,
  VIDIQ_RECENT_LEDGER_ROWS,
  VIDIQ_SOURCE_LABEL,
  type VidiqBalanceSnapshot,
  type VidiqBudgetView,
  type VidiqCacheRow,
  type VidiqCaller,
  type VidiqCallResult,
  type VidiqEnvelope,
  type VidiqKeyView,
  type VidiqLedgerRow,
  type VidiqPreview,
  type VidiqProducerBalanceView,
  type VidiqStatusView,
  type VidiqStore,
  type VidiqToolsView,
} from "./contracts";
import { callInputSchema, callRequestSchema, parseInput, pollInputSchema, previewInputSchema, producerBalanceInputSchema, saveKeyInputSchema, updateSettingsInputSchema } from "./schemas";

// ---------------------------------------------------------------------------
// BL-278 (ADR 0077 decisions 3, 5 and 7, VIDIQ_INTEGRATION_PLAN.md §5 stage 1): the services. The call order of a vidIQ call, under
// one lock per process (the caller passes the lock; production keeps it on `globalThis`):
//   1 switch, 2 key, 3 allowlist and argument checks (no network; a job id must be one this ledger recorded), 4 cache (stage 2),
//   5 live drift check (and an earlier overcharge), 6 stated cost, 7 preflight (budget left in the period, then the account balance,
//   re-read free when older than 10 minutes), 8 a `pending` row at the stated cost, 9 the gateway call (the call step 5 passed,
//   never listed again), 10 the row updated with vidIQ's `_credits.used` and the outcome, 11 a free balance read recorded as
//   `balance_after` (it also settles an error vidIQ answered: an unchanged balance means it charged nothing).
// ADR 0077 amendment 1: `pending` rows older than 15 minutes (a process that ended mid-call) become `unknown` before the status or
// a call reads the ledger; an overcharge blocks its tool only until the owner acknowledges it (`vidiq_overcharge_ack_at`).
// A paid call is never retried. Logs carry fixed text and error codes only, never a key, an argument or a vidIQ answer.
// ---------------------------------------------------------------------------

export type VidiqSecretSlot = Pick<DeviceSecretSlot, "state" | "info" | "readWithVersion" | "write" | "clear" | "setStatus">;
export type VidiqGatewayPort = Pick<VidiqGateway, "checkStaticCall" | "checkLive" | "callChecked" | "balance" | "listToolsChecked">;

export type VidiqResearchDeps = {
  store: VidiqStore;
  secret: VidiqSecretSlot;
  gateway: VidiqGatewayPort;
  clock: { now(): Date };
  withLock: <T>(run: () => Promise<T>) => Promise<T>;
  log?: (line: string) => void;
};

/** A FIFO lock: one holder at a time. */
export function serialLock() {
  let tail: Promise<unknown> = Promise.resolve();
  return function withLock<T>(run: () => Promise<T>): Promise<T> {
    const result = tail.then(run, run);
    tail = result.catch(() => undefined);
    return result;
  };
}

// ---------------------------------------------------------------------------
// Stage 2 (VIDIQ_INTEGRATION_PLAN.md §5 stage 2, ADR 0077 decisions 6 and 8): step 4 is the cache -- a fresh answer for the same tool
// and canonical arguments is served at 0 credits with a `cache_hit` row, before the drift check, maxCredits and the budget (nothing is
// sent); `refresh` skips it. The caller's `maxCredits` is checked after the stated cost and before the budget. The per-process lock
// makes identical calls single-flight: the second waits for the first and is then a cache hit (a failed first call caches nothing, so
// the second is sent; `refresh: true` is never single-flight); an identical call while its job runs is answered with that job. A
// started job (comment_insights) leaves a placeholder row keyed by its job id, holding the starting call's canonical arguments; a poll
// that reports `completed` stores the job's result under the starting call's key. vidIQ's answers are untrusted third-party
// data under `data`, behind the source label, never instructions.
// ---------------------------------------------------------------------------

const DRIFT_CODES = new Set(["vidiq_tool_not_allowed", "vidiq_tool_missing", "vidiq_schema_drift", "vidiq_args_invalid", "vidiq_cost_changed", "vidiq_annotation_drift", "vidiq_canonical_id_required", "vidiq_job_unknown"]);

/** Canonical JSON for the argument hash: sorted keys, null/undefined/empty strings and `userGoal` dropped. */
export function canonicalArgs(value: unknown, top = true): unknown {
  if (Array.isArray(value)) return value.map((v) => canonicalArgs(v, false));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v === null || v === undefined || v === "" || (top && key === "userGoal")) continue;
      out[key] = canonicalArgs(v, false);
    }
    return out;
  }
  return value;
}

/** The canonical JSON text of a call's arguments (the ledger hash and the cache key are both made from it). */
export function canonicalArgsText(args: unknown): string {
  try {
    return JSON.stringify(canonicalArgs(args ?? {})) ?? "null";
  } catch {
    return "unserializable";
  }
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export function argsSha256(args: unknown): string {
  return sha256(canonicalArgsText(args));
}

/** Stage 2 (plan §5 "Cache"): SHA-256 of the tool and the canonical JSON of its arguments (`userGoal` and empty values dropped). */
export function vidiqCacheKey(tool: string, args: unknown): string {
  return sha256(`${tool}\n${canonicalArgsText(args)}`);
}

/** A started job's placeholder row: keyed by its job id, so it never replaces the call's cached answer and one job settles only its own. */
export function jobPlaceholderKey(mcpJobId: string): string {
  return sha256(`job\n${mcpJobId}`);
}

/** ADR 0077 decision 6: no cache row lives past 30 days, whatever its TTL. */
export const VIDIQ_CACHE_MAX_SECONDS = 30 * 24 * 60 * 60;

/** A tool's cache TTL in ms (capped at 30 days), or null for a tool never cached (balance, job_poll). */
function cacheTtlMs(tool: VidiqToolName | string): number | null {
  const ttl = (VIDIQ_TOOL_TTL_SECONDS as Record<string, number | null | undefined>)[tool];
  return typeof ttl === "number" ? Math.min(ttl, VIDIQ_CACHE_MAX_SECONDS) * 1000 : null;
}

/** vidIQ's answer body without its `_credits` bookkeeping (creditsSpent is the authoritative number); `_meta` is never kept. */
function answerData(result: Parameters<typeof structuredBodyOf>[0]): unknown {
  const body = structuredBodyOf(result);
  if (!body) return { content: Array.isArray(result.content) ? result.content : [] };
  return withoutCredits(body);
}

function withoutCredits(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const copy = { ...(value as Record<string, unknown>) };
  delete copy._credits;
  return copy;
}

type CallOptions = { refresh?: boolean; maxCredits?: number };

/** `date` plus `months` calendar months in UTC, the day clamped to the target month's length. */
function addMonthsUtc(date: Date, months: number): Date {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth() + months;
  const target = new Date(Date.UTC(y, m, 1, date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds()));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(date.getUTCDate(), lastDay));
  return target;
}

export function createVidiqResearchServices(deps: VidiqResearchDeps) {
  const now = () => deps.clock.now();
  const log = (line: string) => deps.log?.(line);

  // ---- settings and the snapshot ------------------------------------------------------------------------------------------

  async function isEnabled(): Promise<boolean> {
    return (await deps.store.getSetting("vidiq_enabled")) === "true";
  }

  async function monthlyBudget(): Promise<number> {
    const stored = await deps.store.getSetting("vidiq_monthly_budget_credits");
    const value = stored === null ? NaN : Number(stored);
    return Number.isInteger(value) && value >= 0 && value <= VIDIQ_MAX_MONTHLY_BUDGET ? value : VIDIQ_DEFAULT_MONTHLY_BUDGET;
  }

  /** The stored snapshot when it was read with the key stored now; null otherwise. */
  async function snapshot(): Promise<VidiqBalanceSnapshot | null> {
    const raw = await deps.store.getSetting("vidiq_balance_snapshot");
    if (!raw) return null;
    let parsed: VidiqBalanceSnapshot;
    try {
      parsed = JSON.parse(raw) as VidiqBalanceSnapshot;
    } catch {
      return null;
    }
    if (typeof parsed?.totalCredits !== "number" || typeof parsed.renewableResetsAt !== "string" || typeof parsed.readAt !== "string") return null;
    const info = await deps.secret.info();
    return info && info.version === parsed.keyVersion ? parsed : null;
  }

  async function storeSnapshot(balance: VidiqBalance, keyVersion: string, readAt: Date): Promise<VidiqBalanceSnapshot> {
    const value: VidiqBalanceSnapshot = {
      type: balance.type,
      planName: balance.planName,
      totalCredits: balance.totalCredits,
      renewableCredits: balance.renewableCredits,
      maxRenewableCredits: balance.maxRenewableCredits,
      renewableResetsAt: balance.renewableResetsAt,
      addOnCredits: balance.addOnCredits,
      maxAddOnCredits: balance.maxAddOnCredits,
      readAt: readAt.toISOString(),
      keyVersion,
    };
    await deps.store.setSetting("vidiq_balance_snapshot", JSON.stringify(value));
    return value;
  }

  // ---- the period and the budget (Q5: vidIQ's own renewal cycle) ---------------------------------------------------------

  function periodOf(at: Date, snap: VidiqBalanceSnapshot | null): { start: Date; end: Date } {
    if (!snap) {
      const start = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
      return { start, end: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1)) };
    }
    let end = new Date(snap.renewableResetsAt);
    for (let i = 0; i < 120 && end.getTime() <= at.getTime(); i++) end = addMonthsUtc(end, 1);
    let start = addMonthsUtc(end, -1);
    for (let i = 0; i < 120 && start.getTime() > at.getTime(); i++) {
      end = start;
      start = addMonthsUtc(end, -1);
    }
    return { start, end };
  }

  /** Every row of the period counts vidIQ's `_credits.used` where known, its stated cost where not yet known. */
  async function budgetView(at: Date = now()): Promise<VidiqBudgetView> {
    const { start, end } = periodOf(at, await snapshot());
    const rows = await deps.store.listLedger({ limit: 1_000_000, since: start, now: at });
    const spent = rows.filter((r) => r.at.getTime() < end.getTime()).reduce((sum, r) => sum + (r.creditsUsed ?? r.statedCost), 0);
    const monthly = await monthlyBudget();
    return { monthly, spentInPeriod: spent, remaining: monthly - spent, periodStartsAt: start.toISOString(), periodEndsAt: end.toISOString() };
  }

  /** When the owner last acknowledged the recorded overcharges (ms), or null. */
  async function overchargeAckAt(): Promise<number | null> {
    const raw = await deps.store.getSetting("vidiq_overcharge_ack_at");
    const at = raw === null ? NaN : Date.parse(raw);
    return Number.isNaN(at) ? null : at;
  }

  /**
   * Tools whose recorded charge exceeded the current pin after the owner's last acknowledgement (ADR 0077 decision 5 "until the
   * pin is reviewed", amendment 1: the owner's review clears it; a later overcharge blocks again).
   */
  async function overchargedTools(at: Date): Promise<Set<string>> {
    const [rows, ackAt] = await Promise.all([deps.store.listLedger({ limit: 1_000_000, now: at }), overchargeAckAt()]);
    return new Set(
      rows
        .filter((r) => (ackAt === null || r.at.getTime() > ackAt) && r.creditsUsed !== null && r.creditsUsed > r.statedCost && pinnedCostsOf(r.tool).includes(r.statedCost))
        .map((r) => r.tool)
    );
  }

  /** A process that ended mid-call leaves a `pending` row: after 15 minutes it is `unknown` (still counted at its stated cost). */
  async function expireStalePending(at: Date): Promise<void> {
    await deps.store.expireStalePending(new Date(at.getTime() - VIDIQ_PENDING_STALE_MS));
  }

  // ---- the key ------------------------------------------------------------------------------------------------------------

  async function keyView(): Promise<VidiqKeyView> {
    const [state, info] = await Promise.all([deps.secret.state(), deps.secret.info()]);
    if (!info) return { state, hint: null, status: null, verifiedAt: null };
    const status = info.status === "ok" || info.status === "invalid" ? info.status : null;
    return { state, hint: info.hints.keyHint ?? null, status, verifiedAt: info.verifiedAt ? new Date(info.verifiedAt).toISOString() : null };
  }

  async function readKey(): Promise<{ value: string; version: string } | null> {
    try {
      return await deps.secret.readWithVersion();
    } catch (error) {
      if (isDomainError(error) && (error.code === "device_secret_unreadable" || error.code === "encryption_key_not_configured")) {
        throw new DomainError({ code: "encryption_key_not_configured", message: "The stored vidIQ API key cannot be read on this computer; enter it again (Settings → Cloud APIs)." });
      }
      throw error;
    }
  }

  /** Steps 1 and 2: the switch, then the key. */
  async function requireOnAndKey(): Promise<{ value: string; version: string }> {
    if (!(await isEnabled())) throw new DomainError({ code: "vidiq_disabled", message: "vidIQ is turned off on this computer (Settings → Cloud APIs)." });
    const key = await readKey();
    if (!key) throw new DomainError({ code: "vidiq_key_missing", message: "No vidIQ API key is stored on this computer (Settings → Cloud APIs)." });
    return key;
  }

  async function markKeyRefused(version: string): Promise<void> {
    await deps.secret.setStatus(version, { status: "invalid", verifiedAt: now().getTime() }).catch(() => false);
  }

  // ---- the ledger ---------------------------------------------------------------------------------------------------------

  async function record(row: Omit<VidiqLedgerRow, "id">): Promise<number> {
    return deps.store.insertLedger(row);
  }

  const toolName = (tool: unknown) => (typeof tool === "string" && tool.length > 0 ? tool.slice(0, 100) : "(invalid)");

  async function refused(caller: VidiqCaller, tool: unknown, args: unknown, statedCost: number, error: DomainError): Promise<never> {
    await record({ at: now(), caller, tool: toolName(tool), argsSha256: argsSha256(args), statedCost, creditsUsed: 0, outcome: "refused", errorCode: error.code, jobId: null, balanceAfter: null });
    throw error;
  }

  /** A free balance read for the key, stored as the snapshot. */
  async function readBalance(key: { value: string; version: string }): Promise<VidiqBalanceSnapshot> {
    const started = now();
    try {
      return await storeSnapshot(await deps.gateway.balance(key.value), key.version, started);
    } catch (error) {
      if (isDomainError(error) && error.code === "vidiq_key_invalid") await markKeyRefused(key.version);
      throw error;
    }
  }

  async function status(): Promise<VidiqStatusView> {
    const at = now();
    await expireStalePending(at);
    const snap = await snapshot();
    const rows = await deps.store.listLedger({ limit: VIDIQ_RECENT_LEDGER_ROWS, now: at });
    let balance: VidiqStatusView["balance"] = null;
    if (snap) {
      const { keyVersion: _omit, ...rest } = snap;
      void _omit;
      balance = rest;
    }
    return {
      key: await keyView(),
      enabled: await isEnabled(),
      balance,
      budget: await budgetView(at),
      ledger: rows.map((r) => ({ ...r, at: r.at.toISOString() })),
      overchargedTools: [...(await overchargedTools(at))].sort(),
    };
  }

  /**
   * After vidIQ ANSWERED a paid call with an error: one free balance read. The same total and the same renewal date as the snapshot
   * read just before the call means vidIQ charged nothing, so the row counts 0; anything else keeps the stated cost (another client
   * may have spent meanwhile). A timeout is never settled this way: its charge can land after the read.
   */
  async function settleAnsweredError(key: { value: string; version: string }, rowId: number, before: VidiqBalanceSnapshot): Promise<void> {
    try {
      const after = await readBalance(key);
      const unchanged = after.totalCredits === before.totalCredits && after.renewableResetsAt === before.renewableResetsAt;
      await deps.store.updateLedger(rowId, { balanceAfter: after.totalCredits, ...(unchanged ? { creditsUsed: 0 } : {}) });
    } catch (error) {
      log(`[vidiq-research] the balance after an answered error could not be read (${isDomainError(error) ? error.code : "unexpected error"})`);
    }
  }

  // ---- the cache (stage 2, ADR 0077 decision 6) ------------------------------------------------------------------------------

  /**
   * The one single-flight lookup for jobs, shared by the call path (step 4) and the preview so they cannot drift: the `job_pending` row
   * of the same tool and canonical-argument hash recorded within the tool's TTL, which an identical call joins for free; null otherwise.
   */
  async function runningJobFor(tool: string, args: unknown, at: Date): Promise<VidiqLedgerRow | null> {
    const ttl = cacheTtlMs(tool);
    if (ttl === null) return null;
    const row = await deps.store.findJobPendingByArgs(tool, argsSha256(args), new Date(at.getTime() - ttl));
    return row?.jobId ? row : null;
  }

  /** A cache row that can answer now: an answer (not a job placeholder) not yet expired. */
  async function freshCache(cacheKey: string, at: Date): Promise<(VidiqCacheRow & { resultJson: string }) | null> {
    const row = await deps.store.getCache(cacheKey);
    if (!row || row.resultJson === null || row.expiresAt.getTime() <= at.getTime()) return null;
    return row as VidiqCacheRow & { resultJson: string };
  }

  function parseStored(text: string): unknown {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return null;
    }
  }

  /** The balance an answer shows: the stored snapshot (a hit reads nothing). */
  async function snapshotBalance(): Promise<VidiqCallResult["balance"]> {
    const snap = await snapshot();
    return snap ? { totalCredits: snap.totalCredits, renewableResetsAt: snap.renewableResetsAt } : null;
  }

  /**
   * A job poll's answer applied to the row that started the job (plan §5 "Asynchronous jobs"): `completed` stores the job's result in
   * the cache under the starting call (its placeholder) and marks the row `ok`; `failed` / `expired` mark it `failed` (credits 0 once
   * `refunded`, still counted while the rollback is pending, and still pollable); `refunded` sets credits 0.
   */
  async function settleJob(start: VidiqLedgerRow, body: Record<string, unknown> | null, at: Date): Promise<void> {
    const status = typeof body?.status === "string" ? body.status : null;
    const refunded = body?.refunded === true || status === "refunded";
    // The job's own placeholder (keyed by its job id), so one job never settles another's.
    const placeholderKey = start.jobId ? jobPlaceholderKey(start.jobId) : null;
    if (status === "completed") {
      await deps.store.updateLedger(start.id, { outcome: "ok", errorCode: null, ...(refunded ? { creditsUsed: 0 } : {}) });
      const ttl = cacheTtlMs(start.tool);
      await bestEffortCache(async () => {
        const row = placeholderKey ? await deps.store.getCache(placeholderKey) : null;
        if (!row || !placeholderKey) return;
        if (ttl !== null) {
          await deps.store.putCache({
            cacheKey: sha256(`${row.tool}\n${row.argsCanonical}`),
            tool: row.tool,
            argsCanonical: row.argsCanonical,
            resultJson: JSON.stringify(withoutCredits(body?.result ?? null)),
            creditsUsed: refunded ? 0 : start.creditsUsed,
            fetchedAt: at,
            expiresAt: new Date(at.getTime() + ttl),
          });
        }
        await deps.store.deleteCache(placeholderKey);
      });
      return;
    }
    if (status === "failed" || status === "expired" || status === "refunded") {
      const errorCode = status === "expired" ? "vidiq_job_expired" : status === "failed" ? "vidiq_job_failed" : start.errorCode === "vidiq_job_expired" ? "vidiq_job_expired" : "vidiq_job_failed";
      await deps.store.updateLedger(start.id, { outcome: "failed", errorCode, ...(refunded ? { creditsUsed: 0 } : {}) });
      if (placeholderKey) await bestEffortCache(() => deps.store.deleteCache(placeholderKey));
    }
  }

  /** A cache write never loses a call's answer: a failure is logged with fixed text (the charge is already in the ledger). */
  async function bestEffortCache(run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch {
      log("[vidiq-research] the vidIQ cache could not be written; the answer is returned uncached");
    }
  }

  /** Steps 1-11 for one call (inside the lock). */
  async function runCall(caller: VidiqCaller, tool: string, args: unknown, options: CallOptions = {}): Promise<VidiqCallResult> {
    const key = await requireOnAndKey();
    // 3: allowlist and arguments (no network).
    let checked;
    try {
      checked = deps.gateway.checkStaticCall(tool, args);
    } catch (error) {
      if (isDomainError(error)) return refused(caller, tool, args, 0, error);
      throw error;
    }
    let jobStart: VidiqLedgerRow | null = null;
    if (checked.tool === "vidiq_job_poll") {
      const mcpJobId = String(checked.args.mcpJobId);
      jobStart = await deps.store.findPollableJob(mcpJobId);
      if (!jobStart) {
        const started = await deps.store.findJobStart(mcpJobId);
        if (started?.outcome === "ok") {
          return refused(caller, tool, args, 0, new DomainError({
            code: "vidiq_job_completed",
            message: "This job has already completed; repeat the call that started it to read its result from the cache.",
            details: { tool: started.tool },
          }));
        }
        return refused(caller, tool, args, 0, new DomainError({ code: "vidiq_job_unknown", message: "This job id was not started by a call recorded on this computer." }));
      }
    }
    const at = now();
    // 4: a fresh cached answer, at 0 credits, whatever the budget, maxCredits or drift (nothing is sent). refresh skips it.
    const ttl = cacheTtlMs(checked.tool);
    const cacheKey = vidiqCacheKey(checked.tool, checked.args);
    if (ttl !== null && options.refresh !== true) {
      const hit = await freshCache(cacheKey, at);
      if (hit) {
        await record({ at, caller, tool: checked.tool, argsSha256: argsSha256(args), statedCost: 0, creditsUsed: 0, outcome: "cache_hit", errorCode: null, jobId: null, balanceAfter: null });
        return {
          tool: checked.tool,
          statedCost: 0,
          creditsSpent: 0,
          isError: false,
          result: null,
          job: null,
          balance: await snapshotBalance(),
          budget: await budgetView(at),
          cached: true,
          fetchedAt: hit.fetchedAt.toISOString(),
          data: parseStored(hit.resultJson),
        };
      }
      // An identical call whose job is still running (within the tool's TTL) is answered with that job: nothing is sent, 0 credits
      // (plan §5: identical calls in flight share one request).
      const running = await runningJobFor(checked.tool, args, at);
      if (running?.jobId) {
        await record({ at, caller, tool: checked.tool, argsSha256: argsSha256(args), statedCost: 0, creditsUsed: 0, outcome: "cache_hit", errorCode: null, jobId: null, balanceAfter: null });
        const job = { mcpJobId: running.jobId, status: "inprogress" };
        return {
          tool: checked.tool,
          statedCost: 0,
          creditsSpent: 0,
          isError: false,
          result: null,
          job,
          balance: await snapshotBalance(),
          budget: await budgetView(at),
          cached: true,
          fetchedAt: running.at.toISOString(),
          data: { ...job },
        };
      }
    }
    await expireStalePending(at);
    if ((await overchargedTools(at)).has(checked.tool)) {
      return refused(caller, tool, args, checked.pinnedCost, new DomainError({ code: "vidiq_cost_changed", message: "vidIQ charged more than the pinned cost for this tool; YTM refuses it until the contract is reviewed.", details: { tool: checked.tool } }));
    }
    // 5 + 6: live drift check; the stated cost; the caller's maxCredits (before the budget).
    let live: LiveCheckedCall;
    try {
      live = await deps.gateway.checkLive(key.value, tool, args);
    } catch (error) {
      if (!isDomainError(error)) throw error;
      if (error.code === "vidiq_key_invalid") await markKeyRefused(key.version);
      if (DRIFT_CODES.has(error.code)) return refused(caller, tool, args, checked.pinnedCost, error);
      await record({ at, caller, tool: checked.tool, argsSha256: argsSha256(args), statedCost: checked.pinnedCost, creditsUsed: 0, outcome: "failed", errorCode: error.code, jobId: null, balanceAfter: null });
      throw error;
    }
    const statedCost = live.statedCost;
    if (options.maxCredits !== undefined && statedCost > options.maxCredits) {
      return refused(caller, tool, args, statedCost, new DomainError({
        code: "vidiq_max_credits_exceeded",
        message: "This call states a cost above the maxCredits given; nothing was sent.",
        details: { statedCost, maxCredits: options.maxCredits },
      }));
    }
    // 7: preflight.
    const budget = await budgetView(at);
    // A free call (a job poll, trend_categories) is never refused by the budget, even an over-spent one: it can only settle charges.
    if (statedCost > 0 && statedCost > budget.remaining) {
      return refused(caller, tool, args, statedCost, new DomainError({
        code: "vidiq_budget_exhausted",
        message: "This call would exceed the vidIQ credits budget left in this period (Settings → Cloud APIs).",
        details: { statedCost, remainingBudget: Math.max(0, budget.remaining), periodEndsAt: budget.periodEndsAt },
      }));
    }
    let before: VidiqBalanceSnapshot | null = null;
    if (statedCost > 0) {
      let snap = await snapshot();
      if (!snap || at.getTime() - Date.parse(snap.readAt) > VIDIQ_BALANCE_MAX_AGE_MS) snap = await readBalance(key);
      before = snap;
      if (statedCost > snap.totalCredits) {
        return refused(caller, tool, args, statedCost, new DomainError({
          code: "vidiq_insufficient_credits",
          message: "The vidIQ account has fewer credits left than this call costs.",
          details: { statedCost, totalCredits: snap.totalCredits },
        }));
      }
    }
    // 8: the reservation.
    const rowId = await record({ at, caller, tool: checked.tool, argsSha256: argsSha256(args), statedCost, creditsUsed: null, outcome: "pending", errorCode: null, jobId: null, balanceAfter: null });
    // 9 + 10: the call and its outcome.
    let outcome;
    try {
      outcome = await deps.gateway.callChecked(key.value, live);
    } catch (error) {
      if (!isDomainError(error)) {
        await deps.store.updateLedger(rowId, { outcome: "unknown", errorCode: "vidiq_unavailable" });
        throw error;
      }
      const details = (error.details ?? {}) as { requestSent?: boolean; creditsUsed?: number | null };
      if (error.code === "vidiq_key_invalid") await markKeyRefused(key.version);
      if (error.code === "vidiq_result_too_large") {
        await deps.store.updateLedger(rowId, { outcome: "failed", errorCode: error.code, creditsUsed: typeof details.creditsUsed === "number" ? details.creditsUsed : null });
      } else if (DRIFT_CODES.has(error.code)) {
        await deps.store.updateLedger(rowId, { outcome: "refused", errorCode: error.code, creditsUsed: 0 });
      } else if (error.code === "vidiq_answered_error") {
        // vidIQ answered with an error: counted at the stated cost unless its own balance shows it charged nothing.
        await deps.store.updateLedger(rowId, { outcome: "failed", errorCode: error.code, creditsUsed: null });
        if (before) await settleAnsweredError(key, rowId, before);
      } else if (details.requestSent === true && error.code !== "vidiq_key_invalid" && error.code !== "vidiq_rate_limited") {
        // The call left and no usable answer came back: counted at the stated cost until vidIQ's own numbers say otherwise.
        await deps.store.updateLedger(rowId, { outcome: "unknown", errorCode: error.code, creditsUsed: null });
      } else {
        await deps.store.updateLedger(rowId, { outcome: "failed", errorCode: error.code, creditsUsed: 0 });
      }
      throw error;
    }
    const body = outcome.isError ? null : structuredBodyOf(outcome.result);
    const data = answerData(outcome.result);
    // A job started (comment_insights) or a job polled (job_poll): the answer names the job and its status.
    const started =
      checked.tool === "vidiq_comment_insights" && body && typeof body.mcpJobId === "string" && body.mcpJobId.length > 0
        ? { mcpJobId: body.mcpJobId.slice(0, 128), status: typeof body.status === "string" ? body.status.slice(0, 40) : "inprogress" }
        : null;
    const polled = jobStart && body && typeof body.status === "string" ? { mcpJobId: String(checked.args.mcpJobId), status: body.status.slice(0, 40) } : null;
    await deps.store.updateLedger(rowId, {
      outcome: outcome.isError ? "failed" : started ? "job_pending" : "ok",
      errorCode: outcome.isError ? "vidiq_tool_error" : null,
      creditsUsed: outcome.creditsUsed,
      jobId: started?.mcpJobId ?? null,
    });
    // The cache: a finished job under its starting call; a started job as a placeholder keyed by its job id (never served, and never
    // over a cached answer of the same call, which stays until the new job completes); any other answer whose tool has a TTL. An
    // isError answer is never cached. A failed cache write never loses the answer.
    if (jobStart && body) {
      await settleJob(jobStart, body, at);
    } else if (!outcome.isError && ttl !== null) {
      await bestEffortCache(() =>
        deps.store.putCache({
          cacheKey: started ? jobPlaceholderKey(started.mcpJobId) : cacheKey,
          tool: checked.tool,
          argsCanonical: canonicalArgsText(checked.args),
          resultJson: started ? null : JSON.stringify(data),
          creditsUsed: outcome.creditsUsed,
          fetchedAt: at,
          expiresAt: new Date(at.getTime() + ttl),
        })
      );
    }
    // 11: the balance afterwards (free; a failure is logged and the call's answer still returned).
    let balance: VidiqCallResult["balance"] = null;
    if (statedCost > 0 || (outcome.creditsUsed ?? 0) > 0) {
      try {
        const snap = await readBalance(key);
        balance = { totalCredits: snap.totalCredits, renewableResetsAt: snap.renewableResetsAt };
        await deps.store.updateLedger(rowId, { balanceAfter: snap.totalCredits });
      } catch (error) {
        log(`[vidiq-research] the balance after a call could not be read (${isDomainError(error) ? error.code : "unexpected error"})`);
      }
    } else {
      balance = await snapshotBalance();
    }
    return {
      tool: checked.tool,
      statedCost,
      creditsSpent: outcome.creditsUsed ?? statedCost,
      isError: outcome.isError,
      result: outcome.result,
      job: started ?? polled,
      balance,
      budget: await budgetView(now()),
      cached: false,
      fetchedAt: at.toISOString(),
      data,
    };
  }

  /** The answer of a Producer or owner call (plan §5 "Producer tools"): vidIQ's body under `data`, behind the source label. */
  function envelope(result: VidiqCallResult): VidiqEnvelope {
    return {
      source: VIDIQ_SOURCE_LABEL,
      tool: result.tool,
      cached: result.cached,
      fetchedAt: result.fetchedAt,
      creditsSpent: result.creditsSpent,
      isError: result.isError,
      balance: result.balance,
      budget: { monthly: result.budget.monthly, spentInPeriod: result.budget.spentInPeriod, remaining: result.budget.remaining, periodEndsAt: result.budget.periodEndsAt },
      ...(result.job ? { job: result.job } : {}),
      data: result.data,
    };
  }

  function callAs(caller: VidiqCaller) {
    return (raw: unknown): Promise<VidiqEnvelope> =>
      deps.withLock(async () => {
        const input = parseInput(callRequestSchema, raw, "vidIQ call");
        return envelope(await runCall(caller, input.tool, input.args, { refresh: input.refresh, maxCredits: input.maxCredits }));
      });
  }

  function withoutKeyVersion(snap: VidiqBalanceSnapshot | null): Omit<VidiqBalanceSnapshot, "keyVersion"> | null {
    if (!snap) return null;
    const { keyVersion: _omit, ...rest } = snap;
    void _omit;
    return rest;
  }

  return {
    getStatus: () => status(),

    /**
     * Verifies the key with the free balance read, then stores it (a refused key is never stored). The first verified save (the slot
     * going from none to set) turns the module on (plan Q6); replacing a key keeps the switch as the owner left it.
     */
    saveKey: (raw: unknown) =>
      deps.withLock(async () => {
        const { apiKey } = parseInput(saveKeyInputSchema, raw, "vidIQ API key");
        const first = (await deps.secret.info()) === null;
        const started = now();
        let balance: VidiqBalance;
        try {
          balance = await deps.gateway.balance(apiKey);
        } catch (error) {
          if (isDomainError(error)) {
            await record({ at: started, caller: "owner", tool: "vidiq_balance", argsSha256: argsSha256({}), statedCost: 0, creditsUsed: 0, outcome: "failed", errorCode: error.code, jobId: null, balanceAfter: null });
          }
          throw error;
        }
        const info = await deps.secret.write(apiKey, { hints: { keyHint: apiKey.slice(-4) }, status: "ok", verifiedAt: started.getTime() });
        await storeSnapshot(balance, info.version, started);
        await record({ at: started, caller: "owner", tool: "vidiq_balance", argsSha256: argsSha256({}), statedCost: 0, creditsUsed: balance.creditsUsed, outcome: "ok", errorCode: null, jobId: null, balanceAfter: balance.totalCredits });
        if (first) await deps.store.setSetting("vidiq_enabled", "true");
        return status();
      }),

    /** Removes the key; the switch goes off and the balance snapshot (it belonged to that key) is dropped. */
    clearKey: () =>
      deps.withLock(async () => {
        await deps.secret.clear();
        await deps.store.setSetting("vidiq_enabled", null);
        await deps.store.setSetting("vidiq_balance_snapshot", null);
        return status();
      }),

    /** The switch (on only with a saved key) and the monthly budget (integer 0-100 000). */
    updateSettings: (raw: unknown) =>
      deps.withLock(async () => {
        const input = parseInput(updateSettingsInputSchema, raw, "vidIQ settings");
        if (input.enabled === true && (await deps.secret.state()) !== "set") {
          throw new DomainError({ code: "vidiq_key_missing", message: "Save a vidIQ API key first; the module can be on only with a key." });
        }
        if (input.enabled !== undefined) await deps.store.setSetting("vidiq_enabled", input.enabled ? "true" : null);
        if (input.monthlyBudgetCredits !== undefined) await deps.store.setSetting("vidiq_monthly_budget_credits", String(input.monthlyBudgetCredits));
        return status();
      }),

    /** The owner's «Обновить»: a free balance read. */
    refreshBalance: () =>
      deps.withLock(async () => {
        const key = await requireOnAndKey();
        const started = now();
        try {
          const snap = await readBalance(key);
          await deps.secret.setStatus(key.version, { status: "ok", verifiedAt: started.getTime() }).catch(() => false);
          await record({ at: started, caller: "owner", tool: "vidiq_balance", argsSha256: argsSha256({}), statedCost: 0, creditsUsed: 0, outcome: "ok", errorCode: null, jobId: null, balanceAfter: snap.totalCredits });
        } catch (error) {
          if (isDomainError(error)) await record({ at: started, caller: "owner", tool: "vidiq_balance", argsSha256: argsSha256({}), statedCost: 0, creditsUsed: 0, outcome: "failed", errorCode: error.code, jobId: null, balanceAfter: null });
          throw error;
        }
        return status();
      }),

    /**
     * The owner's acknowledgement of the recorded overcharges (ADR 0077 amendment 1): from now on they no longer block their tools;
     * the ledger rows stay and still count. A later overcharge blocks its tool again. Local only, nothing is sent.
     */
    acknowledgeOvercharges: () =>
      deps.withLock(async () => {
        await deps.store.setSetting("vidiq_overcharge_ack_at", now().toISOString());
        return status();
      }),

    /** «Проверить подключение»: the free `tools/list` drift report, 18 rows (an overcharged tool shows as cost changed). */
    checkConnection: (input: { refresh?: boolean } = { refresh: true }): Promise<VidiqDriftReport> =>
      deps.withLock(async () => {
        const key = await requireOnAndKey();
        let report: VidiqDriftReport;
        try {
          report = await deps.gateway.listToolsChecked(key.value, { refresh: input.refresh !== false });
        } catch (error) {
          if (isDomainError(error) && error.code === "vidiq_key_invalid") await markKeyRefused(key.version);
          throw error;
        }
        const overcharged = await overchargedTools(now());
        return { readAt: report.readAt, report: report.report.map((row) => (row.state === "ok" && overcharged.has(row.tool) ? { ...row, state: "vidiq_cost_changed" as const } : row)) };
      }),

    /** One vidIQ call by the owner or the Producer, through the whole call order. */
    callTool: (raw: { caller: VidiqCaller; tool: string; args?: unknown; refresh?: boolean; maxCredits?: number }) =>
      deps.withLock(async () => {
        const input = parseInput(callInputSchema, raw, "vidIQ call");
        return runCall(input.caller, input.tool, input.args, { refresh: input.refresh, maxCredits: input.maxCredits });
      }),

    /** `vidiq_job_poll` for a job this computer's ledger started (free). */
    pollJob: (raw: { caller: VidiqCaller; mcpJobId: string }) =>
      deps.withLock(async () => {
        const input = parseInput(pollInputSchema, raw, "vidIQ job poll");
        return runCall(input.caller, "vidiq_job_poll", { mcpJobId: input.mcpJobId });
      }),

    /** Stage 2: `producer_vidiq_call { tool, args, refresh?, maxCredits? }` -- caller `producer`, the envelope. */
    producerCall: callAs("producer"),

    /** Stage 3: the owner's call from the Research sub-tab -- caller `owner` (stamped here, never taken from the request). */
    ownerCall: callAs("owner"),

    /**
     * Stage 2: `producer_vidiq_tools` (and the Research forms): each allowlisted tool's cost rule, pinned input schema without
     * `userGoal`, TTL and drift state. Free: the drift comes from the live `tools/list` (kept an hour); a list that cannot be read
     * leaves every drift null with `driftError`. Never the live descriptions (unreviewed third-party text).
     */
    listTools: (): Promise<VidiqToolsView> =>
      deps.withLock(async () => {
        const key = await requireOnAndKey();
        let report: VidiqDriftReport | null = null;
        let driftError: string | null = null;
        try {
          report = await deps.gateway.listToolsChecked(key.value, { refresh: false });
        } catch (error) {
          if (!isDomainError(error)) throw error;
          if (error.code === "vidiq_key_invalid") await markKeyRefused(key.version);
          driftError = error.code;
        }
        const overcharged = await overchargedTools(now());
        const states = new Map(report?.report.map((row) => [row.tool, row.state]) ?? []);
        return {
          contractDate: VIDIQ_CONTRACT_DATE,
          tools: VIDIQ_ALLOWED_TOOLS.map((tool) => {
            const ttl = cacheTtlMs(tool);
            const state = states.get(tool) ?? null;
            return {
              tool,
              cost: costRuleOf(tool),
              ttlSeconds: ttl === null ? null : ttl / 1000,
              inputSchema: pinnedInputSchemaWithoutUserGoal(tool) as Record<string, unknown>,
              drift: state === "ok" && overcharged.has(tool) ? "vidiq_cost_changed" : state,
            };
          }),
          driftReadAt: report?.readAt ?? null,
          driftError,
        };
      }),

    /**
     * Stage 3: the forms' cost and "from cache" before the click -- the static checks and a cache lookup only: nothing is sent and no
     * ledger row is written (typing in a form must not fill the ledger). Needs the switch on, not the key.
     */
    preview: async (raw: unknown): Promise<VidiqPreview> => {
      const input = parseInput(previewInputSchema, raw, "vidIQ preview");
      if (!(await isEnabled())) throw new DomainError({ code: "vidiq_disabled", message: "vidIQ is turned off on this computer (Settings → Cloud APIs)." });
      const checked = deps.gateway.checkStaticCall(input.tool, input.args ?? {});
      const at = now();
      const hit = cacheTtlMs(checked.tool) === null ? null : await freshCache(vidiqCacheKey(checked.tool, checked.args), at);
      if (hit) return { tool: checked.tool, statedCost: checked.pinnedCost, cached: true, fetchedAt: hit.fetchedAt.toISOString(), runningJob: null };
      // The call path's own lookup: a repeat while the same call's job runs joins it for free.
      const running = await runningJobFor(checked.tool, checked.args, at);
      if (running?.jobId) return { tool: checked.tool, statedCost: 0, cached: false, fetchedAt: null, runningJob: running.jobId };
      return { tool: checked.tool, statedCost: checked.pinnedCost, cached: false, fetchedAt: null, runningJob: null };
    },

    /** Stage 2: `producer_vidiq_balance { refresh? }` -- the snapshot (re-read free when `refresh`), the budget, the Producer's 20 newest rows. */
    producerBalance: (raw: unknown): Promise<VidiqProducerBalanceView> =>
      deps.withLock(async () => {
        const input = parseInput(producerBalanceInputSchema, raw ?? {}, "vidIQ balance");
        const key = await requireOnAndKey();
        const at = now();
        if (input.refresh === true) {
          try {
            const snap = await readBalance(key);
            await record({ at, caller: "producer", tool: "vidiq_balance", argsSha256: argsSha256({}), statedCost: 0, creditsUsed: 0, outcome: "ok", errorCode: null, jobId: null, balanceAfter: snap.totalCredits });
          } catch (error) {
            if (isDomainError(error)) await record({ at, caller: "producer", tool: "vidiq_balance", argsSha256: argsSha256({}), statedCost: 0, creditsUsed: 0, outcome: "failed", errorCode: error.code, jobId: null, balanceAfter: null });
            throw error;
          }
        }
        await expireStalePending(at);
        const rows = await deps.store.listLedger({ limit: VIDIQ_RECENT_LEDGER_ROWS, now: at, caller: "producer" });
        return { balance: withoutKeyVersion(await snapshot()), budget: await budgetView(at), ledger: rows.map((r) => ({ ...r, at: r.at.toISOString() })) };
      }),
  };
}

export type VidiqResearchServices = ReturnType<typeof createVidiqResearchServices>;
