import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_FORMAT_VIEW,
  FORMAT_VIEWS,
  SPLIT_STATE_KEYS,
  contentTabCards,
  emptyFormatsByViews,
  formatAvailability,
  splitState,
  storedFormatView,
  viewFormat,
} from "./content-format-model";
import { weightedCtr } from "@/lib/reach-reports/reach-aggregate";
import { sumViewsByFormat } from "./use-top-videos";
import { en } from "@/lib/ui-text/locales/en";
import { ru } from "@/lib/ui-text/locales/ru";

// BL-298 (owner TG 5446, 2026-12-07): "4 switches -- All together, and each type separately -- so I can look at the charts at a normal
// scale, not in a small window." This REPLACES BL-282's AC15 pair «By format / All formats» (three small boxes side by side): the
// requirement changed, so the side-by-side view and its tests are gone. AC15's invariant stays -- the owner's rule (Producer
// 2026-12-01) that combined totals appear only in an explicit «All» view, never by default.

const read = (file: string) => readFileSync(path.join(process.cwd(), "src/components", file), "utf8");

test("BL-298: the switch offers exactly All · Shorts · Long videos · Live streams, in that order", () => {
  assert.deepEqual([...FORMAT_VIEWS], ["all", "shorts", "regular", "live"]);
  const text = ru as Record<string, string>;
  assert.deepEqual(
    ["formats.view.all", "formats.view.shorts", "formats.view.regular", "formats.view.live"].map((key) => text[key]),
    ["Все", "Shorts", "Длинные", "Трансляции"]
  );
});

test("BL-298 / AC15 invariant: with nothing remembered a screen opens on one format, never on the combined «All»", () => {
  // The owner is deciding the default (TG 5461); until then it is Shorts. One constant, asserted exactly.
  assert.equal(DEFAULT_FORMAT_VIEW, "shorts");
  assert.ok(!contentTabCards(DEFAULT_FORMAT_VIEW).some((card) => card === "reachAllFormats" || card === "trafficAllFormats"));
  // The one place the choice starts: the shared hook, used by both screens.
  const ui = read("content-format-ui.tsx");
  assert.match(ui, /useSyncExternalStore\(subscribeFormatView, readFormatView, \(\) => DEFAULT_FORMAT_VIEW\)/);
  assert.match(ui, /\?\? DEFAULT_FORMAT_VIEW;/);
  for (const file of ["channel-overview-panel.tsx", "content-analytics-panel.tsx"]) {
    assert.match(read(file), /= useFormatView\(\)/, `${file} takes its view from the shared remembered switch`);
  }
});

test("BL-298: a remembered choice is read back only when it is one of the four options", () => {
  for (const view of ["all", "shorts", "regular", "live"]) assert.equal(storedFormatView(view), view);
  // Nothing stored, garbage, another case, BL-282's old values and the table-only "unknown" bucket fall back to the default.
  for (const value of [null, "", " shorts", "ALL", "Shorts", "byFormat", "allFormats", "unknown", "long", "0"]) {
    assert.equal(storedFormatView(value), null, `${JSON.stringify(value)} is not a remembered view`);
  }
});

test("BL-298: «All» shows the combined cards, a format shows only that format's cards", () => {
  assert.equal(viewFormat("all"), null);
  assert.equal(viewFormat("shorts"), "shorts");
  assert.equal(viewFormat("regular"), "regular");
  assert.equal(viewFormat("live"), "live");
  assert.deepEqual(contentTabCards("all"), ["reachAllFormats", "trafficAllFormats", "topVideos"]);
  for (const view of ["shorts", "regular", "live"] as const) {
    assert.deepEqual(contentTabCards(view), ["reachFormat", "trafficFormat", "topVideos"]);
  }
  const content = read("content-analytics-panel.tsx");
  assert.match(content, /contentTabCards\(view\)/);
  assert.match(content, /cards\.includes\("trafficAllFormats"\) && \(\s*<AnalyticsBreakdownCard/);
});

test("BL-298: one format is drawn at full width -- no three-column per-format grid is left on the Analytics screens", () => {
  for (const file of ["format-charts.tsx", "reach-panel.tsx", "format-traffic-sources.tsx", "channel-overview-panel.tsx"]) {
    assert.doesNotMatch(read(file), /CHARTED_FORMATS\.map\(\(format\) => \{?\s*(const bucket|const entry|<section|\()/, `${file} renders no per-format column`);
  }
});

test("BL-298: «All» CTR is the impressions-weighted CTR of every stored row (the server's weightedCtr), not a mean of the formats", () => {
  // Hand-computed: Shorts 1000 impressions at 10 % CTR (100 clicks), long videos 100 impressions at 2 % (2 clicks). All formats together:
  // 1100 impressions, 102 clicks -> 102 / 1100 = 9.2727 % -- not the 6 % mean of the two CTRs.
  const rows = [
    { impressions: 1000, ctr: 0.1 },
    { impressions: 100, ctr: 0.02 },
  ];
  const combined = weightedCtr(rows);
  assert.ok(combined !== null && Math.abs(combined - 102 / 1100) < 1e-12);
  assert.ok(Math.abs((combined as number) - 0.06) > 0.03);
  // A row without a CTR adds impressions to the sum but does not drag the weighted CTR down.
  assert.ok(Math.abs((weightedCtr([...rows, { impressions: 500, ctr: null }]) as number) - 102 / 1100) < 1e-12);
});

test("BL-298: a format is 'empty' only when the split is known and its amount is 0 -- unknown is never shown as no data", () => {
  assert.equal(formatAvailability("ready", 0), "empty");
  assert.equal(formatAvailability("ready", 7), "has_data");
  assert.equal(formatAvailability("ready", null), "unknown");
  assert.equal(formatAvailability("ready", undefined), "unknown");
  for (const state of ["not_labelled_yet", "labels_unavailable", "no_reports", "load_failed"] as const) {
    assert.equal(formatAvailability(state, 0), "unknown", `${state} with 0 is unknown`);
  }
  assert.equal(formatAvailability(null, 0), "unknown");
});

test("BL-298: the switch's texts exist in every language; split messages point at «All», not the removed «All formats» view", () => {
  const languages = { en: en as Record<string, string>, ru: ru as Record<string, string> };
  for (const [language, text] of Object.entries(languages)) {
    for (const key of ["formats.view.all", "formats.view.shorts", "formats.view.regular", "formats.view.live", "formats.view.noData", "formats.emptyFormat"]) {
      assert.ok(text[key], `${language} has ${key}`);
    }
    assert.equal(text["formats.view.byFormat"], undefined);
    assert.doesNotMatch(text["formats.split.labelsUnavailable"], /All formats|Все форматы/);
  }
});

// Review of stage 2 (finding 6): an empty per-format split says why -- unreadable labels never read as "no data" or "need the reports".
test("splitState: unreadable labels, not labelled yet, no reports and a failed load are four different states", () => {
  const base = { failed: false, reportsReady: true, byFormatPresent: true, knownAmounts: [3, 0, 5], unknownFormatVideos: 2 };
  assert.equal(splitState(base), "ready");
  assert.equal(splitState({ ...base, failed: true, errorCode: "content_format_unavailable" }), "labels_unavailable");
  assert.equal(splitState({ ...base, byFormatPresent: false }), "labels_unavailable");
  assert.equal(splitState({ ...base, knownAmounts: [0, null, 0] }), "not_labelled_yet");
  // Every video labelled and a format genuinely empty: ready (that format shows its own empty state), not "not labelled yet".
  assert.equal(splitState({ ...base, knownAmounts: [0, 0, 0], unknownFormatVideos: 0 }), "ready");
  assert.equal(splitState({ ...base, reportsReady: false }), "no_reports");
  assert.equal(splitState({ ...base, failed: true }), "load_failed");
});

test("splitState messages: labels_unavailable / not_labelled_yet never say 'no data' or point at the Reach reports", () => {
  const text = en as Record<string, string>;
  for (const state of ["labels_unavailable", "not_labelled_yet"] as const) {
    const message = text[SPLIT_STATE_KEYS[state]];
    assert.ok(message, `${state} has an English text`);
    assert.doesNotMatch(message, /no data|nothing in this period|reach report/i);
  }
  assert.notEqual(text[SPLIT_STATE_KEYS.labels_unavailable], text[SPLIT_STATE_KEYS.not_labelled_yet]);
  assert.doesNotMatch(text["errors.content_format_unavailable"], /no data|this period|reach report/i);
});

// BL-298 review: the switch dims a format on the Overview and on the Content tab by ONE rule -- the period's views per format.
test("BL-298: a format is dimmed only when its views are known and 0, by the same rule on both screens", () => {
  assert.deepEqual([...emptyFormatsByViews({ shorts: 120, live: 0, regular: 45, unknown: 3 })], ["live"]);
  assert.deepEqual([...emptyFormatsByViews({ shorts: 0, live: 0, regular: 45, unknown: 0 })].sort(), ["live", "shorts"]);
  assert.deepEqual([...emptyFormatsByViews({ shorts: 10, live: 5, regular: 1, unknown: 0 })], []);
  // Unknown views: nothing is dimmed.
  assert.deepEqual([...emptyFormatsByViews(null)], []);
  assert.deepEqual([...emptyFormatsByViews({ shorts: null, live: 0, regular: 45 })], ["live"]);
  assert.deepEqual([...emptyFormatsByViews({ shorts: null, live: null, regular: null, unknown: 0 })], []);
  // Every charted format 0 while views without a known format exist: nothing is labelled yet, so nothing is "no data".
  assert.deepEqual([...emptyFormatsByViews({ shorts: 0, live: 0, regular: 0, unknown: 900 })], []);
  // Every format 0 and nothing unknown: the channel genuinely had no views -- all three are dimmed.
  assert.deepEqual([...emptyFormatsByViews({ shorts: 0, live: 0, regular: 0, unknown: 0 })].sort(), ["live", "regular", "shorts"]);
  // Both screens call it.
  for (const file of ["channel-overview-panel.tsx", "content-analytics-panel.tsx"]) assert.match(read(file), /emptyFormatsByViews\(/);
});

test("BL-298: the Content tab's per-format views add every video's views into its format; an unknown format counts as unknown", () => {
  const rows = [
    { views: 100, contentFormat: "shorts" as const },
    { views: 50, contentFormat: "shorts" as const },
    { views: 7, contentFormat: "regular" as const },
    { views: 3, contentFormat: null },
  ];
  assert.deepEqual(sumViewsByFormat(rows), { shorts: 150, live: 0, regular: 7, unknown: 3 });
  assert.deepEqual(sumViewsByFormat([]), { shorts: 0, live: 0, regular: 0, unknown: 0 });
});
