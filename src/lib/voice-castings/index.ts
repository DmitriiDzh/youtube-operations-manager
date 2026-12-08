import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { createChannelConnectionsCore } from "@/lib/channel-connections";
import { createChannelWorkspacesCore } from "@/lib/channel-workspaces";
import { isChannelAvailableHere } from "@/lib/draft-channels/active";
import { insertVideoEditAuditEvent, rawSqlClient } from "@/lib/db";
import { assertDeviceAvailableForMutation } from "@/lib/device-mutation-gate";
import { hashReviewFile, resolveReviewFile, type EpisodeEntry } from "@/lib/review-items";
import { nudgeReviewNotify } from "@/lib/review-notify";
import { createDefaultLogger } from "@/lib/shared-logger";
import { createVoiceCastingsCoreForProduction } from "@/lib/sync-gateway";
import { probeVoiceAudio } from "./adapters/files";
import { castingEpisodeEntriesOf } from "./model";
import { createVoiceCastingsService, ownerSurface, producerSurface, type VoiceCastingsOwnerSurface, type VoiceCastingsProducerSurface, type VoiceCastingsService } from "./services";

// BL-296 (ADR 0081): the voice-castings module of THIS server process. The write lock is one per process (keyed on globalThis: the MCP
// routes and the Web routes are compiled separately), so it covers the Producer's submits and the owner's answers together.
const LOCK_KEY = Symbol.for("ytom.voiceCastings.lock");
type GlobalWithLock = typeof globalThis & { [LOCK_KEY]?: { queue: Promise<unknown> } };

function hostLabel(): string | null {
  try {
    return hostname() || null;
  } catch {
    return null;
  }
}

function service(): VoiceCastingsService {
  const holder = globalThis as GlobalWithLock;
  const lock = (holder[LOCK_KEY] ??= { queue: Promise.resolve() });
  const logger = createDefaultLogger();
  return createVoiceCastingsService({
    store: createVoiceCastingsCoreForProduction(),
    // BL-287 (ADR 0079 §3), as image reviews: a connected channel or an active draft of this computer.
    isChannelConnected: (channelId) =>
      isChannelAvailableHere(channelId, async (id) => (await createChannelConnectionsCore().listConnectedChannels()).some((c) => c.channelId === id)),
    async workspace(channelId) {
      const workspace = await createChannelWorkspacesCore().getWorkspace({ channelId });
      return workspace.configured ? workspace.path : null;
    },
    resolveFile: resolveReviewFile,
    probeAudio: probeVoiceAudio,
    hashFile: hashReviewFile,
    assertDeviceAvailable: () => assertDeviceAvailableForMutation(rawSqlClient),
    deviceLabel: async () => hostLabel(),
    now: () => new Date(),
    randomId: () => randomUUID().replace(/-/g, "").slice(0, 16),
    withLock<T>(fn: () => Promise<T>): Promise<T> {
      const run = lock.queue.then(fn, fn);
      lock.queue = run.catch(() => undefined);
      return run;
    },
    // The owner's answers are audited on the computer they were made on (the synced record names the device for the other).
    audit: ({ channelId, castingId, detail }) => insertVideoEditAuditEvent({ channelId, videoId: `voice:${castingId}`, eventType: "RESULT", detail }),
    // ADR 0066: an owner answer nudges the Producer's Inbox writer (the shared review-notify module).
    notifyOwnerDecision: () => nudgeReviewNotify(),
    logError: (event, context, error) => logger.error({ event, context: { ...context, error: error instanceof Error ? error.message : String(error) } }),
  });
}

/** The Producer's surface (its MCP endpoint only): submit, withdraw, list, get -- no decision. */
export function createVoiceCastingsProducerCore(): VoiceCastingsProducerSurface {
  return producerSurface(service());
}

/** The owner's surface: used only by the Web UI's voice-casting routes (source scan in boundaries.test.ts). */
export function createVoiceCastingsOwnerCore(): VoiceCastingsOwnerSurface {
  return ownerSurface(service());
}

/**
 * BL-297 (ADR 0082 §3): the episode view's read-only reader -- the store's snapshot and the module's own status rule, nothing else
 * (no file, no owner surface, no lock). Used by the episode-overview composition.
 */
export function createVoiceEpisodeReader(): { entries(channelId: string): Promise<EpisodeEntry[]> } {
  const store = createVoiceCastingsCoreForProduction();
  return { entries: async (channelId) => castingEpisodeEntriesOf(await store.read(channelId), channelId) };
}

export { createVoiceCastingsService, producerSurface, ownerSurface } from "./services";
export type { VoiceCastingsService, VoiceCastingsProducerSurface, VoiceCastingsOwnerSurface } from "./services";
export { castingEpisodeEntriesOf, decidingCastingRecord, castingViewOf, sortCastingViews, audioTypeOf, variantLetter, characterKey, roundOf } from "./model";
export * from "./contracts";
export * from "./schemas";
