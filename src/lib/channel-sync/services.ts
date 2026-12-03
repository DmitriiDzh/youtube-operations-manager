import type { ProgressReporter } from "@/lib/operation-progress";
import { assertBoundChannel } from "@/lib/channel-identity";
import { YOUTUBE_READ_SCOPE } from "@/lib/auth";
import type { ChannelAccessService } from "@/lib/channel-access";
import {
  DomainError,
  mapUnknownError,
  type ChannelForSync,
  type LocaleMetadata,
  type ResolvedCredentials,
  type SyncChannelResult,
  type SyncedChannel,
  type SyncedVideo,
  type ThumbnailInfo,
  type VideoSyncMetadata,
} from "./contracts";
import {
  listChannelsInputSchema,
  listChannelsOutputSchema,
  listSyncedVideosByIdOutputSchema,
  listSyncedVideosInputSchema,
  listSyncedVideosPagedOutputSchema,
  listSyncedVideosOutputSchema,
  parseWithSchema,
  syncChannelInputSchema,
  syncChannelOutputSchema,
} from "./schemas";

export type StoredChannelRecord = {
  channelId: string;
  title: string;
  thumbnailUrl: string | null;
  uploadsPlaylistId: string;
  connectedUserId: string | null;
  connectedAt: Date;
  lastSyncedAt: Date | null;
  /** BL-243: when a sync last completed the removed-on-YouTube check (absent in older stores: unknown). */
  removedCheckAt?: Date | null;
};

export type StoredVideoRecord = {
  videoId: string;
  channelId: string;
  title: string;
  description: string;
  publishedAt: string;
  privacyStatus: string;
  defaultLanguage: string | null;
  defaultAudioLanguage: string | null;
  thumbnails: Record<string, ThumbnailInfo>;
  existingLocalizations: Record<string, LocaleMetadata>;
  etag: string | null;
  viewCount: number | null;
  commentCount: number | null;
  likeCount: number | null;
  durationSeconds: number | null;
  liveBroadcastContent?: string | null;
  /** FO-REQ-0056: null = not read since tags were stored (absent in older stores: the same). */
  tags?: string[] | null;
  /** BL-282: the video's content format (`shorts` | `live` | `regular`); null/absent = unknown, never guessed. */
  contentFormat?: "shorts" | "live" | "regular" | null;
  publishAt: string | null;
  lastSyncedAt: Date;
};

type ServiceDependencies = {
  authResolver: {
    resolve(args: {
      credentialRef: unknown;
      requiredScopes: readonly string[];
    }): Promise<ResolvedCredentials>;
  };
  youtubeApi: {
    getChannelForSync(args: {
      credentials: ResolvedCredentials;
      channelId?: string;
    }): Promise<ChannelForSync | null>;
    listUploadsPlaylistVideoIds(args: {
      credentials: ResolvedCredentials;
      uploadsPlaylistId: string;
      /** Optional: running count of uploads found, after each page. */
      onPage?: (found: number) => void;
    }): Promise<string[]>;
    getVideosMetadataBatch(args: {
      credentials: ResolvedCredentials;
      videoIds: string[];
      /** Optional: `(ids processed, total)` after each chunk. Still ONE logical call for all ids. */
      onProgress?: (done: number, total: number) => void;
    }): Promise<VideoSyncMetadata[]>;
  };
  channelStore: {
    upsertChannel(args: {
      channelId: string;
      title: string;
      thumbnailUrl: string | null;
      uploadsPlaylistId: string;
      /** `undefined` = leave the stored owner unchanged (never cleared by a sync). */
      connectedUserId?: string;
      /** BL-118: the channel's creation time on YouTube; `null`/`undefined` leaves a stored value untouched. */
      publishedAt?: string | null;
    }): Promise<void>;
    /** BL-243: `removedCheckAt` only when this sync completed the removed-on-YouTube check. */
    markChannelSynced(channelId: string, syncedAt: Date, removedCheckAt?: Date): Promise<void>;
    listChannels(): Promise<StoredChannelRecord[]>;
    getChannel(channelId: string): Promise<StoredChannelRecord | null>;
    upsertVideos(
      entries: Array<{
        videoId: string;
        channelId: string;
        title: string;
        description: string;
        publishedAt: string;
        privacyStatus: string;
        defaultLanguage: string | null;
        defaultAudioLanguage: string | null;
        thumbnails: Record<string, ThumbnailInfo>;
        existingLocalizations: Record<string, LocaleMetadata>;
        etag: string | null;
        viewCount: number | null;
        commentCount: number | null;
        likeCount: number | null;
        durationSeconds: number | null;
        liveBroadcastContent?: string | null;
        tags: string[];
        publishAt: string | null;
      }>,
      syncedAt: Date
    ): Promise<void>;
    listVideosByChannel(channelId: string): Promise<StoredVideoRecord[]>;
    /** BL-243: the channel's stored videos among `videoIds`, visible and removed, each with its removed mark (one narrow select). */
    listVideosByIds(channelId: string, videoIds: readonly string[]): Promise<Array<StoredVideoRecord & { removedAt: Date | null }>>;
    /**
     * Marks this channel's unmarked stored videos whose ids are not in `presentVideoIds` and that were last synced before
     * `listedAt`; clears the mark of every listed id. Returns the ids it marked.
     */
    markVideosRemovedOnYoutube(channelId: string, presentVideoIds: string[], at: Date, listedAt: Date): Promise<string[]>;
  };
  logger: {
    info(payload: { event: string; context?: Record<string, unknown> }): void;
    error(payload: { event: string; context?: Record<string, unknown> }): void;
  };
  channelAccess: ChannelAccessService;
};

/** One page of videos (`offset`, `limit`) with only the asked `fields` (plus `videoId`): the paged answers' shared part. */
function pageOfVideos(all: SyncedVideo[], input: { fields?: readonly string[]; limit?: number; offset?: number }) {
  const offset = input.offset ?? 0;
  const page = input.limit === undefined ? all.slice(offset) : all.slice(offset, offset + input.limit);
  const wanted = input.fields ? ["videoId", ...input.fields.filter((f) => f !== "videoId")] : null;
  const videos = wanted ? page.map((video) => Object.fromEntries(wanted.map((field) => [field, video[field as keyof typeof video]]))) : page;
  const end = offset + page.length;
  return { videos, total: all.length, offset, nextOffset: end < all.length ? end : null };
}

function mapStoredChannel(record: StoredChannelRecord): SyncedChannel {
  return {
    channelId: record.channelId,
    title: record.title,
    thumbnailUrl: record.thumbnailUrl,
    uploadsPlaylistId: record.uploadsPlaylistId,
    connectedUserId: record.connectedUserId,
    connectedAt: record.connectedAt.toISOString(),
    lastSyncedAt: record.lastSyncedAt ? record.lastSyncedAt.toISOString() : null,
  };
}

function mapStoredVideo(record: StoredVideoRecord): SyncedVideo {
  return {
    videoId: record.videoId,
    channelId: record.channelId,
    title: record.title,
    description: record.description,
    publishedAt: record.publishedAt,
    privacyStatus: record.privacyStatus,
    defaultLanguage: record.defaultLanguage,
    defaultAudioLanguage: record.defaultAudioLanguage,
    thumbnails: record.thumbnails,
    existingLocalizations: record.existingLocalizations,
    existingLocalizationLanguages: Object.keys(record.existingLocalizations).sort(),
    lastSyncedAt: record.lastSyncedAt.toISOString(),
    etag: record.etag,
    viewCount: record.viewCount,
    commentCount: record.commentCount,
    likeCount: record.likeCount,
    publishAt: record.publishAt,
    durationSeconds: record.durationSeconds ?? null,
    liveBroadcastContent: record.liveBroadcastContent ?? null,
    tags: record.tags ?? null,
    contentFormat: record.contentFormat ?? null,
  };
}

function getCredentialUserId(credentialRef: unknown): string | null {
  return credentialRef !== null &&
    typeof credentialRef === "object" &&
    "userId" in credentialRef &&
    typeof (credentialRef as { userId?: unknown }).userId === "string"
    ? (credentialRef as { userId: string }).userId
    : null;
}

export function createChannelSyncServices(deps: ServiceDependencies) {
  return {
    async syncChannel(input: unknown, options: { progress?: ProgressReporter } = {}): Promise<SyncChannelResult> {
      const parsedInput = parseWithSchema(syncChannelInputSchema, input, "sync channel input");
      // BL-287 review fix 3 (ADR 0079 §3): a draft channel has no YouTube channel -- refused before any credential is resolved.
      assertBoundChannel(parsedInput.channelId);
      const progress = options.progress;

      try {
        progress?.stage("Resolving the channel on YouTube");
        const credentials = await deps.authResolver.resolve({
          credentialRef: parsedInput.credentialRef,
          requiredScopes: [YOUTUBE_READ_SCOPE],
        });

        const channel = await deps.youtubeApi.getChannelForSync({
          credentials,
          channelId: parsedInput.channelId,
        });

        if (!channel) {
          throw new DomainError({
            code: "not_found",
            message: "Cannot resolve channel for synchronization",
            details: { channelId: parsedInput.channelId ?? null },
          });
        }

        const connectedUserId = getCredentialUserId(parsedInput.credentialRef);

        // Only an *implicit* resolution (no explicit channelId -- i.e. "sync my channel",
        // channels.list({mine:true}) under the hood) is trustworthy evidence of which channel
        // this session's live OAuth token actually grants. An explicit channelId is a public,
        // unauthenticated-scope lookup (see getChannelForSync) and must never make some other
        // channel "active" just because it happened to be re-synced.
        if (!parsedInput.channelId && connectedUserId) {
          await deps.channelAccess.activateChannel({
            userId: connectedUserId,
            channelId: channel.channelId,
          });
        }

        await deps.channelStore.upsertChannel({
          channelId: channel.channelId,
          title: channel.title,
          thumbnailUrl: channel.thumbnailUrl,
          uploadsPlaylistId: channel.uploadsPlaylistId,
          // Architecture audit 2026-10-01 (H3): only the implicit "my channel" resolution is evidence
          // of which Google identity OWNS this channel. An explicit-id sync is a public lookup and a
          // credential without a user id (raw access token) proves nothing -- neither may re-own or
          // disconnect the channel (that column now also decides agent-token validity, Phase 12).
          connectedUserId: !parsedInput.channelId && connectedUserId ? connectedUserId : undefined,
          publishedAt: channel.publishedAt,
        });

        progress?.stage("Listing uploads");
        // Whole seconds (the column's precision): a row saved in this second by an overlapping sync is never taken for older.
        const listedAt = new Date(Math.floor(Date.now() / 1000) * 1000);
        const videoIds = await deps.youtubeApi.listUploadsPlaylistVideoIds({
          credentials,
          uploadsPlaylistId: channel.uploadsPlaylistId,
          onPage: progress ? (found) => progress.stage(`Listing uploads \u2014 ${found} found`) : undefined,
        });

        progress?.counts(0, videoIds.length);
        progress?.stage("Reading video details");
        const videoMetadata = await deps.youtubeApi.getVideosMetadataBatch({
          credentials,
          videoIds,
          onProgress: progress ? (done, total) => progress.counts(done, total) : undefined,
        });

        progress?.stage("Saving videos locally");

        const syncedAt = new Date();

        await deps.channelStore.upsertVideos(
          videoMetadata.map((video) => ({
            videoId: video.videoId,
            channelId: channel.channelId,
            title: video.title,
            description: video.description,
            publishedAt: video.publishedAt,
            privacyStatus: video.privacyStatus,
            defaultLanguage: video.defaultLanguage,
            defaultAudioLanguage: video.defaultAudioLanguage,
            thumbnails: video.thumbnails,
            existingLocalizations: video.existingLocalizations,
            etag: video.etag,
            viewCount: video.viewCount,
            commentCount: video.commentCount,
            likeCount: video.likeCount,
            durationSeconds: video.durationSeconds,
            liveBroadcastContent: video.liveBroadcastContent,
            tags: video.tags,
            publishAt: video.publishAt,
          })),
          syncedAt
        );

        // Owner instruction 2026-10-14 (Telegram msgs 2770/2775, option "б"): a stored video no longer in the uploads is hidden
        // with a "removed on YouTube" mark, never deleted. Only from a complete read (any failed page threw above), only against
        // the playlist ids (an id `videos.list` left out still exists), never from an empty list (fail closed), and only when the
        // reading identity is the channel's recorded owner: anyone else's read of the uploads lacks the private and scheduled videos.
        const owner = (await deps.channelStore.getChannel(channel.channelId))?.connectedUserId ?? null;
        let removedCheck: SyncChannelResult["removedCheck"] = "done";
        let hiddenRemovedVideoIds: string[] = [];
        if (!connectedUserId || owner !== connectedUserId) removedCheck = "skipped_not_owner";
        else if (videoIds.length === 0) removedCheck = "skipped_empty_list";
        else hiddenRemovedVideoIds = await deps.channelStore.markVideosRemovedOnYoutube(channel.channelId, videoIds, syncedAt, listedAt);

        // BL-243: the removed check's own time (the packages' `checkedAt`) only when it ran -- as of when the uploads list was read.
        await deps.channelStore.markChannelSynced(channel.channelId, syncedAt, removedCheck === "done" ? listedAt : undefined);
        progress?.counts(videoMetadata.length, videoMetadata.length);

        const storedChannel = await deps.channelStore.getChannel(channel.channelId);
        if (!storedChannel) {
          throw new DomainError({
            code: "not_found",
            message: "Channel disappeared immediately after sync persistence",
            details: { channelId: channel.channelId },
          });
        }

        const output = parseWithSchema(
          syncChannelOutputSchema,
          {
            channel: mapStoredChannel(storedChannel),
            videoCount: videoMetadata.length,
            syncedAt: syncedAt.toISOString(),
            hiddenRemovedVideoIds,
            removedCheck,
          },
          "sync channel output"
        );

        deps.logger.info({
          event: "channel_sync.sync.success",
          context: { channelId: channel.channelId, videoCount: videoMetadata.length, removedCheck, hiddenRemovedVideoIds },
        });

        return output;
      } catch (error) {
        const mapped = mapUnknownError(error, "update_failed");
        deps.logger.error({ event: "channel_sync.sync.error", context: { code: mapped.code } });
        throw mapped;
      }
    },

    async listChannels(input: unknown) {
      const parsedInput = parseWithSchema(listChannelsInputSchema, input, "list channels input");

      try {
        const userId = getCredentialUserId(parsedInput.credentialRef);
        const activeChannelId = await deps.channelAccess.getActiveChannelId(userId);
        const records = await deps.channelStore.listChannels();
        const visible = records.filter((record) => record.channelId === activeChannelId);
        return parseWithSchema(
          listChannelsOutputSchema,
          { channels: visible.map(mapStoredChannel) },
          "list channels output"
        );
      } catch (error) {
        throw mapUnknownError(error, "unauthorized");
      }
    },

    async listSyncedVideos(input: unknown) {
      const parsedInput = parseWithSchema(
        listSyncedVideosInputSchema,
        input,
        "list synced videos input"
      );

      try {
        const userId = getCredentialUserId(parsedInput.credentialRef);
        await deps.channelAccess.assertActiveChannel({
          userId,
          channelId: parsedInput.channelId,
        });

        if (parsedInput.videoIds) {
          // BL-243: only the asked videos of THIS channel, in the order asked (each once): narrow reads of those ids only -- their
          // presence, the visible ones' rows, and the channel's last completed removed check (`checkedAt`).
          const asked = [...new Set(parsedInput.videoIds)];
          const [rows, channel] = await Promise.all([deps.channelStore.listVideosByIds(parsedInput.channelId, asked), deps.channelStore.getChannel(parsedInput.channelId)]);
          const byId = new Map(rows.filter((row) => row.removedAt === null).map((row) => [row.videoId, row]));
          const removedById = new Map(rows.flatMap((row) => (row.removedAt ? [[row.videoId, row.removedAt] as const] : [])));
          const listed = asked.flatMap((id) => {
            const record = byId.get(id);
            return record ? [mapStoredVideo(record)] : [];
          });
          return parseWithSchema(
            listSyncedVideosByIdOutputSchema,
            {
              channelId: parsedInput.channelId,
              ...pageOfVideos(listed, parsedInput),
              removed: asked.flatMap((id) => {
                const at = removedById.get(id);
                return at ? [{ videoId: id, removedAt: at.toISOString() }] : [];
              }),
              notFound: asked.filter((id) => !byId.has(id) && !removedById.has(id)),
              checkedAt: channel?.removedCheckAt?.toISOString() ?? null,
            },
            "list synced videos by id output"
          );
        }
        const records = await deps.channelStore.listVideosByChannel(parsedInput.channelId);
        if (parsedInput.fields || parsedInput.limit !== undefined || parsedInput.offset !== undefined) {
          return parseWithSchema(
            listSyncedVideosPagedOutputSchema,
            { channelId: parsedInput.channelId, ...pageOfVideos(records.map(mapStoredVideo), parsedInput) },
            "list synced videos paged output"
          );
        }
        return parseWithSchema(
          listSyncedVideosOutputSchema,
          {
            channelId: parsedInput.channelId,
            videos: records.map(mapStoredVideo),
          },
          "list synced videos output"
        );
      } catch (error) {
        throw mapUnknownError(error, "unauthorized");
      }
    },
  };
}

export type ChannelSyncServices = ReturnType<typeof createChannelSyncServices>;
