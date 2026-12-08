import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { createChannelConnectionsCore } from "@/lib/channel-connections";
import { createChannelWorkspacesCore } from "@/lib/channel-workspaces";
import { isChannelAvailableHere } from "@/lib/draft-channels/active";
import { insertVideoEditAuditEvent, rawSqlClient } from "@/lib/db";
import { assertDeviceAvailableForMutation } from "@/lib/device-mutation-gate";
import { readImageInfo } from "@/lib/media-preview";
import { hashReviewFile, locateReviewFile, type EpisodeEntry } from "@/lib/review-items";
import { nudgeReviewNotify } from "@/lib/review-notify";
import { createDefaultLogger } from "@/lib/shared-logger";
import { createScriptReviewsCoreForProduction } from "@/lib/sync-gateway";
import { createScriptReviewCopies } from "./adapters/copies";
import { createScriptReviewDrafts } from "./adapters/drafts";
import { scriptEpisodeEntriesOf } from "./model";
import { createScriptReviewsService, ownerSurface, producerSurface, type ScriptReviewsOwnerSurface, type ScriptReviewsProducerSurface, type ScriptReviewsService } from "./services";

// BL-295 (ADR 0080): the script-reviews module of THIS server process. The write lock is one per process (keyed on globalThis: the MCP
// routes and the Web routes are compiled separately), so it covers the Producer's submits and the owner's marks and sends together.
const LOCK_KEY = Symbol.for("ytom.scriptReviews.lock");
type GlobalWithLock = typeof globalThis & { [LOCK_KEY]?: { queue: Promise<unknown> } };

function hostLabel(): string | null {
  try {
    return hostname() || null;
  } catch {
    return null;
  }
}

function service(): ScriptReviewsService {
  const holder = globalThis as GlobalWithLock;
  const lock = (holder[LOCK_KEY] ??= { queue: Promise.resolve() });
  return createScriptReviewsService({
    store: createScriptReviewsCoreForProduction(),
    drafts: createScriptReviewDrafts(),
    // BL-287 (ADR 0079 §3): a connected channel or an active draft of this computer (Respawn works as either).
    isChannelConnected: (channelId) =>
      isChannelAvailableHere(channelId, async (id) => (await createChannelConnectionsCore().listConnectedChannels()).some((c) => c.channelId === id)),
    async workspace(channelId) {
      const workspace = await createChannelWorkspacesCore().getWorkspace({ channelId });
      return workspace.configured ? workspace.path : null;
    },
    locateFile: locateReviewFile,
    readFile: async (absolutePath) => new Uint8Array(await readFile(absolutePath)),
    probeImage: readImageInfo,
    hashFile: hashReviewFile,
    copies: createScriptReviewCopies(),
    assertDeviceAvailable: () => assertDeviceAvailableForMutation(rawSqlClient),
    deviceLabel: async () => hostLabel(),
    now: () => new Date(),
    randomId: () => randomUUID().replace(/-/g, "").slice(0, 16),
    withLock<T>(fn: () => Promise<T>): Promise<T> {
      const run = lock.queue.then(fn, fn);
      lock.queue = run.catch(() => undefined);
      return run;
    },
    // The owner's sends are audited on the computer they were made on (the synced record names the device for the other).
    audit: ({ channelId, reviewId, detail }) => insertVideoEditAuditEvent({ channelId, videoId: `script:${reviewId}`, eventType: "RESULT", detail }),
    // ADR 0066: an owner send nudges the Producer's Inbox writer (the shared review-notify module).
    notifyOwnerDecision: () => nudgeReviewNotify(),
    logger: createDefaultLogger(),
  });
}

/**
 * BL-297 (ADR 0082 §3): the episode view's read-only reader -- the store's snapshot and the module's own scene rule, nothing else (no
 * copy, no draft mark, no owner surface, no lock). Used by the episode-overview composition.
 */
export function createScriptEpisodeReader(): { entries(channelId: string): Promise<EpisodeEntry[]> } {
  const store = createScriptReviewsCoreForProduction();
  return { entries: async (channelId) => scriptEpisodeEntriesOf(await store.read(channelId), channelId) };
}

/** The Producer's surface (its MCP endpoint only): submit, withdraw, list, get -- no mark, no send. */
export function createScriptReviewsProducerCore(): ScriptReviewsProducerSurface {
  return producerSurface(service());
}

/** The owner's surface: used only by the Web UI's script-review routes (stage 2; source scan in boundaries.test.ts). */
export function createScriptReviewsOwnerCore(): ScriptReviewsOwnerSurface {
  return ownerSurface(service());
}

export { createScriptReviewsService, producerSurface, ownerSurface } from "./services";
export { createScriptReviewCopies } from "./adapters/copies";
export type { ScriptReviewsService, ScriptReviewsProducerSurface, ScriptReviewsOwnerSurface } from "./services";
export { scriptEpisodeEntriesOf, decidingSceneRecord, firstSpeakerOf, lineReadoutOf, reviewViewOf, sceneViewsOf, shotReadoutOf, shotReadoutPartsOf, shotTextOf, startLabelOf } from "./model";
export { contentHashOf, parseShotCards, parseShotCardsJson, splitParagraphs, SHOT_CARDS_FORMAT, type ParsedScript } from "./shot-cards";
export * from "./contracts";
export * from "./schemas";
