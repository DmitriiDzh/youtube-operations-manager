import { DomainError, parseWithSchema } from "@/lib/shared-domain";
import type { DraftChannelRecord, DraftChannelsSnapshot } from "@/lib/sync-gateway";
import type { DraftChannel, DraftChannelOrigin } from "./contracts";
import { createDraftChannelInputSchema, renameDraftChannelInputSchema } from "./schemas";

/** The registry operations this module uses (the `draft_channels` sync family core). */
export type DraftChannelsRegistryPort = {
  read(): Promise<DraftChannelsSnapshot>;
  addDraft(record: DraftChannelRecord): Promise<void>;
  renameDraft(draftId: string, title: string, at: string): Promise<void>;
};

export type DraftChannelsDependencies = {
  registry: DraftChannelsRegistryPort;
  newId(): string;
  now(): Date;
  /** This computer's host name, or null. */
  hostLabel(): string | null;
  /** The device mutation gate (recovery mode, operation lock) before a change. */
  assertDeviceAvailable(): Promise<void>;
};

export function toDraftChannel(record: DraftChannelRecord): DraftChannel {
  const state = record.boundChannelId ? "bound" : record.deletedAt ? "deleted" : "active";
  return {
    draftId: record.id,
    title: record.title,
    createdAt: record.createdAt,
    createdVia: record.createdVia,
    createdOn: record.createdOn ?? null,
    researchTopicId: record.researchTopicId ?? null,
    state,
    boundChannelId: record.boundChannelId ?? null,
  };
}

export function createDraftChannelsService(deps: DraftChannelsDependencies) {
  async function get(draftId: string): Promise<DraftChannel | null> {
    const { drafts } = await deps.registry.read();
    const record = Object.prototype.hasOwnProperty.call(drafts, draftId) ? drafts[draftId] : undefined;
    return record ? toDraftChannel(record) : null;
  }

  return {
    /** Every active draft, oldest first (deleted and bound drafts are not listed). */
    async list(): Promise<DraftChannel[]> {
      const { drafts } = await deps.registry.read();
      return Object.values(drafts)
        .map(toDraftChannel)
        .filter((draft) => draft.state === "active")
        .sort((a, b) => (a.createdAt === b.createdAt ? a.draftId.localeCompare(b.draftId) : a.createdAt.localeCompare(b.createdAt)));
    },

    /** One draft in any state, or null. */
    get,

    /** A new draft with a fresh `ytmdraft-…` id. Nothing is written anywhere but the registry; nothing reaches YouTube. */
    async create(input: unknown, origin: DraftChannelOrigin): Promise<DraftChannel> {
      const { title } = parseWithSchema(createDraftChannelInputSchema, input, "draft channel");
      await deps.assertDeviceAvailable();
      const record: DraftChannelRecord = {
        id: deps.newId(),
        title,
        createdAt: deps.now().toISOString(),
        createdVia: origin.createdVia,
        createdOn: deps.hostLabel(),
        researchTopicId: null,
        titleUpdatedAt: null,
        deletedAt: null,
        boundChannelId: null,
        boundAt: null,
      };
      await deps.registry.addDraft(record);
      return toDraftChannel(record);
    },

    /** A new title for an active draft (`DRAFT_CHANNEL_NOT_FOUND` for an unknown, deleted or bound one). */
    async rename(input: unknown): Promise<DraftChannel> {
      const { draftId, title } = parseWithSchema(renameDraftChannelInputSchema, input, "draft channel rename");
      await deps.assertDeviceAvailable();
      const current = await get(draftId);
      if (!current || current.state !== "active") {
        throw new DomainError({ code: "DRAFT_CHANNEL_NOT_FOUND", message: "no active draft channel with this id", details: { draftId } });
      }
      await deps.registry.renameDraft(draftId, title, deps.now().toISOString());
      return { ...current, title };
    },
  };
}

export type DraftChannelsService = ReturnType<typeof createDraftChannelsService>;
