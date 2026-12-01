import { existsSync } from "node:fs";
import * as nodeModule from "node:module";
import path from "node:path";
import { Worker } from "node:worker_threads";
import type { CompareResult } from "./contracts";

// BL-281 stage 2 (REVIEW_CHANGES_PLAN.md §3.3, §5.1, §10): `compareFingerprints` takes about 6 s for an hour-long pair -- too long for
// the server's event loop. This runs it, with the reading of both files, in a worker thread (compare-worker.ts), bounded by a timeout
// and an abort signal (the thread is terminated). The result is the pure comparison's, unchanged.

export type FingerprintFilePair = { oldPath: string; newPath: string; oldSha256: string; newSha256: string };

/** `environment`: this computer cannot run the worker at all (its sources missing, a Node without type stripping or registerHooks). */
export type CompareOffThreadErrorCode = "timeout" | "aborted" | "worker_failed" | "sha_mismatch" | "unreadable" | "environment";

export class CompareOffThreadError extends Error {
  readonly code: CompareOffThreadErrorCode;
  constructor(message: string, code: CompareOffThreadErrorCode) {
    super(message);
    this.name = "CompareOffThreadError";
    this.code = code;
  }
}

/** Two minutes: an hour-long pair compares in about 6 s (plan §10), so this is a hung or starved thread, never a real comparison. */
export const COMPARE_TIMEOUT_MS = 120_000;

/** The worker's entry in the repository the server runs from (its working folder, like the encoder helper's `src/` script). */
export const COMPARE_WORKER_SCRIPT = path.join("src", "lib", "media-fingerprints", "compare-worker.mjs");

/**
 * BL-281 review: what keeps this computer from running the comparison worker at all, else null -- the worker's entry and the sources
 * it loads missing from the server's working folder, or a Node without type stripping or `module.registerHooks`. Permanent for the
 * process (the job stores `compare_failed` and logs it once, never holding a package for it).
 */
export function compareEnvironmentProblem(workerScript: string, runtime: { typescript: unknown; registerHooks: unknown } = { typescript: (process.features as { typescript?: unknown }).typescript, registerHooks: (nodeModule as { registerHooks?: unknown }).registerHooks }): string | null {
  const dir = path.dirname(workerScript);
  for (const file of [workerScript, path.join(dir, "compare-worker.ts"), path.join(dir, "compare.ts"), path.join(dir, "file-format.ts"), path.join(dir, "contracts.ts")]) if (!existsSync(file)) return `missing ${path.basename(file)}`;
  if (!runtime.typescript) return "node_without_type_stripping";
  if (typeof runtime.registerHooks !== "function") return "node_without_register_hooks";
  return null;
}

export function compareFingerprintFiles(pair: FingerprintFilePair, options: { signal?: AbortSignal; timeoutMs?: number; workerScript?: string } = {}): Promise<CompareResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) return reject(new CompareOffThreadError("aborted", "aborted"));
    const script = options.workerScript ?? path.join(/* turbopackIgnore: true */ process.cwd(), COMPARE_WORKER_SCRIPT);
    const problem = compareEnvironmentProblem(script);
    if (problem) return reject(new CompareOffThreadError(`the comparison worker cannot run on this computer: ${problem}`, "environment"));
    // No inherited flags (the test runner's TypeScript loader included): the worker runs exactly as it does in the server.
    const worker = new Worker(script, { workerData: pair, execArgv: [] });
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      void worker.terminate();
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(new CompareOffThreadError("the comparison ran past its time limit", "timeout"))), options.timeoutMs ?? COMPARE_TIMEOUT_MS);
    timer.unref?.();
    const onAbort = () => finish(() => reject(new CompareOffThreadError("aborted", "aborted")));
    options.signal?.addEventListener("abort", onAbort, { once: true });
    worker.once("message", (message: { ok: true; result: CompareResult } | { ok: false; message: string; code: string | null }) =>
      finish(() => (message.ok ? resolve(message.result) : reject(new CompareOffThreadError(message.message, message.code === "sha_mismatch" ? "sha_mismatch" : "unreadable"))))
    );
    worker.once("error", (error) => finish(() => reject(new CompareOffThreadError(error.message, "worker_failed"))));
    worker.once("exit", (code) => finish(() => reject(new CompareOffThreadError(`the comparison thread exited (${code}) without a result`, "worker_failed"))));
  });
}
