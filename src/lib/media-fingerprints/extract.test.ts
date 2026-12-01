import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { detectFfmpeg, runTool, type FfmpegTools } from "@/lib/ffmpeg-host";
import { compareFingerprints, extractFingerprint, parseStreamProbe, pictureArgs, readFingerprintFile, type ChangeSegment, type Fingerprint } from "./index";

// BL-281 stage 1 end to end (docs/roadmap/plans/REVIEW_CHANGES_PLAN.md §7 AC-RC-01..06, 33): small clips generated here with ffmpeg's
// own test sources (never real channel media), each variant re-encoded as a factory edit would be, then fingerprinted by
// `extractFingerprint` and compared. Expected places are stated by hand from the edit, on the new timeline. Skipped where this
// computer has no ffmpeg with libx264.
//
// The master: 60 s, 640×360 at 30 fps -- a moving test pattern over slowly changing gradients, a flat beige strip along the bottom
// (rows 260–359), and broadband sound (pink noise with a syllable-like envelope plus a gliding tone).

const HEX = "a".repeat(64);
let dir = "";
let tools: FfmpegTools | null = null;
let skip = "";
const prints = new Map<string, Fingerprint>();

const SRC = (seconds: number) => [
  "-f", "lavfi", "-i", `gradients=s=640x260:r=30:speed=0.03:nb_colors=4:seed=3:d=${seconds}`,
  "-f", "lavfi", "-i", "testsrc2=s=200x120:r=30",
  "-f", "lavfi", "-i", "anoisesrc=color=pink:amplitude=0.4:seed=7:r=48000",
  "-f", "lavfi", "-i", "aevalsrc=0.25*sin(2*PI*(300+200*sin(2*PI*0.5*t))*t):s=48000",
];
const SRC_GRAPH =
  "[0:v][1:v]overlay=x='20+400*abs(sin(t*0.3))':y='10+120*abs(sin(t*0.21))':shortest=1,pad=640:360:0:0:color=0xC8B496,format=yuv420p,setsar=1[v];" +
  "[2:a]volume='0.25+0.75*abs(sin(2*PI*2.3*t)*sin(2*PI*0.37*t))':eval=frame[n];[n][3:a]amix=inputs=2:normalize=0:duration=first,aformat=sample_rates=48000:channel_layouts=stereo[a]";
// Unrelated content for inserts and replacements: another pattern and other noise.
const OTHER = (seconds: number) => [
  "-f", "lavfi", "-i", `testsrc=s=640x360:r=30:d=${seconds}`,
  "-f", "lavfi", "-i", `anoisesrc=color=brown:amplitude=0.5:seed=99:r=48000:d=${seconds}`,
];
const ENC = ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-g", "30", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2"];

async function ff(args: string[]) {
  await runTool(tools!.ffmpegPath, ["-nostdin", "-hide_banner", "-v", "error", "-y", ...args], { timeoutMs: 120_000 });
}
const file = (name: string) => path.join(dir, `${name}.mp4`);
/** The master's video / audio between two times, as a filter chain on input 0. */
const v = (from: number, to: number, label: string) => `[0:v]trim=${from}:${to},setpts=PTS-STARTPTS[${label}]`;
const a = (from: number, to: number, label: string) => `[0:a]atrim=${from}:${to},asetpts=PTS-STARTPTS[${label}]`;
const ov = (from: number, to: number, label: string) => `[1:v]trim=${from}:${to},setpts=PTS-STARTPTS,format=yuv420p,setsar=1[${label}]`;
const oa = (from: number, to: number, label: string) => `[2:a]atrim=${from}:${to},asetpts=PTS-STARTPTS,aformat=sample_rates=48000:channel_layouts=stereo[${label}]`;

/** A variant of the master from a filter graph whose outputs are [v] and [a] (input 0 the master, 1–2 the other content). */
async function variant(name: string, graph: string) {
  await ff(["-i", file("master"), ...OTHER(10), "-filter_complex", graph, "-map", "[v]", "-map", "[a]", ...ENC, file(name)]);
}

async function fingerprint(name: string): Promise<Fingerprint> {
  const known = prints.get(name);
  if (known) return known;
  const out = path.join(dir, `${name}.fp1`);
  await extractFingerprint({ tools: tools!, videoPath: file(name), videoSha256: HEX, outPath: out, lowPriority: false });
  const { fingerprint: fp } = await readFingerprintFile(out);
  prints.set(name, fp);
  return fp;
}

async function diff(name: string): Promise<ChangeSegment[]> {
  const result = compareFingerprints(await fingerprint("master"), await fingerprint(name));
  assert.equal(result.status, "ok", JSON.stringify(result));
  return result.status === "ok" ? result.segments : [];
}

const near = (actual: number | undefined, expected: number, tolerance: number, label: string) =>
  assert.ok(actual !== undefined && Math.abs(actual - expected) <= tolerance, `${label}: ${actual} is not ${expected} ± ${tolerance}`);

before(async () => {
  tools = await detectFfmpeg();
  if (!tools) {
    skip = "ffmpeg is not installed here";
    return;
  }
  const encoders = await runTool(tools.ffmpegPath, ["-hide_banner", "-encoders"], { timeoutMs: 15_000 });
  if (!/\blibx264\b/.test(encoders)) {
    skip = "ffmpeg here has no libx264";
    return;
  }
  dir = await mkdtemp(path.join(os.tmpdir(), "media-fingerprints-"));
  await ff([...SRC(60), "-filter_complex", SRC_GRAPH, "-map", "[v]", "-map", "[a]", "-t", "60", ...ENC, file("master")]);
});

after(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

test("parseStreamProbe: the source rate as a fraction, capped at 30; sound or not; no video stream → null", () => {
  const probe = (streams: unknown[], duration = "61.5") => parseStreamProbe(JSON.stringify({ streams, format: { duration } }));
  assert.deepEqual(probe([{ codec_type: "video", r_frame_rate: "30000/1001" }, { codec_type: "audio" }]), { frameRateArg: "30000/1001", frameRate: 30000 / 1001, hasSound: true, durationSeconds: 61.5 });
  assert.deepEqual(probe([{ codec_type: "video", r_frame_rate: "60/1" }]), { frameRateArg: "30", frameRate: 30, hasSound: false, durationSeconds: 61.5 });
  assert.deepEqual(probe([{ codec_type: "video", r_frame_rate: "25/1" }], "N/A"), { frameRateArg: "25/1", frameRate: 25, hasSound: false, durationSeconds: null });
  assert.equal(probe([{ codec_type: "audio" }]), null);
});

test("pictureArgs: hardware decoding only on the Mac; 64×36 grey at the given rate, raw to stdout", () => {
  assert.ok(pictureArgs("/v.mp4", "30/1", "darwin").includes("videotoolbox"));
  assert.ok(!pictureArgs("/v.mp4", "30/1", "linux").includes("videotoolbox"));
  assert.ok(pictureArgs("/v.mp4", "25/1", "win32").includes("fps=25/1,scale=64:36:flags=area,format=gray"));
});

test("extract: one file per video -- 30 fps picture, 25 ms sound hops, its header; a missing input fails and leaves no file", async (t) => {
  if (skip) return t.skip(skip);
  const fp = await fingerprint("master");
  assert.equal(fp.frameRate, 30);
  near(fp.pictureFrames, 1800, 2, "picture frames");
  near(fp.soundFrames, 60 / 0.025, 8, "sound hops");
  assert.equal(fp.hasSound, true);
  near(fp.durationSeconds, 60, 0.1, "duration");
  assert.ok((await stat(path.join(dir, "master.fp1"))).size > 10_000);
  const missing = path.join(dir, "missing.fp1");
  await assert.rejects(extractFingerprint({ tools: tools!, videoPath: path.join(dir, "nope.mp4"), videoSha256: HEX, outPath: missing }));
  await assert.rejects(stat(missing));
});

test("AC-RC-01: the master re-encoded by another encoder at a lower bitrate → no segment", async (t) => {
  if (skip) return t.skip(skip);
  const encoders = await runTool(tools!.ffmpegPath, ["-hide_banner", "-encoders"], { timeoutMs: 15_000 });
  const video = /h264_videotoolbox/.test(encoders) ? ["-c:v", "h264_videotoolbox", "-b:v", "1500k"] : ["-c:v", "libx264", "-preset", "medium", "-crf", "28"];
  await ff(["-i", file("master"), ...video, "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k", file("reencoded")]);
  assert.deepEqual(await diff("reencoded"), []);
});

test("AC-RC-02: 3 s of other content inserted at the start → one change at 0–3, nothing else", async (t) => {
  if (skip) return t.skip(skip);
  await variant("insert3", `${ov(0, 3, "x")};${oa(0, 3, "y")};[x][y][0:v][0:a]concat=n=2:v=1:a=1[v][a]`);
  const segments = await diff("insert3");
  assert.equal(segments.length, 1, JSON.stringify(segments));
  near(segments[0].fromSeconds, 0, 0.1, "from");
  near(segments[0].toSeconds, 3, 0.3, "to");
});

test("AC-RC-02: 7 frames (0.233 s) of other content inserted at 20 s → one change at 20 s, ≈ 0.23 s inserted, nothing after", async (t) => {
  if (skip) return t.skip(skip);
  await variant("insert7", `${v(0, 20, "v1")};${a(0, 20, "a1")};${ov(0, 7 / 30, "x")};${oa(0, 7 / 30, "y")};${v(20, 60, "v2")};${a(20, 60, "a2")};[v1][a1][x][y][v2][a2]concat=n=3:v=1:a=1[v][a]`);
  const segments = await diff("insert7");
  assert.equal(segments.length, 1, JSON.stringify(segments));
  assert.ok(segments[0].fromSeconds >= 19 && segments[0].toSeconds <= 21.5, JSON.stringify(segments));
  near(segments[0].insertedSeconds, 0.233, 0.1, "insertedSeconds");
});

test("AC-RC-03: 4 s cut at 20 s → one timing change at 20 s with ≈ 4 s removed; nothing after it", async (t) => {
  if (skip) return t.skip(skip);
  await variant("cut4", `${v(0, 20, "v1")};${a(0, 20, "a1")};${v(24, 60, "v2")};${a(24, 60, "a2")};[v1][a1][v2][a2]concat=n=2:v=1:a=1[v][a]`);
  const segments = await diff("cut4");
  assert.equal(segments.length, 1, JSON.stringify(segments));
  assert.ok(segments[0].kinds.includes("timing"));
  assert.ok(segments[0].fromSeconds >= 19 && segments[0].toSeconds <= 21, JSON.stringify(segments));
  near(segments[0].removedSeconds, 4, 0.2, "removedSeconds");
});

test("AC-RC-04: picture replaced 30–35 s, sound kept → one picture segment of 5 ± 0.2 s", async (t) => {
  if (skip) return t.skip(skip);
  await variant("picture5", `${v(0, 30, "v1")};${ov(0, 5, "x")};${v(35, 60, "v2")};[v1][x][v2]concat=n=3:v=1:a=0[v];[0:a]anull[a]`);
  const segments = await diff("picture5");
  assert.equal(segments.length, 1, JSON.stringify(segments));
  assert.deepEqual(segments[0].kinds, ["picture"]);
  near(segments[0].fromSeconds, 30, 0.2, "from");
  near(segments[0].toSeconds, 35, 0.2, "to");
});

test("AC-RC-04: a 1 s sound effect swapped for another at 40–41 s, picture kept → one sound segment", async (t) => {
  if (skip) return t.skip(skip);
  await variant("sound1", `${a(0, 40, "a1")};${oa(0, 1, "y")};${a(41, 60, "a2")};[a1][y][a2]concat=n=3:v=0:a=1[a];[0:v]null[v]`);
  const segments = await diff("sound1");
  assert.equal(segments.length, 1, JSON.stringify(segments));
  assert.deepEqual(segments[0].kinds, ["sound"]);
  assert.ok(segments[0].fromSeconds >= 39.5 && segments[0].toSeconds <= 41.5, JSON.stringify(segments));
});

test("AC-RC-04: sound silenced 10–15 s, picture kept → one sound segment", async (t) => {
  if (skip) return t.skip(skip);
  await variant("silenced", `[0:a]volume=0:enable='between(t,10,15)'[a];[0:v]null[v]`);
  const segments = await diff("silenced");
  assert.equal(segments.length, 1, JSON.stringify(segments));
  assert.deepEqual(segments[0].kinds, ["sound"]);
  near(segments[0].fromSeconds, 10, 0.3, "from");
  near(segments[0].toSeconds, 15, 0.3, "to");
});

// AC-RC-05 at this clip's scale (640 px wide = 1/3 of 1080p; one fingerprint cell = 10×10 px here, 30×30 at 1080p): a box on the flat
// beige strip for 3 s. The plan's case (40×40 at 1080p ≙ 14×14 here, ≈ 20 levels, aligned with the cells as in the spike), and the two
// floors that hold whatever the alignment (AC-RC-05 as amended): ≥ 60×60 at ≥ 20 levels (≙ 20×20), ≥ 40×40 at ≥ 30 levels.
for (const box of [
  { name: "box14aligned", x: 300, y: 300, w: 14, color: "0xDCC8AA", label: "40×40 at 1080p, +20 levels, cell-aligned" },
  { name: "box20worst", x: 305, y: 305, w: 20, color: "0xDCC8AA", label: "60×60 at 1080p, +20 levels, worst alignment" },
  { name: "box14worst", x: 303, y: 303, w: 14, color: "0xE6D2B4", label: "40×40 at 1080p, +30 levels, worst alignment" },
]) {
  test(`AC-RC-05: a small box on a flat area for 3 s (${box.label}) → detected at 45–48 s ± 0.3 s`, async (t) => {
    if (skip) return t.skip(skip);
    await variant(box.name, `[0:v]drawbox=x=${box.x}:y=${box.y}:w=${box.w}:h=${box.w}:color=${box.color}:t=fill:enable='between(t,45,48)'[v];[0:a]anull[a]`);
    const segments = await diff(box.name);
    assert.equal(segments.length, 1, JSON.stringify(segments));
    assert.deepEqual(segments[0].kinds, ["picture"]);
    near(segments[0].fromSeconds, 45, 0.3, "from");
    near(segments[0].toSeconds, 48, 0.3, "to");
  });
}

test("AC-RC-06: the sound 60 ms later against the picture from 30 s on (a joint's padding) → no segment", async (t) => {
  if (skip) return t.skip(skip);
  await variant("shifted", `${a(0, 30, "a1")};${a(29.94, 59.94, "a2")};[a1][a2]concat=n=2:v=0:a=1[a];[0:v]null[v]`);
  assert.deepEqual(await diff("shifted"), []);
});

test("AC-RC-33: the ending trimmed by 5 s → a timing change at the new end with ≈ 5 s removed", async (t) => {
  if (skip) return t.skip(skip);
  await variant("trimmed", `${v(0, 55, "v")};${a(0, 55, "a")}`);
  const segments = await diff("trimmed");
  assert.equal(segments.length, 1, JSON.stringify(segments));
  near(segments[0].toSeconds, 55, 0.2, "to");
  near(segments[0].removedSeconds, 5, 0.3, "removedSeconds");
});
