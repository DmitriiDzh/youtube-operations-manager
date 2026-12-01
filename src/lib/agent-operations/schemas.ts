import { z } from "zod";
import { parseWithSchema } from "@/lib/shared-domain";
import { credentialRefSchema } from "@/lib/video-metadata/schemas";
import { CONTENT_FORMAT_FILTERS } from "@/lib/content-format";
import {
  AGENT_CAPABILITY_DOMAINS,
  AGENT_DATA_DOMAINS,
  PERMISSION_CLASSES,
  PLANNED_FUTURE_CAPABILITIES,
} from "./contracts";
import {
  getAssetContextInputSchema as assetCatalogGetAssetContextInputSchema,
  getAssetContextOutputSchema as assetCatalogGetAssetContextOutputSchema,
  listAssetsInputSchema as assetCatalogListAssetsInputSchema,
  listAssetsOutputSchema as assetCatalogListAssetsOutputSchema,
} from "@/lib/asset-catalog/schemas";
import {
  getGenerationProvenanceInputSchema as aiLocalizationGetGenerationProvenanceInputSchema,
  storedGenerationProvenanceSchema,
} from "@/lib/ai-localization/schemas";
import {
  createContentProposalInputSchema as contentProposalCreateContentProposalInputSchema,
  createContentProposalOutputSchema as contentProposalCreateContentProposalOutputSchema,
  getContentProposalInputSchema as contentProposalGetContentProposalInputSchema,
  getContentProposalOutputSchema as contentProposalGetContentProposalOutputSchema,
  listContentProposalsInputSchema as contentProposalListContentProposalsInputSchema,
  listContentProposalsOutputSchema as contentProposalListContentProposalsOutputSchema,
  registerExternalArtifactInputSchema as contentProposalRegisterExternalArtifactInputSchema,
  registerExternalArtifactOutputSchema as contentProposalRegisterExternalArtifactOutputSchema,
  listProposalArtifactsInputSchema as contentProposalListProposalArtifactsInputSchema,
  listProposalArtifactsOutputSchema as contentProposalListProposalArtifactsOutputSchema,
} from "@/lib/content-proposals/schemas";
import {
  listOperationsFilesInputSchema as rawOperationsWorkspaceListFilesInputSchema,
  listOperationsFilesOutputSchema as rawOperationsWorkspaceListFilesOutputSchema,
  getOperationsFileInputSchema as rawOperationsWorkspaceGetFileInputSchema,
  getOperationsFileOutputSchema as rawOperationsWorkspaceGetFileOutputSchema,
} from "@/lib/operations-instructions/schemas";
import {
  findComparableVideosBaseObjectSchema as rawFindComparableVideosBaseObjectSchema,
  findComparableVideosInputSchema as rawFindComparableVideosInputSchema,
  findComparableVideosOutputSchema as rawFindComparableVideosOutputSchema,
} from "@/lib/comparable-content/schemas";
import {
  listAssetPerformanceBaseObjectSchema as rawListAssetPerformanceBaseObjectSchema,
  listAssetPerformanceInputSchema as rawListAssetPerformanceInputSchema,
  listAssetPerformanceOutputSchema as rawListAssetPerformanceOutputSchema,
} from "@/lib/asset-performance/schemas";

export { parseWithSchema };

// No input parameters for this slice's one capability -- `.strict()` so a future accidental
// extra field is rejected loudly rather than silently ignored, matching every other input
// schema in this codebase.
export const getSystemCapabilitiesInputSchema = z.object({}).strict();

// Derived from `./contracts`'s own const arrays (RISK-53, `docs/TECHNICAL_DEBT.md`) -- never a
// second, independently-maintained copy of the same literals (AGENTS.md §D), which could
// otherwise silently drift out of sync with the real domain/permission vocabulary.
const permissionClassSchema = z.enum(PERMISSION_CLASSES);

const agentCapabilityDescriptorSchema = z
  .object({
    id: z.string().min(1),
    domain: z.enum(AGENT_CAPABILITY_DOMAINS),
    permission: permissionClassSchema,
    description: z.string().min(1),
    mcpTools: z.array(z.string().min(1)).optional(),
  })
  .strict();

export const systemCapabilitiesOutputSchema = z
  .object({
    productVersion: z.string().min(1),
    agentApiVersion: z.string().min(1),
    capabilities: z.array(agentCapabilityDescriptorSchema),
    dataDomains: z.array(z.enum(AGENT_DATA_DOMAINS)),
    actionClasses: z.array(permissionClassSchema),
    grantedPermissions: z.array(permissionClassSchema),
    plannedFutureCapabilities: z.array(z.enum(PLANNED_FUTURE_CAPABILITIES)),
    schemaVersions: z.object({ app: z.number().int().positive() }).strict(),
  })
  .strict();

export type GetSystemCapabilitiesInput = z.infer<typeof getSystemCapabilitiesInputSchema>;
export type SystemCapabilitiesOutput = z.infer<typeof systemCapabilitiesOutputSchema>;

// ---------------------------------------------------------------------------
// Slice B -- channel/video context. Deliberately NO `credentialRef` field, mirroring
// `changeset_list`/`ai_localization_generate`'s own established convention in this codebase --
// always resolved from the active local auth context at the MCP/CLI layer, never a caller-
// supplied override. `channelId` is REQUIRED on both (a deliberate, documented deviation from the
// owner spec's literal `get_video_context(videoId, options)` signature -- this codebase's
// existing, established rule (docs/decisions/0004-active-channel-read-scoping.md) is that every
// channel-scoped read must be checked against the caller's own active channel, which requires
// knowing the channel up front, not discovering it from the video after the fact).
// ---------------------------------------------------------------------------

export const getChannelContextInputSchema = z
  .object({
    channelId: z.string().min(1),
  })
  .strict();

const agentEditorialProfileContextSchema = z
  .object({
    version: z.number().int().positive(),
    targetAudience: z.string().nullable(),
    toneNotes: z.string().nullable(),
    terminologyNotes: z.string().nullable(),
    titleConstraints: z.string().nullable(),
    descriptionConstraints: z.string().nullable(),
    updatedAt: z.string(),
  })
  .strict();

export const channelContextOutputSchema = z
  .object({
    channelId: z.string().min(1),
    title: z.string(),
    lastSyncedAt: z.string().nullable(),
    /** BL-118: the date (YYYY-MM-DD, UTC) the channel was created on YouTube; null until a sync recorded it. */
    channelStartDate: z.string().nullable(),
    syncedVideoCount: z.number().int().nonnegative(),
    editorialProfile: agentEditorialProfileContextSchema.nullable(),
    trackedLanguages: z.array(z.string()),
    /** BL-178: the channel's language baseline, and the videos whose own language fields differ from it. */
    languageBaseline: z.object({ defaultLanguage: z.string().nullable(), defaultAudioLanguage: z.string().nullable() }).strict().nullable().optional(),
    languageDeviations: z
      .array(z.object({ videoId: z.string().min(1), defaultLanguage: z.string().nullable(), defaultAudioLanguage: z.string().nullable() }).strict())
      .optional(),
    /** BL-178 part C: public or scheduled videos lacking a tracked language, measured against the channel's language. */
    missingTranslations: z
      .object({
        videoCount: z.number().int().nonnegative(),
        byLanguage: z.record(z.string(), z.number().int().nonnegative()),
        videos: z.array(z.object({ videoId: z.string().min(1), missingLanguages: z.array(z.string()) }).strict()),
      })
      .strict()
      .optional(),
  })
  .strict();

const videoContextSectionSchema = z.enum(["metadata", "localizations"]);
const ALL_VIDEO_CONTEXT_SECTIONS = ["metadata", "localizations"] as const;

export const getVideoContextInputSchema = z
  .object({
    channelId: z.string().min(1),
    videoId: z.string().min(1),
    // Omitted = both sections (owner spec §8/§23: "Allow the caller to request context sections
    // instead of always returning everything" -- but a caller that doesn't ask for anything
    // specific should still get a useful default, not an empty response).
    include: z.array(videoContextSectionSchema).min(1).optional(),
  })
  .strict();

const agentLocalizationEntrySchema = z
  .object({
    language: z.string().min(1),
    title: z.string(),
    description: z.string(),
  })
  .strict();

const videoMetadataContextSchema = z
  .object({
    videoId: z.string().min(1),
    channelId: z.string().min(1),
    title: z.string(),
    description: z.string(),
    publishedAt: z.string(),
    privacyStatus: z.string(),
    defaultLanguage: z.string().nullable(),
    defaultAudioLanguage: z.string().nullable(),
    lastSyncedAt: z.string(),
    durationSeconds: z.number().int().nullable(),
    liveBroadcastContent: z.string().nullable(),
    tags: z.array(z.string()).nullable(),
    /** BL-282: `shorts` | `live` | `regular`; null = unknown. */
    contentFormat: z.enum(["shorts", "live", "regular"]).nullable(),
  })
  .strict();

export const videoContextOutputSchema = z
  .object({
    videoId: z.string().min(1),
    channelId: z.string().min(1),
    includedSections: z.array(videoContextSectionSchema),
    metadata: videoMetadataContextSchema.optional(),
    localizations: z.array(agentLocalizationEntrySchema).optional(),
  })
  .strict();

export { ALL_VIDEO_CONTEXT_SECTIONS };
export type GetChannelContextInput = z.infer<typeof getChannelContextInputSchema>;
export type ChannelContextOutput = z.infer<typeof channelContextOutputSchema>;
export type GetVideoContextInput = z.infer<typeof getVideoContextInputSchema>;
export type VideoContextOutput = z.infer<typeof videoContextOutputSchema>;

// ---------------------------------------------------------------------------
// Slice C -- analytics interface (owner spec §9). UNLIKE slice B above, these two require a
// REAL, already-resolved `credentialRef` -- deliberately mirroring `src/lib/analytics/schemas.ts`'s
// own established convention (not the changeset/ai-localization one), because these functions
// forward their input, unmodified, straight into `analyticsCore.getChannelOverview`/`listMetrics`,
// which require exactly this shape and do their own internal `assertActiveChannel` check keyed
// off it (`docs/decisions/0004-active-channel-read-scoping.md`). `credentialRef` is REQUIRED here,
// not optional -- the CALLER (MCP/CLI) resolves the caller's effective credentialRef BEFORE
// calling this service, exactly like the pre-existing
// `analytics_list`/`analytics_overview` MCP handlers already do for `analyticsCore` itself (parse
// the caller's own input with `credentialRef` relaxed to optional via `.partial({credentialRef:
// true})`, resolve it, then call this service with the resolved value merged in). Exact
// date-format validation is deliberately NOT duplicated here either -- `analyticsCore`'s own
// schemas are the single source of truth for that; this module only checks presence/shape loosely
// before forwarding, exactly as thin as a wrapper should be.
// ---------------------------------------------------------------------------

export const queryChannelAnalyticsInputSchema = z
  .object({
    credentialRef: credentialRefSchema,
    channelId: z.string().min(1),
    startDate: z.string().min(1),
    endDate: z.string().min(1),
    /** BL-118: `day` (default) returns one row per day; `week` (Monday-Sunday) / `month` return summed buckets instead, to keep long ranges small. */
    granularity: z.enum(["day", "week", "month"]).optional(),
    /** BL-118: force a live YouTube Analytics API read. Default: answer from the locally stored channel totals when they cover the range. */
    refresh: z.boolean().optional(),
    /** BL-282: only this content format (`unknown`: activity YouTube gives no format, e.g. subscribers from the channel page). */
    contentFormat: z.enum(CONTENT_FORMAT_FILTERS).optional(),
  })
  .strict();

const metricDefinitionSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().min(1),
    unit: z.enum(["count", "minutes", "seconds", "ratio", "rate_percent"]),
  })
  .strict();

const analyticsFreshnessSchema = z
  .object({
    source: z.enum(["live_youtube_analytics_api", "local_collected_data"]),
    asOf: z.string(),
    note: z.string().min(1),
  })
  .strict();

const channelAnalyticsTotalsSchema = z
  .object({
    views: z.number(),
    estimatedMinutesWatched: z.number(),
    subscribersGained: z.number(),
    subscribersLost: z.number(),
  })
  .strict();

const channelBucketSchema = z
  .object({
    periodStart: z.string(),
    periodEnd: z.string(),
    calendarDays: z.number().int().positive(),
    partialBucket: z.boolean(),
    views: z.number(),
    estimatedMinutesWatched: z.number(),
    subscribersGained: z.number(),
    subscribersLost: z.number(),
  })
  .strict();

const formatTotalsPairSchema = z
  .object({ currentTotals: channelAnalyticsTotalsSchema, previousTotals: channelAnalyticsTotalsSchema.nullable() })
  .strict();

/** BL-282: whether, and from where, the per-format channel figures are known. */
export const formatCoverageSchema = z
  .object({
    status: z.enum(["ok", "unavailable"]),
    reason: z.enum(["not_collected", "partially_collected", "query_failed"]).nullable(),
    source: z.enum(["local_collected_data", "live_youtube_analytics_api"]).nullable(),
    coveredRanges: z.array(z.object({ startDate: z.string(), endDate: z.string() }).strict()),
    /** With `query_failed`: the live read's own error code (e.g. analytics_reads_disabled, youtube_quota_exceeded); null otherwise. */
    errorCode: z.string().nullable().optional(),
  })
  .strict();

export const channelAnalyticsContextOutputSchema = z
  .object({
    channelId: z.string().min(1),
    /** BL-118: the date (YYYY-MM-DD, UTC) the channel was created; null until a sync recorded it. */
    channelStartDate: z.string().nullable(),
    granularity: z.enum(["day", "week", "month"]),
    /** BL-118: `week`/`month` summed buckets (then `daily` is empty); null for `day`. */
    buckets: z.array(channelBucketSchema).nullable(),
    /** BL-118: whether the comparison period existed. `predates_channel` => `previousTotals` is null (not zero). */
    previousPeriod: z.object({ status: z.enum(["full", "partial", "predates_channel"]), note: z.string() }).strict(),
    period: z
      .object({
        startDate: z.string(),
        endDate: z.string(),
        previousStartDate: z.string(),
        previousEndDate: z.string(),
      })
      .strict(),
    filters: z.object({ contentFormat: z.enum(CONTENT_FORMAT_FILTERS).optional() }).strict(),
    /** BL-282: what `daily` / `buckets` / `currentTotals` / `previousTotals` hold: every format together, or the one asked for. */
    totalsScope: z.enum(["all_formats", ...CONTENT_FORMAT_FILTERS]),
    /** BL-282: per format (no `contentFormat` asked); null with `contentFormat`, or when `formatCoverage.status` is `unavailable`. */
    byFormat: z
      .object({ shorts: formatTotalsPairSchema, live: formatTotalsPairSchema, regular: formatTotalsPairSchema, unknown: formatTotalsPairSchema })
      .strict()
      .nullable(),
    formatCoverage: formatCoverageSchema,
    /** BL-282: the channel's stored videos whose format is not known yet (null when not known). */
    unknownFormatVideos: z.number().int().nonnegative().nullable(),
    metricDefinitions: z.array(metricDefinitionSchema),
    freshness: analyticsFreshnessSchema,
    daily: z.array(
      z
        .object({
          date: z.string(),
          views: z.number(),
          estimatedMinutesWatched: z.number(),
          subscribersGained: z.number(),
          subscribersLost: z.number(),
        })
        .strict()
    ),
    currentTotals: channelAnalyticsTotalsSchema,
    /** BL-118: null when the previous period lies entirely before the channel existed (it used to read 0). */
    previousTotals: channelAnalyticsTotalsSchema.nullable(),
    /** Phase 13 slice 13.7: true when the two periods straddle YouTube's 2026-08-27 view-counting change. */
    viewCountingChangeInComparison: z.boolean(),
  })
  .strict();

export const queryVideoAnalyticsInputSchema = z
  .object({
    credentialRef: credentialRefSchema,
    channelId: z.string().min(1),
    startDate: z.string().min(1).optional(),
    endDate: z.string().min(1).optional(),
    videoId: z.string().min(1).optional(),
    metricNames: z.array(z.string().min(1)).min(1).optional(),
    /** `long` (default): one row per metric per day. `wide`: one row per video per day with a column per metric (`wideRows`; `rows` is then empty). */
    format: z.enum(["long", "wide"]).optional(),
    /** BL-282: only the rows of videos with this content format (`unknown`: format not known yet, or the video is not in this copy). */
    contentFormat: z.enum(CONTENT_FORMAT_FILTERS).optional(),
  })
  .strict();

export const videoAnalyticsContextOutputSchema = z
  .object({
    channelId: z.string().min(1),
    period: z.object({ startDate: z.string().nullable(), endDate: z.string().nullable() }).strict(),
    filters: z
      .object({ videoId: z.string().nullable(), metricNames: z.array(z.string()).nullable(), contentFormat: z.enum(CONTENT_FORMAT_FILTERS).optional() })
      .strict(),
    metricDefinitions: z.array(metricDefinitionSchema),
    freshness: analyticsFreshnessSchema,
    rows: z.array(
      z
        .object({
          videoId: z.string(),
          metricDate: z.string(),
          metricName: z.string(),
          metricValue: z.number(),
          /** BL-282: the video's content format; null = unknown. */
          contentFormat: z.enum(["shorts", "live", "regular"]).nullable(),
        })
        .strict()
    ),
    /**
     * BL-282: without `contentFormat`, per format the distinct videos in `rows` and the sums of the additive count metrics present
     * (views, watch minutes, subscribers, likes, comments, shares); averages and rates are never summed.
     */
    byFormat: z
      .record(z.enum(CONTENT_FORMAT_FILTERS), z.object({ videos: z.number().int().nonnegative(), totals: z.record(z.string(), z.number()) }).strict())
      .optional(),
    /** BL-282: distinct videos in the rows whose format is unknown, counted before any `contentFormat` filter. */
    unknownFormatVideos: z.number().int().nonnegative(),
    /** Echo of the requested layout; present only when the caller asked for one. */
    format: z.enum(["long", "wide"]).optional(),
    /** Present only with `format: "wide"`: `{ videoId, metricDate, <metricName>: value | null, ... }`. */
    wideRows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))).optional(),
  })
  .strict();

export type QueryChannelAnalyticsInput = z.infer<typeof queryChannelAnalyticsInputSchema>;
export type ChannelAnalyticsContextOutput = z.infer<typeof channelAnalyticsContextOutputSchema>;
export type QueryVideoAnalyticsInput = z.infer<typeof queryVideoAnalyticsInputSchema>;
export type VideoAnalyticsContextOutput = z.infer<typeof videoAnalyticsContextOutputSchema>;

// ---------------------------------------------------------------------------
// Slice D -- creative asset catalog (owner spec §15/§25). Same convention as slice B above: no
// `credentialRef`, no channel-scoping check here -- the MCP/CLI layer calls
// `channelAccessCore.assertActiveChannel` before invoking either function.
//
// Reused unchanged from `@/lib/asset-catalog/schemas` (AGENTS.md §D) -- this wrapper does no
// shape transformation of its own (unlike slice C's analytics envelope), so re-exporting the
// underlying module's own schemas directly is correct here, not a second, independently
// maintained copy that could drift from them.
// ---------------------------------------------------------------------------

export const listAssetsInputSchema = assetCatalogListAssetsInputSchema;
export const listAssetsOutputSchema = assetCatalogListAssetsOutputSchema;
export const getAssetContextInputSchema = assetCatalogGetAssetContextInputSchema;
export const getAssetContextOutputSchema = assetCatalogGetAssetContextOutputSchema;

export type ListAssetsInput = z.infer<typeof listAssetsInputSchema>;
export type ListAssetsOutput = z.infer<typeof listAssetsOutputSchema>;
export type GetAssetContextInput = z.infer<typeof getAssetContextInputSchema>;
export type GetAssetContextOutput = z.infer<typeof getAssetContextOutputSchema>;

// ---------------------------------------------------------------------------
// Slice E -- agent draft/proposal provenance (owner spec §22). Same slice-B convention as above
// (no `credentialRef`; MCP/CLI calls `channelAccessCore.assertActiveChannel` first). Reused
// unchanged from `@/lib/ai-localization/schemas` (AGENTS.md §D) -- no shape transformation of its
// own, so re-exported directly rather than duplicated.
// ---------------------------------------------------------------------------

export const getGenerationProvenanceInputSchema = aiLocalizationGetGenerationProvenanceInputSchema;
export const getGenerationProvenanceOutputSchema = storedGenerationProvenanceSchema.nullable();

export type GetGenerationProvenanceInput = z.infer<typeof getGenerationProvenanceInputSchema>;
export type GetGenerationProvenanceOutput = z.infer<typeof getGenerationProvenanceOutputSchema>;

// ---------------------------------------------------------------------------
// Slice G -- Content Proposal / external artifact registration (owner spec §18/§19/§20). Same
// slice-B convention as above (no `credentialRef`; MCP/CLI calls
// `channelAccessCore.assertActiveChannel` first). Reused unchanged from
// `@/lib/content-proposals/schemas` (AGENTS.md §D) -- no shape transformation of its own, so
// re-exported directly rather than duplicated.
// ---------------------------------------------------------------------------

export const createContentProposalInputSchema = contentProposalCreateContentProposalInputSchema;
export const createContentProposalOutputSchema = contentProposalCreateContentProposalOutputSchema;
export const getContentProposalInputSchema = contentProposalGetContentProposalInputSchema;
export const getContentProposalOutputSchema = contentProposalGetContentProposalOutputSchema;
export const listContentProposalsInputSchema = contentProposalListContentProposalsInputSchema;
export const listContentProposalsOutputSchema = contentProposalListContentProposalsOutputSchema;

export type CreateContentProposalInput = z.infer<typeof createContentProposalInputSchema>;
export type CreateContentProposalOutput = z.infer<typeof createContentProposalOutputSchema>;
export type GetContentProposalInput = z.infer<typeof getContentProposalInputSchema>;
export type GetContentProposalOutput = z.infer<typeof getContentProposalOutputSchema>;
export type ListContentProposalsInput = z.infer<typeof listContentProposalsInputSchema>;
export type ListContentProposalsOutput = z.infer<typeof listContentProposalsOutputSchema>;

// ---------------------------------------------------------------------------
// Slice G2 -- external artifact registration (owner spec §19). Same reuse discipline as above.
// ---------------------------------------------------------------------------

export const registerExternalArtifactInputSchema = contentProposalRegisterExternalArtifactInputSchema;
export const registerExternalArtifactOutputSchema = contentProposalRegisterExternalArtifactOutputSchema;
export const listProposalArtifactsInputSchema = contentProposalListProposalArtifactsInputSchema;
export const listProposalArtifactsOutputSchema = contentProposalListProposalArtifactsOutputSchema;

export type RegisterExternalArtifactInput = z.infer<typeof registerExternalArtifactInputSchema>;
export type RegisterExternalArtifactOutput = z.infer<typeof registerExternalArtifactOutputSchema>;
export type ListProposalArtifactsInput = z.infer<typeof listProposalArtifactsInputSchema>;
export type ListProposalArtifactsOutput = z.infer<typeof listProposalArtifactsOutputSchema>;

// ---------------------------------------------------------------------------
// Slice I -- operations-workspace file surfacing (owner spec §3/§30). Same reuse discipline.
// ---------------------------------------------------------------------------

export const operationsWorkspaceListFilesInputSchema = rawOperationsWorkspaceListFilesInputSchema;
export const operationsWorkspaceListFilesOutputSchema = rawOperationsWorkspaceListFilesOutputSchema;
export const operationsWorkspaceGetFileInputSchema = rawOperationsWorkspaceGetFileInputSchema;
export const operationsWorkspaceGetFileOutputSchema = rawOperationsWorkspaceGetFileOutputSchema;

export type OperationsWorkspaceListFilesInput = z.infer<typeof operationsWorkspaceListFilesInputSchema>;
export type OperationsWorkspaceListFilesOutput = z.infer<typeof operationsWorkspaceListFilesOutputSchema>;
export type OperationsWorkspaceGetFileInput = z.infer<typeof operationsWorkspaceGetFileInputSchema>;
export type OperationsWorkspaceGetFileOutput = z.infer<typeof operationsWorkspaceGetFileOutputSchema>;

// ---------------------------------------------------------------------------
// Slice K -- comparable-content context (owner spec §10). Same reuse discipline.
// ---------------------------------------------------------------------------

export const findComparableVideosInputSchema = rawFindComparableVideosInputSchema;
/** SDK-facing only (relaxed `credentialRef` cross-field rule) -- see this schema's own doc
 * comment in `comparable-content/schemas.ts`. Never used for the handler's or domain service's
 * own (full, refined) validation. */
export const findComparableVideosSdkInputSchema = rawFindComparableVideosBaseObjectSchema;

/**
 * This module's own OUTPUT is the raw comparable-content result PLUS `metricDefinitions`/
 * `freshness` -- same enrichment `queryVideoAnalytics` already adds over its own wrapped
 * capability's raw result (owner spec §9: "every result must include metric definitions"). `null`
 * for both unless `performanceMetric` was actually requested (nothing to describe otherwise).
 */
export const findComparableVideosContextOutputSchema = rawFindComparableVideosOutputSchema
  .extend({
    metricDefinitions: z.array(metricDefinitionSchema).nullable(),
    freshness: analyticsFreshnessSchema.nullable(),
  })
  .strict();

export type FindComparableVideosInput = z.infer<typeof findComparableVideosInputSchema>;
export type FindComparableVideosContext = z.infer<typeof findComparableVideosContextOutputSchema>;

// ---------------------------------------------------------------------------
// Slice L -- performance ↔ asset linkage (owner spec §16). Same reuse discipline.
// ---------------------------------------------------------------------------

export const listAssetPerformanceInputSchema = rawListAssetPerformanceInputSchema;
/** SDK-facing only (relaxed `credentialRef`/cross-field rules) -- see this schema's own doc
 * comment in `asset-performance/schemas.ts`, same precedent as slice K's
 * `findComparableVideosSdkInputSchema`. Never used for the handler's or domain service's own
 * (full, refined) validation. */
export const listAssetPerformanceSdkInputSchema = rawListAssetPerformanceBaseObjectSchema;

/**
 * This module's own OUTPUT is the raw asset-performance result PLUS `metricDefinitions`/
 * `freshness` -- same enrichment `queryVideoAnalytics`/slice K's own wrapper already add over
 * their wrapped capabilities' raw results (owner spec §9). `null` for both unless
 * `performanceMetric` was actually requested.
 */
export const listAssetPerformanceContextOutputSchema = rawListAssetPerformanceOutputSchema
  .extend({
    metricDefinitions: z.array(metricDefinitionSchema).nullable(),
    freshness: analyticsFreshnessSchema.nullable(),
  })
  .strict();

export type ListAssetPerformanceInput = z.infer<typeof listAssetPerformanceInputSchema>;
export type ListAssetPerformanceContext = z.infer<typeof listAssetPerformanceContextOutputSchema>;
