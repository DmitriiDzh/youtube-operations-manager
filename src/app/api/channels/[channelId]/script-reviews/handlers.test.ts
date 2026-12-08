import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { ownerSurface } from "@/lib/script-reviews";
import { DomainError } from "@/lib/shared-domain";
import { CARDS, CH, OTHER, SHOTS_DIR, cardOf, harness, png } from "@/test-support/script-reviews-harness";
import { createScriptReviewRouteHandlers, type ScriptReviewRouteDeps } from "./handlers";

// BL-295 (SCRIPT_SHOT_REVIEW_PLAN.md §2/§6, AC-SR-15/16/17; AGENTS.md §F, DEVELOPMENT_PLAYBOOK §6.6). Expected outcomes from the plan:
// the owner routes need a Web session (401) and the ACTIVE channel (403 otherwise); a review id of another channel under the active one
// answers not_found (404) and reveals nothing, for the read, the marks, the send and the frame alike; a frame goes only to the owner's
// browser (403) and only when it is the submitted file (404 otherwise). The device mutation gate is the proxy's (src/proxy.test.ts).

const ctx = <T extends Record<string, string>>(params: T) => ({ params: Promise.resolve(params) });
const req = (method: string, body?: unknown, query = "") =>
  new Request(`http://127.0.0.1:3000/x${query}`, { method, headers: { "content-type": "application/json", host: "127.0.0.1:3000" }, body: body === undefined ? undefined : JSON.stringify(body) });

function activeIs(active: string): ScriptReviewRouteDeps["assertActiveChannel"] {
  return async ({ channelId }) => {
    if (channelId !== active) throw new DomainError({ code: "CHANNEL_NOT_ACTIVE", message: "not the active channel" });
  };
}

/** Handlers over a recording stub (the guards, before any module work). */
function stubbed(options: { session?: { user: { id: string } } | null; ownerBrowser?: boolean; refuse?: DomainError } = {}) {
  const calls: unknown[][] = [];
  const record =
    (name: string, answer: unknown) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args]);
      if (options.refuse) throw options.refuse;
      return answer as never;
    };
  const deps: ScriptReviewRouteDeps = {
    getSession: async () => (options.session === undefined ? { user: { id: "u1" } } : options.session),
    assertActiveChannel: activeIs("UC_active"),
    service: () => ({
      ownerList: record("list", { reviews: [], waiting: 1 }),
      ownerWaiting: record("waiting", { waiting: 1 }),
      ownerGet: record("get", { review: {} }),
      saveDraft: record("draft", { draftStamp: "s", marks: [] }),
      send: record("send", { review: {}, decision: {} }),
      shotImage: record("image", null),
    }),
    isOwnerBrowser: () => options.ownerBrowser ?? true,
  };
  return { handlers: createScriptReviewRouteHandlers(deps), calls };
}

test("BL-295: no session -> 401 on every route, another channel -> 403, a frame outside the owner's browser -> 403; none reaches the module", async () => {
  const review = { channelId: "UC_active", reviewId: "scr_1" };
  const anonymous = stubbed({ session: null });
  assert.equal((await anonymous.handlers.list(req("GET"), ctx({ channelId: "UC_active" }))).status, 401);
  assert.equal((await anonymous.handlers.get(req("GET"), ctx(review))).status, 401);
  assert.equal((await anonymous.handlers.saveDraft(req("PUT", { stamp: null, marks: [] }), ctx(review))).status, 401);
  assert.equal((await anonymous.handlers.send(req("POST", { all: true }), ctx(review))).status, 401);
  assert.equal((await anonymous.handlers.image(req("GET"), ctx({ ...review, shotId: "SC-01.01" }))).status, 401);
  const other = stubbed();
  const foreign = { channelId: "UC_other", reviewId: "scr_1" };
  assert.equal((await other.handlers.list(req("GET"), ctx({ channelId: "UC_other" }))).status, 403);
  assert.equal((await other.handlers.list(req("GET", undefined, "?view=count"), ctx({ channelId: "UC_other" }))).status, 403);
  assert.equal((await other.handlers.get(req("GET"), ctx(foreign))).status, 403);
  assert.equal((await other.handlers.saveDraft(req("PUT", { stamp: null, marks: [{ shotId: "SC-01.01", verdict: "ok" }] }), ctx(foreign))).status, 403);
  assert.equal((await other.handlers.send(req("POST", { all: true }), ctx(foreign))).status, 403);
  assert.equal((await other.handlers.image(req("GET"), ctx({ ...foreign, shotId: "SC-01.01" }))).status, 403);
  const notBrowser = stubbed({ ownerBrowser: false });
  assert.equal((await notBrowser.handlers.image(req("GET"), ctx({ ...review, shotId: "SC-01.01" }))).status, 403);
  assert.deepEqual([...anonymous.calls, ...other.calls, ...notBrowser.calls], []);
});

test("BL-295: ?view=count answers only the waiting count (no file work); marks and sends reach the module with the body and the session's user", async () => {
  const ok = stubbed();
  assert.deepEqual(await (await ok.handlers.list(req("GET", undefined, "?view=count"), ctx({ channelId: "UC_active" }))).json(), { waiting: 1 });
  assert.deepEqual(ok.calls, [["waiting", "UC_active"]]);
  ok.calls.length = 0;
  const marks = { stamp: null, marks: [{ shotId: "SC-01.01", verdict: "return", comment: "дольше держать кадр" }] };
  assert.equal((await ok.handlers.saveDraft(req("PUT", marks), ctx({ channelId: "UC_active", reviewId: "scr_1" }))).status, 200);
  assert.equal((await ok.handlers.send(req("POST", { sceneIds: ["SC-01"], approve: true }), ctx({ channelId: "UC_active", reviewId: "scr_1" }))).status, 200);
  assert.deepEqual(ok.calls, [
    ["draft", "UC_active", "scr_1", marks],
    ["send", "UC_active", "scr_1", { sceneIds: ["SC-01"], approve: true }, "u1"],
  ]);
  const stale = stubbed({ refuse: new DomainError({ code: "script_review_draft_changed", message: "changed", details: { stamp: "x" } }) });
  const res = await stale.handlers.saveDraft(req("PUT", marks), ctx({ channelId: "UC_active", reviewId: "scr_1" }));
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: "script_review_draft_changed", message: "changed", details: { stamp: "x" } });
});

/** The real owner surface over the test harness: two channels with a review each; `active` is the session's active channel. */
async function real(active: string) {
  const h = await harness();
  const shots = ["SC-01.01", "SC-01.02"];
  await h.writeEpisode(shots.map((id) => cardOf(id, { note: `секрет ${id}` })));
  const own = await h.service.submit({ channelId: CH, episodeId: "EP-01", source: { kind: "shot_cards", path: CARDS } }, { tokenId: "p" });
  await mkdir(path.join(h.other, "99 Data Exchange", "To Producer"), { recursive: true });
  for (const id of shots) await writeFile(path.join(h.other, SHOTS_DIR, `${id}.png`), png(32));
  await writeFile(path.join(h.other, CARDS), JSON.stringify(shots.map((id) => cardOf(id, { note: `чужой текст ${id}` }))));
  const foreign = await h.service.submit({ channelId: OTHER, episodeId: "EP-09", source: { kind: "shot_cards", path: CARDS } }, { tokenId: "p" });
  const deps: ScriptReviewRouteDeps = { getSession: async () => ({ user: { id: "owner" } }), assertActiveChannel: activeIs(active), service: () => ownerSurface(h.service), isOwnerBrowser: () => true };
  return { h, handlers: createScriptReviewRouteHandlers(deps), ownId: own.review.reviewId, foreignId: foreign.review.reviewId };
}

test("AC-SR-15: a review id of channel B under active channel A is not_found for the read, the marks, the send and the frame -- nothing revealed, nothing written", async () => {
  const { h, handlers, foreignId } = await real(CH);
  const params = { channelId: CH, reviewId: foreignId };
  const answers = [
    await handlers.get(req("GET"), ctx(params)),
    await handlers.saveDraft(req("PUT", { stamp: null, marks: [{ shotId: "SC-01.01", verdict: "return", comment: "x" }] }), ctx(params)),
    await handlers.send(req("POST", { sceneIds: ["SC-01"] }), ctx(params)),
    await handlers.image(req("GET"), ctx({ ...params, shotId: "SC-01.01" })),
  ];
  for (const res of answers) {
    assert.equal(res.status, 404);
    const text = await res.text();
    assert.equal(text.includes("чужой текст"), false);
    assert.equal(text.includes("EP-09"), false);
  }
  assert.equal(h.draftRows.size, 0);
  assert.deepEqual(h.snap(OTHER).decisions, {});
  // The channel's own list never carries the other channel's review.
  const list = (await (await handlers.list(req("GET"), ctx({ channelId: CH }))).json()) as { reviews: Array<{ reviewId: string }>; waiting: number };
  assert.deepEqual([list.reviews.map((r) => r.reviewId).includes(foreignId), list.waiting], [false, 1]);
});

test("AC-SR-15: the owner's own review answers on the active channel; the same review under the other channel (now active) is not found", async () => {
  const { handlers, ownId } = await real(OTHER);
  assert.equal((await handlers.get(req("GET"), ctx({ channelId: OTHER, reviewId: ownId }))).status, 404);
  assert.equal((await handlers.get(req("GET"), ctx({ channelId: CH, reviewId: ownId }))).status, 403);
});

test("AC-SR-17 / AC-SR-11: the frame is served when it is the submitted file; a changed frame or an unknown shot is not served (404), never another file", async () => {
  const { h, handlers, ownId } = await real(CH);
  const frame = (shotId: string) => handlers.image(req("GET"), ctx({ channelId: CH, reviewId: ownId, shotId }));
  const served = await frame("SC-01.01");
  assert.equal(served.status, 200);
  assert.equal(served.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), png(32));
  await writeFile(path.join(h.ws, SHOTS_DIR, "SC-01.02.png"), png(32, 0x10));
  assert.equal((await frame("SC-01.02")).status, 404);
  assert.equal((await frame("SC-09.99")).status, 404);
  // The screen's read of the same review: the changed frame is reported as such, so «ок» is offered only where the frame matches.
  const view = (await (await handlers.get(req("GET"), ctx({ channelId: CH, reviewId: ownId }))).json()) as { shots: Array<{ shotId: string; frame: string }> };
  assert.deepEqual(view.shots.map((s) => [s.shotId, s.frame]), [["SC-01.01", "ok"], ["SC-01.02", "changed"]]);
});

test("AC-SR-25 / AC-SR-20 through the routes: a mark saves with the stamp, a stale stamp is 409, a sent scene's stamp is null and a second send is 409", async () => {
  const { handlers, ownId } = await real(CH);
  const params = { channelId: CH, reviewId: ownId };
  const first = (await (await handlers.saveDraft(req("PUT", { stamp: null, marks: [{ shotId: "SC-01.01", verdict: "ok" }] }), ctx(params))).json()) as { draftStamp: string };
  assert.ok(first.draftStamp);
  assert.equal((await handlers.saveDraft(req("PUT", { stamp: null, marks: [{ shotId: "SC-01.02", verdict: "ok" }] }), ctx(params))).status, 409);
  assert.equal((await handlers.send(req("POST", { sceneIds: ["SC-01"] }), ctx(params))).status, 200);
  const after = (await (await handlers.get(req("GET"), ctx(params))).json()) as { draftStamp: string | null; shots: Array<{ sent: { verdict: string } | null }> };
  assert.equal(after.draftStamp, null);
  assert.deepEqual(after.shots.map((s) => s.sent?.verdict), ["ok", "unseen"]);
  const again = await handlers.send(req("POST", { sceneIds: ["SC-01"] }), ctx(params));
  assert.equal(again.status, 409);
  assert.equal(((await again.json()) as { error: string }).error, "script_review_scene_already_sent");
});
