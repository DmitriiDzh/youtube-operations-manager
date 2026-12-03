import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
import { API_CHANNEL_ROUTE_CLASSES, API_TOP_LEVEL_ROUTE_CLASSES, DRAFT_OPEN_CHANNEL_ROUTES, draftChannelRouteDecision } from "./route-classes";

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

test("in stage 1 no draft folder is open: a draft id is refused even on a draft-class folder, and on an unclassified or empty folder", () => {
  assert.equal(DRAFT_OPEN_CHANNEL_ROUTES.size, 0);
  for (const folder of ["storyboards", "package-reviews", "image-reviews", "not-a-real-folder", ""]) {
    assert.equal(refusedNotBound(`/api/channels/${DRAFT}/${folder}`), true, folder);
  }
  assert.equal(refusedNotBound(`/api/channels/${DRAFT}`), true);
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
