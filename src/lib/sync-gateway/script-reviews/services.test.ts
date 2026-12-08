import assert from "node:assert/strict";
import test from "node:test";
import { createAutomergeCore, type DiscardedDocumentBackupStore, type DocumentByteStore } from "../automerge-core";
import { isDomainError, type ScriptReviewDecision, type ScriptReviewRecord, type ScriptReviewsDocument } from "./contracts";
import { createScriptReviewsCore, emptyDocument } from "./services";

// BL-295 (ADR 0080, SCRIPT_SHOT_REVIEW_PLAN.md §3, AC-SR-21): the Producer submits on one computer, the owner sends scenes on either;
// after one sync cycle both computers hold the same reviews and every send -- two sends of the same scene made offline are both kept
// (the earlier decides, which the script-reviews module derives).

const CH = "UC_script_sync";

function computer() {
  const bytes = new Map<string, Uint8Array>();
  const store: DocumentByteStore = { loadDocumentBytes: async (k) => bytes.get(k) ?? null, saveDocumentBytes: async (k, b) => void bytes.set(k, b) };
  const backups = { backup: async () => ({ path: "/backup", capturedAt: "" }) } as DiscardedDocumentBackupStore;
  return createScriptReviewsCore({ core: createAutomergeCore<ScriptReviewsDocument>({ store, discardedBackupStore: backups, emptyDocument }), store });
}
type Computer = ReturnType<typeof computer>;

async function cycle(a: Computer, b: Computer) {
  const exportOrNull = (c: Computer) => c.exportBytes(CH).catch((error) => (isDomainError(error) && error.code === "not_found" ? null : Promise.reject(error)));
  const fromA = await exportOrNull(a);
  const fromB = await exportOrNull(b);
  if (fromB) await a.mergeIncoming(CH, fromB);
  if (fromA) await b.mergeIncoming(CH, fromA);
}

const review = (reviewId: string): ScriptReviewRecord => ({
  reviewId,
  channelId: CH,
  episodeId: "EP-01",
  version: 1,
  title: null,
  note: null,
  source: { kind: "shot_cards", path: "99 Data Exchange/To Producer/ep01.json", sizeBytes: 100, sha256: "a".repeat(64) },
  copy: { path: `99 Data Exchange/From YTM/script-reviews/${reviewId}/cards.json`, sizeBytes: 90, sha256: "b".repeat(64) },
  shots: [{ shotId: "SC-01.01", sceneId: "SC-01", image: null, contentHash: "c".repeat(64) }],
  submittedAt: "2026-12-08T10:00:00.000Z",
  submittedBy: "tok",
  device: "Mac",
  requestId: null,
});
const send = (id: string, at: string, device: string): ScriptReviewDecision => ({
  id,
  reviewId: "scr_1",
  kind: "sent",
  by: "owner",
  at,
  device,
  scenes: [{ sceneId: "SC-01", status: "returned", shots: [{ shotId: "SC-01.01", verdict: "return", comment: device, contentHash: "c".repeat(64), imageless: true, start: "0:02", text: "PIP: Wait." }] }],
});

test("AC-SR-21: a review submitted on the Mac reaches Windows; two offline sends of the same scene are both kept after the cycle", async () => {
  const mac = computer();
  const windows = computer();
  assert.deepEqual(await windows.read(CH), { reviews: {}, decisions: {} });
  await mac.addReview(CH, review("scr_1"));
  await cycle(mac, windows);
  assert.deepEqual((await windows.read(CH)).reviews.scr_1, review("scr_1"));
  await mac.addDecision(CH, send("s_mac", "2026-12-08T11:00:00.000Z", "Mac"));
  await windows.addDecision(CH, send("s_win", "2026-12-08T10:59:00.000Z", "Windows"));
  await cycle(mac, windows);
  for (const side of [mac, windows]) {
    const snapshot = await side.read(CH);
    assert.deepEqual(Object.keys(snapshot.decisions).sort(), ["s_mac", "s_win"]);
    assert.deepEqual(snapshot.decisions.s_win, send("s_win", "2026-12-08T10:59:00.000Z", "Windows"));
  }
});
