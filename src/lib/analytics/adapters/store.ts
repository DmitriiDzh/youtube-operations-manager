import {
  getEarliestChannelMetricDate,
  getLatestChannelMetricDate,
  listChannelFormatMetricsInRange,
  listAppBroadcastIds,
  listChannelFormatCoverage,
  listVideoContentFormatStates,
  saveChannelFormatMetrics,
  saveVideoContentFormat,
  getAnalyticsCollectionTimes,
  getStoredChannel,
  getWeeklyReportByWeek,
  advanceVideoHistory,
  listAnalyticsCollectionRunsByChannel,
  getLatestChannelMetricCollectedAt,
  listChannelMetricsInRange,
  listVideoHistoryByChannel,
  listStoredVideosByChannel,
  listVideoMetricsByChannel,
  listWeeklyReportsByChannel,
  markAnalyticsAutoCollected,
  recordAnalyticsCollectionRun,
  saveChannelDailyMetric,
  upsertVideoMetric,
  upsertWeeklyReport,
  listVideoMilestones,
  listVideoMilestoneStates,
  deferVideoMilestone,
  recordVideoMilestoneFailure,
  saveCollectedVideoMilestone,
  listAnalyticsBreakdownStates,
  listAnalyticsBreakdownRows,
  saveCollectedAnalyticsBreakdown,
  deferAnalyticsBreakdown,
  recordAnalyticsBreakdownFailure,
  saveCollectedVideoSearchTerms,
  listVideoSearchTerms,
  saveCollectedChannelSearchTermsWeek,
  listChannelSearchTermsWeekly,
  saveCollectedVideoSuggestedSources,
  listVideoSuggestedSources,
  saveCollectedChannelSuggestedSourcesWeek,
  listChannelSuggestedSourcesWeekly,
  listStoredSuggestedSourceIds,
  listOwnVideosByIds,
  listSuggestedVideoTitles,
  saveSuggestedVideoTitles,
  getAnalyticsEveningAttempt,
  recordAnalyticsEveningAttempt,
  getNewestVideoMetricDate,
  recordAnalyticsFreshnessProbe,
  listAnalyticsFreshnessProbesByChannel,
  deleteAnalyticsFreshnessProbesBefore,
} from "@/lib/db";
import { utcCollectionSettingsStore } from "../utc-settings";

// Deliberately thin: only wraps the db.ts functions this module actually needs
// (upsertVideoMetric + a channel-scoped metrics read + a read of already-synced videos +
// the BL-059 auto-collection timestamp/settings). Never wraps upsertVideos/upsertChannel/
// markChannelSynced or anything from youtube-write-gateway -- this module has no legitimate
// reason to ever call them (docs/roadmap/plans/PHASE_8_PLAN.md §7's "never writes to
// videos/channels" acceptance criterion; see ../write-path-inventory.test.ts for the automated
// check). `markAnalyticsAutoCollected` is the one legitimate exception -- it writes a single
// `channels` column dedicated to this module's own concern, never any other field on that row.
/** BL-166: the milestone service's store (`milestones.ts`): video lengths and publish dates, and the milestone rows. */
export function createVideoMilestoneStoreAdapter() {
  return {
    videoStore: {
      async listVideos(channelId: string) {
        return (await listStoredVideosByChannel(channelId)).map((record) => ({
          videoId: record.videoId,
          publishedAt: record.publishedAt ?? null,
          privacyStatus: record.privacyStatus ?? null,
          liveBroadcastContent: record.liveBroadcastContent ?? null,
          durationSeconds: record.durationSeconds ?? null,
          contentFormat: record.contentFormat ?? null,
        }));
      },
    },
    store: {
      list: (channelId: string, filter?: { videoIds?: string[]; milestoneDays?: number }) => listVideoMilestones(channelId, filter),
      listStates: (channelId: string) => listVideoMilestoneStates(channelId),
      saveCollected: (row: Parameters<typeof saveCollectedVideoMilestone>[0]) => saveCollectedVideoMilestone(row),
      recordFailure: (row: Parameters<typeof recordVideoMilestoneFailure>[0]) => recordVideoMilestoneFailure(row),
      defer: (row: Parameters<typeof deferVideoMilestone>[0]) => deferVideoMilestone(row),
    },
  };
}

/** BL-168: the stored breakdowns' store (`breakdowns.ts`): publish dates and visibility of the channel's videos, and the breakdown rows. */
export function createBreakdownStoreAdapter() {
  return {
    videoStore: {
      async listVideos(channelId: string) {
        return (await listStoredVideosByChannel(channelId)).map((record) => ({
          videoId: record.videoId,
          publishedAt: record.publishedAt ?? null,
          privacyStatus: record.privacyStatus ?? null,
          liveBroadcastContent: record.liveBroadcastContent ?? null,
          contentFormat: record.contentFormat ?? null,
        }));
      },
    },
    store: {
      listStates: (channelId: string) => listAnalyticsBreakdownStates(channelId),
      saveCollected: (row: Parameters<typeof saveCollectedAnalyticsBreakdown>[0]) => saveCollectedAnalyticsBreakdown(row),
      defer: (row: Parameters<typeof deferAnalyticsBreakdown>[0]) => deferAnalyticsBreakdown(row),
      recordFailure: (row: Parameters<typeof recordAnalyticsBreakdownFailure>[0]) => recordAnalyticsBreakdownFailure(row),
      listRows: (channelId: string, subjects: string[], startDate: string, endDate: string) => listAnalyticsBreakdownRows(channelId, subjects, startDate, endDate),
    },
  };
}

/** BL-169: the stored search terms, on the breakdowns' video list and state rows. */
export function createSearchTermStoreAdapter() {
  const breakdowns = createBreakdownStoreAdapter();
  return {
    videoStore: breakdowns.videoStore,
    store: {
      listStates: breakdowns.store.listStates,
      saveVideoTerms: (row: Parameters<typeof saveCollectedVideoSearchTerms>[0]) => saveCollectedVideoSearchTerms(row),
      defer: breakdowns.store.defer,
      recordFailure: breakdowns.store.recordFailure,
      listVideoTerms: (channelId: string, videoIds: string[]) => listVideoSearchTerms(channelId, videoIds),
      saveWeekTerms: (row: Parameters<typeof saveCollectedChannelSearchTermsWeek>[0]) => saveCollectedChannelSearchTermsWeek(row),
      listWeekTerms: (channelId: string, firstWeekStart: string, lastWeekStart: string) => listChannelSearchTermsWeekly(channelId, firstWeekStart, lastWeekStart),
    },
  };
}

/** BL-191: the stored suggesting videos, on the breakdowns' video list and state rows, plus our own videos and the external titles. */
export function createSuggestedSourceStoreAdapter() {
  const breakdowns = createBreakdownStoreAdapter();
  return {
    videoStore: breakdowns.videoStore,
    store: {
      listStates: breakdowns.store.listStates,
      saveVideoRows: (row: Parameters<typeof saveCollectedVideoSuggestedSources>[0]) => saveCollectedVideoSuggestedSources(row),
      defer: breakdowns.store.defer,
      recordFailure: breakdowns.store.recordFailure,
      listVideoRows: (channelId: string, videoIds: string[]) => listVideoSuggestedSources(channelId, videoIds),
      saveWeekRows: (row: Parameters<typeof saveCollectedChannelSuggestedSourcesWeek>[0]) => saveCollectedChannelSuggestedSourcesWeek(row),
      listWeekRows: (channelId: string, firstWeekStart: string, lastWeekStart: string) => listChannelSuggestedSourcesWeekly(channelId, firstWeekStart, lastWeekStart),
    },
    ownVideos: { findByIds: (videoIds: string[]) => listOwnVideosByIds(videoIds) },
    titles: {
      listStoredSourceIds: (channelId: string) => listStoredSuggestedSourceIds(channelId),
      listFresh: (videoIds: string[], since: Date) => listSuggestedVideoTitles(videoIds, since),
      save: (rows: Parameters<typeof saveSuggestedVideoTitles>[0], at: Date) => saveSuggestedVideoTitles(rows, at),
    },
  };
}

/** BL-245: the freshness probe's own rows (`freshness-probe.ts`). */
export function createFreshnessProbeStoreAdapter() {
  return {
    record: (row: Parameters<typeof recordAnalyticsFreshnessProbe>[0]) => recordAnalyticsFreshnessProbe(row),
    deleteBefore: (cutoff: Date) => deleteAnalyticsFreshnessProbesBefore(cutoff),
  };
}

export function createAnalyticsStoreAdapter() {
  return {
    videoStore: {
      async listVideosByChannel(channelId: string) {
        const records = await listStoredVideosByChannel(channelId);
        return records.map((record) => ({ videoId: record.videoId, channelId: record.channelId }));
      },
      // Phase 8 follow-up, slice 3 (comparable-age comparison) -- needs each video's own
      // publishedAt/title, unlike listVideosByChannel's bare id pair above. Reuses the same
      // already-synced-videos read, never a parallel query.
      async listVideoDetailsByChannel(channelId: string) {
        const records = await listStoredVideosByChannel(channelId);
        return records.map((record) => ({
          videoId: record.videoId,
          title: record.title,
          publishedAt: record.publishedAt,
        }));
      },
    },
    metricStore: {
      upsertMetric: upsertVideoMetric,
      listMetricsByChannel: listVideoMetricsByChannel,
      getNewestMetricDate: (channelId: string) => getNewestVideoMetricDate(channelId),
    },
    // BL-118: channel-level daily totals stored locally.
    channelMetricStore: {
      upsert: saveChannelDailyMetric,
      listInRange: listChannelMetricsInRange,
      getLatestCollectedAt: getLatestChannelMetricCollectedAt,
    },
    // BL-282: per-format channel totals and per-video content-format labels.
    contentFormatStore: {
      saveChannelFormatMetrics: (input: Parameters<typeof saveChannelFormatMetrics>[0]) => saveChannelFormatMetrics(input),
      listCoverage: (channelId: string) => listChannelFormatCoverage(channelId),
      getEarliestChannelMetricDate: (channelId: string) => getEarliestChannelMetricDate(channelId),
      listVideoStates: (channelId: string) => listVideoContentFormatStates(channelId),
      listAppBroadcastIds: (channelId: string) => listAppBroadcastIds(channelId),
      saveVideoLabel: (input: Parameters<typeof saveVideoContentFormat>[0]) => saveVideoContentFormat(input),
      listMetricsInRange: (channelId: string, range: { startDate: string; endDate: string }) => listChannelFormatMetricsInRange(channelId, range),
      getLatestChannelMetricDate: (channelId: string) => getLatestChannelMetricDate(channelId),
    },
    // BL-118: per-video history coverage.
    historyStore: {
      listByChannel: listVideoHistoryByChannel,
      advance: advanceVideoHistory,
    },
    channelStore: {
      async getAnalyticsLastAutoCollectedAt(channelId: string) {
        const channel = await getStoredChannel(channelId);
        return channel?.analyticsLastAutoCollectedAt ?? null;
      },
      markAnalyticsAutoCollected,
      async getChannelPublishedAt(channelId: string) {
        return (await getStoredChannel(channelId))?.publishedAt ?? null;
      },
    },
    // Owner, Telegram msgs 2725/2727 (2026-10-13): the collection times are set in UTC (`utc-settings.ts`).
    settingsStore: utcCollectionSettingsStore(() => getAnalyticsCollectionTimes()),
    eveningAttemptStore: {
      get: (channelId: string) => getAnalyticsEveningAttempt(channelId),
      record: (channelId: string, at: Date) => recordAnalyticsEveningAttempt(channelId, at),
    },
    // Phase 8 follow-up, slice 2 (data-quality diagnostics) -- append-only history of each
    // collectMetrics run, the ground truth `getDataQualityReport` reads (video_metrics_daily
    // alone can't distinguish "never collected" from "collected, zero activity", since the
    // Analytics API silently omits zero-activity days from its own response).
    collectionRunStore: {
      record: recordAnalyticsCollectionRun,
      listByChannel: listAnalyticsCollectionRunsByChannel,
    },
    // BL-245: the hourly freshness probes, read next to the runs for `returnLag` only.
    freshnessProbeStore: {
      listByChannel: (channelId: string) => listAnalyticsFreshnessProbesByChannel(channelId),
    },
    // Phase 8 follow-up, slice 4 (weekly reports) -- read/write of the frozen snapshot table.
    weeklyReportStore: {
      getByWeek: getWeeklyReportByWeek,
      upsert: upsertWeeklyReport,
      listByChannel: listWeeklyReportsByChannel,
    },
  };
}
