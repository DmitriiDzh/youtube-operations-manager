import * as Automerge from "@automerge/automerge";
import type { AutomergeCore, DocumentByteStore } from "../automerge-core";
import { DomainError, GLOBAL_DOCUMENT_KEY, type DraftChannelRecord, type DraftChannelsDocument, type DraftChannelsSnapshot, type MergeResult } from "./contracts";

export type ServiceDependencies = {
  core: AutomergeCore<DraftChannelsDocument>;
  store: DocumentByteStore;
  /**
   * Called with the whole registry after every saved change, merge and adopt -- the local `draft_channels` table is rebuilt from it
   * (a one-way projection; the document is the truth). A failure is thrown after the document was saved; the next change or
   * merge rebuilds the table from the whole document again.
   */
  afterChange?: (snapshot: DraftChannelsSnapshot) => Promise<void>;
};

/**
 * BL-287 (ADR 0079 §2): the document every computer starts from -- the same actor, time and content, so its genesis change (and its
 * hash) is identical everywhere (the image-reviews pattern), and two computers that each started it merge.
 */
const GENESIS_ACTOR = "64726166742d6368616e6e656c73"; // hex of "draft-channels"
export function genesisDocument(): Automerge.Doc<DraftChannelsDocument> {
  return Automerge.change(Automerge.init<DraftChannelsDocument>({ actor: GENESIS_ACTOR }), { message: "genesis", time: 0 }, (draft) => {
    draft.format = "ytm-draft-channels";
    draft.version = 1;
    draft.drafts = {};
  });
}
export function emptyDocument(): DraftChannelsDocument {
  return { format: "ytm-draft-channels", version: 1, drafts: {} };
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export function createDraftChannelsRegistryCore(deps: ServiceDependencies) {
  // Every load -> change/merge -> save runs one at a time (a merge that loaded before a save would otherwise write over it).
  let queue: Promise<unknown> = Promise.resolve();
  function serialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(fn, fn);
    queue = run.catch(() => undefined);
    return run;
  }

  async function loadOrGenesis(): Promise<Automerge.Doc<DraftChannelsDocument>> {
    const bytes = await deps.store.loadDocumentBytes(GLOBAL_DOCUMENT_KEY);
    // Loaded from bytes, so this computer writes with its own fresh actor -- never with the genesis actor every computer shares.
    return Automerge.load<DraftChannelsDocument>(bytes ?? Automerge.save(genesisDocument()));
  }

  const snapshotOf = (doc: Automerge.Doc<DraftChannelsDocument>): DraftChannelsSnapshot => ({ drafts: clone(doc.drafts ?? {}) });

  async function saveAndProject(doc: Automerge.Doc<DraftChannelsDocument>): Promise<void> {
    await deps.core.save(GLOBAL_DOCUMENT_KEY, doc);
    if (deps.afterChange) await deps.afterChange(snapshotOf(doc));
  }

  return {
    /** Every draft as plain data (an empty map before the first draft). */
    read(): Promise<DraftChannelsSnapshot> {
      return serialized(async () => snapshotOf(await loadOrGenesis()));
    },

    /** A new draft, assigned whole under its fresh id (the id must not exist yet). */
    addDraft(record: DraftChannelRecord): Promise<void> {
      return serialized(async () => {
        const doc = await loadOrGenesis();
        if (doc.drafts[record.id]) {
          throw new DomainError({ code: "validation_failed", message: "a draft channel with this id already exists", details: { draftId: record.id } });
        }
        const next = Automerge.change(doc, `draft ${record.id}`, (draft) => {
          draft.drafts[record.id] = clone(record);
        });
        await saveAndProject(next);
      });
    },

    /** The title of an existing draft, changed in place (the object is never reassigned, so concurrent field changes merge). */
    renameDraft(draftId: string, title: string, at: string): Promise<void> {
      return serialized(async () => {
        const doc = await loadOrGenesis();
        if (!doc.drafts[draftId]) {
          throw new DomainError({ code: "DRAFT_CHANNEL_NOT_FOUND", message: "no draft channel with this id", details: { draftId } });
        }
        const next = Automerge.change(doc, `rename ${draftId}`, (draft) => {
          draft.drafts[draftId].title = title;
          draft.drafts[draftId].titleUpdatedAt = at;
        });
        await saveAndProject(next);
      });
    },

    exportBytes: (): Promise<Uint8Array> => serialized(() => deps.core.exportBytes(GLOBAL_DOCUMENT_KEY)),

    /** Drafts are assigned under fresh ids and fields only overwrite, so a merge has no conflicts to report. */
    mergeIncoming(incomingBytes: Uint8Array): Promise<MergeResult> {
      return serialized(async () => {
        const { merged } = await deps.core.mergeIncoming(GLOBAL_DOCUMENT_KEY, incomingBytes, () => []);
        await saveAndProject(merged);
        return { newConflicts: [] };
      });
    },

    discardLocalAndAdoptPeer(incomingBytes: Uint8Array): Promise<{ backupPath: string | null }> {
      return serialized(async () => {
        const { backupPath, adopted } = await deps.core.discardLocalAndAdoptPeer(GLOBAL_DOCUMENT_KEY, incomingBytes);
        await saveAndProject(adopted);
        return { backupPath };
      });
    },
  };
}

export type DraftChannelsRegistryCore = ReturnType<typeof createDraftChannelsRegistryCore>;
