import { z } from "zod";
import { credentialRefSchema } from "@/lib/video-metadata/schemas";
export { parseWithSchema, formatZodError } from "./contracts";

const thumbnailInfoSchema = z
  .object({
    url: z.string().min(1),
    width: z.number().int().nullable(),
    height: z.number().int().nullable(),
  })
  .strict();

const localeMetadataSchema = z
  .object({
    title: z.string(),
    description: z.string(),
  })
  .strict();

const syncedChannelSchema = z
  .object({
    channelId: z.string().min(1),
    title: z.string(),
    thumbnailUrl: z.string().nullable(),
    uploadsPlaylistId: z.string().min(1),
    connectedUserId: z.string().nullable(),
    connectedAt: z.string(),
    lastSyncedAt: z.string().nullable(),
  })
  .strict();

const syncedVideoSchema = z
  .object({
    videoId: z.string().min(1),
    channelId: z.string().min(1),
    title: z.string(),
    description: z.string(),
    publishedAt: z.string(),
    privacyStatus: z.string(),
    defaultLanguage: z.string().nullable(),
    defaultAudioLanguage: z.string().nullable(),
    thumbnails: z.record(z.string(), thumbnailInfoSchema),
    existingLocalizations: z.record(z.string(), localeMetadataSchema),
    existingLocalizationLanguages: z.array(z.string()),
    lastSyncedAt: z.string(),
    etag: z.string().nullable(),
    viewCount: z.number().int().nullable(),
    commentCount: z.number().int().nullable(),
    likeCount: z.number().int().nullable(),
    publishAt: z.string().nullable(),
    durationSeconds: z.number().int().nullable().optional(),
    liveBroadcastContent: z.string().nullable().optional(),
    tags: z.array(z.string()).nullable(),
    /** BL-282: `shorts` | `live` | `regular`; null = unknown. */
    contentFormat: z.enum(["shorts", "live", "regular"]).nullable().optional(),
  })
  .strict();

export const syncChannelInputSchema = z
  .object({
    credentialRef: credentialRefSchema,
    channelId: z.string().min(1).optional(),
  })
  .strict();

export const syncChannelOutputSchema = z
  .object({
    channel: syncedChannelSchema,
    videoCount: z.number().int().nonnegative(),
    syncedAt: z.string(),
    hiddenRemovedVideoIds: z.array(z.string()),
    removedCheck: z.enum(["done", "skipped_empty_list", "skipped_not_owner"]),
  })
  .strict();

export const listChannelsInputSchema = z
  .object({
    credentialRef: credentialRefSchema,
  })
  .strict();

export const listChannelsOutputSchema = z
  .object({
    channels: z.array(syncedChannelSchema),
  })
  .strict();

/** Fields a caller may ask `channel_video_list` for (video fields; `videoId` is always included). */
export const SYNCED_VIDEO_FIELDS = [
  "videoId",
  "channelId",
  "title",
  "description",
  "publishedAt",
  "privacyStatus",
  "defaultLanguage",
  "defaultAudioLanguage",
  "thumbnails",
  "existingLocalizations",
  "existingLocalizationLanguages",
  "lastSyncedAt",
  "etag",
  "viewCount",
  "commentCount",
  "likeCount",
  "publishAt",
  "durationSeconds",
  "liveBroadcastContent",
  "tags",
  "contentFormat",
] as const;

export const listSyncedVideosInputSchema = z
  .object({
    credentialRef: credentialRefSchema,
    channelId: z.string().min(1),
    /** Only these fields per video (plus `videoId`). Omitted = every field, as before. */
    fields: z.array(z.enum(SYNCED_VIDEO_FIELDS)).min(1).optional(),
    /** Page size; with `offset` selects a page. Omitted (with no `offset`) = every video, as before. */
    limit: z.number().int().min(1).max(500).optional(),
    offset: z.number().int().min(0).optional(),
    /**
     * BL-243: only these videos (1-50 ids) of the channel, in the order asked; the answer also says which of them a sync found
     * removed on YouTube and which this copy does not have. Omitted = every video, as before.
     */
    videoIds: z.array(z.string().min(1)).min(1).max(50).optional(),
  })
  .strict();

export const listSyncedVideosOutputSchema = z
  .object({
    channelId: z.string().min(1),
    videos: z.array(syncedVideoSchema),
  })
  .strict();

/** Result when `fields`, `limit` or `offset` was given: projected videos plus paging info. */
export const listSyncedVideosPagedOutputSchema = z
  .object({
    channelId: z.string().min(1),
    videos: z.array(z.record(z.string(), z.unknown())),
    total: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
    /** `offset` of the next page, or `null` on the last page. */
    nextOffset: z.number().int().nonnegative().nullable(),
  })
  .strict();

/** BL-243: the answer with `videoIds` -- the paged shape plus what was not listed and why. */
export const listSyncedVideosByIdOutputSchema = listSyncedVideosPagedOutputSchema
  .extend({
    /** Asked ids a complete sync found removed on YouTube (deleted), with when (ISO). */
    removed: z.array(z.object({ videoId: z.string(), removedAt: z.string() }).strict()),
    /** Asked ids this copy does not have for the channel (never synced, uploaded after the last sync, or another channel's). */
    notFound: z.array(z.string()),
    /** When a channel sync last completed the removed-on-YouTube check (ISO); `removed` is as of then. Null: never. */
    checkedAt: z.string().nullable(),
  })
  .strict();

export type SyncChannelInput = z.infer<typeof syncChannelInputSchema>;
export type SyncChannelOutput = z.infer<typeof syncChannelOutputSchema>;
export type ListChannelsInput = z.infer<typeof listChannelsInputSchema>;
export type ListChannelsOutput = z.infer<typeof listChannelsOutputSchema>;
export type ListSyncedVideosInput = z.infer<typeof listSyncedVideosInputSchema>;
export type ListSyncedVideosOutput = z.infer<typeof listSyncedVideosOutputSchema>;
