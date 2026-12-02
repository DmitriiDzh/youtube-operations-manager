import { credentialUserIdFor, errorCodeOf, type BackgroundFailureBackoff, type ChannelConnection } from "@/lib/channel-fanout/policy";
import type { AutoCollectResult, EveningCollectResult } from "./contracts";

/**
 * BL-142 (owner, Telegram 2026-10-06, msgs 1867/1868/1874): the dashboard's automatic Analytics collection for EVERY
 * connected channel, not only the active one (BL-284: also run by the server tick with no session, see
 * `composition/server-daily-collection.ts`) -- the same shape as BL-141's Reach sync, with the shared rules from
 * `channel-fanout` (which credentials, error codes, background backoff).
 *
 * - The session's active channel uses the session's credentials and is collected first, while the dashboard waits, as
 *   it always was. Every other channel ("background") runs after the response, with its OWN Google user's credentials,
 *   through the same per-channel functions -- so their active-channel check still applies: a user who has since
 *   switched to another channel fails closed for this one instead of collecting it with a token that is no longer its
 *   own.
 * - The per-channel functions are injected; `index.ts` passes the quota-guarded versions (BL-117 reserve, quota ledger
 *   attribution), so a background channel is held back exactly like the active one. Channels run one after another, so
 *   each sees the quota the previous one left.
 * - Per channel: rolling collection, then the weekly report -- also when the collection failed (the report is built
 *   from stored data; the old dashboard chain ran it with `.finally()` for the same reason).
 * - `collectMetrics` marks a channel collected only after a successful run, so nothing else would stop a failing
 *   background channel from being retried, at full quota, on every dashboard load: a background failure holds that
 *   channel back for BACKGROUND_FAILURE_BACKOFF_HOURS (in-process). The active channel is retried at once, as before.
 * - Only one all-channels run at a time per process (a reload or a second tab would otherwise collect every channel
 *   twice while the first run is still going).
 * - History catch-up (BL-118) is only planned here; the caller runs the returned list after its response.
 * - One channel failing never stops the others (AGENTS.md §M). A reason a background channel was not collected is
 *   reported through `onBackgroundIssue` (logged); Analytics has no persisted per-attempt record to keep it in.
 */
export type AutoCollectAllDeps = {
  listChannelConnections(): Promise<ChannelConnection[]>;
  runAutoCollectionIfStale(input: unknown): Promise<AutoCollectResult>;
  runWeeklyReportIfDue(input: unknown): Promise<unknown>;
  getHistoryCatchUpPlan(input: unknown): Promise<{ videoRanges: readonly unknown[]; channelRange: unknown | null }>;
  backoff: BackgroundFailureBackoff;
  onBackgroundIssue?(channelId: string, message: string): void;
  /** BL-284: a background channel was collected (or found current) -- its logged reason may be logged again next time. */
  onBackgroundRecovered?(channelId: string): void;
};

export type AutoCollectChannelOutcome =
  | { channelId: string; collection: "collected" | "current" }
  | { channelId: string; collection: "skipped_no_user" }
  | { channelId: string; collection: "skipped_backoff"; since: string; reason: string }
  | { channelId: string; collection: "failed"; error: string; code?: string };

export type AutoCollectAllResult = {
  channels: AutoCollectChannelOutcome[];
  /** Channels whose history still has gaps, with the credentials to close them (run after the response). */
  catchUps: Array<{ channelId: string; credentialRef: { userId: string } }>;
  /** BL-166: channels collected (or current) this run, with their credentials -- their due milestones run after the response. */
  milestones: Array<{ channelId: string; credentialRef: { userId: string } }>;
};

/** Process-wide (on `globalThis`, like the operation registry): every module copy Next loads must share the flag. */
const runFlag: { active: boolean } = ((globalThis as unknown as Record<symbol, { active: boolean } | undefined>)[
  Symbol.for("youtube-operations-manager.analytics-all-channels-run")
] ??= { active: false });

/** Claims the single all-channels run of this process; false while another one is still going. */
export function beginAllChannelsRun(): boolean {
  if (runFlag.active) return false;
  runFlag.active = true;
  return true;
}

export function endAllChannelsRun(): void {
  runFlag.active = false;
}

/**
 * Collects either the session's active channel (`which: "active"`) or every other connected channel (`"background"`),
 * one after another. `activeChannelId` is resolved once by the caller and used for both parts.
 *
 * BL-284: the server tick has no session -- `sessionUserId: null, activeChannelId: null, which: "background"`: every channel is
 * a background channel with its own connected user, and a channel without one is skipped (never another user's token).
 */
export async function runAutoCollectionForChannels(
  deps: AutoCollectAllDeps,
  input: {
    sessionUserId: string | null;
    activeChannelId: string | null;
    which: "active" | "background";
    /** BL-284 review: asked before each channel; true = stop here (a server pass abandoned at its deadline). */
    shouldStop?: () => boolean;
  }
): Promise<AutoCollectAllResult> {
  const connections = await deps.listChannelConnections();
  const background = input.which === "background";
  const targets: ChannelConnection[] = background
    ? connections.filter((c) => c.channelId !== input.activeChannelId)
    : input.activeChannelId
      ? [{ channelId: input.activeChannelId, connectedUserId: connections.find((c) => c.channelId === input.activeChannelId)?.connectedUserId ?? null }]
      : [];

  const channels: AutoCollectChannelOutcome[] = [];
  const catchUps: AutoCollectAllResult["catchUps"] = [];
  const milestones: AutoCollectAllResult["milestones"] = [];

  for (const connection of targets) {
    if (input.shouldStop?.()) break;
    const { channelId } = connection;
    const userId = credentialUserIdFor(connection, { activeChannelId: input.activeChannelId, sessionUserId: input.sessionUserId });
    if (!userId) {
      deps.onBackgroundIssue?.(channelId, "not collected: no Google account is connected for this channel");
      channels.push({ channelId, collection: "skipped_no_user" });
      continue;
    }
    const held = background ? deps.backoff.blocking(channelId) : null;
    if (held) {
      channels.push({ channelId, collection: "skipped_backoff", since: held.at.toISOString(), reason: held.reason });
      continue;
    }
    const credentialRef = { userId };
    let collectionFailed = false;

    try {
      const result = await deps.runAutoCollectionIfStale({ credentialRef, channelId });
      channels.push({ channelId, collection: result.ranCollection ? "collected" : "current" });
      if (background) {
        deps.backoff.recordSuccess(channelId);
        deps.onBackgroundRecovered?.(channelId);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = errorCodeOf(error);
      collectionFailed = true;
      channels.push({ channelId, collection: "failed", error: message, ...(code ? { code } : {}) });
      if (background) {
        deps.backoff.recordFailure(channelId, code ?? message);
        deps.onBackgroundIssue?.(channelId, `not collected: ${code ?? message}`);
      }
    }

    try {
      await deps.runWeeklyReportIfDue({ credentialRef, channelId });
    } catch {
      // Local and best-effort: the due-week check retries on the next dashboard load.
    }

    // A channel whose collection just failed would fail the catch-up (and its milestones) the same way: plan it on a later load.
    if (collectionFailed) continue;
    milestones.push({ channelId, credentialRef });
    try {
      const plan = await deps.getHistoryCatchUpPlan({ credentialRef, channelId });
      if (plan.videoRanges.length > 0 || plan.channelRange) catchUps.push({ channelId, credentialRef });
    } catch {
      // Planning is best-effort (and refused for a channel whose user switched away).
    }
  }

  return { channels, catchUps, milestones };
}

export type EveningChannelOutcome =
  | { channelId: string; outcome: "collected" }
  | { channelId: string; outcome: "skipped"; reason: Extract<EveningCollectResult, { ranCollection: false }>["reason"] | "no_connected_user" }
  | { channelId: string; outcome: "failed"; error: string; code?: string };

/**
 * BL-181 (FO-REQ-0020 §2.3): the evening re-collect for every connected channel -- the session's active channel first with the
 * session's credentials, then every other one with its OWN Google user's (the same rule as the daily run above). Each channel decides
 * for itself whether anything is due (`runEveningCollectionIfDue`); one channel failing never stops the others (AGENTS.md §M).
 */
export async function runEveningCollectionForChannels(
  deps: {
    listChannelConnections(): Promise<ChannelConnection[]>;
    runEveningCollectionIfDue(input: unknown): Promise<EveningCollectResult>;
    onBackgroundIssue?(channelId: string, message: string): void;
    onBackgroundRecovered?(channelId: string): void;
  },
  input: { sessionUserId: string | null; activeChannelId: string | null }
): Promise<{ channels: EveningChannelOutcome[] }> {
  const connections = await deps.listChannelConnections();
  const ordered = [
    ...connections.filter((c) => c.channelId === input.activeChannelId),
    ...connections.filter((c) => c.channelId !== input.activeChannelId),
  ];
  const channels: EveningChannelOutcome[] = [];
  for (const connection of ordered) {
    const { channelId } = connection;
    const userId = credentialUserIdFor(connection, { activeChannelId: input.activeChannelId, sessionUserId: input.sessionUserId });
    if (!userId) {
      channels.push({ channelId, outcome: "skipped", reason: "no_connected_user" });
      continue;
    }
    try {
      const result = await deps.runEveningCollectionIfDue({ credentialRef: { userId }, channelId });
      channels.push(result.ranCollection ? { channelId, outcome: "collected" } : { channelId, outcome: "skipped", reason: result.reason });
      if (channelId !== input.activeChannelId) deps.onBackgroundRecovered?.(channelId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = errorCodeOf(error);
      channels.push({ channelId, outcome: "failed", error: message, ...(code ? { code } : {}) });
      if (channelId !== input.activeChannelId) deps.onBackgroundIssue?.(channelId, `evening re-collect failed: ${code ?? message}`);
    }
  }
  return { channels };
}

/** BL-181: an evening outcome after which nothing more can happen for the channel this evening. */
export function isFinalEveningOutcome(outcome: EveningChannelOutcome): boolean {
  return outcome.outcome !== "skipped" || (outcome.reason !== "not_yet" && outcome.reason !== "quota_reserve");
}

/**
 * BL-181/BL-284: the local date whose evening is done for every channel, in-process and shared (on `globalThis`) by the page's
 * evening route and the server tick, so neither asks again that evening once the other settled it.
 */
export const eveningDoneMemo: { doneFor: string | null } = ((globalThis as unknown as Record<symbol, { doneFor: string | null } | undefined>)[
  Symbol.for("youtube-operations-manager.analytics-evening-done")
] ??= { doneFor: null });

/**
 * BL-284: whether the server tick has a daily collection to run -- local reads only (the freshness gate through
 * `isAutoCollectionCurrent`, no API call, no quota-reserve call). A channel without a connected user, or held back by the background
 * backoff, does not count; a channel whose check fails counts as due, so the collection itself meets (and records) the failure.
 */
export async function isAnyAutoCollectionDue(deps: {
  listChannelConnections(): Promise<ChannelConnection[]>;
  isAutoCollectionCurrent(input: unknown): Promise<boolean>;
  backoff: Pick<BackgroundFailureBackoff, "blocking">;
}): Promise<boolean> {
  for (const { channelId, connectedUserId } of await deps.listChannelConnections()) {
    if (!connectedUserId || deps.backoff.blocking(channelId)) continue;
    const current = await deps.isAutoCollectionCurrent({ credentialRef: { userId: connectedUserId }, channelId }).catch(() => false);
    if (!current) return true;
  }
  return false;
}
