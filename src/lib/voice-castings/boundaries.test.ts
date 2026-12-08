import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { FACTORY_TOOL_NAMES } from "@/mcp/factory-server";
import { MCP_TOOL_CLASSIFICATION } from "@/mcp/tool-classification";
import { WORKER_FACTORY_TOOLS } from "@/mcp/worker-factory-tools";

// BL-296 (ADR 0081; VOICE_CASTING_REVIEW_PLAN.md AC-VC-12/16; AGENTS.md §M): voice-castings is a feature module of its own -- no other
// feature module (the other review queues and the voice registry included), no Google client, no network; no other review module
// imports it. No MCP path can reach the owner's answer: his surface is used only by the Web UI's voice-casting routes. The symbols are
// assembled from parts so this file never matches a scan of its own.

const SRC = path.resolve(process.cwd(), "src");
const FEATURE_MODULES = ["media-generation", "generation-plans", "gemini-media", "elevenlabs-speech", "voice-registry", "live-streams", "publishing", "publishing-plans", "batches", "changesets", "video-details", "playlist-management", "video-comments", "storyboards", "storyboard-takes", "channel-branding", "channel-localizations", "agent-proposals", "clip-reviews", "image-reviews", "script-reviews", "package-reviews"];
const OWNER_CORE = ["createVoiceCastings", "OwnerCore"].join("");
const OWNER_SYMBOLS = [OWNER_CORE, ["VoiceCastings", "OwnerSurface"].join(""), ["createVoiceCastings", "Service"].join("")];

async function files(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await files(full)));
    else if (/\.tsx?$/.test(entry.name) && !entry.name.includes(".test.")) out.push(full);
  }
  return out;
}

test("BL-296: voice-castings imports no other feature module, no Google client and no network", async () => {
  const offenders: string[] = [];
  for (const file of await files(path.join(SRC, "lib", "voice-castings"))) {
    const text = await readFile(file, "utf8");
    if (new RegExp(`from\\s+["']@/lib/(${FEATURE_MODULES.join("|")})(/|["'])`).test(text)) offenders.push(path.relative(SRC, file));
    if (/from\s+["']googleapis["']|fetch\(|youtube-(read|write)-gateway|media-gateway/.test(text)) offenders.push(`${path.relative(SRC, file)} (network)`);
  }
  assert.deepEqual(offenders, []);
});

test("BL-296 (AGENTS.md §M): no other review module, the voice registry or the shared review-items module imports voice-castings", async () => {
  const offenders: string[] = [];
  for (const dir of ["clip-reviews", "image-reviews", "script-reviews", "package-reviews", "review-items", "review-notify", "voice-registry"]) {
    for (const file of await files(path.join(SRC, "lib", dir))) {
      if (/from\s+["']@\/lib\/voice-castings(\/|["'])/.test(await readFile(file, "utf8"))) offenders.push(path.relative(SRC, file));
    }
  }
  assert.deepEqual(offenders, []);
});

test("BL-296: no MCP server, agent endpoint, MCP route or agent-operations file names the owner's surface", async () => {
  const roots = ["mcp", "cli", "app/api/mcp", "lib/agent-mcp-endpoint", "lib/producer-mcp-endpoint", "lib/factory-mcp-endpoint", "lib/agent-operations"];
  const offenders: string[] = [];
  for (const root of roots) {
    for (const file of await files(path.join(SRC, root))) {
      const content = await readFile(file, "utf8");
      for (const symbol of OWNER_SYMBOLS) if (content.includes(symbol)) offenders.push(`${path.relative(SRC, file)}: ${symbol}`);
      if (/voiceCastings\.\s*decide|ownerSurface\(.*voice/i.test(content)) offenders.push(`${path.relative(SRC, file)}: decide`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("BL-296: the owner's surface is created only by the Web UI's voice-casting route handlers", async () => {
  const callers: string[] = [];
  for (const file of await files(SRC)) {
    if ((await readFile(file, "utf8")).includes(OWNER_CORE)) callers.push(path.relative(SRC, file).split(path.sep).join("/"));
  }
  assert.deepEqual(callers.sort(), ["app/api/channels/[channelId]/voice-castings/handlers.ts", "lib/voice-castings/index.ts"]);
});

test("BL-296: the voice casting tools are the Producer's only -- no channel worker or factory tool casts voices", () => {
  assert.deepEqual(
    Object.entries(MCP_TOOL_CLASSIFICATION).filter(([name]) => name.includes("voice_casting")).map(([name, cls]) => [name, cls]).sort(),
    [
      ["producer_voice_casting_get", "producer-only"],
      ["producer_voice_casting_list", "producer-only"],
      ["producer_voice_casting_submit", "producer-only"],
      ["producer_voice_casting_withdraw", "producer-only"],
    ]
  );
  assert.deepEqual(FACTORY_TOOL_NAMES.filter((name) => name.includes("voice_casting")), []);
  assert.deepEqual(Object.keys(WORKER_FACTORY_TOOLS).filter((name) => name.includes("voice_casting")), []);
});
