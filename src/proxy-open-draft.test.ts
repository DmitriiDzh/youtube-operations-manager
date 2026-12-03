import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";
import { encode } from "next-auth/jwt";
import { proxy } from "./proxy";
import { clearOpenDraftChannels, getOpenDraftChannel, rawSqlClient, replaceDraftChannelRows, setOpenDraftChannel, type DraftChannelRow } from "@/lib/db";
import { withAgentSessionForTests } from "@/lib/agent-session";
import { createChannelAccessCore } from "@/lib/channel-access";
import { authOptions } from "@/lib/auth";
import { runAutoCollectionForChannels } from "@/lib/analytics/auto-collect-all";
import { createBackgroundFailureBackoff } from "@/lib/channel-fanout";

// BL-287 stage 3 (DRAFT_CHANNEL_PLAN.md §3.3, AC-DC-22 / AC-DC-27 / AC-DC-30), on this test process's own isolated database (the test
// runner redirects app data to a temporary folder). Expected by hand from the plan: with a draft open for the signed-in user, every
// route that would use the Web session's Google credentials answers 409 CHANNEL_NOT_BOUND before any route code runs -- reads AND
// writes; local and production routes still pass; another user, no session, a draft deleted meanwhile and an agent process are not
// affected; any sign-in closes the draft.

const SECRET = "bl287-test-secret";
process.env.NEXTAUTH_SECRET = SECRET;
const OWNER = "owner-bl287";
const OTHER = "other-bl287";
const DRAFT = "ytmdraft-AbCdEfGhIjKlMnOpQrSt_-";
const REAL = "UCabcdefghijklmnopqrstuv";

const draftRow = (extra: Partial<DraftChannelRow> = {}): DraftChannelRow => ({
  id: DRAFT,
  title: "Respawn",
  createdAt: "2026-12-03T10:00:00.000Z",
  createdVia: "web_ui",
  createdOn: null,
  researchTopicId: null,
  titleUpdatedAt: null,
  deletedAt: null,
  boundChannelId: null,
  boundAt: null,
  ...extra,
});

async function cookieFor(userId: string): Promise<string> {
  return `next-auth.session-token=${await encode({ token: { sub: userId }, secret: SECRET })}`;
}

async function call(pathname: string, method: "GET" | "POST", userId: string | null) {
  const headers: Record<string, string> = { host: "localhost:3000" };
  if (userId) headers.cookie = await cookieFor(userId);
  return proxy(new NextRequest(new Request(`http://localhost${pathname}`, { method, headers })));
}

const passed = (response: Response) => response.headers.get("x-middleware-next") === "1";

async function refusedNotBound(response: Response): Promise<boolean> {
  if (response.status !== 409) return false;
  const body = (await response.json()) as { error: string; details?: { channelId?: string } };
  return body.error === "CHANNEL_NOT_BOUND" && body.details?.channelId === DRAFT;
}

// The session-credential routes (stage-1 inventory plus the indirect ones) -- reads and the writes that would hit the real channel.
const REFUSED: Array<[string, "GET" | "POST"]> = [
  ["/api/youtube/channel-info", "GET"],
  ["/api/youtube/videos", "GET"],
  ["/api/youtube/playlists", "GET"],
  ["/api/youtube/add-to-playlist", "POST"],
  ["/api/youtube/remove-from-playlist", "POST"],
  ["/api/youtube/create-playlist", "POST"],
  ["/api/video-metadata/preview", "POST"],
  ["/api/video-metadata/apply", "POST"],
  ["/api/video-metadata/transcript", "POST"],
  ["/api/channels", "GET"],
  ["/api/channels/sync", "POST"],
  [`/api/channels/${REAL}/videos`, "GET"],
  [`/api/channels/${REAL}/videos/v1/details/apply`, "POST"],
  [`/api/channels/${REAL}/localizations`, "GET"],
  [`/api/channels/${REAL}/analytics`, "GET"],
  [`/api/channels/${REAL}/reach/sync`, "POST"],
  [`/api/channels/${REAL}/batches/b1/prepare`, "POST"],
  // BL-287 review fix 2: the real channel's production folders too (the draft view sends only the draft id); the plan move writes a
  // real publishAt on YouTube.
  [`/api/channels/${REAL}/publishing-plans/move`, "POST"],
  [`/api/channels/${REAL}/publishing-plans`, "GET"],
  [`/api/channels/${REAL}/storyboards`, "GET"],
  [`/api/channels/${REAL}/package-reviews`, "GET"],
  [`/api/channels/${REAL}/clip-reviews`, "POST"],
  ["/api/analytics/auto-collect-all", "POST"],
  ["/api/analytics/evening-collect", "POST"],
  ["/api/reach/sync-all", "POST"],
  ["/api/publishing/refresh-stale", "POST"],
  ["/api/market-intelligence/discover", "POST"],
  ["/api/market-intelligence/music-chart", "GET"],
  ["/api/market-intelligence/collect-if-stale", "POST"],
  ["/api/market-intelligence/research-requests/r1/approve", "POST"],
  ["/api/market-intelligence/collection-requests/r1/approve", "POST"],
  ["/api/market-intelligence/channels/UCzzzzzzzzzzzzzzzzzzzzzz/fetch-public-snapshot", "POST"],
  ["/api/decision-engine/hypotheses", "GET"],
];

const STILL_OPEN = ["/api/draft-channels/open", "/api/draft-channels", "/api/channel-connections", "/api/agent-tokens", "/api/market-intelligence/overview", `/api/channels/${DRAFT}/storyboards`, `/api/channels/${DRAFT}/publishing-plans`, "/api/generation-plans/summary"];

async function setup() {
  await rawSqlClient.execute({ sql: "INSERT OR IGNORE INTO users (id, email) VALUES (?, 'o@example.invalid'), (?, 'p@example.invalid')", args: [OWNER, OTHER] });
  await replaceDraftChannelRows([draftRow()]);
  await clearOpenDraftChannels();
}

test("AC-DC-22: with no draft open, the session routes pass the proxy as before", async () => {
  await setup();
  for (const [pathname] of REFUSED.filter(([, m]) => m === "GET")) assert.equal(passed(await call(pathname, "GET", OWNER)), true, pathname);
});

test("AC-DC-22: with a draft open, every session-credential route answers 409 CHANNEL_NOT_BOUND, reads and writes alike", async () => {
  await setup();
  await setOpenDraftChannel(OWNER, DRAFT);
  try {
    for (const [pathname, method] of REFUSED) assert.equal(await refusedNotBound(await call(pathname, method, OWNER)), true, `${method} ${pathname}`);
    for (const pathname of STILL_OPEN) assert.equal(passed(await call(pathname, "GET", OWNER)), true, pathname);
  } finally {
    await clearOpenDraftChannels();
  }
});

test("negatives: another user, no session cookie, and a draft deleted or bound meanwhile are not refused", async () => {
  await setup();
  await setOpenDraftChannel(OWNER, DRAFT);
  try {
    assert.equal(passed(await call("/api/youtube/channel-info", "GET", OTHER)), true, "another user");
    assert.equal(passed(await call("/api/youtube/channel-info", "GET", null)), true, "no session: the route itself answers 401");
    await replaceDraftChannelRows([draftRow({ deletedAt: "2026-12-04T00:00:00.000Z" })]);
    assert.equal(await getOpenDraftChannel(OWNER), null);
    assert.equal(passed(await call("/api/youtube/channel-info", "GET", OWNER)), true, "deleted draft");
    await replaceDraftChannelRows([draftRow({ boundChannelId: REAL, boundAt: "2026-12-04T00:00:00.000Z" })]);
    assert.equal(await getOpenDraftChannel(OWNER), null);
    assert.equal(passed(await call("/api/youtube/channel-info", "GET", OWNER)), true, "bound draft");
  } finally {
    await replaceDraftChannelRows([draftRow()]);
    await clearOpenDraftChannels();
  }
});

test("AC-DC-27: the open draft is the active channel for the owner; one open draft per computer; an agent process never sees it", async () => {
  await setup();
  await rawSqlClient.execute({ sql: "UPDATE users SET selected_channel_id = ? WHERE id = ?", args: [REAL, OWNER] });
  await setOpenDraftChannel(OTHER, DRAFT);
  await setOpenDraftChannel(OWNER, DRAFT);
  try {
    const access = createChannelAccessCore();
    assert.equal(await access.getActiveChannelId(OWNER), DRAFT);
    assert.equal(await getOpenDraftChannel(OTHER), null, "opening for one user closed it for the other");
    assert.equal(await access.getActiveChannelId(OTHER), null);
    await withAgentSessionForTests({ tokenId: "t1", channelId: REAL, userId: OWNER }, async () => {
      assert.equal(await getOpenDraftChannel(OWNER), null);
      assert.equal(await access.getActiveChannelId(OWNER), REAL);
    });
    await setOpenDraftChannel(OWNER, null);
    assert.equal(await access.getActiveChannelId(OWNER), REAL);
  } finally {
    await clearOpenDraftChannels();
  }
});

test("AC-DC-27: any sign-in (a channel switch is one) closes the open draft", async () => {
  await setup();
  await setOpenDraftChannel(OWNER, DRAFT);
  const jwt = authOptions.callbacks?.jwt;
  assert.ok(jwt);
  await jwt({ token: { sub: OWNER }, user: { id: OWNER, email: "o@example.invalid" }, account: null } as Parameters<typeof jwt>[0]);
  assert.equal(await getOpenDraftChannel(OWNER), null);
  // A plain session refresh (no user) leaves an open draft alone.
  await setOpenDraftChannel(OWNER, DRAFT);
  await jwt({ token: { sub: OWNER }, account: null } as unknown as Parameters<typeof jwt>[0]);
  assert.deepEqual(await getOpenDraftChannel(OWNER), { draftId: DRAFT, title: "Respawn" });
  await clearOpenDraftChannels();
});

test("with a draft open on the connected user of a real channel, a server tick pass still collects that channel and nothing runs under the draft id", async () => {
  await setup();
  await rawSqlClient.execute({ sql: "UPDATE users SET selected_channel_id = ? WHERE id = ?", args: [REAL, OWNER] });
  await setOpenDraftChannel(OWNER, DRAFT);
  try {
    const access = createChannelAccessCore();
    const collected: Array<[string, string]> = [];
    const result = await runAutoCollectionForChannels(
      {
        listChannelConnections: async () => [{ channelId: REAL, connectedUserId: OWNER }],
        // The collection core asserts the channel with its credential user first, exactly as `analytics.collectMetrics` does.
        runAutoCollectionIfStale: async (input) => {
          const { credentialRef, channelId } = input as { credentialRef: { userId: string }; channelId: string };
          await access.assertActiveChannel({ userId: credentialRef.userId, channelId });
          collected.push([credentialRef.userId, channelId]);
          return { ranCollection: true } as Awaited<ReturnType<Parameters<typeof runAutoCollectionForChannels>[0]["runAutoCollectionIfStale"]>>;
        },
        runWeeklyReportIfDue: async () => undefined,
        getHistoryCatchUpPlan: async () => ({ videoRanges: [], channelRange: null }),
        backoff: createBackgroundFailureBackoff(),
      },
      // The server tick: no session, no active channel -- every connected channel is background, with its own connected user.
      { sessionUserId: null, activeChannelId: null, which: "background" }
    );
    assert.deepEqual(result.channels, [{ channelId: REAL, collection: "collected" }]);
    assert.deepEqual(collected, [[OWNER, REAL]]);
  } finally {
    await clearOpenDraftChannels();
  }
});
