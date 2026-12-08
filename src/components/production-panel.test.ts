import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createTranslator, translate } from "@/lib/ui-text";
import { describeBalance, MEDIA_TABS, SERVERS_TABS } from "./production-panel";
import { mediaTabsFor } from "./section-tabs";

// AC-P14-26 (PHASE_14_PLAN.md §5.2; owner, Telegram 2026-10-05, msg 1549): Settings keeps only the RunPod connection
// (sub-tab renamed "RunPod"); a Production section right after Content holds the work, its tabs ordered by frequency
// of use -- work on the left, setup on the right: Sessions → Jobs → Models → Workflow templates → Setup.

// Changed requirement (BL-143, ADR 0029, AC-GP-15 in GENERATION_PLANS_PLAN.md): a Plans tab after Jobs.
// Changed requirement (BL-157, SERVERS_MEDIA_PLAN.md AC-SM-01; FO-REQ-0009 §1–§2, owner msgs 2119/2125): Production is split
// in two -- Servers (shared: Sessions, Models, Workflow templates; Setup on the right) and Media (the active channel's:
// Plans, Jobs). The order of the remaining tabs is the AC-P14-26 order.
// Changed requirement (BL-219, SERVERS_ANALYTICS_PLAN.md; owner msg 3415 a): an Analytics tab right after Sessions.
test("AC-SM-01: Servers' tabs are Sessions, Models, Workflow templates (work, left) then Setup (right); Media's are Music, Images, Storyboards, Video, Clips (BL-184 stage 3; BL-241 Clips, owner msg 4025)", () => {
  assert.deepEqual(
    SERVERS_TABS.map((tab) => [translate("en", tab.labelKey), tab.side]),
    [
      ["Sessions", "work"],
      ["Analytics", "work"],
      ["Models", "work"],
      ["Workflow templates", "work"],
      ["Setup", "setup"],
    ]
  );
  assert.deepEqual(
    MEDIA_TABS.map((tab) => translate("en", tab.labelKey)),
    // BL-184 stage 3 (FO-REQ-0024 §4 A): the owner's layout (Telegram msgs 2741/2743) replaces Plans / Jobs with the four kind tabs;
    // plans and jobs are their content. Changed requirement (owner msg 4025, 2026-11-04): «Клипы на проверку» moves from Content
    // to Media, as the last tab. Changed requirement (ADR 0070, owner msgs 4514/4516, 2026-11-15): the final videos come to Media
    // for the owner's review first -- «Видео на проверку» after «Клипы». Changed requirement (BL-272, ADR 0076, owner TG 2547 via the
    // Producer, 2026-11-23): the scenes' master stills are reviewed in Media too -- «Кадры» right before «Клипы» (step 1, then step 2).
    // Changed requirement (BL-295, ADR 0080, owner TG 3080/3090 via the Producer, 2026-12-08): the script read shot by shot gets its
    // own tab «Сценарий», next to «Кадры».
    // Changed requirement (BL-296, ADR 0081, owner TG 5443/5444, stage 5 of the series approvals): a character's candidate voices get
    // their own tab «Кастинг», after «Сценарий».
    // Changed requirement (BL-297, ADR 0082, owner TG 5440-5444): an animated series' episodes get «Эпизоды» before the review tabs --
    // shown only for a series channel (`mediaTabsFor`, AC-EP-12 below); every other channel's tabs stay the list above without it.
    ["Music", "Images", "Storyboards", "Video", "Episodes", "Stills", "Script", "Casting", "Clips", "Videos for review"]
  );
});

test("AC-P14-26 / AC-SM-01 / BL-193: the sidebar has Media right after Content, then Servers; Settings has one Cloud APIs sub-tab rendering only the connections", async () => {
  // BL-149: the sidebar lives in the (app) layout and Settings on its own page (the single dashboard page is gone; the
  // requirement this test checks is unchanged).
  const layout = await readFile(path.join(process.cwd(), "src", "app", "(app)", "layout.tsx"), "utf8");
  const page = await readFile(path.join(process.cwd(), "src", "app", "(app)", "settings", "layout.tsx"), "utf8");
  const navValues = [...layout.slice(layout.indexOf("const NAV_ITEMS"), layout.indexOf("] as const satisfies")).matchAll(/value: "([a-z-]+)"/g)].map((m) => m[1]);
  // BL-157: the section that was Production right after Content is now Media, followed by Servers.
  assert.deepEqual(navValues.slice(navValues.indexOf("content") + 1, navValues.indexOf("content") + 3), ["media", "servers"]);
  assert.equal(navValues.includes("production"), false);
  // BL-149 review: the sub-tab lists live in one plain module (section-tabs.ts) shared by the server pages and the client.
  const tabs = await readFile(path.join(process.cwd(), "src", "components", "section-tabs.ts"), "utf8");
  // BL-157: the slice ends at the first type after the Settings list (it was ProductionTab); the requirement -- Settings has
  // no Media sub-tab -- is unchanged.
  const subTabs = tabs.slice(tabs.indexOf("export const SETTINGS_SUB_TABS"), tabs.indexOf("export type ServersTab"));
  // BL-193 (owner msgs 2864/2867, a changed requirement): the separate RunPod and Gemini sub-tabs became one, "Cloud APIs".
  assert.match(subTabs, /\{ value: "cloud-apis", labelKey: "tabs\.settings\.cloudApis" \}/);
  assert.doesNotMatch(subTabs, /value: "runpod"|value: "gemini"/);
  assert.equal(translate("en", "tabs.settings.cloudApis"), "Cloud APIs");
  assert.equal(translate("ru", "tabs.settings.cloudApis"), "Облачные API");
  assert.doesNotMatch(subTabs, /"media"/);
  const cloudBlock = page.slice(page.indexOf('settingsSubTab === "cloud-apis"'), page.indexOf('settingsSubTab === "live-streams"'));
  assert.match(cloudBlock, /<RunpodConnectionSettings \/>/);
  assert.match(cloudBlock, /<GeminiMediaSettings \/>/);
  for (const card of ["SessionsCard", "JobsCard", "ModelsCard", "WorkflowTemplatesCard", "ComputeCard", "VolumeCard", "LimitsCard", "ServersPanel", "MediaPanel"]) {
    assert.ok(!cloudBlock.includes(card), `${card} must not render under Settings → Cloud APIs`);
  }
});

test("AC-P14-25: the balance header shows the GraphQL balance, or says the balance is unavailable and shows the v2 spend with the reason", () => {
  // BL-152: the header is translated; the requirement checked here is the English wording.
  const t = createTranslator("en");
  assert.deepEqual(describeBalance(t, { source: "graphql", balanceUsd: 12.72, spendPerHrUsd: 0.005, spendLimitUsd: 80 }), {
    headline: "$12.72",
    detail: "spending $0.005/h now · account spend limit $80.00/h",
  });
  const degraded = describeBalance(t, { source: "billing", balanceUsd: null, spentUsd: 3.75, podsUsd: 0.25, networkVolumesUsd: 3.5, from: "2026-09-05T00:00:00Z", to: "2026-10-06T00:00:00Z", balanceError: "RunPod GraphQL returned HTTP 500." });
  assert.equal(degraded.headline, "balance unavailable");
  // Owner's standing rule (Telegram 2026-09-26): every date the app shows is DD.MM.YYYY -- this billing window was the
  // last place still showing the API's raw YYYY-MM-DD (found during BL-152). The window bounds are UTC calendar days.
  assert.equal(degraded.detail, "RunPod spend (05.09.2026 – 06.10.2026): $3.75 (pods $0.25, network volumes $3.50). The balance read failed: RunPod GraphQL returned HTTP 500.");
});

// Owner, Telegram 2026-10-06 (msg 1793): Production → Models → "Models on the volume" refreshes by itself every time the
// Models tab is opened, without pressing the button. Every Production tab stays mounted (hidden by CSS), so "opened" is
// the tab becoming active, not the card mounting.
test("models on the volume: the Models tab tells the card it is active, and the card loads whenever it becomes active", async () => {
  const panel = await readFile(path.join(process.cwd(), "src", "components", "production-panel.tsx"), "utf8");
  assert.match(panel, /<ModelsCard[^>]*active=\{tab === "models"\}/);
  const card = await readFile(path.join(process.cwd(), "src", "components", "media-generation-settings.tsx"), "utf8");
  const body = card.slice(card.indexOf("export function ModelsCard"), card.indexOf("const pulling = pulls.some"));
  assert.match(body, /export function ModelsCard\(\{ configured, active \}/);
  assert.match(body, /useEffect\(\(\) => \{\s*if \(!active \|\| !configured\) return;\s*void load\(\);\s*\}, \[active, configured, load\]\);/);
});

// Owner, Telegram 2026-10-06 (msgs 1804/1806): the media-generation readiness line ("Media generation is configured…" /
// "Not ready yet — missing…") shows only under Production → Setup, not above every tab.
test("readiness banner: rendered inside the Setup tab only, not above the tabs", async () => {
  const panel = await readFile(path.join(process.cwd(), "src", "components", "production-panel.tsx"), "utf8");
  const render = panel.slice(panel.indexOf("<BalanceHeader"));
  assert.equal(render.match(/<ReadinessBanner /g)?.length, 1, "exactly one banner");
  const setup = render.slice(render.indexOf('tab === "setup"'));
  assert.ok(setup.slice(0, setup.indexOf("</div>")).includes("<ReadinessBanner "), "the banner is inside the Setup tab");
});

// Owner, Telegram 2026-10-06 (msgs 1807/1810): the "stop by itself" switch lives in Production → Setup → Limits as a saved
// setting, no longer in the Sessions request form.
test("release-when-done switch: in the Limits card (saved with the limits), not in the Sessions request form", async () => {
  const card = await readFile(path.join(process.cwd(), "src", "components", "media-generation-settings.tsx"), "utf8");
  const sessions = card.slice(card.indexOf("export function SessionsCard"), card.indexOf("export function", card.indexOf("export function SessionsCard") + 10));
  // BL-152: the switch's label is an interface-text key; the requirement checked here is the English wording.
  assert.equal(createTranslator("en")("media.limits.releaseToggle"), "Stop by itself when the jobs are done");
  assert.doesNotMatch(sessions, /Stop by itself when the jobs are done|media\.limits\.releaseToggle/);
  const limits = card.slice(card.indexOf("export function LimitsCard"), card.indexOf("export function FactoryLimitsCard"));
  assert.match(limits, /<ToggleSwitch label=\{t\("media\.limits\.releaseToggle"\)\} checked=\{ownerReleaseWhenDone\}/);
  // BL-150 review: the card sends only the fields that changed (onlyChangedSettings); the switch is still saved with the limits.
  assert.match(limits, /JSON\.stringify\(onlyChangedSettings\(\{[^}]*ownerReleaseWhenDone \}, settings\)\)/);
});

// BL-150 review: a Setup card sends only what the owner changed -- a value it merely shows (perhaps old, if the other computer
// changed it since the card loaded) is never re-sent and so never undoes the other computer's change.
test("onlyChangedSettings: only fields that differ from the settings the card shows are sent (plus any `keep`)", async () => {
  const { onlyChangedSettings } = await import("./media-generation-settings");
  const loaded = { maxUsdPerDay: 5, idleMinutes: 10, gpuFallbackIds: ["L4"], gpuTypeId: "A40" } as never;
  assert.deepEqual(onlyChangedSettings({ maxUsdPerDay: 5, idleMinutes: 15, gpuFallbackIds: ["L4"] }, loaded), { idleMinutes: 15 });
  assert.deepEqual(onlyChangedSettings({ gpuFallbackIds: ["A40", "L4"] }, loaded), { gpuFallbackIds: ["A40", "L4"] });
  assert.deepEqual(onlyChangedSettings({ gpuTypeId: "A40" }, loaded, ["gpuTypeId"]), { gpuTypeId: "A40" });
});

// BL-297 (EPISODE_PAGE_PLAN.md AC-EP-12, §4 / D4): music and ordinary channels look exactly as before -- «Эпизоды» only for a series.
test("AC-EP-12: a non-series channel's Media tabs are exactly the earlier nine; a series channel gets «Episodes» after «Video»", () => {
  assert.deepEqual(
    mediaTabsFor(false).map((tab) => translate("en", tab.labelKey)),
    ["Music", "Images", "Storyboards", "Video", "Stills", "Script", "Casting", "Clips", "Videos for review"]
  );
  assert.deepEqual(
    mediaTabsFor(true).map((tab) => tab.value),
    ["music", "images", "storyboards", "video", "episodes", "stills", "script", "casting", "clips", "packages"]
  );
});
