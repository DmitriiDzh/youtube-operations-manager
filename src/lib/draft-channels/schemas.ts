import { z } from "zod";
import { DRAFT_CHANNEL_ID_PATTERN } from "@/lib/channel-identity";
import { DRAFT_CHANNEL_TITLE_MAX } from "./contracts";

/** A draft's title: trimmed, 1–100 characters, no line breaks. */
export const draftChannelTitleSchema = z
  .string()
  .transform((value) => value.trim())
  .pipe(z.string().min(1, "title is required").max(DRAFT_CHANNEL_TITLE_MAX, `title is at most ${DRAFT_CHANNEL_TITLE_MAX} characters`).regex(/^[^\r\n]*$/, "title must be one line"));

export const createDraftChannelInputSchema = z.object({ title: draftChannelTitleSchema }).strict();

export const renameDraftChannelInputSchema = z
  .object({ draftId: z.string().regex(DRAFT_CHANNEL_ID_PATTERN, "draftId must be a draft channel id"), title: draftChannelTitleSchema })
  .strict();
