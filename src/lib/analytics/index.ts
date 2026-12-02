import { resolveGoogleCredentials } from "@/lib/google-credentials";
import { createChannelAccessCore } from "@/lib/channel-access";
import { createAnalyticsStoreAdapter, createFreshnessProbeStoreAdapter, createBreakdownStoreAdapter, createSearchTermStoreAdapter, createSuggestedSourceStoreAdapter, createVideoMilestoneStoreAdapter } from "./adapters/store";
import { createBreakdownServices, gateBreakdownCollection } from "./breakdowns";
import { createSearchTermServices, gateSearchTermCollection } from "./search-terms";
import { createSuggestedSourceServices, gateSuggestedSourceCollection } from "./suggested-sources";
import { createVideoMilestoneServices, gateMilestoneCollection } from "./milestones";
import { createAnalyticsYoutubeApiAdapter, queryChannelDaysAsUser } from "./adapters/youtube-api";
import { createFreshnessProbe, FRESHNESS_PROBE_METRICS } from "./freshness-probe";
import { createDefaultLogger } from "@/lib/shared-logger";
import { createQuotaGuardCore } from "@/lib/quota-guard";
import { quotaScoped } from "@/lib/youtube-quota";
import { createAnalyticsServices } from "./services";
import { isAnyAutoCollectionDue, runAutoCollectionForChannels, runEveningCollectionForChannels } from "./auto-collect-all";
import { createBackgroundFailureBackoff, createIssueOnceLog, listChannelConnections, type IssueOnceLog } from "@/lib/channel-fanout";

function defaultAuthResolver() {
  return {
    resolve: resolveGoogleCredentials,
  };
}

// BL-142: one in-process backoff for failing background channels, shared by every core instance and every module copy
// Next loads (kept on globalThis, like the operation registry).
const backgroundBackoff: ReturnType<typeof createBackgroundFailureBackoff> = ((globalThis as unknown as Record<symbol, ReturnType<typeof createBackgroundFailureBackoff> | undefined>)[
  Symbol.for("youtube-operations-manager.analytics-background-backoff")
] ??= createBackgroundFailureBackoff());
const backgroundLogger = createDefaultLogger();
// BL-284: a background channel's reason is logged once per reason (the server tick runs every 15 minutes), shared like the backoff.
const issueLogs: { collect: IssueOnceLog; evening: IssueOnceLog } = ((globalThis as unknown as Record<symbol, { collect: IssueOnceLog; evening: IssueOnceLog } | undefined>)[
  Symbol.for("youtube-operations-manager.analytics-background-issues")
] ??= {
  collect: createIssueOnceLog((channelId, message) => backgroundLogger.info({ event: "analytics.auto_collect_all.background", context: { channelId, message } })),
  evening: createIssueOnceLog((channelId, message) => backgroundLogger.info({ event: "analytics.evening_collect.background", context: { channelId, message } })),
});

export function createAnalyticsCore() {
  const store = createAnalyticsStoreAdapter();
  const services = createAnalyticsServices({
    authResolver: defaultAuthResolver(),
    youtubeApi: createAnalyticsYoutubeApiAdapter(),
    videoStore: store.videoStore,
    metricStore: store.metricStore,
    channelMetricStore: {
      upsert: store.channelMetricStore.upsert,
      listInRange: store.channelMetricStore.listInRange,
      getLatestCollectedAt: store.channelMetricStore.getLatestCollectedAt,
    },
    contentFormatStore: store.contentFormatStore,
    historyStore: store.historyStore,
    channelStore: store.channelStore,
    settingsStore: store.settingsStore,
    eveningAttemptStore: store.eveningAttemptStore,
    collectionRunStore: store.collectionRunStore,
    freshnessProbeStore: store.freshnessProbeStore,
    weeklyReportStore: store.weeklyReportStore,
    clock: { now: () => new Date() },
    logger: createDefaultLogger(),
    channelAccess: createChannelAccessCore(),
  });
  // BL-117: API calls made while collecting metrics are logged against this kind of work in the quota history.
  const guard = createQuotaGuardCore();
  const context = { kind: "analytics_collection", id: null, label: "Analytics collection" };
  const core = {
    ...services,
    collectMetrics: quotaScoped(services.collectMetrics, context),
    // BL-117 (owner decision 2026-10-03): the AUTOMATIC collection waits while less than the configured reserve of the daily
    // quota is left, so writes keep headroom. A manual "Collect now" is the user's own call and is not held back.
    // BL-118: the automatic history catch-up is a background read too (same reserve, same work context).
    runHistoryCatchUp: quotaScoped(async (input: unknown, options?: Parameters<typeof services.runHistoryCatchUp>[1]) => {
      if (!(await guard.isBackgroundReadAllowed("analytics"))) return { ranCatchUp: false } as const;
      return services.runHistoryCatchUp(input, options);
    }, context),
    // BL-196: the reserve is asked only once the freshness gate says a collection is due (it costs Cloud Monitoring calls).
    runAutoCollectionIfStale: quotaScoped(
      (input: unknown) => services.runAutoCollectionIfStale(input, { beforeCollect: () => guard.isBackgroundReadAllowed("analytics") }),
      context
    ),
    // BL-181: the evening re-collect is a background read too (same reserve, same work context).
    runEveningCollectionIfDue: quotaScoped(async (input: unknown) => {
      if (!(await guard.isBackgroundReadAllowed("analytics"))) return { ranCollection: false, reason: "quota_reserve" } as const;
      return services.runEveningCollectionIfDue(input);
    }, context),
  };
  // BL-166 (docs/roadmap/plans/VIDEO_MILESTONES_PLAN.md): day-7 / day-28 milestones, a background read like the catch-up -- same
  // reads switch (inside the client), same quota reserve, same quota-history label.
  const milestoneStore = createVideoMilestoneStoreAdapter();
  const milestones = createVideoMilestoneServices({
    clock: { now: () => new Date() },
    authResolver: defaultAuthResolver(),
    channelAccess: createChannelAccessCore(),
    videoStore: milestoneStore.videoStore,
    youtubeApi: createAnalyticsYoutubeApiAdapter(),
    store: milestoneStore.store,
  });
  // BL-168 (docs/roadmap/plans/VIDEO_BREAKDOWNS_PLAN.md): stored traffic sources and devices per day -- the same background read
  // rules as the milestones.
  const breakdownStore = createBreakdownStoreAdapter();
  const breakdowns = createBreakdownServices({
    clock: { now: () => new Date() },
    authResolver: defaultAuthResolver(),
    channelAccess: createChannelAccessCore(),
    videoStore: breakdownStore.videoStore,
    youtubeApi: createAnalyticsYoutubeApiAdapter(),
    store: breakdownStore.store,
  });
  // BL-169 (docs/roadmap/plans/VIDEO_SEARCH_TERMS_PLAN.md): stored search terms -- the same background read rules.
  const searchTermStore = createSearchTermStoreAdapter();
  const searchTerms = createSearchTermServices({
    clock: { now: () => new Date() },
    authResolver: defaultAuthResolver(),
    channelAccess: createChannelAccessCore(),
    videoStore: searchTermStore.videoStore,
    youtubeApi: createAnalyticsYoutubeApiAdapter(),
    store: searchTermStore.store,
  });
  // BL-191 (docs/roadmap/plans/SUGGESTED_SOURCES_PLAN.md): the videos that suggested ours -- the same background read rules, plus the
  // titles of the external ones within the Data API background reserve.
  const suggestedStore = createSuggestedSourceStoreAdapter();
  const suggestedSources = createSuggestedSourceServices({
    clock: { now: () => new Date() },
    authResolver: defaultAuthResolver(),
    channelAccess: createChannelAccessCore(),
    videoStore: suggestedStore.videoStore,
    youtubeApi: createAnalyticsYoutubeApiAdapter(),
    store: suggestedStore.store,
    ownVideos: suggestedStore.ownVideos,
    titles: suggestedStore.titles,
    dataReserve: guard,
    dataApi: createAnalyticsYoutubeApiAdapter(),
  });
  return {
    ...core,
    collectDueMilestones: quotaScoped(gateMilestoneCollection(guard, milestones.collectDueMilestones), context),
    listVideoMilestones: milestones.listVideoMilestones,
    collectDueBreakdowns: quotaScoped(gateBreakdownCollection(guard, breakdowns.collectDueBreakdowns), context),
    listStoredBreakdowns: breakdowns.listStoredBreakdowns,
    // BL-197: the traffic-sources and devices cards from the stored channel days when they cover the period; live otherwise. The store
    // is only a shortcut: any failure in it (a bad date, a DB error) falls back to the live read, whose own checks and errors apply.
    getChannelBreakdown: async (input: unknown) =>
      (await breakdowns.answerChannelBreakdownFromStore(input).catch(() => null)) ?? core.getChannelBreakdown(input),
    collectDueSearchTerms: quotaScoped(gateSearchTermCollection(guard, searchTerms.collectDueSearchTerms), context),
    listStoredSearchTerms: searchTerms.listStoredSearchTerms,
    // The run's few videos.list title lookups (Data API units, classified "data" by the client) are listed under this Analytics context too.
    collectDueSuggestedSources: quotaScoped(gateSuggestedSourceCollection(guard, suggestedSources.collectDueSuggestedSources), context),
    listStoredSuggestedSources: suggestedSources.listStoredSuggestedSources,
    // BL-142: the dashboard's automatic collection for every connected channel (auto-collect-all.ts). It is handed the
    // quota-guarded functions above, never the raw services, so background channels keep the same reserve and quota
    // attribution.
    // BL-284: the server tick passes `sessionUserId: null, activeChannelId: null` -- every channel with its own connected user.
    runAutoCollectionForChannels: (input: { sessionUserId: string | null; activeChannelId: string | null; which: "active" | "background" }) =>
      runAutoCollectionForChannels(
        {
          listChannelConnections,
          runAutoCollectionIfStale: core.runAutoCollectionIfStale,
          runWeeklyReportIfDue: core.runWeeklyReportIfDue,
          getHistoryCatchUpPlan: core.getHistoryCatchUpPlan,
          backoff: backgroundBackoff,
          onBackgroundIssue: issueLogs.collect.report,
          onBackgroundRecovered: issueLogs.collect.clear,
        },
        input
      ),
    // BL-181: the evening re-collect for every connected channel, each with its own credentials (auto-collect-all.ts).
    runEveningCollectionForChannels: (input: { sessionUserId: string | null; activeChannelId: string | null }) =>
      runEveningCollectionForChannels(
        {
          listChannelConnections,
          runEveningCollectionIfDue: core.runEveningCollectionIfDue,
          onBackgroundIssue: issueLogs.evening.report,
          onBackgroundRecovered: issueLogs.evening.clear,
        },
        input
      ),
    // BL-284: whether the server tick has a daily collection to run (local reads only; held-back channels do not count).
    isAnyAutoCollectionDue: () =>
      isAnyAutoCollectionDue({ listChannelConnections, isAutoCollectionCurrent: core.isAutoCollectionCurrent, backoff: backgroundBackoff }),
  };
}

export type AnalyticsCore = ReturnType<typeof createAnalyticsCore>;

/**
 * BL-245: the hourly Analytics freshness probe (`freshness-probe.ts`), started by `instrumentation.ts`. Its calls are listed in the
 * quota history under their own label (one `reports.query`, 1 Analytics unit, per connected channel per hour).
 */
export function createAnalyticsFreshnessProbeCore() {
  const probe = createFreshnessProbe({
    listChannels: listChannelConnections,
    queryChannelDays: (args) => queryChannelDaysAsUser({ ...args, metricNames: FRESHNESS_PROBE_METRICS }),
    store: createFreshnessProbeStoreAdapter(),
    clock: { now: () => new Date() },
    onIssue: (message) => backgroundLogger.info({ event: "analytics.freshness_probe", context: { message } }),
  });
  return { tick: quotaScoped(() => probe.tick(), { kind: "analytics_freshness_probe", id: null, label: "Analytics freshness probe" }) };
}
export type { AutoCollectAllResult, AutoCollectChannelOutcome, EveningChannelOutcome } from "./auto-collect-all";
export { beginAllChannelsRun, endAllChannelsRun, eveningDoneMemo, isFinalEveningOutcome } from "./auto-collect-all";
export { ANALYTICS_METRIC_NAMES, AUTO_COLLECTION_RANGE_DAYS, CHANNEL_BREAKDOWN_PRESETS, CHANNEL_OVERVIEW_METRIC_NAMES } from "./contracts";
export type { ChannelBreakdownKind, ChannelBreakdownRow, GetChannelBreakdownResult } from "./contracts";
export { buildChannelFormatOverviewView, buildChannelOverviewView, pageFormatReadPolicy } from "./overview-view";
export type { ChannelFormatOverviewView, FormatSeriesView } from "./overview-view";
export { mergeRanges } from "./content-format-collection";
export { MILESTONE_DAYS, hasFinalPublishDate, isMilestoneDue, listVideoMilestonesInputSchema, milestoneWindow } from "./milestones";
export type { VideoMilestone } from "./milestones";
export { listStoredBreakdownsInputSchema } from "./breakdowns";
export type { ListStoredBreakdownsResult } from "./breakdowns";
export { listStoredSearchTermsInputSchema } from "./search-terms";
export type { ListStoredSearchTermsResult } from "./search-terms";
export { listStoredSuggestedSourcesInputSchema } from "./suggested-sources";
export type { ListStoredSuggestedSourcesResult } from "./suggested-sources";
export type { ChannelOverviewView } from "./overview-view";
export type { Granularity } from "./granularity";
export { CUMULATIVE_COMPARISON_METRIC_NAMES } from "./comparable-age";
export type { CumulativeComparisonMetricName } from "./comparable-age";
export { WEEKLY_REPORT_FORMAT_VERSION } from "./weekly-report";
export type { WeeklyReportContent } from "./weekly-report";
export type {
  AnalyticsMetricName,
  AutoCollectResult,
  ChannelOverviewDailyRow,
  ChannelOverviewMetricName,
  ChannelOverviewTotals,
  CollectMetricsResult,
  ComparableAgeVideoSeries,
  DataQualityReportResult,
  GetChannelOverviewResult,
  GetComparableAgeComparisonResult,
  GetWeeklyReportResult,
  ListMetricsResult,
  ListWeeklyReportsResult,
  RunWeeklyReportIfDueResult,
  StoredVideoMetricRow,
  WeeklyReportSummary,
} from "./contracts";
