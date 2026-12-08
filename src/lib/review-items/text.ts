import path from "node:path";
import { z } from "zod";

// BL-295 (SCRIPT_SHOT_REVIEW_PLAN.md §6, ADR 0080 decision 1): two rules the owner's review queues share, moved here from
// image-reviews (which re-exports them unchanged) so the script reviews use the same ones without importing another feature module
// (AGENTS.md §M): the image kinds a review frame may be, and "trimmed text, no control characters (a line break only where allowed)".

/** The image kinds a review image may be, by extension, with the format its header must have and the type the browser is told. */
export const REVIEW_IMAGE_FILE_TYPES: Readonly<Record<string, { format: "png" | "jpeg"; type: string }>> = Object.freeze({
  ".png": { format: "png", type: "image/png" },
  ".jpg": { format: "jpeg", type: "image/jpeg" },
  ".jpeg": { format: "jpeg", type: "image/jpeg" },
});

/** The image's kind by its extension (the format its header must have, the browser type), or null for anything else. */
export function reviewImageFileTypeOf(filePath: string): { format: "png" | "jpeg"; type: string } | null {
  return REVIEW_IMAGE_FILE_TYPES[path.extname(filePath).toLowerCase()] ?? null;
}

const CONTROL_WITH_BREAKS = /[\u0000-\u0009\u000b-\u001f\u007f]/;
const CONTROL_ANY = /[\u0000-\u001f\u007f]/;

/** Whether `value` holds a control character (a line break `\n` is allowed only when `allowLineBreaks`). */
export function hasControlCharacters(value: string, allowLineBreaks: boolean): boolean {
  return (allowLineBreaks ? CONTROL_WITH_BREAKS : CONTROL_ANY).test(value);
}

/** Trimmed, 1..`max` characters, no control characters (a line break is allowed when `allowLineBreaks`). */
export function reviewTextSchema(max: number, allowLineBreaks: boolean) {
  return z
    .string()
    .transform((value) => value.trim())
    .pipe(
      z
        .string()
        .min(1)
        .max(max)
        .refine((value) => !hasControlCharacters(value, allowLineBreaks), { message: "must not contain control characters" })
    );
}
