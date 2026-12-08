import type { ProducerSession } from "@/mcp/server";
import { runInAgentSession } from "@/lib/agent-session";
import { MILESTONE_DAYS, hasFinalPublishDate, isMilestoneDue, mergeRanges, milestoneWindow } from "@/lib/analytics";
import { createAgentProposalSubmitCore } from "@/lib/agent-proposals";
import { createChannelConnectionsCore, resolveConnectedChannelUser } from "@/lib/channel-connections";
import { createVideoThumbnailsCore } from "@/lib/video-thumbnails";
import { createChannelWorkspacesCore } from "@/lib/channel-workspaces";
import { isActiveDraftChannel, listActiveDraftChannels } from "@/lib/draft-channels/active";
import {
  getLatestChannelMetricCollectedAt,
  getStoredChannel,
  insertProducerCallLogEntry,
  listChannelFormatCoverage,
  listChannelFormatMetricsInRange,
  listChannelMetricsInRange,
  listStoredVideosByChannel,
  listVideoContentFormatStates,
  listVideoMilestoneTotals,
} from "@/lib/db";
import { createPortfolioOverviewServices, createUploadMilestonesServices } from "@/lib/portfolio-overview";
import { countUnlabelledVideos } from "@/lib/content-format";
import { createReachReportsCore } from "@/lib/reach-reports";
import { PRODUCER_API_VERSION } from "@/mcp/producer-tools";
import { createLiveAnalyticsCore } from "@/lib/live-analytics";
import { createPackageCaptionsCore, createPackageCategoryCore, createPackageLocalizationsCore, createPackageMetadataCore, createUploadQueueControlCore, createVideoPublishingCheckCore, listUploadPlaylistRecords, type SlotDecision } from "@/lib/publishing";
import { createVideoPlaylistMembershipCore } from "@/lib/video-playlist-membership";
import { createClipReviewsProducerCore } from "@/lib/clip-reviews";
import { createImageReviewsProducerCore } from "@/lib/image-reviews";
import { createScriptReviewsProducerCore } from "@/lib/script-reviews";
import { createVoiceCastingsProducerCore } from "@/lib/voice-castings";
import type { AgentTokenFiles } from "@/lib/agent-token-files";
import type { ProducerMcpSession } from "./index";
import type { PublishingPlansProducerSurface } from "@/lib/publishing-plans";

// BL-161 / BL-166: the real deps of a Producer session -- what `src/app/api/mcp/producer/route.ts` hands the MCP server. Kept here,
// not in the route file (a route may only export its handlers), so the wiring is tested on a real database
// (`session-deps.test.ts`), not only through fakes.

/** Every channel in Settings → Channels on this device, with this device's workspace folder (or null). */
async function listChannels(): Promise<Array<{ channelId: string; title: string; workspace: string | null }>> {
  const [connected, workspaces] = await Promise.all([createChannelConnectionsCore().listConnectedChannels(), createChannelWorkspacesCore().listWorkspaces()]);
  const pathByChannel = new Map(workspaces.map((entry) => [entry.channelId, entry.path]));
  return connected.map((channel) => ({ channelId: channel.channelId, title: channel.title, workspace: pathByChannel.get(channel.channelId) ?? null }));
}

/**
 * BL-287 stage 2 (ADR 0079 §9): `producer_list_channels` -- the connected channels, then the active draft channels with their folder
 * here. Only the tool's list: the portfolio, the milestones and live analytics keep walking the connected channels (a draft has no
 * YouTube data).
 */
async function listChannelsAndDrafts(): Promise<Array<{ channelId: string; title: string; workspace: string | null; createdBy?: string | null; language?: string | null }>> {
  const [channels, drafts, draftWorkspaces, records] = await Promise.all([
    listChannels(),
    listActiveDraftChannels(),
    createChannelWorkspacesCore().listDraftWorkspaces(),
    draftRecordsById(),
  ]);
  const pathByDraft = new Map(draftWorkspaces.map((entry) => [entry.channelId, entry.path]));
  return [
    ...channels,
    ...drafts.map((draft) => {
      const record = records === null ? undefined : records.get(draft.draftId);
      return {
        channelId: draft.draftId,
        title: draft.title,
        workspace: pathByDraft.get(draft.draftId) ?? null,
        // BL-290 (1.43.0): who created it and its language, from the registry document (the table carries neither). A record the document
        // does not have (not merged yet) is the owner's with no language; an unreadable document says null for who created it.
        createdBy: records === null ? null : (record?.createdBy ?? "owner"),
        language: record?.language ?? null,
      };
    }),
  ];
}

/**
 * BL-290: the draft records of the registry document by id, or null when the document cannot be read (the list then still answers, the
 * drafts' `createdBy` null). The listed drafts stay the local table's active ones -- the same set the draft gate uses.
 */
async function draftRecordsById(): Promise<Map<string, { createdBy: string; language: string | null }> | null> {
  try {
    const { createDraftChannelsCore } = await import("@/lib/draft-channels");
    return new Map((await createDraftChannelsCore().list()).map((draft) => [draft.draftId, { createdBy: draft.createdBy, language: draft.language }]));
  } catch {
    return null;
  }
}

/** BL-278 stage 2: the vidIQ module's one core, imported on first use. */
async function vidiqCore() {
  const { createVidiqResearchCore } = await import("@/lib/vidiq-research");
  return createVidiqResearchCore();
}

/** The Google account a channel is connected under here (`resolveConnectedChannelUser`, the one definition). */
const resolveChannelUser = resolveConnectedChannelUser;

/**
 * `slotDecisions` (BL-239): the weekly plan's slot decisions, from the composition layer (the Producer route passes them), so an
 * upload the Producer adds gets a date only from a slot the owner approved, and a vetoed slot is refused.
 */
export function createProducerSessionDeps(
  session: ProducerMcpSession,
  options: {
    slotDecisions?: (channelId: string) => Promise<Map<string, SlotDecision>>;
    publishingPlans?: () => PublishingPlansProducerSurface;
    /** BL-271: the wait core (the route passes `@/composition/wait-targets`' production wait). */
    wait?: () => ProducerSession["wait"];
    /** BL-281 stage 3: the changes check (the route passes `@/composition/review-changes-production`'s check). */
    reviewChanges?: () => NonNullable<ProducerSession["reviewChanges"]>;
    /**
     * BL-290 (PRODUCER_DRAFT_CREATE_PLAN.md D3): the token files the draft channel tools write -- the route passes this server user's own
     * folder (`createAgentTokenFilesCore`), a test a temporary one. Absent: the two draft channel tools answer target_unavailable.
     */
    draftChannelTokenFiles?: () => AgentTokenFiles;
    /** BL-292: the image fetch the competitor thumbnail export uses (a test passes a fake; production: the real fetch). */
    competitorThumbnailsFetch?: typeof fetch;
  } = {}
): ProducerSession {
  const portfolio = createPortfolioOverviewServices({
    listChannels,
    async loadChannel(channel, range) {
      const userId = await resolveChannelUser(channel.channelId);
      const reach = userId
        ? await runInAgentSession({ tokenId: session.tokenId, channelId: channel.channelId, userId }, () =>
            createReachReportsCore().getChannelReach({ credentialRef: { userId }, channelId: channel.channelId, startDate: range.startDate, endDate: range.endDate })
          ).catch(() => null)
        : null;
      const [metrics, videos, stored, lastAnalyticsCollectedAt] = await Promise.all([
        listChannelMetricsInRange(channel.channelId, range),
        listStoredVideosByChannel(channel.channelId),
        getStoredChannel(channel.channelId),
        getLatestChannelMetricCollectedAt(channel.channelId),
      ]);
      // BL-282: the per-format channel days and labels, isolated -- a failed read leaves `byFormat` null, the rest of the row stands.
      const formats = await Promise.all([
        listChannelFormatMetricsInRange(channel.channelId, range),
        listChannelFormatCoverage(channel.channelId),
        listVideoContentFormatStates(channel.channelId),
      ]).catch(() => null);
      return {
        channelId: channel.channelId,
        title: channel.title,
        metrics,
        reach: reach
          ? { state: reach.state, impressions: reach.totals.impressions, ctr: reach.totals.ctr, coveredThrough: reach.coverage.lastDate, daysWithData: reach.daily.length }
          : null,
        videoPublishedAt: videos.map((video) => video.publishedAt),
        lastVideoSyncAt: stored?.lastSyncedAt ?? null,
        lastAnalyticsCollectedAt,
        formats: formats ? { rows: formats[0], coveredRanges: mergeRanges(formats[1]) } : null,
        reachByFormat: reach?.byFormat ?? null,
        videoFormats: videos.map((video) => ({ publishedAt: video.publishedAt, contentFormat: video.contentFormat ?? null })),
        unknownFormatVideos: formats ? countUnlabelledVideos(formats[2]) : null,
      };
    },
  });
  // BL-166: each channel's uploads with their stored day-7 / day-28 milestones, and Reach over each window -- read inside the channel's
  // agent scope, like the portfolio's Reach, so it passes the same channel check as the channel's own agent.
  const uploadMilestones = createUploadMilestonesServices({
    milestoneDays: MILESTONE_DAYS,
    windowOf: milestoneWindow,
    isDue: (windowEnd) => isMilestoneDue(windowEnd, new Date()),
    isPublished: (video) => hasFinalPublishDate({ videoId: "", ...video }),
    listChannels,
    async listVideos(channelId) {
      const stored = await getStoredChannel(channelId);
      if (!stored?.lastSyncedAt) return null;
      return (await listStoredVideosByChannel(channelId)).map((video) => ({
        videoId: video.videoId,
        title: video.title,
        publishedAt: video.publishedAt ?? null,
        privacyStatus: video.privacyStatus ?? null,
        liveBroadcastContent: video.liveBroadcastContent ?? null,
        durationSeconds: video.durationSeconds ?? null,
        contentFormat: video.contentFormat ?? null,
      }));
    },
    listStoredMilestones: (channelId, videoIds) => listVideoMilestoneTotals(channelId, videoIds),
    async readReach(channelId, windows) {
      const userId = await resolveChannelUser(channelId);
      if (!userId) return null;
      return runInAgentSession({ tokenId: session.tokenId, channelId, userId }, () =>
        createReachReportsCore().getVideoWindowsReach({ credentialRef: { userId }, channelId, windows })
      );
    },
  });
  // BL-163: the Producer's side of the proposal store only; approving and applying are Web-UI routes.
  const proposals = createAgentProposalSubmitCore();
  // BL-239 (ADR 0059, owner msgs 3928/3930): this computer's upload queue -- the only wiring of the queue control to an MCP
  // endpoint (no-agent-upload-tool.test.ts). "Connected here" is the Producer's own rule (Settings → Channels).
  const queue = () => createUploadQueueControlCore({ channelUser: resolveChannelUser, ...(options.slotDecisions ? { slotDecisions: options.slotDecisions } : {}) });
  const producer = { kind: "producer" as const, tokenId: session.tokenId };
  // BL-267: the Producer's plan writes (propose, a real move) pass the device mutation gate like its other writes (operation lock,
  // recovery mode); reads and dry runs do not.
  const mutationGate = async () => {
    const { rawSqlClient } = await import("@/lib/db");
    const { assertDeviceAvailableForMutation } = await import("@/lib/device-mutation-gate");
    await assertDeviceAvailableForMutation(rawSqlClient);
  };
  // BL-290 (ADR 0079 Amendment 1, D13): the draft channel orchestrator, loaded when one of its two tools is called; its device gate is
  // the Producer's one mutation gate above.
  const draftTokenFiles = options.draftChannelTokenFiles;
  const draftProvisioning = async () => {
    const { createProductionDraftProvisioning } = await import("./draft-provisioning");
    return createProductionDraftProvisioning({ tokenFiles: draftTokenFiles!(), assertDeviceAvailable: mutationGate });
  };
  const plansOf = (): PublishingPlansProducerSurface => {
    if (!options.publishingPlans) throw new Error("The weekly plan is not wired to this Producer session.");
    return options.publishingPlans();
  };
  return {
    tokenId: session.tokenId,
    reverify: () => session.reverify(),
    resolveChannelUser,
    isActiveDraft: isActiveDraftChannel,
    async recordCall(entry) {
      session.noteRecorded(entry.tool, entry.channelId);
      await insertProducerCallLogEntry({ at: new Date(), ...entry });
    },
    listChannels: listChannelsAndDrafts,
    portfolioOverview: async (input) => ({ ...(await portfolio.getOverview(input)) }),
    uploadMilestones: async (input) => ({ ...(await uploadMilestones.getUploadMilestones(input)) }),
    liveAnalytics: async (input) => ({ ...(await createLiveAnalyticsCore().portfolio(input, await listChannels())) }),
    proposals: {
      submit: async (input) => ({ ...(await proposals.submitProducerProposal(input, { agentApiVersion: PRODUCER_API_VERSION })) }),
      list: async (input) => ({ ...(await proposals.listProducerProposals(input)) }),
      markDone: async (input) => ({ ...(await proposals.markProducerProposalsDone(input)) }),
    },
    uploadQueue: {
      list: async () => ({ ...(await queue().list()) }),
      add: async (input) => ({ ...(await queue().add(input, producer)) }),
      move: async (input) => ({ ...(await queue().move(input, producer)) }),
      cancel: async (input) => ({ ...(await queue().cancel(input, producer)) }),
    },
    // BL-255 (ADR 0069, owner msgs 4380/4383): the thumbnail writer -- the only wiring of it to an MCP endpoint.
    thumbnails: {
      replace: async (input) => ({ ...(await createVideoThumbnailsCore().replace(input, producer)) }),
    },
    // BL-265 (ADR 0072 §5, owner TG 4578/4581): the packaging fix -- the only wiring of it to an MCP endpoint; actor producer (no
    // conflict override).
    packageMetadata: {
      update: async (input) =>
        // Owner TG 4839/4842 (ADR 0072 amendment): `localizations: true` fixes the package's translations instead (one write per call).
        input.localizations === true
          ? input.dryRun === true
            ? { ...(await createPackageLocalizationsCore().preview(input.channelId, { video: input.video }, { kind: "producer" })) }
            : {
                ...(await createPackageLocalizationsCore().apply(
                  input.channelId,
                  { video: input.video, ...(input.expectedManifestSha256 !== undefined ? { expectedManifestSha256: input.expectedManifestSha256 } : {}) },
                  { kind: "producer" }
                )),
              }
          : input.dryRun === true
          ? { ...(await createPackageMetadataCore().preview(input.channelId, { video: input.video }, { kind: "producer" })) }
          : {
              ...(await createPackageMetadataCore().apply(
                input.channelId,
                { video: input.video, ...(input.expectedManifestSha256 !== undefined ? { expectedManifestSha256: input.expectedManifestSha256 } : {}) },
                { kind: "producer" }
              )),
            },
    },
    // BL-269 (ADR 0074 §8, §10; owner TG 4590/4592/4660): a package's captions onto its uploaded video -- the only wiring of the
    // package-captions service to an MCP endpoint; actor producer.
    captions: {
      add: async ({ channelId, video, dryRun, overwrite, expectedManifestSha256, expectedTrackId }) =>
        dryRun === true
          ? { ...(await createPackageCaptionsCore().preview(channelId, { video, overwrite: overwrite === true }, { kind: "producer" })) }
          : {
              ...(await createPackageCaptionsCore().apply(
                channelId,
                {
                  video,
                  overwrite: overwrite === true,
                  ...(expectedManifestSha256 !== undefined ? { expectedManifestSha256 } : {}),
                  ...(expectedTrackId !== undefined ? { expectedTrackId } : {}),
                },
                { kind: "producer" }
              )),
            },
    },
    // BL-267 (ADR 0073 §5, owner TG 4630/4636): the weekly plan -- reads, the template proposal and the immediate move; the only
    // wiring of the plan's Producer surface to an MCP endpoint (no approve, veto or template decision is reachable).
    plans: {
      templateGet: async (input) => ({ ...(await plansOf().templateGet(input.channelId)) }),
      templatePropose: async (input) => {
        await mutationGate();
        return { ...(await plansOf().templatePropose(input.channelId, input.template)) };
      },
      get: async (input) => ({ ...(await plansOf().get(input)) }),
      list: async (input) => ({ ...(await plansOf().list(input)) }),
      move: async (input) => {
        if (input.dryRun !== true) await mutationGate();
        const { channelId, ...rest } = input;
        return { ...(await plansOf().move(channelId, rest)) };
      },
    },
    // BL-271 (WAIT_TOOLS_PLAN.md §3.2, ADR 0075): the wait, read-only; the tool itself lets through only upload and restart.
    wait: {
      waitFor: async (input, scope) => {
        if (!options.wait) throw new Error("The wait is not wired to this Producer session.");
        return { ...(await options.wait().waitFor(input, scope)) };
      },
    },
    // BL-241 (ADR 0061): the clips for review -- the module's Producer surface only (submit, withdraw, list, get); the owner's
    // decision is reachable only from the Web UI's clip-review routes (clip-reviews/boundaries.test.ts).
    clipReviews: {
      submit: async (input) => ({ ...(await createClipReviewsProducerCore().submit(input, { tokenId: session.tokenId })) }),
      withdraw: async (input) => ({ ...(await createClipReviewsProducerCore().withdraw(input)) }),
      list: async (input) => ({ ...(await createClipReviewsProducerCore().list(input)) }),
      get: async (input) => ({ ...(await createClipReviewsProducerCore().get(input)) }),
    },
    // BL-272 (ADR 0076): the master still images for review -- the module's Producer surface only (submit, withdraw, list, get); the
    // owner's answers are reachable only from the Web UI's image-review routes (image-reviews/boundaries.test.ts).
    imageReviews: {
      submit: async (input) => ({ ...(await createImageReviewsProducerCore().submit(input, { tokenId: session.tokenId })) }),
      withdraw: async (input) => ({ ...(await createImageReviewsProducerCore().withdraw(input)) }),
      list: async (input) => ({ ...(await createImageReviewsProducerCore().list(input)) }),
      get: async (input) => ({ ...(await createImageReviewsProducerCore().get(input)) }),
    },
    // BL-295 (ADR 0080): the script-by-shot reviews -- the module's Producer surface only (submit, withdraw, list, get); the owner's
    // marks and sends are reachable only from the Web UI (script-reviews/boundaries.test.ts).
    scriptReviews: {
      submit: async (input) => ({ ...(await createScriptReviewsProducerCore().submit(input, { tokenId: session.tokenId })) }),
      withdraw: async (input) => ({ ...(await createScriptReviewsProducerCore().withdraw(input)) }),
      list: async (input) => ({ ...(await createScriptReviewsProducerCore().list(input)) }),
      get: async (input) => ({ ...(await createScriptReviewsProducerCore().get(input)) }),
    },
    // BL-296 (ADR 0081): the voice castings -- the module's Producer surface only (submit, withdraw, list, get); the owner's pick or
    // return is reachable only from the Web UI's voice-casting routes (voice-castings/boundaries.test.ts).
    voiceCastings: {
      submit: async (input) => ({ ...(await createVoiceCastingsProducerCore().submit(input, { tokenId: session.tokenId })) }),
      withdraw: async (input) => ({ ...(await createVoiceCastingsProducerCore().withdraw(input)) }),
      list: async (input) => ({ ...(await createVoiceCastingsProducerCore().list(input)) }),
      get: async (input) => ({ ...(await createVoiceCastingsProducerCore().get(input)) }),
    },
    // Package playlists (owner TG 4858/4859): a video's playlists on its channel -- read-only; the channel must be connected here
    // and the video that channel's (checked before any YouTube call), then the identity check on the channel's grant.
    videoPlaylists: {
      get: async (input) => ({ ...(await createVideoPlaylistMembershipCore({ channelUser: resolveChannelUser, uploadRecords: listUploadPlaylistRecords }).videoPlaylists(input)) }),
    },
    // BL-279 (owner TG 4963/4964, ADR 0072 amendment 2): the category fix -- the only wiring of it to an MCP endpoint; actor producer.
    videoCategory: {
      fix: async ({ channelId, dryRun, videoIds, expectedCategoryId }) =>
        dryRun === true
          ? { ...(await createPackageCategoryCore().preview(channelId, { kind: "producer" })) }
          : { ...(await createPackageCategoryCore().apply(channelId, { ...(videoIds !== undefined ? { videoIds } : {}), ...(expectedCategoryId !== undefined ? { expectedCategoryId } : {}) }, { kind: "producer" })) },
    },
    // BL-279 (owner TG 4964): the publishing fields check -- read-only.
    publishingCheck: {
      check: async (input) => ({ ...(await createVideoPublishingCheckCore().check(input, { kind: "producer" })) }),
    },
    // BL-281 stage 3 (ADR 0078 §6): the changes check -- read-only; it decides, writes and extracts nothing.
    reviewChanges: {
      check: async (input) => {
        if (!options.reviewChanges) throw new Error("The changes check is not wired to this Producer session.");
        return { ...(await options.reviewChanges().check(input)) };
      },
    },
    // BL-278 stage 2 (ADR 0077 decisions 7 and 8): vidIQ research -- the module's Producer entries only (caller `producer`), loaded when
    // called (AGENTS.md §M: a vidIQ module that is off, removed or failing answers only these three tools with its error). The one
    // file outside the module and its own routes that imports it (vidiq-research/boundaries.test.ts).
    vidiq: {
      tools: async () => ({ ...(await (await vidiqCore()).listTools()) }),
      call: async (input) => ({ ...(await (await vidiqCore()).producerCall(input)) }),
      balance: async (input) => ({ ...(await (await vidiqCore()).producerBalance(input)) }),
    },
    // BL-292 (COMPETITOR_THUMBNAILS_PLAN.md, ADR 0019 amendment BL-292): competitor thumbnails into the channel's From YTM folder. The
    // device mutation gate first (it writes files), then the export inside the channel's agent scope, so the watchlist is narrowed to
    // that channel's assignments exactly as the channel's own market reads are. Loaded when called (AGENTS.md §M).
    competitorThumbnails: {
      export: async (input, scope) => {
        await mutationGate();
        const { createCompetitorThumbnailsCore } = await import("@/lib/research-export");
        const core = createCompetitorThumbnailsCore(options.competitorThumbnailsFetch ? { fetchImpl: options.competitorThumbnailsFetch } : {});
        return {
          ...(await runInAgentSession({ tokenId: session.tokenId, channelId: input.channelId, userId: scope.userId }, () => core.exportCompetitorThumbnails(input))),
        };
      },
    },
    // BL-290 (PRODUCER_DRAFT_CREATE_PLAN.md §4, D10): create a draft channel for a folder and write its key file; rotate a draft's key --
    // the only wiring of `draft-channel-provisioning` to any surface (no CLI command, no Web route).
    ...(draftTokenFiles
      ? {
          draftChannels: {
            create: async (input: unknown) => ({ ...(await (await draftProvisioning()).create(input)) }),
            rotateKey: async (input: unknown) => ({ ...(await (await draftProvisioning()).rotateKey(input)) }),
          },
        }
      : {}),
  };
}
