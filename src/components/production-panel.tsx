"use client";

import { formatDisplayDateUtc } from "@/lib/shared-formatting";
import { errorText } from "@/lib/ui-text";
import { useT } from "./ui-text-provider";
import type { Translate, UiTextKey } from "@/lib/ui-text";
import type { PeerReviewSource } from "./plan-review-screen";
import { SettingsSyncNotice } from "./settings-sync-notice";
import { useCallback, useEffect, useState } from "react";
import type { RunpodAccountBalance } from "@/lib/media-gateway";
import type { MediaSessionLimits } from "@/lib/media-generation/contracts";
import {
  ComputeCard,
  JobsCard,
  CapacityLogCard,
  ExchangeCleanupCard,
  NowRunningLine,
  FactoryLimitsCard,
  PodRuntimesCard,
  GpuFallbackCard,
  LimitsCard,
  ModelsCard,
  ReadinessBanner,
  OtherDevicesCard,
  SessionsCard,
  VolumeCard,
  WorkflowTemplatesCard,
  useMediaOverview,
} from "./media-generation-settings";
import { PlansPanel } from "./generation-plans-panel";

// Phase 14 slice 6 (owner, Telegram 2026-10-05, msg 1549; PHASE_14_PLAN.md §5.2, AC-P14-26): remote media generation's
// day-to-day work, the setup tab on the right. BL-157 (SERVERS_MEDIA_PLAN.md, FO-REQ-0009): split into Servers (shared) and
// Media (the active channel's). The Servers header shows the RunPod balance and today's spend; the keys stay in Settings.

import { MEDIA_DEFAULT_TAB, MEDIA_TABS, mediaTabsFor, SERVERS_TABS, type MediaTab, type ServersTab } from "./section-tabs";
import { EpisodesPanel, useSeriesChannel } from "./episodes-panel";
import { SkeletonLines } from "./busy-feedback";
import { EPISODE_STAGE_TABS, type EpisodeFilter } from "./episodes-model";
import { ServersAnalyticsPanel } from "./servers-analytics-panel";
import type { PlanMediaKind } from "@/lib/generation-plans/contracts";
import { StoryboardsPanel, StoryboardVideoLinks } from "./storyboards-panel";
import { GeminiCreateCard } from "./gemini-media-create";
import { GeminiServersCard, type GeminiTodayFigure } from "./gemini-servers-card";
import { DiskGuardCard } from "./disk-guard-card";
import { usd as geminiUsd } from "./gemini-media-settings";
import { FeatureErrorBoundary } from "./feature-error-boundary";
import { MusicLibraryCard } from "./music-library-card";
import { ChannelVoicesPanel } from "./channel-voices-panel";
import { ClipReviewsPanel } from "./clip-reviews-panel";
import { PackageReviewsPanel } from "./package-reviews-panel";
import { useClipsWaiting } from "./clip-reviews-badge";
import { ImageReviewsPanel } from "./image-reviews-panel";
import { useStillsWaiting } from "./image-reviews-badge";
import { ScriptReviewsPanel } from "./script-reviews-panel";
import { useScriptsWaiting } from "./script-reviews-badge";
import { VoiceCastingsPanel } from "./voice-castings-panel";
import { useCastingsWaiting } from "./voice-castings-badge";
export { MEDIA_TABS, SERVERS_TABS };

/** The balance is a RunPod call: on open, on demand, and once a minute while Production is open. */
const BALANCE_POLL_MS = 60_000;

/** The header line for the balance, in words (exported for its unit test). */
export function describeBalance(t: Translate, balance: RunpodAccountBalance): { headline: string; detail: string | null } {
  if (balance.source === "graphql") {
    const parts = [balance.spendPerHrUsd !== null ? t("production.balance.spendingNow", { rate: balance.spendPerHrUsd.toFixed(3) }) : null, balance.spendLimitUsd !== null ? t("production.balance.spendLimit", { limit: balance.spendLimitUsd.toFixed(2) }) : null].filter(Boolean);
    return { headline: t("unit.usd", { value: balance.balanceUsd.toFixed(2) }), detail: parts.length > 0 ? parts.join(" · ") : null };
  }
  const amounts = { spent: balance.spentUsd.toFixed(2), pods: balance.podsUsd.toFixed(2), volumes: balance.networkVolumesUsd.toFixed(2), error: balance.balanceError };
  return {
    headline: t("production.balance.unavailable"),
    detail:
      balance.from && balance.to
        ? t("production.balance.billingWindow", { ...amounts, from: formatDisplayDateUtc(balance.from), to: formatDisplayDateUtc(balance.to) })
        : t("production.balance.billing", amounts),
  };
}

function BalanceHeader({
  configured,
  limits,
  activeElsewhere = 0,
  gemini = null,
  runpodNotice = null,
}: {
  configured: boolean;
  limits: MediaSessionLimits | null;
  activeElsewhere?: number;
  gemini?: GeminiTodayFigure | null;
  /** BL-193: RunPod's overview is still loading or failed -- shown in RunPod's place; Gemini's figure stays (AGENTS.md §M). */
  runpodNotice?: { text: string; error: boolean } | null;
}) {
  const t = useT();
  const [balance, setBalance] = useState<RunpodAccountBalance | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // State changes only in the promise callbacks (react-hooks/set-state-in-effect); the button sets `loading` itself.
  const fetchBalance = useCallback(() => {
    return fetch("/api/media-generation/balance")
      .then(async (res) => {
        const data = (await res.json().catch(() => ({}))) as { balance?: RunpodAccountBalance; message?: string };
        if (!res.ok || !data.balance) throw new Error(errorText(t, data, t("production.balance.requestFailedStatus", { status: String(res.status) }), { showErrorField: false }));
        setBalance(data.balance);
        setError(null);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : t("production.balance.requestFailed")))
      .finally(() => setLoading(false));
  }, [t]);

  useEffect(() => {
    if (!configured) return;
    void fetchBalance();
    const timer = setInterval(() => void fetchBalance(), BALANCE_POLL_MS);
    return () => clearInterval(timer);
  }, [configured, fetchBalance]);

  const described = balance ? describeBalance(t, balance) : null;
  return (
    <div className="flex flex-wrap items-start gap-x-8 gap-y-3 rounded-xl border border-zinc-800 bg-zinc-900 p-4">
      <div>
        <p className="text-xs text-zinc-500">{balance?.source === "graphql" ? t("production.balance.titleLegacy") : t("production.balance.title")}</p>
        {runpodNotice ? (
          <p className={`text-sm ${runpodNotice.error ? "text-red-400" : "text-zinc-500"}`}>{runpodNotice.text}</p>
        ) : !configured ? (
          <p className="text-sm text-zinc-400">{t("production.balance.connect")}</p>
        ) : described ? (
          <>
            <p className="text-2xl font-semibold text-zinc-100">{described.headline}</p>
            {described.detail && <p className="max-w-xl text-xs text-zinc-500">{described.detail}</p>}
          </>
        ) : (
          <p className="text-sm text-zinc-500">{error ?? t("common.loading")}</p>
        )}
        {described && error && <p className="text-xs text-amber-400">{t("production.balance.lastRefreshFailed", { error })}</p>}
      </div>
      {limits && (
        <div>
          <p className="text-xs text-zinc-500">{t("production.today")}</p>
          {/* BL-193 (owner msgs 2864/2867): today on the whole RunPod account -- every computer on it -- with this computer's part. */}
          <p className="text-2xl font-semibold text-zinc-100">
            {t("unit.usd", { value: (limits.accountSpentTodayUsd ?? limits.spentTodayUsd).toFixed(2) })} <span className="text-sm font-normal text-zinc-500">{t("production.todayOf", { max: limits.maxUsdPerDay.toFixed(2) })}</span>
          </p>
          {(limits.otherDevicesSpentTodayUsd ?? 0) > 0 && <p className="text-xs text-zinc-500">{t("production.todayThisComputer", { value: t("unit.usd", { value: limits.spentTodayUsd.toFixed(2) }) })}</p>}
          <p className="text-xs text-zinc-500">
            {activeElsewhere > 0
              ? t("production.sessionsActiveElsewhere", { active: limits.activeSessionCount, max: limits.maxConcurrentSessions, elsewhere: activeElsewhere })
              : t("production.sessionsActive", { active: limits.activeSessionCount, max: limits.maxConcurrentSessions })}{" "}
            · {t("production.waitingApproval", { count: limits.openSessions.filter((s) => s.status === "pending").length })}
          </p>
        </div>
      )}
      {/* BL-193: Gemini's spend today on the key (every computer on it); absent while Gemini cannot be read. */}
      {gemini && (
        <div>
          <p className="text-xs text-zinc-500">{t("production.geminiToday")}</p>
          <p className="text-2xl font-semibold text-zinc-100">
            {geminiUsd(gemini.todayUsd)} <span className="text-sm font-normal text-zinc-500">{t("production.todayOf", { max: gemini.maxUsdPerDay.toFixed(2) })}</span>
          </p>
        </div>
      )}
      {configured && (
        <button type="button" onClick={() => {
            setLoading(true);
            void fetchBalance();
          }}
          disabled={loading} className="ml-auto rounded-md border border-zinc-700 bg-zinc-800 px-3 py-1 text-xs text-zinc-300 hover:bg-zinc-700 disabled:opacity-50">
          {loading ? t("production.balance.refreshing") : t("production.balance.refresh")}
        </button>
      )}
    </div>
  );
}

/** The tab bar of a section: work tabs on the left, a setup tab (if any) on the right. */
function TabBar<V extends string>({ tabs, current, onSelect, badges }: { tabs: ReadonlyArray<{ value: V; labelKey: UiTextKey; side?: "work" | "setup" }>; current: V; onSelect: (tab: V) => void; badges?: Partial<Record<V, number>> }) {
  const t = useT();
  const button = (item: (typeof tabs)[number]) => (
    <button
      key={item.value}
      type="button"
      onClick={() => onSelect(item.value)}
      className={`rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${current === item.value ? "bg-zinc-700 text-white" : "text-zinc-400 hover:text-zinc-200"}`}
    >
      {t(item.labelKey)}
      {/* BL-184 stage 3: what waits for the owner under this tab. */}
      {(badges?.[item.value] ?? 0) > 0 ? <span className="ml-1.5 rounded-full bg-amber-400/90 px-1.5 text-[11px] font-semibold text-zinc-950">{badges?.[item.value]}</span> : null}
    </button>
  );
  const setup = tabs.filter((item) => item.side === "setup");
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="ytom-tabrow inline-flex flex-wrap gap-1 rounded-lg bg-zinc-950 p-1">{tabs.filter((item) => item.side !== "setup").map(button)}</div>
      {setup.length > 0 && <div className="ml-auto inline-flex gap-1 rounded-lg bg-zinc-950 p-1">{setup.map(button)}</div>}
    </div>
  );
}

/**
 * BL-157 (SERVERS_MEDIA_PLAN.md AC-SM-01, FO-REQ-0009 §1): Servers -- the shared GPU and model infrastructure, the same for
 * every channel: the balance, sessions of every channel (and of the other devices), models, templates and the setup with
 * storage, limits and the capacity log.
 */
export function ServersPanel({
  activeChannelId = null,
  tab: routeTab,
  onTabChange,
}: {
  activeChannelId?: string | null;
  /** The sub-tab from the address (`/servers/<tab>`), with navigation on a click; absent = local state. */
  tab?: ServersTab;
  onTabChange?: (tab: ServersTab) => void;
}) {
  const t = useT();
  const [ownTab, setOwnTab] = useState<ServersTab>("sessions");
  const tab = routeTab ?? ownTab;
  const setTab = onTabChange ?? setOwnTab;
  const [limits, setLimits] = useState<MediaSessionLimits | null>(null);
  const [activeElsewhere, setActiveElsewhere] = useState(0);
  const [geminiToday, setGeminiToday] = useState<GeminiTodayFigure | null>(null);
  const { overview, loadError, gatewayTraffic, refresh } = useMediaOverview();

  // BL-193 (AGENTS.md §M): while RunPod's overview loads, or when it failed, only RunPod's parts wait or show the error; the
  // Gemini card and its figure in the header render regardless (a RunPod outage must not hide Gemini, and the other way round).
  const runpodNotice = overview ? null : { text: loadError ?? t("common.loading"), error: loadError !== null };
  const runpodPlaceholder = runpodNotice ? <p className={`text-sm ${runpodNotice.error ? "text-red-400" : "text-zinc-500"}`}>{runpodNotice.text}</p> : null;
  const runpodLabel = `${t("nav.servers")} — ${t("settingsCard.runpod")}`;

  // Every tab stays mounted and is only hidden (like Settings' sub-tabs): Sessions keeps polling -- the header's counts
  // and an agent's new request stay current whichever tab is open. Owner TG 4896: full width like Media (was max-w-5xl);
  // the tables stretch, the forms keep a width of their own and Setup stays a narrow column of forms.
  return (
    <div className="min-w-0 space-y-6">
      <BalanceHeader configured={overview?.credentials.configured ?? false} limits={overview ? limits : null} activeElsewhere={activeElsewhere} gemini={geminiToday} runpodNotice={runpodNotice} />
      <TabBar tabs={SERVERS_TABS} current={tab} onSelect={setTab} />
      <div className={tab === "sessions" ? "space-y-6" : "hidden"}>
        {overview ? (
          <FeatureErrorBoundary label={runpodLabel}>
            <SessionsCard ready={overview.ready} activeChannelId={activeChannelId} onLimits={setLimits} />
            <OtherDevicesCard ready={overview.credentials.configured} onActiveElsewhere={setActiveElsewhere} />
          </FeatureErrorBoundary>
        ) : (
          runpodPlaceholder
        )}
        {/* BL-193 (owner msgs 2864/2867): Gemini next to RunPod, failing on its own (AGENTS.md §M). */}
        <FeatureErrorBoundary label={`${t("nav.servers")} — ${t("gemini.servers.title")}`}>
          <GeminiServersCard onToday={setGeminiToday} />
        </FeatureErrorBoundary>
        {/* BL-237: this computer's disk, failing on its own (AGENTS.md §M). */}
        <FeatureErrorBoundary label={`${t("nav.servers")} — ${t("disk.title")}`}>
          <DiskGuardCard />
        </FeatureErrorBoundary>
      </div>
      {/* BL-219: Servers → «Аналитика», failing on its own (AGENTS.md §M). */}
      <div className={tab === "analytics" ? "space-y-6" : "hidden"}>
        <FeatureErrorBoundary label={`${t("nav.servers")} — ${t("tabs.servers.analytics")}`}>
          <ServersAnalyticsPanel active={tab === "analytics"} />
        </FeatureErrorBoundary>
      </div>
      <div className={tab === "models" ? "space-y-6" : "hidden"}>
        {overview ? <ModelsCard configured={overview.credentials.configured && Boolean(overview.settings.networkVolumeId)} active={tab === "models"} /> : runpodPlaceholder}
      </div>
      <div className={tab === "templates" ? "space-y-6" : "hidden"}>
        <WorkflowTemplatesCard />
      </div>
      <div className={tab === "setup" ? "max-w-3xl space-y-6" : "hidden"}>
        <SettingsSyncNotice onApplied={() => void refresh()} />
        {overview ? (
          <>
            <ReadinessBanner overview={overview} />
            <ComputeCard overview={overview} gatewayTraffic={gatewayTraffic} onChanged={refresh} />
            <VolumeCard overview={overview} onChanged={refresh} />
            <LimitsCard settings={overview.settings} onChanged={refresh} />
            <GpuFallbackCard settings={overview.settings} onChanged={refresh} />
            <FactoryLimitsCard settings={overview.settings} onChanged={refresh} />
            <FeatureErrorBoundary label={`${t("nav.servers")} — ${t("media.runtimes.title")}`}>
              <PodRuntimesCard settings={overview.settings} onChanged={refresh} />
            </FeatureErrorBoundary>
          </>
        ) : (
          runpodPlaceholder
        )}
        <CapacityLogCard />
        <ExchangeCleanupCard />
      </div>
    </div>
  );
}

/**
 * BL-157 (AC-SM-01/03/06, FO-REQ-0009 §2): Media -- what the owner reviews for the ACTIVE channel: its plans (with the
 * review) and its jobs, plus a line while a session of this channel generates. The routes behind it return only the active
 * channel's plans and jobs; the section remounts when the channel changes.
 */
export function MediaPanel({
  activeChannelId = null,
  tab: routeTab,
  onTabChange,
  onReviewPlan,
  onOpenStoryboard,
  paused = false,
  sessionsHref = "/servers/sessions",
}: {
  activeChannelId?: string | null;
  /** The sub-tab from the address (`/media/<tab>`), with navigation on a click; absent = local state. */
  tab?: MediaTab;
  onTabChange?: (tab: MediaTab) => void;
  /** BL-149 re-review: the panel is hidden behind a plan review; Plans stops polling meanwhile. */
  paused?: boolean;
  /** BL-149: where the review screen of a plan opens (its own address); absent = in place. BL-162: `wave` = open on that wave. */
  onReviewPlan?: (planId: string, source?: PeerReviewSource, wave?: string) => void;
  /** BL-184: open a storyboard's review screen (its own address); `video` = on its «Видео» view. */
  onOpenStoryboard?: (storyboardId: string, view?: "video") => void;
  /** Where "now running" leads: Servers → Sessions. */
  sessionsHref?: string;
}) {
  const t = useT();
  const [ownTab, setOwnTab] = useState<MediaTab>("music");
  const setTab = onTabChange ?? setOwnTab;
  // BL-297 (ADR 0082, EPISODE_PAGE_PLAN.md D4): «Эпизоды» only for a series channel; `/media/episodes` on any other channel shows the
  // default tab, as an unknown tab would (while the flag is still being read, the address is kept).
  const series = useSeriesChannel(activeChannelId);
  const requestedTab = routeTab ?? ownTab;
  const tab: MediaTab = requestedTab === "episodes" && series === false ? MEDIA_DEFAULT_TAB : requestedTab;
  // BL-297 (D8): a stage chip opens its review filtered to the episode; picking a tab in the bar drops the filter.
  const [episodeFilter, setEpisodeFilter] = useState<{ tab: MediaTab; filter: EpisodeFilter } | null>(null);
  const filterFor = (target: MediaTab) => (episodeFilter?.tab === target ? episodeFilter.filter : null);
  const clearFilter = () => setEpisodeFilter(null);
  const openEpisodeStage = (filter: EpisodeFilter) => {
    const target = EPISODE_STAGE_TABS[filter.stage];
    setEpisodeFilter({ tab: target, filter });
    setTab(target);
  };
  const selectTab = (next: MediaTab) => {
    setEpisodeFilter(null);
    setTab(next);
  };
  // BL-184 stage 3: one plans list and one job log, filtered by the kind of the tab shown (switching kind tabs keeps them mounted).
  const kind = MEDIA_TABS.find((item) => item.value === tab)?.kind ?? null;
  const kindTab = kind !== null;
  // What waits for the owner under each tab: plans' tracks by kind (from the one plans list), storyboards in review, clips.
  const [plansWaiting, setPlansWaiting] = useState<Partial<Record<PlanMediaKind, number>>>({});
  const [storyboardsWaiting, setStoryboardsWaiting] = useState(0);
  const clipsWaiting = useClipsWaiting(activeChannelId);
  // BL-272: master still images waiting for the owner (the tab's own read, so Media works without the module).
  const stillsWaiting = useStillsWaiting(activeChannelId);
  // BL-295: script reviews waiting for the owner (the tab's own read, so Media works without the module).
  const scriptsWaiting = useScriptsWaiting(activeChannelId);
  // BL-296: voice castings waiting for the owner (the tab's own read, so Media works without the module).
  const castingsWaiting = useCastingsWaiting(activeChannelId);
  // BL-257: final videos waiting for the owner's review (reported by the panel itself).
  const [packagesWaiting, setPackagesWaiting] = useState(0);
  const badges: Partial<Record<MediaTab, number>> = { music: plansWaiting.audio ?? 0, images: plansWaiting.image ?? 0, video: plansWaiting.video ?? 0, storyboards: storyboardsWaiting, stills: stillsWaiting, script: scriptsWaiting, casting: castingsWaiting, clips: clipsWaiting, packages: packagesWaiting };
  // Owner TG 4887: Media uses the whole content width (it was capped at max-w-5xl); each tab keeps its own readable widths for
  // text and forms, and its players grow with the width up to a height that still fits the screen.
  return (
    <div className="min-w-0 space-y-6">
      <NowRunningLine activeChannelId={activeChannelId} sessionsHref={sessionsHref} />
      <TabBar tabs={mediaTabsFor(series === true)} current={tab} onSelect={selectTab} badges={badges} />
      {/* BL-297 (ADR 0082, AGENTS.md §M): the episode view in its own boundary -- every review tab works without it. */}
      {/* While the series flag is still being read, `/media/episodes` shows a loading line instead of an empty Медиа. */}
      {series === null && tab === "episodes" ? <SkeletonLines lines={3} /> : null}
      {series === true ? (
        <div className={tab === "episodes" ? "space-y-6" : "hidden"}>
          <FeatureErrorBoundary label={`${t("nav.media")} — ${t("tabs.media.episodes")}`}>
            <EpisodesPanel channelId={activeChannelId} visible={tab === "episodes" && !paused} onOpen={openEpisodeStage} />
          </FeatureErrorBoundary>
        </div>
      ) : null}
      <div className={tab === "storyboards" ? "space-y-6" : "hidden"}>
        <StoryboardsPanel channelId={activeChannelId} active={tab === "storyboards" && !paused} onOpen={(id) => onOpenStoryboard?.(id)} onWaiting={setStoryboardsWaiting} />
      </div>
      {/* BL-272 (ADR 0076, AGENTS.md §M): the master still images for review in their own boundary -- Media works without them. */}
      <div className={tab === "stills" ? "space-y-6" : "hidden"}>
        <FeatureErrorBoundary label={`${t("nav.media")} — ${t("tabs.media.stills")}`}>
          <ImageReviewsPanel channelId={activeChannelId} visible={tab === "stills" && !paused} episodeFilter={filterFor("stills")} onClearEpisodeFilter={clearFilter} />
        </FeatureErrorBoundary>
      </div>
      {/* BL-295 (ADR 0080, AGENTS.md §M): the script-by-shot review in its own boundary -- «Кадры» and «Клипы» work without it. */}
      <div className={tab === "script" ? "space-y-6" : "hidden"}>
        <FeatureErrorBoundary label={`${t("nav.media")} — ${t("tabs.media.script")}`}>
          <ScriptReviewsPanel channelId={activeChannelId} visible={tab === "script" && !paused} episodeFilter={filterFor("script")} onClearEpisodeFilter={clearFilter} />
        </FeatureErrorBoundary>
      </div>
      {/* BL-296 (ADR 0081, AGENTS.md §M): the voice casting in its own boundary -- the other review tabs work without it. */}
      <div className={tab === "casting" ? "space-y-6" : "hidden"}>
        <FeatureErrorBoundary label={`${t("nav.media")} — ${t("tabs.media.casting")}`}>
          <VoiceCastingsPanel channelId={activeChannelId} visible={tab === "casting" && !paused} episodeFilter={filterFor("casting")} onClearEpisodeFilter={clearFilter} />
        </FeatureErrorBoundary>
      </div>
      {/* BL-241 (ADR 0061, AGENTS.md §M; moved from Content, owner msg 4025): the clips for review in their own boundary -- Media
          works without them. */}
      <div className={tab === "clips" ? "space-y-6" : "hidden"}>
        <FeatureErrorBoundary label={`${t("nav.media")} — ${t("tabs.media.clips")}`}>
          <ClipReviewsPanel channelId={activeChannelId} visible={tab === "clips" && !paused} episodeFilter={filterFor("clips")} onClearEpisodeFilter={clearFilter} />
        </FeatureErrorBoundary>
      </div>
      {/* BL-257 (ADR 0070, AGENTS.md §M): the owner's review of the channel's final release packages, in its own boundary. */}
      <div className={tab === "packages" ? "space-y-6" : "hidden"}>
        <FeatureErrorBoundary label={`${t("nav.media")} — ${t("tabs.media.review")}`}>
          <PackageReviewsPanel channelId={activeChannelId} visible={tab === "packages" && !paused} onWaiting={setPackagesWaiting} episodeFilter={filterFor("packages")} onClearEpisodeFilter={clearFilter} />
        </FeatureErrorBoundary>
      </div>
      <div className={kindTab ? "space-y-6" : "hidden"}>
        {tab === "video" ? <StoryboardVideoLinks channelId={activeChannelId} active={!paused} onOpen={(id) => onOpenStoryboard?.(id, "video")} /> : null}
        {kind === "audio" ? (
          // BL-229 part A: the factory's library per genre, above the plans (its own module, AGENTS.md §M).
          <FeatureErrorBoundary label={`${t("nav.media")} — ${t("musicLibrary.title")}`}>
            <MusicLibraryCard key={activeChannelId ?? ""} channelId={activeChannelId} active={!paused} />
          </FeatureErrorBoundary>
        ) : null}
        {kind === "audio" ? (
          // BL-236 (ADR 0057): the channel's designed voices -- listen to the previews, approve one; its own module and fetches.
          <FeatureErrorBoundary label={`${t("nav.media")} — ${t("speech.voices.title")}`}>
            <ChannelVoicesPanel key={activeChannelId ?? ""} channelId={activeChannelId} />
          </FeatureErrorBoundary>
        ) : null}
        <PlansPanel kind={kind} active={kindTab && !paused} onReview={onReviewPlan} onWaitingByKind={setPlansWaiting} />
        {kind === "image" || kind === "video" ? <GeminiCreateCard key={kind} activeChannelId={activeChannelId} kind={kind} /> : null}
        <JobsCard activeChannelId={activeChannelId} kind={kind} />
      </div>
    </div>
  );
}
