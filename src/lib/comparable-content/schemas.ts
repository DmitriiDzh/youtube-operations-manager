import { z } from "zod";
import { COMPARABLE_VIDEOS_SORT_MODES, PERFORMANCE_THRESHOLD_OPERATORS } from "./contracts";
import { CUMULATIVE_COMPARISON_METRIC_NAMES } from "@/lib/analytics/comparable-age";
import { credentialRefSchema } from "@/lib/video-metadata/schemas";
import { CONTENT_FORMATS, CONTENT_FORMAT_FILTERS } from "@/lib/content-format";
export { parseWithSchema, formatZodError } from "./contracts";


export const MAX_COMPARABLE_VIDEOS_LIMIT = 50;
const DEFAULT_COMPARABLE_VIDEOS_LIMIT = 20;

const sortModeSchema = z.enum(COMPARABLE_VIDEOS_SORT_MODES);
const performanceMetricSchema = z.enum(CUMULATIVE_COMPARISON_METRIC_NAMES);
const performanceThresholdOperatorSchema = z.enum(PERFORMANCE_THRESHOLD_OPERATORS);

/**
 * The plain object schema, before the cross-field refinements below -- exported separately so an
 * SDK-facing tool registration (MCP's `server.registerTool`, which validates a call against
 * whatever `inputSchema` it was given BEFORE any handler code runs) can accept a call that will
 * legitimately need `credentialRef` auto-resolved server-side (e.g. `performanceMetric` requested,
 * no explicit `credentialRef`) without the SDK itself rejecting it first. The full refined
 * `findComparableVideosInputSchema` below remains the actual source of truth -- both the MCP
 * handler (after resolving/injecting `credentialRef`) and this domain service still validate
 * against it in full, so no business rule is weakened, only deferred past server-side resolution.
 */
export const findComparableVideosBaseObjectSchema = z
  .object({
    channelId: z.string().min(1),
    anchorVideoId: z.string().min(1),
    credentialRef: credentialRefSchema.optional(),
    publicationWindowDays: z.number().int().positive().max(3650).optional(),
    durationToleranceSeconds: z.number().int().nonnegative().optional(),
    performanceMetric: performanceMetricSchema.optional(),
    performanceThreshold: z
      .object({
        operator: performanceThresholdOperatorSchema,
        value: z.number(),
      })
      .strict()
      .optional(),
    sort: sortModeSchema,
    // Deliberately no `.max()` here (found by independent review, round 3): a caller-supplied
    // `limit` above MAX_COMPARABLE_VIDEOS_LIMIT is silently capped by the service, per this
    // capability's own contract (`FindComparableVideosInput.limit`'s doc comment, AC-CMP-07) --
    // rejecting it at the schema layer would contradict "never an unbounded response, always
    // truncated" by making an oversized limit a validation_failed error instead.
    limit: z.number().int().positive().optional(),
    /**
     * BL-282: candidates of this content format only (`unknown`: not labelled yet). Omitted: the anchor's own format; an anchor whose
     * format is unknown gets no format filter (`formatApplied: null` and a warning).
     */
    contentFormat: z.enum(CONTENT_FORMAT_FILTERS).optional(),
  })
  .strict();

export const findComparableVideosInputSchema = findComparableVideosBaseObjectSchema
  .refine((data) => !data.performanceThreshold || data.performanceMetric !== undefined, {
    message: "performanceThreshold requires performanceMetric to also be set",
    path: ["performanceThreshold"],
  })
  .refine((data) => data.sort !== "performanceMetric" || data.performanceMetric !== undefined, {
    message: "sort \"performanceMetric\" requires performanceMetric to also be set",
    path: ["sort"],
  })
  .refine((data) => data.performanceMetric === undefined || data.credentialRef !== undefined, {
    message: "performanceMetric requires credentialRef to also be set",
    path: ["credentialRef"],
  });

const comparableVideoCandidateSchema = z
  .object({
    videoId: z.string().min(1),
    title: z.string(),
    publishedAt: z.string(),
    publicationDistanceDays: z.number().int().nonnegative(),
    durationSeconds: z.number().int().nullable(),
    durationDistanceSeconds: z.number().int().nullable(),
    performanceMetricValue: z.number().nullable(),
    sharedTitleTokens: z.array(z.string()),
    contentFormat: z.enum(CONTENT_FORMATS).nullable(),
  })
  .strict();

const findComparableVideosAnchorSchema = z
  .object({
    videoId: z.string().min(1),
    title: z.string(),
    publishedAt: z.string(),
    durationSeconds: z.number().int().nullable(),
    performanceMetricValue: z.number().nullable(),
    contentFormat: z.enum(CONTENT_FORMATS).nullable(),
  })
  .strict();

export const findComparableVideosOutputSchema = z
  .object({
    anchorVideoId: z.string().min(1),
    anchor: findComparableVideosAnchorSchema,
    performanceAlignment: z
      .object({
        metricName: z.string().min(1),
        dayOffset: z.number().int().nonnegative(),
      })
      .strict()
      .nullable(),
    candidates: z.array(comparableVideoCandidateSchema),
    excludedForMissingData: z
      .object({
        duration: z.number().int().nonnegative(),
        performance: z.number().int().nonnegative(),
        format: z.number().int().nonnegative(),
      })
      .strict(),
    truncated: z.boolean(),
    formatApplied: z.enum(CONTENT_FORMAT_FILTERS).nullable(),
    formatSource: z.enum(["anchor", "request"]).nullable(),
    byFormat: z
      .object({
        shorts: z.object({ candidates: z.number().int().nonnegative() }).strict(),
        live: z.object({ candidates: z.number().int().nonnegative() }).strict(),
        regular: z.object({ candidates: z.number().int().nonnegative() }).strict(),
        unknown: z.object({ candidates: z.number().int().nonnegative() }).strict(),
      })
      .strict(),
    unknownFormatVideos: z.number().int().nonnegative(),
    warnings: z.array(z.string()),
  })
  .strict();

export type FindComparableVideosInputParsed = z.infer<typeof findComparableVideosInputSchema>;

export { DEFAULT_COMPARABLE_VIDEOS_LIMIT };
