import assert from "node:assert/strict";
import test from "node:test";
import { parseReportingCsv, type ReportingJob, type ReportingReport } from "@/lib/youtube-read-gateway";
import { DomainError, type ReachRow } from "./contracts";
import { createReachReportsServices, type ReachReportsDependencies } from "./services";

const TYPE = "channel_reach_basic_a1";
const HEADER = "date,channel_id,video_id,video_thumbnail_impressions,video_thumbnail_impressions_ctr";
const CREDS = { credentialRef: { userId: "u1" }, accessToken: "tok", scopeSet: new Set<string>() };

function reportFile(id: string, createTime: string, day: string): ReportingReport {
  return {
    id,
    jobId: "job-1",
    startTime: `${day}T07:00:00Z`,
    endTime: `${day}T07:00:00Z`,
    createTime,
    downloadUrl: `https://youtubereporting.googleapis.com/v1/media/${id}`,
  };
}

function csvFor(channelId: string, rows: string[]) {
  return parseReportingCsv(`${HEADER}\n${rows.map((r) => r.replace("{c}", channelId)).join("\n")}\n`);
}

type Fixture = ReturnType<typeof createFixture>;

function createFixture(opts: {
  activeChannelId?: string | null;
  existingJob?: ReportingJob;
  reports?: ReportingReport[];
  files?: Record<string, ReturnType<typeof parseReportingCsv> | Error>;
  seen?: string[];
  storedJob?: { jobId: string; jobCreatedAt: string | null; lastCheckedAt?: Date | null } | null;
  now?: Date;
  coverage?: { firstDate: string | null; lastDate: string | null; importedFiles: number };
  dailyRows?: ReachRow[];
  storedAttempt?: Awaited<ReturnType<ReachReportsDependencies["store"]["getAttempt"]>>;
  storedFiles?: Awaited<ReturnType<ReachReportsDependencies["store"]["listFiles"]>>;
  ensureJobError?: Error;
  importOutcomes?: Record<string, { outcome: "imported"; replacedReports: number } | { outcome: "superseded_by_newer" }>;
  /** BL-141: the stored channel connections, and each Google user's own active channel. */
  connections?: Array<{ channelId: string; connectedUserId: string | null }>;
  activeChannelByUser?: Record<string, string>;
  ensureJobErrorForUser?: Record<string, Error>;
  /** BL-288: the ledger's newest createTime (the cursor), the newest report days, and a listing error per job id. */
  newestSeenCreateTime?: string | null;
  newestReportDays?: { before: string | null; overall: string | null };
  listReportsErrorForJob?: Record<string, Error>;
  /** BL-288 review: listReports waits for this before answering (a hung or slow Reporting call). */
  listReportsGate?: Promise<void>;
} = {}) {
  const calls = {
    resolve: 0,
    ensureJob: 0,
    listReports: 0,
    listReportsArgs: [] as Array<{ jobId: string; createdAfter?: string }>,
    downloaded: [] as string[],
    imports: [] as Array<{ reportId: string; rows: ReachRow[] }>,
    upsertJob: [] as unknown[],
    resolveArgs: [] as unknown[],
    attempts: [] as Array<Parameters<ReachReportsDependencies["store"]["recordAttempt"]>[0]>,
    listDaily: [] as Array<{ channelId: string; startDate: string; endDate: string }>,
  };
  const activeChannelId = opts.activeChannelId === undefined ? "UC_X" : opts.activeChannelId;

  const deps: ReachReportsDependencies = {
    authResolver: {
      async resolve(args) {
        calls.resolve += 1;
        calls.resolveArgs.push(args);
        return { ...CREDS, credentialRef: args.credentialRef as typeof CREDS.credentialRef };
      },
    },
    reportingApi: {
      async ensureJob({ credentials }) {
        calls.ensureJob += 1;
        if (opts.ensureJobError) throw opts.ensureJobError;
        const userId = (credentials.credentialRef as { userId?: string }).userId ?? "";
        if (opts.ensureJobErrorForUser?.[userId]) throw opts.ensureJobErrorForUser[userId];
        const job = opts.existingJob ?? { id: "job-1", reportTypeId: TYPE, name: "YTOM reach basic", createTime: "2026-10-01T21:05:54Z", expireTime: null };
        return { job, created: !opts.existingJob };
      },
      async listReports({ jobId, createdAfter }) {
        calls.listReports += 1;
        calls.listReportsArgs.push({ jobId, ...(createdAfter ? { createdAfter } : {}) });
        if (opts.listReportsErrorForJob?.[jobId]) throw opts.listReportsErrorForJob[jobId];
        if (opts.listReportsGate) await opts.listReportsGate;
        return opts.reports ?? [];
      },
      async downloadAndParse({ downloadUrl }) {
        calls.downloaded.push(downloadUrl);
        const id = downloadUrl.split("/").pop() as string;
        const file = opts.files?.[id];
        if (!file) throw new Error(`no fake file for ${id}`);
        if (file instanceof Error) throw file;
        return file;
      },
    },
    store: {
      async upsertJob(args) {
        calls.upsertJob.push(args);
      },
      async getJob() {
        return opts.storedJob ? { lastCheckedAt: null, ...opts.storedJob } : null;
      },
      async listSeenReportIds() {
        return new Set(opts.seen ?? []);
      },
      async importReport(args) {
        calls.imports.push({ reportId: args.reportId, rows: args.rows });
        return opts.importOutcomes?.[args.reportId] ?? { outcome: "imported", replacedReports: 0 };
      },
      async listDaily(channelId, range) {
        calls.listDaily.push({ channelId, ...range });
        return opts.dailyRows ?? [];
      },
      async getCoverage() {
        return opts.coverage ?? { firstDate: null, lastDate: null, importedFiles: 0 };
      },
      async recordAttempt(args) {
        calls.attempts.push(args);
      },
      async getAttempt() {
        return opts.storedAttempt ?? null;
      },
      async listFiles() {
        return opts.storedFiles ?? [];
      },
      listChannelConnections: async () => opts.connections ?? [],
      ...(opts.newestSeenCreateTime !== undefined ? { newestSeenCreateTime: async () => opts.newestSeenCreateTime ?? null } : {}),
      ...(opts.newestReportDays ? { newestReportDays: async () => opts.newestReportDays! } : {}),
    },
    channelAccess: {
      async getActiveChannelId(userId: string | null | undefined) {
        return opts.activeChannelByUser && userId ? (opts.activeChannelByUser[userId] ?? null) : activeChannelId;
      },
      async assertActiveChannel({ userId, channelId }: { userId: string | null | undefined; channelId: string }) {
        const active = opts.activeChannelByUser && userId ? (opts.activeChannelByUser[userId] ?? null) : activeChannelId;
        if (active !== channelId) {
          throw new DomainError({ code: "CHANNEL_NOT_ACTIVE", message: "not active" });
        }
        return channelId;
      },
    } as never,
    requiredScope: "https://www.googleapis.com/auth/yt-analytics.readonly",
    clock: { now: () => opts.now ?? new Date("2026-10-03T12:00:00Z") },
  };
  return { services: createReachReportsServices(deps), calls };
}

const SYNC = { credentialRef: { userId: "u1" }, channelId: "UC_X" };

test("syncReachReports creates the job when none exists, records it, requests the analytics scope, and imports files oldest-first", async () => {
  const { services, calls }: Fixture = createFixture({
    reports: [
      reportFile("new", "2026-10-04T03:00:00Z", "2026-10-02"),
      reportFile("old", "2026-10-03T03:00:00Z", "2026-10-01"),
    ],
    files: {
      old: csvFor("UC_X", ["20261001,{c},vidA,100,0.1"]),
      new: csvFor("UC_X", ["20261002,{c},vidA,200,0.2", "20261002,{c},vidB,50,"]),
    },
  });

  const result = await services.syncReachReports(SYNC);

  assert.deepEqual(result, {
    skipped: false,
    jobId: "job-1",
    jobCreated: true,
    filesListed: 2,
    filesImported: 2,
    filesSuperseded: 0,
    rowsImported: 3,
    failures: [],
  });
  assert.deepEqual(calls.imports.map((i) => i.reportId), ["old", "new"], "older generation applied first");
  assert.deepEqual(calls.imports[1].rows, [
    { date: "2026-10-02", videoId: "vidA", impressions: 200, ctr: 0.2 },
    { date: "2026-10-02", videoId: "vidB", impressions: 50, ctr: null },
  ]);
  assert.equal(calls.upsertJob.length, 1);
  assert.deepEqual((calls.resolveArgs[0] as { requiredScopes: string[] }).requiredScopes, [
    "https://www.googleapis.com/auth/yt-analytics.readonly",
  ]);
});

test("syncReachReports reports an existing job as not created, and skips files already seen (no download)", async () => {
  const { services, calls } = createFixture({
    existingJob: { id: "job-1", reportTypeId: TYPE, name: "n", createTime: "2026-10-01T21:05:54Z", expireTime: null },
    reports: [reportFile("seen1", "2026-10-03T03:00:00Z", "2026-10-01"), reportFile("fresh", "2026-10-04T03:00:00Z", "2026-10-02")],
    seen: ["seen1"],
    files: { fresh: csvFor("UC_X", ["20261002,{c},vidA,5,0.1"]) },
  });

  const result = await services.syncReachReports(SYNC);

  assert.ok(!result.skipped);
  assert.equal(result.jobCreated, false);
  assert.equal(result.filesListed, 2);
  assert.equal(result.filesImported, 1);
  assert.deepEqual(calls.downloaded, ["https://youtubereporting.googleapis.com/v1/media/fresh"]);
});

test("syncReachReports: one bad file is reported in failures and does not stop the others; it is not imported", async () => {
  const { services, calls } = createFixture({
    reports: [
      reportFile("good1", "2026-10-03T03:00:00Z", "2026-10-01"),
      reportFile("broken", "2026-10-04T03:00:00Z", "2026-10-02"),
      reportFile("wrongchan", "2026-10-05T03:00:00Z", "2026-10-03"),
      reportFile("good2", "2026-10-06T03:00:00Z", "2026-10-04"),
    ],
    files: {
      good1: csvFor("UC_X", ["20261001,{c},vidA,1,0.1"]),
      broken: new Error("download failed"),
      wrongchan: csvFor("UC_OTHER", ["20261003,{c},vidA,1,0.1"]),
      good2: csvFor("UC_X", ["20261004,{c},vidA,1,0.1"]),
    },
  });

  const result = await services.syncReachReports(SYNC);

  assert.ok(!result.skipped);
  assert.equal(result.filesImported, 2);
  assert.deepEqual(result.failures.map((f) => f.reportId).sort(), ["broken", "wrongchan"]);
  assert.deepEqual(calls.imports.map((i) => i.reportId), ["good1", "good2"], "a failed/foreign-channel file is never imported");
});

test("syncReachReports counts a file the store reports as superseded separately, and does not count its rows as imported", async () => {
  const { services } = createFixture({
    reports: [reportFile("r1", "2026-10-03T03:00:00Z", "2026-10-01"), reportFile("r2", "2026-10-04T03:00:00Z", "2026-10-02")],
    files: {
      r1: csvFor("UC_X", ["20261001,{c},vidA,1,0.1"]),
      r2: csvFor("UC_X", ["20261002,{c},vidA,7,0.1", "20261002,{c},vidB,8,0.1"]),
    },
    importOutcomes: { r1: { outcome: "superseded_by_newer" } },
  });

  const result = await services.syncReachReports(SYNC);

  assert.ok(!result.skipped);
  assert.equal(result.filesSuperseded, 1);
  assert.equal(result.filesImported, 1);
  assert.equal(result.rowsImported, 2, "only the imported file's rows");
});

// Channel identity: fail closed BEFORE any credential use or network call.
test("syncReachReports/getChannelReach for a channel that is not the active one fail closed with no credential or API use", async () => {
  const { services, calls } = createFixture({ activeChannelId: "UC_OTHER" });

  await assert.rejects(
    () => services.syncReachReports(SYNC),
    (error: unknown) => error instanceof DomainError && error.code === "CHANNEL_NOT_ACTIVE"
  );
  await assert.rejects(
    () => services.getChannelReach({ ...SYNC, startDate: "2026-10-01", endDate: "2026-10-02" }),
    (error: unknown) => error instanceof DomainError && error.code === "CHANNEL_NOT_ACTIVE"
  );
  assert.equal(calls.resolve, 0);
  assert.equal(calls.ensureJob, 0);
  assert.equal(calls.listReports, 0);
});

test("a credentialRef without a userId (raw tokens) never reaches the credential resolver", async () => {
  const { services, calls } = createFixture({ activeChannelId: null });
  await assert.rejects(() => services.syncReachReports({ credentialRef: { accessToken: "raw" }, channelId: "UC_X" }));
  assert.equal(calls.resolve, 0);
});

test("input validation rejects unknown fields and bad date ranges", async () => {
  const { services } = createFixture();
  const isValidation = (error: unknown) => error instanceof DomainError && error.code === "validation_failed";
  await assert.rejects(() => services.syncReachReports({ ...SYNC, extra: 1 }), isValidation);
  await assert.rejects(() => services.getChannelReach({ ...SYNC, startDate: "2026-10-05", endDate: "2026-10-01" }), isValidation);
  await assert.rejects(() => services.getChannelReach({ ...SYNC, startDate: "2026-10-01", endDate: "bad" }), isValidation);
  await assert.rejects(() => services.getChannelReach({ ...SYNC, startDate: "2024-01-01", endDate: "2026-10-01" }), isValidation, "over 400 days");
});

// "No data" is never "zero": state says which of the three situations an empty result is.
test("getChannelReach state: no job -> no_job; job but nothing imported -> waiting_for_first_report; imported -> ready", async () => {
  const range = { ...SYNC, startDate: "2026-10-01", endDate: "2026-10-02" };

  const none = await createFixture({ storedJob: null }).services.getChannelReach(range);
  assert.equal(none.state, "no_job");
  assert.equal(none.jobCreatedAt, null);

  const waiting = await createFixture({ storedJob: { jobId: "j", jobCreatedAt: "2026-10-01T21:05:54Z" } }).services.getChannelReach(range);
  assert.equal(waiting.state, "waiting_for_first_report");
  assert.equal(waiting.jobCreatedAt, "2026-10-01T21:05:54Z");
  assert.deepEqual(waiting.daily, [], "no days are invented while waiting");
  assert.deepEqual(waiting.videos, []);

  const ready = await createFixture({
    storedJob: { jobId: "j", jobCreatedAt: "2026-10-01T21:05:54Z" },
    coverage: { firstDate: "2026-10-01", lastDate: "2026-10-01", importedFiles: 1 },
    dailyRows: [
      { date: "2026-10-01", videoId: "A", impressions: 1000, ctr: 0.05 },
      { date: "2026-10-01", videoId: "B", impressions: 3000, ctr: 0.01 },
    ],
  }).services.getChannelReach(range);
  assert.equal(ready.state, "ready");
  assert.equal(ready.totals.impressions, 4000);
  assert.ok(Math.abs(ready.totals.ctr! - 0.02) < 1e-12, "impressions-weighted, not the mean 0.03");
  assert.deepEqual(ready.coverage, { firstDate: "2026-10-01", lastDate: "2026-10-01", importedFiles: 1 });
});

// The automatic (dashboard-mount) trigger must not hammer Google: at most once per MIN_SYNC_INTERVAL_HOURS (6h).
test("syncReachReports with onlyIfDue: skipped without ANY call when the job was checked within 6 hours", async () => {
  const { services, calls } = createFixture({
    now: new Date("2026-10-03T12:00:00Z"),
    storedJob: { jobId: "j", jobCreatedAt: "2026-10-01T21:05:54Z", lastCheckedAt: new Date("2026-10-03T06:00:01Z") }, // 5h59m59s ago
  });

  const result = await services.syncReachReports({ ...SYNC, onlyIfDue: true });

  assert.deepEqual(result, { skipped: true, reason: "checked_recently", lastCheckedAt: "2026-10-03T06:00:01.000Z" });
  assert.equal(calls.resolve, 0);
  assert.equal(calls.ensureJob, 0);
  assert.equal(calls.listReports, 0);
});

test("syncReachReports with onlyIfDue: runs when the last check was exactly 6 hours ago, when never checked, and when no job is recorded", async () => {
  for (const storedJob of [
    { jobId: "j", jobCreatedAt: null, lastCheckedAt: new Date("2026-10-03T06:00:00Z") }, // exactly 6h
    { jobId: "j", jobCreatedAt: null, lastCheckedAt: null },
    null,
  ]) {
    const { services, calls } = createFixture({ now: new Date("2026-10-03T12:00:00Z"), storedJob });
    const result = await services.syncReachReports({ ...SYNC, onlyIfDue: true });
    assert.equal(result.skipped, false);
    // BL-288: a stored job id is reused (its files listed directly); only without one is the job looked up / created.
    assert.equal(calls.listReports, 1);
    assert.equal(calls.ensureJob, storedJob ? 0 : 1);
  }
});

test("a manual sync (no onlyIfDue) always runs, even right after a check", async () => {
  const { services, calls } = createFixture({
    now: new Date("2026-10-03T12:00:00Z"),
    storedJob: { jobId: "j", jobCreatedAt: null, lastCheckedAt: new Date("2026-10-03T11:59:00Z") },
  });
  const result = await services.syncReachReports(SYNC);
  assert.equal(result.skipped, false);
  assert.equal(calls.listReports, 1); // BL-288: the stored job is reused, no jobs.list
});

// ---- sync-attempt recording and status (BL-114 follow-up: the owner asked for the job/files status in Analytics) ----

test("syncReachReports records an 'ok' attempt with the counts, and a 'partial' one listing the failed files", async () => {
  const ok = createFixture({
    reports: [reportFile("a", "2026-10-03T03:00:00Z", "2026-10-01")],
    files: { a: csvFor("UC_X", ["20261001,{c},vidA,1,0.1"]) },
  });
  await ok.services.syncReachReports(SYNC);
  assert.deepEqual(ok.calls.attempts, [
    { channelId: "UC_X", reportTypeId: TYPE, outcome: "ok", error: null, filesListed: 1, filesImported: 1, failures: [] },
  ]);

  const partial = createFixture({
    reports: [reportFile("a", "2026-10-03T03:00:00Z", "2026-10-01"), reportFile("b", "2026-10-04T03:00:00Z", "2026-10-02")],
    files: { a: csvFor("UC_X", ["20261001,{c},vidA,1,0.1"]), b: new Error("HTTP 503") },
  });
  await partial.services.syncReachReports(SYNC);
  assert.equal(partial.calls.attempts.length, 1);
  assert.equal(partial.calls.attempts[0].outcome, "partial");
  assert.deepEqual(partial.calls.attempts[0].failures, [{ reportId: "b", error: "HTTP 503", attempts: 0, createTime: "2026-10-04T03:00:00Z", parseVersion: 2 }]);
  assert.equal(partial.calls.attempts[0].filesImported, 1);
});

test("syncReachReports: a failure before any file (e.g. API error) is recorded as 'failed' with the message AND still thrown", async () => {
  const { services, calls } = createFixture({ ensureJobError: new Error("Reporting API has not been used in project") });
  await assert.rejects(services.syncReachReports(SYNC), /Reporting API has not been used/);
  assert.deepEqual(calls.attempts, [
    { channelId: "UC_X", reportTypeId: TYPE, outcome: "failed", error: "Reporting API has not been used in project", filesListed: 0, filesImported: 0, failures: [] },
  ]);
});

test("syncReachReports: a wrong-channel call records nothing (the channel check fails closed before any attempt)", async () => {
  const { services, calls } = createFixture({ activeChannelId: "UC_OTHER" });
  await assert.rejects(services.syncReachReports(SYNC), (e: unknown) => e instanceof DomainError);
  assert.deepEqual(calls.attempts, []);
});

// BL-197 changed this requirement (owner, Telegram 2026-10-18, msgs 2988/2989): a failed automatic sync of the active channel used to be
// retried on every dashboard load; it now waits 1 hour (FAILED_ACTIVE_RETRY_AFTER_MINUTES) -- still far less than the 6 hours of a
// checked one, because its cause is usually fixable.
test("onlyIfDue: a FAILED attempt holds the retry for 1 hour (its cause is fixable); a recent partial/ok attempt holds it for 6 hours", async () => {
  const base = { error: null, filesListed: 1, filesImported: 1, failures: [] };
  const failedOneMinuteAgo = createFixture({
    storedAttempt: { ...base, attemptedAt: new Date("2026-10-03T11:59:00Z"), outcome: "failed", error: "reads disabled" },
    now: new Date("2026-10-03T12:00:00Z"),
    reports: [],
  });
  const heldAfterFailure = await failedOneMinuteAgo.services.syncReachReports({ ...SYNC, onlyIfDue: true });
  assert.equal(heldAfterFailure.skipped, true, "a failed attempt one minute ago holds the automatic retry");
  assert.equal(failedOneMinuteAgo.calls.ensureJob, 0);

  const failed = createFixture({
    storedAttempt: { ...base, attemptedAt: new Date("2026-10-03T10:59:00Z"), outcome: "failed", error: "reads disabled" },
    now: new Date("2026-10-03T12:00:00Z"),
    reports: [],
  });
  const ranAfterFailure = await failed.services.syncReachReports({ ...SYNC, onlyIfDue: true });
  assert.ok(!ranAfterFailure.skipped, "a failed attempt 61 minutes ago no longer blocks the retry");
  assert.equal(failed.calls.ensureJob, 1);

  // A sync the operator starts (no onlyIfDue) is never held back by a failure.
  const manual = createFixture({
    storedAttempt: { ...base, attemptedAt: new Date("2026-10-03T11:59:00Z"), outcome: "failed", error: "reads disabled" },
    now: new Date("2026-10-03T12:00:00Z"),
    reports: [],
  });
  assert.ok(!(await manual.services.syncReachReports(SYNC)).skipped);

  const okAttempt = { ...base, attemptedAt: new Date("2026-10-03T08:00:00Z"), outcome: "partial" as const };
  const recent = createFixture({ storedAttempt: okAttempt, now: new Date("2026-10-03T13:59:00Z") });
  assert.deepEqual(await recent.services.syncReachReports({ ...SYNC, onlyIfDue: true }), {
    skipped: true,
    reason: "checked_recently",
    lastCheckedAt: "2026-10-03T08:00:00.000Z",
  });
  assert.equal(recent.calls.ensureJob, 0);

  const due = createFixture({ storedAttempt: okAttempt, now: new Date("2026-10-03T14:00:00Z"), reports: [] });
  assert.ok(!(await due.services.syncReachReports({ ...SYNC, onlyIfDue: true })).skipped);
});

// BL-181 (FO-REQ-0020 §2.4, owner msg 2687): the status read now also carries each file's lag and the first file per day; the two
// tests below gain exactly those fields (the requirement changed), nothing else in their expectations moved.
test("getReachStatus with no job: everything null/empty, never overdue", async () => {
  const { services } = createFixture();
  assert.deepEqual(await services.getReachStatus(SYNC), {
    channelId: "UC_X",
    job: null,
    firstFileExpectedBy: null,
    firstFileOverdue: false,
    lastAttempt: null,
    nextAutoCheckAt: "2026-10-03T12:00:00.000Z", // BL-288: never synced -> due now (the server's next tick)
    importedFiles: 0,
    files: [],
    firstFileLag: [],
  });
});

test("getReachStatus: job created 2026-10-01T21:05:54Z expects the first file by +48h (2026-10-03T21:05:54Z); not overdue before it, overdue after", async () => {
  const storedJob = { jobId: "job-1", jobCreatedAt: "2026-10-01T21:05:54Z", lastCheckedAt: null };
  const before = await createFixture({ storedJob, now: new Date("2026-10-03T21:05:54Z") }).services.getReachStatus(SYNC);
  assert.equal(before.firstFileExpectedBy, "2026-10-03T21:05:54.000Z");
  assert.equal(before.firstFileOverdue, false, "exactly at the deadline is not yet overdue");
  const after = await createFixture({ storedJob, now: new Date("2026-10-03T21:05:55Z") }).services.getReachStatus(SYNC);
  assert.equal(after.firstFileOverdue, true);
  assert.deepEqual(after.job, { jobId: "job-1", createdAt: "2026-10-01T21:05:54Z" });
});

test("getReachStatus: once a file is imported it is never 'overdue'; next update from the schedule; files and attempt are passed through", async () => {
  const { services } = createFixture({
    storedJob: { jobId: "job-1", jobCreatedAt: "2026-10-01T21:05:54Z", lastCheckedAt: new Date("2026-10-03T10:00:00Z") },
    storedAttempt: {
      attemptedAt: new Date("2026-10-03T12:00:00Z"),
      outcome: "partial",
      error: null,
      filesListed: 2,
      filesImported: 1,
      failures: [{ reportId: "b", error: "HTTP 503" }],
    },
    coverage: { firstDate: "2026-10-01", lastDate: "2026-10-01", importedFiles: 1 },
    storedFiles: [
      { reportId: "a", startTime: "2026-10-01T07:00:00Z", endTime: "2026-10-02T07:00:00Z", createTime: "2026-10-03T03:00:00Z", rowCount: 7, status: "imported", importedAt: new Date("2026-10-03T12:00:01Z") },
    ],
    now: new Date("2026-10-09T00:00:00Z"),
  });
  const status = await services.getReachStatus(SYNC);
  assert.equal(status.firstFileOverdue, false);
  // BL-288: last attempt 2026-10-03, now 2026-10-09 -> the 06:00 slot of 10-08 is unserved: due now.
  assert.equal(status.nextAutoCheckAt, "2026-10-09T00:00:00.000Z");
  assert.equal(status.importedFiles, 1);
  assert.deepEqual(status.lastAttempt, {
    at: "2026-10-03T12:00:00.000Z",
    outcome: "partial",
    error: null,
    filesListed: 2,
    filesImported: 1,
    failures: [{ reportId: "b", error: "HTTP 503" }],
  });
  // Lag by hand: created 2026-10-03T03:00Z, the Pacific day ended 2026-10-02T07:00Z -> 20 h. The day ended after the job was created.
  assert.deepEqual(status.files, [
    { reportId: "a", startTime: "2026-10-01T07:00:00Z", endTime: "2026-10-02T07:00:00Z", createTime: "2026-10-03T03:00:00Z", rowCount: 7, status: "imported", importedAt: "2026-10-03T12:00:01.000Z", lagHours: 20 },
  ]);
  assert.deepEqual(status.firstFileLag, [{ date: "2026-10-01", createTime: "2026-10-03T03:00:00Z", lagHours: 20 }]);
});

test("getReachStatus rejects a channel that is not the active one", async () => {
  const { services } = createFixture({ activeChannelId: "UC_OTHER" });
  await assert.rejects(services.getReachStatus(SYNC), (e: unknown) => e instanceof DomainError);
});

// Research/agent feedback (2026-10-04): per-video per-day CTR in one call.
test("getChannelReach with groupBy video_day returns the stored rows per video per day (videos in id order, days ascending), CTR as stored", async () => {
  const { services } = createFixture({
    storedJob: { jobId: "job-1", jobCreatedAt: "2026-09-20T00:00:00Z" },
    coverage: { firstDate: "2026-10-01", lastDate: "2026-10-03", importedFiles: 3 },
    dailyRows: [
      { date: "2026-10-02", videoId: "vidB", impressions: 40, ctr: 0.05 },
      { date: "2026-10-01", videoId: "vidB", impressions: 20, ctr: null },
      { date: "2026-10-03", videoId: "vidA", impressions: 100, ctr: 0.1 },
      { date: "2026-10-01", videoId: "vidA", impressions: 10, ctr: 0.2 },
    ],
  });
  const result = await services.getChannelReach({ ...SYNC, startDate: "2026-10-01", endDate: "2026-10-03", groupBy: "video_day" });
  assert.deepEqual(result.videoDaily, [
    { videoId: "vidA", date: "2026-10-01", impressions: 10, ctr: 0.2 },
    { videoId: "vidA", date: "2026-10-03", impressions: 100, ctr: 0.1 },
    { videoId: "vidB", date: "2026-10-01", impressions: 20, ctr: null },
    { videoId: "vidB", date: "2026-10-02", impressions: 40, ctr: 0.05 },
  ]);
  assert.equal(result.videoDailyTruncated, false);
  assert.equal(result.totals.impressions, 170); // 10 + 100 + 20 + 40, unchanged by groupBy
});

test("getChannelReach with a videoId filter scopes daily, videos and totals to that video and echoes the id", async () => {
  const { services } = createFixture({
    storedJob: { jobId: "job-1", jobCreatedAt: "2026-09-20T00:00:00Z" },
    coverage: { firstDate: "2026-10-01", lastDate: "2026-10-02", importedFiles: 2 },
    dailyRows: [
      { date: "2026-10-01", videoId: "vidA", impressions: 10, ctr: 0.2 },
      { date: "2026-10-02", videoId: "vidA", impressions: 30, ctr: 0.1 },
      { date: "2026-10-02", videoId: "vidB", impressions: 999, ctr: 0.5 },
    ],
  });
  const result = await services.getChannelReach({ ...SYNC, startDate: "2026-10-01", endDate: "2026-10-02", videoId: "vidA" });
  assert.equal(result.videoId, "vidA");
  assert.deepEqual(result.daily, [
    { date: "2026-10-01", impressions: 10, ctr: 0.2 },
    { date: "2026-10-02", impressions: 30, ctr: 0.1 },
  ]);
  assert.deepEqual(result.videos.map((v) => v.videoId), ["vidA"]);
  assert.equal(result.totals.impressions, 40);
  assert.equal(result.videoDaily, undefined, "no videoDaily unless groupBy is asked for");
});

// BL-166 (docs/roadmap/plans/VIDEO_MILESTONES_PLAN.md §2, AC-VM-07): Reach over each upload's milestone window -- impressions summed,
// CTR impressions-weighted (the same rule as getChannelReach), days without a stored row absent, never zero. Expected values by hand.
test("getVideoWindowsReach: each video's own window, one stored read for the span of all windows", async () => {
  const { services, calls } = createFixture({
    storedJob: { jobId: "job-1", jobCreatedAt: "2026-09-20T00:00:00Z" },
    coverage: { firstDate: "2026-09-25", lastDate: "2026-10-30", importedFiles: 30 },
    dailyRows: [
      { date: "2026-10-01", videoId: "vidA", impressions: 100, ctr: 0.25 },
      { date: "2026-10-03", videoId: "vidA", impressions: 300, ctr: 0.125 },
      { date: "2026-10-08", videoId: "vidA", impressions: 1000, ctr: 0.5 },
      { date: "2026-10-02", videoId: "vidB", impressions: 50, ctr: null },
      // Before every window: never counted.
      { date: "2026-09-30", videoId: "vidA", impressions: 7777, ctr: 0.9 },
    ],
  });
  const result = await services.getVideoWindowsReach({
    ...SYNC,
    windows: [
      { videoId: "vidA", startDate: "2026-10-01", endDate: "2026-10-07" },
      { videoId: "vidA", startDate: "2026-10-01", endDate: "2026-10-28" },
      { videoId: "vidB", startDate: "2026-10-02", endDate: "2026-10-08" },
      { videoId: "vidC", startDate: "2026-10-05", endDate: "2026-10-11" },
    ],
  });
  assert.deepEqual(calls.listDaily, [{ channelId: "UC_X", startDate: "2026-10-01", endDate: "2026-10-28" }]);
  assert.equal(result.state, "ready");
  assert.deepEqual(result.windows.slice(0, 1), [
    // 100 + 300 impressions on 2 days; clicks 25 + 37.5 = 62.5 -> 62.5 / 400.
    { videoId: "vidA", startDate: "2026-10-01", endDate: "2026-10-07", daysWithData: 2, impressions: 400, ctr: 0.15625 },
  ]);
  // 10-08 joins the 28-day window: 1400 impressions on 3 days; clicks 62.5 + 500 = 562.5.
  assert.equal(result.windows[1].daysWithData, 3);
  assert.equal(result.windows[1].impressions, 1400);
  assert.ok(Math.abs((result.windows[1].ctr ?? NaN) - 562.5 / 1400) < 1e-12);
  // A row without a CTR: its impressions count, its clicks are unknown -> ctr null, never 0.
  assert.deepEqual(result.windows[2], { videoId: "vidB", startDate: "2026-10-02", endDate: "2026-10-08", daysWithData: 1, impressions: 50, ctr: null });
  // Nothing stored for the video: 0 days, so its 0 impressions mean "nothing imported".
  assert.deepEqual(result.windows[3], { videoId: "vidC", startDate: "2026-10-05", endDate: "2026-10-11", daysWithData: 0, impressions: 0, ctr: null });
});

test("getVideoWindowsReach: no windows reads nothing; another channel fails closed; bad windows and a span over 400 days are refused", async () => {
  const empty = createFixture({ storedJob: null });
  assert.deepEqual(await empty.services.getVideoWindowsReach({ ...SYNC, windows: [] }), { channelId: "UC_X", state: "no_job", windows: [] });
  assert.deepEqual(empty.calls.listDaily, []);

  const other = createFixture({ activeChannelId: "UC_OTHER" });
  await assert.rejects(
    () => other.services.getVideoWindowsReach({ ...SYNC, windows: [{ videoId: "v", startDate: "2026-10-01", endDate: "2026-10-07" }] }),
    (error: unknown) => error instanceof DomainError && error.code === "CHANNEL_NOT_ACTIVE"
  );
  assert.deepEqual(other.calls.listDaily, []);

  const { services } = createFixture();
  const isValidation = (error: unknown) => error instanceof DomainError && error.code === "validation_failed";
  await assert.rejects(() => services.getVideoWindowsReach({ ...SYNC, windows: [{ videoId: "v", startDate: "2026-10-07", endDate: "2026-10-01" }] }), isValidation);
  await assert.rejects(() => services.getVideoWindowsReach({ ...SYNC, windows: [{ videoId: "v", startDate: "2026-02-30", endDate: "2026-03-01" }] }), isValidation);
  const spread = [
    { videoId: "v", startDate: "2025-01-01", endDate: "2025-01-07" },
    { videoId: "w", startDate: "2026-02-01", endDate: "2026-02-07" },
  ];
  await assert.rejects(() => services.getVideoWindowsReach({ ...SYNC, windows: spread }), isValidation, "402 days from first start to last end");
});

test("getChannelReach groupBy video_day is capped at 5000 rows and says so; an unknown groupBy value is rejected", async () => {
  const many: ReachRow[] = Array.from({ length: 5001 }, (_, i) => ({ date: "2026-10-01", videoId: `v${String(i).padStart(5, "0")}`, impressions: 1, ctr: null }));
  const { services } = createFixture({
    storedJob: { jobId: "job-1", jobCreatedAt: "2026-09-20T00:00:00Z" },
    coverage: { firstDate: "2026-10-01", lastDate: "2026-10-01", importedFiles: 1 },
    dailyRows: many,
  });
  const result = await services.getChannelReach({ ...SYNC, startDate: "2026-10-01", endDate: "2026-10-01", groupBy: "video_day" });
  assert.equal(result.videoDaily?.length, 5000);
  assert.equal(result.videoDailyTruncated, true);
  await assert.rejects(() => services.getChannelReach({ ...SYNC, startDate: "2026-10-01", endDate: "2026-10-01", groupBy: "video" as never }), (e: unknown) => e instanceof DomainError);
});


test("two automatic syncs of the same channel at once: the second is skipped as in progress, Google is called once", async () => {
  const { services, calls } = createFixture({ activeChannelId: "UC_X" });
  const [first, second] = await Promise.all([
    services.syncReachReports({ ...SYNC, onlyIfDue: true }),
    services.syncReachReports({ ...SYNC, onlyIfDue: true }),
  ]);
  assert.equal(first.skipped, false);
  assert.deepEqual(second, { skipped: true, reason: "in_progress" });
  assert.equal(calls.ensureJob, 1);
  // The guard is released afterwards: a later automatic sync runs again.
  assert.equal((await services.syncReachReports({ ...SYNC, onlyIfDue: true })).skipped, false);
});

// BL-288 (owner TG 5391/5394): the Reporting sync of every connected channel is the server's once-a-day job. Expected outcomes are
// written by hand from the requirement: a channel's type is due when its last attempt is older than the latest 06:00 UTC slot (the
// catch-up included), once more at 18:00 UTC when no new report day came; drafts are skipped; each channel uses its own connected
// user, through the same active-channel check; one channel failing never stops the others.
const userIds = (calls: Fixture["calls"]) =>
  calls.resolveArgs.map((a) => (a as { credentialRef: { userId: string } }).credentialRef.userId).sort();
const attemptAt = (iso: string, outcome: "ok" | "partial" | "failed" = "ok", failures: Array<Record<string, unknown>> = []) => ({
  attemptedAt: new Date(iso),
  outcome,
  error: outcome === "failed" ? "x" : null,
  filesListed: 1,
  filesImported: 1,
  failures: failures as Array<{ reportId: string; error: string }>,
});
const DRAFT = "ytmdraft-AAAAAAAAAAAAAAAAAAAAAA";

test("BL-288: the scheduled sync skips a draft channel before anything is recorded or any credential is used", async () => {
  const { services, calls } = createFixture({
    connections: [
      { channelId: DRAFT, connectedUserId: "uD" },
      { channelId: "UC_A", connectedUserId: "uA" },
    ],
    activeChannelByUser: { uA: "UC_A", uD: DRAFT },
    now: new Date("2026-10-03T06:01:00Z"),
  });
  const result = await services.syncScheduledReachReports();
  assert.deepEqual(result.channels, [
    { channelId: DRAFT, outcome: "skipped", reason: "draft" },
    { channelId: "UC_A", outcome: "synced", types: ["channel_reach_basic_a1"], filesImported: 0 },
  ]);
  assert.deepEqual(userIds(calls), ["uA"]);
  assert.equal(calls.attempts.some((a) => a.channelId === DRAFT), false);
  assert.equal(await createFixture({ connections: [{ channelId: DRAFT, connectedUserId: "uD" }] }).services.isAnyScheduledSyncDue(), false);
});

test("BL-288: a channel served since the 06:00 slot is not due -- no credential, no Google call; one checked before it is", async () => {
  const served = createFixture({
    connections: [{ channelId: "UC_A", connectedUserId: "uA" }],
    activeChannelByUser: { uA: "UC_A" },
    storedAttempt: attemptAt("2026-10-03T06:02:00Z"),
    newestReportDays: { before: "2026-09-30", overall: "2026-10-01" },
    now: new Date("2026-10-03T12:00:00Z"),
  });
  assert.equal(await served.services.isAnyScheduledSyncDue(), false);
  assert.deepEqual((await served.services.syncScheduledReachReports()).channels, [{ channelId: "UC_A", outcome: "skipped", reason: "not_due" }]);
  assert.equal(served.calls.resolve + served.calls.listReports + served.calls.ensureJob, 0);
  assert.equal(served.calls.attempts.length, 0);

  // The server was down at 06:00: the last attempt is from yesterday's retry, so the first tick at 20:00 catches up.
  const missed = createFixture({
    connections: [{ channelId: "UC_A", connectedUserId: "uA" }],
    activeChannelByUser: { uA: "UC_A" },
    storedAttempt: attemptAt("2026-10-02T18:00:30Z"),
    now: new Date("2026-10-03T20:00:00Z"),
  });
  assert.equal(await missed.services.isAnyScheduledSyncDue(), true);
  assert.equal((await missed.services.syncScheduledReachReports()).channels[0].outcome, "synced");
  assert.deepEqual(userIds(missed.calls), ["uA"]);
});

test("BL-288: the 18:00 retry runs only when the morning run brought no new report day", async () => {
  const base = {
    connections: [{ channelId: "UC_A", connectedUserId: "uA" }],
    activeChannelByUser: { uA: "UC_A" },
    storedAttempt: attemptAt("2026-10-03T06:01:00Z"),
    now: new Date("2026-10-03T18:01:00Z"),
  };
  const noNewDay = createFixture({ ...base, newestReportDays: { before: "2026-10-01", overall: "2026-10-01" } });
  assert.equal((await noNewDay.services.syncScheduledReachReports()).channels[0].outcome, "synced");
  const newDay = createFixture({ ...base, newestReportDays: { before: "2026-10-01", overall: "2026-10-02" } });
  assert.deepEqual((await newDay.services.syncScheduledReachReports()).channels, [{ channelId: "UC_A", outcome: "skipped", reason: "not_due" }]);
  // Before 18:00 the retry is not due yet, whatever the days say.
  const early = createFixture({ ...base, now: new Date("2026-10-03T17:59:00Z"), newestReportDays: { before: "2026-10-01", overall: "2026-10-01" } });
  assert.equal(await early.services.isAnyScheduledSyncDue(), false);
});

test("BL-288: a channel with no connected user, or whose user selected another channel, is recorded as not synced; the rest sync", async () => {
  const { services, calls } = createFixture({
    connections: [
      { channelId: "UC_GONE", connectedUserId: null },
      { channelId: "UC_A", connectedUserId: "uA" },
      { channelId: "UC_B", connectedUserId: "uB" },
    ],
    // uA switched to some other channel: uA's token is no longer UC_A's.
    activeChannelByUser: { uA: "UC_OTHER", uB: "UC_B" },
    now: new Date("2026-10-03T06:01:00Z"),
  });
  const result = await services.syncScheduledReachReports();
  assert.deepEqual(result.channels[0], { channelId: "UC_GONE", outcome: "skipped", reason: "no_connected_user" });
  assert.equal(result.channels[1].outcome, "failed");
  assert.equal((result.channels[1] as { code?: string }).code, "CHANNEL_NOT_ACTIVE");
  assert.equal(result.channels[2].outcome, "synced");
  assert.deepEqual(userIds(calls), ["uB"]);
  assert.match(calls.attempts.find((a) => a.channelId === "UC_GONE")?.error ?? "", /no Google account is connected/);
  assert.match(calls.attempts.find((a) => a.channelId === "UC_A")?.error ?? "", /another channel selected/);
});

test("BL-288: the stored job is reused (no jobs.list) and, after a clean sync, only files newer than the newest seen are listed", async () => {
  const { services, calls } = createFixture({
    storedJob: { jobId: "job-1", jobCreatedAt: "2026-10-01T21:05:54Z" },
    storedAttempt: attemptAt("2026-10-02T06:01:00Z", "ok"),
    newestSeenCreateTime: "2026-10-02T09:15:00Z",
  });
  await services.syncReachReports(SYNC);
  assert.equal(calls.ensureJob, 0);
  // Review of BL-288: listed from 3 days behind the newest seen file, so a file made listable late is still found.
  assert.deepEqual(calls.listReportsArgs, [{ jobId: "job-1", createdAfter: "2026-09-29T09:15:00.000Z" }]);
  // `lastCheckedAt` is still bumped (the status and the other computer read it).
  assert.equal(calls.upsertJob.length, 1);
});

test("BL-288: no cursor while a failed file is still to be retried, after a stopped sync, or with no stored job", async () => {
  const retriable = createFixture({
    storedJob: { jobId: "job-1", jobCreatedAt: null },
    storedAttempt: attemptAt("2026-10-02T06:01:00Z", "partial", [{ reportId: "r-old", error: "bad", attempts: 1, createTime: "2026-09-20T00:00:00Z", parseVersion: 2 }]),
    newestSeenCreateTime: "2026-10-02T09:15:00Z",
  });
  await retriable.services.syncReachReports(SYNC);
  assert.deepEqual(retriable.calls.listReportsArgs, [{ jobId: "job-1" }]);

  // A failure row from before BL-288 (no parse count, no createTime): listed in full so the file is found again.
  const legacy = createFixture({
    storedJob: { jobId: "job-1", jobCreatedAt: null },
    storedAttempt: attemptAt("2026-10-02T06:01:00Z", "partial", [{ reportId: "r-old", error: 'invalid likes value "-1"' }]),
    newestSeenCreateTime: "2026-10-02T09:15:00Z",
  });
  await legacy.services.syncReachReports(SYNC);
  assert.deepEqual(legacy.calls.listReportsArgs, [{ jobId: "job-1" }]);

  const stopped = createFixture({ storedJob: { jobId: "job-1", jobCreatedAt: null }, storedAttempt: attemptAt("2026-10-02T06:01:00Z", "failed"), newestSeenCreateTime: "2026-10-02T09:15:00Z" });
  await stopped.services.syncReachReports(SYNC);
  assert.deepEqual(stopped.calls.listReportsArgs, [{ jobId: "job-1" }]);

  // A "partial" row from the other computer carries no file list (BL-151 shares only the outcome): its failed files are unknown here.
  const peerPartial = createFixture({ storedJob: { jobId: "job-1", jobCreatedAt: null }, storedAttempt: attemptAt("2026-10-02T06:01:00Z", "partial"), newestSeenCreateTime: "2026-10-02T09:15:00Z" });
  await peerPartial.services.syncReachReports(SYNC);
  assert.deepEqual(peerPartial.calls.listReportsArgs, [{ jobId: "job-1" }]);

  const noJob = createFixture({ newestSeenCreateTime: "2026-10-02T09:15:00Z" });
  await noJob.services.syncReachReports(SYNC);
  assert.equal(noJob.calls.ensureJob, 1);
  assert.deepEqual(noJob.calls.listReportsArgs, [{ jobId: "job-1" }]);
});

test("BL-288: a stored job that Google no longer has falls back to jobs.list / create and a full listing", async () => {
  const { services, calls } = createFixture({
    storedJob: { jobId: "job-gone", jobCreatedAt: null },
    storedAttempt: attemptAt("2026-10-02T06:01:00Z", "ok"),
    newestSeenCreateTime: "2026-10-02T09:15:00Z",
    listReportsErrorForJob: { "job-gone": new DomainError({ code: "reporting_job_not_found", message: "gone" }) },
  });
  const result = await services.syncReachReports(SYNC);
  assert.equal(result.skipped, false);
  assert.equal(calls.ensureJob, 1);
  assert.deepEqual(calls.listReportsArgs, [{ jobId: "job-gone", createdAfter: "2026-09-29T09:15:00.000Z" }, { jobId: "job-1" }]);
  assert.equal((calls.upsertJob[0] as { jobId: string }).jobId, "job-1");
});

test("BL-288: another listing error of a stored job is not mistaken for a gone job (no create)", async () => {
  const { services, calls } = createFixture({
    storedJob: { jobId: "job-1", jobCreatedAt: null },
    listReportsErrorForJob: { "job-1": new Error("network down") },
  });
  await assert.rejects(() => services.syncReachReports(SYNC), /network down/);
  assert.equal(calls.ensureJob, 0);
});

// BL-288: a file that keeps failing to PARSE is downloaded at most MAX_FILE_PARSE_ATTEMPTS (3) times by the automatic sync; a download
// error does not count; a sync by hand tries again; a later successful parse clears it.
test("BL-288: a file failing to parse is counted, given up after 3 attempts, and no longer downloaded automatically", async () => {
  const malformed = new DomainError({ code: "reporting_report_malformed", message: "bad row" });
  const reports = [reportFile("r1", "2026-10-02T09:00:00Z", "2026-10-01")];
  const auto = { ...SYNC, onlyIfDue: true };
  const dueNow = new Date("2026-10-03T12:00:00Z");

  // Attempt 1: no history.
  const first = createFixture({ reports, files: { r1: malformed }, now: dueNow });
  await first.services.syncReachReports(auto);
  const after1 = first.calls.attempts.at(-1)!.failures;
  assert.equal(after1.length, 1);
  assert.equal(after1[0].attempts, 1);
  assert.equal(after1[0].givenUp, undefined);

  // Attempt 3 (two counted before): downloaded once more, then marked given up.
  const third = createFixture({
    reports,
    files: { r1: malformed },
    now: dueNow,
    storedAttempt: attemptAt("2026-10-02T00:00:00Z", "partial", [{ reportId: "r1", error: "bad row", attempts: 2, createTime: "2026-10-02T09:00:00Z", parseVersion: 2 }]),
  });
  await third.services.syncReachReports(auto);
  assert.equal(third.calls.downloaded.length, 1);
  const after3 = third.calls.attempts.at(-1)!.failures;
  assert.equal(after3[0].attempts, 3);
  assert.equal(after3[0].givenUp, true);

  // Attempt 4: not downloaded; still reported (the status shows it), and the sync is still "partial".
  const fourth = createFixture({
    reports,
    files: { r1: malformed },
    now: dueNow,
    storedAttempt: attemptAt("2026-10-02T00:00:00Z", "partial", after3 as Array<Record<string, unknown>>),
  });
  const result4 = await fourth.services.syncReachReports(auto);
  assert.equal(fourth.calls.downloaded.length, 0);
  assert.equal(result4.skipped === false && result4.filesGivenUp, 1);
  assert.equal(fourth.calls.attempts.at(-1)!.outcome, "partial");
  assert.equal(fourth.calls.attempts.at(-1)!.failures[0].reportId, "r1");
});

test("BL-288: a download error does not count toward the limit; a sync by hand and a newer parser retry a given-up file; success clears it", async () => {
  const reports = [reportFile("r1", "2026-10-02T09:00:00Z", "2026-10-01")];
  const givenUp = [{ reportId: "r1", error: "bad row", attempts: 3, createTime: "2026-10-02T09:00:00Z", parseVersion: 2, givenUp: true }];
  const now = new Date("2026-10-03T12:00:00Z");

  const network = createFixture({
    reports,
    files: { r1: new Error("socket hang up") },
    now,
    storedAttempt: attemptAt("2026-10-02T00:00:00Z", "partial", [{ reportId: "r1", error: "bad row", attempts: 2, createTime: "2026-10-02T09:00:00Z", parseVersion: 2 }]),
  });
  await network.services.syncReachReports({ ...SYNC, onlyIfDue: true });
  assert.equal(network.calls.attempts.at(-1)!.failures[0].attempts, 2);

  // By hand (no onlyIfDue): downloaded again; this time it parses, so the failure is gone.
  const manual = createFixture({ reports, files: { r1: csvFor("UC_X", ["2026-10-01,{c},vidA,10,0.1"]) }, now, storedAttempt: attemptAt("2026-10-02T00:00:00Z", "partial", givenUp) });
  await manual.services.syncReachReports(SYNC);
  assert.equal(manual.calls.downloaded.length, 1);
  assert.deepEqual(manual.calls.attempts.at(-1)!.failures, []);
  assert.equal(manual.calls.attempts.at(-1)!.outcome, "ok");

  // Given up under an older parser version: the automatic sync tries it again.
  const olderParser = createFixture({
    reports,
    files: { r1: csvFor("UC_X", ["2026-10-01,{c},vidA,10,0.1"]) },
    now,
    storedAttempt: attemptAt("2026-10-02T00:00:00Z", "partial", [{ ...givenUp[0], parseVersion: 1 }]),
  });
  await olderParser.services.syncReachReports({ ...SYNC, onlyIfDue: true });
  assert.equal(olderParser.calls.downloaded.length, 1);
});

test("BL-288: a stopped sync keeps the previous attempt's per-file counts", async () => {
  const counted = [{ reportId: "r1", error: "bad row", attempts: 3, createTime: "2026-10-02T09:00:00Z", parseVersion: 2, givenUp: true }];
  const { services, calls } = createFixture({ ensureJobError: new Error("toggle off"), storedAttempt: attemptAt("2026-10-02T00:00:00Z", "partial", counted) });
  await assert.rejects(() => services.syncReachReports(SYNC));
  assert.equal(calls.attempts.at(-1)!.outcome, "failed");
  assert.deepEqual(calls.attempts.at(-1)!.failures, counted);
});

// BL-288: the status names when the server's daily job next looks at Reach.
test("getReachStatus: the next update follows the server schedule (06:00 UTC, the 18:00 retry, or now when a slot is unserved)", async () => {
  const morning = attemptAt("2026-10-03T06:01:00Z");
  const noNewDay = await createFixture({ storedAttempt: morning, newestReportDays: { before: "2026-10-01", overall: "2026-10-01" }, now: new Date("2026-10-03T10:00:00Z") }).services.getReachStatus(SYNC);
  assert.equal(noNewDay.nextAutoCheckAt, "2026-10-03T18:00:00.000Z");
  const newDay = await createFixture({ storedAttempt: morning, newestReportDays: { before: "2026-10-01", overall: "2026-10-02" }, now: new Date("2026-10-03T10:00:00Z") }).services.getReachStatus(SYNC);
  assert.equal(newDay.nextAutoCheckAt, "2026-10-04T06:00:00.000Z");
  const unserved = await createFixture({ storedAttempt: attemptAt("2026-10-02T06:01:00Z"), now: new Date("2026-10-03T10:00:00Z") }).services.getReachStatus(SYNC);
  assert.equal(unserved.nextAutoCheckAt, "2026-10-03T10:00:00.000Z");
});

// Review of BL-288: the cursor keeps a 3-day margin; a file inside it that is already in the ledger is not downloaded again, a file
// inside it that is not (made listable late) is imported.
test("BL-288: inside the createdAfter margin a seen file is skipped and a late-listed one is imported", async () => {
  const { services, calls } = createFixture({
    storedJob: { jobId: "job-1", jobCreatedAt: null },
    storedAttempt: attemptAt("2026-10-02T06:01:00Z", "ok"),
    newestSeenCreateTime: "2026-10-02T09:15:00Z",
    seen: ["seen-1"],
    reports: [reportFile("seen-1", "2026-10-02T09:15:00Z", "2026-10-01"), reportFile("late-1", "2026-10-01T08:00:00Z", "2026-09-30")],
    files: { "late-1": csvFor("UC_X", ["2026-09-30,{c},vidA,5,0.1"]) },
  });
  const result = await services.syncReachReports(SYNC);
  assert.deepEqual(calls.listReportsArgs, [{ jobId: "job-1", createdAfter: "2026-09-29T09:15:00.000Z" }]);
  assert.equal(calls.downloaded.length, 1);
  assert.match(calls.downloaded[0], /late-1$/);
  assert.equal(result.skipped === false && result.filesImported, 1);
});

// Review of BL-288: a sync by hand and the server's scheduled run share one claim per channel, so they never download the same files
// side by side.
test("BL-288: a sync by hand while the scheduled run holds the channel is skipped as in progress, and the other way round", async () => {
  let open: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const { services } = createFixture({
    connections: [{ channelId: "UC_X", connectedUserId: "u1" }],
    activeChannelByUser: { u1: "UC_X" },
    now: new Date("2026-10-03T06:01:00Z"),
    listReportsGate: gate,
  });
  const scheduled = services.syncScheduledReachReports();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(await services.syncReachReports(SYNC), { skipped: true, reason: "in_progress" });
  open();
  assert.equal((await scheduled).channels[0].outcome, "synced");

  let openManual: () => void = () => undefined;
  const manualGate = new Promise<void>((resolve) => (openManual = resolve));
  const second = createFixture({
    connections: [{ channelId: "UC_X", connectedUserId: "u1" }],
    activeChannelByUser: { u1: "UC_X" },
    now: new Date("2026-10-03T06:01:00Z"),
    listReportsGate: manualGate,
  });
  const manual = second.services.syncReachReports(SYNC);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual((await second.services.syncScheduledReachReports()).channels, [{ channelId: "UC_X", outcome: "skipped", reason: "in_progress" }]);
  openManual();
  assert.equal((await manual).skipped, false);
});

// Review of BL-288: a scheduled run given up at the server's deadline frees its channels at once; a hung call no longer locks the
// channel out of every later run until a restart.
test("BL-288: an abandoned scheduled run frees its channel, so the next run syncs it", async () => {
  const hung = createFixture({
    connections: [{ channelId: "UC_X", connectedUserId: "u1" }],
    activeChannelByUser: { u1: "UC_X" },
    now: new Date("2026-10-03T06:01:00Z"),
    listReportsGate: new Promise<void>(() => undefined),
  });
  const abandon = new AbortController();
  void hung.services.syncScheduledReachReports({ signal: abandon.signal });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(await hung.services.syncReachReports(SYNC), { skipped: true, reason: "in_progress" }, "held while running");
  abandon.abort();
  const next = createFixture({ connections: [{ channelId: "UC_X", connectedUserId: "u1" }], activeChannelByUser: { u1: "UC_X" }, now: new Date("2026-10-03T06:01:00Z") });
  assert.equal((await next.services.syncScheduledReachReports()).channels[0].outcome, "synced");
});
