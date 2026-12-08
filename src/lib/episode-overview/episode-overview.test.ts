import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type { EpisodeEntry, EpisodeStage } from "@/lib/review-items";
import { createEpisodeOverviewService, episodeRowsOf, stageStatusOf, type EpisodeSource } from "./index";

// BL-297 (docs/roadmap/plans/EPISODE_PAGE_PLAN.md §3-§6, AC-EP-01/02/05/06/11). Expected values come from the plan (written from the
// owner-approved requirement): 7 stages in the owner's order, none / returned / pending / approved, a failing module -> unavailable.

const STAGES: EpisodeStage[] = ["script", "storyboard", "animatic", "design", "casting", "animation_test", "package"];
const entry = (episodeId: string, stage: EpisodeStage, status: EpisodeEntry["status"], subject = `${episodeId}|${stage}|${status}`): EpisodeEntry => ({ episodeId, stage, subject, status });

test("AC-EP-02: the stage rule -- nothing, any returned, else any pending, else approved", () => {
  assert.equal(stageStatusOf([]), "none");
  assert.equal(stageStatusOf([{ status: "approved" }]), "approved");
  assert.equal(stageStatusOf([{ status: "approved" }, { status: "approved" }]), "approved");
  assert.equal(stageStatusOf([{ status: "approved" }, { status: "pending" }]), "pending");
  assert.equal(stageStatusOf([{ status: "returned" }, { status: "pending" }]), "returned");
  assert.equal(stageStatusOf([{ status: "pending" }, { status: "returned" }, { status: "approved" }]), "returned");
});

test("AC-EP-01: one row per episode (case-insensitive), natural order, exactly the 7 stages in the owner's order with counts", () => {
  const rows = episodeRowsOf(
    [entry("EP-10", "script", "approved"), entry("ep-2", "casting", "pending"), entry("EP-2", "casting", "approved", "other"), entry("EP-1", "package", "returned"), entry("EP-2", "script", "returned")],
    new Set()
  );
  assert.deepEqual(rows.map((r) => r.episodeId), ["EP-1", "EP-2", "EP-10"]);
  for (const row of rows) assert.deepEqual(row.stages.map((s) => s.stage), STAGES);
  const ep2 = rows[1].stages;
  assert.deepEqual(ep2.find((s) => s.stage === "casting"), { stage: "casting", status: "pending", total: 2, approved: 1, pending: 1, returned: 0 });
  assert.equal(ep2.find((s) => s.stage === "script")?.status, "returned");
  assert.equal(ep2.find((s) => s.stage === "storyboard")?.status, "none");
  assert.deepEqual(rows[0].stages.map((s) => s.status), ["none", "none", "none", "none", "none", "none", "returned"]);
});

function source(name: string, stages: EpisodeStage[], entries: EpisodeEntry[] | Error, signalsSeries = true): EpisodeSource & { calls: string[] } {
  const calls: string[] = [];
  return {
    name,
    stages,
    signalsSeries,
    calls,
    entries: async (channelId) => {
      calls.push(channelId);
      if (entries instanceof Error) throw entries;
      return entries;
    },
  };
}

test("AC-EP-05: a module that fails shows its stages as unavailable in every row; the others are unchanged; errors are logged", async () => {
  const logged: unknown[] = [];
  const service = createEpisodeOverviewService({
    sources: [
      source("script", ["script"], [entry("EP-01", "script", "approved"), entry("EP-02", "script", "pending")]),
      source("images", ["storyboard", "design"], new Error("document unreadable")),
      source("casting", ["casting"], [entry("EP-01", "casting", "returned")]),
    ],
    logger: { error: (payload) => void logged.push(payload) },
  });
  const overview = await service.overview("UC_x");
  assert.deepEqual(overview.episodes.map((r) => r.episodeId), ["EP-01", "EP-02"]);
  for (const row of overview.episodes) {
    assert.equal(row.stages.find((s) => s.stage === "storyboard")?.status, "unavailable");
    assert.equal(row.stages.find((s) => s.stage === "design")?.status, "unavailable");
  }
  assert.equal(overview.episodes[0].stages.find((s) => s.stage === "script")?.status, "approved");
  assert.equal(overview.episodes[0].stages.find((s) => s.stage === "casting")?.status, "returned");
  assert.equal(overview.episodes[1].stages.find((s) => s.stage === "casting")?.status, "none");
  assert.deepEqual(overview.unavailable.sort(), ["design", "storyboard"]);
  assert.equal(logged.length, 1);
});

test("AC-EP-05: every module failing still answers (no rows, every stage listed unavailable); an entry of a foreign stage is ignored", async () => {
  const all = createEpisodeOverviewService({ sources: [source("script", ["script"], new Error("x")), source("pkg", ["package"], new Error("y"), false)] });
  assert.deepEqual(await all.overview("UC_x"), { channelId: "UC_x", episodes: [], unavailable: ["script", "package"] });
  // A module reporting a stage it does not own (a bug) never colours another stage.
  const stray = createEpisodeOverviewService({ sources: [source("casting", ["casting"], [entry("EP-01", "script", "returned")])] });
  assert.deepEqual((await stray.overview("UC_x")).episodes, []);
});

test("AC-EP-06: series -- false without an episode-linked item, true with one; a failing module never makes it true; the package scan is not asked", async () => {
  const pkg = source("packages", ["package"], [entry("EP-01", "package", "pending")], false);
  const none = createEpisodeOverviewService({ sources: [source("script", ["script"], []), source("images", ["storyboard", "design"], new Error("x")), pkg] });
  assert.deepEqual(await none.isSeries("UC_music"), { series: false, complete: false }, "a module failed: not known to be complete");
  assert.deepEqual(pkg.calls, [], "the flag never runs the package scan");
  const one = createEpisodeOverviewService({ sources: [source("script", ["script"], []), source("images", ["storyboard", "design"], [entry("EP-01", "design", "pending")])] });
  assert.deepEqual(await one.isSeries("UC_series"), { series: true, complete: true });
  const music = createEpisodeOverviewService({ sources: [source("script", ["script"], []), source("images", ["storyboard", "design"], [])] });
  assert.deepEqual(await music.isSeries("UC_music"), { series: false, complete: true });
});

// AC-EP-11 / AGENTS.md §M: the episode view imports no review module (each one is a port wired by the composition), and the episode
// readers in the review modules read only the store and the module's own status rule.
const SRC = path.resolve(process.cwd(), "src");
test("AC-EP-11: episode-overview imports no feature module; the readers use only the store and their pure entries function", async () => {
  const dir = path.join(SRC, "lib", "episode-overview");
  for (const name of await readdir(dir)) {
    if (!name.endsWith(".ts") || name.includes(".test.")) continue;
    const text = await readFile(path.join(dir, name), "utf8");
    const imports = [...text.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]);
    assert.deepEqual(imports.filter((i) => i.startsWith("@/") && i !== "@/lib/review-items"), [], name);
  }
  const readers: Array<[string, string, string]> = [
    ["script-reviews", "createScriptEpisodeReader", "scriptEpisodeEntriesOf"],
    ["image-reviews", "createImageEpisodeReader", "imageEpisodeEntriesOf"],
    ["clip-reviews", "createClipEpisodeReader", "clipEpisodeEntriesOf"],
    ["voice-castings", "createVoiceEpisodeReader", "castingEpisodeEntriesOf"],
  ];
  for (const [module, reader, pure] of readers) {
    const text = await readFile(path.join(SRC, "lib", module, "index.ts"), "utf8");
    const start = text.indexOf(`export function ${reader}`);
    assert.ok(start >= 0, `${module} exports ${reader}`);
    const body = text.slice(start, text.indexOf("\n}\n", start));
    assert.match(body, new RegExp(`${pure}\\(await store\\.read\\(channelId\\), channelId\\)`), `${reader} reads the store only`);
    assert.doesNotMatch(body, /service\(|hash|resolve|prune|withLock|drafts/i, `${reader} does no file, draft or lock work`);
  }
});
