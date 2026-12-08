import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
import { API_CHANNEL_ROUTE_CLASSES, API_TOP_LEVEL_ROUTE_CLASSES, DRAFT_OPEN_CHANNEL_ROUTES, draftChannelRouteDecision, OPEN_DRAFT_ALLOWED_CREDENTIAL_ROUTES, openDraftRouteRefused } from "./route-classes";

// BL-287 (DRAFT_CHANNEL_PLAN.md §3.2, AC-DC-11..21 at the HTTP layer, AC-DC-22's route half, AC-DC-40). Expected outcomes by
// hand from the plan: a draft id never reaches a YouTube route; in stage 1 no draft folder is open yet; an unclassified folder is
// refused for a draft; a real channel id is never affected.

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const API = path.join(REPO, "src", "app", "api");
const DRAFT = "ytmdraft-AbCdEfGhIjKlMnOpQrSt_-";
const REAL = "UCabcdefghijklmnopqrstuv";

async function folders(dir: string): Promise<string[]> {
  return (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

async function routeFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await routeFiles(full)));
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

const refusedNotBound = (pathname: string) => {
  const decision = draftChannelRouteDecision(pathname);
  return decision.refuse && decision.code === "CHANNEL_NOT_BOUND";
};

test("AC-DC-11..21 (HTTP): a draft id is refused on every YouTube surface's routes", () => {
  const surfaces = [
    "/api/channels/D/videos", // AC-DC-11 sync / video list
    "/api/channels/D/localizations", // AC-DC-12 Languages
    "/api/channels/D/change-sets/x", // AC-DC-12 Change Sets
    "/api/channels/D/batches/b/prepare", // AC-DC-12 Batches
    "/api/channels/D/videos/v/details/apply", // AC-DC-13 Video Details
    "/api/channels/D/analytics/collect", // AC-DC-14 Analytics
    "/api/channels/D/reach/sync", // AC-DC-14 Reach
    "/api/channels/D/publishing/uploads", // AC-DC-15 uploads
    "/api/channels/D/publishing/calendar", // AC-DC-16 publish dates
    "/api/channels/D/publishing/package-captions", // AC-DC-17 captions
    "/api/channels/D/videos/v/thumbnail", // AC-DC-17 thumbnails
    "/api/channels/D/live-stream", // AC-DC-18 live
    "/api/channels/D/channel-localizations", // AC-DC-19 channel translations
    "/api/channels/D/channel-branding", // AC-DC-19 branding
    "/api/channels/D/worker-actions", // AC-DC-21 worker actions
  ];
  for (const surface of surfaces) assert.equal(refusedNotBound(surface.replace("/D/", `/${DRAFT}/`)), true, surface);
});

test("negatives of the guard: the draft prefix in any case, padded, malformed or percent-encoded is refused; bad encoding is refused", () => {
  for (const id of ["YTMDRAFT-AbCdEfGhIjKlMnOpQrSt_-", "ytmdraft-x", "ytmdraft%2DAbCdEfGhIjKlMnOpQrSt_-", "%79tmdraft-abc", "%20ytmdraft-abc"]) {
    assert.equal(refusedNotBound(`/api/channels/${id}/analytics`), true, id);
  }
  const bad = draftChannelRouteDecision("/api/channels/%E0%A4%A/analytics");
  assert.deepEqual(bad, { refuse: true, status: 400, code: "invalid_request", channelId: null });
});

// Stage 1 pinned this list empty; stage 3b (DRAFT_CHANNEL_PLAN.md §7.4) opened the owner's three reviews, the storyboard setting and the
// editorial profile's conflict routes; stage 4 (§7.5) opens every remaining `draft` folder -- the requirement changed with the stage
// (plan §4.1: these are the production surfaces a draft uses), not the guard.
test("stage 4 opens exactly every draft folder; a draft id is still refused on every youtube_only folder, an unclassified or empty one", () => {
  // BL-295 (SCRIPT_SHOT_REVIEW_PLAN.md §2, changed requirement): the owner's script review is one more production surface a draft uses.
  // BL-296 (VOICE_CASTING_REVIEW_PLAN.md §2, AC-VC-13, changed requirement): the owner's voice casting is one more production surface a draft uses.
  // BL-297 (EPISODE_PAGE_PLAN.md §5, changed requirement): the owner's episode view reads those draft-open review modules.
  const draftFolders = ["clip-reviews", "editorial-profile", "episodes", "image-reviews", "music-library", "package-reviews", "publishing-plans", "script-reviews", "storyboard-settings", "storyboards", "video-costs", "video-projects", "voice-castings", "voices", "weekly-build"];
  assert.deepEqual([...DRAFT_OPEN_CHANNEL_ROUTES].sort(), draftFolders);
  for (const folder of draftFolders) {
    assert.deepEqual(draftChannelRouteDecision(`/api/channels/${DRAFT}/${folder}`), { refuse: false }, folder);
  }
  for (const folder of ["publishing", "publishing-settings", "videos", "analytics", "live-stream", "change-sets", "worker-actions", "not-a-real-folder", ""]) {
    assert.equal(refusedNotBound(`/api/channels/${DRAFT}/${folder}`), true, folder);
  }
  assert.equal(refusedNotBound(`/api/channels/${DRAFT}`), true);
});

test("stage 3b: every route file in an open draft folder checks the active channel (the owner's open draft) itself", async () => {
  const offenders: string[] = [];
  for (const folder of DRAFT_OPEN_CHANNEL_ROUTES) {
    for (const file of await routeFiles(path.join(API, "channels", "[channelId]", folder))) {
      const text = await readFile(file, "utf8");
      // Either the route checks it inline, or it takes its handlers from the folder's `handlers.ts`, which checks it in `guarded`.
      const handlersImport = /from\s+["']((?:\.\.?\/)+(?:[a-z-]+\/)?(?:handlers|shared))["']/.exec(text);
      if (/assertActiveChannel\(/.test(text)) continue;
      if (handlersImport) {
        const handlers = await readFile(path.resolve(path.dirname(file), `${handlersImport[1]}.ts`), "utf8");
        if (/await deps\.assertActiveChannel\(/.test(handlers)) continue;
      }
      offenders.push(path.relative(API, file));
    }
  }
  assert.deepEqual(offenders, []);
});

test("a real channel id and every other path pass untouched", () => {
  for (const pathname of [`/api/channels/${REAL}/analytics`, `/api/channels/${REAL}/storyboards`, "/api/channels/sync", "/api/draft-channels", `/api/media-jobs?channelId=${DRAFT}`, "/settings"]) {
    assert.deepEqual(draftChannelRouteDecision(pathname), { refuse: false }, pathname);
  }
});

test("the proxy answers 409 CHANNEL_NOT_BOUND for a draft id, for reads and writes, before any route runs", async () => {
  for (const method of ["GET", "POST"]) {
    for (const id of [DRAFT, "ytmdraft%2DAbCdEfGhIjKlMnOpQrSt_-"]) {
      const response = await proxy(new NextRequest(new Request(`http://localhost/api/channels/${id}/analytics`, { method, headers: { host: "localhost:3000" } })));
      assert.equal(response.status, 409, `${method} ${id}`);
      const body = (await response.json()) as { error: string; details: { channelId: string } };
      assert.equal(body.error, "CHANNEL_NOT_BOUND");
      assert.equal(body.details.channelId.toLowerCase().startsWith("ytmdraft-"), true);
    }
  }
});

test("AC-DC-40: every folder under api/channels/[channelId] is classified, none stale; draft folders name their stage", async () => {
  const actual = await folders(path.join(API, "channels", "[channelId]"));
  assert.deepEqual(actual, Object.keys(API_CHANNEL_ROUTE_CLASSES).sort());
  for (const [folder, entry] of Object.entries(API_CHANNEL_ROUTE_CLASSES)) {
    if (entry.class === "draft") assert.ok(entry.opensInStage >= 2 && entry.opensInStage <= 7, folder);
  }
  for (const folder of DRAFT_OPEN_CHANNEL_ROUTES) assert.equal(API_CHANNEL_ROUTE_CLASSES[folder]?.class, "draft", folder);
});

test("AC-DC-40: every top-level folder under api is classified, none stale", async () => {
  assert.deepEqual(await folders(API), Object.keys(API_TOP_LEVEL_ROUTE_CLASSES).sort());
});

test("AC-DC-22 (route half): a route that builds YouTube credentials from the Web session lives in a folder classified youtube", async () => {
  const sessionCredential = /credentialRef:\s*\{\s*userId:\s*session|getAuthenticatedYoutube\(\s*session/;
  const offenders: string[] = [];
  for (const file of await routeFiles(API)) {
    if (!sessionCredential.test(await readFile(file, "utf8"))) continue;
    const parts = path.relative(API, file).split(path.sep);
    const ok = parts[0] === "channels" && parts[1] === "[channelId]" ? API_CHANNEL_ROUTE_CLASSES[parts[2]]?.class === "youtube_only" : API_TOP_LEVEL_ROUTE_CLASSES[parts[0]] === "youtube" || API_TOP_LEVEL_ROUTE_CLASSES[parts[0]] === "channels";
    if (!ok) offenders.push(path.relative(REPO, file));
  }
  assert.deepEqual(offenders, []);
});

// BL-287 stage 3 (AC-DC-22, AC-DC-40): with a draft open in the Web UI, every route that builds YouTube credentials (the session's,
// or a fan-out's that starts from the session) is refused by `src/proxy.ts`, or allowed with a written reason. A new such route that
// is neither fails here.
test("AC-DC-22 / AC-DC-40: every route file that builds YouTube credentials is refused while a draft is open (or allowed with a reason)", async () => {
  // The three spellings that build credentials, plus any route importing a credential or Google module directly (a session id passed
  // positionally into a credential function lives behind one of these imports).
  const credential = /credentialRef|getAuthenticatedYoutube|sessionUserId|getConnectionHealth|from\s+["'](@\/lib\/youtube-read-gateway|@\/lib\/google-credentials|@\/lib\/cli-auth|googleapis)["']/;
  const offenders: string[] = [];
  let checked = 0;
  for (const file of await routeFiles(API)) {
    if (!credential.test(await readFile(file, "utf8"))) continue;
    checked++;
    const rel = path.relative(API, path.dirname(file)).split(path.sep).map((p) => (p.startsWith("[") ? "x" : p));
    const pathname = `/api/${rel.join("/")}`;
    const pattern = `/api/${rel.map((p) => (p === "x" ? "*" : p)).join("/")}`;
    if (!openDraftRouteRefused(pathname) && !Object.prototype.hasOwnProperty.call(OPEN_DRAFT_ALLOWED_CREDENTIAL_ROUTES, pattern)) offenders.push(path.relative(REPO, file));
  }
  assert.ok(checked >= 45, `found only ${checked} credential route files`);
  assert.deepEqual(offenders, []);
  // Every allowance names a route that exists and is not refused anyway (no stale entries).
  for (const pattern of Object.keys(OPEN_DRAFT_ALLOWED_CREDENTIAL_ROUTES)) assert.equal(openDraftRouteRefused(pattern.replace(/\*/g, "x")), false, pattern);
});

test("AC-DC-22: the refusal while a draft is open covers reads and writes of the session's channel; local and production routes stay open", () => {
  for (const pathname of [
    "/api/youtube/channel-info",
    "/api/youtube/videos",
    "/api/youtube/add-to-playlist",
    "/api/youtube/languages",
    "/api/video-metadata/apply",
    "/api/video-metadata/preview",
    "/api/channels",
    "/api/channels/sync",
    `/api/channels/${REAL}/videos`,
    `/api/channels/${REAL}/videos/v1/details/apply`,
    `/api/channels/${REAL}/analytics`,
    `/api/channels/${REAL}/publishing/uploads`,
    `/api/channels/${REAL}/not-a-real-folder`,
    // BL-287 review fix 2: a real channel id in the path is refused whole while a draft is open, its production folders too -- the
    // draft view sends only the draft id, and a real channel's `publishing-plans/move` would write a real publishAt on YouTube.
    ...[...DRAFT_OPEN_CHANNEL_ROUTES].map((folder) => `/api/channels/${REAL}/${folder}`),
    `/api/channels/${REAL}/publishing-plans/move`,
    `/api/channels/${REAL}/storyboards/sb1/versions`,
    `/api/channels/${REAL}`,
    `/api/channels/%55C${REAL.slice(2)}/storyboards`,
    "/api/analytics/auto-collect-all",
    "/api/publishing/refresh-stale",
    "/api/market-intelligence/discover",
    "/api/market-intelligence/channels/UCx/fetch-public-snapshot",
    "/api/decision-engine/hypotheses",
    "/api/%79outube/channel-info",
    "/api/youtube/channel-info/",
  ]) {
    assert.equal(openDraftRouteRefused(pathname), true, pathname);
  }
  for (const pathname of [
    "/api/draft-channels/open",
    "/api/draft-channels",
    "/api/channel-connections",
    "/api/agent-tokens",
    "/api/market-intelligence/overview",
    "/api/market-intelligence/watchlist-table",
    `/api/channels/${DRAFT}/storyboards`,
    `/api/channels/${DRAFT}/publishing-plans/move`,
    "/api/settings",
    "/api/generation-plans/summary",
    "/api/live-streams/notices",
    "/media",
  ]) {
    assert.equal(openDraftRouteRefused(pathname), false, pathname);
  }
});
