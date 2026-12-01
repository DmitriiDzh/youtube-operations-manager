import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { DEFAULT_FORMAT_VIEW, SPLIT_STATE_KEYS, contentTabCards, splitState } from "./content-format-model";
import { en } from "@/lib/ui-text/locales/en";

// BL-282 AC15 (docs/roadmap/plans/ANALYTICS_BY_FORMAT_PLAN.md §5) and the owner's rule (Producer 2026-12-01; review of stage 2,
// finding 2): the Analytics page opens per format; combined totals appear only in an explicit «All formats» view, never by default --
// on the Overview AND on the Content tab.

const read = (file: string) => readFileSync(path.join(process.cwd(), "src/components", file), "utf8");

test("AC15: the default view is per format, and the Content tab's default cards hold no combined card", () => {
  assert.equal(DEFAULT_FORMAT_VIEW, "byFormat");
  const byDefault = contentTabCards(DEFAULT_FORMAT_VIEW);
  assert.deepEqual(byDefault, ["reachByFormat", "trafficByFormat", "topVideos"]);
  assert.deepEqual(contentTabCards("allFormats"), ["reachAllFormats", "trafficAllFormats", "topVideos"]);
});

test("AC15: both the Overview and the Content tab start in DEFAULT_FORMAT_VIEW, and the Content tab renders the cards of its view", () => {
  for (const file of ["channel-overview-panel.tsx", "content-analytics-panel.tsx"]) {
    assert.match(read(file), /useState<FormatView>\(DEFAULT_FORMAT_VIEW\)/, `${file} opens in the default (per-format) view`);
  }
  const content = read("content-analytics-panel.tsx");
  assert.match(content, /contentTabCards\(view\)/);
  // The combined traffic card is rendered only when the view's cards include it.
  assert.match(content, /cards\.includes\("trafficAllFormats"\) && \(\s*<AnalyticsBreakdownCard/);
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
