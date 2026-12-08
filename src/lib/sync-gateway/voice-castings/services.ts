import * as Automerge from "@automerge/automerge";
import type { AutomergeCore, DocumentByteStore } from "../automerge-core";
import type { VoiceCastingDecision, VoiceCastingRecord, VoiceCastingsDocument, VoiceCastingsSnapshot, MergeResult } from "./contracts";

export type ServiceDependencies = { core: AutomergeCore<VoiceCastingsDocument>; store: DocumentByteStore };

/**
 * BL-296 (ADR 0081): the document every computer starts a channel from -- the same actor, time and content, so its genesis change
 * (and its hash) is identical everywhere (the image-reviews pattern), and two computers that each started it merge.
 */
const GENESIS_ACTOR = "766f6963652d63617374696e6773"; // hex of "voice-castings"
export function genesisDocument(channelId: string): Automerge.Doc<VoiceCastingsDocument> {
  return Automerge.change(Automerge.init<VoiceCastingsDocument>({ actor: GENESIS_ACTOR }), { message: "genesis", time: 0 }, (draft) => {
    draft.format = "ytm-voice-castings";
    draft.version = 1;
    draft.channelId = channelId;
    draft.castings = {};
    draft.decisions = {};
  });
}
export function emptyDocument(channelId: string): VoiceCastingsDocument {
  return { format: "ytm-voice-castings", version: 1, channelId, castings: {}, decisions: {} };
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export function createVoiceCastingsCore(deps: ServiceDependencies) {
  // Every load -> change/merge -> save runs one at a time: a merge that loaded the document before a save would otherwise write
  // over that save.
  let queue: Promise<unknown> = Promise.resolve();
  function serialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(fn, fn);
    queue = run.catch(() => undefined);
    return run;
  }

  async function loadOrGenesis(channelId: string): Promise<Automerge.Doc<VoiceCastingsDocument>> {
    const bytes = await deps.store.loadDocumentBytes(channelId);
    // Loaded from bytes, so this computer writes with its own fresh actor -- never with the genesis actor every computer shares.
    return Automerge.load<VoiceCastingsDocument>(bytes ?? Automerge.save(genesisDocument(channelId)));
  }

  return {
    /** The channel's castings and decisions as plain data. */
    read(channelId: string): Promise<VoiceCastingsSnapshot> {
      return serialized(async () => {
        const doc = await loadOrGenesis(channelId);
        return { castings: clone(doc.castings ?? {}), decisions: clone(doc.decisions ?? {}) };
      });
    },

    /** One submitted casting, assigned whole under its id (checked by the caller; never edited afterwards). */
    addCasting(channelId: string, casting: VoiceCastingRecord): Promise<void> {
      return serialized(async () => {
        const doc = await loadOrGenesis(channelId);
        const next = Automerge.change(doc, `casting ${casting.castingId}`, (draft) => {
          draft.castings[casting.castingId] = clone(casting);
        });
        await deps.core.save(channelId, next);
      });
    },

    /** One decision, appended under its own id. */
    addDecision(channelId: string, decision: VoiceCastingDecision): Promise<void> {
      return serialized(async () => {
        const doc = await loadOrGenesis(channelId);
        const next = Automerge.change(doc, `${decision.kind} ${decision.castingId}`, (draft) => {
          draft.decisions[decision.id] = clone(decision);
        });
        await deps.core.save(channelId, next);
      });
    },

    exportBytes: (channelId: string): Promise<Uint8Array> => serialized(() => deps.core.exportBytes(channelId)),

    /** Everything is assigned under fresh ids, so a merge has no conflicts to report. */
    mergeIncoming(channelId: string, incomingBytes: Uint8Array): Promise<MergeResult> {
      return serialized(async () => {
        const { merged } = await deps.core.mergeIncoming(channelId, incomingBytes, () => []);
        await deps.core.save(channelId, merged);
        return { newConflicts: [] };
      });
    },

    discardLocalAndAdoptPeer(channelId: string, incomingBytes: Uint8Array): Promise<{ backupPath: string | null }> {
      return serialized(async () => {
        const { backupPath, adopted } = await deps.core.discardLocalAndAdoptPeer(channelId, incomingBytes);
        await deps.core.save(channelId, adopted);
        return { backupPath };
      });
    },
  };
}

export type VoiceCastingsCore = ReturnType<typeof createVoiceCastingsCore>;
