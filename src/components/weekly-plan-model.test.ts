import assert from "node:assert/strict";
import test from "node:test";
import { applyDecisionAnswer, canApprove, datedByTemplate, changedField, channelZoneOf, createWeekLoader, scopedValue, weekIsZoneIndependent, weekScreenOf, type LoadedWeek, type PlanDto, currentWeekStart, deletedOnYoutube, duplicateWarningOf, stageOf, strayDateOf, lengthLabel, mondayOf, pipelineOf, replacedToPull, shiftWeek, slotsToApprove, splitVetoed, ownerReviewOf, tileCounts, wallParts, weekCoverageLine, weekFromSearch, zonedParts, type PlanSlotDto } from "./weekly-plan-model";

// BL-225 (WEEKLY_PUBLISHING_PLAN.md stage 1 item 6, AC-WP-15): the screen's pure rules. Values by hand: 2026-10-26 is a Monday,
// 2026-11-01 its Sunday; 18:00 in Tokyo is 09:00Z, which is 10:00 in Berlin (CET, UTC+1, after 25.10); 23:30Z on 31.10 is 08:30 on Sunday 1.11 in Tokyo.

const slot = (over: Partial<PlanSlotDto>): PlanSlotDto => ({
  slotId: "s",
  date: "2026-10-26",
  publishAt: "2026-10-26T18:00",
  publishAtUtc: "2026-10-26T09:00:00.000Z",
  lengthHint: null,
  note: null,
  contentHash: "h",
  approval: "needs_approval",
  approvedAt: null,
  changedAfterApproval: null,
  replaces: null,
  vetoed: null,
  status: "planned",
  statusCode: null,
  videoId: null,
  package: null,
  released: false,
  updatedAt: "2026-10-25T07:00:00Z",
  updatedBy: "factory",
  ...over,
});

test("AC-WP-15: weeks -- the Monday of any day, the arrows step seven days", () => {
  assert.equal(mondayOf("2026-10-26"), "2026-10-26");
  assert.equal(mondayOf("2026-11-01"), "2026-10-26");
  assert.equal(mondayOf("2026-10-25"), "2026-10-19");
  assert.equal(shiftWeek("2026-10-26", 1), "2026-11-02");
  assert.equal(shiftWeek("2026-10-26", -1), "2026-10-19");
});

// Owner TG 4784 (2026-11-23) replaced AC-WP-15's opening rule (the earliest week waiting for approval): the screen opens on the
// current week, in the channel's zone. Values by hand: 2026-11-23 and 2026-11-30 are Mondays; Berlin is UTC+1 in winter, Los Angeles
// UTC-8, Tokyo UTC+9; 2026-12-28 is the Monday of the week holding 31.12.2026 and 03.01.2027.
test("owner 4784: the screen opens on the current week -- the Monday of today in the channel's zone, across the Sunday/Monday line", () => {
  assert.equal(currentWeekStart("2026-11-29T23:30:00.000Z", "UTC"), "2026-11-23"); // Sunday 23:30 in UTC
  assert.equal(currentWeekStart("2026-11-29T22:30:00.000Z", "Europe/Berlin"), "2026-11-23"); // Sunday 23:30 in Berlin
  assert.equal(currentWeekStart("2026-11-29T23:30:00.000Z", "Europe/Berlin"), "2026-11-30"); // already Monday 00:30 in Berlin
  assert.equal(currentWeekStart("2026-11-30T05:00:00.000Z", "America/Los_Angeles"), "2026-11-23"); // still Sunday 21:00 there
  assert.equal(currentWeekStart("2026-11-29T14:30:00.000Z", "Asia/Tokyo"), "2026-11-23"); // Sunday 23:30 in Tokyo
  assert.equal(currentWeekStart("2026-11-29T15:30:00.000Z", "Asia/Tokyo"), "2026-11-30"); // Monday 00:30 in Tokyo
  assert.equal(currentWeekStart("2026-11-23T00:00:00.000Z", "UTC"), "2026-11-23"); // Monday 00:00 starts the week
  assert.equal(currentWeekStart("2026-12-31T12:00:00.000Z", "UTC"), "2026-12-28");
  assert.equal(currentWeekStart("2027-01-03T23:30:00.000Z", "UTC"), "2026-12-28"); // across the year
});

test("owner 4784: the channel's zone is the newest week's zone; no plan or an unusable zone gives none", () => {
  const p = (weekStart: string, timeZone: string) => ({ weekStart, timeZone });
  assert.equal(channelZoneOf([p("2026-11-16", "Asia/Tokyo"), p("2026-11-30", "Europe/Berlin"), p("2026-11-23", "UTC")]), "Europe/Berlin");
  assert.equal(channelZoneOf([]), null);
  assert.equal(channelZoneOf([p("2026-11-30", "Mars/Olympus"), p("2026-11-23", "UTC")]), null);
});

test("owner 4784: a deliberate link keeps its week -- only a real Monday as YYYY-MM-DD counts", () => {
  assert.equal(weekFromSearch("?week=2026-11-23"), "2026-11-23");
  assert.equal(weekFromSearch("?tab=x&week=2026-11-30"), "2026-11-30");
  assert.equal(weekFromSearch("?week=2026-11-24"), null); // a Tuesday
  assert.equal(weekFromSearch("?week=2026-02-30"), null); // no such day
  assert.equal(weekFromSearch("?week=23.11.2026"), null);
  assert.equal(weekFromSearch(""), null);
});

/** A promise the test settles by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("owner 4784: an older week's answer arriving after a newer one's is ignored, and the older read is aborted", async () => {
  const pending = new Map<string, ReturnType<typeof deferred<string>>>();
  const signals = new Map<string, AbortSignal>();
  const applied: string[] = [];
  const failed: string[] = [];
  const loader = createWeekLoader<string>({
    fetchWeek: (week, signal) => {
      const d = deferred<string>();
      pending.set(week, d);
      signals.set(week, signal);
      return d.promise;
    },
    apply: (week, answer) => applied.push(`${week}=${answer}`),
    fail: (week) => failed.push(week),
  });
  const a = loader.load("2026-11-23");
  const b = loader.load("2026-11-16");
  assert.equal(signals.get("2026-11-23")?.aborted, true);
  assert.equal(signals.get("2026-11-16")?.aborted, false);
  pending.get("2026-11-16")!.resolve("plan-16");
  await b;
  pending.get("2026-11-23")!.resolve("plan-23"); // the late, older answer (a server that ignored the abort)
  await a;
  assert.deepEqual(applied, ["2026-11-16=plan-16"]);
  assert.deepEqual(failed, []);
});

test("owner 4784: the minute's poll of the same week joins the read under way (a read slower than a minute still lands); fresh starts anew", async () => {
  const pending: Array<ReturnType<typeof deferred<string>>> = [];
  const signals: AbortSignal[] = [];
  const applied: string[] = [];
  const loader = createWeekLoader<string>({
    fetchWeek: (_week, signal) => {
      const d = deferred<string>();
      pending.push(d);
      signals.push(signal);
      return d.promise;
    },
    apply: (week, answer) => applied.push(`${week}=${answer}`),
    fail: () => undefined,
  });
  const first = loader.load("2026-11-23");
  const tick = loader.load("2026-11-23"); // the poll, while the first read is still under way
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(pending.length, 1, "no second request");
  assert.equal(signals[0].aborted, false, "the read under way is not aborted");
  pending[0].resolve("slow");
  await Promise.all([first, tick]);
  assert.deepEqual(applied, ["2026-11-23=slow"]);
  // After a move of this computer's, a fresh read replaces one under way (it may predate the move).
  const stale = loader.load("2026-11-23");
  const fresh = loader.load("2026-11-23", { fresh: true });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(pending.length, 3);
  assert.equal(signals[1].aborted, true);
  pending[2].resolve("after-move");
  pending[1].resolve("before-move");
  await Promise.all([stale, fresh]);
  assert.deepEqual(applied, ["2026-11-23=slow", "2026-11-23=after-move"]);
});

test("owner 4784: a stale failure is not shown; the newest read's failure is; nothing applies after cancel()", async () => {
  const pending = new Map<string, ReturnType<typeof deferred<string>>>();
  const applied: string[] = [];
  const failed: string[] = [];
  const loader = createWeekLoader<string>({
    fetchWeek: (week) => {
      const d = deferred<string>();
      pending.set(week, d);
      return d.promise;
    },
    apply: (week, answer) => applied.push(`${week}=${answer}`),
    fail: (week) => failed.push(week),
  });
  const a = loader.load("2026-11-09");
  const b = loader.load("2026-11-16");
  pending.get("2026-11-09")!.reject(new Error("404 of the older week"));
  await a;
  pending.get("2026-11-16")!.reject(new Error("network"));
  await b;
  assert.deepEqual(failed, ["2026-11-16"]);
  const c = loader.load("2026-11-23");
  loader.cancel();
  pending.get("2026-11-23")!.resolve("plan-23");
  await c;
  assert.deepEqual(applied, []);
  // The same week read again (the minute's poll) applies normally.
  const d = loader.load("2026-11-23");
  pending.get("2026-11-23")!.resolve("plan-23b");
  await d;
  assert.deepEqual(applied, ["2026-11-23=plan-23b"]);
});

test("AC-WP-15: «Одобрить неделю» covers the slots that wait -- never a vetoed, released or approved one", () => {
  const plan = {
    slots: [
      slot({ slotId: "a", contentHash: "ha" }),
      slot({ slotId: "b", approval: "approved" }),
      slot({ slotId: "c", vetoed: { at: "x", device: null } }),
      slot({ slotId: "d", released: true }),
      slot({ slotId: "e", contentHash: "he", changedAfterApproval: { previous: { date: "2026-10-26", publishAt: "2026-10-26T15:00", lengthHint: null, note: null, timeZone: "Asia/Tokyo" }, approvedAt: "x", changedAt: "y", changedBy: "worker" } }),
    ],
  };
  assert.deepEqual(slotsToApprove(plan), [{ slotId: "a", contentHash: "ha" }, { slotId: "e", contentHash: "he" }]);
});

test("AC-WP-15: the pipeline -- a planned slot lights План only; uploading has YouTube under way; failed marks YouTube; vetoed is a dash", () => {
  assert.deepEqual(pipelineOf(slot({}))!.map((s) => s.state), ["done", "todo", "todo", "todo", "todo"]);
  assert.deepEqual(pipelineOf(slot({ status: "packaged" }))!.map((s) => s.state), ["done", "done", "done", "todo", "todo"]);
  assert.deepEqual(pipelineOf(slot({ status: "uploading" }))!.map((s) => s.state), ["done", "done", "done", "active", "todo"]);
  assert.deepEqual(pipelineOf(slot({ status: "scheduled" }))!.map((s) => s.state), ["done", "done", "done", "done", "done"]);
  assert.deepEqual(pipelineOf(slot({ status: "failed" }))!.map((s) => s.state), ["done", "done", "done", "failed", "todo"]);
  assert.equal(pipelineOf(slot({ status: "vetoed" })), null);
  assert.deepEqual(tileCounts({ slots: [slot({ status: "packaged" }), slot({ status: "scheduled" }), slot({ status: "vetoed" }), slot({})] }), { packaged: 2, scheduled: 1 });
});

test("AC-WP-15: times -- the channel's wall time as stored, the owner's time in his zone", () => {
  assert.deepEqual(wallParts("2026-10-26T18:00"), { day: "26.10", time: "18:00", weekday: 0 });
  assert.deepEqual(zonedParts("2026-10-26T09:00:00.000Z", "Europe/Berlin"), { day: "26.10", time: "10:00", weekday: 0, ymd: "2026-10-26" });
  assert.deepEqual(zonedParts("2026-10-31T23:30:00.000Z", "Asia/Tokyo"), { day: "01.11", time: "08:30", weekday: 6, ymd: "2026-11-01" });
});

test("AC-WP-15: which field the agent changed after approval", () => {
  const previous = { date: "2026-10-26", publishAt: "2026-10-26T15:00", lengthHint: "≈ 3 ч", note: null, timeZone: "Asia/Tokyo" };
  const changed = (over: Partial<PlanSlotDto>) => slot({ lengthHint: "≈ 3 ч", changedAfterApproval: { previous, approvedAt: "a", changedAt: "b", changedBy: "worker" }, ...over });
  assert.equal(changedField(changed({ publishAt: "2026-10-26T18:00" }), "Asia/Tokyo"), "time");
  assert.equal(changedField(changed({ publishAt: "2026-10-26T15:00", lengthHint: "≈ 2 ч" }), "Asia/Tokyo"), "length");
  assert.equal(changedField(changed({ publishAt: "2026-10-26T15:00", note: "снег" }), "Asia/Tokyo"), "note");
  assert.equal(changedField(changed({ publishAt: "2026-10-26T15:00" }), "Asia/Seoul"), "zone");
  assert.equal(changedField(slot({}), "Asia/Tokyo"), null);
});

test("BL-225 stage 2: a package's length on the row -- whole hours from one hour, else minutes", () => {
  assert.deepEqual(lengthLabel(3 * 3600 + 600), { unit: "h", value: 3 });
  assert.deepEqual(lengthLabel(3599), { unit: "min", value: 60 });
  assert.deepEqual(lengthLabel(20), { unit: "min", value: 1 });
});

// BL-235 (owner msg 3806): «План недели» shows what YouTube has for the week next to the approvals -- the owner's example: «Закрыто 4
// из 7 · без видео: 6, 7, 8 нояб. · без переводов: …».
test("BL-235: the week's coverage line -- covered of 7, the days without a video, the days without translations with languages", () => {
  const line = weekCoverageLine({
    asOf: "2026-11-02T10:00:00.000Z",
    days: [
      { date: "2026-11-02", status: "covered", missingLanguages: [] },
      { date: "2026-11-03", status: "covered", missingLanguages: [] },
      { date: "2026-11-04", status: "covered", missingLanguages: [] },
      { date: "2026-11-05", status: "covered", missingLanguages: [] },
      { date: "2026-11-06", status: "gap", missingLanguages: [] },
      { date: "2026-11-07", status: "missing_translations", missingLanguages: ["es", "ja"] },
      { date: "2026-11-08", status: "gap", missingLanguages: [] },
    ],
    summary: { covered: 4, missingTranslations: 1, gaps: 2 },
  });
  assert.deepEqual(line, { covered: 4, total: 7, gaps: ["2026-11-06", "2026-11-08"], missing: [{ date: "2026-11-07", languages: ["es", "ja"] }] });
});

// BL-240 (WEEKLY_PUBLISHING_PLAN.md AC-WP-47): pulled slots are listed apart, in the plan's order, each keeping its number; the
// approval names the replaced slots it would pull (found, not pulled, not past; each once).
test("AC-WP-47: pulled slots split from the live ones in plan order, numbers kept", () => {
  const pulled = { at: "2026-10-25T08:00:00Z", device: "Mac" };
  const { live, vetoed } = splitVetoed([slot({ slotId: "a", vetoed: pulled }), slot({ slotId: "b" }), slot({ slotId: "c", vetoed: pulled }), slot({ slotId: "d" })]);
  assert.deepEqual(live.map((s) => [s.slot.slotId, s.number]), [["b", 2], ["d", 4]]);
  assert.deepEqual(vetoed.map((s) => [s.slot.slotId, s.number]), [["a", 1], ["c", 3]]);
});

test("AC-WP-47: approving names the replaced slots it would pull", () => {
  const target = (slotId: string, over: Partial<NonNullable<PlanSlotDto["replaces"]>> = {}) => ({ slotId, weekStart: "2026-10-26", publishAt: "2026-10-27T18:00", video: "V66", vetoed: false, released: false, found: true, ...over });
  const pulls = replacedToPull([
    slot({ slotId: "n1", replaces: target("o1") }),
    slot({ slotId: "n2", replaces: target("o1") }),
    slot({ slotId: "n3", replaces: target("o2", { vetoed: true }) }),
    slot({ slotId: "n4", replaces: target("o3", { released: true }) }),
    slot({ slotId: "n5", replaces: target("o4", { found: false }) }),
    slot({ slotId: "n6" }),
  ]);
  assert.deepEqual(pulls.map((r) => r.slotId), ["o1"]);
});

// BL-242 (WEEKLY_PUBLISHING_PLAN.md AC-WP-59; ADR 0062): in the `packaged` stage a slot waiting for its package has nothing to approve
// -- no approve button and not in «Одобрить все готовые»; the switch shows the stage the server names; a package changed after the
// approval is named as such.
test("AC-WP-59: a slot awaiting its package is never approvable and not in «Одобрить все готовые»", () => {
  const plan = {
    slots: [
      slot({ slotId: "a", contentHash: "ha", approval: "awaiting_package" }),
      slot({ slotId: "b", contentHash: "hb" }),
      slot({ slotId: "c", contentHash: "hc", approval: "awaiting_package", changedAfterApproval: { previous: { date: "2026-10-26", publishAt: "2026-10-26T18:00", lengthHint: null, note: null, timeZone: "Asia/Tokyo" }, approvedAt: "x", changedAt: "y", changedBy: "worker" } }),
    ],
  };
  assert.deepEqual(slotsToApprove(plan), [{ slotId: "b", contentHash: "hb" }]);
  assert.equal(canApprove(plan.slots[0]), false);
  assert.equal(canApprove(plan.slots[1]), true);
  assert.equal(canApprove(slot({ approval: "approved" })), false);
});

test("AC-WP-59: the switch shows the server's stage (an older server without one behaves as the slot stage)", () => {
  assert.equal(stageOf({ approvalStage: "packaged" }), "packaged");
  assert.equal(stageOf({ approvalStage: "slot" }), "slot");
  assert.equal(stageOf({}), "slot");
});

test("AC-WP-59: a package changed after the approval (same slot) is the field «package»; the slot's own fields still come first", () => {
  const previous = { date: "2026-10-26", publishAt: "2026-10-26T18:00", lengthHint: null, note: null, timeZone: "Asia/Tokyo", package: { video: "V64", manifestSha256: "a".repeat(64), videoId: null } };
  const pkg = { video: "V64", title: "T", durationSeconds: 1, languages: [], containsSyntheticMedia: false, thumbnailPath: null, testThumbnails: 0, problems: [], manifestSha256: "b".repeat(64) };
  const changed = (over: Partial<PlanSlotDto>) => slot({ changedAfterApproval: { previous, approvedAt: "a", changedAt: "b", changedBy: "worker" }, package: pkg, ...over });
  assert.equal(changedField(changed({}), "Asia/Tokyo"), "package");
  assert.equal(changedField(changed({ package: { ...pkg, manifestSha256: "a".repeat(64) } }), "Asia/Tokyo"), null, "the approved package");
  assert.equal(changedField(changed({ publishAt: "2026-10-26T19:00" }), "Asia/Tokyo"), "time");
});

test("AC-WP-59: the new texts exist in English and Russian", async () => {
  const en = (await import("@/lib/ui-text/locales/en/content")).content as Record<string, string>;
  const ru = (await import("@/lib/ui-text/locales/ru/content")).content as Record<string, string>;
  for (const key of ["weekPlan.stage.toggle", "weekPlan.stage.hintPackaged", "weekPlan.stage.hintSlot", "weekPlan.stage.failed", "weekPlan.awaitingPackage", "weekPlan.action.approveReady", "weekPlan.state.planned", "weekPlan.bar.waitingPackages", "weekPlan.changed.package", "weekPlan.error.notPackaged"]) {
    assert.ok(en[key] && ru[key] && en[key] !== ru[key], key);
  }
  assert.equal(ru["weekPlan.stage.toggle"], "Одобрять пустые слоты");
  assert.equal(ru["weekPlan.action.approveReady"], "Одобрить все готовые");
  // Review #3: each hint says the other setting's approvals do not carry over and come back when switched back.
  assert.match(en["weekPlan.stage.hintPackaged"], /do not count here; switching it back on brings them back/);
  assert.match(en["weekPlan.stage.hintSlot"], /do not count here; switching it back off brings them back/);
  assert.match(ru["weekPlan.stage.hintPackaged"], /не действуют; включите снова — вернутся/);
  assert.match(ru["weekPlan.stage.hintSlot"], /не действуют; выключите снова — вернутся/);
});

// BL-242 R3 (re-review): a slot not approved whose video still carries a date on YouTube shows it («на YouTube: …»), so the owner sees
// a date no approval counts for and moves it (approve) or removes it (veto). Approved or vetoed slots, or no date: nothing.
test("R3: the stray YouTube date is shown on a slot that needs approval or awaits its package", async () => {
  const at = "2026-10-27T09:00:00.000Z";
  assert.equal(strayDateOf(slot({ approval: "needs_approval", youtubePublishAt: at })), at);
  assert.equal(strayDateOf(slot({ approval: "awaiting_package", youtubePublishAt: at })), at);
  assert.equal(strayDateOf(slot({ approval: "approved", youtubePublishAt: at })), null);
  assert.equal(strayDateOf(slot({ approval: "needs_approval", youtubePublishAt: at, vetoed: { at: "x", device: null } })), null);
  assert.equal(strayDateOf(slot({ approval: "needs_approval", youtubePublishAt: null })), null);
  const en = (await import("@/lib/ui-text/locales/en/content")).content as Record<string, string>;
  const ru = (await import("@/lib/ui-text/locales/ru/content")).content as Record<string, string>;
  assert.equal(en["weekPlan.onYoutube"], "On YouTube: {at}");
  assert.equal(ru["weekPlan.onYoutube"], "на YouTube: {at}");
});

// BL-242 round 3 item 2: an approved slot whose video number another counting approval also names gets a warning line -- the uploads
// give it no date. Shown only for such a slot.
test("round 3: the duplicate video number warning is shown only on a flagged approved slot; texts in en and ru", async () => {
  assert.equal(duplicateWarningOf(slot({ approval: "approved", duplicateVideo: true })), true);
  assert.equal(duplicateWarningOf(slot({ approval: "approved", duplicateVideo: false })), false);
  assert.equal(duplicateWarningOf(slot({ approval: "approved" })), false);
  assert.equal(duplicateWarningOf(slot({ approval: "approved", duplicateVideo: true, vetoed: { at: "x", device: null } })), false);
  const en = (await import("@/lib/ui-text/locales/en/content")).content as Record<string, string>;
  const ru = (await import("@/lib/ui-text/locales/ru/content")).content as Record<string, string>;
  assert.equal(ru["weekPlan.duplicateVideo"], "Ещё один пакет с тем же номером — дата не ставится");
  assert.equal(en["weekPlan.duplicateVideo"], "Another package has the same video number — no date is set");
});

// BL-243 (WEEKLY_PUBLISHING_PLAN.md AC-WP-74): a slot whose only package names a video deleted on YouTube shows «Ролик удалён на
// YouTube», has no approve button and is not in «Одобрить все готовые»; any other failure keeps its code.
test("BL-243 AC-WP-74: the deleted slot is recognised, not approvable, not in the week's approval", () => {
  const deleted = slot({ slotId: "d", status: "failed", statusCode: "video_deleted_on_youtube", approval: "awaiting_package", videoId: "vid73", contentHash: "hd" });
  assert.equal(deletedOnYoutube(deleted), true);
  assert.equal(deletedOnYoutube(slot({ status: "failed", statusCode: "thumbnail_failed" })), false);
  assert.equal(deletedOnYoutube(slot({ status: "packaged", statusCode: "video_deleted_on_youtube" })), false);
  assert.equal(canApprove(deleted), false);
  assert.deepEqual(slotsToApprove({ slots: [deleted, slot({ slotId: "r", approval: "needs_approval", contentHash: "hr" })] }), [{ slotId: "r", contentHash: "hr" }]);
  assert.deepEqual(pipelineOf(deleted)?.map((step) => step.state), ["done", "done", "done", "failed", "todo"]);
});

// BL-257 (PACKAGE_REVIEW_PLAN.md AC-PR-14; ADR 0070): a slot whose package waits for the owner's package review says so, a returned
// one shows his comment; the review's codes are not counted as the factory's problems.
test("BL-257 AC-PR-14: the slot's package review state and the factory's problems without the review codes", () => {
  assert.deepEqual(ownerReviewOf(null), { review: null, comment: null, factoryProblems: [] });
  assert.deepEqual(ownerReviewOf({ problems: [] }), { review: null, comment: null, factoryProblems: [] });
  assert.deepEqual(ownerReviewOf({ problems: ["owner_review_pending"] }), { review: "pending", comment: null, factoryProblems: [] });
  assert.deepEqual(ownerReviewOf({ problems: ["owner_review_returned"], reviewComment: "redo the intro" }), { review: "returned", comment: "redo the intro", factoryProblems: [] });
  assert.deepEqual(ownerReviewOf({ problems: ["thumbnail_missing"] }), { review: null, comment: null, factoryProblems: ["thumbnail_missing"] });
});

test("BL-256: canRetime -- not vetoed, not released, at least 15 minutes away; weekDays Mon..Sun; parseClock 24 h HH:MM", async () => {
  const { canRetime, weekDays, parseClock } = await import("./weekly-plan-model");
  const now = Date.parse("2026-10-26T05:00:00Z");
  const base = { vetoed: null, released: false, publishAtUtc: "2026-10-26T05:15:00.000Z" };
  assert.equal(canRetime(base, now), true);
  assert.equal(canRetime({ ...base, publishAtUtc: "2026-10-26T05:14:00.000Z" }, now), false);
  assert.equal(canRetime({ ...base, released: true }, now), false);
  assert.equal(canRetime({ ...base, vetoed: { at: "2026-10-25T00:00:00Z", device: null } }, now), false);
  assert.deepEqual(weekDays("2026-10-26"), ["2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31", "2026-11-01"]);
  assert.equal(parseClock("17:30"), "17:30");
  assert.equal(parseClock(" 9:05 "), "09:05");
  assert.equal(parseClock("24:00"), null);
  assert.equal(parseClock("12.05"), null);
  assert.equal(parseClock("7:5"), null);
});

test("BL-256 review 1: canRetime counts the date on YouTube and the approved time an agent's change stands on", async () => {
  const { canRetime } = await import("./weekly-plan-model");
  const now = Date.parse("2026-10-26T05:50:00Z");
  const base = { vetoed: null, released: false, publishAtUtc: "2026-10-26T14:00:00.000Z" };
  assert.equal(canRetime(base, now), true);
  assert.equal(canRetime({ ...base, youtubePublishAt: "2026-10-26T06:00:00.000Z" }, now), false);
  // 15:00 in Tokyo (UTC+9) is 06:00Z: 10 minutes away.
  const changed = { previous: { date: "2026-10-26", publishAt: "2026-10-26T15:00", lengthHint: null, note: null, timeZone: "Asia/Tokyo" }, approvedAt: "2026-10-25T00:00:00Z", changedAt: "2026-10-25T01:00:00Z", changedBy: "worker" as const };
  assert.equal(canRetime({ ...base, changedAfterApproval: changed }, now), false);
  assert.equal(canRetime({ ...base, changedAfterApproval: { ...changed, previous: { ...changed.previous, publishAt: "2026-10-26T16:00" } } }, now), true);
});

// Owner TG 4784, independent review of the branch (items 1, 4, 5): the week view is tied to the channel, the two reads fail
// separately, and the opening week waits only where the zone decides it. Hand values: A and B are two channels' plans routes; both
// plans are for the Monday 2026-11-23.
const A = "/api/channels/UC_A/publishing-plans";
const B = "/api/channels/UC_B/publishing-plans";
const planFor = (weekStart: string, slotId: string): PlanDto => ({
  weekStart,
  weekEnd: "2026-11-29",
  timeZone: "UTC",
  state: "planned",
  counts: { slots: 1, approved: 0, needsApproval: 1, vetoed: 0 },
  firstRelease: null,
  createdAt: "2026-11-20T00:00:00Z",
  createdBy: "factory",
  updatedAt: "2026-11-20T00:00:00Z",
  updatedBy: "factory",
  slots: [slot({ slotId, date: weekStart })],
});

test("review 1: switching channels on the same Monday shows none of channel A's rows -- a skeleton until B's read lands", () => {
  const loadedA: LoadedWeek = { base: A, week: "2026-11-23", plan: planFor("2026-11-23", "a-slot"), coverage: null };
  const onA = weekScreenOf({ base: A, week: "2026-11-23", loaded: loadedA, weekError: null, listError: null });
  assert.equal(onA.shown?.slots[0].slotId, "a-slot");
  const onB = weekScreenOf({ base: B, week: "2026-11-23", loaded: loadedA, weekError: null, listError: null });
  assert.equal(onB.shown, null, "A's plan is not shown under B");
  assert.equal(onB.noPlan, false, "nor A's «no plan»");
  assert.equal(onB.loading, true, "the skeleton until B's read lands");
  const noneA: LoadedWeek = { base: A, week: "2026-11-23", plan: "none", coverage: null };
  assert.equal(weekScreenOf({ base: B, week: "2026-11-23", loaded: noneA, weekError: null, listError: null }).noPlan, false);
  const loadedB: LoadedWeek = { base: B, week: "2026-11-23", plan: planFor("2026-11-23", "b-slot"), coverage: null };
  const landed = weekScreenOf({ base: B, week: "2026-11-23", loaded: loadedB, weekError: null, listError: null });
  assert.equal(landed.shown?.slots[0].slotId, "b-slot");
  assert.equal(landed.loading, false);
  // The opening week not chosen yet (waiting for the zones): a skeleton, nothing else.
  const opening = weekScreenOf({ base: B, week: null, loaded: loadedB, weekError: null, listError: null });
  assert.equal(opening.loading, true);
  assert.equal(opening.shown, null);
  // The list, the zone and the template kept for A are not B's either.
  assert.equal(scopedValue({ base: A, value: "Asia/Tokyo" }, B), null);
  assert.equal(scopedValue({ base: B, value: "Asia/Tokyo" }, B), "Asia/Tokyo");
  assert.equal(scopedValue({ base: B, value: "x" }, null), null);
});

test("review 1: a late decision answer from channel A neither cancels B's read nor replaces B's plan", async () => {
  const pending: Array<ReturnType<typeof deferred<string>>> = [];
  const applied: string[] = [];
  const loaderB = createWeekLoader<string>({
    fetchWeek: () => {
      const d = deferred<string>();
      pending.push(d);
      return d.promise;
    },
    apply: (week, answer) => applied.push(`${week}=${answer}`),
    fail: () => undefined,
  });
  const readB = loaderB.load("2026-11-23");
  const decided: string[] = [];
  const answerFromA = planFor("2026-11-23", "a-slot");
  const took = applyDecisionAnswer({
    sentFor: A,
    current: { base: B, week: "2026-11-23" },
    plan: answerFromA,
    cancelReads: () => loaderB.cancel(),
    apply: (plan) => decided.push(plan.slots[0].slotId),
  });
  assert.equal(took, false);
  assert.equal(decided.length, 0, "A's plan is not applied under B");
  pending[0].resolve("plan-B");
  await readB;
  assert.deepEqual(applied, ["2026-11-23=plan-B"], "B's read was not cancelled and lands");
  // The same channel and the shown week: applied, and the read in flight is dropped for it.
  const readAgain = loaderB.load("2026-11-23", { fresh: true });
  assert.equal(applyDecisionAnswer({ sentFor: B, current: { base: B, week: "2026-11-23" }, plan: planFor("2026-11-23", "b-decided"), cancelReads: () => loaderB.cancel(), apply: (plan) => decided.push(plan.slots[0].slotId) }), true);
  pending[1].resolve("older-read");
  await readAgain;
  assert.deepEqual(decided, ["b-decided"]);
  assert.deepEqual(applied, ["2026-11-23=plan-B"], "the read the decision superseded is not applied");
  // The owner left the week before the answer came: nothing.
  assert.equal(applyDecisionAnswer({ sentFor: B, current: { base: B, week: "2026-11-30" }, plan: planFor("2026-11-23", "x"), cancelReads: () => assert.fail("no cancel"), apply: () => assert.fail("no apply") }), false);
});

test("review 4: the week read's failure and the list read's failure are separate -- neither read's success hides the other's failure", () => {
  const loaded: LoadedWeek = { base: A, week: "2026-11-23", plan: planFor("2026-11-23", "a-slot"), coverage: null };
  // The list read succeeded (no list error), the week read failed: the week's failure shows, no endless skeleton.
  const weekFailed = weekScreenOf({ base: A, week: "2026-11-30", loaded, weekError: { base: A, week: "2026-11-30", message: "week failed" }, listError: null });
  assert.equal(weekFailed.weekError, "week failed");
  assert.equal(weekFailed.listError, null);
  assert.equal(weekFailed.loading, false);
  // The week read succeeded, the list read failed: the plan shows and so does the list's failure.
  const listFailed = weekScreenOf({ base: A, week: "2026-11-23", loaded, weekError: null, listError: { base: A, value: "list failed" } });
  assert.equal(listFailed.shown?.slots[0].slotId, "a-slot");
  assert.equal(listFailed.listError, "list failed");
  assert.equal(listFailed.weekError, null);
  // A failure of another week or another channel is not this week's.
  assert.equal(weekScreenOf({ base: A, week: "2026-11-23", loaded, weekError: { base: A, week: "2026-11-30", message: "w" }, listError: null }).weekError, null);
  assert.equal(weekScreenOf({ base: B, week: "2026-11-30", loaded, weekError: { base: A, week: "2026-11-30", message: "w" }, listError: { base: A, value: "l" } }).weekError, null);
  assert.equal(weekScreenOf({ base: B, week: "2026-11-30", loaded, weekError: null, listError: { base: A, value: "l" } }).listError, null);
});

test("review 5: the opening week is the same Monday in every zone except near the Sunday/Monday boundary", () => {
  assert.equal(weekIsZoneIndependent("2026-11-25T12:00:00.000Z"), true); // Wednesday
  assert.equal(weekIsZoneIndependent("2026-11-29T09:59:00.000Z"), true); // 23:59 Sunday at UTC+14
  assert.equal(weekIsZoneIndependent("2026-11-29T10:00:00.000Z"), false); // 00:00 Monday at UTC+14, Saturday at UTC-12
  assert.equal(weekIsZoneIndependent("2026-11-29T23:00:00.000Z"), false);
  assert.equal(weekIsZoneIndependent("2026-11-30T11:59:00.000Z"), false); // 23:59 Sunday at UTC-12
  assert.equal(weekIsZoneIndependent("2026-11-30T12:00:00.000Z"), true); // 00:00 Monday at UTC-12
});

// Owner TG 2756 (via the Producer): «почему у тропико надо одобрять план если у нас работа по шаблону?» -- a slot the week template
// dates shows «По шаблону · загрузится сам», is never offered for approval and its YouTube date is not a stray one; a slot off the
// template still needs the owner. An older server sent `needs_approval` with `dating.source: "template"` for the same slot.
test("owner TG 2756: a template-dated slot reads «по шаблону», never «нужно одобрение»", async () => {
  const at = "2026-10-27T09:00:00.000Z";
  const byTemplate = slot({ approval: "approved_by_template", dating: { source: "template", state: "dated" }, youtubePublishAt: at });
  const older = slot({ approval: "needs_approval", dating: { source: "template", state: "will_date" } });
  const offTemplate = slot({ approval: "needs_approval", dating: { source: null, state: "off_template" }, youtubePublishAt: at });
  assert.equal(datedByTemplate(byTemplate), true);
  assert.equal(datedByTemplate(older), true);
  assert.equal(datedByTemplate(offTemplate), false);
  assert.equal(datedByTemplate(slot({ approval: "approved", dating: { source: "owner", state: "dated" } })), false, "the owner's own date");
  assert.equal(datedByTemplate({ ...byTemplate, vetoed: { at: "x", device: null } }), false, "vetoed");
  assert.equal(canApprove(byTemplate), false);
  assert.equal(canApprove(older), false);
  assert.equal(canApprove(offTemplate), true);
  assert.deepEqual(slotsToApprove({ slots: [byTemplate, older, { ...offTemplate, slotId: "x", contentHash: "hx" }] }), [{ slotId: "x", contentHash: "hx" }]);
  assert.equal(strayDateOf(byTemplate), null);
  assert.equal(strayDateOf(offTemplate), at);
  const en = (await import("@/lib/ui-text/locales/en/content")).content as Record<string, string>;
  const ru = (await import("@/lib/ui-text/locales/ru/content")).content as Record<string, string>;
  assert.equal(en["weekPlan.approvedByTemplate"], "By the week template · uploads by itself");
  assert.equal(ru["weekPlan.approvedByTemplate"], "По шаблону · загрузится сам");
});

// Review (should-fix): «по шаблону» only while the template dates the slot now or will. A foreign date keeps «на YouTube: …» (and
// its violet chip, drawn from dating.state); a released slot is not «по шаблону» either.
test("owner TG 2756 review: a template slot in foreign_date or released is not «по шаблону»", () => {
  const at = "2026-10-27T09:00:00.000Z";
  const foreign = slot({ approval: "needs_approval", dating: { source: "template", state: "foreign_date" }, youtubePublishAt: at });
  const released = slot({ approval: "needs_approval", released: true, dating: { source: "template", state: "released" } });
  assert.equal(datedByTemplate(foreign), false);
  assert.equal(strayDateOf(foreign), at);
  assert.equal(datedByTemplate(released), false);
  assert.equal(canApprove(released), false, "released");
  assert.equal(datedByTemplate(slot({ approval: "approved_by_template", dating: { source: "template", state: "will_date" } })), true);
});
