import assert from "node:assert/strict";
import test from "node:test";
import { createAutomergeCore, type DiscardedDocumentBackupStore, type DocumentByteStore } from "../automerge-core";
import { isDomainError, type DraftChannelRecord, type DraftChannelsDocument, type DraftChannelsSnapshot } from "./contracts";
import { createDraftChannelsRegistryCore, emptyDocument } from "./services";

// BL-287 (DRAFT_CHANNEL_PLAN.md AC-DC-03, ADR 0079 §2): a draft created on one computer appears on the other after one sync cycle
// with the same id and title; drafts created on both before their first sync are both kept; the local projection always equals
// the whole document. Expected values by hand.

function computer() {
  const bytes = new Map<string, Uint8Array>();
  const projections: DraftChannelsSnapshot[] = [];
  const store: DocumentByteStore = { loadDocumentBytes: async (k) => bytes.get(k) ?? null, saveDocumentBytes: async (k, b) => void bytes.set(k, b) };
  const backups = { backup: async () => ({ path: "/backup", capturedAt: "" }) } as DiscardedDocumentBackupStore;
  const core = createDraftChannelsRegistryCore({
    core: createAutomergeCore<DraftChannelsDocument>({ store, discardedBackupStore: backups, emptyDocument }),
    store,
    afterChange: async (snapshot) => void projections.push(snapshot),
  });
  return { core, projections };
}
type Computer = ReturnType<typeof computer>;

async function cycle(a: Computer, b: Computer) {
  const exportOrNull = (c: Computer) => c.core.exportBytes().catch((error) => (isDomainError(error) && error.code === "not_found" ? null : Promise.reject(error)));
  const fromA = await exportOrNull(a);
  const fromB = await exportOrNull(b);
  if (fromB) await a.core.mergeIncoming(fromB);
  if (fromA) await b.core.mergeIncoming(fromA);
}

const draft = (id: string, title: string): DraftChannelRecord => ({
  id,
  title,
  createdAt: "2026-12-03T10:00:00.000Z",
  createdVia: "web_ui",
  createdOn: "mac",
  researchTopicId: null,
  titleUpdatedAt: null,
  deletedAt: null,
  boundChannelId: null,
  boundAt: null,
});

const A_ID = "ytmdraft-AAAAAAAAAAAAAAAAAAAAAA";
const B_ID = "ytmdraft-BBBBBBBBBBBBBBBBBBBBBB";

test("negative: adding an id that exists is refused; renaming an unknown draft is DRAFT_CHANNEL_NOT_FOUND", async () => {
  const a = computer();
  await a.core.addDraft(draft(A_ID, "Respawn"));
  await assert.rejects(a.core.addDraft(draft(A_ID, "again")), (e: unknown) => isDomainError(e) && e.code === "validation_failed");
  await assert.rejects(a.core.renameDraft(B_ID, "x", "2026-12-03T11:00:00.000Z"), (e: unknown) => isDomainError(e) && e.code === "DRAFT_CHANNEL_NOT_FOUND");
  assert.deepEqual(Object.keys((await a.core.read()).drafts), [A_ID]);
});

test("AC-DC-03: a draft created on A is on B after one cycle, with the same id and title", async () => {
  const a = computer();
  const b = computer();
  await a.core.addDraft(draft(A_ID, "Respawn"));
  await cycle(a, b);
  assert.deepEqual((await b.core.read()).drafts[A_ID], draft(A_ID, "Respawn"));
});

test("AC-DC-03: drafts created on both computers before their first sync are both kept, on both", async () => {
  const a = computer();
  const b = computer();
  await a.core.addDraft(draft(A_ID, "Respawn"));
  await b.core.addDraft(draft(B_ID, "Recipes"));
  await cycle(a, b);
  for (const c of [a, b]) assert.deepEqual(Object.keys((await c.core.read()).drafts).sort(), [A_ID, B_ID]);
});

test("a rename on one computer reaches the other; the other fields are untouched", async () => {
  const a = computer();
  const b = computer();
  await a.core.addDraft(draft(A_ID, "Respawn"));
  await cycle(a, b);
  await b.core.renameDraft(A_ID, "Respawn: the series", "2026-12-03T12:00:00.000Z");
  await cycle(a, b);
  assert.deepEqual((await a.core.read()).drafts[A_ID], { ...draft(A_ID, "Respawn"), title: "Respawn: the series", titleUpdatedAt: "2026-12-03T12:00:00.000Z" });
});

test("the projection is rebuilt from the whole document after a local change and after a merge", async () => {
  const a = computer();
  const b = computer();
  await a.core.addDraft(draft(A_ID, "Respawn"));
  assert.deepEqual(a.projections.at(-1), { drafts: { [A_ID]: draft(A_ID, "Respawn") } });
  await b.core.addDraft(draft(B_ID, "Recipes"));
  await cycle(a, b);
  assert.deepEqual(a.projections.at(-1), await a.core.read());
  assert.deepEqual(Object.keys(a.projections.at(-1)!.drafts).sort(), [A_ID, B_ID]);
});
