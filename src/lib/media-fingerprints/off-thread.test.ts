import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildFingerprint, movingSource, type Piece } from "@/test-support/media-fingerprint-fixtures";
import { createFingerprintWriter } from "./file-format";
import { COMPARE_WORKER_SCRIPT, compareEnvironmentProblem, compareFingerprintFiles, CompareOffThreadError } from "./off-thread";
import { compareFingerprints, FINGERPRINT_FORMAT_VERSION, PICTURE_PIXELS, type Fingerprint } from "./index";

// BL-281 stage 2 (REVIEW_CHANGES_PLAN.md §5.1, §10): the comparison runs in a worker thread with the reading of both files; its
// answer is the pure comparison's, a file of another video is refused, a timeout and an abort terminate the thread.

const main = movingSource(1);
const other = movingSource(2);
const P = (source: typeof main, from: number, to: number): Piece => ({ source, from, to });
const SHA = (c: string) => c.repeat(64);

async function writeFp(file: string, fp: Fingerprint, sha: string) {
  const writer = createFingerprintWriter(file, { formatVersion: FINGERPRINT_FORMAT_VERSION, videoSha256: sha, frameRate: fp.frameRate, durationSeconds: fp.durationSeconds, hasSound: fp.hasSound, soundFrames: fp.soundFrames }, fp.sound);
  for (let k = 0; k < fp.pictureFrames; k++) await writer.writePicture(Buffer.from(fp.picture.subarray(k * PICTURE_PIXELS, (k + 1) * PICTURE_PIXELS)));
  await writer.close();
}

test("the worker answers exactly what the pure comparison answers (a 5 s picture replacement)", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fp-offthread-"));
  try {
    const before = buildFingerprint({ picture: [P(main, 0, 60)] });
    const after = buildFingerprint({ picture: [P(main, 0, 20), P(other, 20, 25), P(main, 25, 60)], sound: [P(main, 0, 60)] });
    await writeFp(path.join(dir, "a.fp1"), before, SHA("a"));
    await writeFp(path.join(dir, "b.fp1"), after, SHA("b"));
    const result = await compareFingerprintFiles({ oldPath: path.join(dir, "a.fp1"), newPath: path.join(dir, "b.fp1"), oldSha256: SHA("a"), newSha256: SHA("b") });
    const expected = compareFingerprints(before, after);
    assert.equal(result.status, "ok");
    assert.equal(expected.status, "ok");
    if (result.status === "ok" && expected.status === "ok") {
      assert.deepEqual(result.segments, expected.segments);
      assert.equal(result.segments.length, 1);
    }
    // A file that is not the video asked for is refused, never compared.
    await assert.rejects(compareFingerprintFiles({ oldPath: path.join(dir, "a.fp1"), newPath: path.join(dir, "b.fp1"), oldSha256: SHA("a"), newSha256: SHA("c") }), (e: unknown) => e instanceof CompareOffThreadError && e.code === "sha_mismatch");
    // A missing file: unreadable.
    await assert.rejects(compareFingerprintFiles({ oldPath: path.join(dir, "none.fp1"), newPath: path.join(dir, "b.fp1"), oldSha256: SHA("a"), newSha256: SHA("b") }), (e: unknown) => e instanceof CompareOffThreadError && e.code === "unreadable");
    // Garbage: unreadable.
    await writeFile(path.join(dir, "bad.fp1"), "x");
    await assert.rejects(compareFingerprintFiles({ oldPath: path.join(dir, "bad.fp1"), newPath: path.join(dir, "b.fp1"), oldSha256: SHA("a"), newSha256: SHA("b") }), (e: unknown) => e instanceof CompareOffThreadError && e.code === "unreadable");
    // An abort before the start, and a time limit too short to finish, terminate without a result.
    await assert.rejects(compareFingerprintFiles({ oldPath: path.join(dir, "a.fp1"), newPath: path.join(dir, "b.fp1"), oldSha256: SHA("a"), newSha256: SHA("b") }, { signal: AbortSignal.abort() }), (e: unknown) => e instanceof CompareOffThreadError && e.code === "aborted");
    await assert.rejects(compareFingerprintFiles({ oldPath: path.join(dir, "a.fp1"), newPath: path.join(dir, "b.fp1"), oldSha256: SHA("a"), newSha256: SHA("b") }, { timeoutMs: 1 }), (e: unknown) => e instanceof CompareOffThreadError && e.code === "timeout");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// BL-281 review: a computer that cannot run the worker at all (its sources missing from the server's folder, a Node without type
// stripping or registerHooks) is told apart as `environment` before any thread starts -- the job stores compare_failed for it.
test("an environment that cannot run the worker answers `environment`, never a thread", async () => {
  const real = path.join(process.cwd(), COMPARE_WORKER_SCRIPT);
  assert.equal(compareEnvironmentProblem(real), null, "this repository and this Node can run it");
  assert.equal(compareEnvironmentProblem("/nowhere/src/lib/media-fingerprints/compare-worker.mjs"), "missing compare-worker.mjs");
  assert.equal(compareEnvironmentProblem(real, { typescript: false, registerHooks: () => undefined }), "node_without_type_stripping");
  assert.equal(compareEnvironmentProblem(real, { typescript: "strip", registerHooks: undefined }), "node_without_register_hooks");
  await assert.rejects(
    compareFingerprintFiles({ oldPath: "/a", newPath: "/b", oldSha256: SHA("a"), newSha256: SHA("b") }, { workerScript: "/nowhere/compare-worker.mjs" }),
    (e: unknown) => e instanceof CompareOffThreadError && e.code === "environment"
  );
});
