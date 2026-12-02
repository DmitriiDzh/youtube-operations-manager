import assert from "node:assert/strict";
import test from "node:test";
import { createAutoCollectAllHandler, type AutoCollectAllDeps } from "@/app/api/analytics/auto-collect-all/route";
import { createOperationRegistry } from "@/lib/operation-progress";
import {
  SERVER_DAILY_RETRY_MS,
  SERVER_EVENING_RETRY_MS,
  createPassTracker,
  createServerAnalyticsTick,
  createServerResearchTick,
  resolveResearchCredentialRef,
  type ServerAnalyticsTickDeps,
} from "./server-daily-collection";

// BL-284 (owner TG 2897, docs/roadmap/plans/SERVER_DAILY_ANALYTICS_PLAN.md AC-SDA-01..09): the daily collection runs from a server
// tick with no page. Expected values written by hand from the plan's criteria.

type Fixture = {
  calls: string[];
  deps: ServerAnalyticsTickDeps;
  claim: { held: boolean };
  state: { boundary: number; due: boolean; readsOn: boolean; evening: { open: boolean; localDate: string | null }; importPending: boolean; now: number };
  memo: { doneFor: string | null };
};

function fixture(opts: { eveningOutcome?: "collected" | "quota_reserve"; failCollectFor?: string; blockCollect?: Promise<void> } = {}): Fixture & { issues: string[]; stopHooks: Array<() => boolean> } {
  const calls: string[] = [];
  const issues: string[] = [];
  const stopHooks: Array<() => boolean> = [];
  const claim = { held: false };
  const memo = { doneFor: null as string | null };
  const state = { boundary: Date.UTC(2026, 11, 2, 9, 5), due: true, readsOn: true, evening: { open: false, localDate: null as string | null }, importPending: false, now: Date.UTC(2026, 11, 2, 8, 0) };
  const target = (input: unknown) => {
    const i = input as { channelId: string; credentialRef: { userId: string } };
    return `${i.channelId}:${i.credentialRef.userId}`;
  };
  const core = {
    getCurrentDailyBoundary: async () => new Date(state.boundary),
    isAnyAutoCollectionDue: async () => {
      calls.push("dueCheck");
      return state.due;
    },
    getEveningWindow: async () => state.evening,
    runAutoCollectionForChannels: async (input: { sessionUserId: string | null; activeChannelId: string | null; which: string; shouldStop?: () => boolean }) => {
      calls.push(`collect:${input.which}:${input.sessionUserId}:${input.activeChannelId}`);
      stopHooks.push(input.shouldStop ?? (() => false));
      if (opts.blockCollect) await opts.blockCollect;
      // As the real run: every channel with its own user; one failing never stops the next.
      const ok = ["UC_A", "UC_B"].filter((c) => c !== opts.failCollectFor);
      state.due = false; // the gate now answers "current" for the collected channels
      return {
        channels: [
          ...ok.map((channelId) => ({ channelId, collection: "collected" as const })),
          ...(opts.failCollectFor ? [{ channelId: opts.failCollectFor, collection: "failed" as const, error: "token revoked" }] : []),
        ],
        catchUps: ok.includes("UC_A") ? [{ channelId: "UC_A", credentialRef: { userId: "uA" } }] : [],
        milestones: ok.map((channelId) => ({ channelId, credentialRef: { userId: channelId === "UC_A" ? "uA" : "uB" } })),
      };
    },
    runEveningCollectionForChannels: async (input: { sessionUserId: string | null; activeChannelId: string | null }) => {
      calls.push(`evening:${input.sessionUserId}:${input.activeChannelId}`);
      return {
        channels: [
          opts.eveningOutcome === "quota_reserve"
            ? { channelId: "UC_A", outcome: "skipped" as const, reason: "quota_reserve" as const }
            : { channelId: "UC_A", outcome: "collected" as const },
        ],
      };
    },
    runHistoryCatchUp: async (input: unknown) => {
      calls.push(`catchUp:${target(input)}`);
      return { ranCatchUp: false };
    },
    collectDueMilestones: async (input: unknown) => void calls.push(`milestones:${target(input)}`),
    collectDueBreakdowns: async (input: unknown) => void calls.push(`breakdowns:${target(input)}`),
    collectDueSearchTerms: async (input: unknown) => void calls.push(`searchTerms:${target(input)}`),
    collectDueSuggestedSources: async (input: unknown) => void calls.push(`suggested:${target(input)}`),
  } as unknown as ServerAnalyticsTickDeps["core"];
  const deps: ServerAnalyticsTickDeps = {
    analyticsReadsEnabled: async () => state.readsOn,
    core,
    collectDueComments: async (input) => void calls.push(`comments:${target(input)}`),
    beginRun: () => {
      if (claim.held) return false;
      claim.held = true;
      calls.push("claim");
      return true;
    },
    endRun: () => {
      claim.held = false;
      calls.push("release");
    },
    importPeers: async () => {
      calls.push("importPeers");
      return { imported: 0, pending: state.importPending };
    },
    publishLocal: async () => void calls.push("publish"),
    eveningMemo: memo,
    isFinalEveningOutcome: (o) => o.outcome !== "skipped" || (o.reason !== "not_yet" && o.reason !== "quota_reserve"),
    onIssue: (message) => issues.push(message),
    clock: { now: () => new Date(state.now) },
  };
  return { calls, deps, claim, state, memo, issues, stopHooks };
}

test("AC-SDA-01: no page, the boundary passed -- one tick collects every channel with no session, publishes, then the follow-ons, publishes again", async () => {
  const f = fixture();
  const result = await createServerAnalyticsTick(f.deps).tick();
  assert.deepEqual(f.calls, [
    "dueCheck",
    "claim",
    "importPeers",
    "collect:background:null:null",
    "publish",
    "catchUp:UC_A:uA",
    "milestones:UC_A:uA",
    "milestones:UC_B:uB",
    "breakdowns:UC_A:uA",
    "breakdowns:UC_B:uB",
    "searchTerms:UC_A:uA",
    "searchTerms:UC_B:uB",
    "suggested:UC_A:uA",
    "suggested:UC_B:uB",
    "comments:UC_A:uA",
    "comments:UC_B:uB",
    "release",
    "publish",
  ]);
  assert.deepEqual(result, {
    skipped: null,
    daily: [
      { channelId: "UC_A", collection: "collected" },
      { channelId: "UC_B", collection: "collected" },
    ],
    evening: null,
  });
});

test("AC-SDA-02: a second tick right after finds every channel current and collects nothing", async () => {
  const f = fixture();
  const tick = createServerAnalyticsTick(f.deps);
  await tick.tick();
  f.state.now += SERVER_DAILY_RETRY_MS; // past the retry pacing, so only the gate decides
  f.calls.length = 0;
  assert.deepEqual(await tick.tick(), { skipped: "nothing_due" });
  assert.deepEqual(f.calls, ["dueCheck"]);
});

test("AC-SDA-02: while a page run holds the claim the tick collects nothing; while the tick holds it the page answers inProgress", async () => {
  // The page holds the claim.
  const f = fixture();
  f.claim.held = true;
  assert.deepEqual(await createServerAnalyticsTick(f.deps).tick(), { skipped: "run_in_progress" });
  assert.equal(f.calls.includes("importPeers"), false);
  assert.equal(f.calls.some((c) => c.startsWith("collect:")), false);

  // The tick holds the claim: the page route, given the same claim, does nothing.
  let unblock: () => void = () => undefined;
  const g = fixture({ blockCollect: new Promise<void>((resolve) => (unblock = resolve)) });
  const running = createServerAnalyticsTick(g.deps).tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(g.claim.held, true);
  const pageCalls: string[] = [];
  const page = createAutoCollectAllHandler({
    getSession: async () => ({ user: { id: "uS" } }),
    core: {
      runAutoCollectionForChannels: async () => {
        pageCalls.push("page-collect");
        return { channels: [], catchUps: [], milestones: [] };
      },
    } as unknown as AutoCollectAllDeps["core"],
    getActiveChannelId: async () => "UC_A",
    runAfter: () => undefined,
    beginRun: g.deps.beginRun,
    endRun: g.deps.endRun,
  });
  const response = await page();
  assert.deepEqual(await response.json(), { channels: [], catchUpScheduled: false, inProgress: true });
  assert.deepEqual(pageCalls, []);
  unblock();
  await running;
  assert.equal(g.claim.held, false);
});

test("AC-SDA-03: before the boundary and with no evening due -- no claim, no import, no collection, no publish", async () => {
  const f = fixture();
  f.state.due = false;
  f.state.evening = { open: false, localDate: "2026-12-02" };
  assert.deepEqual(await createServerAnalyticsTick(f.deps).tick(), { skipped: "nothing_due" });
  assert.deepEqual(f.calls, ["dueCheck"]);
});

test("Review item 7: a new boundary period starts the daily retry pacing afresh", async () => {
  const f = fixture();
  const tick = createServerAnalyticsTick(f.deps);
  await tick.tick();
  f.state.due = true;
  f.state.now += 60 * 60_000; // 1 h later, inside the 6 h pause
  f.calls.length = 0;
  assert.deepEqual(await tick.tick(), { skipped: "nothing_due" });
  f.state.boundary += 24 * 60 * 60_000; // the next day's boundary has passed
  await tick.tick();
  assert.equal(f.calls.filter((c) => c.startsWith("collect:")).length, 1);
});

test("Review item 2: a pass past its deadline gives the claim back and is logged once", async () => {
  const f = fixture({ blockCollect: new Promise<void>(() => undefined) }); // a request that never answers
  f.deps.passDeadlineMs = 5;
  const tick = createServerAnalyticsTick(f.deps);
  assert.deepEqual(await tick.tick(), { skipped: "deadline_exceeded" });
  assert.equal(f.claim.held, false, "the next tick or a page can collect again");
  f.state.now += SERVER_DAILY_RETRY_MS;
  f.state.due = true;
  assert.deepEqual(await tick.tick(), { skipped: "deadline_exceeded" });
  assert.equal(f.issues.length, 1);
});

test("Review item 5: the pass runs inside the tracked operation; one that cannot be registered leaves no claim held", async () => {
  const f = fixture();
  const tracked: string[] = [];
  f.deps.trackPass = async (work) => {
    tracked.push("start");
    try {
      return await work();
    } finally {
      tracked.push("end");
    }
  };
  await createServerAnalyticsTick(f.deps).tick();
  assert.deepEqual(tracked, ["start", "end"]);
  assert.equal(f.calls.indexOf("release") > f.calls.indexOf("collect:background:null:null"), true);

  const g = fixture();
  g.deps.trackPass = async () => {
    throw new Error("already running");
  };
  await assert.rejects(createServerAnalyticsTick(g.deps).tick(), /already running/);
  assert.equal(g.claim.held, false);
});

test("AC-SDA-04: Analytics reads off -- nothing at all, not even the due check", async () => {
  const f = fixture();
  f.state.readsOn = false;
  assert.deepEqual(await createServerAnalyticsTick(f.deps).tick(), { skipped: "analytics_reads_disabled" });
  assert.deepEqual(f.calls, []);
});

test("AC-SDA-05: one channel failing -- the others are still collected and get their follow-ons; the failing one gets none", async () => {
  const f = fixture({ failCollectFor: "UC_A" });
  const result = await createServerAnalyticsTick(f.deps).tick();
  assert.deepEqual(result.skipped === null && result.daily, [
    { channelId: "UC_B", collection: "collected" },
    { channelId: "UC_A", collection: "failed", error: "token revoked" },
  ]);
  assert.equal(f.calls.some((c) => c.includes("UC_A:")), false);
  assert.equal(f.calls.includes("comments:UC_B:uB"), true);
});

test("AC-SDA-06: the evening boundary passed -- the evening re-collect runs with no session; settled, the evening is remembered", async () => {
  const f = fixture({ eveningOutcome: "collected" });
  f.state.due = false;
  f.state.evening = { open: true, localDate: "2026-12-02" };
  const tick = createServerAnalyticsTick(f.deps);
  const result = await tick.tick();
  assert.deepEqual(f.calls, ["dueCheck", "claim", "importPeers", "evening:null:null", "release", "publish"]);
  assert.deepEqual(result, { skipped: null, daily: null, evening: [{ channelId: "UC_A", outcome: "collected" }] });
  assert.equal(f.memo.doneFor, "2026-12-02");
  f.state.now += SERVER_EVENING_RETRY_MS;
  f.calls.length = 0;
  assert.deepEqual(await tick.tick(), { skipped: "nothing_due" });
  assert.deepEqual(f.calls, ["dueCheck"]);
});

test("AC-SDA-06/09: an evening held by the quota reserve is not remembered and is asked again only after the retry pause", async () => {
  const f = fixture({ eveningOutcome: "quota_reserve" });
  f.state.due = false;
  f.state.evening = { open: true, localDate: "2026-12-02" };
  const tick = createServerAnalyticsTick(f.deps);
  await tick.tick();
  assert.equal(f.memo.doneFor, null);
  f.state.now += 15 * 60_000;
  f.calls.length = 0;
  assert.deepEqual(await tick.tick(), { skipped: "nothing_due" });
  f.state.now += SERVER_EVENING_RETRY_MS;
  f.calls.length = 0;
  await tick.tick();
  assert.equal(f.calls.includes("evening:null:null"), true);
});

test("AC-SDA-09: a daily state that stays due re-runs the pass at most once per retry pause (the 6-hour backoff), not every tick", async () => {
  const f = fixture();
  const tick = createServerAnalyticsTick(f.deps);
  await tick.tick();
  f.state.due = true; // e.g. the quota reserve held a channel back: the gate still says due
  f.state.now += 15 * 60_000;
  f.calls.length = 0;
  assert.deepEqual(await tick.tick(), { skipped: "nothing_due" });
  assert.equal(f.calls.length, 0); // inside the pause not even the due check runs
  const start = f.state.now - 15 * 60_000;
  f.state.now = start + 5 * 60 * 60_000 + 59 * 60_000; // 5 h 59 min after the pass
  assert.deepEqual(await tick.tick(), { skipped: "nothing_due" });
  assert.equal(f.calls.filter((c) => c.startsWith("collect:")).length, 0);
  f.state.now = start + 6 * 60 * 60_000; // exactly 6 h 00 min
  await tick.tick();
  assert.equal(f.calls.filter((c) => c.startsWith("collect:")).length, 1);
});

test("AC-SDA-01: the other computer's rows still importing -- nothing collected, nothing published, tried on the next tick", async () => {
  const f = fixture();
  f.state.importPending = true;
  const tick = createServerAnalyticsTick(f.deps);
  assert.deepEqual(await tick.tick(), { skipped: "import_pending" });
  assert.deepEqual(f.calls, ["dueCheck", "claim", "importPeers", "release"]);
  f.state.importPending = false;
  f.state.now += 15 * 60_000;
  await tick.tick();
  assert.equal(f.calls.includes("collect:background:null:null"), true);
});

function researchFixture(opts: { readsOn?: boolean; due?: boolean | Error; noAuth?: boolean; syncAllowed?: boolean; attempted?: number; collectError?: Error } = {}) {
  const calls: string[] = [];
  const issues: string[] = [];
  const clock = { now: Date.UTC(2026, 11, 2, 10, 0) };
  const tick = createServerResearchTick({
    clock: { now: () => new Date(clock.now) },
    dataApiReadsEnabled: async () => opts.readsOn ?? true,
    hasChannelsDue: async () => {
      calls.push("dueCheck");
      if (opts.due instanceof Error) throw opts.due;
      return opts.due ?? true;
    },
    resolveCredentialRef: async () => {
      if (opts.noAuth) throw new Error("No active auth context. Run `auth login` first.");
      return { userId: "uLocal" };
    },
    syncFirst: async () => {
      calls.push("deviceSync");
      return opts.syncAllowed === false ? { allowed: false, reason: "device sync is still running" } : { allowed: true };
    },
    collect: async (input) => {
      calls.push(`collect:${input.credentialRef.userId}`);
      if (opts.collectError) throw opts.collectError;
      const attempted = opts.attempted ?? 3;
      return { attempted, succeeded: attempted, failed: 0, quotaLimited: 0, unitsSpent: attempted ? 7 : 0 };
    },
    onIssue: (message) => issues.push(message),
  });
  return { calls, issues, tick, clock };
}

test("AC-SDA-07: the category backfill path runs without a page -- due check, device sync first, then the collection as the local user", async () => {
  const f = researchFixture();
  assert.deepEqual(await f.tick.tick(), { skipped: null, attempted: 3, succeeded: 3, failed: 0, quotaLimited: 0, unitsSpent: 7 });
  assert.deepEqual(f.calls, ["dueCheck", "deviceSync", "collect:uLocal"]);
});

test("AC-SDA-07: nothing due -- no device sync, no collection; a failing due check counts as due", async () => {
  const f = researchFixture({ due: false });
  assert.deepEqual(await f.tick.tick(), { skipped: "nothing_due" });
  assert.deepEqual(f.calls, ["dueCheck"]);
  const g = researchFixture({ due: new Error("db") });
  await g.tick.tick();
  assert.deepEqual(g.calls, ["dueCheck", "deviceSync", "collect:uLocal"]);
});

test("AC-SDA-07: device sync refusing skips the collection", async () => {
  const f = researchFixture({ syncAllowed: false });
  assert.deepEqual(await f.tick.tick(), { skipped: "device_sync", reason: "device sync is still running" });
  assert.deepEqual(f.calls, ["dueCheck", "deviceSync"]);
});

test("AC-SDA-07: no Google user at all -- skipped before device sync, logged once, then rests", async () => {
  const f = researchFixture({ noAuth: true });
  assert.deepEqual(await f.tick.tick(), { skipped: "no_google_user" });
  assert.deepEqual(await f.tick.tick(), { skipped: "resting" });
  f.clock.now += SERVER_DAILY_RETRY_MS;
  await f.tick.tick();
  assert.deepEqual(f.calls, ["dueCheck", "dueCheck"]);
  assert.equal(f.issues.length, 1);
});

test("Review item 3: after a refusal by device sync, a pass that claimed nothing, or a failure, the next pass waits 6 h", async () => {
  for (const opts of [{ syncAllowed: false }, { attempted: 0 }, { collectError: new Error("youtube 503") }]) {
    const f = researchFixture(opts);
    await f.tick.tick();
    f.clock.now += SERVER_DAILY_RETRY_MS - 60_000;
    assert.deepEqual(await f.tick.tick(), { skipped: "resting" });
    f.clock.now += 60_000;
    f.calls.length = 0;
    await f.tick.tick();
    assert.equal(f.calls[0], "dueCheck", JSON.stringify(opts));
  }
  // A productive pass does not rest.
  const g = researchFixture();
  await g.tick.tick();
  g.calls.length = 0;
  await g.tick.tick();
  assert.deepEqual(g.calls, ["dueCheck", "deviceSync", "collect:uLocal"]);
});

test("Review item 3: the same research failure is logged once", async () => {
  const f = researchFixture({ collectError: new Error("youtube 503") });
  assert.deepEqual(await f.tick.tick(), { skipped: "failed", error: "youtube 503" });
  f.clock.now += SERVER_DAILY_RETRY_MS;
  await f.tick.tick();
  assert.equal(f.issues.length, 1);
});

test("AC-SDA-04: Data API reads off -- the research part does nothing", async () => {
  const f = researchFixture({ readsOn: false });
  assert.deepEqual(await f.tick.tick(), { skipped: "data_api_reads_disabled" });
  assert.deepEqual(f.calls, []);
});

test("AC-SDA-07: the research pass uses the first usable of: the local auth context's user, then each connected user", async () => {
  const connections = async () => [
    { channelId: "UC_N", connectedUserId: null },
    { channelId: "UC_A", connectedUserId: "uA" },
    { channelId: "UC_B", connectedUserId: "uB" },
  ];
  const noContext = async (): Promise<string> => {
    throw new Error("No active auth context. Run `auth login` first.");
  };
  const ok = async () => undefined;
  const revoked = (bad: string[]) => async (userId: string) => {
    if (bad.includes(userId)) throw new Error(`token of ${userId} revoked`);
  };
  assert.deepEqual(await resolveResearchCredentialRef({ localAuthContextUserId: async () => "uLocal", listChannelConnections: connections, canUse: ok }), { userId: "uLocal" });
  assert.deepEqual(await resolveResearchCredentialRef({ localAuthContextUserId: noContext, listChannelConnections: connections, canUse: ok }), { userId: "uA" });
  // The first connected user's token cannot be resolved: the next one.
  assert.deepEqual(await resolveResearchCredentialRef({ localAuthContextUserId: noContext, listChannelConnections: connections, canUse: revoked(["uA"]) }), { userId: "uB" });
  assert.deepEqual(await resolveResearchCredentialRef({ localAuthContextUserId: async () => "uLocal", listChannelConnections: connections, canUse: revoked(["uLocal"]) }), { userId: "uA" });
  await assert.rejects(
    resolveResearchCredentialRef({ localAuthContextUserId: noContext, listChannelConnections: connections, canUse: revoked(["uA", "uB"]) }),
    /token of uB revoked/
  );
  await assert.rejects(
    resolveResearchCredentialRef({ localAuthContextUserId: noContext, listChannelConnections: async () => [{ channelId: "UC_N", connectedUserId: null }], canUse: ok }),
    /No active auth context/
  );
});

test("Re-review item 1: with the REAL tracked operation, a pass abandoned at its deadline ends its operation; the next tick registers again", async () => {
  let clock = Date.UTC(2026, 11, 2, 10, 0);
  const registry = createOperationRegistry({ now: () => clock });
  const f = fixture({ blockCollect: new Promise<void>(() => undefined) }); // the first pass never settles
  f.deps.passDeadlineMs = 5;
  f.deps.trackPass = createPassTracker({ registry: () => registry, kind: "analytics-collect", channelId: "all-channels", title: "Daily analytics collection" });
  const tick = createServerAnalyticsTick(f.deps);
  assert.deepEqual(await tick.tick(), { skipped: "deadline_exceeded" });
  assert.equal(registry.hasActive(), false, "the operation ended at the deadline, not left alive by its heartbeat");
  assert.equal(registry.list({}).at(0)?.status, "failed");
  clock += 4 * 60_000; // past the registry's 3-minute sweep: still nothing active (no heartbeat revived it)
  assert.equal(registry.hasActive(), false);

  // The next pass registers and runs (no OperationAlreadyRunningError).
  const g = fixture();
  g.deps.trackPass = f.deps.trackPass;
  g.claim.held = f.claim.held;
  const result = await createServerAnalyticsTick(g.deps).tick();
  assert.equal(result.skipped, null);
  assert.equal(registry.hasActive(), false);
  assert.equal(registry.list({}).filter((op) => op.status === "success").length, 1);
});

test("Re-review item 2: an abandoned pass that resumes stops at the next channel boundary -- no follow-ons, no evening", async () => {
  let resume: () => void = () => undefined;
  const f = fixture({ blockCollect: new Promise<void>((resolve) => (resume = resolve)) });
  f.deps.passDeadlineMs = 5;
  f.state.evening = { open: true, localDate: "2026-12-02" };
  const tick = createServerAnalyticsTick(f.deps);
  assert.deepEqual(await tick.tick(), { skipped: "deadline_exceeded" });
  assert.equal(f.stopHooks[0](), true, "the collection loop is told to stop before its next channel");
  resume();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(f.calls.some((c) => /^(catchUp|milestones|breakdowns|searchTerms|suggested|comments|evening):/.test(c)), false);
});
