// BL-149 follow-up (owner, Telegram 2026-10-07, msg 2004): what the app is doing right after it opens and while the active
// channel switches, for the blurred loading overlay. Pure: the (app) layout feeds it the outcome of each request it already
// makes; nothing here starts a request. Texts are BL-152 keys (`UiMessage`); a reason from the server is passed through as-is.

import type { UiMessage, UiTextKey } from "@/lib/ui-text";

/**
 * BL-288: the steps the first screen waits for. Reach reports left this list -- they are the server's once-a-day job now, listed in
 * `BACKGROUND_TASKS` instead. Moving another step to the server later (e.g. the daily Analytics collection, a separate decision of the
 * owner) is the same move: take its key out of here and its start request out of the layout, and add a line to `BACKGROUND_TASKS`.
 */
export type StartupStepKey = "channel" | "analytics" | "research";
export type StepState = "waiting" | "running" | "done" | "skipped" | "failed";
export type StepStatus = { state: StepState; detail: UiMessage | null };
export type StartupProgress = Record<StartupStepKey, StepStatus>;

export const STARTUP_STEPS: ReadonlyArray<{ key: StartupStepKey; labelKey: UiTextKey }> = [
  { key: "channel", labelKey: "startup.step.channel" },
  { key: "analytics", labelKey: "startup.step.analytics" },
  { key: "research", labelKey: "startup.step.research" },
];

/** BL-288: work the server does on its own schedule; the loading window names it so nobody waits for it. Never blocks. */
export const BACKGROUND_TASKS: ReadonlyArray<{ key: string; labelKey: UiTextKey }> = [{ key: "reach", labelKey: "startup.background.reach" }];

const text = (value: string | null | undefined): UiMessage | null => (value ? { text: value } : null);

export const INITIAL_STARTUP: StartupProgress = {
  channel: { state: "running", detail: null },
  analytics: { state: "waiting", detail: null },
  research: { state: "waiting", detail: null },
};

/** The overlay stays while a step is still waiting or running. */
export function startupInProgress(progress: StartupProgress): boolean {
  return Object.values(progress).some((s) => s.state === "waiting" || s.state === "running");
}

/**
 * No active channel this load: it could not be read (a stale sign-in, a network error) or there is none yet. The collections that
 * wait for it will not run, so they are marked as not run and the window can close (review M6: it must never wait forever).
 */
export function channelUnavailable(progress: StartupProgress, detail: UiMessage = { key: "startup.detail.reconnectNeeded" }, state: "failed" | "skipped" = "failed"): StartupProgress {
  const skip = (s: StepStatus): StepStatus => (s.state === "waiting" ? { state: "skipped", detail: { key: "startup.detail.needsChannel" } } : s);
  return { channel: { state, detail }, analytics: skip(progress.analytics), research: skip(progress.research) };
}

/** `POST /api/analytics/auto-collect-all` → its step (the active channel is collected before the response; the rest continue in the background). */
export function analyticsOutcome(ok: boolean, body: unknown): StepStatus {
  if (!ok) return { state: "failed", detail: null };
  const b = (body ?? {}) as { channels?: Array<{ collection?: string; error?: string }>; inProgress?: boolean; importedFromPeers?: number; importPending?: boolean };
  if (b.inProgress) return { state: "done", detail: { key: "startup.detail.alreadyRunning" } };
  if (b.importPending) return { state: "skipped", detail: { key: "startup.detail.analyticsImportPending" } };
  const active = b.channels ?? [];
  // Review M5: a failed or skipped active channel is not "up to date".
  const failed = active.find((c) => c.collection === "failed");
  if (failed) return { state: "failed", detail: text(failed.error) };
  const skipped = active.find((c) => typeof c.collection === "string" && c.collection.startsWith("skipped"));
  if (skipped) return { state: "skipped", detail: skipped.collection === "skipped_no_user" ? { key: "startup.detail.noGoogleAccount" } : null };
  const collected = active.some((c) => c.collection === "collected");
  if (collected) return { state: "done", detail: { key: "startup.detail.updated" } };
  // BL-151 (AC-AD-06): the other computer's rows arrived first and made today's collection unnecessary.
  return { state: "done", detail: { key: (b.importedFromPeers ?? 0) > 0 ? "startup.detail.upToDateFromPeer" : "startup.detail.upToDate" } };
}

/** `POST /api/market-intelligence/collect-if-stale` → its step (it first syncs with the other computer, then collects if due). */
export function researchOutcome(ok: boolean, body: unknown): StepStatus {
  if (!ok) return { state: "failed", detail: null };
  const b = (body ?? {}) as { skipped?: boolean; reason?: string };
  if (b.skipped) return { state: "skipped", detail: text(b.reason) };
  return { state: "done", detail: null };
}

/** BL-196 (FAST_STARTUP_PLAN.md §2 A): the `<meta>` carrying this server run's id, and the tab's note of the run it showed the window for. */
export const SERVER_BOOT_META = "ytom-boot";
export const STARTUP_SHOWN_FOR_KEY = "ytom.startupShownFor";

/**
 * Whether this load shows the startup window: the first load in a tab, and the first after the server restarted (a new run id). A
 * reload in the same tab during the same run does not -- the startup work still runs, only without the window. An unknown run id
 * shows it (the safe side).
 */
export function startupWindowWanted(shownFor: string | null, bootId: string | null): boolean {
  return bootId === null || shownFor !== bootId;
}
