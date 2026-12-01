import { createWriteStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { createGzip, gunzip } from "node:zlib";
import { FINGERPRINT_FORMAT_VERSION, PICTURE_PIXELS, SOUND_BANDS, type Fingerprint, type FingerprintHeader } from "./contracts";

// BL-281 stage 1 (plan §5.2): a fingerprint body is one gzip file `<sha256>.fp1` -- never a database blob (the database and its five
// kept migration copies would carry ≈ 17 MB per hour of video). Inside the gzip:
//   8 bytes magic "YTMFP1\n\0" | u32 LE header length | header JSON (utf-8) | sound: soundFrames × 12 bytes | picture: the rest,
//   a whole number of 2304-byte frames.
// The picture is written last and streamed (its frame count is the remaining length), so an hour of frames never sits in memory
// while it is extracted.

const MAGIC = Buffer.from("YTMFP1\n\0", "latin1");
const gunzipAsync = promisify(gunzip);

export class FingerprintFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FingerprintFileError";
  }
}

/** Opens a gzip writer at `filePath` and writes the header and the sound; `writePicture` streams frames; `close` resolves the file size. */
export function createFingerprintWriter(filePath: string, header: FingerprintHeader, sound: Uint8Array) {
  if (sound.length !== header.soundFrames * SOUND_BANDS) throw new FingerprintFileError("sound length does not match the header");
  const gzip = createGzip({ level: 6 });
  const out = createWriteStream(filePath, { flags: "wx" });
  const done = new Promise<number>((resolve, reject) => {
    out.on("finish", () => resolve(out.bytesWritten));
    out.on("error", reject);
    gzip.on("error", reject);
  });
  // Swallow here; surfaced through `close`.
  done.catch(() => undefined);
  gzip.pipe(out);
  const json = Buffer.from(JSON.stringify(header), "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32LE(json.length, 0);
  gzip.write(Buffer.concat([MAGIC, length, json, Buffer.from(sound.buffer, sound.byteOffset, sound.length)]));
  let pictureBytes = 0;
  return {
    /** Resolves once gzip can take more (backpressure). */
    writePicture(chunk: Buffer): Promise<void> {
      pictureBytes += chunk.length;
      if (gzip.write(chunk)) return Promise.resolve();
      return new Promise((resolve) => gzip.once("drain", () => resolve()));
    },
    pictureBytes: () => pictureBytes,
    async close(): Promise<number> {
      gzip.end();
      return done;
    },
    abort(): void {
      gzip.destroy();
      out.destroy();
    },
  };
}

/** Decodes a fingerprint file; throws `FingerprintFileError` on anything that is not a whole v1 file. */
export function decodeFingerprint(raw: Buffer): { header: FingerprintHeader; fingerprint: Fingerprint } {
  if (raw.length < 12 || !raw.subarray(0, 8).equals(MAGIC)) throw new FingerprintFileError("not a fingerprint file");
  const headerLength = raw.readUInt32LE(8);
  if (12 + headerLength > raw.length) throw new FingerprintFileError("truncated header");
  let header: FingerprintHeader;
  try {
    header = JSON.parse(raw.subarray(12, 12 + headerLength).toString("utf8")) as FingerprintHeader;
  } catch {
    throw new FingerprintFileError("unreadable header");
  }
  if (header.formatVersion !== FINGERPRINT_FORMAT_VERSION) throw new FingerprintFileError(`format ${header.formatVersion} is not ${FINGERPRINT_FORMAT_VERSION}`);
  if (!(header.frameRate > 0) || !Number.isSafeInteger(header.soundFrames) || header.soundFrames < 0) throw new FingerprintFileError("invalid header");
  const soundStart = 12 + headerLength;
  const pictureStart = soundStart + header.soundFrames * SOUND_BANDS;
  if (pictureStart > raw.length) throw new FingerprintFileError("truncated sound");
  const pictureLength = raw.length - pictureStart;
  if (pictureLength % PICTURE_PIXELS !== 0) throw new FingerprintFileError("truncated picture");
  const pictureFrames = pictureLength / PICTURE_PIXELS;
  return {
    header,
    fingerprint: {
      formatVersion: header.formatVersion,
      frameRate: header.frameRate,
      sound: new Uint8Array(raw.buffer, raw.byteOffset + soundStart, header.soundFrames * SOUND_BANDS),
      soundFrames: header.soundFrames,
      hasSound: header.hasSound,
      picture: new Uint8Array(raw.buffer, raw.byteOffset + pictureStart, pictureLength),
      pictureFrames,
      durationSeconds: header.durationSeconds > 0 ? header.durationSeconds : pictureFrames / header.frameRate,
    },
  };
}

export async function readFingerprintFile(filePath: string): Promise<{ header: FingerprintHeader; fingerprint: Fingerprint }> {
  let raw: Buffer;
  try {
    raw = await gunzipAsync(await readFile(filePath));
  } catch (error) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT") throw error;
    throw new FingerprintFileError("not a gzip fingerprint file");
  }
  return decodeFingerprint(raw);
}
