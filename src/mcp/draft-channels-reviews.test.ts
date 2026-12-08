import assert from "node:assert/strict";
import test from "node:test";
import { createProductionReviewChangesCheck } from "@/composition/review-changes-production";
import { createProductionOperationWait } from "@/composition/wait-targets";
import { createProducerSessionDeps } from "@/lib/producer-mcp-endpoint/session-deps";
import { runInAgentSession } from "@/lib/agent-session";
import { getGatewayTrafficLast24h, replaceDraftChannelRows } from "@/lib/db";
import { createFactoryMcpServer, type FactoryToolDeps } from "./factory-server";
import { DRAFT_OPEN_AGENT_TOOLS, DRAFT_OPEN_FACTORY_TOOLS, DRAFT_OPEN_PRODUCER_CHANNEL_TOOLS, DRAFT_OPEN_PRODUCER_ONLY_TOOLS } from "./draft-tools";
import { createMcpServer, type ProducerSession } from "./server";

// BL-287 stage 3b (DRAFT_CHANNEL_PLAN.md §7.4; ADR 0079 §3, §9; RISK-166): the agent tools that feed the owner's reviews of a draft.
// Expected answers written by hand from the plan, negatives first: exactly these tools open for a draft on each endpoint (every other
// one still answers CHANNEL_NOT_BOUND -- pinned by draft-channels.test.ts over the closed lists); an open tool never resolves a
// connected channel's Google user for a draft; a draft session's open tools cannot name another draft or a real channel; the wait
// tool's targets read only this computer's rows for a draft (no gateway call).

type ToolResult = { isError?: boolean; content: Array<{ text: string }> };
type Tools = Record<string, { handler: (args: unknown) => Promise<ToolResult> }>;

const DRAFT = "ytmdraft-AgentAgentAgentAgent__";
const OTHER_DRAFT = "ytmdraft-SecondSecondSecondSe_";
const GONE_DRAFT = "ytmdraft-GoneGoneGoneGoneGone__";
const DRAFT_USER = `ytmdraft-user:${DRAFT}`;

function draftRow(id: string, title: string, gone = false) {
  return { id, title, createdAt: "2026-12-03T00:00:00.000Z", createdVia: "web_ui", createdOn: null, researchTopicId: null, titleUpdatedAt: null, deletedAt: gone ? "2026-12-03T01:00:00.000Z" : null, boundChannelId: null, boundAt: null };
}
const seedDrafts = () => replaceDraftChannelRows([draftRow(DRAFT, "Series pilot"), draftRow(OTHER_DRAFT, "Recipes pilot"), draftRow(GONE_DRAFT, "Deleted idea", true)]);

function errorCode(result: ToolResult): string | null {
  if (!result.isError) return null;
  const body = JSON.parse(result.content[0].text) as { error?: string | { code?: string }; code?: string };
  return typeof body.error === "string" ? body.error : (body.error?.code ?? body.code ?? null);
}

function recordingTree(reached: string[], prefix: string): unknown {
  return new Proxy(function () {}, {
    get: (_target, prop) => (prop === "then" ? undefined : recordingTree(reached, `${prefix}.${String(prop)}`)),
    apply: () => {
      reached.push(prefix);
      return Promise.resolve({});
    },
  });
}

// -- The open lists, exactly (default deny stays deliberate) ---------------------------------------------------------------------

// Stage 4 (DRAFT_CHANNEL_PLAN.md §7.5) opens the remaining production tools; the exact lists are pinned in draft-channels-production.test.ts.
// Here: every tool 3b opened is still open (a superset), and the YouTube and vidIQ tools are still closed.
test("stage 3b's review tools stay open for a draft; the YouTube and vidIQ tools stay closed", () => {
  const storyboard = ["create", "update", "get", "list", "submit", "reply", "attach_render"];
  const includesAll = (list: readonly string[], names: string[]) => names.every((name) => list.includes(name));
  assert.ok(includesAll(DRAFT_OPEN_PRODUCER_CHANNEL_TOOLS, ["agent_get_channel_workspace"]));
  assert.ok(includesAll(DRAFT_OPEN_PRODUCER_ONLY_TOOLS, ["producer_image_review_get", "producer_image_review_list", "producer_image_review_submit", "producer_image_review_withdraw", "producer_review_changes_check", "producer_wait"]));
  assert.ok(includesAll(DRAFT_OPEN_FACTORY_TOOLS, [...storyboard.map((t) => `factory_storyboard_${t}`), "factory_review_changes_check", "factory_wait"]));
  assert.ok(includesAll(DRAFT_OPEN_AGENT_TOOLS, ["agent_get_capabilities", "agent_get_channel_workspace", "channel_list", "agent_list_logical_paths", "agent_get_logical_path", ...storyboard.map((t) => `agent_storyboard_${t}`), "agent_review_changes_check", "agent_wait"]));
  for (const name of ["producer_upload_queue_add", "producer_video_thumbnail_replace", "producer_video_captions_add", "producer_video_metadata_update", "producer_vidiq_call"]) {
    assert.equal([...DRAFT_OPEN_PRODUCER_ONLY_TOOLS, ...DRAFT_OPEN_FACTORY_TOOLS, ...DRAFT_OPEN_AGENT_TOOLS].includes(name), false, name);
  }
});

// -- Producer -------------------------------------------------------------------------------------------------------------------

function producer(reached: string[]) {
  const explicit: Partial<ProducerSession> = {
    tokenId: "tok-producer",
    reverify: async () => {},
    resolveChannelUser: async (channelId) => {
      reached.push(`resolveChannelUser:${channelId}`);
      return null;
    },
    isActiveDraft: async (channelId) => channelId === DRAFT || channelId === OTHER_DRAFT,
    recordCall: async () => {},
    listChannels: async () => [],
  };
  const session = new Proxy(explicit, { get: (target, prop) => (prop in target ? target[prop as keyof ProducerSession] : recordingTree(reached, `session.${String(prop)}`)) }) as ProducerSession;
  const server = createMcpServer(new Proxy({}, { get: () => async () => (reached.push("core"), {}) }) as Parameters<typeof createMcpServer>[0], { connectionEnabled: true, producerSession: session });
  return (server as unknown as { _registeredTools: Tools })._registeredTools;
}

test("Producer: the open image-review and changes-check tools run for a draft through their own module only -- no connected-channel user is resolved", async () => {
  const reached: string[] = [];
  const tools = producer(reached);
  const calls: Array<[string, Record<string, unknown>, string]> = [
    ["producer_image_review_submit", { channelId: DRAFT, sceneId: "E01", imagePath: "03 Images/E01.png" }, "session.imageReviews.submit"],
    ["producer_image_review_list", { channelId: DRAFT }, "session.imageReviews.list"],
    ["producer_image_review_get", { channelId: DRAFT, imageId: "img_1" }, "session.imageReviews.get"],
    ["producer_image_review_withdraw", { channelId: DRAFT, imageId: "img_1" }, "session.imageReviews.withdraw"],
    ["producer_review_changes_check", { channelId: DRAFT, video: "V1" }, "session.reviewChanges.check"],
    // BL-295 (AC-SR-25a): the script reviews run for a draft through their own module only.
    ["producer_script_review_submit", { channelId: DRAFT, episodeId: "EP-01", source: { kind: "shot_cards", path: "c.json" } }, "session.scriptReviews.submit"],
    ["producer_script_review_list", { channelId: DRAFT }, "session.scriptReviews.list"],
    ["producer_script_review_get", { channelId: DRAFT, reviewId: "scr_1" }, "session.scriptReviews.get"],
    ["producer_script_review_withdraw", { channelId: DRAFT, reviewId: "scr_1" }, "session.scriptReviews.withdraw"],
    // BL-296 (AC-VC-13): the voice castings run for a draft through their own module only.
    ["producer_voice_casting_submit", { channelId: DRAFT, character: "PLAYER-A", variants: [{ audioPath: "a.mp3" }, { audioPath: "b.mp3" }] }, "session.voiceCastings.submit"],
    ["producer_voice_casting_list", { channelId: DRAFT }, "session.voiceCastings.list"],
    ["producer_voice_casting_get", { channelId: DRAFT, castingId: "vc_1" }, "session.voiceCastings.get"],
    ["producer_voice_casting_withdraw", { channelId: DRAFT, castingId: "vc_1" }, "session.voiceCastings.withdraw"],
  ];
  for (const [name, args, member] of calls) {
    const result = await tools[name].handler(args);
    assert.notEqual(errorCode(result), "CHANNEL_NOT_BOUND", name);
    assert.ok(reached.includes(member), `${name} reached ${member}`);
  }
  assert.equal(reached.some((r) => r.startsWith("resolveChannelUser")), false);
  assert.equal(reached.includes("core"), false, "no channel-agent core method (YouTube reads) was reached");
});

// -- Factory --------------------------------------------------------------------------------------------------------------------

function factory(reached: string[]) {
  const explicit: Partial<FactoryToolDeps> = { listChannels: async () => [], recordOutcome: async () => {}, assertMutationAllowed: async () => {} };
  const deps = new Proxy(explicit, { get: (target, prop) => (prop in target ? target[prop as keyof FactoryToolDeps] : recordingTree(reached, `deps.${String(prop)}`)) }) as FactoryToolDeps;
  const server = createFactoryMcpServer(deps, { connectionEnabled: true, session: { tokenId: "tok-factory", async reverify() {} } });
  return (server as unknown as { _registeredTools: Tools })._registeredTools;
}

test("Factory: the open storyboard and changes-check tools reach only their own deps for a draft", async () => {
  await seedDrafts(); // stage 4: an open Factory tool runs only for a draft active here (assertOpenToolDraftActive)
  const reached: string[] = [];
  const tools = factory(reached);
  const result = await tools.factory_storyboard_list.handler({ channelId: DRAFT });
  assert.notEqual(errorCode(result), "CHANNEL_NOT_BOUND");
  await tools.factory_storyboard_submit.handler({ channelId: DRAFT, storyboardId: "sb1" });
  await tools.factory_review_changes_check.handler({ channelId: DRAFT, video: "V1" });
  assert.ok(reached.includes("deps.storyboards.list") && reached.includes("deps.storyboards.submit") && reached.includes("deps.reviewChanges.check"), reached.join(", "));
  assert.deepEqual(reached.filter((r) => !r.startsWith("deps.storyboards.") && !r.startsWith("deps.reviewChanges.")), [], "no other factory dep (media, Gemini, live, plans, uploads) was reached");
});

// -- Channel worker on a draft token ---------------------------------------------------------------------------------------------

async function inSession<T>(channelId: string, userId: string, fn: (tools: Tools) => Promise<T>): Promise<T> {
  const server = createMcpServer(new Proxy({}, { get: () => async () => ({}) }) as Parameters<typeof createMcpServer>[0], { connectionEnabled: true, agentSession: { tokenId: `tok-${channelId}`, channelId, reverify: async () => {} } });
  const tools = (server as unknown as { _registeredTools: Tools })._registeredTools;
  return runInAgentSession({ tokenId: `tok-${channelId}`, channelId, userId }, () => fn(tools));
}

test("RISK-166 negatives: a draft worker's open tools cannot name another draft, a deleted draft or a real channel", async () => {
  await seedDrafts();
  await inSession(DRAFT, DRAFT_USER, async (tools) => {
    for (const other of [OTHER_DRAFT, GONE_DRAFT, "UCabcdefghijklmnopqrstuv"]) {
      const calls: Array<[string, Record<string, unknown>]> = [
        ["agent_storyboard_list", { channelId: other }],
        ["agent_storyboard_get", { channelId: other, storyboardId: "sb1" }],
        ["agent_storyboard_submit", { channelId: other, storyboardId: "sb1" }],
        ["agent_review_changes_check", { channelId: other, video: "V1" }],
      ];
      for (const [name, args] of calls) assert.equal(errorCode(await tools[name].handler(args)), "CHANNEL_NOT_ACTIVE", `${name} ${other}`);
    }
  });
  // A real channel's worker cannot name a draft either, on an open tool.
  await inSession("UC_DRAFT_TEST_REAL", "user-real", async (tools) => {
    assert.equal(errorCode(await tools.agent_storyboard_list.handler({ channelId: DRAFT })), "CHANNEL_NOT_ACTIVE");
  });
});

test("a draft worker's storyboard list runs for its own draft (the module answers; no folder here yet)", async () => {
  await seedDrafts();
  await inSession(DRAFT, DRAFT_USER, async (tools) => {
    const result = await tools.agent_storyboard_list.handler({ channelId: DRAFT });
    assert.equal(errorCode(result), null, result.content[0].text);
  });
});

// -- The wait tool's targets for a draft -----------------------------------------------------------------------------------------

test("the wait targets for a draft read only this computer's rows: an upload or a storyboard that does not exist is not_found; no gateway call", async () => {
  await seedDrafts();
  const before = JSON.stringify(await getGatewayTrafficLast24h());
  const wait = createProductionOperationWait();
  const codeOf = async (input: Record<string, unknown>) => {
    try {
      await wait.waitFor({ timeoutSeconds: 1, ...input }, { channelId: null });
      return "resolved";
    } catch (error) {
      return (error as { code?: string }).code ?? String(error);
    }
  };
  assert.equal(await codeOf({ target: "upload", id: "V1", channelId: DRAFT }), "not_found");
  assert.equal(await codeOf({ target: "storyboard_review", id: "sb-none", channelId: DRAFT }), "not_found");
  assert.equal(await codeOf({ target: "storyboard_render", id: "r-none", storyboardId: "sb-none", channelId: DRAFT }), "not_found");
  // A translation request lives in the change_drafts document (YouTube-only): read only, never created for a draft.
  assert.equal(await codeOf({ target: "translation_request", id: "tr-none", channelId: DRAFT }), "not_found");
  // The changes check accepted the draft and answered about its missing folder (package_no_workspace), which the wait reports as
  // target_unavailable -- as for a YouTube channel without a folder here.
  assert.equal(await codeOf({ target: "review_changes", id: "V1", channelId: DRAFT }), "target_unavailable");
  assert.equal(JSON.stringify(await getGatewayTrafficLast24h()), before);
});

// -- The Producer endpoint's real session wiring (no pre-check of its own in front of the module) ---------------------------------

test("Producer session deps: an active draft reaches the image-review and changes-check modules; a deleted draft is refused there", async () => {
  await seedDrafts();
  const deps = createProducerSessionDeps({ tokenId: "producer-token", reverify: async () => {}, noteRecorded: () => {} }, { reviewChanges: createProductionReviewChangesCheck });
  const codeOf = async (run: () => Promise<unknown>) => {
    try {
      await run();
      return "resolved";
    } catch (error) {
      return (error as { code?: string }).code ?? String(error);
    }
  };
  // The active draft has no folder on this computer: each module answers about the folder, i.e. it accepted the draft.
  assert.equal(await codeOf(() => deps.imageReviews.submit({ channelId: DRAFT, sceneId: "E01", imagePath: "03 Images/E01.png" })), "image_review_workspace_unavailable");
  assert.deepEqual(await deps.imageReviews.list({ channelId: DRAFT }), { images: [], pending: 0 });
  // BL-295 (AC-SR-25a): the script reviews accept the active draft too (no folder here) and refuse a deleted or unknown one.
  const scriptSubmit = (channelId: string) => deps.scriptReviews.submit({ channelId, episodeId: "EP-01", source: { kind: "shot_cards", path: "c.json" } });
  assert.equal(await codeOf(() => scriptSubmit(DRAFT)), "script_review_workspace_unavailable");
  assert.deepEqual(await deps.scriptReviews.list({ channelId: DRAFT }), { reviews: [], pending: 0 });
  for (const gone of [GONE_DRAFT, "ytmdraft-NotInTheRegistryAtAll_x"]) assert.equal(await codeOf(() => scriptSubmit(gone)), "CHANNEL_NOT_ACTIVE", gone);
  // BL-296 (AC-VC-13): the voice castings accept the active draft too (no folder here) and refuse a deleted or unknown one.
  const voiceSubmit = (channelId: string) => deps.voiceCastings.submit({ channelId, character: "PLAYER-A", variants: [{ audioPath: "a.mp3" }, { audioPath: "b.mp3" }] });
  assert.equal(await codeOf(() => voiceSubmit(DRAFT)), "voice_casting_workspace_unavailable");
  assert.deepEqual(await deps.voiceCastings.list({ channelId: DRAFT }), { castings: [], pending: 0 });
  for (const gone of [GONE_DRAFT, "ytmdraft-NotInTheRegistryAtAll_x"]) assert.equal(await codeOf(() => voiceSubmit(gone)), "CHANNEL_NOT_ACTIVE", gone);
  assert.equal(await codeOf(() => deps.reviewChanges!.check({ channelId: DRAFT, video: "V1" })), "package_no_workspace");
  for (const gone of [GONE_DRAFT, "ytmdraft-NotInTheRegistryAtAll_x"]) {
    assert.equal(await codeOf(() => deps.imageReviews.submit({ channelId: gone, sceneId: "E01", imagePath: "03 Images/E01.png" })), "CHANNEL_NOT_ACTIVE", gone);
    assert.equal(await codeOf(() => deps.reviewChanges!.check({ channelId: gone, video: "V1" })), "CHANNEL_NOT_ACTIVE", gone);
  }
});
