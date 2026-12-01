import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { reviewChangesInputsOf, type OwnerReviewState, type PackageReviewDecision } from "@/lib/package-reviews";
import { isDomainError } from "@/lib/shared-domain";
import { createReviewChangesCheck, type CheckPackage, type ReviewChangesCheckDeps } from "./review-changes-check";

// BL-281 stage 3 (docs/roadmap/plans/REVIEW_CHANGES_PLAN.md §5.5, ADR 0078 §6): the agents' read-only changes check, against
// AC-RC-26..28 and the stage-3 brief's negatives (another channel, an unknown video, a malformed draft, a draft that covers everything
// versus one that leaves a gap, checking, unavailable). Every expected value is stated by hand from the plan; the recorded rows go
// through package-reviews' own reader (`reviewChangesInputsOf`) as the production read does.

const CH = "UC_check";
const SHA = (c: string) => c.repeat(64);
const OLD = SHA("a");
const NEW = SHA("b");
const M1 = SHA("1"); // the manifest the owner returned (stated OLD)
const M2 = SHA("2"); // the re-packaged manifest (states NEW)
const NOW = Date.parse("2026-12-01T12:00:00Z");
const SETTLED = { size: 120, mtimeMs: NOW - 3_600_000, ctimeMs: NOW - 3_600_000, dev: 1, ino: 2 };

const returned: PackageReviewDecision = {
  id: "pr_1",
  manifestSha256: M1,
  video: "V31",
  thumbnailSha256: null,
  kind: "returned",
  comment: "Холодильник открыт.",
  by: "owner",
  device: "mac",
  at: "2026-11-30T10:00:00.000Z",
  seq: 1,
  videoSha256: OLD,
  videoSizeBytes: 100,
};

const pic = (fromSeconds: number, toSeconds: number) => ({ fromSeconds, toSeconds, kinds: ["picture"] });
const timed = (fromSeconds: number, toSeconds: number, areas: string[], text = "Поправил это место.") => ({ fromSeconds, toSeconds, areas, text });
const TWO = [pic(0, 8.6), pic(34.2, 52.4)];
const BOTH = [timed(0, 8.5, ["picture"], "Холодильник закрыт."), timed(34, 52, ["picture"], "Персонаж без бутылки.")];

type World = {
  connected?: string[];
  packages?: CheckPackage[] | "no_workspace" | "workspace_unavailable";
  state?: OwnerReviewState;
  fingerprints?: Array<{ videoSha256: string; state: string; attempts?: number }>;
  diffs?: Array<{ oldSha256: string; newSha256: string; result: unknown }>;
  stamp?: typeof SETTLED | null;
  hash?: string;
  now?: number;
};

const v31 = (over: Partial<CheckPackage> = {}): CheckPackage => ({ video: "V31", manifestSha256: M2, videoSha256: NEW, sizeBytes: 120, uploaded: false, videoRelativePath: "04 Videos/12 December/1207 V31/V31.mp4", ...over });

function setup(w: World = {}) {
  const calls = { wake: 0, hash: 0 };
  const observed = new Map<string, number>();
  const sources = [
    { manifestSha256: M1, videoSha256: OLD, packagingJson: JSON.stringify({ title: "A" }), firstSeenAt: new Date(NOW - 2 * 86_400_000) },
    { manifestSha256: M2, videoSha256: NEW, packagingJson: JSON.stringify({ title: "A" }), firstSeenAt: new Date(NOW - 10 * 60_000) },
  ];
  const deps: ReviewChangesCheckDeps = {
    channelConnected: async (channelId) => (w.connected ?? [CH]).includes(channelId),
    packages: async () => w.packages ?? [v31(), { video: "V30", manifestSha256: SHA("3"), videoSha256: SHA("c"), sizeBytes: 50, uploaded: true, videoRelativePath: "x/V30.mp4" }],
    resolve: async (_c, rel) => `/workspace/${rel}`,
    reviewState: async () => w.state ?? { required: true, decisions: [returned], aliases: new Map() },
    inputs: async (channelId) =>
      reviewChangesInputsOf({
        channelId,
        sources,
        fingerprints: (w.fingerprints ?? [
          { videoSha256: OLD, state: "ready" },
          { videoSha256: NEW, state: "ready" },
        ]).map((f) => ({ videoSha256: f.videoSha256, formatVersion: 1, state: f.state, attempts: f.attempts ?? 0 })),
        diffs: (w.diffs ?? [{ oldSha256: OLD, newSha256: NEW, result: { status: "ok", segments: TWO } }]).map((d) => ({ oldSha256: d.oldSha256, newSha256: d.newSha256, resultJson: JSON.stringify(d.result) })),
        observed,
        formatVersion: 1,
        maxAttempts: 3,
        now: w.now ?? NOW,
      }),
    statStamp: async () => {
      if (w.stamp === null) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return w.stamp ?? SETTLED;
    },
    hashFile: async () => {
      calls.hash++;
      return w.hash ?? NEW;
    },
    now: () => w.now ?? NOW,
    wake: () => {
      calls.wake++;
    },
  };
  return { check: createReviewChangesCheck(deps).check, calls, world: w };
}

const rejectsWith = (code: string) => (error: unknown) => isDomainError(error) && error.code === code;

test("AC-RC-27: a channel not connected here (another owner's, or a typo) is refused before anything is read", async () => {
  const { check, calls } = setup({ connected: ["UC_other"] });
  await assert.rejects(check({ channelId: CH, video: "V31" }), rejectsWith("CHANNEL_NOT_ACTIVE"));
  assert.equal(calls.hash, 0);
});

test("an unknown video is review_changes_video_not_found; a channel without a workspace is package_no_workspace", async () => {
  await assert.rejects(setup().check({ channelId: CH, video: "V99" }), rejectsWith("review_changes_video_not_found"));
  await assert.rejects(setup({ packages: "no_workspace" }).check({ channelId: CH, video: "V31" }), rejectsWith("package_no_workspace"));
  await assert.rejects(setup({ packages: "workspace_unavailable" }).check({ channelId: CH, video: "V31" }), rejectsWith("package_workspace_unavailable"));
});

test("a malformed draft: not a list, or more than 200 entries -> validation_failed; a bad video code -> validation_failed", async () => {
  const { check } = setup();
  await assert.rejects(check({ channelId: CH, video: "V31", changes: { fromSeconds: 0 } }), rejectsWith("validation_failed"));
  await assert.rejects(check({ channelId: CH, video: "V31", changes: Array.from({ length: 201 }, () => timed(0, 1, ["picture"])) }), rejectsWith("validation_failed"));
  await assert.rejects(check({ channelId: CH, video: "../V31" }), rejectsWith("validation_failed"));
});

test("AC-RC-18 via the tool: malformed draft entries cover nothing and are listed with their reasons", async () => {
  const r = await setup().check({ channelId: CH, video: "V31", changes: [{ fromSeconds: 0, toSeconds: 8.5, areas: ["picture"] }, timed(52, 34, ["picture"]), "text", timed(34, 52, ["colour"])] });
  assert.equal(r.state, "ready");
  assert.equal(r.changesSource, "draft");
  assert.deepEqual(
    r.entries.map((e) => [e.index, e.valid, e.problems]),
    [
      [0, false, ["text_missing"]],
      [1, false, ["to_before_from"]],
      [2, false, ["not_object"]],
      [3, false, ["area_unknown"]],
    ]
  );
  assert.equal(r.uncovered, 2);
});

test("AC-RC-28 / AC-RC-26: a draft covering everything answers uncovered 0, yet the gate's hold (from the manifest on disk) stays", async () => {
  const { check } = setup();
  const manifestOnly = await check({ channelId: CH, video: "V31" });
  assert.equal(manifestOnly.state, "ready");
  assert.equal(manifestOnly.changesSource, "manifest");
  assert.deepEqual(
    manifestOnly.segments.map((s) => [s.id, s.fromSeconds, s.toSeconds, s.kinds, s.covered]),
    [
      ["s1", 0, 8.6, ["picture"], false],
      ["s2", 34.2, 52.4, ["picture"], false],
    ]
  );
  assert.equal(manifestOnly.uncovered, 2);
  assert.equal(manifestOnly.held, "owner_review_changes_uncommented");
  assert.deepEqual(manifestOnly.baseline, { videoSha256: OLD, decision: "returned", decidedAt: "2026-11-30T10:00:00.000Z" });

  const drafted = await check({ channelId: CH, video: "V31", changes: BOTH });
  assert.equal(drafted.uncovered, 0);
  assert.deepEqual(drafted.segments.map((s) => [s.id, s.covered, s.coveredBy]), [
    ["s1", true, [0]],
    ["s2", true, [1]],
  ]);
  assert.deepEqual(drafted.entries.map((e) => [e.index, e.valid, e.segments, e.nothingDetected]), [
    [0, true, ["s1"], false],
    [1, true, ["s2"], false],
  ]);
  // The draft affected only this answer: the gate still reads the manifest, and a call without the draft is uncovered again.
  assert.equal(drafted.held, "owner_review_changes_uncommented");
  assert.equal((await check({ channelId: CH, video: "V31" })).uncovered, 2);

  // The same list written into the manifest releases the hold on the next read.
  const written = await setup({ packages: [v31({ reviewChanges: BOTH })] }).check({ channelId: CH, video: "V31" });
  assert.equal(written.uncovered, 0);
  assert.equal(written.held, null);
});

test("a draft that leaves a gap names the uncovered segment; an entry over nothing detected is ❔ and never covers", async () => {
  const r = await setup().check({ channelId: CH, video: "V31", changes: [BOTH[0], timed(300, 305, ["picture"], "Сменил цвет фона.")] });
  assert.equal(r.uncovered, 1);
  assert.equal(r.uncoveredSegments, 1);
  assert.deepEqual(r.segments.filter((s) => !s.covered).map((s) => [s.id, s.missingKinds]), [["s2", ["picture"]]]);
  assert.deepEqual(r.entries.map((e) => [e.index, e.nothingDetected]), [
    [0, false],
    [1, true],
  ]);
  // A blanket 0:00–end entry covers nothing (AC-RC-20 through the tool).
  const blanket = await setup().check({ channelId: CH, video: "V31", changes: [timed(0, 927, ["picture"], "Много правок.")] });
  assert.equal(blanket.uncovered, 2);
  assert.equal(blanket.entries[0].tight, false);
});

test("AC-RC-27: the comparison not stored yet -> checking with the wait id, the job is woken; the stored result answers the next call", async () => {
  const pending = setup({ diffs: [] });
  const first = await pending.check({ channelId: CH, video: "V31" });
  assert.equal(first.state, "checking");
  assert.equal(first.jobId, "V31");
  assert.deepEqual(first.wait, { target: "review_changes", id: "V31", channelId: CH });
  // Bounded 60 minutes from when this computer first saw the new mp4 (its manifest snapshot, 10 minutes ago).
  assert.equal(first.checkingUntil, new Date(NOW - 10 * 60_000 + 60 * 60_000).toISOString());
  assert.equal(first.held, "owner_review_changes_checking");
  assert.equal(pending.calls.wake, 1);
  // The job stored the comparison: the next call answers from it (cached by the sha pair), nothing is computed in the call.
  pending.world.diffs = [{ oldSha256: OLD, newSha256: NEW, result: { status: "ok", segments: TWO } }];
  const second = await pending.check({ channelId: CH, video: "V31" });
  assert.equal(second.state, "ready");
  assert.equal(second.segments.length, 2);
  assert.equal(pending.calls.wake, 1);
  // A file still being written (changed within the last seconds) is checking too.
  const settling = await setup({ stamp: { ...SETTLED, mtimeMs: NOW - 500, ctimeMs: NOW - 500 } }).check({ channelId: CH, video: "V31" });
  assert.equal(settling.state, "checking");
});

test("unavailable: frame rates differ, the extraction failed for good, the 60 minutes passed -- with the reason; no_baseline", async () => {
  const frame = await setup({ diffs: [{ oldSha256: OLD, newSha256: NEW, result: { status: "unavailable", reason: "frame_rate_differs" } }] }).check({ channelId: CH, video: "V31" });
  assert.deepEqual([frame.state, frame.reason, frame.held], ["unavailable", "frame_rate_differs", null]);
  const failed = await setup({ diffs: [], fingerprints: [{ videoSha256: OLD, state: "ready" }, { videoSha256: NEW, state: "failed", attempts: 3 }] }).check({ channelId: CH, video: "V31" });
  assert.deepEqual([failed.state, failed.reason], ["unavailable", "check_failed"]);
  const late = await setup({ diffs: [], now: NOW + 60 * 60_000 }).check({ channelId: CH, video: "V31" });
  assert.deepEqual([late.state, late.reason], ["unavailable", "check_timeout"]);
  const noBase = await setup({ fingerprints: [{ videoSha256: NEW, state: "ready" }] }).check({ channelId: CH, video: "V31" });
  assert.equal(noBase.state, "no_baseline");
  assert.equal(noBase.held, null);
});

test("the answer is only about the manifest's bytes: a different file is file_differs_from_manifest, a missing one video_missing", async () => {
  const other = SHA("e");
  const differs = await setup({ hash: other }).check({ channelId: CH, video: "V31", changes: BOTH });
  assert.deepEqual([differs.state, differs.reason, differs.current], ["unavailable", "file_differs_from_manifest", { videoSha256: NEW, sizeBytes: 120, fileSha256: other }]);
  assert.deepEqual(differs.segments, []);
  const bigger = setup({ stamp: { ...SETTLED, size: 999 } });
  const sized = await bigger.check({ channelId: CH, video: "V31" });
  assert.deepEqual([sized.state, sized.reason], ["unavailable", "file_differs_from_manifest"]);
  assert.equal(bigger.calls.hash, 0, "a size that differs is told without hashing");
  const missing = await setup({ stamp: null }).check({ channelId: CH, video: "V31" });
  assert.deepEqual([missing.state, missing.reason], ["unavailable", "video_missing"]);
});

test("nothing to check: gate off, uploaded, first review (no hashing), the same media (its file checked)", async () => {
  const off = setup({ state: { required: false, decisions: [], aliases: new Map() } });
  assert.equal((await off.check({ channelId: CH, video: "V31" })).state, "not_required");
  const uploaded = await setup().check({ channelId: CH, video: "V30" });
  assert.equal(uploaded.state, "uploaded");
  const first = setup({ state: { required: true, decisions: [], aliases: new Map() } });
  assert.equal((await first.check({ channelId: CH, video: "V31" })).state, "first_review");
  const same = setup({ state: { required: true, decisions: [{ ...returned, kind: "approved", comment: null, videoSha256: NEW, videoSizeBytes: 120 }], aliases: new Map() } });
  assert.equal((await same.check({ channelId: CH, video: "V31" })).state, "same_media");
  assert.equal(off.calls.hash + first.calls.hash, 0);
});

test("the stale manifest: the owner returned M1 (mp4 A), the factory overwrote the mp4 in place, M1 still states A -> file_differs_from_manifest, never same_media", async () => {
  const stale = v31({ manifestSha256: M1, videoSha256: OLD, sizeBytes: 120 });
  const r = await setup({ packages: [stale], hash: NEW }).check({ channelId: CH, video: "V31" });
  assert.deepEqual([r.state, r.reason, r.current.fileSha256], ["unavailable", "file_differs_from_manifest", NEW]);
  // The same manifest whose file is still those bytes: same_media (nothing to compare).
  assert.equal((await setup({ packages: [stale], hash: OLD }).check({ channelId: CH, video: "V31" })).state, "same_media");
});

test("a V code recoded to an S code (BL-263 alias) finds the S package", async () => {
  const { check } = setup({ packages: [v31({ video: "S4" })], state: { required: true, decisions: [returned], aliases: new Map([["V31", "S4"]]) } });
  const r = await check({ channelId: CH, video: "V31" });
  assert.equal(r.video, "S4");
  assert.equal(r.state, "ready");
});

test("ADR 0078 §6 / AC-RC-27: the check is read-only -- its files name no writer, owner surface, decision or wake file", async () => {
  const src = path.resolve(process.cwd(), "src/composition");
  const core = await readFile(path.join(src, "review-changes-check.ts"), "utf8");
  const production = await readFile(path.join(src, "review-changes-production.ts"), "utf8");
  const wiring = production.slice(production.indexOf("export function createProductionReviewChangesCheck"));
  for (const [name, text] of [
    ["review-changes-check.ts", core],
    ["createProductionReviewChangesCheck", wiring],
  ] as const) {
    for (const forbidden of [/\bput[A-Z]\w*\(/, /\brecord[A-Z]\w*\(/, /writeFile|rename\(|rm\(|unlink/, /OwnerCore|OwnerSurface|decide\(|carryReviewDecision/, /youtube-write-gateway|review-notify|wake-file/i, /extractFingerprint|compareFingerprint/]) {
      assert.equal(forbidden.test(text), false, `${name} matches ${forbidden}`);
    }
  }
});
