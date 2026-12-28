import assert from "node:assert/strict";
import test from "node:test";
import { gamedesignVoiceOwnerView } from "@/composition/gamedesign-voice";
import { listPriceUsd } from "@/lib/elevenlabs-speech";
import { gamedesignVoiceOwnerSurface, gamedesignVoiceRoleSurface } from "@/lib/gamedesign-voice";
import { harness } from "@/test-support/gamedesign-voice-harness";
import { createGamedesignVoiceRouteHandlers } from "./handlers";

// BL-302 (GD_VOICE_PLAN.md §5.2, §8, §14 AC-12 route half, AC-15): the owner's voice-batch routes over the REAL module (in-memory
// stores, fake ElevenLabs; `src/test-support/gamedesign-voice-harness.ts`). Expected values are worked out by hand from the plan:
// three 10-character lines x 1 take = 30 credits; Eleven v4 lists 0.08 USD per 1,000 characters → 0.0024 USD (owner only).

type Answer = { batch: { batchId: string; status: string; contentHash: string; estimateUsd?: number; decision: { status: string } | null } };
const lines3 = (text = "x".repeat(10)) => ["L1", "L2", "L3"].map((lineId, i) => ({ lineId, voiceId: i === 2 ? "vc_gvb" : "vc_gva", text }));
const GD_TOKEN = "Bearer ytom_gd_0123456789abcdef0123456789abcdef";

async function routes(options: { session?: boolean } = {}) {
  const h = await harness();
  const serviceCalls: string[] = [];
  const view = gamedesignVoiceOwnerView(gamedesignVoiceOwnerSurface(h.gd), listPriceUsd);
  const counted = new Proxy(view, { get: (target, key: keyof typeof view) => (serviceCalls.push(String(key)), target[key]) });
  const handlers = createGamedesignVoiceRouteHandlers({
    getSession: async () => (options.session === false ? null : { user: { id: "owner-1" } }),
    service: async () => counted,
    files: async () => h.voiceFiles,
    isOwnerBrowser: () => true,
  });
  return { h, handlers, serviceCalls };
}

const ctx = <T>(params: T) => ({ params: Promise.resolve(params) });
const get = (headers: Record<string, string> = {}) => new Request("http://localhost/api/gamedesign-voice/batches", { headers });
const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("http://localhost/api/gamedesign-voice/batches/x/approve", { method: "POST", headers: { "content-type": "application/json", host: "localhost:3000", origin: "http://localhost:3000", ...headers }, body: JSON.stringify(body) });

test("AC-15: no owner session → 401; the GameDesign token → refused (403) even beside a session; none reaches the module", async () => {
  const anonymous = await routes({ session: false });
  const owner = await routes();
  try {
    const pending = (await anonymous.h.gd.submitSpeech({ lines: lines3() })) as Answer;
    const id = { batchId: pending.batch.batchId };
    const hash = { contentHash: pending.batch.contentHash };
    assert.equal((await anonymous.handlers.overview(get(), ctx({}))).status, 401);
    assert.equal((await anonymous.handlers.batch(get(), ctx(id))).status, 401);
    assert.equal((await anonymous.handlers.approve(post(hash), ctx(id))).status, 401);
    assert.equal((await anonymous.handlers.reject(post({}), ctx(id))).status, 401);
    assert.equal((await anonymous.handlers.stop(post({}), ctx(id))).status, 401);
    assert.equal((await anonymous.handlers.preview(get(), ctx({ voiceId: "vc_gva", previewId: "p1" }))).status, 401);
    // The role's own token, without a session (the agent's request) and even with one: refused before the module.
    const refused = await anonymous.handlers.approve(post(hash, { authorization: GD_TOKEN }), ctx(id));
    assert.equal(refused.status, 403);
    assert.equal(((await refused.json()) as { error: string }).error, "agent_token_refused");
    assert.equal((await owner.handlers.approve(post(hash, { authorization: GD_TOKEN }), ctx(id))).status, 403);
    assert.equal((await owner.handlers.overview(get({ authorization: GD_TOKEN }), ctx({}))).status, 403);
    assert.deepEqual([anonymous.serviceCalls, owner.serviceCalls], [[], []]);
    assert.equal(((await anonymous.h.gd.getBatch(id)) as Answer).batch.status, "pending_approval");
    assert.equal(anonymous.h.audits.length, 0);
    // No tool of the role decides, stops or runs a batch (its surface is the MCP tools' only door).
    for (const name of ["approve", "reject", "stop", "tick", "ownerGetBatch"]) assert.ok(!(name in gamedesignVoiceRoleSurface(anonymous.h.gd)), name);
  } finally {
    await anonymous.h.cleanup();
    await owner.h.cleanup();
  }
});

test("AC-12 (routes): a second «Одобрить» changes nothing (one decision, one audit entry); «Отклонить» after approval → 409", async () => {
  const { h, handlers } = await routes();
  try {
    const a = (await h.gd.submitSpeech({ lines: lines3() })) as Answer;
    const id = { batchId: a.batch.batchId };
    const first = await handlers.approve(post({ contentHash: a.batch.contentHash }), ctx(id));
    assert.equal(first.status, 200);
    const firstBody = (await first.json()) as Answer;
    assert.deepEqual([firstBody.batch.status, firstBody.batch.decision?.status, firstBody.batch.estimateUsd], ["approved", "approved", 0.0024]);
    const second = await handlers.approve(post({ contentHash: a.batch.contentHash }), ctx(id));
    assert.equal(second.status, 200);
    assert.equal(((await second.json()) as Answer).batch.status, "approved");
    assert.equal(h.audits.length, 1);
    assert.deepEqual([h.audits[0].action, h.audits[0].by, h.audits[0].credits, h.audits[0].contentHash], ["approved", "owner-1", 30, a.batch.contentHash]);
    const rejected = await handlers.reject(post({ comment: "too late" }), ctx(id));
    assert.equal(rejected.status, 409);
    assert.equal(((await rejected.json()) as { error: string }).error, "gamedesign_batch_invalid_state");
    assert.equal(((await h.gd.getBatch(id)) as Answer).batch.status, "approved");
    assert.equal(h.audits.length, 1);
  } finally {
    await h.cleanup();
  }
});

test("AC-12 (routes): another hash → 409 gamedesign_batch_changed (nothing decided); 72 h + 1 s later → 410 gamedesign_batch_expired", async () => {
  const { h, handlers } = await routes();
  try {
    const a = (await h.gd.submitSpeech({ lines: lines3() })) as Answer;
    const b = (await h.gd.submitSpeech({ lines: lines3("y".repeat(10)) })) as Answer;
    const changed = await handlers.approve(post({ contentHash: b.batch.contentHash }), ctx({ batchId: a.batch.batchId }));
    assert.equal(changed.status, 409);
    assert.equal(((await changed.json()) as { error: string }).error, "gamedesign_batch_changed");
    assert.equal(((await h.gd.getBatch({ batchId: a.batch.batchId })) as Answer).batch.status, "pending_approval");
    // A malformed body is refused by the module's schema (never an approval of whatever is stored).
    assert.equal((await handlers.approve(post({}), ctx({ batchId: a.batch.batchId }))).status, 400);
    h.clock.at = new Date(h.clock.at.getTime() + 72 * 3_600_000 + 1_000);
    const expired = await handlers.approve(post({ contentHash: a.batch.contentHash }), ctx({ batchId: a.batch.batchId }));
    assert.equal(expired.status, 410);
    assert.equal(((await expired.json()) as { error: string }).error, "gamedesign_batch_expired");
    const rejectExpired = await handlers.reject(post({}), ctx({ batchId: b.batch.batchId }));
    assert.equal(rejectExpired.status, 410);
    assert.equal(h.audits.length, 0);
    assert.equal((await handlers.approve(post({ contentHash: a.batch.contentHash }), ctx({ batchId: "gdb_ffffffffffffffff" }))).status, 404);
  } finally {
    await h.cleanup();
  }
});

test("plan §8: the overview lists every pending batch first with its list-price USD (owner only), the role's voices and the ElevenLabs state; stop cancels the unsent", async () => {
  const { h, handlers } = await routes();
  try {
    const design = (await h.gd.submitDesign({ voices: [{ name: "Sentry", description: "a stern young sentry", previewText: "s".repeat(120) }, { name: "Kid", description: "a cheeky small kid", previewText: "k".repeat(150) }] })) as Answer;
    const speech = (await h.gd.submitSpeech({ lines: lines3(), takes: 2 })) as Answer;
    await handlers.approve(post({ contentHash: speech.batch.contentHash }), ctx({ batchId: speech.batch.batchId }));
    const overview = (await (await handlers.overview(get(), ctx({}))).json()) as { status: { elevenlabsEnabled: boolean }; voices: Array<{ name: string }>; batches: Array<{ batchId: string; status: string; estimateUsd: number }> };
    assert.equal(overview.status.elevenlabsEnabled, true);
    assert.deepEqual(overview.voices.map((v) => v.name).sort(), ["Child", "Guard", "Witch"]);
    assert.equal(overview.batches[0].batchId, design.batch.batchId);
    // Design: 120 + 150 = 270 credits priced like the dearest speech model (0.08 / 1,000) → 0.0216; speech: 60 credits → 0.0048.
    assert.deepEqual(overview.batches.map((b) => [b.status, b.estimateUsd]), [["pending_approval", 0.0216], ["approved", 0.0048]]);
    // The role's own answers never carry USD (AC-17).
    assert.ok(!JSON.stringify(await h.gd.listBatches({})).includes("estimateUsd"));
    const one = (await (await handlers.batch(get(), ctx({ batchId: design.batch.batchId }))).json()) as { voices: Array<{ name: string; characters: number }> };
    assert.deepEqual(one.voices.map((v) => [v.name, v.characters]), [["Sentry", 120], ["Kid", 150]]);
    const stopped = await handlers.stop(post({}), ctx({ batchId: speech.batch.batchId }));
    assert.equal(stopped.status, 200);
    assert.equal(((await stopped.json()) as Answer).batch.status, "stopped");
    assert.equal((await handlers.stop(post({}), ctx({ batchId: design.batch.batchId }))).status, 409);
  } finally {
    await h.cleanup();
  }
});

test("plan §8: a designed voice's preview plays from the owner's route -- whole file, a byte range (206), never a channel voice (404) nor a foreign page (403)", async () => {
  const { h, handlers } = await routes();
  try {
    const d = (await h.gd.submitDesign({ voices: [{ name: "Sentry", description: "a stern young sentry", previewText: "s".repeat(120) }] })) as Answer;
    await h.gd.approve(d.batch.batchId, { contentHash: d.batch.contentHash }, "owner");
    await h.gd.tick();
    const { voices } = (await h.gd.listVoices({})) as { voices: Array<{ voiceId: string; name: string; previews: Array<{ previewId: string }> }> };
    const sentry = voices.find((v) => v.name === "Sentry")!;
    const params = { voiceId: sentry.voiceId, previewId: sentry.previews[0].previewId };
    // The fake ElevenLabs answers the first preview with the two bytes "P1".
    const whole = await handlers.preview(get(), ctx(params));
    assert.equal(whole.status, 200);
    assert.equal(Buffer.from(await whole.arrayBuffer()).toString(), "P1");
    const ranged = await handlers.preview(get({ range: "bytes=0-0" }), ctx(params));
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers.get("content-range"), "bytes 0-0/2");
    assert.equal(Buffer.from(await ranged.arrayBuffer()).toString(), "P");
    assert.equal((await handlers.preview(get({ range: "bytes=5-" }), ctx(params))).status, 416);
    assert.equal((await handlers.preview(get(), ctx({ voiceId: "vc_1", previewId: "p1" }))).status, 404);
    const foreign = createGamedesignVoiceRouteHandlers({ getSession: async () => ({ user: { id: "owner-1" } }), service: async () => assert.fail("no service"), files: async () => h.voiceFiles, isOwnerBrowser: () => false });
    assert.equal((await foreign.preview(get(), ctx(params))).status, 403);
  } finally {
    await h.cleanup();
  }
});

test("owner POST decisions: cross-origin and non-JSON requests are refused (403/415) and the batch stays pending; same-origin JSON works", async () => {
  const { handlers, h } = await routes();
  try {
    const a = (await h.gd.submitSpeech({ lines: lines3() })) as Answer;
    const id = { batchId: a.batch.batchId };
    const hash = { contentHash: a.batch.contentHash };
    const cross = await handlers.approve(post(hash, { origin: "http://localhost:8080" }), ctx(id));
    assert.equal(cross.status, 403);
    assert.equal(((await cross.json()) as { error: string }).error, "cross_origin_refused");
    assert.equal((await handlers.approve(post(hash, { origin: "", "sec-fetch-site": "cross-site" }), ctx(id))).status, 403);
    assert.equal((await handlers.reject(post({}, { origin: "http://evil.example" }), ctx(id))).status, 403);
    assert.equal((await handlers.stop(post({}, { origin: "http://localhost:8080" }), ctx(id))).status, 403);
    const plain = await handlers.approve(post(hash, { "content-type": "text/plain" }), ctx(id));
    assert.equal(plain.status, 415);
    assert.equal(((await h.gd.getBatch(id)) as Answer).batch.status, "pending_approval");
    assert.equal((await handlers.approve(post(hash), ctx(id))).status, 200);
    assert.equal(((await h.gd.getBatch(id)) as Answer).batch.status, "approved");
  } finally {
    await h.cleanup();
  }
});
