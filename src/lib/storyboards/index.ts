import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { createChannelConnectionsCore } from "@/lib/channel-connections";
import { createChannelWorkspacesCore } from "@/lib/channel-workspaces";
import { isChannelAvailableHere } from "@/lib/draft-channels/active";
import { nudgeReviewNotify } from "@/lib/review-notify";
import { createStoryboardsCoreForProduction } from "@/lib/sync-gateway";
import { createVideoProjectsServiceForProduction } from "@/lib/video-projects";
import { createStoryboardFiles } from "./adapters/files";
import { createStoryboardGate, type StoryboardGate } from "./gate";
import { createStoryboardsService, type StoryboardsService } from "./services";

// BL-184 (ADR 0038): the storyboards module of THIS server process. One instance per process (keyed on globalThis: the Factory
// route and the Web routes are compiled separately), so its write lock covers the Operator's and the owner's actions together.
const PRODUCTION_KEY = Symbol.for("ytom.storyboards.service");
type GlobalWithInstance = typeof globalThis & { [PRODUCTION_KEY]?: StoryboardsService };

function hostLabel(): string | null {
  try {
    return hostname() || null;
  } catch {
    return null;
  }
}

/** BL-184 stage 2: the gate the video modules are given (it reads the same synced document). */
export function createStoryboardGateForProduction(): StoryboardGate {
  return createStoryboardGate(createStoryboardsCoreForProduction());
}

export function createStoryboardsServiceForProduction(): StoryboardsService {
  const holder = globalThis as GlobalWithInstance;
  if (!holder[PRODUCTION_KEY]) {
    let queue: Promise<unknown> = Promise.resolve();
    holder[PRODUCTION_KEY] = createStoryboardsService({
      store: createStoryboardsCoreForProduction(),
      // BL-194 (ADR 0040): a storyboard's video is checked by the shared video-projects module.
      videos: { assertAttachable: (channelId, video) => createVideoProjectsServiceForProduction().assertAttachable(channelId, video) },
      files: createStoryboardFiles((channelId) => createChannelWorkspacesCore().getWorkspace({ channelId })),
      // BL-287 stage 3b (ADR 0079 §3): a connected channel or an active draft of this computer.
      isChannelConnected: (channelId) =>
        isChannelAvailableHere(channelId, async (id) => (await createChannelConnectionsCore().listConnectedChannels()).some((c) => c.channelId === id)),
      deviceLabel: async () => hostLabel(),
      now: () => new Date(),
      randomId: () => randomUUID().replace(/-/g, "").slice(0, 16),
      withLock<T>(fn: () => Promise<T>): Promise<T> {
        const run = queue.then(fn, fn);
        queue = run.catch(() => undefined);
        return run;
      },
      // BL-248 (ADR 0066): the owner's decisions, comments and replies nudge the Producer's Inbox writer (review-notify).
      notifyOwnerDecision: () => nudgeReviewNotify(),
    });
  }
  return holder[PRODUCTION_KEY];
}

export { createStoryboardsService, checkContent, exchangeRelativePath, renderStateOf } from "./services";
export type { StoryboardsService, StoryboardSummary, StoryboardDetail, RenderState, RenderView } from "./services";
export { createStoryboardFiles, sha256OfFile } from "./adapters/files";
export { createStoryboardGate, requireApprovedOf, DEFAULT_REQUIRE_APPROVED } from "./gate";
export type { StoryboardGate, StoryboardLink, StoryboardJobLink, FramePairCheck, StoryboardNotApprovedReason } from "./gate";
export { storyboardState, approvedVersion, diffVersions, changedPropCells, latestVersion, latestVersionNumber } from "./model";
export type { StoryboardState, VersionDiff } from "./model";
export * from "./contracts";
export * from "./schemas";
