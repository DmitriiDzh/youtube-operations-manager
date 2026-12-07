import { z } from "zod";
export { parseWithSchema, formatZodError } from "./contracts";

/** `.strict()`: an extra field (a `path`, a `fileName`) is rejected, never ignored -- the agent has no say over where or under what name files land. */
export const exportResearchDataInputSchema = z
  .object({
    /** The caller's active channel: its workspace folder receives the files. */
    channelId: z.string().min(1).max(64),
    /** Research (watchlist) channels to export. Omitted = every watchlist channel the caller may see. */
    researchChannelIds: z.array(z.string().min(1).max(64)).min(1).max(200).optional(),
    /** Also write our own channel's public videos in the same columns. */
    includeOwnChannel: z.boolean().default(true),
    /** `csv` is spreadsheet-safe text (formula-leading text gets an apostrophe); `json` keeps every value exactly as stored. */
    formats: z.array(z.enum(["csv", "json"])).min(1).max(2).default(["csv"]),
  })
  .strict();

export type ExportResearchDataInput = z.infer<typeof exportResearchDataInputSchema>;

/** Compact bulk read of the watchlist (several channels in one call, paged). Local read; nothing is written. */
export const listResearchOverviewInputSchema = z
  .object({
    /** Omitted = every watchlist channel the caller may see. */
    channelIds: z.array(z.string().min(1).max(64)).min(1).max(200).optional(),
    limit: z.number().int().min(1).max(200).default(50),
    offset: z.number().int().min(0).default(0),
  })
  .strict();

export type ListResearchOverviewInput = z.infer<typeof listResearchOverviewInputSchema>;

/** BL-292 (COMPETITOR_THUMBNAILS_PLAN.md §3): the most images one call writes per side (competitors; our own with includeOwnChannel). */
export const COMPETITOR_THUMBNAILS_MAX_LIMIT = 200;

/**
 * BL-292: competitor thumbnail export. `.strict()` like the research export: no path, folder or file name can be given. `minRatio` and
 * `sort: "ratio"` are accepted by the schema (as is `shortsOnly` with `longOnly`, refused by the service: a plain object schema keeps the MCP
 * listing simple) so the service can refuse them with a named reason (`competitor_ratio_not_available`,
 * plan D6) instead of an unknown-field error.
 */
export const exportCompetitorThumbnailsInputSchema = z
  .object({
    channelId: z.string().min(1).max(64),
    days: z.number().int().min(1).max(365).default(90),
    limit: z.number().int().min(1).max(COMPETITOR_THUMBNAILS_MAX_LIMIT).default(50),
    shortsOnly: z.boolean().default(false),
    longOnly: z.boolean().default(false),
    sort: z.enum(["views", "publishedAt", "ratio"]).default("views"),
    minRatio: z.number().min(0).max(1_000_000).optional(),
    includeOwnChannel: z.boolean().default(false),
    watchlistChannelIds: z.array(z.string().min(1).max(64)).min(1).max(200).optional(),
    formats: z.array(z.enum(["csv", "json"])).min(1).max(2).default(["csv"]),
  })
  .strict();

export type ExportCompetitorThumbnailsInput = z.infer<typeof exportCompetitorThumbnailsInputSchema>;
