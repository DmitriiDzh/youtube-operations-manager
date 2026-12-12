import assert from "node:assert/strict";
import test from "node:test";
import { isPng, readImageHeader } from "./index";

// BL-299: header layouts from the formats' own specifications -- PNG (signature, then the IHDR chunk: width and height as 32-bit
// big-endian at bytes 16 and 20), JPEG (SOI FFD8, segments, the SOFn frame header: precision, height, width), EXIF (APP1
// "Exif\0\0", a TIFF header, IFD0 tag 0x0112 Orientation: 5-8 are quarter turns), WebP (RIFF....WEBP, then VP8 / VP8L / VP8X).
// The bytes are written by hand here, never produced by the code under test.

function png(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12, "ascii");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

const sof0 = (width: number, height: number) => [0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0];

/** APP1 with a big-endian TIFF header and one IFD0 entry: Orientation (0x0112, SHORT, count 1) = `orientation`. */
function exifApp1(orientation: number): number[] {
  const tiff = [0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, 0x00, 0x01, 0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00];
  const payload = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00, ...tiff];
  const length = payload.length + 2;
  return [0xff, 0xe1, length >> 8, length & 0xff, ...payload];
}

test("PNG: the IHDR width and height", () => {
  assert.deepEqual(readImageHeader(png(1024, 768)), { format: "png", width: 1024, height: 768, orientation: null });
  assert.equal(isPng(png(1, 1)), true);
  assert.equal(isPng(Buffer.from([0xff, 0xd8])), false);
});

test("JPEG: the frame header's size; an APP0 segment before it is skipped", () => {
  const app0 = [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00];
  assert.deepEqual(readImageHeader(Buffer.from([0xff, 0xd8, ...app0, ...sof0(800, 600), 0xff, 0xd9])), { format: "jpeg", width: 800, height: 600, orientation: null });
});

test("JPEG: EXIF orientation 6 (a quarter turn) swaps the displayed size; orientation 3 (half turn) does not", () => {
  assert.deepEqual(readImageHeader(Buffer.from([0xff, 0xd8, ...exifApp1(6), ...sof0(800, 600)])), { format: "jpeg", width: 600, height: 800, orientation: 6 });
  assert.deepEqual(readImageHeader(Buffer.from([0xff, 0xd8, ...exifApp1(3), ...sof0(800, 600)])), { format: "jpeg", width: 800, height: 600, orientation: 3 });
});

test("WebP: VP8X canvas, VP8L and lossy VP8 sizes", () => {
  const riff = (chunk: string, body: number[]) => Buffer.from([...Buffer.from("RIFF"), 0, 0, 0, 0, ...Buffer.from("WEBP"), ...Buffer.from(chunk), 0, 0, 0, 0, ...body]);
  // VP8X: flags (4 bytes), then canvas width - 1 and height - 1 as 24-bit little-endian: 1920 x 1080.
  assert.deepEqual(readImageHeader(riff("VP8X", [0, 0, 0, 0, 0x7f, 0x07, 0x00, 0x37, 0x04, 0x00])), { format: "webp", width: 1920, height: 1080, orientation: null });
  // VP8L: signature 0x2f, then 14 bits width - 1 and 14 bits height - 1: 100 x 50 → 99 | (49 << 14).
  const bits = 99 | (49 << 14);
  assert.deepEqual(readImageHeader(riff("VP8L", [0x2f, bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff, (bits >> 24) & 0xff])), { format: "webp", width: 100, height: 50, orientation: null });
  // VP8: frame tag (3 bytes), start code 9d 01 2a, then 14-bit width and height little-endian: 640 x 480.
  assert.deepEqual(readImageHeader(riff("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, 0x80, 0x02, 0xe0, 0x01])), { format: "webp", width: 640, height: 480, orientation: null });
});

test("anything else, or a cut-off header, is null -- never a guess", () => {
  assert.equal(readImageHeader(Buffer.from("GIF89a")), null);
  assert.equal(readImageHeader(Buffer.from("REF")), null);
  assert.equal(readImageHeader(png(1024, 768).subarray(0, 20)), null);
  assert.equal(readImageHeader(Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02])), null);
  assert.equal(readImageHeader(png(0, 768)), null);
});
