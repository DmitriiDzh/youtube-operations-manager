import { z } from "zod";
import { DRAFT_CHANNEL_ID_PATTERN } from "@/lib/channel-identity";
import { DRAFT_CHANNEL_LANGUAGE_MAX, DRAFT_CHANNEL_LANGUAGE_PATTERN, DRAFT_CHANNEL_TITLE_MAX } from "./contracts";

/** A draft's title: trimmed, 1–100 characters, no line breaks. */
export const draftChannelTitleSchema = z
  .string()
  .transform((value) => value.trim())
  .pipe(z.string().min(1, "title is required").max(DRAFT_CHANNEL_TITLE_MAX, `title is at most ${DRAFT_CHANNEL_TITLE_MAX} characters`).regex(/^[^\r\n]*$/, "title must be one line"));

export const createDraftChannelInputSchema = z.object({ title: draftChannelTitleSchema }).strict();

/** BL-290 (PRODUCER_DRAFT_CREATE_PLAN.md D9): a language tag such as `ja`, `es-419` or `zh-Hant`; never `English` or `en_US`. */
export const draftChannelLanguageSchema = z
  .string()
  .max(DRAFT_CHANNEL_LANGUAGE_MAX, `language is at most ${DRAFT_CHANNEL_LANGUAGE_MAX} characters`)
  .regex(DRAFT_CHANNEL_LANGUAGE_PATTERN, "language must be a BCP-47 tag such as ja or es-419");

/** BL-290: the origin's optional fields, checked before anything is stored (the Producer's path sets them). */
export const draftChannelOriginSchema = z
  .object({
    createdVia: z.string().min(1),
    createdBy: z.enum(["owner", "producer"]).optional(),
    workspaceFolder: z.string().min(1).max(255).regex(/^[^\u0000-\u001f\u007f/\\]*$/, "workspaceFolder must be a folder name").optional(),
    language: draftChannelLanguageSchema.optional(),
  })
  .strict();

export const renameDraftChannelInputSchema = z
  .object({ draftId: z.string().regex(DRAFT_CHANNEL_ID_PATTERN, "draftId must be a draft channel id"), title: draftChannelTitleSchema })
  .strict();
