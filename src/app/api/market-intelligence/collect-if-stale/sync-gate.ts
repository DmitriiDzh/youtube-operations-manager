/**
 * False divergences (owner, Telegram 2026-10-06, msgs 1758/1764): the automatic Market Intelligence
 * refresh writes transferred data, so it first lets device sync catch up with the other computer
 * (`syncBeforeBackgroundWrite`) and is skipped while that is not safe -- otherwise both computers
 * collect the same channels and end in a conflict. Composed here, in the route, so neither module
 * depends on the other (AGENTS.md §M); a device-sync failure never switches collection off.
 */
export async function collectAfterDeviceSync<T>(deps: {
  /**
   * BL-196 (FAST_STARTUP_PLAN.md §2 C): whether any channel is due, read only. False answers `nothingDue()` with no device sync and no
   * collection (nothing would be written). A failing check counts as due, so the safe path runs.
   */
  isDue?: () => Promise<boolean>;
  nothingDue?: () => T;
  syncFirst: () => Promise<{ allowed: true } | { allowed: false; reason: string }>;
  collect: () => Promise<T>;
}): Promise<T | { skipped: true; reason: string }> {
  if (deps.isDue && deps.nothingDue && !(await deps.isDue().catch(() => true))) return deps.nothingDue();
  let verdict: { allowed: true } | { allowed: false; reason: string };
  try {
    verdict = await deps.syncFirst();
  } catch {
    verdict = { allowed: true };
  }
  if (!verdict.allowed) return { skipped: true, reason: verdict.reason };
  return deps.collect();
}

/** An import holds the lock for about a second; a sync that takes longer than this is treated as "not caught up yet" -- the next
 * run tries again. */
export const SYNC_FIRST_TIMEOUT_MS = 60_000;

/** `syncFirst` bounded by `timeoutMs` (BL-284: shared by the route and the server tick). */
export function syncFirstWithTimeout(
  sync: () => Promise<{ allowed: true } | { allowed: false; reason: string }>,
  timeoutMs: number = SYNC_FIRST_TIMEOUT_MS
): Promise<{ allowed: true } | { allowed: false; reason: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ allowed: false; reason: string }>((resolve) => {
    timer = setTimeout(() => resolve({ allowed: false, reason: "device sync is still running" }), timeoutMs);
  });
  return Promise.race([sync(), timeout]).finally(() => clearTimeout(timer));
}
