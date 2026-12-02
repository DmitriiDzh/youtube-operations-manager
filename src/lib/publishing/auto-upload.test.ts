import assert from "node:assert/strict";
import type { PackageProblem } from "./packages";
import test from "node:test";
import type { StoredPublishingUpload } from "@/lib/db";
import { createAutoPrivateUpload, type AutoUploadDeps, type AutoUploadWaiting, type SlotDecision } from "./auto-upload";
import type { ScannedPackage } from "./package-scan";
import { mediaKeyOf } from "./owner-review-gate";
import { ownerReviewStateOf, reviewGateOf, triedKeysOf } from "@/lib/package-reviews/model";
import type { PackageReviewsSnapshot } from "@/lib/package-reviews";
import { packageProblems, type ReleasePackage } from "./packages";
import { DEFAULT_PUBLISHING_SETTINGS } from "./settings";
import { createUploadApproval, type UploadApprovalDeps } from "./upload-approval";
import { holdsPackage } from "./upload-runner";

// BL-209 (FO-REQ-0036; docs/roadmap/plans/AUTO_PRIVATE_UPLOAD_PLAN.md "Acceptance", written before the code; ADR 0046). The
// automatic private upload against fakes, through the REAL approval checks (`createUploadApproval().queueAutomatic`): a package is
// queued only while the owner's switch is on, only when it is ready by the scan's own checks (`packageProblems`), only when its
// manifest names the video's SHA-256 and the file matches it (size first, the hash only then, once), once per manifest version,
// and never past the day's `videos.insert` bucket. Expected values are worked out by hand from the plan.

const NOW = new Date("2026-10-21T12:00:00Z");
const CHANNEL = "UC_t";
const OWNER = "u-owner";
const SETTINGS = { ...DEFAULT_PUBLISHING_SETTINGS, playlistId: "PL_jazz" };
/** The video file's real SHA-256 in these tests (64 hex digits), and another one. */
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function release(video: string, over: Partial<ReleasePackage> = {}): ReleasePackage {
  return {
    channelId: CHANNEL,
    video,
    mix: 1,
    plannedPublishDate: "2026-10-24",
    files: { video: `${video} Tropico Jazz.mp4`, thumbnail: `Thumbnail_${video}_A.jpg` },
    sizeBytes: 1000,
    durationSeconds: 7200,
    title: `Title ${video}`,
    description: "00:00 A\n10:00 B\n20:00 C",
    tags: ["jazz"],
    defaultLanguage: "en",
    defaultAudioLanguage: "en",
    ready: true,
    problems: [],
    sha256: HASH_A,
    ...over,
  };
}

/** A package as the scan reports it: its state from the scan's own checks (`packageProblems`) on a video of `fileBytes`. */
function scanned(pkg: ReleasePackage, manifestSha256: string, fileBytes = pkg.sizeBytes): ScannedPackage {
  const folder = `04 Videos/10 October/1024 ${pkg.video}`;
  const problems = packageProblems(
    pkg,
    {
      video: { exists: true, sizeBytes: fileBytes, durationSeconds: 7200 },
      thumbnail: { exists: true, sizeBytes: 300_000, kind: "jpeg" },
      youtubeRecordExists: false,
      sameTitleVideoId: null,
    },
    { channelId: CHANNEL, defaultLanguage: "en", defaultAudioLanguage: "en" }
  );
  return {
    manifestPath: `${folder}/${pkg.video}_release.json`,
    folder,
    video: pkg.video,
    title: pkg.title,
    plannedPublishDate: pkg.plannedPublishDate,
    thumbnailPath: `${folder}/${pkg.files.thumbnail}`,
    sizeBytes: pkg.sizeBytes,
    durationSeconds: pkg.durationSeconds,
    state: problems.length > 0 ? "not_ready" : "ready",
    problems,
    youtube: null,
    // BL-243: required on every scanned package (no upload record: unknown).
    existsOnChannel: null,
    checkedAt: null,
    pkg,
    manifestSha256,
  };
}

function harness(initial: { packages: ScannedPackage[]; enabled?: boolean; files?: Record<string, { bytes: number; mtimeMs: number; hash: string }>; slots?: Map<string, SlotDecision>; now?: () => Date; statFile?: AutoUploadDeps["statFile"] }) {
  const state = {
    enabled: initial.enabled ?? true,
    packages: initial.packages,
    files: initial.files ?? {},
    rows: [] as StoredPublishingUpload[],
    insertsToday: 0,
    peers: new Map<string, { host: string | null; uploaded: boolean }>(),
    hashCalls: [] as string[],
    mismatches: [] as Array<Record<string, unknown>>,
    audits: [] as Array<Record<string, unknown>>,
    waitingLog: [] as AutoUploadWaiting[],
    saved: [] as AutoUploadWaiting[][],
    channels: [{ channelId: CHANNEL, userId: OWNER as string | null }],
    quotaShort: false,
    noWorkspace: false,
  };
  let id = 0;
  const approvalDeps: UploadApprovalDeps = {
    scan: async () => ({ status: "ok", packages: state.packages }),
    // BL-279 (new requirement, owner TG 4964): a channel uploads only once its publishing settings were saved -- a saved one here.
    settings: async () => ({ channelId: CHANNEL, settings: SETTINGS, defaults: DEFAULT_PUBLISHING_SETTINGS, saved: ["playlistId"], conflictedFields: [] }),
    liveVideos: async () => new Set(state.rows.filter(holdsPackage).map((row) => row.video)),
    peerUploads: async () => state.peers,
    insertsToday: async () => state.insertsToday,
    pending: async () => ({ inserts: state.rows.filter((row) => row.status === "queued").length, units: 0 }),
    checkUnits: async (units) =>
      state.quotaShort
        ? { decision: "insufficient", estimatedUnits: units, remainingUnits: 10, resetsAt: "2026-10-22T07:00:00.000Z" }
        : { decision: "allow", estimatedUnits: units, remainingUnits: 9000 },
    insert: async (rows) => {
      if (rows.some((row) => state.rows.some((held) => held.video === row.video && holdsPackage(held)))) return false;
      state.rows.push(...rows);
      return true;
    },
    newId: () => `up-${++id}`,
    audit: async ({ detail }) => void state.audits.push(detail),
    clock: { now: () => NOW },
  };
  const approval = createUploadApproval(approvalDeps);
  const deps: AutoUploadDeps = {
    enabled: async () => state.enabled,
    channels: async () => state.channels,
    scan: async () => (state.noWorkspace ? { status: "no_workspace" } : { status: "ok", packages: state.packages }),
    liveVideos: approvalDeps.liveVideos,
    peerUploads: approvalDeps.peerUploads,
    // Review M1: every row here counts as tried, automatic or the owner's, whatever its status. BL-265 (ADR 0072 §6): by the real
    // rule -- a row that froze the mp4's sha256 makes its media tried, an older row its manifest (no review gate on this channel).
    triedHashes: async () => {
      const keys = triedKeysOf(ownerReviewStateOf({ exists: false, required: null, decisions: {} }), state.rows.map((row) => ({ manifestSha256: row.manifestSha256, video: row.video, videoSha256: (JSON.parse(row.packageJson) as { videoSha256?: string }).videoSha256 ?? null, sizeBytes: row.totalBytes, status: row.status, videoId: row.videoId, createdAtMs: row.createdAt.getTime() })));
      return { manifests: keys.manifests, media: new Set(keys.media.map((k) => mediaKeyOf(k.video, k.videoSha256, k.sizeBytes))) };
    },
    videoFile: async (_channelId, relativePath) => {
      const file = state.files[relativePath];
      return file ? { path: `/ws/${relativePath}`, bytes: file.bytes, mtimeMs: file.mtimeMs } : null;
    },
    hashFile: async (path) => {
      state.hashCalls.push(path);
      const file = state.files[path.replace(/^\/ws\//, "")];
      return file.hash;
    },
    queue: (input) => approval.queueAutomatic(input),
    logMismatch: async (args) => void state.mismatches.push(args),
    hashCache: new Map(),
    loggedMismatches: new Set(),
    logWaiting: async (entry) => void state.waitingLog.push(entry),
    saveWaiting: async (entries) => void state.saved.push(entries),
    waiting: new Map(),
    // BL-225 stage 3: the plan's slot decisions (absent: the plan module is not plugged in).
    ...(initial.slots ? { slotDecisions: async () => initial.slots!, now: () => NOW } : {}),
    ...(initial.now ? { now: initial.now } : {}),
    ...(initial.statFile ? { statFile: initial.statFile } : {}),
  };
  return { state, auto: createAutoPrivateUpload(deps) };
}

const videoPath = (p: ScannedPackage) => `${p.folder}/${p.pkg!.files.video}`;
const fileOf = (p: ScannedPackage, over: Partial<{ bytes: number; mtimeMs: number; hash: string }> = {}) => ({ [videoPath(p)]: { bytes: 1000, mtimeMs: 1, hash: HASH_A, ...over } });

test("AC-AU-01: switched off (the default) a ready, matching package is never queued and nothing is hashed", async () => {
  const p = scanned(release("V65"), "mf-1");
  const h = harness({ packages: [p], enabled: false, files: fileOf(p) });
  const result = await h.auto.tick();
  assert.deepEqual(result, { enabled: false, queued: [], waiting: null, reasons: [] });
  assert.deepEqual([h.state.rows.length, h.state.hashCalls.length, h.state.audits.length], [0, 0, 0]);
});

test("AC-AU-02: switched on, ready, size and SHA-256 match -> one private row without a date, marked automatic, and one log event", async () => {
  const p = scanned(release("V65"), "mf-1");
  const h = harness({ packages: [p], files: fileOf(p) });
  const result = await h.auto.tick();
  assert.deepEqual(result.queued, [{ channelId: CHANNEL, video: "V65", uploadId: "up-1", manifestSha256: "mf-1" }]);
  assert.equal(h.state.rows.length, 1);
  const row = h.state.rows[0];
  assert.deepEqual(
    [row.channelId, row.video, row.publishAt, row.automatic, row.status, row.approvedBy, row.manifestSha256, row.totalBytes],
    [CHANNEL, "V65", null, true, "queued", OWNER, "mf-1", 1000]
  );
  assert.deepEqual(h.state.audits, [
    {
      event: "publishing.upload_auto_queued",
      at: "2026-10-21T12:00:00.000Z",
      channelId: CHANNEL,
      uploadId: "up-1",
      video: "V65",
      manifestSha256: "mf-1",
      switchOn: true,
      publishAt: null,
      uploadPrivate: true,
      publish: false,
      automatic: true,
    },
  ]);
  assert.deepEqual(h.state.hashCalls, [`/ws/${videoPath(p)}`]);
});

test("AC-AU-03: a manifest without `sha256` is not queued (the owner's approval only) and its video is not hashed", async () => {
  const p = scanned(release("V65", { sha256: null }), "mf-1");
  const h = harness({ packages: [p], files: fileOf(p) });
  assert.deepEqual((await h.auto.tick()).queued, []);
  assert.deepEqual([h.state.rows.length, h.state.hashCalls.length], [0, 0]);
});

test("AC-AU-04: a video whose size differs from the manifest's is not queued and not hashed", async () => {
  // The file changed after the scan (the scan saw 1000 bytes, the file has 999 now).
  const changed = scanned(release("V65"), "mf-1");
  const h1 = harness({ packages: [changed], files: fileOf(changed, { bytes: 999 }) });
  assert.deepEqual((await h1.auto.tick()).queued, []);
  assert.deepEqual([h1.state.rows.length, h1.state.hashCalls.length], [0, 0]);
  // The scan itself saw the other size: not ready (video_size_differs).
  const differs = scanned(release("V66"), "mf-2", 999);
  assert.equal(differs.state, "not_ready");
  const h2 = harness({ packages: [differs], files: fileOf(differs, { bytes: 999 }) });
  assert.deepEqual((await h2.auto.tick()).queued, []);
  assert.deepEqual([h2.state.rows.length, h2.state.hashCalls.length], [0, 0]);
});

test("AC-AU-05: same size, another SHA-256 -> not queued, logged once; a second tick with the same manifest and file does not hash again", async () => {
  const p = scanned(release("V65"), "mf-1");
  const h = harness({ packages: [p], files: fileOf(p, { hash: HASH_B }) });
  assert.deepEqual((await h.auto.tick()).queued, []);
  assert.deepEqual((await h.auto.tick()).queued, []);
  assert.equal(h.state.rows.length, 0);
  assert.equal(h.state.hashCalls.length, 1);
  assert.deepEqual(h.state.mismatches, [{ channelId: CHANNEL, video: "V65", manifestSha256: "mf-1", expected: HASH_A, actual: HASH_B }]);
  // The file was replaced (a new mtime): hashed once more -- now it matches and is queued.
  h.state.files = fileOf(p, { mtimeMs: 2, hash: HASH_A });
  assert.deepEqual((await h.auto.tick()).queued.map((q) => q.video), ["V65"]);
  assert.equal(h.state.hashCalls.length, 2);
});

test("BL-277: a video hashed within 2 s of its last change, then replaced by another of the same size and the same whole-second mtime, is hashed again", async () => {
  // HFS+ (the T9 disk) keeps whole seconds: the replacement carries exactly the stamp of the file hashed a moment ago.
  const p = scanned(release("V65"), "mf-1");
  const written = NOW.getTime() - 1_000;
  const h = harness({ packages: [p], files: fileOf(p, { mtimeMs: written, hash: HASH_B }), now: () => NOW });
  assert.deepEqual((await h.auto.tick()).queued, []);
  assert.equal(h.state.mismatches.length, 1);
  h.state.files = fileOf(p, { mtimeMs: written, hash: HASH_A });
  assert.deepEqual((await h.auto.tick()).queued.map((q) => q.video), ["V65"], "the stale SHA-256 of the replaced file is never reused");
  assert.equal(h.state.hashCalls.length, 2);
});

test("BL-277 (review): a video whose stamp changed while it was hashed is not kept -- the next tick hashes it again", async () => {
  const p = scanned(release("V65"), "mf-1");
  let changedDuringHash = true;
  const h = harness({
    packages: [p],
    files: fileOf(p, { hash: HASH_B }),
    // The size the stamp read after the hash shows: another write was under way.
    statFile: async () => ({ size: changedDuringHash ? 1001 : 1000, mtimeMs: 1 }),
  });
  assert.deepEqual((await h.auto.tick()).queued, []);
  h.state.files = fileOf(p, { hash: HASH_A });
  changedDuringHash = false;
  assert.deepEqual((await h.auto.tick()).queued.map((q) => q.video), ["V65"], "hashed again, not the hash read during the change");
  assert.equal(h.state.hashCalls.length, 2);
});

test("AC-AU-06: a package that is not ready (a title over 100 characters) is not queued", async () => {
  const p = scanned(release("V65", { title: "a".repeat(101) }), "mf-1");
  assert.deepEqual([p.state, p.problems.map((x) => x.code)], ["not_ready", ["title_too_long"]]);
  const h = harness({ packages: [p], files: fileOf(p) });
  assert.deepEqual((await h.auto.tick()).queued, []);
  assert.deepEqual([h.state.rows.length, h.state.hashCalls.length], [0, 0]);
});

test("AC-AU-07: two ticks queue the package once; a package with a live row here, or reported by a peer, is not queued", async () => {
  const p = scanned(release("V65"), "mf-1");
  const h = harness({ packages: [p], files: fileOf(p) });
  await h.auto.tick();
  await h.auto.tick();
  assert.equal(h.state.rows.length, 1);

  // A live row of the owner's own approval (a different manifest version, so not "tried" by the automatic upload).
  const manual = scanned(release("V66"), "mf-2");
  const h2 = harness({ packages: [manual], files: fileOf(manual) });
  h2.state.rows.push({ ...h.state.rows[0], id: "manual-1", video: "V66", manifestSha256: "mf-old", automatic: false, status: "uploading" });
  assert.deepEqual((await h2.auto.tick()).queued, []);
  assert.deepEqual([h2.state.rows.length, h2.state.hashCalls.length], [1, 0]);

  const peer = scanned(release("V67"), "mf-3");
  const h3 = harness({ packages: [peer], files: fileOf(peer) });
  h3.state.peers.set("V67", { host: "Windows", uploaded: false });
  assert.deepEqual((await h3.auto.tick()).queued, []);
  assert.deepEqual([h3.state.rows.length, h3.state.hashCalls.length], [0, 0]);
});

test("AC-AU-07: a peer that starts the same package while the video is hashed still wins -- the approval's check runs at queue time", async () => {
  const p = scanned(release("V65"), "mf-1");
  const h = harness({ packages: [p], files: fileOf(p) });
  // The other computer reports V65 while this one hashes it.
  const auto = createAutoPrivateUpload({
    enabled: async () => h.state.enabled,
    channels: async () => [{ channelId: CHANNEL, userId: OWNER }],
    scan: async () => ({ status: "ok", packages: [p] }),
    liveVideos: async () => new Set(),
    peerUploads: async () => new Map(),
    triedHashes: async () => ({ manifests: new Set<string>(), media: new Set<string>() }),
    videoFile: async () => ({ path: "/ws/v", bytes: 1000, mtimeMs: 1 }),
    hashFile: async () => {
      h.state.peers.set("V65", { host: "Windows", uploaded: false });
      return HASH_A;
    },
    queue: async (input) =>
      createUploadApproval({
        scan: async () => ({ status: "ok", packages: [p] }),
        // BL-279 (new requirement, owner TG 4964): a channel uploads only once its publishing settings were saved -- a saved one here.
        settings: async () => ({ channelId: CHANNEL, settings: SETTINGS, defaults: DEFAULT_PUBLISHING_SETTINGS, saved: ["playlistId"], conflictedFields: [] }),
        liveVideos: async () => new Set(),
        peerUploads: async () => h.state.peers,
        insertsToday: async () => 0,
        pending: async () => ({ inserts: 0, units: 0 }),
        checkUnits: async (units) => ({ decision: "allow", estimatedUnits: units, remainingUnits: 9000 }),
        insert: async (rows) => (h.state.rows.push(...rows), true),
        newId: () => "up-x",
        audit: async () => undefined,
        clock: { now: () => NOW },
      }).queueAutomatic(input),
    logMismatch: async () => undefined,
    hashCache: new Map(),
    loggedMismatches: new Set(),
    logWaiting: async () => undefined,
    saveWaiting: async () => undefined,
    waiting: new Map(),
  });
  assert.deepEqual((await auto.tick()).queued, []);
  assert.equal(h.state.rows.length, 0);
});

// Changed by BL-265 (ADR 0072 §6, AC-MG-35): "tried" is by the mp4 for a row that froze its sha256 -- a new manifest of the SAME mp4
// (new texts only) is tried too (it may already exist on YouTube); a new mp4 is a new try.
test("AC-AU-08 / AC-MG-35: a failed automatic upload is not queued again for the same mp4 (not even under a re-packaged manifest); a new mp4 is", async () => {
  const p = scanned(release("V65"), "mf-1");
  const h = harness({ packages: [p], files: fileOf(p) });
  await h.auto.tick();
  // The runner failed it before YouTube had a video: the row no longer holds the package, but the manifest version was tried.
  h.state.rows[0] = { ...h.state.rows[0], status: "failed", errorCode: "package_changed", finishedAt: NOW };
  assert.deepEqual((await h.auto.tick()).queued, []);
  assert.equal(h.state.rows.length, 1);
  // A re-package with only new texts (same mp4): still tried.
  h.state.packages = [scanned(release("V65", { title: "Another title" }), "mf-1b")];
  assert.deepEqual((await h.auto.tick()).queued, []);
  // The factory made a new mp4 (new sha256) and a new manifest: a new try.
  const renewed = scanned(release("V65", { sha256: HASH_B }), "mf-2");
  h.state.packages = [renewed];
  h.state.files = fileOf(renewed, { hash: HASH_B });
  assert.deepEqual((await h.auto.tick()).queued, [{ channelId: CHANNEL, video: "V65", uploadId: "up-2", manifestSha256: "mf-2" }]);
  assert.deepEqual(h.state.rows.map((row) => [row.manifestSha256, row.status, row.automatic]), [["mf-1", "failed", true], ["mf-2", "queued", true]]);
});

test("AC-AU-08: an automatic row the owner cancelled is not queued again by itself either", async () => {
  const p = scanned(release("V65"), "mf-1");
  const h = harness({ packages: [p], files: fileOf(p) });
  await h.auto.tick();
  h.state.rows[0] = { ...h.state.rows[0], status: "cancelled", finishedAt: NOW };
  assert.deepEqual((await h.auto.tick()).queued, []);
});

test("AC-AU-09: the day's insert bucket full -> not queued this tick (waiting, never dropped); queued on a later tick once there is room", async () => {
  const p = scanned(release("V65"), "mf-1");
  const h = harness({ packages: [p], files: fileOf(p) });
  h.state.insertsToday = 100; // UPLOADS_PER_DAY
  assert.deepEqual(await h.auto.tick(), {
    enabled: true,
    queued: [],
    waiting: "upload_daily_limit",
    reasons: [{ kind: "package", channelId: CHANNEL, video: "V65", manifestSha256: "mf-1", reason: "upload_daily_limit" }],
  });
  assert.equal(h.state.rows.length, 0);
  h.state.insertsToday = 99;
  assert.deepEqual((await h.auto.tick()).queued.map((q) => q.video), ["V65"]);
  assert.equal(h.state.hashCalls.length, 1, "the hash of the first tick is reused");
});

test("AC-AU-09: two packages and one insert left -> the first is queued, the second waits for a later tick", async () => {
  const a = scanned(release("V65"), "mf-1");
  const b = scanned(release("V66"), "mf-2");
  const h = harness({ packages: [a, b], files: { ...fileOf(a), ...fileOf(b) } });
  h.state.insertsToday = 99;
  const result = await h.auto.tick();
  assert.deepEqual([result.queued.map((q) => q.video), result.waiting], [["V65"], "upload_daily_limit"]);
});

test("AC-AU-10 (queue side): an automatic row has no publish date even when the manifest plans one", async () => {
  const p = scanned(release("V65", { plannedPublishDate: "2026-10-24" }), "mf-1");
  const h = harness({ packages: [p], files: fileOf(p) });
  await h.auto.tick();
  assert.equal(h.state.rows[0].publishAt, null);
  assert.deepEqual(JSON.parse(h.state.rows[0].settingsJson).playlistId, "PL_jazz", "the playlist step runs as for a manual upload (owner msg 3333)");
});

test("an unknown quota is never acknowledged by the automatic path (it waits like a full bucket); a call with the switch off is refused", async () => {
  const p = scanned(release("V65"), "mf-1");
  const h = harness({ packages: [p], files: fileOf(p) });
  const approval = createUploadApproval({
    scan: async () => ({ status: "ok", packages: [p] }),
    // BL-279 (new requirement, owner TG 4964): a channel uploads only once its publishing settings were saved -- a saved one here.
    settings: async () => ({ channelId: CHANNEL, settings: SETTINGS, defaults: DEFAULT_PUBLISHING_SETTINGS, saved: ["playlistId"], conflictedFields: [] }),
    liveVideos: async () => new Set(),
    peerUploads: async () => new Map(),
    insertsToday: async () => 0,
    pending: async () => ({ inserts: 0, units: 0 }),
    checkUnits: async () => ({ decision: "unknown", cloudConnected: false }) as never,
    insert: async () => true,
    newId: () => "up-x",
    audit: async () => undefined,
    clock: { now: () => NOW },
  });
  await assert.rejects(
    approval.queueAutomatic({ channelId: CHANNEL, userId: OWNER, manifestPath: p.manifestPath, manifestSha256: "mf-1", scanned: { status: "ok", packages: [p] }, switchOn: true }),
    (error: { code?: string }) => error.code === "quota_unknown"
  );
  await assert.rejects(
    approval.queueAutomatic({ channelId: CHANNEL, userId: OWNER, manifestPath: p.manifestPath, manifestSha256: "mf-1", scanned: { status: "ok", packages: [p] }, switchOn: false }),
    (error: { code?: string }) => error.code === "validation_failed"
  );
  assert.equal(h.state.rows.length, 0);
});

test("the switch turned off while a video was hashed: nothing is queued", async () => {
  const p = scanned(release("V65"), "mf-1");
  const h = harness({ packages: [p], files: fileOf(p) });
  let reads = 0;
  const auto = createAutoPrivateUpload({
    enabled: async () => ++reads === 1,
    channels: async () => [{ channelId: CHANNEL, userId: OWNER }],
    scan: async () => ({ status: "ok", packages: [p] }),
    liveVideos: async () => new Set(),
    peerUploads: async () => new Map(),
    triedHashes: async () => ({ manifests: new Set<string>(), media: new Set<string>() }),
    videoFile: async () => ({ path: "/ws/v", bytes: 1000, mtimeMs: 1 }),
    hashFile: async () => HASH_A,
    queue: async () => {
      throw new Error("must not queue");
    },
    logMismatch: async () => undefined,
    hashCache: new Map(),
    loggedMismatches: new Set(),
    logWaiting: async () => undefined,
    saveWaiting: async () => undefined,
    waiting: new Map(),
  });
  assert.deepEqual((await auto.tick()).queued, []);
  assert.equal(h.state.rows.length, 0);
});

// BL-209 follow-up (coordinator, Q2 + Q4): a ready, matching package that cannot be queued now, or a channel that is skipped, is
// recorded once per (manifest hash, reason) or (channel, reason) change -- one `publishing.upload_auto_waiting` event and the list
// shown on the Settings card -- never again on every tick while nothing changes.
test("waiting reasons: logged and saved once per change, not every tick; a cleared reason is dropped and logged again if it returns", async () => {
  const p = scanned(release("V65"), "mf-1");
  const h = harness({ packages: [p], files: fileOf(p) });
  const entry = (reason: string): AutoUploadWaiting => ({ kind: "package", channelId: CHANNEL, video: "V65", manifestSha256: "mf-1", reason });
  h.state.insertsToday = 100;
  await h.auto.tick();
  await h.auto.tick();
  await h.auto.tick();
  assert.deepEqual(h.state.waitingLog, [entry("upload_daily_limit")]);
  assert.deepEqual(h.state.saved, [[entry("upload_daily_limit")]]);
  // The reason changes (the bucket has room, the pool is now short): logged once more, then not again.
  h.state.insertsToday = 0;
  h.state.quotaShort = true;
  await h.auto.tick();
  await h.auto.tick();
  assert.deepEqual(h.state.waitingLog, [entry("upload_daily_limit"), entry("quota_insufficient")]);
  assert.deepEqual(h.state.saved, [[entry("upload_daily_limit")], [entry("quota_insufficient")]]);
  // Queued at last: the reason is gone, the card's list is empty again; nothing new is logged.
  h.state.quotaShort = false;
  const result = await h.auto.tick();
  assert.deepEqual([result.queued.map((q) => q.video), result.reasons], [["V65"], []]);
  assert.equal(h.state.waitingLog.length, 2);
  assert.deepEqual(h.state.saved.at(-1), []);
});

test("waiting reasons: a refusal for one package (tags over 500 characters) is recorded once with its code; the reason changing is logged again", async () => {
  // 26 tags of 20 characters: 26 × 20 + 25 commas = 545 characters, over YouTube's 500 (the package's own check counts them too,
  // so the package's tags stay short and the CHANNEL's tags -- used when the package has none -- are the long ones).
  const p = scanned(release("V65", { tags: [] }), "mf-1");
  const h = harness({ packages: [p], files: fileOf(p) });
  const longTags = Array.from({ length: 26 }, (_, i) => `tag${String(i).padStart(2, "0")}${"x".repeat(15)}`);
  const auto = createAutoPrivateUpload({
    enabled: async () => true,
    channels: async () => [{ channelId: CHANNEL, userId: OWNER }],
    scan: async () => ({ status: "ok", packages: [p] }),
    liveVideos: async () => new Set(),
    peerUploads: async () => new Map(),
    triedHashes: async () => ({ manifests: new Set<string>(), media: new Set<string>() }),
    videoFile: async () => ({ path: "/ws/v", bytes: 1000, mtimeMs: 1 }),
    hashFile: async () => HASH_A,
    queue: (input) =>
      createUploadApproval({
        scan: async () => ({ status: "ok", packages: [p] }),
        // BL-279 (new requirement, owner TG 4964): a channel uploads only once its publishing settings were saved -- a saved one here.
        settings: async () => ({ channelId: CHANNEL, settings: { ...SETTINGS, channelTags: longTags }, defaults: DEFAULT_PUBLISHING_SETTINGS, saved: ["playlistId"], conflictedFields: [] }),
        liveVideos: async () => new Set(),
        peerUploads: async () => new Map(),
        insertsToday: async () => 0,
        pending: async () => ({ inserts: 0, units: 0 }),
        checkUnits: async (units) => ({ decision: "allow", estimatedUnits: units, remainingUnits: 9000 }),
        insert: async () => true,
        newId: () => "up-x",
        audit: async () => undefined,
        clock: { now: () => NOW },
      }).queueAutomatic(input),
    logMismatch: async () => undefined,
    hashCache: new Map(),
    loggedMismatches: new Set(),
    logWaiting: async (entry) => void h.state.waitingLog.push(entry),
    saveWaiting: async (entries) => void h.state.saved.push(entries),
    waiting: new Map(),
  });
  await auto.tick();
  await auto.tick();
  assert.deepEqual(h.state.waitingLog, [{ kind: "package", channelId: CHANNEL, video: "V65", manifestSha256: "mf-1", reason: "upload_tags_too_long" }]);
  assert.equal(h.state.saved.length, 1);
});

test("waiting reasons: a channel without a connected account or without a workspace is recorded once per (channel, reason) change", async () => {
  const p = scanned(release("V65"), "mf-1");
  const h = harness({ packages: [p], files: fileOf(p) });
  h.state.channels = [{ channelId: "UC_other", userId: null }];
  await h.auto.tick();
  await h.auto.tick();
  assert.deepEqual(h.state.waitingLog, [{ kind: "channel", channelId: "UC_other", reason: "no_connected_account" }]);
  assert.deepEqual(h.state.saved, [[{ kind: "channel", channelId: "UC_other", reason: "no_connected_account" }]]);
  // The channel connected but its workspace is missing: a new reason for the same channel, logged once.
  h.state.channels = [{ channelId: "UC_other", userId: OWNER }];
  h.state.noWorkspace = true;
  await h.auto.tick();
  await h.auto.tick();
  assert.deepEqual(h.state.waitingLog.map((e) => e.reason), ["no_connected_account", "no_workspace"]);
  // Switched off: nothing waits any more -- the card's list is cleared once.
  h.state.enabled = false;
  await h.auto.tick();
  await h.auto.tick();
  assert.deepEqual(h.state.saved.slice(2), [[]]);
});

// BL-209 independent review fixes (coordinator): M1, M2(b), L1, L3, L4.
test("review M1: a manifest version the owner approved and then cancelled is never queued by the automatic upload", async () => {
  const p = scanned(release("V65"), "mf-1");
  // The owner's own approval of this very manifest version, cancelled before YouTube (it no longer holds the package).
  const first = harness({ packages: [p], files: fileOf(p) });
  await first.auto.tick();
  const manual: StoredPublishingUpload = { ...first.state.rows[0], id: "manual-1", automatic: false, status: "cancelled", finishedAt: NOW };
  assert.equal(holdsPackage(manual), false);
  const h = harness({ packages: [p], files: fileOf(p) });
  h.state.rows.push(manual);
  assert.deepEqual((await h.auto.tick()).queued, []);
  assert.deepEqual([h.state.rows.length, h.state.hashCalls.length], [1, 0]);
});

test("review M2(b): a package another computer reports in any state (uploading or uploaded) is skipped before any hash", async () => {
  for (const uploaded of [false, true]) {
    const p = scanned(release("V65"), "mf-1");
    const h = harness({ packages: [p], files: fileOf(p) });
    h.state.peers.set("V65", { host: "Windows", uploaded });
    assert.deepEqual((await h.auto.tick()).queued, [], String(uploaded));
    assert.deepEqual([h.state.rows.length, h.state.hashCalls.length], [0, 0]);
  }
});

test("review L1: the first tick after a start always saves the list, so a reason stored before a restart is cleared (on and off)", async () => {
  const p = scanned(release("V65"), "mf-1");
  const on = harness({ packages: [p], files: fileOf(p) });
  on.state.packages = []; // nothing waits now
  await on.auto.tick();
  await on.auto.tick();
  assert.deepEqual(on.state.saved, [[]], "saved once after the start, not again while nothing changes");
  const off = harness({ packages: [p], files: fileOf(p), enabled: false });
  await off.auto.tick();
  await off.auto.tick();
  assert.deepEqual(off.state.saved, [[]]);
});

test("review L3: switched off while a video is hashed -- the standing reasons are cleared and nothing is queued", async () => {
  const a = scanned(release("V65"), "mf-1");
  const h = harness({ packages: [a], files: fileOf(a) });
  h.state.insertsToday = 100;
  await h.auto.tick(); // V65 waits for the bucket
  assert.deepEqual(h.state.saved.at(-1)?.map((e) => e.reason), ["upload_daily_limit"]);
  h.state.insertsToday = 0;
  let reads = 0;
  const auto = createAutoPrivateUpload({
    enabled: async () => ++reads === 1,
    channels: async () => [{ channelId: CHANNEL, userId: OWNER }],
    scan: async () => ({ status: "ok", packages: [a] }),
    liveVideos: async () => new Set(),
    peerUploads: async () => new Map(),
    triedHashes: async () => ({ manifests: new Set<string>(), media: new Set<string>() }),
    videoFile: async () => ({ path: "/ws/v", bytes: 1000, mtimeMs: 1 }),
    hashFile: async () => HASH_A,
    queue: async () => {
      throw new Error("must not queue");
    },
    logMismatch: async () => undefined,
    hashCache: new Map(),
    loggedMismatches: new Set(),
    logWaiting: async () => undefined,
    saveWaiting: async (entries) => void h.state.saved.push(entries),
    waiting: new Map([["package|UC_t|mf-1", { kind: "package", channelId: CHANNEL, video: "V65", manifestSha256: "mf-1", reason: "upload_daily_limit" }]]),
  });
  const result = await auto.tick();
  assert.deepEqual([result.queued, result.reasons], [[], []]);
  assert.deepEqual(h.state.saved.at(-1), []);
});

test("review L4: one channel's failure does not stop the others; it is recorded once as that channel's reason", async () => {
  const p = scanned(release("V65"), "mf-1");
  const queued: string[] = [];
  const log: AutoUploadWaiting[] = [];
  const auto = createAutoPrivateUpload({
    enabled: async () => true,
    channels: async () => [
      { channelId: "UC_broken", userId: OWNER },
      { channelId: CHANNEL, userId: OWNER },
    ],
    scan: async (channelId) => {
      if (channelId === "UC_broken") throw new Error("database is locked");
      return { status: "ok", packages: [p] };
    },
    liveVideos: async () => new Set(queued),
    peerUploads: async () => new Map(),
    triedHashes: async () => ({ manifests: new Set<string>(), media: new Set<string>() }),
    videoFile: async () => ({ path: "/ws/v", bytes: 1000, mtimeMs: 1 }),
    hashFile: async () => HASH_A,
    queue: async (input) => {
      queued.push("V65");
      return { id: `up-${input.channelId}`, video: "V65" };
    },
    logMismatch: async () => undefined,
    hashCache: new Map(),
    loggedMismatches: new Set(),
    logWaiting: async (entry) => void log.push(entry),
    saveWaiting: async () => undefined,
    waiting: new Map(),
  });
  const first = await auto.tick();
  await auto.tick();
  assert.deepEqual(first.queued.map((q) => [q.channelId, q.video]), [[CHANNEL, "V65"]]);
  assert.deepEqual(log, [{ kind: "channel", channelId: "UC_broken", reason: "channel_failed" }]);
});

// ---------------------------------------------------------------------------------------------------------------------------
// BL-225 stage 3 (WEEKLY_PUBLISHING_PLAN.md AC-WP-30/31; ADR 0051 §7; FO-REQ-0040 items 3 and 5; owner msg 3537: the computer with
// the switch on uploads approved slots). A v2 package names a slot: approved and more than 15 minutes ahead -> queued with the
// slot's time (written last by the runner); vetoed -> never queued; not approved, too close, or no plan module -> private without
// a date, exactly as before. Values by hand: NOW is 2026-10-21 12:00Z.
// ---------------------------------------------------------------------------------------------------------------------------

test("AC-WP-30: an approved slot gives the automatic upload its time; the row names the slot", async () => {
  const p = scanned(release("V65", { slotId: "w44-fri", schemaVersion: 2 }), "mf-1");
  const h = harness({ packages: [p], files: fileOf(p), slots: new Map([["w44-fri", { kind: "approved", publishAt: "2026-10-30T09:00:00.000Z" }]]) });
  await h.auto.tick();
  assert.deepEqual([h.state.rows[0].publishAt, h.state.rows[0].slotId, h.state.rows[0].automatic], ["2026-10-30T09:00:00.000Z", "w44-fri", true]);
  assert.deepEqual([h.state.audits[0].publishAt, h.state.audits[0].publish, h.state.audits[0].slotId], ["2026-10-30T09:00:00.000Z", true, "w44-fri"]);
});

test("AC-WP-31: a vetoed slot's package is never queued (the reason is recorded); a pending or unknown slot uploads without a date", async () => {
  const vetoed = scanned(release("V65", { slotId: "w44-fri", schemaVersion: 2 }), "mf-1");
  const v = harness({ packages: [vetoed], files: fileOf(vetoed), slots: new Map([["w44-fri", { kind: "vetoed" }]]) });
  const result = await v.auto.tick();
  assert.equal(v.state.rows.length, 0);
  assert.deepEqual(result.reasons.map((r) => r.reason), ["slot_vetoed"]);
  assert.equal(v.state.hashCalls.length, 0, "a vetoed slot's video is not even hashed");
  for (const slots of [new Map<string, SlotDecision>([["w44-fri", { kind: "pending" }]]), new Map<string, SlotDecision>(), undefined]) {
    const p = scanned(release("V65", { slotId: "w44-fri", schemaVersion: 2 }), "mf-1");
    const h = harness({ packages: [p], files: fileOf(p), ...(slots ? { slots } : {}) });
    await h.auto.tick();
    assert.deepEqual([h.state.rows.length, h.state.rows[0].publishAt], [1, null], JSON.stringify(slots ? [...slots] : "no plan module"));
  }
});

test("AC-WP-31: an approved slot 15 minutes ahead or less is not given to the upload (private, no date)", async () => {
  const p = scanned(release("V65", { slotId: "w44-fri", schemaVersion: 2 }), "mf-1");
  const h = harness({ packages: [p], files: fileOf(p), slots: new Map([["w44-fri", { kind: "approved", publishAt: "2026-10-21T12:15:00.000Z" }]]) });
  await h.auto.tick();
  assert.equal(h.state.rows[0].publishAt, null);
});

// BL-242 (WEEKLY_PUBLISHING_PLAN.md AC-WP-56; ADR 0062 §3): in the `packaged` stage the slot's approval names the package the owner
// approved (its manifest SHA-256). Only that manifest gets the slot's date; another one of the same slot uploads private without a
// date, as for a pending slot. An approval naming no package (the `slot` stage) dates any package of the slot, as before.
test("AC-WP-56: the approved manifest gets the slot's date; another manifest of the same slot none", async () => {
  const approvedAa = new Map<string, SlotDecision>([["w44-fri", { kind: "approved", publishAt: "2026-10-30T09:00:00.000Z", package: { video: "V65", manifestSha256: "mf-aa", videoId: null } }]]);
  const aa = scanned(release("V65", { slotId: "w44-fri", schemaVersion: 2 }), "mf-aa");
  const same = harness({ packages: [aa], files: fileOf(aa), slots: approvedAa });
  await same.auto.tick();
  assert.deepEqual([same.state.rows.length, same.state.rows[0].publishAt], [1, "2026-10-30T09:00:00.000Z"]);
  const bb = scanned(release("V65", { slotId: "w44-fri", schemaVersion: 2 }), "mf-bb");
  const other = harness({ packages: [bb], files: fileOf(bb), slots: approvedAa });
  await other.auto.tick();
  assert.deepEqual([other.state.rows.length, other.state.rows[0].publishAt], [1, null], "uploaded private without a date");
  // An approval that names an uploaded video (a video id) is not one of a package being uploaded now.
  const byVideo = new Map<string, SlotDecision>([["w44-fri", { kind: "approved", publishAt: "2026-10-30T09:00:00.000Z", package: { video: "V65", manifestSha256: "mf-aa", videoId: "vid9" } }]]);
  const fresh = harness({ packages: [aa], files: fileOf(aa), slots: byVideo });
  await fresh.auto.tick();
  assert.equal(fresh.state.rows[0].publishAt, null);
});

// BL-257 (PACKAGE_REVIEW_PLAN.md AC-PR-02; ADR 0070 §2): a package the scan holds for the owner's review is not queued by the
// automatic upload, and its video is not hashed -- the same as any package that is not ready.
test("BL-257 AC-PR-02: a package waiting for the owner's review (or returned) is not queued and not hashed", async () => {
  // BL-281 (AC-RC-11): the holds ahead of the owner keep a package out exactly the same way.
  for (const problem of <PackageProblem[]>[{ code: "owner_review_pending" }, { code: "owner_review_returned", params: { comment: "redo the intro" } }, { code: "owner_review_changes_uncommented", params: { uncovered: 1, segments: 1 } }, { code: "owner_review_changes_checking" }]) {
    const p: ScannedPackage = { ...scanned(release("V11"), "mf-11"), state: "not_ready", problems: [problem] };
    const h = harness({ packages: [p], files: fileOf(p) });
    assert.deepEqual((await h.auto.tick()).queued, []);
    assert.deepEqual([h.state.rows.length, h.state.hashCalls.length], [0, 0]);
  }
});

// BL-279 (owner TG 4963/4964, review finding 6): the automatic upload with two channels -- the one whose publishing settings were never
// saved is refused (publishing_settings_not_saved) and not marked tried, so it uploads once the owner saves them; the saved one uploads.
test("BL-279: two channels -- the never-saved one is refused and not marked tried; the saved one uploads", async () => {
  const p1 = scanned(release("V65"), "mf-1");
  const p2 = scanned(release("V66"), "mf-2");
  const rows: unknown[] = [];
  const tried = new Map<string, { manifests: Set<string>; media: Set<string> }>();
  const triedOf = (channelId: string) => tried.get(channelId) ?? (tried.set(channelId, { manifests: new Set(), media: new Set() }), tried.get(channelId)!);
  const packagesOf = (channelId: string) => (channelId === "UC_never" ? [p1] : [p2]);
  let savedFields: Record<string, string[]> = { UC_never: [], UC_saved: ["categoryId"] };
  const auto = () =>
    createAutoPrivateUpload({
      enabled: async () => true,
      channels: async () => [
        { channelId: "UC_never", userId: OWNER },
        { channelId: "UC_saved", userId: OWNER },
      ],
      scan: async (channelId) => ({ status: "ok", packages: packagesOf(channelId) }),
      liveVideos: async () => new Set(),
      peerUploads: async () => new Map(),
      triedHashes: async (channelId) => triedOf(channelId),
      videoFile: async () => ({ path: "/ws/v", bytes: 1000, mtimeMs: 1 }),
      hashFile: async () => HASH_A,
      queue: async (input) =>
        createUploadApproval({
          scan: async () => ({ status: "ok", packages: packagesOf(input.channelId) }),
          settings: async (channelId) => ({ channelId, settings: SETTINGS, defaults: DEFAULT_PUBLISHING_SETTINGS, saved: savedFields[channelId] as never, conflictedFields: [] }),
          liveVideos: async () => new Set(),
          peerUploads: async () => new Map(),
          insertsToday: async () => 0,
          pending: async () => ({ inserts: 0, units: 0 }),
          checkUnits: async (units) => ({ decision: "allow", estimatedUnits: units, remainingUnits: 9000 }),
          insert: async (r) => (rows.push(...r), true),
          newId: () => `up-${rows.length + 1}`,
          audit: async () => undefined,
          clock: { now: () => NOW },
        }).queueAutomatic(input),
      logMismatch: async () => undefined,
      hashCache: new Map(),
      loggedMismatches: new Set(),
      logWaiting: async () => undefined,
      saveWaiting: async () => undefined,
      waiting: new Map(),
    });
  const first = await auto().tick();
  assert.deepEqual(first.queued.map((q) => [q.channelId, q.video]), [["UC_saved", "V66"]]);
  assert.equal(triedOf("UC_never").manifests.size, 0, "the refused package is not marked tried");
  assert.ok(first.reasons.some((r) => r.channelId === "UC_never" && r.reason === "publishing_settings_not_saved"));
  // The owner saves the channel's settings: the next tick uploads it.
  savedFields = { ...savedFields, UC_never: ["categoryId"] };
  const second = await auto().tick();
  assert.deepEqual(second.queued.map((q) => [q.channelId, q.video]), [["UC_never", "V65"]]);
});

// ---------------------------------------------------------------------------------------------------------------------------
// BL-283 (owner TG 2888 via the Producer, PRD-REQ-0215, 2026-12-02): «Этот тумблер должен только включать проверку видео до
// публикации. Если в этой проверке я одобрил, то дальше ничего не должно держать для публикации». On a channel with the owner
// review switch on, a package goes to the automatic upload as soon as he approves its media: the approved plan slot's time when
// there is one, else private with no date. Not before his approval, never for a vetoed slot, never twice (a Producer row stands),
// never with the automatic upload's own switch off. The packages pass the REAL gate rule (`package-reviews/model`, as the scan
// applies it); that no channel is skipped by the old per-channel pause is checked in `auto-upload-channels.test.ts`.
// Values by hand: NOW is 2026-10-21 12:00Z.
// ---------------------------------------------------------------------------------------------------------------------------

const GATED_MANIFEST = "c".repeat(64);
const SLOT_TIME = "2026-10-30T09:00:00.000Z";

/** The channel's review document: the owner's switch on, and his decisions on V70's mp4 (HASH_A, 1000 bytes) in order. */
function reviewDoc(kinds: Array<"approved" | "returned">): PackageReviewsSnapshot {
  const decisions = Object.fromEntries(
    kinds.map((kind, i) => [
      `d${i + 1}`,
      { id: `d${i + 1}`, manifestSha256: GATED_MANIFEST, video: "V70", thumbnailSha256: null, kind, comment: kind === "returned" ? "redo the intro" : null, by: "owner" as const, device: "Mac", at: `2026-10-2${i}T10:00:00.000Z`, videoSha256: HASH_A, videoSizeBytes: 1000 },
    ])
  );
  return { exists: true, required: { value: true, updatedAt: "2026-10-15T00:00:00.000Z", by: "owner", device: "Mac" }, decisions };
}

/** A package of the gated channel as the scan reports it after the owner-review gate (the module's own rule). */
function throughGate(p: ScannedPackage, doc: PackageReviewsSnapshot): ScannedPackage {
  const problem = reviewGateOf(ownerReviewStateOf(doc)).problemOf({ manifestSha256: p.manifestSha256, video: p.pkg!.video, videoSha256: p.pkg!.sha256 ?? null, videoSizeBytes: p.pkg!.sizeBytes });
  return problem ? { ...p, state: "not_ready", problems: [...p.problems, problem as PackageProblem] } : p;
}

const gatedPackage = (doc: PackageReviewsSnapshot, over: Partial<ReleasePackage> = {}) => throughGate(scanned(release("V70", over), GATED_MANIFEST), doc);

test("BL-283: gate on, the owner approved, no slot -> queued once, automatic, private with no date", async () => {
  const p = gatedPackage(reviewDoc(["approved"]));
  const h = harness({ packages: [p], files: fileOf(p) });
  const result = await h.auto.tick();
  assert.deepEqual(result.queued.map((q) => q.video), ["V70"]);
  assert.deepEqual([h.state.rows.length, h.state.rows[0].automatic, h.state.rows[0].publishAt], [1, true, null]);
});

test("BL-283: gate on, the owner approved, the package's plan slot approved -> queued with that slot's time", async () => {
  const p = gatedPackage(reviewDoc(["approved"]), { slotId: "w44-fri", schemaVersion: 2 });
  const h = harness({ packages: [p], files: fileOf(p), slots: new Map([["w44-fri", { kind: "approved", publishAt: SLOT_TIME }]]) });
  await h.auto.tick();
  assert.deepEqual([h.state.rows.length, h.state.rows[0].publishAt, h.state.rows[0].slotId], [1, SLOT_TIME, "w44-fri"]);
});

test("BL-283: gate on, the owner approved, the slot still pending -> queued private with no date (no «approved slot only» rule)", async () => {
  const p = gatedPackage(reviewDoc(["approved"]), { slotId: "w44-fri", schemaVersion: 2 });
  const h = harness({ packages: [p], files: fileOf(p), slots: new Map([["w44-fri", { kind: "pending" }]]) });
  await h.auto.tick();
  assert.deepEqual([h.state.rows.length, h.state.rows[0].publishAt], [1, null]);
});

test("BL-283: gate on and not approved (no decision yet, or returned after an approval) -> not queued, not hashed", async () => {
  for (const kinds of [[], ["returned"], ["approved", "returned"]] as Array<Array<"approved" | "returned">>) {
    const p = gatedPackage(reviewDoc(kinds));
    assert.equal(p.state, "not_ready", JSON.stringify(kinds));
    const h = harness({ packages: [p], files: fileOf(p) });
    assert.deepEqual((await h.auto.tick()).queued, [], JSON.stringify(kinds));
    assert.deepEqual([h.state.rows.length, h.state.hashCalls.length], [0, 0], JSON.stringify(kinds));
  }
});

test("BL-283: gate on, the owner approved, but the plan slot is vetoed -> not queued", async () => {
  const p = gatedPackage(reviewDoc(["approved"]), { slotId: "w44-fri", schemaVersion: 2 });
  const h = harness({ packages: [p], files: fileOf(p), slots: new Map([["w44-fri", { kind: "vetoed" }]]) });
  const result = await h.auto.tick();
  assert.deepEqual([h.state.rows.length, result.reasons.map((r) => r.reason)], [0, ["slot_vetoed"]]);
});

test("BL-283: an approved package the Producer already queued (or already tried) gets no second row", async () => {
  for (const status of ["queued", "failed"] as const) {
    const p = gatedPackage(reviewDoc(["approved"]));
    const first = harness({ packages: [p], files: fileOf(p) });
    await first.auto.tick();
    // The row the Producer's add makes for this package (it freezes the mp4's sha256 too), marked producer, not automatic.
    const h = harness({ packages: [p], files: fileOf(p) });
    h.state.rows = first.state.rows.map((row) => ({ ...row, id: "producer-1", automatic: false, queuedBy: "producer", status }));
    assert.deepEqual((await h.auto.tick()).queued, [], status);
    assert.equal(h.state.rows.length, 1, status);
  }
});

test("BL-283: the automatic upload's own switch off -> an approved package of a gated channel is not queued", async () => {
  const p = gatedPackage(reviewDoc(["approved"]));
  const h = harness({ packages: [p], files: fileOf(p), enabled: false });
  assert.deepEqual((await h.auto.tick()).queued, []);
  assert.deepEqual([h.state.rows.length, h.state.hashCalls.length], [0, 0]);
});
