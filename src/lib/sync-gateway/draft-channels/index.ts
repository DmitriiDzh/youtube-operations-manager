import { isDraftChannelId } from "@/lib/channel-identity";
import { replaceDraftChannelRows, type DraftChannelRow } from "@/lib/db";
import { getProductionAppPaths } from "@/lib/platform-paths/runtime";
import { createAutomergeCore, createDiscardedDocumentBackupStore, createFilesystemDocumentStore } from "../automerge-core";
import { createDraftChannelsRegistryCore, emptyDocument, type DraftChannelsRegistryCore } from "./services";
import type { DraftChannelsDocument, DraftChannelsSnapshot } from "./contracts";

const isText = (value: unknown): value is string => typeof value === "string";
const optionalText = (value: unknown): string | null => (isText(value) ? value : null);
/** A tombstone field: absent (null / undefined) or a string; anything else makes the record untrustworthy. */
const tombstoneOk = (value: unknown) => value === null || value === undefined || isText(value);

/**
 * BL-287 review fix 7: one registry record as a table row, or null when it cannot be trusted. The document is merged from every
 * computer, so a peer's record can be malformed; it is left out, never repaired into an active draft: a malformed id or one that is
 * not its map key, a missing title / createdAt / createdVia, a malformed tombstone (deletedAt / boundChannelId / boundAt present but
 * not a string -- normalising it to null would turn a broken deletion into an active draft). Descriptive optional fields of the
 * wrong type become null.
 */
function trustedRow(key: string, value: unknown): DraftChannelRow | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const d = value as Record<string, unknown>;
  if (d.id !== key || !isDraftChannelId(d.id)) return null;
  if (!isText(d.title) || !isText(d.createdAt) || !isText(d.createdVia)) return null;
  if (!tombstoneOk(d.deletedAt) || !tombstoneOk(d.boundChannelId) || !tombstoneOk(d.boundAt)) return null;
  return {
    id: d.id,
    title: d.title,
    createdAt: d.createdAt,
    createdVia: d.createdVia,
    createdOn: optionalText(d.createdOn),
    researchTopicId: optionalText(d.researchTopicId),
    titleUpdatedAt: optionalText(d.titleUpdatedAt),
    deletedAt: optionalText(d.deletedAt),
    boundChannelId: optionalText(d.boundChannelId),
    boundAt: optionalText(d.boundAt),
  };
}

/**
 * The local `draft_channels` table rebuilt from the whole registry (BL-287: a one-way projection). Review fix 7: an untrustworthy peer
 * record is skipped (logged) instead of failing the whole projection on every cycle.
 */
export async function projectDraftChannels(snapshot: DraftChannelsSnapshot): Promise<void> {
  const rows: DraftChannelRow[] = [];
  const skipped: string[] = [];
  for (const [key, value] of Object.entries(snapshot.drafts ?? {})) {
    const row = trustedRow(key, value);
    if (row) rows.push(row);
    else skipped.push(key);
  }
  if (skipped.length > 0) console.warn(`[draft-channels] ${skipped.length} malformed registry record(s) left out of this computer's list: ${skipped.slice(0, 5).join(", ")}`);
  await replaceDraftChannelRows(rows);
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
