import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { createChannelConnectionsCore } from "@/lib/channel-connections";
import { createChannelWorkspacesCore } from "@/lib/channel-workspaces";
import { deleteClipReviewDraft, getClipReviewDraft, insertVideoEditAuditEvent, pruneClipReviewDrafts, rawSqlClient, setClipReviewDraft } from "@/lib/db";
import { assertDeviceAvailableForMutation } from "@/lib/device-mutation-gate";
import { getProductionAppPaths } from "@/lib/platform-paths/runtime";
import { nudgeReviewNotify } from "@/lib/review-notify";
import { createDefaultLogger } from "@/lib/shared-logger";
import { createClipReviewsCoreForProduction, createImageReviewsCoreForProduction } from "@/lib/sync-gateway";
import { createAttachmentFiles, createAttachmentStaging } from "./adapters/attachments";
import { createClipSourceImageLookup } from "./adapters/source-image";
import { hashClipFile, probeClipDurationSeconds, resolveClipFile } from "./adapters/files";
import { clipEpisodeEntriesOf } from "./model";
import type { EpisodeEntry } from "@/lib/review-items";
import { createClipReviewsService, ownerSurface, producerSurface, type ClipReviewsOwnerSurface, type ClipReviewsProducerSurface, type ClipReviewsService } from "./services";
import { isChannelAvailableHere } from "@/lib/draft-channels/active";

// BL-241 (ADR 0061): the clip-reviews module of THIS server process. The write lock is one per process (keyed on globalThis: the MCP
// routes and the Web routes are compiled separately), so it covers the Producer's submits and the owner's decisions together.
const LOCK_KEY = Symbol.for("ytom.clipReviews.lock");
type GlobalWithLock = typeof globalThis & { [LOCK_KEY]?: { queue: Promise<unknown> } };

function hostLabel(): string | null {
  try {
    return hostname() || null;
  } catch {
    return null;
  }
}

function service(): ClipReviewsService {
  const holder = globalThis as GlobalWithLock;
  const lock = (holder[LOCK_KEY] ??= { queue: Promise.resolve() });
  return createClipReviewsService({
    store: createClipReviewsCoreForProduction(),
    // BL-287 stage 4 (ADR 0079 §3): a connected channel or an active draft of this computer.
    isChannelConnected: (channelId) => isChannelAvailableHere(channelId, async (id) => (await createChannelConnectionsCore().listConnectedChannels()).some((c) => c.channelId === id)),
    async workspace(channelId) {
      const workspace = await createChannelWorkspacesCore().getWorkspace({ channelId });
      return workspace.configured ? workspace.path : null;
    },
    resolveFile: resolveClipFile,
    probeDurationSeconds: probeClipDurationSeconds,
    hashFile: hashClipFile,
    assertDeviceAvailable: () => assertDeviceAvailableForMutation(rawSqlClient),
    deviceLabel: async () => hostLabel(),
    now: () => new Date(),
    randomId: () => randomUUID().replace(/-/g, "").slice(0, 16),
    withLock<T>(fn: () => Promise<T>): Promise<T> {
      const run = lock.queue.then(fn, fn);
      lock.queue = run.catch(() => undefined);
      return run;
    },
    // The owner's decisions are audited on the computer they were made on (the synced record names the device for the other).
    audit: ({ channelId, clipId, detail }) => insertVideoEditAuditEvent({ channelId, videoId: `clip:${clipId}`, eventType: "RESULT", detail }),
    // BL-246 (ADR 0065): attachments staged in this computer's app data, then written into the channel's From YTM/clip-reviews.
    logError: (event, context) => createDefaultLogger().error({ event, context }),
    staging: createAttachmentStaging(getProductionAppPaths().clipReviewUploadsDir),
    attachmentFiles: createAttachmentFiles(),
    // BL-248 (ADR 0066): an owner decision nudges the Producer's Inbox writer (the shared review-notify module).
    notifyOwnerDecision: () => nudgeReviewNotify(),
    // BL-272 (ADR 0076): a clip's approved source image, read from the image reviews' synced document with the shared image status
    // rule (`review-items`) -- never through the image-reviews feature module (AGENTS.md §M).
    imageOf: (channelId, imageId) => createClipSourceImageLookup(createImageReviewsCoreForProduction())(channelId, imageId),
    // BL-293 (CLIP_REVIEWS_PLAN.md item 23): the owner's drafts of comments at moments, in this computer's database (schema 135).
    drafts: {
      get: (channelId, clipId) => getClipReviewDraft(channelId, clipId),
      set: (channelId, clipId, commentsJson, updatedAt) => setClipReviewDraft(channelId, clipId, commentsJson, updatedAt),
      remove: (channelId, clipId) => deleteClipReviewDraft(channelId, clipId),
      prune: (channelId, keepClipIds, untouchedSince) => pruneClipReviewDrafts(channelId, keepClipIds, untouchedSince),
    },
  });
}

/** The Producer's surface (its MCP endpoint only): submit, withdraw, list, get -- no decision. */
export function createClipReviewsProducerCore(): ClipReviewsProducerSurface {
  return producerSurface(service());
}

/** BL-246 (review): the staged-uploads sweep the server runs once at start (`src/instrumentation.ts`); never the channel folder. */
export function sweepStagedClipAttachments(): Promise<{ removed: number }> {
  return service().sweepStaged();
}

/** The owner's surface: used only by the Web UI's clip-review routes (AC-CR-12 source scan). */
export function createClipReviewsOwnerCore(): ClipReviewsOwnerSurface {
  return ownerSurface(service());
}

/**
 * BL-297 (ADR 0082 §3): the episode view's read-only reader -- the store's snapshot and the module's own status rule, nothing else
 * (no file, no draft, no owner surface, no lock). Used by the episode-overview composition.
 */
export function createClipEpisodeReader(): { entries(channelId: string): Promise<EpisodeEntry[]> } {
  const store = createClipReviewsCoreForProduction();
  return { entries: async (channelId) => clipEpisodeEntriesOf(await store.read(channelId), channelId) };
}

export { createClipReviewsService, producerSurface, ownerSurface } from "./services";
export type { ClipReviewsService, ClipReviewsProducerSurface, ClipReviewsOwnerSurface } from "./services";
export { clipEpisodeEntriesOf, clipSourceOf, clipViewOf, decidingRecordOf, sortClipViews, clipVideoTypeOf, durationAccepted, wellFormedAttachments } from "./model";
export { attachmentPathOf } from "./services";
export { createClipSourceImageLookup } from "./adapters/source-image";
export * from "./attachments";
export * from "./contracts";
export * from "./schemas";
