"use client";

import { useSession, signOut } from "next-auth/react";
import { redirect, usePathname, useRouter } from "next/navigation";
import { useEffect, useState, useCallback, useRef } from "react";
import type { ComponentType, ReactNode, SVGProps } from "react";
import type { UiTextKey } from "@/lib/ui-text";
import { ConnectionHealthDialog } from "@/components/connection-health-dialog";
import { useConnectionHealth } from "@/components/use-connection-health";
import { AppShell } from "@/components/app-shell";
import { OperationLockControl } from "@/components/operation-lock-control";
import { AppChannelProvider, type ChannelInfo } from "@/components/app-channel";
import { rememberablePath, sectionHref } from "@/components/section-tabs";
import { LoadingOverlay } from "@/components/loading-overlay";
import Link from "next/link";
import { useT } from "@/components/ui-text-provider";
import { planReloginPrompt } from "@/lib/channel-connections/relogin-prompt";
import { ConflictCenter, useConflictCenter } from "@/components/conflict-center";
import { languagesBadge, otherChannelLanguageEntries, type LanguageAlertChannel } from "@/components/language-alerts";
import { contentBadge, otherChannelPublishingEntries, type PublishingAlertChannel } from "@/components/publishing-alerts";
import { activeStoryboardsWaiting, mediaBadgeTitle, otherChannelStoryboardEntries, type StoryboardAlertChannel } from "@/components/storyboard-alerts";
import { activePackagesWaiting, otherChannelPackageEntries, type PackageReviewAlertChannel } from "@/components/package-review-alerts";
import {
  INITIAL_STARTUP,
  STARTUP_STEPS,
  analyticsOutcome,
  channelUnavailable as startupWithoutChannel,
  reachOutcome,
  researchOutcome,
  SERVER_BOOT_META,
  STARTUP_SHOWN_FOR_KEY,
  startupInProgress,
  startupWindowWanted,
  type StartupProgress,
  type StartupStepKey,
  type StepStatus,
} from "@/components/startup-progress";
import { activateStoredChannel, CHANNEL_SWITCH_EVENT, closeDraftChannel, DRAFT_VIEW_EVENT, type ChannelSwitchEventDetail } from "@/components/use-connected-channels";
import type { PlanChannelWork } from "@/lib/generation-plans/contracts";
import {
  AnalyticsIcon,
  BatchesIcon,
  ContentIcon,
  MediaIcon,
  ServersIcon,
  DecisionsIcon,
  DeviceIcon,
  HomeIcon,
  LocalizationsIcon,
  ResearchIcon,
  SettingsIcon,
} from "@/components/icons";
import { startVisibleInterval } from "@/components/visible-interval";

// BL-149 (docs/roadmap/plans/APP_ROUTES_PLAN.md): everything of the former single dashboard page that is not a section --
// the shell, the active channel, the connection-health dialog, the operation-lock control and every background poll. A
// layout persists across navigations, so these run once per app load, exactly as before; each section is its own page.

// Tab is derived from NAV_ITEMS (not declared independently) so the two can never drift apart --
// adding a nav entry adds the tab, and vice versa, with no separate list for the compiler to miss.
const NAV_ITEMS = [
  { value: "home", href: "/home", labelKey: "nav.home", icon: HomeIcon },
  { value: "content", href: "/content", labelKey: "nav.content", icon: ContentIcon },
  // Phase 14 slice 6 (owner, msg 1549) put remote media generation right after Content as "Production". BL-157
  // (SERVERS_MEDIA_PLAN.md AC-SM-01, FO-REQ-0009): it is now two sections -- Media (the active channel's plans, review and
  // jobs) right after Content, then Servers (the shared sessions, models, templates and setup). RunPod keys stay in Settings.
  { value: "media", href: "/media", labelKey: "nav.media", icon: MediaIcon },
  { value: "servers", href: "/servers", labelKey: "nav.servers", icon: ServersIcon },
  { value: "analytics", href: "/analytics", labelKey: "nav.analytics", icon: AnalyticsIcon },
  { value: "languages", href: "/languages", labelKey: "nav.languages", icon: LocalizationsIcon },
  { value: "batches", href: "/batches", labelKey: "nav.batches", icon: BatchesIcon },
  // Phase 9 slice 2 (docs/roadmap/plans/PHASE_9_PLAN.md) -- global, not channel-scoped (see
  // MarketResearchPanel's own doc comment), so it doesn't need `channel` the way Content/
  // Analytics/Languages/Batches do.
  { value: "research", href: "/research", labelKey: "nav.research", icon: ResearchIcon },
  // Phase 10 slice 1 (docs/roadmap/plans/PHASE_10_SLICE_1_PLAN.md) -- global, not channel-scoped
  // as a tab, though an individual hypothesis may itself be channel-scoped (see DecisionsManager).
  { value: "decisions", href: "/decisions", labelKey: "nav.decisions", icon: DecisionsIcon },
  { value: "settings", href: "/settings", labelKey: "nav.settings", icon: SettingsIcon },
  // Renamed from "Device" (2026-09-21, AUTOMERGE_MIGRATION_PLAN.md §6 CD6, owner instruction):
  // this tab is now also where every detected draft-sync conflict is tracked and presented for a
  // human decision, not only device handoff export/import.
  { value: "merge", href: "/merge", labelKey: "nav.merge", icon: DeviceIcon },
] as const satisfies {
  value: string;
  href: string;
  labelKey: UiTextKey;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
}[];

// Polling intervals for CD5's background sync (AUTOMERGE_MIGRATION_PLAN.md §6, AC-CRDT-07/08).
// Deliberately two different endpoints/intervals, not one (advisor review): the conflict-count
// badge needs to feel current (AC-CRDT-08, "accurate at all times a value is displayed") without
// paying for a real write cycle on every poll. The push/merge sync cycle itself runs on the server
// (`src/instrumentation.ts`, every 60 s, BL-203), so a conflict introduced by another device is
// detected even if the operator never opens the Merge tab (AC-CRDT-07).
const CONFLICT_SUMMARY_POLL_MS = 20_000;
// BL-140 R1: how often the sidebar re-reads the pending agent requests in Research (a local read).
const RESEARCH_PENDING_POLL_MS = 60_000;
// BL-143 phase 3 (AC-GP3-02): how often the sidebar re-reads the generation plan attempts waiting for the owner (a local read).
const PLANS_REVIEW_POLL_MS = 60_000;
const LANGUAGE_ALERTS_POLL_MS = 60_000;
// BL-270 (owner TG 4662/4665): every badge poll below runs only while the tab is visible (`startVisibleInterval`); a hidden tab asks
// the server nothing and reads once at once when shown again.

type Tab = (typeof NAV_ITEMS)[number]["value"];

// BL-287 stage 3 (ADR 0079 §3.3, AC-DC-22): with a draft channel open, the sections that work only with a YouTube channel are not
// shown (and opened by URL, they say «не привязан» instead of their content); the server refuses their YouTube routes anyway.
// Stage 4 (DRAFT_CHANNEL_PLAN.md §7.5; owner TG 5373): Content is shown for a draft with «План» only (its weekly plan and week template,
// no YouTube dates) -- the Content layout itself hides «Видео» and «Трансляции» for a draft.
const YOUTUBE_ONLY_TABS: ReadonlySet<Tab> = new Set<Tab>(["home", "analytics", "languages", "batches", "decisions"]);

/** BL-196: the tab's last live channel answer, shown in the header until this load's own answer arrives (display only). */
const HEADER_CHANNEL_KEY = "ytom.headerChannel";

export default function AppLayout({ children }: { children: ReactNode }) {
  const { data: session, status } = useSession();
  const router = useRouter();
  const t = useT();
  // The section is the first path segment (`/media/plans` → media).
  const pathname = usePathname();
  const tab: Tab | null = NAV_ITEMS.find((item) => pathname === item.href || pathname.startsWith(`${item.href}/`))?.value ?? null;
  // Review finding: each sidebar item leads back to the sub-tab last open in its section (this app load only).
  const [lastPathBySection, setLastPathBySection] = useState<Record<string, string>>({});
  useEffect(() => {
    const remembered = rememberablePath(pathname);
    if (!remembered) return;
    const { section, path } = remembered;
    queueMicrotask(() => setLastPathBySection((prev) => (prev[section] === path ? prev : { ...prev, [section]: path })));
  }, [pathname]);
  const [channel, setChannel] = useState<ChannelInfo | null>(null);
  // BL-115: the channel request failed (typically a stale Google sign-in) -- say so, don't spin on "Loading..." forever.
  const [channelUnavailable, setChannelUnavailable] = useState(false);
  const connectionHealth = useConnectionHealth(Boolean(session));
  const refetchConnectionHealth = connectionHealth.refetch;
  const [conflictCount, setConflictCount] = useState(0);
  // BL-140 R1: agents' requests waiting in Research → Inbox, shown on the sidebar like Merge's conflicts.
  const [researchPending, setResearchPending] = useState(0);
  const [plansWaiting, setPlansWaiting] = useState(0);
  // BL-153: how many of the waiting tracks the validator rejected (shown when hovering the Production badge).
  const [plansWaitingRejected, setPlansWaitingRejected] = useState(0);
  const [channelWork, setChannelWork] = useState<PlanChannelWork[]>([]);
  const [summaryActiveChannelId, setSummaryActiveChannelId] = useState<string | null>(null);
  // BL-178 part C (LOCALIZATION_BASELINE_PLAN §3.3 C2): every connected channel's translation alerts -- the active one's on the
  // «Языки» badge, the others' in the bell -- and which channel the server counted as active.
  const [languageAlerts, setLanguageAlerts] = useState<LanguageAlertChannel[]>([]);
  const [languageAlertsActiveId, setLanguageAlertsActiveId] = useState<string | null>(null);
  const [publishingAlerts, setPublishingAlerts] = useState<PublishingAlertChannel[]>([]);
  const [publishingAlertsActiveId, setPublishingAlertsActiveId] = useState<string | null>(null);
  // BL-184: storyboards waiting for the owner, per channel.
  const [storyboardAlerts, setStoryboardAlerts] = useState<StoryboardAlertChannel[]>([]);
  const [storyboardAlertsActiveId, setStoryboardAlertsActiveId] = useState<string | null>(null);
  const [packageAlerts, setPackageAlerts] = useState<PackageReviewAlertChannel[]>([]);
  const [packageAlertsActiveId, setPackageAlertsActiveId] = useState<string | null>(null);
  // Owner, msg 2004: a blurred loading window while the app loads its data on open and while the channel switches.
  const [startup, setStartup] = useState<StartupProgress>(INITIAL_STARTUP);
  const [startupDismissed, setStartupDismissed] = useState(false);
  // BL-196 (FAST_STARTUP_PLAN.md §2 A): the window only on a tab's first load per server run (null until read on the client); the
  // startup work itself runs on every load. The header shows the tab's last channel until the live answer arrives.
  const [showStartupWindow, setShowStartupWindow] = useState<boolean | null>(null);
  const [cachedHeaderChannel, setCachedHeaderChannel] = useState<Pick<ChannelInfo, "title" | "thumbnail" | "videoCount"> | null>(null);
  // Review (BL-196): the cached header channel is shown only until this load's channel request has any outcome.
  const [channelSettled, setChannelSettled] = useState(false);
  useEffect(() => {
    let shownFor: string | null = null;
    let cached: Pick<ChannelInfo, "title" | "thumbnail" | "videoCount"> | null = null;
    try {
      shownFor = sessionStorage.getItem(STARTUP_SHOWN_FOR_KEY);
      const raw = sessionStorage.getItem(HEADER_CHANNEL_KEY);
      cached = raw ? (JSON.parse(raw) as Pick<ChannelInfo, "title" | "thumbnail" | "videoCount">) : null;
    } catch {
      // Storage blocked: the window shows, as on a first load.
    }
    const bootId = document.querySelector(`meta[name="${SERVER_BOOT_META}"]`)?.getAttribute("content") ?? null;
    queueMicrotask(() => {
      setShowStartupWindow(startupWindowWanted(shownFor, bootId));
      setCachedHeaderChannel(cached);
    });
  }, []);
  const setStep = useCallback((key: StartupStepKey, status: StepStatus) => setStartup((prev) => ({ ...prev, [key]: status })), []);
  const [switchingTo, setSwitchingTo] = useState<string | null>(null);

  const fetchChannel = useCallback(async () => {
    try {
      // BL-287 stage 3 (AC-DC-22): the open draft first -- with one open, the real channel is not read at all (channel-info would
      // read it with this session's Google credentials and the server refuses it while a draft is open).
      const draftRes = await fetch("/api/draft-channels/open");
      const openDraft = draftRes.ok ? ((await draftRes.json()) as { openDraft: { draftId: string; title: string } | null }).openDraft : null;
      if (openDraft) {
        setChannelSettled(true);
        setChannelUnavailable(false);
        setChannel({ id: openDraft.draftId, title: openDraft.title, draft: true });
        try {
          sessionStorage.setItem(HEADER_CHANNEL_KEY, JSON.stringify({ title: openDraft.title }));
        } catch {
          // Only a convenience for the next reload's header.
        }
        setStartup((prev) => ({ ...prev, channel: { state: "done", detail: { text: openDraft.title } }, analytics: skipForDraft(prev.analytics), research: skipForDraft(prev.research), reach: skipForDraft(prev.reach) }));
        return;
      }
      const res = await fetch("/api/youtube/channel-info");
      setChannelSettled(true);
      if (!res.ok) {
        setChannelUnavailable(true);
        setStartup((prev) => (prev.channel.state === "running" ? startupWithoutChannel(prev) : prev));
        // Re-check the stored grants for real now (bypassing the short cache): the popup names which account to sign in with.
        void refetchConnectionHealth({ force: true });
        return;
      }
      const data = (await res.json()) as { channel: (ChannelInfo & { title?: string | null }) | null };
      setChannelUnavailable(false);
      setChannel(data.channel);
      try {
        if (data.channel) sessionStorage.setItem(HEADER_CHANNEL_KEY, JSON.stringify({ title: data.channel.title, thumbnail: data.channel.thumbnail, videoCount: data.channel.videoCount }));
        else sessionStorage.removeItem(HEADER_CHANNEL_KEY);
      } catch {
        // Only a convenience for the next reload's header.
      }
      // Review M6: no channel at all (none connected yet) -- the collections waiting for one will not run this load.
      setStartup((prev) =>
        prev.channel.state !== "running" ? prev : data.channel ? { ...prev, channel: { state: "done", detail: data.channel.title ? { text: data.channel.title } : null } } : startupWithoutChannel(prev, { key: "startup.detail.noChannelYet" }, "skipped")
      );
    } catch {
      setChannelSettled(true);
      // The loading window must not wait for it (review M6); the effect below still retries on the next session change.
      setStartup((prev) => (prev.channel.state === "running" ? startupWithoutChannel(prev, { key: "startup.detail.channelUnreadable" }) : prev));
      // Non-fatal -- can genuinely fail transiently right as the session cookie is swapping (e.g.
      // right after activating a different stored channel connection, docs/decisions/0010), since
      // that no longer reloads the page the way the old signIn("google")-only flow always did.
      // This effect re-runs the moment `session` settles on its new value, so it self-heals.
    }
  }, [refetchConnectionHealth]);

  useEffect(() => {
    if (session) {
      queueMicrotask(() => {
        void fetchChannel();
      });
    }
  }, [session, fetchChannel]);

  // BL-287 stage 3: a draft opened or closed (Settings → Каналы, the switcher, the header) -- read the active channel again.
  useEffect(() => {
    function onDraftView() {
      void fetchChannel();
    }
    window.addEventListener(DRAFT_VIEW_EVENT, onDraftView);
    return () => window.removeEventListener(DRAFT_VIEW_EVENT, onDraftView);
  }, [fetchChannel]);
  const draftOpen = channel?.draft === true;

  // Phase 8 (BL-059, docs/roadmap/plans/PHASE_8_PLAN.md §10 items 3-5): "при входе в дашборд"
  // (on entering the dashboard) -- a mount-once check, not a repeating interval like the Merge
  // tab's polls above (this is a once-a-day rule, not a continuous one). The server itself
  // decides whether anything actually runs (`runAutoCollectionIfStale`'s own staleness check) --
  // this effect only ever fires the request once per dashboard session, regardless of how many
  // times `channel` updates (e.g. after a re-sync), via the ref guard.
  const autoCollectTriggeredRef = useRef(false);
  useEffect(() => {
    if (!channel?.id || channel.draft || autoCollectTriggeredRef.current) return;
    autoCollectTriggeredRef.current = true;
    // BL-142 (owner, Telegram 2026-10-06): one call collects EVERY connected channel (each with its own token; the
    // active one with this session's), and per channel runs the weekly report right after its collection, so a Monday
    // load's weekly snapshot sees that load's own data (advisor review, 2026-09-23; src/lib/analytics/weekly-report.ts).
    // Waits for `channel`, so the session's active channel is already recorded.
    // Deferred a microtask (react-hooks/set-state-in-effect), like the other state changes this layout makes from an effect.
    queueMicrotask(() => setStep("analytics", { state: "running", detail: null }));
    fetch("/api/analytics/auto-collect-all", { method: "POST" })
      .then(
        async (res) => setStep("analytics", analyticsOutcome(res.ok, await res.json().catch(() => null))),
        // Non-fatal -- the staleness check means the next dashboard load simply tries again.
        () => setStep("analytics", { state: "failed", detail: null })
      )
      .finally(() => {
        // Phase 9 slice 9B (docs/roadmap/plans/PHASE_9_SLICE_9B_PLAN.md §7) -- chained after the Analytics collection
        // (never in parallel, same rationale). Channel-agnostic (market intelligence's own watchlist is global) -- the
        // server's own budget/staleness checks decide whether anything actually runs.
        setStep("research", { state: "running", detail: null });
        fetch("/api/market-intelligence/collect-if-stale", { method: "POST" }).then(
          async (res) => setStep("research", researchOutcome(res.ok, await res.json().catch(() => null))),
          // Non-fatal -- the staleness/budget check means the next dashboard load simply tries again.
          () => setStep("research", { state: "failed", detail: null })
        );
      });
  }, [channel, setStep]);


  const refreshConflictSummary = useCallback(async () => {
    try {
      const res = await fetch("/api/change-drafts/conflicts-summary");
      if (!res.ok) return;
      const data = (await res.json()) as { totalConflicts: number };
      setConflictCount(data.totalConflicts);
    } catch {
      // Non-fatal -- the badge just stays at its last known value until the next poll succeeds.
    }
  }, []);

  // Depend on the stable user id, not the `session` object itself (advisor review): NextAuth
  // refetches the session on window focus by default, handing back a new object identity each
  // time even when nothing meaningful changed -- depending on `session` directly would tear down
  // and recreate both intervals (firing an immediate extra sync cycle) every time the operator
  // merely switches back to this browser tab, silently defeating the 60s pacing chosen below.
  const userId = session?.user?.id;
  const activeChannelId = channel?.id ?? null;

  // BL-114 (docs/decisions/0014-youtube-reporting-api-gateway-child.md) -- the Reporting API's Reach report
  // (impressions/CTR). Its own independent fire-and-forget call, deliberately NOT chained to the Analytics
  // auto-collection (AGENTS.md §M: one module failing or being switched off must not affect another). BL-141 (owner,
  // Telegram 2026-10-06): once per dashboard load it checks EVERY connected channel, each with its own token, not only
  // the active one. The server decides whether anything runs: `onlyIfDue` makes it a no-op for a channel checked
  // within the last 6 hours. It waits for `channel` (GET /api/youtube/channel-info records the session's active
  // channel), so on a fresh sign-in or right after switching, the active channel is already the one being synced.
  const reachSyncTriggeredRef = useRef(false);
  useEffect(() => {
    if (!channel?.id || channel.draft || reachSyncTriggeredRef.current) return;
    reachSyncTriggeredRef.current = true;
    queueMicrotask(() => setStep("reach", { state: "running", detail: null }));
    fetch("/api/reach/sync-all", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ onlyIfDue: true }),
    }).then(
      async (res) => setStep("reach", reachOutcome(res.ok, await res.json().catch(() => null))),
      // Non-fatal -- the next dashboard load simply tries again.
      () => setStep("reach", reachOutcome(false))
    );
  }, [channel, setStep]);

  // BL-181 (FO-REQ-0020 §2.3): the evening re-collect. While the dashboard is open and visible it asks every 5 minutes; the server
  // answers at once (local settings only) before the evening boundary and once every channel's evening is settled, and otherwise
  // re-collects each channel whose newest day the Analytics API has not returned yet -- once per evening. Not part of the startup
  // steps: nothing waits on it. No server timer: a closed dashboard does not re-collect (the next day's run does).
  useEffect(() => {
    if (!channel?.id || draftOpen) return;
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      fetch("/api/analytics/evening-collect", { method: "POST" }).catch(() => undefined);
    }, 5 * 60_000);
    return () => clearInterval(timer);
  }, [channel?.id, draftOpen]);

  // BL-157 (AC-BL-05): a bell entry switches to its channel, waits until the switch has landed, then opens its place.
  const [openAfterSwitch, setOpenAfterSwitch] = useState<{ channelId: string; href: string } | null>(null);
  const openChannelWork = useCallback(async (channelId: string, href: string) => {
    if (channelId === channel?.id) {
      router.push(href);
      return;
    }
    setOpenAfterSwitch({ channelId, href });
    const { ok } = await activateStoredChannel(channelId);
    if (!ok) setOpenAfterSwitch(null);
  }, [channel?.id, router]);
  // Nor does it outlive the switch window: a channel that never arrives drops it after 30 s (as the switch overlay ends).
  useEffect(() => {
    if (!openAfterSwitch) return;
    const timer = setTimeout(() => setOpenAfterSwitch(null), 30_000);
    return () => clearTimeout(timer);
  }, [openAfterSwitch]);
  useEffect(() => {
    if (!openAfterSwitch || channel?.id !== openAfterSwitch.channelId) return;
    const { href } = openAfterSwitch;
    queueMicrotask(() => {
      setOpenAfterSwitch(null);
      router.push(href);
    });
  }, [channel?.id, openAfterSwitch, router]);

  // A channel switch (topbar or Settings → Channels): the loading window until the new channel has been read.
  useEffect(() => {
    function onSwitch(event: Event) {
      const detail = (event as CustomEvent<ChannelSwitchEventDetail>).detail;
      setSwitchingTo(detail.phase === "start" ? detail.channelId : detail.phase === "failed" ? null : (current) => current);
      // BL-157 (review round 2): a bell entry's pending "open the place" belongs to its own switch -- a failed switch, or a
      // switch to another channel, drops it, so it never fires later on an unrelated switch back.
      if (detail.phase === "failed" || detail.phase === "start") setOpenAfterSwitch((pending) => (pending && (detail.phase === "failed" || pending.channelId !== detail.channelId) ? null : pending));
    }
    window.addEventListener(CHANNEL_SWITCH_EVENT, onSwitch);
    return () => window.removeEventListener(CHANNEL_SWITCH_EVENT, onSwitch);
  }, []);
  useEffect(() => {
    if (!switchingTo) return;
    // Safety net: never keep the screen blurred if the new channel never arrives.
    const timer = setTimeout(() => setSwitchingTo(null), 30_000);
    return () => clearTimeout(timer);
  }, [switchingTo]);
  // Review M7: a channel that cannot be read ends the switch window at once (the re-sign-in prompt must not be hidden behind it).
  const switching = switchingTo !== null && channel?.id !== switchingTo && !channelUnavailable;
  // Review M7: while the re-sign-in prompt blocks, none of the loading/conflict windows covers it.
  const reloginBlocking = planReloginPrompt(connectionHealth.health ?? [], false).mode === "blocking";

  // Owner, msgs 2011/2013: once the startup work is done, every difference between the two computers is decided before the
  // app opens (the browser waits; the server, syncing and the operator do not). Re-read every few seconds while it is shown.
  const startupDone = !startupInProgress(startup) || startupDismissed;
  // BL-196: this tab has now shown (or did not need) the window for this server run.
  useEffect(() => {
    if (!startupDone) return;
    try {
      const bootId = document.querySelector(`meta[name="${SERVER_BOOT_META}"]`)?.getAttribute("content");
      if (bootId) sessionStorage.setItem(STARTUP_SHOWN_FOR_KEY, bootId);
    } catch {
      // Storage blocked: the next reload shows the window again.
    }
  }, [startupDone]);
  const conflicts = useConflictCenter(Boolean(userId) && startupDone);
  const [conflictsDeferred, setConflictsDeferred] = useState(false);
  const conflictsBlocking = conflicts.loaded && conflicts.total > 0 && !conflictsDeferred;
  const refreshConflictCenter = conflicts.refresh;
  useEffect(() => {
    if (!conflictsBlocking) return;
    return startVisibleInterval(() => void refreshConflictCenter(), 5_000);
  }, [conflictsBlocking, refreshConflictCenter]);

  // Cheap, read-only conflict-count poll -- runs regardless of which tab is active, so the
  // sidebar badge (AC-CRDT-08) stays current even while the operator is on an unrelated tab.
  useEffect(() => {
    if (!userId) return;
    queueMicrotask(() => void refreshConflictSummary());
    return startVisibleInterval(() => void refreshConflictSummary(), CONFLICT_SUMMARY_POLL_MS);
  }, [userId, refreshConflictSummary]);

  // BL-203: the browser no longer runs the draft sync cycle itself. The server's own scheduler (`src/instrumentation.ts`) runs it
  // every 60 s whether or not a tab is open (AC-CRDT-07); every tab adding its own cycle on mount and every minute kept the server
  // busy for seconds at a time. "Sync now" on the Merge tab still calls the route.

  // BL-140 R1 (AC-R1-2): the sidebar shows the pending agent requests whichever tab is open. A local read, no YouTube call.
  useEffect(() => {
    if (!userId) return;
    async function refreshResearchPending() {
      try {
        const res = await fetch("/api/market-intelligence/summary");
        if (!res.ok) return;
        const data = (await res.json()) as { pending?: { total?: number } };
        setResearchPending(data.pending?.total ?? 0);
      } catch {
        // Non-fatal -- the next poll tries again.
      }
    }
    void refreshResearchPending();
    return startVisibleInterval(() => void refreshResearchPending(), RESEARCH_PENDING_POLL_MS);
  }, [userId]);

  // BL-143 phase 3 (AC-GP3-02): Production shows how many generated tracks wait for the owner's verdict.
  useEffect(() => {
    if (!userId) return;
    // An answer that arrives after the channel changed belongs to the old channel: dropped (review round 1).
    let cancelled = false;
    async function refreshPlansWaiting() {
      try {
        const res = await fetch("/api/generation-plans/summary");
        if (!res.ok || cancelled) return;
        // BL-157 (SERVERS_MEDIA_PLAN.md AC-BL-01/02): the counts are the active channel's (the Media badge); `channels`
        // is every connected channel's open work, for the channel switcher and the bell; `activeChannelId` says which
        // channel the server counted as active, so the bell leaves out exactly that one.
        const data = (await res.json()) as { waitingReview?: number; waitingRejected?: number; channels?: PlanChannelWork[]; activeChannelId?: string | null };
        if (cancelled) return;
        setPlansWaiting(data.waitingReview ?? 0);
        setPlansWaitingRejected(data.waitingRejected ?? 0);
        setChannelWork(data.channels ?? []);
        setSummaryActiveChannelId(data.activeChannelId ?? null);
      } catch {
        // Non-fatal -- the next poll tries again.
      }
    }
    void refreshPlansWaiting();
    const stopPolling = startVisibleInterval(() => void refreshPlansWaiting(), PLANS_REVIEW_POLL_MS);
    return () => {
      cancelled = true;
      stopPolling();
      // The old channel's counts are not shown as the new one's while its answer is on the way (review round 3).
      setChannelWork([]);
      setSummaryActiveChannelId(null);
      setPlansWaiting(0);
      setPlansWaitingRejected(0);
    };
    // BL-157: read again when the active channel changes -- the badge is that channel's.
  }, [userId, activeChannelId]);

  // BL-178 part C: translation alerts. Read again when the active channel changes -- the badge is that channel's.
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    async function refreshLanguageAlerts() {
      try {
        const res = await fetch("/api/localization-alerts");
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { activeChannelId?: string | null; channels?: LanguageAlertChannel[] };
        if (cancelled) return;
        setLanguageAlerts(data.channels ?? []);
        setLanguageAlertsActiveId(data.activeChannelId ?? null);
      } catch {
        // Non-fatal -- the next poll tries again.
      }
    }
    void refreshLanguageAlerts();
    const stopPolling = startVisibleInterval(() => void refreshLanguageAlerts(), LANGUAGE_ALERTS_POLL_MS);
    return () => {
      cancelled = true;
      stopPolling();
      setLanguageAlerts([]);
      setLanguageAlertsActiveId(null);
    };
  }, [userId, activeChannelId]);

  // BL-182 stage 1 (FO-REQ-0023 §4 D): the "nothing scheduled within 7 days" reminder -- the same family and cadence as the
  // translation alerts above (a local read every minute). Once per load, the other channels' videos are refreshed when their copy
  // is older than 6 h (`refresh-stale`); the poll itself never calls YouTube.
  const publishingRefreshTriggeredRef = useRef(false);
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    async function refreshPublishingAlerts() {
      try {
        const res = await fetch("/api/publishing-alerts");
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { activeChannelId?: string | null; channels?: PublishingAlertChannel[] };
        if (cancelled) return;
        setPublishingAlerts(data.channels ?? []);
        setPublishingAlertsActiveId(data.activeChannelId ?? null);
      } catch {
        // Non-fatal -- the next poll tries again.
      }
    }
    if (!publishingRefreshTriggeredRef.current) {
      publishingRefreshTriggeredRef.current = true;
      fetch("/api/publishing/refresh-stale", { method: "POST" })
        .then(() => (cancelled ? undefined : refreshPublishingAlerts()))
        .catch(() => undefined);
    }
    void refreshPublishingAlerts();
    const stopPolling = startVisibleInterval(() => void refreshPublishingAlerts(), LANGUAGE_ALERTS_POLL_MS);
    return () => {
      cancelled = true;
      stopPolling();
      setPublishingAlerts([]);
      setPublishingAlertsActiveId(null);
    };
  }, [userId, activeChannelId]);

  // BL-184 stage 1 (FO-REQ-0024 §4 D): storyboards waiting for the owner -- added to the Media badge for the active channel, bell
  // entries for the others. A local read of the synced document, at the plans' cadence.
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    async function refreshStoryboardAlerts() {
      try {
        const res = await fetch("/api/storyboard-alerts");
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { activeChannelId?: string | null; channels?: StoryboardAlertChannel[] };
        if (cancelled) return;
        setStoryboardAlerts(data.channels ?? []);
        setStoryboardAlertsActiveId(data.activeChannelId ?? null);
      } catch {
        // Non-fatal -- the next poll tries again.
      }
    }
    void refreshStoryboardAlerts();
    const stopPolling = startVisibleInterval(() => void refreshStoryboardAlerts(), PLANS_REVIEW_POLL_MS);
    return () => {
      cancelled = true;
      stopPolling();
      setStoryboardAlerts([]);
      setStoryboardAlertsActiveId(null);
    };
  }, [userId, activeChannelId]);
  const storyboardsWaiting = activeStoryboardsWaiting(storyboardAlerts, storyboardAlertsActiveId);

  // BL-257 fix (owner report 2026-11-24): final videos waiting for the owner's review -- added to the Media badge for the active
  // channel, bell entries for the others, exactly as the storyboards above. A decision clears them at the next read.
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    async function refreshPackageAlerts() {
      try {
        const res = await fetch("/api/package-review-alerts");
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { activeChannelId?: string | null; channels?: PackageReviewAlertChannel[] };
        if (cancelled) return;
        setPackageAlerts(data.channels ?? []);
        setPackageAlertsActiveId(data.activeChannelId ?? null);
      } catch {
        // Non-fatal -- the next poll tries again.
      }
    }
    void refreshPackageAlerts();
    const stopPolling = startVisibleInterval(() => void refreshPackageAlerts(), PLANS_REVIEW_POLL_MS);
    return () => {
      cancelled = true;
      stopPolling();
      setPackageAlerts([]);
      setPackageAlertsActiveId(null);
    };
  }, [userId, activeChannelId]);
  const packagesWaiting = activePackagesWaiting(packageAlerts, packageAlertsActiveId);

  // With agent requests waiting, Research leads to plain `/research`, where its first-open rule opens Inbox (AC-R1-2),
  // as every visit did before BL-149 (re-review).
  const navItemsWithBadges = NAV_ITEMS.filter((item) => !draftOpen || !YOUTUBE_ONLY_TABS.has(item.value)).map(({ labelKey, ...item }) => ({ ...item, label: t(labelKey), href: item.value === "research" && researchPending > 0 ? item.href : sectionHref(item.href, lastPathBySection) })).map((item) =>
    item.value === "merge" ? { ...item, badge: conflictCount } : item.value === "research" ? { ...item, badge: researchPending } : item.value === "media" ? { ...item, badge: plansWaiting + storyboardsWaiting + packagesWaiting, badgeTitle: mediaBadgeTitle(t, plansWaiting, plansWaitingRejected, storyboardsWaiting, packagesWaiting) } : item.value === "languages" ? { ...item, ...languagesBadge(t, languageAlerts.find((a) => a.channelId === languageAlertsActiveId)) } : item.value === "content" ? { ...item, ...contentBadge(t, publishingAlerts.find((a) => a.channelId === publishingAlertsActiveId)) } : item
  );

  if (status === "loading") {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <p className="text-zinc-500">{t("common.loading")}</p>
      </div>
    );
  }

  if (!session) {
    redirect("/");
  }

  return (
    <AppShell
      navItems={navItemsWithBadges}
      activeTab={tab}
      phonePrimary={draftOpen ? ["media", "servers", "research"] : ["home", "content", "media", "analytics"]}
      onReviewDeviceSyncDivergence={() => router.push("/merge")}
      channel={channel ?? (channelSettled ? null : cachedHeaderChannel)}
      onCloseDraft={draftOpen ? async () => (await closeDraftChannel()).ok : undefined}
      activeChannelId={summaryActiveChannelId}
      channelWork={channelWork}
      languageEntries={otherChannelLanguageEntries(t, languageAlerts, languageAlertsActiveId)}
      publishingEntries={otherChannelPublishingEntries(t, publishingAlerts, publishingAlertsActiveId)}
      storyboardEntries={otherChannelStoryboardEntries(t, storyboardAlerts, storyboardAlertsActiveId)}
      packageEntries={otherChannelPackageEntries(t, packageAlerts, packageAlertsActiveId)}
      onOpenChannelWork={(channelId, href) => void openChannelWork(channelId, href)}
      channelUnavailable={channelUnavailable}
      onSignOut={() => {
        // BL-251: no NextAuth redirect -- NEXTAUTH_URL is this Mac's localhost, which a phone cannot open.
        void signOut({ redirect: false }).then(() => {
          window.location.href = "/";
        });
      }}
    >
      <ConnectionHealthDialog health={connectionHealth.health} />
      {showStartupWindow === true && startupInProgress(startup) && !startupDismissed && !reloginBlocking && (
        <LoadingOverlay
          title={t("startup.title")}
          steps={STARTUP_STEPS.map((step) => ({ key: step.key, label: t(step.labelKey), status: startup[step.key] }))}
          onDismiss={() => setStartupDismissed(true)}
        />
      )}
      {conflictsBlocking && !reloginBlocking && (
        <div className="fixed inset-0 z-[100] flex items-start justify-center overflow-y-auto bg-zinc-950/40 py-10 backdrop-blur-sm" role="dialog" aria-modal="true" aria-label={t("shell.conflicts.ariaLabel")}>
          <div className="w-[56rem] max-w-[94vw] rounded-xl border border-zinc-700 bg-zinc-900 p-5 shadow-2xl">
            <ConflictCenter state={conflicts} blocking onDecideLater={() => setConflictsDeferred(true)} />
          </div>
        </div>
      )}
      {switching && !conflictsBlocking && !reloginBlocking && (!startupInProgress(startup) || startupDismissed || showStartupWindow !== true) && (
        <LoadingOverlay
          title={t("shell.switching.title")}
          steps={[{ key: "switch", label: t("shell.switching.step"), status: { state: "running", detail: null } }]}
          onDismiss={() => setSwitchingTo(null)}
        />
      )}
      {/* Visible on every page, only while a migration/import holds (or left behind) the device lock. */}
      <OperationLockControl quiet />
      <AppChannelProvider value={{ channel, channelUnavailable, setResearchPending }}>
        {draftOpen && tab !== null && YOUTUBE_ONLY_TABS.has(tab) ? <DraftNotBound title={channel?.title ?? ""} /> : children}
      </AppChannelProvider>
    </AppShell>
  );
}

/** BL-287 stage 3 (AC-DC-22): a YouTube-only section opened by URL while a draft channel is open. */
function DraftNotBound({ title }: { title: string }) {
  const t = useT();
  return (
    <div className="mx-auto mt-10 max-w-xl rounded-xl border border-amber-500/40 bg-amber-500/5 p-6" role="status">
      <h2 className="text-base font-semibold text-amber-200">{t("shell.draft.notBoundTitle")}</h2>
      <p className="mt-2 text-sm text-zinc-300">{t("shell.draft.notBoundBody", { title })}</p>
      <Link href="/media" className="mt-4 inline-block rounded-md border border-border px-3 py-1.5 text-sm text-zinc-200 hover:border-accent">
        {t("shell.draft.toMedia")}
      </Link>
    </div>
  );
}

function skipForDraft(status: StepStatus): StepStatus {
  return status.state === "waiting" || status.state === "running" ? { state: "skipped", detail: { key: "startup.detail.draftChannel" } } : status;
}
