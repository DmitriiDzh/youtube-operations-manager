import { z } from "zod";
import { parseWithSchema } from "@/lib/shared-domain";
import { ELEVENLABS_JOB_STATUSES, ELEVENLABS_LIMITS, ELEVENLABS_MUSIC, ELEVENLABS_OUTPUT_FORMATS, ELEVENLABS_SFX, ELEVENLABS_SPEECH_MODELS, charCount, elevenlabsInvalidParams, ownEntry } from "./contracts";
import { VIDEO_CODE_PATTERN } from "@/lib/shared-video-code";

export { parseWithSchema };

// BL-236 (ADR 0057): the module's inputs. Text only -- no field takes audio, a file or a URL (strict schemas: no voice is ever
// cloned). Shape errors are `validation_failed`; the per-model rules (`checkJobRules`) `elevenlabs_invalid_params`.

export const ELEVENLABS_REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

export const createJobInputSchema = z
  .object({
    channelId: z.string().trim().min(1).max(64),
    voice: z.string().trim().min(1).max(80),
    text: z.string().trim().min(1).max(ELEVENLABS_LIMITS.maxTextChars),
    model: z.string().min(1).max(80).optional(),
    outputFormat: z.enum(ELEVENLABS_OUTPUT_FORMATS).optional(),
    requestId: z.string().regex(ELEVENLABS_REQUEST_ID_PATTERN, "a request id: up to 120 letters, digits, '.', '_' or '-'").optional(),
    dryRun: z.boolean().optional(),
    videoNumber: z.string().regex(VIDEO_CODE_PATTERN, "a video code such as V49 or S14").optional(),
    /** BL-291: true = the take also gets ElevenLabs' per-character timing, saved next to it as `<take>.alignment.json`. */
    timestamps: z.boolean().optional(),
  })
  .strict();

export type CreateJobInput = z.infer<typeof createJobInputSchema>;

/** BL-253: a sound effect -- `text` is the sound prompt; no duration = ElevenLabs picks it (the job reserves the maximum). */
export const createSfxInputSchema = z
  .object({
    channelId: z.string().trim().min(1).max(64),
    text: z.string().trim().min(1).max(ELEVENLABS_SFX.promptMaxChars),
    durationSeconds: z.number().min(ELEVENLABS_SFX.minSeconds).max(ELEVENLABS_SFX.maxSeconds).optional(),
    promptInfluence: z.number().min(0).max(1).optional(),
    loop: z.boolean().optional(),
    outputFormat: z.enum(ELEVENLABS_OUTPUT_FORMATS).optional(),
    requestId: z.string().regex(ELEVENLABS_REQUEST_ID_PATTERN, "a request id: up to 120 letters, digits, '.', '_' or '-'").optional(),
    dryRun: z.boolean().optional(),
    videoNumber: z.string().regex(VIDEO_CODE_PATTERN, "a video code such as V49 or S14").optional(),
  })
  .strict();
export type CreateSfxInput = z.infer<typeof createSfxInputSchema>;

/** BL-300 (ADR 0083): an agent role's sound effect -- no channel and no video (the server sets the reserved scope). Still strict. */
export const createAgentSfxInputSchema = createSfxInputSchema.omit({ channelId: true, videoNumber: true });

/** BL-253: a music track from a prompt (instrumental by default). */
export const createMusicInputSchema = z
  .object({
    channelId: z.string().trim().min(1).max(64),
    prompt: z.string().trim().min(1).max(ELEVENLABS_MUSIC.promptMaxChars),
    durationSeconds: z.number().min(ELEVENLABS_MUSIC.minSeconds).max(ELEVENLABS_MUSIC.maxSeconds),
    forceInstrumental: z.boolean().optional(),
    outputFormat: z.enum(ELEVENLABS_OUTPUT_FORMATS).optional(),
    requestId: z.string().regex(ELEVENLABS_REQUEST_ID_PATTERN, "a request id: up to 120 letters, digits, '.', '_' or '-'").optional(),
    dryRun: z.boolean().optional(),
    videoNumber: z.string().regex(VIDEO_CODE_PATTERN, "a video code such as V49 or S14").optional(),
  })
  .strict();
export type CreateMusicInput = z.infer<typeof createMusicInputSchema>;

export const designVoiceInputSchema = z
  .object({
    channelId: z.string().trim().min(1).max(64),
    description: z.string().trim().min(1).max(ELEVENLABS_LIMITS.descriptionMaxChars),
    previewText: z.string().trim().min(ELEVENLABS_LIMITS.previewTextMinChars).max(ELEVENLABS_LIMITS.previewTextMaxChars).optional(),
    count: z.number().int().min(1).max(ELEVENLABS_LIMITS.maxPreviews).optional(),
  })
  .strict();

export const getJobsInputSchema = z
  .object({
    jobId: z.string().min(1).max(80).optional(),
    channelId: z.string().trim().min(1).max(64).optional(),
    status: z.enum(ELEVENLABS_JOB_STATUSES).optional(),
    limit: z.number().int().min(1).max(ELEVENLABS_LIMITS.listMax).optional(),
  })
  .strict();

const chars = z.number().int().min(1).max(10_000_000);

export const updateSettingsInputSchema = z
  .object({
    enabled: z.boolean(),
    maxCharsPerJob: chars,
    maxCharsPerDay: chars,
    maxCharsPerMonth: chars,
    maxActiveJobs: z.number().int().min(1).max(50),
    outputFormat: z.enum(ELEVENLABS_OUTPUT_FORMATS),
  })
  .partial()
  .strict();

export const setKeyInputSchema = z
  .object({ apiKey: z.string().trim().min(20, "the key looks too short").max(200).regex(/^[\x21-\x7E]+$/, "a key is printable ASCII without spaces") })
  .strict();

/** A known model, and a text within that model's own character limit. */
export function checkJobRules(input: CreateJobInput, model: string): void {
  const spec = ownEntry(ELEVENLABS_SPEECH_MODELS, model);
  if (!spec) throw elevenlabsInvalidParams("model", `${model} is not a speech model here (${Object.keys(ELEVENLABS_SPEECH_MODELS).join(", ")}).`);
  const max = Math.min(spec.maxChars, ELEVENLABS_LIMITS.maxTextChars);
  if (charCount(input.text) > max) throw elevenlabsInvalidParams("text", `${model} takes at most ${max} characters in one take here (one take must finish within the call's time limit).`);
}
