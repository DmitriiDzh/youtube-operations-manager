import { detectFfmpeg, probeMedia, type FfmpegTools } from "@/lib/ffmpeg-host";
import { DomainError, type AudioProbe } from "../contracts";

// BL-296 (ADR 0081): what ffprobe (the shared `ffmpeg-host`) reads of a voice variant. A cover-art video stream inside an mp3 / m4a is
// allowed; only an audio stream and its duration matter. No ffprobe on this computer refuses the submit (fail closed), and the
// detection is tried again on the next submit (ffmpeg may be installed meanwhile).

const FFMPEG_KEY = Symbol.for("ytom.voiceCastings.ffmpeg");
type Holder = typeof globalThis & { [FFMPEG_KEY]?: Promise<FfmpegTools | null> };
const holder = globalThis as Holder;

export async function probeVoiceAudio(absolutePath: string): Promise<AudioProbe | null> {
  const tools = await (holder[FFMPEG_KEY] ??= detectFfmpeg().catch(() => null));
  if (!tools) {
    holder[FFMPEG_KEY] = undefined;
    throw new DomainError({ code: "voice_casting_probe_unavailable", message: "This computer has no ffprobe to check the audio files (install ffmpeg)", details: {} });
  }
  const probe = await probeMedia(tools, absolutePath).catch(() => null);
  if (!probe) return null;
  return { hasAudio: probe.audioStreams > 0 && probe.audio !== null, durationSeconds: probe.durationSeconds };
}
