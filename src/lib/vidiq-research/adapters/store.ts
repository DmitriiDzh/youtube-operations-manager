import {
  deleteVidiqCacheEntry,
  expireVidiqPendingRows,
  findVidiqJobPendingByArgs,
  findVidiqJobStart,
  findVidiqPollableJob,
  getVidiqCacheEntry,
  getVidiqSetting,
  hasVidiqPendingJob,
  insertVidiqLedgerRow,
  listVidiqLedgerRows,
  putVidiqCacheEntry,
  setVidiqSetting,
  updateVidiqLedgerRow,
} from "@/lib/db";
import type { VidiqStore } from "../contracts";

// BL-278: the module's database access, through `db.ts`'s helpers only (the ledger table, four device-local app_settings keys and,
// since stage 2, the cache table). The key lives in the shared device-secret store (`src/lib/device-secrets`, slot `vidiq`).
export function createVidiqStore(): VidiqStore {
  return {
    getSetting: (key) => getVidiqSetting(key),
    setSetting: (key, value) => setVidiqSetting(key, value),
    insertLedger: (row) => insertVidiqLedgerRow(row),
    updateLedger: (id, patch) => updateVidiqLedgerRow(id, patch),
    listLedger: (input) => listVidiqLedgerRows(input),
    hasPendingJob: (jobId) => hasVidiqPendingJob(jobId),
    findPollableJob: (jobId) => findVidiqPollableJob(jobId),
    findJobPendingByArgs: (tool, argsSha256, since) => findVidiqJobPendingByArgs(tool, argsSha256, since),
    findJobStart: (jobId) => findVidiqJobStart(jobId),
    expireStalePending: (before) => expireVidiqPendingRows(before),
    getCache: (cacheKey) => getVidiqCacheEntry(cacheKey),
    putCache: (row) => putVidiqCacheEntry(row),
    deleteCache: (cacheKey) => deleteVidiqCacheEntry(cacheKey),
  };
}
