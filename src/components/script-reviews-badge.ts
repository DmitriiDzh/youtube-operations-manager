"use client";

import { useEffect, useState } from "react";
import { startVisibleInterval } from "./visible-interval";

// BL-295 (ADR 0080, SCRIPT_SHOT_REVIEW_PLAN.md §4): the «Сценарий» tab's badge -- how many of the channel's script reviews wait for the
// owner. Its own read once a minute, so Media works without the script-reviews module (AGENTS.md §M); a failed read shows no badge.
// It asks the count-only view (`?view=count`): the document alone, no file work.

/** Pure: the badge from the read (null when it failed). */
export function scriptsWaitingBadge(read: { waiting: number } | null): number {
  return Math.max(0, read?.waiting ?? 0);
}

/** Pure: the badge's address -- the count-only view of the owner's list. */
export function scriptsWaitingUrl(channelId: string): string {
  return `/api/channels/${encodeURIComponent(channelId)}/script-reviews?view=count`;
}

export function useScriptsWaiting(channelId: string | null): number {
  const [state, setState] = useState<{ channelId: string | null; waiting: number }>({ channelId: null, waiting: 0 });
  useEffect(() => {
    if (!channelId) return;
    let cancelled = false;
    const url = scriptsWaitingUrl(channelId);
    const read = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void fetch(url)
        .then((res) => (res.ok ? (res.json() as Promise<{ waiting: number }>) : null))
        .catch(() => null)
        .then((body) => {
          if (!cancelled) setState({ channelId, waiting: scriptsWaitingBadge(body) });
        });
    };
    read();
    const stopPolling = startVisibleInterval(read, 60_000);
    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [channelId]);
  return state.channelId === channelId ? state.waiting : 0;
}
