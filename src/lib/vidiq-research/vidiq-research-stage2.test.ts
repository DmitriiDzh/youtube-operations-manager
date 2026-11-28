import assert from "node:assert/strict";
import test from "node:test";
import { isDomainError } from "@/lib/shared-domain";
import { balanceResult, paidResult } from "@/lib/vidiq-gateway/testing/fake-server";
import { createVidiqHarness, SENTINEL_KEY, type VidiqHarness } from "./testing/harness";

// BL-278 stage 2 acceptance (VIDIQ_INTEGRATION_PLAN.md §5 stage 2, §6 AC-VQ-2.1..2.9; ADR 0077 decisions 5, 6 and 8). Written from
// the plan before the implementation (AGENTS.md §L): the expected values are stated by hand from the plan, the dated fixture's
// costs and TTLs (§4: outliers 24 h, similar_channels 7 d, comment_insights 24 h) and vidIQ's job_poll contract (status
// inprogress | completed | failed | expired | refunded, `refunded`, `result`). Everything runs against the in-process fake server.

const UC = "UC" + "q".repeat(22);
const UC2 = "UC" + "r".repeat(22);
const NOW = new Date("2026-11-26T15:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const SOURCE = "vidIQ (third-party estimate)";

async function withHarness(run: (h: VidiqHarness) => Promise<void>) {
  const h = await createVidiqHarness({ now: NOW });
  try {
    await run(h);
  } finally {
    await h.close();
  }
}

async function failure(run: () => Promise<unknown>): Promise<{ code: string | null; details: Record<string, unknown> | null; error: unknown }> {
  try {
    await run();
    return { code: null, details: null, error: null };
  } catch (error) {
    if (!isDomainError(error)) return { code: `not a DomainError: ${String(error)}`, details: null, error };
    return { code: error.code, details: (error.details ?? null) as Record<string, unknown> | null, error };
  }
}

async function onWithKey(h: VidiqHarness) {
  await h.services.saveKey({ apiKey: SENTINEL_KEY });
}

/** Rows of one outcome (all callers), oldest first. */
async function rowsOf(h: VidiqHarness, tool: string) {
  return (await h.store.listLedger({ limit: 1000, now: h.clock.at })).filter((r) => r.tool === tool).reverse();
}

const advance = (h: VidiqHarness, ms: number) => {
  h.clock.at = new Date(h.clock.at.getTime() + ms);
};

test("AC-VQ-2.1: a repeat with the same tool and arguments (keys in another order, another userGoal) is a cache hit: 0 credits, a cache_hit row, nothing sent", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    h.fake.script.set("vidiq_outliers", () => ({ result: paidResult(5, { videos: [{ videoId: "abcdefghijk", title: "t" }] }) }));
    const first = await h.services.producerCall({ tool: "vidiq_outliers", args: { keyword: "budget travel", contentType: "long", userGoal: "one" } });
    assert.equal(first.cached, false);
    assert.equal(first.creditsSpent, 5);
    assert.equal(h.callsOf("vidiq_outliers"), 1);
    advance(h, 2 * HOUR);
    const second = await h.services.producerCall({ tool: "vidiq_outliers", args: { contentType: "long", userGoal: "a different goal", keyword: "budget travel" } });
    assert.equal(second.cached, true);
    assert.equal(second.creditsSpent, 0);
    assert.equal(second.fetchedAt, first.fetchedAt, "a hit carries the time the answer was fetched");
    assert.deepEqual(second.data, first.data);
    assert.equal(h.callsOf("vidiq_outliers"), 1, "nothing sent for the hit");
    const rows = await rowsOf(h, "vidiq_outliers");
    assert.deepEqual(rows.map((r) => [r.outcome, r.creditsUsed]), [["ok", 5], ["cache_hit", 0]]);
    assert.equal((await h.services.getStatus()).budget.spentInPeriod, 5, "the hit costs nothing");
  }));

test("AC-VQ-2.2: refresh: true sends and pays; after the 24 h TTL of vidiq_outliers the next call sends", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    h.fake.script.set("vidiq_outliers", () => ({ result: paidResult(5) }));
    const args = { keyword: "budget travel" };
    await h.services.producerCall({ tool: "vidiq_outliers", args });
    const refreshed = await h.services.producerCall({ tool: "vidiq_outliers", args, refresh: true });
    assert.equal(refreshed.cached, false);
    assert.equal(refreshed.creditsSpent, 5);
    assert.equal(h.callsOf("vidiq_outliers"), 2);
    advance(h, 23 * HOUR);
    assert.equal((await h.services.producerCall({ tool: "vidiq_outliers", args })).cached, true, "within 24 h of the refresh");
    advance(h, 1 * HOUR + MIN);
    const expired = await h.services.producerCall({ tool: "vidiq_outliers", args });
    assert.equal(expired.cached, false);
    assert.equal(h.callsOf("vidiq_outliers"), 3);
  }));

test("a 7-day tool (vidiq_similar_channels) is still cached after 6 days and sent again after 7", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    h.fake.script.set("vidiq_similar_channels", () => ({ result: paidResult(5, { similarChannels: [] }) }));
    await h.services.producerCall({ tool: "vidiq_similar_channels", args: { channelId: UC } });
    advance(h, 6 * DAY);
    assert.equal((await h.services.producerCall({ tool: "vidiq_similar_channels", args: { channelId: UC } })).cached, true);
    advance(h, DAY + MIN);
    assert.equal((await h.services.producerCall({ tool: "vidiq_similar_channels", args: { channelId: UC } })).cached, false);
    assert.equal(h.callsOf("vidiq_similar_channels"), 2);
  }));

test("AC-VQ-2.2a: with the budget used up and maxCredits 0 a fresh cached answer is still served; refresh is refused (max credits, then budget)", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    h.fake.script.set("vidiq_outliers", () => ({ result: paidResult(5) }));
    const args = { keyword: "budget travel" };
    await h.services.producerCall({ tool: "vidiq_outliers", args });
    await h.services.updateSettings({ monthlyBudgetCredits: 5 }); // 5 spent: nothing left
    assert.equal((await failure(() => h.services.producerCall({ tool: "vidiq_outliers", args: { keyword: "another topic" } }))).code, "vidiq_budget_exhausted");
    const sent = h.callsOf("vidiq_outliers");
    const before = (await rowsOf(h, "vidiq_outliers")).filter((r) => r.outcome === "cache_hit").length;
    const hit = await h.services.producerCall({ tool: "vidiq_outliers", args, maxCredits: 0 });
    assert.equal(hit.cached, true);
    assert.equal(hit.creditsSpent, 0);
    assert.equal((await rowsOf(h, "vidiq_outliers")).filter((r) => r.outcome === "cache_hit").length, before + 1);
    assert.equal((await failure(() => h.services.producerCall({ tool: "vidiq_outliers", args, refresh: true, maxCredits: 0 }))).code, "vidiq_max_credits_exceeded");
    assert.equal((await failure(() => h.services.producerCall({ tool: "vidiq_outliers", args, refresh: true }))).code, "vidiq_budget_exhausted");
    assert.equal(h.callsOf("vidiq_outliers"), sent, "nothing sent");
  }));

test("AC-VQ-2.5: maxCredits 0 on a 5-credit tool is refused before the budget check (with the budget used up too); 5 is enough", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    h.fake.script.set("vidiq_channel_stats", () => ({ result: paidResult(5) }));
    const refused = await failure(() => h.services.producerCall({ tool: "vidiq_channel_stats", args: { channelId: UC }, maxCredits: 0 }));
    assert.equal(refused.code, "vidiq_max_credits_exceeded");
    await h.services.updateSettings({ monthlyBudgetCredits: 0 });
    assert.equal((await failure(() => h.services.producerCall({ tool: "vidiq_channel_stats", args: { channelId: UC }, maxCredits: 4 }))).code, "vidiq_max_credits_exceeded", "max credits comes before the budget");
    await h.services.updateSettings({ monthlyBudgetCredits: 150 });
    const ok = await h.services.producerCall({ tool: "vidiq_channel_stats", args: { channelId: UC }, maxCredits: 5 });
    assert.equal(ok.creditsSpent, 5);
    assert.equal(h.callsOf("vidiq_channel_stats"), 1);
    assert.ok((await rowsOf(h, "vidiq_channel_stats")).some((r) => r.outcome === "refused" && r.errorCode === "vidiq_max_credits_exceeded" && r.creditsUsed === 0));
  }));

test("AC-VQ-2.5: every successful answer carries the source label, creditsSpent, budget, cached and fetchedAt; vidIQ's body is under data", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    h.fake.script.set("vidiq_balance", () => ({ result: balanceResult(145) }));
    h.fake.script.set("vidiq_similar_channels", () => ({ result: paidResult(5, { similarChannels: [{ channelId: UC2, channelTitle: "Other" }] }) }));
    const out = await h.services.producerCall({ tool: "vidiq_similar_channels", args: { channelId: UC } });
    assert.equal(out.source, SOURCE);
    assert.equal(out.tool, "vidiq_similar_channels");
    assert.equal(out.cached, false);
    assert.equal(out.fetchedAt, NOW.toISOString());
    assert.equal(out.creditsSpent, 5);
    assert.deepEqual(out.balance, { totalCredits: 145, renewableResetsAt: "2026-12-26T14:01:17.657045Z" });
    assert.deepEqual(out.budget, { monthly: 150, spentInPeriod: 5, remaining: 145, periodEndsAt: "2026-12-26T14:01:17.657Z" });
    assert.deepEqual((out.data as { similarChannels: unknown }).similarChannels, [{ channelId: UC2, channelTitle: "Other" }]);
    assert.equal(out.job, undefined);
    const hit = await h.services.producerCall({ tool: "vidiq_similar_channels", args: { channelId: UC } });
    for (const field of ["source", "creditsSpent", "budget", "cached", "fetchedAt", "data"] as const) assert.ok(field in hit, field);
    assert.equal(hit.source, SOURCE);
  }));

test("a free tool (vidiq_trend_categories, 0 credits) is cached too (7 d); an isError answer is never cached", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    h.fake.script.set("vidiq_trend_categories", () => ({ result: paidResult(0, { categories: ["a"] }) }));
    await h.services.producerCall({ tool: "vidiq_trend_categories", args: {} });
    assert.equal((await h.services.producerCall({ tool: "vidiq_trend_categories", args: {} })).cached, true);
    assert.equal(h.callsOf("vidiq_trend_categories"), 1);
    h.fake.script.set("vidiq_channel_stats", () => ({ result: paidResult(0, { error: "unknown channel" }, true) }));
    const failed = await h.services.producerCall({ tool: "vidiq_channel_stats", args: { channelId: UC } });
    assert.equal(failed.isError, true);
    assert.equal((await h.services.producerCall({ tool: "vidiq_channel_stats", args: { channelId: UC } })).cached, false);
    assert.equal(h.callsOf("vidiq_channel_stats"), 2);
  }));

test("single-flight: two identical calls started together send one request; the second is answered from the cache", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    h.fake.script.set("vidiq_similar_channels", () => ({ result: paidResult(5), delayMs: 30 }));
    const [a, b] = await Promise.all([
      h.services.producerCall({ tool: "vidiq_similar_channels", args: { channelId: UC } }),
      h.services.ownerCall({ tool: "vidiq_similar_channels", args: { channelId: UC } }),
    ]);
    assert.equal(h.callsOf("vidiq_similar_channels"), 1);
    assert.deepEqual([a.cached, b.cached].sort(), [false, true]);
    assert.equal((await h.services.getStatus()).budget.spentInPeriod, 5);
  }));

test("the cache is shared by the owner and the Producer: the owner's call answers the Producer's repeat (caller producer on the hit row)", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    h.fake.script.set("vidiq_keyword_research", () => ({ result: paidResult(5) }));
    await h.services.ownerCall({ tool: "vidiq_keyword_research", args: { keyword: "minecraft tips" } });
    const hit = await h.services.producerCall({ tool: "vidiq_keyword_research", args: { keyword: "minecraft tips" } });
    assert.equal(hit.cached, true);
    assert.deepEqual((await rowsOf(h, "vidiq_keyword_research")).map((r) => [r.caller, r.outcome]), [["owner", "ok"], ["producer", "cache_hit"]]);
  }));

test("AC-VQ-2.4: comment_insights discover returns a job (job_pending, counted 5); polling to completed stores it (ok, 5) and the same call is then a hit", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    h.fake.script.set("vidiq_comment_insights", () => ({ result: paidResult(5, { mcpJobId: "job-1", status: "inprogress", message: "poll it" }) }));
    const args = { mode: "discover", niche: "home cooking" };
    const started = await h.services.producerCall({ tool: "vidiq_comment_insights", args });
    assert.deepEqual(started.job, { mcpJobId: "job-1", status: "inprogress" });
    assert.equal(started.cached, false);
    let start = (await rowsOf(h, "vidiq_comment_insights"))[0];
    assert.deepEqual([start.outcome, start.jobId], ["job_pending", "job-1"]);
    assert.equal((await h.services.getStatus()).budget.spentInPeriod, 5);
    // A pending job is never served as a cached answer.
    h.fake.script.set("vidiq_job_poll", () => ({ result: paidResult(0, { mcpJobId: "job-1", toolName: "vidiq_comment_insights", status: "inprogress", result: null, refunded: false, message: null }) }));
    const pending = await h.services.producerCall({ tool: "vidiq_job_poll", args: { mcpJobId: "job-1" } });
    assert.deepEqual(pending.job, { mcpJobId: "job-1", status: "inprogress" });
    assert.equal(pending.creditsSpent, 0);
    h.fake.script.set("vidiq_job_poll", () => ({
      result: paidResult(0, { mcpJobId: "job-1", toolName: "vidiq_comment_insights", status: "completed", result: { requests: [{ text: "more knife skills" }] }, refunded: false, message: null }),
    }));
    advance(h, 3 * MIN);
    const done = await h.services.producerCall({ tool: "vidiq_job_poll", args: { mcpJobId: "job-1" } });
    assert.deepEqual(done.job, { mcpJobId: "job-1", status: "completed" });
    start = (await rowsOf(h, "vidiq_comment_insights"))[0];
    assert.deepEqual([start.outcome, start.creditsUsed], ["ok", 5]);
    const sent = h.callsOf("vidiq_comment_insights");
    const again = await h.services.producerCall({ tool: "vidiq_comment_insights", args: { niche: "home cooking", mode: "discover" } });
    assert.equal(again.cached, true);
    assert.equal(again.creditsSpent, 0);
    assert.deepEqual(again.data, { requests: [{ text: "more knife skills" }] }, "the job's result, stored under the starting call");
    assert.equal(h.callsOf("vidiq_comment_insights"), sent);
    assert.equal((await h.services.getStatus()).budget.spentInPeriod, 5);
  }));

test("AC-VQ-2.4: a job that failed with refunded true is failed at 0; failed without the refund still counts 5 and stays pollable until refunded", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    let n = 0;
    h.fake.script.set("vidiq_comment_insights", () => ({ result: paidResult(5, { mcpJobId: `job-${++n}`, status: "inprogress" }) }));
    await h.services.producerCall({ tool: "vidiq_comment_insights", args: { mode: "discover", niche: "a" } });
    await h.services.producerCall({ tool: "vidiq_comment_insights", args: { mode: "discover", niche: "b" } });
    assert.equal((await h.services.getStatus()).budget.spentInPeriod, 10);
    const poll = (id: string, status: string, refunded: boolean) =>
      h.fake.script.set("vidiq_job_poll", () => ({ result: paidResult(0, { mcpJobId: id, toolName: "vidiq_comment_insights", status, result: null, refunded, message: "downstream failed" }) }));
    // job-1: failed, refunded at once.
    poll("job-1", "failed", true);
    await h.services.producerCall({ tool: "vidiq_job_poll", args: { mcpJobId: "job-1" } });
    let rows = await rowsOf(h, "vidiq_comment_insights");
    assert.deepEqual([rows[0].jobId, rows[0].outcome, rows[0].creditsUsed], ["job-1", "failed", 0]);
    assert.equal((await h.services.getStatus()).budget.spentInPeriod, 5);
    // job-2: expired, the rollback still pending -> failed, still counted.
    poll("job-2", "expired", false);
    await h.services.producerCall({ tool: "vidiq_job_poll", args: { mcpJobId: "job-2" } });
    rows = await rowsOf(h, "vidiq_comment_insights");
    assert.equal(rows[1].outcome, "failed");
    assert.equal((await h.services.getStatus()).budget.spentInPeriod, 5);
    // ...and it can be polled again; the refund lands.
    poll("job-2", "refunded", true);
    await h.services.producerCall({ tool: "vidiq_job_poll", args: { mcpJobId: "job-2" } });
    rows = await rowsOf(h, "vidiq_comment_insights");
    assert.deepEqual([rows[1].outcome, rows[1].creditsUsed], ["failed", 0]);
    assert.equal((await h.services.getStatus()).budget.spentInPeriod, 0);
    // A refunded job is no longer pollable; neither is a failed one with no job.
    const sent = h.fake.toolCalls().length;
    assert.equal((await failure(() => h.services.producerCall({ tool: "vidiq_job_poll", args: { mcpJobId: "job-1" } }))).code, "vidiq_job_unknown");
    assert.equal(h.fake.toolCalls().length, sent);
    // The failed jobs cached nothing: the same discover is sent again.
    h.fake.script.set("vidiq_comment_insights", () => ({ result: paidResult(5, { mcpJobId: "job-3", status: "inprogress" }) }));
    assert.equal((await h.services.producerCall({ tool: "vidiq_comment_insights", args: { mode: "discover", niche: "a" } })).cached, false);
  }));

test("AC-VQ-2.4: polling a job id not in the ledger is vidiq_job_unknown and sends nothing", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    assert.equal((await failure(() => h.services.producerCall({ tool: "vidiq_job_poll", args: { mcpJobId: "job-elsewhere" } }))).code, "vidiq_job_unknown");
    assert.equal(h.fake.toolCalls().length, 1, "only the key save's balance read");
  }));

test("AC-VQ-2.6: with the module off every Producer entry is vidiq_disabled; without a key vidiq_key_missing; nothing is sent", () =>
  withHarness(async (h) => {
    for (const run of [() => h.services.producerCall({ tool: "vidiq_outliers", args: { keyword: "x" } }), () => h.services.listTools(), () => h.services.producerBalance({})]) {
      assert.equal((await failure(run)).code, "vidiq_disabled");
    }
    await h.store.setSetting("vidiq_enabled", "true");
    for (const run of [() => h.services.producerCall({ tool: "vidiq_outliers", args: { keyword: "x" } }), () => h.services.listTools(), () => h.services.producerBalance({ refresh: true })]) {
      assert.equal((await failure(run)).code, "vidiq_key_missing");
    }
    assert.equal(h.fake.requests.length, 0);
    await onWithKey(h);
    await h.services.updateSettings({ enabled: false });
    const before = h.fake.requests.length;
    assert.equal((await failure(() => h.services.preview({ tool: "vidiq_outliers", args: { keyword: "x" } }))).code, "vidiq_disabled");
    assert.equal((await failure(() => h.services.ownerCall({ tool: "vidiq_outliers", args: { keyword: "x" } }))).code, "vidiq_disabled");
    assert.equal(h.fake.requests.length, before);
  }));

test("producer_vidiq_tools: 18 tools with the cost rule, the pinned schema without userGoal, the TTL and the drift state (free)", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    const out = await h.services.listTools();
    assert.equal(out.tools.length, 18);
    const byName = new Map(out.tools.map((t) => [t.tool, t]));
    assert.deepEqual(byName.get("vidiq_outliers")?.cost, { kind: "fixed", credits: 5 });
    assert.deepEqual(byName.get("vidiq_trend_categories")?.cost, { kind: "fixed", credits: 0 });
    assert.deepEqual(byName.get("vidiq_comment_insights")?.cost, { kind: "per_mode", credits: 5, freeWhen: "mode raw with a cursor" });
    assert.equal(byName.get("vidiq_outliers")?.ttlSeconds, 24 * 3600);
    assert.equal(byName.get("vidiq_similar_channels")?.ttlSeconds, 7 * 24 * 3600);
    assert.equal(byName.get("vidiq_balance")?.ttlSeconds, null);
    assert.equal(byName.get("vidiq_job_poll")?.ttlSeconds, null);
    for (const t of out.tools) {
      assert.equal("userGoal" in ((t.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}), false, t.tool);
      assert.equal(t.drift, "ok", t.tool);
    }
    assert.deepEqual((byName.get("vidiq_channel_stats")?.inputSchema as { required?: string[] }).required, ["channelId"]);
    assert.equal(out.driftError, null);
    assert.equal(h.fake.toolCalls().length, 1, "only the key save's balance read: the list itself is free and no tools/call");
    // A renamed tool shows its drift.
    h.fake.tools = h.fake.tools.map((t) => (t.name === "vidiq_channel_stats" ? { ...t, name: "vidiq_channel_stats_v2" } : t));
    h.gatewayClock.offsetMs = 2 * HOUR; // past the gateway's 1 h list cache
    assert.equal((await h.services.listTools()).tools.find((t) => t.tool === "vidiq_channel_stats")?.drift, "vidiq_tool_missing");
  }));

test("producer_vidiq_balance: the snapshot, the budget, the period and only the Producer's 20 newest rows; refresh re-reads (free)", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    for (let i = 0; i < 25; i++) {
      await h.store.insertLedger({ at: new Date(NOW.getTime() - (i + 1) * MIN), caller: "producer", tool: "vidiq_outliers", argsSha256: "0".repeat(64), statedCost: 0, creditsUsed: 0, outcome: "refused", errorCode: "vidiq_args_invalid", jobId: null, balanceAfter: null });
    }
    for (let i = 0; i < 25; i++) {
      await h.store.insertLedger({ at: new Date(NOW.getTime() - 30 * 1000 - i), caller: "owner", tool: "vidiq_outliers", argsSha256: "0".repeat(64), statedCost: 0, creditsUsed: 0, outcome: "refused", errorCode: "vidiq_args_invalid", jobId: null, balanceAfter: null });
    }
    const out = await h.services.producerBalance({});
    assert.equal(out.ledger.length, 20);
    assert.ok(out.ledger.every((r) => r.caller === "producer"));
    assert.equal(out.balance?.totalCredits, 150);
    assert.equal("keyVersion" in (out.balance ?? {}), false);
    assert.equal(out.budget.monthly, 150);
    assert.equal(out.budget.periodEndsAt, "2026-12-26T14:01:17.657Z");
    const sent = h.fake.toolCalls().length;
    h.fake.script.set("vidiq_balance", () => ({ result: balanceResult(120) }));
    const refreshed = await h.services.producerBalance({ refresh: true });
    assert.equal(refreshed.balance?.totalCredits, 120);
    assert.equal(h.fake.toolCalls().length, sent + 1);
  }));

test("preview (the forms' cost and 'from cache' before the click) sends nothing and writes no ledger row", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    const rows = (await h.store.listLedger({ limit: 1000 })).length;
    const sent = h.fake.requests.length;
    assert.deepEqual(await h.services.preview({ tool: "vidiq_outliers", args: { keyword: "budget travel" } }), { tool: "vidiq_outliers", statedCost: 5, cached: false, fetchedAt: null, runningJob: null });
    assert.equal((await failure(() => h.services.preview({ tool: "vidiq_generate_titles", args: {} }))).code, "vidiq_tool_not_allowed");
    assert.equal((await failure(() => h.services.preview({ tool: "vidiq_channel_stats", args: { channelId: "@handle" } }))).code, "vidiq_canonical_id_required");
    assert.equal((await h.services.preview({ tool: "vidiq_comment_insights", args: { mode: "raw", cursor: "c".repeat(64) } })).statedCost, 0);
    assert.equal((await h.store.listLedger({ limit: 1000 })).length, rows);
    assert.equal(h.fake.requests.length, sent);
    h.fake.script.set("vidiq_outliers", () => ({ result: paidResult(5) }));
    await h.services.ownerCall({ tool: "vidiq_outliers", args: { keyword: "budget travel" } });
    assert.deepEqual(await h.services.preview({ tool: "vidiq_outliers", args: { keyword: "budget travel", userGoal: "x" } }), { tool: "vidiq_outliers", statedCost: 5, cached: true, fetchedAt: NOW.toISOString(), runningJob: null });
  }));

test("the cache never outlives 30 days and expired rows go on write; a cache row stores the body, not _credits or the key", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    h.fake.script.set("vidiq_similar_channels", () => ({ result: paidResult(5, { similarChannels: [] }) }));
    h.fake.script.set("vidiq_outliers", () => ({ result: paidResult(5) }));
    await h.services.producerCall({ tool: "vidiq_similar_channels", args: { channelId: UC } });
    const [row] = h.store.cacheRows();
    assert.ok(row.expiresAt.getTime() - row.fetchedAt.getTime() <= 30 * DAY);
    assert.equal(row.expiresAt.getTime() - row.fetchedAt.getTime(), 7 * DAY);
    assert.equal(row.tool, "vidiq_similar_channels");
    assert.equal(row.resultJson?.includes("_credits"), false);
    assert.equal(JSON.stringify(row).includes(SENTINEL_KEY), false);
    advance(h, 8 * DAY);
    await h.services.producerCall({ tool: "vidiq_outliers", args: { keyword: "x" } });
    assert.deepEqual(h.store.cacheRows().map((r) => r.tool), ["vidiq_outliers"], "the expired similar_channels row was deleted on write");
  }));

test("AC-VQ-2.9: the sentinel key appears in none of the three Producer entries' outputs, errors or cache rows", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    const outputs: unknown[] = [];
    const errors: unknown[] = [];
    const keep = async (run: () => Promise<unknown>) => {
      try {
        outputs.push(await run());
      } catch (error) {
        errors.push(error);
      }
    };
    h.fake.script.set("vidiq_channel_stats", () => ({ result: paidResult(5, { note: "fine" }) }));
    h.fake.script.set("vidiq_channel_videos", () => ({ result: paidResult(0, { error: "boom" }, true) }));
    h.fake.script.set("vidiq_video_stats", () => ({ http: 500 }));
    await keep(() => h.services.listTools());
    await keep(() => h.services.producerCall({ tool: "vidiq_channel_stats", args: { channelId: UC } }));
    await keep(() => h.services.producerCall({ tool: "vidiq_channel_stats", args: { channelId: UC } }));
    await keep(() => h.services.producerCall({ tool: "vidiq_channel_videos", args: { channelId: UC, videoFormat: "long" } }));
    await keep(() => h.services.producerCall({ tool: "vidiq_video_stats", args: { videoId: "abcdefghijk", granularity: "day" } }));
    await keep(() => h.services.producerCall({ tool: "vidiq_coach_message_create", args: {} }));
    await keep(() => h.services.producerBalance({ refresh: true }));
    assert.ok(errors.length >= 2);
    for (const [label, text] of [
      ["outputs", JSON.stringify(outputs)],
      ["errors", errors.map((e) => `${(e as Error).message} ${JSON.stringify((e as { details?: unknown }).details ?? null)}`).join("\n")],
      ["cache rows", JSON.stringify(h.store.cacheRows())],
      ["ledger rows", JSON.stringify(await h.store.listLedger({ limit: 1000 }))],
      ["logs", h.logs.join("\n")],
    ] as const) {
      assert.equal(text.includes(SENTINEL_KEY), false, `${label} carry the key`);
    }
  }));

test("AC-VQ-2.9: a result over the size cap answers vidiq_result_too_large, is recorded with its real _credits.used and is not cached", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    h.fake.script.set("vidiq_channel_stats", () => ({ result: paidResult(5, { blob: "z".repeat(300 * 1024) }) }));
    assert.equal((await failure(() => h.services.producerCall({ tool: "vidiq_channel_stats", args: { channelId: UC } }))).code, "vidiq_result_too_large");
    const [row] = await rowsOf(h, "vidiq_channel_stats");
    assert.deepEqual([row.outcome, row.creditsUsed, row.errorCode], ["failed", 5, "vidiq_result_too_large"]);
    assert.equal(h.store.cacheRows().length, 0);
  }));

test("producerCall takes a strict input: tool, args, refresh, maxCredits (an integer >= 0); anything else is validation_failed", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    for (const bad of [{ tool: "vidiq_outliers", args: {}, caller: "owner" }, { tool: "vidiq_outliers", maxCredits: -1 }, { tool: "vidiq_outliers", maxCredits: 1.5 }, { tool: "vidiq_outliers", refresh: "yes" }, { args: {} }]) {
      assert.equal((await failure(() => h.services.producerCall(bad as never))).code, "validation_failed", JSON.stringify(bad));
    }
  }));

// ---------------------------------------------------------------------------------------------------------------------------------
// Independent review of stage 2/3 (2026-11-29). Expected values by hand from plan §5 stage 2 ("identical calls in flight share one
// request", "Asynchronous jobs") and ADR 0077 decisions 5 and 6.

const jobAnswer = (id: string) => ({ result: paidResult(5, { mcpJobId: id, status: "inprogress", message: "poll it" }) });
const pollAnswer = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
  result: paidResult(0, { mcpJobId: id, toolName: "vidiq_comment_insights", status, result: null, refunded: false, message: null, ...extra }),
});
const DISCOVER = { mode: "discover", niche: "home cooking" };

// Coordinator 2026-11-29: the preview is as honest as the call -- while the same call's job runs, a repeat joins it for free, so the
// preview says 0 credits and names the running job; past the TTL it shows the cost again. A running job is never a cached answer.
test("review 1: while its job runs the preview shows 0 and the job a repeat would join; after the TTL it shows the cost again", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    h.fake.script.set("vidiq_comment_insights", () => jobAnswer("job-1"));
    await h.services.ownerCall({ tool: "vidiq_comment_insights", args: DISCOVER });
    const rows = (await h.store.listLedger({ limit: 1000 })).length;
    assert.deepEqual(await h.services.preview({ tool: "vidiq_comment_insights", args: { ...DISCOVER, userGoal: "x" } }), { tool: "vidiq_comment_insights", statedCost: 0, cached: false, fetchedAt: null, runningJob: "job-1" });
    assert.equal((await h.store.listLedger({ limit: 1000 })).length, rows, "the preview writes no row");
    // The call the preview promised: free, joining job-1, nothing sent.
    const joined = await h.services.ownerCall({ tool: "vidiq_comment_insights", args: DISCOVER });
    assert.deepEqual([joined.creditsSpent, joined.job?.mcpJobId], [0, "job-1"]);
    assert.equal(h.callsOf("vidiq_comment_insights"), 1);
    advance(h, 24 * HOUR + MIN);
    assert.deepEqual(await h.services.preview({ tool: "vidiq_comment_insights", args: DISCOVER }), { tool: "vidiq_comment_insights", statedCost: 5, cached: false, fetchedAt: null, runningJob: null });
  }));

test("review 2: an identical call while its job is running answers that job (0 credits, cache_hit), sends nothing; after the TTL it is sent", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    let n = 0;
    h.fake.script.set("vidiq_comment_insights", () => jobAnswer(`job-${++n}`));
    await h.services.producerCall({ tool: "vidiq_comment_insights", args: DISCOVER });
    advance(h, 5 * MIN);
    const repeat = await h.services.ownerCall({ tool: "vidiq_comment_insights", args: { niche: "home cooking", mode: "discover", userGoal: "x" } });
    assert.equal(repeat.cached, true);
    assert.equal(repeat.creditsSpent, 0);
    assert.deepEqual(repeat.job, { mcpJobId: "job-1", status: "inprogress" });
    assert.equal(h.callsOf("vidiq_comment_insights"), 1);
    assert.equal((await h.services.getStatus()).budget.spentInPeriod, 5);
    assert.deepEqual((await rowsOf(h, "vidiq_comment_insights")).map((r) => r.outcome), ["job_pending", "cache_hit"]);
    // A job never polled is not answered forever: past the tool's 24 h TTL the call is sent again.
    advance(h, 24 * HOUR);
    assert.deepEqual((await h.services.producerCall({ tool: "vidiq_comment_insights", args: DISCOVER })).job, { mcpJobId: "job-2", status: "inprogress" });
    assert.equal(h.callsOf("vidiq_comment_insights"), 2);
  }));

test("review 3: a free job poll is still sent when the budget is already over-spent, and its refund is recorded", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    h.fake.script.set("vidiq_comment_insights", () => jobAnswer("job-1"));
    await h.services.producerCall({ tool: "vidiq_comment_insights", args: DISCOVER });
    await h.services.updateSettings({ monthlyBudgetCredits: 0 }); // 5 spent of 0
    h.fake.script.set("vidiq_job_poll", () => pollAnswer("job-1", "failed", { refunded: true }));
    await h.services.producerCall({ tool: "vidiq_job_poll", args: { mcpJobId: "job-1" } });
    assert.equal(h.callsOf("vidiq_job_poll"), 1);
    const [start] = await rowsOf(h, "vidiq_comment_insights");
    assert.deepEqual([start.outcome, start.creditsUsed], ["failed", 0]);
    assert.equal((await h.services.getStatus()).budget.spentInPeriod, 0);
  }));

test("review 4: refresh keeps the cached answer until the new job completes; each job settles only its own placeholder", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    let n = 0;
    h.fake.script.set("vidiq_comment_insights", () => jobAnswer(`job-${++n}`));
    await h.services.producerCall({ tool: "vidiq_comment_insights", args: DISCOVER });
    h.fake.script.set("vidiq_job_poll", () => pollAnswer("job-1", "completed", { result: { requests: ["A"] } }));
    await h.services.producerCall({ tool: "vidiq_job_poll", args: { mcpJobId: "job-1" } });
    // job-2 and job-3 (both refresh) for the same call; the cached answer A stays meanwhile.
    await h.services.producerCall({ tool: "vidiq_comment_insights", args: DISCOVER, refresh: true });
    await h.services.producerCall({ tool: "vidiq_comment_insights", args: DISCOVER, refresh: true });
    assert.deepEqual((await h.services.producerCall({ tool: "vidiq_comment_insights", args: DISCOVER })).data, { requests: ["A"] });
    // job-2 fails: A stays, and job-3's placeholder is untouched.
    h.fake.script.set("vidiq_job_poll", () => pollAnswer("job-2", "failed", { refunded: true }));
    await h.services.producerCall({ tool: "vidiq_job_poll", args: { mcpJobId: "job-2" } });
    assert.deepEqual((await h.services.producerCall({ tool: "vidiq_comment_insights", args: DISCOVER })).data, { requests: ["A"] });
    // job-3 completes: its answer replaces A.
    h.fake.script.set("vidiq_job_poll", () => pollAnswer("job-3", "completed", { result: { requests: ["C"] } }));
    await h.services.producerCall({ tool: "vidiq_job_poll", args: { mcpJobId: "job-3" } });
    assert.deepEqual((await h.services.producerCall({ tool: "vidiq_comment_insights", args: DISCOVER })).data, { requests: ["C"] });
    assert.equal(h.store.cacheRows().filter((r) => r.resultJson === null).length, 0, "no placeholder left behind");
  }));

test("review 5: polling a job that already completed is vidiq_job_completed (not unknown) and sends nothing", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    h.fake.script.set("vidiq_comment_insights", () => jobAnswer("job-1"));
    await h.services.producerCall({ tool: "vidiq_comment_insights", args: DISCOVER });
    h.fake.script.set("vidiq_job_poll", () => pollAnswer("job-1", "completed", { result: { requests: [] } }));
    await h.services.producerCall({ tool: "vidiq_job_poll", args: { mcpJobId: "job-1" } });
    const sent = h.fake.toolCalls().length;
    assert.equal((await failure(() => h.services.producerCall({ tool: "vidiq_job_poll", args: { mcpJobId: "job-1" } }))).code, "vidiq_job_completed");
    assert.equal(h.fake.toolCalls().length, sent);
  }));

test("review 6: a cache write that fails after a paid call still returns the answer (the charge is recorded, the failure logged)", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    h.fake.script.set("vidiq_outliers", () => ({ result: paidResult(5, { videos: [] }) }));
    h.store.putCache = async () => {
      throw new Error("disk full");
    };
    const out = await h.services.producerCall({ tool: "vidiq_outliers", args: { keyword: "x" } });
    assert.equal(out.creditsSpent, 5);
    assert.equal((await rowsOf(h, "vidiq_outliers"))[0].outcome, "ok");
    assert.ok(h.logs.some((line) => line.includes("cache")));
    assert.equal(h.logs.join("\n").includes("disk full"), false, "fixed log text only");
  }));

test("review 8: a completed job whose poll says refunded: true counts 0", () =>
  withHarness(async (h) => {
    await onWithKey(h);
    h.fake.script.set("vidiq_comment_insights", () => jobAnswer("job-1"));
    await h.services.producerCall({ tool: "vidiq_comment_insights", args: DISCOVER });
    h.fake.script.set("vidiq_job_poll", () => pollAnswer("job-1", "completed", { result: { requests: [] }, refunded: true }));
    await h.services.producerCall({ tool: "vidiq_job_poll", args: { mcpJobId: "job-1" } });
    const [start] = await rowsOf(h, "vidiq_comment_insights");
    assert.deepEqual([start.outcome, start.creditsUsed], ["ok", 0]);
  }));
