import assert from "node:assert/strict";
import test from "node:test";
import { isDomainError } from "@/lib/shared-domain";
import { createElevenlabsApiClient, parseElevenlabsAlignment } from "./elevenlabs-api";

// BL-236 (ADR 0057): request and answer shapes from ElevenLabs' public API reference as R-0005 cites it (UNVERIFIED by a call):
// text-to-speech `POST /v1/text-to-speech/{voice_id}?output_format=` with `{ text, model_id }` answering audio bytes; Voice Design
// `POST /v1/text-to-voice/design` with `{ voice_description, model_id: eleven_ttv_v3, text | auto_generate_text }` answering
// `previews[].{ audio_base_64, generated_voice_id, media_type, duration_secs }`; `POST /v1/text-to-voice` saving one; the key in
// `xi-api-key`; `{ detail: { status, message } }` errors. Not from this implementation.

type Call = { url: string; init: RequestInit };
const KEY = "sk_test_0123456789abcdef0123";

function fakeFetch(responder: (call: Call) => Response) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return responder(call);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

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

test("textToSpeech: POST /v1/text-to-speech/{voice} with output_format, { text, model_id }; the key only in xi-api-key; audio bytes and the charged characters back", async () => {
  const mp3 = Buffer.from("ID3-mp3-bytes");
  const authorized: string[] = [];
  const { fetchImpl, calls } = fakeFetch(() => new Response(mp3, { status: 200, headers: { "content-type": "audio/mpeg", "character-cost": "42", "request-id": "req-1" } }));
  const api = createElevenlabsApiClient({ fetchImpl, authorize: async (c) => void authorized.push(c) });
  const result = await api.textToSpeech(KEY, { voiceId: "voice/1", text: "[whispers] Hello", modelId: "eleven_v4", outputFormat: "mp3_44100_128" });
  assert.equal(calls[0].url, "https://api.elevenlabs.io/v1/text-to-speech/voice%2F1?output_format=mp3_44100_128");
  assert.equal(calls[0].init.method, "POST");
  assert.equal((calls[0].init.headers as Record<string, string>)["xi-api-key"], KEY);
  assert.equal(calls[0].init.redirect, "error");
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { text: "[whispers] Hello", model_id: "eleven_v4" });
  assert.deepEqual(authorized, ["elevenlabs_api"]);
  assert.deepEqual(result.audio, { mimeType: "audio/mpeg", data: mp3 });
  assert.equal(result.chargedChars, 42);
});

test("textToSpeech errors: 401 key, quota_exceeded payment, 429 rate, 500 unavailable, a moderation refusal is blocked; a gateway switch-off is never sent", async () => {
  const cases: Array<[Response, string]> = [
    [json(401, { detail: { status: "invalid_api_key", message: "bad" } }), "elevenlabs_key_invalid"],
    [json(401, { detail: { status: "quota_exceeded", message: "no characters left" } }), "elevenlabs_payment_required"],
    [json(429, { detail: { status: "too_many_concurrent_requests" } }), "elevenlabs_rate_limited"],
    [json(500, { detail: "boom" }), "elevenlabs_unavailable"],
    [json(400, { detail: { status: "content_against_moderation_policy" } }), "elevenlabs_request_rejected"],
  ];
  for (const [response, code] of cases) {
    const { fetchImpl } = fakeFetch(() => response);
    const api = createElevenlabsApiClient({ fetchImpl, authorize: async () => undefined });
    const details = await expectError(api.textToSpeech(KEY, { voiceId: "v", text: "t", modelId: "m", outputFormat: "mp3_44100_128" }), code);
    assert.equal(details.outcome, "answered");
    if (code === "elevenlabs_request_rejected") assert.equal(details.blocked, true);
  }
  const { fetchImpl, calls } = fakeFetch(() => json(200, {}));
  const off = createElevenlabsApiClient({ fetchImpl, authorize: async () => { throw new (await import("@/lib/shared-domain")).DomainError({ code: "media_gateway_disabled", message: "off" }); } });
  await expectError(off.textToSpeech(KEY, { voiceId: "v", text: "t", modelId: "m", outputFormat: "mp3_44100_128" }), "media_gateway_disabled");
  assert.equal(calls.length, 0);
});

test("textToSpeech: a connection refused is not_sent (safe to retry); a 200 with JSON is an unknown outcome, never saved as audio", async () => {
  const refused = createElevenlabsApiClient({
    fetchImpl: (async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    }) as typeof fetch,
    authorize: async () => undefined,
  });
  assert.equal((await expectError(refused.textToSpeech(KEY, { voiceId: "v", text: "t", modelId: "m", outputFormat: "x" }), "elevenlabs_unavailable")).outcome, "not_sent");
  const { fetchImpl } = fakeFetch(() => json(200, { detail: "odd" }));
  const api = createElevenlabsApiClient({ fetchImpl, authorize: async () => undefined });
  assert.equal((await expectError(api.textToSpeech(KEY, { voiceId: "v", text: "t", modelId: "m", outputFormat: "x" }), "elevenlabs_unavailable")).outcome, "unknown");
});

test("designVoice: POST /v1/text-to-voice/design with the description and eleven_ttv_v3; previews parsed; no text → auto_generate_text", async () => {
  const { fetchImpl, calls } = fakeFetch(() =>
    json(200, {
      previews: [
        { audio_base_64: Buffer.from("A1").toString("base64"), generated_voice_id: "gen1", media_type: "audio/mpeg", duration_secs: 4.5 },
        { audio_base_64: Buffer.from("A2").toString("base64"), generated_voice_id: "gen2", media_type: "audio/mpeg", duration_secs: 4.1 },
      ],
      text: "Hello from the design",
    })
  );
  const api = createElevenlabsApiClient({ fetchImpl, authorize: async () => undefined });
  const result = await api.designVoice(KEY, { description: "young adult woman, soft warm voice", text: null, modelId: "eleven_ttv_v3", outputFormat: "mp3_44100_128" });
  assert.equal(calls[0].url, "https://api.elevenlabs.io/v1/text-to-voice/design?output_format=mp3_44100_128");
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { voice_description: "young adult woman, soft warm voice", model_id: "eleven_ttv_v3", auto_generate_text: true });
  assert.deepEqual(result.previews.map((p) => [p.generatedVoiceId, p.mimeType, String(p.data), p.durationSeconds]), [["gen1", "audio/mpeg", "A1", 4.5], ["gen2", "audio/mpeg", "A2", 4.1]]);
});

test("createVoiceFromDesign saves the chosen preview (POST /v1/text-to-voice) and answers its voice_id; getSubscription reads the character usage", async () => {
  const { fetchImpl, calls } = fakeFetch((call) =>
    call.url.endsWith("/v1/text-to-voice") ? json(200, { voice_id: "voice_sumire" }) : json(200, { tier: "starter", character_count: 1234, character_limit: 30000, next_character_count_reset_unix: 1_798_761_600 })
  );
  const api = createElevenlabsApiClient({ fetchImpl, authorize: async () => undefined });
  assert.deepEqual(await api.createVoiceFromDesign(KEY, { name: "Sumire", description: "soft", generatedVoiceId: "gen2" }), { voiceId: "voice_sumire" });
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { voice_name: "Sumire", voice_description: "soft", generated_voice_id: "gen2" });
  assert.deepEqual(await api.getSubscription(KEY), { tier: "starter", characterCount: 1234, characterLimit: 30000, nextResetAt: "2027-01-01T00:00:00.000Z" });
  assert.equal(calls[1].url, "https://api.elevenlabs.io/v1/user/subscription");
});

test("review item 6: a declared content-length over the cap is refused before the body is read -- outcome unknown (made, maybe charged), oversized", async () => {
  let read = false;
  const body = new ReadableStream({
    pull(controller) {
      read = true;
      controller.enqueue(new Uint8Array(4));
      controller.close();
    },
  }, { highWaterMark: 0 });
  const { fetchImpl } = fakeFetch(() => new Response(body, { status: 200, headers: { "content-type": "audio/mpeg", "content-length": String(200 * 1024 * 1024) } }));
  const api = createElevenlabsApiClient({ fetchImpl, authorize: async () => undefined });
  const details = await expectError(api.textToSpeech(KEY, { voiceId: "v", text: "t", modelId: "m", outputFormat: "mp3_44100_128" }), "elevenlabs_unavailable");
  assert.deepEqual([details.outcome, details.oversized], ["unknown", true]);
  assert.equal(read, false, "the body was not read");
});

test("review item 1: a design preview without media_type keeps mimeType null (the caller decides by the format it asked for)", async () => {
  const { fetchImpl } = fakeFetch(() => json(200, { previews: [{ audio_base_64: Buffer.from("PCM").toString("base64"), generated_voice_id: "g" }] }));
  const api = createElevenlabsApiClient({ fetchImpl, authorize: async () => undefined });
  const result = await api.designVoice(KEY, { description: "d", text: null, modelId: "eleven_ttv_v3", outputFormat: "pcm_24000" });
  assert.equal(result.previews[0].mimeType, null);
});

// BL-253: shapes from ElevenLabs' API reference (read 2026-11-14): `POST /v1/sound-generation?output_format=` with `{ text, model_id,
// duration_seconds?, prompt_influence?, loop? }` (duration 0.5-30, null = automatic) and `POST /v1/music?output_format=` with
// `{ prompt, music_length_ms, force_instrumental, model_id }`; both answer audio bytes.
test("soundGeneration / composeMusic: the documented paths and bodies; an omitted duration is not sent; errors as speech", async () => {
  const audio = Buffer.from("ID3-sfx");
  const { fetchImpl, calls } = fakeFetch(() => new Response(audio, { status: 200, headers: { "content-type": "audio/mpeg" } }));
  const api = createElevenlabsApiClient({ fetchImpl, authorize: async () => undefined });
  await api.soundGeneration(KEY, { text: "soft ding", modelId: "eleven_text_to_sound_v2", outputFormat: "mp3_44100_128", durationSeconds: 1.2, promptInfluence: 0.5, loop: true });
  await api.soundGeneration(KEY, { text: "whoosh", modelId: "eleven_text_to_sound_v2", outputFormat: "pcm_24000", durationSeconds: null, promptInfluence: null, loop: false });
  const r = await api.composeMusic(KEY, { prompt: "curious pizzicato", modelId: "music_v2_5", outputFormat: "mp3_44100_128", durationMs: 90_000, forceInstrumental: true });
  assert.equal(calls[0].url, "https://api.elevenlabs.io/v1/sound-generation?output_format=mp3_44100_128");
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { text: "soft ding", model_id: "eleven_text_to_sound_v2", duration_seconds: 1.2, prompt_influence: 0.5, loop: true });
  assert.deepEqual(JSON.parse(String(calls[1].init.body)), { text: "whoosh", model_id: "eleven_text_to_sound_v2" });
  assert.equal(calls[2].url, "https://api.elevenlabs.io/v1/music?output_format=mp3_44100_128");
  assert.deepEqual(JSON.parse(String(calls[2].init.body)), { prompt: "curious pizzicato", music_length_ms: 90_000, force_instrumental: true, model_id: "music_v2_5" });
  assert.equal((calls[2].init.headers as Record<string, string>)["xi-api-key"], KEY);
  assert.deepEqual(r.audio, { mimeType: "audio/mpeg", data: audio });
  const refused = createElevenlabsApiClient({ fetchImpl: fakeFetch(() => json(402, { detail: { status: "quota_exceeded", message: "no credits" } })).fetchImpl, authorize: async () => undefined });
  await expectError(refused.composeMusic(KEY, { prompt: "x", modelId: "music_v2_5", outputFormat: "mp3_44100_128", durationMs: 10_000, forceInstrumental: true }), "elevenlabs_payment_required");
});

// BL-291 (FO-REQ-0067): `POST /v1/text-to-speech/{voice_id}/with-timestamps` per ElevenLabs' public API reference (read 2026-12-06,
// UNVERIFIED by a call): the same `text` / `model_id` / `?output_format=`, a JSON answer `{ audio_base64, alignment,
// normalized_alignment }`, each alignment `{ characters[], character_start_times_seconds[], character_end_times_seconds[] }`.
// Requirement: an answer that cannot be used whole is refused (nothing to save), counted as possibly charged (outcome unknown).

const AUDIO = Buffer.from("ID3-timed-take-bytes");
const ALIGN = { characters: ["H", "i", "!"], character_start_times_seconds: [0, 0.12, 0.25], character_end_times_seconds: [0.12, 0.25, 0.4] };
const NORMALIZED = { characters: [" ", "H", "i", "!"], character_start_times_seconds: [0, 0, 0.12, 0.25], character_end_times_seconds: [0, 0.12, 0.25, 0.4] };
const timedRequest = { voiceId: "voice/1", text: "Hi!", modelId: "eleven_v3", outputFormat: "mp3_44100_128" };

test("BL-291 textToSpeechWithTimestamps: POST .../with-timestamps with output_format and { text, model_id }; audio decoded, both alignments and the charged characters back", async () => {
  const authorized: string[] = [];
  const { fetchImpl, calls } = fakeFetch(() =>
    new Response(JSON.stringify({ audio_base64: AUDIO.toString("base64"), alignment: ALIGN, normalized_alignment: NORMALIZED }), { status: 200, headers: { "content-type": "application/json", "character-cost": "3", "request-id": "req-9" } })
  );
  const api = createElevenlabsApiClient({ fetchImpl, authorize: async (c) => void authorized.push(c) });
  const result = await api.textToSpeechWithTimestamps(KEY, timedRequest);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.elevenlabs.io/v1/text-to-speech/voice%2F1/with-timestamps?output_format=mp3_44100_128");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.redirect, "error");
  assert.equal((calls[0].init.headers as Record<string, string>)["xi-api-key"], KEY);
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { text: "Hi!", model_id: "eleven_v3" });
  assert.deepEqual(authorized, ["elevenlabs_api"]);
  assert.deepEqual(result.audio, { mimeType: "audio/mpeg", data: AUDIO });
  assert.equal(result.chargedChars, 3);
  assert.equal(result.requestId, "req-9");
  assert.deepEqual(result.alignment, { characters: ["H", "i", "!"], characterStartTimesSeconds: [0, 0.12, 0.25], characterEndTimesSeconds: [0.12, 0.25, 0.4] });
  assert.deepEqual(result.normalizedAlignment, { characters: [" ", "H", "i", "!"], characterStartTimesSeconds: [0, 0, 0.12, 0.25], characterEndTimesSeconds: [0, 0.12, 0.25, 0.4] });
});

test("BL-291 textToSpeechWithTimestamps accepts the camelCase twins; a missing normalized_alignment is null (it is optional), the audio still used", async () => {
  const camel = { characters: ["a"], characterStartTimesSeconds: [0], characterEndTimesSeconds: [0.5] };
  const { fetchImpl } = fakeFetch(() => json(200, { audioBase64: AUDIO.toString("base64"), alignment: camel, normalizedAlignment: camel }));
  const api = createElevenlabsApiClient({ fetchImpl, authorize: async () => undefined });
  const result = await api.textToSpeechWithTimestamps(KEY, timedRequest);
  assert.deepEqual(result.alignment, camel);
  assert.deepEqual(result.normalizedAlignment, camel);
  assert.equal(result.chargedChars, null, "no character-cost header: none claimed");
  const { fetchImpl: noNorm } = fakeFetch(() => json(200, { audio_base64: AUDIO.toString("base64"), alignment: ALIGN }));
  const plain = await createElevenlabsApiClient({ fetchImpl: noNorm, authorize: async () => undefined }).textToSpeechWithTimestamps(KEY, timedRequest);
  assert.equal(plain.normalizedAlignment, null);
  assert.deepEqual(plain.audio.data, AUDIO);
});

test("BL-291 an unusable timed answer is refused whole: elevenlabs_unavailable, outcome unknown (possibly charged, never retried), the key in no error", async () => {
  const b64 = AUDIO.toString("base64");
  const bodies: Array<[string, unknown]> = [
    ["no alignment", { audio_base64: b64 }],
    ["alignment null", { audio_base64: b64, alignment: null }],
    ["fewer starts than characters", { audio_base64: b64, alignment: { ...ALIGN, character_start_times_seconds: [0, 0.12] } }],
    ["more ends than characters", { audio_base64: b64, alignment: { ...ALIGN, character_end_times_seconds: [0.1, 0.2, 0.3, 0.4] } }],
    ["ends missing", { audio_base64: b64, alignment: { characters: ALIGN.characters, character_start_times_seconds: ALIGN.character_start_times_seconds } }],
    ["a time is not a number", { audio_base64: b64, alignment: { ...ALIGN, character_end_times_seconds: [0.12, "0.25", 0.4] } }],
    ["a negative time", { audio_base64: b64, alignment: { ...ALIGN, character_start_times_seconds: [-0.1, 0.12, 0.25] } }],
    ["an end before its start", { audio_base64: b64, alignment: { ...ALIGN, character_end_times_seconds: [0.12, 0.1, 0.4] } }],
    ["normalized present but mismatched", { audio_base64: b64, alignment: ALIGN, normalized_alignment: { ...NORMALIZED, characters: ["H"] } }],
    ["no audio", { alignment: ALIGN }],
    ["audio not base64", { audio_base64: "%%%not-base64%%%", alignment: ALIGN }],
    ["audio empty", { audio_base64: "", alignment: ALIGN }],
    ["not an object", [1, 2, 3]],
  ];
  for (const [label, body] of bodies) {
    const { fetchImpl } = fakeFetch(() => json(200, body));
    const api = createElevenlabsApiClient({ fetchImpl, authorize: async () => undefined });
    let caught: unknown = null;
    try {
      await api.textToSpeechWithTimestamps(KEY, timedRequest);
    } catch (error) {
      caught = error;
    }
    assert.ok(isDomainError(caught), `${label}: refused`);
    assert.equal(caught.code, "elevenlabs_unavailable", label);
    assert.equal((caught.details as Record<string, unknown>).outcome, "unknown", label);
    assert.equal(JSON.stringify({ message: caught.message, details: caught.details }).includes(KEY), false, `${label}: no key`);
  }
  const { fetchImpl: notJson } = fakeFetch(() => new Response("<html>ok</html>", { status: 200, headers: { "content-type": "text/html" } }));
  assert.equal((await expectError(createElevenlabsApiClient({ fetchImpl: notJson, authorize: async () => undefined }).textToSpeechWithTimestamps(KEY, timedRequest), "elevenlabs_unavailable")).outcome, "unknown");
});

test("BL-291 textToSpeechWithTimestamps errors map as the plain take's; a gateway switch-off sends nothing; refused is not_sent", async () => {
  const cases: Array<[Response, string]> = [
    [json(401, { detail: { status: "invalid_api_key", message: "bad" } }), "elevenlabs_key_invalid"],
    [json(402, { detail: { status: "payment_required" } }), "elevenlabs_payment_required"],
    [json(429, { detail: { status: "too_many_concurrent_requests" } }), "elevenlabs_rate_limited"],
    [json(500, { detail: "boom" }), "elevenlabs_unavailable"],
    [json(422, { detail: [{ loc: ["body", "text"], msg: "field required" }] }), "elevenlabs_request_rejected"],
  ];
  for (const [response, code] of cases) {
    const { fetchImpl } = fakeFetch(() => response);
    const details = await expectError(createElevenlabsApiClient({ fetchImpl, authorize: async () => undefined }).textToSpeechWithTimestamps(KEY, timedRequest), code);
    assert.equal(details.outcome, "answered", code);
  }
  const { fetchImpl, calls } = fakeFetch(() => json(200, {}));
  const off = createElevenlabsApiClient({ fetchImpl, authorize: async () => { throw new (await import("@/lib/shared-domain")).DomainError({ code: "media_gateway_disabled", message: "off" }); } });
  await expectError(off.textToSpeechWithTimestamps(KEY, timedRequest), "media_gateway_disabled");
  assert.equal(calls.length, 0);
  const refused = createElevenlabsApiClient({
    fetchImpl: (async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    }) as typeof fetch,
    authorize: async () => undefined,
  });
  assert.equal((await expectError(refused.textToSpeechWithTimestamps(KEY, timedRequest), "elevenlabs_unavailable")).outcome, "not_sent");
});

test("BL-291 parseElevenlabsAlignment: absent for undefined / null; equal-length arrays accepted (snake or camel); any other length refused", () => {
  assert.deepEqual(parseElevenlabsAlignment(undefined), { absent: true });
  assert.deepEqual(parseElevenlabsAlignment(null), { absent: true });
  assert.ok("alignment" in parseElevenlabsAlignment(ALIGN));
  assert.ok("alignment" in parseElevenlabsAlignment({ characters: [], character_start_times_seconds: [], character_end_times_seconds: [] }));
  assert.ok("invalid" in parseElevenlabsAlignment({ characters: ["a", "b"], characterStartTimesSeconds: [0], characterEndTimesSeconds: [0.1, 0.2] }));
  assert.ok("invalid" in parseElevenlabsAlignment({ characters: "ab", character_start_times_seconds: [0, 0.1], character_end_times_seconds: [0.1, 0.2] }));
  assert.ok("invalid" in parseElevenlabsAlignment({ characters: [1], character_start_times_seconds: [0], character_end_times_seconds: [0.1] }));
  assert.ok("invalid" in parseElevenlabsAlignment({ characters: ["a"], character_start_times_seconds: [Number.NaN], character_end_times_seconds: [0.1] }));
  assert.ok("invalid" in parseElevenlabsAlignment("text"));
});
