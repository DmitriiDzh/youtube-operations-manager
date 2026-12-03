import { createBootstrapConfigStore } from "@/lib/bootstrap-config";
import { createDefaultLogger } from "@/lib/shared-logger";
import { getProductionAppPaths } from "@/lib/platform-paths/runtime";
import { createPerChannelFilesystemTransport, createSyncRunner, type SyncRunner } from "../automerge-core";
import { createDraftChannelsRegistryCoreForProduction } from "../draft-channels";
import { GLOBAL_DOCUMENT_KEY, isDomainError } from "../draft-channels/contracts";

/**
 * BL-287 (ADR 0079 §2): the draft channel registry's own sync cycle -- the generic runner with one constant key and its own
 * Syncthing subfolder, exactly as `gemini-settings-sync`. The core rebuilds the local `draft_channels` table after every merge.
 */
const PRODUCTION_KEY = Symbol.for("ytom.syncGateway.draftChannelsSyncRunner");
type GlobalWithInstance = typeof globalThis & { [PRODUCTION_KEY]?: SyncRunner };
const productionHolder = globalThis as GlobalWithInstance;

export function createDraftChannelsSyncRunnerForProduction(): SyncRunner {
  if (!productionHolder[PRODUCTION_KEY]) {
    const paths = getProductionAppPaths();
    const registry = createDraftChannelsRegistryCoreForProduction();
    productionHolder[PRODUCTION_KEY] = createSyncRunner({
      syncthingSubfolderName: "draft-channels",
      bootstrapConfig: createBootstrapConfigStore(paths.bootstrapConfigPath),
      localFallbackDir: paths.draftChannelsSyncFallbackDir,
      listChannelIds: async () => [GLOBAL_DOCUMENT_KEY],
      family: {
        exportBytes: () => registry.exportBytes(),
        async mergeIncoming(_key, incomingBytes) {
          await registry.mergeIncoming(incomingBytes);
          return { newConflictsCount: 0 };
        },
        discardLocalAndAdoptPeer: (_key, incomingBytes) => registry.discardLocalAndAdoptPeer(incomingBytes),
      },
      transport: createPerChannelFilesystemTransport(),
      logger: createDefaultLogger(),
      isNotFoundError: (error) => isDomainError(error) && error.code === "not_found",
      describeError: (error) => (error instanceof Error ? error.message : "unknown error"),
    });
  }
  return productionHolder[PRODUCTION_KEY];
}
