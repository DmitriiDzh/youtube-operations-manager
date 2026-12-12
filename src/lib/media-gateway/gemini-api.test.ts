import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { DomainError, isDomainError } from "@/lib/shared-domain";
import { createGeminiApiClient, transportOutcome } from "./gemini-api";

// Expected request/response shapes come from Google's Gemini API docs as read on 2026-10-10 (GEMINI_MEDIA_PLAN.md §1.1):
// Interactions `POST /v1beta/interactions` with `response_format {type:"image", aspect_ratio, image_size}` and the answer's
// `steps[].content[]` image blocks (legacy `outputs[]` before the May 2026 revision); Veo `:predictLongRunning` with
// `instances[].{prompt,image,lastFrame,referenceImages}` as `inlineData` and `parameters`, its operation's
// `response.generateVideoResponse.generatedSamples[0].video.uri`; the key in `x-goog-api-key`; the errors page's statuses
// and codes. Not from this implementation.

type Call = { url: string; init: RequestInit };

function fakeFetch(responder: (call: Call) => Response | { status: number; body?: unknown; headers?: Record<string, string> }) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    const answer = responder(call);
    if (answer instanceof Response) return answer;
    return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "content-type": "application/json", ...(answer.headers ?? {}) },
    });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const KEY = "AIzaTestKey-0123456789";
const headersOf = (call: Call) => call.init.headers as Record<string, string>;
const png = Buffer.from("89504e470d0a1a0a", "hex");

async function expectError(promise: Promise<unknown>, code: string): Promise<Record<string, unknown>> {
  try {
    await promise;
  } catch (error) {
    assert.ok(isDomainError(error), String(error));
    assert.equal(error.code, code, error.message);
    return (error.details ?? {}) as Record<string, unknown>;
  }
  assert.fail(`expected ${code}`);
}

test("generateImage: one Interactions call with the text and inline images, response_format and store:false; the key only in x-goog-api-key", async () => {
  const authorized: string[] = [];
  const { fetchImpl, calls } = fakeFetch(() => ({
    status: 200,
    body: {
      id: "v1_x",
      status: "completed",
      steps: [
        { type: "thought", summary: [{ type: "image", mime_type: "image/png", data: Buffer.from("interim").toString("base64") }] },
        { type: "model_output", content: [{ type: "text", text: "here" }, { type: "image", mime_type: "image/png", data: png.toString("base64") }] },
      ],
      usage: { total_input_tokens: 1000, total_output_tokens: 1680, total_thought_tokens: 300, output_tokens_by_modality: [{ modality: "image", tokens: 1680 }] },
    },
  }));
  const client = createGeminiApiClient({ fetchImpl, authorize: async (c) => void authorized.push(c) });
  const result = await client.generateImage(KEY, {
    model: "gemini-nano-banana-2.1",
    prompt: "a cat",
    images: [{ mimeType: "image/jpeg", dataBase64: "AAAA" }],
    aspectRatio: "16:9",
    imageSize: "2K",
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://generativelanguage.googleapis.com/v1beta/interactions");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(headersOf(calls[0])["x-goog-api-key"], KEY);
  assert.ok(!calls[0].url.includes(KEY), "the key is never in the URL");
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
    model: "gemini-nano-banana-2.1",
    input: [
      { type: "text", text: "a cat" },
      { type: "image", mime_type: "image/jpeg", data: "AAAA" },
    ],
    response_format: { type: "image", aspect_ratio: "16:9", image_size: "2K" },
    store: false,
  });
  assert.deepEqual(authorized, ["gemini_api"]);
  // The thought step's interim image is skipped; the final one is returned.
  assert.equal(result.images.length, 1);
  assert.equal(result.images[0].mimeType, "image/png");
  assert.deepEqual(result.images[0].data, png);
  assert.deepEqual(result.usage, { inputTokens: 1000, outputTokens: 1680, thoughtTokens: 300, outputByModality: { image: 1680 } });
  assert.equal(result.blockReason, null);
});

test("generateImage reads the legacy outputs[] shape too", async () => {
  const { fetchImpl } = fakeFetch(() => ({ status: 200, body: { status: "completed", outputs: [{ type: "image", mime_type: "image/jpeg", data: png.toString("base64") }] } }));
  const result = await createGeminiApiClient({ fetchImpl, authorize: async () => undefined }).generateImage(KEY, { model: "m", prompt: "p", images: [], aspectRatio: "1:1", imageSize: "1K" });
  assert.deepEqual(result.images.map((i) => i.mimeType), ["image/jpeg"]);
  assert.equal(result.usage, null);
});

test("generateImage: a failed answer with a blocked errors[] code reports the block reason and no image", async () => {
  const { fetchImpl } = fakeFetch(() => ({ status: 200, body: { status: "failed", steps: [], errors: [{ code: "IMAGE_SAFETY", message: "blocked" }] } }));
  const result = await createGeminiApiClient({ fetchImpl, authorize: async () => undefined }).generateImage(KEY, { model: "m", prompt: "p", images: [], aspectRatio: "1:1", imageSize: "1K" });
  assert.deepEqual([result.images.length, result.status, result.blockReason], [0, "failed", "image_safety"]);
});

test("HTTP errors map to the module's codes with outcome 'answered' (errors page: 400/401/402/403/429/5xx)", async () => {
  const cases: Array<[number, unknown, string, Record<string, unknown>?]> = [
    [400, { error: { code: "image_safety", message: "no" } }, "gemini_request_rejected", { blocked: true }],
    [400, { error: { code: "invalid_request", message: "bad field" } }, "gemini_request_rejected", { blocked: false }],
    [400, { error: { code: 400, status: "INVALID_ARGUMENT", details: [{ reason: "API_KEY_INVALID" }] } }, "gemini_key_invalid"],
    [401, { error: { code: "authentication" } }, "gemini_key_invalid"],
    [403, { error: { code: "permission_denied" } }, "gemini_key_invalid"],
    [402, { error: { code: "payment_required" } }, "gemini_payment_required"],
    [404, { error: { code: "model_not_found" } }, "gemini_request_rejected", { blocked: false }],
    [408, null, "gemini_unavailable"],
    [429, { error: { code: "rate_limit_exceeded" } }, "gemini_rate_limited"],
    [500, { error: { code: "api_error" } }, "gemini_unavailable"],
    [503, { raw: "x" }, "gemini_unavailable"],
  ];
  for (const [status, body, code, extra] of cases) {
    const { fetchImpl } = fakeFetch(() => ({ status, body }));
    const details = await expectError(createGeminiApiClient({ fetchImpl, authorize: async () => undefined }).generateImage(KEY, { model: "m", prompt: "p", images: [], aspectRatio: "1:1", imageSize: "1K" }), code);
    assert.equal(details.outcome, "answered", `${status}`);
    assert.equal(details.status, status);
    for (const [k, v] of Object.entries(extra ?? {})) assert.equal(details[k], v, `${status} ${k}`);
  }
});

test("BL-291 fix: a cause chain that loops or is cut off is never 'not_sent' -- not provably unsent, so never retried (no second charge)", () => {
  // Requirement (review, 2026-12-07): when the walk down `.cause` stops on a loop or the depth limit, the outcome is "unknown".
  const refusedCode = () => Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
  // A refusal code early in the chain, then a loop behind it.
  const inner = refusedCode();
  const loopTail = new Error("tail");
  (loopTail as { cause?: unknown }).cause = loopTail;
  (inner as { cause?: unknown }).cause = loopTail;
  assert.equal(transportOutcome("request", Object.assign(new TypeError("fetch failed"), { cause: inner })), "unknown", "loop behind a refusal");
  // A refusal code beyond the depth limit.
  let deep: Error = refusedCode();
  for (let i = 0; i < 40; i++) deep = Object.assign(new Error(`level ${i}`), { cause: deep });
  assert.equal(transportOutcome("request", deep), "unknown", "refusal 40 links down");
  // A refusal code early in a chain that is longer than the limit.
  let long: Error = new Error("bottom");
  for (let i = 0; i < 40; i++) long = Object.assign(new Error(`level ${i}`), { cause: long });
  assert.equal(transportOutcome("request", Object.assign(new TypeError("fetch failed"), { cause: Object.assign(refusedCode(), { cause: long }) })), "unknown", "refusal first, chain cut off later");
  // Control: a short, ending chain with the refusal is still not_sent.
  assert.equal(transportOutcome("request", Object.assign(new TypeError("fetch failed"), { cause: refusedCode() })), "not_sent");
});

test("transport failures: a refused connection is 'not_sent'; a timeout or any other break after sending is 'unknown'", async () => {
  const refused = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
  const reset = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });
  const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  assert.equal(transportOutcome("request", refused), "not_sent");
  assert.equal(transportOutcome("request", reset), "unknown");
  assert.equal(transportOutcome("request", timeout), "unknown");
  assert.equal(transportOutcome("read", refused), "unknown", "a body that broke after headers: the call was answered");
  const fetchImpl = (async () => {
    throw timeout;
  }) as typeof fetch;
  const details = await expectError(createGeminiApiClient({ fetchImpl, authorize: async () => undefined }).generateImage(KEY, { model: "m", prompt: "p", images: [], aspectRatio: "1:1", imageSize: "1K" }), "gemini_unavailable");
  assert.deepEqual([details.outcome, details.timedOut], ["unknown", true]);
});

test("the media gateway toggle is checked before any request: a refusal stops the call", async () => {
  const { fetchImpl, calls } = fakeFetch(() => ({ status: 200, body: {} }));
  const client = createGeminiApiClient({
    fetchImpl,
    authorize: async () => {
      throw Object.assign(new Error("off"), { code: "media_gateway_disabled", name: "DomainError" });
    },
  });
  await assert.rejects(client.checkKey(KEY));
  assert.equal(calls.length, 0);
});

test("checkKey lists one model page; a 400 counts as a bad key on this path, 402 as an empty balance", async () => {
  const ok = fakeFetch(() => ({ status: 200, body: { models: [] } }));
  await createGeminiApiClient({ fetchImpl: ok.fetchImpl, authorize: async () => undefined }).checkKey(KEY);
  assert.equal(ok.calls[0].url, "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1");
  assert.equal(ok.calls[0].init.method, "GET");
  assert.equal(headersOf(ok.calls[0])["x-goog-api-key"], KEY);
  const bad = fakeFetch(() => ({ status: 400, body: { error: { code: 400, message: "API key not valid." } } }));
  await expectError(createGeminiApiClient({ fetchImpl: bad.fetchImpl, authorize: async () => undefined }).checkKey(KEY), "gemini_key_invalid");
  const empty = fakeFetch(() => ({ status: 402, body: { error: { code: "payment_required" } } }));
  await expectError(createGeminiApiClient({ fetchImpl: empty.fetchImpl, authorize: async () => undefined }).checkKey(KEY), "gemini_payment_required");
});

// BL-180: the Veo `startVideo` / `getVideoOperation` tests went with the calls (the Veo 3.1 previews were removed).
test("downloadVideo follows a redirect by hand: the key goes to the Gemini host only, the file lands via .part with its SHA-256", async () => {
  const video = Buffer.from("fake mp4 bytes ".repeat(1000));
  const { fetchImpl, calls } = fakeFetch((call) => {
    if (call.url.startsWith("https://generativelanguage.googleapis.com/")) return new Response(null, { status: 302, headers: { location: "https://storage.example.com/signed?sig=1" } });
    return new Response(video, { status: 200, headers: { "content-type": "video/mp4", "content-length": String(video.length) } });
  });
  const dir = await mkdtemp(path.join(tmpdir(), "gemini-dl-"));
  try {
    const dest = path.join(dir, "job", "video-1.mp4");
    const result = await createGeminiApiClient({ fetchImpl, authorize: async () => undefined }).downloadVideo(KEY, "https://generativelanguage.googleapis.com/v1beta/files/f1:download?alt=media", dest);
    assert.deepEqual(result, { bytes: video.length, sha256: createHash("sha256").update(video).digest("hex") });
    assert.deepEqual(await readFile(dest), video);
    assert.deepEqual(await readdir(path.dirname(dest)), ["video-1.mp4"], "no .part left");
    assert.equal(headersOf(calls[0])["x-goog-api-key"], KEY);
    assert.equal(calls[0].init.redirect, "manual");
    assert.equal(headersOf(calls[1])["x-goog-api-key"], undefined, "the redirect target never gets the key");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("downloadVideo refuses a plain-http URI on another host and never sends the key there", async () => {
  const { fetchImpl, calls } = fakeFetch(() => ({ status: 200 }));
  await expectError(createGeminiApiClient({ fetchImpl, authorize: async () => undefined }).downloadVideo(KEY, "http://evil.example.com/v.mp4", "/tmp/never"), "gemini_unavailable");
  assert.equal(calls.length, 0);
});

// ------------------------------------------------------------------------------------------------- review round 1 additions

test("review 1: TLS and connect-timeout failures prove nothing was sent; a failure before the request is 'not_sent' too", async () => {
  const wrap = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) });
  for (const code of ["UND_ERR_CONNECT_TIMEOUT", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "DEPTH_ZERO_SELF_SIGNED_CERT"]) {
    assert.equal(transportOutcome("request", wrap(code)), "not_sent", code);
  }
  const { fetchImpl, calls } = fakeFetch(() => ({ status: 200, body: {} }));
  const client = createGeminiApiClient({
    fetchImpl,
    authorize: async () => {
      throw new Error("SQLITE_BUSY: database is locked");
    },
  });
  const details = await expectError(client.generateImage(KEY, { model: "m", prompt: "p", images: [], aspectRatio: "1:1", imageSize: "1K" }), "gemini_unavailable");
  assert.equal(details.outcome, "not_sent");
  assert.equal(calls.length, 0);
});

test("review 1: API calls never follow a redirect (the key header would follow it to any host)", async () => {
  const { fetchImpl, calls } = fakeFetch(() => ({ status: 200, body: { models: [] } }));
  await createGeminiApiClient({ fetchImpl, authorize: async () => undefined }).checkKey(KEY);
  assert.equal(calls[0].init.redirect, "error");
});

test("review 1: a download hop to http:// on the Gemini host is refused (no key in clear); a storage host's 403 is not a key verdict", async () => {
  const toHttp = fakeFetch(() => new Response(null, { status: 302, headers: { location: "http://generativelanguage.googleapis.com/v1beta/files/f" } }));
  await expectError(createGeminiApiClient({ fetchImpl: toHttp.fetchImpl, authorize: async () => undefined }).downloadVideo(KEY, "https://generativelanguage.googleapis.com/v1beta/files/f:download?alt=media", "/tmp/never"), "gemini_unavailable");
  assert.equal(toHttp.calls.length, 1, "the http hop is never requested");
  const storage = fakeFetch((call) =>
    call.url.startsWith("https://generativelanguage.googleapis.com/") ? new Response(null, { status: 302, headers: { location: "https://storage.example.com/x" } }) : new Response("denied", { status: 403 })
  );
  const details = await expectError(createGeminiApiClient({ fetchImpl: storage.fetchImpl, authorize: async () => undefined }).downloadVideo(KEY, "https://generativelanguage.googleapis.com/v1beta/files/f:download?alt=media", "/tmp/never"), "gemini_unavailable");
  assert.equal(details.status, 403);
});

// ------------------------------------------------------------------------------------------------- review round 2 additions

test("review 2: only named handshake/certificate failures are 'not_sent'; a TLS record error on an open connection is 'unknown'", async () => {
  const wrap = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) });
  for (const code of ["ERR_TLS_HANDSHAKE_TIMEOUT", "ERR_SSL_WRONG_VERSION_NUMBER", "CERT_NOT_YET_VALID"]) assert.equal(transportOutcome("request", wrap(code)), "not_sent", code);
  for (const code of ["ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC", "ERR_TLS_INVALID_STATE", "ECONNRESET", "EPIPE"]) assert.equal(transportOutcome("request", wrap(code)), "unknown", code);
});

test("review 2: token counts may be decimal strings; a usage object with no readable documented count is no counts at all", async () => {
  const answers = [
    { status: "completed", steps: [], usage: { total_input_tokens: "1000", total_output_tokens: "0", total_thought_tokens: "300" } },
    { status: "completed", steps: [], usage: { input_tokens: 1000, something: "x" } },
    { status: "completed", steps: [], usage: { total_input_tokens: -5, total_output_tokens: 1.5 } },
  ];
  let i = 0;
  const { fetchImpl } = fakeFetch(() => ({ status: 200, body: answers[i++] }));
  const client = createGeminiApiClient({ fetchImpl, authorize: async () => undefined });
  const request = { model: "m", prompt: "p", images: [], aspectRatio: "1:1", imageSize: "1K" };
  assert.deepEqual((await client.generateImage(KEY, request)).usage, { inputTokens: 1000, outputTokens: 0, thoughtTokens: 300, outputByModality: {} });
  assert.equal((await client.generateImage(KEY, request)).usage, null, "renamed fields are not counts");
  assert.equal((await client.generateImage(KEY, request)).usage, null, "negative or fractional values are not counts");
});

// ---------------------------------------------------------------------------------------------------------------- BL-179
// Omni through the Interactions API, from https://ai.google.dev/gemini-api/docs/omni and the Interactions API reference (read
// 2026-10-13): images then the text in `input[]`, `generation_config.video_config.task = "image_to_video"` reads the first image
// as the starting frame and a second one as the ending frame; `response_format {type:"video", aspect_ratio, resolution,
// delivery}`; the answer's `steps[]` model output carries `{type:"video", mime_type:"video/mp4", data}` (or a `uri`).

test("BL-179 generateVideo: one Interactions call with the frames in order, then the text; image_to_video, video response_format, store:false", async () => {
  const mp4 = Buffer.from("00000020667479706d703432", "hex");
  const { fetchImpl, calls } = fakeFetch(() => ({
    status: 200,
    body: {
      id: "v1_omni",
      status: "completed",
      model: "gemini-omni-1.1-flash",
      steps: [
        { type: "user_input", content: [{ type: "text", text: "loop" }] },
        { type: "thought", content: [{ type: "text", text: "planning" }] },
        { type: "model_output", content: [{ type: "video", mime_type: "video/mp4", data: mp4.toString("base64") }] },
      ],
      usage: { total_input_tokens: 3000, total_output_tokens: 46336, total_thought_tokens: 500, output_tokens_by_modality: [{ modality: "video", tokens: 46336 }] },
    },
  }));
  const client = createGeminiApiClient({ fetchImpl, authorize: async () => undefined });
  const first = { mimeType: "image/jpeg", dataBase64: "FIRST" };
  const last = { mimeType: "image/png", dataBase64: "LAST" };
  const result = await client.generateVideo(KEY, { model: "gemini-omni-1.1-flash", prompt: "loop", frames: [first, last], aspectRatio: "16:9", resolution: "720p", durationSeconds: 8 });
  assert.equal(calls[0].url, "https://generativelanguage.googleapis.com/v1beta/interactions");
  assert.equal(headersOf(calls[0])["x-goog-api-key"], KEY);
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
    model: "gemini-omni-1.1-flash",
    input: [
      { type: "image", mime_type: "image/jpeg", data: "FIRST" },
      { type: "image", mime_type: "image/png", data: "LAST" },
      { type: "text", text: "loop" },
    ],
    generation_config: { video_config: { task: "image_to_video" } },
    response_format: { type: "video", aspect_ratio: "16:9", resolution: "720p", duration: "8s", delivery: "inline" },
    store: false,
  });
  assert.deepEqual(result.video, { mimeType: "video/mp4", data: mp4 });
  assert.deepEqual(result.usage, { inputTokens: 3000, outputTokens: 46336, thoughtTokens: 500, outputByModality: { video: 46336 } });
  assert.deepEqual([result.status, result.blockReason], ["completed", null]);
});

test("BL-179 generateVideo: text only has no task; a URI delivery is returned as such; no video block is null", async () => {
  const uri = "https://generativelanguage.googleapis.com/v1beta/files/abc:download?alt=media";
  const answers = [
    { status: "completed", steps: [{ type: "model_output", content: [{ type: "video", mime_type: "video/mp4", uri }] }] },
    { status: "failed", errors: [{ code: "safety", message: "blocked" }], steps: [] },
  ];
  let i = 0;
  const { fetchImpl, calls } = fakeFetch(() => ({ status: 200, body: answers[i++] }));
  const client = createGeminiApiClient({ fetchImpl, authorize: async () => undefined });
  const request = { model: "gemini-omni-1.1-flash", prompt: "waves", frames: [], aspectRatio: "9:16", resolution: "1080p", durationSeconds: 4 };
  const byUri = await client.generateVideo(KEY, request);
  const body = JSON.parse(String(calls[0].init.body));
  assert.equal("generation_config" in body, false, "text-to-video: no task (Google's guide: let the prompt decide)");
  assert.deepEqual(body.input, [{ type: "text", text: "waves" }]);
  assert.deepEqual(byUri.video, { mimeType: "video/mp4", uri });
  const refused = await client.generateVideo(KEY, request);
  assert.deepEqual([refused.video, refused.status, refused.blockReason], [null, "failed", "safety"]);
});

// FO-MSG-0014 Q3: the job's error said only "fetch failed"; the transport's own cause is now part of it.
test("FO-MSG-0014: a lost answer's error names the transport cause (code and message)", async () => {
  const reset = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
  const fetchImpl = (async () => {
    throw reset;
  }) as typeof fetch;
  try {
    await createGeminiApiClient({ fetchImpl, authorize: async () => undefined }).generateImage(KEY, { model: "m", prompt: "p", images: [], aspectRatio: "1:1", imageSize: "1K" });
    assert.fail("expected an error");
  } catch (error) {
    assert.ok(isDomainError(error));
    assert.equal(error.code, "gemini_unavailable");
    assert.match(error.message, /fetch failed; cause UND_ERR_SOCKET: other side closed/);
    assert.equal((error.details as { outcome?: string }).outcome, "unknown");
  }
});

// BL-179 independent review (blocker): fetch gives up after 300 s without response headers whatever the AbortSignal
// (UND_ERR_HEADERS_TIMEOUT, probed on Node 26), so the Omni call goes through a `node:http(s)` transport with no such limit.
test("BL-179 review: the Omni call goes through the long-wait transport, never the ordinary fetch", async () => {
  const ordinary = (async () => {
    throw new Error("the ordinary fetch must not carry the Omni call");
  }) as typeof fetch;
  const long = fakeFetch(() => ({ status: 200, body: { status: "completed", steps: [{ type: "model_output", content: [{ type: "video", mime_type: "video/mp4", data: "AAAA" }] }] } }));
  const client = createGeminiApiClient({ fetchImpl: ordinary, longWaitFetchImpl: long.fetchImpl, authorize: async () => undefined });
  const result = await client.generateVideo(KEY, { model: "gemini-omni-1.1-flash", prompt: "p", frames: [], aspectRatio: "16:9", resolution: "720p", durationSeconds: 4 });
  assert.equal(long.calls.length, 1);
  assert.equal(headersOf(long.calls[0])["x-goog-api-key"], KEY);
  assert.ok(result.video && "data" in result.video);
});

test("BL-179 review: undici's own waits (headers, body) count as a timeout -- sent, outcome unknown", async () => {
  const headersTimeout = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("Headers Timeout Error"), { code: "UND_ERR_HEADERS_TIMEOUT" }) });
  assert.equal(transportOutcome("request", headersTimeout), "unknown");
  const fetchImpl = (async () => {
    throw headersTimeout;
  }) as typeof fetch;
  const details = await expectError(createGeminiApiClient({ fetchImpl, authorize: async () => undefined }).generateImage(KEY, { model: "m", prompt: "p", images: [], aspectRatio: "1:1", imageSize: "1K" }), "gemini_unavailable");
  assert.deepEqual([details.outcome, details.timedOut], ["unknown", true]);
});

test("BL-179 review: a Files API reference becomes its download link; a JSON answer to a download is never saved as the video", async () => {
  const answers = [
    { status: "completed", steps: [{ type: "model_output", content: [{ type: "video", mime_type: "video/mp4", uri: "files/abc123" }] }] },
    { status: "completed", steps: [{ type: "model_output", content: [{ type: "video", mime_type: "video/mp4", uri: "https://generativelanguage.googleapis.com/v1beta/files/def456" }] }] },
  ];
  let i = 0;
  const { fetchImpl } = fakeFetch(() => ({ status: 200, body: answers[i++] }));
  const client = createGeminiApiClient({ fetchImpl, authorize: async () => undefined });
  const request = { model: "gemini-omni-1.1-flash", prompt: "p", frames: [], aspectRatio: "16:9", resolution: "720p", durationSeconds: 4 };
  assert.deepEqual((await client.generateVideo(KEY, request)).video, { mimeType: "video/mp4", uri: "https://generativelanguage.googleapis.com/v1beta/files/abc123:download?alt=media" });
  assert.deepEqual((await client.generateVideo(KEY, request)).video, { mimeType: "video/mp4", uri: "https://generativelanguage.googleapis.com/v1beta/files/def456:download?alt=media" });

  const dir = await mkdtemp(path.join(tmpdir(), "gemini-json-"));
  try {
    const json = fakeFetch(() => new Response(JSON.stringify({ name: "files/def456", state: "ACTIVE" }), { status: 200, headers: { "content-type": "application/json; charset=UTF-8" } }));
    const dest = path.join(dir, "video-1.mp4");
    await expectError(createGeminiApiClient({ fetchImpl: json.fetchImpl, authorize: async () => undefined }).downloadVideo(KEY, "https://generativelanguage.googleapis.com/v1beta/files/def456", dest), "gemini_unavailable");
    assert.deepEqual(await readdir(dir), [], "nothing saved");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// -- BL-236 (FO-REQ-0050, ADR 0057): speech and voice design. The request shape follows the Operator's research R-0005 and the
// speech-generation page it cites (UNVERIFIED: no call was made); the answers below are the documented shapes the parser must
// accept: an Interactions `audio` block of raw PCM, and the classic generateContent `candidates[].content.parts[].inlineData`.

const pcm = Buffer.alloc(4800, 1); // 0.1 s of 16-bit mono PCM at 24 kHz

test("generateSpeech: one Interactions call with the text, response_format audio, the voice id and style in speech_config; store:false; the key only in x-goog-api-key", async () => {
  const authorized: string[] = [];
  const { fetchImpl, calls } = fakeFetch(() => ({
    status: 200,
    body: {
      status: "completed",
      steps: [{ type: "model_output", content: [{ type: "audio", mime_type: "audio/L16;codec=pcm;rate=24000", data: pcm.toString("base64") }] }],
      usage: { total_input_tokens: 40, total_output_tokens: 3, output_tokens_by_modality: [{ modality: "audio", tokens: 3 }] },
    },
  }));
  const api = createGeminiApiClient({ fetchImpl, authorize: async (category) => void authorized.push(category) });
  const result = await api.generateSpeech(KEY, { model: "gemini-3.8-flash-tts", text: "Hello there.", voice: "voices/voice_abc", style: "warm, slow" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://generativelanguage.googleapis.com/v1beta/interactions");
  assert.equal(headersOf(calls[0])["x-goog-api-key"], KEY);
  assert.deepEqual(authorized, ["gemini_api"]);
  const body = JSON.parse(String(calls[0].init.body));
  assert.deepEqual(body, {
    model: "gemini-3.8-flash-tts",
    input: [{ type: "text", text: "Hello there." }],
    response_format: { type: "audio" },
    speech_config: { voice: "voices/voice_abc", style: "warm, slow" },
    store: false,
  });
  assert.equal(result.audio?.mimeType, "audio/l16;codec=pcm;rate=24000");
  assert.deepEqual(result.audio?.data, pcm);
  assert.deepEqual(result.usage, { inputTokens: 40, outputTokens: 3, thoughtTokens: 0, outputByModality: { audio: 3 } });
  assert.equal(result.status, "completed");
});

test("generateSpeech: no style -> speech_config carries only the voice; the classic inlineData answer and usageMetadata are read too", async () => {
  const { fetchImpl, calls } = fakeFetch(() => ({
    status: 200,
    body: {
      candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/L16;codec=pcm;rate=24000", data: pcm.toString("base64") } }] } }],
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 250 },
    },
  }));
  const api = createGeminiApiClient({ fetchImpl, authorize: async () => undefined });
  const result = await api.generateSpeech(KEY, { model: "gemini-3.8-flash-lite-tts", text: "Hi", voice: "v1", style: null });
  assert.deepEqual(JSON.parse(String(calls[0].init.body)).speech_config, { voice: "v1" });
  assert.deepEqual(result.audio?.data, pcm);
  assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 250, thoughtTokens: 0, outputByModality: {} });
});

test("generateSpeech: an answer without audio gives audio null (never a guess); a blocked answer names its code", async () => {
  const { fetchImpl } = fakeFetch(() => ({ status: 200, body: { status: "failed", errors: [{ code: "SAFETY" }] } }));
  const api = createGeminiApiClient({ fetchImpl, authorize: async () => undefined });
  const result = await api.generateSpeech(KEY, { model: "gemini-3.8-flash-tts", text: "x", voice: "v", style: null });
  assert.equal(result.audio, null);
  assert.equal(result.usage, null);
  assert.equal(result.blockReason, "safety");
});

test("designVoice: POST /v1beta/voices type prompted with the description and sample text; reads the voice id and the sample", async () => {
  const { fetchImpl, calls } = fakeFetch(() => ({
    status: 200,
    body: { name: "voices/voice_sumire1", sample_audio: { mime_type: "audio/L16;codec=pcm;rate=24000", data: pcm.toString("base64") } },
  }));
  const api = createGeminiApiClient({ fetchImpl, authorize: async () => undefined });
  const result = await api.designVoice(KEY, { description: "young adult woman, soft warm voice", sampleText: "Hello!", displayName: "Sumire" });
  assert.equal(calls[0].url, "https://generativelanguage.googleapis.com/v1beta/voices");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { type: "prompted", display_name: "Sumire", description: "young adult woman, soft warm voice", sample_text: "Hello!" });
  assert.equal(result.voiceId, "voices/voice_sumire1");
  assert.deepEqual(result.sample?.data, pcm);
});

test("designVoice: a refused key is gemini_key_invalid; nothing is retried", async () => {
  const { fetchImpl, calls } = fakeFetch(() => ({ status: 403, body: { error: { code: 403, message: "denied" } } }));
  const api = createGeminiApiClient({ fetchImpl, authorize: async () => undefined });
  await expectError(api.designVoice(KEY, { description: "d", sampleText: "s", displayName: "n" }), "gemini_key_invalid");
  assert.equal(calls.length, 1);
});

test("review item 5: several raw-PCM audio blocks are each cut to whole 16-bit frames before they are joined", async () => {
  const a = Buffer.from([1, 2, 3]); // an odd byte at the end of the first block
  const b = Buffer.from([4, 5, 6, 7]);
  const { fetchImpl } = fakeFetch(() => ({
    status: 200,
    body: { status: "completed", steps: [{ type: "model_output", content: [a, b].map((d) => ({ type: "audio", mime_type: "audio/L16;codec=pcm;rate=24000", data: d.toString("base64") })) }] },
  }));
  const api = createGeminiApiClient({ fetchImpl, authorize: async () => undefined });
  const result = await api.generateSpeech(KEY, { model: "gemini-3.8-flash-tts", text: "x", voice: "v", style: null });
  assert.deepEqual([...(result.audio?.data ?? [])], [1, 2, 4, 5, 6, 7]);
});

// BL-299 (FO-REQ-0071): Nano Banana 3. Expected request and answer shapes from Google's image-generation page read 2026-12-12
// (https://aistudio.google.com/docs/image-generation, the REST samples): the images first -- a mask edit's tagged with
// `annotations: [{ type: "image_metadata", reference_type }]` -- then the text; `response_format` with `background` / `mime_type`;
// `generation_config.image_config.task` and `thinking_level`; `response_modalities: ["text", "image"]` in the SVG and mask samples;
// the `Api-Revision: 2026-05-20` header; every final `model_output` image block in order (layers; an SVG then its preview).

const nb3Base = { model: "gemini-nano-banana-3", apiRevision: "2026-05-20", timeoutMs: 600_000 } as const;

test("BL-299 generateNb3Image: a mask edit -- base and mask tagged, then the text; mime type, thinking level, modalities, Api-Revision, long-wait transport", async () => {
  const ordinary = (async () => {
    throw new Error("the ordinary fetch must not carry a Nano Banana 3 call");
  }) as typeof fetch;
  const long = fakeFetch(() => ({ status: 200, body: { status: "completed", steps: [{ type: "model_output", content: [{ type: "image", mime_type: "image/png", data: png.toString("base64") }] }] } }));
  const client = createGeminiApiClient({ fetchImpl: ordinary, longWaitFetchImpl: long.fetchImpl, authorize: async () => undefined });
  const result = await client.generateNb3Image(KEY, {
    ...nb3Base,
    prompt: "Replace the mug",
    images: [
      { mimeType: "image/png", dataBase64: "BASE", referenceType: "base_image" },
      { mimeType: "image/png", dataBase64: "MASK", referenceType: "mask" },
    ],
    aspectRatio: "4:3",
    imageSize: "2K",
    mimeType: "image/png",
    thinkingLevel: "medium",
    responseModalities: ["text", "image"],
  });
  assert.equal(long.calls.length, 1);
  assert.equal(long.calls[0].url, "https://generativelanguage.googleapis.com/v1beta/interactions");
  assert.equal(headersOf(long.calls[0])["x-goog-api-key"], KEY);
  assert.equal(headersOf(long.calls[0])["api-revision"], "2026-05-20");
  assert.deepEqual(JSON.parse(String(long.calls[0].init.body)), {
    model: "gemini-nano-banana-3",
    input: [
      { type: "image", mime_type: "image/png", data: "BASE", annotations: [{ type: "image_metadata", reference_type: "base_image" }] },
      { type: "image", mime_type: "image/png", data: "MASK", annotations: [{ type: "image_metadata", reference_type: "mask" }] },
      { type: "text", text: "Replace the mug" },
    ],
    response_modalities: ["text", "image"],
    generation_config: { thinking_level: "medium" },
    response_format: { type: "image", aspect_ratio: "4:3", image_size: "2K", mime_type: "image/png" },
    store: false,
  });
  assert.equal(result.images.length, 1);
});

test("BL-299 generateNb3Image: an upscale is image-only -- no text block, no aspect_ratio, image_config.task upscale", async () => {
  const { fetchImpl, calls } = fakeFetch(() => ({ status: 200, body: { status: "completed", steps: [] } }));
  await createGeminiApiClient({ fetchImpl, longWaitFetchImpl: fetchImpl, authorize: async () => undefined }).generateNb3Image(KEY, {
    ...nb3Base,
    prompt: null,
    images: [{ mimeType: "image/jpeg", dataBase64: "IN1" }],
    aspectRatio: null,
    imageSize: "4K",
    mimeType: "image/png",
    task: "upscale",
  });
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
    model: "gemini-nano-banana-3",
    input: [{ type: "image", mime_type: "image/jpeg", data: "IN1" }],
    generation_config: { image_config: { task: "upscale" } },
    response_format: { type: "image", image_size: "4K", mime_type: "image/png" },
    store: false,
  });
});

test("BL-299 generateNb3Image: a transparent asset sends response_format.background; no generation_config when nothing is set", async () => {
  const { fetchImpl, calls } = fakeFetch(() => ({ status: 200, body: { status: "completed", steps: [] } }));
  await createGeminiApiClient({ fetchImpl, longWaitFetchImpl: fetchImpl, authorize: async () => undefined }).generateNb3Image(KEY, {
    ...nb3Base,
    prompt: "A compass icon",
    images: [],
    aspectRatio: "1:1",
    imageSize: "2K",
    background: "transparent",
    mimeType: "image/png",
  });
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
    model: "gemini-nano-banana-3",
    input: [{ type: "text", text: "A compass icon" }],
    response_format: { type: "image", aspect_ratio: "1:1", image_size: "2K", mime_type: "image/png", background: "transparent" },
    store: false,
  });
});

test("BL-299 generateNb3Image: every final image comes back in order -- a layer split's background and layers, an SVG and its preview; thought images skipped", async () => {
  const block = (mime: string, text: string) => ({ type: "image", mime_type: mime, data: Buffer.from(text).toString("base64") });
  const { fetchImpl } = fakeFetch(() => ({
    status: 200,
    body: {
      status: "completed",
      steps: [
        { type: "thought", summary: [block("image/png", "interim")] },
        { type: "model_output", content: [block("image/png", "L0"), block("image/png", "L1"), { type: "text", text: "done" }] },
        { type: "model_output", content: [block("image/png", "L2"), block("image/png", "L3")] },
      ],
      usage: { total_input_tokens: 1220, total_output_tokens: 6720, total_thought_tokens: 500, output_tokens_by_modality: [{ modality: "IMAGE", tokens: 6720 }] },
    },
  }));
  const client = createGeminiApiClient({ fetchImpl, longWaitFetchImpl: fetchImpl, authorize: async () => undefined });
  const layers = await client.generateNb3Image(KEY, { ...nb3Base, prompt: "split", images: [{ mimeType: "image/png", dataBase64: "SRC" }], aspectRatio: "1:1", imageSize: "2K", mimeType: "image/png" });
  assert.deepEqual(layers.images.map((i) => i.data.toString()), ["L0", "L1", "L2", "L3"]);
  assert.deepEqual(layers.usage, { inputTokens: 1220, outputTokens: 6720, thoughtTokens: 500, outputByModality: { image: 6720 } });
  const svg = fakeFetch(() => ({ status: 200, body: { status: "completed", steps: [{ type: "model_output", content: [block("image/svg+xml", "<svg/>"), block("image/png", "PREVIEW")] }] } }));
  const answer = await createGeminiApiClient({ fetchImpl: svg.fetchImpl, longWaitFetchImpl: svg.fetchImpl, authorize: async () => undefined }).generateNb3Image(KEY, {
    ...nb3Base,
    prompt: "poster",
    images: [],
    aspectRatio: "3:4",
    imageSize: "2K",
    task: "svg_layering",
    thinkingLevel: "medium",
    responseModalities: ["text", "image"],
  });
  assert.deepEqual(answer.images.map((i) => [i.mimeType, i.data.toString()]), [["image/svg+xml", "<svg/>"], ["image/png", "PREVIEW"]]);
  assert.deepEqual(JSON.parse(String(svg.calls[0].init.body)).generation_config, { image_config: { task: "svg_layering" }, thinking_level: "medium" });
});

test("BL-299 generateNb3Image: a 503 is gemini_unavailable, answered (retried by the worker like any 5xx); the gateway toggle comes first", async () => {
  const { fetchImpl } = fakeFetch(() => ({ status: 503, body: { error: { code: 503, status: "UNAVAILABLE", message: "overloaded" } } }));
  const details = await expectError(
    createGeminiApiClient({ fetchImpl, longWaitFetchImpl: fetchImpl, authorize: async () => undefined }).generateNb3Image(KEY, { ...nb3Base, prompt: "p", images: [], aspectRatio: "1:1", imageSize: "8K" }),
    "gemini_unavailable"
  );
  assert.deepEqual([details.outcome, details.status], ["answered", 503]);
  const blocked = fakeFetch(() => ({ status: 200, body: {} }));
  await expectError(
    createGeminiApiClient({ fetchImpl: blocked.fetchImpl, longWaitFetchImpl: blocked.fetchImpl, authorize: async () => {
      throw new DomainError({ code: "media_gateway_disabled", message: "off" });
    } }).generateNb3Image(KEY, { ...nb3Base, prompt: "p", images: [], aspectRatio: "1:1", imageSize: "1K" }),
    "media_gateway_disabled"
  );
  assert.equal(blocked.calls.length, 0);
});
