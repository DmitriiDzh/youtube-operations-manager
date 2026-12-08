import { getProductionAppPaths } from "@/lib/platform-paths/runtime";
import { createAutomergeCore, createDiscardedDocumentBackupStore, createFilesystemDocumentStore } from "../automerge-core";
import { createVoiceCastingsCore, emptyDocument, type VoiceCastingsCore } from "./services";
import type { VoiceCastingsDocument } from "./contracts";

// BL-296 (ADR 0081): one instance per process (keyed on globalThis, like the other families: the scheduler and the routes are
// compiled separately), so its one-at-a-time queue covers the sync cycle, the Producer's submits and the owner's decisions together.
const PRODUCTION_KEY = Symbol.for("ytom.syncGateway.voiceCastingsCore");
type GlobalWithInstance = typeof globalThis & { [PRODUCTION_KEY]?: VoiceCastingsCore };

export function createVoiceCastingsCoreForProduction(): VoiceCastingsCore {
  const holder = globalThis as GlobalWithInstance;
  if (!holder[PRODUCTION_KEY]) {
    const paths = getProductionAppPaths();
    const store = createFilesystemDocumentStore(paths.voiceCastingsDocDir);
    holder[PRODUCTION_KEY] = createVoiceCastingsCore({
      core: createAutomergeCore<VoiceCastingsDocument>({ store, discardedBackupStore: createDiscardedDocumentBackupStore(paths.voiceCastingsDiscardedBackupsDir), emptyDocument }),
      store,
    });
  }
  return holder[PRODUCTION_KEY];
}

export { createVoiceCastingsCore, genesisDocument, emptyDocument } from "./services";
export type { VoiceCastingsCore, ServiceDependencies } from "./services";
export * from "./contracts";
