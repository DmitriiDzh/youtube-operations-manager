import { z } from "zod";
import { episodeIdSchema, hasControlCharacters, reviewTextSchema } from "@/lib/review-items";
import { VOICE_CASTING_LIMITS as L } from "./contracts";

// BL-296 (ADR 0081, VOICE_CASTING_REVIEW_PLAN.md §2): what the Producer sends and what the owner sends from the Web UI. Strict: an
// unknown field is refused, so a Producer submit can never carry a status or a pick. The rules beyond the shape are the services'.

const channelId = z.string().min(1).max(64);
export const castingIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/);
export const variantIdSchema = z.string().regex(/^v[1-9]$/);
/** The Producer's request key: letters, digits and `_ - . :`. */
const key = z.string().regex(new RegExp(`^[A-Za-z0-9_.:-]{1,${L.key}}$`));
/** Trimmed, at least one character, no control characters (a line break only where allowed) -- the shared review rule. */
const text = (max: number, allowLineBreaks: boolean) => reviewTextSchema(max, allowLineBreaks);

const variantSchema = z
  .object({
    audioPath: z.string().min(1).max(L.audioPath),
    label: text(L.label, false).optional(),
    text: text(L.variantText, true).optional(),
    note: text(L.variantNote, true).optional(),
  })
  .strict();

export const submitCastingInputSchema = z
  .object({
    channelId,
    character: text(L.character, false),
    testText: text(L.testText, true).optional(),
    note: text(L.note, true).optional(),
    variants: z.array(variantSchema).min(L.minVariants).max(L.maxVariants),
    requestId: key.optional(),
    /** BL-297 (ADR 0082 §1): the episode the casting belongs to (stage 5 of the episode view). */
    episodeId: episodeIdSchema.optional(),
  })
  .strict();
export type SubmitCastingInput = z.infer<typeof submitCastingInputSchema>;

export const listCastingsInputSchema = z
  .object({
    channelId,
    status: z.enum(["pending", "picked", "returned", "withdrawn"]).optional(),
    character: text(L.character, false).optional(),
    limit: z.number().int().min(1).max(L.listMax).optional(),
  })
  .strict();

export const getCastingInputSchema = z.object({ channelId, castingId: castingIdSchema }).strict();
export const withdrawCastingInputSchema = z.object({ channelId, castingId: castingIdSchema }).strict();

const ownerComment = z
  .string()
  .max(L.comment)
  .refine((value) => !hasControlCharacters(value, true), { message: "must not contain control characters" });

/**
 * The owner's answer (Web UI): pick exactly one variant (a comment optional) or return the casting -- none fits -- with a comment
 * saying what to change (required).
 */
export const ownerCastingDecisionInputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("pick"), variantId: variantIdSchema, comment: ownerComment.nullable().optional() }).strict(),
  z
    .object({ action: z.literal("return"), comment: ownerComment })
    .strict()
    .refine((value) => value.comment.trim().length > 0, { path: ["comment"], message: "return needs a comment: what to change" }),
]);
export type OwnerCastingDecisionInput = z.infer<typeof ownerCastingDecisionInputSchema>;
