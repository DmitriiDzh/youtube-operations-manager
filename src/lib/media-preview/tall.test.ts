import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { createImagePreviewer, readImageInfo, type SharpFactory } from "@/lib/media-preview";
import { isTallImage, isWideStrip, TALL_IMAGE_RATIO, WIDE_STRIP_RATIO } from "./tall";

// BL-294 (owner TG 5443/5444; coordinator brief item 1): a Respawn storyboard page is one PNG per scene, 1980 px wide and 380 to
// 7 400 px tall. A page taller than twice its width is a "tall sheet": its grid tile shows its top part, readable, never a squashed
// miniature. Expected values by hand from that rule.

test("BL-294: an image is tall only when its height is more than twice its width; exactly 2x, wide or broken sizes are not", () => {
  assert.equal(TALL_IMAGE_RATIO, 2);
  assert.equal(isTallImage(1980, 7400), true, "the longest Respawn page");
  assert.equal(isTallImage(1980, 3961), true, "just over 2x");
  assert.equal(isTallImage(1980, 3960), false, "exactly 2x");
  assert.equal(isTallImage(1980, 380), false, "a one-row page is a wide strip");
  assert.equal(isTallImage(1920, 1080), false, "a landscape still");
  assert.equal(isTallImage(1080, 1920), false, "a portrait still (16:9 turned) is under 2x");
  for (const [w, h] of [
    [0, 100],
    [100, 0],
    [-10, 100],
    [Number.NaN, 100],
    [100, Number.POSITIVE_INFINITY],
  ]) {
    assert.equal(isTallImage(w, h), false, `${w}x${h}`);
  }
});

async function withImages(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), "ytm-tall-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A PNG `width` x `height`: red in its top 600 px, blue below (so the preview shows which part it took). */
async function page(file: string, width: number, height: number) {
  const top = Math.min(600, height);
  const red = await sharp({ create: { width, height: top, channels: 3, background: { r: 255, g: 0, b: 0 } } }).png().toBuffer();
  await sharp({ create: { width, height, channels: 3, background: { r: 0, g: 0, b: 255 } } })
    .composite([{ input: red, top: 0, left: 0 }])
    .png()
    .toFile(file);
}

const previewer = (tallTop: boolean) =>
  createImagePreviewer({
    loadSharp: async () => sharp as unknown as SharpFactory,
    stat: async (file) => {
      const s = await stat(file);
      return { size: s.size, mtimeMs: s.mtimeMs };
    },
    maxSide: 960,
    tallTop,
    now: () => Date.now() + 10_000,
  });

async function shapeAndCentre(bytes: Uint8Array | null) {
  assert.ok(bytes, "a preview is made");
  const image = sharp(Buffer.from(bytes));
  const meta = await image.metadata();
  const { data, info } = await image.raw().toBuffer({ resolveWithObject: true });
  const at = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * info.channels;
  return { format: meta.format, width: meta.width, height: meta.height, centre: data[at] > 128 && data[at + 2] < 128 ? "red" : data[at + 2] > 128 && data[at] < 128 ? "blue" : "other" };
}

test("BL-294: the large previewer gives a tall sheet's top part at 16:9, 960 px wide -- not a 257 x 960 strip", async () => {
  await withImages(async (dir) => {
    const file = path.join(dir, "SC-06.png");
    await page(file, 1980, 7400);
    // 960 x 540 (16:9); its centre is 278 px of the page from the top (540 / 2 / (960 / 1980)), inside the red top 600 px.
    assert.deepEqual(await shapeAndCentre(await previewer(true).preview(file)), { format: "jpeg", width: 960, height: 540, centre: "red" });
    // Without the option the same page is fitted inside 960 px as before: 1980 * 960 / 7400 = 256.9 -> 257 wide.
    const plain = await shapeAndCentre(await previewer(false).preview(file));
    assert.deepEqual([plain.width, plain.height], [257, 960]);
  });
});

test("BL-294: a narrow tall sheet is never enlarged; an image at exactly 2x and a landscape still are fitted as before", async () => {
  await withImages(async (dir) => {
    const narrow = path.join(dir, "narrow.png");
    await page(narrow, 500, 2000);
    // 500 wide (not enlarged to 960), 500 / (16 / 9) = 281.25 -> 281 high.
    assert.deepEqual(await shapeAndCentre(await previewer(true).preview(narrow)), { format: "jpeg", width: 500, height: 281, centre: "red" });
    const exactly = path.join(dir, "exactly.png");
    await page(exactly, 1000, 2000);
    const two = await shapeAndCentre(await previewer(true).preview(exactly));
    assert.deepEqual([two.width, two.height], [480, 960], "exactly 2x is not tall: fitted inside 960");
    const still = path.join(dir, "still.png");
    await page(still, 1920, 1080);
    const wide = await shapeAndCentre(await previewer(true).preview(still));
    assert.deepEqual([wide.width, wide.height], [960, 540]);
  });
});

test("BL-294 (review): a wide one-row strip is wider than twice its height; exactly 2x, a 16:9 still or broken sizes are not", () => {
  assert.equal(WIDE_STRIP_RATIO, 2);
  assert.equal(isWideStrip(1980, 380), true, "the shortest Respawn page");
  assert.equal(isWideStrip(1980, 989), true, "just over 2x");
  assert.equal(isWideStrip(1980, 990), false, "exactly 2x");
  assert.equal(isWideStrip(1920, 1080), false);
  assert.equal(isWideStrip(1980, 7400), false);
  for (const [w, h] of [
    [0, 100],
    [100, 0],
    [Number.NaN, 10],
  ]) {
    assert.equal(isWideStrip(w, h), false, `${w}x${h}`);
  }
});

test("BL-294 (review): an EXIF-turned page (orientation 6, stored 7400 x 1980) is read as shown -- 1980 x 7400, tall -- by the size probe and the previewer", async () => {
  await withImages(async (dir) => {
    const turned = path.join(dir, "turned.jpg");
    // Stored landscape, red on its left 600 px: turned 90° clockwise (orientation 6) that edge becomes the top.
    const red = await sharp({ create: { width: 600, height: 1980, channels: 3, background: { r: 255, g: 0, b: 0 } } }).png().toBuffer();
    await sharp({ create: { width: 7400, height: 1980, channels: 3, background: { r: 0, g: 0, b: 255 } } })
      .composite([{ input: red, top: 0, left: 0 }])
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toFile(turned);
    assert.deepEqual(await readImageInfo(turned), { format: "jpeg", width: 1980, height: 7400 });
    assert.deepEqual(await shapeAndCentre(await previewer(true).preview(turned)), { format: "jpeg", width: 960, height: 540, centre: "red" });
    // An unturned image keeps its stored size.
    const plain = path.join(dir, "plain.png");
    await page(plain, 1980, 7400);
    assert.deepEqual(await readImageInfo(plain), { format: "png", width: 1980, height: 7400 });
  });
});
