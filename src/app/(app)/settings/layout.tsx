"use client";

import { useRouter, useSelectedLayoutSegment } from "next/navigation";
import type { ReactNode } from "react";
import { AiConnectionsManager } from "@/components/ai-connections-manager";
import { AnalyticsCollectionSettings } from "@/components/analytics-collection-settings";
import { MarketIntelligenceCollectionSettings } from "@/components/market-intelligence-collection-settings";
import { MarketIntelligenceCollectionDepthSettings } from "@/components/market-intelligence-collection-depth-settings";
import { MarketIntelligenceInactivitySettings } from "@/components/market-intelligence-inactivity-settings";
import { QuotaReserveSettings } from "@/components/quota-reserve-settings";
import { RetentionSettings } from "@/components/retention-settings";
import { LiveWritesSettings } from "@/components/live-writes-settings";
import { McpConnectionSettings } from "@/components/mcp-connection-settings";
import { OperationsWorkspaceSettings } from "@/components/operations-workspace-settings";
import { LogicalPathsSettings } from "@/components/logical-paths-settings";
import { FactoryAgentTokenSettings } from "@/components/factory-agent-token-settings";
import { ProducerAgentTokenSettings } from "@/components/producer-agent-token-settings";
import { GamedesignAgentTokenSettings } from "@/components/gamedesign-agent-token-settings";
import { ReviewNotifySettings } from "@/components/review-notify-settings";
import { OperatorCliSettings } from "@/components/operator-cli-settings";
import { ReadGatewaySettings } from "@/components/read-gateway-settings";
import { CloudConnectionSettings } from "@/components/cloud-connection-settings";
import { ChannelConnectionsSettings } from "@/components/channel-connections-settings";
import { DraftChannelsSettings } from "@/components/draft-channels-settings";
import { SyncFolderSettings } from "@/components/sync-folder-settings";
import { RunpodConnectionSettings } from "@/components/media-generation-settings";
import { GeminiMediaSettings } from "@/components/gemini-media-settings";
import { ElevenlabsSettings } from "@/components/elevenlabs-settings";
import { SocialAccountsSettings } from "@/components/social-accounts-settings";
import { CloudCredentialsTransfer } from "@/components/cloud-credentials-transfer";
import { HfTokenSettings } from "@/components/hf-token-settings";
import { GithubTokenSettings } from "@/components/github-token-settings";
import { VidiqSettings } from "@/components/vidiq-settings";
import { LiveStreamsSettings } from "@/components/live-streams-settings";
import { DeviceAutoSyncSettings } from "@/components/device-auto-sync-settings";
import { AppVersionInfo } from "@/components/app-version-info";
import { RestartWhenIdleSettings } from "@/components/restart-when-idle-settings";
import { SystemTopicSettings } from "@/components/system-topic-settings";
import { InfoTooltip } from "@/components/info-tooltip";
import { FeatureErrorBoundary } from "@/components/feature-error-boundary";
import { UiLanguageSettings } from "@/components/ui-language-settings";
import { RemoteAccessSettings } from "@/components/remote-access-settings";
import { useAppChannel } from "@/components/app-channel";
import Link from "next/link";
import { PUBLISHING_SETTINGS_ANCHOR } from "@/components/plan-extras";
import { useT } from "@/components/ui-text-provider";
import type { UiTextKey } from "@/lib/ui-text";

import { SETTINGS_SUB_TABS, type SettingsSubTab } from "@/components/section-tabs";

// BL-149 (docs/roadmap/plans/APP_ROUTES_PLAN.md): Settings at `/settings/<sub-tab>`. The cards live in this layout, which
// persists while only the sub-tab changes, so every visited sub-tab stays mounted and is only hidden (no reload on a switch).
// Settings now loads on its first open, not with the app (owner, msg 2004: option b).
export default function SettingsLayout({ children }: { children: ReactNode }) {
  const router = useRouter();
  const t = useT();
  // A crashed card names itself in the error fallback ("Settings — Retention").
  const section = (card: UiTextKey) => `${t("nav.settings")} — ${t(card)}`;
  const segment = useSelectedLayoutSegment();
  const { channel } = useAppChannel();
  const settingsSubTab: SettingsSubTab | undefined = SETTINGS_SUB_TABS.find((t) => t.value === segment)?.value;
  const setSettingsSubTab = (next: SettingsSubTab) => router.push(`/settings/${next}`);
  if (!settingsSubTab) return <>{children}</>;
  return (
    <>
    <div className="max-w-3xl">
      <div className="ytom-tabrow mb-6 inline-flex gap-1 rounded-lg bg-zinc-950 p-1">
        {SETTINGS_SUB_TABS.map((tab) => (
          <button
            key={tab.value}
            onClick={() => setSettingsSubTab(tab.value)}
            className={`rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
              settingsSubTab === tab.value ? "bg-zinc-700 text-white" : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            {t(tab.labelKey)}
          </button>
        ))}
      </div>

      {/* Every sub-tab's content stays mounted (hidden via CSS, not unmounted) once first
          shown -- found live (owner: "почему при переключении подкатегорий наполнение
          вкладки видно не сразу?"): each card below does its own fetch-on-mount, so
          conditionally unmounting on every switch forced a fresh loading flicker (or a blank
          `if (!draft) return null` render) every single time, even for a sub-tab already
          visited this session. Hidden-not-unmounted keeps each card's already-fetched state,
          so only the FIRST visit to a sub-tab shows a loading moment. */}
      {/* General: settings that are not about an API connection (owner instruction, 2026-10-04: the API
          sub-tab was collecting too much unrelated content). */}
      <div className={settingsSubTab === "general" ? "space-y-6" : "hidden"}>
        <FeatureErrorBoundary label={section("settingsCard.uiLanguage")}>
          <UiLanguageSettings />
        </FeatureErrorBoundary>
        <FeatureErrorBoundary label={section("settingsCard.retention")}>
          <RetentionSettings />
        </FeatureErrorBoundary>
        <FeatureErrorBoundary label={section("settingsCard.analyticsCollection")}>
          <AnalyticsCollectionSettings />
        </FeatureErrorBoundary>
        <FeatureErrorBoundary label={section("settingsCard.remoteAccess")}>
          <RemoteAccessSettings />
        </FeatureErrorBoundary>
      </div>

      <div className={settingsSubTab === "api" ? "space-y-6" : "hidden"}>
        <FeatureErrorBoundary label={section("settingsCard.liveWrites")}>
          <LiveWritesSettings />
        </FeatureErrorBoundary>
        <FeatureErrorBoundary label={section("settingsCard.dataReads")}>
          <ReadGatewaySettings />
        </FeatureErrorBoundary>
        <FeatureErrorBoundary label={section("settingsCard.googleCloud")}>
          <CloudConnectionSettings />
        </FeatureErrorBoundary>
        <FeatureErrorBoundary label={section("settingsCard.quotaReserve")}>
          <QuotaReserveSettings />
        </FeatureErrorBoundary>
        <FeatureErrorBoundary label={section("settingsCard.marketCollection")}>
          <MarketIntelligenceCollectionSettings />
        </FeatureErrorBoundary>
        <FeatureErrorBoundary label={section("settingsCard.competitorDepth")}>
          <MarketIntelligenceCollectionDepthSettings />
        </FeatureErrorBoundary>
        <FeatureErrorBoundary label={section("settingsCard.competitorInactivity")}>
          <MarketIntelligenceInactivitySettings />
        </FeatureErrorBoundary>
      </div>

      <div className={settingsSubTab === "channels" ? "space-y-6" : "hidden"}>
        <FeatureErrorBoundary label={section("settingsCard.channels")}>
          <ChannelConnectionsSettings />
        </FeatureErrorBoundary>
        {/* BL-287 (ADR 0079): the owner's draft channels (channel ideas before a YouTube channel exists); fails on its own. */}
        <FeatureErrorBoundary label={section("settingsCards.draftChannels.title")}>
          <DraftChannelsSettings />
        </FeatureErrorBoundary>
        {/* BL-252 (ADR 0068): each channel's social accounts for cross-posting; fails on its own. */}
        <FeatureErrorBoundary label={section("social.title")}>
          <SocialAccountsSettings />
        </FeatureErrorBoundary>
        {/* BL-279 (owner TG 4964): the active channel's publishing settings and local copy cleanup moved to Home (they belong to one
            channel; Settings keeps YT Manager's own). A short pointer stays here, so a bookmark or habit lands on the way there. */}
        {channel && (
          <div key={channel.id} id={PUBLISHING_SETTINGS_ANCHOR} className="scroll-mt-20 rounded-xl border border-zinc-800 bg-zinc-900 p-4 text-sm">
            <h3 className="text-sm font-semibold text-zinc-100">{t("channelSettings.movedTitle")}</h3>
            <p className="mt-1 text-xs text-zinc-400">{t("channelSettings.movedText", { channel: channel.title })}</p>
            <Link href={`/home#${PUBLISHING_SETTINGS_ANCHOR}`} className="mt-2 inline-block text-xs text-sky-400 hover:underline">
              {t("channelSettings.movedLink")}
            </Link>
          </div>
        )}
      </div>

      <div className={settingsSubTab === "ai-agent" ? "space-y-6" : "hidden"}>
        <FeatureErrorBoundary label={section("settingsCard.mcp")}>
          <McpConnectionSettings />
        </FeatureErrorBoundary>
        <FeatureErrorBoundary label={section("settingsCard.operatorCli")}>
          <OperatorCliSettings />
        </FeatureErrorBoundary>
        <FeatureErrorBoundary label={section("settingsCard.operationsWorkspace")}>
          <OperationsWorkspaceSettings />
        </FeatureErrorBoundary>
        <FeatureErrorBoundary label={section("settingsCard.logicalPaths")}>
          <LogicalPathsSettings />
        </FeatureErrorBoundary>
        <FeatureErrorBoundary label={section("settingsCard.factoryToken")}>
          <FactoryAgentTokenSettings />
        </FeatureErrorBoundary>
        <FeatureErrorBoundary label={section("settingsCard.producerToken")}>
          <ProducerAgentTokenSettings />
        </FeatureErrorBoundary>
        {/* BL-300 (ADR 0083): the GameDesign agent's token -- ElevenLabs sound effects only. */}
        <FeatureErrorBoundary label={section("settingsCard.gamedesignToken")}>
          <GamedesignAgentTokenSettings />
        </FeatureErrorBoundary>
        {/* BL-248 (ADR 0066): the owner's review decisions wake the Producer (files in its Inbox), this computer only. */}
        <FeatureErrorBoundary label={section("settingsCard.reviewNotify")}>
          <ReviewNotifySettings />
        </FeatureErrorBoundary>
        {/* BL-228 (ADR 0053): the owner's commands in the HUB "System" topic, carried out by this app. */}
        <FeatureErrorBoundary label={section("settingsCards.systemTopic.title")}>
          <SystemTopicSettings />
        </FeatureErrorBoundary>
        <FeatureErrorBoundary label={section("settingsCard.aiProviders")}>
          <div className="rounded-xl border border-zinc-800 bg-zinc-900 p-4">
            <h3 className="mb-4 flex items-center gap-1.5 text-base font-semibold text-zinc-100">
              {t("aiProviders.title")}
              <InfoTooltip>{t("aiProviders.info")}</InfoTooltip>
            </h3>
            <AiConnectionsManager />
          </div>
        </FeatureErrorBoundary>
      </div>

      <div className={settingsSubTab === "sync" ? "space-y-6" : "hidden"}>
        <FeatureErrorBoundary label={section("settingsCard.sync")}>
          <SyncFolderSettings />
        </FeatureErrorBoundary>
        <FeatureErrorBoundary label={section("settingsCard.autoDeviceSync")}>
          <DeviceAutoSyncSettings />
        </FeatureErrorBoundary>
      </div>

      {/* BL-193 (owner msgs 2864/2867): the paid cloud APIs on one sub-tab -- RunPod's keys, Gemini's key and the operator's
          switch and limits, and one file carrying every cloud key to another computer. Each card fails on its own (AGENTS.md §M). */}
      <div className={settingsSubTab === "cloud-apis" ? "space-y-6" : "hidden"}>
        <FeatureErrorBoundary label={section("settingsCard.runpod")}>
          <RunpodConnectionSettings />
        </FeatureErrorBoundary>
        <FeatureErrorBoundary label={section("settingsCard.gemini")}>
          <GeminiMediaSettings />
        </FeatureErrorBoundary>
        {/* BL-236 (ADR 0057): ElevenLabs speech -- its key, switch (off by default) and character limits; fails on its own. */}
        <FeatureErrorBoundary label={section("speech.el.title")}>
          <ElevenlabsSettings />
        </FeatureErrorBoundary>
        {/* BL-278 (ADR 0077): vidIQ research -- its key (Mac only), switch, balance, credits budget and ledger; fails on its own. */}
        <FeatureErrorBoundary label={section("vidiq.title")}>
          <VidiqSettings />
        </FeatureErrorBoundary>
        <FeatureErrorBoundary label={section("hfToken.title")}>
          <HfTokenSettings />
        </FeatureErrorBoundary>
        {/* BL-230: the GitHub read token for private pod-runtime repositories, next to the Hugging Face token. */}
        <FeatureErrorBoundary label={section("githubToken.title")}>
          <GithubTokenSettings />
        </FeatureErrorBoundary>
        <FeatureErrorBoundary label={section("cloudKeys.title")}>
          <CloudCredentialsTransfer />
        </FeatureErrorBoundary>
      </div>

      <div className={settingsSubTab === "live-streams" ? "space-y-6" : "hidden"}>
        <FeatureErrorBoundary label={`${t("nav.settings")} — ${t("tabs.settings.liveStreams")}`}>
          <LiveStreamsSettings />
        </FeatureErrorBoundary>
      </div>

      <div className={settingsSubTab === "about" ? "space-y-6" : "hidden"}>
        <FeatureErrorBoundary label={section("settingsCard.about")}>
          <AppVersionInfo />
        </FeatureErrorBoundary>
        <FeatureErrorBoundary label={section("settingsCards.restartIdle.title")}>
          <RestartWhenIdleSettings />
        </FeatureErrorBoundary>
      </div>
    </div>
      {children}
    </>
  );
}
