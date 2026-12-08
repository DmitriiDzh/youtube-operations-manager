import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { DomainError } from "@/lib/shared-domain";
import { createVoiceCastingRouteHandlers, type VoiceCastingRouteDeps } from "./handlers";

// BL-296 (VOICE_CASTING_REVIEW_PLAN.md AC-VC-05/14; AGENTS.md §F): the owner's voice-casting routes need a Web session (401) and the
// ACTIVE channel (403); a variant's audio goes only to the owner's browser (403 otherwise), with HTTP Range so the player can seek,
// and 404 when the file is not on this computer; an answer reaches the module with the session's user; the module's refusals keep
// their codes and statuses.

const ctx = <T extends Record<string, string>>(params: T) => ({ params: Promise.resolve(params) });
const post = (body: unknown) => new Request("http://127.0.0.1:3000/x", { method: "POST", headers: { "content-type": "application/json", host: "127.0.0.1:3000" }, body: JSON.stringify(body) });
const get = (headers: Record<string, string> = {}, url = "http://127.0.0.1:3000/x") => new Request(url, { headers: { host: "127.0.0.1:3000", ...headers } });
const AUDIO = { channelId: "UC_active", castingId: "vc_1", variantId: "v2" };

function make(options: { session?: { user: { id: string } } | null; refuse?: DomainError; file?: { path: string; bytes: number; type: string } | null; ownerBrowser?: boolean } = {}) {
  const calls: unknown[][] = [];
  const deps: VoiceCastingRouteDeps = {
    getSession: async () => (options.session === undefined ? { user: { id: "u1" } } : options.session),
    assertActiveChannel: async ({ channelId }) => {
      if (channelId !== "UC_active") throw new DomainError({ code: "CHANNEL_NOT_ACTIVE", message: "not the active channel" });
    },
    service: () => ({
      ownerList: async (...args) => (calls.push(["list", ...args]), { castings: [], waiting: 3 }),
      ownerWaiting: async (...args) => (calls.push(["waiting", ...args]), { waiting: 3 }),
      decide: async (...args) => {
        calls.push(["decide", ...args]);
        if (options.refuse) throw options.refuse;
        return { casting: {} as never };
      },
      audioFile: async (...args) => {
        calls.push(["audio", ...args]);
        if (options.refuse) throw options.refuse;
        return options.file ?? null;
      },
    }),
    isOwnerBrowser: () => options.ownerBrowser ?? true,
  };
  return { handlers: createVoiceCastingRouteHandlers(deps), calls };
}

test("AC-VC-05: no session -> 401, another channel -> 403, not the owner's browser -> 403; none reaches the module", async () => {
  const anonymous = make({ session: null });
  assert.equal((await anonymous.handlers.list(get(), ctx({ channelId: "UC_active" }))).status, 401);
  assert.equal((await anonymous.handlers.decide(post({ action: "pick", variantId: "v1" }), ctx({ channelId: "UC_active", castingId: "vc_1" }))).status, 401);
  assert.equal((await anonymous.handlers.audio(get(), ctx(AUDIO))).status, 401);
  const other = make();
  assert.equal((await other.handlers.list(get(), ctx({ channelId: "UC_other" }))).status, 403);
  assert.equal((await other.handlers.decide(post({ action: "pick", variantId: "v1" }), ctx({ channelId: "UC_other", castingId: "vc_1" }))).status, 403);
  assert.equal((await other.handlers.audio(get(), ctx({ ...AUDIO, channelId: "UC_other" }))).status, 403);
  const foreign = make({ ownerBrowser: false });
  assert.equal((await foreign.handlers.audio(get(), ctx(AUDIO))).status, 403);
  assert.deepEqual([...anonymous.calls, ...other.calls, ...foreign.calls], []);
});

test("AC-VC-14: the list and its count view; an answer reaches the module with the session's user; refusals keep their status", async () => {
  const ok = make();
  assert.deepEqual(await (await ok.handlers.list(get(), ctx({ channelId: "UC_active" }))).json(), { castings: [], waiting: 3 });
  assert.deepEqual(await (await ok.handlers.list(get({}, "http://127.0.0.1:3000/x?view=count"), ctx({ channelId: "UC_active" }))).json(), { waiting: 3 });
  assert.deepEqual(ok.calls.map((c) => c[0]), ["list", "waiting"]);
  ok.calls.length = 0;
  const body = { action: "pick", variantId: "v2", comment: "теплее" };
  assert.equal((await ok.handlers.decide(post(body), ctx({ channelId: "UC_active", castingId: "vc_1" }))).status, 200);
  assert.deepEqual(ok.calls, [["decide", "UC_active", "vc_1", body, "u1"]]);
  const decided = make({ refuse: new DomainError({ code: "voice_casting_not_pending", message: "picked", details: { status: "picked" } }) });
  const res = await decided.handlers.decide(post({ action: "return", comment: "x" }), ctx({ channelId: "UC_active", castingId: "vc_1" }));
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: "voice_casting_not_pending", message: "picked", details: { status: "picked" } });
  for (const [code, status] of [["voice_casting_file_changed", 409], ["voice_casting_file_missing", 409], ["voice_casting_variant_not_found", 404], ["validation_failed", 400]] as const) {
    const refused = make({ refuse: new DomainError({ code, message: code }) });
    assert.equal((await refused.handlers.decide(post({}), ctx({ channelId: "UC_active", castingId: "vc_1" }))).status, status, code);
  }
  const gone = make({ refuse: new DomainError({ code: "voice_casting_not_found", message: "no" }) });
  assert.equal((await gone.handlers.audio(get(), ctx(AUDIO))).status, 404);
});

test("AC-VC-14: a variant's audio is served from this computer's copy with its type and HTTP Range; missing here is 404", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "voice-casting-route-"));
  try {
    const file = path.join(dir, "b.wav");
    await writeFile(file, "0123456789");
    const served = make({ file: { path: file, bytes: 10, type: "audio/wav" } });
    const full = await served.handlers.audio(get(), ctx(AUDIO));
    assert.deepEqual([full.status, full.headers.get("content-type"), full.headers.get("accept-ranges"), await full.text()], [200, "audio/wav", "bytes", "0123456789"]);
    assert.deepEqual(served.calls.at(-1), ["audio", "UC_active", "vc_1", "v2"]);
    const part = await served.handlers.audio(get({ range: "bytes=4-6" }), ctx(AUDIO));
    assert.deepEqual([part.status, part.headers.get("content-range"), await part.text()], [206, "bytes 4-6/10", "456"]);
    const absent = make({ file: null });
    assert.equal((await absent.handlers.audio(get(), ctx(AUDIO))).status, 404);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
