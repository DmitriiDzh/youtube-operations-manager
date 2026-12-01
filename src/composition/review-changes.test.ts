import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { FileStamp } from "@/lib/file-fingerprint";
import { createFingerprintJob, fingerprintFileName, MAX_ATTEMPTS, RETRY_AFTER_MS, type FingerprintIndexRow, type FingerprintJobDeps, type JobPackage } from "./review-changes";

// BL-281 stage 1: the background fingerprint job against REVIEW_CHANGES_PLAN.md §2.1/§5.2 and AC-RC-16, AC-RC-31 (the "never
// fingerprinted" half), AC-RC-36. Fake ports (channels, gate, scan, index, file stamps, hash, extraction); real files in a temp folder.

const SHA = (c: string) => c.repeat(64);
const NOW = 10_000_000;
const settled = (size: number, mtimeMs = NOW - 60_000): FileStamp => ({ size, mtimeMs, ctimeMs: mtimeMs, ino: 1, dev: 1 });

type World = {
  channels: string[];
  gate: Record<string, boolean>;
  packages: Record<string, JobPackage[]>;
  stamps: Map<string, FileStamp[]>; // successive stat answers per path (the last repeats)
  hashes: Record<string, string>;
  extract?: FingerprintJobDeps["extract"];
};

const pkg = (video: string, sha: string, extra: Partial<JobPackage> = {}): JobPackage => ({
  manifestSha256: SHA(video.slice(-1)),
  video,
  videoPath: `/ws/04 Videos/${video}.mp4`,
  videoSha256: sha,
  sizeBytes: 100,
  uploaded: false,
  packaging: { title: `Title ${video}`, tags: ["a"] },
  ...extra,
});

async function harness(world: World, options: { isAlive?: (pid: number) => boolean } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fp-job-"));
  const rows = new Map<string, FingerprintIndexRow>();
  const sources: Array<{ channelId: string; manifestSha256: string; videoSha256: string; packagingJson: string }> = [];
  const extracted: string[] = [];
  const hashed: string[] = [];
  let clock = NOW;
  const deps: FingerprintJobDeps = {
    channels: async () => world.channels,
    gateOn: async (id) => world.gate[id] === true,
    packages: async (id) => world.packages[id] ?? [],
    index: {
      get: async (shas) => shas.flatMap((s) => (rows.has(s) ? [rows.get(s)!] : [])),
      put: async (row) => void rows.set(row.videoSha256, { ...row }),
      touch: async (shas, at) => shas.forEach((s) => rows.has(s) && (rows.get(s)!.lastSeenAt = at)),
      requeueRunning: async (at) => {
        let n = 0;
        for (const r of rows.values())
          if (r.state === "running") {
            r.state = "queued";
            r.updatedAt = at;
            n++;
          }
        return n;
      },
      recordSource: async (row) => {
        if (!sources.some((s) => s.channelId === row.channelId && s.manifestSha256 === row.manifestSha256)) sources.push(row);
      },
    },
    statStamp: async (p) => {
      const list = world.stamps.get(p);
      if (!list) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return list.length > 1 ? list.shift()! : list[0];
    },
    hashFile: async (p) => {
      hashed.push(p);
      return world.hashes[p];
    },
    extract:
      world.extract ??
      (async ({ videoSha256, outPath }) => {
        extracted.push(videoSha256);
        await writeFile(outPath, "fp");
        return { durationSeconds: 60, frameRate: 30, bytes: 2 };
      }),
    dir,
    now: () => clock,
    pid: 4242,
    isAlive: options.isAlive ?? (() => false),
  };
  return { job: createFingerprintJob(deps), dir, rows, sources, extracted, hashed, advance: (ms: number) => (clock += ms), cleanup: () => rm(dir, { recursive: true, force: true }) };
}

const world = (over: Partial<World> = {}): World => ({
  channels: ["UC1"],
  gate: { UC1: true },
  packages: { UC1: [pkg("V31", SHA("a"))] },
  stamps: new Map([["/ws/04 Videos/V31.mp4", [settled(100)]]]),
  hashes: { "/ws/04 Videos/V31.mp4": SHA("a") },
  ...over,
});

test("AC-RC-36: a waiting package of a gate-on channel is hashed, fingerprinted and stored as <sha>.fp1 with a ready row; then idle", async () => {
  const h = await harness(world());
  try {
    assert.deepEqual(await h.job.tick(), { kind: "ready", videoSha256: SHA("a") });
    const row = h.rows.get(SHA("a"))!;
    assert.equal(row.state, "ready");
    assert.equal(row.fileName, fingerprintFileName(SHA("a")));
    assert.equal(row.fileName, `${SHA("a")}.fp1`);
    assert.deepEqual([row.durationSeconds, row.frameRate, row.formatVersion], [60, 30, 1]);
    assert.equal(await readFile(path.join(h.dir, row.fileName!), "utf8"), "fp");
    assert.deepEqual((await readdir(h.dir)).sort(), [`${SHA("a")}.fp1`], "no temp file or lock left");
    assert.deepEqual(await h.job.tick(), { kind: "idle" });
    assert.deepEqual(h.extracted, [SHA("a")]);
  } finally {
    await h.cleanup();
  }
});

test("AC-RC-36: the first sight records the manifest's mp4 and its packaging snapshot", async () => {
  const h = await harness(world());
  try {
    await h.job.tick();
    assert.equal(h.sources.length, 1);
    assert.equal(h.sources[0].videoSha256, SHA("a"));
    assert.deepEqual(JSON.parse(h.sources[0].packagingJson), { title: "Title V31", tags: ["a"] });
  } finally {
    await h.cleanup();
  }
});

test("AC-RC-31: a gate-off channel's packages are never looked at, hashed or fingerprinted", async () => {
  const h = await harness(world({ gate: { UC1: false } }));
  try {
    assert.deepEqual(await h.job.tick(), { kind: "idle" });
    assert.deepEqual([h.extracted, h.hashed, h.sources.length], [[], [], 0]);
  } finally {
    await h.cleanup();
  }
});

test("AC-RC-36: uploaded packages and packages without a stated sha256 or size are not taken", async () => {
  const h = await harness(world({ packages: { UC1: [pkg("V1", SHA("a"), { uploaded: true }), pkg("V2", "", { videoSha256: null }), pkg("V3", SHA("c"), { sizeBytes: null }), pkg("V4", "XYZ")] } }));
  try {
    assert.deepEqual(await h.job.tick(), { kind: "idle" });
    assert.deepEqual(h.hashed, []);
  } finally {
    await h.cleanup();
  }
});

test("AC-RC-36: the job hashes the file itself -- a file whose bytes are not the stated sha is not fingerprinted, and not hashed again until it changes", async () => {
  const w = world({ hashes: { "/ws/04 Videos/V31.mp4": SHA("b") } });
  const h = await harness(w);
  try {
    assert.deepEqual(await h.job.tick(), { kind: "skipped", videoSha256: SHA("a"), reason: "hash_differs" });
    assert.deepEqual(await h.job.tick(), { kind: "skipped", videoSha256: SHA("a"), reason: "hash_differs" });
    assert.equal(h.hashed.length, 1, "the same stamp is not hashed twice");
    assert.deepEqual(h.extracted, []);
    assert.equal(h.rows.size, 0, "nothing recorded for a sha this file does not have");
    // The factory rewrites the mp4 (new stamp) with the stated bytes.
    w.stamps.set("/ws/04 Videos/V31.mp4", [settled(100, NOW - 30_000)]);
    w.hashes["/ws/04 Videos/V31.mp4"] = SHA("a");
    assert.deepEqual(await h.job.tick(), { kind: "ready", videoSha256: SHA("a") });
  } finally {
    await h.cleanup();
  }
});

test("AC-RC-36: a size different from the stated one, a missing file, or a file changed within the last seconds waits (no hash)", async () => {
  for (const [stamps, reason] of [
    [new Map([["/ws/04 Videos/V31.mp4", [settled(99)]]]), "size_differs"],
    [new Map(), "missing"],
    [new Map([["/ws/04 Videos/V31.mp4", [settled(100, NOW - 500)]]]), "not_settled"],
  ] as const) {
    const h = await harness(world({ stamps: new Map(stamps) }));
    try {
      assert.deepEqual(await h.job.tick(), { kind: "skipped", videoSha256: SHA("a"), reason });
      assert.deepEqual([h.hashed, h.extracted], [[], []]);
    } finally {
      await h.cleanup();
    }
  }
});

test("AC-RC-16: the file overwritten during extraction (its stamp moved) → the result is discarded, the sha queued and tried again", async () => {
  const w = world({ stamps: new Map([["/ws/04 Videos/V31.mp4", [settled(100), settled(100, NOW - 50_000)]]]) });
  // first stat: before the hash; second: after extraction (moved); then it stays at the moved stamp.
  const h = await harness(w);
  try {
    assert.deepEqual(await h.job.tick(), { kind: "changed_during_extraction", videoSha256: SHA("a") });
    assert.equal(h.rows.get(SHA("a"))!.state, "queued");
    assert.equal(h.rows.get(SHA("a"))!.attempts, 0, "not counted as a failure");
    assert.deepEqual(await readdir(h.dir), [], "the partial file is gone");
    assert.deepEqual(await h.job.tick(), { kind: "ready", videoSha256: SHA("a") });
  } finally {
    await h.cleanup();
  }
});

test("AC-RC-36: a failed extraction is recorded with its code and retried at most 3 times, 30 minutes apart", async () => {
  const w = world({
    extract: async () => {
      throw Object.assign(new Error("boom"), { code: "ffmpeg_failed" });
    },
  });
  const h = await harness(w);
  try {
    assert.deepEqual(await h.job.tick(), { kind: "failed", videoSha256: SHA("a"), errorCode: "ffmpeg_failed" });
    assert.deepEqual([h.rows.get(SHA("a"))!.state, h.rows.get(SHA("a"))!.attempts, h.rows.get(SHA("a"))!.errorCode], ["failed", 1, "ffmpeg_failed"]);
    assert.deepEqual(await h.job.tick(), { kind: "idle" }, "not before 30 minutes");
    for (let n = 2; n <= MAX_ATTEMPTS; n++) {
      h.advance(RETRY_AFTER_MS);
      assert.equal((await h.job.tick()).kind, "failed");
      assert.equal(h.rows.get(SHA("a"))!.attempts, n);
    }
    h.advance(RETRY_AFTER_MS * 10);
    assert.deepEqual(await h.job.tick(), { kind: "idle" }, "no fourth attempt");
    assert.deepEqual(await readdir(h.dir), []);
  } finally {
    await h.cleanup();
  }
});

test("AC-RC-36: the owner's decision on a channel moves its packages to the front", async () => {
  const w = world({
    channels: ["UC1", "UC2"],
    gate: { UC1: true, UC2: true },
    packages: { UC1: [pkg("V1", SHA("a"))], UC2: [pkg("V2", SHA("b"))] },
    stamps: new Map([
      ["/ws/04 Videos/V1.mp4", [settled(100)]],
      ["/ws/04 Videos/V2.mp4", [settled(100)]],
    ]),
    hashes: { "/ws/04 Videos/V1.mp4": SHA("a"), "/ws/04 Videos/V2.mp4": SHA("b") },
  });
  const h = await harness(w);
  try {
    h.job.nudge("UC2");
    assert.deepEqual(await h.job.tick(), { kind: "ready", videoSha256: SHA("b") });
    assert.deepEqual(await h.job.tick(), { kind: "ready", videoSha256: SHA("a") });
  } finally {
    await h.cleanup();
  }
});

test("AC-RC-36: one extraction at a time -- a tick during a running one is busy; another live process's lock file skips the tick", async () => {
  let release: () => void = () => undefined;
  const w = world({
    extract: async ({ outPath }) => {
      await new Promise<void>((r) => (release = r));
      await writeFile(outPath, "fp");
      return { durationSeconds: 1, frameRate: 30, bytes: 2 };
    },
  });
  const h = await harness(w);
  try {
    const first = h.job.tick();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(await h.job.tick(), { kind: "busy" });
    release();
    assert.equal((await first).kind, "ready");
  } finally {
    await h.cleanup();
  }
  // Another process (alive) holds the lock: this tick extracts nothing; once that process is gone its lock is taken over.
  let alive = true;
  const h2 = await harness(world(), { isAlive: () => alive });
  try {
    await writeFile(path.join(h2.dir, ".extracting"), "777");
    assert.deepEqual(await h2.job.tick(), { kind: "skipped", videoSha256: SHA("a"), reason: "locked" });
    assert.deepEqual(h2.hashed, []);
    alive = false;
    assert.deepEqual(await h2.job.tick(), { kind: "ready", videoSha256: SHA("a") });
  } finally {
    await h2.cleanup();
  }
});

test("AC-RC-36: a running row left by a dead process is queued again at the first tick and then done", async () => {
  const h = await harness(world());
  try {
    h.rows.set(SHA("a"), { videoSha256: SHA("a"), sizeBytes: 100, formatVersion: 1, state: "running", errorCode: null, attempts: 0, durationSeconds: null, frameRate: null, fileName: null, bytes: null, extractMs: null, createdAt: new Date(1), updatedAt: new Date(1), lastSeenAt: new Date(1) });
    assert.deepEqual(await h.job.tick(), { kind: "ready", videoSha256: SHA("a") });
  } finally {
    await h.cleanup();
  }
});

test("a shutdown during extraction queues the sha again without spending an attempt, leaves no partial file and starts nothing else", async () => {
  const w = world({
    extract: ({ signal, outPath }) =>
      new Promise((_, reject) => {
        void writeFile(outPath, "partial");
        signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { code: "ffmpeg_failed" })));
      }),
  });
  const h = await harness(w);
  try {
    const run = h.job.tick();
    await new Promise((r) => setTimeout(r, 20));
    h.job.stop();
    assert.deepEqual(await run, { kind: "skipped", videoSha256: SHA("a"), reason: "stopped" });
    const row = h.rows.get(SHA("a"))!;
    assert.deepEqual([row.state, row.attempts], ["queued", 0]);
    assert.deepEqual(await readdir(h.dir), []);
    assert.deepEqual(await h.job.tick(), { kind: "busy" }, "no new extraction after stop");
  } finally {
    await h.cleanup();
  }
});

test("ffmpeg not installed here: queued again, no attempt spent (installing it later still works)", async () => {
  const w = world({
    extract: async () => {
      throw Object.assign(new Error("ffmpeg is not installed"), { code: "no_ffmpeg" });
    },
  });
  const h = await harness(w);
  try {
    assert.deepEqual(await h.job.tick(), { kind: "skipped", videoSha256: SHA("a"), reason: "no_ffmpeg" });
    assert.deepEqual([h.rows.get(SHA("a"))!.state, h.rows.get(SHA("a"))!.attempts], ["queued", 0]);
  } finally {
    await h.cleanup();
  }
});

test("a partial file left by a killed process is removed at the first tick", async () => {
  const h = await harness(world({ packages: { UC1: [] } }));
  try {
    await writeFile(path.join(h.dir, `${SHA("z")}.fp1.tmp-99`), "x");
    await writeFile(path.join(h.dir, `${SHA("y")}.fp1`), "keep");
    assert.deepEqual(await h.job.tick(), { kind: "idle" });
    assert.deepEqual(await readdir(h.dir), [`${SHA("y")}.fp1`]);
  } finally {
    await h.cleanup();
  }
});
