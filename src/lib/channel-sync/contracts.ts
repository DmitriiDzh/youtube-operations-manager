import {
  DomainError,
  isDomainError,
  parseWithSchema,
  formatZodError,
  mapUnknownError,
  type CredentialRef,
  type DomainErrorCode,
  type DomainErrorShape,
  type ResolvedCredentials,
} from "@/lib/shared-domain";

export type { CredentialRef, DomainErrorCode, DomainErrorShape, ResolvedCredentials };
export { DomainError, isDomainError, parseWithSchema, formatZodError, mapUnknownError };

export type ThumbnailInfo = {
  url: string;
  width: number | null;
  height: number | null;
};

export type LocaleMetadata = {
  title: string;
  description: string;
};

export type SyncedChannel = {
  channelId: string;
  title: string;
  thumbnailUrl: string | null;
  uploadsPlaylistId: string;
  connectedUserId: string | null;
  connectedAt: string;
  lastSyncedAt: string | null;
};

export type SyncedVideo = {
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
  existingLocalizationLanguages: string[];
  lastSyncedAt: string;
  etag: string | null;
  viewCount: number | null;
  commentCount: number | null;
  likeCount: number | null;
  publishAt: string | null;
  /** FO-REQ-0015 item 6: stored by the sync (`contentDetails.duration`, seconds; null when unknown, never 0). */
  durationSeconds?: number | null;
  /** FO-REQ-0015 item 6: YouTube's own `snippet.liveBroadcastContent` (`none` | `live` | `upcoming`), null when unknown. */
  liveBroadcastContent?: string | null;
  /** FO-REQ-0056: YouTube's `snippet.tags` as of the last sync (`[]` = none); null = not read yet (synced before tags were stored). */
  tags: string[] | null;
  /** BL-282: the video's content format from YouTube Analytics or an app-run broadcast; null = unknown (never guessed as regular). */
  contentFormat?: "shorts" | "live" | "regular" | null;
};

export type ChannelForSync = {
  channelId: string;
  title: string;
  thumbnailUrl: string | null;
  uploadsPlaylistId: string;
  /** BL-118: when the channel was created on YouTube (`snippet.publishedAt`); null if the API omitted it. */
  publishedAt?: string | null;
};

export type VideoSyncMetadata = {
  videoId: string;
  title: string;
  description: string;
  publishedAt: string;
  privacyStatus: string;
  defaultLanguage: string | null;
  defaultAudioLanguage: string | null;
  thumbnails: Record<string, ThumbnailInfo>;
  existingLocalizations: Record<string, LocaleMetadata>;
  etag: string | null;
  // Nullable: the `statistics` part can be absent from a YouTube API response (e.g. comments
  // disabled omits commentCount) -- never defaulted to 0, which would assert a false fact.
  viewCount: number | null;
  commentCount: number | null;
  likeCount: number | null;
  durationSeconds: number | null;
  /** `snippet.liveBroadcastContent` from the sync read; absent/null = unknown. */
  liveBroadcastContent?: string | null;
  /** FO-REQ-0056: `snippet.tags` from the sync read; `[]` when the video has none. */
  tags: string[];
  publishAt: string | null;
};

export type SyncChannelResult = {
  channel: SyncedChannel;
  videoCount: number;
  syncedAt: string;
  /** Videos this sync newly hid because they are no longer in the channel's uploads on YouTube (owner, 2026-10-14). */
  hiddenRemovedVideoIds: string[];
  /** Whether that check ran: skipped when the uploads list came back empty or the reader is not the channel's recorded owner. */
  removedCheck: "done" | "skipped_empty_list" | "skipped_not_owner";
};
