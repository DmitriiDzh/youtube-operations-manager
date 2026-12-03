import { DomainError } from "@/lib/shared-domain";

// ---------------------------------------------------------------------------
// BL-287 (ADR 0079, docs/roadmap/plans/DRAFT_CHANNEL_PLAN.md §3.1): which channel ids are drafts. A draft channel is a channel
// idea with no YouTube channel behind it; its id is `ytmdraft-<22 base64url>` and never starts with `UC`. This file is a pure
// leaf (no `node:` import, no database), so the proxy, the server modules and later the browser can all use the one rule
// (AGENTS.md §M). The id generator lives in `./new-id` (it needs `node:crypto`).
// ---------------------------------------------------------------------------

import { DRAFT_CHANNEL_ID_PATTERN, DRAFT_CHANNEL_ID_PREFIX } from "./constants";

export { DRAFT_CHANNEL_ID_PATTERN, DRAFT_CHANNEL_ID_PREFIX };

/** True only for a well-formed draft id. Use `assertBoundChannel` (not this) to refuse: it is wider on purpose. */
export function isDraftChannelId(value: unknown): value is string {
  return typeof value === "string" && DRAFT_CHANNEL_ID_PATTERN.test(value);
}

/**
 * True for anything that names, or tries to name, a draft: the prefix in any letter case after trimming, well-formed or not.
 * Fail closed -- a malformed `ytmdraft-x` or ` YTMDRAFT-…` is never treated as a real channel.
 */
export function looksLikeDraftChannelId(value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase().startsWith(DRAFT_CHANNEL_ID_PREFIX);
}

/**
 * Refuses a draft channel id before anything acts for it on YouTube (`CHANNEL_NOT_BOUND`): a draft has no YouTube channel, so no
 * YouTube read or write may run for it. Called first by `write-context.assertWriteChannel`, by the proxy for YouTube-only routes,
 * and by YouTube-side cores. Anything else (a `UC…` id, or any non-draft string) passes unchanged; null/undefined pass too --
 * the caller's own "channel required" check owns that case.
 */
export function assertBoundChannel(channelId: string | null | undefined): void {
  if (channelId === null || channelId === undefined) return;
  if (looksLikeDraftChannelId(channelId)) {
    throw new DomainError({
      code: "CHANNEL_NOT_BOUND",
      message: "This is a draft channel with no YouTube channel yet: nothing can be read from or written to YouTube for it.",
      details: { channelId },
    });
  }
}

export {
  API_CHANNEL_ROUTE_CLASSES,
  API_TOP_LEVEL_ROUTE_CLASSES,
  DRAFT_OPEN_CHANNEL_ROUTES,
  draftChannelRouteDecision,
  type ApiChannelRouteClass,
  type ApiTopLevelRouteClass,
  type DraftRouteDecision,
} from "./route-classes";
