import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createElevenlabsApiClient } from "./elevenlabs-api";
import { createGeminiApiClient } from "./gemini-api";

// BL-236 (owner, Telegram 2026-10-29 msg 3816: "designed voices only, no cloning anywhere"; R-0005 §4 legal line): no gateway child
// may expose a function that clones or replicates a voice from recorded audio, nor reach the providers' cloning endpoints.

// BL-302 (GD_VOICE_PLAN.md §7, ADR 0084 decision 6): ElevenLabs' reference now shows speech-to-speech ("voice changer") under
// `/v1/voice-changer/{voice_id}`; both paths, and a function named after either, are guarded.
const CLONE_NAME = /clone|replicat|voicesadd|addvoice|speechtospeech|voicechang|ivc|pvc/i;
const CLONE_ENDPOINT = /\/v1\/voices\/add|\/v1\/speech-to-speech|\/v1\/voice[-_]changer|voice-cloning|"replicated"|type:\s*"replicated"/;

test("the guard's patterns cover both speech-to-speech paths and their function names", () => {
  for (const sample of ["/v1/speech-to-speech/abc", "/v1/voice-changer/abc", "/v1/voice_changer/abc", "`${base}/v1/voice-changer/${id}`"]) assert.ok(CLONE_ENDPOINT.test(sample), sample);
  for (const name of ["speechToSpeech", "voiceChanger", "cloneVoice"]) assert.ok(CLONE_NAME.test(name), name);
  assert.ok(!CLONE_ENDPOINT.test("/v1/text-to-voice/design") && !CLONE_ENDPOINT.test("/v1/text-to-speech/abc"), "designing and speaking stay allowed");
});

test("the speech gateways expose no clone / replicate function", () => {
  const gemini = Object.keys(createGeminiApiClient({ fetchImpl: (async () => new Response()) as typeof fetch, authorize: async () => undefined }));
  const elevenlabs = Object.keys(createElevenlabsApiClient({ fetchImpl: (async () => new Response()) as typeof fetch, authorize: async () => undefined }));
  assert.deepEqual([...gemini, ...elevenlabs].filter((name) => CLONE_NAME.test(name)), []);
  assert.ok(gemini.includes("designVoice") && elevenlabs.includes("designVoice"), "designing from a description is what they offer");
});

test("no production source reaches a voice-cloning endpoint", async () => {
  async function list(dir: string): Promise<string[]> {
    const out: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...(await list(full)));
      else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.includes(".test.")) out.push(full);
    }
    return out;
  }
  const offenders: string[] = [];
  for (const file of await list(path.join(process.cwd(), "src"))) if (CLONE_ENDPOINT.test(await readFile(file, "utf8"))) offenders.push(path.relative(process.cwd(), file));
  assert.deepEqual(offenders, []);
});
