import { z } from "zod";
import { decisionTimedCommentsInputSchema, draftTimedCommentsInputSchema } from "@/lib/timed-comments/schemas";
import { CLIP_EPISODE_STAGES, episodeIdSchema, episodePairProblem } from "@/lib/review-items";
import { CLIP_REVIEW_LIMITS } from "./contracts";

// BL-241 (CLIP_REVIEWS_PLAN.md items 2-6): what the Producer sends and what the owner sends from the Web UI. Strict: an unknown field
// is refused, so a Producer submit can never carry a status or a decision (ADR 0061 §4). The rules beyond the shape are the services'.

const channelId = z.string().min(1).max(64);
export const clipIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/);
/** Trimmed, at least one character, no control characters (a line break is allowed in a note or comment). */
const text = (max: number, allowLineBreaks: boolean) =>
  z
    .string()
    .transform((value) => value.trim())
    .pipe(
      z
        .string()
        .min(1)
        .max(max)
        .refine((value) => !(allowLineBreaks ? /[\u0000-\u0009\u000b-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/).test(value), { message: "must not contain control characters" })
    );
const seconds = z.number().finite().min(0);

export const submitClipInputSchema = z
  .object({
    channelId,
    sceneId: text(CLIP_REVIEW_LIMITS.sceneId, false),
    clipPath: z.string().min(1).max(CLIP_REVIEW_LIMITS.clipPath),
    note: text(CLIP_REVIEW_LIMITS.note, true),
    startSec: seconds.optional(),
    endSec: seconds.optional(),
    /** BL-272 (ADR 0076): the approved master still image of the same channel the clip was made from. */
    approvedImageId: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/).optional(),
    // BL-297 (ADR 0082 §1): the episode and which of its two stages the clip serves (both or neither).
    episodeId: episodeIdSchema.optional(),
    episodeStage: z.enum(CLIP_EPISODE_STAGES).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const problem = episodePairProblem(value);
    if (problem) ctx.addIssue({ code: "custom", path: [value.episodeId === undefined ? "episodeId" : "episodeStage"], message: problem });
  });
export type SubmitClipInput = z.infer<typeof submitClipInputSchema>;

export const listClipsInputSchema = z
  .object({
    channelId,
    status: z.enum(["pending", "approved", "returned", "withdrawn"]).optional(),
    limit: z.number().int().min(1).max(CLIP_REVIEW_LIMITS.listMax).optional(),
  })
  .strict();

export const getClipInputSchema = z.object({ channelId, clipId: clipIdSchema }).strict();
export const withdrawClipInputSchema = z.object({ channelId, clipId: clipIdSchema }).strict();

/** BL-246: a staged upload's id (32 hex characters, made by this computer). */
export const uploadIdSchema = z.string().regex(/^[a-f0-9]{32}$/);

/** BL-246: the owner stages one file for his next decision on a clip (its pieces follow). */
export const stageAttachmentInputSchema = z
  .object({
    name: z.string().max(1000),
    type: z.string().max(200),
    size: z.number().int().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

/**
 * The owner's decision (Web UI): approve (a comment optional) or return (what to change: a comment, or since BL-293 comments at
 * moments of the clip).
 */
export const ownerClipDecisionInputSchema = z
  .object({
    action: z.enum(["approve", "return"]),
    comment: z.string().max(CLIP_REVIEW_LIMITS.comment).nullable().optional(),
    /** BL-246: staged uploads to attach, in order (the count is checked by the service: `clip_attachment_too_many`). */
    attachments: z.array(uploadIdSchema).max(100).optional(),
    /** BL-293 (CLIP_REVIEWS_PLAN.md item 24): the draft's comments at moments, sent with the decision as one batch. */
    timedComments: decisionTimedCommentsInputSchema.optional(),
    /**
     * BL-293: the draft this decision was made from -- its `updatedAt` as the screen last read it (null: it saw none). The stored draft
     * is removed only when it is that one; another one is refused (`clip_review_draft_changed`). Absent: the draft stays.
     */
    draftUpdatedAt: z.string().max(40).nullable().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.action === "return" && !(value.comment ?? "").trim() && (value.timedComments ?? []).length === 0) {
      ctx.addIssue({ code: "custom", path: ["comment"], message: "a return needs a comment or a comment at a moment" });
    }
  });

/** BL-293 (item 23): the owner's whole draft of comments at moments on one clip (replaced whole; [] removes it). */
export const clipReviewDraftInputSchema = z
  .object({
    /** The stored draft this one replaces (its `updatedAt`, null: none). Another stored draft is refused. Absent: no check. */
    baseUpdatedAt: z.string().max(40).nullable().optional(),
    comments: draftTimedCommentsInputSchema,
  })
  .strict();
export type OwnerClipDecisionInput = z.infer<typeof ownerClipDecisionInputSchema>;
