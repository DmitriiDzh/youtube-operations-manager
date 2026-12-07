// BL-294 (owner TG 5443/5444): a "tall sheet" -- a storyboard page of one scene, 1980 px wide and up to ~7 400 px tall, with the
// shot ids printed on it. A grid tile shows its top part (never a squashed miniature) and the viewer fits its width with vertical
// scroll. Pure, with no Node imports: the server's large previewer and the browser's review panel both use this one rule.

/** An image is tall when its height is more than this many times its width (exactly 2× is not tall). */
export const TALL_IMAGE_RATIO = 2;

/** The shape of a tall image's grid preview: its top part at the grid tile's 16:9. */
export const TALL_PREVIEW_ASPECT = 16 / 9;

export function isTallImage(width: number, height: number): boolean {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return false;
  return height > TALL_IMAGE_RATIO * width;
}
