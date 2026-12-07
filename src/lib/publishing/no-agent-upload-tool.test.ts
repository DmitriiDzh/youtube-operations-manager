import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { MCP_TOOL_CLASSIFICATION } from "@/mcp/tool-classification";
import { FACTORY_TOOL_NAMES } from "@/mcp/factory-server";
import { WORKER_FACTORY_TOOLS } from "@/mcp/worker-factory-tools";
import { PRODUCER_CAPTIONS_TOOLS, PRODUCER_METADATA_TOOLS, PRODUCER_THUMBNAIL_TOOLS, PRODUCER_UPLOAD_QUEUE_TOOLS } from "@/mcp/producer-tools";

// AC-UP-14 (FO-REQ-0023 §4 B9; ADR 0037 §1: "uploads or scheduling by an agent or the Producer, who get read-only tools" are out of
// scope): no MCP tool uploads, schedules or cancels an upload, and no MCP or agent endpoint code reaches the upload approval, the
// runner or the cancel. Agents read the calendar (`agent_get_publishing_calendar`) only.
//
// BL-239 (owner msgs 3928/3930, ADR 0059 -- the requirement changed for the Producer only): the Producer controls this computer's
// upload queue (list, move, cancel a queued row, add a ready package under the owner's automatic-upload switch). That is the ONE
// exception: its four tools are `producer-only`, and the queue control (`createUploadQueueControlCore`) is reached only from the
// Producer session's wiring. Channel worker agents and the factory still get no upload tool, and no MCP or agent endpoint code
// reaches the approval, the runner, the automatic queue or the owner's cancel -- those checks below are unchanged.

const SRC = path.resolve(process.cwd(), "src");
// BL-209 AC-AU-11 (AUTO_PRIVATE_UPLOAD_PLAN.md §1, ADR 0046): the automatic upload's queue and its switch's setter join the list --
// the owner's switch is set from the Web UI only, and nothing an agent calls can reach the automatic queue.
const UPLOAD_WRITERS = [
  "createUploadApprovalCore",
  "createUploadRunnerCore",
  "cancelUpload",
  "createUploadApproval",
  "createUploadRunner",
  "createAutoPrivateUploadCore",
  "createAutoPrivateUpload",
  "queueAutomatic",
  "setAutoPrivateUploadEnabled",
  // BL-225 stage 3 (ADR 0051 §5/§7): the plan's changes to an uploaded video's date, and the slots' decisions it reads.
  "createPlanScheduleCore",
  "createPlanSchedule",
  "createPublishingPlansUploadCore",
  // BL-239: the Producer's queue goes only through createUploadQueueControlCore (its one allowed caller is checked below); its inner
  // parts are named by no MCP or agent endpoint code.
  "createUploadQueueControl",
  "queueByProducer",
];

async function files(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await files(full)));
    else if (/\.tsx?$/.test(entry.name) && !entry.name.includes(".test.")) out.push(full);
  }
  return out;
}

/** Tools whose names match but only read: the publishing calendar, and the analytics milestones of published uploads (BL-166). */
/** BL-235 (owner msgs 3806/3807, a new requirement): `agent_publishing_coverage` reads which days are covered -- it writes nothing. */
/** BL-279 (owner TG 4964, a new requirement): `producer_video_publishing_check` reads a video's publishing fields -- it writes nothing. */
const KNOWN_READS = new Set(["agent_get_publishing_calendar", "producer_upload_milestones", "agent_publishing_coverage", "producer_video_publishing_check"]);
/**
 * BL-225 (FO-REQ-0040, ADR 0051 §6 -- a new requirement, not a relaxation of this one): a channel worker drafts its weekly
 * publishing plan. The draft neither uploads nor schedules anything: only the owner's approval of a slot in the Web UI does, and
 * the plan module's agents' surface has no decision function (`publishing-plans/boundaries.test.ts`). The next test still holds:
 * no MCP code reaches the upload approval, the runner or the automatic queue.
 */
const KNOWN_PLAN_DRAFTS = new Set(["agent_publishing_plan_save", "agent_publishing_plan_get", "agent_publishing_plan_list"]);
/** BL-239 (owner msgs 3928/3930, ADR 0059): the Producer's upload queue tools -- the one exception, on its endpoint only. */
const PRODUCER_QUEUE_TOOLS = new Set<string>(PRODUCER_UPLOAD_QUEUE_TOOLS);
/**
 * BL-255 (owner msgs 4380/4383, ADR 0069 -- a new requirement, not a relaxation of this one): the Producer replaces an uploaded
 * video's thumbnail. It neither uploads, schedules nor publishes a video; the next tests pin it to exactly one producer-only tool.
 */
const PRODUCER_THUMBNAIL_TOOL_SET = new Set<string>(PRODUCER_THUMBNAIL_TOOLS);
/**
 * BL-267 (owner TG 4630/4636, ADR 0073 §5 -- a new requirement): the template read (agents) and the Producer's plan tools. None
 * uploads a video; the move re-dates a video already dated (never a first date), on the Producer's endpoint only.
 */
const PLAN_TEMPLATE_TOOLS = new Set<string>(["agent_publishing_template_get", "producer_publishing_plan_get", "producer_publishing_plan_list", "producer_publishing_plan_move_slot"]);
/**
 * BL-292 (owner TG 5433/5435, ADR 0019 amendment BL-292 -- a new requirement, not a relaxation of these guards): the Producer exports
 * competitors' public thumbnails into the channel's From YTM folder for analysis. It READS images and writes local files only; it never
 * uploads, schedules, publishes or sets a thumbnail on YouTube. Listed by name, so any other thumbnail-like tool still fails.
 */
const THUMBNAIL_READ_EXPORTS = new Set<string>(["producer_competitor_thumbnails_export"]);

test("AC-UP-14: no MCP tool name uploads, schedules or publishes a video; the matching names are known reads, plan drafts or the Producer's queue", () => {
  const publishingTools = Object.keys(MCP_TOOL_CLASSIFICATION).filter((name) => /upload|schedul|publish|insert_video|thumbnail/i.test(name));
  assert.deepEqual(publishingTools.filter((name) => !KNOWN_READS.has(name) && !KNOWN_PLAN_DRAFTS.has(name) && !PRODUCER_QUEUE_TOOLS.has(name) && !PRODUCER_THUMBNAIL_TOOL_SET.has(name) && !PLAN_TEMPLATE_TOOLS.has(name) && !THUMBNAIL_READ_EXPORTS.has(name)), []);
});

// BL-255 AC-TH-12: exactly one thumbnail WRITE tool, producer-only; the factory and the channel workers have none. Restated for BL-292
// (owner TG 5435): the requirement is about tools that write a thumbnail on YouTube; the competitor thumbnail export is a read/export
// (THUMBNAIL_READ_EXPORTS), pinned by name and producer-only, and is not a thumbnail writer.
test("BL-255 AC-TH-12: the Producer's thumbnail write tool is exactly one, producer-only; the only other thumbnail-named tool is the BL-292 read/export; the factory and workers have none", () => {
  assert.deepEqual([...PRODUCER_THUMBNAIL_TOOL_SET], ["producer_video_thumbnail_replace"]);
  assert.equal(MCP_TOOL_CLASSIFICATION.producer_video_thumbnail_replace, "producer-only");
  const thumbnailLike = (name: string) => /thumbnail/i.test(name);
  assert.deepEqual(Object.keys(MCP_TOOL_CLASSIFICATION).filter((name) => thumbnailLike(name) && !THUMBNAIL_READ_EXPORTS.has(name)), ["producer_video_thumbnail_replace"]);
  assert.deepEqual(Object.keys(MCP_TOOL_CLASSIFICATION).filter((name) => THUMBNAIL_READ_EXPORTS.has(name)), ["producer_competitor_thumbnails_export"]);
  assert.equal(MCP_TOOL_CLASSIFICATION.producer_competitor_thumbnails_export, "producer-only");
  assert.deepEqual((FACTORY_TOOL_NAMES as readonly string[]).filter(thumbnailLike), []);
  assert.deepEqual(Object.keys(WORKER_FACTORY_TOOLS).filter(thumbnailLike), []);
});

// BL-255 AC-TH-12/13: the thumbnail writer is reached only by the Producer session wiring and the owner's route.
test("BL-255 AC-TH-12/13: createVideoThumbnailsCore is used only by the Producer session wiring and the owner's thumbnail route", async () => {
  const callers: string[] = [];
  for (const file of await files(SRC)) {
    if (/\bcreateVideoThumbnailsCore\b/.test(await readFile(file, "utf8"))) callers.push(path.relative(SRC, file));
  }
  assert.deepEqual(callers.sort(), ["app/api/channels/[channelId]/videos/[videoId]/thumbnail/route.ts", "lib/producer-mcp-endpoint/session-deps.ts", "lib/video-thumbnails/index.ts"]);
});

// BL-239 AC-UQ-11: the exception is exactly four tools, all `producer-only` (never registered for a channel worker), none on the
// factory endpoint or among the worker's factory-style tools.
test("BL-239 AC-UQ-11: the Producer's queue tools are exactly four, producer-only; the factory and workers have no queue tool", () => {
  assert.deepEqual([...PRODUCER_QUEUE_TOOLS].sort(), ["producer_upload_queue_add", "producer_upload_queue_cancel", "producer_upload_queue_list", "producer_upload_queue_move"]);
  for (const name of PRODUCER_QUEUE_TOOLS) assert.equal(MCP_TOOL_CLASSIFICATION[name], "producer-only", name);
  const queueLike = (name: string) => /upload_queue|queue_upload|upload_(add|move|cancel)/i.test(name);
  assert.deepEqual((FACTORY_TOOL_NAMES as readonly string[]).filter(queueLike), []);
  assert.deepEqual(Object.keys(WORKER_FACTORY_TOOLS).filter(queueLike), []);
  assert.deepEqual(Object.values(WORKER_FACTORY_TOOLS).map((tool) => tool.agentName).filter(queueLike), []);
});

// BL-239 AC-UQ-11: the queue control is reached only by the Producer session's wiring and the owner's move route (and defined in
// the publishing module); no channel-agent, factory or agent-operations code names it.
test("BL-239 AC-UQ-11: createUploadQueueControlCore is used only by the Producer session wiring and the owner's move route", async () => {
  const callers: string[] = [];
  for (const file of await files(SRC)) {
    if (/\bcreateUploadQueueControlCore\b/.test(await readFile(file, "utf8"))) callers.push(path.relative(SRC, file));
  }
  assert.deepEqual(callers.sort(), ["app/api/channels/[channelId]/publishing/uploads/[uploadId]/move/route.ts", "lib/producer-mcp-endpoint/session-deps.ts", "lib/publishing/index.ts"]);
  const others: string[] = [];
  for (const root of ["mcp", "lib/agent-mcp-endpoint", "lib/factory-mcp-endpoint", "lib/agent-operations", "app/api/mcp/route.ts", "app/api/mcp/factory"]) {
    const target = path.join(SRC, root);
    const list = target.endsWith(".ts") ? [target] : await files(target);
    for (const file of list) {
      const content = await readFile(file, "utf8").catch(() => "");
      if (/\b(createUploadQueueControlCore|createUploadQueueControl|queueByProducer)\b/.test(content)) others.push(path.relative(SRC, file));
    }
  }
  assert.deepEqual(others, []);
});

test("AC-UP-14: no MCP server or agent endpoint code reaches the upload approval, the runner or the cancel", async () => {
  const roots = ["mcp", "lib/agent-mcp-endpoint", "lib/producer-mcp-endpoint", "lib/factory-mcp-endpoint", "lib/agent-operations"];
  const offenders: string[] = [];
  for (const root of roots) {
    for (const file of await files(path.join(SRC, root))) {
      const content = await readFile(file, "utf8");
      if (UPLOAD_WRITERS.some((name) => new RegExp(`\\b${name}\\b`).test(content))) offenders.push(path.relative(SRC, file));
    }
  }
  assert.deepEqual(offenders, []);
});

// BL-209 AC-AU-11: the switch's only setter is the Web UI's Settings route; no MCP tool name mentions it.
test("AC-AU-11: setAutoPrivateUploadEnabled is called only by the Settings route; no MCP tool names the automatic upload", async () => {
  const callers: string[] = [];
  for (const file of await files(SRC)) {
    const content = await readFile(file, "utf8");
    if (/\bsetAutoPrivateUploadEnabled\b/.test(content)) callers.push(path.relative(SRC, file));
  }
  assert.deepEqual(callers.sort(), ["app/api/settings/route.ts", "lib/db.ts"]);
  assert.deepEqual(Object.keys(MCP_TOOL_CLASSIFICATION).filter((name) => /auto.*upload|auto_private/i.test(name)), []);
});

// BL-265 (MEDIA_GATE_PLAN.md AC-MG-34; owner TG 4578/4581, ADR 0072 §8 -- a new requirement, not a relaxation): the Producer fixes an
// uploaded video's title / description / tags from its package. Exactly one tool, producer-only; the factory and the channel workers
// have no metadata tool; the packaging-fix service is reached only by the Producer session wiring and the owner's route.
// BL-279 (owner TG 4963/4964, ADR 0072 amendment 2 -- a new requirement, not a relaxation): the Producer's metadata tools are now the
// texts/translations fix and the category fix, both producer-only; the factory and the channel workers still have none.
test("BL-265 AC-MG-34: the Producer's metadata tools are exactly these two, producer-only; the factory and workers have none", () => {
  assert.deepEqual([...PRODUCER_METADATA_TOOLS], ["producer_video_metadata_update", "producer_video_category_fix"]);
  assert.equal(MCP_TOOL_CLASSIFICATION.producer_video_metadata_update, "producer-only");
  assert.equal(MCP_TOOL_CLASSIFICATION.producer_video_category_fix, "producer-only");
  const metadataLike = (name: string) => /metadata_update|video_metadata|package_metadata|packaging|categor/i.test(name);
  assert.deepEqual(Object.keys(MCP_TOOL_CLASSIFICATION).filter(metadataLike), ["producer_video_metadata_update", "producer_video_category_fix"]);
  assert.deepEqual((FACTORY_TOOL_NAMES as readonly string[]).filter(metadataLike), []);
  assert.deepEqual(Object.keys(WORKER_FACTORY_TOOLS).filter(metadataLike), []);
  assert.deepEqual(Object.values(WORKER_FACTORY_TOOLS).map((tool) => tool.agentName).filter(metadataLike), []);
});

test("BL-265 AC-MG-34: createPackageMetadataCore is used only by the Producer session wiring and the owner's package-metadata route", async () => {
  const callers: string[] = [];
  for (const file of await files(SRC)) {
    if (/\bcreatePackageMetadataCore\b/.test(await readFile(file, "utf8"))) callers.push(path.relative(SRC, file));
  }
  assert.deepEqual(callers.sort(), ["app/api/channels/[channelId]/publishing/package-metadata/handlers.ts", "lib/producer-mcp-endpoint/session-deps.ts", "lib/publishing/index.ts"]);
});

// BL-279 (owner TG 4963/4964, ADR 0072 amendment 2): the category fix has the same two callers only -- the Producer session wiring and
// the owner's category-fix route; no worker agent or factory path reaches it.
test("BL-279: createPackageCategoryCore is used only by the Producer session wiring and the owner's category-fix route", async () => {
  const callers: string[] = [];
  for (const file of await files(SRC)) {
    if (/\bcreatePackageCategoryCore\b/.test(await readFile(file, "utf8"))) callers.push(path.relative(SRC, file));
  }
  assert.deepEqual(callers.sort(), ["app/api/channels/[channelId]/publishing/category-fix/handlers.ts", "lib/producer-mcp-endpoint/session-deps.ts", "lib/publishing/index.ts"]);
});

// Owner TG 4839/4842 (ADR 0072 amendment 1, a new requirement): the package translations fix has the same two callers only -- the
// Producer session wiring and the owner's package-metadata route; no worker agent or factory path reaches it.
test("ADR 0072 amendment 1: createPackageLocalizationsCore is used only by the Producer session wiring and the owner's package-metadata route", async () => {
  const callers: string[] = [];
  for (const file of await files(SRC)) {
    if (/\bcreatePackageLocalizationsCore\b/.test(await readFile(file, "utf8"))) callers.push(path.relative(SRC, file));
  }
  assert.deepEqual(callers.sort(), ["app/api/channels/[channelId]/publishing/package-metadata/handlers.ts", "lib/producer-mcp-endpoint/session-deps.ts", "lib/publishing/index.ts"]);
});

// BL-269 AC-CAP-35 (VIDEO_CAPTIONS_PLAN.md §3.5, ADR 0074 §8; owner TG 4590/4592/4660 -- a new requirement): the Producer's captions
// tool is exactly one, producer-only; the factory and the channel workers have no caption tool; the package-captions service is
// reached only by the Producer session wiring and the owner's route, and the captions writer only through publishing.
test("BL-269 AC-CAP-35: one producer-only captions tool; the factory and workers have none; the services are reached only by those two", async () => {
  assert.deepEqual([...PRODUCER_CAPTIONS_TOOLS], ["producer_video_captions_add"]);
  assert.equal(MCP_TOOL_CLASSIFICATION.producer_video_captions_add, "producer-only");
  const captionLike = (name: string) => /caption|subtitle/i.test(name);
  assert.deepEqual(Object.keys(MCP_TOOL_CLASSIFICATION).filter(captionLike), ["producer_video_captions_add"]);
  assert.deepEqual((FACTORY_TOOL_NAMES as readonly string[]).filter(captionLike), []);
  assert.deepEqual(Object.keys(WORKER_FACTORY_TOOLS).filter(captionLike), []);
  assert.deepEqual(Object.values(WORKER_FACTORY_TOOLS).map((tool) => tool.agentName).filter(captionLike), []);
  const serviceCallers: string[] = [];
  const writerCallers: string[] = [];
  for (const file of await files(SRC)) {
    const content = await readFile(file, "utf8");
    const rel = path.relative(SRC, file);
    if (/\bcreatePackageCaptionsCore\b/.test(content)) serviceCallers.push(rel);
    if (/\bcreateVideoCaptionsCore\b/.test(content)) writerCallers.push(rel);
  }
  assert.deepEqual(serviceCallers.sort(), ["app/api/channels/[channelId]/publishing/package-captions/handlers.ts", "lib/producer-mcp-endpoint/session-deps.ts", "lib/publishing/index.ts"]);
  assert.deepEqual(writerCallers.sort(), ["lib/publishing/index.ts", "lib/video-captions/index.ts"]);
});
