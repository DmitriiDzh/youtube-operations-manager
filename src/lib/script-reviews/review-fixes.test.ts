import assert from "node:assert/strict";
import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createScriptReviewsService } from "@/lib/script-reviews";
import { CARDS, CH, SHOTS_DIR, cardOf, codeOf, harness, png } from "@/test-support/script-reviews-harness";

// BL-295 review fixes (SCRIPT_SHOT_REVIEW_PLAN.md §12). Expected behaviour comes from the review brief and the plan, written by hand:
// 1. a scene that no longer waits (withdrawn) pre-marks nothing: no carried «ок», no leftover mark of the owner;
// 2. once the send record is stored the send has happened -- a failing draft clean-up, audit or Inbox nudge never turns it into an error;
// 3. the owner's list prunes marks only of reviews that do not wait when read UNDER the lock, and only marks untouched for 60 minutes;
// 4. the owner's calls look the workspace up once, a frame request computes nothing it does not need, a send hashes a frame at most
//    once, and a submit hashes its frames before the process-wide lock (the check under the lock then hits the hash cache);
// 5. a shot with no text and no frame never carries an «ок» (every such shot has the same content hash); a timing change still carries.

const SC01 = ["SC-01.01", "SC-01.02", "SC-01.03"];
const SC02 = ["SC-02.01", "SC-02.02"];
const tok = { tokenId: "producer-token" };
const submitInput = (extra: Record<string, unknown> = {}) => ({ channelId: CH, episodeId: "EP-01", source: { kind: "shot_cards", path: CARDS }, ...extra });
type H = Awaited<ReturnType<typeof harness>>;

/** Writes the cards (and, with `frames`, a frame for each card except those whose path names an `absent-` file) and submits them. */
async function submitEpisode(h: H, cards: Array<Record<string, unknown>>, frames = true) {
  if (frames) for (const c of cards) if (!String(c.imagePath).includes("/absent-")) await writeFile(path.join(h.ws, c.imagePath as string), png(32));
  await h.writeEpisode(cards, CARDS, false);
  h.tick();
  return (await h.service.submit(submitInput(), tok)).review.reviewId;
}

/** v1 of EP-01 with every shot of both scenes sent «ок». */
async function approvedV1(h: H, ids = [...SC01, ...SC02]) {
  const v1 = await submitEpisode(h, ids.map((id) => cardOf(id)));
  await h.service.saveDraft(CH, v1, { stamp: null, marks: ids.map((shotId) => ({ shotId, verdict: "ok" as const })) });
  h.tick();
  for (const sceneId of [...new Set(ids.map((id) => id.split(".")[0]))]) await h.service.send(CH, v1, { sceneIds: [sceneId], approve: true }, "owner");
  h.tick();
  return v1;
}

// --- 1. withdrawn scenes pre-mark nothing ----------------------------------------------------------------------------------------

test("review fix 1: a withdrawn v2 whose shots equal a v1 «ок» shows no carried «ок» and no leftover mark", async () => {
  const h = await harness();
  await approvedV1(h);
  // v2: the same content; the owner marks one shot «вернуть», then the Producer withdraws v2.
  const v2 = await submitEpisode(h, [...SC01, ...SC02].map((id) => cardOf(id)), false);
  const before = await h.service.ownerGet(CH, v2);
  assert.equal(before.shots.filter((s) => s.carriedFromVersion === 1).length, 5, "while v2 waits every shot carries «ок · из v1»");
  await h.service.saveDraft(CH, v2, { stamp: before.draftStamp, marks: [{ shotId: "SC-02.01", verdict: "return", comment: "darker" }] });
  await h.service.withdraw({ channelId: CH, reviewId: v2 });
  const after = await h.service.ownerGet(CH, v2);
  assert.equal(after.review.status, "withdrawn");
  assert.deepEqual(
    after.shots.map((s) => [s.shotId, s.carriedFromVersion, s.mark]),
    [...SC01, ...SC02].map((id) => [id, null, null])
  );
  assert.equal(h.draftRows.size, 1, "the young mark itself is still stored (fix 3); it is only not shown on a withdrawn scene");
});

// --- 2. a stored send is a send ----------------------------------------------------------------------------------------------------

async function markedScene() {
  const h = await harness();
  const id = await submitEpisode(h, SC01.map((s) => cardOf(s)));
  await h.service.saveDraft(CH, id, { stamp: null, marks: SC01.map((shotId) => ({ shotId, verdict: "ok" as const })) });
  h.tick();
  return { h, id };
}

test("review fix 2: the draft clean-up throws after the record is stored -> the send succeeds, is audited, and a resend is refused", async () => {
  const { h, id } = await markedScene();
  h.ports.drafts.removeShots = async () => {
    throw new Error("database is locked");
  };
  const out = await h.service.send(CH, id, { sceneIds: ["SC-01"], approve: true }, "owner");
  assert.equal(out.decision.scenes[0].status, "approved");
  assert.equal(out.review.status, "answered");
  assert.equal(h.audits.filter((a) => a.detail.event === "script_review.sent" && a.detail.decisionId === out.decision.id).length, 1);
  assert.equal(h.notified(), 1, "the Inbox is still nudged");
  assert.ok(h.logged.some((l) => l.event === "script_review.draft_remove_failed"), "the failure is logged");
  assert.equal(await codeOf(h.service.send(CH, id, { sceneIds: ["SC-01"] }, "owner")), "script_review_scene_already_sent");
  assert.equal(Object.values(h.snap(CH).decisions).filter((d) => d.kind === "sent").length, 1);
});

test("review fix 2: a failing audit or Inbox nudge after the record is stored does not fail the send either", async () => {
  const { h, id } = await markedScene();
  h.ports.audit = async () => {
    throw new Error("audit table busy");
  };
  h.ports.notifyOwnerDecision = () => {
    throw new Error("nudge failed");
  };
  const out = await h.service.send(CH, id, { sceneIds: ["SC-01"], approve: true }, "owner");
  assert.equal(out.decision.scenes[0].status, "approved");
  assert.deepEqual(h.logged.map((l) => l.event).sort(), ["script_review.audit_failed", "script_review.notify_failed"]);
  assert.equal(h.draftRows.size, 0, "the sent scene's marks are still removed");
  assert.equal(await codeOf(h.service.send(CH, id, { sceneIds: ["SC-01"] }, "owner")), "script_review_scene_already_sent");
});

test("review fix 2: a store that refuses the record still fails the send, with nothing audited and the marks kept", async () => {
  const { h, id } = await markedScene();
  h.ports.store.addDecision = async () => {
    throw new Error("disk full");
  };
  assert.equal(await codeOf(h.service.send(CH, id, { sceneIds: ["SC-01"], approve: true }, "owner")), "Error: disk full");
  assert.equal(h.audits.length, 0);
  assert.equal(h.draftRows.size, 3);
  assert.equal(h.notified(), 0);
});

// --- 3. pruning the owner's marks --------------------------------------------------------------------------------------------------

test("review fix 3: a review submitted and marked between the list read and the prune keeps its marks (waiting ids re-read under the lock)", async () => {
  const h = await harness();
  await submitEpisode(h, SC01.map((s) => cardOf(s)));
  const lateCards = "99 Data Exchange/To Producer/ep02-shot-cards.json";
  const late: { id?: string } = {};
  let armed = true;
  const realRead = h.ports.store.read;
  h.ports.store.read = async (channelId) => {
    const snapshot = await realRead(channelId);
    if (armed) {
      armed = false;
      // Meanwhile (another request): the Producer submits EP-02, the owner marks a shot; then more than an hour passes, so only the
      // re-read under the lock -- not the marks' age -- can keep them.
      await h.writeEpisode([cardOf("SC-09.01")], lateCards);
      late.id = (await h.service.submit({ channelId: CH, episodeId: "EP-02", source: { kind: "shot_cards", path: lateCards } }, tok)).review.reviewId;
      await h.service.saveDraft(CH, late.id, { stamp: null, marks: [{ shotId: "SC-09.01", verdict: "ok" }] });
      h.tick(2 * 3_600_000);
    }
    return snapshot;
  };
  const listed = await h.service.ownerList(CH);
  assert.ok(late.id);
  assert.equal(listed.reviews.some((r) => r.reviewId === late.id), false, "the list itself was read before the late review");
  assert.deepEqual([...h.draftRows.keys()], [`${CH}|${late.id}|SC-09.01`]);
});

test("review fix 3: after a withdrawal the marks survive list polls for 60 minutes untouched, then the next poll prunes them", async () => {
  const h = await harness();
  const id = await submitEpisode(h, SC01.map((s) => cardOf(s)));
  await h.service.saveDraft(CH, id, { stamp: null, marks: [{ shotId: "SC-01.01", verdict: "ok" }] });
  await h.service.withdraw({ channelId: CH, reviewId: id });
  h.tick(59 * 60_000);
  await h.service.ownerList(CH);
  assert.equal(h.draftRows.size, 1, "59 minutes untouched: kept");
  h.tick(60_000);
  await h.service.ownerList(CH);
  assert.equal(h.draftRows.size, 1, "exactly 60 minutes untouched: kept (older than 60 minutes goes)");
  h.tick(1);
  await h.service.ownerList(CH);
  assert.equal(h.draftRows.size, 0, "older than 60 minutes: pruned");
});

test("review fix 3: marks of a review that still waits are never pruned, however old", async () => {
  const h = await harness();
  const id = await submitEpisode(h, SC01.map((s) => cardOf(s)));
  await h.service.saveDraft(CH, id, { stamp: null, marks: [{ shotId: "SC-01.01", verdict: "ok" }] });
  h.tick(30 * 24 * 3_600_000);
  await h.service.ownerList(CH);
  assert.equal(h.draftRows.size, 1);
});

// --- 4. cost: one workspace lookup, a lean frame path, one hash per shot, hashing outside the lock -----------------------------

function counting(h: H) {
  const calls = { workspace: 0, hash: new Map<string, number>(), read: 0 };
  const service = createScriptReviewsService({
    ...h.ports,
    workspace: async (channelId) => {
      calls.workspace += 1;
      return h.ports.workspace(channelId);
    },
    hashFile: async (p) => {
      calls.hash.set(p, (calls.hash.get(p) ?? 0) + 1);
      return h.ports.hashFile(p);
    },
    store: { ...h.ports.store, read: async (c) => (calls.read++, h.ports.store.read(c)) },
  });
  const reset = () => {
    calls.workspace = 0;
    calls.read = 0;
    calls.hash.clear();
  };
  return { service, calls, reset };
}

test("review fix 4: ownerGet, saveDraft, send and a frame each look the workspace up once; a send hashes each frame at most once", async () => {
  const h = await harness();
  await approvedV1(h);
  const v2 = await submitEpisode(h, [...SC01, ...SC02].map((id) => cardOf(id)), false);
  const { service, calls, reset } = counting(h);
  reset();
  const view = await service.ownerGet(CH, v2);
  assert.equal(calls.workspace, 1, "ownerGet: one workspace lookup for the copy and every frame");
  reset();
  await service.saveDraft(CH, v2, { stamp: view.draftStamp, marks: [{ shotId: "SC-01.01", verdict: "ok" }, { shotId: "SC-01.02", verdict: "ok" }] });
  assert.equal(calls.workspace, 1, "saveDraft: one workspace lookup");
  reset();
  // SC-01.01/02 own «ок», SC-01.03 carried «ок»: each frame is needed, each is hashed once.
  const out = await service.send(CH, v2, { sceneIds: ["SC-01"], approve: true }, "owner");
  assert.equal(out.decision.scenes[0].status, "approved");
  assert.equal(calls.workspace, 1, "send: one workspace lookup");
  assert.equal(calls.hash.size, 3);
  assert.ok([...calls.hash.values()].every((n) => n === 1), `each frame hashed once: ${JSON.stringify([...calls.hash.values()])}`);
  reset();
  const frame = await service.shotImage(CH, v2, "SC-02.01");
  assert.ok(frame);
  assert.equal(calls.workspace, 1, "a frame: one workspace lookup");
  assert.equal(calls.read, 1, "a frame: one document read");
  assert.equal(calls.hash.size, 1, "a frame: only its own file is hashed");
});

test("review fix 4: a frame request still checks the review's channel, the shot and the pinned file", async () => {
  const h = await harness();
  const id = await submitEpisode(h, SC01.map((s) => cardOf(s)));
  assert.equal(await codeOf(h.service.shotImage("UC_other_channel_0000002", id, "SC-01.01")), "script_review_not_found");
  assert.equal(await codeOf(h.service.shotImage(CH, id, "SC-07.01")), "script_review_shot_not_found");
  assert.ok(await h.service.shotImage(CH, id, "SC-01.01"));
  await writeFile(path.join(h.ws, SHOTS_DIR, "SC-01.01.png"), png(40));
  assert.equal(await h.service.shotImage(CH, id, "SC-01.01"), null, "another file now: not served");
});

test("review fix 4: a submit hashes its frames before the process-wide lock; under the lock the same check runs again (cache hits)", async () => {
  const h = await harness();
  const events: Array<{ path: string; inLock: boolean }> = [];
  let inLock = false;
  const service = createScriptReviewsService({
    ...h.ports,
    withLock: async (fn) => {
      inLock = true;
      try {
        return await fn();
      } finally {
        inLock = false;
      }
    },
    hashFile: async (p) => {
      events.push({ path: p, inLock });
      return h.ports.hashFile(p);
    },
  });
  await h.writeEpisode(SC01.map((s) => cardOf(s)));
  const { review } = await service.submit(submitInput(), tok);
  const paths = [...new Set(events.map((e) => e.path))];
  assert.equal(paths.length, 3);
  for (const p of paths) assert.equal(events.find((e) => e.path === p)?.inLock, false, `${path.basename(p)} is first hashed outside the lock`);
  // The pinned hashes are the ones the check under the lock read.
  assert.ok(events.some((e) => e.inLock));
  assert.ok(review.shotCount === 3 && review.missingImages.length === 0);
});

test("review fix 4: a frame replaced after the hashing before the lock is pinned as it is at the check under the lock", async () => {
  const h = await harness();
  await h.writeEpisode(SC01.map((s) => cardOf(s)));
  const target = path.join(h.ws, SHOTS_DIR, "SC-01.02.png");
  let swapped = false;
  const service = createScriptReviewsService({
    ...h.ports,
    withLock: async (fn) => {
      if (!swapped) {
        swapped = true;
        await writeFile(target, png(48));
      }
      return h.ports.withLock(fn);
    },
  });
  const { review } = await service.submit(submitInput(), tok);
  const shot = h.snap(CH).reviews[review.reviewId].shots.find((s) => s.shotId === "SC-01.02");
  assert.equal(shot?.image?.sha256, await h.ports.hashFile(target));
  assert.equal(shot?.image?.sizeBytes, png(48).length);
});

test("review fix 4: a frame swapped for same-size bytes that are no image after the check before the lock is refused under the lock", async () => {
  const h = await harness();
  await h.writeEpisode(SC01.map((s) => cardOf(s)));
  const target = path.join(h.ws, SHOTS_DIR, "SC-01.02.png");
  let swapped = false;
  let probedInLock = 0;
  let inLock = false;
  const service = createScriptReviewsService({
    ...h.ports,
    probeImage: async (p) => {
      if (inLock) probedInLock += 1;
      return h.ports.probeImage(p);
    },
    withLock: async (fn) => {
      if (!swapped) {
        swapped = true;
        await writeFile(target, Buffer.alloc(png(32).length, 0x41));
      }
      return h.ports.withLock(async () => {
        inLock = true;
        try {
          return await fn();
        } finally {
          inLock = false;
        }
      });
    },
  });
  assert.equal(await codeOf(service.submit(submitInput(), tok)), "script_review_image_invalid");
  assert.equal(probedInLock, 1, "only the changed frame is probed again under the lock; the unchanged ones keep the earlier probe");
  assert.equal(Object.keys(h.snap(CH).reviews).length, 0);
});

test("review fix 4: a replay by requestId does no file work, before or under the lock", async () => {
  const h = await harness();
  await h.writeEpisode(SC01.map((s) => cardOf(s)));
  await h.service.submit(submitInput({ requestId: "req-1" }), tok);
  let hashed = 0;
  const service = createScriptReviewsService({ ...h.ports, hashFile: async (p) => (hashed++, h.ports.hashFile(p)) });
  const again = await service.submit(submitInput({ requestId: "req-1" }), tok);
  assert.equal(again.replayed, true);
  assert.equal(hashed, 0);
});

// --- 5. carry-over of empty shots ---------------------------------------------------------------------------------------------------

test("review fix 5: a shot with no text and no frame never carries «ок»; «Одобрить сцену» then needs the owner's own «ок» on it", async () => {
  const h = await harness();
  // SC-01.02 and SC-01.03: no lines, no action, no note, and no frame at submit (the file is not there).
  const empty = (id: string) => cardOf(id, { note: null, imagePath: `${SHOTS_DIR}/absent-${id}.png` });
  const cards = [cardOf("SC-01.01"), empty("SC-01.02"), empty("SC-01.03")];
  const v1 = await submitEpisode(h, cards);
  await h.service.saveDraft(CH, v1, { stamp: null, marks: SC01.map((shotId) => ({ shotId, verdict: "ok" as const })) });
  await h.service.send(CH, v1, { sceneIds: ["SC-01"], approve: true }, "owner");
  // v2 also has a brand-new empty shot: it must not inherit the «ок» of v1's empty shots either.
  const v2 = await submitEpisode(h, [...cards, empty("SC-01.04")], false);
  const view = await h.service.ownerGet(CH, v2);
  assert.deepEqual(Object.fromEntries(view.shots.map((s) => [s.shotId, s.carriedFromVersion])), { "SC-01.01": 1, "SC-01.02": null, "SC-01.03": null, "SC-01.04": null });
  assert.equal(await codeOf(h.service.send(CH, v2, { sceneIds: ["SC-01"], approve: true }, "owner")), "script_review_scene_not_all_ok");
});

test("review fix 5: an empty-text shot WITH a frame, and a frameless shot WITH text, still carry; a timing change does not block it", async () => {
  const h = await harness();
  const cards = [cardOf("SC-01.01", { note: null }), cardOf("SC-01.02", { imagePath: `${SHOTS_DIR}/absent-SC-01.02.png` }), cardOf("SC-01.03")];
  const v1 = await submitEpisode(h, cards);
  await h.service.saveDraft(CH, v1, { stamp: null, marks: SC01.map((shotId) => ({ shotId, verdict: "ok" as const })) });
  await h.service.send(CH, v1, { sceneIds: ["SC-01"], approve: true }, "owner");
  const retimed = [cards[0], cards[1], cardOf("SC-01.03", { start: "0:09", seconds: 4.2, approx: true })];
  const v2 = await submitEpisode(h, retimed, false);
  const view = await h.service.ownerGet(CH, v2);
  assert.deepEqual(Object.fromEntries(view.shots.map((s) => [s.shotId, s.carriedFromVersion])), { "SC-01.01": 1, "SC-01.02": 1, "SC-01.03": 1 });
});

// --- final fixes (plan §12): the gate again under the lock; the audit detail in the failure log -----------------------------------
// Expected behaviour from the follow-up review brief: the device gate and the channel check repeat as the first step under the lock,
// because the frame pass before it may take minutes; a refusal there writes no copy and stores no review. A failed send audit logs the
// whole detail (who, the copy's SHA-256, episode, version, the per-scene counts).

/** The copies written under the channel's `99 Data Exchange/From YTM/script-reviews/` (none when the folder is absent). */
async function copiesWritten(h: H): Promise<string[]> {
  return readdir(path.join(h.ws, "99 Data Exchange", "From YTM", "script-reviews")).catch(() => []);
}

/** A service whose frame hashing outside the lock runs `flip` once (the state changes during the frame pass). */
function flippingDuringFramePass(h: H, flip: () => void) {
  const seen = { outside: 0, flipped: false };
  let inLock = false;
  const service = createScriptReviewsService({
    ...h.ports,
    withLock: (fn) =>
      h.ports.withLock(async () => {
        inLock = true;
        try {
          return await fn();
        } finally {
          inLock = false;
        }
      }),
    hashFile: async (p) => {
      if (!inLock) {
        seen.outside += 1;
        if (!seen.flipped) {
          seen.flipped = true;
          flip();
        }
      }
      return h.ports.hashFile(p);
    },
  });
  return { service, seen };
}

test("final fix 1: the device becomes unavailable during the frame pass -> the submit is refused by the device gate, nothing written", async () => {
  const h = await harness();
  await h.writeEpisode(SC01.map((s) => cardOf(s)));
  const { service, seen } = flippingDuringFramePass(h, () => h.pause(true));
  assert.equal(await codeOf(service.submit(submitInput(), tok)), "operation_lock_held");
  assert.ok(seen.flipped && seen.outside >= 1, "the frame pass before the lock ran (the early gate passed)");
  assert.deepEqual(await copiesWritten(h), []);
  assert.equal(Object.keys(h.snap(CH).reviews).length, 0);
});

test("final fix 1: the channel stops being connected during the frame pass -> CHANNEL_NOT_ACTIVE, nothing written", async () => {
  let connected = true;
  const h = await harness();
  h.ports.isChannelConnected = async (channelId) => connected && channelId === CH;
  await h.writeEpisode(SC01.map((s) => cardOf(s)));
  const { service, seen } = flippingDuringFramePass(h, () => {
    connected = false;
  });
  assert.equal(await codeOf(service.submit(submitInput(), tok)), "CHANNEL_NOT_ACTIVE");
  assert.ok(seen.flipped && seen.outside >= 1, "the frame pass before the lock ran (the early check passed)");
  assert.deepEqual(await copiesWritten(h), []);
  assert.equal(Object.keys(h.snap(CH).reviews).length, 0);
});

test("final fix 1: with nothing changing meanwhile the submit still succeeds and writes its copy", async () => {
  const h = await harness();
  await h.writeEpisode(SC01.map((s) => cardOf(s)));
  const { service } = flippingDuringFramePass(h, () => undefined);
  const { review } = await service.submit(submitInput(), tok);
  assert.deepEqual(await copiesWritten(h), [review.reviewId]);
});

test("final fix 2: a failing send audit logs the audit detail (by, copy SHA-256, episode, version, scene counts); the send stands", async () => {
  const h = await harness();
  const id = await submitEpisode(h, [...SC01, ...SC02].map((s) => cardOf(s)));
  await h.service.saveDraft(CH, id, {
    stamp: null,
    marks: [
      { shotId: "SC-01.01", verdict: "ok" },
      { shotId: "SC-01.02", verdict: "return", comment: "darker" },
    ],
  });
  h.tick();
  h.ports.audit = async () => {
    throw new Error("audit table busy");
  };
  const out = await h.service.send(CH, id, { sceneIds: ["SC-01"] }, "owner-1");
  assert.equal(out.decision.scenes[0].status, "returned");
  const entry = h.logged.find((l) => l.event === "script_review.audit_failed");
  assert.ok(entry, "the failure is logged");
  const detail = entry.context?.detail as Record<string, unknown> | undefined;
  assert.ok(detail, "the log context carries the audit detail");
  const review = h.snap(CH).reviews[id];
  assert.equal(detail.by, "owner-1");
  assert.equal(detail.copySha256, review.copy.sha256);
  assert.equal(detail.episodeId, "EP-01");
  assert.equal(detail.version, 1);
  assert.equal(detail.decisionId, out.decision.id);
  assert.deepEqual(detail.scenes, [{ sceneId: "SC-01", status: "returned", ok: 1, returned: 1, unseen: 1 }]);
  assert.equal(entry.context?.message, "audit table busy");
});
