import { getProductionAppPaths } from "@/lib/platform-paths/runtime";
import { createAutomergeCore, createDiscardedDocumentBackupStore, createFilesystemDocumentStore } from "../automerge-core";
import { createScriptReviewsCore, emptyDocument, type ScriptReviewsCore } from "./services";
import type { ScriptReviewsDocument } from "./contracts";

// BL-295 (ADR 0080): one instance per process (keyed on globalThis, like the other families: the scheduler and the routes are
// compiled separately), so its one-at-a-time queue covers the sync cycle, the Producer's submits and the owner's sends together.
const PRODUCTION_KEY = Symbol.for("ytom.syncGateway.scriptReviewsCore");
type GlobalWithInstance = typeof globalThis & { [PRODUCTION_KEY]?: ScriptReviewsCore };

export function createScriptReviewsCoreForProduction(): ScriptReviewsCore {
  const holder = globalThis as GlobalWithInstance;
  if (!holder[PRODUCTION_KEY]) {
    const paths = getProductionAppPaths();
    const store = createFilesystemDocumentStore(paths.scriptReviewsDocDir);
    holder[PRODUCTION_KEY] = createScriptReviewsCore({
      core: createAutomergeCore<ScriptReviewsDocument>({ store, discardedBackupStore: createDiscardedDocumentBackupStore(paths.scriptReviewsDiscardedBackupsDir), emptyDocument }),
      store,
    });
  }
  return holder[PRODUCTION_KEY];
}

export { createScriptReviewsCore, genesisDocument, emptyDocument } from "./services";
export type { ScriptReviewsCore, ServiceDependencies } from "./services";
export * from "./contracts";
