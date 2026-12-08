import assert from "node:assert/strict";
import test from "node:test";
import { eq } from "drizzle-orm";
import { listAgentCapabilityDescriptors } from "@/lib/agent-operations/services";
import { createProducerTokenServices } from "@/lib/producer-agent-tokens/services";
import type { RoleTokenStore } from "@/lib/role-agent-tokens";
import {
  addChannelRecordAssignment,
  insertExperiment,
  insertExperimentArmVideoIfEligible,
  insertHypothesis,
  insertResearchChannel,
  saveCollectedAnalyticsBreakdown,
  saveCollectedChannelSearchTermsWeek,
  saveCollectedChannelSuggestedSourcesWeek,
  saveCollectedVideoSuggestedSources,
  saveSuggestedVideoTitles,
  saveCollectedVideoMilestone,
  saveCollectedVideoSearchTerms,
  saveVideoCommentsRead,
  db,
  getLiveWritesEnabled,
  setLiveWritesEnabled,
  setSelectedChannelId,
  users,
  upsertChannel,
  upsertVideos,
} from "@/lib/db";
import { assertAgentScopeWriteChannel } from "@/lib/channel-access";
import { createPlaylistManagementServices } from "@/lib/playlist-management/services";
import { createVideoMetadataCore } from "@/lib/video-metadata";
import { assertLiveWritesAuthorized } from "@/lib/youtube-write-gateway";
import { createAgentTokenServices } from "@/lib/agent-tokens/services";
import { DomainError } from "@/lib/shared-domain";
import { createMcpServer, type ProducerSession } from "@/mcp/server";
import { PRODUCER_API_VERSION, PRODUCER_CHANNEL_TOOLS, PRODUCER_CLIP_REVIEW_TOOLS, PRODUCER_DRAFT_CHANNEL_TOOLS, PRODUCER_DRAFT_TOOLS, PRODUCER_IMAGE_REVIEW_TOOLS, PRODUCER_SCRIPT_REVIEW_TOOLS, PRODUCER_VOICE_CASTING_TOOLS, PRODUCER_PLAYLIST_CHANNEL_TOOLS, PRODUCER_RESEARCH_EXPORT_TOOLS, PRODUCER_THUMBNAIL_TOOLS, PRODUCER_TOOL_NAMES, PRODUCER_UPLOAD_QUEUE_TOOLS, PRODUCER_VIDIQ_TOOLS } from "@/mcp/producer-tools";
import { FACTORY_TOOL_NAMES } from "@/mcp/factory-server";
import { MCP_TOOL_CLASSIFICATION } from "@/mcp/tool-classification";
import { createProducerMcpEndpoint, type ProducerRefusedCall } from "./index";

// Expected behavior from docs/roadmap/plans/PRODUCER_ROLE_PLAN.md §3 (AC-PR-02..07, 09, 10), written before this endpoint, from
// FO-REQ-0012 §2/§4: a producer token reads any channel connected on this device, one channel per call, through exactly the checks
// that channel's own agent goes through; nothing else is reachable. The server below is the real one (real channel tool handlers
// on this test process's isolated database), only the producer's session deps are fakes.

function memoryTokenStore(): RoleTokenStore {
  const rows: Array<{ id: string; tokenHash: string; label: string | null; createdAt: Date; revoked: boolean }> = [];
  return {
    async replace(input) {
      for (const row of rows) row.revoked = true;
      rows.push({ ...input, createdAt: new Date(), revoked: false });
    },
    async revoke() {
      let n = 0;
      for (const row of rows) if (!row.revoked) { row.revoked = true; n++; }
      return n;
    },
    async findActiveByHash(hash) {
      return rows.find((row) => row.tokenHash === hash && !row.revoked) ?? null;
    },
    async findByHash(hash) {
      const row = rows.find((candidate) => candidate.tokenHash === hash);
      return row ? { ...row, revokedAt: row.revoked ? new Date() : null } : null;
    },
    async listActive() {
      return rows.filter((row) => !row.revoked);
    },
  };
}

const CONNECTED: Record<string, string> = { UC_PR_X: "user-pr-x", UC_PR_Y: "user-pr-y" };

async function seedTwoChannels() {
  for (const [channelId, userId] of Object.entries(CONNECTED)) {
    await upsertChannel({ channelId, title: `Channel ${channelId}`, thumbnailUrl: null, uploadsPlaylistId: `UU${channelId}`, connectedUserId: userId });
  }
  const video = (videoId: string, channelId: string) => ({
    videoId,
    channelId,
    title: `Title ${videoId}`,
    description: "",
    publishedAt: "2026-10-01T10:00:00Z",
    privacyStatus: "public",
    defaultLanguage: null,
    defaultAudioLanguage: null,
    thumbnails: {},
    existingLocalizations: {},
    etag: null,
  });
  await upsertVideos([video("vid-x-1", "UC_PR_X"), video("vid-x-2", "UC_PR_X"), video("vid-y-1", "UC_PR_Y")], new Date("2026-10-09T10:00:00Z"));
}

function setup(initial: { enabled?: boolean; core?: Parameters<typeof createMcpServer>[0] } = {}) {
  let n = 0;
  const tokens = createProducerTokenServices({ store: memoryTokenStore(), generateSecret: () => String(++n).padStart(43, "s") });
  const state = { enabled: initial.enabled ?? true, createdServers: 0 };
  const calls: Array<{ tool: string; channelId: string | null; outcome: string; errorCode: string | null; target?: string | null; details?: string | null }> = [];
  const refused: ProducerRefusedCall[] = [];
  const proposalCalls: Array<[string, Record<string, unknown>]> = [];
  const queueCalls: Array<[string, Record<string, unknown>]> = [];
  const clipCalls: Array<[string, Record<string, unknown>]> = [];
  const imageCalls: Array<[string, Record<string, unknown>]> = [];
  const scriptCalls: Array<[string, Record<string, unknown>]> = [];
  const voiceCalls: Array<[string, Record<string, unknown>]> = [];
  const thumbnailCalls: Array<Record<string, unknown>> = [];
  const metadataCalls: Array<Record<string, unknown>> = [];
  const captionsCalls: Array<Record<string, unknown>> = [];
  const playlistCalls: Array<Record<string, unknown>> = [];
  const categoryCalls: Array<Record<string, unknown>> = [];
  const checkCalls: Array<Record<string, unknown>> = [];
  const reviewChangesCalls: Array<Record<string, unknown>> = [];
  const planCalls: Array<[string, unknown]> = [];
  const vidiqCalls: Array<[string, Record<string, unknown>]> = [];
  const thumbnailExportCalls: Array<[Record<string, unknown>, { userId: string }]> = [];
  const endpoint = createProducerMcpEndpoint({
    isConnectionEnabled: async () => state.enabled,
    verifyToken: (token) => tokens.verifyToken(token),
    isProducerTool: (name) => PRODUCER_TOOL_NAMES.includes(name),
    recordRefusedCall: async (call) => {
      refused.push(call);
    },
    createServer: ({ session }) => {
      state.createdServers++;
      const producerSession: ProducerSession = {
        tokenId: session.tokenId,
        reverify: () => session.reverify(),
        resolveChannelUser: async (channelId) => CONNECTED[channelId] ?? null,
        recordCall: async (entry) => {
          session.noteRecorded(entry.tool, entry.channelId);
          calls.push(entry);
        },
        listChannels: async () => [
          { channelId: "UC_PR_X", title: "Channel UC_PR_X", workspace: "/Volumes/T9/X" },
          { channelId: "UC_PR_Y", title: "Channel UC_PR_Y", workspace: null },
        ],
        portfolioOverview: async (input) => ({ ...input, source: "local", channels: [] }),
        uploadMilestones: async (input) => ({ ...input, source: "local", channels: [] }),
        liveAnalytics: async (input) => ({ ...input, source: "local", channels: [] }),
        proposals: {
          submit: async (input) => {
            proposalCalls.push(["submit", input]);
            if (input.kind === "watchlist.delete") throw new DomainError({ code: "AGENT_PROPOSAL_DUPLICATE", message: "already waiting" });
            return { proposalId: "p1", status: "pending" };
          },
          list: async (input) => {
            proposalCalls.push(["list", input]);
            return { proposals: [] };
          },
          markDone: async (input) => {
            proposalCalls.push(["markDone", input]);
            return { marked: [], notMarked: input.proposalIds };
          },
        },
        uploadQueue: {
          list: async () => {
            queueCalls.push(["list", {}]);
            return { autoUploadSwitchOn: true, inProgress: [], queue: [], queuedCount: 0, queuedBytes: 0 };
          },
          add: async (input) => {
            queueCalls.push(["add", input]);
            if (input.video === "V99") throw new DomainError({ code: "upload_auto_switch_off", message: "off here" });
            return { upload: { uploadId: "up1", channelId: input.channelId, video: input.video, status: "queued" } };
          },
          move: async (input) => {
            queueCalls.push(["move", input]);
            return { uploadId: input.uploadId, channelId: input.channelId, position: input.position, moved: true };
          },
          cancel: async (input) => {
            queueCalls.push(["cancel", input]);
            return { uploadId: input.uploadId, channelId: input.channelId, status: "cancelled" };
          },
        },
        clipReviews: {
          submit: async (input) => {
            clipCalls.push(["submit", input]);
            if (input.clipPath === "../outside.mp4") throw new DomainError({ code: "clip_review_file_unavailable", message: "outside" });
            return { clip: { clipId: "clip_1", channelId: input.channelId, status: "pending" } };
          },
          withdraw: async (input) => (clipCalls.push(["withdraw", input]), { clip: { clipId: input.clipId, status: "withdrawn" } }),
          list: async (input) => (clipCalls.push(["list", input]), { clips: [], pending: 0 }),
          // BL-246 (AC-CR-25): the answer carries the deciding decision's attachments, passed through unchanged.
          get: async (input) => (clipCalls.push(["get", input]), { clip: { clipId: input.clipId, status: "returned", comment: "darker", attachments: [PRODUCER_ATTACHMENT] } }),
        },
        imageReviews: {
          submit: async (input) => {
            imageCalls.push(["submit", input]);
            if (input.imagePath === "../02 Japan/master.png") throw new DomainError({ code: "image_review_file_unavailable", message: "outside" });
            return { image: { imageId: "img_1", channelId: input.channelId, status: "pending" }, replayed: false };
          },
          withdraw: async (input) => (imageCalls.push(["withdraw", input]), { image: { imageId: input.imageId, status: "withdrawn" } }),
          list: async (input) => (imageCalls.push(["list", input]), { images: [], pending: 0 }),
          get: async (input) => (imageCalls.push(["get", input]), { image: { imageId: input.imageId, status: "approved_with_note", comment: "убрать прохожего" } }),
        },
        scriptReviews: {
          submit: async (input) => (scriptCalls.push(["submit", input]), { review: { reviewId: "scr_1", channelId: input.channelId, status: "pending" }, replayed: false, ignoredFields: [], missingImages: [] }),
          withdraw: async (input) => (scriptCalls.push(["withdraw", input]), { review: { reviewId: input.reviewId, status: "withdrawn" } }),
          list: async (input) => (scriptCalls.push(["list", input]), { reviews: [], pending: 0 }),
          get: async (input) => (scriptCalls.push(["get", input]), { review: { reviewId: input.reviewId, status: "answered" }, scenes: [], missingImages: [] }),
        },
        voiceCastings: {
          submit: async (input) => {
            voiceCalls.push(["submit", input]);
            const variants = (input.variants as Array<{ audioPath: string }>) ?? [];
            if (variants.some((v) => v.audioPath.startsWith("../"))) throw new DomainError({ code: "voice_casting_file_unavailable", message: "outside", details: { variant: "B" } });
            return { casting: { castingId: "vc_1", channelId: input.channelId, status: "pending" }, replayed: false };
          },
          withdraw: async (input) => (voiceCalls.push(["withdraw", input]), { casting: { castingId: input.castingId, status: "withdrawn" } }),
          list: async (input) => (voiceCalls.push(["list", input]), { castings: [], pending: 0 }),
          get: async (input) => (voiceCalls.push(["get", input]), { casting: { castingId: input.castingId, status: "picked", pickedVariantId: "v2", comment: null } }),
        },
        thumbnails: {
          replace: async (input) => (thumbnailCalls.push(input), { channelId: input.channelId, videoId: input.videoId, path: input.path, dryRun: input.dryRun === true, written: input.dryRun !== true, verified: input.dryRun === true ? null : true }),
        },
        packageMetadata: {
          update: async (input) => (metadataCalls.push(input), { dryRun: input.dryRun === true, video: input.video, changed: false }),
        },
        captions: {
          add: async (input) => (captionsCalls.push(input), { dryRun: input.dryRun === true, video: input.video, mode: "insert" }),
        },
        plans: {
          templateGet: async (input) => (planCalls.push(["templateGet", input]), { template: null, proposal: null }),
          templatePropose: async (input) => (planCalls.push(["templatePropose", input]), { template: null, proposal: null, proposed: true }),
          get: async (input) => (planCalls.push(["get", input]), { plan: {} }),
          list: async (input) => (planCalls.push(["list", input]), { plans: [] }),
          move: async (input) => (planCalls.push(["move", input]), { moved: input.dryRun !== true, dryRun: input.dryRun === true }),
        },
        wait: { waitFor: async () => ({ target: "upload", id: "up1", final: true, outcome: "succeeded", status: "done", snapshot: {}, waitedSeconds: 0 }) },
        videoPlaylists: {
          get: async (input) => {
            playlistCalls.push(input);
            if (input.videoId === "vidNotOurs1") throw new DomainError({ code: "video_not_in_channel", message: "not this channel's" });
            return { channelId: input.channelId, videoId: input.videoId, playlists: [{ id: "PL_a", title: "A", privacyStatus: "public" }], cached: false, quotaUnits: 3, uploads: [] };
          },
        },
        videoCategory: {
          fix: async (input) => {
            categoryCalls.push(input);
            if (input.channelId === "UC_PR_X" && input.expectedCategoryId === "10") throw new DomainError({ code: "publishing_settings_changed", message: "changed" });
            return input.dryRun === true ? { dryRun: true, channelId: input.channelId, targetCategoryId: "27", videos: [], toWrite: 0, quotaUnits: 1 } : { dryRun: false, written: [] };
          },
        },
        publishingCheck: {
          check: async (input) => (checkCalls.push(input), { channelId: input.channelId, settingsSaved: true, videos: [], mismatched: 0, quotaUnits: 1 }),
        },
        reviewChanges: {
          check: async (input) => (reviewChangesCalls.push(input), { channelId: input.channelId, video: input.video, state: "ready", segments: [], uncovered: 0, held: null }),
        },
        vidiq: {
          tools: async () => (vidiqCalls.push(["tools", {}]), { contractDate: "2026-11-26", tools: [], driftReadAt: null, driftError: null }),
          call: async (input) => {
            vidiqCalls.push(["call", input]);
            if (input.tool === "vidiq_off") throw new DomainError({ code: "vidiq_disabled", message: "off" });
            return { source: "vidIQ (third-party estimate)", tool: input.tool, cached: false, fetchedAt: "2026-11-26T15:00:00.000Z", creditsSpent: 5, isError: false, balance: null, budget: { monthly: 150, spentInPeriod: 5, remaining: 145, periodEndsAt: "2026-12-26T14:01:17.657Z" }, data: {} };
          },
          balance: async (input) => (vidiqCalls.push(["balance", input]), { balance: null, budget: { monthly: 150 }, ledger: [] }),
        },
        competitorThumbnails: {
          export: async (input, scope) => {
            thumbnailExportCalls.push([input, scope]);
            if (input.sort === "ratio") throw new DomainError({ code: "competitor_ratio_not_available", message: "not built" });
            return { exportsDir: "/ws/99 Data Exchange/From YTM", images: { written: 1, failed: 0 }, items: [], index: [] };
          },
        },
      };
      return createMcpServer(initial.core, { connectionEnabled: true, producerSession });
    },
  });
  return { endpoint, tokens, state, calls, refused, proposalCalls, queueCalls, clipCalls, imageCalls, scriptCalls, voiceCalls, thumbnailCalls, metadataCalls, captionsCalls, planCalls, playlistCalls, categoryCalls, checkCalls, vidiqCalls, reviewChangesCalls, thumbnailExportCalls };
}

function rpc(body: unknown, headers: Record<string, string> = {}, method = "POST"): Request {
  return new Request("http://127.0.0.1:3000/api/mcp/producer", {
    method,
    headers: { host: "127.0.0.1:3000", "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: method === "POST" ? JSON.stringify(body) : undefined,
  });
}

const LIST_TOOLS = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
const call = (name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

async function toolResult(response: Response) {
  const body = await response.json();
  return { isError: Boolean(body.result.isError), text: body.result.content[0].text as string };
}
const payloadOf = (text: string) => JSON.parse(text) as Record<string, unknown>;

test("AC-PR-02: loopback, POST only, the MCP switch, and a Bearer producer token -- each refused before any server is built", async () => {
  const { endpoint, tokens, state } = setup({ enabled: false });
  const token = (await tokens.issueToken({})).token;
  assert.equal((await endpoint.handle(rpc(LIST_TOOLS, { host: "evil.example", ...bearer(token) }))).status, 403);
  assert.equal((await endpoint.handle(rpc(LIST_TOOLS, bearer(token), "GET"))).status, 405);
  assert.equal((await endpoint.handle(rpc(LIST_TOOLS, bearer(token)))).status, 403); // switch off
  state.enabled = true;
  assert.equal((await endpoint.handle(rpc(LIST_TOOLS))).status, 401);
  for (const other of [`ytom_fo_${"s".repeat(43)}`, `ytom_ch_UC_PR_X.${"s".repeat(43)}`]) {
    const refused = await endpoint.handle(rpc(LIST_TOOLS, bearer(other)));
    assert.equal(refused.status, 401);
    assert.equal((await refused.json()).error.code, "AGENT_TOKEN_INVALID");
  }
  assert.equal(state.createdServers, 0);
});

test("AC-PR-03: tools/list is exactly the closed list, and every channel tool in it is a READ capability", async () => {
  const { endpoint, tokens } = setup();
  const token = (await tokens.issueToken({})).token;
  const listed = ((await (await endpoint.handle(rpc(LIST_TOOLS, bearer(token)))).json()).result.tools as Array<{ name: string; inputSchema: { required?: string[] } }>);
  assert.deepEqual(listed.map((tool) => tool.name).sort(), [...PRODUCER_TOOL_NAMES].sort());
  for (const tool of listed) {
    if (tool.name.startsWith("producer_")) continue;
    assert.ok(tool.inputSchema.required?.includes("channelId"), `${tool.name} must require channelId`);
  }
  const capabilities = new Map(listAgentCapabilityDescriptors().map((capability) => [capability.id, capability]));
  // These three READ capabilities predate the registry's `mcpTools` field; each is pinned to its one tool here, so no other tool
  // (a DRAFT or WRITE one, say) can be mapped onto a capability that lists no tools (review round 1).
  const PINNED_WITHOUT_MCP_TOOLS: Record<string, string> = {
    channel_video_list: "video_context.list_videos",
    query_competitors: "market_intelligence.query_competitors",
    query_market_intelligence: "market_intelligence.query_market_intelligence",
  };
  for (const [tool, { capability }] of Object.entries(PRODUCER_CHANNEL_TOOLS)) {
    const descriptor = capabilities.get(capability);
    assert.ok(descriptor, `${tool}: capability ${capability} exists`);
    assert.equal(descriptor.permission, "READ", `${tool} must be a READ capability`);
    if (descriptor.mcpTools) assert.ok(descriptor.mcpTools.includes(tool), `${capability} names ${tool}`);
    else assert.equal(PINNED_WITHOUT_MCP_TOOLS[tool], capability, `${tool} maps to a capability that names no tool`);
    assert.equal(MCP_TOOL_CLASSIFICATION[tool], "bound");
  }
  // BL-170 (owner msg 2485, ADR 0034 Amendment 5): exactly one DRAFT channel tool, by name, and its capability really is DRAFT (never WRITE).
  assert.deepEqual(Object.keys(PRODUCER_DRAFT_CHANNEL_TOOLS), ["create_experiment_proposal"]);
  for (const [tool, { capability }] of Object.entries(PRODUCER_DRAFT_CHANNEL_TOOLS)) {
    const descriptor = capabilities.get(capability);
    assert.ok(descriptor, `${tool}: capability ${capability} exists`);
    assert.equal(descriptor.permission, "DRAFT", `${tool} must be a DRAFT capability`);
    assert.equal(MCP_TOOL_CLASSIFICATION[tool], "bound");
  }
  // Owner TG 4782 (2026-11-23): exactly these five playlist tools, by name -- never playlist_delete. The list reads; the other four are
  // the channel agent's EXECUTE (YouTube write) capabilities.
  assert.deepEqual(Object.keys(PRODUCER_PLAYLIST_CHANNEL_TOOLS), ["playlist_list", "playlist_create", "playlist_update", "playlist_add_videos", "playlist_remove_videos"]);
  for (const [tool, { capability }] of Object.entries(PRODUCER_PLAYLIST_CHANNEL_TOOLS)) {
    const descriptor = capabilities.get(capability);
    assert.ok(descriptor, `${tool}: capability ${capability} exists`);
    assert.equal(descriptor.domain, "youtube_writes");
    assert.equal(descriptor.permission, tool === "playlist_list" ? "READ" : "EXECUTE", `${tool}'s permission`);
    assert.ok(descriptor.mcpTools?.includes(tool), `${capability} names ${tool}`);
    assert.equal(MCP_TOOL_CLASSIFICATION[tool], "bound");
  }
  assert.equal(PRODUCER_TOOL_NAMES.includes("playlist_delete"), false);
  assert.equal(PRODUCER_TOOL_NAMES.includes("agent_set_privacy"), false);
});

test("AC-PR-03: a channel agent's session never lists a producer tool", () => {
  const server = createMcpServer(undefined, { connectionEnabled: true, agentSession: { tokenId: "t", channelId: "UC_PR_X", async reverify() {} } });
  const names = Object.keys((server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
  assert.equal(names.some((name) => name.startsWith("producer_")), false);
  assert.throws(() => createMcpServer(undefined, { connectionEnabled: true, agentSession: { tokenId: "t", channelId: "UC_PR_X", async reverify() {} }, producerSession: {} as ProducerSession }));
});

test("AC-PR-04: a channel call without channelId is refused at input; a channel not connected here is refused and logged", async () => {
  const { endpoint, tokens, calls, refused } = setup();
  const token = (await tokens.issueToken({})).token;
  const missing = await toolResult(await endpoint.handle(rpc(call("channel_video_list", {}), bearer(token))));
  assert.equal(missing.isError, true);
  assert.deepEqual(refused, [{ tool: "channel_video_list", channelId: null, errorCode: "INVALID_PARAMS" }]);
  const unknown = await toolResult(await endpoint.handle(rpc(call("channel_video_list", { channelId: "UC_PR_ELSEWHERE" }), bearer(token))));
  assert.equal(unknown.isError, true);
  assert.equal((payloadOf(unknown.text).error as { code: string }).code, "CHANNEL_NOT_ACTIVE");
  assert.equal(payloadOf(unknown.text).forChannelId, "UC_PR_ELSEWHERE");
  assert.deepEqual(calls.at(-1), { tool: "channel_video_list", channelId: "UC_PR_ELSEWHERE", outcome: "error", errorCode: "CHANNEL_NOT_ACTIVE" });
});

test("AC-PR-05 / AC-PR-06 / AC-PR-09: each call reads only its own channel's rows, names that channel, and is logged", async () => {
  await seedTwoChannels();
  const { endpoint, tokens, calls } = setup();
  const token = (await tokens.issueToken({})).token;
  const videoIds = async (channelId: string) => {
    const result = await toolResult(await endpoint.handle(rpc(call("channel_video_list", { channelId }), bearer(token))));
    assert.equal(result.isError, false, result.text);
    const payload = payloadOf(result.text);
    assert.equal(payload.forChannelId, channelId);
    return ((payload.videos as Array<{ videoId: string }>) ?? []).map((video) => video.videoId).sort();
  };
  assert.deepEqual(await videoIds("UC_PR_X"), ["vid-x-1", "vid-x-2"]);
  assert.deepEqual(await videoIds("UC_PR_Y"), ["vid-y-1"]);
  const context = await toolResult(await endpoint.handle(rpc(call("agent_get_channel_context", { channelId: "UC_PR_Y" }), bearer(token))));
  assert.equal(context.isError, false, context.text);
  assert.equal(payloadOf(context.text).forChannelId, "UC_PR_Y");
  assert.match(context.text, /UC_PR_Y/);
  assert.doesNotMatch(context.text, /UC_PR_X/);
  assert.deepEqual(
    calls.map((entry) => [entry.tool, entry.channelId, entry.outcome]),
    [
      ["channel_video_list", "UC_PR_X", "ok"],
      ["channel_video_list", "UC_PR_Y", "ok"],
      ["agent_get_channel_context", "UC_PR_Y", "ok"],
    ]
  );
});

// BL-166 AC-VM-06 (docs/roadmap/plans/VIDEO_MILESTONES_PLAN.md): agent_get_video_milestones returns only the named channel's videos and
// only stored data; another channel's video behaves like an unknown one. Real handlers on the real (isolated) database.
test("BL-166 AC-VM-06: agent_get_video_milestones reads only the named channel's stored milestones", async () => {
  await seedTwoChannels();
  const point = { elapsedVideoTimeRatio: 0.01, audienceWatchRatio: 1.2, relativeRetentionPerformance: 0.5 };
  const saved = (videoId: string, channelId: string, views: number) => ({
    videoId,
    milestoneDays: 7,
    channelId,
    windowStart: "2026-10-01",
    windowEnd: "2026-10-07",
    views,
    estimatedMinutesWatched: 30,
    averageViewDuration: 95,
    averageViewPercentage: 1.3,
    retentionJson: JSON.stringify([point]),
    at: new Date("2026-10-11T06:00:00Z"),
  });
  await saveCollectedVideoMilestone(saved("vid-x-1", "UC_PR_X", 12));
  await saveCollectedVideoMilestone(saved("vid-y-1", "UC_PR_Y", 99));
  const { endpoint, tokens, calls } = setup();
  const token = (await tokens.issueToken({})).token;
  const read = async (args: Record<string, unknown>) => {
    const result = await toolResult(await endpoint.handle(rpc(call("agent_get_video_milestones", args), bearer(token))));
    assert.equal(result.isError, false, result.text);
    return payloadOf(result.text) as { channelId: string; forChannelId: string; milestones: Array<Record<string, unknown>> };
  };
  const viaX = await read({ channelId: "UC_PR_X", videoIds: ["vid-x-1", "vid-y-1"] });
  assert.equal(viaX.forChannelId, "UC_PR_X");
  assert.deepEqual(viaX.milestones, [
    {
      videoId: "vid-x-1",
      milestoneDays: 7,
      windowStart: "2026-10-01",
      windowEnd: "2026-10-07",
      status: "collected",
      attempts: 1,
      lastError: null,
      collectedAt: "2026-10-11T06:00:00.000Z",
      // seedTwoChannels stores no length.
      durationSeconds: null,
      contentFormat: null, // BL-282: the video has no content-format label in this fixture (unknown)
      totals: { views: 12, estimatedMinutesWatched: 30, averageViewDuration: 95, averageViewPercentage: 1.3 },
      retention: [point],
    },
  ]);
  const viaY = await read({ channelId: "UC_PR_Y", milestone: 7 });
  assert.deepEqual(viaY.milestones.map((row) => [row.videoId, (row.totals as { views: number }).views]), [["vid-y-1", 99]]);
  assert.deepEqual((await read({ channelId: "UC_PR_X", milestone: 28 })).milestones, []);
  // The plan's bounds: 1-50 videoIds, milestone 7 or 28.
  for (const bad of [{ channelId: "UC_PR_X", videoIds: [] }, { channelId: "UC_PR_X", milestone: 14 }]) {
    assert.equal((await toolResult(await endpoint.handle(rpc(call("agent_get_video_milestones", bad), bearer(token))))).isError, true);
  }
  assert.deepEqual(calls.map((entry) => [entry.tool, entry.channelId, entry.outcome]).slice(0, 3), [
    ["agent_get_video_milestones", "UC_PR_X", "ok"],
    ["agent_get_video_milestones", "UC_PR_Y", "ok"],
    ["agent_get_video_milestones", "UC_PR_X", "ok"],
  ]);
});

// BL-168 AC-VB-13/16 (docs/roadmap/plans/VIDEO_BREAKDOWNS_PLAN.md): the Producer reads a channel's stored breakdowns through the channel
// tool, in that channel's scope only; another channel's video is not listed. Real handlers on the real (isolated) database.
test("BL-168 AC-VB-13/16: agent_get_stored_breakdowns via the Producer reads only the named channel's stored rows", async () => {
  await seedTwoChannels();
  // seedTwoChannels publishes every video 2026-10-01T10:00:00Z (03:00 PDT): window 10-01 .. 12-29.
  const save = (channelId: string, videoId: string, views: number) =>
    saveCollectedAnalyticsBreakdown({
      channelId,
      subject: videoId,
      videoId,
      rangeStart: "2026-10-01",
      from: "2026-10-01",
      to: "2026-10-08",
      fresh: true,
      rows: {
        traffic_source: [
          { day: "2026-10-02", value: "RELATED_VIDEO", views, estimatedMinutesWatched: 40 },
          { day: "2026-10-03", value: "RELATED_VIDEO", views: 1, estimatedMinutesWatched: 2 },
        ],
        device_type: [{ day: "2026-10-02", value: "TV", views: 2, estimatedMinutesWatched: 30 }],
      },
      collectedOn: "2026-10-09",
      at: new Date("2026-10-09T17:00:00Z"),
    });
  await save("UC_PR_X", "vid-x-1", 7);
  await save("UC_PR_Y", "vid-y-1", 70);
  const { endpoint, tokens } = setup();
  const token = (await tokens.issueToken({})).token;
  const result = await toolResult(
    await endpoint.handle(rpc(call("agent_get_stored_breakdowns", { channelId: "UC_PR_X", videoIds: ["vid-x-1", "vid-y-1"], startDate: "2026-10-01", endDate: "2026-10-08" }), bearer(token)))
  );
  assert.equal(result.isError, false, result.text);
  const payload = payloadOf(result.text) as { forChannelId: string; videos: Array<Record<string, unknown>> };
  assert.equal(payload.forChannelId, "UC_PR_X");
  assert.deepEqual(payload.videos, [
    {
      videoId: "vid-x-1",
      publishedAt: "2026-10-01T10:00:00Z",
      contentFormat: null, // BL-282: the video has no content-format label in this fixture (unknown)
      window: { start: "2026-10-01", end: "2026-12-29" },
      coverage: { from: "2026-10-01", through: "2026-10-08", collectedAt: "2026-10-09T17:00:00.000Z" },
      status: "collected",
      lastError: null,
      trafficSources: [{ value: "RELATED_VIDEO", label: "Suggested videos", views: 8, estimatedMinutesWatched: 42 }],
      devices: [{ value: "TV", label: "TV", views: 2, estimatedMinutesWatched: 30 }],
    },
  ]);
  // The plan's bounds hold on the Producer's path too (its schema is rebuilt from the tool's shape; the handler checks them again):
  // at most 92 days, start not after end, 1-20 videoIds, real calendar dates.
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `v${i}`);
  for (const bad of [
    { channelId: "UC_PR_X", startDate: "2026-07-02", endDate: "2026-10-02" },
    { channelId: "UC_PR_X", startDate: "2026-10-02", endDate: "2026-10-01" },
    { channelId: "UC_PR_X", startDate: "2026-10-01", endDate: "2026-10-02", videoIds: ids(21) },
    { channelId: "UC_PR_X", startDate: "2026-10-01", endDate: "2026-10-02", videoIds: [] },
    { channelId: "UC_PR_X", startDate: "2026-02-30", endDate: "2026-03-02" },
  ]) {
    assert.equal((await toolResult(await endpoint.handle(rpc(call("agent_get_stored_breakdowns", bad), bearer(token))))).isError, true, JSON.stringify(bad));
  }
  const ok = await toolResult(await endpoint.handle(rpc(call("agent_get_stored_breakdowns", { channelId: "UC_PR_X", startDate: "2026-07-03", endDate: "2026-10-02", videoIds: ids(20) }), bearer(token))));
  assert.equal(ok.isError, false, ok.text);
});

// BL-169 AC-ST-12/15 (docs/roadmap/plans/VIDEO_SEARCH_TERMS_PLAN.md): the Producer reads a channel's stored search terms through the
// channel tool, in that channel's scope only; another channel's video is not listed. Real handlers on the real (isolated) database.
test("BL-191 AC-SS-04/06/08: agent_get_stored_suggested_sources via the Producer marks ours / external and keeps external titles 30 days", async () => {
  await seedTwoChannels();
  const now = Date.now();
  // vid-y-1 is a synced video of the other connected channel (ours); ext-fresh has a title row from yesterday, ext-old one from 31 days
  // ago (past its 30 days), ext-none has none.
  await saveSuggestedVideoTitles([{ videoId: "ext-fresh", title: "Fresh title", channelId: "UC_EXT", channelTitle: "External" }], new Date(now - 86_400_000));
  await saveSuggestedVideoTitles([{ videoId: "ext-old", title: "Old title", channelId: "UC_OLD", channelTitle: "Old" }], new Date(now - 31 * 86_400_000));
  const rows = [
    { detail: "vid-y-1", views: 7, estimatedMinutesWatched: 9 },
    { detail: "ext-fresh", views: 5, estimatedMinutesWatched: 4 },
    { detail: "ext-old", views: 3, estimatedMinutesWatched: 2 },
    { detail: "ext-none", views: 1, estimatedMinutesWatched: 1 },
  ];
  await saveCollectedVideoSuggestedSources({
    channelId: "UC_PR_X",
    subject: "suggested:vid-x-1",
    videoId: "vid-x-1",
    rangeStart: "2026-10-01",
    to: "2026-10-08",
    rows,
    collectedOn: "2026-10-09",
    at: new Date("2026-10-09T17:00:00Z"),
  });
  await saveCollectedVideoSuggestedSources({
    channelId: "UC_PR_Y",
    subject: "suggested:vid-y-1",
    videoId: "vid-y-1",
    rangeStart: "2026-10-01",
    to: "2026-10-08",
    rows: [{ detail: "other-channel-row", views: 99, estimatedMinutesWatched: 1 }],
    collectedOn: "2026-10-09",
    at: new Date("2026-10-09T17:00:00Z"),
  });
  const { endpoint, tokens } = setup();
  const token = (await tokens.issueToken({})).token;
  const listed = await toolResult(await endpoint.handle(rpc(call("producer_get_capabilities", {}), bearer(token))));
  assert.ok((payloadOf(listed.text).tools as string[]).includes("agent_get_stored_suggested_sources"));
  const result = await toolResult(await endpoint.handle(rpc(call("agent_get_stored_suggested_sources", { channelId: "UC_PR_X", videoIds: ["vid-x-1", "vid-y-1"] }), bearer(token))));
  assert.equal(result.isError, false, result.text);
  const payload = payloadOf(result.text) as { forChannelId: string; videos: Array<Record<string, unknown>> };
  assert.equal(payload.forChannelId, "UC_PR_X");
  assert.deepEqual(payload.videos, [
    {
      videoId: "vid-x-1",
      publishedAt: "2026-10-01T10:00:00Z",
      contentFormat: null, // BL-282: the video has no content-format label in this fixture (unknown)
      window: { start: "2026-10-01", end: "2026-12-29" },
      coverage: { from: "2026-10-01", through: "2026-10-08", collectedAt: "2026-10-09T17:00:00.000Z" },
      status: "collected",
      lastError: null,
      sources: [
        { videoId: "vid-y-1", views: 7, estimatedMinutesWatched: 9, source: "ours", title: "Title vid-y-1", channelId: "UC_PR_Y", channelTitle: "Channel UC_PR_Y" },
        { videoId: "ext-fresh", views: 5, estimatedMinutesWatched: 4, source: "external", title: "Fresh title", channelId: "UC_EXT", channelTitle: "External" },
        { videoId: "ext-old", views: 3, estimatedMinutesWatched: 2, source: "external", title: null, channelId: null, channelTitle: null },
        { videoId: "ext-none", views: 1, estimatedMinutesWatched: 1, source: "external", title: null, channelId: null, channelTitle: null },
      ],
    },
  ]);
  // The channel form, per week: each named channel's own weeks only.
  for (const [channelId, detail] of [["UC_PR_X", "vid-x-2"], ["UC_PR_Y", "other-week-row"]] as const) {
    await saveCollectedChannelSuggestedSourcesWeek({
      channelId,
      subject: "suggested-week:2026-09-28",
      weekStart: "2026-09-28",
      to: "2026-10-04",
      rows: [{ detail, views: 4, estimatedMinutesWatched: 2 }],
      collectedOn: "2026-10-09",
      at: new Date("2026-10-09T17:00:00Z"),
    });
  }
  const weekly = await toolResult(
    await endpoint.handle(rpc(call("agent_get_stored_suggested_sources", { channelId: "UC_PR_X", startDate: "2026-09-28", endDate: "2026-10-11", groupBy: "week" }), bearer(token)))
  );
  assert.equal(weekly.isError, false, weekly.text);
  const weeks = payloadOf(weekly.text) as { weeks: Array<{ weekStart: string; status: string; sources?: unknown }> };
  assert.deepEqual(
    weeks.weeks.map((w) => [w.weekStart, w.status, w.sources]),
    [
      ["2026-09-28", "collected", [{ videoId: "vid-x-2", views: 4, estimatedMinutesWatched: 2, source: "ours", title: "Title vid-x-2", channelId: "UC_PR_X", channelTitle: "Channel UC_PR_X" }]],
      ["2026-10-05", "not_collected", []],
    ]
  );
  // The forms do not mix, and the search-term rows are not these.
  const mixed = await toolResult(
    await endpoint.handle(rpc(call("agent_get_stored_suggested_sources", { channelId: "UC_PR_X", videoIds: ["vid-x-1"], startDate: "2026-09-28", endDate: "2026-10-04" }), bearer(token)))
  );
  assert.equal(mixed.isError, true);
  const refused = await toolResult(await endpoint.handle(rpc(call("agent_get_stored_suggested_sources", { channelId: "UC_PR_ELSEWHERE", videoIds: ["vid-x-1"] }), bearer(token))));
  assert.equal((payloadOf(refused.text).error as { code: string }).code, "CHANNEL_NOT_ACTIVE");
});

test("BL-169 AC-ST-12/15: agent_get_stored_search_terms via the Producer reads only the named channel's stored terms and weeks", async () => {
  await seedTwoChannels();
  // seedTwoChannels publishes every video 2026-10-01T10:00:00Z (03:00 PDT): window 10-01 .. 12-29.
  const save = (channelId: string, videoId: string, term: string, views: number) =>
    saveCollectedVideoSearchTerms({
      channelId,
      subject: `search:${videoId}`,
      videoId,
      rangeStart: "2026-10-01",
      to: "2026-10-08",
      terms: [
        { term, views, estimatedMinutesWatched: 3 },
        { term: "rural japan", views: 1, estimatedMinutesWatched: 0 },
      ],
      collectedOn: "2026-10-09",
      at: new Date("2026-10-09T17:00:00Z"),
    });
  await save("UC_PR_X", "vid-x-1", "village in japan", 2);
  await save("UC_PR_Y", "vid-y-1", "other channel's term", 9);
  const { endpoint, tokens } = setup();
  const token = (await tokens.issueToken({})).token;
  const result = await toolResult(await endpoint.handle(rpc(call("agent_get_stored_search_terms", { channelId: "UC_PR_X", videoIds: ["vid-x-1", "vid-y-1"] }), bearer(token))));
  assert.equal(result.isError, false, result.text);
  const payload = payloadOf(result.text) as { forChannelId: string; videos: Array<Record<string, unknown>> };
  assert.equal(payload.forChannelId, "UC_PR_X");
  assert.deepEqual(payload.videos, [
    {
      videoId: "vid-x-1",
      publishedAt: "2026-10-01T10:00:00Z",
      contentFormat: null, // BL-282: the video has no content-format label in this fixture (unknown)
      window: { start: "2026-10-01", end: "2026-12-29" },
      coverage: { from: "2026-10-01", through: "2026-10-08", collectedAt: "2026-10-09T17:00:00.000Z" },
      status: "collected",
      lastError: null,
      terms: [
        { term: "village in japan", views: 2, estimatedMinutesWatched: 3 },
        { term: "rural japan", views: 1, estimatedMinutesWatched: 0 },
      ],
    },
  ]);
  // The channel form: each named channel's own weeks only.
  const saveWeek = (channelId: string, term: string) =>
    saveCollectedChannelSearchTermsWeek({
      channelId,
      subject: "search-week:2026-09-28",
      weekStart: "2026-09-28",
      to: "2026-10-04",
      terms: [{ term, views: 4, estimatedMinutesWatched: 2 }],
      collectedOn: "2026-10-09",
      at: new Date("2026-10-09T17:00:00Z"),
    });
  await saveWeek("UC_PR_X", "japanese music");
  await saveWeek("UC_PR_Y", "other channel's week");
  const weekly = await toolResult(await endpoint.handle(rpc(call("agent_get_stored_search_terms", { channelId: "UC_PR_X", startDate: "2026-09-28", endDate: "2026-10-04" }), bearer(token))));
  assert.equal(weekly.isError, false, weekly.text);
  const weeks = payloadOf(weekly.text) as { forChannelId: string; weeks: Array<{ weekStart: string; status: string }>; terms: unknown };
  assert.equal(weeks.forChannelId, "UC_PR_X");
  assert.deepEqual(weeks.weeks.map((w) => [w.weekStart, w.status]), [["2026-09-28", "collected"]]);
  assert.deepEqual(weeks.terms, [{ term: "japanese music", views: 4, estimatedMinutesWatched: 2 }]);
  // The plan's bounds hold on the Producer's path too: the two forms do not mix, at most 92 days, 1-20 videoIds, real calendar dates.
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `v${i}`);
  for (const bad of [
    { channelId: "UC_PR_X" },
    { channelId: "UC_PR_X", videoIds: [] },
    { channelId: "UC_PR_X", videoIds: ids(21) },
    { channelId: "UC_PR_X", videoIds: ["vid-x-1"], startDate: "2026-09-28", endDate: "2026-10-04" },
    { channelId: "UC_PR_X", startDate: "2026-07-02", endDate: "2026-10-02" },
    { channelId: "UC_PR_X", startDate: "2026-02-30", endDate: "2026-03-02" },
  ]) {
    assert.equal((await toolResult(await endpoint.handle(rpc(call("agent_get_stored_search_terms", bad), bearer(token))))).isError, true, JSON.stringify(bad));
  }
  const ok = await toolResult(await endpoint.handle(rpc(call("agent_get_stored_search_terms", { channelId: "UC_PR_X", videoIds: ids(20) }), bearer(token))));
  assert.equal(ok.isError, false, ok.text);
  // A channel not connected on this computer is refused, in both forms.
  for (const input of [{ channelId: "UC_PR_ELSEWHERE", videoIds: ["vid-x-1"] }, { channelId: "UC_PR_ELSEWHERE", startDate: "2026-09-28", endDate: "2026-10-04" }]) {
    const refused = await toolResult(await endpoint.handle(rpc(call("agent_get_stored_search_terms", input), bearer(token))));
    assert.equal(refused.isError, true, JSON.stringify(input));
    assert.equal((payloadOf(refused.text).error as { code: string }).code, "CHANNEL_NOT_ACTIVE");
  }
});

// BL-170 AC-EA-06/07/09 (docs/roadmap/plans/EXPERIMENT_ARMS_PLAN.md): the Producer reads an experiment's videos by arm with their stored
// values, and the trail's arms, in the named channel's scope only. Real handlers on the real (isolated) database.
test("BL-170 AC-EA-07: agent_get_experiment_results and the trail's arms via the Producer, in the named channel's scope only", async () => {
  await seedTwoChannels();
  await insertHypothesis({ id: "bl170-hx", channelId: "UC_PR_X", statement: "Rain intro keeps viewers", evidenceNotes: "e", createdBy: "owner", createdVia: "web_ui" });
  await insertExperiment({ id: "bl170-ex", hypothesisId: "bl170-hx", treatment: "Rain intro + loop", controlBaseline: "c", successCriteria: "s", stoppingCriteria: "x", responsible: "owner", createdVia: "web_ui" });
  const linkedAt = new Date("2026-10-02T09:00:00Z");
  assert.equal(
    await insertExperimentArmVideoIfEligible({ experimentId: "bl170-ex", videoId: "vid-x-1", arm: "control", linkedBy: "owner", linkedVia: "web_ui", at: linkedAt }, ["proposed", "approved", "running"], 50),
    true
  );
  await saveCollectedVideoMilestone({
    videoId: "vid-x-1",
    milestoneDays: 7,
    channelId: "UC_PR_X",
    windowStart: "2026-10-01",
    windowEnd: "2026-10-07",
    views: 12,
    estimatedMinutesWatched: 30,
    averageViewDuration: 95,
    averageViewPercentage: 1.3,
    retentionJson: "[]",
    at: new Date("2026-10-11T06:00:00Z"),
  });
  const { endpoint, tokens } = setup();
  const token = (await tokens.issueToken({})).token;
  const results = await toolResult(await endpoint.handle(rpc(call("agent_get_experiment_results", { channelId: "UC_PR_X", experimentId: "bl170-ex" }), bearer(token))));
  assert.equal(results.isError, false, results.text);
  const payload = payloadOf(results.text) as {
    forChannelId: string;
    experiment: { treatment: string; status: string };
    arms: Array<{ arm: string; videos: Array<{ videoId: string; title: string; linkedVia: string; published: boolean; milestones: Array<{ milestoneDays: number; windowStart: string; windowEnd: string; status: string; totals: { views: number } | null }> }> }>;
  };
  assert.equal(payload.forChannelId, "UC_PR_X");
  assert.deepEqual([payload.experiment.treatment, payload.experiment.status], ["Rain intro + loop", "proposed"]);
  assert.deepEqual(payload.arms.map((arm) => [arm.arm, arm.videos.map((video) => [video.videoId, video.title, video.linkedVia, video.published])]), [["control", [["vid-x-1", "Title vid-x-1", "web_ui", true]]]]);
  const [day7, day28] = payload.arms[0].videos[0].milestones;
  assert.deepEqual([day7.milestoneDays, day7.windowStart, day7.windowEnd, day7.status, day7.totals?.views], [7, "2026-10-01", "2026-10-07", "collected", 12]);
  assert.deepEqual([day28.milestoneDays, day28.windowStart, day28.windowEnd], [28, "2026-10-01", "2026-10-28"]);
  assert.ok(["due", "not_due"].includes(day28.status), day28.status);

  // Another channel's scope cannot read it: the decision engine's channel check, as for every read of another channel's experiment.
  const other = await toolResult(await endpoint.handle(rpc(call("agent_get_experiment_results", { channelId: "UC_PR_Y", experimentId: "bl170-ex" }), bearer(token))));
  assert.equal(other.isError, true);
  assert.equal((payloadOf(other.text).error as { code: string }).code, "CHANNEL_NOT_ACTIVE");

  const trail = await toolResult(await endpoint.handle(rpc(call("agent_get_hypothesis_trail", { channelId: "UC_PR_X", hypothesisId: "bl170-hx" }), bearer(token))));
  assert.equal(trail.isError, false, trail.text);
  const experiments = (payloadOf(trail.text) as { experiments: Array<{ experimentId: string; arms: unknown }> }).experiments;
  assert.deepEqual(experiments.map((experiment) => [experiment.experimentId, experiment.arms]), [
    ["bl170-ex", [{ arm: "control", videos: [{ videoId: "vid-x-1", linkedAt: linkedAt.toISOString(), linkedBy: "owner", linkedVia: "web_ui" }] }]],
  ]);
});

// BL-170 (owner msg 2485): the Producer proposes an experiment for a hypothesis of the named channel; it is created `proposed`, in that
// channel's scope only. Real handlers on the real (isolated) database.
test("BL-170: create_experiment_proposal via the Producer creates a proposed experiment for the named channel's hypothesis only", async () => {
  await seedTwoChannels();
  await insertHypothesis({ id: "bl170-hp", channelId: "UC_PR_X", statement: "Narrative opening keeps viewers", evidenceNotes: "e", createdBy: "producer", createdVia: "mcp" });
  const { endpoint, tokens } = setup();
  const token = (await tokens.issueToken({})).token;
  const proposal = {
    hypothesisId: "bl170-hp",
    treatment: "30 s narrative opening, then the loop",
    controlBaseline: "the usual opening",
    successCriteria: "day-7 average view percentage +5 points",
    stoppingCriteria: "4 uploads per arm",
    responsible: "Producer",
  };
  const created = await toolResult(await endpoint.handle(rpc(call("create_experiment_proposal", { channelId: "UC_PR_X", ...proposal }), bearer(token))));
  assert.equal(created.isError, false, created.text);
  const experiment = payloadOf(created.text) as { forChannelId: string; experimentId: string; hypothesisId: string; status: string; treatment: string; approvedBy: string | null };
  assert.deepEqual(
    [experiment.forChannelId, experiment.hypothesisId, experiment.status, experiment.treatment, experiment.approvedBy],
    ["UC_PR_X", "bl170-hp", "proposed", proposal.treatment, null]
  );
  // The same hypothesis named under another channel: refused by the decision engine's channel check; nothing is created.
  const other = await toolResult(await endpoint.handle(rpc(call("create_experiment_proposal", { channelId: "UC_PR_Y", ...proposal }), bearer(token))));
  assert.equal(other.isError, true);
  assert.equal((payloadOf(other.text).error as { code: string }).code, "CHANNEL_NOT_ACTIVE");
  const trail = await toolResult(await endpoint.handle(rpc(call("agent_get_hypothesis_trail", { channelId: "UC_PR_X", hypothesisId: "bl170-hp" }), bearer(token))));
  assert.deepEqual((payloadOf(trail.text) as { experiments: Array<{ experimentId: string }> }).experiments.map((e) => e.experimentId), [experiment.experimentId]);
});

// BL-171 AC-VC-10 (docs/roadmap/plans/VIDEO_COMMENTS_PLAN.md): the Producer reads the stored comments through the channel tool, in the
// named channel's scope only. Real handlers on the real (isolated) database.
test("BL-171 AC-VC-10: agent_get_video_comments via the Producer reads only the named channel's stored comments", async () => {
  await seedTwoChannels();
  const at = new Date("2026-10-10T18:00:00Z");
  const save = (channelId: string, videoId: string, text: string) =>
    saveVideoCommentsRead({
      channelId,
      videoId,
      status: "collected",
      readCommentCount: 1,
      comments: [{ commentId: `c-${videoId}`, text, likeCount: 1, publishedAt: "2026-10-02T10:00:00Z", updatedAt: "2026-10-02T10:00:00Z", replyCount: 0, byChannelOwner: false }],
      at,
    });
  await save("UC_PR_X", "vid-x-1", "Beautiful music!");
  await save("UC_PR_Y", "vid-y-1", "other channel's comment");
  const { endpoint, tokens } = setup();
  const token = (await tokens.issueToken({})).token;
  const result = await toolResult(await endpoint.handle(rpc(call("agent_get_video_comments", { channelId: "UC_PR_X", videoIds: ["vid-x-1", "vid-y-1"] }), bearer(token))));
  assert.equal(result.isError, false, result.text);
  const payload = payloadOf(result.text) as { forChannelId: string; videos: Array<Record<string, unknown>> };
  assert.equal(payload.forChannelId, "UC_PR_X");
  assert.deepEqual(payload.videos, [
    {
      videoId: "vid-x-1",
      title: "Title vid-x-1",
      commentCountAtRead: 1,
      status: "collected",
      readAt: at.toISOString(),
      lastError: null,
      comments: [{ commentId: "c-vid-x-1", text: "Beautiful music!", likeCount: 1, publishedAt: "2026-10-02T10:00:00Z", updatedAt: "2026-10-02T10:00:00Z", replyCount: 0, byChannelOwner: false }],
    },
  ]);
  for (const bad of [{ channelId: "UC_PR_X", videoIds: [] }, { channelId: "UC_PR_X", videoIds: ["vid-x-1"], limit: 101 }]) {
    assert.equal((await toolResult(await endpoint.handle(rpc(call("agent_get_video_comments", bad), bearer(token))))).isError, true, JSON.stringify(bad));
  }
});

test("BL-166: producer_upload_milestones takes real calendar dates, start before end, at most 92 days", async () => {
  const { endpoint, tokens } = setup();
  const token = (await tokens.issueToken({})).token;
  const ask = (startDate: string, endDate: string) => endpoint.handle(rpc(call("producer_upload_milestones", { startDate, endDate }), bearer(token))).then(toolResult);
  assert.equal((await ask("2026-02-01", "2026-02-30")).isError, true);
  assert.equal((await ask("2026-10-07", "2026-10-01")).isError, true);
  // 07-01 .. 09-30 is 92 days inclusive; one more day is refused.
  assert.equal((await ask("2026-07-01", "2026-09-30")).isError, false);
  assert.equal((await ask("2026-07-01", "2026-10-01")).isError, true);
});

test("query_market_intelligence: `channelId` is the Producer's channel, the watchlist channel travels as watchlistChannelId", async () => {
  const { endpoint, tokens } = setup();
  const token = (await tokens.issueToken({})).token;
  const result = await toolResult(
    await endpoint.handle(rpc(call("query_market_intelligence", { channelId: "UC_PR_X", watchlistChannelId: "UC_COMPETITOR" }), bearer(token)))
  );
  // Nothing is assigned to UC_PR_X: the refusal names the WATCHLIST id, which proves the tool received that one as its own
  // channelId -- and that the Producer's market reads are narrowed to the named channel's assignments, as a channel agent's are.
  assert.equal(result.isError, true);
  const payload = payloadOf(result.text) as { error: { code: string; details?: { recordId?: string } }; forChannelId: string };
  assert.equal(payload.forChannelId, "UC_PR_X");
  assert.equal(payload.error.code, "RESEARCH_CHANNEL_NOT_AVAILABLE");
  assert.equal(payload.error.details?.recordId, "UC_COMPETITOR");
});

test("AC-PR-07 / AC-PR-10: the Producer's own tools -- its channels with their folders, and its capabilities", async () => {
  const { endpoint, tokens, calls } = setup();
  const token = (await tokens.issueToken({})).token;
  const channels = await toolResult(await endpoint.handle(rpc(call("producer_list_channels"), bearer(token))));
  // The requirement changed -- BL-287 stage 2 (ADR 0079 §9, Producer API 1.42.0): every entry gains `bound` (true for a YouTube channel).
  assert.deepEqual(payloadOf(channels.text).channels, [
    { channelId: "UC_PR_X", title: "Channel UC_PR_X", workspace: "/Volumes/T9/X", bound: true },
    { channelId: "UC_PR_Y", title: "Channel UC_PR_Y", workspace: null, bound: true },
  ]);
  const capabilities = payloadOf((await toolResult(await endpoint.handle(rpc(call("producer_get_capabilities"), bearer(token))))).text);
  assert.equal(capabilities.role, "producer");
  assert.equal(capabilities.producerApiVersion, PRODUCER_API_VERSION);
  // BL-163 (FO-REQ-0014 §C6, ADR 0034 Amendment 1) changed the requirement: Producer API 1.1.0 adds its proposal tools, the only
  // DRAFT ones -- the previous "every permission is READ" (1.0.0) no longer holds, and exactly these two tools are DRAFT.
  // BL-166 (VIDEO_MILESTONES_PLAN.md §2 "Versions"): 1.2.0 adds two READ tools, agent_get_video_milestones and
  // producer_upload_milestones; the DRAFT list is unchanged.
  // BL-168 (VIDEO_BREAKDOWNS_PLAN.md §2 "Reads", AC-VB-16): 1.3.0 adds the READ channel tool agent_get_stored_breakdowns.
  // BL-169 (VIDEO_SEARCH_TERMS_PLAN.md §2, AC-ST-15): 1.4.0 adds the READ channel tool agent_get_stored_search_terms.
  // BL-170 (EXPERIMENT_ARMS_PLAN.md AC-EA-09): 1.5.0 adds the READ channel tool agent_get_experiment_results and the proposal kind
  // experiment.link_video, and -- owner's choice, msg 2485, ADR 0034 Amendment 5 -- the channel agent's DRAFT tool create_experiment_proposal
  // (an experiment that stays `proposed` until the owner approves it), so the DRAFT list has three tools now.
  // BL-171 (VIDEO_COMMENTS_PLAN.md AC-VC-12): 1.6.0 adds the READ channel tool agent_get_video_comments.
  // BL-182 stage 1 (PUBLISHING_PLAN.md §2 stage 1 item 4, FO-REQ-0023 §4 C4): 1.7.0 adds the READ channel tool
  // agent_get_publishing_calendar; no upload or schedule tool (ADR 0037).
  // BL-191 (SUGGESTED_SOURCES_PLAN.md AC-SS-08, FO-REQ-0026 §4.1): 1.9.0 adds the READ channel tool agent_get_stored_suggested_sources.
  // BL-214 (LIVE_ANALYTICS_PLAN.md stage 4): 1.11.0 adds the READ tool producer_live_analytics; the DRAFT list is unchanged.
  assert.ok(PRODUCER_TOOL_NAMES.includes("producer_live_analytics"));
  // BL-239 (owner msgs 3928/3930, ADR 0059 -- the requirement changed: the Producer now controls the upload queue): 1.14.0 adds the
  // four UPLOAD_QUEUE tools, so the permissions are READ, DRAFT and UPLOAD_QUEUE; the DRAFT list is unchanged.
  // BL-241 (owner msgs 4010/4011, ADR 0061 -- the requirement changed: the Producer submits clips for the owner's review): 1.15.0
  // adds the four clip review tools; submit and withdraw are DRAFT (a request the owner decides), so the DRAFT list gains them.
  // BL-246 (owner msgs 4076/4078/4079, ADR 0065 -- the requirement changed: the owner's decisions carry attachments): 1.19.0, the
  // clip review get / list answers gain `attachments`; no tool added.
  // BL-255 (owner msgs 4380/4383, ADR 0069 -- the requirement changed: the owner allowed the Producer to replace an uploaded video's
  // thumbnail): 1.20.0 adds producer_video_thumbnail_replace, the permission THUMBNAIL_WRITE and thumbnailTools.
  // BL-267 (owner TG 4569/4575/4620/4630-4636, ADR 0073 -- the requirement changed: the Producer reads the plan, proposes a week
  // template and moves slots itself): 1.25.0 adds the five plan tools, PLAN_MOVE, planTools / planMoveTools; the propose is DRAFT.
  // BL-269 (owner TG 4590/4592/4660, ADR 0074 -- the requirement changed: the Producer adds or overwrites an uploaded video's English
  // captions from its package): 1.26.0 adds producer_video_captions_add, CAPTIONS_WRITE and captionsTools.
  // BL-272 (owner TG 2547 via the Producer, ADR 0076 -- the requirement changed: the Producer submits master still images for the
  // owner's review): 1.28.0 adds the four image review tools and imageReviewTools; submit and withdraw are DRAFT, so the DRAFT list
  // gains them; producer_clip_review_submit takes an optional approvedImageId.
  // Owner TG 4782 (2026-11-23, ADR 0048 amendment -- the requirement changed: the Producer edits the connected channels' playlists):
  // 1.29.0 adds the five channel playlist tools, PLAYLIST_WRITE and playlistTools / playlistWriteTools.
  // Package playlists (owner TG 4858/4859, ADR 0051 amendment -- the requirement changed: release packages name playlists and the
  // Producer reads a video's playlists): 1.33.0 adds producer_video_playlists.
  // BL-279 (owner TG 4963/4964, ADR 0072 amendment 2 -- the requirement changed: the Producer fixes the category from the channel's saved
  // setting and reads/checks the publishing fields): 1.35.0 (1.34.0 is another branch's) adds producer_video_category_fix (METADATA_WRITE)
  // and producer_video_publishing_check.
  // BL-280 (FO-REQ-0062 B -- new requirement: every clip read says which file it is): 1.36.0 adds `source` to each clip.
  // BL-278 stage 2 (owner TG 4949/4953/4961, ADR 0077 decision 8, VIDIQ_INTEGRATION_PLAN.md AC-VQ-2.7 -- new requirement: the Producer
  // researches through vidIQ within the owner's credits budget): 1.37.0 adds producer_vidiq_tools / _call / _balance, the permission
  // VIDIQ_RESEARCH and vidiqTools.
  // BL-292 (owner TG 5433/5435, ADR 0019 amendment BL-292, COMPETITOR_THUMBNAILS_PLAN.md AC-CT-19 -- new requirement: the Producer exports
  // competitors' thumbnails for analysis): 1.44.0 adds producer_competitor_thumbnails_export, RESEARCH_EXPORT and researchExportTools.
  assert.equal(PRODUCER_API_VERSION, "1.48.0"); // 1.48.0 (BL-297, new requirement owner TG 5440/5442/5443/5444, ADR 0082, ADR 0034 Amendment 15): optional episodeId / episodeStage on image, clip and casting submits; 1.47.0 (BL-296, new requirement owner TG 5443/5444, ADR 0081, ADR 0034 Amendment 14): producer_voice_casting_*, voiceCastingTools; 1.46.0 (BL-295, new requirement owner TG 3080/3090, ADR 0080, ADR 0034 Amendment 13): producer_script_review_*, scriptReviewTools; 1.45.0 (BL-293, new requirement owner TG 5440-5442, ADR 0061 amendment 1): clips of 5-2700 s, clip timedComments; 1.44.0 (BL-292, new requirement): producer_competitor_thumbnails_export, RESEARCH_EXPORT, researchExportTools; 1.43.0 (BL-290, new requirement PRD-REQ-0220, ADR 0079 Amendment 1): producer_draft_channel_create / _rotate_key, DRAFT_CHANNEL_CREATE, draftChannelTools, createdBy / language on draft entries; 1.42.0 (BL-287 stage 2, new requirement, ADR 0079 §9): producer_list_channels bound and draft channels, CHANNEL_NOT_BOUND for tools not open for drafts; 1.41.0 (BL-281 stage 3, new requirement, ADR 0078 §6): producer_review_changes_check, producer_wait target review_changes, plan package reviewChanges; 1.40.0 (BL-282, new requirement PRD-REQ-0212): contentFormat on video rows, filter and byFormat on analytics reads; 1.39.0 (owner TG 2761, new requirement): videoSnapshots categoryId; 1.38.0 (owner TG 2756, new requirement): approval approved_by_template; 1.37.0 (new requirement BL-278 stage 2, ADR 0077): the three vidIQ tools, VIDIQ_RESEARCH; 1.36.0 (new requirement FO-REQ-0062 B, BL-280): clip `source`; 1.35.0 (new requirement owner TG 4963/4964, BL-279): producer_video_category_fix, producer_video_publishing_check; 1.33.0 (new requirement owner TG 4858/4859, package playlists, BL-276): producer_video_playlists; 1.32.0 (owner TG 4817, new requirement AC-TC-08): reviewTimedComments, reviewIssues and the wake file sections; 1.31.0 (BL-274, new requirement owner TG 4839/4842, ADR 0072 amendment 1): producer_video_metadata_update localizations: true; 1.30.0 (FO-REQ-0056 part 2, BL-273, new requirement): video tags in channel_video_list / agent_get_video_context; 1.29.0 (owner TG 4782, ADR 0048 amendment): the five channel playlist tools, PLAYLIST_WRITE; 1.28.0 (BL-272): producer_image_review_*; 1.27.0 (BL-271, new requirement owner TG 3617/3618, ADR 0075): producer_wait; 1.26.0 (BL-269): producer_video_captions_add; 1.24.0 (BL-265, new requirement PRD-REQ-0195 B, ADR 0072): producer_video_metadata_update, METADATA_WRITE / metadataTools, calendar warnings, the media-keyed review gate; 1.23.0 (BL-263, new requirement PRD-REQ-0194, ADR 0071): S codes in the calendar, the queue tools and wake file names; 1.22.0 = PRD-REQ-0195 C (queue add after an approved, cancelled-before-approval version); 1.21.0 (BL-257, new requirement ADR 0070): calendar problem codes owner_review_pending / _returned; 1.20.0 (BL-255): producer_video_thumbnail_replace; 1.19.0 (BL-246): clip review answers carry the owner's attachments; 1.18.0 (BL-244): producer_upload_queue_cancel also stops a row being sent before its last chunk; 1.17.0 (BL-243): the calendar read's deleted_on_youtube / missingOnChannel, channel_video_list videoIds; 1.16.0 (BL-242): the add dates only the approved manifest in the packaged stage; 1.14.0 (BL-239): the upload queue tools; 1.13.0 (BL-235): the calendar read's due / gapDates from the daily coverage, published_pending; 1.12.0 (BL-221): a live sample without a count is 0 viewers; 1.10.0 (BL-209): the calendar read's uploads gain automatic / progressPercent / finishedAt; 1.8.0 (BL-182 stage 2): the calendar read lists packages and uploads
  assert.ok(PRODUCER_TOOL_NAMES.includes("agent_get_stored_suggested_sources"));
  assert.ok(PRODUCER_TOOL_NAMES.includes("agent_get_publishing_calendar"));
  assert.ok(PRODUCER_TOOL_NAMES.includes("agent_get_video_comments"));
  assert.ok(PRODUCER_TOOL_NAMES.includes("agent_get_experiment_results"));
  assert.ok(PRODUCER_TOOL_NAMES.includes("agent_get_stored_breakdowns"));
  assert.ok(PRODUCER_TOOL_NAMES.includes("agent_get_stored_search_terms"));
  // BL-265 (ADR 0072 §8, owner TG 4578/4581): METADATA_WRITE for producer_video_metadata_update (1.24.0).
  // BL-290 (PRD-REQ-0220, ADR 0079 Amendment 1, AC-PD-35 -- new requirement: the Producer creates draft channels and rotates their keys):
  // the permission DRAFT_CHANNEL_CREATE and draftChannelTools with exactly the two tools; neither is a DRAFT proposal tool.
  assert.deepEqual(capabilities.permissions, ["READ", "DRAFT", "UPLOAD_QUEUE", "THUMBNAIL_WRITE", "METADATA_WRITE", "PLAN_MOVE", "CAPTIONS_WRITE", "PLAYLIST_WRITE", "VIDIQ_RESEARCH", "DRAFT_CHANNEL_CREATE", "RESEARCH_EXPORT"]);
  assert.deepEqual(capabilities.researchExportTools, ["producer_competitor_thumbnails_export"]);
  assert.deepEqual([...PRODUCER_RESEARCH_EXPORT_TOOLS], ["producer_competitor_thumbnails_export"]);
  assert.deepEqual(capabilities.draftChannelTools, ["producer_draft_channel_create", "producer_draft_channel_rotate_key"]);
  // BL-278 stage 2 (AC-VQ-2.7): the three vidIQ tools, pinned by name.
  assert.deepEqual(capabilities.vidiqTools, ["producer_vidiq_tools", "producer_vidiq_call", "producer_vidiq_balance"]);
  assert.deepEqual([...PRODUCER_VIDIQ_TOOLS], ["producer_vidiq_tools", "producer_vidiq_call", "producer_vidiq_balance"]);
  assert.deepEqual(capabilities.playlistTools, ["playlist_list", "playlist_create", "playlist_update", "playlist_add_videos", "playlist_remove_videos"]);
  assert.deepEqual(capabilities.playlistWriteTools, ["playlist_create", "playlist_update", "playlist_add_videos", "playlist_remove_videos"]);
  assert.deepEqual(capabilities.captionsTools, ["producer_video_captions_add"]);
  assert.deepEqual(capabilities.planTools, ["producer_week_template_get", "producer_week_template_propose", "producer_publishing_plan_get", "producer_publishing_plan_list", "producer_publishing_plan_move_slot"]);
  assert.deepEqual(capabilities.planMoveTools, ["producer_publishing_plan_move_slot"]);
  assert.deepEqual(capabilities.thumbnailTools, ["producer_video_thumbnail_replace"]);
  assert.deepEqual(capabilities.metadataTools, ["producer_video_metadata_update", "producer_video_category_fix"]);
  assert.deepEqual([...PRODUCER_THUMBNAIL_TOOLS], ["producer_video_thumbnail_replace"]);
  assert.deepEqual(capabilities.uploadQueueTools, ["producer_upload_queue_list", "producer_upload_queue_add", "producer_upload_queue_move", "producer_upload_queue_cancel"]);
  assert.deepEqual([...PRODUCER_UPLOAD_QUEUE_TOOLS], ["producer_upload_queue_list", "producer_upload_queue_add", "producer_upload_queue_move", "producer_upload_queue_cancel"]);
  assert.deepEqual(capabilities.clipReviewTools, ["producer_clip_review_submit", "producer_clip_review_list", "producer_clip_review_get", "producer_clip_review_withdraw"]);
  assert.deepEqual([...PRODUCER_CLIP_REVIEW_TOOLS], ["producer_clip_review_submit", "producer_clip_review_list", "producer_clip_review_get", "producer_clip_review_withdraw"]);
  assert.deepEqual(capabilities.imageReviewTools, ["producer_image_review_submit", "producer_image_review_list", "producer_image_review_get", "producer_image_review_withdraw"]);
  assert.deepEqual([...PRODUCER_IMAGE_REVIEW_TOOLS], ["producer_image_review_submit", "producer_image_review_list", "producer_image_review_get", "producer_image_review_withdraw"]);
  // BL-295 (ADR 0080, ADR 0034 Amendment 13 -- new requirement owner TG 3080/3090: script-by-shot review): the four script review tools;
  // submit and withdraw are DRAFT.
  assert.deepEqual(capabilities.scriptReviewTools, ["producer_script_review_submit", "producer_script_review_list", "producer_script_review_get", "producer_script_review_withdraw"]);
  assert.deepEqual([...PRODUCER_SCRIPT_REVIEW_TOOLS], ["producer_script_review_submit", "producer_script_review_list", "producer_script_review_get", "producer_script_review_withdraw"]);
  // BL-296 (ADR 0081, ADR 0034 Amendment 14 -- new requirement owner TG 5443/5444: voice casting, VOICE_CASTING_REVIEW_PLAN.md AC-VC-12):
  // the four voice casting tools; submit and withdraw are DRAFT.
  assert.deepEqual(capabilities.voiceCastingTools, ["producer_voice_casting_submit", "producer_voice_casting_list", "producer_voice_casting_get", "producer_voice_casting_withdraw"]);
  assert.deepEqual([...PRODUCER_VOICE_CASTING_TOOLS], ["producer_voice_casting_submit", "producer_voice_casting_list", "producer_voice_casting_get", "producer_voice_casting_withdraw"]);
  assert.deepEqual(capabilities.draftTools, ["producer_propose", "producer_mark_proposals_done", "create_experiment_proposal", "producer_clip_review_submit", "producer_clip_review_withdraw", "producer_week_template_propose", "producer_image_review_submit", "producer_image_review_withdraw", "producer_script_review_submit", "producer_script_review_withdraw", "producer_voice_casting_submit", "producer_voice_casting_withdraw"]);
  assert.deepEqual([...PRODUCER_DRAFT_TOOLS], ["producer_propose", "producer_mark_proposals_done", "create_experiment_proposal", "producer_clip_review_submit", "producer_clip_review_withdraw", "producer_week_template_propose", "producer_image_review_submit", "producer_image_review_withdraw", "producer_script_review_submit", "producer_script_review_withdraw", "producer_voice_casting_submit", "producer_voice_casting_withdraw"]);
  assert.deepEqual([...(capabilities.tools as string[])].sort(), [...PRODUCER_TOOL_NAMES].sort());
  assert.deepEqual(calls.map((entry) => [entry.tool, entry.channelId]), [
    ["producer_list_channels", null],
    ["producer_get_capabilities", null],
  ]);
});

test("a token revoked mid-session is refused on its next call, before any channel is read", async () => {
  const { endpoint, tokens, calls } = setup();
  const token = (await tokens.issueToken({})).token;
  await tokens.revokeToken();
  const refused = await endpoint.handle(rpc(call("channel_video_list", { channelId: "UC_PR_X" }), bearer(token)));
  assert.equal(refused.status, 401);
  assert.deepEqual(calls, []);
  // Inside a running server: the per-call re-verification refuses and logs it.
  let revoked = false;
  const logged: string[] = [];
  const server = createMcpServer(undefined, {
    connectionEnabled: true,
    producerSession: {
      tokenId: "p1",
      async reverify() {
        if (revoked) throw new DomainError({ code: "AGENT_TOKEN_INVALID", message: "revoked" });
      },
      resolveChannelUser: async (channelId) => CONNECTED[channelId] ?? null,
      recordCall: async (entry) => {
        logged.push(`${entry.tool}:${entry.outcome}:${entry.errorCode}`);
      },
      listChannels: async () => [],
      portfolioOverview: async () => ({}),
      uploadMilestones: async () => ({}),
      liveAnalytics: async () => ({}),
      proposals: { submit: async () => ({}), list: async () => ({}), markDone: async () => ({}) },
      uploadQueue: { list: async () => ({}), add: async () => ({}), move: async () => ({}), cancel: async () => ({}) },
      clipReviews: { submit: async () => ({}), withdraw: async () => ({}), list: async () => ({}), get: async () => ({}) },
      imageReviews: { submit: async () => ({}), withdraw: async () => ({}), list: async () => ({}), get: async () => ({}) },
      scriptReviews: { submit: async () => ({}), withdraw: async () => ({}), list: async () => ({}), get: async () => ({}) },
      voiceCastings: { submit: async () => ({}), withdraw: async () => ({}), list: async () => ({}), get: async () => ({}) },
      thumbnails: { replace: async () => ({}) },
      packageMetadata: { update: async () => ({}) },
      captions: { add: async () => ({}) },
      plans: { templateGet: async () => ({}), templatePropose: async () => ({}), get: async () => ({}), list: async () => ({}), move: async () => ({}) },
      wait: { waitFor: async () => ({}) },
      videoPlaylists: { get: async () => ({}) },
      videoCategory: { fix: async () => ({}) },
      publishingCheck: { check: async () => ({}) },
      vidiq: { tools: async () => ({}), call: async () => ({}), balance: async () => ({}) },
    },
  });
  const tools = (server as unknown as { _registeredTools: Record<string, { handler: (args: unknown) => Promise<{ isError?: boolean }> }> })._registeredTools;
  revoked = true;
  assert.equal((await tools.channel_video_list.handler({ channelId: "UC_PR_X" })).isError, true);
  assert.deepEqual(logged, ["channel_video_list:error:AGENT_TOKEN_INVALID"]);
});

// Review round 1: calls the MCP layer refuses before any tool runs were missing from the log (FO-REQ-0012 §2.4: every call).
test("AC-PR-09: an unknown tool, a refused input and a caller credentialRef are logged too; a good call is logged once", async () => {
  const { endpoint, tokens, calls, refused } = setup();
  const token = (await tokens.issueToken({})).token;
  assert.equal((await toolResult(await endpoint.handle(rpc(call("apply", { channelId: "UC_PR_X" }), bearer(token))))).isError, true);
  assert.equal(
    (await toolResult(await endpoint.handle(rpc(call("producer_portfolio_overview", { startDate: "2025-01-01", endDate: "2026-10-01" }), bearer(token))))).isError,
    true
  );
  assert.equal(
    (await toolResult(await endpoint.handle(rpc(call("channel_video_list", { channelId: "UC_PR_X", credentialRef: { userId: "user-pr-y" } }), bearer(token))))).isError,
    true
  );
  assert.deepEqual(refused, [
    { tool: "apply", channelId: "UC_PR_X", errorCode: "TOOL_NOT_FOUND" },
    { tool: "producer_portfolio_overview", channelId: null, errorCode: "INVALID_PARAMS" },
    { tool: "channel_video_list", channelId: "UC_PR_X", errorCode: "INVALID_PARAMS" },
  ]);
  assert.equal(calls.length, 0);
  // A batch: the good call is logged by the tool, only the refused one by the endpoint.
  const batch = [call("producer_list_channels"), { ...call("channel_video_list", {}), id: 3 }];
  const response = await endpoint.handle(rpc(batch, bearer(token)));
  assert.equal(response.status, 200);
  assert.deepEqual(calls.map((entry) => entry.tool), ["producer_list_channels"]);
  assert.deepEqual(refused.at(-1), { tool: "channel_video_list", channelId: null, errorCode: "INVALID_PARAMS" });
  assert.equal(refused.length, 4);
});

test("AC-PR-08 input: the portfolio range must be real calendar dates, start before end, at most 366 days", async () => {
  const { endpoint, tokens } = setup();
  const token = (await tokens.issueToken({})).token;
  const overview = (startDate: string, endDate: string) =>
    endpoint.handle(rpc(call("producer_portfolio_overview", { startDate, endDate }), bearer(token))).then(toolResult);
  assert.equal((await overview("2026-02-01", "2026-02-31")).isError, true);
  assert.equal((await overview("2026-13-01", "2026-12-31")).isError, true);
  assert.equal((await overview("2026-10-07", "2026-10-01")).isError, true);
  assert.equal((await overview("2026-01-01", "2027-01-01")).isError, false); // 365 days apart = 366 days inclusive
});

test("AC-PR-05: a market record assigned only to channel Y is not readable through channel X", async () => {
  await seedTwoChannels();
  await insertResearchChannel({ id: "UC_PR_COMP", reason: "competitor of Y", createdVia: "operator" });
  await addChannelRecordAssignment("UC_PR_Y", "research_channel", "UC_PR_COMP");
  const { endpoint, tokens } = setup();
  const token = (await tokens.issueToken({})).token;
  const read = (channelId: string) =>
    endpoint.handle(rpc(call("query_market_intelligence", { channelId, watchlistChannelId: "UC_PR_COMP" }), bearer(token))).then(toolResult);
  const viaX = await read("UC_PR_X");
  assert.equal(viaX.isError, true);
  assert.equal((payloadOf(viaX.text).error as { code: string }).code, "RESEARCH_CHANNEL_NOT_AVAILABLE");
  const viaY = await read("UC_PR_Y");
  assert.equal(viaY.isError, false, viaY.text);
  assert.equal(payloadOf(viaY.text).forChannelId, "UC_PR_Y");
});

test("AC-PR-02: a producer token is refused by the channel agents' verifier", async () => {
  const channelTokens = createAgentTokenServices({
    store: { async replace() {}, async revokeForChannel() { return 0; }, async findActiveByHash() { return null; }, async findByHash() { return null; }, async listActive() { return []; } },
    getChannelConnectedUserId: async () => "user-pr-x",
    getLiveChannelIdForUser: async () => "UC_PR_X",
  });
  await assert.rejects(channelTokens.verifyToken(`ytom_pr_${"s".repeat(43)}`), (error: unknown) => (error as { code?: string }).code === "AGENT_TOKEN_INVALID");
});

// Review round 2: a refused call is logged under ITS channel (matched by tool and channel), and a request the transport rejects as a
// whole is logged as REQUEST_REJECTED, not as an input error.
test("AC-PR-09: in a batch, a refused call keeps its own channel; a request rejected by the transport is REQUEST_REJECTED", async () => {
  await seedTwoChannels();
  const { endpoint, tokens, calls, refused } = setup();
  const token = (await tokens.issueToken({})).token;
  const batch = [
    call("channel_video_list", { channelId: "UC_PR_X", limit: -5 }),
    { ...call("channel_video_list", { channelId: "UC_PR_Y" }), id: 3 },
  ];
  assert.equal((await endpoint.handle(rpc(batch, bearer(token)))).status, 200);
  assert.deepEqual(calls.map((entry) => [entry.tool, entry.channelId, entry.outcome]), [["channel_video_list", "UC_PR_Y", "ok"]]);
  assert.deepEqual(refused, [{ tool: "channel_video_list", channelId: "UC_PR_X", errorCode: "INVALID_PARAMS" }]);

  const noAccept = new Request("http://127.0.0.1:3000/api/mcp/producer", {
    method: "POST",
    headers: { host: "127.0.0.1:3000", "content-type": "application/json", ...bearer(token) },
    body: JSON.stringify(call("producer_list_channels")),
  });
  assert.equal((await endpoint.handle(noAccept)).status, 406);
  assert.deepEqual(refused.at(-1), { tool: "producer_list_channels", channelId: null, errorCode: "REQUEST_REJECTED" });
});

test("AC-PR-09 (review round 3): a tools/call sent as a notification inside a batch is REQUEST_REJECTED, not an input error", async () => {
  await seedTwoChannels();
  const { endpoint, tokens, calls, refused } = setup();
  const token = (await tokens.issueToken({})).token;
  const notification = { jsonrpc: "2.0", method: "tools/call", params: { name: "channel_video_list", arguments: { channelId: "UC_PR_X" } } };
  assert.equal((await endpoint.handle(rpc([call("producer_list_channels"), notification], bearer(token)))).status, 200);
  assert.deepEqual(calls.map((entry) => entry.tool), ["producer_list_channels"]);
  assert.deepEqual(refused, [{ tool: "channel_video_list", channelId: "UC_PR_X", errorCode: "REQUEST_REJECTED" }]);
});

test("AC-PR-09 (review round 4): a notification before the same call in a batch never takes the call's log entry", async () => {
  const { endpoint, tokens, calls, refused } = setup();
  const token = (await tokens.issueToken({})).token;
  const notification = { jsonrpc: "2.0", method: "tools/call", params: { name: "producer_list_channels", arguments: {} } };
  assert.equal((await endpoint.handle(rpc([notification, call("producer_list_channels")], bearer(token)))).status, 200);
  assert.deepEqual(calls.map((entry) => [entry.tool, entry.outcome]), [["producer_list_channels", "ok"]]);
  assert.deepEqual(refused, [{ tool: "producer_list_channels", channelId: null, errorCode: "REQUEST_REJECTED" }]);
});

// Review rounds 5/6: refused whole before the transport. Each case has its own test and a timeout: if the cancellation guard ever
// regresses, the transport never answers, and the test must fail rather than hang the suite.
test("review round 5: a batch that repeats a request id is refused whole and every call in it is logged", { timeout: 10_000 }, async () => {
  const { endpoint, tokens, calls, refused, state } = setup();
  const token = (await tokens.issueToken({})).token;
  const repeated = [{ ...call("producer_list_channels"), id: 5 }, { ...call("producer_get_capabilities"), id: 5 }];
  const response = await endpoint.handle(rpc(repeated, bearer(token)));
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, -32600);
  assert.equal(calls.length, 0);
  assert.equal(state.createdServers, 0);
  assert.deepEqual(refused, [
    { tool: "producer_list_channels", channelId: null, errorCode: "REQUEST_REJECTED" },
    { tool: "producer_get_capabilities", channelId: null, errorCode: "REQUEST_REJECTED" },
  ]);
});

test("review round 5: a batch that cancels a request is refused whole instead of hanging (RISK-118)", { timeout: 10_000 }, async () => {
  const { endpoint, tokens, calls, refused, state } = setup();
  const token = (await tokens.issueToken({})).token;
  const cancelling = [{ ...call("channel_video_list", { channelId: "UC_PR_X" }), id: 6 }, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 6 } }];
  assert.equal((await endpoint.handle(rpc(cancelling, bearer(token)))).status, 400);
  assert.equal(calls.length, 0);
  assert.equal(state.createdServers, 0);
  assert.deepEqual(refused, [{ tool: "channel_video_list", channelId: "UC_PR_X", errorCode: "REQUEST_REJECTED" }]);
});

test("BL-163 AC-PR-01/03: the proposal tools reach only the session's proposal store; each call is logged under the channel it names", async () => {
  const { endpoint, tokens, calls, refused, proposalCalls } = setup();
  const token = (await tokens.issueToken({})).token;
  const args = { channelId: "UC_PR_X", kind: "watchlist.pause", text: "No upload since 2023-11-29", payload: { researchChannelId: "UCaaaaaaaaaaaaaaaaaaaaaa" } };
  const proposed = await toolResult(await endpoint.handle(rpc(call("producer_propose", args), bearer(token))));
  assert.equal(proposed.isError, false, proposed.text);
  assert.deepEqual(payloadOf(proposed.text), { proposal: { proposalId: "p1", status: "pending" }, forChannelId: "UC_PR_X" });
  const duplicate = await toolResult(await endpoint.handle(rpc(call("producer_propose", { ...args, kind: "watchlist.delete" }), bearer(token))));
  assert.equal(duplicate.isError, true);
  assert.equal((payloadOf(duplicate.text).error as { code: string }).code, "AGENT_PROPOSAL_DUPLICATE");
  // An unknown kind never reaches the store.
  const unknownKind = await toolResult(await endpoint.handle(rpc(call("producer_propose", { ...args, kind: "watchlist.approve" }), bearer(token))));
  assert.equal(unknownKind.isError, true);
  const listed = await toolResult(await endpoint.handle(rpc(call("producer_list_proposals", { status: "rejected", channelId: "UC_PR_X" }), bearer(token))));
  assert.deepEqual(payloadOf(listed.text), { proposals: [], forChannelId: "UC_PR_X" }, "a list filtered to a channel names it");
  await endpoint.handle(rpc(call("producer_mark_proposals_done", { proposalIds: ["p1"] }), bearer(token)));
  assert.deepEqual(proposalCalls, [
    ["submit", args],
    ["submit", { ...args, kind: "watchlist.delete" }],
    ["list", { status: "rejected", channelId: "UC_PR_X" }],
    ["markDone", { proposalIds: ["p1"] }],
  ]);
  assert.deepEqual(calls.map((entry) => [entry.tool, entry.channelId, entry.outcome, entry.errorCode]), [
    ["producer_propose", "UC_PR_X", "ok", null],
    ["producer_propose", "UC_PR_X", "error", "AGENT_PROPOSAL_DUPLICATE"],
    ["producer_list_proposals", "UC_PR_X", "ok", null],
    ["producer_mark_proposals_done", null, "ok", null],
  ]);
  assert.deepEqual(refused, [{ tool: "producer_propose", channelId: "UC_PR_X", errorCode: "INVALID_PARAMS" }], "only the refused input is logged as refused");
});

test("BL-163 AC-PR-05: no approve, reject or apply tool exists on any endpoint", () => {
  const producer = createMcpServer(undefined, {
    connectionEnabled: true,
    producerSession: {
      tokenId: "p",
      reverify: async () => {},
      resolveChannelUser: async () => null,
      recordCall: async () => {},
      listChannels: async () => [],
      portfolioOverview: async () => ({}),
      uploadMilestones: async () => ({}),
      liveAnalytics: async () => ({}),
      proposals: { submit: async () => ({}), list: async () => ({}), markDone: async () => ({}) },
      uploadQueue: { list: async () => ({}), add: async () => ({}), move: async () => ({}), cancel: async () => ({}) },
      clipReviews: { submit: async () => ({}), withdraw: async () => ({}), list: async () => ({}), get: async () => ({}) },
      imageReviews: { submit: async () => ({}), withdraw: async () => ({}), list: async () => ({}), get: async () => ({}) },
      scriptReviews: { submit: async () => ({}), withdraw: async () => ({}), list: async () => ({}), get: async () => ({}) },
      voiceCastings: { submit: async () => ({}), withdraw: async () => ({}), list: async () => ({}), get: async () => ({}) },
      thumbnails: { replace: async () => ({}) },
      packageMetadata: { update: async () => ({}) },
      captions: { add: async () => ({}) },
      plans: { templateGet: async () => ({}), templatePropose: async () => ({}), get: async () => ({}), list: async () => ({}), move: async () => ({}) },
      wait: { waitFor: async () => ({}) },
      videoPlaylists: { get: async () => ({}) },
      videoCategory: { fix: async () => ({}) },
      publishingCheck: { check: async () => ({}) },
      vidiq: { tools: async () => ({}), call: async () => ({}), balance: async () => ({}) },
    },
  });
  const agent = createMcpServer(undefined, { connectionEnabled: true, agentSession: { tokenId: "t", channelId: "UC_PR_X", async reverify() {} } });
  for (const server of [producer, agent]) {
    const names = Object.keys((server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
    assert.deepEqual(names.filter((name) => /proposal/.test(name) && /approve|reject|apply|decide/.test(name)), []);
  }
  const agentNames = Object.keys((agent as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
  assert.equal(agentNames.includes("producer_propose"), false, "a channel agent does not get the Producer's proposal tools");
});

test("BL-214: producer_live_analytics takes real calendar dates, start before end, at most 92 days, and passes them on", async () => {
  const { endpoint, tokens } = setup();
  const token = (await tokens.issueToken({})).token;
  const ask = (startDate: string, endDate: string) => endpoint.handle(rpc(call("producer_live_analytics", { startDate, endDate }), bearer(token))).then(toolResult);
  assert.equal((await ask("2026-02-01", "2026-02-30")).isError, true);
  assert.equal((await ask("2026-10-07", "2026-10-01")).isError, true);
  assert.equal((await ask("2026-07-01", "2026-10-01")).isError, true);
  const ok = await ask("2026-07-01", "2026-09-30");
  assert.equal(ok.isError, false);
  assert.deepEqual(payloadOf(ok.text), { startDate: "2026-07-01", endDate: "2026-09-30", source: "local", channels: [] });
});

// BL-239 (docs/roadmap/plans/UPLOAD_QUEUE_CONTROL_PLAN.md AC-UQ-11; owner msgs 3928/3930; ADR 0059): the Producer's upload queue
// tools reach only the session's `uploadQueue`, take strict inputs, are logged under the channel they name and answer with it.
test("BL-239 AC-UQ-11: the upload queue tools reach only the session's queue; inputs are strict; each call is logged", async () => {
  const { endpoint, tokens, calls, refused, queueCalls } = setup();
  const token = (await tokens.issueToken({})).token;
  const listed = await toolResult(await endpoint.handle(rpc(call("producer_upload_queue_list"), bearer(token))));
  assert.equal(listed.isError, false, listed.text);
  assert.deepEqual(payloadOf(listed.text), { autoUploadSwitchOn: true, inProgress: [], queue: [], queuedCount: 0, queuedBytes: 0 });
  const added = await toolResult(await endpoint.handle(rpc(call("producer_upload_queue_add", { channelId: "UC_PR_X", video: "V61" }), bearer(token))));
  assert.equal(added.isError, false, added.text);
  assert.equal(payloadOf(added.text).forChannelId, "UC_PR_X");
  const off = await toolResult(await endpoint.handle(rpc(call("producer_upload_queue_add", { channelId: "UC_PR_Y", video: "V99" }), bearer(token))));
  assert.equal(off.isError, true);
  assert.equal((payloadOf(off.text).error as { code: string }).code, "upload_auto_switch_off");
  await endpoint.handle(rpc(call("producer_upload_queue_move", { channelId: "UC_PR_Y", uploadId: "up2", position: 1 }), bearer(token)));
  await endpoint.handle(rpc(call("producer_upload_queue_cancel", { channelId: "UC_PR_X", uploadId: "up1" }), bearer(token)));
  // Refused at input, never reaching the queue: a date (the Producer never gives one), position 0, a missing channel.
  for (const [name, args] of [
    ["producer_upload_queue_add", { channelId: "UC_PR_X", video: "V61", publishAt: "2026-11-05T10:00:00Z" }],
    ["producer_upload_queue_add", { channelId: "UC_PR_X", video: "V61", manifestSha256: "not-a-hash" }],
    ["producer_upload_queue_move", { channelId: "UC_PR_X", uploadId: "up1", position: 0 }],
    ["producer_upload_queue_move", { channelId: "UC_PR_X", uploadId: "up1", position: 1.5 }],
    ["producer_upload_queue_cancel", { uploadId: "up1" }],
  ] as const) {
    const result = await toolResult(await endpoint.handle(rpc(call(name, args), bearer(token))));
    assert.equal(result.isError, true, `${name} ${JSON.stringify(args)}`);
  }
  assert.deepEqual(queueCalls, [
    ["list", {}],
    ["add", { channelId: "UC_PR_X", video: "V61" }],
    ["add", { channelId: "UC_PR_Y", video: "V99" }],
    ["move", { channelId: "UC_PR_Y", uploadId: "up2", position: 1 }],
    ["cancel", { channelId: "UC_PR_X", uploadId: "up1" }],
  ]);
  assert.deepEqual(calls.slice(0, 5).map((entry) => [entry.tool, entry.channelId, entry.outcome, entry.errorCode]), [
    ["producer_upload_queue_list", null, "ok", null],
    ["producer_upload_queue_add", "UC_PR_X", "ok", null],
    ["producer_upload_queue_add", "UC_PR_Y", "error", "upload_auto_switch_off"],
    ["producer_upload_queue_move", "UC_PR_Y", "ok", null],
    ["producer_upload_queue_cancel", "UC_PR_X", "ok", null],
  ]);
  assert.equal(refused.length, 5, "each refused input is logged as refused");
});

// BL-244 AC-STOP-13 (UPLOAD_QUEUE_CONTROL_PLAN.md BL-244, ADR 0064): one cancel tool, which now also stops a row being sent before
// its last chunk -- its description says so, and that a row whose last chunk went is refused.
test("BL-244 AC-STOP-13: producer_upload_queue_cancel is the one cancel tool and its description names the stop", () => {
  const producer = createMcpServer(undefined, { connectionEnabled: true, producerSession: { tokenId: "p1", async reverify() {} } as unknown as ProducerSession });
  const tools = (producer as unknown as { _registeredTools: Record<string, { description?: string }> })._registeredTools;
  assert.deepEqual(Object.keys(tools).filter((name) => /upload.*(stop|cancel)/.test(name)), ["producer_upload_queue_cancel"]);
  const description = tools.producer_upload_queue_cancel.description ?? "";
  assert.match(description, /being sent/);
  assert.match(description, /last chunk/);
  assert.match(description, /upload_not_cancellable/);
});

test("BL-239 AC-UQ-11: a channel worker session never lists an upload queue tool; they are producer-only", () => {
  const agent = createMcpServer(undefined, { connectionEnabled: true, agentSession: { tokenId: "t", channelId: "UC_PR_X", async reverify() {} } });
  const names = Object.keys((agent as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
  assert.deepEqual(names.filter((name) => /upload_queue/.test(name)), []);
  for (const tool of PRODUCER_UPLOAD_QUEUE_TOOLS) assert.equal(MCP_TOOL_CLASSIFICATION[tool], "producer-only", tool);
});

// BL-246 (CLIP_REVIEWS_PLAN.md item 17): one attachment exactly as the Producer reads it -- a workspace-relative path, never absolute.
const PRODUCER_ATTACHMENT = {
  path: "99 Data Exchange/From YTM/clip-reviews/clip_9/cd_1/shot.png",
  name: "shot.png",
  mime: "image/png",
  size: 1024,
  sha256: "c".repeat(64),
};

// BL-241 (docs/roadmap/plans/CLIP_REVIEWS_PLAN.md AC-CR-14; owner msgs 4010/4011; ADR 0061): the clip review tools reach only the
// session's `clipReviews`, take strict inputs (no status or decision field), are logged under the channel they name and answer with it.
test("BL-241 AC-CR-14: the clip review tools reach only the session's clipReviews; inputs are strict; each call is logged", async () => {
  const { endpoint, tokens, calls, refused, clipCalls } = setup();
  const token = (await tokens.issueToken({})).token;
  const submitArgs = { channelId: "UC_PR_X", sceneId: "bar-night", clipPath: "03 Images/Scenes/bar-night/preview_30s.mp4", note: "slower rain", startSec: 5, endSec: 25 };
  const submitted = await toolResult(await endpoint.handle(rpc(call("producer_clip_review_submit", submitArgs), bearer(token))));
  assert.equal(submitted.isError, false, submitted.text);
  assert.deepEqual(payloadOf(submitted.text), { clip: { clipId: "clip_1", channelId: "UC_PR_X", status: "pending" }, forChannelId: "UC_PR_X" });
  const outside = await toolResult(await endpoint.handle(rpc(call("producer_clip_review_submit", { ...submitArgs, clipPath: "../outside.mp4" }), bearer(token))));
  assert.equal((payloadOf(outside.text).error as { code: string }).code, "clip_review_file_unavailable");
  const got = await toolResult(await endpoint.handle(rpc(call("producer_clip_review_get", { channelId: "UC_PR_Y", clipId: "clip_9" }), bearer(token))));
  assert.deepEqual(payloadOf(got.text), { clip: { clipId: "clip_9", status: "returned", comment: "darker", attachments: [PRODUCER_ATTACHMENT] }, forChannelId: "UC_PR_Y" });
  await endpoint.handle(rpc(call("producer_clip_review_list", { channelId: "UC_PR_X", status: "pending" }), bearer(token)));
  await endpoint.handle(rpc(call("producer_clip_review_withdraw", { channelId: "UC_PR_X", clipId: "clip_1" }), bearer(token)));
  // Refused at input, never reaching the module: a status or decision on submit, a missing channel, a bad clip id.
  for (const [name, args] of [
    ["producer_clip_review_submit", { ...submitArgs, status: "approved" }],
    ["producer_clip_review_submit", { ...submitArgs, comment: "ok" }],
    ["producer_clip_review_submit", { sceneId: "s", clipPath: "a.mp4", note: "n" }],
    ["producer_clip_review_get", { channelId: "UC_PR_X", clipId: "../x" }],
    ["producer_clip_review_withdraw", { clipId: "clip_1" }],
  ] as const) {
    const result = await toolResult(await endpoint.handle(rpc(call(name, args), bearer(token))));
    assert.equal(result.isError, true, `${name} ${JSON.stringify(args)}`);
  }
  assert.deepEqual(clipCalls, [
    ["submit", submitArgs],
    ["submit", { ...submitArgs, clipPath: "../outside.mp4" }],
    ["get", { channelId: "UC_PR_Y", clipId: "clip_9" }],
    ["list", { channelId: "UC_PR_X", status: "pending" }],
    ["withdraw", { channelId: "UC_PR_X", clipId: "clip_1" }],
  ]);
  assert.deepEqual(calls.slice(0, 5).map((entry) => [entry.tool, entry.channelId, entry.outcome, entry.errorCode]), [
    ["producer_clip_review_submit", "UC_PR_X", "ok", null],
    ["producer_clip_review_submit", "UC_PR_X", "error", "clip_review_file_unavailable"],
    ["producer_clip_review_get", "UC_PR_Y", "ok", null],
    ["producer_clip_review_list", "UC_PR_X", "ok", null],
    ["producer_clip_review_withdraw", "UC_PR_X", "ok", null],
  ]);
  assert.equal(refused.length, 5, "each refused input is logged as refused");
});

// BL-293 (CLIP_REVIEWS_PLAN.md AC-LC-10): the submit tool states the new length (5-2700 s) and the read tools name timedComments.
test("BL-293 AC-LC-10: producer_clip_review_submit says 5-2700 s; _get and _list describe timedComments", () => {
  const producer = createMcpServer(undefined, { connectionEnabled: true, producerSession: { tokenId: "p1", async reverify() {} } as unknown as ProducerSession });
  const tools = (producer as unknown as { _registeredTools: Record<string, { description?: string }> })._registeredTools;
  assert.match(tools.producer_clip_review_submit.description ?? "", /5-2700 s/);
  assert.doesNotMatch(tools.producer_clip_review_submit.description ?? "", /5-300 s/);
  for (const name of ["producer_clip_review_get", "producer_clip_review_list"]) assert.match(tools[name].description ?? "", /timedComments \(1\.45\.0/, name);
});

test("BL-241 AC-CR-14: a channel worker session never lists a clip review tool; they are producer-only", () => {
  const agent = createMcpServer(undefined, { connectionEnabled: true, agentSession: { tokenId: "t", channelId: "UC_PR_X", async reverify() {} } });
  const names = Object.keys((agent as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
  assert.deepEqual(names.filter((name) => /clip_review/.test(name)), []);
  for (const tool of PRODUCER_CLIP_REVIEW_TOOLS) assert.equal(MCP_TOOL_CLASSIFICATION[tool], "producer-only", tool);
});

// BL-255 (ADR 0069 AC-TH-12; owner msgs 4380/4383): the thumbnail tool reaches only the session's `thumbnails`, takes a strict input
// (channelId, an 11-character video id, a path, optional dryRun) and is logged under the channel it names.
test("BL-255 AC-TH-12: producer_video_thumbnail_replace reaches only the session's thumbnails; strict input; logged", async () => {
  const { endpoint, tokens, calls, thumbnailCalls } = setup();
  const token = (await tokens.issueToken({})).token;
  const args = { channelId: "UC_PR_X", videoId: "ZeRdh3bZlkg", path: "04 Videos/11 November/1115 V91/Thumbnail_V91_logo.jpg", dryRun: true };
  const result = await toolResult(await endpoint.handle(rpc(call("producer_video_thumbnail_replace", args), bearer(token))));
  assert.equal(result.isError, false, result.text);
  assert.equal(payloadOf(result.text).forChannelId, "UC_PR_X");
  for (const bad of [
    { channelId: "UC_PR_X", videoId: "short", path: "04 Videos/a.jpg" },
    { channelId: "UC_PR_X", videoId: "ZeRdh3bZlkg" },
    { videoId: "ZeRdh3bZlkg", path: "04 Videos/a.jpg" },
    { ...args, privacyStatus: "public" },
  ]) {
    const refusedResult = await toolResult(await endpoint.handle(rpc(call("producer_video_thumbnail_replace", bad), bearer(token))));
    assert.equal(refusedResult.isError, true, JSON.stringify(bad));
  }
  assert.deepEqual(thumbnailCalls, [args]);
  assert.deepEqual([calls[0].tool, calls[0].channelId, calls[0].outcome], ["producer_video_thumbnail_replace", "UC_PR_X", "ok"]);
});

// Package playlists (owner TG 4858/4859): the playlist read reaches only the session's `videoPlaylists`, takes a strict input
// (channelId, an 11-character video id, optional refresh), names its channel in the answer and the call log; a refusal of the
// session (a video not of that channel) comes back as that error and is logged as one.
test("AC-PP-35: producer_video_playlists reaches only the session's videoPlaylists; strict input; logged; a refusal stays an error", async () => {
  const { endpoint, tokens, calls, playlistCalls } = setup();
  const token = (await tokens.issueToken({})).token;
  const args = { channelId: "UC_PR_X", videoId: "ZeRdh3bZlkg", refresh: true };
  const result = await toolResult(await endpoint.handle(rpc(call("producer_video_playlists", args), bearer(token))));
  assert.equal(result.isError, false, result.text);
  const payload = payloadOf(result.text);
  assert.equal(payload.forChannelId, "UC_PR_X");
  assert.deepEqual(payload.playlists, [{ id: "PL_a", title: "A", privacyStatus: "public" }]);
  for (const bad of [{ channelId: "UC_PR_X", videoId: "short" }, { videoId: "ZeRdh3bZlkg" }, { ...args, playlistId: "PL_a" }, { channelId: "UC_PR_X", videoId: "ZeRdh3bZlkg", refresh: "yes" }]) {
    const refusedResult = await toolResult(await endpoint.handle(rpc(call("producer_video_playlists", bad), bearer(token))));
    assert.equal(refusedResult.isError, true, JSON.stringify(bad));
  }
  const foreign = await toolResult(await endpoint.handle(rpc(call("producer_video_playlists", { channelId: "UC_PR_X", videoId: "vidNotOurs1" }), bearer(token))));
  assert.equal(foreign.isError, true);
  assert.match(foreign.text, /video_not_in_channel/);
  assert.deepEqual(playlistCalls, [args, { channelId: "UC_PR_X", videoId: "vidNotOurs1" }]);
  assert.deepEqual([calls[0].tool, calls[0].channelId, calls[0].outcome], ["producer_video_playlists", "UC_PR_X", "ok"]);
  assert.deepEqual([calls.at(-1)!.tool, calls.at(-1)!.outcome, calls.at(-1)!.errorCode], ["producer_video_playlists", "error", "video_not_in_channel"]);
});

// BL-279 (owner TG 4963/4964): the category fix reaches only the session's `videoCategory` with a strict input -- no category of the
// caller's (only an expected one to compare), video ids of YouTube's form -- and the check only `publishingCheck`; both logged under
// their channel; a refusal stays an error.
test("BL-279: producer_video_category_fix and producer_video_publishing_check reach only their session parts; strict input; logged", async () => {
  const { endpoint, tokens, calls, categoryCalls, checkCalls } = setup();
  const token = (await tokens.issueToken({})).token;
  const dry = { channelId: "UC_PR_X", dryRun: true };
  const result = await toolResult(await endpoint.handle(rpc(call("producer_video_category_fix", dry), bearer(token))));
  assert.equal(result.isError, false, result.text);
  assert.equal(payloadOf(result.text).targetCategoryId, "27");
  for (const bad of [{ channelId: "UC_PR_X", categoryId: "27" }, { channelId: "UC_PR_X", videoIds: ["short"] }, { channelId: "UC_PR_X", videoIds: [] }, { dryRun: true }]) {
    const refusedResult = await toolResult(await endpoint.handle(rpc(call("producer_video_category_fix", bad), bearer(token))));
    assert.equal(refusedResult.isError, true, JSON.stringify(bad));
  }
  const changed = await toolResult(await endpoint.handle(rpc(call("producer_video_category_fix", { channelId: "UC_PR_X", expectedCategoryId: "10" }), bearer(token))));
  assert.equal(changed.isError, true);
  assert.match(changed.text, /publishing_settings_changed/);
  assert.deepEqual(categoryCalls, [dry, { channelId: "UC_PR_X", expectedCategoryId: "10" }]);
  const check = { channelId: "UC_PR_X", videoIds: ["ZeRdh3bZlkg"], captions: true };
  const checked = await toolResult(await endpoint.handle(rpc(call("producer_video_publishing_check", check), bearer(token))));
  assert.equal(checked.isError, false, checked.text);
  assert.equal(payloadOf(checked.text).forChannelId, "UC_PR_X");
  const badCheck = await toolResult(await endpoint.handle(rpc(call("producer_video_publishing_check", { channelId: "UC_PR_X", captions: "yes" }), bearer(token))));
  assert.equal(badCheck.isError, true);
  assert.deepEqual(checkCalls, [check]);
  assert.deepEqual([calls[0].tool, calls[0].channelId, calls[0].outcome], ["producer_video_category_fix", "UC_PR_X", "ok"]);
  assert.ok(calls.some((c) => c.tool === "producer_video_category_fix" && c.outcome === "error" && c.errorCode === "publishing_settings_changed"));
  assert.ok(calls.some((c) => c.tool === "producer_video_publishing_check" && c.channelId === "UC_PR_X" && c.outcome === "ok"));
});

// BL-265 (MEDIA_GATE_PLAN.md AC-MG-34; ADR 0072 §5, §8; owner TG 4578/4581): the packaging-fix tool reaches only the session's
// `packageMetadata`, takes a strict input (channelId, video, optional dryRun -- no text of the caller's) and is logged under its channel.
test("BL-265 AC-MG-34: producer_video_metadata_update reaches only the session's packageMetadata; strict input (no free text); logged", async () => {
  const { endpoint, tokens, calls, metadataCalls } = setup();
  const token = (await tokens.issueToken({})).token;
  const args = { channelId: "UC_PR_X", video: "V61", dryRun: true };
  const result = await toolResult(await endpoint.handle(rpc(call("producer_video_metadata_update", args), bearer(token))));
  assert.equal(result.isError, false, result.text);
  assert.equal(payloadOf(result.text).forChannelId, "UC_PR_X");
  // Review fix 2: an optional pin to the dry run's manifest, 64 hex digits.
  const pinned = { channelId: "UC_PR_X", video: "V61", expectedManifestSha256: "a".repeat(64) };
  assert.equal((await toolResult(await endpoint.handle(rpc(call("producer_video_metadata_update", pinned), bearer(token))))).isError, false);
  for (const bad of [{ channelId: "UC_PR_X" }, { video: "V61" }, { ...args, title: "free text" }, { ...args, overwrite: ["title"] }, { ...args, expectedManifestSha256: "V61" }]) {
    const refusedResult = await toolResult(await endpoint.handle(rpc(call("producer_video_metadata_update", bad), bearer(token))));
    assert.equal(refusedResult.isError, true, JSON.stringify(bad));
  }
  assert.deepEqual(metadataCalls, [args, pinned]);
  assert.deepEqual([calls[0].tool, calls[0].channelId, calls[0].outcome], ["producer_video_metadata_update", "UC_PR_X", "ok"]);
});

// Owner TG 4839/4842 (ADR 0072 amendment, Producer 1.31.0): `localizations: true` -- a boolean only, passed to the same session
// surface; still no text of the caller's (a translations object is refused by the strict schema).
test("1.31.0: producer_video_metadata_update takes localizations: true (boolean only), passed through; a translations object refused", async () => {
  const { endpoint, tokens, metadataCalls } = setup();
  const token = (await tokens.issueToken({})).token;
  const args = { channelId: "UC_PR_X", video: "V25", dryRun: true, localizations: true };
  assert.equal((await toolResult(await endpoint.handle(rpc(call("producer_video_metadata_update", args), bearer(token))))).isError, false);
  for (const bad of [{ ...args, localizations: "ja" }, { ...args, localizations: { ja: { title: "free", description: "text" } } }]) {
    assert.equal((await toolResult(await endpoint.handle(rpc(call("producer_video_metadata_update", bad), bearer(token))))).isError, true, JSON.stringify(bad));
  }
  assert.deepEqual(metadataCalls, [args]);
});

// BL-269 AC-CAP-35 / AC-CAP-48 (VIDEO_CAPTIONS_PLAN.md §3.5, §3.7): the captions tool reaches only the session's `captions`, takes a
// strict input (channelId, video, optional dryRun / overwrite / pins -- never a file path) and is logged under its channel.
test("BL-269 AC-CAP-35/48: producer_video_captions_add reaches only the session's captions; strict input (no path); overwrite passed; logged", async () => {
  const { endpoint, tokens, calls, captionsCalls } = setup();
  const token = (await tokens.issueToken({})).token;
  const dry = { channelId: "UC_PR_X", video: "V27", dryRun: true, overwrite: true };
  const result = await toolResult(await endpoint.handle(rpc(call("producer_video_captions_add", dry), bearer(token))));
  assert.equal(result.isError, false, result.text);
  assert.equal(payloadOf(result.text).forChannelId, "UC_PR_X");
  const apply = { channelId: "UC_PR_X", video: "V27", overwrite: true, expectedManifestSha256: "a".repeat(64), expectedTrackId: "F1" };
  assert.equal((await toolResult(await endpoint.handle(rpc(call("producer_video_captions_add", apply), bearer(token))))).isError, false);
  const insert = { channelId: "UC_PR_X", video: "V27", expectedTrackId: null };
  assert.equal((await toolResult(await endpoint.handle(rpc(call("producer_video_captions_add", insert), bearer(token))))).isError, false);
  for (const bad of [{ channelId: "UC_PR_X" }, { video: "V27" }, { ...dry, path: "04 Videos/x.vtt" }, { ...dry, file: "x.vtt" }, { ...dry, overwrite: "yes" }, { ...dry, expectedManifestSha256: "V27" }]) {
    const refusedResult = await toolResult(await endpoint.handle(rpc(call("producer_video_captions_add", bad), bearer(token))));
    assert.equal(refusedResult.isError, true, JSON.stringify(bad));
  }
  assert.deepEqual(captionsCalls, [dry, apply, insert]);
  assert.deepEqual([calls[0].tool, calls[0].channelId, calls[0].outcome], ["producer_video_captions_add", "UC_PR_X", "ok"]);
});

// BL-267 (WEEK_TEMPLATE_PLAN.md §3.10, AC-WT-34/40; ADR 0073 §5): the Producer's plan tools reach only the session's `plans`; the move
// takes a strict input (no extra field such as approve), passes dryRun through and is logged per call.
test("BL-267 AC-WT-40: producer plan tools reach the session's plans only; strict move input; logged", async () => {
  const { endpoint, tokens, planCalls, calls } = setup();
  const token = (await tokens.issueToken({})).token;
  const move = { channelId: "UC_PR_X", slotId: "L", contentHash: "a".repeat(64), toWeekStart: "2026-11-30", date: "2026-12-03", publishAt: "2026-12-03T00:00", dryRun: true };
  const result = await toolResult(await endpoint.handle(rpc(call("producer_publishing_plan_move_slot", move), bearer(token))));
  assert.equal(result.isError, false);
  assert.deepEqual(planCalls[0], ["move", move]);
  for (const bad of [{ ...move, approve: true }, { ...move, contentHash: "x" }]) {
    const refusedResult = await toolResult(await endpoint.handle(rpc(call("producer_publishing_plan_move_slot", bad), bearer(token))));
    assert.equal(refusedResult.isError, true, JSON.stringify(bad));
  }
  await toolResult(await endpoint.handle(rpc(call("producer_week_template_get", { channelId: "UC_PR_X" }), bearer(token))));
  assert.deepEqual(planCalls.at(-1), ["templateGet", { channelId: "UC_PR_X" }]);
  assert.equal(planCalls.length, 2, "refused inputs never reach the session");
  assert.ok(calls.some((c) => c.tool === "producer_publishing_plan_move_slot" && c.outcome === "ok"));
});

// Owner, Telegram msg 4782 (2026-11-23): «нужно дать права продюсеру ... редактировать плей листы. Добавлять / удалять оттуда видео.
// И делать их видимыми / приватными.» Expected behavior from that requirement and docs/WRITE_AUTHORIZATIONS.md, not from the code: the
// Producer edits a connected channel's playlists (add / remove the channel's videos, public / private) through the channel agent's own
// playlist tools, run in that channel's scope; another channel's id, playlist or video is refused before any YouTube write; Live writes
// off refuses; there is no playlist delete; every call is in the Producer's call log. The real MCP server and the real playlist core
// (`createPlaylistManagementServices` with the real agent-scope check) run; only YouTube is a fake that records reads and writes and
// checks the real Live writes switch first, as the real adapter does.
function producerPlaylistCore(options: { persistSelection?: boolean } = {}) {
  const youtube: string[] = [];
  const playlists: Record<string, { id: string; title: string; description: string; privacyStatus: "private" | "public" | "unlisted"; channelId: string }> = {
    PL_X: { id: "PL_X", title: "X list", description: "", privacyStatus: "private", channelId: "UC_PR_X" },
    PL_Y: { id: "PL_Y", title: "Y list", description: "", privacyStatus: "private", channelId: "UC_PR_Y" },
  };
  const items = new Map<string, string[]>([["vid-x-2", ["item-x-2"]]]);
  const write = async (entry: string) => {
    await assertLiveWritesAuthorized();
    youtube.push(entry);
  };
  const services = createPlaylistManagementServices({
    authResolver: {
      resolve: async (args) => {
        youtube.push(`auth:${(args.credentialRef as { userId: string }).userId}`);
        return { credentialRef: args.credentialRef as { userId: string }, accessToken: "fake", refreshToken: "fake", tokenExpiry: 0, scopeSet: new Set(args.requiredScopes) };
      },
    },
    youtubeApi: {
      listPlaylists: async () => Object.values(playlists).map(({ id, title, description, privacyStatus }) => ({ id, title, description, privacyStatus })),
      createPlaylist: async ({ title, description, privacyStatus }) => {
        await write(`create:${privacyStatus}`);
        return { id: "PL_NEW", title, description: description ?? "", privacyStatus };
      },
      getPlaylistForUpdate: async ({ playlistId }) => {
        youtube.push(`read:${playlistId}`);
        return playlists[playlistId] ?? null;
      },
      updatePlaylist: async ({ playlistId, title, description, privacyStatus }) => {
        await write(`update:${playlistId}:${privacyStatus}`);
        playlists[playlistId] = { ...playlists[playlistId], title, description, privacyStatus };
        return { id: playlistId, title, description, privacyStatus };
      },
      getPlaylistForDelete: async () => null,
      deletePlaylist: async () => {
        await write("delete");
      },
      addVideoToPlaylist: async ({ playlistId, videoId }) => {
        await write(`add:${playlistId}:${videoId}`);
      },
      listPlaylistItemIdsByVideo: async () => new Map([...items].map(([videoId, ids]) => [videoId, [...ids]])),
      deletePlaylistItem: async ({ playlistItemId }) => {
        await write(`remove:${playlistItemId}`);
      },
    },
    // The guardrail as the real one decides it in a channel scope: the token's own channel is the active write channel.
    writeContext: {
      assertWriteChannel: async ({ credentialRef, expectedChannelId }) => {
        const userId = (credentialRef as { userId: string }).userId;
        const active = Object.entries(CONNECTED).find(([, connectedUser]) => connectedUser === userId)?.[0] ?? "";
        if ((expectedChannelId ?? active) !== active) throw new DomainError({ code: "WRITE_CHANNEL_MISMATCH", message: "mismatch" });
        // The real guardrail asks to persist the selection whenever the credential names a user (write-context services).
        return { expectedChannelId: active, activeWriteChannel: { id: active, title: null }, shouldPersistSelection: options.persistSelection ?? false, userId };
      },
    },
    // With persistSelection: the real store, which must leave the owner's selection alone inside an agent scope.
    channelSelectionStore: options.persistSelection ? { setSelectedChannelId } : { setSelectedChannelId: async () => undefined },
    assertScopeChannel: assertAgentScopeWriteChannel,
  });
  const core = { ...createVideoMetadataCore(), ...services } as unknown as Parameters<typeof createMcpServer>[0];
  return { core, youtube, playlists, services };
}

async function withLiveWrites<T>(enabled: boolean, fn: () => Promise<T>): Promise<T> {
  const before = await getLiveWritesEnabled();
  await setLiveWritesEnabled(enabled);
  try {
    return await fn();
  } finally {
    await setLiveWritesEnabled(before);
  }
}

const errorCodeOf = (text: string) => (payloadOf(text).error as { code: string }).code;

test("msg 4782: the Producer adds and removes a channel's own videos and makes its playlist public, then private -- each call logged", async () => {
  await seedTwoChannels();
  const { core, youtube, playlists } = producerPlaylistCore();
  const { endpoint, tokens, calls } = setup({ core });
  const token = (await tokens.issueToken({})).token;
  const run = async (name: string, args: Record<string, unknown>) => toolResult(await endpoint.handle(rpc(call(name, args), bearer(token))));
  await withLiveWrites(true, async () => {
    const listed = await run("playlist_list", { channelId: "UC_PR_X" });
    assert.equal(listed.isError, false, listed.text);
    const added = await run("playlist_add_videos", { channelId: "UC_PR_X", playlistId: "PL_X", expectedChannelId: "UC_PR_X", videoIds: ["vid-x-1"] });
    assert.equal(added.isError, false, added.text);
    assert.equal(payloadOf(added.text).added, 1);
    assert.equal(payloadOf(added.text).forChannelId, "UC_PR_X");
    const removed = await run("playlist_remove_videos", { channelId: "UC_PR_X", playlistId: "PL_X", expectedChannelId: "UC_PR_X", videoIds: ["vid-x-2"] });
    assert.equal(removed.isError, false, removed.text);
    assert.equal(payloadOf(removed.text).removed, 1);
    const madePublic = await run("playlist_update", { channelId: "UC_PR_X", playlistId: "PL_X", expectedChannelId: "UC_PR_X", privacyStatus: "public" });
    assert.equal(madePublic.isError, false, madePublic.text);
    assert.equal((payloadOf(madePublic.text).playlist as { privacyStatus: string }).privacyStatus, "public");
    assert.equal(playlists.PL_X.privacyStatus, "public");
    const madePrivate = await run("playlist_update", { channelId: "UC_PR_X", playlistId: "PL_X", expectedChannelId: "UC_PR_X", privacyStatus: "private" });
    assert.equal(madePrivate.isError, false, madePrivate.text);
    const created = await run("playlist_create", { channelId: "UC_PR_X", title: "New open list", expectedChannelId: "UC_PR_X", privacyStatus: "public" });
    assert.equal(created.isError, false, created.text);
  });
  assert.deepEqual(
    youtube.filter((entry) => !entry.startsWith("auth:") && !entry.startsWith("read:")),
    ["add:PL_X:vid-x-1", "remove:item-x-2", "update:PL_X:public", "update:PL_X:private", "create:public"]
  );
  assert.ok(youtube.filter((entry) => entry.startsWith("auth:")).every((entry) => entry === "auth:user-pr-x"), "the named channel's own account is used");
  assert.deepEqual(
    calls.map((entry) => [entry.tool, entry.channelId, entry.outcome]),
    [
      ["playlist_list", "UC_PR_X", "ok"],
      ["playlist_add_videos", "UC_PR_X", "ok"],
      ["playlist_remove_videos", "UC_PR_X", "ok"],
      ["playlist_update", "UC_PR_X", "ok"],
      ["playlist_update", "UC_PR_X", "ok"],
      ["playlist_create", "UC_PR_X", "ok"],
    ]
  );
});

test("msg 4782: the Producer's wrong expectedChannelId, another channel's playlist or video are refused before any YouTube write; all logged", async () => {
  await seedTwoChannels();
  const { core, youtube } = producerPlaylistCore();
  const { endpoint, tokens, calls } = setup({ core });
  const token = (await tokens.issueToken({})).token;
  const run = async (name: string, args: Record<string, unknown>) => toolResult(await endpoint.handle(rpc(call(name, args), bearer(token))));
  await withLiveWrites(true, async () => {
    // The expected channel is not the named one: refused before any credential or YouTube call.
    const wrongExpected = await run("playlist_update", { channelId: "UC_PR_X", playlistId: "PL_Y", expectedChannelId: "UC_PR_Y", privacyStatus: "public" });
    assert.equal(wrongExpected.isError, true);
    assert.equal(errorCodeOf(wrongExpected.text), "WRITE_CHANNEL_MISMATCH");
    assert.deepEqual(youtube, []);
    // A video of channel Y into channel X's playlist: refused for the whole call before any credential or YouTube call.
    const foreignVideo = await run("playlist_add_videos", { channelId: "UC_PR_X", playlistId: "PL_X", expectedChannelId: "UC_PR_X", videoIds: ["vid-x-1", "vid-y-1"] });
    assert.equal(foreignVideo.isError, true);
    assert.equal(errorCodeOf(foreignVideo.text), "not_found");
    const unknownVideo = await run("playlist_add_videos", { channelId: "UC_PR_X", playlistId: "PL_X", expectedChannelId: "UC_PR_X", videoIds: ["never-synced"] });
    assert.equal(errorCodeOf(unknownVideo.text), "not_found");
    assert.deepEqual(youtube, []);
    // Channel Y's playlist through channel X: the playlist's owner check refuses after reading it, before any write.
    for (const [name, args] of [
      ["playlist_update", { privacyStatus: "public" }],
      ["playlist_add_videos", { videoIds: ["vid-x-1"] }],
      ["playlist_remove_videos", { videoIds: ["vid-x-2"] }],
    ] as const) {
      const refused = await run(name, { channelId: "UC_PR_X", playlistId: "PL_Y", expectedChannelId: "UC_PR_X", ...args });
      assert.equal(refused.isError, true, `${name} on another channel's playlist`);
      assert.equal(errorCodeOf(refused.text), "WRITE_CHANNEL_MISMATCH");
    }
    // A channel not connected on this computer.
    const elsewhere = await run("playlist_update", { channelId: "UC_PR_ELSEWHERE", playlistId: "PL_X", expectedChannelId: "UC_PR_ELSEWHERE", privacyStatus: "public" });
    assert.equal(errorCodeOf(elsewhere.text), "CHANNEL_NOT_ACTIVE");
  });
  assert.deepEqual(
    youtube.filter((entry) => !entry.startsWith("auth:") && !entry.startsWith("read:")),
    [],
    "nothing was written"
  );
  assert.deepEqual(
    calls.map((entry) => [entry.tool, entry.outcome, entry.errorCode]),
    [
      ["playlist_update", "error", "WRITE_CHANNEL_MISMATCH"],
      ["playlist_add_videos", "error", "not_found"],
      ["playlist_add_videos", "error", "not_found"],
      ["playlist_update", "error", "WRITE_CHANNEL_MISMATCH"],
      ["playlist_add_videos", "error", "WRITE_CHANNEL_MISMATCH"],
      ["playlist_remove_videos", "error", "WRITE_CHANNEL_MISMATCH"],
      ["playlist_update", "error", "CHANNEL_NOT_ACTIVE"],
    ]
  );
});

test("msg 4782: with Live writes off the Producer's playlist writes are refused (live_writes_disabled), nothing written, logged", async () => {
  await seedTwoChannels();
  const { core, youtube } = producerPlaylistCore();
  const { endpoint, tokens, calls } = setup({ core });
  const token = (await tokens.issueToken({})).token;
  const run = async (name: string, args: Record<string, unknown>) => toolResult(await endpoint.handle(rpc(call(name, args), bearer(token))));
  await withLiveWrites(false, async () => {
    const update = await run("playlist_update", { channelId: "UC_PR_X", playlistId: "PL_X", expectedChannelId: "UC_PR_X", privacyStatus: "public" });
    assert.equal(errorCodeOf(update.text), "live_writes_disabled");
    const create = await run("playlist_create", { channelId: "UC_PR_X", title: "T", expectedChannelId: "UC_PR_X" });
    assert.equal(errorCodeOf(create.text), "live_writes_disabled");
  });
  assert.deepEqual(youtube.filter((entry) => !entry.startsWith("auth:") && !entry.startsWith("read:")), []);
  assert.deepEqual(
    calls.map((entry) => [entry.tool, entry.errorCode]),
    [
      ["playlist_update", "live_writes_disabled"],
      ["playlist_create", "live_writes_disabled"],
    ]
  );
});

test("msg 4782: neither the Producer nor a channel worker gets playlist_delete; the Producer gets no agent_set_privacy", async () => {
  const { endpoint, tokens, refused } = setup();
  const token = (await tokens.issueToken({})).token;
  const listed = ((await (await endpoint.handle(rpc(LIST_TOOLS, bearer(token)))).json()).result.tools as Array<{ name: string }>).map((tool) => tool.name);
  for (const name of ["playlist_list", "playlist_create", "playlist_update", "playlist_add_videos", "playlist_remove_videos"]) assert.ok(listed.includes(name), `${name} listed`);
  assert.equal(listed.includes("playlist_delete"), false);
  assert.equal(listed.includes("agent_set_privacy"), false);
  const deleteCall = await toolResult(await endpoint.handle(rpc(call("playlist_delete", { channelId: "UC_PR_X", playlistId: "PL_X", expectedChannelId: "UC_PR_X" }), bearer(token))));
  assert.equal(deleteCall.isError, true);
  assert.equal(refused.at(-1)?.tool, "playlist_delete");
  const worker = createMcpServer(undefined, { connectionEnabled: true, agentSession: { tokenId: "t", channelId: "UC_PR_X", async reverify() {} } });
  const workerTools = Object.keys((worker as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
  assert.equal(workerTools.includes("playlist_delete"), false);
  assert.ok(workerTools.includes("playlist_update") && workerTools.includes("agent_set_privacy"));
});

// Owner TG 4782, independent review: a Producer playlist write's log row says what it wrote -- the playlist (target), the privacy and
// the video ids it sent, and the counts YouTube's answer gave -- refused calls included, with their error code and target. The
// expected details are written by hand from that requirement (the same description the worker log stores for the same tool).
test("msg 4782 review: the Producer's playlist_update to public and an add of 2 videos log the playlist, privacy, video ids and counts", async () => {
  await seedTwoChannels();
  const { core } = producerPlaylistCore();
  const { endpoint, tokens, calls } = setup({ core });
  const token = (await tokens.issueToken({})).token;
  const run = async (name: string, args: Record<string, unknown>) => toolResult(await endpoint.handle(rpc(call(name, args), bearer(token))));
  await withLiveWrites(true, async () => {
    const listed = await run("playlist_list", { channelId: "UC_PR_X" });
    assert.equal(listed.isError, false, listed.text);
    const madePublic = await run("playlist_update", { channelId: "UC_PR_X", playlistId: "PL_X", expectedChannelId: "UC_PR_X", privacyStatus: "public" });
    assert.equal(madePublic.isError, false, madePublic.text);
    const added = await run("playlist_add_videos", { channelId: "UC_PR_X", playlistId: "PL_X", expectedChannelId: "UC_PR_X", videoIds: ["vid-x-1", "vid-x-2"] });
    assert.equal(added.isError, false, added.text);
  });
  const rows = calls.map((entry) => ({ tool: entry.tool, outcome: entry.outcome, target: entry.target ?? null, details: entry.details ? JSON.parse(entry.details) : null }));
  assert.deepEqual(rows, [
    // A read carries no target or details.
    { tool: "playlist_list", outcome: "ok", target: null, details: null },
    { tool: "playlist_update", outcome: "ok", target: "PL_X", details: { fields: ["privacyStatus"], privacyStatus: "public" } },
    { tool: "playlist_add_videos", outcome: "ok", target: "PL_X", details: { attempted: 2, added: 2, videoIds: ["vid-x-1", "vid-x-2"], failedVideos: 0 } },
  ]);
});

test("msg 4782 review: a refused Producer playlist write logs its error code and its target", async () => {
  await seedTwoChannels();
  const { core, youtube } = producerPlaylistCore();
  const { endpoint, tokens, calls } = setup({ core });
  const token = (await tokens.issueToken({})).token;
  const run = async (name: string, args: Record<string, unknown>) => toolResult(await endpoint.handle(rpc(call(name, args), bearer(token))));
  await withLiveWrites(true, async () => {
    await run("playlist_update", { channelId: "UC_PR_X", playlistId: "PL_Y", expectedChannelId: "UC_PR_Y", privacyStatus: "public" });
    await run("playlist_add_videos", { channelId: "UC_PR_X", playlistId: "PL_X", expectedChannelId: "UC_PR_X", videoIds: ["vid-y-1"] });
    await run("playlist_remove_videos", { channelId: "UC_PR_ELSEWHERE", playlistId: "PL_Z", expectedChannelId: "UC_PR_ELSEWHERE", videoIds: ["v9"] });
  });
  assert.deepEqual(youtube.filter((entry) => !entry.startsWith("auth:") && !entry.startsWith("read:")), [], "nothing was written");
  assert.deepEqual(
    calls.map((entry) => [entry.tool, entry.outcome, entry.errorCode, entry.target ?? null, entry.details ? JSON.parse(entry.details) : null]),
    [
      ["playlist_update", "error", "WRITE_CHANNEL_MISMATCH", "PL_Y", { fields: ["privacyStatus"], privacyStatus: "public" }],
      ["playlist_add_videos", "error", "not_found", "PL_X", { videoIds: ["vid-y-1"] }],
      // Refused before the channel's scope is entered (not connected here): still its target and what it asked for.
      ["playlist_remove_videos", "error", "CHANNEL_NOT_ACTIVE", "PL_Z", { videoIds: ["v9"] }],
    ]
  );
});

// Phase 12 (AC-P12-04/06): an agent never changes the owner's saved channel selection. The real write-context guardrail asks to persist
// the selection whenever the credential names a user, which in the Producer's channel scope is that channel's connected account --
// so the owner's `users.selectedChannelId` must stay as it was after a Producer playlist write; outside a scope the same write does
// persist it (the control that shows the check is not vacuous).
test("msg 4782 review: a Producer playlist write leaves the owner's saved channel selection unchanged", async () => {
  await seedTwoChannels();
  const selectedOf = async (id: string) => (await db.select({ selected: users.selectedChannelId }).from(users).where(eq(users.id, id)))[0]?.selected ?? null;
  await db
    .insert(users)
    .values({ id: "user-pr-x", email: "user-pr-x@example.com", selectedChannelId: "UC_OWNER_CHOICE" })
    .onConflictDoUpdate({ target: users.id, set: { selectedChannelId: "UC_OWNER_CHOICE" } });
  const { core, youtube, services } = producerPlaylistCore({ persistSelection: true });
  const { endpoint, tokens } = setup({ core });
  const token = (await tokens.issueToken({})).token;
  const run = async (name: string, args: Record<string, unknown>) => toolResult(await endpoint.handle(rpc(call(name, args), bearer(token))));
  await withLiveWrites(true, async () => {
    const madePublic = await run("playlist_update", { channelId: "UC_PR_X", playlistId: "PL_X", expectedChannelId: "UC_PR_X", privacyStatus: "public" });
    assert.equal(madePublic.isError, false, madePublic.text);
    const added = await run("playlist_add_videos", { channelId: "UC_PR_X", playlistId: "PL_X", expectedChannelId: "UC_PR_X", videoIds: ["vid-x-1"] });
    assert.equal(added.isError, false, added.text);
    assert.ok(youtube.includes("update:PL_X:public") && youtube.includes("add:PL_X:vid-x-1"), "the writes reached YouTube");
    assert.equal(await selectedOf("user-pr-x"), "UC_OWNER_CHOICE");
    // Control: the owner's own write (no agent scope) through the same core persists the selection.
    await services.updatePlaylist({ credentialRef: { userId: "user-pr-x" }, playlistId: "PL_X", expectedChannelId: "UC_PR_X", privacyStatus: "private" });
    assert.equal(await selectedOf("user-pr-x"), "UC_PR_X");
  });
});

// BL-272 (ADR 0076; owner TG 2547 via the Producer): the image review tools reach only the session's `imageReviews`, take strict
// inputs (no status or decision field; requestId / batchId by their pattern), are logged under the channel they name and answer with it.
test("BL-272: the image review tools reach only the session's imageReviews; inputs are strict; each call is logged", async () => {
  const { endpoint, tokens, calls, refused, imageCalls } = setup();
  const token = (await tokens.issueToken({})).token;
  const submitArgs = { channelId: "UC_PR_X", sceneId: "P46", imagePath: "03 Images/Scenes/P46/master.png", note: "закат", batchId: "tropico-2026-11-23", requestId: "req-P46-1" };
  const submitted = await toolResult(await endpoint.handle(rpc(call("producer_image_review_submit", submitArgs), bearer(token))));
  assert.equal(submitted.isError, false, submitted.text);
  assert.deepEqual(payloadOf(submitted.text), { image: { imageId: "img_1", channelId: "UC_PR_X", status: "pending" }, replayed: false, forChannelId: "UC_PR_X" });
  const outside = await toolResult(await endpoint.handle(rpc(call("producer_image_review_submit", { ...submitArgs, imagePath: "../02 Japan/master.png" }), bearer(token))));
  assert.equal((payloadOf(outside.text).error as { code: string }).code, "image_review_file_unavailable");
  const got = await toolResult(await endpoint.handle(rpc(call("producer_image_review_get", { channelId: "UC_PR_Y", imageId: "img_9" }), bearer(token))));
  assert.deepEqual(payloadOf(got.text), { image: { imageId: "img_9", status: "approved_with_note", comment: "убрать прохожего" }, forChannelId: "UC_PR_Y" });
  await endpoint.handle(rpc(call("producer_image_review_list", { channelId: "UC_PR_X", batchId: "tropico-2026-11-23", status: "pending" }), bearer(token)));
  await endpoint.handle(rpc(call("producer_image_review_withdraw", { channelId: "UC_PR_X", imageId: "img_1" }), bearer(token)));
  for (const [name, args] of [
    ["producer_image_review_submit", { ...submitArgs, status: "approved" }],
    ["producer_image_review_submit", { ...submitArgs, comment: "ok" }],
    ["producer_image_review_submit", { sceneId: "P46", imagePath: "a.png" }],
    ["producer_image_review_submit", { ...submitArgs, requestId: "bad id with spaces" }],
    ["producer_image_review_get", { channelId: "UC_PR_X", imageId: "../x" }],
    ["producer_image_review_withdraw", { imageId: "img_1" }],
  ] as const) {
    const result = await toolResult(await endpoint.handle(rpc(call(name, args), bearer(token))));
    assert.equal(result.isError, true, `${name} ${JSON.stringify(args)}`);
  }
  assert.deepEqual(imageCalls, [
    ["submit", submitArgs],
    ["submit", { ...submitArgs, imagePath: "../02 Japan/master.png" }],
    ["get", { channelId: "UC_PR_Y", imageId: "img_9" }],
    ["list", { channelId: "UC_PR_X", batchId: "tropico-2026-11-23", status: "pending" }],
    ["withdraw", { channelId: "UC_PR_X", imageId: "img_1" }],
  ]);
  assert.deepEqual(calls.slice(0, 5).map((entry) => [entry.tool, entry.channelId, entry.outcome, entry.errorCode]), [
    ["producer_image_review_submit", "UC_PR_X", "ok", null],
    ["producer_image_review_submit", "UC_PR_X", "error", "image_review_file_unavailable"],
    ["producer_image_review_get", "UC_PR_Y", "ok", null],
    ["producer_image_review_list", "UC_PR_X", "ok", null],
    ["producer_image_review_withdraw", "UC_PR_X", "ok", null],
  ]);
  assert.equal(refused.length, 6, "each refused input is logged as refused");
});

// BL-295 (ADR 0080, ADR 0034 Amendment 13; SCRIPT_SHOT_REVIEW_PLAN.md §2/§5): the script review tools reach only the session's
// `scriptReviews`, take strict inputs (no verdict, mark or send field can ride along), are logged under the channel they name and answer
// with it; a channel worker never lists them.
test("BL-295: the script review tools reach only the session's scriptReviews; inputs are strict; each call is logged; workers never list them", async () => {
  const { endpoint, tokens, calls, refused, scriptCalls } = setup();
  const token = (await tokens.issueToken({})).token;
  const submitArgs = { channelId: "UC_PR_X", episodeId: "EP-01", source: { kind: "shot_cards", path: "99 Data Exchange/To Producer/ep01-shot-cards.json" }, requestId: "ep01-v1" };
  const submitted = await toolResult(await endpoint.handle(rpc(call("producer_script_review_submit", submitArgs), bearer(token))));
  assert.equal(submitted.isError, false, submitted.text);
  assert.deepEqual(payloadOf(submitted.text), { review: { reviewId: "scr_1", channelId: "UC_PR_X", status: "pending" }, replayed: false, ignoredFields: [], missingImages: [], forChannelId: "UC_PR_X" });
  await endpoint.handle(rpc(call("producer_script_review_get", { channelId: "UC_PR_Y", reviewId: "scr_9", sceneId: "SC-03" }), bearer(token)));
  await endpoint.handle(rpc(call("producer_script_review_list", { channelId: "UC_PR_X", episodeId: "EP-01", status: "pending" }), bearer(token)));
  await endpoint.handle(rpc(call("producer_script_review_withdraw", { channelId: "UC_PR_X", reviewId: "scr_1" }), bearer(token)));
  for (const [name, args] of [
    ["producer_script_review_submit", { ...submitArgs, verdict: "ok" }],
    ["producer_script_review_submit", { ...submitArgs, sceneIds: ["SC-01"] }],
    ["producer_script_review_submit", { ...submitArgs, source: { kind: "pdf", path: "x.pdf" } }],
    ["producer_script_review_submit", { ...submitArgs, episodeId: "EP 01" }],
    ["producer_script_review_get", { channelId: "UC_PR_X", reviewId: "../x" }],
    ["producer_script_review_withdraw", { reviewId: "scr_1" }],
  ] as const) {
    const result = await toolResult(await endpoint.handle(rpc(call(name, args), bearer(token))));
    assert.equal(result.isError, true, `${name} ${JSON.stringify(args)}`);
  }
  assert.deepEqual(scriptCalls, [
    ["submit", submitArgs],
    ["get", { channelId: "UC_PR_Y", reviewId: "scr_9", sceneId: "SC-03" }],
    ["list", { channelId: "UC_PR_X", episodeId: "EP-01", status: "pending" }],
    ["withdraw", { channelId: "UC_PR_X", reviewId: "scr_1" }],
  ]);
  assert.deepEqual(calls.slice(0, 4).map((entry) => [entry.tool, entry.channelId, entry.outcome]), [
    ["producer_script_review_submit", "UC_PR_X", "ok"],
    ["producer_script_review_get", "UC_PR_Y", "ok"],
    ["producer_script_review_list", "UC_PR_X", "ok"],
    ["producer_script_review_withdraw", "UC_PR_X", "ok"],
  ]);
  assert.equal(refused.length, 6, "each refused input is logged as refused");
  const agent = createMcpServer(undefined, { connectionEnabled: true, agentSession: { tokenId: "t", channelId: "UC_PR_X", async reverify() {} } });
  const names = Object.keys((agent as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
  assert.deepEqual(names.filter((name) => /script_review/.test(name)), []);
});

// BL-296 (ADR 0081, ADR 0034 Amendment 14; VOICE_CASTING_REVIEW_PLAN.md AC-VC-12): the voice casting tools reach only the session's
// `voiceCastings`, take strict inputs (no pick, status or decision can ride along; 2-4 variants), are logged under the channel they
// name and answer with it (forChannelId); a channel worker never lists them.
test("BL-296: the voice casting tools reach only the session's voiceCastings; inputs are strict; each call is logged; workers never list them", async () => {
  const { endpoint, tokens, calls, refused, voiceCalls } = setup();
  const token = (await tokens.issueToken({})).token;
  const variants = [{ audioPath: "08 Voices/PLAYER-A/nova.mp3", label: "Nova" }, { audioPath: "08 Voices/PLAYER-A/onyx.wav" }];
  const submitArgs = { channelId: "UC_PR_X", character: "PLAYER-A", testText: "Respawn in three…", variants, requestId: "cast-a-1" };
  const submitted = await toolResult(await endpoint.handle(rpc(call("producer_voice_casting_submit", submitArgs), bearer(token))));
  assert.equal(submitted.isError, false, submitted.text);
  assert.deepEqual(payloadOf(submitted.text), { casting: { castingId: "vc_1", channelId: "UC_PR_X", status: "pending" }, replayed: false, forChannelId: "UC_PR_X" });
  const got = await toolResult(await endpoint.handle(rpc(call("producer_voice_casting_get", { channelId: "UC_PR_Y", castingId: "vc_9" }), bearer(token))));
  assert.deepEqual(payloadOf(got.text), { casting: { castingId: "vc_9", status: "picked", pickedVariantId: "v2", comment: null }, forChannelId: "UC_PR_Y" });
  await endpoint.handle(rpc(call("producer_voice_casting_list", { channelId: "UC_PR_X", status: "pending", character: "PLAYER-A" }), bearer(token)));
  await endpoint.handle(rpc(call("producer_voice_casting_withdraw", { channelId: "UC_PR_X", castingId: "vc_1" }), bearer(token)));
  const escaped = await toolResult(await endpoint.handle(rpc(call("producer_voice_casting_submit", { ...submitArgs, requestId: undefined, variants: [variants[0], { audioPath: "../02 Japan/voice.mp3" }] }), bearer(token))));
  assert.equal(escaped.isError, true);
  assert.match(escaped.text, /voice_casting_file_unavailable/);
  for (const [name, args] of [
    ["producer_voice_casting_submit", { ...submitArgs, pickedVariantId: "v1" }],
    ["producer_voice_casting_submit", { ...submitArgs, status: "picked" }],
    ["producer_voice_casting_submit", { ...submitArgs, variants: [variants[0]] }],
    ["producer_voice_casting_submit", { ...submitArgs, variants: [...variants, ...variants, variants[0]] }],
    ["producer_voice_casting_submit", { ...submitArgs, variants: [{ ...variants[0], variantId: "v1" }, variants[1]] }],
    ["producer_voice_casting_get", { channelId: "UC_PR_X", castingId: "../x" }],
    ["producer_voice_casting_withdraw", { castingId: "vc_1" }],
  ] as const) {
    const result = await toolResult(await endpoint.handle(rpc(call(name, args), bearer(token))));
    assert.equal(result.isError, true, `${name} ${JSON.stringify(args)}`);
  }
  assert.deepEqual(voiceCalls.map(([op, input]) => [op, input.channelId]), [
    ["submit", "UC_PR_X"],
    ["get", "UC_PR_Y"],
    ["list", "UC_PR_X"],
    ["withdraw", "UC_PR_X"],
    ["submit", "UC_PR_X"],
  ]);
  assert.deepEqual(voiceCalls[0][1], submitArgs);
  assert.deepEqual(calls.slice(0, 5).map((entry) => [entry.tool, entry.channelId, entry.outcome]), [
    ["producer_voice_casting_submit", "UC_PR_X", "ok"],
    ["producer_voice_casting_get", "UC_PR_Y", "ok"],
    ["producer_voice_casting_list", "UC_PR_X", "ok"],
    ["producer_voice_casting_withdraw", "UC_PR_X", "ok"],
    ["producer_voice_casting_submit", "UC_PR_X", "error"],
  ]);
  assert.equal(refused.length, 7, "each refused input is logged as refused");
  const agent = createMcpServer(undefined, { connectionEnabled: true, agentSession: { tokenId: "t", channelId: "UC_PR_X", async reverify() {} } });
  const names = Object.keys((agent as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
  assert.deepEqual(names.filter((name) => /voice_casting/.test(name)), []);
});

test("BL-272: producer_clip_review_submit passes an optional approvedImageId through to the clip-reviews module", async () => {
  const { endpoint, tokens, clipCalls } = setup();
  const token = (await tokens.issueToken({})).token;
  const args = { channelId: "UC_PR_X", sceneId: "P46", clipPath: "03 Images/Scenes/P46/preview_30s.mp4", note: "30 s loop", approvedImageId: "img_1" };
  const result = await toolResult(await endpoint.handle(rpc(call("producer_clip_review_submit", args), bearer(token))));
  assert.equal(result.isError, false, result.text);
  assert.deepEqual(clipCalls, [["submit", args]]);
  const bad = await toolResult(await endpoint.handle(rpc(call("producer_clip_review_submit", { ...args, approvedImageId: "../img" }), bearer(token))));
  assert.equal(bad.isError, true);
});

test("BL-272: a channel worker session never lists an image review tool; they are producer-only", () => {
  const agent = createMcpServer(undefined, { connectionEnabled: true, agentSession: { tokenId: "t", channelId: "UC_PR_X", async reverify() {} } });
  const names = Object.keys((agent as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
  assert.deepEqual(names.filter((name) => /image_review/.test(name)), []);
  for (const tool of PRODUCER_IMAGE_REVIEW_TOOLS) assert.equal(MCP_TOOL_CLASSIFICATION[tool], "producer-only", tool);
});

// BL-278 stage 2 (VIDIQ_INTEGRATION_PLAN.md §5 "Producer tools", AC-VQ-2.6 / AC-VQ-2.7): the three vidIQ tools reach only the session's
// `vidiq` part, take strict inputs (tool, args, refresh, maxCredits >= 0; refresh only for the balance), are logged in the Producer's
// call log (a refusal with its code), and no channel agent or factory tool list holds a vidIQ tool.
test("BL-278 AC-VQ-2.6/2.7: the vidIQ tools reach only the session's vidiq; strict inputs; every call logged; a refusal stays an error", async () => {
  const { endpoint, tokens, calls, vidiqCalls } = setup();
  const token = (await tokens.issueToken({})).token;
  const listed = payloadOf((await toolResult(await endpoint.handle(rpc(call("producer_vidiq_tools"), bearer(token))))).text);
  assert.equal(listed.contractDate, "2026-11-26");
  const args = { tool: "vidiq_similar_channels", args: { channelId: "UC" + "q".repeat(22) }, refresh: true, maxCredits: 5 };
  const result = await toolResult(await endpoint.handle(rpc(call("producer_vidiq_call", args), bearer(token))));
  assert.equal(result.isError, false, result.text);
  assert.equal(payloadOf(result.text).source, "vidIQ (third-party estimate)");
  for (const bad of [{ args: {} }, { tool: "vidiq_outliers", maxCredits: -1 }, { tool: "vidiq_outliers", maxCredits: 2.5 }, { tool: "vidiq_outliers", refresh: "yes" }, { tool: "vidiq_outliers", caller: "owner" }, { tool: "vidiq_outliers", args: "x" }]) {
    const refusedResult = await toolResult(await endpoint.handle(rpc(call("producer_vidiq_call", bad), bearer(token))));
    assert.equal(refusedResult.isError, true, JSON.stringify(bad));
  }
  const off = await toolResult(await endpoint.handle(rpc(call("producer_vidiq_call", { tool: "vidiq_off" }), bearer(token))));
  assert.equal(off.isError, true);
  assert.match(off.text, /vidiq_disabled/);
  const balance = await toolResult(await endpoint.handle(rpc(call("producer_vidiq_balance", { refresh: true }), bearer(token))));
  assert.equal(balance.isError, false, balance.text);
  assert.equal((await toolResult(await endpoint.handle(rpc(call("producer_vidiq_balance", { refresh: 1 }), bearer(token))))).isError, true);
  assert.equal((await toolResult(await endpoint.handle(rpc(call("producer_vidiq_tools", { tool: "x" }), bearer(token))))).isError, true);
  assert.deepEqual(vidiqCalls, [["tools", {}], ["call", args], ["call", { tool: "vidiq_off" }], ["balance", { refresh: true }]]);
  assert.deepEqual(calls.slice(0, 2).map((c) => [c.tool, c.channelId, c.outcome]), [["producer_vidiq_tools", null, "ok"], ["producer_vidiq_call", null, "ok"]]);
  assert.ok(calls.some((c) => c.tool === "producer_vidiq_call" && c.outcome === "error" && c.errorCode === "vidiq_disabled"));
  assert.ok(calls.some((c) => c.tool === "producer_vidiq_balance" && c.outcome === "ok"));
});

test("BL-278 AC-VQ-2.6: no channel agent's or the factory's tool list holds a vidIQ tool; the three are producer-only", () => {
  const agent = createMcpServer(undefined, { connectionEnabled: true, agentSession: { tokenId: "t", channelId: "UC_PR_X", async reverify() {} } });
  const names = Object.keys((agent as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
  assert.deepEqual(names.filter((name) => /vidiq/i.test(name)), []);
  assert.deepEqual(FACTORY_TOOL_NAMES.filter((name) => /vidiq/i.test(name)), []);
  for (const tool of PRODUCER_VIDIQ_TOOLS) assert.equal(MCP_TOOL_CLASSIFICATION[tool], "producer-only", tool);
  assert.deepEqual(PRODUCER_TOOL_NAMES.filter((name) => /vidiq/i.test(name)), ["producer_vidiq_tools", "producer_vidiq_call", "producer_vidiq_balance"]);
});

// BL-292 (COMPETITOR_THUMBNAILS_PLAN.md AC-CT-01/05/19): the thumbnail export reaches only the session's competitorThumbnails, with the
// channel's Google account; a channel not connected here and a draft id are refused before it; a path or file name is rejected; logged.
test("BL-292: producer_competitor_thumbnails_export -- connected channel only, strict input, defaults filled, logged; never a channel agent's", async () => {
  const { endpoint, tokens, calls, thumbnailExportCalls } = setup();
  const token = (await tokens.issueToken({})).token;
  const codeOf = (text: string) => (payloadOf(text).error as { code?: string } | undefined)?.code;
  const ok = await toolResult(await endpoint.handle(rpc(call("producer_competitor_thumbnails_export", { channelId: "UC_PR_Y", shortsOnly: true }), bearer(token))));
  assert.equal(ok.isError, false, ok.text);
  assert.equal(payloadOf(ok.text).forChannelId, "UC_PR_Y");
  assert.deepEqual(thumbnailExportCalls, [
    [{ channelId: "UC_PR_Y", days: 90, limit: 50, shortsOnly: true, longOnly: false, sort: "views", includeOwnChannel: false, formats: ["csv"] }, { userId: "user-pr-y" }],
  ]);
  const notHere = await toolResult(await endpoint.handle(rpc(call("producer_competitor_thumbnails_export", { channelId: "UC_NOT_HERE" }), bearer(token))));
  assert.equal(codeOf(notHere.text), "CHANNEL_NOT_ACTIVE");
  const draft = await toolResult(await endpoint.handle(rpc(call("producer_competitor_thumbnails_export", { channelId: "ytmdraft-AbCdEfGhIjKlMnOpQrSt_-" }), bearer(token))));
  assert.equal(codeOf(draft.text), "CHANNEL_NOT_BOUND");
  for (const bad of [{ channelId: "UC_PR_X", path: "/tmp" }, { channelId: "UC_PR_X", fileName: "x.jpg" }, { channelId: "UC_PR_X", limit: 201 }, { channelId: "UC_PR_X", sort: "random" }]) {
    const refused = await toolResult(await endpoint.handle(rpc(call("producer_competitor_thumbnails_export", bad), bearer(token))));
    assert.equal(refused.isError, true, JSON.stringify(bad));
  }
  const ratio = await toolResult(await endpoint.handle(rpc(call("producer_competitor_thumbnails_export", { channelId: "UC_PR_X", sort: "ratio" }), bearer(token))));
  assert.equal(codeOf(ratio.text), "competitor_ratio_not_available");
  assert.equal(thumbnailExportCalls.length, 2, "only the connected, valid calls reached the session");
  assert.deepEqual([calls[0].tool, calls[0].channelId, calls[0].outcome], ["producer_competitor_thumbnails_export", "UC_PR_Y", "ok"]);
  assert.deepEqual([calls.at(-1)!.outcome, calls.at(-1)!.errorCode], ["error", "competitor_ratio_not_available"]);
  assert.equal(MCP_TOOL_CLASSIFICATION.producer_competitor_thumbnails_export, "producer-only");
  const agent = createMcpServer(undefined, { connectionEnabled: true, agentSession: { tokenId: "t", channelId: "UC_PR_X", async reverify() {} } });
  assert.ok(!Object.keys((agent as unknown as { _registeredTools: Record<string, unknown> })._registeredTools).includes("producer_competitor_thumbnails_export"));
});

// BL-281 stage 3 (REVIEW_CHANGES_PLAN.md §5.5, ADR 0078 §6; AC-RC-27): the changes check reaches only the session's reviewChanges, takes a
// strict input (channelId, video, an optional draft list of at most 200 entries whose entries stay unchecked here) and is logged under
// its channel; producer_wait accepts the review_changes target.
test("BL-281: producer_review_changes_check reaches only the session's reviewChanges; strict input; logged; producer_wait takes review_changes", async () => {
  const { endpoint, tokens, calls, reviewChangesCalls } = setup();
  const token = (await tokens.issueToken({})).token;
  const args = { channelId: "UC_PR_X", video: "V31", changes: [{ fromSeconds: 0, toSeconds: 8.5, areas: ["picture"], text: "x" }, "malformed entry"] };
  const result = await toolResult(await endpoint.handle(rpc(call("producer_review_changes_check", args), bearer(token))));
  assert.equal(result.isError, false, result.text);
  assert.equal(payloadOf(result.text).forChannelId, "UC_PR_X");
  for (const bad of [{ channelId: "UC_PR_X" }, { video: "V31" }, { ...args, changes: { fromSeconds: 0 } }, { ...args, changes: Array.from({ length: 201 }, () => ({})) }, { ...args, approve: true }]) {
    const refusedResult = await toolResult(await endpoint.handle(rpc(call("producer_review_changes_check", bad), bearer(token))));
    assert.equal(refusedResult.isError, true, JSON.stringify(bad).slice(0, 80));
  }
  assert.deepEqual(reviewChangesCalls, [args]);
  assert.ok(calls.some((c) => c.tool === "producer_review_changes_check" && c.channelId === "UC_PR_X" && c.outcome === "ok"));
  // The wait no longer refuses the target itself (no wait wired in this fake session: not an invalid_request).
  const waited = await toolResult(await endpoint.handle(rpc(call("producer_wait", { target: "review_changes", id: "V31", channelId: "UC_PR_X" }), bearer(token))));
  assert.doesNotMatch(waited.text, /waits only on target/);
  const refusedTarget = await toolResult(await endpoint.handle(rpc(call("producer_wait", { target: "media_job", id: "j1" }), bearer(token))));
  assert.match(refusedTarget.text, /invalid_request/);
});

// BL-287 stage 2 (DRAFT_CHANNEL_PLAN.md §7.2, AC-DC-08 / 17 / 21): through the real transport and the SDK's input validation, a draft id
// is refused before any session dep runs -- CHANNEL_NOT_BOUND from the draft gate, or the SDK's input error for a tool whose schema
// demands a UC… id (producer_propose).
test("AC-DC-08 / 17 negatives (transport): a draft id on a YouTube channel tool, the thumbnail writer and producer_propose is refused first", async () => {
  const { endpoint, tokens, thumbnailCalls, proposalCalls } = setup();
  const token = (await tokens.issueToken({})).token;
  const draft = "ytmdraft-AbCdEfGhIjKlMnOpQrSt_-";
  const codeOf = (text: string) => (payloadOf(text).error as { code?: string } | undefined)?.code;
  const analytics = await toolResult(await endpoint.handle(rpc(call("agent_query_channel_analytics", { channelId: draft, startDate: "2026-11-01", endDate: "2026-11-30" }), bearer(token))));
  assert.equal(analytics.isError, true);
  assert.equal(codeOf(analytics.text), "CHANNEL_NOT_BOUND");
  const thumbnail = await toolResult(await endpoint.handle(rpc(call("producer_video_thumbnail_replace", { channelId: draft, videoId: "abcdefghijk", path: "04 Videos/x.jpg" }), bearer(token))));
  assert.equal(codeOf(thumbnail.text), "CHANNEL_NOT_BOUND");
  const propose = await toolResult(await endpoint.handle(rpc(call("producer_propose", { channelId: draft, kind: "watchlist.delete", text: "x", payload: {} }), bearer(token))));
  assert.equal(propose.isError, true);
  assert.deepEqual(thumbnailCalls, []);
  assert.deepEqual(proposalCalls, []);
});
