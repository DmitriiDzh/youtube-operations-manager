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

/**
 * BL-287 stage 2 (ADR 0079 §3, DRAFT_CHANNEL_PLAN.md §3.2): the user id an agent session on a draft runs under. It never exists in
 * `users` and never holds a Google token (`getUserOAuthTokens` answers null for it), so any credential lookup inside a draft session
 * fails even if a `CHANNEL_NOT_BOUND` check were missed. Derived from the draft id alone: a token row is valid for a draft only when
 * its user is exactly this value.
 */
export const DRAFT_AGENT_USER_PREFIX = "ytmdraft-user:";

export function draftAgentUserId(draftId: string): string {
  return `${DRAFT_AGENT_USER_PREFIX}${draftId}`;
}

/** True for anything shaped like a draft agent user id (any case, padded): such a user never gets credentials. */
export function isDraftAgentUserId(userId: unknown): boolean {
  return typeof userId === "string" && userId.trim().toLowerCase().startsWith(DRAFT_AGENT_USER_PREFIX);
}

/**
 * BL-287 review fix 3: a draft agent user never gets a YouTube client (the read gateway's credential constructors call this before reading
 * any token) -- `CHANNEL_NOT_BOUND`, the same answer as for the draft id itself. Any other user id passes unchanged.
 */
export function assertNotDraftAgentUser(userId: string | null | undefined): void {
  if (!isDraftAgentUserId(userId)) return;
  throw new DomainError({
    code: "CHANNEL_NOT_BOUND",
    message: "This is a draft channel's agent session with no YouTube channel yet: nothing can be read from or written to YouTube for it.",
    details: { userId },
  });
}

/**
 * The first draft-looking channel id among a tool call's top-level arguments whose name ends in `channelId` (any case: `channelId`,
 * `toChannelId`, `watchlistChannelId`, …), or null. Used by the agent endpoints' draft gates: a tool not open for drafts is refused
 * whatever field names the draft.
 */
export function findDraftChannelArgument(args: unknown): string | null {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return null;
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    if (/channelid$/i.test(key) && looksLikeDraftChannelId(value)) return String(value);
  }
  return null;
}

/**
 * BL-287 stage 3b (ADR 0079 §3.1): the review alert routes' channel list -- the connected channels, plus the owner's active scope when
 * it is a draft (his open draft, already checked against the registry by `channel-access`). Any other active scope adds nothing.
 */
export function withOpenDraft(channelIds: readonly string[], activeChannelId: string | null): string[] {
  if (activeChannelId === null || !isDraftChannelId(activeChannelId) || channelIds.includes(activeChannelId)) return [...channelIds];
  return [...channelIds, activeChannelId];
}

export {
  API_CHANNEL_ROUTE_CLASSES,
  API_TOP_LEVEL_ROUTE_CLASSES,
  DRAFT_OPEN_CHANNEL_ROUTES,
  draftChannelRouteDecision,
  OPEN_DRAFT_ALLOWED_CREDENTIAL_ROUTES,
  OPEN_DRAFT_REFUSED_ROUTES,
  OPEN_DRAFT_REFUSED_TOP_LEVEL,
  openDraftRouteRefused,
  type ApiChannelRouteClass,
  type ApiTopLevelRouteClass,
  type DraftRouteDecision,
} from "./route-classes";
