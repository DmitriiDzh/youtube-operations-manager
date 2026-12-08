import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { publishingPlanMoveYoutube } from "@/composition/publishing-plan-moves";
import { createBootstrapConfigStore } from "@/lib/bootstrap-config";
import { createChannelWorkspacesCore } from "@/lib/channel-workspaces";
import { createClipReviewsProducerCore } from "@/lib/clip-reviews";
import { appDataPaths, getGatewayTrafficLast24h, replaceDraftChannelRows, setChannelWorkspacePath } from "@/lib/db";
import { createGenerationPlansCore } from "@/lib/generation-plans";
import { createPublishingPlansAgentCore, createPublishingPlansProducerCore } from "@/lib/publishing-plans";
import { createVideoCostsServiceForProduction } from "@/lib/video-costs";
import { createVideoProjectsServiceForProduction } from "@/lib/video-projects";
import { createVoiceRegistryForProduction, type VoiceProviderPort } from "@/lib/voice-registry";

// BL-287 stage 4 (DRAFT_CHANNEL_PLAN.md §4.1 / §7.5; AC-DC-32; RISK-166). The remaining production surfaces on a draft, through each
// module's production wiring on this test process's own isolated database (the test runner moves app data to a temporary folder).
// Expected answers written by hand from the plan, negatives first: a deleted or unknown draft is refused by every module, even when its
// folder row is still stored (the registry decides, not the folder); an active draft works like a connected channel; a paid path never
// reaches its provider for a refused draft; a draft's weekly plan never reaches YouTube; nothing here reaches a gateway.

const RESPAWN = "ytmdraft-RespawnRespawnRespawn4";
const RECIPES = "ytmdraft-RecipesRecipesRecipes4";
const GONE = "ytmdraft-GoneGoneGoneGoneGone_4";
const UNKNOWN = "ytmdraft-NotInTheRegistryAtAl4";
const REFUSED = [GONE, UNKNOWN];

function draftRow(id: string, title: string, gone = false) {
  return { id, title, createdAt: "2026-12-03T00:00:00.000Z", createdVia: "web_ui", createdOn: null, researchTopicId: null, titleUpdatedAt: null, deletedAt: gone ? "2026-12-03T01:00:00.000Z" : null, boundChannelId: null, boundAt: null };
}

let prepared: Promise<{ respawn: string; gone: string }> | null = null;

/** Respawn and Recipes active, one deleted draft that still has a stored folder row; Respawn's folder is an existing `05 Respawn`. */
function prepare(): Promise<{ respawn: string; gone: string }> {
  prepared ??= (async () => {
    await replaceDraftChannelRows([draftRow(RESPAWN, "Respawn"), draftRow(RECIPES, "Recipes"), draftRow(GONE, "Deleted idea", true)]);
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "draft-production-")));
    const respawn = path.join(root, "05 Respawn");
    const gone = path.join(root, "06 Gone");
    await mkdir(path.join(respawn, "01 Scripts"), { recursive: true });
    await mkdir(gone, { recursive: true });
    const { deviceId } = await createBootstrapConfigStore(appDataPaths.bootstrapConfigPath).ensureExists();
    await setChannelWorkspacePath(deviceId, RESPAWN, respawn);
    await setChannelWorkspacePath(deviceId, GONE, gone);
    return { respawn, gone };
  })();
  return prepared;
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  return "resolved";
}

// -- The folder: a draft's workspace exists only while the draft is active --------------------------------------------------------

test("RISK-166: a deleted or unknown draft has no workspace even with a stored folder row; the active draft has its folder", async () => {
  const { respawn } = await prepare();
  const workspaces = createChannelWorkspacesCore();
  for (const id of [GONE, UNKNOWN, GONE.toUpperCase(), "ytmdraft-x"]) assert.deepEqual(await workspaces.getWorkspace({ channelId: id }), { configured: false }, id);
  assert.deepEqual(await workspaces.getWorkspace({ channelId: RESPAWN }), { configured: true, path: respawn });
});

// -- Video numbers (ADR 0040) -----------------------------------------------------------------------------------------------------

test("video numbers: a refused draft gets none; the active draft gets V1 in its own folder; its list is its own", async () => {
  const { respawn, gone } = await prepare();
  const videos = createVideoProjectsServiceForProduction();
  for (const id of [...REFUSED, RECIPES]) {
    assert.equal(await code(videos.createVideo({ channelId: id, workingTitle: "Pilot" })), "video_workspace_unavailable", id);
  }
  assert.deepEqual(await readdir(gone), [], "nothing was created in the deleted draft's folder");
  const { video } = await videos.createVideo({ channelId: RESPAWN, workingTitle: "Pilot 1" });
  assert.equal(video.video, "V1");
  assert.equal(video.channelId, RESPAWN);
  const listed = await videos.listVideos({ channelId: RESPAWN });
  assert.deepEqual(listed.videos.map((v) => v.video), ["V1"]);
  // The number is reserved here (the factory makes the `MMDD V1` folder in 05 Respawn); the folder itself is untouched.
  assert.deepEqual(await readdir(respawn), ["01 Scripts"]);
  assert.equal(await code(videos.listVideos({ channelId: GONE })), "video_workspace_unavailable");
});

// -- Costs ------------------------------------------------------------------------------------------------------------------------

test("video costs: a refused draft is refused; the active draft has a (still empty) cost summary", async () => {
  await prepare();
  const costs = createVideoCostsServiceForProduction();
  for (const id of REFUSED) assert.equal(await code(costs.summary({ channelId: id })), "video_costs_unavailable", id);
  const summary = await costs.summary({ channelId: RESPAWN });
  assert.equal(summary.channelId, RESPAWN);
  assert.deepEqual(summary.videos, []);
});

// -- Generation plans (music and the rest) ----------------------------------------------------------------------------------------

test("generation plans: a refused draft cannot hold a plan; the active draft's plan is created and listed under it only", async () => {
  await prepare();
  const plans = createGenerationPlansCore();
  const base = { title: "Respawn theme", stages: [{ stageId: "gen", title: "Gen", kind: "in_app" as const }, { stageId: "owner_review", title: "Review", kind: "owner_review" as const }], items: [{ itemKey: "M/1", targetCount: 1 }] };
  for (const id of REFUSED) {
    await assert.rejects(plans.createPlan({ ...base, planId: `P-${id.slice(-4)}-x`, channelId: id }, "factory"), (e: unknown) => (e as { code?: string }).code === "plan_invalid" && /not connected/.test((e as Error).message), id);
  }
  const plan = await plans.createPlan({ ...base, planId: "P-respawn-theme", channelId: RESPAWN }, "factory");
  assert.equal(plan.plan.channelId, RESPAWN);
  assert.deepEqual((await plans.listPlans({ channelId: RESPAWN })).map((p) => p.plan.planId), ["P-respawn-theme"]);
  assert.deepEqual(await plans.listPlans({ channelId: RECIPES }), []);
});

// -- Clip reviews -----------------------------------------------------------------------------------------------------------------

test("clip reviews: a refused draft answers CHANNEL_NOT_ACTIVE; the active draft is accepted (its list, a submit reaches the file check)", async () => {
  await prepare();
  const clips = createClipReviewsProducerCore();
  for (const id of REFUSED) {
    assert.equal(await code(clips.list({ channelId: id })), "CHANNEL_NOT_ACTIVE", id);
    assert.equal(await code(clips.submit({ channelId: id, sceneId: "E01", clipPath: "04 Clips/E01.mp4", note: "first cut" }, { tokenId: "tok" })), "CHANNEL_NOT_ACTIVE", id);
  }
  const listed = await clips.list({ channelId: RESPAWN });
  assert.deepEqual(listed.clips, []);
  const submitted = await code(clips.submit({ channelId: RESPAWN, sceneId: "E01", clipPath: "04 Clips/E01.mp4", note: "first cut" }, { tokenId: "tok" }));
  assert.notEqual(submitted, "CHANNEL_NOT_ACTIVE", "the draft passed the channel check; only the missing clip file refuses it");
});

// -- Weekly plan and week template (owner TG 5373: as drafts, no YouTube dates) ----------------------------------------------------

test("weekly plan: a refused draft has none; the active draft's plan is saved and read; its YouTube move refuses before any read", async () => {
  await prepare();
  const agent = createPublishingPlansAgentCore();
  const slots = [{ slotId: "L", date: "2030-12-03", publishAt: "2030-12-03T18:00" }];
  for (const id of REFUSED) {
    assert.equal(await code(agent.save({ channelId: id, weekStart: "2030-12-02", timeZone: "Europe/Berlin", slots }, "factory")), "publishing_plan_channel_unavailable", id);
    assert.equal(await code(agent.list({ channelId: id })), "publishing_plan_channel_unavailable", id);
  }
  const before = JSON.stringify(await getGatewayTrafficLast24h());
  const saved = await agent.save({ channelId: RESPAWN, weekStart: "2030-12-02", timeZone: "Europe/Berlin", slots }, "factory");
  assert.equal(saved.plan.channelId, RESPAWN);
  assert.deepEqual((await agent.get({ channelId: RESPAWN, weekStart: "2030-12-02" })).plan.slots.map((s) => s.slotId), ["L"]);
  // The week template read works for the draft (none yet) through the Producer's surface.
  const template = await createPublishingPlansProducerCore().templateGet(RESPAWN);
  assert.ok(template !== undefined);
  // The plan's YouTube side (owner and Producer moves) refuses a draft before it reads or writes anything.
  const youtube = publishingPlanMoveYoutube();
  assert.equal(await code(youtube.precheck(RESPAWN, "dQw4w9WgXcQ")), "CHANNEL_NOT_BOUND");
  assert.equal(await code(youtube.write(RESPAWN, "dQw4w9WgXcQ", "L", "2030-12-03T17:00:00.000Z", "owner")), "CHANNEL_NOT_BOUND");
  assert.equal(JSON.stringify(await getGatewayTrafficLast24h()), before, "no gateway call");
});

// -- Voices (a paid design) ---------------------------------------------------------------------------------------------------------

test("voices: a refused draft's design never reaches the provider (nothing paid); the active draft's design does, into its folder", async () => {
  const { respawn } = await prepare();
  const called: string[] = [];
  const provider: VoiceProviderPort = {
    async design(input) {
      called.push(input.channelId);
      return { previews: [{ audio: { data: Buffer.from("ID3 test"), extension: "mp3", mimeType: "audio/mpeg" } } as never], model: null };
    },
    async save() {
      return { providerVoiceId: "pv" };
    },
  };
  const registry = createVoiceRegistryForProduction({ elevenlabs: provider });
  const design = (channelId: string) => registry.design({ channelId, provider: "elevenlabs", name: `Narrator ${channelId.slice(-2)}`, description: "adult narrator, calm and warm, clear neutral English" }, "factory");
  for (const id of REFUSED) assert.equal(await code(design(id)), "voice_registry_unavailable", id);
  assert.deepEqual(called, [], "the provider (a paid design) was never called for a refused draft");
  const designed = await code(design(RESPAWN));
  assert.deepEqual(called, [RESPAWN], `the active draft's design reached the provider (${designed})`);
  assert.ok((await readdir(path.join(respawn, "99 Data Exchange", "From YTM", "elevenlabs", "voices"))).length >= 1, "its previews are in 05 Respawn");
});

// -- The production ports are draft-aware through the one rule (no copy of it) ---------------------------------------------------------

test("every stage-4 module's connected-here port goes through draft-channels.isChannelAvailableHere", async () => {
  const files = [
    "src/lib/clip-reviews/index.ts",
    "src/lib/gemini-media/index.ts",
    "src/lib/elevenlabs-speech/index.ts",
    "src/lib/generation-plans/index.ts",
    "src/lib/video-projects/index.ts",
    "src/lib/video-costs/index.ts",
    "src/lib/publishing-plans/index.ts",
    "src/lib/media-jobs-pool/index.ts",
    "src/app/api/media-generation/shared.ts",
    "src/app/api/mcp/factory-media-deps.ts",
  ];
  for (const file of files) {
    const text = await readFile(path.join(process.cwd(), file), "utf8");
    assert.match(text, /isChannelAvailableHere\(/, file);
  }
  // The runtime test still books only to a connected channel (closed for drafts on purpose).
  const deps = await readFile(path.join(process.cwd(), "src/app/api/mcp/factory-media-deps.ts"), "utf8");
  const runtimeTest = deps.slice(deps.indexOf("testRuntime:"), deps.indexOf("setActiveRuntime:"));
  assert.doesNotMatch(runtimeTest, /isChannelAvailableHere/);
});
