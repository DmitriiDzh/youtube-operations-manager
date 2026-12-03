import { createBootstrapConfigStore } from "@/lib/bootstrap-config";
import { createDefaultLogger } from "@/lib/shared-logger";
import { listStoredChannels } from "@/lib/db";
import { withActiveDraftIds } from "@/lib/draft-channels/active";
import { getProductionAppPaths } from "@/lib/platform-paths/runtime";
import { createPerChannelFilesystemTransport, createSyncRunner, type SyncRunner } from "../automerge-core";
import { createPackageReviewsCoreForProduction } from "../package-reviews";
import { isDomainError } from "../package-reviews/contracts";

/**
 * BL-257 (ADR 0070): the package reviews family's own sync cycle -- the generic per-channel runner with its own Syncthing subfolder,
 * exactly as `publishing-plans-sync`.
 */
const PRODUCTION_KEY = Symbol.for("ytom.syncGateway.packageReviewsSyncRunner");
type GlobalWithInstance = typeof globalThis & { [PRODUCTION_KEY]?: SyncRunner };
const productionHolder = globalThis as GlobalWithInstance;

export function createPackageReviewsSyncRunnerForProduction(): SyncRunner {
  if (!productionHolder[PRODUCTION_KEY]) {
    const paths = getProductionAppPaths();
    const reviews = createPackageReviewsCoreForProduction();
    productionHolder[PRODUCTION_KEY] = createSyncRunner({
      syncthingSubfolderName: "package-reviews",
      bootstrapConfig: createBootstrapConfigStore(paths.bootstrapConfigPath),
      localFallbackDir: paths.packageReviewsSyncFallbackDir,
      // BL-287 stage 3b (ADR 0079 §3.1): the active draft channels too, so a draft's document reaches the other computer.
      listChannelIds: async () => withActiveDraftIds((await listStoredChannels()).map((channel) => channel.channelId)),
      family: {
        exportBytes: (channelId) => reviews.exportBytes(channelId),
        async mergeIncoming(channelId, incomingBytes) {
          await reviews.mergeIncoming(channelId, incomingBytes);
          return { newConflictsCount: 0 };
        },
        discardLocalAndAdoptPeer: (channelId, incomingBytes) => reviews.discardLocalAndAdoptPeer(channelId, incomingBytes),
      },
      transport: createPerChannelFilesystemTransport(),
      logger: createDefaultLogger(),
      isNotFoundError: (error) => isDomainError(error) && error.code === "not_found",
      describeError: (error) => (error instanceof Error ? error.message : "unknown error"),
    });
  }
  return productionHolder[PRODUCTION_KEY];
}
