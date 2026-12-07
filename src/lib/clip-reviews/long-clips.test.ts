import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createAutomergeCore, type DiscardedDocumentBackupStore, type DocumentByteStore } from "@/lib/sync-gateway/automerge-core";
import { createClipReviewsCore, emptyClipReviewsDocument, type ClipReviewsDocument, type ClipReviewsSnapshot } from "@/lib/sync-gateway";
import { isDomainError } from "@/lib/shared-domain";
import * as shared from "@/lib/timed-comments";
import * as packageTimed from "@/lib/package-reviews/timed-comments";
import { timedCommentInputSchema as sharedInput } from "@/lib/timed-comments/schemas";
import { timedCommentInputSchema as packageInput } from "@/lib/package-reviews/schemas";
import type { ClipReviewDraftsStore, ClipReviewsPorts } from "./contracts";
import { createClipReviewsService } from "./services";

// BL-293 (CLIP_REVIEWS_PLAN.md items 21-25, AC-LC-01..08; owner TG 5440-5442). Expected values are written by hand from the plan:
// a clip is 5-2700 s with 0.5 s tolerance; comments at moments are one line of 1-500 characters at 0..86400 s, at most 200, kept to
// 0.1 s, sorted by time, ids `<decisionId>.<n>`; the Producer reads `{ atSeconds, time (m:ss), text }`; a return may say what to
// change only at moments, its comment then being `m:ss text` lines; the owner's draft is guarded by its stamp.

const CH = "UC_long_A";
const OTHER = "UC_long_B";
const WS = "/Volumes/T9/YouTube/Respawn";
const SHA = "c".repeat(64);
const EP01 = "04 Videos/EP-01/animatic.mp4";

type FakeFile = { bytes: number; sha: string; duration: number | null };

function memoryStore(): ClipReviewsPorts["store"] & { snapshot(channelId: string): ClipReviewsSnapshot } {
  const docs = new Map<string, ClipReviewsSnapshot>();
  const doc = (channelId: string) => docs.get(channelId) ?? (docs.set(channelId, { clips: {}, decisions: {} }), docs.get(channelId)!);
  return {
    read: async (channelId) => JSON.parse(JSON.stringify(doc(channelId))),
    addClip: async (channelId, clip) => void (doc(channelId).clips[clip.clipId] = clip),
    addDecision: async (channelId, decision) => void (doc(channelId).decisions[decision.id] = JSON.parse(JSON.stringify(decision))),
    snapshot: (channelId) => doc(channelId),
  };
}

function memoryDrafts(): ClipReviewDraftsStore & { rows: Map<string, { commentsJson: string; updatedAt: Date }> } {
  const rows = new Map<string, { commentsJson: string; updatedAt: Date }>();
  const key = (c: string, k: string) => `${c}|${k}`;
  return {
    rows,
    get: async (c, k) => rows.get(key(c, k)) ?? null,
    set: async (c, k, commentsJson, updatedAt) => void rows.set(key(c, k), { commentsJson, updatedAt }),
    remove: async (c, k) => void rows.delete(key(c, k)),
    prune: async (c, keep, untouchedSince) => {
      let n = 0;
      for (const [k, row] of [...rows.entries()]) if (k.startsWith(`${c}|`) && !keep.includes(k.slice(c.length + 1)) && row.updatedAt < untouchedSince) n += Number(rows.delete(k));
      return n;
    },
  };
}

const unused = async (): Promise<never> => {
  throw new Error("not used in this test");
};

function setup(options: { files?: Record<string, FakeFile>; store?: ClipReviewsPorts["store"]; device?: string; drafts?: ClipReviewDraftsStore | null; onResolve?: (relativePath: string) => Promise<void> } = {}) {
  const files: Record<string, FakeFile> = options.files ?? { [EP01]: { bytes: 2_400_000_000, sha: SHA, duration: 1294.7 } };
  const store = options.store ?? memoryStore();
  const drafts = options.drafts === null ? undefined : (options.drafts ?? memoryDrafts());
  const clock = { t: Date.parse("2026-12-07T10:00:00.000Z") };
  let n = 0;
  const ports: ClipReviewsPorts = {
    store,
    isChannelConnected: async (channelId) => [CH, OTHER].includes(channelId),
    workspace: async () => WS,
    resolveFile: async (workspace, relativePath) => {
      await options.onResolve?.(relativePath);
      const file = files[relativePath];
      return file ? { ok: true, path: path.posix.join(workspace, relativePath), bytes: file.bytes } : { ok: false, reason: "missing" };
    },
    probeDurationSeconds: async (absolutePath) => files[path.posix.relative(WS, absolutePath)]?.duration ?? null,
    hashFile: async (absolutePath) => files[path.posix.relative(WS, absolutePath)]?.sha ?? "0".repeat(64),
    assertDeviceAvailable: async () => undefined,
    deviceLabel: async () => options.device ?? "Mac",
    now: () => new Date(clock.t),
    randomId: () => `id${String(++n).padStart(4, "0")}${options.device ?? "Mac"}`,
    withLock: (fn) => fn(),
    audit: async () => undefined,
    logError: () => undefined,
    staging: { create: unused, get: unused, list: unused, append: unused, head: unused, readAll: unused, hash: unused, remove: unused, removeOlderThan: unused },
    attachmentFiles: { write: unused, remove: unused, resolve: unused },
    ...(drafts ? { drafts } : {}),
  };
  // `snapshot` exists on the memory store only (the tests that read it use that one).
  return { service: createClipReviewsService(ports), ports, store: store as ReturnType<typeof memoryStore>, clock, drafts: drafts as ReturnType<typeof memoryDrafts> | undefined };
}

const producer = { tokenId: "tok-respawn" };
const submit = (clipPath = EP01, channelId = CH) => ({ channelId, sceneId: "EP-01 animatic", clipPath, note: "full episode animatic, v3" });
async function refused(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => isDomainError(error) && error.code === code);
}

test("AC-LC-01: 1294.7 s and 2700.5 s (tolerance) are accepted, 2701 s is refused as 5-2700 s; 4.6 s accepted, 4 s refused", async () => {
  const f = (duration: number): FakeFile => ({ bytes: 10, sha: SHA, duration });
  const { service, store } = setup({ files: { "ep.mp4": f(1294.7), "max.mp4": f(2700.5), "over.mp4": f(2701), "short.webm": f(4.6), "tiny.mp4": f(4) } });
  assert.equal((await service.submit(submit("ep.mp4"), producer)).clip.durationSeconds, 1294.7);
  assert.equal((await service.submit(submit("max.mp4"), producer)).clip.durationSeconds, 2700.5);
  assert.equal((await service.submit(submit("short.webm"), producer)).clip.status, "pending");
  await assert.rejects(service.submit(submit("over.mp4"), producer), (error: unknown) => isDomainError(error) && error.code === "clip_review_duration_out_of_range" && /5-2700 s/.test(error.message));
  await refused(service.submit(submit("tiny.mp4"), producer), "clip_review_duration_out_of_range");
  assert.equal(Object.keys((await store.read(CH)).clips).length, 3);
});

test("AC-LC-02: the comment rules are the shared module's -- package review re-exports the very same functions and limits", () => {
  assert.equal(packageTimed.clockOf, shared.clockOf);
  assert.equal(packageTimed.wellFormedTimedComments, shared.wellFormedTimedComments);
  assert.equal(packageTimed.wellFormedDraft, shared.wellFormedDraft);
  assert.equal(packageTimed.timedCommentsReadout, shared.timedCommentsReadout);
  assert.equal(packageTimed.timedCommentsAsText, shared.timedCommentsAsText);
  assert.equal(packageTimed.withIssueIds, shared.withCommentIds);
  assert.equal(packageTimed.TIMED_COMMENT_LIMITS, shared.TIMED_COMMENT_LIMITS);
  assert.equal(packageInput, sharedInput);
  assert.deepEqual({ ...shared.TIMED_COMMENT_LIMITS }, { count: 200, text: 500, maxSeconds: 86_400, id: 40 });
  assert.equal(shared.clockOf(57), "0:57");
  assert.equal(shared.clockOf(1294.7), "21:34");
  assert.equal(shared.clockOf(3725), "1:02:05");
});

test("AC-LC-03: a decision stores its comments at moments sorted by time, to 0.1 s, with ids <decisionId>.1..n", async () => {
  const { service, store } = setup();
  const { clip } = await service.submit(submit(), producer);
  const { clip: decided } = await service.decide(CH, clip.clipId, { action: "approve", timedComments: [{ atSeconds: 1200.04, text: "  SC-41 hold longer  " }, { atSeconds: 57.26, text: "SC-06 cut earlier" }] }, "owner");
  const record = Object.values(store.snapshot(CH).decisions)[0];
  assert.equal(record.kind, "approved");
  assert.equal(record.comment, null, "an approval writes no comment of its own");
  assert.deepEqual(record.timedComments, [
    { atSeconds: 57.3, text: "SC-06 cut earlier", id: `${record.id}.1` },
    { atSeconds: 1200, text: "SC-41 hold longer", id: `${record.id}.2` },
  ]);
  assert.deepEqual(decided.timedComments, [
    { atSeconds: 57.3, time: "0:57", text: "SC-06 cut earlier" },
    { atSeconds: 1200, time: "20:00", text: "SC-41 hold longer" },
  ]);
});

test("AC-LC-03: a bad comment at a moment refuses the whole decision at input and stores nothing", async () => {
  const { service, store } = setup();
  const { clip } = await service.submit(submit(), producer);
  const bad: unknown[] = [
    [{ atSeconds: 57, text: "line one\nline two" }],
    [{ atSeconds: 57, text: "tab\there" }],
    [{ atSeconds: 57, text: "bell\u0007" }],
    [{ atSeconds: 57, text: "   " }],
    [{ atSeconds: 57, text: "x".repeat(501) }],
    [{ atSeconds: -0.1, text: "before the start" }],
    [{ atSeconds: 86_400.1, text: "past a day" }],
    [{ atSeconds: 57, text: "ok", extra: true }],
    Array.from({ length: 201 }, (_, i) => ({ atSeconds: i, text: `n${i}` })),
  ];
  for (const timedComments of bad) await refused(service.decide(CH, clip.clipId, { action: "approve", timedComments }, "owner"), "validation_failed");
  assert.deepEqual(store.snapshot(CH).decisions, {});
  // The bounds themselves are accepted: 500 characters, 86400 s, 200 comments.
  // The bounds themselves are accepted: 500 characters, 200 comments, the clip's end plus the tolerance (review fix 5: 86400 s is the
  // input limit, but a 1294.7 s clip ends at 1295.2 s).
  const ok = Array.from({ length: 200 }, (_, i) => ({ atSeconds: i === 0 ? 1295.2 : i, text: i === 1 ? "y".repeat(500) : `n${i}` }));
  const { clip: decided } = await service.decide(CH, clip.clipId, { action: "approve", timedComments: ok }, "owner");
  assert.equal(decided.timedComments.length, 200);
  assert.equal(decided.timedComments[199].time, "21:35");
});

test("AC-LC-03a (review fix 5): a moment past the clip's length plus 0.5 s is refused and nothing is stored; the last moment is accepted", async () => {
  const { service, store } = setup();
  const { clip } = await service.submit(submit(), producer);
  for (const action of ["approve", "return"] as const) {
    await refused(service.decide(CH, clip.clipId, { action, timedComments: [{ atSeconds: 57, text: "ok" }, { atSeconds: 1295.3, text: "after the end" }] }, "owner"), "validation_failed");
  }
  assert.deepEqual(store.snapshot(CH).decisions, {});
  const { clip: decided } = await service.decide(CH, clip.clipId, { action: "return", timedComments: [{ atSeconds: 1295.2, text: "end card" }] }, "owner");
  assert.deepEqual(decided.timedComments, [{ atSeconds: 1295.2, time: "21:35", text: "end card" }]);
});

test("AC-LC-04: a return with only comments at moments is accepted and its comment is their m:ss lines; a return with neither is refused", async () => {
  const { service, store } = setup({ files: { [EP01]: { bytes: 10, sha: SHA, duration: 1294.7 }, "b.mp4": { bytes: 10, sha: SHA, duration: 60 } } });
  const { clip } = await service.submit(submit(), producer);
  const { clip: other } = await service.submit(submit("b.mp4"), producer);
  await refused(service.decide(CH, other.clipId, { action: "return" }, "owner"), "validation_failed");
  await refused(service.decide(CH, other.clipId, { action: "return", comment: "  ", timedComments: [] }, "owner"), "validation_failed");
  const { clip: returned } = await service.decide(CH, clip.clipId, { action: "return", timedComments: [{ atSeconds: 754, text: "SC-30 too dark" }, { atSeconds: 57, text: "SC-06 cut earlier" }] }, "owner");
  assert.equal(returned.status, "returned");
  assert.equal(returned.comment, "0:57 SC-06 cut earlier\n12:34 SC-30 too dark");
  assert.equal(Object.values(store.snapshot(CH).decisions).find((d) => d.clipId === clip.clipId)?.commentGenerated, true);
  // His own comment wins: nothing is generated.
  const { clip: own } = await service.decide(CH, other.clipId, { action: "return", comment: "redo the ending", timedComments: [{ atSeconds: 50, text: "here" }] }, "owner");
  assert.equal(own.comment, "redo the ending");
  assert.equal(Object.values(store.snapshot(CH).decisions).find((d) => d.clipId === other.clipId)?.commentGenerated, undefined);
});

test("AC-LC-05: the draft -- save, read with its stamp, a stale save refused, [] removes it; only a pending clip of this channel", async () => {
  const { service, clock, drafts } = setup();
  const { clip } = await service.submit(submit(), producer);
  assert.deepEqual(await service.draft(CH, clip.clipId), { clipId: clip.clipId, comments: [], updatedAt: null });
  const saved = await service.saveDraft(CH, clip.clipId, { baseUpdatedAt: null, comments: [{ id: "b", atSeconds: 754.04, text: "SC-30" }, { id: "a", atSeconds: 57, text: "SC-06" }] });
  assert.deepEqual(saved, {
    clipId: clip.clipId,
    comments: [
      { id: "a", atSeconds: 57, text: "SC-06" },
      { id: "b", atSeconds: 754, text: "SC-30" },
    ],
    updatedAt: "2026-12-07T10:00:00.000Z",
  });
  assert.deepEqual(await service.draft(CH, clip.clipId), saved);
  clock.t += 60_000;
  // Saved from a tab that never saw the stored draft: refused, the stored one unchanged.
  await refused(service.saveDraft(CH, clip.clipId, { baseUpdatedAt: null, comments: [] }), "clip_review_draft_changed");
  await refused(service.saveDraft(CH, clip.clipId, { baseUpdatedAt: "2026-12-07T09:00:00.000Z", comments: [] }), "clip_review_draft_changed");
  assert.deepEqual(await service.draft(CH, clip.clipId), saved);
  // Bad drafts are refused at input.
  await refused(service.saveDraft(CH, clip.clipId, { comments: [{ id: "a", atSeconds: 1, text: "x" }, { id: "a", atSeconds: 2, text: "y" }] }), "validation_failed");
  await refused(service.saveDraft(CH, clip.clipId, { comments: [{ id: "bad id!", atSeconds: 1, text: "x" }] }), "validation_failed");
  await refused(service.saveDraft(CH, clip.clipId, { comments: [{ id: "a", atSeconds: 1, text: "two\nlines" }] }), "validation_failed");
  // Another channel's id for this clip: not found.
  await refused(service.saveDraft(OTHER, clip.clipId, { comments: [] }), "clip_review_not_found");
  await refused(service.draft(OTHER, clip.clipId), "clip_review_not_found");
  // Emptied: removed.
  assert.deepEqual(await service.saveDraft(CH, clip.clipId, { baseUpdatedAt: saved.updatedAt, comments: [] }), { clipId: clip.clipId, comments: [], updatedAt: null });
  assert.equal(drafts!.rows.size, 0);
  // A decided clip has no draft to save.
  await service.decide(CH, clip.clipId, { action: "approve" }, "owner");
  await refused(service.saveDraft(CH, clip.clipId, { comments: [{ id: "a", atSeconds: 1, text: "x" }] }), "clip_review_not_pending");
});

test("AC-LC-05: a decision naming its draft removes it; naming another stamp is clip_review_draft_changed and records nothing", async () => {
  const { service, store, drafts, clock } = setup({ files: { [EP01]: { bytes: 10, sha: SHA, duration: 1294.7 }, "b.mp4": { bytes: 10, sha: SHA, duration: 60 } } });
  const { clip } = await service.submit(submit(), producer);
  const saved = await service.saveDraft(CH, clip.clipId, { baseUpdatedAt: null, comments: [{ id: "a", atSeconds: 57, text: "SC-06" }] });
  await refused(service.decide(CH, clip.clipId, { action: "approve", timedComments: [{ atSeconds: 57, text: "SC-06" }], draftUpdatedAt: null }, "owner"), "clip_review_draft_changed");
  await refused(service.decide(CH, clip.clipId, { action: "return", timedComments: [{ atSeconds: 57, text: "SC-06" }], draftUpdatedAt: "2026-12-07T09:59:00.000Z" }, "owner"), "clip_review_draft_changed");
  assert.deepEqual(store.snapshot(CH).decisions, {});
  assert.equal(drafts!.rows.size, 1);
  clock.t += 1000;
  const { clip: decided } = await service.decide(CH, clip.clipId, { action: "return", timedComments: [{ atSeconds: 57, text: "SC-06" }], draftUpdatedAt: saved.updatedAt }, "owner");
  assert.equal(decided.status, "returned");
  assert.equal(drafts!.rows.size, 0);
  // Without draftUpdatedAt (an older screen) the draft of another clip stays; the owner's list removes drafts of clips no longer waiting.
  const { clip: b } = await service.submit(submit("b.mp4"), producer);
  await service.saveDraft(CH, b.clipId, { comments: [{ id: "x", atSeconds: 5, text: "left over" }] });
  await service.decide(CH, b.clipId, { action: "approve" }, "owner");
  assert.equal(drafts!.rows.size, 1);
  assert.deepEqual(await service.draft(CH, b.clipId), { clipId: b.clipId, comments: [], updatedAt: null }, "a decided clip reads no draft");
  // Review fix 1: a leftover draft goes only once untouched for an hour.
  await service.ownerList(CH);
  assert.equal(drafts!.rows.size, 1);
  clock.t += 61 * 60_000;
  await service.ownerList(CH);
  assert.equal(drafts!.rows.size, 0);
});

test("AC-LC-05: without a drafts store the draft calls refuse; a decision still works", async () => {
  const { service } = setup({ drafts: null });
  const { clip } = await service.submit(submit(), producer);
  await refused(service.draft(CH, clip.clipId), "clip_review_workspace_unavailable");
  assert.equal((await service.decide(CH, clip.clipId, { action: "approve", timedComments: [{ atSeconds: 1, text: "x" }], draftUpdatedAt: null }, "owner")).clip.status, "approved");
});

test("AC-LC-06: the Producer reads the owner's comments at moments; pending and withdrawn clips read []; a malformed synced entry is dropped", async () => {
  const { service, store } = setup({ files: { [EP01]: { bytes: 10, sha: SHA, duration: 1294.7 }, "w.mp4": { bytes: 10, sha: SHA, duration: 30 } } });
  const { clip } = await service.submit(submit(), producer);
  const { clip: w } = await service.submit(submit("w.mp4"), producer);
  assert.deepEqual((await service.get({ channelId: CH, clipId: clip.clipId })).clip.timedComments, []);
  await service.withdraw({ channelId: CH, clipId: w.clipId });
  assert.deepEqual((await service.get({ channelId: CH, clipId: w.clipId })).clip.timedComments, []);
  await service.decide(CH, clip.clipId, { action: "return", comment: "see the moments", timedComments: [{ atSeconds: 57, text: "SC-06 cut earlier" }, { atSeconds: 1294, text: "end card missing" }] }, "owner");
  const expected = [
    { atSeconds: 57, time: "0:57", text: "SC-06 cut earlier" },
    { atSeconds: 1294, time: "21:34", text: "end card missing" },
  ];
  assert.deepEqual((await service.get({ channelId: CH, clipId: clip.clipId })).clip.timedComments, expected);
  assert.deepEqual((await service.list({ channelId: CH, status: "returned" })).clips.map((c) => c.timedComments), [expected]);
  // Another computer's document carried a malformed entry: it is dropped, the read never fails.
  const record = Object.values(store.snapshot(CH).decisions).find((d) => d.clipId === clip.clipId)!;
  (record as { timedComments: unknown }).timedComments = [{ atSeconds: "57", text: "x" }, null, { atSeconds: 10, text: "fine" }, { atSeconds: 20, text: "a\nb" }];
  assert.deepEqual((await service.get({ channelId: CH, clipId: clip.clipId })).clip.timedComments, [{ atSeconds: 10, time: "0:10", text: "fine" }]);
  (record as { timedComments: unknown }).timedComments = "not a list";
  assert.deepEqual((await service.get({ channelId: CH, clipId: clip.clipId })).clip.timedComments, []);
});

function automergeComputer() {
  const bytes = new Map<string, Uint8Array>();
  const store: DocumentByteStore = { loadDocumentBytes: async (k) => bytes.get(k) ?? null, saveDocumentBytes: async (k, b) => void bytes.set(k, b) };
  const backups = { backup: async () => ({ path: "/backup", capturedAt: "" }) } as DiscardedDocumentBackupStore;
  return createClipReviewsCore({ core: createAutomergeCore<ClipReviewsDocument>({ store, discardedBackupStore: backups, emptyDocument: emptyClipReviewsDocument }), store });
}

test("AC-LC-08: a decision's comments at moments made on one computer read the same on the other after a sync cycle", async () => {
  const macStore = automergeComputer();
  const winStore = automergeComputer();
  const mac = setup({ store: macStore, device: "Mac" });
  const win = setup({ store: winStore, device: "Windows" });
  const { clip } = await mac.service.submit(submit(), producer);
  await winStore.mergeIncoming(CH, await macStore.exportBytes(CH));
  await win.service.decide(CH, clip.clipId, { action: "return", timedComments: [{ atSeconds: 57, text: "SC-06 cut earlier" }] }, "owner");
  await macStore.mergeIncoming(CH, await winStore.exportBytes(CH));
  const read = (await mac.service.get({ channelId: CH, clipId: clip.clipId })).clip;
  assert.deepEqual([read.status, read.decidedOn, read.comment, read.timedComments], ["returned", "Windows", "0:57 SC-06 cut earlier", [{ atSeconds: 57, time: "0:57", text: "SC-06 cut earlier" }]]);
});

test("AC-LC-09: approving a long clip writes only the clip decision (and its draft row and audit) -- nothing a package or upload reads", async () => {
  const store = memoryStore();
  const writes: string[] = [];
  const watched: ClipReviewsPorts["store"] = {
    read: store.read,
    addClip: async (c, clip) => (writes.push("clipReviews.addClip"), store.addClip(c, clip)),
    addDecision: async (c, d) => (writes.push("clipReviews.addDecision"), store.addDecision(c, d)),
  };
  const { service, drafts } = setup({ store: watched });
  const { clip } = await service.submit(submit(), producer);
  const saved = await service.saveDraft(CH, clip.clipId, { comments: [{ id: "a", atSeconds: 57, text: "SC-06" }] });
  writes.length = 0;
  const { clip: approved } = await service.decide(CH, clip.clipId, { action: "approve", timedComments: [{ atSeconds: 57, text: "SC-06" }], draftUpdatedAt: saved.updatedAt }, "owner");
  assert.equal(approved.status, "approved");
  assert.deepEqual(writes, ["clipReviews.addDecision"]);
  assert.equal(drafts!.rows.size, 0);
  // The decision record is a clip decision only: no package, manifest, video number or upload field.
  const record = Object.values(store.snapshot(CH).decisions)[0] as Record<string, unknown>;
  assert.deepEqual(Object.keys(record).sort(), ["at", "by", "clipId", "comment", "device", "id", "kind", "timedComments"]);
});

// Review fix 1: the owner's list prunes with the waiting clips read again under the lock -- a clip submitted (and its draft saved) while
// the list was being built keeps its draft, even an old one; the draft of a clip answered meanwhile still goes.
test("review fix 1: a clip submitted while the owner's list is built keeps its draft; prune uses the waiting clips read under the lock", async () => {
  let fired = false;
  const late: { clipId?: string } = {};
  const ctx: { service?: ReturnType<typeof createClipReviewsService>; clock?: { t: number } } = {};
  const { service, clock, drafts } = setup({
    files: { [EP01]: { bytes: 10, sha: SHA, duration: 1294.7 }, "late.mp4": { bytes: 10, sha: SHA, duration: 60 } },
    onResolve: async (relativePath) => {
      if (fired || relativePath !== EP01 || !ctx.service) return;
      fired = true;
      // Meanwhile (another request): the Producer submits a clip and the owner writes a draft on it; then time passes.
      const { clip } = await ctx.service.submit(submit("late.mp4"), producer);
      late.clipId = clip.clipId;
      await ctx.service.saveDraft(CH, clip.clipId, { comments: [{ id: "a", atSeconds: 5, text: "keep me" }] });
      ctx.clock!.t += 2 * 3_600_000;
    },
  });
  await service.submit(submit(), producer);
  ctx.service = service;
  ctx.clock = clock;
  const listed = await service.ownerList(CH);
  assert.ok(fired && late.clipId);
  assert.equal(listed.clips.some((c) => c.clipId === late.clipId), false, "the list itself was read before the late clip");
  assert.deepEqual((await service.draft(CH, late.clipId!)).comments, [{ id: "a", atSeconds: 5, text: "keep me" }]);
  assert.equal(drafts!.rows.size, 1);
});

// Review fix 3: the hash of a (multi-GB) clip is computed before the process-wide lock and only for an approval. The fake hash port
// remembers by path and size as the production one does by file stamp, so the check repeated under the lock costs nothing.
test("review fix 3: an approval hashes the clip outside the lock (the check under the lock hits the cache); a return does not hash", async () => {
  const computed: Array<{ path: string; inLock: boolean }> = [];
  let inLock = false;
  const cache = new Map<string, string>();
  const files: Record<string, FakeFile> = { [EP01]: { bytes: 10, sha: SHA, duration: 1294.7 }, "b.mp4": { bytes: 10, sha: SHA, duration: 60 } };
  const base = setup({ files });
  const { clip } = await base.service.submit(submit(), producer);
  const { clip: b } = await base.service.submit(submit("b.mp4"), producer);
  const watched = createClipReviewsService({
    ...base.ports,
    withLock: async (fn) => {
      inLock = true;
      try {
        return await fn();
      } finally {
        inLock = false;
      }
    },
    hashFile: async (absolutePath) => {
      const key = `${absolutePath}|${files[path.posix.relative(WS, absolutePath)].bytes}`;
      if (!cache.has(key)) {
        computed.push({ path: path.posix.relative(WS, absolutePath), inLock });
        cache.set(key, files[path.posix.relative(WS, absolutePath)].sha);
      }
      return cache.get(key)!;
    },
  });
  await watched.decide(CH, b.clipId, { action: "return", comment: "redo" }, "owner");
  assert.deepEqual(computed, [], "a return hashes nothing");
  assert.equal((await watched.decide(CH, clip.clipId, { action: "approve" }, "owner")).clip.status, "approved");
  assert.deepEqual(computed, [{ path: EP01, inLock: false }]);
});

// Review fix 4: a draft save checks the clip again under the lock -- the Producer's withdrawal recorded between the first check and
// the lock refuses the save, and no draft is written.
test("review fix 4: a clip withdrawn while a draft save waits for the lock refuses the save and writes no draft", async () => {
  const base = setup();
  const { clip } = await base.service.submit(submit(), producer);
  let interleave = true;
  const raced = createClipReviewsService({
    ...base.ports,
    withLock: async (fn) => {
      if (interleave) {
        interleave = false;
        await base.service.withdraw({ channelId: CH, clipId: clip.clipId });
      }
      return fn();
    },
  });
  await refused(raced.saveDraft(CH, clip.clipId, { comments: [{ id: "a", atSeconds: 5, text: "x" }] }), "clip_review_not_pending");
  assert.equal(base.drafts!.rows.size, 0);
});
