// ---------------------------------------------------------------------------
// BL-287 (ADR 0079 §3, DRAFT_CHANNEL_PLAN.md §3.2 / §5): every Web API route family classified for draft channels, so a draft id
// can never reach a route that acts on YouTube. Pure data and one pure decision function, used by `src/proxy.ts` (the one choke
// point every `/api/*` request passes) and pinned by `route-classes.test.ts` against the real `src/app/api` folders: a new folder
// that is not classified here fails the test, and the proxy refuses a draft id on it anyway (fail closed).
// ---------------------------------------------------------------------------

import { DRAFT_CHANNEL_ID_PREFIX } from "./constants";

/**
 * A folder under `src/app/api/channels/[channelId]/`:
 * - `youtube_only`: the routes read from or write to YouTube, or hold YouTube-only data -- never for a draft;
 * - `draft`: the routes serve production work a draft also does; they open for a draft only in the stage that makes their module
 *   draft-aware (the stage number, plan §7), listed in `DRAFT_OPEN_CHANNEL_ROUTES` from then on.
 */
export type ApiChannelRouteClass = { class: "youtube_only" } | { class: "draft"; opensInStage: number };

export const API_CHANNEL_ROUTE_CLASSES: Readonly<Record<string, ApiChannelRouteClass>> = Object.freeze({
  // Production work a draft does (plan §4.1).
  "clip-reviews": { class: "draft", opensInStage: 4 },
  "editorial-profile": { class: "draft", opensInStage: 3 },
  "image-reviews": { class: "draft", opensInStage: 3 },
  "music-library": { class: "draft", opensInStage: 4 },
  "package-reviews": { class: "draft", opensInStage: 3 },
  "publishing-plans": { class: "draft", opensInStage: 4 },
  "storyboard-settings": { class: "draft", opensInStage: 3 },
  storyboards: { class: "draft", opensInStage: 3 },
  "video-costs": { class: "draft", opensInStage: 4 },
  "video-projects": { class: "draft", opensInStage: 4 },
  voices: { class: "draft", opensInStage: 4 },
  "weekly-build": { class: "draft", opensInStage: 4 },
  // YouTube surfaces a draft never reaches (plan §4.2).
  analytics: { class: "youtube_only" },
  "ai-localization": { class: "youtube_only" },
  batches: { class: "youtube_only" },
  "change-drafts": { class: "youtube_only" },
  "change-sets": { class: "youtube_only" },
  "channel-branding": { class: "youtube_only" },
  "channel-localizations": { class: "youtube_only" },
  "language-defaults": { class: "youtube_only" },
  "language-settings": { class: "youtube_only" },
  "live-stream": { class: "youtube_only" },
  "local-video-cleanup": { class: "youtube_only" },
  "localization-requests": { class: "youtube_only" },
  "localization-review": { class: "youtube_only" },
  localizations: { class: "youtube_only" },
  publishing: { class: "youtube_only" },
  "publishing-settings": { class: "youtube_only" },
  reach: { class: "youtube_only" },
  videos: { class: "youtube_only" },
  "worker-actions": { class: "youtube_only" },
});

/** The `draft` folders already open for a draft. Empty in stage 1: every module behind them still refuses a non-connected channel. */
export const DRAFT_OPEN_CHANNEL_ROUTES: ReadonlySet<string> = new Set<string>();

/**
 * A top-level folder under `src/app/api/`:
 * - `youtube`: some route reads from or writes to YouTube (or YouTube Analytics) with a stored Google identity -- a draft scope
 *   must never reach it (refused through the owner's open-draft scope from stage 3, plan §3.3);
 * - `local`: local data, other services or this app's own state only;
 * - `channels`: `channels/[channelId]/…` is classified folder by folder above; the plain `channels` routes are YouTube;
 * - `agent_endpoint`: the MCP endpoints, which carry their own channel scope (stage 2);
 * - `auth`: NextAuth.
 */
export type ApiTopLevelRouteClass = "youtube" | "local" | "channels" | "agent_endpoint" | "auth";

export const API_TOP_LEVEL_ROUTE_CLASSES: Readonly<Record<string, ApiTopLevelRouteClass>> = Object.freeze({
  activity: "local",
  "agent-operations": "local",
  "agent-proposals": "local",
  "agent-tokens": "youtube",
  "ai-connections": "local",
  analytics: "youtube",
  auth: "auth",
  "change-drafts": "local",
  "channel-connections": "youtube",
  "channel-workspaces": "local",
  channels: "channels",
  "cloud-connection": "local",
  "cloud-credentials": "local",
  "decision-engine": "local",
  "device-handoff": "local",
  "device-sync": "local",
  "disk-guard": "local",
  "draft-channels": "local",
  "elevenlabs-speech": "local",
  "factory-agent-token": "local",
  "gemini-media": "local",
  "generation-plans": "local",
  "live-streams": "youtube",
  "localization-alerts": "local",
  "logical-paths": "local",
  "market-assignments": "local",
  "market-intelligence": "youtube",
  mcp: "agent_endpoint",
  "media-generation": "local",
  "media-jobs": "local",
  "operation-lock": "local",
  operations: "local",
  "package-review-alerts": "local",
  presence: "local",
  "producer-agent-token": "local",
  publishing: "youtube",
  "publishing-alerts": "local",
  quota: "local",
  reach: "youtube",
  "remote-access": "local",
  "restart-when-idle": "local",
  "review-notify": "local",
  servers: "local",
  settings: "local",
  social: "local",
  "storyboard-alerts": "local",
  "system-topic": "local",
  "ui-language": "local",
  "video-metadata": "youtube",
  vidiq: "local",
  "weekly-build": "local",
  youtube: "youtube",
});

export type DraftRouteDecision =
  | { refuse: false }
  | { refuse: true; status: 400 | 409; code: "invalid_request" | "CHANNEL_NOT_BOUND"; channelId: string | null };

/**
 * What the proxy does with one request path. Only `/api/channels/<id>/…` names a channel in its path. A draft id there (the prefix
 * in any case, after percent-decoding) is refused unless its folder is classified `draft` AND already open; an unclassified folder
 * is refused too. A channel segment that cannot be decoded is refused outright (it could hide a draft id). Everything else passes.
 */
export function draftChannelRouteDecision(pathname: string): DraftRouteDecision {
  const parts = pathname.split("/");
  // ["", "api", "channels", "<id>", "<folder>", ...]
  if (parts[1] !== "api" || parts[2] !== "channels" || parts.length < 4) return { refuse: false };
  let channelId: string;
  try {
    channelId = decodeURIComponent(parts[3]);
  } catch {
    return { refuse: true, status: 400, code: "invalid_request", channelId: null };
  }
  if (!channelId.trim().toLowerCase().startsWith(DRAFT_CHANNEL_ID_PREFIX)) return { refuse: false };
  const folder = parts[4] ?? "";
  const entry = Object.prototype.hasOwnProperty.call(API_CHANNEL_ROUTE_CLASSES, folder) ? API_CHANNEL_ROUTE_CLASSES[folder] : undefined;
  if (entry?.class === "draft" && DRAFT_OPEN_CHANNEL_ROUTES.has(folder)) return { refuse: false };
  return { refuse: true, status: 409, code: "CHANNEL_NOT_BOUND", channelId };
}
