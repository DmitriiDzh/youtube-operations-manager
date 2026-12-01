import { mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { fileStampKey, isSettledAt, type FileStamp } from "@/lib/file-fingerprint";
import { FINGERPRINT_FORMAT_VERSION, FINGERPRINT_MAX_ATTEMPTS } from "@/lib/media-fingerprints";

// BL-281 stage 1 (docs/roadmap/plans/REVIEW_CHANGES_PLAN.md §2.1, §5.1, §5.2; ADR 0078 §5; AC-RC-16, AC-RC-31, AC-RC-36): the
// background fingerprint job. The factory overwrites a package's mp4 in place, so the version the owner decides on can be compared
// later only if this computer fingerprinted it while it was there. Hence:
//
// - which packages: on channels with the owner's review on, every package that is not uploaded and states its mp4's `sha256` and
//   size, as soon as the scan sees it; a channel whose owner just decided goes first (`nudge`);
// - which manifests were seen: each one's stated mp4 and its packaging fields are recorded on first sight (the baseline's packaging
//   snapshot, plan §2.3; the old manifest is overwritten too);
// - bound to the bytes: the file's stamp (BL-277) → SHA-256 → only if it is the stated one: extract → the stamp again; the
//   fingerprint is kept only when the stamp did not move (an overwrite during extraction discards it and the sha is tried again);
//   a file changed within the last seconds waits (`isSettledAt`);
// - one extraction at a time per computer (an in-process flag and a lock file in the fingerprints folder, so a second server on the
//   same app data does not run another); a failure is recorded and retried at most `MAX_ATTEMPTS` times, `RETRY_AFTER_MS` apart;
// - nothing it writes leaves the computer (device-local rows, files under app data).
//
// Pure over its ports; `createProductionFingerprintJob` (review-changes-production.ts) wires the scan, the gate, the database and
// ffmpeg.
//
// BL-281 stage 2 (plan §5.2-§5.3): after the extraction step, the comparison step -- for every waiting package whose baseline (the
// mp4 of the owner's latest approval or return on the video, package-reviews' rule) differs from its own mp4 and both are
// fingerprinted, the two are compared off the event loop (a worker thread) and the result is stored by the sha pair. Only a
// deterministic answer is stored (segments, the frame rates differ, a file that is not its video); a crashed, timed-out or unreadable
// comparison is retried up to `MAX_ATTEMPTS` times in this process and then left alone -- nothing is stored, so a fault of this
// computer is never made permanent, and the hold's 60-minute bound answers «сверка недоступна» (never a hold). Then, at
// most every `PRUNE_EVERY_MS`, the pruning (plan §5.2): an mp4 is kept while a waiting package of a gated channel names it or it is
// the baseline of one (both move its `last_seen_at` on every pass), and `PRUNE_AFTER_MS` after that; then its file, its row, every
// comparison naming it and its old manifest snapshots go, and files with no row. Only after a pass that read every gated channel.

export const MAX_ATTEMPTS = FINGERPRINT_MAX_ATTEMPTS;
export const RETRY_AFTER_MS = 30 * 60_000;
/** Comparisons per pass (each about 6 s per hour of video in its thread). */
export const COMPARES_PER_TICK = 5;
export const PRUNE_EVERY_MS = 6 * 3600_000;
export const PRUNE_AFTER_MS = 30 * 86_400_000;
/**
 * BL-281 review: a lock older than this is stale whatever its pid says (a reused pid): longer than any extraction runs (its time limit
 * is 15 min + the video's length) for videos up to about 3.5 hours.
 */
export const LOCK_STALE_MS = 4 * 3600_000;
/** BL-281 review (load): an unchanged manifest snapshot is written again at most this often (its `last_seen_at` for the pruning). */
export const SOURCE_TOUCH_EVERY_MS = 3600_000;

/** A package as the job needs it (from the publishing scan). */
export type JobPackage = {
  manifestSha256: string;
  video: string;
  /** The mp4's absolute path on this computer, or null when the scan could not resolve it. */
  videoPath: string | null;
  /** As the manifest states them; a package without both is never fingerprinted. */
  videoSha256: string | null;
  sizeBytes: number | null;
  uploaded: boolean;
  /** The packaging fields as stated (title, description, tags, translations, thumbnail and caption hashes). */
  packaging: Record<string, unknown>;
};

export type FingerprintIndexRow = {
  videoSha256: string;
  sizeBytes: number;
  formatVersion: number;
  state: "queued" | "running" | "ready" | "failed";
  errorCode: string | null;
  attempts: number;
  durationSeconds: number | null;
  frameRate: number | null;
  fileName: string | null;
  bytes: number | null;
  extractMs: number | null;
  createdAt: Date;
  updatedAt: Date;
  lastSeenAt: Date;
};

export type FingerprintJobDeps = {
  /** Every channel this computer works with. */
  channels(): Promise<string[]>;
  /** The owner's review switch for the channel (AC-RC-31: off → never fingerprinted). */
  gateOn(channelId: string): Promise<boolean>;
  /** The channel's packages on this computer; null when they cannot be read here (no workspace): the pass is then not complete. */
  packages(channelId: string): Promise<JobPackage[] | null>;
  index: {
    get(videoSha256s: string[]): Promise<FingerprintIndexRow[]>;
    put(row: FingerprintIndexRow): Promise<void>;
    touch(videoSha256s: string[], at: Date): Promise<void>;
    requeueRunning(at: Date): Promise<number>;
    recordSource(row: { channelId: string; manifestSha256: string; videoCode: string; videoSha256: string; sizeBytes: number; packagingJson: string; firstSeenAt: Date; lastSeenAt: Date }): Promise<void>;
  };
  statStamp(absolutePath: string): Promise<FileStamp>;
  hashFile(absolutePath: string): Promise<string>;
  extract(args: { videoPath: string; videoSha256: string; outPath: string; signal: AbortSignal }): Promise<{ durationSeconds: number; frameRate: number; bytes: number }>;
  /** The fingerprints folder (`<app data>/media-fingerprints`). */
  dir: string;
  now(): number;
  /** This process's id (the lock file's owner). */
  pid?: number;
  /** When this process started (written to the lock file with the pid, to tell a reused pid apart in a diagnosis). */
  processStartedAt?: number;
  /** Whether a process id is alive (the lock file of a dead process is taken over). */
  isAlive?(pid: number): boolean;
  log?(event: string, context: Record<string, unknown>): void;
  /**
   * BL-281 stage 2: the comparison step (absent: none). `baselines` -- per package (by manifest), the mp4 of the owner's latest gate
   * decision on its video, or null (no decision, or an mp4 this computer never knew); `compare` -- the off-thread comparison of two
   * fingerprint files; `diffs` -- the stored results; `changed` -- a result was stored for the channel (its cached scans go stale).
   */
  baselines?(channelId: string, packages: JobPackage[]): Promise<Map<string, string | null>>;
  compare?(args: { oldPath: string; newPath: string; oldSha256: string; newSha256: string; signal: AbortSignal }): Promise<StoredDiff>;
  diffs?: { has(oldSha256: string, newSha256: string): Promise<boolean>; put(oldSha256: string, newSha256: string, result: StoredDiff, at: Date): Promise<void> };
  changed?(channelId: string): void;
  /**
   * BL-281 stage 2: the pruning (absent: none) -- every index row, and the removal of mp4s from the index (rows, comparisons, their
   * snapshots last seen before the cutoff) together with the snapshots of mp4s with no index row last seen before it.
   */
  prune?: { rows(): Promise<FingerprintIndexRow[]>; remove(videoSha256s: string[], sourcesSeenBefore: Date): Promise<void> };
};

/** A stored comparison: the pure comparison's answer, or why there is none (the hold reads it; plan §5.3). */
export type StoredDiff = { status: "ok"; segments: unknown[] } | { status: "unavailable"; reason: string };

export type TickOutcome =
  | { kind: "busy" }
  | { kind: "idle" }
  | { kind: "compared"; pairs: number }
  | { kind: "ready"; videoSha256: string }
  | { kind: "failed"; videoSha256: string; errorCode: string }
  | { kind: "changed_during_extraction"; videoSha256: string }
  | { kind: "skipped"; videoSha256: string; reason: "not_settled" | "size_differs" | "hash_differs" | "missing" | "locked" | "no_ffmpeg" | "stopped" };

export const fingerprintFileName = (videoSha256: string) => `${videoSha256}.fp${FINGERPRINT_FORMAT_VERSION}`;

const HEX64 = /^[a-f0-9]{64}$/;

type Candidate = { channelId: string; pkg: JobPackage & { videoPath: string; videoSha256: string; sizeBytes: number }; row: FingerprintIndexRow | null };
/** What one pass read: the extraction candidates, every channel's waiting packages, and whether every gated channel was read. */
type Pass = { list: Candidate[]; eligible: Map<string, Candidate["pkg"][]>; complete: boolean };

export function createFingerprintJob(deps: FingerprintJobDeps) {
  const priority: string[] = [];
  let busy = false;
  let stopping = false;
  let running: AbortController | null = null;
  let booted = false;
  // A file whose bytes are not the stated sha is not hashed again until its stamp moves (the factory has not rewritten the manifest yet).
  const knownMismatch = new Map<string, string>();
  const log = deps.log ?? (() => undefined);
  // A comparison that crashed, timed out or could not read a file, by sha pair: tried at most MAX_ATTEMPTS times in this process.
  const compareFailures = new Map<string, number>();
  // BL-281 review: what was written to the snapshot rows in this process (by channel and manifest): the snapshot and when.
  const recorded = new Map<string, { snapshot: string; at: number }>();
  let lockedLogged = false;
  let environmentLogged = false;
  let lastPruneAt = Number.NEGATIVE_INFINITY;

  const needsWork = (row: FingerprintIndexRow | null, now: number): boolean => {
    if (!row || row.formatVersion !== FINGERPRINT_FORMAT_VERSION) return true;
    if (row.state === "queued") return true;
    if (row.state === "failed") return row.attempts < MAX_ATTEMPTS && now - row.updatedAt.getTime() >= RETRY_AFTER_MS;
    return false; // ready, or running in this very process
  };

  async function candidates(now: number): Promise<Pass> {
    const all = await deps.channels();
    const ordered = [...priority.filter((c) => all.includes(c)), ...all.filter((c) => !priority.includes(c))];
    const out: Candidate[] = [];
    const byChannel = new Map<string, Candidate["pkg"][]>();
    let complete = true;
    for (const channelId of ordered) {
      try {
        if (!(await deps.gateOn(channelId))) continue;
        const read = await deps.packages(channelId);
        if (read === null) {
          complete = false;
          continue;
        }
        const eligible = read.filter(
          (p): p is Candidate["pkg"] => !p.uploaded && p.videoPath !== null && typeof p.videoSha256 === "string" && HEX64.test(p.videoSha256) && typeof p.sizeBytes === "number" && p.sizeBytes > 0
        );
        const at = new Date(now);
        for (const p of eligible) {
          // Written when new to this process, when its snapshot changed, or at most hourly (its last sighting, for the pruning).
          const snapshot = JSON.stringify(p.packaging);
          const key = `${channelId}\n${p.manifestSha256}`;
          const last = recorded.get(key);
          if (last && last.snapshot === snapshot && now - last.at < SOURCE_TOUCH_EVERY_MS) continue;
          await deps.index.recordSource({ channelId, manifestSha256: p.manifestSha256, videoCode: p.video, videoSha256: p.videoSha256, sizeBytes: p.sizeBytes, packagingJson: snapshot, firstSeenAt: at, lastSeenAt: at });
          recorded.set(key, { snapshot, at: now });
        }
        const shas = [...new Set(eligible.map((p) => p.videoSha256))];
        await deps.index.touch(shas, at);
        const rows = new Map((await deps.index.get(shas)).map((r) => [r.videoSha256, r]));
        for (const p of eligible) if (needsWork(rows.get(p.videoSha256) ?? null, now)) out.push({ channelId, pkg: p, row: rows.get(p.videoSha256) ?? null });
        byChannel.set(channelId, eligible);
      } catch (error) {
        complete = false;
        log("review_changes.fingerprint.channel_failed", { channelId, message: error instanceof Error ? error.message : String(error) });
      }
    }
    // One sha once (two manifests may state the same mp4).
    const seen = new Set<string>();
    return { list: out.filter((c) => (seen.has(c.pkg.videoSha256) ? false : (seen.add(c.pkg.videoSha256), true))), eligible: byChannel, complete };
  }

  /**
   * The comparison step: every waiting package whose baseline mp4 differs from its own, both fingerprinted here and not compared yet
   * (at most COMPARES_PER_TICK per pass). Returns how many were stored and the baseline shas it met (kept by the pruning), and
   * whether every baseline read succeeded.
   */
  async function compareStep(pass: Pass): Promise<{ stored: number; baselines: Set<string>; complete: boolean }> {
    const baselines = new Set<string>();
    let complete = true;
    if (!deps.baselines) return { stored: 0, baselines, complete };
    const pairs: Array<{ channelId: string; oldSha256: string; newSha256: string }> = [];
    for (const [channelId, packages] of pass.eligible) {
      let found: Map<string, string | null>;
      try {
        found = await deps.baselines(channelId, packages);
      } catch (error) {
        complete = false;
        log("review_changes.baselines_failed", { channelId, message: error instanceof Error ? error.message : String(error) });
        continue;
      }
      for (const p of packages) {
        const old = found.get(p.manifestSha256) ?? null;
        if (old === null || !HEX64.test(old)) continue;
        baselines.add(old);
        if (old !== p.videoSha256 && !pairs.some((x) => x.oldSha256 === old && x.newSha256 === p.videoSha256)) pairs.push({ channelId, oldSha256: old, newSha256: p.videoSha256 });
      }
    }
    if (baselines.size > 0) await deps.index.touch([...baselines], new Date(deps.now()));
    if (!deps.compare || !deps.diffs) return { stored: 0, baselines, complete };
    let stored = 0;
    let tried = 0;
    for (const pair of pairs) {
      if (stopping || tried >= COMPARES_PER_TICK) break;
      if ((compareFailures.get(`${pair.oldSha256}>${pair.newSha256}`) ?? 0) >= MAX_ATTEMPTS) continue;
      if (await deps.diffs.has(pair.oldSha256, pair.newSha256)) continue;
      const rows = new Map((await deps.index.get([pair.oldSha256, pair.newSha256])).map((r) => [r.videoSha256, r]));
      const oldRow = rows.get(pair.oldSha256);
      const newRow = rows.get(pair.newSha256);
      const usable = (r: FingerprintIndexRow | undefined): r is FingerprintIndexRow & { fileName: string } => r?.state === "ready" && r.formatVersion === FINGERPRINT_FORMAT_VERSION && typeof r.fileName === "string";
      if (!usable(oldRow) || !usable(newRow)) continue;
      tried++;
      const key = `${pair.oldSha256}>${pair.newSha256}`;
      let result: StoredDiff | null = null;
      running = new AbortController();
      try {
        result = await deps.compare({ oldPath: path.join(deps.dir, oldRow.fileName), newPath: path.join(deps.dir, newRow.fileName), oldSha256: pair.oldSha256, newSha256: pair.newSha256, signal: running.signal });
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error ? (error as { code: unknown }).code : null;
        if (running.signal.aborted || code === "aborted") break; // a shutdown: tried again by the next process
        // A file that is not the video it should be is deterministic (stored); a crash, a hang or an unreadable file is tried again a
        // few times in this process and then left to the hold's time bound (a restart tries again).
        const failures = (compareFailures.get(key) ?? 0) + 1;
        compareFailures.set(key, failures);
        if (code !== "environment") log("review_changes.compare_failed", { oldSha256: pair.oldSha256, newSha256: pair.newSha256, code, failures });
        if (code === "sha_mismatch") result = { status: "unavailable", reason: "compare_failed" };
        // BL-281 review: this computer cannot run the comparison at all (an environment fault, permanent for the process): told once as
        // an error, and stored as compare_failed so no package waits out the 60-minute bound in every process for it.
        if (code === "environment") {
          result = { status: "unavailable", reason: "compare_failed" };
          if (!environmentLogged) {
            environmentLogged = true;
            log("review_changes.compare_environment_fault", { message: error instanceof Error ? error.message : String(error) });
          }
        }
      } finally {
        running = null;
      }
      if (!result) continue;
      await deps.diffs.put(pair.oldSha256, pair.newSha256, result, new Date(deps.now()));
      compareFailures.delete(key);
      stored++;
      try {
        deps.changed?.(pair.channelId);
      } catch {
        // a stale cache only delays what the scan shows
      }
    }
    return { stored, baselines, complete };
  }

  /**
   * The pruning (plan §5.2): rows not seen for PRUNE_AFTER_MS (their sha neither named by a waiting package nor a baseline of one in
   * that time -- both touch it on every pass) are removed with their files, comparisons and old snapshots; files without a row
   * (another format, a lost row) go too. Runs only after a complete pass, at most every PRUNE_EVERY_MS.
   */
  async function pruneStep(keep: Set<string>): Promise<void> {
    if (!deps.prune) return;
    const now = deps.now();
    if (now - lastPruneAt < PRUNE_EVERY_MS) return;
    lastPruneAt = now;
    const rows = await deps.prune.rows();
    const cutoff = now - PRUNE_AFTER_MS;
    const stale = rows.filter((r) => !keep.has(r.videoSha256) && r.lastSeenAt.getTime() < cutoff && r.state !== "running").map((r) => r.videoSha256);
    for (const sha of stale) await rm(path.join(deps.dir, fingerprintFileName(sha)), { force: true });
    await deps.prune.remove(stale, new Date(cutoff));
    const goneSet = new Set(stale);
    // Any row that stays keeps its file: a running (or just re-queued) one too -- another server on the same app data renames its
    // file into place before it writes `ready`.
    const live = new Set(rows.filter((r) => !goneSet.has(r.videoSha256)).map((r) => fingerprintFileName(r.videoSha256)));
    for (const name of await readdir(deps.dir)) {
      if (!/^[a-f0-9]{64}\.fp\d+$/.test(name) || live.has(name)) continue;
      await rm(path.join(deps.dir, name), { force: true });
    }
    if (stale.length > 0) log("review_changes.pruned", { fingerprints: stale.length });
  }

  /**
   * The lock file `.extracting` holds the running process's id, its start time and when it was taken (JSON; an older build's file is
   * the bare pid). It is taken over when its owner is dead, or when it is older than `LOCK_STALE_MS` (a reused pid would otherwise keep
   * it forever). A lock held by another live process is logged once until this process gets the lock.
   */
  async function takeLock(): Promise<boolean> {
    const lock = path.join(deps.dir, ".extracting");
    const pid = deps.pid ?? process.pid;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const handle = await open(lock, "wx");
        await handle.writeFile(JSON.stringify({ pid, startedAt: deps.processStartedAt ?? Math.round(Date.now() - process.uptime() * 1000), lockedAt: deps.now() }));
        await handle.close();
        lockedLogged = false;
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const owner = readLockFile(await readFile(lock, "utf8").catch(() => ""));
        const fresh = owner.lockedAt === null || deps.now() - owner.lockedAt < LOCK_STALE_MS;
        const alive = owner.pid !== null && owner.pid !== pid && fresh && (deps.isAlive ?? defaultIsAlive)(owner.pid);
        if (alive) {
          if (!lockedLogged) {
            lockedLogged = true;
            log("review_changes.fingerprint.locked", { owner: owner.pid, lockedAt: owner.lockedAt });
          }
          return false;
        }
        await rm(lock, { force: true });
      }
    }
    return false;
  }
  const releaseLock = () => rm(path.join(deps.dir, ".extracting"), { force: true });

  async function fingerprintOne(c: Candidate): Promise<TickOutcome> {
    const { videoSha256, videoPath, sizeBytes } = c.pkg;
    let before: FileStamp;
    try {
      before = await deps.statStamp(videoPath);
    } catch {
      return { kind: "skipped", videoSha256, reason: "missing" };
    }
    if (before.size !== sizeBytes) return { kind: "skipped", videoSha256, reason: "size_differs" };
    if (!isSettledAt(before, deps.now())) return { kind: "skipped", videoSha256, reason: "not_settled" };
    const stampKey = fileStampKey(before);
    if (knownMismatch.get(videoPath) === `${videoSha256}|${stampKey}`) return { kind: "skipped", videoSha256, reason: "hash_differs" };
    const hash = await deps.hashFile(videoPath);
    if (hash !== videoSha256) {
      knownMismatch.set(videoPath, `${videoSha256}|${stampKey}`);
      return { kind: "skipped", videoSha256, reason: "hash_differs" };
    }
    const started = deps.now();
    const base: FingerprintIndexRow = {
      videoSha256,
      sizeBytes,
      formatVersion: FINGERPRINT_FORMAT_VERSION,
      state: "running",
      errorCode: null,
      attempts: c.row && c.row.formatVersion === FINGERPRINT_FORMAT_VERSION ? c.row.attempts : 0,
      durationSeconds: null,
      frameRate: null,
      fileName: null,
      bytes: null,
      extractMs: null,
      createdAt: c.row?.createdAt ?? new Date(started),
      updatedAt: new Date(started),
      lastSeenAt: new Date(started),
    };
    await deps.index.put(base);
    const finalName = fingerprintFileName(videoSha256);
    const tempPath = path.join(deps.dir, `${finalName}.tmp-${deps.pid ?? process.pid}`);
    await rm(tempPath, { force: true });
    running = new AbortController();
    try {
      const result = await deps.extract({ videoPath, videoSha256, outPath: tempPath, signal: running.signal });
      const after = await deps.statStamp(videoPath).catch(() => null);
      if (!after || fileStampKey(after) !== stampKey) {
        // AC-RC-16: the file changed while it was read -- the result may mix two versions. Discarded; tried again (not a failure).
        await rm(tempPath, { force: true });
        await deps.index.put({ ...base, state: "queued", updatedAt: new Date(deps.now()) });
        return { kind: "changed_during_extraction", videoSha256 };
      }
      await rename(tempPath, path.join(deps.dir, finalName));
      const now = deps.now();
      await deps.index.put({ ...base, state: "ready", durationSeconds: result.durationSeconds, frameRate: result.frameRate, fileName: finalName, bytes: result.bytes, extractMs: now - started, updatedAt: new Date(now) });
      return { kind: "ready", videoSha256 };
    } catch (error) {
      await rm(tempPath, { force: true });
      const code = error && typeof error === "object" && "code" in error ? (error as { code: unknown }).code : null;
      // A shutdown (aborted) or ffmpeg not installed here is not the file's failure: queued again, no attempt spent.
      if (running?.signal.aborted || code === "no_ffmpeg") {
        await deps.index.put({ ...base, state: "queued", updatedAt: new Date(deps.now()) });
        return { kind: "skipped", videoSha256, reason: running?.signal.aborted ? "stopped" : "no_ffmpeg" };
      }
      const errorCode = error && typeof error === "object" && "code" in error && typeof (error as { code: unknown }).code === "string" ? (error as { code: string }).code : "extract_failed";
      await deps.index.put({ ...base, state: "failed", errorCode, attempts: base.attempts + 1, updatedAt: new Date(deps.now()) });
      log("review_changes.fingerprint.failed", { videoSha256, errorCode });
      return { kind: "failed", videoSha256, errorCode };
    } finally {
      running = null;
    }
  }

  return {
    /** The owner decided on this channel: its packages go first on the next tick. */
    nudge(channelId: string): void {
      const at = priority.indexOf(channelId);
      if (at >= 0) priority.splice(at, 1);
      priority.unshift(channelId);
    },
    /** Runs at most one extraction (the first candidate that can be done now); never two at once in this process. */
    async tick(): Promise<TickOutcome> {
      if (busy || stopping) return { kind: "busy" };
      busy = true;
      try {
        await mkdir(deps.dir, { recursive: true });
        if (!booted) {
          await deps.index.requeueRunning(new Date(deps.now()));
          // A killed process's partial file (`<name>.tmp-<pid>`) is never finished: removed.
          for (const name of await readdir(deps.dir)) if (/\.tmp-\d+$/.test(name)) await rm(path.join(deps.dir, name), { force: true });
          booted = true;
        }
        const pass = await candidates(deps.now());
        const list = pass.list;
        let outcome: TickOutcome = { kind: "idle" };
        if (list.length === 0) {
          priority.length = 0;
        } else if (!(await takeLock())) {
          outcome = { kind: "skipped", videoSha256: list[0].pkg.videoSha256, reason: "locked" };
        } else {
          try {
            for (const candidate of list) {
              if (stopping) break;
              outcome = await fingerprintOne(candidate);
              if (outcome.kind !== "skipped") break;
            }
            if (outcome.kind === "skipped" || outcome.kind === "idle") {
              const left = new Set(list.map((c) => c.channelId));
              for (let i = priority.length - 1; i >= 0; i--) if (!left.has(priority[i])) priority.splice(i, 1);
            }
          } finally {
            await releaseLock();
          }
        }
        // BL-281 stage 2: the comparisons a fresh fingerprint (or an earlier pass) made possible, then the pruning.
        if (stopping) return outcome;
        const compared = await compareStep(pass);
        if (pass.complete && compared.complete && !stopping) {
          const keep = new Set([...compared.baselines, ...[...pass.eligible.values()].flat().map((p) => p.videoSha256)]);
          await pruneStep(keep).catch((error) => log("review_changes.prune_failed", { message: error instanceof Error ? error.message : String(error) }));
        }
        return outcome.kind === "idle" && compared.stored > 0 ? { kind: "compared", pairs: compared.stored } : outcome;
      } finally {
        busy = false;
      }
    },
    /** Shutdown: aborts a running extraction (its row is queued again, no attempt spent) and starts no other in this process. */
    stop(): void {
      stopping = true;
      running?.abort();
    },
    isRunning: () => busy,
  };
}

/** The lock file's owner: `{ pid, startedAt, lockedAt }` (JSON), or an older build's bare pid. */
export function readLockFile(text: string): { pid: number | null; startedAt: number | null; lockedAt: number | null } {
  const num = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null);
  try {
    const value = JSON.parse(text) as unknown;
    if (typeof value === "number") return { pid: num(value), startedAt: null, lockedAt: null };
    if (value && typeof value === "object") {
      const v = value as { pid?: unknown; startedAt?: unknown; lockedAt?: unknown };
      return { pid: num(v.pid), startedAt: num(v.startedAt), lockedAt: num(v.lockedAt) };
    }
  } catch {
    // not JSON
  }
  return { pid: null, startedAt: null, lockedAt: null };
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
