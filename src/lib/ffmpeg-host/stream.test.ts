import assert from "node:assert/strict";
import test from "node:test";
import { FfmpegStreamError, lowPriorityCommand, runToolStream, runningStreamCount, scrubStderr } from "./index";

// BL-281 stage 1 (REVIEW_CHANGES_PLAN.md §5.1): the streaming runner -- stdout as a stream with backpressure, low priority on the Mac
// (taskpolicy -b) and elsewhere (setPriority), abort, idle and total timeouts, stderr scrubbed of the caller's strings, the child
// killed on every failure. Driven with `node -e` as the child (present wherever the tests run), so no ffmpeg is needed here.

const NODE = process.execPath;
const fast = { idleTimeoutMs: 10_000, totalTimeoutMs: 20_000, lowPriority: false } as const;

test("lowPriorityCommand: the Mac runs through taskpolicy -b; other systems keep the command and lower the priority after spawn", () => {
  assert.deepEqual(lowPriorityCommand("/opt/homebrew/bin/ffmpeg", ["-i", "a"], "darwin", true), { file: "/usr/sbin/taskpolicy", args: ["-b", "/opt/homebrew/bin/ffmpeg", "-i", "a"], setPriority: false });
  assert.deepEqual(lowPriorityCommand("/usr/bin/ffmpeg", ["-i", "a"], "linux", true), { file: "/usr/bin/ffmpeg", args: ["-i", "a"], setPriority: true });
  assert.deepEqual(lowPriorityCommand("C:\\ff\\ffmpeg.exe", ["-i", "a"], "win32", true), { file: "C:\\ff\\ffmpeg.exe", args: ["-i", "a"], setPriority: true });
  assert.deepEqual(lowPriorityCommand("/usr/bin/ffmpeg", ["-i", "a"], "darwin", false), { file: "/usr/bin/ffmpeg", args: ["-i", "a"], setPriority: false });
});

test("scrubStderr: named strings replaced, control characters gone, only the last 12 lines kept", () => {
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i} /Volumes/T9/04 Videos/V31 secret.mp4\u0007`).join("\n");
  const out = scrubStderr(lines, ["/Volumes/T9/04 Videos/V31 secret.mp4"]);
  assert.equal(out.split("\n").length, 12);
  assert.ok(!out.includes("secret"));
  assert.ok(!out.includes("\u0007"));
  assert.equal(out.split("\n")[0], "line 8 <redacted>");
});

test("stdout arrives in order and complete; a slow consumer (returned promise) pauses the pipe without losing bytes", async () => {
  const chunks: Buffer[] = [];
  // 4 MB in 64 KB writes.
  const script = "for(let i=0;i<64;i++){process.stdout.write(Buffer.alloc(65536,i))}";
  await runToolStream(NODE, ["-e", script], {
    ...fast,
    onStdout: async (chunk) => {
      chunks.push(Buffer.from(chunk));
      await new Promise((r) => setTimeout(r, 1));
    },
  });
  const all = Buffer.concat(chunks);
  assert.equal(all.length, 64 * 65536);
  for (let i = 0; i < 64; i++) assert.equal(all[i * 65536 + 100], i);
  assert.equal(runningStreamCount(), 0);
});

test("a non-zero exit rejects with exit_nonzero and the scrubbed stderr tail", async () => {
  await assert.rejects(
    runToolStream(NODE, ["-e", "console.error('cannot open /secret/path.mp4');process.exit(3)"], { ...fast, onStdout: () => undefined, scrub: ["/secret/path.mp4"] }),
    (error: unknown) => error instanceof FfmpegStreamError && error.code === "exit_nonzero" && error.exitCode === 3 && error.stderrTail === "cannot open <redacted>"
  );
});

test("idle timeout: a child that prints nothing is killed", async () => {
  const started = Date.now();
  await assert.rejects(
    runToolStream(NODE, ["-e", "setTimeout(()=>{},60000)"], { ...fast, idleTimeoutMs: 300, onStdout: () => undefined }),
    (error: unknown) => error instanceof FfmpegStreamError && error.code === "idle_timeout"
  );
  assert.ok(Date.now() - started < 10_000);
  assert.equal(runningStreamCount(), 0);
});

test("total timeout: a child that keeps printing is still killed at the bound", async () => {
  await assert.rejects(
    runToolStream(NODE, ["-e", "setInterval(()=>process.stdout.write('x'),20)"], { ...fast, idleTimeoutMs: 5_000, totalTimeoutMs: 400, onStdout: () => undefined }),
    (error: unknown) => error instanceof FfmpegStreamError && error.code === "total_timeout"
  );
});

test("abort: the signal kills the child; an already aborted signal never starts it", async () => {
  const controller = new AbortController();
  const run = runToolStream(NODE, ["-e", "setInterval(()=>process.stdout.write('x'),20)"], { ...fast, signal: controller.signal, onStdout: () => controller.abort() });
  await assert.rejects(run, (error: unknown) => error instanceof FfmpegStreamError && error.code === "aborted");
  let spawned = false;
  await assert.rejects(
    runToolStream(NODE, ["-e", "1"], { ...fast, signal: AbortSignal.abort(), onStdout: () => undefined, spawnImpl: () => ((spawned = true), null as never) }),
    (error: unknown) => error instanceof FfmpegStreamError && error.code === "aborted"
  );
  assert.equal(spawned, false);
});

test("a consumer that throws fails the run and kills the child", async () => {
  await assert.rejects(
    runToolStream(NODE, ["-e", "setInterval(()=>process.stdout.write('x'),20)"], {
      ...fast,
      onStdout: () => {
        throw new Error("disk full");
      },
    }),
    (error: unknown) => error instanceof FfmpegStreamError && /disk full/.test(error.message)
  );
  assert.equal(runningStreamCount(), 0);
});

test("a program that does not exist rejects with spawn_failed", async () => {
  await assert.rejects(
    runToolStream("/nonexistent/ffmpeg-xyz", [], { ...fast, onStdout: () => undefined }),
    (error: unknown) => error instanceof FfmpegStreamError && error.code === "spawn_failed"
  );
});

test("low priority on this computer still runs the program (taskpolicy on the Mac)", async () => {
  const chunks: string[] = [];
  await runToolStream(NODE, ["-e", "process.stdout.write('ok')"], { ...fast, lowPriority: true, onStdout: (c) => void chunks.push(c.toString()) });
  assert.equal(chunks.join(""), "ok");
});

test("abort with low priority on (taskpolicy on the Mac): the program itself is killed, not only the wrapper", async () => {
  let pid = 0;
  const controller = new AbortController();
  const run = runToolStream(NODE, ["-e", "process.stdout.write(String(process.pid)+'\\n');setInterval(()=>{},1000)"], {
    ...fast,
    lowPriority: true,
    signal: controller.signal,
    onStdout: (chunk) => {
      pid = Number(chunk.toString().trim());
      controller.abort();
    },
  });
  await assert.rejects(run, (error: unknown) => error instanceof FfmpegStreamError && error.code === "aborted");
  assert.ok(pid > 0);
  await new Promise((r) => setTimeout(r, 200));
  assert.throws(() => process.kill(pid, 0), "the child is gone");
});
