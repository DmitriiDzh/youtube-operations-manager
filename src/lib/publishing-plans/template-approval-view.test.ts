import assert from "node:assert/strict";
import test from "node:test";
import { createAutomergeCore, type DiscardedDocumentBackupStore, type DocumentByteStore } from "@/lib/sync-gateway/automerge-core";
import { createPublishingPlansCore, emptyDocument, type PublishingPlansDocument } from "@/lib/sync-gateway/publishing-plans";
import { createPublishingPlansService } from "./services";
import type { PlanMediaReview, PlanSlotProgress, PlanView } from "./contracts";

// Owner TG 2756 (via the Producer): «почему у тропико надо одобрять план если у нас работа по шаблону?» -- a slot the owner-approved
// week template dates (ADR 0073 §3: matches, package ready, media allowed) waits for nobody, so the plan read must not call it
// `needs_approval`; it reads `approved_by_template`. `approved` stays the owner's own approval (his explicit date). The date rule and
// the upload decision are unchanged. Values by hand: the plan zone is Asia/Tokyo (UTC+9); the template has a long entry Mon/Wed/Fri
// 15:00Z and a short entry daily 12:00Z; slot L (Tue 2026-11-24 00:00 JST = Mon 2026-11-23 15:00Z) is on the long Monday entry; slot X
// (Wed 2026-11-25 10:00 JST = 01:00Z) is on no entry. The clock stands at 2026-11-16 12:00Z, before every slot.

const CH = "UC_tropico";
const WEEK = "2026-11-23";
const SHA = (c: string) => c.repeat(64);
const TEMPLATE = {
  format: "week-template/1",
  channelId: CH,
  horizonWeeks: 2,
  days: Object.fromEntries(["mon", "tue", "wed", "thu", "fri", "sat", "sun"].map((d) => [d, [{ kind: "short", publishTimeUtc: "12:00" }, ...(["mon", "wed", "fri"].includes(d) ? [{ kind: "long", publishTimeUtc: "15:00" }] : [])]])),
};

function harness() {
  const bytes = new Map<string, Uint8Array>();
  const store: DocumentByteStore = { loadDocumentBytes: async (k) => bytes.get(k) ?? null, saveDocumentBytes: async (k, b) => void bytes.set(k, b) };
  const core = createPublishingPlansCore({ core: createAutomergeCore<PublishingPlansDocument>({ store, discardedBackupStore: { backup: async () => ({ path: "/b", capturedAt: "" }) } as DiscardedDocumentBackupStore, emptyDocument }), store });
  const progress = new Map<string, PlanSlotProgress>();
  const clock = { now: new Date("2026-11-16T12:00:00Z") };
  let n = 0;
  const service = createPublishingPlansService({
    store: core,
    isChannelConnected: async () => true,
    deviceLabel: async () => "Mac",
    now: () => clock.now,
    randomId: () => `id${++n}`,
    withLock: (fn) => fn(),
    audit: async () => undefined,
    progress: async (_c, _w, ids) => ({ progress: new Map([...progress].filter(([id]) => ids.includes(id))), packagesUnavailable: false }),
  });
  return { service, progress, clock };
}

/** A ready (not uploaded) package of `video`, 600 s (a long video); `review` the owner's media review. */
function pkg(video: string, review: PlanMediaReview, sha = "1"): PlanSlotProgress {
  const problems = review === "pending" ? ["owner_review_pending"] : [];
  return {
    status: problems.length > 0 ? "built" : "packaged",
    code: null,
    videoId: null,
    publishAt: null,
    package: { video, title: video, durationSeconds: 600, languages: [], containsSyntheticMedia: false, thumbnailPath: null, testThumbnails: 0, problems, manifestSha256: SHA(sha === "1" ? "a" : "b") },
    media: { videoSha256: SHA(sha), sizeBytes: 1000, review },
  };
}

const L = { slotId: "L", date: "2026-11-24", publishAt: "2026-11-24T00:00" };
const X = { slotId: "X", date: "2026-11-25", publishAt: "2026-11-25T10:00" };
const slotOf = (plan: PlanView, id: string) => plan.slots.find((s) => s.slotId === id)!;

async function setup(slots: Array<typeof L>) {
  const h = harness();
  await h.service.save({ channelId: CH, weekStart: WEEK, timeZone: "Asia/Tokyo", slots }, "factory");
  await h.service.templateOwnerSave(CH, { template: TEMPLATE }, "u1");
  return h;
}

const get = async (h: ReturnType<typeof harness>) => (await h.service.get({ channelId: CH, weekStart: WEEK })).plan;

test("a template-matched slot with a ready package reads approved_by_template, not needs_approval; the plan waits for nobody", async () => {
  const h = await setup([L]);
  h.progress.set("L", pkg("V111", "not_required"));
  const plan = await get(h);
  const view = slotOf(plan, "L");
  assert.equal(view.approval, "approved_by_template");
  assert.deepEqual([view.dating.source, view.dating.state], ["template", "will_date"]);
  assert.equal(view.approvedAt, null, "no owner approval");
  assert.deepEqual(plan.counts, { slots: 1, approved: 1, needsApproval: 0, vetoed: 0 });
  assert.equal(plan.state, "approved");
  // The list says the same.
  const listed = (await h.service.list({ channelId: CH })).plans[0];
  assert.deepEqual(listed.counts, { slots: 1, approved: 1, needsApproval: 0, vetoed: 0 });
});

test("the upload decision of a template-dated slot is unchanged: approved by the template at the slot's instant", async () => {
  const h = await setup([L]);
  h.progress.set("L", pkg("V111", "not_required"));
  assert.deepEqual((await h.service.slotDecisions(CH)).get("L"), {
    kind: "approved",
    publishAt: "2026-11-23T15:00:00.000Z",
    package: { video: "V111", manifestSha256: SHA("a"), videoId: null },
    source: "template",
    media: { video: "V111", videoSha256: SHA("1"), sizeBytes: 1000 },
  });
});

test("a ready slot off the template still needs the owner; the counts stay consistent beside a template-dated one", async () => {
  const h = await setup([L, X]);
  h.progress.set("L", pkg("V111", "not_required"));
  h.progress.set("X", pkg("V112", "not_required", "2"));
  const plan = await get(h);
  assert.equal(slotOf(plan, "L").approval, "approved_by_template");
  const x = slotOf(plan, "X");
  assert.deepEqual([x.approval, x.dating.source, x.dating.state], ["needs_approval", null, "off_template"]);
  assert.deepEqual(plan.counts, { slots: 2, approved: 1, needsApproval: 1, vetoed: 0 });
  assert.equal(plan.state, "awaiting_approval");
  assert.equal((await h.service.slotDecisions(CH)).get("X")?.kind, "pending");
});

test("a template-matched slot whose media the owner has not approved yet still waits for him (awaiting_media_review, not approved_by_template)", async () => {
  const h = await setup([L]);
  h.progress.set("L", pkg("V111", "pending"));
  const plan = await get(h);
  const view = slotOf(plan, "L");
  assert.notEqual(view.approval, "approved_by_template");
  assert.notEqual(view.approval, "approved");
  assert.deepEqual([view.dating.source, view.dating.state], [null, "awaiting_media_review"]);
  assert.deepEqual(plan.counts, { slots: 1, approved: 0, needsApproval: 1, vetoed: 0 });
});

test("the owner's explicit date on a template slot still wins and reads approved (source owner); revoking returns it to the template", async () => {
  const h = await setup([L]);
  h.progress.set("L", pkg("V111", "not_required"));
  const shown = slotOf(await get(h), "L");
  await h.service.decide(CH, WEEK, { action: "approve", slots: [{ slotId: "L", contentHash: shown.contentHash }] }, "u1");
  let view = slotOf(await get(h), "L");
  assert.deepEqual([view.approval, view.dating.source], ["approved", "owner"]);
  const decision = (await h.service.slotDecisions(CH)).get("L");
  assert.equal(decision?.kind === "approved" ? decision.source : decision?.kind, "owner");
  await h.service.decide(CH, WEEK, { action: "revoke", slots: [{ slotId: "L", contentHash: view.contentHash }] }, "u1");
  view = slotOf(await get(h), "L");
  assert.deepEqual([view.approval, view.dating.source], ["approved_by_template", "template"]);
});

test("a vetoed template slot is neither approved_by_template nor counted as approved", async () => {
  const h = await setup([L]);
  h.progress.set("L", pkg("V111", "not_required"));
  await h.service.decide(CH, WEEK, { action: "veto", slots: [{ slotId: "L" }] }, "u1");
  const plan = await get(h);
  const view = slotOf(plan, "L");
  assert.notEqual(view.approval, "approved_by_template");
  assert.equal(view.status, "vetoed");
  assert.deepEqual(plan.counts, { slots: 1, approved: 0, needsApproval: 0, vetoed: 1 });
});

// Review (should-fix): approved_by_template only while the template dates the slot now or will (`dated` / `will_date`). A video
// carrying a date set elsewhere (`foreign_date`, e.g. in Studio) keeps it until an explicit move, and a released slot is history:
// both keep their earlier value.
test("a template slot whose video carries a foreign date keeps its earlier approval value (not approved_by_template)", async () => {
  const h = await setup([L]);
  h.progress.set("L", { ...pkg("V111", "not_required"), foreignPublishAt: "2026-11-23T18:00:00.000Z" });
  const view = slotOf(await get(h), "L");
  assert.deepEqual([view.dating.source, view.dating.state], ["template", "foreign_date"]);
  assert.equal(view.approval, "needs_approval");
  assert.equal(view.foreignPublishAt, "2026-11-23T18:00:00.000Z");
});

test("a released template slot keeps its earlier approval value (not approved_by_template)", async () => {
  const h = await setup([L]);
  h.progress.set("L", pkg("V111", "not_required"));
  h.clock.now = new Date("2026-11-23T15:01:00Z"); // one minute past the slot's instant (2026-11-23 15:00Z)
  const view = slotOf(await get(h), "L");
  assert.equal(view.released, true);
  assert.deepEqual([view.dating.source, view.dating.state], ["template", "released"]);
  assert.equal(view.approval, "needs_approval");
});

test("revoke on an approved_by_template slot is refused: there is no owner approval to revoke", async () => {
  const h = await setup([L]);
  h.progress.set("L", pkg("V111", "not_required"));
  const shown = slotOf(await get(h), "L");
  assert.equal(shown.approval, "approved_by_template");
  await assert.rejects(
    () => h.service.decide(CH, WEEK, { action: "revoke", slots: [{ slotId: "L", contentHash: shown.contentHash }] }, "u1"),
    (error: unknown) => (error as { code?: string }).code === "publishing_plan_changed"
  );
  assert.equal(slotOf(await get(h), "L").approval, "approved_by_template");
});
