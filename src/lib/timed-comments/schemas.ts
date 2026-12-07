import { z } from "zod";
import { DRAFT_COMMENT_ID, TIMED_COMMENT_CONTROL, TIMED_COMMENT_LIMITS } from "./index";

// BL-293 (CLIP_REVIEWS_PLAN.md item 22; moved from package-reviews' schemas.ts, owner TG 4817 AC-TC-01/03): what a review screen sends
// for its comments at moments. Kept apart from `./index` so a client component importing the rules does not pull in zod.

/** Owner TG 4817 (AC-TC-01): one comment at a moment of the video -- seconds and a one-line text. */
export const timedCommentInputSchema = z
  .object({
    atSeconds: z.number().finite().min(0).max(TIMED_COMMENT_LIMITS.maxSeconds),
    text: z
      .string()
      .max(TIMED_COMMENT_LIMITS.text)
      .refine((value) => value.trim().length > 0, "a timed comment needs a text")
      .refine((value) => !TIMED_COMMENT_CONTROL.test(value), "one line without control characters"),
  })
  .strict();

/** The comments of a draft (replaced whole; [] clears it): each with the screen's id, unique, at most the limit. */
export const draftTimedCommentsInputSchema = z
  .array(timedCommentInputSchema.extend({ id: z.string().regex(DRAFT_COMMENT_ID) }).strict())
  .max(TIMED_COMMENT_LIMITS.count)
  .refine((list) => new Set(list.map((c) => c.id)).size === list.length, "comment ids must be unique");

/** The comments sent with a decision, as one batch. */
export const decisionTimedCommentsInputSchema = z.array(timedCommentInputSchema).max(TIMED_COMMENT_LIMITS.count);
