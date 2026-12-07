import { cachedForFile, statFileStamp, type FileStamp, type FileValueStore } from "@/lib/file-fingerprint";
import { isTallImage, TALL_PREVIEW_ASPECT } from "./tall";

export { isTallImage, TALL_IMAGE_RATIO, TALL_PREVIEW_ASPECT } from "./tall";

// ---------------------------------------------------------------------------
// BL-175 (FO-REQ-0018 §B, docs/roadmap/plans/VISUAL_REVIEW_PLAN.md §2.7): small JPEG previews of images for the review grid,
// made with `sharp` (Next.js installs it; a direct dependency since BL-175) and kept in memory only. A shared module: it knows
// nothing about plans -- the caller resolves and proves the file first. Any failure gives null and the caller sends the original.
// ---------------------------------------------------------------------------

/** The longest side of a preview, in pixels (a grid cell at 2x density). */
export const PREVIEW_MAX_SIDE = 480;
/** How many previews the memory cache keeps (about 30-60 KB each). */
export const PREVIEW_CACHE_ENTRIES = 300;
/** sharp's own guard against decompression bombs (its default: 16383 x 16383). */
const LIMIT_INPUT_PIXELS = 268_402_689;

type SharpPipeline = {
  rotate(): SharpPipeline;
  resize(options: { width: number; height: number; fit: "inside"; withoutEnlargement: boolean } | { width: number; height: number; fit: "cover"; position: "top" }): SharpPipeline;
  /** The header's size (before the EXIF rotation); used only by a previewer with `tallTop`. */
  metadata?(): Promise<{ width?: number; height?: number; orientation?: number }>;
  jpeg(options: { quality: number }): SharpPipeline;
  toBuffer(): Promise<Uint8Array>;
};
export type SharpFactory = (input: string, options: { failOn: "none"; limitInputPixels: number }) => SharpPipeline;

export type ImagePreviewerDeps = {
  /** Loads `sharp`; null when it cannot be loaded here (then every preview is null). */
  loadSharp(): Promise<SharpFactory | null>;
  /** The file's stamp (`file-fingerprint`): size and mtime at least; production also gives ctime, inode and device. */
  stat(path: string): Promise<FileStamp>;
  /** The clock for the cache's 2 s rule (absent: the system clock). */
  now?(): number;
  maxSide?: number;
  entries?: number;
  /**
   * BL-294: a tall image (`isTallImage`) becomes its top part at 16:9, at most `maxSide` wide (never enlarged) -- readable in a grid
   * tile instead of a narrow squashed strip. Any other image is fitted inside `maxSide` as usual. Off by default.
   */
  tallTop?: boolean;
};

export function createImagePreviewer(deps: ImagePreviewerDeps) {
  const maxSide = deps.maxSide ?? PREVIEW_MAX_SIDE;
  const entries = deps.entries ?? PREVIEW_CACHE_ENTRIES;
  const now = deps.now ?? (() => Date.now());
  const cache = new Map<string, Uint8Array>();
  // Least recently used first out: a hit moves the entry to the end.
  const store: FileValueStore<Uint8Array> = {
    get(key) {
      const hit = cache.get(key);
      if (hit) {
        cache.delete(key);
        cache.set(key, hit);
      }
      return hit;
    },
    set(key, value) {
      cache.set(key, value);
      while (cache.size > entries) cache.delete(cache.keys().next().value as string);
    },
  };
  return {
    /** A JPEG no larger than `maxSide` on either side, or null (unreadable, not an image `sharp` decodes, no `sharp`). */
    async preview(path: string): Promise<Uint8Array | null> {
      try {
        // The same file again (same stamp) is the same preview; a rewritten file gets a new one. BL-277: the owner approves an image
        // review from the large preview, so the shared `file-fingerprint` rule applies (a file changed in the last 2 s -- whole-second
        // mtimes on HFS+ -- or replaced by a rename is never served from the cache).
        return await cachedForFile({
          store,
          scope: path,
          stamp: await deps.stat(path),
          restat: () => deps.stat(path), // a file changed while it was resized is not kept
          now,
          compute: async () => {
            const sharp = await deps.loadSharp();
            if (!sharp) throw new Error("sharp is not available"); // null to the caller, nothing cached
            if (deps.tallTop) {
              const meta = await sharp(path, { failOn: "none", limitInputPixels: LIMIT_INPUT_PIXELS }).metadata?.();
              // EXIF orientations 5-8 turn the picture a quarter: its shown width is the header's height.
              const turned = (meta?.orientation ?? 1) >= 5;
              const width = (turned ? meta?.height : meta?.width) ?? 0;
              const height = (turned ? meta?.width : meta?.height) ?? 0;
              if (isTallImage(width, height)) {
                const topWidth = Math.min(maxSide, width);
                return sharp(path, { failOn: "none", limitInputPixels: LIMIT_INPUT_PIXELS })
                  .rotate()
                  .resize({ width: topWidth, height: Math.max(1, Math.round(topWidth / TALL_PREVIEW_ASPECT)), fit: "cover", position: "top" })
                  .jpeg({ quality: 80 })
                  .toBuffer();
              }
            }
            return sharp(path, { failOn: "none", limitInputPixels: LIMIT_INPUT_PIXELS })
              .rotate()
              .resize({ width: maxSide, height: maxSide, fit: "inside", withoutEnlargement: true })
              .jpeg({ quality: 80 })
              .toBuffer();
          },
        });
      } catch {
        return null;
      }
    },
  };
}

export type ImagePreviewer = ReturnType<typeof createImagePreviewer>;

const PRODUCTION_KEY = Symbol.for("youtube-operations-manager.media-preview");

async function loadSharpForProduction(): Promise<SharpFactory | null> {
  try {
    const mod = (await import("sharp")) as unknown as { default?: SharpFactory } & SharpFactory;
    return (mod.default ?? mod) as SharpFactory;
  } catch {
    return null;
  }
}

const statForProduction = statFileStamp;

/** The process's previewer (one cache per server process). */
export function createImagePreviewerForProduction(): ImagePreviewer {
  const holder = globalThis as unknown as Record<symbol, ImagePreviewer | undefined>;
  return (holder[PRODUCTION_KEY] ??= createImagePreviewer({ loadSharp: loadSharpForProduction, stat: statForProduction }));
}

/** BL-272 (ADR 0076): the longest side of a large grid preview (a 1920×1080 still shown about 480 px wide, at 2x density). */
export const LARGE_PREVIEW_MAX_SIDE = 960;
/** How many large previews the memory cache keeps (about 100-150 KB each). */
const LARGE_PREVIEW_CACHE_ENTRIES = 120;
const LARGE_PRODUCTION_KEY = Symbol.for("youtube-operations-manager.media-preview.large");

/** BL-272: the process's previewer of large grid thumbnails (its own cache, so the small previews keep theirs); BL-294: a tall sheet's top part. */
export function createLargeImagePreviewerForProduction(): ImagePreviewer {
  const holder = globalThis as unknown as Record<symbol, ImagePreviewer | undefined>;
  return (holder[LARGE_PRODUCTION_KEY] ??= createImagePreviewer({ loadSharp: loadSharpForProduction, stat: statForProduction, maxSide: LARGE_PREVIEW_MAX_SIDE, entries: LARGE_PREVIEW_CACHE_ENTRIES, tallTop: true }));
}

/** BL-272: an image's real format and size as `sharp` reads its header (not its extension); null when it is not an image here. */
export async function readImageInfo(path: string): Promise<{ format: string; width: number; height: number } | null> {
  try {
    const sharp = (await loadSharpForProduction()) as unknown as ((input: string, options: { failOn: "none"; limitInputPixels: number }) => { metadata(): Promise<{ format?: string; width?: number; height?: number; orientation?: number }> }) | null;
    if (!sharp) return null;
    const meta = await sharp(path, { failOn: "none", limitInputPixels: LIMIT_INPUT_PIXELS }).metadata();
    if (!meta.format || !meta.width || !meta.height) return null;
    // BL-294: the size as the picture is shown -- EXIF orientations 5-8 turn it a quarter (the same swap as the large previewer's
    // tall check), so the browser's tall rule sees the same shape the preview was made from.
    const turned = (meta.orientation ?? 1) >= 5;
    return { format: meta.format, width: turned ? meta.height : meta.width, height: turned ? meta.width : meta.height };
  } catch {
    return null;
  }
}
