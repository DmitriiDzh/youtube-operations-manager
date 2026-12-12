import { z } from "zod";
import { parseWithSchema } from "@/lib/shared-domain";
import {
  GEMINI_IMAGE_ASPECT_RATIOS,
  GEMINI_IMAGE_BACKGROUNDS,
  GEMINI_IMAGE_MODELS,
  GEMINI_IMAGE_OUTPUT_MIMES,
  GEMINI_IMAGE_TASKS,
  GEMINI_THINKING_LEVELS,
  GEMINI_JOB_STATUSES,
  GEMINI_LIMITS,
  GEMINI_NB3,
  GEMINI_PERSON_GENERATION,
  GEMINI_SPEECH,
  GEMINI_SPEECH_MODELS,
  GEMINI_VIDEO_ASPECT_RATIOS,
  GEMINI_VIDEO_MODEL_ALIASES,
  GEMINI_VIDEO_MODELS,
  geminiVideoModelSpec,
  GEMINI_VIDEO_RESOLUTIONS,
  geminiInvalidParams,
  ownEntry,
} from "./contracts";
import { VIDEO_CODE_PATTERN } from "@/lib/shared-video-code";

export { parseWithSchema };

// BL-174 (GEMINI_MEDIA_PLAN.md §2.5/§2.7): the shapes of the module's inputs. Shape errors are `validation_failed`;
// the per-model rules (`checkJobRules`) are `gemini_invalid_params` naming the field.

export const GEMINI_REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

const relativePath = z.string().min(1).max(500);

/** BL-299: an enum value in any letter case (the Operator's research writes Google's generateContent forms, e.g. TRANSPARENT). */
function anyCase<T extends readonly [string, ...string[]]>(values: T) {
  return z.preprocess((value) => (typeof value === "string" ? value.toLowerCase() : value), z.enum(values));
}

const imageBlockSchema = z
  .object({
    size: z.string().min(1).max(10),
    // BL-299: optional in the shape only -- every job needs one (validation_failed, createJobInputSchema's superRefine) except a
    // Nano Banana 3 upscale, which must not have one (checkJobRules).
    aspectRatio: z.string().min(1).max(10).optional(),
    // BL-299 (FO-REQ-0071): Nano Banana 3 options; any other model refuses each of them (gemini_invalid_params naming the field).
    task: anyCase(GEMINI_IMAGE_TASKS).optional(),
    background: anyCase(GEMINI_IMAGE_BACKGROUNDS).optional(),
    mimeType: anyCase(GEMINI_IMAGE_OUTPUT_MIMES).optional(),
    thinkingLevel: anyCase(GEMINI_THINKING_LEVELS).optional(),
    inputs: z
      .object({
        images: z.array(relativePath).max(GEMINI_LIMITS.inputImages).optional(),
        /** BL-299: a mask edit -- the image to edit and its lossless PNG mask (white = editable, black = kept), the same size. */
        baseImage: relativePath.optional(),
        mask: relativePath.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const videoBlockSchema = z
  .object({
    resolution: z.string().min(1).max(10),
    aspectRatio: z.string().min(1).max(10),
    durationSeconds: z.number().int(),
    personGeneration: z.enum(GEMINI_PERSON_GENERATION).optional(),
    inputs: z
      .object({
        firstFrame: relativePath.optional(),
        lastFrame: relativePath.optional(),
        referenceImages: z.array(relativePath).max(GEMINI_LIMITS.referenceImages).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const createJobInputSchema = z
  .object({
    channelId: z.string().trim().min(1).max(64),
    kind: z.enum(["image", "video"]),
    model: z.string().min(1).max(80),
    // BL-299: optional in the shape only -- required (validation_failed, as before) for every job except a Nano Banana 3 upscale,
    // which takes none (Google: "Including user text returns a 400 INVALID_ARGUMENT error"). See the superRefine below.
    prompt: z.string().trim().min(1).max(GEMINI_LIMITS.imagePromptChars).optional(),
    requestId: z.string().regex(GEMINI_REQUEST_ID_PATTERN, "a request id: up to 120 letters, digits, '.', '_' or '-'").optional(),
    dryRun: z.boolean().optional(),
    image: imageBlockSchema.optional(),
    video: videoBlockSchema.optional(),
    /** BL-184 stage 2 (FO-REQ-0024 B4): the storyboard segment a video renders (both or neither; checked by the storyboard gate). */
    storyboardId: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/).optional(),
    segmentId: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/).optional(),
    /** BL-194 (ADR 0040): the channel's video number this job is for (`video` is the video's settings); omitted = its storyboard's. */
    videoNumber: z.string().regex(VIDEO_CODE_PATTERN, "a video code such as V49 or S14").optional(),
  })
  .strict()
  .superRefine((input, ctx) => {
    // BL-299 review: a missing prompt or image aspect ratio stays a shape error (validation_failed) exactly as before BL-299 made
    // them optional; the one exception is an upscale on a model with options (Nano Banana 3), which takes neither.
    const upscale = input.kind === "image" && input.image?.task === "upscale" && ownEntry(GEMINI_IMAGE_MODELS, input.model)?.options !== undefined;
    if (upscale) return;
    const missing = (path: Array<string>) => ctx.addIssue({ code: "invalid_type", expected: "string", input: undefined, path, message: "Invalid input: expected string, received undefined" });
    if (input.prompt === undefined) missing(["prompt"]);
    if (input.image !== undefined && input.image.aspectRatio === undefined) missing(["image", "aspectRatio"]);
  });

export type CreateJobInput = z.infer<typeof createJobInputSchema>;

/**
 * BL-236 (FO-REQ-0050, ADR 0057): one speech take. Text only -- the schema takes no audio, file or URL of any kind, so no
 * recorded voice can ever be sent (owner: designed voices only, no cloning). `voice` is the registry's name or id of an
 * APPROVED voice of this channel (resolved at creation).
 */
export const createSpeechJobInputSchema = z
  .object({
    channelId: z.string().trim().min(1).max(64),
    model: z.string().min(1).max(80),
    voice: z.string().trim().min(1).max(80),
    text: z.string().trim().min(1).max(GEMINI_SPEECH.maxTextChars),
    style: z.string().trim().min(1).max(GEMINI_SPEECH.maxStyleChars).optional(),
    requestId: z.string().regex(GEMINI_REQUEST_ID_PATTERN, "a request id: up to 120 letters, digits, '.', '_' or '-'").optional(),
    dryRun: z.boolean().optional(),
    videoNumber: z.string().regex(VIDEO_CODE_PATTERN, "a video code such as V49 or S14").optional(),
  })
  .strict();

export type CreateSpeechJobInput = z.infer<typeof createSpeechJobInputSchema>;

/** BL-236: one designed voice (a description and the line its sample speaks; never audio). */
export const designVoiceInputSchema = z
  .object({
    channelId: z.string().trim().min(1).max(64),
    description: z.string().trim().min(1).max(GEMINI_SPEECH.maxDescriptionChars),
    sampleText: z.string().trim().min(1).max(500).optional(),
    displayName: z.string().trim().min(1).max(80),
  })
  .strict();

/** BL-236: the speech rules beyond the shape -- a known speech model. */
export function checkSpeechJobRules(input: CreateSpeechJobInput): void {
  if (!ownEntry(GEMINI_SPEECH_MODELS, input.model)) {
    throw geminiInvalidParams("model", `${input.model} is not a speech model here (${Object.keys(GEMINI_SPEECH_MODELS).join(", ")}).`);
  }
}

export const getJobsInputSchema = z
  .object({
    jobId: z.string().min(1).max(80).optional(),
    channelId: z.string().trim().min(1).max(64).optional(),
    status: z.enum(GEMINI_JOB_STATUSES).optional(),
    limit: z.number().int().min(1).max(GEMINI_LIMITS.listMax).optional(),
    /** BL-236: only these kinds (the speech surface lists speech takes and voice designs; factory_gemini_get_job cannot pass it). */
    kinds: z.array(z.enum(["image", "video", "speech", "voice_design"])).min(1).max(4).optional(),
  })
  .strict();

const usd = z.number().gt(0).max(10_000);

export const updateSettingsInputSchema = z
  .object({
    enabled: z.boolean(),
    maxUsdPerJob: usd,
    maxUsdPerDay: usd,
    maxUsdPerMonth: usd,
    maxActiveJobs: z.number().int().min(1).max(100),
  })
  .partial()
  .strict();

export const setKeyInputSchema = z
  .object({ apiKey: z.string().trim().min(20, "the key looks too short").max(200).regex(/^[\x21-\x7E]+$/, "a key is printable ASCII without spaces") })
  .strict();

type ImageBlock = NonNullable<CreateJobInput["image"]>;

/**
 * BL-299 (FO-REQ-0071): the Nano Banana 3 rules, from Google's image-generation page (read 2026-12-12) -- the requests that page
 * names as 400 errors (transparent JPEG, text or an aspect ratio on an upscale, a JPEG mask, 8K upscale of a small input) are refused
 * here first, free. The size-dependent rules need the files and are checked after they are read (`checkImageInputSizes`). Left to
 * Google: the mask edit's base image bounds ("between 512x512 and the 2K patch budget", not precise enough to check here).
 * UNVERIFIED: references next to a mask edit (Google's sample has none; allowed, they count toward the 14).
 */
function checkImageOptionRules(input: CreateJobInput, image: ImageBlock, options: NonNullable<(typeof GEMINI_IMAGE_MODELS)[string]["options"]>): void {
  const task = image.task ?? "generate";
  const references = image.inputs?.images ?? [];
  const { baseImage, mask } = image.inputs ?? {};
  if ((baseImage === undefined) !== (mask === undefined)) {
    throw geminiInvalidParams(baseImage === undefined ? "image.inputs.baseImage" : "image.inputs.mask", "A mask edit needs both baseImage and mask (a PNG of the same size: white = editable, black = kept).");
  }
  if (mask !== undefined && !mask.toLowerCase().endsWith(".png")) throw geminiInvalidParams("image.inputs.mask", "The mask must be a lossless PNG (Google refuses a JPEG mask).");
  const total = references.length + (baseImage !== undefined ? 2 : 0);
  if (total > GEMINI_LIMITS.inputImages) throw geminiInvalidParams("image.inputs.images", `At most ${GEMINI_LIMITS.inputImages} input images together (the base image and its mask count).`);
  if (image.background === "transparent" && image.mimeType === "image/jpeg") {
    throw geminiInvalidParams("image.mimeType", "A transparent background is PNG only (Google answers 400 to transparent JPEG).");
  }
  if (task !== "upscale") {
    if (input.prompt === undefined) throw geminiInvalidParams("prompt", "This image job needs a prompt.");
    if (image.aspectRatio === undefined || !options.aspectRatios.includes(image.aspectRatio)) {
      throw geminiInvalidParams("image.aspectRatio", `Aspect ratio must be one of ${options.aspectRatios.join(", ")}.`);
    }
  }
  if (baseImage !== undefined && task !== "generate") throw geminiInvalidParams("image.task", "A mask edit is its own job (task generate, the default), not combined with layers, upscale or svg_layering.");
  switch (task) {
    case "upscale":
      if (input.prompt !== undefined) throw geminiInvalidParams("prompt", "An upscale takes no prompt (Google: image-only input; text returns 400).");
      if (image.aspectRatio !== undefined) throw geminiInvalidParams("image.aspectRatio", "An upscale keeps each image's own aspect ratio; Google refuses one (400).");
      if (!options.upscaleSizes.includes(image.size)) throw geminiInvalidParams("image.size", `An upscale goes to ${options.upscaleSizes.join(", ")}.`);
      if (references.length === 0) throw geminiInvalidParams("image.inputs.images", "An upscale needs 1 to 14 images (one result per image).");
      if (image.background !== undefined) throw geminiInvalidParams("image.background", "An upscale takes no background setting.");
      if (image.thinkingLevel !== undefined) throw geminiInvalidParams("image.thinkingLevel", "Thinking has no effect on an upscale (Google).");
      return;
    case "layers":
      // Google's layer decomposition passes "the source image": exactly one.
      if (references.length !== 1) throw geminiInvalidParams("image.inputs.images", "A layer split takes exactly one image, the one to split (name the layers in the prompt).");
      if (image.background !== undefined && image.background !== "auto") {
        throw geminiInvalidParams("image.background", "A layer split takes background auto or none (Google: transparent would make the background layer transparent too).");
      }
      if (image.mimeType !== undefined && image.mimeType !== "image/png") throw geminiInvalidParams("image.mimeType", "A layer split is PNG (every layer, the background too).");
      return;
    case "svg_layering":
      if (image.background !== undefined) throw geminiInvalidParams("image.background", "A layered SVG takes no background setting (not documented for svg_layering).");
      if (image.mimeType !== undefined) throw geminiInvalidParams("image.mimeType", "A layered SVG is an SVG plus a PNG preview; it takes no mimeType.");
      return;
    default:
      return;
  }
}

/**
 * BL-299: the Nano Banana 3 rules that need the input files' own sizes (read from their headers): the mask is a PNG of exactly the
 * base image's displayed size; an upscale's every input is 16-16,384 px a side, at most 8192x8192 pixels, within 1:8-8:1, and an
 * 8K upscale needs a 2K-tier input (more than 2,048 patches of 32x32 px, or a long side of at least 4,096 px). An image whose header
 * cannot be read is refused rather than guessed. Other models and tasks: nothing to check.
 */
export function checkImageInputSizes(
  input: CreateJobInput,
  inputs: ReadonlyArray<{ role: string; path: string; data: Uint8Array }>,
  readHeader: (bytes: Uint8Array) => { format: string; width: number; height: number; orientation?: number | null } | null
): void {
  if (input.kind !== "image" || !input.image || !ownEntry(GEMINI_IMAGE_MODELS, input.model)?.options) return;
  const task = input.image.task ?? "generate";
  const header = (entry: { path: string; data: Uint8Array }, field: string) => {
    const read = readHeader(entry.data);
    if (!read) throw geminiInvalidParams(field, `${entry.path}: its size cannot be read (not a PNG, JPEG or WebP this app can read).`);
    return read;
  };
  const base = inputs.find((i) => i.role === "base_image");
  const mask = inputs.find((i) => i.role === "mask");
  if (base && mask) {
    const maskHeader = header(mask, "image.inputs.mask");
    if (maskHeader.format !== "png") throw geminiInvalidParams("image.inputs.mask", "The mask must be a lossless PNG by its content.");
    const baseHeader = header(base, "image.inputs.baseImage");
    // BL-299 review: Google's docs do not say whether the mask is matched to a JPEG's stored pixels or to its EXIF-turned
    // (displayed) image (UNVERIFIED). A base image with any EXIF orientation but 1 is refused, as channel-branding/draft.ts refuses
    // a rotated banner: a quarter turn (5-8) leaves even the size comparison ambiguous, and a mirror or half turn (2-4) the mask's
    // placement -- either way the paid edit could land on the wrong pixels.
    if (baseHeader.orientation !== undefined && baseHeader.orientation !== null && baseHeader.orientation !== 1) {
      throw geminiInvalidParams("image.inputs.baseImage", `${base.path}: its EXIF orientation is ${baseHeader.orientation} (shown rotated or mirrored); for a mask edit save it without rotation (orientation 1) or as PNG.`);
    }
    if (maskHeader.width !== baseHeader.width || maskHeader.height !== baseHeader.height) {
      throw geminiInvalidParams("image.inputs.mask", `The mask is ${maskHeader.width}x${maskHeader.height}; the base image is ${baseHeader.width}x${baseHeader.height} -- they must be the same size.`);
    }
  }
  if (task === "upscale") {
    for (const entry of inputs.filter((i) => i.role === "image")) {
      const { width, height } = header(entry, "image.inputs.images");
      const long = Math.max(width, height);
      const short = Math.min(width, height);
      if (short < GEMINI_NB3.upscaleMinSide || long > GEMINI_NB3.upscaleMaxSide || width * height > GEMINI_NB3.upscaleMaxPixels || long > short * GEMINI_NB3.maxAspect) {
        throw geminiInvalidParams("image.inputs.images", `${entry.path} is ${width}x${height}: an upscale takes 16-16384 px a side, at most 8192x8192 pixels, within 1:8-8:1.`);
      }
      if (input.image.size === "8K") {
        const patches = Math.ceil(width / GEMINI_NB3.patchSide) * Math.ceil(height / GEMINI_NB3.patchSide);
        if (patches <= GEMINI_NB3.upscale8kMinPatches && long < GEMINI_NB3.upscale8kMinLongSide) {
          throw geminiInvalidParams("image.size", `${entry.path} is ${width}x${height}: an 8K upscale needs a 2K-tier input (upscale to 2K first).`);
        }
      }
    }
  }
}

/** The per-model rules (§2.5), checked before anything is read, stored or sent. */
export function checkJobRules(input: CreateJobInput): void {
  if ((input.storyboardId === undefined) !== (input.segmentId === undefined)) throw geminiInvalidParams("storyboardId", "storyboardId and segmentId go together (the storyboard segment this video renders).");
  if (input.kind === "image" && input.storyboardId !== undefined) throw geminiInvalidParams("storyboardId", "A storyboard segment is rendered as a video, not an image.");
  if (input.kind === "image") {
    const spec = ownEntry(GEMINI_IMAGE_MODELS, input.model);
    if (!spec) throw geminiInvalidParams("model", `${input.model} is not an image model here (${Object.keys(GEMINI_IMAGE_MODELS).join(", ")}).`);
    if (input.video) throw geminiInvalidParams("video", "An image job takes `image`, not `video`.");
    if (!input.image) throw geminiInvalidParams("image", "An image job needs `image` { size, aspectRatio }.");
    if (ownEntry(spec.sizes, input.image.size) === undefined) throw geminiInvalidParams("image.size", `${input.model} offers sizes ${Object.keys(spec.sizes).join(", ")} (uppercase K).`);
    if (spec.options) {
      checkImageOptionRules(input, input.image, spec.options);
      return;
    }
    // BL-299: the Nano Banana 3 options belong to it alone; any other model is checked exactly as before.
    for (const field of ["task", "background", "mimeType", "thinkingLevel"] as const) {
      if (input.image[field] !== undefined) throw geminiInvalidParams(`image.${field}`, `${input.model} takes no ${field} (Nano Banana 3 only).`);
    }
    if (input.image.inputs?.baseImage !== undefined || input.image.inputs?.mask !== undefined) {
      throw geminiInvalidParams(input.image.inputs?.baseImage !== undefined ? "image.inputs.baseImage" : "image.inputs.mask", `${input.model} takes no mask edit (Nano Banana 3 only).`);
    }
    if (input.prompt === undefined) throw geminiInvalidParams("prompt", "An image job needs a prompt.");
    if (input.image.aspectRatio === undefined || !(GEMINI_IMAGE_ASPECT_RATIOS as readonly string[]).includes(input.image.aspectRatio)) {
      throw geminiInvalidParams("image.aspectRatio", `Aspect ratio must be one of ${GEMINI_IMAGE_ASPECT_RATIOS.join(", ")}.`);
    }
    return;
  }
  if (input.prompt === undefined) throw geminiInvalidParams("prompt", "A video job needs a prompt.");
  // Owner TG 3700: a deprecated id (gemini-omni-1.1-flash) is checked as the model it stands for.
  const spec = geminiVideoModelSpec(input.model);
  if (!spec) {
    const aliases = Object.entries(GEMINI_VIDEO_MODEL_ALIASES).map(([alias, target]) => `${alias} = ${target}`);
    throw geminiInvalidParams("model", `${input.model} is not a video model here (${Object.keys(GEMINI_VIDEO_MODELS).join(", ")}${aliases.length > 0 ? `; deprecated: ${aliases.join(", ")}` : ""}).`);
  }
  if (input.image) throw geminiInvalidParams("image", "A video job takes `video`, not `image`.");
  if (!input.video) throw geminiInvalidParams("video", "A video job needs `video` { resolution, aspectRatio, durationSeconds }.");
  const video = input.video;
  if (input.prompt.length > GEMINI_LIMITS.videoPromptChars) throw geminiInvalidParams("prompt", `A video prompt is at most ${GEMINI_LIMITS.videoPromptChars} characters.`);
  if (!(GEMINI_VIDEO_ASPECT_RATIOS as readonly string[]).includes(video.aspectRatio)) throw geminiInvalidParams("video.aspectRatio", "Video aspect ratio is 16:9 or 9:16.");
  if (!(GEMINI_VIDEO_RESOLUTIONS as readonly string[]).includes(video.resolution) || ownEntry(spec.perSecond, video.resolution) === undefined) {
    throw geminiInvalidParams("video.resolution", `${input.model} offers ${Object.keys(spec.perSecond).join(", ")}.`);
  }
  const durations = spec.durationSeconds;
  if (!Number.isInteger(video.durationSeconds) || video.durationSeconds < durations.min || video.durationSeconds > durations.max) {
    throw geminiInvalidParams("video.durationSeconds", `Duration is a whole number of seconds from ${durations.min} to ${durations.max}.`);
  }
  const inputs = video.inputs ?? {};
  if (inputs.lastFrame && !inputs.firstFrame) throw geminiInvalidParams("video.inputs.lastFrame", "A last frame needs a first frame.");
  // Google: first + last frame interpolation is 3-10 s; longer is an invalid argument (refused here, before any call).
  if (inputs.lastFrame && video.durationSeconds > durations.maxWithLastFrame) {
    throw geminiInvalidParams("video.durationSeconds", `With a last frame the duration is at most ${durations.maxWithLastFrame} seconds.`);
  }
  if (video.personGeneration) {
    throw geminiInvalidParams("video.personGeneration", `${input.model} has no personGeneration setting (describe people in the prompt).`);
  }
  if (inputs.referenceImages && inputs.referenceImages.length > 0) {
    if (!spec.referenceImages) throw geminiInvalidParams("video.inputs.referenceImages", `${input.model} takes no reference images.`);
    if (video.durationSeconds !== 8) throw geminiInvalidParams("video.durationSeconds", "Reference images need an 8-second video.");
    if (inputs.firstFrame) throw geminiInvalidParams("video.inputs.referenceImages", "Reference images are not combined with a first frame.");
  }
  // BL-179 (FO-REQ-0021): a model without frames refuses them before any call (free). Since BL-180 every video model takes them.
  if ((inputs.firstFrame || inputs.lastFrame) && !spec.frames) {
    const withFrames = Object.entries(GEMINI_VIDEO_MODELS).filter(([, s]) => s.frames).map(([model]) => model);
    throw geminiInvalidParams("video.inputs.firstFrame", `${input.model} does not take first/last frames; use ${withFrames.join(" or ")}.`);
  }
}
