// ---------------------------------------------------------------------------
// BL-299 (FO-REQ-0071): an image's format and pixel size read from its own header bytes -- PNG (IHDR), JPEG (the first SOFn
// frame header, turned by its EXIF orientation) and WebP (VP8 / VP8L / VP8X). Pure, no decoding, no dependency. A shared module
// (AGENTS.md §M): it knows nothing about who asks. Anything it cannot read gives null -- never a guess.
//
// `channel-branding/draft.ts` keeps its own older PNG/JPEG reader (it also refuses EXIF-rotated banners on purpose); moving it
// here is a separate change, not part of BL-299.
// ---------------------------------------------------------------------------

export type ImageHeaderFormat = "png" | "jpeg" | "webp";

export type ImageHeader = {
  format: ImageHeaderFormat;
  /** The size as displayed: for a JPEG whose EXIF orientation is 5-8 (a quarter turn), the stored width and height swapped. */
  width: number;
  height: number;
  /** The EXIF orientation (1-8) of a JPEG that carries one; null otherwise. */
  orientation: number | null;
};

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function isPng(bytes: Uint8Array): boolean {
  return bytes.length >= 8 && PNG_SIGNATURE.every((byte, i) => bytes[i] === byte);
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return start + length <= bytes.length ? String.fromCharCode(...bytes.subarray(start, start + length)) : "";
}

function pngHeader(bytes: Uint8Array): ImageHeader | null {
  if (bytes.length < 24 || ascii(bytes, 12, 4) !== "IHDR") return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width > 0 && height > 0 ? { format: "png", width, height, orientation: null } : null;
}

/** The orientation tag (0x0112) of an APP1 `Exif\0\0` segment's first IFD; null when absent or unreadable. */
function exifOrientation(bytes: Uint8Array, start: number, end: number): number | null {
  if (ascii(bytes, start, 6) !== "Exif\0\0") return null;
  const tiff = start + 6;
  if (tiff + 8 > end) return null;
  const order = ascii(bytes, tiff, 2);
  if (order !== "II" && order !== "MM") return null;
  const little = order === "II";
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at: number) => view.getUint16(at, little);
  const u32 = (at: number) => view.getUint32(at, little);
  const ifd = tiff + u32(tiff + 4);
  if (ifd + 2 > end) return null;
  const entries = u16(ifd);
  for (let i = 0; i < entries; i += 1) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > end) return null;
    if (u16(entry) === 0x0112) {
      const value = u16(entry + 8);
      return value >= 1 && value <= 8 ? value : null;
    }
  }
  return null;
}

function jpegHeader(bytes: Uint8Array): ImageHeader | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let orientation: number | null = null;
  let i = 2;
  while (i + 3 < bytes.length) {
    if (bytes[i] !== 0xff) return null;
    const marker = bytes[i + 1];
    if (marker === 0xff) {
      i += 1; // fill byte
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2; // no length
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null; // end of image or start of scan before any frame header
    const length = (bytes[i + 2] << 8) | bytes[i + 3];
    if (length < 2) return null;
    if (marker === 0xe1 && orientation === null) orientation = exifOrientation(bytes, i + 4, Math.min(bytes.length, i + 2 + length));
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      if (i + 8 >= bytes.length) return null;
      const height = (bytes[i + 5] << 8) | bytes[i + 6];
      const width = (bytes[i + 7] << 8) | bytes[i + 8];
      if (width <= 0 || height <= 0) return null;
      const turned = orientation !== null && orientation >= 5;
      return { format: "jpeg", width: turned ? height : width, height: turned ? width : height, orientation };
    }
    i += 2 + length;
  }
  return null;
}

function webpHeader(bytes: Uint8Array): ImageHeader | null {
  if (ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WEBP") return null;
  const chunk = ascii(bytes, 12, 4);
  const at = (n: number) => bytes[n] ?? 0;
  if (chunk === "VP8 " && bytes.length >= 30) {
    // Key frame start code 9d 01 2a, then 14-bit width and height.
    if (at(23) !== 0x9d || at(24) !== 0x01 || at(25) !== 0x2a) return null;
    const width = (at(26) | (at(27) << 8)) & 0x3fff;
    const height = (at(28) | (at(29) << 8)) & 0x3fff;
    return width > 0 && height > 0 ? { format: "webp", width, height, orientation: null } : null;
  }
  if (chunk === "VP8L" && bytes.length >= 25) {
    if (at(20) !== 0x2f) return null;
    const bits = at(21) | (at(22) << 8) | (at(23) << 16) | (at(24) << 24);
    return { format: "webp", width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, orientation: null };
  }
  if (chunk === "VP8X" && bytes.length >= 30) {
    const width = 1 + (at(24) | (at(25) << 8) | (at(26) << 16));
    const height = 1 + (at(27) | (at(28) << 8) | (at(29) << 16));
    return { format: "webp", width, height, orientation: null };
  }
  return null;
}

/** The format and displayed size from the header bytes, or null when they are not a PNG, JPEG or WebP header this can read. */
export function readImageHeader(bytes: Uint8Array): ImageHeader | null {
  if (isPng(bytes)) return pngHeader(bytes);
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) return jpegHeader(bytes);
  if (ascii(bytes, 0, 4) === "RIFF") return webpHeader(bytes);
  return null;
}
