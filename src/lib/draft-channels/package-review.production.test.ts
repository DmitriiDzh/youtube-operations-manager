import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { packageNoticesOf, reviewNotifyChannels } from "@/composition/review-notify";
import { getGatewayTrafficLast24h, replaceDraftChannelRows } from "@/lib/db";
import { createPackageReviewsOwnerCore, readOwnerReviewState, type ReviewPackage } from "@/lib/package-reviews";
import { renderDecisionNotice, singleLedgerKey } from "@/lib/review-notify/render";
import { isDomainError } from "@/lib/shared-domain";
import { createAutomergeCore, createPerChannelFilesystemTransport, createSyncRunner, type DiscardedDocumentBackupStore, type DocumentByteStore } from "@/lib/sync-gateway/automerge-core";
import { createPackageReviewsCore, createPackageReviewsCoreForProduction, emptyDocument, type PackageReviewsDocument } from "@/lib/sync-gateway/package-reviews";
import { withActiveDraftIds } from "./active";

// BL-287 stage 3b (DRAFT_CHANNEL_PLAN.md AC-DC-28; ADR 0079 §3; RISK-166). The owner's package review of a draft, on this test
// process's own isolated database: the owner approves or returns a draft package on this computer (timed comments included), the
// decision is the gate's, it reaches the other computer through the draft's own `package_reviews` document (the production family
// enumerates the active drafts), and the Producer's Inbox notice names the draft id. Expected answers written by hand.

const RESPAWN = "ytmdraft-PackagePackagePackage_";
const RECIPES = "ytmdraft-OtherOtherOtherOther__";
const GONE = "ytmdraft-GoneGoneGoneGoneGone__";

function draftRow(id: string, title: string, gone = false) {
  return { id, title, createdAt: "2026-12-03T00:00:00.000Z", createdVia: "web_ui", createdOn: null, researchTopicId: null, titleUpdatedAt: null, deletedAt: gone ? "2026-12-03T01:00:00.000Z" : null, boundChannelId: null, boundAt: null };
}

let prepared: Promise<{ video: string; pkg: ReviewPackage }> | null = null;
function prepare() {
  prepared ??= (async () => {
    await replaceDraftChannelRows([draftRow(RESPAWN, "Respawn"), draftRow(RECIPES, "Recipes"), draftRow(GONE, "Deleted idea", true)]);
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "draft-package-")));
    const video = path.join(dir, "V1.mp4");
    const bytes = Buffer.from("respawn episode one, final cut");
    await writeFile(video, bytes);
    const pkg: ReviewPackage = {
      manifestSha256: "c".repeat(64),
      manifestPath: "04 Videos/12 December/1203 V1/V1_release.json",
      video: "V1",
      title: "Respawn, episode 1",
      description: "Pilot.",
      languages: [],
      slotId: null,
      plannedPublishDate: null,
      durationSeconds: 600,
      videoPath: "04 Videos/12 December/1203 V1/V1.mp4",
      thumbnailPath: null,
      videoSha256: createHash("sha256").update(bytes).digest("hex"),
      videoSizeBytes: bytes.length,
      uploaded: false,
      otherProblems: [],
    };
    return { video, pkg };
  })();
  return prepared;
}

/** The owner's surface for a channel whose only package is `pkg` (its mp4 a real file), as the composition layer would give it. */
async function owner() {
  const { video, pkg } = await prepare();
  return createPackageReviewsOwnerCore({
    packages: async (channelId) => (channelId === RESPAWN ? { status: "ok", packages: [pkg] } : { status: "ok", packages: [] }),
    resolveFile: async (channelId, relative) => (channelId === RESPAWN && relative === pkg.videoPath ? { path: video, bytes: pkg.videoSizeBytes } : null),
    afterChange: () => undefined,
  });
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  return "resolved";
}

test("AC-DC-28 negatives: another draft has no such package; nothing decided on the draft is visible under another draft", async () => {
  const { pkg } = await prepare();
  const surface = await owner();
  assert.equal(await code(surface.decide(RECIPES, { manifestSha256: pkg.manifestSha256, kind: "approved" })), "package_review_not_found");
  assert.deepEqual((await readOwnerReviewState(RECIPES)).decisions, []);
});

test("AC-DC-28: timed comments, a return and then an approval on a draft package work as on a channel; the gate follows; no gateway call", async () => {
  const { pkg } = await prepare();
  const before = JSON.stringify(await getGatewayTrafficLast24h());
  const surface = await owner();
  // The view: the review is on (always, on a draft) and the package waits.
  const first = await surface.view(RESPAWN);
  assert.equal(first.required, true);
  assert.deepEqual(first.items.map((i) => [i.video, i.state]), [["V1", "pending"]]);
  // A draft of timed comments (device-local) goes with the return.
  await surface.saveDraft(RESPAWN, { manifestSha256: pkg.manifestSha256, comments: [{ id: "c1", atSeconds: 12.5, text: "the hero's hand flickers" }] });
  assert.equal((await surface.draft(RESPAWN, pkg.manifestSha256)).comments.length, 1);
  const returned = await surface.decide(RESPAWN, { manifestSha256: pkg.manifestSha256, kind: "returned", comment: "fix the hand", timedComments: [{ atSeconds: 12.5, text: "the hero's hand flickers" }] });
  assert.equal(returned.decision.kind, "returned");
  assert.deepEqual(returned.view.items.map((i) => [i.video, i.state]), [["V1", "returned"]]);
  // The owner changes his mind: an approval of the same mp4 stands.
  const approved = await surface.decide(RESPAWN, { manifestSha256: pkg.manifestSha256, kind: "approved" });
  assert.equal(approved.decision.kind, "approved");
  const gate = await readOwnerReviewState(RESPAWN);
  assert.equal(gate.required, true);
  assert.deepEqual(gate.decisions.map((d) => d.kind), ["returned", "approved"]);
  assert.equal(JSON.stringify(await getGatewayTrafficLast24h()), before, "no YouTube (or any gateway) call");
});

test("AC-DC-28: the draft's decisions reach the other computer in one sync cycle of the production family's channel list", async () => {
  await prepare();
  // Make sure this computer's document holds the decisions (the test above may run in any order).
  const surface = await owner();
  const { pkg } = await prepare();
  if ((await readOwnerReviewState(RESPAWN)).decisions.length === 0) await surface.decide(RESPAWN, { manifestSha256: pkg.manifestSha256, kind: "approved" });

  const shared = await realpath(await mkdtemp(path.join(tmpdir(), "draft-sync-")));
  const bytes = new Map<string, Uint8Array>();
  const store: DocumentByteStore = { loadDocumentBytes: async (k) => bytes.get(k) ?? null, saveDocumentBytes: async (k, b) => void bytes.set(k, b) };
  const backups = { backup: async () => ({ path: "/backup", capturedAt: "" }) } as DiscardedDocumentBackupStore;
  const other = createPackageReviewsCore({ core: createAutomergeCore<PackageReviewsDocument>({ store, discardedBackupStore: backups, emptyDocument }), store });
  const here = createPackageReviewsCoreForProduction();
  const runner = (deviceId: string, core: typeof here) =>
    createSyncRunner({
      syncthingSubfolderName: "package-reviews",
      bootstrapConfig: { ensureExists: async () => ({ deviceId, syncthingRootPath: shared }) },
      localFallbackDir: path.join(shared, "unused"),
      // The production family's rule: the stored channels (none here) and the active drafts.
      listChannelIds: () => withActiveDraftIds([]),
      family: {
        exportBytes: (channelId) => core.exportBytes(channelId),
        async mergeIncoming(channelId, incoming) {
          await core.mergeIncoming(channelId, incoming);
          return { newConflictsCount: 0 };
        },
        discardLocalAndAdoptPeer: (channelId, incoming) => core.discardLocalAndAdoptPeer(channelId, incoming),
      },
      transport: createPerChannelFilesystemTransport(),
      logger: { info() {}, error() {} },
      isNotFoundError: (error) => isDomainError(error) && error.code === "not_found",
      describeError: (error) => (error instanceof Error ? error.message : "unknown error"),
    });
  await runner("device-mac", here).runSyncCycle();
  const windows = await runner("device-windows", other).runSyncCycle();
  assert.deepEqual(windows.channels.map((c) => c.channelId).sort(), [RECIPES, RESPAWN].sort(), "the active drafts are enumerated; the deleted one never");
  const there = await other.read(RESPAWN);
  assert.deepEqual(
    Object.values(there.decisions).map((d) => d.kind).sort(),
    Object.values((await here.read(RESPAWN)).decisions).map((d) => d.kind).sort()
  );
  assert.ok(Object.values(there.decisions).some((d) => d.kind === "approved"));
});

test("AC-DC-28: the owner's decision on a draft package becomes a REVIEW-DECISION notice for the Producer that names the draft id", async () => {
  await prepare();
  const channels = await reviewNotifyChannels();
  assert.ok(channels.some((c) => c.channelId === RESPAWN && c.name === "Respawn"), "the active draft is one of the Inbox writer's channels");
  assert.equal(channels.some((c) => c.channelId === GONE), false, "a deleted draft is not");
  const surface = await owner();
  const { pkg } = await prepare();
  if ((await readOwnerReviewState(RESPAWN)).decisions.length === 0) await surface.decide(RESPAWN, { manifestSha256: pkg.manifestSha256, kind: "approved" });
  const notices = packageNoticesOf({ channelId: RESPAWN, name: "Respawn" }, await createPackageReviewsCoreForProduction().read(RESPAWN), 0);
  assert.ok(notices.length >= 1);
  for (const notice of notices) {
    assert.equal(notice.channelId, RESPAWN);
    assert.ok(singleLedgerKey(notice).includes(RESPAWN));
    assert.ok(renderDecisionNotice(notice).includes(RESPAWN), "the notice's text names the draft id");
  }
});
