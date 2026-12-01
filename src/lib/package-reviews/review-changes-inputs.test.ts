import assert from "node:assert/strict";
import test from "node:test";
import { reviewChangesInputsOf } from "./review-changes-inputs";

// BL-281 stage 2 (REVIEW_CHANGES_PLAN.md §5.2-§5.3): the hold's inputs from the recorded rows. The checking clock is the earliest
// sighting of the mp4 on the channel (a manifest rewrite does not restart it); an mp4 or manifest with no row is timed from the first
// read that met it; a fingerprint of another format is none; a damaged comparison reads as compare_failed.

const SHA = (c: string) => c.repeat(64);
const T = (ms: number) => new Date(ms);

function build(now: number, observed = new Map<string, number>()) {
  return reviewChangesInputsOf({
    channelId: "UC1",
    sources: [
      { manifestSha256: SHA("1"), videoSha256: SHA("a"), packagingJson: '{"title":"A"}', firstSeenAt: T(5000) },
      { manifestSha256: SHA("2"), videoSha256: SHA("a"), packagingJson: "not json", firstSeenAt: T(2000) },
    ],
    fingerprints: [
      { videoSha256: SHA("a"), formatVersion: 1, state: "ready", attempts: 0 },
      { videoSha256: SHA("b"), formatVersion: 0, state: "ready", attempts: 0 },
      { videoSha256: SHA("c"), formatVersion: 1, state: "weird", attempts: 0 },
    ],
    diffs: [
      { oldSha256: SHA("a"), newSha256: SHA("d"), resultJson: '{"status":"ok","segments":[{"fromSeconds":1,"toSeconds":2,"kinds":["picture"]}],"stats":{}}' },
      { oldSha256: SHA("a"), newSha256: SHA("e"), resultJson: '{"status":"unavailable","reason":"frame_rate_differs"}' },
      { oldSha256: SHA("a"), newSha256: SHA("f"), resultJson: '{"status":"ok","segments":[{"fromSeconds":2,"toSeconds":1,"kinds":["picture"]}]}' },
      { oldSha256: SHA("a"), newSha256: SHA("0"), resultJson: "{broken" },
    ],
    observed,
    formatVersion: 1,
    maxAttempts: 3,
    now,
  });
}

test("snapshots, the checking clock and remembered first reads", () => {
  const observed = new Map<string, number>();
  const inputs = build(10_000, observed);
  assert.deepEqual(inputs.sourceOf(SHA("1")), { videoSha256: SHA("a"), packaging: { title: "A" }, firstSeenAtMs: 5000 });
  assert.equal(inputs.sourceOf(SHA("2"))?.packaging, null);
  assert.equal(inputs.sourceOf(SHA("9")), null);
  assert.equal(inputs.firstSeenOfVideo(SHA("a")), 2000, "the earliest sighting of the mp4, not the latest manifest's");
  assert.equal(inputs.firstSeenOfVideo(SHA("z")), 10_000, "never recorded: from this read");
  assert.equal(inputs.firstSeenOfManifest(SHA("1")), 5000);
  assert.equal(inputs.firstSeenOfManifest(SHA("8")), 10_000);
  // A later read remembers the first one.
  const later = build(70_000, observed);
  assert.equal(later.firstSeenOfVideo(SHA("z")), 10_000);
  assert.equal(later.firstSeenOfManifest(SHA("8")), 10_000);
});

test("fingerprints of the current format only; comparisons as stored, damaged ones compare_failed", () => {
  const inputs = build(10_000);
  assert.deepEqual(inputs.fingerprint(SHA("a")), { state: "ready", attempts: 0 });
  assert.equal(inputs.fingerprint(SHA("b")), null, "another format is none");
  assert.equal(inputs.fingerprint(SHA("c")), null);
  assert.deepEqual(inputs.diff(SHA("a"), SHA("d")), { status: "ok", segments: [{ fromSeconds: 1, toSeconds: 2, kinds: ["picture"] }] });
  assert.deepEqual(inputs.diff(SHA("a"), SHA("e")), { status: "unavailable", reason: "frame_rate_differs" });
  assert.deepEqual(inputs.diff(SHA("a"), SHA("f")), { status: "unavailable", reason: "compare_failed" });
  assert.deepEqual(inputs.diff(SHA("a"), SHA("0")), { status: "unavailable", reason: "compare_failed" });
  assert.equal(inputs.diff(SHA("d"), SHA("a")), null, "a pair is ordered");
});
