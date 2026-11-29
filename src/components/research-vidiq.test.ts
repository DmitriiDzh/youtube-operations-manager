import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { argsFromForm, formFieldsOf, resultTableOf, VIDIQ_DEDICATED_FORMS } from "./research-vidiq-model";
import { isSectionSubTab, RESEARCH_TABS } from "./section-tabs";

// BL-278 stage 3 (VIDIQ_INTEGRATION_PLAN.md §5 stage 3, AC-VQ-3.1..3.3): the Research tab's «vidIQ» sub-tab. Dedicated forms for
// channel_search, similar_channels, outliers and keyword_research, a generic form for the rest, both built on the pinned schemas; the
// cost and "from cache" shown before the click; results as tables under the third-party label, apart from YTM's own data; a channel row
// offers «Добавить в список наблюдения» with a required reason through Market Intelligence's existing Web route (`addToWatchlist`,
// createdVia web_ui); hidden while the module is off; ToggleSwitch / ConfirmDialog conventions, no native dialogs; texts in every language.

const read = (rel: string) => readFile(path.join(process.cwd(), "src", rel), "utf8");

const schema = {
  type: "object",
  properties: {
    keyword: { type: "string", description: "Seed keyword", minLength: 1 },
    mode: { type: "string", enum: ["research", "questions"], default: "research" },
    limit: { type: "integer", minimum: 1, maximum: 100 },
    includeRelated: { type: "boolean" },
    channelIds: { type: "array", items: { type: "string" } },
    nested: { type: "object", properties: {} },
  },
  required: ["keyword"],
};

test("the sub-tab has an address (/research/vidiq) and dedicated forms for exactly the four tools the plan names", () => {
  assert.ok(RESEARCH_TABS.some((t) => t.value === "vidiq"));
  assert.equal(isSectionSubTab("research", "vidiq"), true);
  assert.deepEqual(Object.keys(VIDIQ_DEDICATED_FORMS).sort(), ["vidiq_channel_search", "vidiq_keyword_research", "vidiq_outliers", "vidiq_similar_channels"]);
});

test("form fields come from the pinned schema: kind per JSON type, enum options, required marks; an object property is left out", () => {
  const fields = formFieldsOf(schema);
  assert.deepEqual(
    fields.map((f) => [f.name, f.kind, f.required]),
    [
      ["keyword", "text", true],
      ["mode", "select", false],
      ["limit", "integer", false],
      ["includeRelated", "boolean", false],
      ["channelIds", "list", false],
    ]
  );
  assert.deepEqual(fields.find((f) => f.name === "mode")?.options, ["research", "questions"]);
  // A dedicated form puts its own fields first, in its own order.
  assert.deepEqual(formFieldsOf(schema, ["limit", "keyword"]).slice(0, 2).map((f) => f.name), ["limit", "keyword"]);
});

test("form values become arguments: empty values dropped, numbers and booleans typed, a list split on commas and new lines", () => {
  const fields = formFieldsOf(schema);
  assert.deepEqual(argsFromForm(fields, { keyword: " minecraft tips ", mode: "", limit: "20", includeRelated: "true", channelIds: "UCa, UCb\nUCc" }), {
    keyword: "minecraft tips",
    limit: 20,
    includeRelated: true,
    channelIds: ["UCa", "UCb", "UCc"],
  });
  assert.deepEqual(argsFromForm(fields, { keyword: "x", limit: "abc", includeRelated: "" }), { keyword: "x", limit: "abc" }, "a bad number is sent as typed and refused by the pinned schema check");
});

test("a result table is the first list of objects in vidIQ's answer; a column holding UC ids marks the channel rows", () => {
  const data = { similarChannels: [{ channelId: "UC" + "v".repeat(22), channelTitle: "Found", subscriberCount: 1200, niches: "x", extra: { deep: 1 } }], total: 1 };
  const table = resultTableOf(data);
  assert.ok(table);
  assert.equal(table.path, "similarChannels");
  assert.deepEqual(table.columns.slice(0, 3), ["channelId", "channelTitle", "subscriberCount"]);
  assert.equal(table.columns.includes("extra"), false, "nested values are not columns");
  assert.equal(table.channelIdColumn, "channelId");
  assert.equal(table.rows.length, 1);
  assert.equal(resultTableOf({ message: "nothing" }), null);
  assert.equal(resultTableOf({ videos: [{ videoId: "abcdefghijk", title: "t" }] })?.channelIdColumn, null);
});

test("the panel: third-party label, cost and cache before the click, watchlist add through the existing Market Intelligence route, no native dialogs", async () => {
  const source = await read("components/research-vidiq-panel.tsx");
  assert.match(source, /t\("vidiqResearch\.thirdPartyLabel"\)/);
  assert.match(source, /["'`]\/api\/vidiq\/preview/);
  assert.match(source, /["'`]\/api\/vidiq\/call/);
  assert.match(source, /["'`]\/api\/vidiq\/tools/);
  assert.match(source, /["'`]\/api\/market-intelligence\/channels/);
  assert.match(source, /t\("vidiqResearch\.watchlist\.add"\)/);
  assert.doesNotMatch(source, /\b(window\.)?(alert|confirm|prompt)\(/);
  assert.doesNotMatch(source, /createdVia/, "the route stamps createdVia itself");
  for (const match of source.matchAll(/^import\s+(type\s+)?[^;]*from\s+["']@\/lib\/(vidiq-research|vidiq-gateway|market-intelligence)[^"']*["']/gm)) {
    assert.ok(match[1], `a value import: ${match[0]}`);
  }
});

// Independent review 2026-11-29: after a search the panel asks the preview again instead of assuming "from cache" (a job start or an
// isError answer is not cached, and the next click would be charged); a failed watchlist add keeps the dialog and its reason open.
test("review 1/7: the panel re-reads the preview after a search, and closes the watchlist dialog only on success", async () => {
  const source = await read("components/research-vidiq-panel.tsx");
  assert.doesNotMatch(source, /cached:\s*true/, "the panel never marks an answer cached by itself");
  assert.match(source, /setPreviewNonce\(/);
  // A running job a repeat would join is shown as free, with its own text.
  assert.match(source, /t\("vidiqResearch\.cost\.jobRunning"\)/);
  const add = source.slice(source.indexOf("async function addToWatchlist"), source.indexOf("if (!tools)"));
  assert.match(add, /if \(res\.ok\) \{[^}]*setWatchTarget\(null\)/);
  assert.equal((add.match(/setWatchTarget\(null\)/g) ?? []).length, 1, "the dialog closes in exactly one place: on success");
});

test("the Research tab renders the sub-tab in its own FeatureErrorBoundary and hides it while the module is off", async () => {
  const source = await read("components/research-tab.tsx");
  assert.match(source, /<FeatureErrorBoundary label=\{t\("research\.boundary\.vidiq"\)\}>\s*<ResearchVidiqPanel\b/);
  assert.match(source, /vidiqEnabled/);
  assert.match(source, /["'`]\/api\/vidiq["'`]/, "the switch is read from the module's local status route");
});
