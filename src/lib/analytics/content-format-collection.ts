// BL-282 (PRD-REQ-0212, docs/roadmap/plans/ANALYTICS_BY_FORMAT_PLAN.md §3.4, stage 1 step 4): the content-format part of the
// Analytics collection -- the channel's daily totals per `creatorContentType` for the run's window, the one-time backfill of older
// stored channel days, and the per-video labels. Runs inside the existing collection only (never on page open or from a stored-data
// tool), after the existing channel and per-video collection, in its own try/catch with its own state: a failure leaves labels NULL
// and per-format days missing and never changes what the existing collection stored (AGENTS.md §M, acceptance criterion 9).
import {
  LABEL_REQUESTS_PER_RUN,
  labelVideoContentFormat,
  selectVideosToLabel,
  type ContentFormat,
} from "@/lib/content-format";
import { CHANNEL_OVERVIEW_METRIC_NAMES, type ResolvedCredentials } from "./contracts";
import { perVideoQueryRange } from "./catch-up";

/** The longest range one per-format backfill request asks for (plan §3.4: long ranges were accepted live, but >1 year of real data is unproven). */
export const FORMAT_BACKFILL_PIECE_DAYS = 365;
/**
 * At most this many backfill pieces per run (review of stage 1, coordinator decision 2026-12-01): a channel with more stored years is
 * backfilled over several runs, so the format step stays short.
 */
export const FORMAT_BACKFILL_PIECES_PER_RUN = 2;
/** Each per-format or labelling request gives up after this long (review of stage 1): a hung request never holds the collection. */
export const FORMAT_REQUEST_TIMEOUT_MS = 30_000;
/** Labelling stops for the run after this many failures in a row (quota, reads switched off, ...): they are systemic, not per video. */
const MAX_CONSECUTIVE_LABEL_FAILURES = 3;

export type ContentFormatStore = {
  saveChannelFormatMetrics(input: {
    channelId: string;
    startDate: string;
    endDate: string;
    rows: Array<{ metricDate: string; contentTypeRaw: string; metricName: string; metricValue: number }>;
    at: Date;
  }): Promise<void>;
  listCoverage(channelId: string): Promise<Array<{ startDate: string; endDate: string; collectedAt?: Date }>>;
  getEarliestChannelMetricDate(channelId: string): Promise<string | null>;
  listVideoStates(channelId: string): Promise<
    Array<{
      videoId: string;
      privacyStatus: string;
      publishedAt: string;
      liveBroadcastContent: string | null;
      removed: boolean;
      contentFormat: ContentFormat | null;
      contentFormatSource: string | null;
      checkedAt: Date | null;
      attempts: number;
    }>
  >;
  listAppBroadcastIds(channelId: string): Promise<string[]>;
  /** Reads for `getChannelFormatOverview` (optional: a collection-only store has none). */
  listMetricsInRange?(
    channelId: string,
    range: { startDate: string; endDate: string },
  ): Promise<Array<{ metricDate: string; contentTypeRaw: string; metricName: string; metricValue: number }>>;
  getLatestChannelMetricDate?(channelId: string): Promise<string | null>;
  saveVideoLabel(input: {
    channelId: string;
    videoId: string;
    format: ContentFormat | null;
    raw: string | null;
    source: "analytics" | "app_broadcast" | null;
    at: Date;
  }): Promise<void>;
};

type BreakdownQuery = (args: {
  credentials: ResolvedCredentials;
  channelId: string;
  startDate: string;
  endDate: string;
  dimensions: string;
  metricNames: readonly string[];
  filters?: string;
}) => Promise<Array<{ dimensionValues: string[]; metrics: Record<string, number> }>>;

/** Rejects when `promise` has not settled within `ms` (its late answer, if any, is ignored). */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`The content-format request timed out after ${ms} ms.`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function shiftDate(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The parts of `need` (inclusive dates) not inside any covered range, oldest first. */
export function uncoveredRanges(
  need: { startDate: string; endDate: string },
  covered: ReadonlyArray<{ startDate: string; endDate: string }>,
): Array<{ startDate: string; endDate: string }> {
  if (need.startDate > need.endDate) return [];
  const sorted = [...covered].filter((r) => r.startDate <= r.endDate).sort((a, b) => a.startDate.localeCompare(b.startDate));
  const gaps: Array<{ startDate: string; endDate: string }> = [];
  let cursor = need.startDate;
  for (const range of sorted) {
    if (cursor > need.endDate) break;
    if (range.endDate < cursor) continue;
    if (range.startDate > cursor) {
      const gapEnd = shiftDate(range.startDate, -1);
      gaps.push({ startDate: cursor, endDate: gapEnd < need.endDate ? gapEnd : need.endDate });
    }
    const next = shiftDate(range.endDate, 1);
    if (next > cursor) cursor = next;
  }
  if (cursor <= need.endDate) gaps.push({ startDate: cursor, endDate: need.endDate });
  return gaps;
}

/** Covered ranges merged where they overlap or touch, oldest first. */
export function mergeRanges(ranges: ReadonlyArray<{ startDate: string; endDate: string }>): Array<{ startDate: string; endDate: string }> {
  const sorted = [...ranges].filter((r) => r.startDate <= r.endDate).sort((a, b) => a.startDate.localeCompare(b.startDate));
  const merged: Array<{ startDate: string; endDate: string }> = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range.startDate <= shiftDate(last.endDate, 1)) {
      if (range.endDate > last.endDate) last.endDate = range.endDate;
    } else merged.push({ startDate: range.startDate, endDate: range.endDate });
  }
  return merged;
}

/** Splits a range into pieces of at most `pieceDays` days. */
export function splitIntoPieces(range: { startDate: string; endDate: string }, pieceDays = FORMAT_BACKFILL_PIECE_DAYS) {
  const pieces: Array<{ startDate: string; endDate: string }> = [];
  let start = range.startDate;
  while (start <= range.endDate) {
    const end = shiftDate(start, pieceDays - 1);
    pieces.push({ startDate: start, endDate: end < range.endDate ? end : range.endDate });
    start = shiftDate(end, 1);
  }
  return pieces;
}

export type ContentFormatCollectionResult = {
  /** Per-format channel requests made (the window plus backfill pieces) and how many succeeded. */
  channelRequests: number;
  channelRequestsFailed: number;
  /** Labelling requests made this run, labels set by an app-run broadcast (no request), and labelling requests that failed. */
  labelRequests: number;
  labelsFromBroadcasts: number;
  labelRequestsFailed: number;
};

export async function collectContentFormats(
  deps: {
    store: ContentFormatStore;
    queryChannelBreakdownReport: BreakdownQuery;
    clock: { now(): Date };
    logger: { error(payload: { event: string; context?: Record<string, unknown> }): void };
    /** Per-request timeout (default `FORMAT_REQUEST_TIMEOUT_MS`). */
    requestTimeoutMs?: number;
  },
  args: { credentials: ResolvedCredentials; channelId: string; startDate: string; endDate: string; labelCap?: number },
): Promise<ContentFormatCollectionResult> {
  const result: ContentFormatCollectionResult = { channelRequests: 0, channelRequestsFailed: 0, labelRequests: 0, labelsFromBroadcasts: 0, labelRequestsFailed: 0 };
  const timeoutMs = deps.requestTimeoutMs ?? FORMAT_REQUEST_TIMEOUT_MS;
  const query: BreakdownQuery = (queryArgs) => withTimeout(deps.queryChannelBreakdownReport(queryArgs), timeoutMs);
  const logFailure = (event: string, context: Record<string, unknown>, error: unknown) =>
    deps.logger.error({ event, context: { channelId: args.channelId, ...context, message: error instanceof Error ? error.message : "Unknown error" } });

  // 1. Channel totals per format: the run's window, then (once) every older stored channel day not read per format yet.
  async function readChannelRange(range: { startDate: string; endDate: string }): Promise<boolean> {
    result.channelRequests += 1;
    try {
      const rows = await query({
        credentials: args.credentials,
        channelId: args.channelId,
        startDate: range.startDate,
        endDate: range.endDate,
        dimensions: "day,creatorContentType",
        metricNames: CHANNEL_OVERVIEW_METRIC_NAMES,
      });
      const stored = rows.flatMap((row) => {
        const [metricDate, contentTypeRaw] = row.dimensionValues;
        if (!metricDate || contentTypeRaw === undefined) return [];
        return Object.entries(row.metrics).map(([metricName, metricValue]) => ({ metricDate, contentTypeRaw, metricName, metricValue }));
      });
      await deps.store.saveChannelFormatMetrics({ channelId: args.channelId, ...range, rows: stored, at: deps.clock.now() });
      return true;
    } catch (error) {
      result.channelRequestsFailed += 1;
      logFailure("analytics.content_format.channel_failed", { startDate: range.startDate, endDate: range.endDate }, error);
      return false;
    }
  }

  try {
    if (await readChannelRange({ startDate: args.startDate, endDate: args.endDate })) {
      const earliest = await deps.store.getEarliestChannelMetricDate(args.channelId);
      if (earliest !== null && earliest < args.startDate) {
        const gaps = uncoveredRanges({ startDate: earliest, endDate: shiftDate(args.startDate, -1) }, await deps.store.listCoverage(args.channelId));
        // Newest pieces first, at most FORMAT_BACKFILL_PIECES_PER_RUN per run: the recent past (what readers ask most) fills first.
        const pieces = gaps.flatMap((gap) => splitIntoPieces(gap)).reverse().slice(0, FORMAT_BACKFILL_PIECES_PER_RUN);
        for (const piece of pieces) {
          if (!(await readChannelRange(piece))) break;
        }
      }
    }
  } catch (error) {
    logFailure("analytics.content_format.channel_store_failed", {}, error);
  }

  // 2. Per-video labels: app-run broadcasts first (certain, no request), then at most `labelCap` Analytics requests.
  try {
    const [states, broadcastIds] = await Promise.all([deps.store.listVideoStates(args.channelId), deps.store.listAppBroadcastIds(args.channelId)]);
    const broadcasts = new Set(broadcastIds);
    for (const video of states) {
      if (broadcasts.has(video.videoId) && video.contentFormatSource !== "app_broadcast") {
        await deps.store.saveVideoLabel({ channelId: args.channelId, videoId: video.videoId, format: "live", raw: null, source: "app_broadcast", at: deps.clock.now() });
        result.labelsFromBroadcasts += 1;
      }
    }
    const candidates = states
      .filter((video) => !broadcasts.has(video.videoId))
      .filter((video) => perVideoQueryRange({ publishedAt: video.publishedAt }, { startDate: "2005-04-23", endDate: args.endDate }) !== null);
    const picked = selectVideosToLabel({ videos: candidates, now: deps.clock.now(), cap: args.labelCap ?? LABEL_REQUESTS_PER_RUN });
    const publishedAtById = new Map(candidates.map((video) => [video.videoId, video.publishedAt]));
    let consecutiveFailures = 0;
    for (const videoId of picked) {
      const range = perVideoQueryRange({ publishedAt: publishedAtById.get(videoId)! }, { startDate: "2005-04-23", endDate: args.endDate })!;
      result.labelRequests += 1;
      try {
        const rows = await query({
          credentials: args.credentials,
          channelId: args.channelId,
          startDate: range.from,
          endDate: range.to,
          dimensions: "creatorContentType",
          metricNames: ["views"],
          filters: `video==${videoId}`,
        });
        const label = labelVideoContentFormat({ rows: rows.map((row) => ({ raw: row.dimensionValues[0] ?? "", views: row.metrics.views ?? 0 })) });
        await deps.store.saveVideoLabel({ channelId: args.channelId, videoId, ...label, at: deps.clock.now() });
        consecutiveFailures = 0;
      } catch (error) {
        result.labelRequestsFailed += 1;
        consecutiveFailures += 1;
        logFailure("analytics.content_format.label_failed", { videoId }, error);
        // The video waits like an empty answer, so one video YouTube refuses cannot hold the head of the queue.
        await deps.store.saveVideoLabel({ channelId: args.channelId, videoId, format: null, raw: null, source: null, at: deps.clock.now() });
        if (consecutiveFailures >= MAX_CONSECUTIVE_LABEL_FAILURES) break;
      }
    }
  } catch (error) {
    logFailure("analytics.content_format.label_store_failed", {}, error);
  }
  return result;
}
