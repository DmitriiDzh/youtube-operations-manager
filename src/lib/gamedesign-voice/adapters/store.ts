import {
  getGamedesignVoiceBatch,
  getGamedesignVoiceBatchByRequest,
  insertGamedesignVoiceBatch,
  listGamedesignVoiceBatches,
  listGamedesignVoiceTakes,
  updateGamedesignVoiceBatch,
  updateGamedesignVoiceTake,
} from "@/lib/db";
import type { GamedesignVoiceStore } from "../services";

// BL-302 (ADR 0084): the batches' database access, through `db.ts`'s helpers only (schema v138, device-local).
export function createGamedesignVoiceStore(): GamedesignVoiceStore {
  return {
    insertBatch: (batch, takes) => insertGamedesignVoiceBatch(batch, takes),
    getBatch: (batchId) => getGamedesignVoiceBatch(batchId),
    getBatchByRequest: (role, requestId) => getGamedesignVoiceBatchByRequest(role, requestId),
    listBatches: (filter) => listGamedesignVoiceBatches(filter),
    updateBatch: (batchId, from, set) => updateGamedesignVoiceBatch(batchId, from, set),
    listTakes: (batchId) => listGamedesignVoiceTakes(batchId),
    updateTake: (key, fromStatus, set) => updateGamedesignVoiceTake(key, fromStatus, set),
  };
}
