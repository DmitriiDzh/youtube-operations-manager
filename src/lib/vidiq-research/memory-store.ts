import type { VidiqCacheRow, VidiqLedgerRow, VidiqSettingKey, VidiqStore } from "./contracts";

const RETENTION_MS = 90 * 24 * 60 * 60_000;
const JOB_FAILURE_CODES = new Set(["vidiq_job_failed", "vidiq_job_expired"]);

/**
 * BL-278: an in-memory store with the tables' rules (ledger newest first, 90-day pruning on insert; cache rows replaced by key, rows
 * already expired at a write's fetchedAt deleted). Tests and harnesses.
 */
export function createMemoryVidiqStore(): VidiqStore & { settings: Map<VidiqSettingKey, string>; rows: VidiqLedgerRow[]; cacheRows(): VidiqCacheRow[] } {
  const settings = new Map<VidiqSettingKey, string>();
  const rows: VidiqLedgerRow[] = [];
  const cache = new Map<string, VidiqCacheRow>();
  let nextId = 1;
  return {
    settings,
    rows,
    cacheRows: () => [...cache.values()].map((r) => ({ ...r })),
    async getSetting(key) {
      return settings.get(key) ?? null;
    },
    async setSetting(key, value) {
      if (value === null) settings.delete(key);
      else settings.set(key, value);
    },
    async insertLedger(row) {
      const id = nextId++;
      rows.push({ ...row, id });
      const cutoff = row.at.getTime() - RETENTION_MS;
      for (let i = rows.length - 1; i >= 0; i--) if (rows[i].at.getTime() < cutoff) rows.splice(i, 1);
      return id;
    },
    async updateLedger(id, patch) {
      const row = rows.find((r) => r.id === id);
      if (row) Object.assign(row, patch);
    },
    async listLedger({ limit, since, now, caller }) {
      const floor = (now ?? new Date()).getTime() - RETENTION_MS;
      const from = Math.max(floor, since?.getTime() ?? floor);
      return rows
        .filter((r) => r.at.getTime() >= from && (caller === undefined || r.caller === caller))
        .sort((a, b) => b.at.getTime() - a.at.getTime() || b.id - a.id)
        .slice(0, limit)
        .map((r) => ({ ...r }));
    },
    async hasPendingJob(jobId) {
      return rows.some((r) => r.jobId === jobId && r.outcome === "job_pending");
    },
    async findPollableJob(jobId) {
      const found = rows
        .filter((r) => r.jobId === jobId && (r.outcome === "job_pending" || (r.outcome === "failed" && JOB_FAILURE_CODES.has(r.errorCode ?? "") && (r.creditsUsed === null || r.creditsUsed > 0))))
        .sort((a, b) => b.at.getTime() - a.at.getTime() || b.id - a.id)[0];
      return found ? { ...found } : null;
    },
    async findJobPendingByArgs(tool, argsSha256, since) {
      const found = rows
        .filter((r) => r.tool === tool && r.argsSha256 === argsSha256 && r.outcome === "job_pending" && r.jobId !== null && r.at.getTime() >= since.getTime())
        .sort((a, b) => b.at.getTime() - a.at.getTime() || b.id - a.id)[0];
      return found ? { ...found } : null;
    },
    async findJobStart(jobId) {
      const found = rows.filter((r) => r.jobId === jobId).sort((a, b) => b.at.getTime() - a.at.getTime() || b.id - a.id)[0];
      return found ? { ...found } : null;
    },
    async expireStalePending(before) {
      let changed = 0;
      for (const r of rows) {
        if (r.outcome === "pending" && r.at.getTime() < before.getTime()) {
          Object.assign(r, { outcome: "unknown", errorCode: "vidiq_outcome_unknown" });
          changed++;
        }
      }
      return changed;
    },
    async getCache(cacheKey) {
      const row = cache.get(cacheKey);
      return row ? { ...row } : null;
    },
    async putCache(row) {
      for (const [key, existing] of cache) if (existing.expiresAt.getTime() <= row.fetchedAt.getTime()) cache.delete(key);
      cache.set(row.cacheKey, { ...row });
    },
    async deleteCache(cacheKey) {
      cache.delete(cacheKey);
    },
  };
}
