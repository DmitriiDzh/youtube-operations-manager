import assert from "node:assert/strict";
import test from "node:test";
import { createServerReachTick, type ServerReachTickDeps } from "./server-reach-sync";

// BL-288 (owner TG 5391/5394): the server's daily Reporting sync runs without any browser window and respects the existing gates:
// the "Reporting reads" toggle, nothing due -> no work, the other computer's rows first (a pending import waits for the next tick),
// then the sync as a registered operation and this computer's rows out. Expected behaviour written from that requirement.

function harness(over: Partial<ServerReachTickDeps> = {}) {
  const calls: string[] = [];
  const deps: ServerReachTickDeps = {
    reportingReadsEnabled: async () => {
      calls.push("toggle");
      return true;
    },
    isAnyDue: async () => {
      calls.push("due");
      return true;
    },
    importPeers: async () => {
      calls.push("import");
      return { imported: 0, pending: false };
    },
    sync: async () => {
      calls.push("sync");
      return { channels: [{ channelId: "UC_A", outcome: "synced", types: ["channel_reach_basic_a1"], filesImported: 1 }] };
    },
    publishLocal: async () => {
      calls.push("publish");
    },
    trackPass: async (work) => {
      calls.push("track");
      return work();
    },
    ...over,
  };
  return { tick: createServerReachTick(deps), calls };
}

test("reads toggle off: nothing at all -- no due check, no import, no sync", async () => {
  const { tick, calls } = harness({ reportingReadsEnabled: async () => false });
  assert.deepEqual(await tick.tick(), { skipped: "reporting_reads_disabled" });
  assert.deepEqual(calls, []);
});

test("nothing due: no import of the other computer's rows and no sync", async () => {
  const { tick, calls } = harness({ isAnyDue: async () => false });
  assert.deepEqual(await tick.tick(), { skipped: "nothing_due" });
  assert.deepEqual(calls, ["toggle"]);
});

test("the other computer's rows still arriving: the sync waits for a later tick", async () => {
  const { tick, calls } = harness({ importPeers: async () => ({ imported: 0, pending: true }) });
  assert.deepEqual(await tick.tick(), { skipped: "import_pending" });
  assert.deepEqual(calls, ["toggle", "due"]);
});

test("due: import first, then the sync as a registered operation, then this computer's rows out", async () => {
  const { tick, calls } = harness();
  const result = await tick.tick();
  assert.equal(result.skipped, null);
  assert.deepEqual(calls, ["toggle", "due", "import", "track", "sync", "publish"]);
});

test("a failing due check counts as due; nothing synced -> nothing published", async () => {
  const { tick, calls } = harness({
    isAnyDue: async () => {
      throw new Error("db busy");
    },
    sync: async () => ({ channels: [{ channelId: "UC_A", outcome: "skipped", reason: "not_due" }] }),
  });
  assert.equal((await tick.tick()).skipped, null);
  assert.deepEqual(calls, ["toggle", "import", "track"]);
});

test("a hung sync is given up at the deadline: the tick returns, and the registered operation is told to end", async () => {
  let abandoned: AbortSignal | null = null;
  const { tick } = harness({
    sync: () => new Promise(() => undefined),
    trackPass: (work, signal) => {
      abandoned = signal;
      return work();
    },
    passDeadlineMs: 20,
  });
  assert.deepEqual(await tick.tick(), { skipped: "deadline_exceeded" });
  assert.equal((abandoned as AbortSignal | null)?.aborted, true);
});
