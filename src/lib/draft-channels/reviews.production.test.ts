import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { deflateSync } from "node:zlib";
import { createBootstrapConfigStore } from "@/lib/bootstrap-config";
import { createImageReviewsOwnerCore, createImageReviewsProducerCore } from "@/lib/image-reviews";
import { appDataPaths, getGatewayTrafficLast24h, replaceDraftChannelRows, setChannelWorkspacePath } from "@/lib/db";
import { createPackageReviewsOwnerCore, readOwnerReviewState } from "@/lib/package-reviews";
import { channelExpectationsFor, ownerReviewGateFor } from "@/lib/publishing";
import { createPackageScan, type PackageScanDeps } from "@/lib/publishing/package-scan";
import { createStoryboardsServiceForProduction } from "@/lib/storyboards";
import { isChannelAvailableHere, withActiveDraftIds } from "./active";

// BL-287 stage 3b (DRAFT_CHANNEL_PLAN.md §7.4; AC-DC-28, AC-DC-29, AC-DC-54; RISK-166). The production wiring of the three reviews on
// this test process's own isolated database (the test runner moves app data to a temporary folder). Expected answers are written by
// hand from the plan, negatives first: a draft is "available here" only while it is active in this computer's registry; another
// draft, a deleted one or an unknown one is refused by each review module; a draft's package is checked without the YouTube
// channel's settings and always waits for the owner; nothing here reaches a gateway.

const RESPAWN = "ytmdraft-RespawnRespawnRespawn_";
const RECIPES = "ytmdraft-RecipesRecipesRecipes_";
const GONE = "ytmdraft-GoneGoneGoneGoneGone__";
const UNKNOWN = "ytmdraft-NotInTheRegistryAtAll_";

function draftRow(id: string, title: string, gone = false) {
  return { id, title, createdAt: "2026-12-03T00:00:00.000Z", createdVia: "web_ui", createdOn: null, researchTopicId: null, titleUpdatedAt: null, deletedAt: gone ? "2026-12-03T01:00:00.000Z" : null, boundChannelId: null, boundAt: null };
}

/** A PNG of `side` x `side` pixels (one grey colour), so the image review's own probe reads a real image. */
function png(side: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const b of bytes) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header[8] = 8; // bit depth
  header[9] = 0; // greyscale
  const rows = Buffer.alloc(side * (side + 1), 0x80);
  for (let y = 0; y < side; y += 1) rows[y * (side + 1)] = 0; // filter byte of each row
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

let prepared: Promise<{ respawn: string }> | null = null;

/** The registry (Respawn and Recipes active, one deleted draft) and Respawn's folder `05 Respawn` with a still and four keyframes. */
function prepare(): Promise<{ respawn: string }> {
  prepared ??= (async () => {
    await replaceDraftChannelRows([draftRow(RESPAWN, "Respawn"), draftRow(RECIPES, "Recipes"), draftRow(GONE, "Deleted idea", true)]);
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "draft-reviews-")));
    const respawn = path.join(root, "05 Respawn");
    const stills = path.join(respawn, "03 Images", "Scenes", "E01");
    const keys = path.join(respawn, "99 Data Exchange", "Sent to YTM", "SB-01");
    await mkdir(stills, { recursive: true });
    await mkdir(keys, { recursive: true });
    await writeFile(path.join(stills, "E01_hero.png"), png(64));
    for (const id of ["K0", "K1"]) await writeFile(path.join(keys, `${id}.jpg`), `respawn ${id}`);
    const { deviceId } = await createBootstrapConfigStore(appDataPaths.bootstrapConfigPath).ensureExists();
    await setChannelWorkspacePath(deviceId, RESPAWN, respawn);
    // A deleted draft keeps its stored folder row: the module must refuse it anyway (the registry decides, not the folder).
    await setChannelWorkspacePath(deviceId, GONE, root);
    return { respawn };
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

// -- The one rule (draft-channels.isChannelAvailableHere) ---------------------------------------------------------------------------

test("negatives: a deleted, unknown or malformed draft is never available here, and the connected-channel check is never asked for it", async () => {
  await prepare();
  const asked: string[] = [];
  const connected = async (id: string) => (asked.push(id), true);
  for (const id of [GONE, UNKNOWN, "ytmdraft-x", "YTMDRAFT-RespawnRespawnRespawn_", ` ${RESPAWN}`]) {
    assert.equal(await isChannelAvailableHere(id, connected), false, id);
  }
  assert.deepEqual(asked, [], "a draft-looking id is decided by the registry alone");
  assert.equal(await isChannelAvailableHere(RESPAWN, connected), true);
  assert.equal(await isChannelAvailableHere("UCabcdefghijklmnopqrstuv", connected), true);
  assert.deepEqual(asked, ["UCabcdefghijklmnopqrstuv"], "a real id still goes to the connected-channel check");
  assert.deepEqual(await withActiveDraftIds(["UC_real", RECIPES]), ["UC_real", RECIPES, RESPAWN], "the active drafts follow, once each; the deleted one never");
});

// -- Image review (AC-DC-29) ---------------------------------------------------------------------------------------------------------

test("AC-DC-29 negatives: the Producer cannot submit an image for a deleted or unknown draft, nor for a draft without a folder here", async () => {
  await prepare();
  const producer = createImageReviewsProducerCore();
  const input = (channelId: string) => ({ channelId, sceneId: "E01", imagePath: "03 Images/Scenes/E01/E01_hero.png" });
  assert.equal(await code(producer.submit(input(GONE), { tokenId: "tok" })), "CHANNEL_NOT_ACTIVE");
  assert.equal(await code(producer.submit(input(UNKNOWN), { tokenId: "tok" })), "CHANNEL_NOT_ACTIVE");
  assert.equal(await code(producer.submit(input(RECIPES), { tokenId: "tok" })), "image_review_workspace_unavailable");
  assert.equal(await code(producer.list({ channelId: GONE })), "CHANNEL_NOT_ACTIVE");
});

test("AC-DC-29: an image of the Respawn draft goes to the owner under the draft id, and only there; his decision is stored; no gateway call", async () => {
  await prepare();
  const before = JSON.stringify(await getGatewayTrafficLast24h());
  const producer = createImageReviewsProducerCore();
  const { image } = await producer.submit({ channelId: RESPAWN, sceneId: "E01", imagePath: "03 Images/Scenes/E01/E01_hero.png", requestId: "respawn-e01" }, { tokenId: "tok" });
  assert.equal(image.channelId, RESPAWN);
  assert.equal(image.status, "pending");
  // Another draft does not see it, through either surface.
  assert.deepEqual((await producer.list({ channelId: RECIPES })).images, []);
  const owner = createImageReviewsOwnerCore();
  assert.deepEqual((await owner.ownerList(RECIPES)).images, []);
  assert.equal(await code(producer.get({ channelId: RECIPES, imageId: image.imageId })), "image_review_not_found");
  // The owner sees it on the draft and approves it.
  assert.deepEqual((await owner.ownerList(RESPAWN)).images.map((i) => [i.imageId, i.status]), [[image.imageId, "pending"]]);
  await owner.decide(RESPAWN, image.imageId, { action: "approve" }, "owner-user");
  assert.equal((await producer.get({ channelId: RESPAWN, imageId: image.imageId })).image.status, "approved");
  assert.equal(JSON.stringify(await getGatewayTrafficLast24h()), before, "no YouTube (or any gateway) call");
});

// -- Storyboards (AC-DC-29) ----------------------------------------------------------------------------------------------------------

const storyboard = (channelId: string) => ({
  channelId,
  storyboardId: "respawn-sb1",
  title: "Respawn opening",
  loop: false,
  keyframes: ["K0", "K1"].map((id) => ({ id, file: `Sent to YTM/SB-01/${id}.jpg`, caption: null })),
  segments: [{ id: "S1", fromKeyframeId: "K0", toKeyframeId: "K1", action: "the hero stands up", durationSeconds: 5 }],
  props: [],
  notes: "pilot episode, first shot",
});

test("AC-DC-29 negatives: no storyboard for a deleted or unknown draft, nor for a draft without a folder here", async () => {
  await prepare();
  const service = createStoryboardsServiceForProduction();
  assert.equal(await code(service.create(storyboard(GONE))), "storyboard_channel_unavailable");
  assert.equal(await code(service.create(storyboard(UNKNOWN))), "storyboard_channel_unavailable");
  assert.equal(await code(service.create(storyboard(RECIPES))), "storyboard_channel_unavailable");
});

test("AC-DC-29: the Factory's storyboard of the Respawn draft reaches the owner's review under the draft id, and only there", async () => {
  await prepare();
  const service = createStoryboardsServiceForProduction();
  const created = await service.create(storyboard(RESPAWN));
  assert.equal(created.storyboard.storyboardId, "respawn-sb1");
  await service.submit({ channelId: RESPAWN, storyboardId: "respawn-sb1" });
  assert.deepEqual((await service.listForOwner(RESPAWN)).map((s) => [s.storyboardId, s.state]), [["respawn-sb1", "in_review"]]);
  assert.deepEqual(await service.listForOwner(RECIPES), []);
  assert.equal(await code(service.get({ channelId: RECIPES, storyboardId: "respawn-sb1" })), "storyboard_not_found");
});

// -- Owner package review: the gate (AC-DC-54) and the scan's channel expectations (§2.1a) ----------------------------------------

test("AC-DC-54 negatives: a draft's owner review cannot be switched off (nor on: nothing is stored) -- on the owner's surface", async () => {
  await prepare();
  const owner = createPackageReviewsOwnerCore({ packages: async () => ({ status: "ok", packages: [] }), resolveFile: async () => null, afterChange: () => undefined });
  assert.equal(await code(owner.setRequired(RESPAWN, { required: false })), "package_review_required_for_draft");
  assert.equal(await code(owner.setRequired(RESPAWN, { required: true })), "package_review_required_for_draft");
  const view = await owner.view(RESPAWN);
  assert.equal(view.required, true);
  assert.equal(view.requiredLocked, true);
});

test("AC-DC-54: with no review document at all, a draft's gate is on and a package without the owner's approval is held; a real channel's is off", async () => {
  await prepare();
  assert.equal((await readOwnerReviewState(RESPAWN)).required, true);
  assert.equal((await readOwnerReviewState("UC_no_document_here_000")).required, false, "a YouTube channel keeps its rule: no document, no gate");
  const gate = await ownerReviewGateFor(RESPAWN);
  assert.deepEqual(gate.problemOf({ manifestSha256: "a".repeat(64), video: "V1", videoSha256: "b".repeat(64), videoSizeBytes: 1000 }), { code: "owner_review_pending" });
});

test("§2.1a: the scan's channel expectations for a draft say draft, with no language baseline and no captions switch read or faked", async () => {
  const before = JSON.stringify(await getGatewayTrafficLast24h());
  assert.deepEqual(await channelExpectationsFor(RESPAWN), { channelId: RESPAWN, defaultLanguage: null, defaultAudioLanguage: null, captionsEnabled: false, draft: true });
  const real = await channelExpectationsFor("UC_no_document_here_000");
  assert.equal(real.draft, undefined, "a YouTube channel is never marked draft");
  assert.equal(JSON.stringify(await getGatewayTrafficLast24h()), before);
});

/** A draft package in the factory's layout, scanned with the PRODUCTION channel expectations and owner-review gate (files faked). */
async function scanDraftPackage(manifestChannelId: string) {
  const ws = "/ws";
  const folder = "04 Videos/12 December/1203 V1";
  const manifest = JSON.stringify({
    schema: "yt-release-package/1",
    channelId: manifestChannelId,
    video: "V1",
    mix: null,
    plannedPublishDate: "2026-12-10",
    files: { video: "V1.mp4", thumbnail: "V1.jpg" },
    sizeBytes: 1000,
    durationSeconds: 600,
    title: "Respawn, episode 1",
    description: "Pilot.",
    tags: [],
    defaultLanguage: "ru",
    defaultAudioLanguage: "ru",
    ready: true,
    problems: [],
  });
  const files = new Map<string, { bytes: number; text?: string; head?: Uint8Array }>([
    [`${ws}/${folder}/V1_release.json`, { bytes: manifest.length, text: manifest }],
    [`${ws}/${folder}/V1.mp4`, { bytes: 1000 }],
    [`${ws}/${folder}/V1.jpg`, { bytes: 4000, head: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]) }],
  ]);
  const deps: PackageScanDeps = {
    workspace: async () => ws,
    validateWorkspace: async () => ({ ok: true }),
    listDir: async (abs) => {
      const names = new Map<string, "file" | "dir">();
      for (const file of files.keys()) {
        if (!file.startsWith(`${abs}/`)) continue;
        const [first, ...rest] = file.slice(abs.length + 1).split("/");
        names.set(first, rest.length === 0 ? "file" : "dir");
      }
      return [...names].map(([name, kind]) => ({ name, kind }));
    },
    resolveFile: async (_ws, relative) => (files.has(`${ws}/${relative}`) ? { path: `${ws}/${relative}`, bytes: files.get(`${ws}/${relative}`)!.bytes } : null),
    readText: async (abs) => files.get(abs)?.text ?? "",
    readHead: async (abs) => files.get(abs)?.head ?? new Uint8Array(),
    sha256: async (abs) => `sha:${abs.split("/").pop()}`,
    probeDuration: async () => 600,
    channel: (channelId) => channelExpectationsFor(channelId),
    videos: async () => [],
    join: (...parts) => parts.join("/"),
    clock: { now: () => new Date("2026-12-03T12:00:00Z") },
    ownerReview: (channelId) => ownerReviewGateFor(channelId),
  };
  const result = await createPackageScan(deps).scan(RESPAWN);
  assert.equal(result.status, "ok");
  return result.status === "ok" ? result.packages[0] : assert.fail("not scanned");
}

test("AC-DC-54 negative: a package in the draft's folder naming another channel is other_channel and never reaches the owner", async () => {
  await prepare();
  for (const other of ["UCabcdefghijklmnopqrstuv", RECIPES]) {
    const scanned = await scanDraftPackage(other);
    assert.deepEqual(scanned.problems.map((p) => p.code), ["other_channel"], other);
    assert.equal(scanned.state, "not_ready");
  }
});

test("AC-DC-54 / §2.1a: a draft package with no other problem waits for the owner (owner_review_pending) -- never ready without his decision", async () => {
  await prepare();
  const scanned = await scanDraftPackage(RESPAWN);
  assert.deepEqual(scanned.problems.map((p) => p.code), ["owner_review_pending"]);
  assert.equal(scanned.state, "not_ready");
});

// -- The production sync families a draft's reviews use -------------------------------------------------------------------------------

// Stage 4 (DRAFT_CHANNEL_PLAN.md §7.5) adds clip_reviews and publishing_plans: all six per-channel D families of §5.2 now enumerate drafts.
test("the six per-channel families a draft uses (§5.2 D) enumerate the active drafts; the three YouTube-only ones do not", async () => {
  const src = (family: string) => readFile(path.join(process.cwd(), "src", "lib", "sync-gateway", `${family}-sync`, "index.ts"), "utf8");
  // BL-295 (SCRIPT_SHOT_REVIEW_PLAN.md §2): + script-reviews, a per-channel family a draft uses as image reviews.
  // BL-296 (VOICE_CASTING_REVIEW_PLAN.md §2, AC-VC-13): + voice-castings, a per-channel family a draft uses as image reviews.
  for (const family of ["package-reviews", "image-reviews", "storyboards", "editorial-profile", "clip-reviews", "publishing-plans", "script-reviews", "voice-castings"]) {
    assert.match(await src(family), /listChannelIds: async \(\) => withActiveDraftIds\(/, family);
  }
  for (const family of ["change-drafts", "channel-language-settings", "channel-publishing-settings"]) {
    assert.doesNotMatch(await src(family), /withActiveDraftIds|draft-channels/, family);
  }
});
