import assert from "node:assert/strict";
import test from "node:test";
import { runInAgentSession } from "@/lib/agent-session";
import { getGatewayTrafficLast24h, replaceDraftChannelRows } from "@/lib/db";
import { createFactoryMcpServer, FACTORY_TOOL_NAMES, type FactoryToolDeps } from "./factory-server";
import { DRAFT_OPEN_AGENT_TOOLS, DRAFT_OPEN_FACTORY_TOOLS, DRAFT_OPEN_PRODUCER_CHANNEL_TOOLS, DRAFT_OPEN_PRODUCER_ONLY_TOOLS } from "./draft-tools";
import { createMcpServer, type ProducerSession } from "./server";

// BL-287 stage 4 (DRAFT_CHANNEL_PLAN.md §4.1 / §7.5; ADR 0079 §3, §9; RISK-166): the remaining production tools on a draft. Expected
// answers written by hand from the plan, negatives first: exactly these tools are open for a draft on each endpoint (every other one
// still answers CHANNEL_NOT_BOUND -- draft-channels.test.ts sweeps the closed lists); an open tool naming a deleted or unknown draft
// answers CHANNEL_NOT_ACTIVE before its handler; an open tool reaches only its own production dependency (never live, channel
// translations / branding, coverage, release folders or uploads); a draft worker's open tools cannot name another draft or a channel.

type ToolResult = { isError?: boolean; content: Array<{ text: string }> };
type Tools = Record<string, { handler: (args: unknown) => Promise<ToolResult> }>;

const DRAFT = "ytmdraft-ProdProdProdProdProdPr";
const OTHER_DRAFT = "ytmdraft-OtherOtherOtherOtherO";
const GONE_DRAFT = "ytmdraft-GoneGoneGoneGoneGoneG";
const UNKNOWN_DRAFT = "ytmdraft-NotInTheRegistryAtAlX";
const DRAFT_USER = `ytmdraft-user:${DRAFT}`;

function draftRow(id: string, title: string, gone = false) {
  return { id, title, createdAt: "2026-12-03T00:00:00.000Z", createdVia: "web_ui", createdOn: null, researchTopicId: null, titleUpdatedAt: null, deletedAt: gone ? "2026-12-03T01:00:00.000Z" : null, boundChannelId: null, boundAt: null };
}
const seedDrafts = () => replaceDraftChannelRows([draftRow(DRAFT, "Respawn"), draftRow(OTHER_DRAFT, "Recipes"), draftRow(GONE_DRAFT, "Deleted idea", true)]);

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

const PLAN = ["create", "import", "update", "close", "get", "list", "todo", "report", "run_stage", "rerun", "clone_group", "request_recheck", "withdraw_recheck"];
const STAGE4_FACTORY = [
  ...PLAN.map((t) => `factory_plan_${t}`),
  "factory_gemini_create_job",
  "factory_gemini_get_job",
  "factory_gemini_get_status",
  "factory_speech_create_job",
  "factory_speech_get_job",
  "factory_speech_get_status",
  "factory_music_create_job",
  "factory_sfx_create_job",
  "factory_voice_list",
  "factory_voice_design",
  "factory_voice_pick",
  "factory_voice_update",
  "factory_media_start_session",
  "factory_media_get_session",
  "factory_media_stop_session",
  "factory_media_create_job",
  "factory_media_get_job",
  "factory_media_cancel_job",
  "factory_jobs_list",
  "factory_video_create",
  "factory_video_list",
  "factory_video_get_cost",
  "factory_publishing_plan_get",
  "factory_publishing_plan_list",
  "factory_publishing_plan_save",
  "factory_publishing_template_get",
];
const STAGE4_AGENT = [
  ...PLAN.map((t) => `agent_plan_${t}`),
  "agent_list_generation_plans",
  "agent_get_generation_plan",
  "agent_gemini_create_job",
  "agent_gemini_get_job",
  "agent_gemini_get_status",
  "agent_speech_create_job",
  "agent_speech_get_job",
  "agent_speech_get_status",
  "agent_voice_list",
  "agent_factory_start_session",
  "agent_factory_get_session",
  "agent_factory_stop_session",
  "agent_factory_create_job",
  "agent_factory_get_job",
  "agent_factory_cancel_job",
  "agent_jobs_list",
  "agent_video_create",
  "agent_video_list",
  "agent_video_get_cost",
  "agent_publishing_plan_get",
  "agent_publishing_plan_list",
  "agent_publishing_plan_save",
  "agent_publishing_template_get",
];
const STAGE4_PRODUCER_ONLY = [
  "producer_clip_review_submit",
  "producer_clip_review_list",
  "producer_clip_review_get",
  "producer_clip_review_withdraw",
  "producer_publishing_plan_get",
  "producer_publishing_plan_list",
  "producer_week_template_get",
  "producer_week_template_propose",
];
// BL-295 (SCRIPT_SHOT_REVIEW_PLAN.md §2, AC-SR-25a): the script-by-shot reviews work on an active draft as image review does.
const BL295_PRODUCER_ONLY = ["producer_script_review_submit", "producer_script_review_list", "producer_script_review_get", "producer_script_review_withdraw"];
// BL-296 (VOICE_CASTING_REVIEW_PLAN.md §2, AC-VC-13): the voice castings work on an active draft as image review does.
const BL296_PRODUCER_ONLY = ["producer_voice_casting_submit", "producer_voice_casting_list", "producer_voice_casting_get", "producer_voice_casting_withdraw"];
const STORYBOARD = ["create", "update", "get", "list", "submit", "reply", "attach_render"];

// -- The open lists, exactly ------------------------------------------------------------------------------------------------------

test("stage 4 opens exactly these tools for a draft on each endpoint", () => {
  assert.deepEqual([...DRAFT_OPEN_PRODUCER_CHANNEL_TOOLS].sort(), ["agent_get_channel_workspace", "agent_get_generation_plan", "agent_list_generation_plans"]);
  assert.deepEqual(
    [...DRAFT_OPEN_PRODUCER_ONLY_TOOLS].sort(),
    ["producer_image_review_get", "producer_image_review_list", "producer_image_review_submit", "producer_image_review_withdraw", "producer_review_changes_check", "producer_wait", ...STAGE4_PRODUCER_ONLY, ...BL295_PRODUCER_ONLY, ...BL296_PRODUCER_ONLY].sort()
  );
  assert.deepEqual([...DRAFT_OPEN_FACTORY_TOOLS].sort(), [...STORYBOARD.map((t) => `factory_storyboard_${t}`), "factory_review_changes_check", "factory_wait", ...STAGE4_FACTORY].sort());
  assert.deepEqual(
    [...DRAFT_OPEN_AGENT_TOOLS].sort(),
    ["agent_get_capabilities", "agent_get_channel_workspace", "channel_list", "agent_list_logical_paths", "agent_get_logical_path", ...STORYBOARD.map((t) => `agent_storyboard_${t}`), "agent_review_changes_check", "agent_wait", ...STAGE4_AGENT].sort()
  );
  // Every name is a real tool of its endpoint (a typo would open nothing and close nothing).
  for (const name of DRAFT_OPEN_FACTORY_TOOLS) assert.ok((FACTORY_TOOL_NAMES as readonly string[]).includes(name), name);
});

test("still closed for a draft: the YouTube side and the tools that act outside the draft's own production", () => {
  const open = [...DRAFT_OPEN_PRODUCER_CHANNEL_TOOLS, ...DRAFT_OPEN_PRODUCER_ONLY_TOOLS, ...DRAFT_OPEN_FACTORY_TOOLS, ...DRAFT_OPEN_AGENT_TOOLS];
  for (const name of [
    "factory_plan_move", // moves a plan to another channel
    "factory_publishing_coverage", // YouTube copy and uploads
    "agent_publishing_coverage",
    "factory_release_recode", // publishing's upload records
    "factory_release_folder_rename",
    "factory_media_test_runtime", // books to a connected channel
    "factory_channel_save_branding",
    "factory_channel_save_localizations",
    "factory_live_map_sources",
    "producer_publishing_plan_move_slot", // can move a date on YouTube
    "producer_upload_queue_add",
    "producer_upload_queue_move",
    "producer_video_metadata_update",
    "producer_video_thumbnail_replace",
    "producer_video_captions_add",
    "producer_video_playlists",
    "producer_vidiq_call",
    "agent_get_publishing_calendar",
    "agent_request_media_session", // the owner-approved Phase 14 path stays as it is
    "agent_create_media_job",
  ]) {
    assert.equal(open.includes(name), false, name);
  }
});

// -- Factory --------------------------------------------------------------------------------------------------------------------

function factory(reached: string[]) {
  const explicit: Partial<FactoryToolDeps> = { listChannels: async () => [], recordOutcome: async () => {}, assertMutationAllowed: async () => {} };
  const deps = new Proxy(explicit, { get: (target, prop) => (prop in target ? target[prop as keyof FactoryToolDeps] : recordingTree(reached, `deps.${String(prop)}`)) }) as FactoryToolDeps;
  const server = createFactoryMcpServer(deps, { connectionEnabled: true, session: { tokenId: "tok-factory", async reverify() {} } });
  return (server as unknown as { _registeredTools: Tools })._registeredTools;
}

test("RISK-166 (Factory): every stage-4 tool naming a deleted or unknown draft answers CHANNEL_NOT_ACTIVE before anything runs", async () => {
  await seedDrafts();
  const reached: string[] = [];
  const tools = factory(reached);
  for (const name of STAGE4_FACTORY) {
    for (const gone of [GONE_DRAFT, UNKNOWN_DRAFT]) {
      assert.equal(errorCode(await tools[name].handler({ channelId: gone })), "CHANNEL_NOT_ACTIVE", `${name} ${gone}`);
    }
  }
  assert.deepEqual(reached, [], "no factory dep was reached");
});

test("Factory: a stage-4 tool for the active draft passes the gate and reaches only its own production dependency", async () => {
  await seedDrafts();
  const allowed = ["deps.plans.", "deps.gemini.", "deps.speech.", "deps.voices.", "deps.media.", "deps.jobs.", "deps.videos.", "deps.publishingPlans.", "deps.videoProjects.", "deps.videoCosts."];
  const before = JSON.stringify(await getGatewayTrafficLast24h());
  for (const name of STAGE4_FACTORY) {
    const reached: string[] = [];
    const tools = factory(reached);
    const result = await tools[name].handler({ channelId: DRAFT });
    assert.notEqual(errorCode(result), "CHANNEL_NOT_BOUND", name);
    assert.notEqual(errorCode(result), "CHANNEL_NOT_ACTIVE", name);
    for (const member of reached) assert.ok(allowed.some((prefix) => member.startsWith(prefix)), `${name} reached ${member}`);
  }
  assert.equal(JSON.stringify(await getGatewayTrafficLast24h()), before, "no gateway call");
});

test("Factory: the closed tools still answer CHANNEL_NOT_BOUND for the active draft, the plan move in either direction", async () => {
  await seedDrafts();
  const reached: string[] = [];
  const tools = factory(reached);
  for (const name of ["factory_publishing_coverage", "factory_release_recode", "factory_release_folder_rename", "factory_media_test_runtime", "factory_channel_save_branding", "factory_live_map_sources"]) {
    assert.equal(errorCode(await tools[name].handler({ channelId: DRAFT })), "CHANNEL_NOT_BOUND", name);
  }
  // The tool's real input shape is { planId, channelId (the destination) } (strict). The destination side is refused here by the gate;
  // a draft SOURCE plan (only a planId names it) is refused by the plans core itself (generation-plans/services.test.ts, BL-287 fix 1).
  assert.equal(errorCode(await tools.factory_plan_move.handler({ planId: "p1", channelId: DRAFT })), "CHANNEL_NOT_BOUND");
  assert.deepEqual(reached, []);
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

test("RISK-166 (Producer): a stage-4 tool naming a deleted or unknown draft answers CHANNEL_NOT_ACTIVE; nothing is reached", async () => {
  const reached: string[] = [];
  const tools = producer(reached);
  const argsOf = (channelId: string): Array<[string, Record<string, unknown>]> => [
    ["producer_clip_review_submit", { channelId, sceneId: "E01", clipPath: "04 Clips/E01.mp4", note: "cut" }],
    ["producer_clip_review_list", { channelId }],
    ["producer_clip_review_get", { channelId, clipId: "c1" }],
    ["producer_clip_review_withdraw", { channelId, clipId: "c1" }],
    ["producer_publishing_plan_get", { channelId, weekStart: "2026-12-07" }],
    ["producer_publishing_plan_list", { channelId }],
    ["producer_week_template_get", { channelId }],
    ["producer_week_template_propose", { channelId, template: {} }],
    ["agent_list_generation_plans", { channelId }],
    ["agent_get_generation_plan", { channelId, planId: "P-1" }],
  ];
  for (const gone of [GONE_DRAFT, UNKNOWN_DRAFT]) {
    for (const [name, args] of argsOf(gone)) assert.equal(errorCode(await tools[name].handler(args)), "CHANNEL_NOT_ACTIVE", `${name} ${gone}`);
  }
  assert.deepEqual(reached, []);
});

test("Producer: the stage-4 tools run for the active draft through their own surface -- no connected-channel user, no YouTube read", async () => {
  const reached: string[] = [];
  const tools = producer(reached);
  const calls: Array<[string, Record<string, unknown>, string]> = [
    ["producer_clip_review_submit", { channelId: DRAFT, sceneId: "E01", clipPath: "04 Clips/E01.mp4", note: "cut" }, "session.clipReviews.submit"],
    ["producer_clip_review_list", { channelId: DRAFT }, "session.clipReviews.list"],
    ["producer_clip_review_get", { channelId: DRAFT, clipId: "c1" }, "session.clipReviews.get"],
    ["producer_clip_review_withdraw", { channelId: DRAFT, clipId: "c1" }, "session.clipReviews.withdraw"],
    ["producer_publishing_plan_get", { channelId: DRAFT, weekStart: "2026-12-07" }, "session.plans.get"],
    ["producer_publishing_plan_list", { channelId: DRAFT }, "session.plans.list"],
    ["producer_week_template_get", { channelId: DRAFT }, "session.plans.templateGet"],
  ];
  for (const [name, args, member] of calls) {
    const result = await tools[name].handler(args);
    assert.notEqual(errorCode(result), "CHANNEL_NOT_BOUND", name);
    assert.notEqual(errorCode(result), "CHANNEL_NOT_ACTIVE", name);
    assert.ok(reached.includes(member), `${name} reached ${member}: ${reached.join(", ")}`);
  }
  // The Producer's per-channel plan reads run under the draft's agent user (never a connected channel's Google user).
  const plans = await tools.agent_list_generation_plans.handler({ channelId: DRAFT });
  assert.notEqual(errorCode(plans), "CHANNEL_NOT_BOUND");
  assert.notEqual(errorCode(plans), "CHANNEL_NOT_ACTIVE");
  assert.equal(reached.some((r) => r.startsWith("resolveChannelUser")), false);
  // The slot move stays closed (it can move a date on YouTube).
  assert.equal(errorCode(await tools.producer_publishing_plan_move_slot.handler({ channelId: DRAFT, slotId: "L", contentHash: "x", toWeekStart: "2026-12-07", date: "2026-12-08", publishAt: "2026-12-08T18:00" })), "CHANNEL_NOT_BOUND");
});

// -- Channel worker on a draft token ---------------------------------------------------------------------------------------------

async function inSession<T>(channelId: string, userId: string, fn: (tools: Tools) => Promise<T>): Promise<T> {
  const server = createMcpServer(new Proxy({}, { get: () => async () => ({}) }) as Parameters<typeof createMcpServer>[0], { connectionEnabled: true, agentSession: { tokenId: `tok-${channelId}`, channelId, reverify: async () => {} } });
  const tools = (server as unknown as { _registeredTools: Tools })._registeredTools;
  return runInAgentSession({ tokenId: `tok-${channelId}`, channelId, userId }, () => fn(tools));
}

test("RISK-166 (worker): a draft worker's stage-4 tools cannot name another draft, a deleted draft or a real channel", async () => {
  await seedDrafts();
  await inSession(DRAFT, DRAFT_USER, async (tools) => {
    // Every name on the worker's open list is a real tool of a draft session (a typo would open nothing).
    for (const name of DRAFT_OPEN_AGENT_TOOLS) assert.ok(name in tools, name);
    for (const other of [OTHER_DRAFT, GONE_DRAFT, "UCabcdefghijklmnopqrstuv"]) {
      const calls: Array<[string, Record<string, unknown>]> = [
        ["agent_plan_list", { channelId: other }],
        ["agent_video_list", { channelId: other }],
        ["agent_video_create", { channelId: other }],
        ["agent_video_get_cost", { channelId: other, video: "V1" }],
        ["agent_publishing_plan_list", { channelId: other }],
        ["agent_publishing_template_get", { channelId: other }],
        ["agent_voice_list", { channelId: other }],
        ["agent_jobs_list", { channelId: other }],
      ];
      for (const [name, args] of calls) assert.equal(errorCode(await tools[name].handler(args)), "CHANNEL_NOT_ACTIVE", `${name} ${other}`);
    }
  });
  // A real channel's worker cannot name a draft on an open tool either.
  await inSession("UC_DRAFT_TEST_REAL", "user-real", async (tools) => {
    assert.equal(errorCode(await tools.agent_video_list.handler({ channelId: DRAFT })), "CHANNEL_NOT_ACTIVE");
  });
});
