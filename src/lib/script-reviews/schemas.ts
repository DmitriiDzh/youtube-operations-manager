import { z } from "zod";
import { hasControlCharacters, reviewTextSchema } from "@/lib/review-items";
import { SCRIPT_REVIEW_LIMITS, SHOT_ID_PATTERN } from "./contracts";

// BL-295 (ADR 0080, SCRIPT_SHOT_REVIEW_PLAN.md §2): what the Producer sends and what the owner's Web UI sends. Strict: an unknown
// field is refused, so a Producer submit can never carry a verdict or a send. The rules beyond the shape are the services'.

const channelId = z.string().min(1).max(64);
export const reviewIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/);
const key = z.string().regex(new RegExp(`^[A-Za-z0-9_.:-]{1,${SCRIPT_REVIEW_LIMITS.key}}$`));
const episodeId = z.string().regex(new RegExp(`^[A-Za-z0-9][A-Za-z0-9._-]{0,${SCRIPT_REVIEW_LIMITS.episodeId - 1}}$`));
const shotId = z.string().regex(SHOT_ID_PATTERN);

export const submitScriptReviewInputSchema = z
  .object({
    channelId,
    episodeId,
    source: z.object({ kind: z.enum(["shot_cards", "text"]), path: z.string().min(1).max(SCRIPT_REVIEW_LIMITS.sourcePath) }).strict(),
    title: reviewTextSchema(SCRIPT_REVIEW_LIMITS.title, false).optional(),
    note: reviewTextSchema(SCRIPT_REVIEW_LIMITS.reviewNote, true).optional(),
    requestId: key.optional(),
  })
  .strict();
export type SubmitScriptReviewInput = z.infer<typeof submitScriptReviewInputSchema>;

export const listScriptReviewsInputSchema = z
  .object({
    channelId,
    episodeId: episodeId.optional(),
    status: z.enum(["pending", "answered", "withdrawn"]).optional(),
    limit: z.number().int().min(1).max(SCRIPT_REVIEW_LIMITS.listMax).optional(),
  })
  .strict();

export const getScriptReviewInputSchema = z.object({ channelId, reviewId: reviewIdSchema, sceneId: shotId.optional() }).strict();
export const withdrawScriptReviewInputSchema = z.object({ channelId, reviewId: reviewIdSchema }).strict();

/**
 * The owner's marks (Web UI): per shot «ок» (no comment: «ок» means "no remarks"), «вернуть» (a comment required) or null (clear the
 * mark). `stamp` is the draft stamp the screen last saw (null with no marks yet); a save on another stamp is refused.
 */
export const saveScriptDraftInputSchema = z
  .object({
    stamp: z.string().max(40).nullable(),
    marks: z
      .array(
        z
          .object({ shotId, verdict: z.enum(["ok", "return"]).nullable(), comment: z.string().max(SCRIPT_REVIEW_LIMITS.comment).nullable().optional() })
          .strict()
          .superRefine((value, ctx) => {
            const comment = (value.comment ?? "").trim();
            if (value.verdict === "return" && !comment) ctx.addIssue({ code: "custom", path: ["comment"], message: "«вернуть» needs a comment" });
            if (value.verdict === "ok" && comment) ctx.addIssue({ code: "custom", path: ["comment"], message: "«ок» means no remarks: clear the comment or choose «вернуть»" });
            if (hasControlCharacters(comment, true)) ctx.addIssue({ code: "custom", path: ["comment"], message: "must not contain control characters" });
          })
      )
      .min(1)
      .max(SCRIPT_REVIEW_LIMITS.shots),
  })
  .strict();
export type SaveScriptDraftInput = z.infer<typeof saveScriptDraftInputSchema>;

/** «Отправить сцену» (`sceneIds`), «Одобрить сцену» (`sceneIds` + `approve: true`) or «Отправить серию» (`all: true`). */
export const sendScriptScenesInputSchema = z.union([
  z.object({ sceneIds: z.array(shotId).min(1).max(SCRIPT_REVIEW_LIMITS.shots), approve: z.literal(true).optional() }).strict(),
  z.object({ all: z.literal(true) }).strict(),
]);
export type SendScriptScenesInput = z.infer<typeof sendScriptScenesInputSchema>;
