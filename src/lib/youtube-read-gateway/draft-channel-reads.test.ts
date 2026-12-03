import assert from "node:assert/strict";
import test from "node:test";
import type { youtube_v3, youtubeAnalytics_v2 } from "googleapis";
import { draftAgentUserId } from "@/lib/channel-identity";
import { createChannelSyncServices } from "@/lib/channel-sync/services";
import { createChannelSyncCore } from "@/lib/channel-sync";
import { getGatewayTrafficLast24h } from "@/lib/db";
import { isDomainError } from "@/lib/shared-domain";
import { createVideoMetadataServices } from "@/lib/video-metadata/services";
import { createVideoMetadataCore } from "@/lib/video-metadata";
import {
  getAuthenticatedYoutube,
  getAuthenticatedYoutubeAnalytics,
  getChannelBrandingContext,
  getChannelForSync,
  getChannelLocalizationsContext,
  getPublicChannelSnapshot,
  getPublicChannelStats,
  listChannelFeedVideos,
  listVideosByChannel,
  queryChannelAnalyticsReport,
  queryChannelBreakdownReport,
  queryOwnVideoReport,
  queryVideoAnalyticsReport,
} from "@/lib/youtube-read-gateway";

// BL-287 review fix 3 (ADR 0079 §3 "the YouTube-side cores call assertBoundChannel", ADR 0007 one read gateway). Expected by hand from
// the ADR: a draft channel id (`ytmdraft-…`, any case, malformed included) never reaches a YouTube read client -- every read-gateway
// function that takes a channel id refuses it with CHANNEL_NOT_BOUND before touching the client, a draft agent user never gets a
// client, and the two read cores the CLI and stdio MCP reach with a channel id (channel sync, video list) refuse before resolving any
// credential. Gateway counters stay unchanged.

const DRAFT = "ytmdraft-AbCdEfGhIjKlMnOpQrStUv";
const DRAFT_LIKE = [DRAFT, " YTMDRAFT-AbCdEfGhIjKlMnOpQrStUv", "ytmdraft-x"];

const notBound = (e: unknown) => isDomainError(e) && e.code === "CHANNEL_NOT_BOUND";

/** A client whose every property access is recorded: any touch means the read was attempted. */
function recordingClient<T>(): { client: T; touched: string[] } {
  const touched: string[] = [];
  const node = (pathName: string): unknown =>
    new Proxy(function () {}, {
      get: (_t, prop) => (prop === "then" ? undefined : (touched.push(`${pathName}.${String(prop)}`), node(`${pathName}.${String(prop)}`))),
      apply: () => {
        touched.push(`${pathName}()`);
        return Promise.resolve({ data: {} });
      },
    });
  return { client: node("client") as T, touched };
}

test("every read-gateway function that takes a channel id refuses a draft id before touching the client", async () => {
  for (const id of DRAFT_LIKE) {
    const { client: youtube, touched } = recordingClient<youtube_v3.Youtube>();
    const { client: analytics, touched: analyticsTouched } = recordingClient<youtubeAnalytics_v2.Youtubeanalytics>();
    const calls: Array<[string, () => Promise<unknown>]> = [
      ["listVideosByChannel", () => listVideosByChannel({ youtube, channelId: id })],
      ["getChannelForSync", () => getChannelForSync(youtube, id)],
      ["getPublicChannelSnapshot", () => getPublicChannelSnapshot(youtube, id)],
      ["getPublicChannelStats", () => getPublicChannelStats(youtube, ["UCaaaaaaaaaaaaaaaaaaaaaa", id])],
      ["getChannelLocalizationsContext", () => getChannelLocalizationsContext(youtube, id)],
      ["getChannelBrandingContext", () => getChannelBrandingContext(youtube, id)],
      ["listChannelFeedVideos", () => listChannelFeedVideos(id, async () => { throw new Error("fetched"); })],
      ["queryVideoAnalyticsReport", () => queryVideoAnalyticsReport(analytics, { channelId: id, startDate: "2026-11-01", endDate: "2026-11-30", metricNames: ["views"] } as never)],
      ["queryChannelBreakdownReport", () => queryChannelBreakdownReport(analytics, { channelId: id, startDate: "2026-11-01", endDate: "2026-11-30" } as never)],
      ["queryChannelAnalyticsReport", () => queryChannelAnalyticsReport(analytics, { channelId: id, startDate: "2026-11-01", endDate: "2026-11-30" } as never)],
      ["queryOwnVideoReport", () => queryOwnVideoReport(analytics, { channelId: id, videoId: "v1", startDate: "2026-11-01", endDate: "2026-11-30", metricNames: ["views"] })],
    ];
    for (const [name, call] of calls) await assert.rejects(call(), notBound, `${name} ${JSON.stringify(id)}`);
    assert.deepEqual(touched, [], "the Data API client was never touched");
    assert.deepEqual(analyticsTouched, [], "the Analytics client was never touched");
  }
});

test("a draft agent user never gets a Data API or Analytics client; the gateway counters do not move", async () => {
  const before = JSON.stringify(await getGatewayTrafficLast24h());
  await assert.rejects(getAuthenticatedYoutube(draftAgentUserId(DRAFT)), notBound);
  await assert.rejects(getAuthenticatedYoutubeAnalytics(draftAgentUserId(DRAFT)), notBound);
  assert.equal(JSON.stringify(await getGatewayTrafficLast24h()), before);
});

test("channel sync and the video list refuse a draft channel id before resolving any credential (injected dependencies)", async () => {
  const reached: string[] = [];
  const deps = new Proxy({}, { get: (_t, prop) => (reached.push(String(prop)), new Proxy({}, { get: (_u, m) => async () => (reached.push(`${String(prop)}.${String(m)}`), null) })) });
  const sync = createChannelSyncServices(deps as never);
  const metadata = createVideoMetadataServices(deps as never);
  for (const id of DRAFT_LIKE) {
    // A raw token too: the CLI can pass one, and without the check it would build a client and read the "channel" from YouTube.
    for (const credentialRef of [{ userId: "owner" }, { accessToken: "token-not-real" }]) {
      await assert.rejects(sync.syncChannel({ credentialRef, channelId: id }), notBound, `sync ${id}`);
      await assert.rejects(metadata.listVideos({ credentialRef, channelId: id }), notBound, `list ${id}`);
    }
  }
  assert.deepEqual(reached, [], "no dependency was reached");
});

test("the production channel-sync and video-metadata cores refuse a draft id with no gateway call", async () => {
  const before = JSON.stringify(await getGatewayTrafficLast24h());
  await assert.rejects(createChannelSyncCore().syncChannel({ credentialRef: { userId: draftAgentUserId(DRAFT) }, channelId: DRAFT }), notBound);
  await assert.rejects(createVideoMetadataCore().listVideos({ credentialRef: { userId: draftAgentUserId(DRAFT) }, channelId: DRAFT }), notBound);
  assert.equal(JSON.stringify(await getGatewayTrafficLast24h()), before);
});

test("a real channel id still reaches the client (the check refuses only drafts)", async () => {
  const { client: youtube, touched } = recordingClient<youtube_v3.Youtube>();
  await getChannelForSync(youtube, "UCaaaaaaaaaaaaaaaaaaaaaa");
  assert.ok(touched.some((t) => t.includes("channels")), touched.join(", "));
});
