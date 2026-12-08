import * as Automerge from "@automerge/automerge";
import type { AutomergeCore, DocumentByteStore } from "../automerge-core";
import type { ScriptReviewDecision, ScriptReviewRecord, ScriptReviewsDocument, ScriptReviewsSnapshot, MergeResult } from "./contracts";

export type ServiceDependencies = { core: AutomergeCore<ScriptReviewsDocument>; store: DocumentByteStore };

/**
 * BL-295 (ADR 0080): the document every computer starts a channel from -- the same actor, time and content, so its genesis change
 * (and its hash) is identical everywhere (the clip-reviews pattern), and two computers that each started it merge.
 */
const GENESIS_ACTOR = "7363726970742d72657669657773"; // hex of "script-reviews"
export function genesisDocument(channelId: string): Automerge.Doc<ScriptReviewsDocument> {
  return Automerge.change(Automerge.init<ScriptReviewsDocument>({ actor: GENESIS_ACTOR }), { message: "genesis", time: 0 }, (draft) => {
    draft.format = "ytm-script-reviews";
    draft.version = 1;
    draft.channelId = channelId;
    draft.reviews = {};
    draft.decisions = {};
  });
}
export function emptyDocument(channelId: string): ScriptReviewsDocument {
  return { format: "ytm-script-reviews", version: 1, channelId, reviews: {}, decisions: {} };
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export function createScriptReviewsCore(deps: ServiceDependencies) {
  // Every load -> change/merge -> save runs one at a time: a merge that loaded the document before a save would otherwise write
  // over that save.
  let queue: Promise<unknown> = Promise.resolve();
  function serialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(fn, fn);
    queue = run.catch(() => undefined);
    return run;
  }

  async function loadOrGenesis(channelId: string): Promise<Automerge.Doc<ScriptReviewsDocument>> {
    const bytes = await deps.store.loadDocumentBytes(channelId);
    // Loaded from bytes, so this computer writes with its own fresh actor -- never with the genesis actor every computer shares.
    return Automerge.load<ScriptReviewsDocument>(bytes ?? Automerge.save(genesisDocument(channelId)));
  }

  return {
    /** The channel's reviews and decisions as plain data. */
    read(channelId: string): Promise<ScriptReviewsSnapshot> {
      return serialized(async () => {
        const doc = await loadOrGenesis(channelId);
        return { reviews: clone(doc.reviews ?? {}), decisions: clone(doc.decisions ?? {}) };
      });
    },

    /** One submitted review, assigned whole under its id (checked by the caller; never edited afterwards). */
    addReview(channelId: string, review: ScriptReviewRecord): Promise<void> {
      return serialized(async () => {
        const doc = await loadOrGenesis(channelId);
        const next = Automerge.change(doc, `review ${review.reviewId}`, (draft) => {
          draft.reviews[review.reviewId] = clone(review);
        });
        await deps.core.save(channelId, next);
      });
    },

    /** One decision, appended under its own id. */
    addDecision(channelId: string, decision: ScriptReviewDecision): Promise<void> {
      return serialized(async () => {
        const doc = await loadOrGenesis(channelId);
        const next = Automerge.change(doc, `${decision.kind} ${decision.reviewId}`, (draft) => {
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

export type ScriptReviewsCore = ReturnType<typeof createScriptReviewsCore>;
