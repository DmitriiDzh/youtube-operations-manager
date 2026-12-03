import assert from "node:assert/strict";
import test from "node:test";
import { createTranslator, uiMessageText } from "@/lib/ui-text";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_TASKS, INITIAL_STARTUP, STARTUP_STEPS, analyticsOutcome, channelUnavailable, researchOutcome, startupInProgress, startupWindowWanted, type StepStatus } from "./startup-progress";

// BL-152: a step's detail is a translatable message; the requirement checked here is its English wording.
const en = createTranslator("en");
const shown = (s: StepStatus) => ({ state: s.state, detail: s.detail && uiMessageText(en, s.detail) });

// Owner, Telegram 2026-10-07 (msg 2004): while the app loads its data on open, a loading window says what is being done; it
// goes away once every step has finished (or could not run).

test("the window stays while a step waits or runs, and goes once every step has an outcome", () => {
  assert.equal(startupInProgress(INITIAL_STARTUP), true);
  const done = { state: "done", detail: null } as const;
  assert.equal(startupInProgress({ channel: done, analytics: done, research: { state: "skipped", detail: { text: "x" } } }), false);
  assert.equal(startupInProgress({ channel: done, analytics: done, research: { state: "running", detail: null } }), true);
});

test("without the active channel the collections that wait for it are reported as not run, so the window closes", () => {
  const after = channelUnavailable(INITIAL_STARTUP);
  assert.equal(after.channel.state, "failed");
  assert.deepEqual([after.analytics.state, after.research.state], ["skipped", "skipped"]);
  assert.equal(startupInProgress(after), false);
});

test("each collection's answer becomes its line: updated / up to date / skipped with the reason / failed", () => {
  assert.deepEqual(shown(analyticsOutcome(true, { channels: [{ collection: "collected" }] })), { state: "done", detail: "updated; other channels continue in the background" });
  assert.deepEqual(shown(analyticsOutcome(true, { channels: [{ collection: "current" }] })), { state: "done", detail: "up to date" });
  assert.deepEqual(shown(analyticsOutcome(true, { channels: [], inProgress: true })), { state: "done", detail: "already running" });
  // BL-151 AC-AD-06: the other computer's rows made the collection unnecessary.
  assert.deepEqual(shown(analyticsOutcome(true, { channels: [{ collection: "current" }], importedFromPeers: 2 })), { state: "done", detail: "up to date — collected on the other computer" });
  assert.equal(analyticsOutcome(false, null).state, "failed");
  assert.deepEqual(shown(researchOutcome(true, { skipped: true, reason: "the other computer's data is still arriving" })), { state: "skipped", detail: "the other computer's data is still arriving" });
  assert.equal(researchOutcome(true, { collected: 2 }).state, "done");
  assert.equal(researchOutcome(false, null).state, "failed");
  // Review M5: a failed or skipped active channel is not "up to date"; a pending import is said as such.
  assert.deepEqual(shown(analyticsOutcome(true, { channels: [{ collection: "failed", error: "token revoked" }] })), { state: "failed", detail: "token revoked" });
  assert.equal(analyticsOutcome(true, { channels: [{ collection: "skipped_no_user" }] }).state, "skipped");
  assert.equal(analyticsOutcome(true, { channels: [], importPending: true }).state, "skipped");
});

// BL-196 AC-FS-01 (FAST_STARTUP_PLAN.md §2 A, owner msgs 2968/2969): the window shows on a tab's first load and on the first load after
// the server restarted (a new run id); a reload in the same tab during the same run shows none; an unknown run id shows it.
test("AC-FS-01: the startup window once per tab per server run", () => {
  assert.equal(startupWindowWanted(null, "run-1"), true, "first load in this tab");
  assert.equal(startupWindowWanted("run-1", "run-1"), false, "reload, same run");
  assert.equal(startupWindowWanted("run-1", "run-2"), true, "first load after a restart");
  assert.equal(startupWindowWanted("run-1", null), true, "run id unknown");
});

// BL-288 (owner TG 5391/5394): Reach reports are the server's once-a-day job. The loading window no longer waits for them: no step,
// and the (app) layout no longer starts the sync on open. It names them as background work instead, so nobody waits for them.
test("BL-288: the loading window does not wait for Reach; it lists it as server background work", () => {
  assert.deepEqual(STARTUP_STEPS.map((step) => step.key), ["channel", "analytics", "research"]);
  assert.equal("reach" in INITIAL_STARTUP, false);
  assert.deepEqual(BACKGROUND_TASKS.map((task) => task.key), ["reach"]);
  assert.match(en(BACKGROUND_TASKS[0].labelKey), /06:00 UTC/);
});

test("BL-288: the (app) layout never calls the removed all-channels Reach sync on open", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const layout = readFileSync(path.resolve(here, "../app/(app)/layout.tsx"), "utf8");
  assert.doesNotMatch(layout, /\/api\/reach\/sync-all/);
  assert.doesNotMatch(layout, /reach\/sync/);
});
