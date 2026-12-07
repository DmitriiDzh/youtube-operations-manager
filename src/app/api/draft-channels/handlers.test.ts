import assert from "node:assert/strict";
import test from "node:test";
import { DomainError } from "@/lib/shared-domain";
import { createDraftChannelRouteHandlers, type DraftChannelRouteDeps } from "./handlers";

// BL-287 stage 1: the owner's draft channel routes. Expected statuses by hand: 401 without a session (nothing called), 201 on create
// (made via `web_ui`), the domain codes mapped (validation 400, unknown draft 404).

const DRAFT = { draftId: "ytmdraft-AAAAAAAAAAAAAAAAAAAAAA", title: "Respawn", createdAt: "2026-12-03T10:00:00.000Z", createdVia: "web_ui", createdOn: null, researchTopicId: null, state: "active" as const, boundChannelId: null, createdBy: "owner" as const, workspaceFolder: null, language: null, createdOnDevice: null };

function handlers(session: boolean, overrides: Partial<ReturnType<DraftChannelRouteDeps["core"]>> = {}) {
  const calls: string[] = [];
  const deps: DraftChannelRouteDeps = {
    getSession: async () => (session ? { user: { id: "u1" } } : null),
    core: () => ({
      list: async () => (calls.push("list"), [DRAFT]),
      create: async (_input, origin) => (calls.push(`create:${origin.createdVia}`), DRAFT),
      rename: async () => (calls.push("rename"), DRAFT),
      ...overrides,
    }),
  };
  return { h: createDraftChannelRouteHandlers(deps), calls };
}

const post = (body: unknown) => new Request("http://localhost/api/draft-channels", { method: "POST", body: JSON.stringify(body) });
const params = { params: Promise.resolve({ draftId: DRAFT.draftId }) };

test("negatives: without a session every route answers 401 and calls nothing", async () => {
  const { h, calls } = handlers(false);
  assert.equal((await h.list()).status, 401);
  assert.equal((await h.create(post({ title: "x" }))).status, 401);
  assert.equal((await h.rename(post({ title: "x" }), params)).status, 401);
  assert.deepEqual(calls, []);
});

test("negatives: a validation failure is 400, an unknown draft 404, malformed JSON 400", async () => {
  const bad = handlers(true, { create: async () => Promise.reject(new DomainError({ code: "validation_failed", message: "bad" })) });
  assert.equal((await bad.h.create(post({ title: "" }))).status, 400);
  const missing = handlers(true, { rename: async () => Promise.reject(new DomainError({ code: "DRAFT_CHANNEL_NOT_FOUND", message: "gone" })) });
  const response = await missing.h.rename(post({ title: "x" }), params);
  assert.equal(response.status, 404);
  assert.equal(((await response.json()) as { error: string }).error, "DRAFT_CHANNEL_NOT_FOUND");
  const malformed = handlers(true);
  assert.equal((await malformed.h.create(new Request("http://localhost/api/draft-channels", { method: "POST", body: "{" }))).status, 400);
});

test("list answers the drafts; create answers 201 and records web_ui; rename answers the draft", async () => {
  const { h, calls } = handlers(true);
  assert.deepEqual(await (await h.list()).json(), { drafts: [DRAFT] });
  const created = await h.create(post({ title: "Respawn" }));
  assert.equal(created.status, 201);
  assert.deepEqual(await created.json(), { draft: DRAFT });
  assert.equal((await h.rename(post({ title: "Respawn" }), params)).status, 200);
  assert.deepEqual(calls, ["list", "create:web_ui", "rename"]);
});
