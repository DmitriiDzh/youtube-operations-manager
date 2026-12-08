import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { detectFfmpeg } from "@/lib/ffmpeg-host";
import { pcmToWav } from "@/lib/shared-audio";
import { probeVoiceAudio } from "./files";

// BL-296 (VOICE_CASTING_REVIEW_PLAN.md AC-VC-01/03): the real ffprobe reads a 2-second WAV as audio of 2 s, and a text file renamed
// .mp3 as no audio. Skipped on a computer without ffmpeg (the service's own tests cover the rules through the port).

test("AC-VC-01/03: ffprobe reads a real 2 s WAV as audio; a text file named .mp3 is not audio", async (t) => {
  if (!(await detectFfmpeg().catch(() => null))) return t.skip("no ffmpeg on this computer");
  const dir = await mkdtemp(path.join(tmpdir(), "voice-probe-"));
  const wav = path.join(dir, "two-seconds.wav");
  await writeFile(wav, pcmToWav(Buffer.alloc(2 * 16000 * 2), { sampleRateHz: 16000, channels: 1, bitsPerSample: 16 }));
  const probe = await probeVoiceAudio(wav);
  assert.equal(probe?.hasAudio, true);
  assert.ok(probe?.durationSeconds !== null && Math.abs((probe?.durationSeconds ?? 0) - 2) < 0.05, String(probe?.durationSeconds));
  const fake = path.join(dir, "fake.mp3");
  await writeFile(fake, "this is not audio");
  const bad = await probeVoiceAudio(fake);
  assert.ok(bad === null || bad.hasAudio === false);
});
