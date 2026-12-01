import { rm } from "node:fs/promises";
import { runTool, runToolStream, type FfmpegTools, type RunTool } from "@/lib/ffmpeg-host";
import { FINGERPRINT_FORMAT_VERSION, MAX_PICTURE_FPS, PICTURE_HEIGHT, PICTURE_PIXELS, PICTURE_WIDTH, SOUND_SAMPLE_RATE, type FingerprintHeader } from "./contracts";
import { createFingerprintWriter } from "./file-format";
import { createSoundBandsAnalyzer } from "./sound-bands";

// BL-281 stage 1 (plan §3.3, §5.1): one video → one fingerprint file, through ffmpeg-host only (ADR 0036/0078 §7). Two streamed
// passes over the file, both at low priority: the sound (audio only, cheap) first, kept in memory (≈ 1.7 MB per hour), then the
// picture, streamed straight into the gzip file. Read-only on the video.

export type ExtractErrorCode = "no_video_stream" | "probe_failed" | "ffmpeg_failed" | "empty_picture";

export class FingerprintExtractError extends Error {
  readonly code: ExtractErrorCode;
  constructor(code: ExtractErrorCode, message: string) {
    super(message);
    this.name = "FingerprintExtractError";
    this.code = code;
  }
}

type StreamProbe = { frameRateArg: string; frameRate: number; hasSound: boolean; durationSeconds: number | null };

function rational(value: unknown): { arg: string; value: number } | null {
  if (typeof value !== "string") return null;
  const [num, den] = value.split("/").map(Number);
  if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) return null;
  return { arg: `${num}/${den}`, value: num / den };
}

/** Parses the probe this module asks for (exported for tests): the picture rate (the source's, at most 30), sound or not, duration. */
export function parseStreamProbe(json: string): StreamProbe | null {
  const data = JSON.parse(json) as { streams?: Array<{ codec_type?: string; r_frame_rate?: unknown; avg_frame_rate?: unknown }>; format?: { duration?: unknown } };
  const streams = data.streams ?? [];
  const video = streams.find((s) => s.codec_type === "video");
  if (!video) return null;
  const rate = rational(video.r_frame_rate) ?? rational(video.avg_frame_rate);
  if (!rate) return null;
  const capped = rate.value > MAX_PICTURE_FPS + 0.01 ? { arg: String(MAX_PICTURE_FPS), value: MAX_PICTURE_FPS } : rate;
  const duration = Number(data.format?.duration);
  return { frameRateArg: capped.arg, frameRate: capped.value, hasSound: streams.some((s) => s.codec_type === "audio"), durationSeconds: Number.isFinite(duration) && duration > 0 ? duration : null };
}

/** The ffmpeg arguments of the two passes (exported for tests). Hardware decoding only on the Mac; ffmpeg falls back to software. */
export function pictureArgs(videoPath: string, frameRateArg: string, platform: NodeJS.Platform): string[] {
  return [
    "-nostdin", "-hide_banner", "-v", "error",
    ...(platform === "darwin" ? ["-hwaccel", "videotoolbox"] : []),
    "-i", videoPath,
    "-map", "0:v:0", "-an", "-sn", "-dn",
    "-vf", `fps=${frameRateArg},scale=${PICTURE_WIDTH}:${PICTURE_HEIGHT}:flags=area,format=gray`,
    "-f", "rawvideo", "pipe:1",
  ];
}

export function soundArgs(videoPath: string): string[] {
  return ["-nostdin", "-hide_banner", "-v", "error", "-i", videoPath, "-map", "0:a:0", "-vn", "-sn", "-dn", "-ac", "1", "-ar", String(SOUND_SAMPLE_RATE), "-f", "s16le", "pipe:1"];
}

export type ExtractOptions = {
  tools: Pick<FfmpegTools, "ffmpegPath" | "ffprobePath">;
  videoPath: string;
  videoSha256: string;
  /** Written new (`wx`); removed again on any failure. */
  outPath: string;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
  run?: RunTool;
  /** Background priority (default true; tests turn it off so a busy computer does not stall them). */
  lowPriority?: boolean;
  /** Defaults: idle 120 s; total 15 min + the video's duration (real time; the M4 needs about a ninth of it). */
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
};

export type ExtractResult = { header: FingerprintHeader; pictureFrames: number; bytes: number; ms: { sound: number; picture: number } };

export async function extractFingerprint(options: ExtractOptions): Promise<ExtractResult> {
  const platform = options.platform ?? process.platform;
  let probe: StreamProbe | null;
  try {
    const out = await (options.run ?? runTool)(
      options.tools.ffprobePath,
      ["-v", "error", "-show_entries", "stream=codec_type,r_frame_rate,avg_frame_rate:format=duration", "-of", "json", options.videoPath],
      { timeoutMs: 60_000 }
    );
    probe = parseStreamProbe(out);
  } catch (error) {
    throw new FingerprintExtractError("probe_failed", error instanceof Error ? error.message.split(options.videoPath).join("<redacted>") : String(error));
  }
  if (!probe) throw new FingerprintExtractError("no_video_stream", "the file has no video stream with a frame rate");
  const idleTimeoutMs = options.idleTimeoutMs ?? 120_000;
  const totalTimeoutMs = options.totalTimeoutMs ?? 15 * 60_000 + Math.ceil((probe.durationSeconds ?? 3600) * 1000);
  const common = { signal: options.signal, lowPriority: options.lowPriority ?? true, idleTimeoutMs, totalTimeoutMs, platform, scrub: [options.videoPath] };
  const failed = (error: unknown): never => {
    if (error instanceof FingerprintExtractError) throw error;
    const code = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : "";
    const tail = error && typeof error === "object" && "stderrTail" in error ? String((error as { stderrTail: unknown }).stderrTail) : "";
    throw new FingerprintExtractError("ffmpeg_failed", [code, tail].filter(Boolean).join(": ") || "ffmpeg failed");
  };

  const t0 = Date.now();
  const analyzer = createSoundBandsAnalyzer();
  if (probe.hasSound) await runToolStream(options.tools.ffmpegPath, soundArgs(options.videoPath), { ...common, onStdout: (chunk) => analyzer.push(chunk) }).catch(failed);
  const sound = analyzer.finish();
  const t1 = Date.now();

  const header: FingerprintHeader = {
    formatVersion: FINGERPRINT_FORMAT_VERSION,
    videoSha256: options.videoSha256,
    frameRate: probe.frameRate,
    durationSeconds: probe.durationSeconds ?? 0,
    hasSound: probe.hasSound && sound.frames > 0,
    soundFrames: sound.frames,
  };
  const writer = createFingerprintWriter(options.outPath, header, sound.bands);
  try {
    await runToolStream(options.tools.ffmpegPath, pictureArgs(options.videoPath, probe.frameRateArg, platform), { ...common, onStdout: (chunk) => writer.writePicture(chunk) }).catch(failed);
    const pictureBytes = writer.pictureBytes();
    if (pictureBytes === 0 || pictureBytes % PICTURE_PIXELS !== 0) throw new FingerprintExtractError("empty_picture", `picture output of ${pictureBytes} bytes`);
    const bytes = await writer.close();
    return { header, pictureFrames: pictureBytes / PICTURE_PIXELS, bytes, ms: { sound: t1 - t0, picture: Date.now() - t1 } };
  } catch (error) {
    writer.abort();
    await rm(options.outPath, { force: true });
    throw error;
  }
}
