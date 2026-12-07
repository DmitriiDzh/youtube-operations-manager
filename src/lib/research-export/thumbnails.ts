import path from "node:path";
import { API_DATA_RETENTION_DAYS, YOUTUBE_API_SNAPSHOT_SOURCES } from "@/lib/youtube-data-policy/contracts";
import type { ThumbnailImageResult, ThumbnailImageVariant } from "@/lib/youtube-read-gateway";
import { DomainError, type LedgerFileRecord, type OwnVideoForExport, type ThumbnailImageFormat, type WatchlistContextForExport } from "./contracts";
import { toCsv, type CsvCell } from "./csv";
import { exportCompetitorThumbnailsInputSchema, parseWithSchema, type ExportCompetitorThumbnailsInput } from "./schemas";
import { resolveResearchExportsDir, stamp, type ResearchExportDeps } from "./services";

/**
 * BL-292 (docs/roadmap/plans/COMPETITOR_THUMBNAILS_PLAN.md, ADR 0019 amendment BL-292): a batch of competitor thumbnail images for one
 * channel's research watchlist, written flat into that channel's `99 Data Exchange/From YTM/` with one CSV/JSON index. Selection uses only
 * stored snapshots (no Data API call); images come through the read gateway's thumbnail child. Every file is recorded in the research
 * export ledger before it is written, so the existing ledger-only sweep deletes it when its 30 days (III.E.4.d) are over.
 */

/** Stable column order of the index (plan AC-CT-11). */
export const COMPETITOR_THUMBNAIL_INDEX_COLUMNS = [
  "number",
  "fileName",
  "videoId",
  "channel",
  "channelId",
  "ownChannel",
  "title",
  "publishedAt",
  "observedAt",
  "views",
  "durationSeconds",
  "outlierRatio",
  "imageVariant",
  "imageStatus",
  "error",
] as const;

export type CompetitorThumbnailIndexRow = Record<(typeof COMPETITOR_THUMBNAIL_INDEX_COLUMNS)[number], CsvCell>;

/** Plan D7: a video of at most this many seconds counts as short for `shortsOnly` / `longOnly` (stored duration only; nothing is labelled). */
export const SHORT_MAX_SECONDS = 180;
/** Plan D4 / AC-CT-09: image downloads running at the same time. */
export const THUMBNAIL_DOWNLOAD_CONCURRENCY = 4;
/** Plan AC-CT-14: the fewest videos with known views a median is taken over; fewer = no ratio. */
export const RATIO_MIN_PEERS = 3;

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const API_SOURCES = new Set<string>(YOUTUBE_API_SNAPSHOT_SOURCES);

const RETENTION_NOTE =
  "Competitor thumbnails and the index rows about other channels are other channels' YouTube data: the Manager deletes each such file itself 30 days after the observation it came from (YouTube API policy III.E.4.d); treat any copy you make as short-lived too. Images of our own channel's videos have no expiry.";

export type CompetitorThumbnailCandidate = {
  videoId: string;
  channel: string;
  channelId: string;
  ownChannel: boolean;
  title: string | null;
  publishedAt: string | null;
  observedAt: string | null;
  views: number | null;
  durationSeconds: number | null;
  /** When files built from this row must be gone; null = our own channel (no expiry). */
  expiresAt: Date | null;
};

export type CompetitorThumbnailItem = {
  number: number;
  videoId: string;
  channelId: string;
  ownChannel: boolean;
  fileName: string | null;
  status: "written" | "failed";
  error: string | null;
};

export type ExportCompetitorThumbnailsResult = {
  generatedAt: string;
  exportsDir: string;
  index: Array<{ format: "csv" | "json"; path: string; rows: number; bytes: number; expiresAt: string | null }>;
  images: { written: number; failed: number };
  items: CompetitorThumbnailItem[];
  watchlistChannels: { exported: number };
  /** The earliest expiry among the files written (the index's, when it holds a competitor row); null = none expires. */
  expiresAt: string | null;
  retentionNote: string;
};

export type CompetitorThumbnailsDeps = ResearchExportDeps & {
  /** Data API reads toggle, checked once before anything is written (throws `data_api_reads_disabled`). */
  assertImageReadsAllowed(): Promise<void>;
  /** One video's public thumbnail through the read gateway; never throws for a failed image. */
  fetchThumbnail(videoId: string): Promise<ThumbnailImageResult>;
  /** Exclusive create of a binary file (fails when it exists). */
  writeNewBinaryFile(p: string, data: Uint8Array): Promise<void>;
};

const label = (channel: { channelId: string; handleOrUrl: string | null }) => channel.handleOrUrl?.trim() || channel.channelId;

function timeOf(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * One candidate per distinct competitor video: views and observedAt from its newest snapshot row; title, publishedAt and duration from the
 * newest row that has them. Its expiry is 30 days after the OLDEST row it took a value from; a row that is not API-sourced or has no
 * readable time counts as observed at `now` (fail closed: a competitor file always expires).
 */
export function competitorCandidates(contexts: WatchlistContextForExport[], now: Date): CompetitorThumbnailCandidate[] {
  const out: CompetitorThumbnailCandidate[] = [];
  for (const context of contexts) {
    const byVideo = new Map<string, WatchlistContextForExport["videoSnapshots"]>();
    for (const row of context.videoSnapshots) byVideo.set(row.videoId, [...(byVideo.get(row.videoId) ?? []), row]);
    for (const [videoId, rows] of byVideo) {
      const newestFirst = [...rows].sort((a, b) => (timeOf(b.observedAt) ?? -Infinity) - (timeOf(a.observedAt) ?? -Infinity));
      const used = new Set([newestFirst[0]]);
      const pick = <T>(read: (row: (typeof newestFirst)[number]) => T | null | undefined): T | null => {
        for (const row of newestFirst) {
          const value = read(row);
          if (value !== null && value !== undefined) {
            used.add(row);
            return value;
          }
        }
        return null;
      };
      const title = pick((row) => row.title);
      const publishedAt = pick((row) => row.publishedAt);
      const durationSeconds = pick((row) => row.durationSeconds);
      let oldest = now.getTime();
      for (const row of used) {
        const time = API_SOURCES.has(row.source) ? (timeOf(row.observedAt) ?? now.getTime()) : now.getTime();
        if (time < oldest) oldest = time;
      }
      out.push({
        videoId,
        channel: label(context.channel),
        channelId: context.channel.channelId,
        ownChannel: false,
        title,
        publishedAt,
        observedAt: newestFirst[0].observedAt,
        views: newestFirst[0].viewCount,
        durationSeconds,
        expiresAt: new Date(oldest + API_DATA_RETENTION_DAYS * MS_PER_DAY),
      });
    }
  }
  return out;
}

/** Our own channel's PUBLIC videos as candidates (`observedAt` = this device's last sync of the video); no expiry (Authorized Data). */
export function ownCandidates(channel: { channelId: string; title: string }, videos: OwnVideoForExport[]): CompetitorThumbnailCandidate[] {
  return videos
    .filter((video) => video.privacyStatus === "public")
    .map((video) => ({
      videoId: video.videoId,
      channel: channel.title,
      channelId: channel.channelId,
      ownChannel: true,
      title: video.title,
      publishedAt: timeOf(video.publishedAt) === null ? null : new Date(timeOf(video.publishedAt)!).toISOString(),
      observedAt: video.lastSyncedAt.toISOString(),
      views: video.viewCount,
      durationSeconds: video.durationSeconds ?? null,
      expiresAt: null,
    }));
}

/** `days` window by publish time, then the duration filter (unknown publish time or, under a filter, unknown duration = left out). */
export function filterCandidates(
  candidates: CompetitorThumbnailCandidate[],
  options: { now: Date; days: number; shortsOnly: boolean; longOnly: boolean }
): CompetitorThumbnailCandidate[] {
  const cutoff = options.now.getTime() - options.days * MS_PER_DAY;
  return candidates.filter((candidate) => {
    const published = timeOf(candidate.publishedAt);
    if (published === null || published < cutoff) return false;
    if (options.shortsOnly) return candidate.durationSeconds !== null && candidate.durationSeconds <= SHORT_MAX_SECONDS;
    if (options.longOnly) return candidate.durationSeconds !== null && candidate.durationSeconds > SHORT_MAX_SECONDS;
    return true;
  });
}

/** `views`: most first, unknown last, ties by videoId; `publishedAt`: newest first, ties by videoId. */
export function sortCandidates(candidates: CompetitorThumbnailCandidate[], sort: "views" | "publishedAt"): CompetitorThumbnailCandidate[] {
  const key = (c: CompetitorThumbnailCandidate) => (sort === "views" ? c.views : timeOf(c.publishedAt));
  return [...candidates].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    if (ka !== kb) {
      if (ka === null) return 1;
      if (kb === null) return -1;
      return kb - ka;
    }
    return a.videoId < b.videoId ? -1 : a.videoId > b.videoId ? 1 : 0;
  });
}

/**
 * A video's views relative to the median views of its peers (plan AC-CT-14), rounded to 2 decimals; null when the views are unknown, fewer
 * than `RATIO_MIN_PEERS` peers have known views, or the median is 0. Applied to OUR OWN rows only: for other channels it is a derived metric
 * the owner has not allowed (plan D6, ADR 0019 §5, YouTube policy III.E.4.h).
 */
export function outlierRatio(views: number | null, peerViews: Array<number | null>): number | null {
  const known = peerViews.filter((v): v is number => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (views === null || known.length < RATIO_MIN_PEERS) return null;
  const mid = Math.floor(known.length / 2);
  const median = known.length % 2 === 1 ? known[mid] : (known[mid - 1] + known[mid]) / 2;
  if (median <= 0) return null;
  return Math.round((views / median) * 100) / 100;
}

/**
 * Runs `work` over `items` with at most `limit` at once, keeping the answers in order. A `work` that throws gives `onError(item, error)`
 * for that item only (review finding 2): one item can never reject the batch, so the index is still written.
 */
async function mapWithConcurrency<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>, onError: (item: T, error: unknown) => R): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      try {
        results[i] = await work(items[i]);
      } catch (error) {
        results[i] = onError(items[i], error);
      }
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Rollback of one recorded file (review finding 1): removes the file and its `.tmp` and reports whether both are gone (deleted now or already
 * missing, ENOENT). Only then may its ledger row be closed; otherwise the row stays open so the sweep deletes the file later.
 */
async function removeRecordedFile(fs: CompetitorThumbnailsDeps["fs"], dir: string, fileName: string): Promise<boolean> {
  let gone = true;
  for (const target of [path.join(dir, fileName), path.join(dir, `.${fileName}.tmp`)]) {
    try {
      await fs.unlink(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") gone = false;
    }
  }
  return gone;
}

type Selected = CompetitorThumbnailCandidate & { number: number; outlierRatio: number | null };

export function createCompetitorThumbnailServices(deps: CompetitorThumbnailsDeps) {
  return {
    async exportCompetitorThumbnails(input: unknown): Promise<ExportCompetitorThumbnailsResult> {
      const parsed: ExportCompetitorThumbnailsInput = parseWithSchema(exportCompetitorThumbnailsInputSchema, input, "export competitor thumbnails input");
      if (parsed.shortsOnly && parsed.longOnly) {
        throw new DomainError({ code: "validation_failed", message: "shortsOnly and longOnly cannot both be true.", details: { field: "longOnly" } });
      }
      if (parsed.minRatio !== undefined || parsed.sort === "ratio") {
        throw new DomainError({
          code: "competitor_ratio_not_available",
          message:
            "The outlier ratio over other channels' views is not built: a ratio to a competitor channel's median is a derived metric from their YouTube API statistics (YouTube API policy III.E.4.h; ADR 0019 §5), which the owner has not allowed. Use sort views or publishedAt; the index gives each video's raw views.",
          details: { field: parsed.minRatio !== undefined ? "minRatio" : "sort" },
        });
      }
      const now = deps.now();
      // The reads toggle once, before anything is created or written (AC-CT-08).
      await deps.assertImageReadsAllowed();

      // 1. Read and select everything first: an unavailable channel or a missing folder fails before any file is written.
      const exportsDir = await resolveResearchExportsDir(deps, parsed.channelId);
      const ids = [...new Set(parsed.watchlistChannelIds ?? (await deps.listWatchlistChannelIds()))];
      const contexts: WatchlistContextForExport[] = [];
      for (const id of ids) contexts.push(await deps.getWatchlistContext(id));
      const filterOptions = { now, days: parsed.days, shortsOnly: parsed.shortsOnly, longOnly: parsed.longOnly };
      const sort = parsed.sort as "views" | "publishedAt";
      const competitors = sortCandidates(filterCandidates(competitorCandidates(contexts, now), filterOptions), sort).slice(0, parsed.limit);
      let own: CompetitorThumbnailCandidate[] = [];
      let ownPeers: Array<number | null> = [];
      if (parsed.includeOwnChannel) {
        const channel = await deps.getOwnChannel(parsed.channelId);
        if (channel) {
          const filtered = filterCandidates(ownCandidates(channel, await deps.listOwnVideos(parsed.channelId)), filterOptions);
          ownPeers = filtered.map((c) => c.views);
          own = sortCandidates(filtered, sort).slice(0, parsed.limit);
        }
      }
      const selected: Selected[] = [...competitors, ...own].map((candidate, i) => ({
        ...candidate,
        number: i + 1,
        outlierRatio: candidate.ownChannel ? outlierRatio(candidate.views, ownPeers) : null,
      }));

      const prefix = `competitor-thumbnails-${stamp(now)}-${deps.randomSuffix()}`;
      const width = Math.max(3, String(selected.length).length);
      const written: Array<{ id: string; fileName: string }> = [];

      // 2. Images: fetched and written per item, at most THUMBNAIL_DOWNLOAD_CONCURRENCY at once; one failure is that item's only.
      const outcomes = await mapWithConcurrency(selected, THUMBNAIL_DOWNLOAD_CONCURRENCY, async (item) => {
        if (!VIDEO_ID_RE.test(item.videoId)) return { fileName: null, variant: null, error: "invalid_video_id" };
        const image = await deps.fetchThumbnail(item.videoId);
        if (!image.ok) return { fileName: null, variant: null, error: image.error };
        const format: ThumbnailImageFormat = image.type === "webp" ? "webp" : "jpg";
        const fileName = `${prefix}-${String(item.number).padStart(width, "0")}-${item.videoId}.${format}`;
        const record: LedgerFileRecord = {
          id: deps.newId(),
          channelId: parsed.channelId,
          exportsDir,
          fileName,
          dataset: "competitor_thumbnail_image",
          format,
          rowCount: 1,
          createdAt: now,
          expiresAt: item.expiresAt,
        };
        try {
          await deps.ledger.insert(record);
        } catch {
          return { fileName: null, variant: null, error: "ledger_failed" };
        }
        const finalPath = path.join(exportsDir, fileName);
        const tmpPath = path.join(exportsDir, `.${fileName}.tmp`);
        try {
          await deps.writeNewBinaryFile(tmpPath, image.bytes);
          await deps.fs.rename(tmpPath, finalPath);
        } catch {
          if (await removeRecordedFile(deps.fs, exportsDir, fileName)) await deps.ledger.markDeleted(record.id, now).catch(() => undefined);
          return { fileName: null, variant: null, error: "write_failed" };
        }
        written.push({ id: record.id, fileName });
        return { fileName, variant: image.variant, error: null };
      }, (): { fileName: string | null; variant: ThumbnailImageVariant | null; error: string | null } => ({ fileName: null, variant: null, error: "network_error" }));

      // 3. The index (every selected video, written or not), then its ledger rows first and the files.
      const rows: CompetitorThumbnailIndexRow[] = selected.map((item, i) => ({
        number: item.number,
        fileName: outcomes[i].fileName,
        videoId: item.videoId,
        channel: item.channel,
        channelId: item.channelId,
        ownChannel: item.ownChannel,
        title: item.title,
        publishedAt: item.publishedAt,
        observedAt: item.observedAt,
        views: item.views,
        durationSeconds: item.durationSeconds,
        outlierRatio: item.outlierRatio,
        imageVariant: outcomes[i].variant,
        imageStatus: outcomes[i].error === null ? "written" : "failed",
        error: outcomes[i].error,
      }));
      let indexExpiry: Date | null = null;
      for (const item of selected) if (item.expiresAt && (indexExpiry === null || item.expiresAt < indexExpiry)) indexExpiry = item.expiresAt;

      const columns = COMPETITOR_THUMBNAIL_INDEX_COLUMNS;
      const indexFiles = parsed.formats.map((format) => ({
        format,
        fileName: `${prefix}-index.${format}`,
        content: format === "csv" ? toCsv(columns, rows, ["title"], ["channel"]) : `${JSON.stringify(rows, null, 2)}\n`,
      }));
      const indexRecords: LedgerFileRecord[] = indexFiles.map((file) => ({
        id: deps.newId(),
        channelId: parsed.channelId,
        exportsDir,
        fileName: file.fileName,
        dataset: "competitor_thumbnail_index",
        format: file.format,
        rowCount: rows.length,
        createdAt: now,
        expiresAt: indexExpiry,
      }));
      const index: ExportCompetitorThumbnailsResult["index"] = [];
      try {
        for (const record of indexRecords) await deps.ledger.insert(record);
        for (const [i, file] of indexFiles.entries()) {
          const finalPath = path.join(exportsDir, file.fileName);
          const tmpPath = path.join(exportsDir, `.${file.fileName}.tmp`);
          await deps.fs.writeNewFile(tmpPath, file.content);
          await deps.fs.rename(tmpPath, finalPath);
          written.push({ id: indexRecords[i].id, fileName: file.fileName });
          index.push({ format: file.format, path: finalPath, rows: rows.length, bytes: Buffer.byteLength(file.content, "utf8"), expiresAt: indexExpiry?.toISOString() ?? null });
        }
      } catch (error) {
        // AC-CT-18: without its index the batch is unusable -- every file of this call goes. A row is closed only when its file (and .tmp)
        // is gone; a file that could not be deleted keeps its row open, so the sweep deletes it at its expiry (review finding 1).
        const recorded = new Map<string, string>([...written.map((w) => [w.id, w.fileName] as const), ...indexRecords.map((r) => [r.id, r.fileName] as const)]);
        for (const [id, fileName] of recorded) {
          if (await removeRecordedFile(deps.fs, exportsDir, fileName)) await deps.ledger.markDeleted(id, now).catch(() => undefined);
        }
        throw new DomainError({
          code: "RESEARCH_EXPORT_WRITE_FAILED",
          message: `Could not write the thumbnail index; nothing from this call was kept (${error instanceof Error ? error.message : String(error)})`,
          details: {},
        });
      }

      const items: CompetitorThumbnailItem[] = selected.map((item, i) => ({
        number: item.number,
        videoId: item.videoId,
        channelId: item.channelId,
        ownChannel: item.ownChannel,
        fileName: outcomes[i].fileName,
        status: outcomes[i].error === null ? "written" : "failed",
        error: outcomes[i].error,
      }));
      const failed = items.filter((item) => item.status === "failed").length;
      return {
        generatedAt: now.toISOString(),
        exportsDir,
        index,
        images: { written: items.length - failed, failed },
        items,
        watchlistChannels: { exported: contexts.length },
        expiresAt: indexExpiry?.toISOString() ?? null,
        retentionNote: RETENTION_NOTE,
      };
    },
  };
}

export type CompetitorThumbnailServices = ReturnType<typeof createCompetitorThumbnailServices>;
