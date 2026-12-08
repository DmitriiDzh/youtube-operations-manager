import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { FACTORY_TOOL_NAMES } from "@/mcp/factory-server";
import { DRAFT_OPEN_PRODUCER_ONLY_TOOLS } from "@/mcp/draft-tools";
import { MCP_TOOL_CLASSIFICATION } from "@/mcp/tool-classification";
import { WORKER_FACTORY_TOOLS } from "@/mcp/worker-factory-tools";

// BL-295 (ADR 0080, SCRIPT_SHOT_REVIEW_PLAN.md §6; AGENTS.md §M; AC-SR-15, AC-SR-32): the script-reviews module is a feature module of
// its own -- it imports neither image-reviews nor clip-reviews (nor any other feature module, Google client or network), and they do not
// import it; what they share is in `review-items`. No MCP path can mark or send: the owner's surface is created only by the module's
// own index (stage 2 adds the Web UI's route handlers). The symbols are assembled from parts so this file never matches its own scan.

const SRC = path.resolve(process.cwd(), "src");
const FEATURE_MODULES = ["image-reviews", "clip-reviews", "package-reviews", "media-generation", "generation-plans", "gemini-media", "live-streams", "publishing", "publishing-plans", "batches", "changesets", "video-details", "playlist-management", "video-comments", "storyboards", "storyboard-takes", "channel-branding", "channel-localizations", "agent-proposals"];
const OWNER_CORE = ["createScriptReviews", "OwnerCore"].join("");
const OWNER_SYMBOLS = [OWNER_CORE, ["ScriptReviews", "OwnerSurface"].join(""), ["createScriptReviews", "Service"].join("")];

async function files(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await files(full)));
    else if (/\.tsx?$/.test(entry.name) && !entry.name.includes(".test.")) out.push(full);
  }
  return out;
}

test("BL-295: script-reviews imports no other feature module (image or clip reviews included), no Google client and no network", async () => {
  const offenders: string[] = [];
  for (const file of await files(path.join(SRC, "lib", "script-reviews"))) {
    const text = await readFile(file, "utf8");
    if (new RegExp(`from\\s+["']@/lib/(${FEATURE_MODULES.join("|")})(/|["'])`).test(text)) offenders.push(path.relative(SRC, file));
    if (/from\s+["']googleapis["']|fetch\(|youtube-(read|write)-gateway|media-gateway/.test(text)) offenders.push(`${path.relative(SRC, file)} (network)`);
  }
  assert.deepEqual(offenders, []);
});

test("BL-295 (AGENTS.md §M): image-reviews, clip-reviews and the shared review-items module never import script-reviews", async () => {
  const offenders: string[] = [];
  for (const dir of ["image-reviews", "clip-reviews", "review-items"]) {
    for (const file of await files(path.join(SRC, "lib", dir))) {
      if (/from\s+["']@\/lib\/script-reviews(\/|["'])/.test(await readFile(file, "utf8"))) offenders.push(path.relative(SRC, file));
    }
  }
  assert.deepEqual(offenders, []);
});

test("AC-SR-15: no MCP server, agent endpoint, MCP route or agent-operations file names the owner's surface (marks, sends)", async () => {
  const roots = ["mcp", "cli", "app/api/mcp", "lib/agent-mcp-endpoint", "lib/producer-mcp-endpoint", "lib/factory-mcp-endpoint", "lib/agent-operations"];
  const offenders: string[] = [];
  for (const root of roots) {
    for (const file of await files(path.join(SRC, root))) {
      const content = await readFile(file, "utf8");
      for (const symbol of OWNER_SYMBOLS) if (content.includes(symbol)) offenders.push(`${path.relative(SRC, file)}: ${symbol}`);
      if (/scriptReviews\.\s*(send|saveDraft)|ownerSurface\(.*script/i.test(content)) offenders.push(`${path.relative(SRC, file)}: send`);
    }
  }
  assert.deepEqual(offenders, []);
});

// Plan §6: the owner routes are the only callers of the owner core. Stage 1 had no route (only the index); stage 2 adds the Web UI's
// route handlers, the one file every owner route takes its handlers from.
test("AC-SR-15: the owner's surface is created only by the module's index and the owner routes' handlers", async () => {
  const callers: string[] = [];
  for (const file of await files(SRC)) {
    if ((await readFile(file, "utf8")).includes(OWNER_CORE)) callers.push(path.relative(SRC, file).split(path.sep).join("/"));
  }
  assert.deepEqual(callers.sort(), ["app/api/channels/[channelId]/script-reviews/handlers.ts", "lib/script-reviews/index.ts"]);
});

test("ADR 0034 Amendment 13: the script review tools are the Producer's only -- no channel worker or factory tool; all four open for a draft", () => {
  assert.deepEqual(
    Object.entries(MCP_TOOL_CLASSIFICATION).filter(([name]) => name.includes("script_review")).map(([name, cls]) => [name, cls]).sort(),
    [
      ["producer_script_review_get", "producer-only"],
      ["producer_script_review_list", "producer-only"],
      ["producer_script_review_submit", "producer-only"],
      ["producer_script_review_withdraw", "producer-only"],
    ]
  );
  assert.deepEqual(FACTORY_TOOL_NAMES.filter((name) => name.includes("script_review")), []);
  assert.deepEqual(Object.keys(WORKER_FACTORY_TOOLS).filter((name) => name.includes("script_review")), []);
  assert.deepEqual(DRAFT_OPEN_PRODUCER_ONLY_TOOLS.filter((name) => name.includes("script_review")).sort(), ["producer_script_review_get", "producer_script_review_list", "producer_script_review_submit", "producer_script_review_withdraw"]);
});
