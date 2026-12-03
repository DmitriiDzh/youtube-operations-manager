import assert from "node:assert/strict";
import test from "node:test";
import { createOpenDraftService, type OpenDraftChannel } from "@/lib/draft-channels";
import { createOpenDraftRouteHandlers } from "./handlers";

// BL-287 stage 3 (AC-DC-27/30): the open-draft routes. Expected by hand: 401 without a session (nothing written), 404
// DRAFT_CHANNEL_NOT_FOUND for an id that is not an active draft, 400 for malformed JSON; open answers the draft, close answers null.

const ACTIVE: OpenDraftChannel = { draftId: "ytmdraft-AbCdEfGhIjKlMnOpQrSt_-", title: "Respawn" };

function handlers(session: boolean) {
  const writes: Array<[string, string | null]> = [];
  let open: string | null = null;
  const core = createOpenDraftService({
    getActiveDraft: async (id) => (id === ACTIVE.draftId ? ACTIVE : null),
    getOpenDraft: async () => (open === ACTIVE.draftId ? ACTIVE : null),
    setOpenDraft: async (userId, draftId) => {
      writes.push([userId, draftId]);
      open = draftId;
    },
  });
  return { h: createOpenDraftRouteHandlers({ getSession: async () => (session ? { user: { id: "u1" } } : null), core: () => core }), writes };
}

const post = (body: unknown) => new Request("http://localhost/api/draft-channels/open", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });

test("negatives: without a session every route answers 401 and nothing is written", async () => {
  const { h, writes } = handlers(false);
  assert.equal((await h.current()).status, 401);
  assert.equal((await h.open(post({ draftId: ACTIVE.draftId }))).status, 401);
  assert.equal((await h.close()).status, 401);
  assert.deepEqual(writes, []);
});

test("AC-DC-30 negatives: an unknown or malformed draft id is 404 DRAFT_CHANNEL_NOT_FOUND; malformed JSON is 400; nothing is written", async () => {
  const { h, writes } = handlers(true);
  for (const draftId of ["ytmdraft-ZZZZZZZZZZZZZZZZZZZZZZ", "UCabcdefghijklmnopqrstuv", undefined]) {
    const response = await h.open(post({ draftId }));
    assert.equal(response.status, 404, String(draftId));
    assert.equal(((await response.json()) as { error: string }).error, "DRAFT_CHANNEL_NOT_FOUND");
  }
  assert.equal((await h.open(post("{"))).status, 400);
  assert.deepEqual(writes, []);
});

test("AC-DC-27: open answers the draft and makes it current; close answers null", async () => {
  const { h, writes } = handlers(true);
  assert.deepEqual(await (await h.current()).json(), { openDraft: null });
  assert.deepEqual(await (await h.open(post({ draftId: ACTIVE.draftId }))).json(), { openDraft: ACTIVE });
  assert.deepEqual(await (await h.current()).json(), { openDraft: ACTIVE });
  assert.deepEqual(await (await h.close()).json(), { openDraft: null });
  assert.deepEqual(writes, [["u1", ACTIVE.draftId], ["u1", null]]);
});
