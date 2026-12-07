// ---------------------------------------------------------------------------
// BL-292 (docs/roadmap/plans/COMPETITOR_THUMBNAILS_PLAN.md D4, ADR 0019 amendment BL-292) -- the public thumbnail image of a
// YouTube video, by its id, from YouTube's own image host (`i.ytimg.com/vi/<id>/...`). Not a Data API call (no quota, no key,
// no OAuth), but a YouTube-family read, so it lives in this gateway (AGENTS.md §G, ADR 0007) behind the Data API reads toggle,
// the same toggle BL-255's thumbnail backup read uses. Callers import it only from the barrel.
//
// Fixed URLs built here from a validated id (never a URL from a caller), no redirects, a timeout, a byte cap enforced while
// reading, and a JPEG/WEBP signature check. A missing maxres image answers a non-200 status; the caller then gets hq.
// ---------------------------------------------------------------------------

import { DomainError } from "@/lib/shared-domain";
import { assertDataApiReadsAuthorized } from "./data-api";

/** A YouTube video id: 11 characters of the URL-safe base64 alphabet. Anything else never reaches a URL. */
export const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

export const THUMBNAIL_IMAGE_VARIANTS = ["maxres", "hq"] as const;
export type ThumbnailImageVariant = (typeof THUMBNAIL_IMAGE_VARIANTS)[number];

const VARIANT_FILE: Record<ThumbnailImageVariant, string> = { maxres: "maxresdefault.jpg", hq: "hqdefault.jpg" };

/** Defaults: a maxres JPEG is usually 50-400 KB. */
export const THUMBNAIL_IMAGE_DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
export const THUMBNAIL_IMAGE_DEFAULT_TIMEOUT_MS = 15_000;

export type ThumbnailImageFailure = "invalid_video_id" | "not_found" | "not_an_image" | "too_large" | "timeout" | "network_error" | "reads_disabled";

export type ThumbnailImageResult =
  | { ok: true; bytes: Buffer; type: "jpeg" | "webp"; variant: ThumbnailImageVariant }
  | { ok: false; error: ThumbnailImageFailure; detail?: string };

/** The fixed image URL of one variant; throws for an id that is not a video id (the caller validates first). */
export function publicThumbnailUrl(videoId: string, variant: ThumbnailImageVariant): string {
  if (!YOUTUBE_VIDEO_ID_RE.test(videoId)) throw new DomainError({ code: "invalid_video_id", message: `Not a YouTube video id: ${videoId}` });
  return `https://i.ytimg.com/vi/${videoId}/${VARIANT_FILE[variant]}`;
}

/** The image type by its first bytes: JPEG `FF D8 FF`, WEBP `RIFF....WEBP`; null for anything else. */
export function detectThumbnailImageType(bytes: Uint8Array): "jpeg" | "webp" | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  if (
    bytes.length >= 12 &&
    String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) === "RIFF" &&
    String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) === "WEBP"
  ) {
    return "webp";
  }
  return null;
}

/** The Data API reads toggle, for a caller that must refuse a whole batch before writing anything. Records one traffic count. */
export async function assertThumbnailImageReadsAuthorized(): Promise<void> {
  await assertDataApiReadsAuthorized();
}

type Attempt = { kind: "ok"; bytes: Buffer } | { kind: "status"; status: number } | { kind: "fail"; error: ThumbnailImageFailure; detail?: string };

async function readCapped(response: Response, maxBytes: number): Promise<Attempt> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return { kind: "fail", error: "too_large", detail: `${declared} bytes declared` };
  }
  if (!response.body) return { kind: "ok", bytes: Buffer.alloc(0) };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { kind: "fail", error: "too_large", detail: `over ${maxBytes} bytes` };
    }
    chunks.push(value);
  }
  return { kind: "ok", bytes: Buffer.concat(chunks) };
}

function isTimeout(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

async function attempt(url: string, options: { fetchImpl: typeof fetch; timeoutMs: number; maxBytes: number }): Promise<Attempt> {
  const signal = AbortSignal.timeout(options.timeoutMs);
  try {
    const response = await options.fetchImpl(url, { redirect: "error", signal });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      return { kind: "status", status: response.status };
    }
    return await readCapped(response, options.maxBytes);
  } catch (error) {
    if (isTimeout(error) || signal.aborted) return { kind: "fail", error: "timeout" };
    return { kind: "fail", error: "network_error", detail: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * One video's public thumbnail: maxres, else hq (each tried once; a non-200 answer moves on to the next variant). Never throws for
 * a failed image -- the answer names why (`ok: false`), so one image never fails a batch. A switched-off Data API reads toggle is
 * `reads_disabled` (counted as a blocked call, like every refused read).
 */
export async function fetchPublicVideoThumbnail(
  videoId: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number; maxBytes?: number } = {}
): Promise<ThumbnailImageResult> {
  if (!YOUTUBE_VIDEO_ID_RE.test(videoId)) return { ok: false, error: "invalid_video_id" };
  try {
    await assertDataApiReadsAuthorized();
  } catch {
    return { ok: false, error: "reads_disabled" };
  }
  const settings = {
    fetchImpl: options.fetchImpl ?? fetch,
    timeoutMs: options.timeoutMs ?? THUMBNAIL_IMAGE_DEFAULT_TIMEOUT_MS,
    maxBytes: options.maxBytes ?? THUMBNAIL_IMAGE_DEFAULT_MAX_BYTES,
  };
  let lastStatus: number | null = null;
  for (const variant of THUMBNAIL_IMAGE_VARIANTS) {
    const result = await attempt(publicThumbnailUrl(videoId, variant), settings);
    if (result.kind === "status") {
      lastStatus = result.status;
      continue;
    }
    if (result.kind === "fail") return { ok: false, error: result.error, ...(result.detail ? { detail: result.detail } : {}) };
    const type = detectThumbnailImageType(result.bytes);
    if (!type) return { ok: false, error: "not_an_image" };
    return { ok: true, bytes: result.bytes, type, variant };
  }
  return { ok: false, error: "not_found", ...(lastStatus !== null ? { detail: `HTTP ${lastStatus}` } : {}) };
}
