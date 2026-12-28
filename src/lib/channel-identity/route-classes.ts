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
  // BL-297 (ADR 0082): the episode view reads the review modules above (all open for a draft); read-only.
  episodes: { class: "draft", opensInStage: 4 },
  "image-reviews": { class: "draft", opensInStage: 3 },
  "music-library": { class: "draft", opensInStage: 4 },
  "package-reviews": { class: "draft", opensInStage: 3 },
  "publishing-plans": { class: "draft", opensInStage: 4 },
  // BL-295 (ADR 0080, SCRIPT_SHOT_REVIEW_PLAN.md §2): the owner's script-by-shot review works on a draft as image review does.
  "script-reviews": { class: "draft", opensInStage: 4 },
  "storyboard-settings": { class: "draft", opensInStage: 3 },
  storyboards: { class: "draft", opensInStage: 3 },
  "video-costs": { class: "draft", opensInStage: 4 },
  "video-projects": { class: "draft", opensInStage: 4 },
  // BL-296 (ADR 0081, VOICE_CASTING_REVIEW_PLAN.md §2): the owner's voice casting works on a draft as image review does.
  "voice-castings": { class: "draft", opensInStage: 4 },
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

/**
 * The `draft` folders already open for a draft (empty in stages 1-3a; every `draft` folder from stage 4). Stage 3b (DRAFT_CHANNEL_PLAN.md §7.4) opens the owner package
 * review, image review, storyboards (with their setting) and the editorial profile's conflict routes: their modules accept an active
 * draft as "connected here" and every route in them checks `assertActiveChannel` (the open draft). A draft id still has to be the
 * owner's open draft: another draft or a deleted one answers `CHANNEL_NOT_ACTIVE` from the route.
 */
export const DRAFT_OPEN_CHANNEL_ROUTES: ReadonlySet<string> = new Set<string>([
  "editorial-profile",
  // BL-297: read-only over the draft-open review modules; the route checks `assertActiveChannel` in its `handlers.ts`.
  "episodes",
  "image-reviews",
  "package-reviews",
  "storyboard-settings",
  "storyboards",
  // Stage 4 (DRAFT_CHANNEL_PLAN.md §7.5): the remaining production surfaces. Their modules accept an active draft as "connected here"
  // (or find its files only while it is active: `channel-workspaces.getWorkspace`); a plan move's YouTube side refuses a draft
  // (`composition/publishing-plan-moves.ts`), so a draft's week template and plan stay without YouTube dates (owner TG 5373).
  "clip-reviews",
  "music-library",
  "publishing-plans",
  // BL-295: the script-reviews module accepts an active draft as "connected here" (`isChannelAvailableHere`); every route checks
  // `assertActiveChannel` in its `handlers.ts`.
  "script-reviews",
  "video-costs",
  "video-projects",
  // BL-296: the voice-castings module accepts an active draft as "connected here" (`isChannelAvailableHere`); every route checks
  // `assertActiveChannel` in its `handlers.ts`.
  "voice-castings",
  "voices",
  "weekly-build",
]);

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
  // BL-300 (ADR 0083): the GameDesign role's token management -- no channel.
  "gamedesign-agent-token": "local",
  // BL-302: the owner's voice-batch routes -- no channel, no YouTube credentials.
  "gamedesign-voice": "local",
  publishing: "youtube",
  "publishing-alerts": "local",
  quota: "local",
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

// ---------------------------------------------------------------------------
// BL-287 stage 3 (ADR 0079 §3.3, DRAFT_CHANNEL_PLAN.md AC-DC-22): what the Web API refuses while the owner has a draft channel OPEN.
// The Web session is still a real Google user, so any route that reads or writes YouTube with the session's credentials -- or shows
// the real channel's YouTube data -- would show (or change) the real channel under the draft. `src/proxy.ts` refuses these with 409
// `CHANNEL_NOT_BOUND` while a draft is open; `route-classes.test.ts` pins every route file that builds YouTube credentials to either
// this refusal or an explicit allowance with its reason.
// ---------------------------------------------------------------------------

/** Top-level folders refused whole while a draft is open. */
export const OPEN_DRAFT_REFUSED_TOP_LEVEL: ReadonlySet<string> = new Set([
  "youtube", // the session's own channel: channel info, videos, playlists
  "video-metadata", // Video Details read / apply with the session's credentials
  "decision-engine", // hypotheses over the real channel's stored analytics, experiments executed through Change Sets
]);

/** Single routes refused while a draft is open (`*` = one path segment). */
export const OPEN_DRAFT_REFUSED_ROUTES: readonly string[] = Object.freeze([
  "/api/channels", // the session channel's list / sync (plain `channels` routes)
  "/api/channels/sync",
  "/api/analytics/auto-collect-all", // the dashboard's collection: the session's active channel with the session's credentials
  "/api/analytics/evening-collect",
  "/api/publishing/refresh-stale",
  // Research collection with the session's credentials (public data of other channels). AC-DC-22 as written: refused while a draft
  // is open; the research tab's local reads stay available (plan §6, stage 5 decides whether collection should run under a draft).
  "/api/market-intelligence/music-chart",
  "/api/market-intelligence/discover",
  "/api/market-intelligence/collect-if-stale",
  "/api/market-intelligence/channels/*/fetch-public-snapshot",
  "/api/market-intelligence/research-requests/*/approve",
  "/api/market-intelligence/collection-requests/*/approve",
]);

/**
 * Route files that build YouTube credentials and stay allowed while a draft is open, each with why it cannot show or change the real
 * channel under the draft. Keys are route paths with `*` for a dynamic segment.
 */
export const OPEN_DRAFT_ALLOWED_CREDENTIAL_ROUTES: Readonly<Record<string, string>> = Object.freeze({
  "/api/channel-connections/health":
    "probes each connected channel's own refresh token at Google's token endpoint (no YouTube read, never the session's credentials " +
    "for another channel); the session id only marks which row is active. The re-login prompt must keep working while a draft is open.",
});
// Not credential routes, so not listed: `/api/channel-connections` (the stored channels for the switcher -- needed to leave a draft)
// and `/api/agent-tokens` (issuing a real channel's key reads that channel's own connected identity; a draft's key needs no Google).

function matchesRoutePattern(pattern: string, parts: readonly string[]): boolean {
  const patternParts = pattern.split("/");
  if (patternParts.length !== parts.length) return false;
  return patternParts.every((p, i) => p === "*" || p === parts[i]);
}

/**
 * True when `src/proxy.ts` must refuse this path while the session's user has a draft open. `/api/channels/<id>/…` with a real
 * (non-draft) id is refused whole, its production (`draft`) folders included (BL-287 review fix 2): the draft view sends only the
 * draft id, and a real channel's production route can act on YouTube (`publishing-plans/move` writes a real publishAt) -- background
 * work never passes the proxy, so this stops only a hand-made or stale request. A draft id there is decided by
 * `draftChannelRouteDecision` instead (open folders only; another or a deleted draft is refused by the route). An undecodable path
 * is refused.
 */
export function openDraftRouteRefused(pathname: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return true;
  }
  const parts = decoded.replace(/\/+$/, "").split("/");
  if (parts[1] !== "api") return false;
  const top = parts[2] ?? "";
  if (OPEN_DRAFT_REFUSED_TOP_LEVEL.has(top)) return true;
  if (OPEN_DRAFT_REFUSED_ROUTES.some((pattern) => matchesRoutePattern(pattern, parts))) return true;
  if (top === "channels" && parts.length >= 4 && parts[3] !== "sync") {
    return !parts[3].trim().toLowerCase().startsWith(DRAFT_CHANNEL_ID_PREFIX);
  }
  return false;
}
