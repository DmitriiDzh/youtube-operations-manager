import { z } from "zod";
import { parseWithSchema } from "@/lib/shared-domain";
import { GAMEDESIGN_BATCH_STATUSES, GAMEDESIGN_VOICE_LIMITS as L } from "./contracts";

export { parseWithSchema };

// BL-302 (ADR 0084, GD_VOICE_PLAN.md §3): the module's inputs. Strict: text only -- no field takes audio, a file or a URL (designed
// voices only, no cloning). Shape errors are `validation_failed`.

const requestId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/, "a request id: up to 80 letters, digits, '.', '_' or '-'");
const note = z.string().trim().max(L.noteMaxChars);
const batchId = z.string().regex(/^gdb_[0-9a-f]{16}$/, "a batch id such as gdb_…");

export const speechBatchInputSchema = z
  .object({
    lines: z
      .array(
        z
          .object({
            lineId: z.string().regex(/^[A-Za-z0-9._-]{1,40}$/, "a line id: 1-40 letters, digits, '.', '_' or '-'"),
            voiceId: z.string().trim().min(1).max(100),
            // The 500-character cap is counted in code points (as ElevenLabs counts), in the service; this only bounds the input.
            text: z.string().trim().min(1).max(L.maxLineChars * 2),
          })
          .strict()
      )
      .min(1)
      .max(L.maxLines)
      .refine((lines) => new Set(lines.map((l) => l.lineId)).size === lines.length, { message: "line ids must be unique in a batch" }),
    takes: z.number().int().min(1).max(L.maxTakesPerLine).optional(),
    model: z.string().min(1).max(80).optional(),
    outputFormat: z.string().regex(/^mp3_\d+_\d+$/, "an mp3 output format such as mp3_44100_128").optional(),
    voiceSettings: z
      .object({
        stability: z.number().min(0).max(1).optional(),
        similarityBoost: z.number().min(0).max(1).optional(),
        style: z.number().min(0).max(1).optional(),
        speed: z.number().min(0.7).max(1.2).optional(),
        useSpeakerBoost: z.boolean().optional(),
      })
      .strict()
      .optional(),
    seed: z.number().int().min(0).max(4_294_967_295).optional(),
    note: note.optional(),
    requestId: requestId.optional(),
    dryRun: z.boolean().optional(),
  })
  .strict();
export type SpeechBatchInput = z.infer<typeof speechBatchInputSchema>;

const voiceName = z.string().trim().min(1).max(L.nameMaxChars).regex(/^[^\u0000-\u001f]+$/, "a name without control characters");

export const designBatchInputSchema = z
  .object({
    voices: z
      .array(
        z
          .object({
            name: voiceName,
            description: z.string().trim().min(L.descriptionMinChars, "describe the voice in a sentence or more").max(L.descriptionMaxChars),
            previewText: z.string().trim().min(L.previewTextMinChars).max(L.previewTextMaxChars).optional(),
          })
          .strict()
      )
      .min(1)
      .max(L.maxDesignVoices),
    model: z.literal("eleven_ttv_v3").optional(),
    note: note.optional(),
    requestId: requestId.optional(),
    dryRun: z.boolean().optional(),
  })
  .strict();
export type DesignBatchInput = z.infer<typeof designBatchInputSchema>;

export const pickInputSchema = z.object({ voiceId: z.string().trim().min(1).max(100), previewId: z.string().regex(/^p[1-9][0-9]?$/) }).strict();
export const batchIdInputSchema = z.object({ batchId }).strict();
export const listBatchesInputSchema = z.object({ status: z.enum(GAMEDESIGN_BATCH_STATUSES).optional(), limit: z.number().int().min(1).max(L.listMax).optional() }).strict();
export const listVoicesInputSchema = z.object({ status: z.enum(["draft", "approved", "archived"]).optional() }).strict();
export const approveInputSchema = z.object({ contentHash: z.string().regex(/^[0-9a-f]{64}$/, "the SHA-256 the screen showed") }).strict();
export const rejectInputSchema = z.object({ comment: z.string().trim().max(1000).optional() }).strict();
export const settingsInputSchema = z.object({ enabled: z.boolean() }).strict();
