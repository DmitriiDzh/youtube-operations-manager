import assert from "node:assert/strict";
import test from "node:test";
import { isDomainError } from "@/lib/shared-domain";
import { createOpenDraftService, type OpenDraftChannel } from "./open-draft";

// BL-287 stage 3 (DRAFT_CHANNEL_PLAN.md §3.3, AC-DC-27/30): opening a draft in the Web UI. Expected by hand: only an active draft opens;
// an unknown, deleted, bound or malformed id is refused (`DRAFT_CHANNEL_NOT_FOUND`) and nothing is written; close writes null.

const ACTIVE: OpenDraftChannel = { draftId: "ytmdraft-AbCdEfGhIjKlMnOpQrSt_-", title: "Respawn" };

function service(active: OpenDraftChannel[]) {
  const writes: Array<[string, string | null]> = [];
  let open: string | null = null;
  const s = createOpenDraftService({
    getActiveDraft: async (id) => active.find((d) => d.draftId === id) ?? null,
    getOpenDraft: async () => active.find((d) => d.draftId === open) ?? null,
    setOpenDraft: async (userId, draftId) => {
      writes.push([userId, draftId]);
      open = draftId;
    },
  });
  return { s, writes };
}

test("AC-DC-30 negatives: unknown, deleted/bound (not active), malformed and non-string ids are refused and nothing is written", async () => {
  const { s, writes } = service([ACTIVE]);
  for (const id of ["ytmdraft-ZZZZZZZZZZZZZZZZZZZZZZ", "ytmdraft-x", "UCabcdefghijklmnopqrstuv", "", null, 42, " ytmdraft-AbCdEfGhIjKlMnOpQrSt_-"]) {
    await assert.rejects(s.open("u1", id), (e: unknown) => isDomainError(e) && e.code === "DRAFT_CHANNEL_NOT_FOUND", String(id));
  }
  assert.deepEqual(writes, []);
});

test("AC-DC-27: an active draft opens and is then current; close clears it", async () => {
  const { s, writes } = service([ACTIVE]);
  assert.equal(await s.current("u1"), null);
  assert.deepEqual(await s.open("u1", ACTIVE.draftId), ACTIVE);
  assert.deepEqual(await s.current("u1"), ACTIVE);
  await s.close("u1");
  assert.equal(await s.current("u1"), null);
  assert.deepEqual(writes, [["u1", ACTIVE.draftId], ["u1", null]]);
});
