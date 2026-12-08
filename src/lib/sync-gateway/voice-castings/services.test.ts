import assert from "node:assert/strict";
import test from "node:test";
import { createAutomergeCore, type DiscardedDocumentBackupStore, type DocumentByteStore } from "../automerge-core";
import { isDomainError, type VoiceCastingDecision, type VoiceCastingRecord, type VoiceCastingsDocument } from "./contracts";
import { createVoiceCastingsCore, emptyDocument } from "./services";

// BL-296 (VOICE_CASTING_REVIEW_PLAN.md AC-VC-15): the Producer submits on one computer, the owner answers on the other; after one sync
// cycle both computers hold the same castings and decisions, and castings or decisions added on both at once are all kept.

const CH = "UC_voice_sync";

function computer() {
  const bytes = new Map<string, Uint8Array>();
  const store: DocumentByteStore = { loadDocumentBytes: async (k) => bytes.get(k) ?? null, saveDocumentBytes: async (k, b) => void bytes.set(k, b) };
  const backups = { backup: async () => ({ path: "/backup", capturedAt: "" }) } as DiscardedDocumentBackupStore;
  return createVoiceCastingsCore({ core: createAutomergeCore<VoiceCastingsDocument>({ store, discardedBackupStore: backups, emptyDocument }), store });
}
type Computer = ReturnType<typeof computer>;

async function cycle(a: Computer, b: Computer) {
  const exportOrNull = (c: Computer) => c.exportBytes(CH).catch((error) => (isDomainError(error) && error.code === "not_found" ? null : Promise.reject(error)));
  const fromA = await exportOrNull(a);
  const fromB = await exportOrNull(b);
  if (fromB) await a.mergeIncoming(CH, fromB);
  if (fromA) await b.mergeIncoming(CH, fromA);
}

const casting = (castingId: string): VoiceCastingRecord => ({
  castingId,
  channelId: CH,
  character: "PLAYER-A",
  testText: "Respawn in three… two…",
  note: null,
  variants: [
    { variantId: "v1", audioPath: `08 Voices/${castingId}/a.mp3`, label: "Nova", text: null, note: null, sizeBytes: 300_000, sha256: "a".repeat(64), durationSeconds: 14.2 },
    { variantId: "v2", audioPath: `08 Voices/${castingId}/b.wav`, label: null, text: null, note: "warmer", sizeBytes: 900_000, sha256: "b".repeat(64), durationSeconds: 15 },
  ],
  requestId: null,
  submittedAt: "2026-12-08T10:00:00.000Z",
  submittedBy: "tok",
  device: "Mac",
});
const decision = (id: string, castingId: string, kind: VoiceCastingDecision["kind"], variantId: string | null, comment: string | null): VoiceCastingDecision => ({
  id,
  castingId,
  kind,
  by: kind === "withdrawn" ? "producer" : "owner",
  variantId,
  comment,
  device: "Windows",
  at: "2026-12-08T11:00:00.000Z",
});

test("AC-VC-15: a casting submitted on the Mac is on Windows after one cycle; the owner's pick on Windows reaches the Mac", async () => {
  const mac = computer();
  const windows = computer();
  assert.deepEqual(await windows.read(CH), { castings: {}, decisions: {} });
  await mac.addCasting(CH, casting("c1"));
  await cycle(mac, windows);
  assert.deepEqual((await windows.read(CH)).castings.c1, casting("c1"));
  await windows.addDecision(CH, decision("d1", "c1", "picked", "v2", "теплее, но медленнее"));
  await cycle(mac, windows);
  assert.deepEqual((await mac.read(CH)).decisions.d1, decision("d1", "c1", "picked", "v2", "теплее, но медленнее"));
});

test("AC-VC-15: castings and decisions added on both computers at once are all kept after a cycle", async () => {
  const mac = computer();
  const windows = computer();
  await mac.addCasting(CH, casting("c1"));
  await windows.addCasting(CH, casting("c2"));
  await mac.addDecision(CH, decision("d1", "c1", "returned", null, "все слишком взрослые"));
  await windows.addDecision(CH, decision("d2", "c2", "picked", "v1", null));
  await cycle(mac, windows);
  for (const side of [mac, windows]) {
    const snapshot = await side.read(CH);
    assert.deepEqual(Object.keys(snapshot.castings).sort(), ["c1", "c2"]);
    assert.deepEqual(Object.keys(snapshot.decisions).sort(), ["d1", "d2"]);
  }
});
