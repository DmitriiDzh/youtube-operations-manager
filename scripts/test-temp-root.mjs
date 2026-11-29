// BL-237 (owner, Telegram 2026-10-30, msgs 3864-3866): one temporary folder per test run, removed when the run ends.
// The pure parts of `scripts/run-tests.mjs`, kept here so `src/test-support/test-temp-root.test.ts` can check them on a
// folder of its own (under the runner, os.tmpdir() IS the run's folder, so nothing here reads os.tmpdir() itself).
import { readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** The name every run's folder starts with: `ytm-test-run-<pid>-<start ms>`. */
export const TEST_RUN_ROOT_PREFIX = "ytm-test-run-";
/** A left-behind run folder older than this whose process is gone is removed when a new run starts. */
export const STALE_RUN_ROOT_AGE_MS = 2 * 60 * 60 * 1000;
/** Older than this it is removed even when its process id is alive again (the system reuses process ids). */
export const ABANDONED_RUN_ROOT_AGE_MS = 48 * 60 * 60 * 1000;

const NAME = /^ytm-test-run-(\d+)-(\d+)$/;

/** The run folder's name for a process and its start time. */
export function testRunRootName(pid, startedAtMs) {
  return `${TEST_RUN_ROOT_PREFIX}${pid}-${startedAtMs}`;
}

/** `{ pid, startedAtMs }` for a run folder's name, or null for any other name. */
export function parseTestRunRootName(name) {
  const match = NAME.exec(name);
  if (!match) return null;
  return { pid: Number(match[1]), startedAtMs: Number(match[2]) };
}

/** Whether a process with this id runs now (EPERM: it runs, under another user). */
export function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/**
 * Whether a left-behind run folder may be removed: older than 2 h and its process gone, or older than 48 h whatever its
 * process id says. A folder whose name is not a run folder's, or that started in the future, is never removed.
 * @param {string} name
 * @param {{ now: number; isAlive?: (pid: number) => boolean; maxAgeMs?: number; abandonedAgeMs?: number }} options
 */
export function isStaleTestRunRoot(name, { now, isAlive = isPidAlive, maxAgeMs = STALE_RUN_ROOT_AGE_MS, abandonedAgeMs = ABANDONED_RUN_ROOT_AGE_MS }) {
  const parsed = parseTestRunRootName(name);
  if (!parsed) return false;
  const age = now - parsed.startedAtMs;
  if (age < 0) return false;
  if (age > abandonedAgeMs) return true;
  return age > maxAgeMs && !isAlive(parsed.pid);
}

/** Removes a folder, retrying a few times (Windows can hold a just-closed database file briefly: EBUSY). */
export async function removeWithRetry(dir, attempts = 5) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      await rm(dir, { recursive: true, force: true });
      return true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  return false;
}

/**
 * Removes the stale run folders directly inside `baseDir` (crash safety: a run killed before its own cleanup). Never the
 * folder named `ownRoot`, never anything whose name is not a run folder's. Returns the names removed.
 * @param {string} baseDir
 * @param {{ now?: number; isAlive?: (pid: number) => boolean; ownRoot?: string | null; maxAgeMs?: number; abandonedAgeMs?: number }} [options]
 * @returns {Promise<string[]>}
 */
export async function sweepStaleTestRunRoots(baseDir, { now, isAlive = isPidAlive, ownRoot = null, maxAgeMs, abandonedAgeMs } = {}) {
  let names;
  try {
    names = await readdir(baseDir);
  } catch {
    return [];
  }
  const removed = [];
  for (const name of names) {
    if (ownRoot && path.join(baseDir, name) === ownRoot) continue;
    if (!isStaleTestRunRoot(name, { now: now ?? Date.now(), isAlive, maxAgeMs, abandonedAgeMs })) continue;
    if (await removeWithRetry(path.join(baseDir, name))) removed.push(name);
  }
  return removed;
}

/**
 * Owner, Telegram 4903 (2026-11-25): test runs wrote ~60 GB per hour of testing to the Mac's internal SSD, almost all of it
 * temporary databases and folders. Where a test run's folder goes:
 *   - `YTM_TEST_TMP=<folder>`: that folder (created if missing); `YTM_TEST_TMP=system`: the system temp folder;
 *   - otherwise, on macOS, when the opt-in test RAM disk is mounted and writable: `/Volumes/YTM-test-ram` (E1, below);
 *   - otherwise, on macOS, when the external T9 disk is mounted: `<T9>/YouTube/00 Tools/_ytm-test-tmp`;
 *   - otherwise the system temp folder (other computers, Windows, Linux, CI).
 * "Mounted" means the `00 Tools` folder exists and sits on another volume than the system temp folder: an unmounted disk
 * can leave `/Volumes/Samsung T9` behind as a plain folder on the internal disk, which must not count.
 */
export const T9_TOOLS_DIR = "/Volumes/Samsung T9/YouTube/00 Tools";
export const T9_TEST_TEMP_DIR_NAME = "_ytm-test-tmp";

/**
 * Test-suite audit 2026-11-29 (E1, owner TG 5152): an opt-in RAM disk for the run's folder, made and removed by
 * `scripts/macos/test-ramdisk.sh up|down`. When it is mounted (a real mount, not a leftover folder on the internal disk),
 * writable and has at least 256 MB free (isUsableRamDiskState), it comes before the T9; `YTM_TEST_TMP` still wins. The run
 * folder goes directly inside the mount.
 */
export const RAM_DISK_DIR = "/Volumes/YTM-test-ram";

/**
 * @param {{ env: Record<string, string | undefined>; platform: string; systemTmp: string; isOtherVolumeDir: (dir: string) => boolean; isUsableRamDisk?: (dir: string) => boolean }} input
 * @returns {{ base: string; source: "env" | "ramdisk" | "t9" | "system" }}
 */
export function testRunBaseDir({ env, platform, systemTmp, isOtherVolumeDir, isUsableRamDisk = () => false }) {
  const override = (env.YTM_TEST_TMP ?? "").trim();
  if (override === "system") return { base: systemTmp, source: "system" };
  if (override !== "") return { base: path.resolve(override), source: "env" };
  if (platform === "darwin" && isUsableRamDisk(RAM_DISK_DIR)) return { base: RAM_DISK_DIR, source: "ramdisk" };
  if (platform === "darwin" && isOtherVolumeDir(T9_TOOLS_DIR)) return { base: path.join(T9_TOOLS_DIR, T9_TEST_TEMP_DIR_NAME), source: "t9" };
  return { base: systemTmp, source: "system" };
}

/** A RAM disk with less free space than this when a run starts is not chosen (the T9 / system temp folder is used instead). */
export const RAM_DISK_MIN_FREE_BYTES = 256 * 1024 * 1024;

/**
 * Whether the RAM disk may take this run: a real mount (another volume than the system temp folder), writable by this
 * account, and with at least {@link RAM_DISK_MIN_FREE_BYTES} free (unknown free space counts as not enough).
 * @param {{ otherVolume: boolean; writable: boolean; freeBytes: number | null }} state
 */
export function isUsableRamDiskState({ otherVolume, writable, freeBytes }) {
  return otherVolume && writable && freeBytes !== null && freeBytes >= RAM_DISK_MIN_FREE_BYTES;
}

/** Below this much free space at any moment of a run, the runner warns that the RAM disk filled up (ENOSPC failures). */
export const RAM_DISK_LOW_FREE_BYTES = 64 * 1024 * 1024;

/**
 * The lowest free space seen during a run. Tests remove their own temporary folders as they finish, so the free space at the
 * end says nothing about whether the disk filled up meanwhile: the runner samples it every second and keeps the minimum.
 * A failed reading (null) is ignored; `min()` is null until one reading succeeded.
 */
export function createFreeSpaceTracker() {
  let lowest = null;
  return {
    /** @param {number | null} freeBytes */
    observe(freeBytes) {
      if (freeBytes === null || !Number.isFinite(freeBytes)) return;
      if (lowest === null || freeBytes < lowest) lowest = freeBytes;
    },
    min: () => lowest,
  };
}

/**
 * The loud end-of-run message when the run's folder was on the RAM disk and it was (nearly) full at some point of the run,
 * or null. A full RAM disk makes tests fail with ENOSPC; the run never moves elsewhere mid-run, so this only says why they
 * failed.
 * @param {{ source: string; minFreeBytes: number | null; base: string }} input
 */
export function ramDiskFullWarning({ source, minFreeBytes, base }) {
  if (source !== "ramdisk" || minFreeBytes === null || minFreeBytes >= RAM_DISK_LOW_FREE_BYTES) return null;
  const mb = Math.floor(minFreeBytes / (1024 * 1024));
  return `[run-tests] WARNING: the test RAM disk ${base} was full during this run (lowest free space ${mb} MB): failures above may be ENOSPC, not real ones. Make it bigger (scripts/macos/test-ramdisk.sh down, then up <MB>) or run 'scripts/macos/test-ramdisk.sh down' to use the default folder.`;
}

/** The environment a test run gets: every name the system reads its temporary folder from points at the run's folder. */
export function testRunEnv(baseEnv, root) {
  return { ...baseEnv, TMPDIR: root, TMP: root, TEMP: root };
}

/** Runner options that take a value: `--name value` keeps the value with its option (as well as `--name=value`). */
export const VALUE_OPTIONS = new Set([
  "--test-name-pattern",
  "--test-skip-pattern",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-concurrency",
  "--test-timeout",
  "--test-shard",
  "--test-isolation",
  "--experimental-test-isolation",
  "--test-coverage-include",
  "--test-coverage-exclude",
  "--experimental-test-coverage-include",
  "--import",
  "--require",
]);

/**
 * The test runner's arguments: the default pattern unless files or patterns were given; options always first.
 * @param {string[]} extra
 */
export function testRunnerArgs(extra, defaultPattern = "src/**/*.test.ts") {
  const options = [];
  const targets = [];
  for (let i = 0; i < extra.length; i++) {
    const arg = extra[i];
    if (!arg.startsWith("-")) targets.push(arg);
    else if (VALUE_OPTIONS.has(arg) && i + 1 < extra.length) options.push(arg, extra[++i]);
    else options.push(arg);
  }
  return ["--import", "tsx", "--test", ...options, ...(targets.length > 0 ? targets : [defaultPattern])];
}

/** The runner's isolation options (the current name and node's earlier experimental one). */
const ISOLATION_OPTIONS = ["--test-isolation", "--experimental-test-isolation"];

/**
 * Why these runner arguments are refused, or null. `--test-isolation=none` runs every test file inside the runner's own
 * process, which node does not mark as a test process (NODE_TEST_CONTEXT): the app's test redirect (`isRunningUnderTestRunner`)
 * would then not apply and a test could open the REAL app-data database. So it is refused.
 * @param {string[]} extra
 */
export function refusedRunnerArgs(extra) {
  for (let i = 0; i < extra.length; i++) {
    const arg = extra[i];
    for (const option of ISOLATION_OPTIONS) {
      const value = arg.startsWith(`${option}=`) ? arg.slice(option.length + 1) : arg === option ? (extra[i + 1] ?? "(no value)") : undefined;
      if (value !== undefined && value !== "process") {
        return `${option} ${value} is refused: tests must each run in their own process, or they could reach the real app-data (only "process" is allowed).`;
      }
    }
  }
  return null;
}

/** A process ended by a signal exits with 128 + the signal's number (the shell convention); 1 when the number is unknown. */
export function exitCodeFor(code, signal, signals = os.constants.signals) {
  if (code !== null && code !== undefined) return code;
  if (signal) return signals[signal] ? 128 + signals[signal] : 1;
  return 0;
}

/**
 * The folder tsx keeps its compile cache in, under the temp folder: `tsx-<effective uid>` (`tsx-<user name>` on Windows),
 * as tsx's own `temporary-directory` module names it. The run links it to the one in the system temp folder, so the
 * cache survives the run (a cache, not a leftover: without the link every run would compile all files again).
 */
export function tsxCacheFolderName(proc = process, userName = () => os.userInfo().username) {
  return `tsx-${proc.geteuid ? proc.geteuid() : userName()}`;
}
