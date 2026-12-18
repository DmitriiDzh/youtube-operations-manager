import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { getOpenDraftChannel, rawSqlClient } from "@/lib/db";
import { assertDeviceAvailableForMutation, assertNoOperationLock, waitForExportLockRelease } from "@/lib/device-mutation-gate";
import { OperationLockError } from "@/lib/operation-lock";
import { RecoveryModeError } from "@/lib/device-mutation-gate";
import { recordActivity } from "@/lib/idle-shutdown";
import { isRemoteRequest, remoteHttpsOrigin } from "@/lib/loopback-guard";
import { draftChannelRouteDecision, openDraftRouteRefused } from "@/lib/channel-identity";

// Next.js 16 renamed `middleware.ts` to `proxy.ts` (functionally identical) --
// node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/proxy.md. Proxy
// defaults to the Node.js runtime in this version (not Edge), which is what makes it possible
// to query the local libSQL database directly here, the same way any API route already does.

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

// The device-handoff export/import routes manage src/lib/operation-lock themselves (acquiring
// it is the whole point of calling them) -- gating them here too would make every handoff
// action deadlock against its own lock. NextAuth's callback route establishes this device's
// own OAuth session, which decision 6 (docs/decisions/0002-...) explicitly keeps independent
// of the handoff/recovery-mode gate. (Recovery mode's own real protection against a device
// re-importing over unresolved state lives inside `importHandoff` itself, not here -- see its
// doc comment; found by independent review that this exemption alone was not sufficient.)
// `/api/operation-lock` is the stuck-lock recovery route: it must work exactly while the operation
// lock (or a failed database initialization) makes this gate refuse everything else.
// `/api/mcp` and everything under `/api/mcp/` (the channel agent endpoint and `/api/mcp/factory`, the Factory Operator's; a sibling such as
// `/api/mcp-x` is NOT exempted) is the in-app agent endpoint (docs/decisions/0013-in-app-http-mcp-transport.md): every MCP
// call is a POST -- including `initialize`, `tools/list` and pure reads -- so gating the path here
// would block an agent's reads during recovery mode / an operation lock. The old stdio MCP server never
// went through this proxy either; locally-mutating and remote-mutating tools keep their own gate
// (`wrapMcpHandlersWithMutationGate` in src/mcp/server.ts), exactly as before.
// `/api/ui-language` (BL-152) only sets this browser's interface-language cookie -- no database, no device state, nothing
// that travels in a snapshot -- so changing the language must keep working in recovery mode, under an operation lock and
// while the database cannot open (the reason the choice is a cookie at all).
const EXEMPT_PATH_PREFIXES = ["/api/device-handoff", "/api/auth", "/api/operation-lock", "/api/ui-language"];

// These POST routes are read-only/preview with respect to both local persistence and YouTube --
// per their own doc comments, none of them create a Change/ChangeSet, write a batch ledger row,
// or call a YouTube write method; they only return a proposal for human review. Classified here
// to match `docs/DEVELOPMENT_PLAYBOOK.md` §6.7's read/local-mutation/remote-mutation split and
// kept consistent with the CLI's `READ_ONLY_CLI_COMMANDS` and MCP's un-wrapped read-only tools
// (`src/cli/video-metadata.ts`, `src/mcp/server.ts`) -- found by independent review that this
// file previously gated every POST regardless of what it actually did, diverging from both.
const EXEMPT_READ_ONLY_PATHS = new Set([
  "/api/video-metadata/preview",
  "/api/video-metadata/transcript",
]);
const EXEMPT_READ_ONLY_PATH_SUFFIXES = [
  "/localizations/import/preview",
  "/ai-localization/generate",
  "/details/preview",
  // Phase 10 slice 4 -- generates a draft only, persists nothing (mirrors `/ai-localization/
  // generate` above exactly). The sibling `/hypotheses/generate/save` route DOES persist and is
  // deliberately NOT exempt -- it goes through the normal mutation gate below, same as the plain
  // `/hypotheses` create route.
  "/decision-engine/hypotheses/generate",
];

// Architecture audit 2026-10-01 (H4): the operator's stop switches must work while the device is in
// RECOVERY MODE -- otherwise the operator cannot switch agents or Live writes off, revoke an agent's
// token, or disconnect a channel exactly when something has gone wrong. Each touches only
// device-local state that never travels in a snapshot. They are still refused while an
// export/import/migration holds the operation lock (short-lived): an in-process import runs its
// transaction on the same shared connection, so a write made meanwhile would join it and be silently
// rolled back if the import failed. Exact method + path only.
const EXEMPT_STOP_SWITCH_ROUTES = new Set([
  "POST /api/settings",
  "DELETE /api/agent-tokens",
  // Factory Operator token (BL-129): revoking it is the same kind of stop switch as revoking a channel agent's token.
  "DELETE /api/factory-agent-token",
  // Producer token (BL-161): the same kind of stop switch.
  "DELETE /api/producer-agent-token",
  // GameDesign token (BL-300, ADR 0083): the same kind of stop switch.
  "DELETE /api/gamedesign-agent-token",
  "POST /api/channel-connections/disconnect",
]);

/** BL-231 (review #3): STOP of the factory's weekly build only writes the STOP file -- a stop switch, per channel. */
const STOP_SWITCH_ROUTE_PATTERNS = [/^POST \/api\/channels\/[^/]+\/weekly-build\/stop$/];

function isExemptReadOnlyPath(pathname: string): boolean {
  if (EXEMPT_READ_ONLY_PATHS.has(pathname)) return true;
  return EXEMPT_READ_ONLY_PATH_SUFFIXES.some((suffix) => pathname.endsWith(suffix));
}

// BL-251 (docs/roadmap/plans/REMOTE_ACCESS_PLAN.md, ADR 0067): what a request from the owner's other devices (through
// `tailscale serve`) may reach. Checked FIRST, before every exemption below. Mac-only: every agent endpoint, the device
// handoff / sync, moving cloud keys, agent tokens, disconnecting the cloud connection, the remote-access settings themselves and
// the operation lock. Google sign-in and connecting the cloud are reachable since BL-285 (REMOTE_GOOGLE_OAUTH_PATHS below).
const REMOTE_BLOCKED_PREFIXES = [
  "/api/mcp",
  "/api/device-handoff",
  "/api/device-sync",
  "/api/cloud-credentials",
  "/api/agent-tokens",
  "/api/factory-agent-token",
  "/api/producer-agent-token",
  // BL-300 (ADR 0083): the GameDesign role's token, like every other agent token, is managed on the Mac only.
  "/api/gamedesign-agent-token",
  "/api/cloud-connection",
  "/api/operation-lock",
  // security review M2: this computer's paths, the hub's relay secret, the RunPod credentials and disconnecting a channel are the
  // owner's on the Mac too. The Gemini, ElevenLabs, Hugging Face and GitHub keys are entered from his other devices too since owner
  // TG 5161 (2026-11-29, ADR 0067 amendment 3) -- still behind the password session, the pinned login and a same-origin request.
  "/api/media-generation/credentials",
  "/api/logical-paths/value",
  "/api/system-topic/relay-secret",
  "/api/channel-connections/disconnect",
  // BL-252 (ADR 0068, CROSS_POSTING_PLAN AC-XP-12 as amended 14.11): the Meta App Secret and forgetting a social account. Connecting
  // runs on the HTTPS Tailscale address (Meta refuses http://localhost redirects for this app, owner msgs 4315/4319).
  "/api/social/meta/app",
  "/api/social/posting",
  // "/api/social/jobs/retry" is reachable remotely since owner msg 4435 (2026-11-15): a retry only restarts a failed job of a slot
  // he already approved, behind the posting switch, which stays Mac-only.
  "/api/social/disconnect",
  // "/api/vidiq/key" is reachable from the owner's other devices since owner TG 5157 (2026-11-29, ADR 0077 amendment 2): the
  // remote gate still demands the password session, the pinned Tailscale login and a same-origin request.
];

// Status reads the app shell makes on every page (owner, Windows over Tailscale, msg 4236: «Не удалось прочитать состояние
// блокировки (HTTP 403)»). Only GET, only with a current phone session; every action on these routes stays Mac-only.
const REMOTE_STATUS_READS = new Set(["/api/operation-lock", "/api/device-sync/status", "/api/device-sync/divergence",
  "/api/cloud-connection/status"]);

// BL-285 (owner TG 5342, ADR 0067 amendment 4): Google sign-in (connect a channel, renew its grant) and connecting the Google
// Cloud from the owner's other devices. Only on the HTTPS Tailscale name (Google returns the browser there) and only with a CURRENT
// password session -- a Google sign-in must never be a way in without the password (`/api/auth/*` otherwise passes without one).
// Disconnecting the cloud stays Mac-only (the `/api/cloud-connection` prefix above).
const REMOTE_GOOGLE_OAUTH_PATHS = ["/api/auth/signin/google", "/api/auth/callback/google", "/api/cloud-connection/start",
  "/api/cloud-connection/callback"];

function isRemoteGoogleOAuthPath(pathname: string): boolean {
  return REMOTE_GOOGLE_OAUTH_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

function blocked(status: number, code: string, message: string, api: boolean) {
  return api ? NextResponse.json({ error: code, message }, { status }) : new NextResponse(message, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}

// BL-251 hardening (review 14.11): a remote API call needs a current phone session -- except the sign-in itself, the presence
// ping the page makes before sign-in, and the remote-access status the login page reads.
function remoteApiWithoutSession(pathname: string, method: string): boolean {
  return pathname.startsWith("/api/auth/") || (method === "GET" && (pathname === "/api/presence" || pathname === "/api/remote-access"));
}

async function remoteGate(request: NextRequest): Promise<NextResponse | null> {
  // The Mac-only list is matched on the decoded path (review 14.11: `/api/%6Fperation-lock` must not slip past it).
  let pathname: string;
  try {
    pathname = decodeURIComponent(request.nextUrl.pathname);
  } catch {
    return blocked(400, "bad_request", "Malformed path.", true);
  }
  const api = pathname.startsWith("/api/");
  const { getRemoteAccess, isSameOriginMutation } = await import("@/lib/remote-access");
  const remote = getRemoteAccess();
  const state = await remote.state();
  if (!state.enabled) return blocked(403, "remote_access_disabled", "Access from other devices is turned off on the Mac.", api);
  const statusRead = request.method === "GET" && REMOTE_STATUS_READS.has(pathname);
  const googleOAuth = isRemoteGoogleOAuthPath(pathname);
  if (googleOAuth && !remoteHttpsOrigin(request.headers)) {
    return blocked(403, "remote_access_https_required", "Google sign-in from another device works only at the Mac's Tailscale address (https://<mac>.<tailnet>.ts.net).", api);
  }
  const isMacOnly = !statusRead && !googleOAuth && (REMOTE_BLOCKED_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`)) ||
    (pathname === "/api/remote-access" && request.method !== "GET"));
  if (isMacOnly) return blocked(403, "remote_access_mac_only", "This works only on the Mac itself.", api);
  if (MUTATING_METHODS.has(request.method) && !isSameOriginMutation(request.headers)) {
    return blocked(403, "remote_access_bad_origin", "Refused: the request did not come from this app's own page.", api);
  }
  // A phone session must still be current: the same epoch (password change / switch-off end it) and the pinned Tailscale login.
  const { getToken } = await import("next-auth/jwt");
  const token = await getToken({ req: request, secret: process.env.NEXTAUTH_SECRET }).catch(() => null);
  // operation-lock's GET has no session check of its own (it must answer while the database is down): a phone needs one here
  if (api && !token && !remoteApiWithoutSession(pathname, request.method)) return blocked(401, "unauthorized", "Sign in with the password.", true);
  const login = request.headers.get("tailscale-user-login");
  const valid = !!token && token.remote === true && (await remote.sessionValid(token.remoteEpoch, login));
  if (token && !valid) {
    if (pathname === "/api/auth/session") return NextResponse.json({}); // the page then shows the password form
    if (api && !pathname.startsWith("/api/auth/")) return blocked(401, "unauthorized", "Sign in again with the password.", true);
  }
  if (googleOAuth && !valid) return blocked(401, "unauthorized", "Sign in with the password first.", api);
  return null;
}

/** BL-287 stage 3: the draft channel the request's signed-in user has open (still active here), or null (no session: the route refuses). */
async function openDraftOfRequest(request: NextRequest): Promise<string | null> {
  const { getToken } = await import("next-auth/jwt");
  const token = await getToken({ req: request, secret: process.env.NEXTAUTH_SECRET }).catch(() => null);
  if (!token?.sub) return null;
  return (await getOpenDraftChannel(token.sub))?.draftId ?? null;
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (isRemoteRequest(request.headers)) {
    const refused = await remoteGate(request);
    if (refused) return refused;
  }

  if (!pathname.startsWith("/api/")) return NextResponse.next();

  // Every `/api/*` request counts as real use of this server process, regardless of method or which specific route -- see
  // idle-shutdown.ts's own doc comment for why this single choke point is sufficient (no separate heartbeat needed).
  recordActivity();
  // BL-287 (ADR 0079 §3): a draft channel has no YouTube channel -- a draft id in `/api/channels/<id>/…` is refused here, for every
  // method, unless its folder is a draft folder already open (none in stage 1). Before any route code runs; no network, no database.
  const draftRoute = draftChannelRouteDecision(pathname);
  if (draftRoute.refuse) {
    return NextResponse.json(
      draftRoute.code === "CHANNEL_NOT_BOUND"
        ? { error: draftRoute.code, message: "This is a draft channel with no YouTube channel yet: this action is not available for it.", details: { channelId: draftRoute.channelId } }
        : { error: draftRoute.code, message: "The channel id in the path cannot be read." },
      { status: draftRoute.status }
    );
  }
  // BL-287 stage 3 (ADR 0079 §3.3, AC-DC-22): while the signed-in user has a draft channel open, every route that would read or
  // write YouTube with the session's Google credentials (or show the real channel's YouTube data) is refused -- otherwise it would
  // show or change the real channel under the draft. Reads and writes alike; the database is read only for those paths.
  if (openDraftRouteRefused(pathname)) {
    const openDraft = await openDraftOfRequest(request).catch(() => "unreadable" as const);
    if (openDraft === "unreadable") {
      return NextResponse.json({ error: "device_unavailable", message: "Could not check whether a draft channel is open." }, { status: 503 });
    }
    if (openDraft !== null) {
      return NextResponse.json(
        { error: "CHANNEL_NOT_BOUND", message: "A draft channel is open: YouTube is not available until you switch to a real channel.", details: { channelId: openDraft } },
        { status: 409 }
      );
    }
  }
  if (!MUTATING_METHODS.has(request.method)) return NextResponse.next();
  if (pathname === "/api/mcp" || pathname.startsWith("/api/mcp/")) {
    return NextResponse.next();
  }
  if (EXEMPT_PATH_PREFIXES.some((prefix) => pathname.startsWith(prefix))) {
    return NextResponse.next();
  }
  if (isExemptReadOnlyPath(pathname)) {
    return NextResponse.next();
  }
  const route = `${request.method} ${pathname}`;
  const isStopSwitch = EXEMPT_STOP_SWITCH_ROUTES.has(route) || STOP_SWITCH_ROUTE_PATTERNS.some((pattern) => pattern.test(route));

  try {
    // Owner msg 4556: a save made during the few seconds of an automatic sync export waits for it instead of failing.
    await waitForExportLockRelease(rawSqlClient);
    if (isStopSwitch) {
      await assertNoOperationLock(rawSqlClient);
    } else {
      await assertDeviceAvailableForMutation(rawSqlClient);
    }
  } catch (error) {
    if (error instanceof OperationLockError) {
      return NextResponse.json(
        { error: error.code, message: error.message, details: error.details },
        { status: 409 }
      );
    }
    if (error instanceof RecoveryModeError) {
      return NextResponse.json(
        { error: error.code, message: error.message, details: error.details },
        { status: 423 }
      );
    }
    const message = error instanceof Error ? error.message : "Device unavailable for mutation.";
    return NextResponse.json({ error: "device_unavailable", message }, { status: 503 });
  }

  return NextResponse.next();
}

export const config = {
  // BL-251: pages too (a remote request is gated before anything renders); static assets are not.
  matcher: ["/api/:path*", "/((?!_next/static|_next/image|favicon.ico).*)"],
};
