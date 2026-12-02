import { getServerSession } from "next-auth";
import { after, NextResponse } from "next/server";
import { authOptions } from "@/lib/auth";
import { beginAllChannelsRun, createAnalyticsCore, endAllChannelsRun } from "@/lib/analytics";
import { createChannelAccessCore } from "@/lib/channel-access";
import { DomainError } from "@/lib/analytics/contracts";
import { runAnalyticsFollowOns } from "@/composition/analytics-follow-ons";
import { getVideoMetadataErrorStatus } from "@/app/api/video-metadata/error-status";
import { getAnalyticsDataSync, importPeersFirst } from "@/lib/analytics-data-sync";
import { createVideoCommentsCore } from "@/lib/video-comments";

export type AutoCollectAllDeps = {
  getSession: () => Promise<{ user?: { id?: string | null } } | null>;
  core: Pick<ReturnType<typeof createAnalyticsCore>, "runAutoCollectionForChannels" | "runHistoryCatchUp" | "collectDueMilestones" | "collectDueBreakdowns" | "collectDueSearchTerms" | "collectDueSuggestedSources">;
  getActiveChannelId: (userId: string) => Promise<string | null>;
  /** Runs work after the response is sent (Next's `after`); injectable for tests. */
  runAfter: (work: () => Promise<void>) => void;
  /** The process-wide single all-channels run (analytics/auto-collect-all.ts); injectable for tests. */
  beginRun: () => boolean;
  endRun: () => void;
  /** BL-151: import the other devices' rows before deciding what is stale. `pending` = still importing: do not collect now. */
  importPeers?: () => Promise<{ imported: number; pending: boolean }>;
  /** BL-151: publish this device's new rows once the background collection is done. */
  publishLocal?: () => Promise<unknown>;
  /** BL-171: the own-video comments (their own module, a Data API read), after the analytics steps. */
  collectDueComments?: (input: { credentialRef: { userId: string }; channelId: string }) => Promise<unknown>;
  /** BL-196: whether the active channel's automatic collection would be refused as current (read-only, no import, no quota). */
  isActiveCurrent?: (input: { credentialRef: { userId: string }; channelId: string }) => Promise<boolean>;
};

// BL-142 (owner, Telegram 2026-10-06, msgs 1867/1868/1874): the dashboard's automatic Analytics collection, once per
// load, for every connected channel (analytics/auto-collect-all.ts). Replaces the dashboard's per-channel
// auto-collect + weekly-report calls; those routes stay for anything else that calls them. A real local mutation, so
// src/proxy.ts gates it like any other POST.
// - The session's active channel is collected while the dashboard waits, as before; every other channel, and then the
//   BL-118 history catch-up of every channel with a gap, run after the response, one after another (a long job must
//   not hold the dashboard).
// - One all-channels run at a time per process: a reload or a second tab while one is still going does nothing.
// - The active channel is resolved once and used throughout; the response holds only that channel (ADR 0004).
let sharedCore: ReturnType<typeof createAnalyticsCore> | null = null;
/** One analytics core for the route's default deps (the collection and the BL-196 "current?" check use the same one). */
function defaultCore() {
  return (sharedCore ??= createAnalyticsCore());
}

export function createAutoCollectAllHandler(
  deps: AutoCollectAllDeps = {
    getSession: () => getServerSession(authOptions),
    core: defaultCore(),
    getActiveChannelId: (userId) => createChannelAccessCore().getActiveChannelId(userId),
    runAfter: (work) => after(work),
    beginRun: beginAllChannelsRun,
    endRun: endAllChannelsRun,
    importPeers: importPeersFirst,
    publishLocal: () => getAnalyticsDataSync().publishLocal(),
    collectDueComments: (input) => createVideoCommentsCore().collectDueComments(input),
    isActiveCurrent: (input) => defaultCore().isAutoCollectionCurrent(input),
  }
) {
  /** Everything after the active channel's part, in order (BL-196: shared by the collected and the already-current loads). */
  async function runBackgroundPart(sessionUserId: string, activeChannelId: string | null, active: Awaited<ReturnType<AutoCollectAllDeps["core"]["runAutoCollectionForChannels"]>>) {
    const background = await deps.core.runAutoCollectionForChannels({ sessionUserId, activeChannelId, which: "background" });
    // BL-284: the follow-on steps have one owner, shared with the server tick (composition/analytics-follow-ons.ts).
    await runAnalyticsFollowOns(
      { core: deps.core, collectDueComments: deps.collectDueComments },
      { catchUps: [...active.catchUps, ...background.catchUps], milestones: [...active.milestones, ...background.milestones] }
    );
  }

  return async function POST() {
    const session = await deps.getSession();
    const sessionUserId = session?.user?.id;
    if (!sessionUserId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    if (!deps.beginRun()) return NextResponse.json({ channels: [], catchUpScheduled: false, inProgress: true });
    let handedOff = false;
    try {
      const activeChannelId = await deps.getActiveChannelId(sessionUserId);
      // BL-196 (FAST_STARTUP_PLAN.md §2 B): a reload while the active channel is already current answers at once; the other
      // computer's import, the active channel's weekly report and catch-up plan and every other channel run after the answer, in the
      // same order as a collecting load. A failing check falls back to the full path.
      const activeCurrent =
        activeChannelId && deps.isActiveCurrent
          ? await deps.isActiveCurrent({ credentialRef: { userId: sessionUserId }, channelId: activeChannelId }).catch(() => false)
          : false;
      if (activeChannelId && activeCurrent) {
        deps.runAfter(async () => {
          try {
            const peers = deps.importPeers ? await deps.importPeers() : { imported: 0, pending: false };
            // Still importing: as on a collecting load, nothing runs on this load.
            if (peers.pending) return;
            const active = await deps.core.runAutoCollectionForChannels({ sessionUserId, activeChannelId, which: "active" });
            await runBackgroundPart(sessionUserId, activeChannelId, active);
          } catch {
            // Background work is best-effort; the next dashboard load tries again.
          } finally {
            deps.endRun();
            await deps.publishLocal?.().catch(() => undefined);
          }
        });
        handedOff = true;
        return NextResponse.json({ channels: [{ channelId: activeChannelId, collection: "current" }], catchUpScheduled: false, importedFromPeers: 0 });
      }

      const peers = deps.importPeers ? await deps.importPeers() : { imported: 0, pending: false };
      if (peers.pending) {
        // The other computer's rows are still arriving: collecting now would race that import (plan: wait for the next load).
        // The run is released by the `finally` below (nothing was handed off).
        return NextResponse.json({ channels: [], catchUpScheduled: false, importedFromPeers: 0, importPending: true });
      }
      const importedFromPeers = peers.imported;
      const active = await deps.core.runAutoCollectionForChannels({ sessionUserId, activeChannelId, which: "active" });

      deps.runAfter(async () => {
        try {
          await runBackgroundPart(sessionUserId, activeChannelId, active);
        } catch {
          // Background work is best-effort; the next dashboard load tries again.
        } finally {
          deps.endRun();
          await deps.publishLocal?.().catch(() => undefined);
        }
      });
      handedOff = true;

      return NextResponse.json({ channels: active.channels, catchUpScheduled: active.catchUps.length > 0, importedFromPeers });
    } catch (error) {
      if (error instanceof DomainError) {
        return NextResponse.json(
          { error: error.code, message: error.message, details: error.details },
          { status: getVideoMetadataErrorStatus(error.code) }
        );
      }
      return NextResponse.json(
        { error: "internal_error", message: error instanceof Error ? error.message : "Unknown error" },
        { status: 500 }
      );
    } finally {
      // The background part releases the run itself; release here only if it was never handed off.
      if (!handedOff) deps.endRun();
    }
  };
}

export const POST = createAutoCollectAllHandler();
