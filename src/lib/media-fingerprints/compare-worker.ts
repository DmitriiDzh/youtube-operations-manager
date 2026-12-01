import { parentPort, workerData } from "node:worker_threads";
import { compareFingerprints } from "./compare";
import type { FingerprintFilePair } from "./off-thread";
import { readFingerprintFile } from "./file-format";

// BL-281 stage 2 (REVIEW_CHANGES_PLAN.md §5.1): the comparison's worker thread -- it reads both fingerprint files, checks each is the
// video asked for and compares them, so neither the gunzip nor the seconds-long comparison runs on the server's event loop. Started
// only by `compareFingerprintFiles` (off-thread.ts).

async function run(pair: FingerprintFilePair) {
  const [oldFile, newFile] = await Promise.all([readFingerprintFile(pair.oldPath), readFingerprintFile(pair.newPath)]);
  if (oldFile.header.videoSha256 !== pair.oldSha256 || newFile.header.videoSha256 !== pair.newSha256) throw Object.assign(new Error("a fingerprint file is not the video asked for"), { code: "sha_mismatch" });
  return compareFingerprints(oldFile.fingerprint, newFile.fingerprint);
}

run(workerData as FingerprintFilePair).then(
  (result) => parentPort?.postMessage({ ok: true, result }),
  (error: unknown) => parentPort?.postMessage({ ok: false, message: error instanceof Error ? error.message : String(error), code: (error as { code?: unknown })?.code ?? null })
);
