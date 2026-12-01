import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import os from "node:os";

// ---------------------------------------------------------------------------
// BL-281 stage 1 (docs/roadmap/plans/REVIEW_CHANGES_PLAN.md §5.1, ADR 0078 §7, ADR 0036): the one place a feature runs a LONG ffmpeg
// job whose output is read as a stream (the media fingerprints decode a whole video into small raw frames). `runTool` stays the
// short-probe path (it buffers stdout); the live-streams encoder keeps its own helper. Here:
//
// - stdout is handed to the caller chunk by chunk; a caller that returns a promise pauses the pipe until it resolves (backpressure:
//   a slow gzip writer never makes this process buffer an hour of frames);
// - low priority by default: `taskpolicy -b` on the Mac (background CPU and disk), else `os.setPriority` on the child (best effort);
// - abort (an `AbortSignal`), an idle timeout (no stdout for that long) and a total timeout each kill the child;
// - stderr is kept only as its last lines, control characters removed and every caller-named string (the input path) replaced, so an
//   error message never carries the owner's file names into logs or tool answers;
// - every running child is killed when this process exits (a restart never leaves an orphaned ffmpeg decoding).
// ---------------------------------------------------------------------------

export type FfmpegStreamErrorCode = "spawn_failed" | "aborted" | "idle_timeout" | "total_timeout" | "exit_nonzero";

export class FfmpegStreamError extends Error {
  readonly code: FfmpegStreamErrorCode;
  /** The scrubbed tail of stderr (at most `STDERR_TAIL_LINES` lines). */
  readonly stderrTail: string;
  readonly exitCode: number | null;
  constructor(code: FfmpegStreamErrorCode, message: string, stderrTail: string, exitCode: number | null = null) {
    super(message);
    this.name = "FfmpegStreamError";
    this.code = code;
    this.stderrTail = stderrTail;
    this.exitCode = exitCode;
  }
}

export const STDERR_TAIL_LINES = 12;

export type RunStreamOptions = {
  /** Called with each stdout chunk in order; a returned promise pauses stdout until it settles (a rejection fails the run). */
  onStdout: (chunk: Buffer) => void | Promise<void>;
  signal?: AbortSignal;
  /** Kill the child when it prints nothing on stdout for this long (a hung decoder). */
  idleTimeoutMs: number;
  /** Kill the child when the whole run takes longer than this. */
  totalTimeoutMs: number;
  /** Background priority (default true). */
  lowPriority?: boolean;
  /** Strings replaced by `<redacted>` in the stderr tail (e.g. the input file's path). */
  scrub?: readonly string[];
  /** Ports for tests. */
  platform?: NodeJS.Platform;
  spawnImpl?: (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
};

/** The command actually started: on the Mac a low-priority run goes through `taskpolicy -b` (background QoS: CPU and disk). */
export function lowPriorityCommand(file: string, args: readonly string[], platform: NodeJS.Platform, lowPriority: boolean): { file: string; args: string[]; setPriority: boolean } {
  if (lowPriority && platform === "darwin") return { file: "/usr/sbin/taskpolicy", args: ["-b", file, ...args], setPriority: false };
  return { file, args: [...args], setPriority: lowPriority };
}

/** Removes control characters, replaces the scrub strings and keeps the last lines. */
export function scrubStderr(text: string, scrub: readonly string[] = []): string {
  let out = text;
  for (const secret of scrub) if (secret) out = out.split(secret).join("<redacted>");
  out = out.replace(/[^\S\n]+/g, " ").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-STDERR_TAIL_LINES)
    .join("\n");
}

const RUNNING_KEY = Symbol.for("ytom.ffmpegHost.runningStreams");
type GlobalWithRunning = typeof globalThis & { [RUNNING_KEY]?: Set<ChildProcess> };

function runningChildren(): Set<ChildProcess> {
  const holder = globalThis as GlobalWithRunning;
  if (!holder[RUNNING_KEY]) {
    const set = new Set<ChildProcess>();
    holder[RUNNING_KEY] = set;
    process.once("exit", () => {
      for (const child of set) {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
      }
    });
  }
  return holder[RUNNING_KEY];
}

/** How many long ffmpeg runs this process has open right now (the job runs one at a time; exposed for status and tests). */
export function runningStreamCount(): number {
  return runningChildren().size;
}

/** Runs `file args` (never a shell), streaming stdout to `onStdout`; resolves when it exits 0, otherwise rejects with `FfmpegStreamError`. */
export function runToolStream(file: string, args: readonly string[], options: RunStreamOptions): Promise<void> {
  const platform = options.platform ?? process.platform;
  const command = lowPriorityCommand(file, args, platform, options.lowPriority ?? true);
  const doSpawn = options.spawnImpl ?? ((f, a, o) => spawn(f, [...a], o));
  return new Promise<void>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new FfmpegStreamError("aborted", "aborted before start", ""));
      return;
    }
    let child: ChildProcess;
    try {
      child = doSpawn(command.file, command.args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      reject(new FfmpegStreamError("spawn_failed", error instanceof Error ? error.message : String(error), ""));
      return;
    }
    const running = runningChildren();
    running.add(child);
    if (command.setPriority && child.pid !== undefined) {
      try {
        os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW);
      } catch {
        // best effort
      }
    }
    let stderr = "";
    let settled = false;
    let killedFor: FfmpegStreamErrorCode | null = null;
    let pending: Promise<void> = Promise.resolve();
    let consumerError: unknown = null;
    const tail = () => scrubStderr(stderr, options.scrub);
    const kill = (reason: FfmpegStreamErrorCode) => {
      if (killedFor === null) killedFor = reason;
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    };
    let idleTimer = setTimeout(() => kill("idle_timeout"), options.idleTimeoutMs);
    const totalTimer = setTimeout(() => kill("total_timeout"), options.totalTimeoutMs);
    const onAbort = () => kill("aborted");
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (error: FfmpegStreamError | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(idleTimer);
      clearTimeout(totalTimer);
      options.signal?.removeEventListener("abort", onAbort);
      running.delete(child);
      if (error) reject(error);
      else resolve();
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => kill("idle_timeout"), options.idleTimeoutMs);
      if (consumerError) return;
      const result = (() => {
        try {
          return options.onStdout(chunk);
        } catch (error) {
          consumerError = error;
          kill("exit_nonzero");
          return undefined;
        }
      })();
      if (result && typeof (result as Promise<void>).then === "function") {
        child.stdout?.pause();
        pending = pending.then(() => result as Promise<void>).then(
          () => {
            child.stdout?.resume();
          },
          (error: unknown) => {
            consumerError = error;
            kill("exit_nonzero");
          }
        );
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-16_384);
    });
    child.on("error", (error) => finish(new FfmpegStreamError("spawn_failed", error.message, tail())));
    child.on("close", (code) => {
      void pending.then(() => {
        if (consumerError) {
          const message = consumerError instanceof Error ? consumerError.message : String(consumerError);
          finish(new FfmpegStreamError("exit_nonzero", `output consumer failed: ${message}`, tail(), code));
        } else if (killedFor) finish(new FfmpegStreamError(killedFor, killedFor.replace("_", " "), tail(), code));
        else if (code !== 0) finish(new FfmpegStreamError("exit_nonzero", `ffmpeg exited with code ${code}`, tail(), code));
        else finish(null);
      });
    });
  });
}
