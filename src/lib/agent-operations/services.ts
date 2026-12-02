import {
  AGENT_API_VERSION,
  AGENT_DATA_DOMAINS,
  DomainError,
  GRANTED_PERMISSIONS,
  PERMISSION_CLASSES,
  PLANNED_FUTURE_CAPABILITIES,
  type AgentCapabilityDescriptor,
  type ChannelAnalyticsContext,
  type ChannelContext,
  type MetricDefinition,
  type SystemCapabilities,
  type VideoAnalyticsContext,
  type VideoContext,
  type VideoContextSection,
} from "./contracts";
import { sameLanguage } from "@/lib/shared-language-baseline";
import {
  ALL_VIDEO_CONTEXT_SECTIONS,
  channelAnalyticsContextOutputSchema,
  channelContextOutputSchema,
  createContentProposalInputSchema,
  createContentProposalOutputSchema,
  getAssetContextInputSchema,
  getAssetContextOutputSchema,
  getChannelContextInputSchema,
  getContentProposalInputSchema,
  getContentProposalOutputSchema,
  getGenerationProvenanceInputSchema,
  getGenerationProvenanceOutputSchema,
  getSystemCapabilitiesInputSchema,
  getVideoContextInputSchema,
  listAssetsInputSchema,
  listAssetsOutputSchema,
  listContentProposalsInputSchema,
  listContentProposalsOutputSchema,
  listProposalArtifactsInputSchema,
  listProposalArtifactsOutputSchema,
  operationsWorkspaceGetFileInputSchema,
  operationsWorkspaceGetFileOutputSchema,
  operationsWorkspaceListFilesInputSchema,
  operationsWorkspaceListFilesOutputSchema,
  findComparableVideosContextOutputSchema,
  findComparableVideosInputSchema,
  listAssetPerformanceContextOutputSchema,
  listAssetPerformanceInputSchema,
  parseWithSchema,
  queryChannelAnalyticsInputSchema,
  queryVideoAnalyticsInputSchema,
  registerExternalArtifactInputSchema,
  registerExternalArtifactOutputSchema,
  systemCapabilitiesOutputSchema,
  videoAnalyticsContextOutputSchema,
  videoContextOutputSchema,
} from "./schemas";
import { toWideMetricRows } from "./wide-rows";
import { ANALYTICS_METRIC_NAMES, CHANNEL_OVERVIEW_METRIC_NAMES } from "@/lib/analytics";
import type { CreativeAsset } from "@/lib/asset-catalog";
import type { StoredGenerationProvenance } from "@/lib/ai-localization/contracts";
import type { ContentProposal, ProposalArtifactLink } from "@/lib/content-proposals";
import type { CreatedVia } from "@/lib/shared-provenance";
import { bucketDailyRows, describePreviousPeriod } from "@/lib/analytics/granularity";
import type { ChannelFormatOverview } from "@/lib/analytics/content-format-overview";
import { rangesStraddleViewCountingChange } from "@/lib/youtube-quota";
import { CONTENT_FORMAT_BUCKETS, bucketOf, matchesContentFormat } from "@/lib/content-format";
import type { OperationsWorkspaceFileResult, OperationsWorkspaceListResult } from "@/lib/operations-instructions";
import type { FindComparableVideosResult } from "@/lib/comparable-content";
import type { ListAssetPerformanceResult } from "@/lib/asset-performance";
import type { FindComparableVideosContext, ListAssetPerformanceContext } from "./schemas";

/**
 * One entry per capability actually implemented and reachable today -- either a new function this
 * module itself implements, or an already-existing, already-shipped tool from another module
 * (e.g. the `localization_draft.*`/`channel_context.list_channels`/etc. entries below, which
 * describe pre-existing `ai_localization_*`/`channel_*` tools, not new functions). A capability's
 * `domain` label groups it by subject matter for a caller scanning what's available; it does not
 * imply which slice of this phase "owns" or introduced the underlying tool.
 *
 * This is the literal, human-maintained inventory `get_capabilities` reports -- not derived from
 * `src/mcp/server.ts`'s tool registry, since not every capability necessarily has (or needs) an
 * MCP tool vs. an HTTP-only route.
 */
const AGENT_CAPABILITIES: AgentCapabilityDescriptor[] = [
  {
    id: "system.get_capabilities",
    mcpTools: ["agent_get_capabilities"],
    domain: "system",
    permission: "READ",
    description:
      "Report this instance's product/agent-API version, implemented capabilities, data domains, the permission model, and current local schema version.",
  },
  {
    id: "channel_context.get_channel_context",
    mcpTools: ["agent_get_channel_context"],
    domain: "channel_context",
    permission: "READ",
    description:
      "Read-only channel context: title, sync status, synced video count, editorial profile, and tracked languages. Requires channelId to be the caller's currently-active channel.",
  },
  {
    id: "video_context.get_video_context",
    mcpTools: ["agent_get_video_context"],
    domain: "video_context",
    permission: "READ",
    description:
      "Task-oriented, section-selectable video context (metadata and/or existing localizations). Requires channelId to be the caller's currently-active channel.",
  },
  {
    id: "video_context.query_video_comments",
    mcpTools: ["agent_get_video_comments"],
    domain: "video_context",
    permission: "READ",
    description:
      "The newest top-level comments of the channel's own videos as stored by YT Manager (BL-171): text, times, likes, reply count and whether the channel itself wrote it -- no author data. Read once a day for videos whose comment count changed, and weekly; kept at most 30 days (YouTube API policy). A LOCAL read, never a live YouTube call. Requires channelId to be the caller's currently-active channel.",
  },
  // Owner spec §28 ("Map tools to actual existing capabilities. Prefer fewer coherent tools over
  // dozens of thin wrappers"): these four are NOT new functions -- they are the already-
  // implemented, already-MCP/CLI-exposed `channel_list`/`channel_video_list`/
  // `ai_localization_generate`/`ai_localization_create_change_set` tools (`src/mcp/server.ts`),
  // registered here so `get_capabilities` actually reports what an agent can reach through this
  // application, not just what this module itself implements.
  {
    id: "channel_context.list_channels",
    mcpTools: ["channel_list"],
    domain: "channel_context",
    permission: "READ",
    description:
      "List every locally synchronized channel this identity has access to. Implemented as the pre-existing `channel_list` MCP tool/`channel list` CLI command (`src/lib/channel-sync/`), not a new function -- registered here for capability-discovery completeness.",
  },
  {
    id: "video_context.list_videos",
    mcpTools: ["channel_video_list"],
    domain: "video_context",
    permission: "READ",
    description:
      "List synchronized videos for a channel, with existing localization languages. Implemented as the pre-existing `channel_video_list` MCP tool/`channel video-list` CLI command (`src/lib/channel-sync/`), not a new function -- registered here for capability-discovery completeness.",
  },
  {
    id: "localization_draft.create_localization_proposals",
    mcpTools: ["ai_localization_generate"],
    domain: "localization_draft",
    permission: "DRAFT",
    description:
      "Generate candidate title/description proposals for one or more (video, target language) pairs. Persists nothing. Implemented as the pre-existing `ai_localization_generate` MCP tool/`ai-localization generate` CLI command (`src/lib/ai-localization/`), not a new function -- registered here for capability-discovery completeness.",
  },
  {
    id: "localization_draft.create_change_set_from_agent_proposals",
    mcpTools: ["ai_localization_create_change_set"],
    domain: "localization_draft",
    permission: "DRAFT",
    description:
      "Persist a reviewed set of localization proposals as a new Change Set, every Change starting `approvalStatus: \"pending\"` -- no code path anywhere can mark an agent-authored proposal already-approved (AGENTS.md §G). Optionally accepts `evidence` (external research/comparable-video citations, owner spec §13) and `rationale` (owner spec §12), recorded once per Change Set (not per proposal) on its provenance record -- never independently verified by this server. Implemented as the pre-existing `ai_localization_create_change_set` MCP tool/`ai-localization create-change-set` CLI command (`src/lib/ai-localization/`), not a new function -- registered here for capability-discovery completeness.",
  },
  {
    id: "localization_draft.get_generation_provenance",
    mcpTools: ["agent_get_generation_provenance"],
    domain: "localization_draft",
    permission: "READ",
    description:
      "Read back the provenance recorded for a localization Change Set at creation time (editorial-profile version, effective context, evidence, rationale, changeSetId/channelId, creation time). Every ai_localization Change Set now gets a provenance row unconditionally; `null` therefore means the Change Set itself never went through this path (an XLSX-import or deletion-source Change Set), or the changeSetId is nonexistent, or it belongs to another channel (none of these are distinguishable from each other). `profileVersion`/`effectiveContext`/`evidence`/`rationale` were supplied by the CALLER when creating the Change Set (not independently attested by this server) -- do not treat them as server-verified fact; each is `null` on the row itself when the caller supplied nothing. `createdVia`/`agentApiVersion` (owner spec §22) ARE server-stamped, never caller-supplied: `\"mcp\"` with the real agent API version for a Change Set created through this MCP surface, `\"cli\"`/null for the CLI, `\"web_ui\"`/null for the Web UI's own \"Generate with AI\", and null/null only for a row created before this field existed. Requires channelId to be the caller's currently-active channel and changeSetId to actually belong to it.",
  },
  {
    id: "analytics.query_channel_analytics",
    mcpTools: ["agent_query_channel_analytics", "analytics_overview"],
    domain: "analytics",
    permission: "READ",
    description:
      "Agent-oriented channel-level analytics for a date range (views, watch time, subscriber deltas), with explicit metric definitions and data freshness. Answers from the channel totals this app collects and stores locally when they cover the range (no live call, no quota; `freshness.source` says which), and falls back to a live YouTube Analytics API read otherwise; pass `refresh: true` to force the live read. `granularity` day (default) / week (Monday-Sunday) / month returns daily rows or summed buckets. `previousTotals` is null (not zero) when the comparison period ended before the channel was created (`previousPeriod` says why); `channelStartDate` is the channel's creation date. Requires channelId to be the caller's currently-active channel.",
  },
  {
    id: "analytics.query_channel_breakdown",
    mcpTools: ["agent_query_channel_breakdown"],
    domain: "analytics",
    permission: "READ",
    description:
      "Channel-level breakdown for a date range: traffic sources, devices, age/gender, geography, subscribed status or content format (the same breakdown the Content tab shows), with raw API values and readable labels. A LIVE YouTube Analytics API read that counts against that API's quota (1 unit) -- there is no locally stored copy. Requires channelId to be the caller's currently-active channel.",
  },
  {
    id: "analytics.query_channel_reach",
    mcpTools: ["agent_query_channel_reach"],
    domain: "analytics",
    permission: "READ",
    description:
      "Thumbnail impressions and click-through rate (CTR) per video per day for a date range, from YouTube's Reporting API Reach report that this app downloads and stores locally -- a LOCAL read, no live YouTube call. Neither metric is available from the Analytics API. Returns `state` (`no_job` / `waiting_for_first_report` / `ready`) so an empty result is never mistaken for zero, plus daily points, per-video totals and impressions-weighted totals; the first report file arrives up to 48 hours after the subscription is created, and data only exists from the day Google started producing files.",
  },
  {
    id: "analytics.query_reporting_status",
    mcpTools: ["agent_get_reporting_status"],
    domain: "analytics",
    permission: "READ",
    description:
      "The YouTube Reporting API jobs and report files this app holds for the channel (BL-181): Reach, basic user activity and traffic sources, each with its last sync attempt, imported file count, files and each file's lag after its Pacific day ended, plus the first file per day. A LOCAL read, no live YouTube call. Requires channelId to be the caller's currently-active channel.",
  },
  {
    id: "analytics.query_reporting_traffic_sources",
    mcpTools: ["agent_get_reporting_traffic_sources"],
    domain: "analytics",
    permission: "READ",
    description:
      "Views and watch time by traffic source per day from the stored YouTube Reporting API traffic-source report (BL-181): the channel's videos summed per day and source code, or one video's, with the file each day comes from and its lag. A LOCAL read, no live YouTube call. Requires channelId to be the caller's currently-active channel.",
  },
  {
    id: "video_context.query_publishing_calendar",
    mcpTools: ["agent_get_publishing_calendar"],
    domain: "video_context",
    permission: "READ",
    description:
      "The channel's publishing calendar from the synced copy (BL-182): published, scheduled and overdue videos of the past and next 14 days, private uploads without a date, how far ahead the channel is covered (and whether that is under 7 days) and the days without a video; this computer's release packages and uploads (since 3.20.0 each upload says whether it was queued automatically -- private, no date -- with progressPercent and finishedAt). A LOCAL read; uploading and scheduling stay with the owner in the Web UI. Requires channelId to be the caller's currently-active channel.",
  },
  {
    id: "analytics.query_video_milestones",
    mcpTools: ["agent_get_video_milestones"],
    domain: "analytics",
    permission: "READ",
    description:
      "The stored day-7 and day-28 milestones of the channel's own videos (BL-166): per milestone its window (publish date .. +6 / +27, Pacific), status (collected / retry / failed), the window totals (views, watch minutes, average view duration and percentage) and the audience-retention curve (up to 100 points) as YouTube returned them, plus the video's stored length. Collected in the background with the Analytics collection, at most 25 per channel per run -- a LOCAL read, never a live YouTube call. Requires channelId to be the caller's currently-active channel.",
  },
  {
    id: "analytics.query_stored_breakdowns",
    mcpTools: ["agent_get_stored_breakdowns"],
    domain: "analytics",
    permission: "READ",
    description:
      "Traffic sources and device types per day as stored by YT Manager (BL-168): views and watch minutes per insightTrafficSourceType and per deviceType, for each public video's first 90 days and for the channel as a whole, summed over a date range or listed by day, with the stored coverage of each. Collected in the background with the Analytics collection, once a day -- a LOCAL read, never a live YouTube call. Requires channelId to be the caller's currently-active channel.",
  },
  {
    id: "analytics.query_stored_search_terms",
    mcpTools: ["agent_get_stored_search_terms"],
    domain: "analytics",
    permission: "READ",
    description:
      "YouTube search terms as stored by YT Manager (BL-169): the top 25 terms of traffic source YT_SEARCH with views and watch minutes, as YouTube returned them, for each public video's first 90 days so far and for the channel per Monday-Sunday week (summed over a date range or listed by week). YouTube names terms for only part of the search views and gives no day split. Read weekly in the background with the Analytics collection -- a LOCAL read, never a live YouTube call. Requires channelId to be the caller's currently-active channel.",
  },
  {
    id: "analytics.query_stored_suggested_sources",
    mcpTools: ["agent_get_stored_suggested_sources"],
    domain: "analytics",
    permission: "READ",
    description:
      "\"Suggested videos\" sources as stored by YT Manager (BL-191): the top 25 videos that suggested ours (traffic source RELATED_VIDEO) with views and watch minutes, as YouTube returned them, for each public video's first 90 days so far and for the channel per Monday-Sunday week (summed over a date range or listed by week). Each row says whether the suggesting video is ours (any channel connected to YT Manager) or external; an external video's title and channel are kept at most 30 days. Partial lists (top 25 per query). Read weekly in the background with the Analytics collection -- a LOCAL read, never a live YouTube call. Requires channelId to be the caller's currently-active channel.",
  },
  {
    id: "analytics.query_video_analytics",
    mcpTools: ["agent_query_video_analytics", "analytics_list"],
    domain: "analytics",
    permission: "READ",
    description:
      "Agent-oriented per-video daily analytics rows already collected locally, with explicit metric definitions and data freshness. Wraps the existing `analytics_list` capability (`src/lib/analytics/`) -- a local read only, never a live YouTube call. Requires channelId to be the caller's currently-active channel.",
  },
  // The remaining four analytics_* tools have no agent-operations-specific wrapper (their own
  // existing response shape already suffices for an agent caller) -- registered directly, not
  // wrapped, for the same capability-discovery-completeness reason as list_channels/list_videos
  // above.
  {
    id: "analytics.query_data_quality",
    mcpTools: ["analytics_data_quality"],
    domain: "analytics",
    permission: "READ",
    description:
      "Which dates in a range were actually covered by a collection run vs. never collected vs. too recent, plus which videos had a recorded collection failure. Implemented as the pre-existing `analytics_data_quality` MCP tool/`analytics data-quality` CLI command (`src/lib/analytics/`), not a new function. Local read only. Requires channelId to be the caller's currently-active channel.",
  },
  {
    id: "analytics.query_comparable_age_performance",
    mcpTools: ["analytics_comparable_age"],
    domain: "analytics",
    permission: "READ",
    description:
      "Compare 2-10 videos' already-collected metrics aligned by days-since-publish rather than calendar date. Implemented as the pre-existing `analytics_comparable_age` MCP tool/`analytics comparable-age` CLI command (`src/lib/analytics/`), not a new function. Local read only. Requires channelId to be the caller's currently-active channel.",
  },
  {
    id: "analytics.query_weekly_reports",
    mcpTools: ["analytics_weekly_reports_list", "analytics_weekly_report_get"],
    domain: "analytics",
    permission: "READ",
    description:
      "List or fetch frozen, reproducible weekly (Mon-Sun) channel performance snapshots. Implemented as the pre-existing `analytics_weekly_reports_list`/`analytics_weekly_report_get` MCP tools/`analytics weekly-reports`/`weekly-report-get` CLI commands (`src/lib/analytics/`), not a new function. Local read only; no on-demand generation via this interface. Requires channelId to be the caller's currently-active channel.",
  },
  {
    id: "asset_catalog.list_assets",
    mcpTools: ["agent_list_assets"],
    domain: "asset_catalog",
    permission: "READ",
    description:
      "List catalogued creative assets (thumbnails, source images, scripts, prompts, etc.) for a channel, optionally narrowed by linked videoId or assetType. Read-only over the local asset catalog -- never resolves referenceValue to an actual file. Requires channelId to be the caller's currently-active channel. Directly populated only by the operator-facing `asset register` CLI command (which also allows local_path); `content_proposal.register_external_artifact` adds an asset indirectly, tied to a Content Proposal, restricted to referenceKind url/external_artifact_id.",
  },
  {
    id: "asset_catalog.get_asset_context",
    mcpTools: ["agent_get_asset_context"],
    domain: "asset_catalog",
    permission: "READ",
    description:
      "Fetch one catalogued asset's full metadata record by assetId. Requires channelId to be the caller's currently-active channel and assetId to actually belong to it.",
  },
  {
    id: "content_proposal.create_content_proposal",
    mcpTools: ["agent_create_content_proposal"],
    domain: "content_proposal",
    permission: "DRAFT",
    description:
      "Create a structured Content Proposal (owner spec §18) -- objective, topic/concept, rationale, evidence, a bounded free-form `brief` (title/thumbnail/visual/audio direction, duration, publication hypothesis, localization strategy, experiment design, expected metrics, required production outputs), and references to already-synced videos/catalogued assets. Write-once: there is no update or approval workflow for this domain (a proposal is a DRAFT object, full stop -- inventing an approval state machine the owner spec never asked for would be scope creep). `referenceVideoIds`/`referenceAssetIds` are each validated to actually belong to the requesting channel. `createdVia`/`agentApiVersion` (owner spec §22) are SERVER-STAMPED, never caller-supplied. The application does not generate any of the proposed content itself -- Codex or external tools may produce it.",
  },
  {
    id: "content_proposal.get_content_proposal",
    mcpTools: ["agent_get_content_proposal"],
    domain: "content_proposal",
    permission: "READ",
    description:
      "Fetch one Content Proposal's full record by proposalId. Requires channelId to be the caller's currently-active channel and proposalId to actually belong to it -- otherwise fails with CONTENT_PROPOSAL_NOT_AVAILABLE, the same error for 'does not exist' and 'belongs to another channel'.",
  },
  {
    id: "content_proposal.list_content_proposals",
    mcpTools: ["agent_list_content_proposals"],
    domain: "content_proposal",
    permission: "READ",
    description:
      "List Content Proposals for a channel, newest first. Read-only over the local proposal record -- never resolves referenced videos/assets itself. Requires channelId to be the caller's currently-active channel.",
  },
  {
    id: "content_proposal.register_external_artifact",
    mcpTools: ["agent_register_external_artifact"],
    domain: "content_proposal",
    permission: "DRAFT",
    description:
      "Register an externally-produced artifact (owner spec §19 -- a thumbnail, source image, audio file, rendered video, script, production manifest, etc. produced by Codex or an external tool) and link it back to the Content Proposal that requested it. Delegates the actual catalog entry to the same underlying mechanism as asset_catalog.list_assets/get_asset_context (no second, parallel asset store). referenceKind is restricted to \"url\"/\"external_artifact_id\" only -- never \"local_path\" (owner spec §17: an agent may only receive/register explicitly authorized assets, never self-authorize filesystem access). When referenceKind is \"url\", referenceValue must actually be an http(s) URL (structurally validated, not just labeled); \"external_artifact_id\" remains an intentionally opaque, unvalidated identifier this application never resolves. createdVia/agentApiVersion (owner spec §22) are SERVER-STAMPED, never caller-supplied. Requires channelId to be the caller's currently-active channel and proposalId to actually belong to it.",
  },
  {
    id: "content_proposal.list_proposal_artifacts",
    mcpTools: ["agent_list_proposal_artifacts"],
    domain: "content_proposal",
    permission: "READ",
    description:
      "List every artifact registered against a Content Proposal, newest first, each with its full catalogued asset record. Requires channelId to be the caller's currently-active channel and proposalId to actually belong to it.",
  },
  {
    id: "operations_workspace.list_files",
    mcpTools: ["agent_list_operations_files"],
    domain: "operations_workspace",
    permission: "READ",
    description:
      "List files/folders under the operator-configured operations-workspace directory (owner spec §3/§30) -- a folder OUTSIDE this repository holding Codex's own operating/editorial instructions, never generated or stored by this application itself (AGENTS.md §B). Returns { configured: false } if the operator has not set a path yet -- never a silently empty list. Only `.md`/`.txt`/`.json`/`.yaml`/`.yml` files are listed; dotfiles/dot-directories are always excluded. Bounded by a fixed depth/file-count cap, reporting `truncated: true` if either was hit. The path itself is set only through the Settings UI (`POST /api/settings`) -- no agent-callable way exists to set or change it (the same self-authorization concern owner spec §17 already raised for `local_path` asset registration).",
  },
  {
    id: "operations_workspace.get_file",
    mcpTools: ["agent_get_operations_file"],
    domain: "operations_workspace",
    permission: "READ",
    description:
      "Read one file's content from the operator-configured operations-workspace directory, by its path as returned from operations_workspace.list_files. Returns { configured: false } if no path is set. A path attempting to escape the configured directory (`..` segments, an absolute path, or a symlink resolving outside it) is rejected with the same OPERATIONS_FILE_NOT_AVAILABLE error as a genuinely nonexistent file -- never distinguishable, to avoid confirming what does or doesn't exist outside the workspace. Content is capped at 200,000 bytes per file, reporting `truncated: true` if the real file is larger.",
  },
  {
    id: "comparable_content.find_comparable_videos",
    mcpTools: ["agent_find_comparable_videos"],
    domain: "comparable_content",
    permission: "READ",
    description:
      "Owner spec §10: find already-synced videos on the same channel comparable to an anchor video, by publication proximity, duration proximity, and/or an age-aligned (days-since-publish, capped at 365) already-collected performance metric threshold. Local reads only -- never a live YouTube call; the performance-metric path reuses the same age-alignment logic as analytics.query_comparable_age_performance, never a second implementation. Does NOT support 'same content family', 'similar target audience', or 'similar metadata pattern' matching -- no data source for any of those exists in this application, and this capability never approximates them. Title similarity is reported only as `sharedTitleTokens`, a literal lowercase word-overlap set (after a tiny English stopword list) -- never framed as topic/semantic similarity, and never produced by an embedding model (owner spec §10 explicitly rules out embeddings for a first implementation). `credentialRef` is optional and, if omitted, resolved automatically to the caller's own active identity -- it is only actually used (for the local analytics read) when `performanceMetric` is requested. The response's `anchor` block and `performanceAlignment` report the exact reference point (video facts, and the metric name/day-offset every candidate was compared at) so results are interpretable without a second call. Videos missing the data a requested duration/performance filter needs are counted in `excludedForMissingData`, never silently coerced to a fabricated 0 or dropped without being counted. Requires channelId to be the caller's currently-active channel and anchorVideoId to actually belong to it. Since 4.32.0 (BL-282) candidates are of one content format: the anchor's own by default, `contentFormat` overrides; an anchor of unknown format gets no format filter (`formatApplied: null` and a warning).",
  },
  {
    id: "asset_performance.list_asset_performance",
    mcpTools: ["agent_list_asset_performance"],
    domain: "asset_performance",
    permission: "READ",
    description:
      "Owner spec §16: joins the existing asset catalog (`linkedVideoId` -- an operator/agent-asserted 'this asset was used on this video' association, never verified against YouTube and carrying no time range) against each linked video's own already-collected performance data. Always reports each video's LIFETIME totals (viewCount/likeCount/commentCount/durationSeconds, each independently null if never synced, plus `lifetimeCountersAsOf` -- when the channel sync last refreshed them, NOT when analytics were collected); an OPTIONAL age-aligned value (`performanceMetric` + a REQUIRED, caller-supplied `performanceDayOffset` -- never derived from wall-clock 'now', reusing the same shared age-alignment helper as comparable_content.find_comparable_videos, never a second implementation) is additionally computed only when both are given, and is honestly `null` (never excluded, never fabricated) for a video with real data at later days but no day-0 coverage -- a normal case for a video published before regular collection began. `sort: \"lifetimeViewCount\"` ranks by a NON-age-fair total that structurally favors older videos (more time to accumulate views) -- never itself a 'performed better' signal. This is a JOIN, not a FILTER -- a null performance value is still a reportable row, never grounds for exclusion; only an asset's own broken link (unlinked, or its linkedVideoId not resolving to a video on the SAME channel -- one combined count, since a channel-scoped read cannot further distinguish 'never synced' from 'on another channel') is excluded, counted in `excludedForMissingLink`, never silently dropped. Does NOT include thumbnail impressions/CTR -- those are stored separately from YouTube's Reach reports and read with analytics.query_channel_reach (per video and day with groupBy video_day); this capability never approximates them via card/annotation click-through metrics (a different signal). Does NOT support metadata/version linkage (no temporal precision on `linkedVideoId`) or experiment/outcome linkage (an experiment's videos by arm and their values: agent_get_experiment_results). Never reads Content Proposal reference associations (`content_proposal_artifacts`) -- a structurally different, draft/unactioned relationship, never conflated with actual asset usage. `credentialRef` is optional and, if omitted, resolved automatically to the caller's own active identity -- only actually used when `performanceMetric` is requested. `limit` is silently clamped, never rejected. Requires channelId to be the caller's currently-active channel.",
  },
  // Phase 9 slice 4 (`docs/roadmap/plans/PHASE_9_SLICE_4_PLAN.md`) -- fulfils the two capability
  // names reserved in `PLANNED_FUTURE_CAPABILITIES` since Phase 7. Both registered directly as
  // `query_market_intelligence`/`query_competitors` MCP tools in `src/mcp/server.ts` calling
  // `createMarketIntelligenceCore()` (`src/lib/market-intelligence/`), NOT wrapped by a new
  // function in this module -- same "pre-existing tool, registered here for capability-discovery
  // completeness" pattern as `channel_context.list_channels`/`analytics.query_data_quality` above.
  // Neither is channel-scoped (research data is global, about channels the operator does not
  // necessarily own) -- no `channelId`/active-channel check applies, same as
  // `operations_workspace.list_files` above.
  {
    id: "market_intelligence.query_competitors",
    mcpTools: ["query_competitors"],
    domain: "market_intelligence",
    permission: "READ",
    description:
      "List every channel currently on the research watchlist (id, handle/URL, reason it was added, when it was added) -- no evidence attached, just the roster. Implemented as the pre-existing `query_competitors` MCP tool/`agent competitors` CLI command (`src/lib/market-intelligence/`), not a new function. Local read only, never a live YouTube call. Global, not scoped to any owned channel -- this module's watchlist/evidence describe channels the operator does not necessarily own (AGENTS.md §F/`docs/roadmap/plans/PHASE_9_PLAN.md`). Phase 12 (channel-bound agent session): results are narrowed to records the operator assigned to the agent's own channel; a record not assigned to it behaves exactly like one that does not exist.",
  },
  {
    id: "market_intelligence.query_market_intelligence",
    mcpTools: ["query_market_intelligence"],
    domain: "market_intelligence",
    permission: "READ",
    description:
      "Single-channel deep dive into the research watchlist: one watchlisted channel's own record plus its evidence history, channel/video snapshots, topic assignments, and a derived dataQualityFlags array, by channelId. Another channel's YouTube-API-sourced snapshots and evidence are returned only for the last 30 days (YouTube API Developer Policies III.E.4.d); operator-entered rows at any age. Velocity, breakout and emerging-channel values for other channels are withheld (III.E.4.h). Fails with RESEARCH_CHANNEL_NOT_AVAILABLE if the given channelId is not on the watchlist. Implemented as the pre-existing `query_market_intelligence` MCP tool/`agent market-intelligence` CLI command (`src/lib/market-intelligence/`), not a new function. Local read only, never a live YouTube call. Global, not scoped to any owned channel -- see market_intelligence.query_competitors above for the same caveat. Every evidence row is a raw, sourced public observation -- never a ranking or profitability conclusion (`docs/roadmap/plans/PHASE_9_PLAN.md` §4/§7). `confidence` is free text, not a calibrated probability -- a row from the 'fetch public snapshot' action can read \"high\" even when every underlying count was hidden or absent (a known, still-open vocabulary question, `docs/roadmap/plans/PHASE_9_PLAN.md` §8). Phase 12 (channel-bound agent session): results are narrowed to records the operator assigned to the agent's own channel; a record not assigned to it behaves exactly like one that does not exist.",
  },
  {
    id: "market_intelligence.query_market_overview",
    mcpTools: ["query_market_overview"],
    domain: "market_intelligence",
    permission: "READ",
    description:
      "Compact bulk read of the research watchlist: several channels in one paged call, each with its newest raw channel snapshot, snapshot/evidence counts and its activity (the newest stored upload date, an inactive flag from the operator's months setting, and the pause) -- no evidence text, no snapshot lists. Other channels' API-sourced snapshots only for the last 30 days (YouTube API policy III.E.4.d); nothing computed from competitor statistics (III.E.4.h). Implemented as the `query_market_overview` MCP tool (`src/lib/research-export/`). Local read only, never a live YouTube call.",
  },
  // Research export (ADR 0019): the Manager writes flat CSV/JSON files of watchlist snapshots (and our own channel's videos) into the
  // channel's workspace `99 Data Exchange/From YTM/` folder so a script can read them. DRAFT, not READ: it creates local files and a ledger row (never
  // anything on YouTube). The agent chooses neither folder nor file names.
  {
    id: "market_intelligence.export_research_data",
    mcpTools: ["agent_export_research_data"],
    domain: "market_intelligence",
    permission: "DRAFT",
    description:
      "Write the research watchlist's channel snapshots and video snapshots (and our own channel's public videos in the same columns) as CSV and/or JSON files into the fixed folder `99 Data Exchange/From YTM/` inside this channel's workspace folder, named by the Manager; returns only paths, row counts, sizes and expiry. Other channels' API-sourced data is kept at most 30 days (YouTube API policy III.E.4.d): research files carry `expiresAt` and the Manager deletes them itself. Fails with RESEARCH_EXPORT_WORKSPACE_NOT_CONFIGURED when the operator has not set a workspace folder for the channel. Implemented as the `agent_export_research_data` MCP tool (`src/lib/research-export/`). Requires channelId to be the caller's currently-active channel.",
  },
  // Phase 9 slice 9G, part A (docs/roadmap/plans/PHASE_9_SLICE_9G_PLAN.md) -- one list tool with a
  // `kind` discriminator (owner spec §28: "prefer a small number of powerful composable MCP tools"),
  // rather than three separate tools for topics/trend candidates/discovery candidates.
  {
    id: "market_intelligence.agent_list_market_records",
    mcpTools: ["agent_list_market_records"],
    domain: "market_intelligence",
    permission: "READ",
    description:
      "One list read covering topics, trend candidates, or discovery candidates, selected by a `kind` input (\"topics\" | \"trend_candidates\" | \"discovery_candidates\"). Implemented as the `agent_list_market_records` MCP tool/`agent market-records --kind <kind>` CLI command (`src/lib/market-intelligence/`), a thin fan-out over the module's own already-existing `listTopics`/`listTrendCandidates`/`listDiscoveryCandidates`, not new service logic. Local read only, never a live YouTube call. Global, not scoped to any owned channel -- same caveat as market_intelligence.query_competitors above. Phase 12 (channel-bound agent session): results are narrowed to records the operator assigned to the agent's own channel; a record not assigned to it behaves exactly like one that does not exist.",
  },
  // Phase 9 slice 9G, part B (docs/roadmap/plans/PHASE_9_SLICE_9G_PART_B_PLAN.md, owner spec §29)
  // -- this domain's first DRAFT-class capability. An agent may only CREATE a request; approving or
  // rejecting one is reachable ONLY through the Web UI, never through any MCP tool or CLI command
  // (verified mechanically by this module's own approval inventory test) -- the same
  // `changesets`-style approvalStatus precedent this codebase already established, applied here for
  // the first time to an agent-facing capability.
  {
    id: "market_intelligence.agent_create_market_research_request",
    mcpTools: ["agent_create_market_research_request"],
    domain: "market_intelligence",
    permission: "DRAFT",
    description:
      "Creates a structured research/discovery draft (query, rationale, optional monitorDurationDays -- stored as descriptive metadata only, never consulted by any scheduler, since none exists in this application). Always starts status:\"pending\". Makes zero YouTube calls and spends zero quota -- a human must separately approve it through the Web UI before the one real search.list run it can ever trigger actually happens (owner spec §29: \"this must not automatically create unlimited collection jobs\"). createdVia/agentApiVersion (owner spec §22) are SERVER-STAMPED, never caller-supplied. Implemented as the `agent_create_market_research_request` MCP tool/`agent create-research-request` CLI command (`src/lib/market-intelligence/`). Mutates local application state, so this tool is gated by the same device-availability/recovery-mode check as agent_create_content_proposal. Phase 12: a request created in a channel-bound agent session is owned by that agent's channel. BL-145: query is 1-200 characters (the search's own limit; longer is refused here instead of failing after approval). When the human approves it, the channels the search finds are assigned to your channel, so agent_list_market_records { kind: \"discovery_candidates\" } shows them.",
  },
  // Agent-created collection requests (docs/decisions/0021-agent-collection-requests.md). An agent may CREATE a request and READ its
  // progress and the limits; running (approving) or rejecting one is reachable ONLY through the Web UI (fenced by the approval inventory
  // test). Units are YouTube Data API quota units, never model tokens.
  {
    id: "market_intelligence.agent_create_collection_request",
    mcpTools: ["agent_create_collection_request"],
    domain: "market_intelligence",
    permission: "DRAFT",
    description:
      "Asks the human to collect fresh public snapshots of watchlist channels. Input { researchChannelIds?: string[] (default: every watchlist channel assigned to you), reason?: string (max 500, shown to the human verbatim) }; no force flag exists. Makes zero YouTube calls and spends nothing: it stores a pending request with a local estimate per channel ({ mode: backfill|incremental, expectedUnits, worstCaseUnits } -- UPPER BOUNDS in YouTube Data API quota units, not model tokens; an incremental refresh is about 2, at most 5), totals, dailyBudgetUnits, unitsSpentToday, remainingTodayUnits and fitsToday (worst-case total <= units left today; a request that does not fit is still created, and the collection stops at the daily budget and resumes from its saved cursor next day). The human approves or rejects it in the Research tab; you can neither approve nor run it. An approved request runs the REGULAR collection for its channels only (24 h stale window, 24 h pause after a failure, daily budget) -- it only removes the wait for the next automatic pass (the app's own tick every 15 minutes, or a dashboard visit). Result { created, request, notNeeded, alreadyRequested }: notNeeded lists channels left out because they were collected successfully within 24 h (reason collected_recently) or failed within 24 h (recent_failure) with hoursSince; alreadyRequested lists channels that already have an open (pending/approved/running) request -- at most one open request per channel -- with that request's id; when nothing is left, created is false and no record exists. Read progress with agent_get_collection_request. A request can end `done` even when every channel was skipped_* (nothing collected: already fresh, in the failure pause, or no budget left) -- always read the per-channel `result` of agent_get_collection_request instead of assuming the data is fresh. alreadyRequested exposes a requestId only for a request assigned to you. Implemented as the `agent_create_collection_request` MCP tool/`agent create-collection-request` CLI command (`src/lib/market-intelligence/`). Mutates local application state, gated like agent_create_market_research_request. A request created in a channel-bound agent session is owned by that agent's channel.",
  },
  {
    id: "market_intelligence.agent_get_collection_request",
    mcpTools: ["agent_get_collection_request"],
    domain: "market_intelligence",
    permission: "READ",
    description:
      "One collection request by requestId, or (no requestId) the most recent ones you can see: status (pending|approved|running|done|rejected|failed), reason, the creation-time estimate, and after a run the per-channel result (outcome completed|partial_budget|failed|skipped_not_stale|skipped_recent_failure|skipped_quota_limited, videosStored, newSnapshotsObservedAt, unitsSpent in YouTube quota units) and unitsSpentTotal. A `done` request can have every channel skipped_* (nothing collected) -- check the per-channel results. partial_budget means the budget ran out mid-collection; the cursor is kept and the next regular collection continues. Local read only, never a live YouTube call. Implemented as the `agent_get_collection_request` MCP tool (`src/lib/market-intelligence/`). A request not assigned to your channel behaves like one that does not exist.",
  },
  {
    id: "market_intelligence.agent_get_collection_limits",
    mcpTools: ["agent_get_collection_limits"],
    domain: "market_intelligence",
    permission: "READ",
    description:
      "The owner's own collection limits and what is left today, in YouTube Data API quota units (not model tokens): dailyBudgetUnits (null = no budget set, so collection requests are refused), unitsSpentToday, remainingTodayUnits, quotaDayResetsAt (next Pacific midnight), the default collection depth (defaultMaxVideosPerChannel, defaultPublishedAfter), staleWindowHours (24), and the channels that override the depth. Local read only, never a live YouTube call. Implemented as the `agent_get_collection_limits` MCP tool/`agent collection-limits` CLI command (`src/lib/market-intelligence/`).",
  },
  // Phase 10 slice 2 (docs/roadmap/plans/PHASE_10_SLICE_2_PLAN.md, FUTURE_PHASES.md §6) -- the
  // reserved `create_experiment_proposal` capability, now real. Channel-scoped where the
  // referenced hypothesis itself has a channelId, global (a "new channel concept" hypothesis) when
  // it doesn't -- decision-engine's own service layer enforces this internally, not this
  // registration layer.
  {
    id: "decision_engine.agent_list_hypotheses",
    mcpTools: ["agent_list_hypotheses"],
    domain: "decision_engine",
    permission: "READ",
    description:
      "Lists every hypothesis visible to the caller -- channel-scoped rows narrowed to the caller's own active channel, channel-less rows always included. Implemented as the `agent_list_hypotheses` MCP tool/`agent list-hypotheses` CLI command (`src/lib/decision-engine/`). Local read only.",
  },
  {
    id: "decision_engine.agent_get_hypothesis_trail",
    mcpTools: ["agent_get_hypothesis_trail"],
    domain: "decision_engine",
    permission: "READ",
    description:
      "One hypothesis plus every one of its experiments, each with its own recorded outcomes and its videos by arm (BL-170) -- the evidence -> hypothesis -> experiment -> outcome trail FUTURE_PHASES.md §6's completion criterion describes, in one call. Implemented as the `agent_get_hypothesis_trail` MCP tool/`agent get-hypothesis-trail` CLI command. Local read only, fails with HYPOTHESIS_NOT_FOUND for an unknown id.",
  },
  {
    id: "decision_engine.query_experiment_results",
    mcpTools: ["agent_get_experiment_results"],
    domain: "decision_engine",
    permission: "READ",
    description:
      "One experiment's videos by arm (control, A, ...) with each video's own stored day-7 and day-28 values (BL-170): milestone totals, Reach over the same window, traffic sources and devices summed over it. No per-arm averages or comparisons. Links are made by the owner or by an approved Producer proposal. A LOCAL read, never a live YouTube call. Requires channelId to be the caller's currently-active channel.",
  },
  {
    id: "decision_engine.create_experiment_proposal",
    mcpTools: ["create_experiment_proposal"],
    domain: "decision_engine",
    permission: "DRAFT",
    description:
      "Creates an experiment (treatment, control/baseline, success/stopping criteria, responsible party) against an already-existing hypothesis. Always starts status:\"proposed\" -- no field or tool lets an agent set any other status; a human must separately approve it through the Web UI (FUTURE_PHASES.md §6: \"no consequential action executes merely because an AI agent proposed it\"). Creating a hypothesis, recording an outcome, and any status transition remain Web-UI-only. Implemented as the `create_experiment_proposal` MCP tool/`agent create-experiment-proposal` CLI command. Mutates local application state, gated the same way as market_intelligence.agent_create_market_research_request above.",
  },
  // Phase 11 (docs/roadmap/plans/PHASE_11_PLAN.md) -- registered directly as the
  // `agent_get_channel_workspace` MCP tool / `agent channel-workspace` CLI command calling
  // `createChannelWorkspacesCore()` (`src/lib/channel-workspaces/`), NOT wrapped by this module --
  // same "registered here for capability-discovery completeness" pattern as the
  // market_intelligence entries above.
  {
    id: "channel_workspace.get_channel_workspace",
    mcpTools: ["agent_get_channel_workspace"],
    domain: "channel_workspace",
    permission: "READ",
    description:
      "The local production-workspace folder path the operator set for a channel on THIS device (Settings -> Channels), returned as an absolute path string, or { configured: false } when none is set (never an empty-string path). Implemented as the `agent_get_channel_workspace` MCP tool / `agent channel-workspace` CLI command (`src/lib/channel-workspaces/`). This application never opens, lists, reads, writes, or re-validates anything inside the folder -- the string is returned exactly as stored, even if the folder has since been moved or deleted. Device-local: never synced or handed off, and a path set on another device is never returned. Read-only: no agent-callable way exists to set or clear it -- only the operator, through the Settings UI (`PUT /api/channel-workspaces`), the same self-authorization concern owner spec §17 raised for `local_path` asset registration. Requires channelId to be the caller's currently-active channel.",
  },
  // Phase 14 slice 5 (docs/roadmap/plans/PHASE_14_PLAN.md §2.7) -- remote media generation on RunPod/ComfyUI. An agent REQUESTS a
  // session and READS it; a human approves/starts/stops it in Servers → Sessions (Web-only, fenced by session-approval-inventory.test.ts).
  // Inside a running session the agent submits jobs freely; outputs land in the channel's workspace `99 Data Exchange/From YTM/media/`.
  {
    id: "media_generation.list_media_templates",
    mcpTools: ["agent_list_media_templates"],
    domain: "media_generation",
    permission: "READ",
    description:
      "The ComfyUI workflow templates the operator imported, with their declared parameters (the only values a job may set), output node ids and version. Templates are technical graphs; prompts and every creative choice are job parameters. Implemented as the `agent_list_media_templates` MCP tool (`src/lib/media-generation/`). Requires channelId to be the caller's currently-active channel.",
  },
  {
    id: "media_generation.request_media_session",
    mcpTools: ["agent_request_media_session"],
    domain: "media_generation",
    permission: "DRAFT",
    description:
      "Asks the human to start a generation session (one RunPod GPU pod running ComfyUI) with caps { maxMinutes?, maxUsd?, reason? }. Stores a PENDING session with a local estimate (saved GPU price x maxMinutes / 60, an upper bound) and fitsToday against the owner's daily USD cap; makes no RunPod call and spends nothing. The human approves or rejects it in Servers -> Sessions; the agent can neither approve, start nor stop it. Several sessions may be open at once; at most maxConcurrentSessions hold a pod at the same time (bounded at approve). Implemented as the `agent_request_media_session` MCP tool. Mutates local application state, gated like agent_create_collection_request.",
  },
  {
    id: "media_generation.get_media_session",
    mcpTools: ["agent_get_media_session"],
    domain: "media_generation",
    permission: "READ",
    description:
      "One session by id, or this channel's recent sessions: status, caps, estimate, the pod's real $/h, live secondsUsed/usdCharged, stop reason or error. `running` is the only state that accepts jobs. Never the proxy token. A session of another channel behaves like one that does not exist. Implemented as the `agent_get_media_session` MCP tool. Requires channelId to be the caller's currently-active channel.",
  },
  {
    id: "media_generation.get_media_limits",
    mcpTools: ["agent_get_media_limits"],
    domain: "media_generation",
    permission: "READ",
    description:
      "The owner's media limits in USD (maxUsdPerDay, spentTodayUsd, remainingTodayUsd; since 3.19.0 accountSpentTodayUsd and otherDevicesSpentTodayUsd -- today's spend on the whole RunPod account), defaultMaxMinutes, idleMinutes, whether the setup is complete (ready/missing), this channel's open sessions (openSessions; openSession = the first), maxConcurrentSessions, activeSessionCount and deviceHasOpenSession. Local read only. Implemented as the `agent_get_media_limits` MCP tool. Requires channelId to be the caller's currently-active channel.",
  },
  // BL-143 phase 3 (ADR 0029): the Factory Operator's generation plans for this channel, read-only.
  {
    id: "media_generation.list_generation_plans",
    mcpTools: ["agent_list_generation_plans"],
    domain: "media_generation",
    permission: "READ",
    description:
      "This channel's media generation plans (made and run by the Factory Operator): stages, waves with the owner's notes, items without job params, and the derived progress (per-stage counts, accepted/rejected per item, spend against the budget, ETA, notices). Implemented as the `agent_list_generation_plans` MCP tool (`src/lib/generation-plans/`). Local read only. Requires channelId to be the caller's currently-active channel.",
  },
  {
    id: "media_generation.get_generation_plan",
    mcpTools: ["agent_get_generation_plan"],
    domain: "media_generation",
    permission: "READ",
    description:
      "One of this channel's generation plans with its events, including the owner's listening verdicts (rating out of 10, reasons, time markers, note); job error texts are left out. A plan of another channel behaves like one that does not exist. Implemented as the `agent_get_generation_plan` MCP tool. Local read only. Requires channelId to be the caller's currently-active channel.",
  },
  {
    id: "media_generation.create_media_job",
    mcpTools: ["agent_create_media_job"],
    domain: "media_generation",
    permission: "DRAFT",
    description:
      "Submits one generation job { sessionId, templateId, params } to a RUNNING session's ComfyUI. Parameters are validated against the template before anything is sent (media_job_params_invalid). Generation and transfer run in the background: when `done`, every output is an absolute path under <channel workspace>/99 Data Exchange/From YTM/media/<jobId>/ plus a registered asset with provenance, and the file is deleted from the server volume. Implemented as the `agent_create_media_job` MCP tool. Mutates local state and reaches ComfyUI, gated like agent_request_media_session. Requires channelId to be the caller's currently-active channel and the session to belong to it.",
  },
  {
    id: "media_generation.get_media_job",
    mcpTools: ["agent_get_media_job"],
    domain: "media_generation",
    permission: "READ",
    description:
      "One job by id, or this channel's recent jobs (optionally one session's): status (queued|submitted|generating|transferring|done|failed|cancelled), resolved params, promptId, outputs with localPath/bytes/sha256/assetId/note, assetIds, error. Local read only. A job of another channel behaves like one that does not exist. Implemented as the `agent_get_media_job` MCP tool. Requires channelId to be the caller's currently-active channel.",
  },
  {
    id: "media_generation.cancel_media_job",
    mcpTools: ["agent_cancel_media_job"],
    domain: "media_generation",
    permission: "DRAFT",
    description:
      "Cancels one of this channel's queued or generating jobs (best-effort interrupt of ComfyUI); a transferring or finished job is refused. Never stops the session. Implemented as the `agent_cancel_media_job` MCP tool; gated like agent_create_media_job. Requires channelId to be the caller's currently-active channel.",
  },
  {
    id: "media_generation.release_media_session",
    mcpTools: ["agent_release_media_session"],
    domain: "media_generation",
    permission: "DRAFT",
    description:
      "Ends one of this channel's own generation sessions (BL-135): a pending request is withdrawn, a starting or running pod is terminated -- it only ever stops spending; starting or approving stays the owner's. Alternatively request the session with releaseWhenDone: true and it stops itself one minute after its last job finished. Implemented as the `agent_release_media_session` MCP tool; gated like agent_create_media_job. Requires channelId to be the caller's currently-active channel.",
  },
  // Factory Operator access (docs/roadmap/plans/FACTORY_OPERATOR_ACCESS_PLAN.md F4) -- registered directly as the
  // `agent_list_logical_paths` / `agent_get_logical_path` MCP tools calling `createLogicalPathsCore()`
  // (`src/lib/logical-paths/`), NOT wrapped by this module -- same pattern as channel_workspace above.
  {
    id: "logical_paths.list_logical_paths",
    mcpTools: ["agent_list_logical_paths"],
    domain: "logical_paths",
    permission: "READ",
    description:
      "The logical paths available to every agent (named folders the operator configured, e.g. a shared registry folder), each with THIS device's value or configured:false. Paths reserved for other roles are never listed. Implemented as the `agent_list_logical_paths` MCP tool (`src/lib/logical-paths/`). This application never opens, lists or reads anything inside a path. Device-local: a value set on another device is never returned. Read-only: no agent-callable way exists to create, set or delete a path -- only the operator, through the Settings UI. Not channel-scoped (instance-wide registry).",
  },
  {
    id: "logical_paths.get_logical_path",
    mcpTools: ["agent_get_logical_path"],
    domain: "logical_paths",
    permission: "READ",
    description:
      "One logical path's value on THIS device by name, as an absolute path string; LOGICAL_PATH_NOT_CONFIGURED_ON_DEVICE when none is set here (never an empty-string path), LOGICAL_PATH_NOT_FOUND for an unknown name or a path not available to agents (indistinguishable). Implemented as the `agent_get_logical_path` MCP tool. Read-only, local, no filesystem access.",
  },
  // BL-215 (ADR 0048, owner msg 3384): the pre-existing channel tools that had no entry, so a worker reading this list sees exactly
  // what its token may call. The `youtube_writes` entries are real YouTube writes (EXECUTE) on the bound channel only, each gated
  // by the write-channel guardrail and Live writes, never a video made `public` (a playlist may be, owner msg 4782), and each logged (agent_list_worker_actions).
  {
    id: "system.whoami",
    mcpTools: ["whoami", "write_context"],
    domain: "system",
    permission: "READ",
    description:
      "The Google account and the write channel this session acts as (`whoami`, `write_context`). In a channel session both are always the token's own channel and identity.",
  },
  // BL-220 (RESTART_WHEN_IDLE_PLAN.md, ADR 0049): restart when idle on this computer.
  {
    id: "system.restart_status",
    mcpTools: ["agent_restart_status"],
    domain: "system",
    permission: "READ",
    description:
      "Restart when idle (`agent_restart_status`): the open restart request, every reason it waits for (media, uploads, live streams starting/stopping/switching, locks, holds, recent MCP calls), the holds, the last restart and the quiet minutes. This read is not counted as an MCP call for the quiet window.",
  },
  // BL-271 (WAIT_TOOLS_PLAN.md, ADR 0075): wait until one operation is final, without polling.
  {
    id: "system.wait",
    mcpTools: ["agent_wait"],
    domain: "system",
    permission: "READ",
    description:
      "Wait until one of this channel's operations on this computer is final, without polling (`agent_wait`, as factory_wait): an upload, a factory session (until ready or ended), a media / Gemini / speech / sound job, a translation request (until finished or claimed), a storyboard review or render, a restart, or (4.33.0) a package's changes check (target review_changes, the video code with channelId). One call blocks at most timeoutSeconds (default 50, up to 240) and answers once; for longer waits the CLI `npm run --silent wait -- <target> <id>` runs in the background and prints one JSON line. Another channel's id is not_found. Not counted as an MCP call for the restart's quiet window.",
  },
  {
    id: "system.restart_hold",
    mcpTools: ["agent_hold_restart", "agent_release_hold"],
    domain: "system",
    permission: "DRAFT",
    description:
      "Keep this computer's server from restarting for 1-60 minutes with a reason (`agent_hold_restart`), and end the channel's own hold early (`agent_release_hold`; another's is not_found). Local writes, logged in the worker log; they only delay a restart, never start one.",
  },
  {
    id: "video_context.list_videos_live",
    mcpTools: ["list"],
    domain: "video_context",
    permission: "READ",
    description: "List the bound channel's videos live from YouTube (`list`; a quota-costing read). For the local mirror use channel_video_list.",
  },
  {
    id: "video_context.get_transcript",
    mcpTools: ["transcript"],
    domain: "video_context",
    permission: "READ",
    description: "A video's transcript status and text (`transcript`), for a video of the bound channel.",
  },
  {
    id: "channel_context.sync_channel",
    mcpTools: ["channel_sync"],
    domain: "channel_context",
    permission: "READ",
    description:
      "Refresh the bound channel's local mirror from YouTube (`channel_sync`): reads YouTube, writes only the local database, never a YouTube write.",
  },
  {
    id: "localization_draft.list_change_sets",
    mcpTools: ["changeset_list", "changeset_get"],
    domain: "localization_draft",
    permission: "READ",
    description: "The channel's Change Sets and their changes (`changeset_list`, `changeset_get`). Read only; approval stays the owner's.",
  },
  {
    id: "localization_draft.preview_import",
    mcpTools: ["localization_import_preview"],
    domain: "localization_draft",
    permission: "READ",
    description: "Validate an XLSX localization workbook against the channel's synced videos (`localization_import_preview`). Persists nothing.",
  },
  {
    id: "localization_draft.create_change_set_from_import",
    mcpTools: ["changeset_create_from_import"],
    domain: "localization_draft",
    permission: "DRAFT",
    description:
      "Persist an XLSX localization workbook as a new Change Set, every change pending the owner's approval (`changeset_create_from_import`). Never writes to YouTube.",
  },
  {
    id: "localization_draft.list_batches",
    mcpTools: ["batch_list", "batch_get"],
    domain: "localization_draft",
    permission: "READ",
    description: "The channel's Batches and their per-video rows (`batch_list`, `batch_get`). Read only; sending a Batch is the owner's, in the Web UI.",
  },
  {
    id: "youtube_writes.preview_video_metadata",
    mcpTools: ["preview"],
    domain: "youtube_writes",
    permission: "READ",
    description: "What `apply` would change on a video of the bound channel (`preview`). No write.",
  },
  {
    id: "youtube_writes.apply_video_metadata",
    mcpTools: ["apply"],
    domain: "youtube_writes",
    permission: "EXECUTE",
    description:
      "Write a video's main title and description (`apply`). A real YouTube write only with dryRun:false (the default is a preview); bound channel only, write-channel guardrail and Live writes; logged.",
  },
  {
    id: "youtube_writes.list_playlists",
    mcpTools: ["playlist_list"],
    domain: "youtube_writes",
    permission: "READ",
    description: "The bound channel's playlists with their privacy (`playlist_list`).",
  },
  {
    id: "youtube_writes.create_playlist",
    mcpTools: ["playlist_create"],
    domain: "youtube_writes",
    permission: "EXECUTE",
    description:
      "Create a playlist on the bound channel (`playlist_create`), private by default; unlisted or public too (owner msg 4782, ADR 0048 amendment). A real YouTube write; expectedChannelId, when given, must be the bound channel; logged.",
  },
  {
    id: "youtube_writes.update_playlist",
    mcpTools: ["playlist_update"],
    domain: "youtube_writes",
    permission: "EXECUTE",
    description:
      "Change a playlist's title, description or privacy (`playlist_update`) -- private, unlisted or public (owner msg 4782, ADR 0048 amendment). A real YouTube write on a playlist of the bound channel; logged. Deleting a playlist is the owner's.",
  },
  {
    id: "youtube_writes.edit_playlist_items",
    mcpTools: ["playlist_add_videos", "playlist_remove_videos"],
    domain: "youtube_writes",
    permission: "EXECUTE",
    description: "Add videos to or remove them from a playlist of the bound channel (`playlist_add_videos`, `playlist_remove_videos`). Real YouTube writes, per-video results; logged.",
  },
  {
    id: "youtube_writes.set_privacy",
    mcpTools: ["agent_set_privacy"],
    domain: "youtube_writes",
    permission: "EXECUTE",
    description:
      "BL-216: make one of the bound channel's videos or playlists private or unlisted, or a playlist public (`agent_set_privacy`, dryRun by default; owner msg 4782). A video is never made public; a scheduled video and the current live broadcast stay the owner's. A real YouTube write through the video-details / playlist writes (Live writes); logged with the previous status.",
  },
  // BL-217 (WORKER_CAPABILITIES_PLAN.md stage 3): the Factory Operator's channel tools for the worker's own channel.
  {
    id: "channel_production.read_plans",
    mcpTools: ["agent_plan_get", "agent_plan_list", "agent_plan_todo"],
    domain: "channel_production",
    permission: "READ",
    description:
      "This channel's generation plans as the Factory Operator sees them (`agent_plan_get`, `agent_plan_list`, `agent_plan_todo`): the same input and output as factory_plan_get / _list / _todo. Local reads.",
  },
  {
    id: "channel_production.write_plans",
    mcpTools: ["agent_plan_create", "agent_plan_import", "agent_plan_update", "agent_plan_close", "agent_plan_report", "agent_plan_clone_group", "agent_plan_request_recheck", "agent_plan_withdraw_recheck"],
    domain: "channel_production",
    permission: "DRAFT",
    description:
      "Make and keep this channel's generation plans (create, import, update, close, report results, clone a wave, request or withdraw a re-check), the same as the factory_plan_* tools. Local only; the owner still judges every attempt; running a stage (paid) is not here. Logged.",
  },
  {
    id: "channel_production.read_storyboards",
    mcpTools: ["agent_storyboard_get", "agent_storyboard_list"],
    domain: "channel_production",
    permission: "READ",
    description:
      "This channel's storyboards (`agent_storyboard_get`, `agent_storyboard_list`), as factory_storyboard_get / _list.",
  },
  {
    id: "channel_production.write_storyboards",
    mcpTools: ["agent_storyboard_create", "agent_storyboard_update", "agent_storyboard_submit", "agent_storyboard_reply", "agent_storyboard_attach_render"],
    domain: "channel_production",
    permission: "DRAFT",
    description:
      "Write this channel's storyboards and send them to the owner (create, update, submit, reply, attach the final render), as the factory_storyboard_* tools. The owner comments and approves in the Web UI only. Logged.",
  },
  {
    id: "channel_production.video_numbers",
    mcpTools: ["agent_video_create"],
    domain: "channel_production",
    permission: "DRAFT",
    description:
      "Reserve the next video number of this channel (`agent_video_create`), as factory_video_create. Local and synced; nothing generated or sent to YouTube. Logged.",
  },
  {
    id: "channel_production.read_videos",
    mcpTools: ["agent_video_list", "agent_video_get_cost"],
    domain: "channel_production",
    permission: "READ",
    description:
      "This channel's video numbers and one video's visual cost (`agent_video_list`, `agent_video_get_cost`), as factory_video_list / _get_cost.",
  },
  {
    id: "channel_production.read_jobs",
    mcpTools: ["agent_jobs_list", "agent_gemini_get_job"],
    domain: "channel_production",
    permission: "READ",
    description:
      "This channel's media jobs on every computer and its Gemini jobs (`agent_jobs_list`, `agent_gemini_get_job`), as factory_jobs_list / factory_gemini_get_job.",
  },
  {
    id: "channel_production.read_live",
    mcpTools: ["agent_live_get_status"],
    domain: "channel_production",
    permission: "READ",
    description:
      "This channel's live stream status, segments, translations, encoder speed and lag, the upload limit, and the stream's source (published videos or the segment library, with the segment and track playing) (`agent_live_get_status`), as factory_live_get_status for this channel. Switching the source is the owner's, in the app.",
  },
  {
    id: "channel_production.write_live",
    mcpTools: ["agent_live_map_sources", "agent_live_save_localizations"],
    domain: "channel_production",
    permission: "DRAFT",
    description:
      "Map published videos to their original files and save the stream's translations (`agent_live_map_sources`, `agent_live_save_localizations`), as the factory_live_* tools. Local only: the owner builds rotations and starts streams; the app writes translations at the owner's Start. Logged.",
  },
  // BL-223 (CHANNEL_BRANDING_PLAN.md §5, ADR 0050): the channel's description, keywords and banner -- a draft for the owner.
  {
    id: "channel_production.read_branding",
    mcpTools: ["agent_channel_get_branding"],
    domain: "channel_production",
    permission: "READ",
    description:
      "This channel's branding draft (description, keywords, banner), the channel on YouTube now (name, avatar, description, keywords, banner; 1 quota unit) and the last apply (`agent_channel_get_branding`), as factory_channel_get_branding.",
  },
  {
    id: "channel_production.write_branding",
    mcpTools: ["agent_channel_save_branding"],
    domain: "channel_production",
    permission: "DRAFT",
    description:
      "Save this channel's description, keywords and banner as a draft (`agent_channel_save_branding`; the banner a file in your workspace's 99 Data Exchange/Sent to YTM/), as factory_channel_save_branding. Local only: only the owner's «Применить» in the app writes it to YouTube; the name and avatar are YouTube Studio's. Logged.",
  },
  // BL-225 (WEEKLY_PUBLISHING_PLAN.md stage 1 item 5, ADR 0051): the channel's weekly publishing plan -- a draft for the owner.
  {
    id: "channel_production.read_publishing_plan",
    mcpTools: ["agent_publishing_plan_get", "agent_publishing_plan_list", "agent_publishing_template_get"],
    domain: "channel_production",
    permission: "READ",
    description:
      "This channel's weekly publishing plans: one week with every slot's approval, veto and status, or the list newest first (`agent_publishing_plan_get`, `agent_publishing_plan_list`), as factory_publishing_plan_get / _list.",
  },
  {
    id: "channel_production.write_publishing_plan",
    mcpTools: ["agent_publishing_plan_save"],
    domain: "channel_production",
    permission: "DRAFT",
    description:
      "Save this channel's weekly publishing plan as a draft (`agent_publishing_plan_save`: a Monday weekStart, the channel's time zone, slots with date and local publish time), as factory_publishing_plan_save. Synced to the other computers; only the owner approves, revokes or vetoes a slot in the app, and changing an approved slot needs him again. Nothing is sent to YouTube. Logged.",
  },
  // BL-235 (owner msgs 3806/3807): the one answer to "is this publishing day covered" for the worker's own channel.
  {
    id: "channel_production.read_publishing_coverage",
    mcpTools: ["agent_publishing_coverage"],
    domain: "channel_production",
    permission: "READ",
    description:
      "This channel's publishing days from today in its time zone (`agent_publishing_coverage`, days 1-30, default 7), as factory_publishing_coverage: each covered (a video published or scheduled that day with every tracked translation), missing_translations (with the languages) or gap, the video ids per day, covered days in a row and asOf (the synced copy's age). The same answer as the owner's calendar and weekly plan. A LOCAL read.",
  },
  // BL-281 stage 3 (REVIEW_CHANGES_PLAN.md §5.5, ADR 0078 §6): a package's changes since the owner's last decision, checked against its
  // reviewChanges (or a draft list) -- a read that decides nothing.
  {
    id: "channel_production.check_review_changes",
    mcpTools: ["agent_review_changes_check"],
    domain: "channel_production",
    permission: "READ",
    description:
      "The changes of this channel's release package since the owner's last review decision on its video (`agent_review_changes_check`, as factory_review_changes_check): the segments the program detected (time range on the new video, kinds picture / sound / timing) with which reviewChanges entries cover them, the packaging differences, every entry with its problems and the nothing-detected ones, the state (checking with a wait id for agent_wait target review_changes, ready, no_baseline, unavailable with a reason, ...) and the package scan's hold from the manifest on disk. A draft `changes` list is tested for that answer only. Read-only: it never decides, writes the manifest or changes the hold.",
  },
  // BL-232 (PRD-REQ-0043): move a localization to another language code (zh-Hans -> zh-CN), same text, as a draft for the owner.
  {
    id: "localization_draft.propose_language_move",
    mcpTools: ["agent_localization_propose_language_move"],
    domain: "localization_draft",
    permission: "DRAFT",
    description:
      "Prepare a draft Change Set that moves an existing localization of this channel's videos from one language code to another (`agent_localization_propose_language_move`, e.g. zh-Hans -> zh-CN): per video the removal of the old code plus the new code with exactly the same title and description, sent by the owner as one write per video. Videos where either code is the video's own language, or whose old text is empty, are left out and listed; a video that already has the new code keeps it and only loses the old one. Never approves, never writes to YouTube.",
  },
  // BL-227 (LANGUAGES_REVIEW_PLAN.md §5, ADR 0052): a check report on a translation change set of this channel.
  {
    id: "localization_draft.report_checks",
    mcpTools: ["agent_localization_report_checks"],
    domain: "localization_draft",
    permission: "DRAFT",
    description:
      "Attach a check report to a translation change set of this channel (`agent_localization_report_checks`: per language and field a verdict pass | warn | fail with its checks, an optional note and back-translation), as factory_localization_report_checks. Every report is kept, the newest is current and shown to the owner next to the app's own checks; the owner's approve/reject is recorded next to it. A report never approves, rejects or sends. Logged.",
  },
  {
    id: "localization_draft.read_translation_requests",
    mcpTools: ["agent_localization_requests_list"],
    domain: "localization_draft",
    permission: "READ",
    description:
      "BL-227 stage 2: the owner's translation requests for this channel, newest first (`agent_localization_requests_list`), as factory_localization_requests_list -- poll it for new work (status requested).",
  },
  {
    id: "localization_draft.work_translation_requests",
    mcpTools: ["agent_localization_request_claim", "agent_localization_request_complete", "agent_localization_request_fail"],
    domain: "localization_draft",
    permission: "DRAFT",
    description:
      "BL-227 stage 2: take the owner's translation request (`agent_localization_request_claim`, one claim wins), hand in the change sets made for it (`agent_localization_request_complete`, one set per video) or give up with a reason (`agent_localization_request_fail`), as the factory_localization_request_* tools. The sets still wait for the owner's review; nothing is sent. Logged.",
  },
  // BL-218 (stage 4, owner msg 3402): paid work the Operator's way, within the owner's switches and limits.
  {
    id: "channel_production.factory_sessions",
    mcpTools: ["agent_factory_start_session", "agent_factory_stop_session"],
    domain: "channel_production",
    permission: "EXECUTE",
    description:
      "BL-218: start and stop a paid GPU session for this channel the Factory Operator's way (`agent_factory_start_session`, `agent_factory_stop_session`), as factory_media_start_session / _stop_session: approved by itself only within the owner's factory limits and while the owner's factory-sessions switch is on, otherwise it waits for the owner. Logged.",
  },
  {
    id: "channel_production.read_factory_sessions",
    mcpTools: ["agent_factory_get_session", "agent_factory_get_job"],
    domain: "channel_production",
    permission: "READ",
    description:
      "This channel's factory sessions and their jobs (`agent_factory_get_session`, `agent_factory_get_job`), as factory_media_get_session / _get_job.",
  },
  {
    id: "channel_production.factory_jobs",
    mcpTools: ["agent_factory_create_job", "agent_factory_cancel_job", "agent_plan_run_stage", "agent_plan_rerun"],
    domain: "channel_production",
    permission: "EXECUTE",
    description:
      "Run and cancel media jobs in this channel's factory session, and run plan stages and reruns (`agent_factory_create_job`, `agent_factory_cancel_job`, `agent_plan_run_stage`, `agent_plan_rerun`), as the factory_* tools: GPU time inside a session already started within the owner's limits. Logged.",
  },
  {
    id: "channel_production.gemini_status",
    mcpTools: ["agent_gemini_get_status"],
    domain: "channel_production",
    permission: "READ",
    description:
      "The Gemini catalog, the owner's switch and limits and what is left of them (`agent_gemini_get_status`), as factory_gemini_get_status -- the spend shown is the whole account's, not this channel's.",
  },
  {
    id: "channel_production.gemini_jobs",
    mcpTools: ["agent_gemini_create_job"],
    domain: "channel_production",
    permission: "EXECUTE",
    description:
      "A paid Gemini image or video job for this channel (`agent_gemini_create_job`), as factory_gemini_create_job: only while the owner's Gemini switch is on and within the owner's per-day / per-month limits (a dry run is free). Logged.",
  },
  // BL-236 (FO-REQ-0050 §3, ADR 0057): speech takes for this channel on the same paid terms; its voices read-only (designing and
  // approving a voice stay with the owner and the Operator -- no capability names them).
  {
    id: "channel_production.speech_status",
    mcpTools: ["agent_speech_get_status", "agent_speech_get_job"],
    domain: "channel_production",
    permission: "READ",
    description:
      "Speech through Gemini TTS or ElevenLabs: each provider's switch, limits (Gemini in USD, ElevenLabs in characters) and usage, models and prices (`agent_speech_get_status`), and this channel's speech jobs (`agent_speech_get_job`), as factory_speech_get_status / _get_job.",
  },
  {
    id: "channel_production.voices",
    mcpTools: ["agent_voice_list"],
    domain: "channel_production",
    permission: "READ",
    description: "This channel's designed voices and their previews (`agent_voice_list`), as factory_voice_list. Only an approved voice speaks.",
  },
  {
    id: "channel_production.speech_jobs",
    mcpTools: ["agent_speech_create_job"],
    domain: "channel_production",
    permission: "EXECUTE",
    description:
      "A paid speech take for this channel in one of its approved voices (`agent_speech_create_job`), as factory_speech_create_job: only while that provider's owner switch is on and within its limits (a dry run is free). Logged.",
  },
  {
    id: "youtube_writes.list_worker_actions",
    mcpTools: ["agent_list_worker_actions"],
    domain: "youtube_writes",
    permission: "READ",
    description: "This channel's worker log on this computer (`agent_list_worker_actions`): every real write call above, refused ones included, 90 days.",
  },
];

/** The literal capability inventory, for tests that tie it to the real MCP tool registry (BL-118 drift test). */
export function listAgentCapabilityDescriptors(): readonly AgentCapabilityDescriptor[] {
  return AGENT_CAPABILITIES;
}



/**
 * Owner spec §9: "The exact metrics must follow the ACTUAL data currently collected. Do not
 * invent unavailable metrics... Every result must include metric definitions." Covers exactly the
 * metric-name literals `src/lib/analytics/contracts.ts` already defines (`ANALYTICS_METRIC_NAMES`/
 * `CHANNEL_OVERVIEW_METRIC_NAMES`) -- never a name invented here. Descriptions are standard
 * YouTube Analytics API metric semantics (the same "captured, not independently re-verified"
 * discipline `ANALYTICS_METRIC_NAMES`'s own doc comment already applies to the metric names
 * themselves), not a claim about this specific channel's data.
 */
const METRIC_DEFINITIONS: Record<string, Omit<MetricDefinition, "name">> = {
  views: { description: "Number of times the video was viewed.", unit: "count" },
  redViews: { description: "Views by YouTube Premium (formerly \"Red\") members.", unit: "count" },
  engagedViews: { description: "Views YouTube counts as meaningfully engaged with, not just started.", unit: "count" },
  comments: { description: "Number of comments posted on the video.", unit: "count" },
  likes: { description: "Number of likes on the video.", unit: "count" },
  dislikes: { description: "Number of dislikes on the video.", unit: "count" },
  videosAddedToPlaylists: { description: "Number of times this video was added to any playlist.", unit: "count" },
  videosRemovedFromPlaylists: { description: "Number of times this video was removed from any playlist.", unit: "count" },
  shares: { description: "Number of times the video was shared.", unit: "count" },
  estimatedMinutesWatched: { description: "Estimated total watch time.", unit: "minutes" },
  estimatedRedMinutesWatched: { description: "Estimated watch time by YouTube Premium members.", unit: "minutes" },
  averageViewDuration: { description: "Average watch time per view.", unit: "seconds" },
  averageViewPercentage: { description: "Average percentage of the video's duration watched per view.", unit: "rate_percent" },
  subscribersGained: { description: "Number of subscribers gained, attributed to this video/channel.", unit: "count" },
  subscribersLost: { description: "Number of subscribers lost, attributed to this video/channel.", unit: "count" },
  annotationClickThroughRate: { description: "Click-through rate on annotations (legacy feature).", unit: "ratio" },
  annotationCloseRate: { description: "Close rate on annotations (legacy feature).", unit: "ratio" },
  annotationImpressions: { description: "Number of annotation impressions (legacy feature).", unit: "count" },
  annotationClickableImpressions: { description: "Number of clickable annotation impressions (legacy feature).", unit: "count" },
  annotationClosableImpressions: { description: "Number of closable annotation impressions (legacy feature).", unit: "count" },
  annotationClicks: { description: "Number of annotation clicks (legacy feature).", unit: "count" },
  annotationCloses: { description: "Number of annotation closes (legacy feature).", unit: "count" },
  cardClickRate: { description: "Click-through rate on cards.", unit: "ratio" },
  cardTeaserClickRate: { description: "Click-through rate on card teasers.", unit: "ratio" },
  cardImpressions: { description: "Number of card impressions.", unit: "count" },
  cardTeaserImpressions: { description: "Number of card teaser impressions.", unit: "count" },
  cardClicks: { description: "Number of card clicks.", unit: "count" },
  cardTeaserClicks: { description: "Number of card teaser clicks.", unit: "count" },
};

function getMetricDefinitions(names: readonly string[]): MetricDefinition[] {
  return names.map((name) => {
    const known = METRIC_DEFINITIONS[name];
    // A metric name the caller/analytics layer used but this lookup doesn't recognize is
    // reported honestly, never silently dropped or given a fabricated description (owner spec
    // §9: "Do not invent unavailable metrics" cuts both ways -- also don't invent a definition).
    return known
      ? { name, ...known }
      : { name, description: "No definition recorded for this metric name.", unit: "count" as const };
  });
}

type StoredChannelForContext = {
  channelId: string;
  title: string;
  lastSyncedAt: Date | null;
  /** BL-118: when the channel was created on YouTube (RFC 3339); absent/null until a sync recorded it. */
  publishedAt?: string | null;
};

type StoredVideoForContext = {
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
  durationSeconds?: number | null;
  liveBroadcastContent?: string | null;
  tags?: string[] | null;
  contentFormat?: "shorts" | "live" | "regular" | null;
};

type StoredEditorialProfileForContext = {
  version: number;
  targetAudience: string | null;
  toneNotes: string | null;
  terminologyNotes: string | null;
  titleConstraints: string | null;
  descriptionConstraints: string | null;
  updatedAt: string;
};

type ServiceDependencies = {
  /** Phase 12: true inside a channel-bound agent session (`src/lib/agent-session`). Optional. */
  isAgentSession?: () => boolean;
  getProductVersion(): string;
  getSchemaVersion(): number;
  // Slice B -- reused unchanged from `changesets`' own channel/video store adapter
  // (`createChannelVideoStoreAdapter`), the same local-sync mirror `ai-localization` already
  // reads (AGENTS.md §D: no parallel read path).
  channelStore: {
    getChannel(channelId: string): Promise<StoredChannelForContext | null>;
    listVideosByChannel(channelId: string): Promise<StoredVideoForContext[]>;
  };
  // Delegates to `ai-localization`'s own `getEditorialProfile` service function unchanged --
  // never a second read of `channel_editorial_profiles`.
  getEditorialProfile(channelId: string): Promise<StoredEditorialProfileForContext | null>;
  // Delegates to `src/lib/db.ts`'s `getChannelTargetLanguages` (the same function
  // `src/lib/localization/` itself reads) -- never a second parser of `target_languages_json`.
  getTrackedLanguages(channelId: string): Promise<string[]>;
  /** BL-178: the channel's language baseline (Languages -> Language defaults; `db.getChannelExpectedLanguages`). Optional. */
  getChannelLanguageBaseline?(channelId: string): Promise<{ defaultLanguage: string | null; defaultAudioLanguage: string | null }>;
  /** BL-178 part C: `localization`'s translation alerts for the channel (the Languages badge's list). Optional. */
  getTranslationAlerts?(channelId: string): Promise<{ byLanguage: Record<string, number>; videos: Array<{ videoId: string; missingLanguages: string[] }> }>;
  // Slice C -- delegates to `analyticsCore`'s own `getChannelOverview`/`listMetrics` unchanged
  // (AGENTS.md §D: no parallel analytics read path, no new YouTube call of this module's own).
  // Both take `input: unknown` and do their OWN internal validation/credential-resolution/
  // active-channel check, exactly as `src/lib/analytics/services.ts` already implements it --
  // this module forwards its own (already-schema-validated) input straight through, unmodified.
  getChannelOverview(input: unknown): Promise<{
    channelId: string;
    startDate: string;
    endDate: string;
    previousStartDate: string;
    previousEndDate: string;
    daily: Array<{ date: string; views: number; estimatedMinutesWatched: number; subscribersGained: number; subscribersLost: number }>;
    currentTotals: { views: number; estimatedMinutesWatched: number; subscribersGained: number; subscribersLost: number };
    previousTotals: { views: number; estimatedMinutesWatched: number; subscribersGained: number; subscribersLost: number };
    /** Phase 13 slice 13.7: the two compared periods straddle YouTube's 2026-08-27 view-counting change. */
    viewCountingChangeInComparison?: boolean;
    /** BL-118: where the figures came from, and when the stored rows were last collected (local source only). */
    source?: "live" | "local";
    collectedAt?: string | null;
  }>;
  /**
   * BL-282: videoId -> stored content format (null = unknown) of every stored video of the channel, deleted ones included -- the same
   * label read as Reach / traffic (`listVideoContentFormats`), so a video lands in the same bucket in every tool. Optional: absent =
   * read from `channelStore.listVideosByChannel`.
   */
  listVideoContentFormats?(channelId: string): Promise<ReadonlyMap<string, "shorts" | "live" | "regular" | null>>;
  /** BL-282: the channel's totals per content format (`analyticsCore.getChannelFormatOverview`). Optional: absent = per-format figures unavailable. */
  getChannelFormatOverview?(input: unknown): Promise<ChannelFormatOverview>;
  listMetrics(input: unknown): Promise<{
    channelId: string;
    rows: Array<{ videoId: string; metricDate: string; metricName: string; metricValue: number }>;
  }>;
  /** Injected for deterministic tests, same convention `analyticsCore`'s own `clock` dependency
   * uses -- the only source of "now" this module's own freshness envelope ever reads. */
  now(): Date;
  // Slice D -- delegates to `assetCatalogCore`'s own `listAssets`/`getAssetContext` unchanged
  // (AGENTS.md §D). Neither does credential/channel checking of its own -- mirrors slice B's
  // convention (see `assetCatalogListAssets`/`assetCatalogGetAssetContext` below).
  assetCatalogListAssets(input: unknown): Promise<{ assets: CreativeAsset[] }>;
  assetCatalogGetAssetContext(input: unknown): Promise<CreativeAsset>;
  // Slice E -- delegates to `aiLocalizationCore`'s own already-existing `getGenerationProvenance`
  // unchanged (AGENTS.md §D). No credential/channel checking of its own -- mirrors slice B's
  // convention, same as the asset-catalog delegates above.
  aiLocalizationGetGenerationProvenance(input: unknown): Promise<StoredGenerationProvenance | null>;
  // Slice G -- delegates to `contentProposalCore`'s own `createContentProposal`/
  // `getContentProposal`/`listContentProposals` unchanged (AGENTS.md §D). No credential/channel
  // checking of its own -- mirrors slice B's convention, same as every delegate above.
  contentProposalCreateContentProposal(
    input: unknown,
    callOrigin: { createdVia: CreatedVia; agentApiVersion?: string | null }
  ): Promise<ContentProposal>;
  contentProposalGetContentProposal(input: unknown): Promise<ContentProposal>;
  contentProposalListContentProposals(input: unknown): Promise<{ proposals: ContentProposal[] }>;
  // Slice G2 -- delegates to `contentProposalCore`'s own `registerExternalArtifact`/
  // `listProposalArtifacts` unchanged (AGENTS.md §D).
  contentProposalRegisterExternalArtifact(
    input: unknown,
    callOrigin: { createdVia: CreatedVia; agentApiVersion?: string | null }
  ): Promise<ProposalArtifactLink>;
  contentProposalListProposalArtifacts(input: unknown): Promise<{ artifacts: ProposalArtifactLink[] }>;
  // Slice I -- delegates to `operationsInstructionsCore`'s own `listOperationsFiles`/
  // `getOperationsFile` unchanged (AGENTS.md §D). No credential/channel checking -- this
  // capability is not channel-scoped at all (one global, operator-configured workspace path).
  operationsWorkspaceListFiles(input: unknown): Promise<OperationsWorkspaceListResult>;
  operationsWorkspaceGetFile(input: unknown): Promise<OperationsWorkspaceFileResult>;
  // Slice K -- delegates to `comparableContentCore`'s own `findComparableVideos` unchanged
  // (AGENTS.md §D). No credential/channel checking of its own -- mirrors slice B's convention,
  // same as every delegate above; the MCP/CLI caller checks `assertActiveChannel` first.
  findComparableVideos(input: unknown): Promise<FindComparableVideosResult>;
  // Slice L -- delegates to `assetPerformanceCore`'s own `listAssetPerformance` unchanged
  // (AGENTS.md §D). Same non-channel-checking convention as `findComparableVideos` above.
  listAssetPerformance(input: unknown): Promise<ListAssetPerformanceResult>;
};

/** BL-282: the count metrics a per-format sum may add up; averages and rates (averageViewDuration, averageViewPercentage, ...) never. */
const ADDITIVE_VIDEO_METRICS = new Set(["views", "engagedViews", "redViews", "estimatedMinutesWatched", "estimatedRedMinutesWatched", "subscribersGained", "subscribersLost", "likes", "dislikes", "comments", "shares"]);

function videoRowsByFormat(rows: ReadonlyArray<{ videoId: string; metricName: string; metricValue: number; contentFormat: "shorts" | "live" | "regular" | null }>) {
  const out = {} as Record<"shorts" | "live" | "regular" | "unknown", { videos: number; totals: Record<string, number> }>;
  for (const bucket of CONTENT_FORMAT_BUCKETS) {
    const inBucket = rows.filter((row) => bucketOf(row.contentFormat) === bucket);
    const totals: Record<string, number> = {};
    for (const row of inBucket) if (ADDITIVE_VIDEO_METRICS.has(row.metricName)) totals[row.metricName] = (totals[row.metricName] ?? 0) + row.metricValue;
    out[bucket] = { videos: new Set(inBucket.map((row) => row.videoId)).size, totals };
  }
  return out;
}

export function createAgentOperationsServices(deps: ServiceDependencies) {
  return {
    /**
     * Owner spec §4's `get_system_capabilities()`. Pure with respect to this module's own state
     * (no I/O beyond the two injected lookups) -- always reflects exactly what is implemented in
     * THIS running instance, never a static aspirational list (owner spec §25: "Do not implement
     * empty fake tools merely to fill this list").
     */
    async getSystemCapabilities(input: unknown): Promise<SystemCapabilities> {
      parseWithSchema(getSystemCapabilitiesInputSchema, input, "get system capabilities input");

      const output: SystemCapabilities = {
        productVersion: deps.getProductVersion(),
        agentApiVersion: AGENT_API_VERSION,
        // Phase 12 (owner decision D2): the global operations workspace is operator-only -- a
        // channel-bound agent session never lists capabilities it cannot call.
        capabilities: deps.isAgentSession?.()
          ? AGENT_CAPABILITIES.filter((capability) => capability.domain !== "operations_workspace")
          : AGENT_CAPABILITIES,
        dataDomains: [...AGENT_DATA_DOMAINS],
        actionClasses: PERMISSION_CLASSES,
        grantedPermissions: GRANTED_PERMISSIONS,
        plannedFutureCapabilities: PLANNED_FUTURE_CAPABILITIES,
        schemaVersions: {
          app: deps.getSchemaVersion(),
        },
      };

      return parseWithSchema(systemCapabilitiesOutputSchema, output, "get system capabilities output");
    },

    /**
     * Slice B, owner spec §7. Channel-scoping (verifying `channelId` is the caller's active
     * channel) is deliberately NOT done here -- this module's schemas carry no `credentialRef`,
     * mirroring `ai-localization`'s own convention, so the MCP/CLI callers do that check
     * themselves before ever calling this function (see `src/mcp/server.ts`'s
     * `agentGetChannelContext` handler for the actual `assertActiveChannel` call).
     */
    async getChannelContext(input: unknown): Promise<ChannelContext> {
      const parsedInput = parseWithSchema(getChannelContextInputSchema, input, "get channel context input");

      const channel = await deps.channelStore.getChannel(parsedInput.channelId);
      if (!channel) {
        throw new DomainError({
          code: "DATA_NOT_SYNCED",
          message: "Channel has not been synchronized yet",
          details: { channelId: parsedInput.channelId },
        });
      }

      const [videos, profile, trackedLanguages, baseline, alerts] = await Promise.all([
        deps.channelStore.listVideosByChannel(channel.channelId),
        deps.getEditorialProfile(channel.channelId),
        deps.getTrackedLanguages(channel.channelId),
        deps.getChannelLanguageBaseline?.(channel.channelId) ?? Promise.resolve({ defaultLanguage: null, defaultAudioLanguage: null }),
        deps.getTranslationAlerts?.(channel.channelId) ?? Promise.resolve(null),
      ]);
      // BL-178 (FO-REQ-0022 item 3): the same rule as Languages -> Language defaults and the Batch write -- a field is compared only
      // when the baseline sets it, case-insensitively; a missing value deviates once a baseline exists.
      const hasBaseline = baseline.defaultLanguage !== null || baseline.defaultAudioLanguage !== null;
      const deviates = (own: string | null, expected: string | null) => expected !== null && !sameLanguage(own, expected);
      const languageDeviations = hasBaseline
        ? videos
            .filter((video) => deviates(video.defaultLanguage, baseline.defaultLanguage) || deviates(video.defaultAudioLanguage, baseline.defaultAudioLanguage))
            .map((video) => ({ videoId: video.videoId, defaultLanguage: video.defaultLanguage, defaultAudioLanguage: video.defaultAudioLanguage }))
        : [];

      const output: ChannelContext = {
        channelId: channel.channelId,
        title: channel.title,
        lastSyncedAt: channel.lastSyncedAt ? channel.lastSyncedAt.toISOString() : null,
        channelStartDate: channel.publishedAt ? channel.publishedAt.slice(0, 10) : null,
        syncedVideoCount: videos.length,
        // Explicit projection: the stored profile also carries its own `channelId` (redundant
        // with this context's top-level one), which the strict output schema rejects.
        editorialProfile: profile
          ? {
              version: profile.version,
              targetAudience: profile.targetAudience,
              toneNotes: profile.toneNotes,
              terminologyNotes: profile.terminologyNotes,
              titleConstraints: profile.titleConstraints,
              descriptionConstraints: profile.descriptionConstraints,
              updatedAt: profile.updatedAt,
            }
          : null,
        trackedLanguages,
        languageBaseline: hasBaseline ? baseline : null,
        languageDeviations,
        ...(alerts
          ? {
              missingTranslations: {
                videoCount: alerts.videos.length,
                byLanguage: alerts.byLanguage,
                videos: alerts.videos.map((video) => ({ videoId: video.videoId, missingLanguages: video.missingLanguages })),
              },
            }
          : {}),
      };

      return parseWithSchema(channelContextOutputSchema, output, "get channel context output");
    },

    /**
     * Slice B, owner spec §8. Same channel-scoping note as `getChannelContext` above -- enforced
     * by the caller (MCP/CLI), not here. `include` selects which sections are computed and
     * returned (owner spec §23: "Optimize for repeatable agent workflows and token efficiency");
     * omitted = every section this slice supports (`ALL_VIDEO_CONTEXT_SECTIONS`).
     */
    async getVideoContext(input: unknown): Promise<VideoContext> {
      const parsedInput = parseWithSchema(getVideoContextInputSchema, input, "get video context input");
      const sections: VideoContextSection[] = parsedInput.include ?? [...ALL_VIDEO_CONTEXT_SECTIONS];

      const videos = await deps.channelStore.listVideosByChannel(parsedInput.channelId);
      const video = videos.find((v) => v.videoId === parsedInput.videoId);
      if (!video) {
        throw new DomainError({
          code: "DATA_NOT_SYNCED",
          message: "video_id does not belong to this channel's synchronized data (wrong channel, or not synced)",
          details: { channelId: parsedInput.channelId, videoId: parsedInput.videoId },
        });
      }

      const output: VideoContext = {
        videoId: video.videoId,
        channelId: video.channelId,
        includedSections: sections,
      };

      if (sections.includes("metadata")) {
        output.metadata = {
          videoId: video.videoId,
          channelId: video.channelId,
          title: video.title,
          description: video.description,
          publishedAt: video.publishedAt,
          privacyStatus: video.privacyStatus,
          defaultLanguage: video.defaultLanguage,
          defaultAudioLanguage: video.defaultAudioLanguage,
          lastSyncedAt: video.lastSyncedAt.toISOString(),
          // FO-REQ-0015 item 6: stored by the sync, null when unknown.
          durationSeconds: video.durationSeconds ?? null,
          liveBroadcastContent: video.liveBroadcastContent ?? null,
          // FO-REQ-0056: stored by the sync; null when not read yet.
          tags: video.tags ?? null,
          // BL-282: from YouTube Analytics or an app-run broadcast; null = unknown, never guessed.
          contentFormat: video.contentFormat ?? null,
        };
      }

      if (sections.includes("localizations")) {
        output.localizations = Object.entries(video.existingLocalizations).map(([language, value]) => ({
          language,
          title: value.title,
          description: value.description,
        }));
      }

      return parseWithSchema(videoContextOutputSchema, output, "get video context output");
    },

    /**
     * Slice C, owner spec §9. Thin wrapper over `analyticsCore.getChannelOverview` -- forwards
     * its own already-validated input unchanged (`credentialRef` REQUIRED here, not optional --
     * see `queryChannelAnalyticsInputSchema`'s own doc comment for why), so `analyticsCore`'s own
     * active-channel/credential/date-range validation is the single, authoritative check (no
     * second, redundant check here). A LIVE YouTube Analytics API read (counts against that API's
     * quota) -- see the `analytics.query_channel_analytics` capability description for this
     * caveat surfaced to the agent up front.
     */
    async queryChannelAnalytics(input: unknown): Promise<ChannelAnalyticsContext> {
      const parsedInput = parseWithSchema(queryChannelAnalyticsInputSchema, input, "query channel analytics input");
      const granularity = parsedInput.granularity ?? "day";
      const contentFormat = parsedInput.contentFormat;
      const preferLocal = parsedInput.refresh !== true;
      // Days this recent were collected inside YouTube's reporting lag and are re-collected by every automatic run: provisional.
      const provisionalFromDate = new Date(deps.now().getTime() - 7 * 86_400_000).toISOString().slice(0, 10);
      const freshnessOf = (local: boolean, collectedAt: string | null, what: string): ChannelAnalyticsContext["freshness"] =>
        local
          ? {
              source: "local_collected_data",
              asOf: collectedAt ?? deps.now().toISOString(),
              note: `Read from the ${what} this app collected and stored locally (no live YouTube call, no quota); asOf is when they were last collected. YouTube itself reports this data with a 1-2 day lag, and days from ${provisionalFromDate} on are PROVISIONAL: the automatic collection re-collects them daily, so they may still change. Pass refresh=true for a live read.`,
            }
          : {
              source: "live_youtube_analytics_api",
              asOf: deps.now().toISOString(),
              note: "Fetched live from the YouTube Analytics API for this call -- YouTube itself typically reports this data with a 1-2 day lag behind real time (see docs/ARCHITECTURE.md §14.8). It counts against that API's quota.",
            };
      const coverageOf = (formats: ChannelFormatOverview | null): ChannelAnalyticsContext["formatCoverage"] =>
        formats
          ? {
              status: formats.status,
              reason: formats.reason,
              source: formats.source === "local" ? "local_collected_data" : formats.source === "live" ? "live_youtube_analytics_api" : null,
              coveredRanges: formats.coveredRanges,
              ...(formats.reason === "query_failed" ? { errorCode: formats.errorCode ?? null } : {}),
            }
          : { status: "unavailable", reason: "not_collected", source: null, coveredRanges: [] };

      // BL-282: one content format only -- the answer never falls back to the all-formats figures.
      if (contentFormat) {
        const [formats, channel] = await Promise.all([
          deps.getChannelFormatOverview
            ? deps.getChannelFormatOverview({
                credentialRef: parsedInput.credentialRef,
                channelId: parsedInput.channelId,
                startDate: parsedInput.startDate,
                endDate: parsedInput.endDate,
                preferLocal,
                allowLive: true,
              })
            : Promise.resolve(null),
          deps.channelStore.getChannel(parsedInput.channelId),
        ]);
        if (!formats || formats.status !== "ok" || !formats.current) {
          // Review of stage 1: a live read refused for a known reason passes that code through (reads switched off, quota spent).
          if (formats?.errorCode === "analytics_reads_disabled" || formats?.errorCode === "youtube_quota_exceeded") {
            throw new DomainError({ code: formats.errorCode, message: formats.errorMessage ?? "The live per-format read was refused." });
          }
          throw new DomainError({
            code: "content_format_unavailable",
            message: `Per-format channel figures are not available for this period (${formats?.reason ?? "not_collected"}); the all-formats figures are returned without contentFormat.`,
            details: { reason: formats?.reason ?? "not_collected", coveredRanges: formats?.coveredRanges ?? [] },
          });
        }
        const channelStartDate = channel?.publishedAt ? channel.publishedAt.slice(0, 10) : null;
        const { status: previousStatus, note: previousNote } = describePreviousPeriod({
          previousStartDate: formats.previousStartDate,
          previousEndDate: formats.previousEndDate,
          channelStartDate,
        });
        const bucket = formats.current[contentFormat];
        const daily = bucket.daily;
        const collectedAt = formats.source === "local" ? formats.collectedAt : null;
        const output: ChannelAnalyticsContext = {
          channelId: parsedInput.channelId,
          channelStartDate,
          granularity,
          buckets: granularity === "day" ? null : bucketDailyRows({ daily, granularity, startDate: parsedInput.startDate, endDate: parsedInput.endDate }),
          previousPeriod: { status: previousStatus, note: previousNote },
          period: {
            startDate: parsedInput.startDate,
            endDate: parsedInput.endDate,
            previousStartDate: formats.previousStartDate,
            previousEndDate: formats.previousEndDate,
          },
          filters: { contentFormat },
          totalsScope: contentFormat,
          byFormat: null,
          formatCoverage: coverageOf(formats),
          unknownFormatVideos: formats.unknownFormatVideos,
          metricDefinitions: getMetricDefinitions(CHANNEL_OVERVIEW_METRIC_NAMES),
          freshness: freshnessOf(formats.source === "local", collectedAt, "per-format channel totals"),
          daily: granularity === "day" ? daily : [],
          currentTotals: bucket.totals,
          previousTotals: previousStatus === "predates_channel" || !formats.previous ? null : formats.previous[contentFormat],
          viewCountingChangeInComparison: rangesStraddleViewCountingChange(
            { startDate: parsedInput.startDate, endDate: parsedInput.endDate },
            { startDate: formats.previousStartDate, endDate: formats.previousEndDate }
          ),
        };
        return parseWithSchema(channelAnalyticsContextOutputSchema, output, "query channel analytics output");
      }

      // BL-118: answer from the locally stored channel totals when they cover the range (no live call, no quota); `refresh` forces a live read.
      const [overview, channel] = await Promise.all([
        deps.getChannelOverview({
          credentialRef: parsedInput.credentialRef,
          channelId: parsedInput.channelId,
          startDate: parsedInput.startDate,
          endDate: parsedInput.endDate,
          preferLocal,
        }),
        deps.channelStore.getChannel(parsedInput.channelId),
      ]);
      const channelStartDate = channel?.publishedAt ? channel.publishedAt.slice(0, 10) : null;

      const { status: previousStatus, note: previousNote } = describePreviousPeriod({
        previousStartDate: overview.previousStartDate,
        previousEndDate: overview.previousEndDate,
        channelStartDate,
      });

      const local = overview.source === "local";
      // BL-282: per format next to the all-formats totals -- stored days when they cover the period; a live read only when this answer
      // is itself live (no extra call on a local answer).
      const formats = deps.getChannelFormatOverview
        ? await deps.getChannelFormatOverview({
            credentialRef: parsedInput.credentialRef,
            channelId: parsedInput.channelId,
            startDate: parsedInput.startDate,
            endDate: parsedInput.endDate,
            preferLocal,
            allowLive: !local,
          })
        : null;
      const predates = previousStatus === "predates_channel";
      const byFormat =
        formats && formats.status === "ok" && formats.current
          ? (Object.fromEntries(
              (["shorts", "live", "regular", "unknown"] as const).map((bucket) => [
                bucket,
                { currentTotals: formats.current![bucket].totals, previousTotals: predates || !formats.previous ? null : formats.previous[bucket] },
              ])
            ) as NonNullable<ChannelAnalyticsContext["byFormat"]>)
          : null;
      const output: ChannelAnalyticsContext = {
        channelId: overview.channelId,
        channelStartDate,
        granularity,
        buckets: granularity === "day" ? null : bucketDailyRows({ daily: overview.daily, granularity, startDate: overview.startDate, endDate: overview.endDate }),
        previousPeriod: { status: previousStatus, note: previousNote },
        period: {
          startDate: overview.startDate,
          endDate: overview.endDate,
          previousStartDate: overview.previousStartDate,
          previousEndDate: overview.previousEndDate,
        },
        filters: {},
        totalsScope: "all_formats",
        byFormat,
        formatCoverage: coverageOf(formats),
        unknownFormatVideos: formats?.unknownFormatVideos ?? null,
        metricDefinitions: getMetricDefinitions(CHANNEL_OVERVIEW_METRIC_NAMES),
        freshness: freshnessOf(local, overview.collectedAt ?? null, "channel totals"),
        daily: granularity === "day" ? overview.daily : [],
        currentTotals: overview.currentTotals,
        previousTotals: predates ? null : overview.previousTotals,
        viewCountingChangeInComparison: overview.viewCountingChangeInComparison ?? false,
      };

      return parseWithSchema(channelAnalyticsContextOutputSchema, output, "query channel analytics output");
    },

    /**
     * Slice C, owner spec §9. Thin wrapper over `analyticsCore.listMetrics` -- same forwarding
     * discipline as `queryChannelAnalytics` above. A local read only (never a live YouTube call);
     * `freshness.note` deliberately points at the existing `analytics_data_quality` capability for
     * exact per-date coverage rather than recomputing that same report inline on every call.
     */
    async queryVideoAnalytics(input: unknown): Promise<VideoAnalyticsContext> {
      const parsedInput = parseWithSchema(queryVideoAnalyticsInputSchema, input, "query video analytics input");

      const { format, contentFormat, ...listInput } = parsedInput;
      const result = await deps.listMetrics(listInput);
      const metricNames = parsedInput.metricNames ?? ANALYTICS_METRIC_NAMES;
      // BL-282: each row's video format from the stored labels (listMetrics already checked the active channel); null = unknown.
      // Under a filter an unreadable label store is `content_format_unavailable` (never unfiltered rows); without one the rows stand,
      // every format unknown and no byFormat (AGENTS.md §M).
      let formatOf: ReadonlyMap<string, "shorts" | "live" | "regular" | null> | null;
      try {
        formatOf = deps.listVideoContentFormats
          ? await deps.listVideoContentFormats(result.channelId)
          : new Map((await deps.channelStore.listVideosByChannel(result.channelId)).map((video) => [video.videoId, video.contentFormat ?? null]));
      } catch (error) {
        if (contentFormat) {
          throw new DomainError({
            code: "content_format_unavailable",
            message: `The stored content formats could not be read: ${error instanceof Error ? error.message : "unknown error"}`,
          });
        }
        formatOf = null;
      }
      const withFormat = result.rows.map((row) => ({ ...row, contentFormat: formatOf?.get(row.videoId) ?? null }));
      // Review of stage 1: unknowns counted BEFORE the format filter, so a filtered answer shows how much it may be missing.
      const unknownFormatVideos = new Set(withFormat.filter((row) => row.contentFormat === null).map((row) => row.videoId)).size;
      const labelled = withFormat.filter((row) => !contentFormat || matchesContentFormat(row.contentFormat, contentFormat));

      const output: VideoAnalyticsContext = {
        channelId: result.channelId,
        period: { startDate: parsedInput.startDate ?? null, endDate: parsedInput.endDate ?? null },
        filters: { videoId: parsedInput.videoId ?? null, metricNames: parsedInput.metricNames ?? null, ...(contentFormat ? { contentFormat } : {}) },
        metricDefinitions: getMetricDefinitions(parsedInput.metricNames ?? ANALYTICS_METRIC_NAMES),
        freshness: {
          source: "local_collected_data",
          asOf: deps.now().toISOString(),
          note:
            "Reflects whatever was last collected locally (via 'Collect now' or daily auto-collection), not a live read. Call the existing analytics_data_quality tool for exact per-date coverage of this range.",
        },
        rows: format === "wide" ? [] : labelled,
        ...(contentFormat || !formatOf ? {} : { byFormat: videoRowsByFormat(labelled) }),
        unknownFormatVideos,
        ...(format ? { format } : {}),
        ...(format === "wide"
          ? { wideRows: toWideMetricRows(labelled, metricNames).map((row) => ({ ...row, contentFormat: formatOf?.get(String(row.videoId)) ?? null })) }
          : {}),
      };

      return parseWithSchema(videoAnalyticsContextOutputSchema, output, "query video analytics output");
    },

    /**
     * Slice D, owner spec §25's `list_assets`. Channel-scoping is deliberately NOT done here --
     * mirrors slice B's convention (`getChannelContext`/`getVideoContext`): the MCP/CLI caller
     * checks `channelAccessCore.assertActiveChannel` before calling this.
     */
    async listAssets(input: unknown): Promise<{ assets: CreativeAsset[] }> {
      const parsedInput = parseWithSchema(listAssetsInputSchema, input, "list assets input");
      const result = await deps.assetCatalogListAssets(parsedInput);
      return parseWithSchema(listAssetsOutputSchema, result, "list assets output");
    },

    /** Slice D, owner spec §25's `get_asset_context`. Same channel-scoping note as `listAssets`
     * above. */
    async getAssetContext(input: unknown): Promise<CreativeAsset> {
      const parsedInput = parseWithSchema(getAssetContextInputSchema, input, "get asset context input");
      const result = await deps.assetCatalogGetAssetContext(parsedInput);
      return parseWithSchema(getAssetContextOutputSchema, result, "get asset context output");
    },

    /**
     * Slice E, owner spec §22. Same channel-scoping note as `getAssetContext` above. Returns
     * `null` for a Change Set that has no recorded provenance (XLSX import, or one created before
     * this feature existed) -- never an error, and the same `null` for "doesn't exist" and
     * "belongs to another channel" (never distinguishable -- `aiLocalizationCore`'s own existing
     * behavior, unchanged here). The returned `profileVersion`/`effectiveContext` were supplied
     * by whichever caller created the Change Set, not independently attested by this server --
     * see this capability's own description in `AGENT_CAPABILITIES` above.
     */
    async getGenerationProvenance(input: unknown): Promise<StoredGenerationProvenance | null> {
      const parsedInput = parseWithSchema(getGenerationProvenanceInputSchema, input, "get generation provenance input");
      const result = await deps.aiLocalizationGetGenerationProvenance(parsedInput);
      return parseWithSchema(getGenerationProvenanceOutputSchema, result, "get generation provenance output");
    },

    /** Slice G, owner spec §18. See this capability's own description in `AGENT_CAPABILITIES`
     * above for what is and isn't validated/recorded. */
    async createContentProposal(
      input: unknown,
      callOrigin: { createdVia: CreatedVia; agentApiVersion?: string | null }
    ): Promise<ContentProposal> {
      const parsedInput = parseWithSchema(createContentProposalInputSchema, input, "create content proposal input");
      const result = await deps.contentProposalCreateContentProposal(parsedInput, callOrigin);
      return parseWithSchema(createContentProposalOutputSchema, result, "create content proposal output");
    },

    /** Slice G. Same channel-scoping note as `getAssetContext` above. */
    async getContentProposal(input: unknown): Promise<ContentProposal> {
      const parsedInput = parseWithSchema(getContentProposalInputSchema, input, "get content proposal input");
      const result = await deps.contentProposalGetContentProposal(parsedInput);
      return parseWithSchema(getContentProposalOutputSchema, result, "get content proposal output");
    },

    /** Slice G. Same channel-scoping note as `listAssets` above. */
    async listContentProposals(input: unknown): Promise<{ proposals: ContentProposal[] }> {
      const parsedInput = parseWithSchema(listContentProposalsInputSchema, input, "list content proposals input");
      const result = await deps.contentProposalListContentProposals(parsedInput);
      return parseWithSchema(listContentProposalsOutputSchema, result, "list content proposals output");
    },

    /** Slice G2, owner spec §19. See this capability's own description in `AGENT_CAPABILITIES`
     * above for what is and isn't validated/recorded. */
    async registerExternalArtifact(
      input: unknown,
      callOrigin: { createdVia: CreatedVia; agentApiVersion?: string | null }
    ): Promise<ProposalArtifactLink> {
      const parsedInput = parseWithSchema(registerExternalArtifactInputSchema, input, "register external artifact input");
      const result = await deps.contentProposalRegisterExternalArtifact(parsedInput, callOrigin);
      return parseWithSchema(registerExternalArtifactOutputSchema, result, "register external artifact output");
    },

    /** Slice G2. Same channel-scoping note as `listContentProposals` above. */
    async listProposalArtifacts(input: unknown): Promise<{ artifacts: ProposalArtifactLink[] }> {
      const parsedInput = parseWithSchema(listProposalArtifactsInputSchema, input, "list proposal artifacts input");
      const result = await deps.contentProposalListProposalArtifacts(parsedInput);
      return parseWithSchema(listProposalArtifactsOutputSchema, result, "list proposal artifacts output");
    },

    /** Slice I, owner spec §3/§30. Not channel-scoped -- one global, operator-configured
     * workspace path. See this capability's own description in `AGENT_CAPABILITIES` above. */
    async operationsWorkspaceListFiles(input: unknown): Promise<OperationsWorkspaceListResult> {
      const parsedInput = parseWithSchema(operationsWorkspaceListFilesInputSchema, input, "list operations workspace files input");
      const result = await deps.operationsWorkspaceListFiles(parsedInput);
      return parseWithSchema(operationsWorkspaceListFilesOutputSchema, result, "list operations workspace files output");
    },

    /** Slice I. Same non-channel-scoped note as `operationsWorkspaceListFiles` above. */
    async operationsWorkspaceGetFile(input: unknown): Promise<OperationsWorkspaceFileResult> {
      const parsedInput = parseWithSchema(operationsWorkspaceGetFileInputSchema, input, "get operations workspace file input");
      const result = await deps.operationsWorkspaceGetFile(parsedInput);
      return parseWithSchema(operationsWorkspaceGetFileOutputSchema, result, "get operations workspace file output");
    },

    /**
     * Slice K, owner spec §10. Channel-scoped -- the MCP/CLI caller checks
     * `assertActiveChannel` before this is ever invoked, same convention as slice B. Enriches the
     * raw comparable-content result with `metricDefinitions`/`freshness` -- same convention
     * `queryVideoAnalytics` above already applies over its own wrapped capability's raw result
     * (owner spec §9) -- `null` for both unless `performanceMetric` was actually requested.
     */
    async findComparableVideos(input: unknown): Promise<FindComparableVideosContext> {
      const parsedInput = parseWithSchema(findComparableVideosInputSchema, input, "find comparable videos input");
      const result = await deps.findComparableVideos(parsedInput);
      const output: FindComparableVideosContext = {
        ...result,
        metricDefinitions: result.performanceAlignment ? getMetricDefinitions([result.performanceAlignment.metricName]) : null,
        freshness: result.performanceAlignment
          ? {
              source: "local_collected_data",
              asOf: deps.now().toISOString(),
              note:
                "Reflects whatever was last collected locally (via 'Collect now' or daily auto-collection), not a live read. Call the existing analytics_data_quality tool for exact per-date coverage.",
            }
          : null,
      };
      return parseWithSchema(findComparableVideosContextOutputSchema, output, "find comparable videos output");
    },

    /**
     * Slice L, owner spec §16. Channel-scoped -- the MCP/CLI caller checks `assertActiveChannel`
     * before this is ever invoked, same convention as slice K. Enriches the raw asset-performance
     * result with `metricDefinitions`/`freshness` -- same convention `findComparableVideos`/
     * `queryVideoAnalytics` above already apply -- `null` for both unless `performanceMetric` was
     * actually requested.
     */
    async listAssetPerformance(input: unknown): Promise<ListAssetPerformanceContext> {
      const parsedInput = parseWithSchema(listAssetPerformanceInputSchema, input, "list asset performance input");
      const result = await deps.listAssetPerformance(parsedInput);
      const output: ListAssetPerformanceContext = {
        ...result,
        metricDefinitions: result.performanceAlignment ? getMetricDefinitions([result.performanceAlignment.metricName]) : null,
        freshness: result.performanceAlignment
          ? {
              source: "local_collected_data",
              asOf: deps.now().toISOString(),
              note:
                "Reflects whatever was last collected locally (via 'Collect now' or daily auto-collection), not a live read. Call the existing analytics_data_quality tool for exact per-date coverage.",
            }
          : null,
      };
      return parseWithSchema(listAssetPerformanceContextOutputSchema, output, "list asset performance output");
    },
  };
}

export type AgentOperationsServices = ReturnType<typeof createAgentOperationsServices>;
