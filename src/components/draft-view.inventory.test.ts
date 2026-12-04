import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

// BL-287 stage 3 (DRAFT_CHANNEL_PLAN.md §3.3, AC-DC-22 / AC-DC-27): the owner's draft view in the (app) layout, read from the source
// like the other inventory tests (the layout has no render harness). Expected by hand from the plan: the layout asks for the open
// draft before it would read the real channel, and with one open it never calls `/api/youtube/channel-info`; the YouTube-only sections
// are hidden and say «не привязан» when opened by URL; the dashboard's YouTube collections do not start for a draft; the header marks
// the draft and offers «Закрыть черновик».

const root = process.cwd();
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const layout = read("src/app/(app)/layout.tsx");
const shell = read("src/components/app-shell.tsx");

test("AC-DC-22: fetchChannel reads the open draft first and returns before /api/youtube/channel-info when one is open", () => {
  const start = layout.indexOf("const fetchChannel = useCallback(");
  assert.ok(start >= 0);
  const body = layout.slice(start, layout.indexOf("}, [refetchConnectionHealth]);", start));
  const draftAt = body.indexOf('fetch("/api/draft-channels/open")');
  const infoAt = body.indexOf('fetch("/api/youtube/channel-info")');
  assert.ok(draftAt >= 0 && infoAt > draftAt, "the open draft is read first");
  const draftBranch = body.slice(body.indexOf("if (openDraft) {"), infoAt);
  assert.match(draftBranch, /setChannel\(\{ id: openDraft\.draftId, title: openDraft\.title, draft: true \}\)/);
  assert.match(draftBranch, /return;\s*\}\s*const res = await $/);
});

test("AC-DC-22: the YouTube-only sections are hidden for a draft and answer «не привязан» by URL", () => {
  const tabs = layout.match(/const YOUTUBE_ONLY_TABS[^;]*;/)?.[0] ?? "";
  for (const tab of ["home", "analytics", "languages", "batches", "decisions"]) assert.ok(tabs.includes(`"${tab}"`), tab);
  // Stage 4 (DRAFT_CHANNEL_PLAN.md §7.5; owner TG 5373): Content is shown for a draft, with «План» only (below).
  for (const tab of ["media", "servers", "research", "settings", "merge", "content"]) assert.ok(!tabs.includes(`"${tab}"`), tab);
  assert.match(layout, /NAV_ITEMS\.filter\(\(item\) => !draftOpen \|\| !YOUTUBE_ONLY_TABS\.has\(item\.value\)\)/);
  assert.match(layout, /draftOpen && tab !== null && YOUTUBE_ONLY_TABS\.has\(tab\) \? <DraftNotBound/);
});

test("AC-DC-22: the dashboard's YouTube collections do not start for a draft", () => {
  assert.match(layout, /if \(!channel\?\.id \|\| channel\.draft \|\| autoCollectTriggeredRef\.current\) return;/);
  // BL-288: the Reach reports are the server's daily job now -- the layout starts no Reach sync for any channel, draft or not.
  assert.doesNotMatch(layout, /\/api\/reach\//);
  assert.doesNotMatch(layout, /reach\/sync/);
  assert.match(layout, /if \(!channel\?\.id \|\| draftOpen\) return;\s*const timer = setInterval/);
});

test("AC-DC-27 (owner TG 5373): the header marks a draft and offers «Закрыть черновик»", () => {
  assert.match(shell, /props\.channel\?\.draft && \(/);
  assert.match(shell, /t\("shell\.draft\.badge"\)/);
  assert.match(shell, /props\.onCloseDraft && <CloseDraftButton/);
});

test("stage 4 (owner TG 5373): Content shows a draft only «План» -- no videos list, live streams, uploads / packages lines or badges' reads", () => {
  const content = read("src/app/(app)/content/layout.tsx");
  assert.match(content, /const draft = channel\?\.draft === true;/);
  assert.match(content, /useContentTabBadges\(draft \? null : /);
  assert.match(content, /const tabs = draft \? CONTENT_TABS\.filter\(\(item\) => item\.value === "week-plan"\) : CONTENT_TABS;/);
  assert.match(content, /if \(draftElsewhere\) router\.replace\("\/content\/week-plan"\);/);
  assert.match(content, /\{!draft && \(\s*<div className=\{tab === "videos"/);
  assert.match(content, /\{!draft && \(\s*<div className=\{tab === "streams"/);
  assert.match(content, /\{draft \? \(\s*<p[^>]*>\s*\{t\("weekPlan\.draftNote"\)\}/);
});
