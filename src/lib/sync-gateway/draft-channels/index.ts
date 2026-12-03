import { replaceDraftChannelRows } from "@/lib/db";
import { getProductionAppPaths } from "@/lib/platform-paths/runtime";
import { createAutomergeCore, createDiscardedDocumentBackupStore, createFilesystemDocumentStore } from "../automerge-core";
import { createDraftChannelsRegistryCore, emptyDocument, type DraftChannelsRegistryCore } from "./services";
import type { DraftChannelsDocument, DraftChannelsSnapshot } from "./contracts";

/** The local `draft_channels` table rebuilt from the whole registry (BL-287: a one-way projection). */
export async function projectDraftChannels(snapshot: DraftChannelsSnapshot): Promise<void> {
  await replaceDraftChannelRows(
    Object.values(snapshot.drafts).map((d) => ({
      id: d.id,
      title: d.title,
      createdAt: d.createdAt,
      createdVia: d.createdVia,
      createdOn: d.createdOn ?? null,
      researchTopicId: d.researchTopicId ?? null,
      titleUpdatedAt: d.titleUpdatedAt ?? null,
      deletedAt: d.deletedAt ?? null,
      boundChannelId: d.boundChannelId ?? null,
      boundAt: d.boundAt ?? null,
    }))
  );
}

// BL-287 (ADR 0079): one instance per process (keyed on globalThis, like the other families: the scheduler and the routes are
// compiled separately), so its one-at-a-time queue covers the sync cycle and the owner's changes together.
const PRODUCTION_KEY = Symbol.for("ytom.syncGateway.draftChannelsCore");
type GlobalWithInstance = typeof globalThis & { [PRODUCTION_KEY]?: DraftChannelsRegistryCore };

export function createDraftChannelsRegistryCoreForProduction(): DraftChannelsRegistryCore {
  const holder = globalThis as GlobalWithInstance;
  if (!holder[PRODUCTION_KEY]) {
    const paths = getProductionAppPaths();
    const store = createFilesystemDocumentStore(paths.draftChannelsDocDir);
    holder[PRODUCTION_KEY] = createDraftChannelsRegistryCore({
      core: createAutomergeCore<DraftChannelsDocument>({
        store,
        discardedBackupStore: createDiscardedDocumentBackupStore(paths.draftChannelsDiscardedBackupsDir),
        emptyDocument,
      }),
      store,
      afterChange: projectDraftChannels,
    });
  }
  return holder[PRODUCTION_KEY];
}

export { createDraftChannelsRegistryCore, genesisDocument, emptyDocument } from "./services";
export type { DraftChannelsRegistryCore, ServiceDependencies } from "./services";
export * from "./contracts";
