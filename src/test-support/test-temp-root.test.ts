import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { withTempDir } from "./temp-dir";
import {
  isStaleTestRunRoot,
  parseTestRunRootName,
  sweepStaleTestRunRoots,
  testRunBaseDir,
  testRunEnv,
  testRunnerArgs,
  testRunRootName,
  tsxCacheFolderName,
  exitCodeFor,
  refusedRunnerArgs,
  ramDiskFullWarning,
  createFreeSpaceTracker,
  isUsableRamDiskState,
  RAM_DISK_MIN_FREE_BYTES,
} from "../../scripts/test-temp-root.mjs";

// BL-237 (owner, Telegram 2026-10-30, msgs 3864-3866). Requirements: every temporary folder of a test run lives under ONE
// per-run folder `ytm-test-run-<pid>-<time>`, removed when the run ends; a new run removes left-behind run folders older
// than 2 h whose process is gone; nothing else in the temp folder is ever touched; it works without a POSIX shell.

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 9, 30, 12, 0, 0);
const dead = () => false;
const alive = () => true;

test("the run folder's name carries the process id and start time, and only such names parse", () => {
  assert.equal(testRunRootName(4242, 1_793_000_000_000), "ytm-test-run-4242-1793000000000");
  assert.deepEqual(parseTestRunRootName("ytm-test-run-4242-1793000000000"), { pid: 4242, startedAtMs: 1_793_000_000_000 });
  for (const other of ["ytm-test-run-4242", "ytm-test-run-x-1", "search-terms-abc", "youtube-ops-manager-test-singleton-12", "ytm-test-run-1-2-extra", "ytm-test-run-1-2.txt"]) {
    assert.equal(parseTestRunRootName(other), null, other);
  }
});

test("a left-behind run folder is stale only when older than 2 h AND its process is gone (or older than 48 h)", () => {
  const name = (ageMs: number) => testRunRootName(77, NOW - ageMs);
  assert.equal(isStaleTestRunRoot(name(3 * HOUR), { now: NOW, isAlive: dead }), true);
  assert.equal(isStaleTestRunRoot(name(1 * HOUR), { now: NOW, isAlive: dead }), false, "younger than 2 h: a run may still be going");
  assert.equal(isStaleTestRunRoot(name(3 * HOUR), { now: NOW, isAlive: alive }), false, "its process still runs");
  assert.equal(isStaleTestRunRoot(name(49 * HOUR), { now: NOW, isAlive: alive }), true, "older than 48 h: the id was reused");
  assert.equal(isStaleTestRunRoot(testRunRootName(77, NOW + HOUR), { now: NOW, isAlive: dead }), false, "a start time in the future");
  assert.equal(isStaleTestRunRoot("search-terms-old", { now: NOW, isAlive: dead }), false, "not a run folder");
});

test("the sweep removes only stale run folders, never its own, never anything else", () =>
  withTempDir("ytm-sweep-", async (base) => {
    const staleRoot = testRunRootName(11, NOW - 5 * HOUR);
    const youngRoot = testRunRootName(12, NOW - 10 * 60_000);
    const ownRoot = testRunRootName(13, NOW - 50 * HOUR); // would be stale by age, but it is this run's
    for (const name of [staleRoot, youngRoot, ownRoot, "search-terms-x1", "youtube-ops-manager-test-singleton-9"]) {
      await mkdir(path.join(base, name, "inner"), { recursive: true });
      await writeFile(path.join(base, name, "inner", "f.txt"), "x");
    }
    await writeFile(path.join(base, "ytm-test-run-note.txt"), "a file, not a run folder");
    const removed = await sweepStaleTestRunRoots(base, { now: NOW, isAlive: dead, ownRoot: path.join(base, ownRoot) });
    assert.deepEqual(removed, [staleRoot]);
    assert.deepEqual((await readdir(base)).sort(), [ownRoot, youngRoot, "search-terms-x1", "youtube-ops-manager-test-singleton-9", "ytm-test-run-note.txt"].sort());
  }));

test("tsx's cache folder is named like tsx names it: the effective uid, or the user name where there is none (Windows)", () => {
  assert.equal(tsxCacheFolderName({ geteuid: () => 501 } as unknown as NodeJS.Process), "tsx-501");
  assert.equal(tsxCacheFolderName({} as NodeJS.Process, () => "Dima"), "tsx-Dima");
});

test("a missing temp folder sweeps nothing and does not throw", async () => {
  assert.deepEqual(await sweepStaleTestRunRoots(path.join("/nonexistent-ytm", "nope"), { now: NOW, isAlive: dead }), []);
});

test("the run's environment points TMPDIR, TMP and TEMP at the run folder and keeps the rest", () => {
  const env = testRunEnv({ PATH: "/bin", TMPDIR: "/old", TEMP: "C:\\old", NODE_TEST_CONTEXT: "1" }, "/t/ytm-test-run-1-2");
  assert.deepEqual(env, { PATH: "/bin", TMPDIR: "/t/ytm-test-run-1-2", TMP: "/t/ytm-test-run-1-2", TEMP: "/t/ytm-test-run-1-2", NODE_TEST_CONTEXT: "1" });
});

test("the runner's arguments: the whole suite by default, only the given files otherwise, options first", () => {
  assert.deepEqual(testRunnerArgs([]), ["--import", "tsx", "--test", "src/**/*.test.ts"]);
  assert.deepEqual(testRunnerArgs(["src/a.test.ts", "--test-name-pattern=x"]), ["--import", "tsx", "--test", "--test-name-pattern=x", "src/a.test.ts"]);
  // The space form keeps the value with its option (it is not a file); a flag without a value stays alone.
  assert.deepEqual(testRunnerArgs(["--test-name-pattern", "backup retention", "src/a.test.ts"]), ["--import", "tsx", "--test", "--test-name-pattern", "backup retention", "src/a.test.ts"]);
  assert.deepEqual(testRunnerArgs(["--test-only", "--test-concurrency", "2"]), ["--import", "tsx", "--test", "--test-only", "--test-concurrency", "2", "src/**/*.test.ts"]);
});

test("the run's exit code: the runner's own, or 128 + the signal's number when a signal ended it", () => {
  const signals = { SIGINT: 2, SIGTERM: 15, SIGHUP: 1 } as unknown as typeof import("node:os").constants.signals;
  assert.equal(exitCodeFor(0, null, signals), 0);
  assert.equal(exitCodeFor(1, null, signals), 1);
  assert.equal(exitCodeFor(null, "SIGINT", signals), 130);
  assert.equal(exitCodeFor(null, "SIGTERM", signals), 143);
  assert.equal(exitCodeFor(null, "SIGHUP", signals), 129);
  assert.equal(exitCodeFor(null, "SIGNOPE" as NodeJS.Signals, signals), 1);
});

test("end to end: a test's mkdtemp lands in the run folder, and nothing of the run is left afterwards", () =>
  withTempDir("ytm-runner-", async (base) => {
    // A stale run folder from a killed run, and a young one from a run that may still be going.
    const staleRoot = testRunRootName(2_147_483_000, Date.now() - 5 * HOUR);
    const youngRoot = testRunRootName(2_147_483_001, Date.now() - 60_000);
    await mkdir(path.join(base, staleRoot));
    await mkdir(path.join(base, youngRoot));
    await mkdir(path.join(base, "unrelated-folder"));
    const probe = path.join(base, "probe.test.mjs");
    await writeFile(
      probe,
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { mkdtempSync, writeFileSync } from "node:fs";',
        'import os from "node:os";',
        'import path from "node:path";',
        "test('probe', () => {",
        `  assert.match(path.basename(os.tmpdir()), /^ytm-test-run-\\d+-\\d+$/);`,
        `  assert.equal(path.dirname(os.tmpdir()), ${JSON.stringify(base)});`,
        "  const dir = mkdtempSync(path.join(os.tmpdir(), 'leaky-'));",
        "  writeFileSync(path.join(dir, 'big.bin'), Buffer.alloc(1024));",
        "});",
      ].join("\n")
    );
    const runner = path.resolve(process.cwd(), "scripts", "run-tests.mjs");
    const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: base, TMP: base, TEMP: base, YTM_TEST_TMP: base };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_TEST_WORKER_ID;
    const result = spawnSync(process.execPath, [runner, probe], { env, encoding: "utf8", timeout: 60_000 });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /pass 1/);
    // tsx's compile cache is the one thing kept outside the run folder (linked into it during the run).
    assert.deepEqual((await readdir(base)).sort(), [youngRoot, "probe.test.mjs", tsxCacheFolderName(), "unrelated-folder"].sort());
  }));

test("end to end: a failing test still removes the run folder and the run fails", () =>
  withTempDir("ytm-runner-", async (base) => {
    const probe = path.join(base, "fail.test.mjs");
    await writeFile(probe, 'import test from "node:test";\ntest("fails", () => { throw new Error("expected"); });\n');
    const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: base, TMP: base, TEMP: base, YTM_TEST_TMP: base };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_TEST_WORKER_ID;
    const result = spawnSync(process.execPath, [path.resolve(process.cwd(), "scripts", "run-tests.mjs"), probe], { env, encoding: "utf8", timeout: 60_000 });
    assert.notEqual(result.status, 0);
    assert.deepEqual((await readdir(base)).sort(), ["fail.test.mjs", tsxCacheFolderName()].sort());
  }));

test("--test-isolation other than \"process\" is refused (tests in one process could reach the real app-data)", () => {
  for (const args of [["--test-isolation=none"], ["--test-isolation", "none", "src/a.test.ts"], ["--test-isolation"]]) {
    assert.match(refusedRunnerArgs(args) ?? "", /refused/, JSON.stringify(args));
  }
  assert.equal(refusedRunnerArgs(["--test-isolation=process"]), null);
  assert.equal(refusedRunnerArgs(["--test-isolation", "process"]), null);
  assert.equal(refusedRunnerArgs(["--test-name-pattern", "none"]), null);
  // node's earlier, experimental name for the same option: refused the same way.
  for (const args of [["--experimental-test-isolation=none"], ["--experimental-test-isolation", "none"], ["--experimental-test-isolation"]]) {
    assert.match(refusedRunnerArgs(args) ?? "", /--experimental-test-isolation .* is refused/, JSON.stringify(args));
  }
  assert.equal(refusedRunnerArgs(["--experimental-test-isolation=process"]), null);
});

test("end to end: the runner refuses --test-isolation none before running anything, and leaves no run folder", () =>
  withTempDir("ytm-runner-", async (base) => {
    const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: base, TMP: base, TEMP: base, YTM_TEST_TMP: base };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_TEST_WORKER_ID;
    const result = spawnSync(process.execPath, [path.resolve(process.cwd(), "scripts", "run-tests.mjs"), "--test-isolation", "none"], { env, encoding: "utf8", timeout: 60_000 });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /refused/);
    assert.deepEqual(await readdir(base), []);
  }));

// Owner, Telegram 4903 (2026-11-25): test runs wore the Mac's internal SSD (~60 GB per hour of testing). Requirements: the run
// folder goes to `<T9>/YouTube/00 Tools/_ytm-test-tmp` when the T9 disk is mounted (macOS); `YTM_TEST_TMP` picks another
// folder (`system`: the system temp folder); without T9, on other systems, or when the chosen folder cannot be made, the
// system temp folder as before. A stale `/Volumes/Samsung T9` folder left on the internal disk does not count as mounted.
const T9_TOOLS = "/Volumes/Samsung T9/YouTube/00 Tools";
const T9_BASE = path.join(T9_TOOLS, "_ytm-test-tmp");
const SYS = "/var/folders/xy/T";

test("the run's temp base: T9 when mounted on macOS, else the system temp folder; YTM_TEST_TMP overrides", () => {
  const asked: string[] = [];
  const mounted = (dir: string) => (asked.push(dir), true);
  const absent = () => false;
  assert.deepEqual(testRunBaseDir({ env: {}, platform: "darwin", systemTmp: SYS, isOtherVolumeDir: mounted }), { base: T9_BASE, source: "t9" });
  assert.deepEqual(asked, [T9_TOOLS], "the check is on the existing `00 Tools` folder, never the YouTube root");
  assert.deepEqual(testRunBaseDir({ env: {}, platform: "darwin", systemTmp: SYS, isOtherVolumeDir: absent }), { base: SYS, source: "system" });
  for (const platform of ["linux", "win32"]) {
    assert.deepEqual(testRunBaseDir({ env: {}, platform, systemTmp: SYS, isOtherVolumeDir: () => true }), { base: SYS, source: "system" }, platform);
  }
  assert.deepEqual(testRunBaseDir({ env: { YTM_TEST_TMP: "/Volumes/Other Disk/tmp" }, platform: "darwin", systemTmp: SYS, isOtherVolumeDir: mounted }), { base: path.resolve("/Volumes/Other Disk/tmp"), source: "env" });
  assert.deepEqual(testRunBaseDir({ env: { YTM_TEST_TMP: "/srv/t" }, platform: "linux", systemTmp: SYS, isOtherVolumeDir: absent }), { base: path.resolve("/srv/t"), source: "env" });
  assert.deepEqual(testRunBaseDir({ env: { YTM_TEST_TMP: "system" }, platform: "darwin", systemTmp: SYS, isOtherVolumeDir: mounted }), { base: SYS, source: "system" });
  assert.deepEqual(testRunBaseDir({ env: { YTM_TEST_TMP: "  " }, platform: "darwin", systemTmp: SYS, isOtherVolumeDir: mounted }), { base: T9_BASE, source: "t9" }, "blank means not set");
  assert.equal(testRunBaseDir({ env: { YTM_TEST_TMP: "rel/dir" }, platform: "linux", systemTmp: SYS, isOtherVolumeDir: absent }).base, path.resolve("rel/dir"));
});

// Test-suite audit 2026-11-29 (E1, owner TG 5152). Requirements: when the opt-in RAM disk `/Volumes/YTM-test-ram` is mounted and
// writable (macOS), the run folder goes there, before the T9; `YTM_TEST_TMP` (a folder, or `system`) still wins; when it is not
// usable, today's choice is unchanged (T9 when mounted, else the system temp folder); other systems never look for it. A RAM
// disk that is (nearly) full at the end of a run gets a loud warning, never a different folder.
const RAM = "/Volumes/YTM-test-ram";

test("the run's temp base: the RAM disk when usable on macOS, before the T9; YTM_TEST_TMP still wins", () => {
  const ramAsked: string[] = [];
  const ramUp = (dir: string) => (ramAsked.push(dir), true);
  const ramDown = () => false;
  const t9 = () => true;
  assert.deepEqual(testRunBaseDir({ env: {}, platform: "darwin", systemTmp: SYS, isOtherVolumeDir: t9, isUsableRamDisk: ramUp }), { base: RAM, source: "ramdisk" });
  assert.deepEqual(ramAsked, [RAM]);
  assert.deepEqual(testRunBaseDir({ env: {}, platform: "darwin", systemTmp: SYS, isOtherVolumeDir: () => false, isUsableRamDisk: ramUp }), { base: RAM, source: "ramdisk" }, "without the T9 too");
  assert.deepEqual(testRunBaseDir({ env: {}, platform: "darwin", systemTmp: SYS, isOtherVolumeDir: t9, isUsableRamDisk: ramDown }), { base: T9_BASE, source: "t9" });
  assert.deepEqual(testRunBaseDir({ env: {}, platform: "darwin", systemTmp: SYS, isOtherVolumeDir: () => false, isUsableRamDisk: ramDown }), { base: SYS, source: "system" });
  assert.deepEqual(testRunBaseDir({ env: { YTM_TEST_TMP: "system" }, platform: "darwin", systemTmp: SYS, isOtherVolumeDir: t9, isUsableRamDisk: ramUp }), { base: SYS, source: "system" });
  assert.deepEqual(testRunBaseDir({ env: { YTM_TEST_TMP: "/srv/t" }, platform: "darwin", systemTmp: SYS, isOtherVolumeDir: t9, isUsableRamDisk: ramUp }), { base: path.resolve("/srv/t"), source: "env" });
  for (const platform of ["linux", "win32"]) {
    assert.deepEqual(testRunBaseDir({ env: {}, platform, systemTmp: SYS, isOtherVolumeDir: t9, isUsableRamDisk: ramUp }), { base: SYS, source: "system" }, platform);
  }
});

test("a (nearly) full RAM disk at any moment of a run gets a loud warning; anything else gets none", () => {
  const MB = 1024 * 1024;
  const full = ramDiskFullWarning({ source: "ramdisk", minFreeBytes: 3 * MB, base: RAM });
  assert.ok(full && full.includes(RAM) && /full/.test(full) && /ENOSPC/.test(full), String(full));
  assert.ok(ramDiskFullWarning({ source: "ramdisk", minFreeBytes: 0, base: RAM }));
  assert.equal(ramDiskFullWarning({ source: "ramdisk", minFreeBytes: 500 * MB, base: RAM }), null);
  assert.equal(ramDiskFullWarning({ source: "ramdisk", minFreeBytes: null, base: RAM }), null, "unknown free space: no claim");
  assert.equal(ramDiskFullWarning({ source: "t9", minFreeBytes: 0, base: T9_BASE }), null, "only the RAM disk");
  assert.equal(ramDiskFullWarning({ source: "system", minFreeBytes: 0, base: SYS }), null);
});

// Review 2026-11-29: tests delete their temp folders as they finish, so a disk that ran full mid-run looks empty again at the
// end. Requirement: the LOWEST free space seen during the run decides the warning; a failed reading changes nothing.
test("the free-space tracker keeps the lowest reading of the run, ignoring failed readings", () => {
  const MB = 1024 * 1024;
  const tracker = createFreeSpaceTracker();
  assert.equal(tracker.min(), null, "no reading yet");
  tracker.observe(null);
  assert.equal(tracker.min(), null, "a failed reading is not a reading");
  tracker.observe(900 * MB);
  tracker.observe(2 * MB); // full in the middle of the run
  tracker.observe(Number.NaN);
  tracker.observe(null);
  tracker.observe(1000 * MB); // tests cleaned up again before the end
  assert.equal(tracker.min(), 2 * MB);
  assert.ok(ramDiskFullWarning({ source: "ramdisk", minFreeBytes: tracker.min(), base: RAM }), "a disk full mid-run still warns at the end");
  const roomy = createFreeSpaceTracker();
  for (const free of [900, 700, 800]) roomy.observe(free * MB);
  assert.equal(roomy.min(), 700 * MB);
  assert.equal(ramDiskFullWarning({ source: "ramdisk", minFreeBytes: roomy.min(), base: RAM }), null);
});

// Review 2026-11-29: a RAM disk that is already (nearly) full when a run starts is not chosen; the T9 / system folder is.
// Requirement: a real mount, writable, at least 256 MB free; unknown free space is not enough.
test("the RAM disk is usable only as a writable real mount with at least 256 MB free", () => {
  const MB = 1024 * 1024;
  assert.equal(RAM_DISK_MIN_FREE_BYTES, 256 * MB);
  assert.equal(isUsableRamDiskState({ otherVolume: true, writable: true, freeBytes: 1000 * MB }), true);
  assert.equal(isUsableRamDiskState({ otherVolume: true, writable: true, freeBytes: 256 * MB }), true, "exactly the minimum");
  assert.equal(isUsableRamDiskState({ otherVolume: true, writable: true, freeBytes: 256 * MB - 1 }), false, "one byte short");
  assert.equal(isUsableRamDiskState({ otherVolume: true, writable: true, freeBytes: 0 }), false);
  assert.equal(isUsableRamDiskState({ otherVolume: true, writable: true, freeBytes: null }), false, "unknown free space");
  assert.equal(isUsableRamDiskState({ otherVolume: true, writable: false, freeBytes: 1000 * MB }), false, "not writable");
  assert.equal(isUsableRamDiskState({ otherVolume: false, writable: true, freeBytes: 1000 * MB }), false, "a leftover folder on the internal disk");
  // Not usable -> today's choice: the T9 when mounted.
  const full = (dir: string) => isUsableRamDiskState({ otherVolume: dir === RAM, writable: true, freeBytes: 10 * MB });
  assert.deepEqual(testRunBaseDir({ env: {}, platform: "darwin", systemTmp: SYS, isOtherVolumeDir: () => true, isUsableRamDisk: full }), { base: T9_BASE, source: "t9" });
});

/** Runs the real runner on one probe test that asserts where os.tmpdir() points. */
function runProbe(base: string, extraEnv: Record<string, string>, expectedParent: string) {
  const probe = path.join(base, "where.test.mjs");
  return writeFile(
    probe,
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { mkdtempSync, writeFileSync } from "node:fs";',
      'import os from "node:os";',
      'import path from "node:path";',
      "test('probe', () => {",
      `  assert.match(path.basename(os.tmpdir()), /^ytm-test-run-\\d+-\\d+$/);`,
      `  assert.equal(path.dirname(os.tmpdir()), ${JSON.stringify(expectedParent)});`,
      "  writeFileSync(path.join(mkdtempSync(path.join(os.tmpdir(), 'db-')), 'x.db'), Buffer.alloc(1024));",
      "});",
    ].join("\n")
  ).then(() => {
    const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: base, TMP: base, TEMP: base, ...extraEnv };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_TEST_WORKER_ID;
    return spawnSync(process.execPath, [path.resolve(process.cwd(), "scripts", "run-tests.mjs"), probe], { env, encoding: "utf8", timeout: 60_000 });
  });
}

test("end to end: YTM_TEST_TMP with a space in its path gets the run folder, made when missing and emptied afterwards", () =>
  withTempDir("ytm-runner-", async (base) => {
    const chosen = path.join(base, "Samsung T9 like", "00 Tools", "_ytm-test-tmp");
    const result = await runProbe(base, { YTM_TEST_TMP: chosen }, chosen);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /pass 1/);
    assert.deepEqual(await readdir(chosen), [], "the run folder is removed; the chosen folder itself stays");
    // tsx's compile cache stays in the system temp folder, never in the chosen one.
    assert.deepEqual((await readdir(base)).sort(), ["Samsung T9 like", tsxCacheFolderName(), "where.test.mjs"].sort());
  }));

test("end to end: a YTM_TEST_TMP that cannot be made falls back to the system temp folder", () =>
  withTempDir("ytm-runner-", async (base) => {
    await writeFile(path.join(base, "a-file"), "not a folder");
    const result = await runProbe(base, { YTM_TEST_TMP: path.join(base, "a-file", "tmp") }, base);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /using the system temp folder/);
    assert.deepEqual((await readdir(base)).sort(), ["a-file", tsxCacheFolderName(), "where.test.mjs"].sort());
  }));
