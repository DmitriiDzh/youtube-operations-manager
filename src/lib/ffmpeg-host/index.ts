import { execFile } from "node:child_process";
import { access, constants } from "node:fs/promises";
import path from "node:path";
import { keyframeProbeArgs, pickKeyframeAtOrBefore } from "./keyframes.mjs";

// ---------------------------------------------------------------------------
// BL-176 (docs/roadmap/plans/LIVE_STREAMS_PLAN.md §3.2, ADR 0036) -- the one place that finds ffmpeg/ffprobe on this
// computer, checks their features and runs them for a result. A shared leaf (AGENTS.md §M): the live-streams module uses
// it today; any later feature that needs ffmpeg uses it too, never its own `execFile("ffmpeg")`. Spawning the long-lived
// encoder is the live-streams helper's own job (it scrubs every line ffmpeg prints); this module only runs short probes.
// ---------------------------------------------------------------------------

export type FfmpegFeatures = { rtmps: boolean; h264Videotoolbox: boolean; libx264: boolean };
export type FfmpegTools = { ffmpegPath: string; ffprobePath: string; version: string; features: FfmpegFeatures };

export type MediaProbe = {
  durationSeconds: number | null;
  sizeBytes: number | null;
  /** BL-259: `rotation` -- the display rotation in degrees (a phone's 90 / -90 / 270 flag, from the rotate tag or the display
   * matrix), absent when none; width and height stay as stored (before rotation). */
  video: { codec: string; width: number | null; height: number | null; frameRate: number | null; rotation?: number } | null;
  audio: { codec: string; sampleRate: number | null; channels: number | null } | null;
  /** Number of audio and video streams (the encoder maps the first of each). */
  audioStreams: number;
  videoStreams: number;
};

/** Runs a program with arguments (never a shell) and returns its stdout. */
export type RunTool = (file: string, args: readonly string[], options: { timeoutMs: number }) => Promise<string>;

export const runTool: RunTool = (file, args, options) =>
  new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: options.timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });

/** Where Homebrew and the usual installers put ffmpeg on a Mac or Linux, tried after a configured path and before PATH. */
const COMMON_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];

/**
 * The two programs' file names and path rules on this platform. The Mac and Linux keep plain names and their install folders;
 * Windows needs `.exe`, its own separators, and a PATH entry may be quoted there.
 */
function platformFiles(platform: NodeJS.Platform) {
  return platform === "win32"
    ? { paths: path.win32, ffmpeg: "ffmpeg.exe", ffprobe: "ffprobe.exe", commonDirs: [] as string[], unquote: true }
    : { paths: path.posix, ffmpeg: "ffmpeg", ffprobe: "ffprobe", commonDirs: COMMON_DIRS, unquote: false };
}

async function isExecutable(file: string): Promise<boolean> {
  try {
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Parses `ffmpeg -protocols` and `ffmpeg -encoders` output into the three features the live streams need. */
export function parseFeatures(protocolsOutput: string, encodersOutput: string): FfmpegFeatures {
  const outputProtocols = protocolsOutput.split(/\r?\n/).reduce<{ inOutput: boolean; names: Set<string> }>(
    (acc, raw) => {
      const line = raw.trim();
      if (/^Output:/i.test(line)) return { inOutput: true, names: acc.names };
      if (/^Input:/i.test(line)) return { inOutput: false, names: acc.names };
      if (acc.inOutput && /^[a-z0-9_]+$/i.test(line)) acc.names.add(line.toLowerCase());
      return acc;
    },
    { inOutput: false, names: new Set<string>() }
  ).names;
  const encoders = new Set(
    encodersOutput
      .split(/\r?\n/)
      .map((line) => /^\s*[VAS][.A-Z]{5}\s+(\S+)/.exec(line)?.[1])
      .filter((name): name is string => Boolean(name))
  );
  return { rtmps: outputProtocols.has("rtmps"), h264Videotoolbox: encoders.has("h264_videotoolbox"), libx264: encoders.has("libx264") };
}

/**
 * Finds ffmpeg and ffprobe (the configured folder first, then the common install folders, then PATH; `ffmpeg.exe` and
 * `ffprobe.exe` on Windows) and reads their version and features. `null` when either tool is missing or does not run.
 */
export async function detectFfmpeg(
  options: {
    configuredDir?: string | null;
    pathEnv?: string;
    platform?: NodeJS.Platform;
    run?: RunTool;
    exists?: (file: string) => Promise<boolean>;
  } = {}
): Promise<FfmpegTools | null> {
  const run = options.run ?? runTool;
  const exists = options.exists ?? isExecutable;
  const files = platformFiles(options.platform ?? process.platform);
  const pathDirs = (options.pathEnv ?? process.env.PATH ?? "")
    .split(files.paths.delimiter)
    .map((dir) => (files.unquote ? dir.trim().replace(/^"(.*)"$/, "$1") : dir))
    .filter(Boolean);
  const dirs = [...(options.configuredDir ? [options.configuredDir] : []), ...files.commonDirs, ...pathDirs];
  for (const dir of [...new Set(dirs)]) {
    const ffmpegPath = files.paths.join(dir, files.ffmpeg);
    const ffprobePath = files.paths.join(dir, files.ffprobe);
    if (!(await exists(ffmpegPath)) || !(await exists(ffprobePath))) continue;
    try {
      const versionOutput = await run(ffmpegPath, ["-hide_banner", "-version"], { timeoutMs: 15_000 });
      const version = /ffmpeg version (\S+)/.exec(versionOutput)?.[1] ?? "unknown";
      const protocols = await run(ffmpegPath, ["-hide_banner", "-protocols"], { timeoutMs: 15_000 });
      const encoders = await run(ffmpegPath, ["-hide_banner", "-encoders"], { timeoutMs: 15_000 });
      return { ffmpegPath, ffprobePath, version, features: parseFeatures(protocols, encoders) };
    } catch {
      continue;
    }
  }
  return null;
}

function toNumber(value: unknown): number | null {
  if (value === undefined || value === null || value === "" || value === "N/A") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function frameRateOf(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const [num, den] = value.split("/").map(Number);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return null;
  return Math.round((num / den) * 1000) / 1000;
}

/** BL-259: the stream's display rotation in degrees (the rotate tag, else the display matrix side data); 0 when none. */
function rotationOf(stream: { tags?: { rotate?: unknown }; side_data_list?: Array<{ rotation?: unknown }> }): number {
  const tagged = toNumber(stream.tags?.rotate);
  if (tagged !== null) return tagged;
  for (const side of stream.side_data_list ?? []) {
    const value = toNumber(side.rotation);
    if (value !== null) return value;
  }
  return 0;
}

/** Parses `ffprobe -show_format -show_streams -of json` output. */
export function parseProbe(json: string): MediaProbe {
  const data = JSON.parse(json) as {
    format?: { duration?: unknown; size?: unknown };
    streams?: Array<{ codec_type?: string; codec_name?: string; width?: unknown; height?: unknown; r_frame_rate?: unknown; sample_rate?: unknown; channels?: unknown; tags?: { rotate?: unknown }; side_data_list?: Array<{ rotation?: unknown }> }>;
  };
  const streams = data.streams ?? [];
  const videos = streams.filter((s) => s.codec_type === "video");
  const audios = streams.filter((s) => s.codec_type === "audio");
  const v = videos[0];
  const a = audios[0];
  return {
    durationSeconds: toNumber(data.format?.duration),
    sizeBytes: toNumber(data.format?.size),
    video: v ? { codec: v.codec_name ?? "unknown", width: toNumber(v.width), height: toNumber(v.height), frameRate: frameRateOf(v.r_frame_rate), ...(rotationOf(v) !== 0 ? { rotation: rotationOf(v) } : {}) } : null,
    audio: a ? { codec: a.codec_name ?? "unknown", sampleRate: toNumber(a.sample_rate), channels: toNumber(a.channels) } : null,
    audioStreams: audios.length,
    videoStreams: videos.length,
  };
}

export async function probeMedia(tools: Pick<FfmpegTools, "ffprobePath">, file: string, run: RunTool = runTool): Promise<MediaProbe> {
  const output = await run(
    tools.ffprobePath,
    ["-v", "error", "-show_entries", "format=duration,size:stream=codec_type,codec_name,width,height,r_frame_rate,sample_rate,channels:stream_tags=rotate:stream_side_data=rotation", "-of", "json", file],
    { timeoutMs: 60_000 }
  );
  return parseProbe(output);
}

// The keyframe command and its parsing are shared with the live-stream encoder helper (a standalone node process).
export { keyframeProbeArgs, pickKeyframeAtOrBefore };

/**
 * The source keyframe at or before `offsetSeconds` (§3.6): a run whose `inpoint` is this time starts exactly there.
 * Looks back up to `windowSeconds`; `null` when none is found in it (the caller decides; never silently 0, which would
 * replay the file from its start).
 */
export async function keyframeAtOrBefore(
  tools: Pick<FfmpegTools, "ffprobePath">,
  file: string,
  offsetSeconds: number,
  options: { windowSeconds?: number; run?: RunTool } = {}
): Promise<number | null> {
  if (offsetSeconds <= 0) return 0;
  const output = await (options.run ?? runTool)(tools.ffprobePath, keyframeProbeArgs(file, offsetSeconds, options.windowSeconds ?? 30), { timeoutMs: 60_000 });
  return pickKeyframeAtOrBefore(output, offsetSeconds);
}

// BL-281 stage 1 (ADR 0078 §7): the long, streamed run (low priority, abort, idle and total timeouts, scrubbed stderr).
export { FfmpegStreamError, lowPriorityCommand, runToolStream, runningStreamCount, scrubStderr, STDERR_TAIL_LINES } from "./stream";
export type { FfmpegStreamErrorCode, RunStreamOptions } from "./stream";
