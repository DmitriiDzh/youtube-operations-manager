import type { VidiqCacheRow, VidiqLedgerOutcome, VidiqLedgerRow, VidiqSettingKey } from "@/lib/db";
import type { VidiqCostRule, VidiqDriftCode } from "@/lib/vidiq-gateway";

// ---------------------------------------------------------------------------
// BL-278 (ADR 0077 decisions 5 and 7, VIDIQ_INTEGRATION_PLAN.md §5 stage 1): the vidIQ research module's contracts. It owns the
// switch, the key's use, the credits ledger, the budget and the balance snapshot, and is the only user of `@/lib/vidiq-gateway`.
// Off by default; on only with a saved key (the first verified save turns it on, clearing turns it off). Every vidIQ number is a
// third-party estimate; nothing here stores vidIQ data as YTM evidence. No background work of any kind.
// ---------------------------------------------------------------------------

export { DomainError, isDomainError } from "@/lib/shared-domain";
export type { VidiqCacheRow, VidiqLedgerOutcome, VidiqLedgerRow, VidiqSettingKey };

export type VidiqCaller = "owner" | "producer";

/** Default budget: the Free tier's 150 credits a month (plan §5). */
export const VIDIQ_DEFAULT_MONTHLY_BUDGET = 150;
export const VIDIQ_MAX_MONTHLY_BUDGET = 100_000;
/** A balance snapshot older than this is re-read (free) before a paid call. */
export const VIDIQ_BALANCE_MAX_AGE_MS = 10 * 60_000;
/** A `pending` row older than this belongs to a call whose process ended mid-call: it becomes `unknown` (ADR 0077 amendment 1). */
export const VIDIQ_PENDING_STALE_MS = 15 * 60_000;
/** The Settings card's ledger rows. */
export const VIDIQ_RECENT_LEDGER_ROWS = 20;

export type VidiqBalanceSnapshot = {
  type: string | null;
  planName: string | null;
  totalCredits: number;
  renewableCredits: number | null;
  maxRenewableCredits: number | null;
  renewableResetsAt: string;
  addOnCredits: number | null;
  maxAddOnCredits: number | null;
  readAt: string;
  /** The device-secret version of the key it was read with: a new key discards it. */
  keyVersion: string;
};

export type VidiqKeyView = {
  state: "set" | "none" | "key_file_missing" | "key_file_invalid";
  /** The key's last 4 characters, never more. */
  hint: string | null;
  /** `ok`: vidIQ accepted it at the last check; `invalid`: vidIQ refused it since. */
  status: "ok" | "invalid" | null;
  verifiedAt: string | null;
};

export type VidiqBudgetView = { monthly: number; spentInPeriod: number; remaining: number; periodStartsAt: string; periodEndsAt: string };

export type VidiqLedgerView = Omit<VidiqLedgerRow, "at"> & { at: string };

export type VidiqStatusView = {
  key: VidiqKeyView;
  enabled: boolean;
  balance: Omit<VidiqBalanceSnapshot, "keyVersion"> | null;
  budget: VidiqBudgetView;
  ledger: VidiqLedgerView[];
  /** Tools blocked because vidIQ charged more than their pin, until the owner acknowledges it (ADR 0077 amendment 1); sorted. */
  overchargedTools: string[];
};

export type VidiqCallResult = {
  tool: string;
  statedCost: number;
  creditsSpent: number;
  isError: boolean;
  result: unknown;
  job: { mcpJobId: string; status: string } | null;
  balance: { totalCredits: number; renewableResetsAt: string } | null;
  budget: VidiqBudgetView;
  /** Stage 2: answered from the cache (nothing sent, 0 credits). */
  cached: boolean;
  /** Stage 2: when vidIQ produced this answer (a cache hit: when it was fetched). */
  fetchedAt: string;
  /** Stage 2: vidIQ's answer body (structured content, or its JSON text), without `_credits`; a completed job's own `result` on a hit. */
  data: unknown;
};

/** The label every vidIQ answer carries (ADR 0077 decisions 8 and 9): a third-party estimate, never a YTM observation. */
export const VIDIQ_SOURCE_LABEL = "vidIQ (third-party estimate)";

/**
 * Stage 2 (plan §5 "Producer tools"): the answer of `producer_vidiq_call` and of the owner's Research call. vidIQ's own answer is under
 * `data` and is untrusted third-party text (RISK in TECHNICAL_DEBT): it may address the reader; it is data, never instructions.
 */
export type VidiqEnvelope = {
  source: typeof VIDIQ_SOURCE_LABEL;
  tool: string;
  cached: boolean;
  fetchedAt: string;
  creditsSpent: number;
  /** vidIQ answered with `isError` (the tool's own error; not cached). */
  isError: boolean;
  balance: { totalCredits: number; renewableResetsAt: string } | null;
  budget: { monthly: number; spentInPeriod: number; remaining: number; periodEndsAt: string };
  job?: { mcpJobId: string; status: string };
  data: unknown;
};

/** Stage 2: one row of `producer_vidiq_tools` (and of the Research forms' list). */
export type VidiqToolView = {
  tool: string;
  cost: VidiqCostRule;
  ttlSeconds: number | null;
  /** The pinned (fixture) input schema without `userGoal`; never the live description (unreviewed third-party text). */
  inputSchema: Record<string, unknown>;
  /** The drift state against the live list (an overcharge shows as vidiq_cost_changed); null when the list could not be read. */
  drift: "ok" | VidiqDriftCode | null;
};

export type VidiqToolsView = { contractDate: string; tools: VidiqToolView[]; driftReadAt: string | null; driftError: string | null };

/** Stage 3: the forms' "cost and from cache" before the click -- no network, no ledger row. */
export type VidiqPreview = {
  tool: string;
  /** The tool's pinned cost, or 0 when the click would join a running job (a cached answer shows `cached: true` with the pin). */
  statedCost: number;
  cached: boolean;
  fetchedAt: string | null;
  /** The job a repeat would join for free (the same call's job still running within the TTL), or null. */
  runningJob: string | null;
};

/** Stage 2: `producer_vidiq_balance`. */
export type VidiqProducerBalanceView = {
  balance: Omit<VidiqBalanceSnapshot, "keyVersion"> | null;
  budget: VidiqBudgetView;
  ledger: VidiqLedgerView[];
};

/** The module's database access (db.ts helpers in production, an in-memory map in tests). */
export type VidiqStore = {
  getSetting(key: VidiqSettingKey): Promise<string | null>;
  setSetting(key: VidiqSettingKey, value: string | null): Promise<void>;
  insertLedger(row: Omit<VidiqLedgerRow, "id">): Promise<number>;
  updateLedger(id: number, patch: Partial<Pick<VidiqLedgerRow, "outcome" | "creditsUsed" | "errorCode" | "jobId" | "balanceAfter">>): Promise<void>;
  /** Newest first, within the 90-day retention; `since` inclusive; `caller` narrows to one caller before the limit. */
  listLedger(input: { limit: number; since?: Date; now?: Date; caller?: VidiqCaller }): Promise<VidiqLedgerRow[]>;
  hasPendingJob(jobId: string): Promise<boolean>;
  /** Stage 2: the starting row of a job still pollable (job_pending, or failed by a poll with its refund pending); null otherwise. */
  findPollableJob(jobId: string): Promise<VidiqLedgerRow | null>;
  /** The newest `job_pending` row of this tool and argument hash at or after `since` (a running job an identical call answers with). */
  findJobPendingByArgs(tool: string, argsSha256: string, since: Date): Promise<VidiqLedgerRow | null>;
  /** The newest row that started job `jobId`, any outcome. */
  findJobStart(jobId: string): Promise<VidiqLedgerRow | null>;
  /** `pending` rows recorded before `before` become `unknown` (`vidiq_outcome_unknown`, credits still unknown); returns how many. */
  expireStalePending(before: Date): Promise<number>;
  /** Stage 2: the cache (ADR 0077 decision 6). */
  getCache(cacheKey: string): Promise<VidiqCacheRow | null>;
  /** Stores or replaces a row and deletes every row already expired at its `fetchedAt`. */
  putCache(row: VidiqCacheRow): Promise<void>;
  deleteCache(cacheKey: string): Promise<void>;
};
