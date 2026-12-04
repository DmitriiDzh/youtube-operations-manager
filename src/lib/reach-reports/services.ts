import { CONTENT_FORMAT_BUCKETS, bucketOf, matchesContentFormat, splitReachByFormat, type ContentFormat } from "@/lib/content-format";
import type { ChannelAccessService } from "@/lib/channel-access";
import { errorCodeOf } from "@/lib/channel-fanout/policy";
import { looksLikeDraftChannelId } from "@/lib/channel-identity";
import type { ReportingJob, ReportingReport } from "@/lib/youtube-read-gateway";
import type { ParsedReportingCsv } from "@/lib/youtube-read-gateway";
import {
  DomainError,
  TRAFFIC_SOURCE_REPORT_TYPE_ID,
  TRAFFIC_SOURCE_TYPE_LABELS,
  type GetReportingTrafficSourcesResult,
  type TrafficSourceMetrics,
  type FirstFileLagView,
  type OtherReportSyncResult,
  type ReachFileView,
  type ReportTypeStatusView,
  REACH_BASIC_REPORT_TYPE_ID,
  REACH_JOB_NAME,
  type GetChannelReachResult,
  type GetVideoWindowsReachResult,
  type ReachRow,
  type ReachState,
  type ReachVideoDayPoint,
  MAX_VIDEO_DAY_ROWS,
  type ResolvedCredentials,
  type SyncReachFailure,
  type SyncReachReportsResult,
  type SyncReachReportsSkipped,
  FAILED_ACTIVE_RETRY_AFTER_MINUTES,
  CREATED_AFTER_MARGIN_DAYS,
  GIVEN_UP_FILE_MAX_AGE_DAYS,
  MAX_FILE_PARSE_ATTEMPTS,
  REPORT_PARSE_VERSION,
  MIN_SYNC_INTERVAL_HOURS,
  FIRST_REPORT_EXPECTED_WITHIN_HOURS,
  STATUS_FILES_LIMIT,
  type GetReachStatusResult,
} from "./contracts";
import { aggregateReach, weightedCtr } from "./reach-aggregate";
import { mapReachBasicRows } from "./reach-csv";
import { latestDailySlot, nextReachRun, reachRunDue, type ReachTypeScheduleState } from "./schedule";
import {
  getChannelReachInputSchema,
  getReachStatusInputSchema,
  getReportingTrafficSourcesInputSchema,
  getVideoWindowsReachInputSchema,
  parseWithSchema,
  syncReachReportsInputSchema,
} from "./schemas";

function toVideoDayPoints(rows: readonly ReachRow[]): { points: ReachVideoDayPoint[]; truncated: boolean } {
  const sorted = rows
    .map((row) => ({ videoId: row.videoId, date: row.date, impressions: row.impressions, ctr: row.ctr }))
    .sort((a, b) => a.videoId.localeCompare(b.videoId) || a.date.localeCompare(b.date));
  return { points: sorted.slice(0, MAX_VIDEO_DAY_ROWS), truncated: sorted.length > MAX_VIDEO_DAY_ROWS };
}

/** Hard cap on files downloaded in ONE sync: Google keeps ~30-60 days of daily files, so this only bounds a runaway listing. */
const MAX_FILES_PER_SYNC = 120;

type ReachImportOutcome = { outcome: "imported"; replacedReports: number } | { outcome: "superseded_by_newer" };

/** The ledger fields of one report file, whatever its type. */
export type ReportFileMeta = {
  channelId: string;
  reportTypeId: string;
  jobId: string;
  reportId: string;
  startTime: string;
  endTime: string;
  createTime: string;
};

/**
 * BL-181: a report type synced after Reach (basic user activity, traffic sources): its job name and how one parsed file becomes
 * stored rows. Built in `index.ts`; a core without them syncs Reach only.
 */
export type OtherReportType = {
  reportTypeId: string;
  jobName: string;
  importFile(args: { meta: ReportFileMeta; csv: ParsedReportingCsv }): Promise<{ outcome: ReachImportOutcome; rowCount: number }>;
};

function hoursBetween(fromIso: string, toIso: string): number | null {
  const from = Date.parse(fromIso);
  const to = Date.parse(toIso);
  if (Number.isNaN(from) || Number.isNaN(to)) return null;
  return Math.round(((to - from) / 3_600_000) * 10) / 10;
}

function fileView(file: { reportId: string; startTime: string; endTime: string; createTime: string; rowCount: number; status: string; importedAt: Date }): ReachFileView {
  return { ...file, importedAt: file.importedAt.toISOString(), lagHours: hoursBetween(file.endTime, file.createTime) };
}

/**
 * BL-181 (FO-REQ-0020 §2.4): per day, the first file Google created and how long after the day's end. Days that ended before the
 * job was created are left out: Google makes those history files right after the job exists, so their lag measures nothing.
 */
export function firstFileLagOf(
  files: ReadonlyArray<{ startTime: string; endTime: string; createTime: string }>,
  jobCreatedAt: string | null
): FirstFileLagView[] {
  const jobCreatedMs = jobCreatedAt ? Date.parse(jobCreatedAt) : NaN;
  const firstByDay = new Map<string, { createTime: string; createMs: number; endTime: string }>();
  for (const file of files) {
    const createMs = Date.parse(file.createTime);
    const endMs = Date.parse(file.endTime);
    if (Number.isNaN(createMs) || Number.isNaN(endMs)) continue;
    if (Number.isNaN(jobCreatedMs) || endMs <= jobCreatedMs) continue;
    const date = file.startTime.slice(0, 10);
    const known = firstByDay.get(date);
    if (!known || createMs < known.createMs) firstByDay.set(date, { createTime: file.createTime, createMs, endTime: file.endTime });
  }
  return [...firstByDay.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([date, first]) => ({ date, createTime: first.createTime, lagHours: hoursBetween(first.endTime, first.createTime) as number }));
}

/** Sums one metric over rows: `null` only when no row carried it (never fabricated as 0). */
function sumMetric(rows: ReadonlyArray<TrafficSourceMetrics>, metric: keyof TrafficSourceMetrics): number | null {
  let total: number | null = null;
  for (const row of rows) {
    const value = row[metric];
    if (value !== null) total = Math.round(((total ?? 0) + value) * 1e6) / 1e6;
  }
  return total;
}

function summed(rows: ReadonlyArray<TrafficSourceMetrics>): TrafficSourceMetrics {
  return { views: sumMetric(rows, "views"), engagedViews: sumMetric(rows, "engagedViews"), watchTimeMinutes: sumMetric(rows, "watchTimeMinutes") };
}

/** BL-282: distinct real videos (not the "" remainder) among the rows whose stored format is unknown or that are not in this copy. */
function countUnknownVideos(rows: ReadonlyArray<{ videoId: string }>, labels: ReadonlyMap<string, ContentFormat | null>): number {
  return new Set(rows.filter((row) => row.videoId !== "" && (labels.get(row.videoId) ?? null) === null).map((row) => row.videoId)).size;
}

/** BL-282: traffic rows split by format: per bucket the summed metrics and per-code totals (most views first). */
function trafficByFormat<R extends { videoId: string; trafficSourceType: number } & TrafficSourceMetrics>(
  rows: readonly R[],
  formatOf: (videoId: string) => ContentFormat | null,
  labels: ReadonlyMap<string, ContentFormat | null>,
): { byFormat: NonNullable<GetReportingTrafficSourcesResult["byFormat"]>; unknownFormatVideos: number } {
  const groups = new Map<string, R[]>(CONTENT_FORMAT_BUCKETS.map((bucket) => [bucket, []]));
  for (const row of rows) groups.get(bucketOf(formatOf(row.videoId)))!.push(row);
  const byFormat = {} as NonNullable<GetReportingTrafficSourcesResult["byFormat"]>;
  for (const bucket of CONTENT_FORMAT_BUCKETS) {
    const group = groups.get(bucket)!;
    const byCode = new Map<number, R[]>();
    // Review (BL-282): pushed in place, like getReportingTrafficSources -- copying the group per row was quadratic (~600k rows a year on WWE).
    for (const row of group) {
      const codeRows = byCode.get(row.trafficSourceType);
      if (codeRows) codeRows.push(row);
      else byCode.set(row.trafficSourceType, [row]);
    }
    byFormat[bucket] = {
      ...summed(group),
      totals: [...byCode.entries()]
        .map(([code, codeRows]) => ({ trafficSourceType: code, label: labelOf(code), ...summed(codeRows) }))
        .sort((a, b) => (b.views ?? -1) - (a.views ?? -1) || a.trafficSourceType - b.trafficSourceType),
    };
  }
  return { byFormat, unknownFormatVideos: countUnknownVideos(rows, labels) };
}

function labelOf(code: number): string | null {
  return TRAFFIC_SOURCE_TYPE_LABELS[code] ?? null;
}

export type ReachReportsDependencies = {
  authResolver: {
    resolve(args: { credentialRef: unknown; requiredScopes: readonly string[] }): Promise<ResolvedCredentials>;
  };
  /** Wraps the Reporting API gateway child; every method authenticates with the given credentials. */
  reportingApi: {
    ensureJob(args: { credentials: ResolvedCredentials; reportTypeId: string; name: string }): Promise<{ job: ReportingJob; created: boolean }>;
    /** BL-288: `createdAfter` (RFC 3339) lists only files Google created after it; a job that is gone throws `reporting_job_not_found`. */
    listReports(args: { credentials: ResolvedCredentials; jobId: string; createdAfter?: string }): Promise<ReportingReport[]>;
    downloadAndParse(args: { credentials: ResolvedCredentials; downloadUrl: string }): Promise<ParsedReportingCsv>;
  };
  store: {
    upsertJob(args: { channelId: string; reportTypeId: string; jobId: string; jobName: string; jobCreatedAt: string | null }): Promise<void>;
    getJob(channelId: string, reportTypeId: string): Promise<{ jobId: string; jobName?: string; jobCreatedAt: string | null; lastCheckedAt: Date | null } | null>;
    /** BL-288: the newest `createTime` already in the ledger (the `createdAfter` cursor); absent = always list every file. */
    newestSeenCreateTime?(channelId: string, reportTypeId: string): Promise<string | null>;
    /** BL-288: the newest report day stored before `splitAt` and overall (the 18:00 retry rule); absent = no new day known. */
    newestReportDays?(channelId: string, reportTypeId: string, splitAt: Date): Promise<{ before: string | null; overall: string | null }>;
    listSeenReportIds(channelId: string, reportTypeId: string): Promise<Set<string>>;
    importReport(args: {
      channelId: string;
      reportTypeId: string;
      jobId: string;
      reportId: string;
      startTime: string;
      endTime: string;
      createTime: string;
      rows: ReachRow[];
    }): Promise<ReachImportOutcome>;
    listDaily(channelId: string, range: { startDate: string; endDate: string }): Promise<Array<ReachRow>>;
    getCoverage(channelId: string): Promise<{ firstDate: string | null; lastDate: string | null; importedFiles: number }>;
    /** Records the outcome of one sync attempt (also a failed one); separate from the file ledger. */
    recordAttempt(args: {
      channelId: string;
      reportTypeId: string;
      outcome: "ok" | "partial" | "failed";
      error: string | null;
      filesListed: number;
      filesImported: number;
      failures: SyncReachFailure[];
    }): Promise<void>;
    getAttempt(
      channelId: string,
      reportTypeId: string
    ): Promise<{
      attemptedAt: Date;
      outcome: "ok" | "partial" | "failed";
      error: string | null;
      filesListed: number;
      filesImported: number;
      failures: SyncReachFailure[];
    } | null>;
    /** BL-181: imported files of one report type (the status of the non-Reach types). */
    countImportedFiles?(channelId: string, reportTypeId: string): Promise<number>;
    /** BL-141: every stored channel and the Google user whose token belongs to it (`channels.connected_user_id`). */
    listChannelConnections(): Promise<Array<{ channelId: string; connectedUserId: string | null }>>;
    listFiles(
      channelId: string,
      reportTypeId: string,
      limit: number
    ): Promise<Array<{ reportId: string; startTime: string; endTime: string; createTime: string; rowCount: number; status: string; importedAt: Date }>>;
  };
  channelAccess: ChannelAccessService;
  /** The scope the Reporting API needs (`yt-analytics.readonly`). */
  requiredScope: string;
  clock: { now(): Date };
  /** BL-181: report types synced after Reach in the same call; none by default. */
  otherReportTypes?: readonly OtherReportType[];
  /** BL-282: each stored video's content format (null = unknown), for the per-format split; optional (absent = no split). */
  contentFormatStore?: {
    listVideoContentFormats(channelId: string): Promise<ReadonlyMap<string, ContentFormat | null>>;
  };
  /** BL-181 (owner msg 2702): the stored traffic-source rows, for `getReportingTrafficSources`. */
  trafficSourceStore?: {
    listDaily(
      channelId: string,
      range: { startDate: string; endDate: string },
      videoId?: string
    ): Promise<Array<{ date: string; videoId: string; trafficSourceType: number; views: number | null; engagedViews: number | null; watchTimeMinutes: number | null }>>;
    getCoverage(channelId: string): Promise<{ firstDate: string | null; lastDate: string | null }>;
    listFiles(channelId: string, range: { startDate: string; endDate: string }): Promise<Array<{ startTime: string; endTime: string; createTime: string }>>;
  };
};

/**
 * Channels with a sync running in this process, each with the token of the run that claimed it; shared by every core instance. Kept
 * on `globalThis` (like the operation registry): Next can load a module once per route bundle, and every copy must see the same map.
 * BL-288: every sync claims its channel -- the server's scheduled run, the automatic `onlyIfDue` call and a sync by hand -- so two
 * never download the same files side by side. A run releases only its own token, so a run given up at its deadline (its entry freed
 * early) can never remove the claim of a newer run when it finally ends.
 */
const inFlightSyncs: Map<string, object> = ((globalThis as unknown as Record<symbol, Map<string, object> | undefined>)[
  Symbol.for("youtube-operations-manager.reach-in-flight-syncs")
] ??= new Map<string, object>());

function claimChannel(channelId: string): object | null {
  if (inFlightSyncs.has(channelId)) return null;
  const token = {};
  inFlightSyncs.set(channelId, token);
  return token;
}

function releaseChannel(channelId: string, token: object): void {
  if (inFlightSyncs.get(channelId) === token) inFlightSyncs.delete(channelId);
}

/** BL-288: one channel's part of the server's scheduled sync. `types`: the report types that were due and synced. */
export type ScheduledReachChannelOutcome =
  | { channelId: string; outcome: "synced"; types: string[]; filesImported: number }
  | { channelId: string; outcome: "skipped"; reason: "draft" | "not_due" | "no_connected_user" | "in_progress" }
  | { channelId: string; outcome: "failed"; error: string; code?: string };

function getCredentialUserId(credentialRef: unknown): string | null {
  return credentialRef !== null &&
    typeof credentialRef === "object" &&
    "userId" in credentialRef &&
    typeof (credentialRef as { userId?: unknown }).userId === "string"
    ? (credentialRef as { userId: string }).userId
    : null;
}

export function createReachReportsServices(deps: ReachReportsDependencies) {
  /**
   * The `onlyIfDue` rule of `syncReachReports` for one channel (the per-channel API option): when Reach was last checked
   * within MIN_SYNC_INTERVAL_HOURS (null = due), and which other report types are due. Read only.
   */
  async function dueState(channelId: string, throttleFailed: boolean): Promise<{ reachCheckedAt: Date | null; dueOtherTypes: NonNullable<ReachReportsDependencies["otherReportTypes"]> }> {
    const otherTypes = deps.otherReportTypes ?? [];
    // The time a type was checked within the last MIN_SYNC_INTERVAL_HOURS (so it is not due), or null when it is due.
    const checkedRecentlyAt = async (reportTypeId: string): Promise<Date | null> => {
      const [known, attempt] = await Promise.all([deps.store.getJob(channelId, reportTypeId), deps.store.getAttempt(channelId, reportTypeId)]);
      const now = deps.clock.now().getTime();
      const lastChecked = [known?.lastCheckedAt ?? null, attempt && attempt.outcome !== "failed" ? attempt.attemptedAt : null]
        .filter((d): d is Date => d !== null)
        .sort((a, b) => b.getTime() - a.getTime())[0];
      if (lastChecked && now < lastChecked.getTime() + MIN_SYNC_INTERVAL_HOURS * 3_600_000) return lastChecked;
      // A FAILED attempt's cause is usually fixable (toggle back on, scope re-granted, API enabled): the active channel tries again after
      // FAILED_ACTIVE_RETRY_AFTER_MINUTES (BL-197: not on every load), a background channel after the full MIN_SYNC_INTERVAL_HOURS.
      if (attempt && attempt.outcome === "failed") {
        const waitMs = throttleFailed ? MIN_SYNC_INTERVAL_HOURS * 3_600_000 : FAILED_ACTIVE_RETRY_AFTER_MINUTES * 60_000;
        if (now < attempt.attemptedAt.getTime() + waitMs) return attempt.attemptedAt;
      }
      return null;
    };
    const reachCheckedAt = await checkedRecentlyAt(REACH_BASIC_REPORT_TYPE_ID);
    // BL-181 (review finding 2): each other type by its OWN checks. Reach's are shared with the other computer (BL-151), these
    // types' are device-local, so the other computer checking Reach must not hold back this computer's own downloads.
    const othersCheckedAt = await Promise.all(otherTypes.map((type) => checkedRecentlyAt(type.reportTypeId)));
    return { reachCheckedAt, dueOtherTypes: otherTypes.filter((_, index) => othersCheckedAt[index] === null) };
  }

  /** BL-282: the stored video labels; null when unreadable. A filter needs them, so then the read fails rather than return unfiltered rows. */
  async function readLabels(channelId: string, required: boolean): Promise<ReadonlyMap<string, ContentFormat | null> | null> {
    if (!deps.contentFormatStore) {
      if (required) throw new DomainError({ code: "content_format_unavailable", message: "Content formats are not available in this build." });
      return null;
    }
    try {
      return await deps.contentFormatStore.listVideoContentFormats(channelId);
    } catch (error) {
      // Review of stage 1: under a filter a failed label read is `content_format_unavailable`, never the raw store error.
      if (required) {
        throw new DomainError({
          code: "content_format_unavailable",
          message: `The stored content formats could not be read: ${error instanceof Error ? error.message : "unknown error"}`,
        });
      }
      return null;
    }
  }

  async function assertChannel(credentialRef: unknown, channelId: string) {
    // Fails closed for any credentialRef without a `userId` (e.g. raw tokens): same rule as analytics.
    await deps.channelAccess.assertActiveChannel({ userId: getCredentialUserId(credentialRef), channelId });
  }

  /**
   * BL-288: records a sync of one type that stopped before importing (`failed`), keeping the previous attempt's per-file failures so
   * their parse counts survive a failed day (otherwise a file given up would be downloaded again after any listing error).
   */
  async function recordStoppedAttempt(channelId: string, reportTypeId: string, error: string): Promise<void> {
    try {
      const previous = await deps.store.getAttempt(channelId, reportTypeId).catch(() => null);
      await deps.store.recordAttempt({ channelId, reportTypeId, outcome: "failed", error, filesListed: 0, filesImported: 0, failures: previous?.failures ?? [] });
    } catch {
      // Recording is informational; never mask the original error.
    }
  }

  /**
   * Imports every file of one report type not seen before, oldest generation first. One bad file does not stop the others; it is
   * reported in `failures` and retried on the next call.
   *
   * BL-288: the stored job id is reused (no `jobs.list` per sync); only when none is stored, or Google says it is gone, the job is
   * looked up or created (`ensureJob`). After a clean sync, only files created after the newest one in the ledger are listed
   * (`createdAfter`); whenever a failed file is still to be retried, everything is listed, so it is found again. A file whose parse
   * failed `MAX_FILE_PARSE_ATTEMPTS` times is not downloaded again by the automatic sync (`ignoreParseLimit`: a sync by hand).
   */
  async function syncFilesOfType(
    credentials: ResolvedCredentials,
    channelId: string,
    reportTypeId: string,
    jobName: string,
    importOne: (meta: ReportFileMeta, csv: ParsedReportingCsv) => Promise<{ outcome: ReachImportOutcome; rowCount: number }>,
    options: { ignoreParseLimit: boolean }
  ): Promise<{ result: Omit<SyncReachReportsResult, "skipped"> }> {
    const now = deps.clock.now().getTime();
    const [known, previous] = await Promise.all([deps.store.getJob(channelId, reportTypeId), deps.store.getAttempt(channelId, reportTypeId)]);
    const isGivenUp = (failure: SyncReachFailure) =>
      !options.ignoreParseLimit && failure.parseVersion === REPORT_PARSE_VERSION && (failure.attempts ?? 0) >= MAX_FILE_PARSE_ATTEMPTS;
    const carried = new Map((previous?.failures ?? []).map((failure) => [failure.reportId, failure]));
    // The cursor only after a clean sync, or a partial one whose every failure is given up with a known createTime. A "partial" row
    // with no failure list (written before BL-288, or its list unreadable) leaves its failed files unknown: list everything.
    const cursorAllowed =
      previous !== null &&
      (previous.outcome === "ok" || (previous.outcome === "partial" && carried.size > 0)) &&
      [...carried.values()].every((failure) => isGivenUp(failure) && failure.createTime !== undefined);
    // A margin behind the newest seen file: a file Google created a little earlier but made listable late is still found; the
    // ledger's seen ids skip the overlap without downloading it.
    const newestSeen = cursorAllowed && deps.store.newestSeenCreateTime ? await deps.store.newestSeenCreateTime(channelId, reportTypeId) : null;
    const newestSeenMs = newestSeen ? Date.parse(newestSeen) : NaN;
    const createdAfter = Number.isNaN(newestSeenMs) ? undefined : new Date(newestSeenMs - CREATED_AFTER_MARGIN_DAYS * 24 * 3_600_000).toISOString();

    let job: { id: string; name: string; createTime: string | null } | null = null;
    let created = false;
    let listed: ReportingReport[] | null = null;
    if (known) {
      try {
        listed = await deps.reportingApi.listReports({ credentials, jobId: known.jobId, ...(createdAfter ? { createdAfter } : {}) });
        job = { id: known.jobId, name: known.jobName ?? jobName, createTime: known.jobCreatedAt };
      } catch (error) {
        if (errorCodeOf(error) !== "reporting_job_not_found") throw error;
        // The stored job is gone on Google's side: look it up or create it, and list everything once.
      }
    }
    if (!job || !listed) {
      const ensured = await deps.reportingApi.ensureJob({ credentials, reportTypeId, name: jobName });
      job = { id: ensured.job.id, name: ensured.job.name, createTime: ensured.job.createTime };
      created = ensured.created;
      listed = await deps.reportingApi.listReports({ credentials, jobId: job.id });
    }
    // Also bumps `lastCheckedAt`: the "last checked" time shown in the status and shared with the other computer (BL-151).
    await deps.store.upsertJob({ channelId, reportTypeId, jobId: job.id, jobName: job.name, jobCreatedAt: job.createTime });

    const seen = await deps.store.listSeenReportIds(channelId, reportTypeId);
    // Oldest generation first, so a regenerated file is always applied after the one it replaces.
    const pending = listed
      .filter((report) => !seen.has(report.id))
      .sort((a, b) => Date.parse(a.createTime) - Date.parse(b.createTime))
      .slice(0, MAX_FILES_PER_SYNC);

    const result: Omit<SyncReachReportsResult, "skipped"> = {
      jobId: job.id,
      jobCreated: created,
      filesListed: listed.length,
      filesImported: 0,
      filesSuperseded: 0,
      rowsImported: 0,
      failures: [],
    };

    const listedIds = new Set(listed.map((report) => report.id));
    for (const report of pending) {
      const before = carried.get(report.id);
      if (before && isGivenUp(before)) {
        result.failures.push(before);
        result.filesGivenUp = (result.filesGivenUp ?? 0) + 1;
        continue;
      }
      // A failure from an older parser version starts counting afresh.
      const priorAttempts = before && before.parseVersion === REPORT_PARSE_VERSION ? (before.attempts ?? 0) : 0;
      try {
        const csv = await deps.reportingApi.downloadAndParse({ credentials, downloadUrl: report.downloadUrl });
        const imported = await importOne(
          {
            channelId,
            reportTypeId,
            jobId: job.id,
            reportId: report.id,
            startTime: report.startTime,
            endTime: report.endTime,
            createTime: report.createTime,
          },
          csv
        );
        if (imported.outcome.outcome === "imported") {
          result.filesImported += 1;
          result.rowsImported += imported.rowCount;
        } else {
          result.filesSuperseded += 1;
        }
      } catch (error) {
        // Only a file that was read but could not be understood counts toward the limit; a download, network or quota error does not.
        const parseFailed = errorCodeOf(error) === "reporting_report_malformed";
        const attempts = parseFailed ? priorAttempts + 1 : priorAttempts;
        result.failures.push({
          reportId: report.id,
          error: error instanceof Error ? error.message : String(error),
          attempts,
          createTime: report.createTime,
          parseVersion: REPORT_PARSE_VERSION,
          ...(attempts >= MAX_FILE_PARSE_ATTEMPTS ? { givenUp: true } : {}),
        });
      }
    }
    // A given-up file that this (narrowed) listing did not return is still carried, so the cursor keeps skipping it; until it is old.
    const maxAgeMs = GIVEN_UP_FILE_MAX_AGE_DAYS * 24 * 3_600_000;
    for (const failure of carried.values()) {
      if (listedIds.has(failure.reportId) || seen.has(failure.reportId) || !isGivenUp(failure)) continue;
      const createdMs = failure.createTime ? Date.parse(failure.createTime) : NaN;
      if (!Number.isNaN(createdMs) && now - createdMs > maxAgeMs) continue;
      result.failures.push(failure);
      result.filesGivenUp = (result.filesGivenUp ?? 0) + 1;
    }
    return { result };
  }

  /** BL-181: one other report type's sync, with its own attempt row; never throws. */
  async function syncOtherType(credentials: ResolvedCredentials, channelId: string, type: OtherReportType, options: { ignoreParseLimit: boolean }): Promise<OtherReportSyncResult> {
    try {
      const { result } = await syncFilesOfType(credentials, channelId, type.reportTypeId, type.jobName, (meta, csv) => type.importFile({ meta, csv }), options);
      const outcome = result.failures.length > 0 ? "partial" : "ok";
      try {
        await deps.store.recordAttempt({
          channelId,
          reportTypeId: type.reportTypeId,
          outcome,
          error: null,
          filesListed: result.filesListed,
          filesImported: result.filesImported,
          failures: result.failures,
        });
      } catch {
        // Informational only.
      }
      return {
        reportTypeId: type.reportTypeId,
        outcome,
        error: null,
        jobCreated: result.jobCreated,
        filesListed: result.filesListed,
        filesImported: result.filesImported,
        filesSuperseded: result.filesSuperseded,
        rowsImported: result.rowsImported,
        failures: result.failures,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await recordStoppedAttempt(channelId, type.reportTypeId, message);
      return {
        reportTypeId: type.reportTypeId,
        outcome: "failed",
        error: message,
        jobCreated: false,
        filesListed: 0,
        filesImported: 0,
        filesSuperseded: 0,
        rowsImported: 0,
        failures: [],
      };
    }
  }

  /** Reach's part of a sync: its files and its attempt row (a stop is recorded by the caller). Throws when it stopped before importing. */
  async function syncReachType(credentials: ResolvedCredentials, channelId: string, options: { ignoreParseLimit: boolean }): Promise<SyncReachReportsResult> {
    const synced = await syncFilesOfType(
      credentials,
      channelId,
      REACH_BASIC_REPORT_TYPE_ID,
      REACH_JOB_NAME,
      async (meta, csv) => {
        const rows = mapReachBasicRows(csv, channelId);
        return { outcome: await deps.store.importReport({ ...meta, rows }), rowCount: rows.length };
      },
      options
    );
    const reach: SyncReachReportsResult = { skipped: false, ...synced.result };
    await deps.store.recordAttempt({
      channelId,
      reportTypeId: REACH_BASIC_REPORT_TYPE_ID,
      outcome: reach.failures.length > 0 ? "partial" : "ok",
      error: null,
      filesListed: reach.filesListed,
      filesImported: reach.filesImported,
      failures: reach.failures,
    });
    return reach;
  }

  /**
   * BL-288: Reach and the other types of one channel side by side (separate jobs; Reporting API calls cost no Data API quota). Each
   * type keeps its own attempt row, so one failing never changes another (AGENTS.md §M). Files within a type stay one at a time,
   * oldest generation first.
   */
  async function syncTypes(
    credentials: ResolvedCredentials,
    channelId: string,
    reachDue: boolean,
    otherTypes: readonly OtherReportType[],
    options: { ignoreParseLimit: boolean }
  ): Promise<{ reach: SyncReachReportsResult | null; reachError: unknown; otherReports: OtherReportSyncResult[] }> {
    const [reachPart, otherReports] = await Promise.all([
      reachDue
        ? syncReachType(credentials, channelId, options).then(
            (reach) => ({ reach, reachError: null as unknown }),
            (reachError: unknown) => ({ reach: null, reachError: reachError ?? new Error("Reach sync failed") })
          )
        : Promise.resolve({ reach: null, reachError: null as unknown }),
      Promise.all(otherTypes.map((type) => syncOtherType(credentials, channelId, type, options))),
    ]);
    return { ...reachPart, otherReports };
  }

  /** BL-288: what the schedule needs of one channel's type: its last attempt and whether a new report day arrived since 06:00 UTC. */
  async function scheduleStateOf(channelId: string, reportTypeId: string): Promise<ReachTypeScheduleState> {
    const now = deps.clock.now();
    const [known, attempt, days] = await Promise.all([
      deps.store.getJob(channelId, reportTypeId),
      deps.store.getAttempt(channelId, reportTypeId),
      deps.store.newestReportDays ? deps.store.newestReportDays(channelId, reportTypeId, latestDailySlot(now)) : Promise.resolve({ before: null, overall: null }),
    ]);
    const times = [known?.lastCheckedAt ?? null, attempt?.attemptedAt ?? null].filter((d): d is Date => d !== null).map((d) => d.getTime());
    return {
      lastAttemptAt: times.length > 0 ? new Date(Math.max(...times)) : null,
      newDaySinceDailySlot: days.overall !== null && (days.before === null || days.overall > days.before),
    };
  }

  /** BL-181: a non-Reach type's status block -- local data only. */
  async function otherTypeStatus(channelId: string, reportTypeId: string): Promise<ReportTypeStatusView> {
    const [job, attempt, files, importedFiles] = await Promise.all([
      deps.store.getJob(channelId, reportTypeId),
      deps.store.getAttempt(channelId, reportTypeId),
      deps.store.listFiles(channelId, reportTypeId, STATUS_FILES_LIMIT),
      deps.store.countImportedFiles ? deps.store.countImportedFiles(channelId, reportTypeId) : Promise.resolve(0),
    ]);
    return {
      reportTypeId,
      job: job ? { jobId: job.jobId, createdAt: job.jobCreatedAt } : null,
      lastAttempt: attempt
        ? {
            at: attempt.attemptedAt.toISOString(),
            outcome: attempt.outcome,
            error: attempt.error,
            filesListed: attempt.filesListed,
            filesImported: attempt.filesImported,
            failures: attempt.failures,
          }
        : null,
      importedFiles,
      files: files.map(fileView),
      firstFileLag: firstFileLagOf(files, job?.jobCreatedAt ?? null),
    };
  }

  const services = {
    /**
     * Makes sure the channel's Reach job exists (reusing an existing one) and imports every report file not
     * seen before. Safe to call repeatedly: a file is downloaded and imported once. One bad file does not
     * stop the others; it is reported in `failures` and retried on the next call.
     */
    async syncReachReports(input: unknown): Promise<SyncReachReportsResult | SyncReachReportsSkipped> {
      const parsed = parseWithSchema(syncReachReportsInputSchema, input, "sync reach reports input");
      await assertChannel(parsed.credentialRef, parsed.channelId);

      const otherTypes = deps.otherReportTypes ?? [];
      let reachCheckedAt: Date | null = null;
      let dueOtherTypes = otherTypes;
      if (parsed.onlyIfDue) {
        ({ reachCheckedAt, dueOtherTypes } = await dueState(parsed.channelId, parsed.throttleFailed === true));
        if (reachCheckedAt && dueOtherTypes.length === 0) {
          return { skipped: true, reason: "checked_recently", lastCheckedAt: reachCheckedAt.toISOString() };
        }
      }
      const reachDue = reachCheckedAt === null;

      // BL-141: two syncs of one channel must not run side by side -- both would pass the due check above, create the job twice on
      // a first run and import the same files twice. BL-288: a sync by hand shares the claim with the server's scheduled run.
      const claim = claimChannel(parsed.channelId);
      if (!claim) return { skipped: true, reason: "in_progress" };
      let othersRecorded = false;
      try {
        const credentials = await deps.authResolver.resolve({
          credentialRef: parsed.credentialRef,
          requiredScopes: [deps.requiredScope],
        });

        // BL-288: the types side by side; a sync started by hand also retries files given up after the parse limit.
        const { reach, reachError, otherReports } = await syncTypes(credentials, parsed.channelId, reachDue, dueOtherTypes, {
          ignoreParseLimit: !parsed.onlyIfDue,
        });
        othersRecorded = true;

        if (reachCheckedAt) return { skipped: true, reason: "checked_recently", lastCheckedAt: reachCheckedAt.toISOString(), otherReports };
        if (reachError !== null || reach === null) throw reachError;
        return otherTypes.length > 0 ? { ...reach, otherReports } : reach;
      } catch (error) {
        // The sync stopped before it could import anything (auth/scope, API disabled, toggle off, listing
        // failed): record it so the Analytics card can say why, then let the caller see the same error.
        const message = error instanceof Error ? error.message : String(error);
        if (!reachDue && reachCheckedAt) {
          // Only the other types were due (re-check finding): Reach was not attempted, so its outcome stays "checked recently";
          // their failure is in their own attempt rows.
          for (const type of othersRecorded ? [] : dueOtherTypes) await recordStoppedAttempt(parsed.channelId, type.reportTypeId, message);
          return {
            skipped: true,
            reason: "checked_recently",
            lastCheckedAt: reachCheckedAt.toISOString(),
            otherReports: dueOtherTypes.map((type) => ({
              reportTypeId: type.reportTypeId,
              outcome: "failed" as const,
              error: message,
              jobCreated: false,
              filesListed: 0,
              filesImported: 0,
              filesSuperseded: 0,
              rowsImported: 0,
              failures: [],
            })),
          };
        }
        const attempted = [...(reachDue ? [REACH_BASIC_REPORT_TYPE_ID] : []), ...(othersRecorded ? [] : dueOtherTypes.map((type) => type.reportTypeId))];
        for (const reportTypeId of attempted) await recordStoppedAttempt(parsed.channelId, reportTypeId, message);
        throw error;
      } finally {
        releaseChannel(parsed.channelId, claim);
      }
    },

    /**
     * Local read of imported Reach data -- no Google call. `state` distinguishes "no job", "job exists but no
     * file imported yet" and "ready", so an empty result is never mistaken for zero impressions.
     */
    async getChannelReach(input: unknown): Promise<GetChannelReachResult> {
      const parsed = parseWithSchema(getChannelReachInputSchema, input, "get channel reach input");
      await assertChannel(parsed.credentialRef, parsed.channelId);

      const [job, coverage, rows] = await Promise.all([
        deps.store.getJob(parsed.channelId, REACH_BASIC_REPORT_TYPE_ID),
        deps.store.getCoverage(parsed.channelId),
        deps.store.listDaily(parsed.channelId, { startDate: parsed.startDate, endDate: parsed.endDate }),
      ]);

      const state: ReachState = !job ? "no_job" : coverage.importedFiles === 0 ? "waiting_for_first_report" : "ready";
      const labels = await readLabels(parsed.channelId, parsed.contentFormat !== undefined);
      const byVideo = parsed.videoId ? rows.filter((row) => row.videoId === parsed.videoId) : rows;
      const scoped = parsed.contentFormat && labels ? byVideo.filter((row) => matchesContentFormat(labels.get(row.videoId) ?? null, parsed.contentFormat!)) : byVideo;
      const split = !parsed.contentFormat && labels ? splitReachByFormat(scoped, labels) : null;
      const videoDaily = parsed.groupBy === "video_day" ? toVideoDayPoints(scoped) : null;
      return {
        channelId: parsed.channelId,
        state,
        jobCreatedAt: job?.jobCreatedAt ?? null,
        coverage,
        startDate: parsed.startDate,
        endDate: parsed.endDate,
        ...aggregateReach(scoped),
        ...(parsed.videoId ? { videoId: parsed.videoId } : {}),
        // Review of stage 1: unknowns counted BEFORE the format filter, so a filtered answer shows how much it may be missing.
        ...(parsed.contentFormat ? { contentFormat: parsed.contentFormat, unknownFormatVideos: countUnknownVideos(byVideo, labels!) } : {}),
        ...(split ? { byFormat: split.byFormat, unknownFormatVideos: split.unknownFormatVideos } : {}),
        ...(videoDaily ? { videoDaily: videoDaily.points, videoDailyTruncated: videoDaily.truncated } : {}),
      };
    },

    /**
     * BL-166: each video's Reach over its own window (the Producer's upload milestones) -- a local read, no Google call. One stored
     * read covers the span of every window; each window's totals use the same rule as `getChannelReach` (impressions summed, CTR
     * impressions-weighted). Same active-channel check as `getChannelReach`.
     */
    async getVideoWindowsReach(input: unknown): Promise<GetVideoWindowsReachResult> {
      const parsed = parseWithSchema(getVideoWindowsReachInputSchema, input, "get video windows reach input");
      await assertChannel(parsed.credentialRef, parsed.channelId);
      const [job, coverage] = await Promise.all([deps.store.getJob(parsed.channelId, REACH_BASIC_REPORT_TYPE_ID), deps.store.getCoverage(parsed.channelId)]);
      const state: ReachState = !job ? "no_job" : coverage.importedFiles === 0 ? "waiting_for_first_report" : "ready";
      if (parsed.windows.length === 0) return { channelId: parsed.channelId, state, windows: [] };
      const startDate = parsed.windows.reduce((min, window) => (window.startDate < min ? window.startDate : min), parsed.windows[0].startDate);
      const endDate = parsed.windows.reduce((max, window) => (window.endDate > max ? window.endDate : max), parsed.windows[0].endDate);
      const rows = await deps.store.listDaily(parsed.channelId, { startDate, endDate });
      const byVideo = new Map<string, ReachRow[]>();
      for (const row of rows) byVideo.set(row.videoId, [...(byVideo.get(row.videoId) ?? []), row]);
      return {
        channelId: parsed.channelId,
        state,
        windows: parsed.windows.map((window) => {
          const inWindow = (byVideo.get(window.videoId) ?? []).filter((row) => row.date >= window.startDate && row.date <= window.endDate);
          return {
            ...window,
            daysWithData: new Set(inWindow.map((row) => row.date)).size,
            impressions: inWindow.reduce((total, row) => total + row.impressions, 0),
            ctr: weightedCtr(inWindow),
          };
        }),
      };
    },

    /**
     * BL-181 (owner msg 2702, FO-MSG-0015): the stored traffic-source rows of a range -- a local read, no Google call. `state` is the
     * traffic-source job's, so an empty result is never read as zero traffic. Per day and code the channel's videos are summed, the
     * channel-level and deleted-video remainder (`videoId` "") included; with `videoId`, only that video's rows count.
     */
    async getReportingTrafficSources(input: unknown): Promise<GetReportingTrafficSourcesResult> {
      const parsed = parseWithSchema(getReportingTrafficSourcesInputSchema, input, "get reporting traffic sources input");
      await assertChannel(parsed.credentialRef, parsed.channelId);
      const store = deps.trafficSourceStore;
      if (!store) throw new DomainError({ code: "not_found", message: "The traffic-source read is not available in this build." });
      const range = { startDate: parsed.startDate, endDate: parsed.endDate };
      const [job, importedFiles, coverage, stored, files] = await Promise.all([
        deps.store.getJob(parsed.channelId, TRAFFIC_SOURCE_REPORT_TYPE_ID),
        deps.store.countImportedFiles ? deps.store.countImportedFiles(parsed.channelId, TRAFFIC_SOURCE_REPORT_TYPE_ID) : Promise.resolve(0),
        store.getCoverage(parsed.channelId),
        store.listDaily(parsed.channelId, range, parsed.videoId),
        store.listFiles(parsed.channelId, range),
      ]);
      // Review S1: the SQL already narrows to `videoId`; grouping appends in place (a year of a large channel is ~600k rows).
      const byVideo = parsed.videoId ? stored.filter((row) => row.videoId === parsed.videoId) : stored;
      // BL-282: the channel-level / deleted-video remainder (videoId "") has no format: it is `unknown`, never counted as a video.
      const labels = await readLabels(parsed.channelId, parsed.contentFormat !== undefined);
      const formatOf = (videoId: string) => (videoId === "" ? null : labels?.get(videoId) ?? null);
      const rows = parsed.contentFormat && labels ? byVideo.filter((row) => matchesContentFormat(formatOf(row.videoId), parsed.contentFormat!)) : byVideo;

      const byDayAndCode = new Map<string, typeof rows>();
      const byCode = new Map<number, typeof rows>();
      const push = <K>(map: Map<K, typeof rows>, key: K, row: (typeof rows)[number]) => {
        const group = map.get(key);
        if (group) group.push(row);
        else map.set(key, [row]);
      };
      for (const row of rows) {
        push(byDayAndCode, `${row.date}\u0000${row.trafficSourceType}`, row);
        push(byCode, row.trafficSourceType, row);
      }
      const daily = [...byDayAndCode.values()]
        .map((group) => ({ date: group[0].date, trafficSourceType: group[0].trafficSourceType, label: labelOf(group[0].trafficSourceType), ...summed(group) }))
        .sort((a, b) => a.date.localeCompare(b.date) || a.trafficSourceType - b.trafficSourceType);
      const totals = [...byCode.entries()]
        .map(([code, group]) => ({ trafficSourceType: code, label: labelOf(code), ...summed(group) }))
        .sort((a, b) => (b.views ?? -1) - (a.views ?? -1) || a.trafficSourceType - b.trafficSourceType);
      const videoDaily =
        parsed.groupBy === "video_day"
          ? [...rows]
              .sort((a, b) => a.videoId.localeCompare(b.videoId) || a.date.localeCompare(b.date) || a.trafficSourceType - b.trafficSourceType)
              .map(({ videoId, date, trafficSourceType, views, engagedViews, watchTimeMinutes }) => ({ videoId, date, trafficSourceType, views, engagedViews, watchTimeMinutes }))
          : null;

      return {
        channelId: parsed.channelId,
        state: !job ? "no_job" : importedFiles === 0 ? "waiting_for_first_report" : "ready",
        jobCreatedAt: job?.jobCreatedAt ?? null,
        coverage: { ...coverage, importedFiles },
        startDate: parsed.startDate,
        endDate: parsed.endDate,
        daily,
        totals,
        files: files.map((file) => ({ date: file.startTime.slice(0, 10), createTime: file.createTime, lagHours: hoursBetween(file.endTime, file.createTime) })),
        ...(parsed.videoId ? { videoId: parsed.videoId } : {}),
        ...(parsed.contentFormat ? { contentFormat: parsed.contentFormat, unknownFormatVideos: countUnknownVideos(byVideo, labels!) } : {}),
        ...(!parsed.contentFormat && labels ? trafficByFormat(rows, formatOf, labels) : {}),
        ...(videoDaily ? { videoDaily: videoDaily.slice(0, MAX_VIDEO_DAY_ROWS), videoDailyTruncated: videoDaily.length > MAX_VIDEO_DAY_ROWS } : {}),
      };
    },

    /**
     * Local read of the Reporting job and its files -- no Google call. Powers the Analytics card's status
     * block; every value is stored data or arithmetic on it, nothing is fabricated.
     */
    async getReachStatus(input: unknown): Promise<GetReachStatusResult> {
      const parsed = parseWithSchema(getReachStatusInputSchema, input, "get reach status input");
      await assertChannel(parsed.credentialRef, parsed.channelId);
      const otherTypes = deps.otherReportTypes ?? [];

      const [job, attempt, coverage, files] = await Promise.all([
        deps.store.getJob(parsed.channelId, REACH_BASIC_REPORT_TYPE_ID),
        deps.store.getAttempt(parsed.channelId, REACH_BASIC_REPORT_TYPE_ID),
        deps.store.getCoverage(parsed.channelId),
        deps.store.listFiles(parsed.channelId, REACH_BASIC_REPORT_TYPE_ID, STATUS_FILES_LIMIT),
      ]);

      const createdMs = job?.jobCreatedAt ? Date.parse(job.jobCreatedAt) : NaN;
      const expectedMs = Number.isNaN(createdMs) ? null : createdMs + FIRST_REPORT_EXPECTED_WITHIN_HOURS * 3_600_000;
      // BL-288: when the server's daily job next looks at Reach (06:00 UTC, the 18:00 retry, or now when a slot is unserved).
      const nextAutoCheckAt = nextReachRun(deps.clock.now(), await scheduleStateOf(parsed.channelId, REACH_BASIC_REPORT_TYPE_ID)).getTime();

      return {
        channelId: parsed.channelId,
        job: job ? { jobId: job.jobId, createdAt: job.jobCreatedAt } : null,
        firstFileExpectedBy: expectedMs === null ? null : new Date(expectedMs).toISOString(),
        firstFileOverdue: job !== null && coverage.importedFiles === 0 && expectedMs !== null && deps.clock.now().getTime() > expectedMs,
        lastAttempt: attempt
          ? {
              at: attempt.attemptedAt.toISOString(),
              outcome: attempt.outcome,
              error: attempt.error,
              filesListed: attempt.filesListed,
              filesImported: attempt.filesImported,
              failures: attempt.failures,
            }
          : null,
        nextAutoCheckAt: new Date(nextAutoCheckAt).toISOString(),
        importedFiles: coverage.importedFiles,
        files: files.map(fileView),
        firstFileLag: firstFileLagOf(files, job?.jobCreatedAt ?? null),
        ...(otherTypes.length > 0 ? { otherReports: await Promise.all(otherTypes.map((type) => otherTypeStatus(parsed.channelId, type.reportTypeId))) } : {}),
      };
    },
  };

  return {
    ...services,

    /**
     * BL-288: whether the server's daily job has anything to do now -- some connected, non-draft channel with a report type the
     * schedule finds due (`reachRunDue`). Local reads only; lets the tick skip the other computer's import when nothing is due.
     */
    async isAnyScheduledSyncDue(): Promise<boolean> {
      const now = deps.clock.now();
      const typeIds = [REACH_BASIC_REPORT_TYPE_ID, ...(deps.otherReportTypes ?? []).map((type) => type.reportTypeId)];
      for (const { channelId } of await deps.store.listChannelConnections()) {
        if (looksLikeDraftChannelId(channelId)) continue;
        for (const typeId of typeIds) if (reachRunDue(now, await scheduleStateOf(channelId, typeId)) !== null) return true;
      }
      return false;
    },

    /**
     * BL-288 (owner TG 5391/5394): the server's once-a-day Reporting sync of EVERY connected channel, with no browser and no session
     * (it replaces BL-141's dashboard-load `syncAllReachReports`). Per channel and report type the schedule decides (`schedule.ts`:
     * 06:00 UTC, the 18:00 retry when no new day came, a catch-up for a missed slot); only due types are synced, side by side.
     *
     * Each channel is synced with its OWN connected Google user (`channels.connected_user_id`), through the same active-channel check
     * as every Reach call: a user who has since selected another channel fails closed for this one, and the reason is recorded in that
     * channel's attempt rows (so its status block says why, and the slot counts as served -- the retry or the next day tries again).
     * Draft channels (BL-287) have no YouTube channel and are skipped before anything is recorded. Channels run concurrently; one
     * failing never stops the others (AGENTS.md §M). A channel whose sync is already running in this process is skipped.
     */
    async syncScheduledReachReports(options: { signal?: AbortSignal } = {}): Promise<{ channels: ScheduledReachChannelOutcome[] }> {
      const now = deps.clock.now();
      // BL-288: the server gives a hung pass up at its deadline (`signal`). Its channels' claims are freed then, so the next run (or a
      // sync by hand) is not locked out until a restart; a channel not yet started is not started any more.
      const claims = new Map<string, object>();
      const releaseAll = () => {
        for (const [channelId, token] of claims) releaseChannel(channelId, token);
      };
      options.signal?.addEventListener("abort", releaseAll, { once: true });
      const otherTypes = deps.otherReportTypes ?? [];
      const connections = await deps.store.listChannelConnections();

      async function syncOne({ channelId, connectedUserId }: { channelId: string; connectedUserId: string | null }): Promise<ScheduledReachChannelOutcome> {
        if (looksLikeDraftChannelId(channelId)) return { channelId, outcome: "skipped", reason: "draft" };
        const reachRun = reachRunDue(now, await scheduleStateOf(channelId, REACH_BASIC_REPORT_TYPE_ID));
        const otherRuns = await Promise.all(otherTypes.map(async (type) => reachRunDue(now, await scheduleStateOf(channelId, type.reportTypeId))));
        const dueOthers = otherTypes.filter((_, index) => otherRuns[index] !== null);
        const dueTypeIds = [...(reachRun ? [REACH_BASIC_REPORT_TYPE_ID] : []), ...dueOthers.map((type) => type.reportTypeId)];
        if (dueTypeIds.length === 0) return { channelId, outcome: "skipped", reason: "not_due" };
        const recordAll = async (message: string) => {
          for (const typeId of dueTypeIds) await recordStoppedAttempt(channelId, typeId, message);
        };
        if (!connectedUserId) {
          await recordAll("Not checked automatically: no Google account is connected for this channel.");
          return { channelId, outcome: "skipped", reason: "no_connected_user" };
        }
        if (options.signal?.aborted) return { channelId, outcome: "skipped", reason: "in_progress" };
        const claim = claimChannel(channelId);
        if (!claim) return { channelId, outcome: "skipped", reason: "in_progress" };
        claims.set(channelId, claim);
        try {
          await assertChannel({ userId: connectedUserId }, channelId);
          const credentials = await deps.authResolver.resolve({ credentialRef: { userId: connectedUserId }, requiredScopes: [deps.requiredScope] });
          const { reach, reachError, otherReports } = await syncTypes(credentials, channelId, reachRun !== null, dueOthers, { ignoreParseLimit: false });
          if (reachError !== null) {
            await recordStoppedAttempt(channelId, REACH_BASIC_REPORT_TYPE_ID, reachError instanceof Error ? reachError.message : String(reachError));
          }
          const filesImported = (reach?.filesImported ?? 0) + otherReports.reduce((sum, other) => sum + other.filesImported, 0);
          const failed = [...(reachError !== null ? [reachError instanceof Error ? reachError.message : String(reachError)] : []), ...otherReports.filter((o) => o.outcome === "failed").map((o) => o.error ?? "failed")];
          return failed.length > 0 && failed.length === dueTypeIds.length
            ? { channelId, outcome: "failed", error: failed[0] }
            : { channelId, outcome: "synced", types: dueTypeIds, filesImported };
        } catch (error) {
          const code = errorCodeOf(error);
          await recordAll(
            code === "CHANNEL_NOT_ACTIVE"
              ? "Not checked automatically: this channel's Google account now has another channel selected. Open the dashboard with this channel to update its reports."
              : error instanceof Error
                ? error.message
                : String(error)
          );
          return { channelId, outcome: "failed", error: error instanceof Error ? error.message : String(error), ...(code ? { code } : {}) };
        } finally {
          releaseChannel(channelId, claim);
        }
      }

      try {
        return { channels: await Promise.all(connections.map(syncOne)) };
      } finally {
        options.signal?.removeEventListener("abort", releaseAll);
      }
    },
  };
}

export type ReachReportsServices = ReturnType<typeof createReachReportsServices>;
export { DomainError };
