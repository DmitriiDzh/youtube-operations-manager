import { bucketFormatRows, type ChannelFormatOverview } from "@/lib/analytics/content-format-overview";
import assert from "node:assert/strict";
import test from "node:test";
import { DomainError } from "./contracts";
import { createAgentOperationsServices } from "./services";
import type { EvidenceReference } from "@/lib/ai-localization/contracts";

type FakeChannel = { channelId: string; title: string; lastSyncedAt: Date | null; publishedAt?: string | null };
type FakeVideo = {
  videoId: string;
  channelId: string;
  title: string;
  description: string;
  publishedAt: string;
  privacyStatus: string;
  defaultLanguage: string | null;
  defaultAudioLanguage: string | null;
  existingLocalizations: Record<string, { title: string; description: string }>;
  lastSyncedAt: Date;
  tags?: string[] | null;
};
type FakeProfile = {
  version: number;
  targetAudience: string | null;
  toneNotes: string | null;
  terminologyNotes: string | null;
  titleConstraints: string | null;
  descriptionConstraints: string | null;
  updatedAt: string;
};

type FakeChannelOverview = {
  channelId: string;
  startDate: string;
  endDate: string;
  previousStartDate: string;
  previousEndDate: string;
  daily: Array<{ date: string; views: number; estimatedMinutesWatched: number; subscribersGained: number; subscribersLost: number }>;
  currentTotals: { views: number; estimatedMinutesWatched: number; subscribersGained: number; subscribersLost: number };
  previousTotals: { views: number; estimatedMinutesWatched: number; subscribersGained: number; subscribersLost: number };
};
type FakeListMetricsResult = {
  channelId: string;
  rows: Array<{ videoId: string; metricDate: string; metricName: string; metricValue: number }>;
};
type FakeCreativeAsset = {
  assetId: string;
  channelId: string;
  assetType: "thumbnail" | "script" | "other";
  referenceKind: "url" | "local_path" | "external_artifact_id";
  referenceValue: string;
  title: string | null;
  description: string | null;
  linkedVideoId: string | null;
  provenance: Record<string, unknown> | null;
  createdAt: string;
};
type FakeGenerationProvenance = {
  profileVersion: number | null;
  effectiveContext: Record<string, unknown> | null;
  changeSetId: string;
  channelId: string;
  createdAt: string;
  evidence: EvidenceReference[] | null;
  rationale: string | null;
  createdVia: "mcp" | "cli" | "web_ui" | null;
  agentApiVersion: string | null;
};
type FakeContentProposal = {
  proposalId: string;
  channelId: string;
  objective: string | null;
  topicConcept: string | null;
  rationale: string | null;
  evidence: EvidenceReference[] | null;
  brief: Record<string, unknown> | null;
  referenceVideoIds: string[] | null;
  referenceAssetIds: string[] | null;
  createdAt: string;
  createdVia: "mcp" | "cli" | "web_ui";
  agentApiVersion: string | null;
};

type FakeProposalArtifactLink = {
  linkId: string;
  proposalId: string;
  channelId: string;
  asset: FakeCreativeAsset;
  createdAt: string;
  createdVia: "mcp" | "cli" | "web_ui";
  agentApiVersion: string | null;
};

type FakeOperationsWorkspaceListResult =
  | { configured: false }
  | { configured: true; files: Array<{ path: string; isDirectory: boolean; sizeBytes: number | null }>; truncated: boolean };
type FakeOperationsWorkspaceFileResult =
  | { configured: false }
  | { configured: true; path: string; content: string; truncated: boolean };

type FakeFindComparableVideosResult = {
  anchorVideoId: string;
  anchor: {
    videoId: string;
    title: string;
    publishedAt: string;
    durationSeconds: number | null;
    performanceMetricValue: number | null;
    contentFormat: "shorts" | "live" | "regular" | null;
  };
  performanceAlignment: { metricName: string; dayOffset: number } | null;
  candidates: Array<{
    videoId: string;
    title: string;
    publishedAt: string;
    publicationDistanceDays: number;
    durationSeconds: number | null;
    durationDistanceSeconds: number | null;
    performanceMetricValue: number | null;
    sharedTitleTokens: string[];
    contentFormat: "shorts" | "live" | "regular" | null;
  }>;
  excludedForMissingData: { duration: number; performance: number; format: number };
  truncated: boolean;
  formatApplied: "shorts" | "live" | "regular" | "unknown" | null;
  formatSource: "anchor" | "request" | null;
  byFormat: Record<"shorts" | "live" | "regular" | "unknown", { candidates: number }>;
  unknownFormatVideos: number;
  warnings: string[];
};

type FakeListAssetPerformanceResult = {
  assets: Array<{
    assetId: string;
    assetType: "thumbnail" | "script" | "other";
    title: string | null;
    referenceKind: "url" | "local_path" | "external_artifact_id";
    referenceValue: string;
    linkedVideo: {
      videoId: string;
      title: string;
      publishedAt: string;
      lifetimeViewCount: number | null;
      lifetimeLikeCount: number | null;
      lifetimeCommentCount: number | null;
      durationSeconds: number | null;
      lifetimeCountersAsOf: string;
      ageAlignedPerformanceValue: number | null;
    };
  }>;
  performanceAlignment: { metricName: string; dayOffset: number } | null;
  excludedForMissingLink: { unlinked: number; linkedVideoNotOnChannel: number };
  truncated: boolean;
};

function createFixture(
  overrides: Partial<{
    productVersion: string;
    schemaVersion: number;
    channels: Record<string, FakeChannel>;
    videosByChannel: Record<string, FakeVideo[]>;
    profilesByChannel: Record<string, FakeProfile | null>;
    trackedLanguagesByChannel: Record<string, string[]>;
    languageBaselineByChannel: Record<string, { defaultLanguage: string | null; defaultAudioLanguage: string | null }>;
    translationAlertsByChannel: Record<string, { byLanguage: Record<string, number>; videos: Array<{ videoId: string; missingLanguages: string[] }> }>;
    getChannelOverview: (input: unknown) => Promise<FakeChannelOverview>;
    getChannelFormatOverview: (input: unknown) => Promise<ChannelFormatOverview>;
    listVideoContentFormats: (channelId: string) => Promise<ReadonlyMap<string, "shorts" | "live" | "regular" | null>>;
    listMetrics: (input: unknown) => Promise<FakeListMetricsResult>;
    now: () => Date;
    assetCatalogListAssets: (input: unknown) => Promise<{ assets: FakeCreativeAsset[] }>;
    assetCatalogGetAssetContext: (input: unknown) => Promise<FakeCreativeAsset>;
    aiLocalizationGetGenerationProvenance: (input: unknown) => Promise<FakeGenerationProvenance | null>;
    contentProposalCreateContentProposal: (
      input: unknown,
      callOrigin: { createdVia: "mcp" | "cli" | "web_ui"; agentApiVersion?: string | null }
    ) => Promise<FakeContentProposal>;
    contentProposalGetContentProposal: (input: unknown) => Promise<FakeContentProposal>;
    contentProposalListContentProposals: (input: unknown) => Promise<{ proposals: FakeContentProposal[] }>;
    contentProposalRegisterExternalArtifact: (
      input: unknown,
      callOrigin: { createdVia: "mcp" | "cli" | "web_ui"; agentApiVersion?: string | null }
    ) => Promise<FakeProposalArtifactLink>;
    contentProposalListProposalArtifacts: (input: unknown) => Promise<{ artifacts: FakeProposalArtifactLink[] }>;
    operationsWorkspaceListFiles: (input: unknown) => Promise<FakeOperationsWorkspaceListResult>;
    operationsWorkspaceGetFile: (input: unknown) => Promise<FakeOperationsWorkspaceFileResult>;
    findComparableVideos: (input: unknown) => Promise<FakeFindComparableVideosResult>;
    listAssetPerformance: (input: unknown) => Promise<FakeListAssetPerformanceResult>;
    isAgentSession: () => boolean;
  }> = {}
) {
  const services = createAgentOperationsServices({
    isAgentSession: overrides.isAgentSession,
    getProductVersion: () => overrides.productVersion ?? "9.9.9",
    getSchemaVersion: () => overrides.schemaVersion ?? 14,
    channelStore: {
      async getChannel(channelId: string) {
        return overrides.channels?.[channelId] ?? null;
      },
      async listVideosByChannel(channelId: string) {
        return overrides.videosByChannel?.[channelId] ?? [];
      },
    },
    async getEditorialProfile(channelId: string) {
      return overrides.profilesByChannel?.[channelId] ?? null;
    },
    async getTrackedLanguages(channelId: string) {
      return overrides.trackedLanguagesByChannel?.[channelId] ?? [];
    },
    async getChannelLanguageBaseline(channelId: string) {
      return overrides.languageBaselineByChannel?.[channelId] ?? { defaultLanguage: null, defaultAudioLanguage: null };
    },
    ...(overrides.translationAlertsByChannel
      ? { getTranslationAlerts: async (channelId: string) => overrides.translationAlertsByChannel?.[channelId] ?? { byLanguage: {}, videos: [] } }
      : {}),
    getChannelOverview: overrides.getChannelOverview ?? (async () => { throw new Error("getChannelOverview not stubbed"); }),
    ...(overrides.getChannelFormatOverview ? { getChannelFormatOverview: overrides.getChannelFormatOverview } : {}),
    ...(overrides.listVideoContentFormats ? { listVideoContentFormats: overrides.listVideoContentFormats } : {}),
    listMetrics: overrides.listMetrics ?? (async () => { throw new Error("listMetrics not stubbed"); }),
    now: overrides.now ?? (() => new Date("2026-09-24T12:00:00.000Z")),
    assetCatalogListAssets: overrides.assetCatalogListAssets ?? (async () => { throw new Error("assetCatalogListAssets not stubbed"); }),
    assetCatalogGetAssetContext: overrides.assetCatalogGetAssetContext ?? (async () => { throw new Error("assetCatalogGetAssetContext not stubbed"); }),
    aiLocalizationGetGenerationProvenance:
      overrides.aiLocalizationGetGenerationProvenance ?? (async () => { throw new Error("aiLocalizationGetGenerationProvenance not stubbed"); }),
    contentProposalCreateContentProposal:
      overrides.contentProposalCreateContentProposal ?? (async () => { throw new Error("contentProposalCreateContentProposal not stubbed"); }),
    contentProposalGetContentProposal:
      overrides.contentProposalGetContentProposal ?? (async () => { throw new Error("contentProposalGetContentProposal not stubbed"); }),
    contentProposalListContentProposals:
      overrides.contentProposalListContentProposals ?? (async () => { throw new Error("contentProposalListContentProposals not stubbed"); }),
    contentProposalRegisterExternalArtifact:
      overrides.contentProposalRegisterExternalArtifact ?? (async () => { throw new Error("contentProposalRegisterExternalArtifact not stubbed"); }),
    contentProposalListProposalArtifacts:
      overrides.contentProposalListProposalArtifacts ?? (async () => { throw new Error("contentProposalListProposalArtifacts not stubbed"); }),
    operationsWorkspaceListFiles:
      overrides.operationsWorkspaceListFiles ?? (async () => { throw new Error("operationsWorkspaceListFiles not stubbed"); }),
    operationsWorkspaceGetFile:
      overrides.operationsWorkspaceGetFile ?? (async () => { throw new Error("operationsWorkspaceGetFile not stubbed"); }),
    findComparableVideos:
      overrides.findComparableVideos ?? (async () => { throw new Error("findComparableVideos not stubbed"); }),
    listAssetPerformance:
      overrides.listAssetPerformance ?? (async () => { throw new Error("listAssetPerformance not stubbed"); }),
  });
  return { services };
}

// AC-CAP-01: every field the owner spec §4 asked `get_system_capabilities()` to report is
// actually present, using injected (not real) dependencies so this test doesn't depend on the
// real package.json version or the real current schema version.
test("getSystemCapabilities returns every field the spec requires, sourced from injected dependencies", async () => {
  const { services } = createFixture({ productVersion: "9.9.9", schemaVersion: 14 });
  const result = await services.getSystemCapabilities({});

  assert.equal(result.productVersion, "9.9.9");
  // Bumped 0.13.0 -> 0.14.0, Phase 10 slice 2 (docs/roadmap/plans/PHASE_10_SLICE_2_PLAN.md):
  // new decision_engine capabilities added. Bumped 0.14.0 -> 0.15.0, Phase 11
  // (docs/roadmap/plans/PHASE_11_PLAN.md AC-P11-11): new channel_workspace capability.
  // Bumped 0.15.0 -> 1.0.0, Phase 12 (docs/roadmap/plans/PHASE_12_PLAN.md AC-P12-13): a breaking
  // agent-contract change (token required, identity/credential overrides removed) -> MAJOR.
  // MINOR 3.16.0 (BL-182 stage 1): new READ capability video_context.query_publishing_calendar. Previously 3.15.0 (BL-181).
  assert.equal(result.agentApiVersion, "4.37.0"); // MINOR 4.37.0 (BL-299, new requirement FO-REQ-0071: agent_gemini_create_job takes Nano Banana 3 options), additive; MINOR 4.36.0 (BL-291 fix, changed requirement: a timed take with usable audio is saved without its timing, alignmentError), additive; MINOR 4.35.0 (BL-291, new requirement FO-REQ-0067): agent_speech_create_job timestamps, additive; MINOR 4.34.0 (BL-287 stage 2, new requirement, ADR 0079 §9): draft channel tokens, channel_list bound, CHANNEL_NOT_BOUND for tools not open for drafts; MINOR 4.33.0 (BL-281 stage 3, new requirement, ADR 0078 §6): agent_review_changes_check, agent_wait target review_changes, plan package reviewChanges; MINOR 4.32.0 (BL-282, new requirement PRD-REQ-0212): contentFormat on video rows, filter and byFormat on analytics reads; MINOR 4.31.0 (owner TG 2761, new requirement): videoSnapshots categoryId; MINOR 4.30.0 (owner TG 2756, new requirement): approval approved_by_template; MINOR 4.29.0 (owner TG 4817, new requirement AC-TC-08): reviewTimedComments, reviewIssues; MINOR 4.28.0 (FO-REQ-0056 part 2, BL-273, new requirement): video tags in channel_video_list / agent_get_video_context; MINOR 4.27.0 (new requirement owner TG 4782, ADR 0048 amendment): a channel agent may make its playlist public, agent_set_privacy public for a playlist; MINOR 4.26.0 (new requirement owner TG 3700): Gemini Omni 1.2, durations 3-15 s, 1.1 alias; MINOR 4.25.0 (BL-271, new requirement owner TG 3617/3618, ADR 0075): agent_wait; MINOR 4.24.0 (BL-269, new requirement ADR 0074): captions in the calendar and plan; MINOR 4.23.0 (BL-267, new requirement PRD-REQ-0195 A, ADR 0073): agent_publishing_template_get, slot dating, slot_dated; MINOR 4.22.0 (BL-265, new requirement PRD-REQ-0195 B, ADR 0072): calendar / plan packages gain warnings, the media-keyed review gate; MINOR 4.21.0 (BL-263, new requirement PRD-REQ-0194, ADR 0071): S codes; MINOR 4.20.0 (BL-256, new requirement owner msgs 4380/4383): plan updatedBy may be owner; MINOR 4.19.0 (BL-257, new requirement ADR 0070): calendar problem codes owner_review_*; MINOR 4.18.0 (BL-250): speech status accountLimit / monthlyLimit; MINOR 4.17.0 (BL-243, ADR 0063): deleted_on_youtube, missingOnChannel, channel_video_list videoIds; MINOR 4.16.0 (BL-242, ADR 0062): plan approvalStage, state planned, approval awaiting_package; MINOR 4.15.0 (BL-240, ADR 0060): plan slots replacesSlotId, vetoed slots removable; MINOR 4.14.0 (BL-236, ADR 0057): agent_speech_* and agent_voice_list; MINOR 4.13.0 (BL-235): agent_publishing_coverage, agent_get_publishing_calendar coverage.due from the daily coverage; MINOR 4.12.0 (BL-234, FO-REQ-0048): agent_live_get_status gains sources; MINOR 4.11.0 (BL-233, FO-REQ-0047): agent_live_get_status gains encoders / upload; MINOR 4.10.0 (BL-232): agent_localization_propose_language_move; MINOR 4.9.0 (BL-229 part B): plan review forms, genre, answers; MINOR 4.8.0 (BL-227, LANGUAGES_REVIEW_PLAN.md §5): agent_localization_report_checks, proposal note; MINOR 4.7.0 (BL-225, WEEKLY_PUBLISHING_PLAN.md stage 1 item 5): agent_publishing_plan_save / _get / _list; MINOR 4.6.0 (BL-223, CHANNEL_BRANDING_PLAN.md §5 "Minor version bump"): agent_channel_get_branding / agent_channel_save_branding; MINOR 4.5.0 (BL-221): agent_video_list gains youtubeVideoId / hasVideoFile; MINOR 4.4.0 (BL-220, RESTART_WHEN_IDLE_PLAN.md "Agent API 4.4.0"): agent_restart_status, agent_hold_restart, agent_release_hold; MINOR 4.3.0 (BL-218): paid work the Operator's way; MINOR 4.2.0 (BL-217): channel_production tools; MINOR 4.1.0 (BL-216): agent_set_privacy; MAJOR 4.0.0 (BL-215, ADR 0048): playlist_delete owner-only and "public" refused for a channel agent, youtube_writes capabilities + EXECUTE, agent_list_worker_actions; MINOR 3.20.0 (BL-209): agent_get_publishing_calendar uploads gain automatic / progressPercent / finishedAt (additive); MINOR 3.19.0 (BL-193): agent_get_media_limits gains accountSpentTodayUsd / otherDevicesSpentTodayUsd (additive); MINOR 3.18.0 (BL-191, SUGGESTED_SOURCES_PLAN.md §2): new READ capability analytics.query_stored_suggested_sources; MINOR 3.17.0 (BL-182 stage 2): agent_get_publishing_calendar lists the release packages and this computer's uploads; MINOR 3.13.0 (BL-171, VIDEO_COMMENTS_PLAN.md §2): new READ capability video_context.query_video_comments; MINOR 3.12.0 (BL-170, EXPERIMENT_ARMS_PLAN.md §2 "Reads"): new READ capability decision_engine.query_experiment_results, experiment arms in the hypothesis trail; MINOR 3.11.0 (BL-169, VIDEO_SEARCH_TERMS_PLAN.md §2): new READ capability analytics.query_stored_search_terms; MINOR 3.10.0 (BL-168, VIDEO_BREAKDOWNS_PLAN.md §2 "Reads"): new READ capability analytics.query_stored_breakdowns; MINOR 3.9.0 (BL-166, VIDEO_MILESTONES_PLAN.md §2 "Versions"): new READ capability analytics.query_video_milestones; MINOR 3.6.0 (BL-135): agent_release_media_session + releaseWhenDone; MINOR 3.5.0 (BL-132): media template input parameters (image/audio/video), job inputs[], template source/models; before that 3.3.0 (Factory Operator access, logical path registry tools) on top of 3.2.0 + MINOR 3.4.0: the seven media_generation capabilities (Phase 14 slice 5, PHASE_14_PLAN.md §2.7) and agent_get_media_limits openSessions/maxConcurrentSessions/activeSessionCount (slice 6)
  assert.equal(result.schemaVersions.app, 14);
  assert.ok(Array.isArray(result.capabilities));
  assert.ok(Array.isArray(result.dataDomains));
  assert.ok(Array.isArray(result.actionClasses));
  assert.ok(Array.isArray(result.grantedPermissions));
  assert.ok(Array.isArray(result.plannedFutureCapabilities));
});

// AC-CAP-02: an agent must never be told it holds APPROVE -- approving its own drafts would violate the owner's "AI may propose,
// human approves" invariant (AGENTS.md §G). Changed for ADR 0048 (AGENTS.md §L, the requirement changed, owner msg 3384): EXECUTE
// is now granted, because a channel agent's real YouTube writes on its own channel (ADR 0011, D4) are declared instead of hidden
// (WORKER_CAPABILITIES_PLAN.md AC-WK-05). APPROVE stays excluded.
test("grantedPermissions is exactly READ, DRAFT, EXECUTE -- never APPROVE", async () => {
  const { services } = createFixture();
  const result = await services.getSystemCapabilities({});

  assert.deepEqual(result.grantedPermissions, ["READ", "DRAFT", "EXECUTE"]);
  assert.ok(!result.grantedPermissions.includes("APPROVE" as never));
});

// AC-WK-05: EXECUTE is declared exactly for the tools that can write to YouTube for a worker -- the list below is taken from the
// owner-approved plan, not from the implementation.
test("AC-WK-05/AC-WP-01/AC-WF-06: EXECUTE capabilities name exactly the YouTube writes (youtube_writes) and the paid runs (channel_production)", async () => {
  const { services } = createFixture();
  const result = await services.getSystemCapabilities({});
  const execute = result.capabilities.filter((capability) => capability.permission === "EXECUTE");
  assert.deepEqual(
    execute.filter((capability) => capability.domain === "youtube_writes").flatMap((capability) => capability.mcpTools ?? []).sort(),
    // agent_set_privacy joined in stage 2 (owner msg 3384 answer 4: a direct privacy write).
    ["agent_set_privacy", "apply", "playlist_add_videos", "playlist_create", "playlist_remove_videos", "playlist_update"]
  );
  // Stage 4 (owner msg 3402 "может, как оператор"): paid work -- GPU sessions and jobs, plan runs, Gemini jobs.
  assert.deepEqual(
    execute.filter((capability) => capability.domain === "channel_production").flatMap((capability) => capability.mcpTools ?? []).sort(),
    // BL-236 (FO-REQ-0050 §3: "channel agents may run speech jobs within the limits"): + agent_speech_create_job, a paid run.
    ["agent_factory_cancel_job", "agent_factory_create_job", "agent_factory_start_session", "agent_factory_stop_session", "agent_gemini_create_job", "agent_plan_rerun", "agent_plan_run_stage", "agent_speech_create_job"]
  );
  assert.ok(execute.every((capability) => capability.domain === "youtube_writes" || capability.domain === "channel_production"));
  assert.ok(!result.capabilities.some((capability) => (capability.mcpTools ?? []).includes("playlist_delete")), "playlist_delete is owner-only");
});

// Independent test-suite audit (2026-09-26): the test above only checks the top-level
// grantedPermissions field -- nothing asserted that each individual capability descriptor's OWN
// `.permission` is also restricted to {READ, DRAFT}. A future capability mistakenly declared
// `permission: "APPROVE"`/`"EXECUTE"` would pass every existing test unnoticed, directly
// undermining AGENTS.md §G's "AI-generated metadata must remain a draft" principle extended to
// capability advertisement itself.
test("AC-CAP-02 (structural invariant): every individual capability's own .permission is within grantedPermissions -- never APPROVE per-capability either", async () => {
  const { services } = createFixture();
  const result = await services.getSystemCapabilities({});

  assert.ok(result.capabilities.length > 0, "expected at least one capability to check");
  for (const capability of result.capabilities) {
    assert.ok(
      result.grantedPermissions.includes(capability.permission),
      `capability "${capability.id}" declares permission "${capability.permission}", which is not in grantedPermissions [${result.grantedPermissions.join(", ")}]`
    );
  }
});

// AC-CAP-03: actionClasses is the full 4-class vocabulary the permission MODEL recognizes,
// deliberately a superset of what's actually granted -- an agent must be able to tell "this
// system has an APPROVE concept, I just don't hold it" from "this system has no such concept."
test("actionClasses lists all four permission classes, distinct from the narrower grantedPermissions", async () => {
  const { services } = createFixture();
  const result = await services.getSystemCapabilities({});

  assert.deepEqual(result.actionClasses, ["READ", "DRAFT", "APPROVE", "EXECUTE"]);
  assert.ok(result.actionClasses.length > result.grantedPermissions.length);
});

// AC-CAP-04: this capability must describe itself -- an agent calling get_capabilities should
// see the very tool it just called listed as an available READ capability.
test("capabilities includes system.get_capabilities itself, classified READ", async () => {
  const { services } = createFixture();
  const result = await services.getSystemCapabilities({});

  const self = result.capabilities.find((c) => c.id === "system.get_capabilities");
  assert.ok(self, "system.get_capabilities must list itself");
  assert.equal(self!.permission, "READ");
  assert.equal(self!.domain, "system");
});

// AC-CAP-05: exactly one future capability remains from the owner's spec §14/FUTURE_PHASES.md §6.
// Updated 2026-09-29 (Phase 10 slice 2, `docs/roadmap/plans/PHASE_10_SLICE_2_PLAN.md`): the
// requirement itself changed again, not that this test was wrong -- create_experiment_proposal is
// now a real, implemented capability (see the next test), replaced here by create_hypothesis
// (agent-created hypotheses, §6's other named agent capability, deliberately left out of slice 2's
// own narrower scope).
test("plannedFutureCapabilities is exactly the one remaining reserved extension point, no more no less", async () => {
  const { services } = createFixture();
  const result = await services.getSystemCapabilities({});

  assert.deepEqual([...result.plannedFutureCapabilities].sort(), ["create_hypothesis"]);
});

// AC-CAP-05b: Phase 9 slice 4 -- the two previously-planned capabilities must now appear as real,
// implemented entries under the market_intelligence domain, not merely removed from the planned
// list (removing one without the other landing would leave the interface internally
// inconsistent).
// Updated 2026-09-27 (Phase 9 slice 9G, part A, docs/roadmap/plans/PHASE_9_SLICE_9G_PLAN.md): a
// third real capability, agent_list_market_records, joined the same domain -- the requirement
// itself changed (a new capability shipped), not that this test was wrong.
// Updated again 2026-09-27 (Phase 9 slice 9G, part B, docs/roadmap/plans/PHASE_9_SLICE_9G_PART_B_PLAN.md,
// AGENTS.md §L): a fourth capability joined, this domain's first DRAFT-class one -- the exact-list
// assertion changed to a per-id permission check (only this fourth entry is DRAFT, per §L's own
// "state which requirement changed" discipline for a previously-approved test).
test("capabilities includes market_intelligence's real capabilities, with the three that create something locally (research request, collection request ADR 0021, research export ADR 0019) DRAFT and the rest READ", async () => {
  const { services } = createFixture();
  const result = await services.getSystemCapabilities({});

  const marketIntelligenceCapabilities = result.capabilities.filter((c) => c.domain === "market_intelligence");
  assert.deepEqual(
    marketIntelligenceCapabilities.map((c) => c.id).sort(),
    [
      "market_intelligence.agent_create_collection_request",
      "market_intelligence.agent_create_market_research_request",
      "market_intelligence.agent_get_collection_limits",
      "market_intelligence.agent_get_collection_request",
      "market_intelligence.agent_list_market_records",
      "market_intelligence.export_research_data",
      "market_intelligence.query_competitors",
      "market_intelligence.query_market_intelligence",
      "market_intelligence.query_market_overview",
    ]
  );
  for (const capability of marketIntelligenceCapabilities) {
    const draftIds = [
      "market_intelligence.agent_create_collection_request",
      "market_intelligence.agent_create_market_research_request",
      "market_intelligence.export_research_data",
    ];
    const expectedPermission = draftIds.includes(capability.id) ? "DRAFT" : "READ";
    assert.equal(capability.permission, expectedPermission, `${capability.id} has an unexpected permission`);
  }
});

// AC-CAP-08: the input schema is a strict empty object -- an unexpected extra field must fail
// loudly (validation_failed), never be silently ignored.
test("rejects an unexpected input field as validation_failed", async () => {
  const { services } = createFixture();

  await assert.rejects(
    () => services.getSystemCapabilities({ unexpectedField: "oops" }),
    (error: unknown) => error instanceof DomainError && error.code === "validation_failed"
  );
});

test("accepts a genuinely empty input object", async () => {
  const { services } = createFixture();
  const result = await services.getSystemCapabilities({});
  assert.ok(result.agentApiVersion);
});

// AC-CTX-01/03/04: every field getChannelContext returns is sourced from the injected
// dependencies, with an unsynced channel and a never-saved profile correctly reported as
// null/absent -- never fabricated.
test("getChannelContext returns channel basics, video count, editorial profile, and tracked languages", async () => {
  const { services } = createFixture({
    channels: { UC_A: { channelId: "UC_A", title: "Rural Japan Music", lastSyncedAt: new Date("2026-09-20T12:00:00Z") } },
    videosByChannel: { UC_A: [fakeVideo({ videoId: "v1" }), fakeVideo({ videoId: "v2" })] },
    profilesByChannel: {
      UC_A: {
        version: 3,
        targetAudience: "Ambient music listeners",
        toneNotes: null,
        terminologyNotes: null,
        titleConstraints: null,
        descriptionConstraints: null,
        updatedAt: "2026-09-19T00:00:00.000Z",
      },
    },
    trackedLanguagesByChannel: { UC_A: ["es", "fr"] },
  });

  const result = await services.getChannelContext({ channelId: "UC_A" });

  assert.equal(result.channelId, "UC_A");
  assert.equal(result.title, "Rural Japan Music");
  assert.equal(result.lastSyncedAt, "2026-09-20T12:00:00.000Z");
  assert.equal(result.syncedVideoCount, 2);
  assert.equal(result.editorialProfile!.version, 3);
  assert.equal(result.editorialProfile!.targetAudience, "Ambient music listeners");
  assert.deepEqual(result.trackedLanguages, ["es", "fr"]);
});

// ---- BL-118: channel analytics for the agent: local-first, previous period vs channel start, granularity ------------------------------

type OverviewStub = FakeChannelOverview;

function overviewFixture(over: { source?: "live" | "local"; collectedAt?: string | null; previousStartDate?: string; previousEndDate?: string; publishedAt?: string | null } = {}) {
  const captured: unknown[] = [];
  const { services } = createFixture({
    now: () => new Date("2026-10-03T18:26:00.000Z"),
    channels: { UC_A: { channelId: "UC_A", title: "T", lastSyncedAt: null, publishedAt: over.publishedAt === undefined ? "2026-08-13T08:00:00Z" : over.publishedAt } },
    getChannelOverview: async (input) => {
      captured.push(input);
      const stub = {
        channelId: "UC_A",
        startDate: (input as { startDate: string }).startDate,
        endDate: (input as { endDate: string }).endDate,
        previousStartDate: over.previousStartDate ?? "2026-06-22",
        previousEndDate: over.previousEndDate ?? "2026-08-12",
        daily: [
          { date: "2026-08-13", views: 10, estimatedMinutesWatched: 100, subscribersGained: 1, subscribersLost: 0 },
          { date: "2026-08-17", views: 5, estimatedMinutesWatched: 50, subscribersGained: 0, subscribersLost: 1 },
          { date: "2026-08-18", views: 7, estimatedMinutesWatched: 70, subscribersGained: 2, subscribersLost: 0 },
        ],
        currentTotals: { views: 22, estimatedMinutesWatched: 220, subscribersGained: 3, subscribersLost: 1 },
        previousTotals: { views: 0, estimatedMinutesWatched: 0, subscribersGained: 0, subscribersLost: 0 },
        source: over.source ?? "local",
        collectedAt: over.collectedAt === undefined ? "2026-10-03T10:00:00.000Z" : over.collectedAt,
      };
      return stub as unknown as OverviewStub;
    },
  });
  return { services, captured };
}

const Q = { credentialRef: { userId: "u1" }, channelId: "UC_A", startDate: "2026-08-13", endDate: "2026-10-03" };

test("BL-118: the agent's case — a previous period that ended before the channel existed gives previousTotals null (not 0), with the reason", async () => {
  const { services } = overviewFixture();
  const result = await services.queryChannelAnalytics(Q);
  assert.equal(result.previousTotals, null);
  assert.equal(result.previousPeriod?.status, "predates_channel");
  assert.match(result.previousPeriod?.note ?? "", /2026-08-13/);
  assert.equal(result.channelStartDate, "2026-08-13");
});

test("BL-118: a previous period that starts before the channel but ends after it is 'partial' and keeps its totals; a full one is 'full'", async () => {
  const partial = await overviewFixture({ previousStartDate: "2026-07-20", previousEndDate: "2026-08-14" }).services.queryChannelAnalytics(Q);
  assert.equal(partial.previousPeriod?.status, "partial");
  assert.ok(partial.previousTotals);
  const full = await overviewFixture({ previousStartDate: "2026-08-20", previousEndDate: "2026-09-05" }).services.queryChannelAnalytics(Q);
  assert.equal(full.previousPeriod?.status, "full");
  assert.ok(full.previousTotals);
});

test("BL-118: an unknown channel start is never guessed: previousTotals stays, status 'full', and the note says the date is unknown", async () => {
  const result = await overviewFixture({ publishedAt: null }).services.queryChannelAnalytics(Q);
  assert.equal(result.channelStartDate, null);
  assert.equal(result.previousPeriod?.status, "full");
  assert.match(result.previousPeriod?.note ?? "", /not known/);
});

test("BL-118: local-first — the overview is asked with preferLocal, and the freshness says local with the collection time; refresh=true asks for a live read", async () => {
  const local = overviewFixture({ source: "local", collectedAt: "2026-10-03T10:00:00.000Z" });
  const result = await local.services.queryChannelAnalytics(Q);
  assert.equal((local.captured[0] as { preferLocal: boolean }).preferLocal, true);
  assert.equal(result.freshness.source, "local_collected_data");
  assert.equal(result.freshness.asOf, "2026-10-03T10:00:00.000Z");

  const forced = overviewFixture({ source: "live" });
  const live = await forced.services.queryChannelAnalytics({ ...Q, refresh: true });
  assert.equal((forced.captured[0] as { preferLocal: boolean }).preferLocal, false);
  assert.equal(live.freshness.source, "live_youtube_analytics_api");
});

test("BL-118 D: granularity week returns summed Monday-Sunday buckets and an empty daily list; day (default) keeps daily rows and null buckets", async () => {
  const { services } = overviewFixture();
  const weekly = await services.queryChannelAnalytics({ ...Q, endDate: "2026-08-23", granularity: "week" });
  assert.equal(weekly.granularity, "week");
  assert.deepEqual(weekly.daily, []);
  // 2026-08-13 is a Thursday: first bucket 08-13..08-16 (partial), then 08-17..08-23
  assert.deepEqual(
    weekly.buckets?.map((b) => [b.periodStart, b.periodEnd, b.partialBucket, b.views, b.subscribersGained, b.subscribersLost]),
    [
      ["2026-08-13", "2026-08-16", true, 10, 1, 0],
      ["2026-08-17", "2026-08-23", false, 12, 2, 1],
    ]
  );
  const daily = await services.queryChannelAnalytics(Q);
  assert.equal(daily.granularity, "day");
  assert.equal(daily.buckets, null);
  assert.equal(daily.daily.length, 3);
});

// BL-118: the first MCP agent test could not tell when a channel was created.
test("BL-118: getChannelContext exposes the channel start date (the date part of YouTube's creation time), and null when it is not synced yet", async () => {
  const withDate = createFixture({
    channels: { UC_A: { channelId: "UC_A", title: "Rural Japan Music", lastSyncedAt: null, publishedAt: "2026-08-13T09:30:00Z" } },
  });
  assert.equal((await withDate.services.getChannelContext({ channelId: "UC_A" })).channelStartDate, "2026-08-13");

  const withoutDate = createFixture({ channels: { UC_A: { channelId: "UC_A", title: "T", lastSyncedAt: null } } });
  assert.equal((await withoutDate.services.getChannelContext({ channelId: "UC_A" })).channelStartDate, null);
});

// Regression: the real `ai-localization` EditorialProfile carries its own `channelId`, which the
// strict agent-facing profile schema does not allow -- the call used to throw on any channel
// that had a saved profile. The fake above omits `channelId`, which is why it was never caught.
test("getChannelContext does not leak or choke on the stored profile's own channelId", async () => {
  const { services } = createFixture({
    channels: { UC_A: { channelId: "UC_A", title: "Rural Japan Music", lastSyncedAt: null } },
    videosByChannel: {},
    profilesByChannel: {
      UC_A: {
        channelId: "UC_A",
        version: 2,
        targetAudience: "Ambient music listeners",
        toneNotes: null,
        terminologyNotes: null,
        titleConstraints: null,
        descriptionConstraints: null,
        updatedAt: "2026-09-19T00:00:00.000Z",
      } as never,
    },
    trackedLanguagesByChannel: {},
  });

  const result = await services.getChannelContext({ channelId: "UC_A" });

  assert.deepEqual(result.editorialProfile, {
    version: 2,
    targetAudience: "Ambient music listeners",
    toneNotes: null,
    terminologyNotes: null,
    titleConstraints: null,
    descriptionConstraints: null,
    updatedAt: "2026-09-19T00:00:00.000Z",
  });
});

test("getChannelContext reports lastSyncedAt as null (never fabricated) for a channel never synced, and editorialProfile as null when none was ever saved", async () => {
  const { services } = createFixture({
    channels: { UC_A: { channelId: "UC_A", title: "New Channel", lastSyncedAt: null } },
    videosByChannel: {},
    profilesByChannel: {},
    trackedLanguagesByChannel: {},
  });

  const result = await services.getChannelContext({ channelId: "UC_A" });

  assert.equal(result.lastSyncedAt, null);
  assert.equal(result.editorialProfile, null);
  assert.equal(result.syncedVideoCount, 0);
  assert.deepEqual(result.trackedLanguages, []);
});

// AC-CTX-02: a channel that has never been locally synced must fail loudly, never return an
// empty-but-successful context that looks like a real, empty channel.
test("getChannelContext throws DATA_NOT_SYNCED for a channel with no local record", async () => {
  const { services } = createFixture({ channels: {} });

  await assert.rejects(
    () => services.getChannelContext({ channelId: "UC_UNKNOWN" }),
    (error: unknown) => error instanceof DomainError && error.code === "DATA_NOT_SYNCED"
  );
});

function fakeVideo(overrides: Partial<FakeVideo> = {}): FakeVideo {
  return {
    videoId: "v1",
    channelId: "UC_A",
    title: "Original Title",
    description: "Original description",
    publishedAt: "2026-09-01T00:00:00Z",
    privacyStatus: "public",
    defaultLanguage: "en",
    defaultAudioLanguage: "en",
    existingLocalizations: { es: { title: "Titulo", description: "Descripcion" } },
    lastSyncedAt: new Date("2026-09-20T00:00:00Z"),
    ...overrides,
  };
}

// AC-CTX-05/08: default (no `include`) returns BOTH sections, and localizations is correctly
// derived from the stored existingLocalizations map, one entry per language.
test("getVideoContext returns both metadata and localizations by default", async () => {
  const { services } = createFixture({ videosByChannel: { UC_A: [fakeVideo()] } });

  const result = await services.getVideoContext({ channelId: "UC_A", videoId: "v1" });

  assert.deepEqual(result.includedSections.sort(), ["localizations", "metadata"]);
  assert.equal(result.metadata!.title, "Original Title");
  assert.equal(result.metadata!.publishedAt, "2026-09-01T00:00:00Z");
  assert.deepEqual(result.localizations, [{ language: "es", title: "Titulo", description: "Descripcion" }]);
});

// AC-CTX-06: narrowing `include` to one section must OMIT the other field entirely (undefined),
// not return it empty -- a caller checking `"localizations" in result` must see it's genuinely
// absent, per owner spec §23's token-efficiency requirement.
test("getVideoContext narrows to exactly the requested sections when `include` is given", async () => {
  const { services } = createFixture({ videosByChannel: { UC_A: [fakeVideo()] } });

  const result = await services.getVideoContext({ channelId: "UC_A", videoId: "v1", include: ["metadata"] });

  assert.deepEqual(result.includedSections, ["metadata"]);
  assert.ok(result.metadata);
  assert.equal(result.localizations, undefined);
});

// AC-CTX-07: a videoId that doesn't belong to the requested channel (wrong channel, typo, or
// genuinely never synced) must fail loudly, never silently return a cross-channel video's data.
test("getVideoContext throws DATA_NOT_SYNCED for a videoId not found in the requested channel", async () => {
  const { services } = createFixture({ videosByChannel: { UC_A: [fakeVideo({ videoId: "v1" })] } });

  await assert.rejects(
    () => services.getVideoContext({ channelId: "UC_A", videoId: "v-does-not-exist" }),
    (error: unknown) => error instanceof DomainError && error.code === "DATA_NOT_SYNCED"
  );
});

// FO-REQ-0056 part 2: the metadata section carries the video's YouTube tags as of the last sync -- the list as synced, [] when the
// video has none, null when the stored copy has not read tags yet (synced before they were stored; unknown, never "no tags").
test("FO-REQ-0056: getVideoContext metadata carries the synced tags, [] for none, null when not read yet", async () => {
  const { services } = createFixture({
    videosByChannel: {
      UC_A: [
        fakeVideo({ videoId: "v1", tags: ["tropico jazz", "Smooth Jazz"] }),
        fakeVideo({ videoId: "v2", tags: [] }),
        fakeVideo({ videoId: "v3" }),
      ],
    },
  });

  const withTags = await services.getVideoContext({ channelId: "UC_A", videoId: "v1", include: ["metadata"] });
  assert.deepEqual(withTags.metadata!.tags, ["tropico jazz", "Smooth Jazz"]);
  const none = await services.getVideoContext({ channelId: "UC_A", videoId: "v2" });
  assert.deepEqual(none.metadata!.tags, []);
  const unknown = await services.getVideoContext({ channelId: "UC_A", videoId: "v3" });
  assert.equal(unknown.metadata!.tags, null);
  const localizationsOnly = await services.getVideoContext({ channelId: "UC_A", videoId: "v1", include: ["localizations"] });
  assert.equal(localizationsOnly.metadata, undefined);
});

test("agent capabilities list includes the two new slice-B capabilities with correct domain/permission", async () => {
  const { services } = createFixture();
  const result = await services.getSystemCapabilities({});

  const channelCap = result.capabilities.find((c) => c.id === "channel_context.get_channel_context");
  const videoCap = result.capabilities.find((c) => c.id === "video_context.get_video_context");
  assert.ok(channelCap);
  assert.equal(channelCap!.domain, "channel_context");
  assert.equal(channelCap!.permission, "READ");
  assert.ok(videoCap);
  assert.equal(videoCap!.domain, "video_context");
});

// AC-CAP-09 (slice C, owner spec §28): get_capabilities must report the pre-existing tools it
// wraps/reuses, plus the two new query_*_analytics wrappers -- one representative check per
// registered id/domain/permission combination named in the owner's own §25 initial capability set.
test("agent capabilities list registers pre-existing tools (list_channels/list_videos/localization draft) and the two new analytics wrappers", async () => {
  const { services } = createFixture();
  const result = await services.getSystemCapabilities({});
  const ids = result.capabilities.map((c) => c.id);

  assert.ok(ids.includes("channel_context.list_channels"));
  assert.ok(ids.includes("video_context.list_videos"));
  assert.ok(ids.includes("localization_draft.create_localization_proposals"));
  assert.ok(ids.includes("localization_draft.create_change_set_from_agent_proposals"));
  assert.ok(ids.includes("analytics.query_channel_analytics"));
  assert.ok(ids.includes("analytics.query_video_analytics"));

  const draftCap = result.capabilities.find((c) => c.id === "localization_draft.create_change_set_from_agent_proposals");
  assert.equal(draftCap!.permission, "DRAFT");
});

// AC-ASSET-CAP-01 (slice D, owner spec §25): get_capabilities must report the two asset-catalog
// READ capabilities.
test("agent capabilities list registers the two asset-catalog capabilities as READ", async () => {
  const { services } = createFixture();
  const result = await services.getSystemCapabilities({});

  const listCap = result.capabilities.find((c) => c.id === "asset_catalog.list_assets");
  const getCap = result.capabilities.find((c) => c.id === "asset_catalog.get_asset_context");
  assert.ok(listCap);
  assert.equal(listCap!.domain, "asset_catalog");
  assert.equal(listCap!.permission, "READ");
  assert.ok(getCap);
  assert.equal(getCap!.permission, "READ");
});

// AC-PROVENANCE-CAP-01 (slice E, owner spec §22).
test("agent capabilities list registers get_generation_provenance under localization_draft as READ", async () => {
  const { services } = createFixture();
  const result = await services.getSystemCapabilities({});

  const cap = result.capabilities.find((c) => c.id === "localization_draft.get_generation_provenance");
  assert.ok(cap);
  assert.equal(cap!.domain, "localization_draft");
  assert.equal(cap!.permission, "READ");
});

// Phase 7 slice G (owner spec §18/§25): get_capabilities must report the new content_proposal
// domain's three capabilities with the correct permission classes -- create is DRAFT (an agent
// may propose one), get/list are READ -- and the new content_proposal_metadata data domain.
test("agent capabilities list registers the three content_proposal capabilities with correct domain/permission, and the new data domain", async () => {
  const { services } = createFixture();
  const result = await services.getSystemCapabilities({});

  const createCap = result.capabilities.find((c) => c.id === "content_proposal.create_content_proposal");
  const getCap = result.capabilities.find((c) => c.id === "content_proposal.get_content_proposal");
  const listCap = result.capabilities.find((c) => c.id === "content_proposal.list_content_proposals");
  assert.ok(createCap);
  assert.equal(createCap!.domain, "content_proposal");
  assert.equal(createCap!.permission, "DRAFT");
  assert.ok(getCap);
  assert.equal(getCap!.permission, "READ");
  assert.ok(listCap);
  assert.equal(listCap!.permission, "READ");

  assert.ok(result.dataDomains.includes("content_proposal_metadata"));
});

// Phase 7 slice G2 (owner spec §19/§25): register is DRAFT (an agent may register one), list is
// READ.
test("agent capabilities list registers the two slice G2 artifact-registration capabilities with correct domain/permission", async () => {
  const { services } = createFixture();
  const result = await services.getSystemCapabilities({});

  const registerCap = result.capabilities.find((c) => c.id === "content_proposal.register_external_artifact");
  const listCap = result.capabilities.find((c) => c.id === "content_proposal.list_proposal_artifacts");
  assert.ok(registerCap);
  assert.equal(registerCap!.domain, "content_proposal");
  assert.equal(registerCap!.permission, "DRAFT");
  assert.ok(listCap);
  assert.equal(listCap!.permission, "READ");
});

// Phase 7 slice I (owner spec §3/§30): both are READ -- listing/reading the operator-configured
// workspace never mutates anything.
test("agent capabilities list registers the two slice I operations-workspace capabilities with correct domain/permission, and the new data domain", async () => {
  const { services } = createFixture();
  const result = await services.getSystemCapabilities({});

  const listCap = result.capabilities.find((c) => c.id === "operations_workspace.list_files");
  const getCap = result.capabilities.find((c) => c.id === "operations_workspace.get_file");
  assert.ok(listCap);
  assert.equal(listCap!.domain, "operations_workspace");
  assert.equal(listCap!.permission, "READ");
  assert.ok(getCap);
  assert.equal(getCap!.domain, "operations_workspace");
  assert.equal(getCap!.permission, "READ");

  assert.ok(result.dataDomains.includes("operations_workspace_files"));
});

// Phase 11 (docs/roadmap/plans/PHASE_11_PLAN.md AC-P11-11): READ, in its own domain, with its own
// data domain (the path string only -- never anything inside the folder).
test("agent capabilities list registers the Phase 11 channel-workspace capability as READ, with its data domain", async () => {
  const { services } = createFixture();
  const result = await services.getSystemCapabilities({});

  const cap = result.capabilities.find((c) => c.id === "channel_workspace.get_channel_workspace");
  assert.ok(cap);
  assert.equal(cap!.domain, "channel_workspace");
  assert.equal(cap!.permission, "READ");
  assert.ok(result.dataDomains.includes("channel_workspace_path"));
});

// Phase 7 slice K (owner spec §10): READ-only, reuses the existing video_metadata/video_analytics
// data domains -- no new data domain needed for this capability.
test("agent capabilities list registers the slice K comparable-content capability with correct domain/permission", async () => {
  const { services } = createFixture();
  const result = await services.getSystemCapabilities({});

  const cap = result.capabilities.find((c) => c.id === "comparable_content.find_comparable_videos");
  assert.ok(cap);
  assert.equal(cap!.domain, "comparable_content");
  assert.equal(cap!.permission, "READ");
});

// Phase 7 slice L (owner spec §16): READ-only, joins the existing asset catalog with already-
// collected analytics -- no new data domain needed for this capability.
test("agent capabilities list registers the slice L asset-performance capability with correct domain/permission", async () => {
  const { services } = createFixture();
  const result = await services.getSystemCapabilities({});

  const cap = result.capabilities.find((c) => c.id === "asset_performance.list_asset_performance");
  assert.ok(cap);
  assert.equal(cap!.domain, "asset_performance");
  assert.equal(cap!.permission, "READ");
});

test("operationsWorkspaceListFiles forwards its input unchanged and returns the result unchanged", async () => {
  let captured: unknown;
  const { services } = createFixture({
    operationsWorkspaceListFiles: async (input) => {
      captured = input;
      return { configured: true, files: [{ path: "AGENTS.md", isDirectory: false, sizeBytes: 42 }], truncated: false };
    },
  });

  const result = await services.operationsWorkspaceListFiles({});
  assert.deepEqual(captured, {});
  assert.deepEqual(result, { configured: true, files: [{ path: "AGENTS.md", isDirectory: false, sizeBytes: 42 }], truncated: false });
});

test("operationsWorkspaceListFiles forwards { configured: false } unchanged when no path is set", async () => {
  const { services } = createFixture({
    operationsWorkspaceListFiles: async () => ({ configured: false }),
  });

  const result = await services.operationsWorkspaceListFiles({});
  assert.deepEqual(result, { configured: false });
});

test("operationsWorkspaceGetFile forwards its input unchanged and returns the result unchanged", async () => {
  let captured: unknown;
  const { services } = createFixture({
    operationsWorkspaceGetFile: async (input) => {
      captured = input;
      return { configured: true, path: "AGENTS.md", content: "# hi", truncated: false };
    },
  });

  const result = await services.operationsWorkspaceGetFile({ path: "AGENTS.md" });
  assert.deepEqual(captured, { path: "AGENTS.md" });
  assert.deepEqual(result, { configured: true, path: "AGENTS.md", content: "# hi", truncated: false });
});

test("findComparableVideos forwards its (schema-validated) input unchanged and enriches the raw result with metricDefinitions/freshness (null, since no performanceMetric was requested)", async () => {
  let captured: unknown;
  const fakeResult: FakeFindComparableVideosResult = {
    anchorVideoId: "vid-anchor",
    anchor: { videoId: "vid-anchor", title: "Anchor", publishedAt: "2026-05-01T20:00:00.000Z", durationSeconds: 630, performanceMetricValue: null, contentFormat: null },
    performanceAlignment: null,
    candidates: [
      {
        videoId: "vid-candidate",
        title: "Candidate",
        publishedAt: "2026-05-01T20:00:00.000Z",
        publicationDistanceDays: 3,
        durationSeconds: 600,
        durationDistanceSeconds: 30,
        performanceMetricValue: null,
        sharedTitleTokens: ["candidate"],
        contentFormat: null,
      },
    ],
    excludedForMissingData: { duration: 0, performance: 0, format: 0 },
    truncated: false,
    // BL-282: the comparable answer carries its format fields.
    formatApplied: null,
    formatSource: null,
    byFormat: { shorts: { candidates: 0 }, live: { candidates: 0 }, regular: { candidates: 0 }, unknown: { candidates: 0 } },
    unknownFormatVideos: 0,
    warnings: [],
  };
  const { services } = createFixture({
    findComparableVideos: async (input) => {
      captured = input;
      return fakeResult;
    },
  });

  const input = { channelId: "chan-1", anchorVideoId: "vid-anchor", sort: "publicationProximity" as const };
  const result = await services.findComparableVideos(input);
  assert.deepEqual(captured, input);
  assert.deepEqual(result, { ...fakeResult, metricDefinitions: null, freshness: null });
});

test("findComparableVideos populates metricDefinitions/freshness when the raw result carries a performanceAlignment", async () => {
  const fakeResult: FakeFindComparableVideosResult = {
    anchorVideoId: "vid-anchor",
    anchor: { videoId: "vid-anchor", title: "Anchor", publishedAt: "2026-05-01T20:00:00.000Z", durationSeconds: 630, performanceMetricValue: 40, contentFormat: null },
    performanceAlignment: { metricName: "views", dayOffset: 3 },
    candidates: [],
    excludedForMissingData: { duration: 0, performance: 0, format: 0 },
    truncated: false,
    // BL-282: the comparable answer carries its format fields.
    formatApplied: null,
    formatSource: null,
    byFormat: { shorts: { candidates: 0 }, live: { candidates: 0 }, regular: { candidates: 0 }, unknown: { candidates: 0 } },
    unknownFormatVideos: 0,
    warnings: [],
  };
  const { services } = createFixture({
    findComparableVideos: async () => fakeResult,
    now: () => new Date("2026-05-04T20:00:00.000Z"),
  });

  const result = await services.findComparableVideos({
    channelId: "chan-1",
    anchorVideoId: "vid-anchor",
    performanceMetric: "views",
    credentialRef: { userId: "u1" },
    sort: "performanceMetric",
  });

  assert.ok(result.metricDefinitions);
  assert.deepEqual(result.metricDefinitions![0]?.name, "views");
  assert.equal(result.freshness?.source, "local_collected_data");
  assert.equal(result.freshness?.asOf, "2026-05-04T20:00:00.000Z");
});

test("findComparableVideos rejects input that fails its own schema (e.g. missing sort) before ever calling the dependency", async () => {
  const { services } = createFixture({
    findComparableVideos: async () => { throw new Error("must not be called"); },
  });

  await assert.rejects(
    () => services.findComparableVideos({ channelId: "chan-1", anchorVideoId: "vid-anchor" }),
    (error: unknown) => error instanceof DomainError && error.code === "validation_failed"
  );
});

test("listAssetPerformance forwards its (schema-validated) input unchanged and enriches the raw result with metricDefinitions/freshness (null, since no performanceMetric was requested)", async () => {
  let captured: unknown;
  const fakeResult: FakeListAssetPerformanceResult = {
    assets: [
      {
        assetId: "asset-1",
        assetType: "thumbnail",
        title: "Thumb",
        referenceKind: "url",
        referenceValue: "https://example.com/a.png",
        linkedVideo: {
          videoId: "v1",
          title: "Video One",
          publishedAt: "2026-05-01T20:00:00.000Z",
          lifetimeViewCount: 1000,
          lifetimeLikeCount: 50,
          lifetimeCommentCount: 5,
          durationSeconds: 600,
          lifetimeCountersAsOf: "2026-05-04T00:00:00.000Z",
          ageAlignedPerformanceValue: null,
        },
      },
    ],
    performanceAlignment: null,
    excludedForMissingLink: { unlinked: 0, linkedVideoNotOnChannel: 0 },
    truncated: false,
  };
  const { services } = createFixture({
    listAssetPerformance: async (input) => {
      captured = input;
      return fakeResult;
    },
  });

  const input = { channelId: "chan-1" };
  const result = await services.listAssetPerformance(input);
  assert.deepEqual(captured, input);
  assert.deepEqual(result, { ...fakeResult, metricDefinitions: null, freshness: null });
});

test("listAssetPerformance populates metricDefinitions/freshness when the raw result carries a performanceAlignment", async () => {
  const fakeResult: FakeListAssetPerformanceResult = {
    assets: [],
    performanceAlignment: { metricName: "views", dayOffset: 5 },
    excludedForMissingLink: { unlinked: 0, linkedVideoNotOnChannel: 0 },
    truncated: false,
  };
  const { services } = createFixture({
    listAssetPerformance: async () => fakeResult,
    now: () => new Date("2026-05-04T20:00:00.000Z"),
  });

  const result = await services.listAssetPerformance({
    channelId: "chan-1",
    performanceMetric: "views",
    performanceDayOffset: 5,
    credentialRef: { userId: "u1" },
  });

  assert.ok(result.metricDefinitions);
  assert.equal(result.metricDefinitions![0]?.name, "views");
  assert.equal(result.freshness?.source, "local_collected_data");
  assert.equal(result.freshness?.asOf, "2026-05-04T20:00:00.000Z");
});

test("listAssetPerformance rejects input that fails its own schema (e.g. performanceMetric without performanceDayOffset) before ever calling the dependency", async () => {
  const { services } = createFixture({
    listAssetPerformance: async () => { throw new Error("must not be called"); },
  });

  await assert.rejects(
    () => services.listAssetPerformance({ channelId: "chan-1", performanceMetric: "views", credentialRef: { userId: "u1" } }),
    (error: unknown) => error instanceof DomainError && error.code === "validation_failed"
  );
});

// AC-PROVENANCE-01/02: forwards input unchanged, returns the stored record including the
// changeSetId/channelId/createdAt fields only a stored (not mid-preview) provenance carries.
test("getGenerationProvenance forwards its input unchanged and returns the stored record", async () => {
  let captured: unknown;
  const { services } = createFixture({
    aiLocalizationGetGenerationProvenance: async (input) => {
      captured = input;
      return {
        profileVersion: 3,
        effectiveContext: { toneNotes: "Playful" },
        changeSetId: "cs-1",
        channelId: "UC_A",
        createdAt: "2026-09-24T00:00:00.000Z",
        evidence: null,
        rationale: null,
        createdVia: null,
        agentApiVersion: null,
      };
    },
  });

  const result = await services.getGenerationProvenance({ channelId: "UC_A", changeSetId: "cs-1" });
  assert.deepEqual(captured, { channelId: "UC_A", changeSetId: "cs-1" });
  assert.equal(result?.profileVersion, 3);
  assert.equal(result?.changeSetId, "cs-1");
  assert.equal(result?.createdAt, "2026-09-24T00:00:00.000Z");
});

// AC-PROVENANCE-03: a Change Set with no recorded provenance returns null, never an error or a
// fabricated record.
test("getGenerationProvenance returns null when the underlying core has no provenance for this Change Set", async () => {
  const { services } = createFixture({
    aiLocalizationGetGenerationProvenance: async () => null,
  });

  const result = await services.getGenerationProvenance({ channelId: "UC_A", changeSetId: "cs-no-provenance" });
  assert.equal(result, null);
});

test("listAssets forwards its input unchanged to assetCatalogListAssets", async () => {
  let captured: unknown;
  const { services } = createFixture({
    assetCatalogListAssets: async (input) => {
      captured = input;
      return { assets: [] };
    },
  });

  await services.listAssets({ channelId: "UC_A", videoId: "v1" });
  assert.deepEqual(captured, { channelId: "UC_A", videoId: "v1" });
});

test("getAssetContext forwards its input unchanged to assetCatalogGetAssetContext and returns the result", async () => {
  let captured: unknown;
  const { services } = createFixture({
    assetCatalogGetAssetContext: async (input) => {
      captured = input;
      return {
        assetId: "asset-1",
        channelId: "UC_A",
        assetType: "thumbnail",
        referenceKind: "url",
        referenceValue: "https://example.com/a.png",
        title: null,
        description: null,
        linkedVideoId: null,
        provenance: null,
        createdAt: "2026-09-24T00:00:00.000Z",
      };
    },
  });

  const result = await services.getAssetContext({ channelId: "UC_A", assetId: "asset-1" });
  assert.deepEqual(captured, { channelId: "UC_A", assetId: "asset-1" });
  assert.equal(result.assetId, "asset-1");
});

// AC-ANALYTICS-01/02/03 (slice C, owner spec §9): "Create agent-oriented analytics queries...
// Every result must include metric definitions, period, dimensional filters... data freshness."
test("queryChannelAnalytics forwards input unchanged to getChannelOverview and wraps the result with metric definitions + live-API freshness", async () => {
  let captured: unknown;
  const { services } = createFixture({
    now: () => new Date("2026-09-24T15:00:00.000Z"),
    getChannelOverview: async (input) => {
      captured = input;
      return {
        channelId: "UC_A",
        startDate: "2026-09-01",
        endDate: "2026-09-07",
        previousStartDate: "2026-08-25",
        previousEndDate: "2026-08-31",
        daily: [{ date: "2026-09-01", views: 10, estimatedMinutesWatched: 5, subscribersGained: 1, subscribersLost: 0 }],
        currentTotals: { views: 10, estimatedMinutesWatched: 5, subscribersGained: 1, subscribersLost: 0 },
        previousTotals: { views: 8, estimatedMinutesWatched: 4, subscribersGained: 0, subscribersLost: 1 },
      };
    },
  });

  const result = await services.queryChannelAnalytics({
    credentialRef: { userId: "u1" },
    channelId: "UC_A",
    startDate: "2026-09-01",
    endDate: "2026-09-07",
  });

  // BL-118 (owner decision 2026-10-03: channel analytics from the local database): the agent tool now asks for the stored totals first
  // (`preferLocal`), so the forwarded input gains this one field; the caller's own fields are still forwarded unchanged.
  assert.deepEqual(captured, {
    credentialRef: { userId: "u1" },
    channelId: "UC_A",
    startDate: "2026-09-01",
    endDate: "2026-09-07",
    preferLocal: true,
  });
  assert.deepEqual(result.period, {
    startDate: "2026-09-01",
    endDate: "2026-09-07",
    previousStartDate: "2026-08-25",
    previousEndDate: "2026-08-31",
  });
  // getChannelOverview accepts no dimensional filter beyond period -- always empty (owner spec §9
  // still requires the field to be present, even when there's nothing to report).
  assert.deepEqual(result.filters, {});
  // Independently known (from src/lib/analytics/contracts.ts's own CHANNEL_OVERVIEW_METRIC_NAMES,
  // not derived from this module's own output): exactly these 4 metric names, each with a
  // definition present.
  assert.deepEqual(
    result.metricDefinitions.map((d) => d.name).sort(),
    ["estimatedMinutesWatched", "subscribersGained", "subscribersLost", "views"].sort()
  );
  assert.ok(result.metricDefinitions.every((d) => d.description.length > 0));
  assert.equal(result.freshness.source, "live_youtube_analytics_api");
  assert.equal(result.freshness.asOf, "2026-09-24T15:00:00.000Z");
  assert.deepEqual(result.currentTotals, { views: 10, estimatedMinutesWatched: 5, subscribersGained: 1, subscribersLost: 0 });
  assert.deepEqual(result.daily, [{ date: "2026-09-01", views: 10, estimatedMinutesWatched: 5, subscribersGained: 1, subscribersLost: 0 }]);
});

test("queryChannelAnalytics rejects a missing credentialRef as validation_failed (required, not optional -- see schema's own doc comment)", async () => {
  const { services } = createFixture();

  await assert.rejects(
    () => services.queryChannelAnalytics({ channelId: "UC_A", startDate: "2026-09-01", endDate: "2026-09-07" }),
    (error: unknown) => error instanceof DomainError && error.code === "validation_failed"
  );
});

// Symmetry with the queryChannelAnalytics test above -- this exact same required-credentialRef
// property carries equal safety weight for both functions.
test("queryVideoAnalytics rejects a missing credentialRef as validation_failed (required, not optional -- see schema's own doc comment)", async () => {
  const { services } = createFixture();

  await assert.rejects(
    () => services.queryVideoAnalytics({ channelId: "UC_A" }),
    (error: unknown) => error instanceof DomainError && error.code === "validation_failed"
  );
});

test("queryVideoAnalytics forwards input unchanged to listMetrics and wraps the result with local-read freshness, defaulting metric definitions to the full known list when metricNames is omitted", async () => {
  let captured: unknown;
  const { services } = createFixture({
    now: () => new Date("2026-09-24T15:00:00.000Z"),
    listMetrics: async (input) => {
      captured = input;
      return {
        channelId: "UC_A",
        rows: [{ videoId: "v1", metricDate: "2026-09-01", metricName: "views", metricValue: 42 }],
      };
    },
  });

  const result = await services.queryVideoAnalytics({ credentialRef: { userId: "u1" }, channelId: "UC_A" });

  assert.deepEqual(captured, { credentialRef: { userId: "u1" }, channelId: "UC_A" });
  assert.deepEqual(result.period, { startDate: null, endDate: null });
  assert.deepEqual(result.filters, { videoId: null, metricNames: null });
  // Independently known: src/lib/analytics/contracts.ts's own ANALYTICS_METRIC_NAMES currently
  // has exactly 28 entries -- omitting `metricNames` must describe all of them, not a subset.
  assert.equal(result.metricDefinitions.length, 28);
  assert.equal(result.freshness.source, "local_collected_data");
  // BL-282 (PRD-REQ-0212): each row also carries its video's content format -- null here, the fixture video has no label (unknown).
  assert.deepEqual(result.rows, [{ videoId: "v1", metricDate: "2026-09-01", metricName: "views", metricValue: 42, contentFormat: null }]);
});

test("queryVideoAnalytics with format wide returns one row per video per day with a column per requested metric, rows empty, and does not forward `format` to listMetrics", async () => {
  let captured: unknown;
  const { services } = createFixture({
    listMetrics: async (input) => {
      captured = input;
      return {
        channelId: "UC_A",
        rows: [
          { videoId: "v1", metricDate: "2026-09-02", metricName: "views", metricValue: 4 },
          { videoId: "v1", metricDate: "2026-09-01", metricName: "views", metricValue: 3 },
          { videoId: "v1", metricDate: "2026-09-01", metricName: "estimatedMinutesWatched", metricValue: 10 },
        ],
      };
    },
  });
  const result = await services.queryVideoAnalytics({
    credentialRef: { userId: "u1" },
    channelId: "UC_A",
    metricNames: ["views", "estimatedMinutesWatched"],
    format: "wide",
  });
  assert.deepEqual(captured, { credentialRef: { userId: "u1" }, channelId: "UC_A", metricNames: ["views", "estimatedMinutesWatched"] });
  assert.equal(result.format, "wide");
  assert.deepEqual(result.rows, []);
  assert.deepEqual(result.wideRows, [
    // BL-282: plus the video's content format (no label in this fixture -> null).
    { videoId: "v1", metricDate: "2026-09-01", views: 3, estimatedMinutesWatched: 10, contentFormat: null },
    { videoId: "v1", metricDate: "2026-09-02", views: 4, estimatedMinutesWatched: null, contentFormat: null },
  ]);
});

test("queryVideoAnalytics rejects an unknown format value", async () => {
  const { services } = createFixture();
  await assert.rejects(
    () => services.queryVideoAnalytics({ credentialRef: { userId: "u1" }, channelId: "UC_A", format: "csv" }),
    (error: unknown) => error instanceof DomainError && error.code === "validation_failed"
  );
});

test("queryVideoAnalytics narrows metricDefinitions to exactly the requested metricNames, and never fabricates a definition for an unrecognized name", async () => {
  const { services } = createFixture({
    listMetrics: async () => ({ channelId: "UC_A", rows: [] }),
  });

  const result = await services.queryVideoAnalytics({
    credentialRef: { userId: "u1" },
    channelId: "UC_A",
    metricNames: ["views", "totally_made_up_metric"],
  });

  assert.deepEqual(result.metricDefinitions.map((d) => d.name), ["views", "totally_made_up_metric"]);
  const viewsDefinition = result.metricDefinitions.find((d) => d.name === "views");
  assert.equal(viewsDefinition!.unit, "count");
  const unknownDefinition = result.metricDefinitions.find((d) => d.name === "totally_made_up_metric");
  assert.equal(unknownDefinition!.description, "No definition recorded for this metric name.");
});

// Phase 7 slice G: createContentProposal forwards its input AND callOrigin unchanged to the
// underlying core, returning its result unmodified (this wrapper does no shape transformation).
test("createContentProposal forwards input and callOrigin unchanged to contentProposalCreateContentProposal", async () => {
  let capturedInput: unknown;
  let capturedCallOrigin: unknown;
  const { services } = createFixture({
    contentProposalCreateContentProposal: async (input, callOrigin) => {
      capturedInput = input;
      capturedCallOrigin = callOrigin;
      return {
        proposalId: "proposal-1",
        channelId: "UC_A",
        objective: "Grow",
        topicConcept: null,
        rationale: null,
        evidence: null,
        brief: null,
        referenceVideoIds: null,
        referenceAssetIds: null,
        createdAt: "2026-09-24T00:00:00.000Z",
        createdVia: "mcp",
        agentApiVersion: "0.6.0",
      };
    },
  });

  const result = await services.createContentProposal(
    { channelId: "UC_A", objective: "Grow" },
    { createdVia: "mcp", agentApiVersion: "0.6.0" }
  );

  assert.deepEqual(capturedInput, { channelId: "UC_A", objective: "Grow" });
  assert.deepEqual(capturedCallOrigin, { createdVia: "mcp", agentApiVersion: "0.6.0" });
  assert.equal(result.proposalId, "proposal-1");
  assert.equal(result.createdVia, "mcp");
});

test("listContentProposals forwards its input unchanged to contentProposalListContentProposals", async () => {
  let captured: unknown;
  const { services } = createFixture({
    contentProposalListContentProposals: async (input) => {
      captured = input;
      return { proposals: [] };
    },
  });

  const result = await services.listContentProposals({ channelId: "UC_A" });
  assert.deepEqual(captured, { channelId: "UC_A" });
  assert.deepEqual(result.proposals, []);
});

test("getContentProposal forwards its input unchanged and returns the stored record", async () => {
  let captured: unknown;
  const { services } = createFixture({
    contentProposalGetContentProposal: async (input) => {
      captured = input;
      return {
        proposalId: "proposal-1",
        channelId: "UC_A",
        objective: null,
        topicConcept: null,
        rationale: null,
        evidence: null,
        brief: null,
        referenceVideoIds: null,
        referenceAssetIds: null,
        createdAt: "2026-09-24T00:00:00.000Z",
        createdVia: "web_ui",
        agentApiVersion: null,
      };
    },
  });

  const result = await services.getContentProposal({ channelId: "UC_A", proposalId: "proposal-1" });
  assert.deepEqual(captured, { channelId: "UC_A", proposalId: "proposal-1" });
  assert.equal(result.proposalId, "proposal-1");
});

// Phase 7 slice G2: registerExternalArtifact forwards input AND callOrigin unchanged.
test("registerExternalArtifact forwards input and callOrigin unchanged to contentProposalRegisterExternalArtifact", async () => {
  let capturedInput: unknown;
  let capturedCallOrigin: unknown;
  const { services } = createFixture({
    contentProposalRegisterExternalArtifact: async (input, callOrigin) => {
      capturedInput = input;
      capturedCallOrigin = callOrigin;
      return {
        linkId: "link-1",
        proposalId: "proposal-1",
        channelId: "UC_A",
        asset: {
          assetId: "asset-1",
          channelId: "UC_A",
          assetType: "thumbnail",
          referenceKind: "url",
          referenceValue: "https://example.com/a.png",
          title: null,
          description: null,
          linkedVideoId: null,
          provenance: null,
          createdAt: "2026-09-24T00:00:00.000Z",
        },
        createdAt: "2026-09-24T00:00:00.000Z",
        createdVia: "mcp",
        agentApiVersion: "0.7.0",
      };
    },
  });

  const result = await services.registerExternalArtifact(
    { channelId: "UC_A", proposalId: "proposal-1", assetType: "thumbnail", referenceKind: "url", referenceValue: "https://example.com/a.png" },
    { createdVia: "mcp", agentApiVersion: "0.7.0" }
  );

  assert.deepEqual(capturedInput, {
    channelId: "UC_A",
    proposalId: "proposal-1",
    assetType: "thumbnail",
    referenceKind: "url",
    referenceValue: "https://example.com/a.png",
  });
  assert.deepEqual(capturedCallOrigin, { createdVia: "mcp", agentApiVersion: "0.7.0" });
  assert.equal(result.linkId, "link-1");
});

test("listProposalArtifacts forwards its input unchanged to contentProposalListProposalArtifacts", async () => {
  let captured: unknown;
  const { services } = createFixture({
    contentProposalListProposalArtifacts: async (input) => {
      captured = input;
      return { artifacts: [] };
    },
  });

  const result = await services.listProposalArtifacts({ channelId: "UC_A", proposalId: "proposal-1" });
  assert.deepEqual(captured, { channelId: "UC_A", proposalId: "proposal-1" });
  assert.deepEqual(result.artifacts, []);
});

// Phase 12 (owner decision D2): in a channel-bound agent session the global operations-workspace
// capabilities are never listed; the operator still sees them.
test("getSystemCapabilities hides operations_workspace capabilities inside an agent session only", async () => {
  const operator = createFixture();
  assert.ok((await operator.services.getSystemCapabilities({})).capabilities.some((c) => c.domain === "operations_workspace"));
  const agent = createFixture({ isAgentSession: () => true });
  const capabilities = (await agent.services.getSystemCapabilities({})).capabilities;
  assert.equal(capabilities.some((c) => c.domain === "operations_workspace"), false);
  assert.ok(capabilities.some((c) => c.id === "channel_workspace.get_channel_workspace"));
});

// Phase 13 slice 13.7 / review round 10: the agent surface carries the view-counting discontinuity flag.
test("queryChannelAnalytics passes through viewCountingChangeInComparison from the analytics overview", async () => {
  for (const flag of [true, false]) {
    const { services } = createFixture({
      getChannelOverview: async () => ({
        channelId: "UC_A",
        startDate: "2026-08-31",
        endDate: "2026-09-06",
        previousStartDate: "2026-08-24",
        previousEndDate: "2026-08-30",
        daily: [],
        currentTotals: { views: 1, estimatedMinutesWatched: 1, subscribersGained: 0, subscribersLost: 0 },
        previousTotals: { views: 1, estimatedMinutesWatched: 1, subscribersGained: 0, subscribersLost: 0 },
        viewCountingChangeInComparison: flag,
      }),
    } as never);
    const result = await services.queryChannelAnalytics({
      credentialRef: { userId: "u1" },
      channelId: "UC_A",
      startDate: "2026-08-31",
      endDate: "2026-09-06",
    });
    assert.equal(result.viewCountingChangeInComparison, flag);
  }
});

// BL-178 (FO-REQ-0022 item 3; PROJECT_SPEC §14 2026-10-12): agents read the channel's language baseline and the videos whose own
// language fields differ from it. Expected values by hand: a field is compared only when the baseline sets it, case does not
// matter (EN = en), a missing value counts as a deviation once a baseline exists.
test("BL-178: getChannelContext lists the channel's language baseline and the videos that deviate from it", async () => {
  const { services } = createFixture({
    channels: { UC_A: { channelId: "UC_A", title: "Tropico Jazz", lastSyncedAt: null } },
    videosByChannel: {
      UC_A: [
        fakeVideo({ videoId: "v1" }),
        fakeVideo({ videoId: "v2", defaultLanguage: "es" }),
        fakeVideo({ videoId: "v3", defaultAudioLanguage: "en-US" }),
        fakeVideo({ videoId: "v4", defaultLanguage: "EN" }),
        fakeVideo({ videoId: "v5", defaultLanguage: null }),
      ],
    },
    languageBaselineByChannel: { UC_A: { defaultLanguage: "en", defaultAudioLanguage: "en" } },
  });
  const result = await services.getChannelContext({ channelId: "UC_A" });
  assert.deepEqual(result.languageBaseline, { defaultLanguage: "en", defaultAudioLanguage: "en" });
  assert.deepEqual(result.languageDeviations, [
    { videoId: "v2", defaultLanguage: "es", defaultAudioLanguage: "en" },
    { videoId: "v3", defaultLanguage: "en", defaultAudioLanguage: "en-US" },
    { videoId: "v5", defaultLanguage: null, defaultAudioLanguage: "en" },
  ]);
});

test("BL-178: without a baseline the context says so (null) and lists no deviations", async () => {
  const { services } = createFixture({
    channels: { UC_A: { channelId: "UC_A", title: "T", lastSyncedAt: null } },
    videosByChannel: { UC_A: [fakeVideo({ videoId: "v2", defaultLanguage: "es" })] },
  });
  const result = await services.getChannelContext({ channelId: "UC_A" });
  assert.equal(result.languageBaseline, null);
  assert.deepEqual(result.languageDeviations, []);
});

// BL-178 part C (LOCALIZATION_BASELINE_PLAN §3.3 C2: "Agents: agent_get_channel_context gets missingTranslations (counts plus
// video ids)"): the same list the Languages badge counts, passed through as counts and ids only.
test("BL-178 C: getChannelContext carries the videos missing a tracked language, as counts and video ids", async () => {
  const { services } = createFixture({
    channels: { UC_A: { channelId: "UC_A", title: "Tropico Jazz", lastSyncedAt: null } },
    videosByChannel: { UC_A: [fakeVideo({ videoId: "v1" }), fakeVideo({ videoId: "v2" })] },
    translationAlertsByChannel: { UC_A: { byLanguage: { es: 2, "pt-BR": 1 }, videos: [{ videoId: "v1", missingLanguages: ["es", "pt-BR"] }, { videoId: "v2", missingLanguages: ["es"] }] } },
  });
  const result = await services.getChannelContext({ channelId: "UC_A" });
  assert.deepEqual(result.missingTranslations, {
    videoCount: 2,
    byLanguage: { es: 2, "pt-BR": 1 },
    videos: [
      { videoId: "v1", missingLanguages: ["es", "pt-BR"] },
      { videoId: "v2", missingLanguages: ["es"] },
    ],
  });
});

// ---- BL-282: contentFormat filter and byFormat (ANALYTICS_BY_FORMAT_PLAN.md §5 criteria 4-6, 9). Values by hand from the plan. ------------

const FORMAT_ROWS = [
  { metricDate: "2026-09-10", contentTypeRaw: "shorts", metricName: "views", metricValue: 600 },
  { metricDate: "2026-09-11", contentTypeRaw: "shorts", metricName: "views", metricValue: 400 },
  { metricDate: "2026-09-11", contentTypeRaw: "videoOnDemand", metricName: "views", metricValue: 400 },
  { metricDate: "2026-09-11", contentTypeRaw: "creatorContentTypeUnspecified", metricName: "views", metricValue: 5 },
  { metricDate: "2026-09-11", contentTypeRaw: "creatorContentTypeUnspecified", metricName: "subscribersGained", metricValue: 2 },
  { metricDate: "2026-08-30", contentTypeRaw: "shorts", metricName: "views", metricValue: 70 },
];
const FQ = { credentialRef: { userId: "u1" }, channelId: "UC_A", startDate: "2026-09-10", endDate: "2026-09-11" };

function formatOverview(over: Partial<ChannelFormatOverview> = {}): ChannelFormatOverview {
  const previous = bucketFormatRows(FORMAT_ROWS, "2026-09-08", "2026-09-09");
  return {
    status: "ok",
    reason: null,
    source: "local",
    previousStartDate: "2026-09-08",
    previousEndDate: "2026-09-09",
    collectedAt: "2026-09-20T09:00:00.000Z",
    coveredRanges: [{ startDate: "2026-08-01", endDate: "2026-09-11" }],
    current: bucketFormatRows(FORMAT_ROWS, "2026-09-10", "2026-09-11"),
    previous: { shorts: previous.shorts.totals, live: previous.live.totals, regular: previous.regular.totals, unknown: previous.unknown.totals },
    unknownFormatVideos: 3,
    ...over,
  };
}

function formatFixture(formats: ChannelFormatOverview | (() => Promise<ChannelFormatOverview>), overviewSource: "local" | "live" = "local") {
  const overviewCalls: unknown[] = [];
  const formatCalls: Array<Record<string, unknown>> = [];
  const { services } = createFixture({
    now: () => new Date("2026-09-20T12:00:00.000Z"),
    channels: { UC_A: { channelId: "UC_A", title: "T", lastSyncedAt: null, publishedAt: "2026-01-01T00:00:00Z" } },
    getChannelOverview: async (input) => {
      overviewCalls.push(input);
      return {
        channelId: "UC_A",
        startDate: "2026-09-10",
        endDate: "2026-09-11",
        previousStartDate: "2026-09-08",
        previousEndDate: "2026-09-09",
        daily: [
          { date: "2026-09-10", views: 600, estimatedMinutesWatched: 0, subscribersGained: 0, subscribersLost: 0 },
          { date: "2026-09-11", views: 805, estimatedMinutesWatched: 0, subscribersGained: 2, subscribersLost: 0 },
        ],
        currentTotals: { views: 1405, estimatedMinutesWatched: 0, subscribersGained: 2, subscribersLost: 0 },
        previousTotals: { views: 0, estimatedMinutesWatched: 0, subscribersGained: 0, subscribersLost: 0 },
        source: overviewSource,
        collectedAt: "2026-09-20T10:00:00.000Z",
      } as unknown as FakeChannelOverview;
    },
    getChannelFormatOverview: async (input) => {
      formatCalls.push(input as Record<string, unknown>);
      return typeof formats === "function" ? formats() : formats;
    },
  });
  return { services, overviewCalls, formatCalls };
}

test("BL-282 AC4/AC5: without contentFormat -- labelled all-formats totals plus byFormat shorts 1000 / regular 400 / live 0 / unknown 5, adding up to 1405", async () => {
  const { services, formatCalls } = formatFixture(formatOverview());
  const result = await services.queryChannelAnalytics(FQ);
  assert.equal(result.totalsScope, "all_formats");
  assert.equal(result.currentTotals.views, 1405);
  assert.equal(result.byFormat?.shorts.currentTotals.views, 1000);
  assert.equal(result.byFormat?.regular.currentTotals.views, 400);
  assert.equal(result.byFormat?.live.currentTotals.views, 0);
  assert.equal(result.byFormat?.unknown.currentTotals.views, 5);
  assert.equal(result.byFormat?.unknown.currentTotals.subscribersGained, 2);
  const sum = (["shorts", "live", "regular", "unknown"] as const).reduce((total, bucket) => total + result.byFormat![bucket].currentTotals.views, 0);
  assert.equal(sum, result.currentTotals.views);
  assert.equal(result.unknownFormatVideos, 3);
  assert.equal(result.formatCoverage?.status, "ok");
  assert.deepEqual(result.filters, {});
  // A local all-formats answer never allows a live per-format read.
  assert.equal(formatCalls[0].allowLive, false);
  assert.equal(formatCalls[0].preferLocal, true);
});

test("BL-282 AC5: contentFormat shorts returns only the Shorts rows and totals (1000), never the mixed 1405, and does not read the all-formats overview", async () => {
  const { services, overviewCalls, formatCalls } = formatFixture(formatOverview());
  const result = await services.queryChannelAnalytics({ ...FQ, contentFormat: "shorts" });
  assert.equal(result.totalsScope, "shorts");
  assert.deepEqual(result.filters, { contentFormat: "shorts" });
  assert.equal(result.currentTotals.views, 1000);
  assert.deepEqual(result.daily.map((d) => [d.date, d.views]), [["2026-09-10", 600], ["2026-09-11", 400]]);
  assert.equal(result.byFormat, null);
  assert.equal(overviewCalls.length, 0);
  assert.equal(formatCalls[0].allowLive, true);
  // A local per-format answer says when those days were read, not "now".
  assert.equal(result.freshness.source, "local_collected_data");
  assert.equal(result.freshness.asOf, "2026-09-20T09:00:00.000Z");
});

test("BL-282 AC5: contentFormat 'video' is not a value -> input validation error, nothing read", async () => {
  const { services, overviewCalls, formatCalls } = formatFixture(formatOverview());
  await assert.rejects(() => services.queryChannelAnalytics({ ...FQ, contentFormat: "video" }), (error: unknown) => (error as { code?: string }).code === "validation_failed");
  assert.equal(overviewCalls.length + formatCalls.length, 0);
});

test("BL-282 AC6: a music channel with only regular videos -- regular equals the old views; shorts and live present with zeros; channel-page subscribers in unknown", async () => {
  const rows = [
    { metricDate: "2026-09-10", contentTypeRaw: "videoOnDemand", metricName: "views", metricValue: 600 },
    { metricDate: "2026-09-11", contentTypeRaw: "videoOnDemand", metricName: "views", metricValue: 805 },
    { metricDate: "2026-09-11", contentTypeRaw: "creatorContentTypeUnspecified", metricName: "subscribersGained", metricValue: 2 },
  ];
  const { services } = formatFixture(formatOverview({ current: bucketFormatRows(rows, "2026-09-10", "2026-09-11"), unknownFormatVideos: 0 }));
  const result = await services.queryChannelAnalytics(FQ);
  assert.equal(result.byFormat?.regular.currentTotals.views, result.currentTotals.views);
  assert.deepEqual(result.byFormat?.shorts.currentTotals, { views: 0, estimatedMinutesWatched: 0, subscribersGained: 0, subscribersLost: 0 });
  assert.deepEqual(result.byFormat?.live.currentTotals, { views: 0, estimatedMinutesWatched: 0, subscribersGained: 0, subscribersLost: 0 });
  assert.equal(result.byFormat!.regular.currentTotals.subscribersGained + result.byFormat!.unknown.currentTotals.subscribersGained, result.currentTotals.subscribersGained);
  assert.equal(result.unknownFormatVideos, 0);
});

test("BL-282 AC6/AC9: days not collected per format -> byFormat null with the reason, never zeros; the all-formats answer is unchanged; with contentFormat it is an error", async () => {
  const unavailable = formatOverview({ status: "unavailable", reason: "partially_collected", source: null, current: null, previous: null, coveredRanges: [{ startDate: "2026-09-11", endDate: "2026-09-11" }] });
  const { services } = formatFixture(unavailable);
  const result = await services.queryChannelAnalytics(FQ);
  assert.equal(result.byFormat, null);
  assert.deepEqual(result.formatCoverage, { status: "unavailable", reason: "partially_collected", source: null, coveredRanges: [{ startDate: "2026-09-11", endDate: "2026-09-11" }] });
  assert.equal(result.currentTotals.views, 1405);
  await assert.rejects(
    () => formatFixture(unavailable).services.queryChannelAnalytics({ ...FQ, contentFormat: "regular" }),
    (error: unknown) => (error as { code?: string }).code === "content_format_unavailable"
  );
});

test("BL-282: a live all-formats answer (refresh) allows the one live per-format read", async () => {
  const { services, formatCalls } = formatFixture(formatOverview({ source: "live" }), "live");
  const result = await services.queryChannelAnalytics({ ...FQ, refresh: true });
  assert.equal(formatCalls[0].allowLive, true);
  assert.equal(formatCalls[0].preferLocal, false);
  assert.equal(result.formatCoverage?.source, "live_youtube_analytics_api");
});

// BL-282 criterion 11: the metadata section carries the video's content format, null when unknown; another channel's video is still rejected.
test("BL-282: getVideoContext metadata carries contentFormat (null when unknown); another channel's video is rejected whatever its format", async () => {
  const { services } = createFixture({
    videosByChannel: {
      UC_A: [fakeVideo({ videoId: "v1", contentFormat: "live" } as never), fakeVideo({ videoId: "v2" })],
      UC_B: [fakeVideo({ videoId: "b1", channelId: "UC_B", contentFormat: "shorts" } as never)],
    },
  });
  assert.equal((await services.getVideoContext({ channelId: "UC_A", videoId: "v1", include: ["metadata"] })).metadata!.contentFormat, "live");
  assert.equal((await services.getVideoContext({ channelId: "UC_A", videoId: "v2", include: ["metadata"] })).metadata!.contentFormat, null);
  await assert.rejects(() => services.getVideoContext({ channelId: "UC_A", videoId: "b1", include: ["metadata"] }));
});

// BL-282 (ANALYTICS_BY_FORMAT_PLAN.md §5 criterion 5 for per-video rows, by hand): rows carry their video's format; byFormat sums only the
// additive counts per format (averages never); contentFormat keeps one format; a video not in this copy is unknown.
test("BL-282: queryVideoAnalytics -- contentFormat on rows, byFormat without a filter (counts summed, averages not), a filter keeps one format", async () => {
  const rows = [
    { videoId: "s1", metricDate: "2026-09-01", metricName: "views", metricValue: 900 },
    { videoId: "s1", metricDate: "2026-09-01", metricName: "averageViewPercentage", metricValue: 80 },
    { videoId: "r1", metricDate: "2026-09-01", metricName: "views", metricValue: 40 },
    { videoId: "gone", metricDate: "2026-09-01", metricName: "views", metricValue: 5 },
  ];
  const fixture = () =>
    createFixture({
      videosByChannel: { UC_A: [fakeVideo({ videoId: "s1", contentFormat: "shorts" } as never), fakeVideo({ videoId: "r1", contentFormat: "regular" } as never)] },
      listMetrics: async () => ({ channelId: "UC_A", rows }),
    }).services;
  const all = await fixture().queryVideoAnalytics({ credentialRef: { userId: "u1" }, channelId: "UC_A" });
  assert.deepEqual(all.rows.map((r) => [r.videoId, r.contentFormat]), [["s1", "shorts"], ["s1", "shorts"], ["r1", "regular"], ["gone", null]]);
  assert.deepEqual(all.byFormat?.shorts, { videos: 1, totals: { views: 900 } });
  assert.deepEqual(all.byFormat?.regular, { videos: 1, totals: { views: 40 } });
  assert.deepEqual(all.byFormat?.live, { videos: 0, totals: {} });
  assert.deepEqual(all.byFormat?.unknown, { videos: 1, totals: { views: 5 } });
  assert.equal(all.unknownFormatVideos, 1);

  const shorts = await fixture().queryVideoAnalytics({ credentialRef: { userId: "u1" }, channelId: "UC_A", contentFormat: "shorts" });
  assert.deepEqual(shorts.rows.map((r) => r.videoId), ["s1", "s1"]);
  assert.equal(shorts.byFormat, undefined);
  assert.deepEqual(shorts.filters, { videoId: null, metricNames: null, contentFormat: "shorts" });
  await assert.rejects(() => fixture().queryVideoAnalytics({ credentialRef: { userId: "u1" }, channelId: "UC_A", contentFormat: "video" }), (error: unknown) => error instanceof DomainError && error.code === "validation_failed");
});

// Review of stage 1 (should-fix 1, minor 4, minor 6), from the requirement "unknown is counted, never guessed": unknowns are counted over
// the rows BEFORE the filter; the label read is the shared videoId -> format map (deleted videos included); under a filter a failed
// label read is content_format_unavailable, without one the rows stand without byFormat.
test("review: queryVideoAnalytics -- nothing labelled + contentFormat shorts reports the unknown videos; the shared label map is used; a failed read", async () => {
  const rows = [
    { videoId: "a", metricDate: "2026-09-01", metricName: "views", metricValue: 9 },
    { videoId: "b", metricDate: "2026-09-01", metricName: "views", metricValue: 4 },
    { videoId: "deleted", metricDate: "2026-09-01", metricName: "views", metricValue: 2 },
  ];
  const withLabels = (labels: () => Promise<ReadonlyMap<string, "shorts" | "live" | "regular" | null>>) =>
    createFixture({ listMetrics: async () => ({ channelId: "UC_A", rows }), listVideoContentFormats: labels }).services;
  // Right after release: nothing labelled. The Shorts answer is empty and says 3 videos have no format yet.
  const empty = await withLabels(async () => new Map([["a", null], ["b", null]])).queryVideoAnalytics({ credentialRef: { userId: "u1" }, channelId: "UC_A", contentFormat: "shorts" });
  assert.deepEqual(empty.rows, []);
  assert.equal(empty.unknownFormatVideos, 3);
  // A deleted video still has its stored label in the shared map: it lands in its own bucket, as in Reach.
  const labelled = await withLabels(async () => new Map([["a", "shorts"], ["b", null], ["deleted", "regular"]])).queryVideoAnalytics({ credentialRef: { userId: "u1" }, channelId: "UC_A" });
  assert.deepEqual(labelled.byFormat?.regular, { videos: 1, totals: { views: 2 } });
  assert.equal(labelled.unknownFormatVideos, 1);
  const failing = () => withLabels(async () => { throw new Error("SQLITE_BUSY"); });
  await assert.rejects(
    () => failing().queryVideoAnalytics({ credentialRef: { userId: "u1" }, channelId: "UC_A", contentFormat: "regular" }),
    (error: unknown) => error instanceof DomainError && error.code === "content_format_unavailable"
  );
  const unfiltered = await failing().queryVideoAnalytics({ credentialRef: { userId: "u1" }, channelId: "UC_A" });
  assert.equal(unfiltered.rows.length, 3);
  assert.equal(unfiltered.byFormat, undefined);
});

// Review of stage 1 (minor 3, coordinator decision): a filtered query keeps the live fallback when stored per-format days do not cover the
// period; a live read refused for a known reason passes its own code through instead of a generic failure.
test("review: contentFormat with the live per-format read refused -> analytics_reads_disabled / youtube_quota_exceeded passed through", async () => {
  for (const code of ["analytics_reads_disabled", "youtube_quota_exceeded"] as const) {
    const calls: unknown[] = [];
    const { services } = createFixture({
      getChannelFormatOverview: async (input) => {
        calls.push(input);
        return {
          status: "unavailable",
          reason: "query_failed",
          errorCode: code,
          errorMessage: "refused (test)",
          source: null,
          previousStartDate: "2026-08-01",
          previousEndDate: "2026-08-31",
          collectedAt: null,
          coveredRanges: [],
          current: null,
          previous: null,
          unknownFormatVideos: 0,
        };
      },
    });
    await assert.rejects(
      () => services.queryChannelAnalytics({ credentialRef: { userId: "u1" }, channelId: "UC_A", startDate: "2026-09-01", endDate: "2026-09-30", contentFormat: "shorts" }),
      (error: unknown) => error instanceof DomainError && error.code === code
    );
    // The live fallback stays allowed for a filtered query.
    assert.equal((calls[0] as { allowLive?: boolean }).allowLive, true);
  }
});
