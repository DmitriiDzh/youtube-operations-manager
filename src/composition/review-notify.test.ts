import assert from "node:assert/strict";
import test from "node:test";
import type { PlanReviewActivity } from "@/lib/generation-plans";
import type { ClipReviewClip, ClipReviewsSnapshot, PackageReviewsSnapshot, PublishingPlansSnapshot, SharedPickAction, SharedPlan, SharedVerdict, StoryboardRecord } from "@/lib/sync-gateway";
import { renderDecisionNotice, reviewFileName } from "@/lib/review-notify";
import { clipNoticesOf, packageNoticesOf, planFeedOfActivity, planFeedOfPeerPlan, planFeedsOfOutgoing, slotNoticesOf, storyboardNoticesOf, templateNoticesOf } from "./review-notify";

// BL-248 (REVIEW_NOTIFY_PLAN.md §2): only the owner's decisions become notices -- never the Producer's withdrawal or submit, never
// the Operator's comments or replies. Expected values written out by hand from §2 / §4.

const CH = { channelId: "UCa2amtpeOmgP-HkiLKPm1gg", name: "Tropico Jazz" };
const SINCE = Date.parse("2026-11-08T00:00:00Z");

test("AC-RN-01/02: clips -- owner approved and returned give notices; the Producer's withdrawal and a pending clip give none", () => {
  const clip = (clipId: string) => ({ clipId, channelId: CH.channelId, sceneId: `scene ${clipId}`, clipPath: `03 Images/${clipId}.mp4`, note: "n", startSec: null, endSec: null, durationSeconds: 20, sizeBytes: 1, sha256: "x", submittedAt: "2026-11-08T08:00:00Z", submittedBy: "p", device: "Mac" });
  const snapshot: ClipReviewsSnapshot = {
    clips: { c1: clip("c1"), c2: clip("c2"), c3: clip("c3"), c4: clip("c4") },
    decisions: {
      d1: { id: "d1", clipId: "c1", kind: "returned", by: "owner", comment: "Темно", device: "Mac", at: "2026-11-08T09:30:00Z", attachments: [{ path: "99 Data Exchange/From YTM/clip-reviews/c1/d1/a.png", name: "a.png", mime: "image/png", size: 3, sha256: "s" }] },
      d2: { id: "d2", clipId: "c2", kind: "approved", by: "owner", comment: null, device: "Win", at: "2026-11-08T09:31:00Z" },
      d3: { id: "d3", clipId: "c3", kind: "withdrawn", by: "producer", comment: null, device: "Mac", at: "2026-11-08T09:32:00Z" },
      old: { id: "old", clipId: "c4", kind: "approved", by: "owner", comment: null, device: "Mac", at: "2026-11-07T23:59:59Z" },
    },
  };
  const notices = clipNoticesOf(CH, snapshot, SINCE);
  assert.deepEqual(notices.map((n) => [n.itemId, n.decisionId, n.status, n.comment, n.decidedOn]).sort(), [
    ["c1", "d1", "returned", "Темно", "Mac"],
    ["c2", "d2", "approved", null, "Win"],
  ]);
  const returned = notices.find((n) => n.decisionId === "d1")!;
  assert.deepEqual(returned.attachments, ["99 Data Exchange/From YTM/clip-reviews/c1/d1/a.png"]);
  assert.deepEqual(returned.context.slice(0, 2), [
    { label: "Scene", value: "scene c1" },
    { label: "Clip file", value: "03 Images/c1.mp4" },
  ]);
  assert.equal(returned.channelName, "Tropico Jazz");
  assert.equal(returned.ytmPlace, "Медиа → «Клипы»");
  assert.equal(returned.readTool, 'producer_clip_review_get {"channelId":"UCa2amtpeOmgP-HkiLKPm1gg","clipId":"c1"}');
});

// BL-280 (FO-REQ-0062 part B): a clip decision file says which bytes were decided -- the clip's SHA-256 and submit time as stored at
// submit; a stored clip without a hash leaves that line out (never guessed). The hash is the FIPS 180-2 vector of "abc", by hand.
test("BL-280: the clip decision file names the clip's SHA-256 and submit time; a stored clip without a hash leaves that line out", () => {
  const ABC_SHA256 = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  const CLIP_PATH = "03 Images/Scenes/bar/preview_v4.mp4";
  const NOW = "2026-11-28T12:00:00.000Z";
  const clip: ClipReviewClip = { clipId: "clip_434f", channelId: CH.channelId, sceneId: "bar", clipPath: CLIP_PATH, note: "v4", startSec: null, endSec: null, durationSeconds: 30, sizeBytes: 3, sha256: ABC_SHA256, submittedAt: NOW, submittedBy: "p", device: "Mac" };
  // A clip as an older document may carry it: no sha256.
  const oldClip = { clipId: "clip_old", channelId: CH.channelId, sceneId: "old", clipPath: "03 Images/old.mp4", note: "n", startSec: null, endSec: null, durationSeconds: 20, sizeBytes: 3, submittedAt: "2026-11-01T08:00:00.000Z", submittedBy: "p", device: "Mac" } as unknown as ClipReviewClip;
  const snapshot: ClipReviewsSnapshot = {
    clips: { clip_434f: clip, clip_old: oldClip },
    decisions: {
      cd_new: { id: "cd_new", clipId: "clip_434f", kind: "approved", by: "owner", comment: null, device: "Mac", at: "2026-11-28T13:00:00.000Z" },
      cd_old: { id: "cd_old", clipId: "clip_old", kind: "approved", by: "owner", comment: null, device: "Mac", at: "2026-11-28T13:01:00.000Z" },
    },
  };
  const notices = clipNoticesOf(CH, snapshot, Date.parse("2026-11-28T00:00:00Z"));
  const fresh = notices.find((n) => n.decisionId === "cd_new")!;
  assert.equal(fresh.itemId, "clip_434f");
  assert.deepEqual(fresh.context, [
    { label: "Scene", value: "bar" },
    { label: "Clip file", value: CLIP_PATH },
    { label: "Producer's note", value: "v4" },
    { label: "Clip SHA-256", value: ABC_SHA256 },
    { label: "Submitted at", value: NOW },
  ]);
  const old = notices.find((n) => n.decisionId === "cd_old")!;
  assert.equal(old.context.some((line) => line.label === "Clip SHA-256"), false);
  assert.deepEqual(old.context.find((line) => line.label === "Submitted at"), { label: "Submitted at", value: "2026-11-01T08:00:00.000Z" });
});

test("BL-280 (review): an approved clip whose stored record has no clipPath still renders its decision file, without a «Clip file» line", () => {
  const noPath = { clipId: "clip_nopath", channelId: CH.channelId, sceneId: "bar", note: "v1", startSec: null, endSec: null, durationSeconds: 20, sizeBytes: 3, sha256: "a".repeat(64), submittedAt: "2026-11-01T08:00:00.000Z", submittedBy: "p", device: "Mac" } as unknown as ClipReviewClip;
  const snapshot: ClipReviewsSnapshot = {
    clips: { clip_nopath: noPath },
    decisions: { cd_np: { id: "cd_np", clipId: "clip_nopath", kind: "approved", by: "owner", comment: null, device: "Mac", at: "2026-11-28T13:00:00.000Z" } },
  };
  const [notice] = clipNoticesOf(CH, snapshot, Date.parse("2026-11-28T00:00:00Z"));
  assert.equal(notice.decisionId, "cd_np");
  assert.equal(notice.context.some((line) => line.label === "Clip file"), false);
  const text = renderDecisionNotice(notice);
  assert.equal(text.includes("Clip file"), false);
  assert.ok(text.includes("a".repeat(64)));
});

// BL-293 (CLIP_REVIEWS_PLAN.md item 25, AC-LC-07): a clip decision with comments at moments lists them in the Inbox file as
// `- <seconds> s (<m:ss>): <text>`; a return whose comment is only those lines shows them once; a decision without them is unchanged.
test("AC-LC-07: the clip decision file lists the owner's comments at moments; one without them renders as before", () => {
  const clip: ClipReviewClip = { clipId: "clip_ep01", channelId: CH.channelId, sceneId: "EP-01 animatic", clipPath: "04 Videos/EP-01/animatic.mp4", note: "v3", startSec: null, endSec: null, durationSeconds: 1294.7, sizeBytes: 3, sha256: "a".repeat(64), submittedAt: "2026-12-07T08:00:00.000Z", submittedBy: "p", device: "Mac" };
  const snapshot: ClipReviewsSnapshot = {
    clips: { clip_ep01: clip },
    decisions: {
      cd_r: {
        id: "cd_r",
        clipId: "clip_ep01",
        kind: "returned",
        by: "owner",
        comment: "0:57 SC-06 cut earlier\n21:34 end card missing",
        device: "Mac",
        at: "2026-12-07T10:00:00.000Z",
        timedComments: [
          { atSeconds: 57, text: "SC-06 cut earlier", id: "cd_r.1" },
          { atSeconds: 1294, text: "end card missing", id: "cd_r.2" },
        ],
        commentGenerated: true,
      },
    },
  };
  const [notice] = clipNoticesOf(CH, snapshot, Date.parse("2026-12-07T00:00:00Z"));
  assert.deepEqual(notice.timedComments, [
    { atSeconds: 57, time: "0:57", text: "SC-06 cut earlier" },
    { atSeconds: 1294, time: "21:34", text: "end card missing" },
  ]);
  assert.equal(notice.comment, null, "the generated comment is not repeated");
  const text = renderDecisionNotice(notice);
  assert.ok(text.includes("## Timed comments"));
  assert.ok(text.includes("- 57 s (0:57): SC-06 cut earlier"));
  assert.ok(text.includes("- 1294 s (21:34): end card missing"));
  // Without comments at moments the notice has no such key and the file no such section.
  const plain: ClipReviewsSnapshot = { clips: { clip_ep01: clip }, decisions: { cd_a: { id: "cd_a", clipId: "clip_ep01", kind: "approved", by: "owner", comment: null, device: "Mac", at: "2026-12-07T10:00:00.000Z" } } };
  const [approved] = clipNoticesOf(CH, plain, Date.parse("2026-12-07T00:00:00Z"));
  assert.equal("timedComments" in approved, false);
  assert.equal(renderDecisionNotice(approved).includes("Timed comments"), false);
});

function storyboard(): StoryboardRecord {
  return {
    id: "sb_1",
    createdAt: "2026-11-01T00:00:00Z",
    createdBy: "operator",
    planId: null,
    video: "V62",
    versions: { "1": { number: 1, createdAt: "2026-11-01T00:00:00Z", title: "Бар ночью", loop: true, keyframes: [], segments: [], props: [], notes: null, contentHash: "h1" } },
    submissions: { "1": { at: "2026-11-08T01:00:00Z", contentHash: "h1" } },
    decisions: { d_1: { id: "d_1", kind: "changes_requested", versionNumber: 1, contentHash: "h1", by: "owner", device: "Mac", at: "2026-11-08T02:00:00Z", note: "Свет теплее" } },
    comments: {
      c_owner: {
        id: "c_owner",
        versionNumber: 1,
        target: { kind: "keyframe", keyframeId: "k1", region: { x: 0.5, y: 0.5, r: 0.1 } },
        author: "owner",
        device: "Mac",
        text: "Лампа",
        createdAt: "2026-11-08T02:01:00Z",
        state: "open",
        stateChangedAt: null,
        stateChangedBy: null,
        replies: { r_op: { id: "r_op", author: "operator", device: null, text: "Сделаю", createdAt: "2026-11-08T02:05:00Z" } },
      },
      c_op: {
        id: "c_op",
        versionNumber: 1,
        target: { kind: "storyboard" },
        author: "operator",
        device: null,
        text: "Вопрос",
        createdAt: "2026-11-08T02:02:00Z",
        state: "open",
        stateChangedAt: null,
        stateChangedBy: null,
        replies: { r_owner: { id: "r_owner", author: "owner", device: "Win", text: "Да", createdAt: "2026-11-08T02:06:00Z" } },
      },
    },
    renders: { rn_1: { id: "rn_1", versionNumber: 1, contentHash: "h1", file: "Sent to YTM/loop.mp4", sha256: "s", bytes: 1, picks: {}, notes: null, createdAt: "2026-11-08T03:00:00Z", device: null } },
    renderDecisions: { rd_1: { id: "rd_1", renderId: "rn_1", kind: "approved", by: "owner", device: "Mac", at: "2026-11-08T03:10:00Z", note: null } },
  };
}

test("AC-RN-03: storyboards -- the owner's decision, comment and reply, and his render verdict; the Operator's comment and reply never", () => {
  const notices = storyboardNoticesOf(CH, [storyboard()], SINCE);
  assert.deepEqual(notices.map((n) => [n.kind, n.decisionId, n.status, n.comment]).sort(), [
    ["render", "rd_1", "approved", null],
    ["storyboard", "c_owner", "commented", "Лампа"],
    ["storyboard", "d_1", "changes_requested", "Свет теплее"],
    ["storyboard", "r_owner", "replied", "Да"],
  ]);
  const comment = notices.find((n) => n.decisionId === "c_owner")!;
  assert.ok(comment.context.some((l) => l.label === "On" && l.value === "keyframe k1 (region x=0.5 y=0.5 r=0.1)"));
  assert.ok(comment.context.some((l) => l.label === "Storyboard" && l.value === "Бар ночью"));
  assert.ok(comment.context.some((l) => l.label === "Video" && l.value === "V62"));
  const reply = notices.find((n) => n.decisionId === "r_owner")!;
  assert.ok(reply.context.some((l) => l.label === "Reply to" && l.value === "operator's comment c_op: Вопрос"));
  assert.equal(reply.itemId, "sb_1");
  const render = notices.find((n) => n.kind === "render")!;
  assert.ok(render.context.some((l) => l.label === "File (in 99 Data Exchange)" && l.value === "Sent to YTM/loop.mp4"));
});

test("AC-RN-04: slots -- every owner decision with itemId <weekStart>_<slotId>", () => {
  const snapshot: PublishingPlansSnapshot = {
    plans: {},
    slots: {},
    decisions: {
      pd1: { id: "pd1", weekStart: "2026-11-09", slotId: "s3", kind: "vetoed", contentHash: "h", snapshot: { date: "2026-11-11", publishAt: "2026-11-11T18:00", lengthHint: null, note: null, timeZone: "Asia/Tokyo" }, by: "owner", device: "Mac", at: "2026-11-08T10:00:00Z" },
      pd2: { id: "pd2", weekStart: "2026-11-09", slotId: "s4", kind: "approved", contentHash: "h", snapshot: { date: "2026-11-12", publishAt: "2026-11-12T18:00", lengthHint: null, note: null, timeZone: "Asia/Tokyo" }, by: "owner", device: "Mac", at: "2026-11-07T10:00:00Z" },
    },
  };
  const notices = slotNoticesOf(CH, snapshot, SINCE);
  assert.deepEqual(notices.map((n) => [n.itemId, n.decisionId, n.status]), [["2026-11-09_s3", "pd1", "vetoed"]]);
  assert.ok(notices[0].context.some((l) => l.label === "Publish at" && l.value === "2026-11-11T18:00 (Asia/Tokyo)"));
});

test("BL-267 AC-WT-04: template decisions -- the owner's approve / reject / withdraw each give a notice; older ones none", () => {
  const version = (id: string, by: "owner" | "producer") => ({ id, format: "week-template/1" as const, days: { mon: [{ kind: "long" as const, hours: 3, publishTimeUtc: "15:00" }] }, horizonWeeks: 4, displayTimeZone: "Asia/Tokyo", contentHash: "h".repeat(64), by, device: "Mac", at: "2026-11-16T10:00:00Z", seq: 1 });
  const snapshot = {
    plans: {},
    slots: {},
    decisions: {},
    templateVersions: { tv1: version("tv1", "owner"), tv2: version("tv2", "producer") },
    templateDecisions: {
      a: { id: "a", versionId: "tv1", contentHash: "h".repeat(64), kind: "approved" as const, by: "owner" as const, device: "Mac", at: "2026-11-16T10:00:00Z", seq: 1 },
      r: { id: "r", versionId: "tv2", contentHash: "h".repeat(64), kind: "rejected" as const, by: "owner" as const, device: "Win", at: "2026-11-16T11:00:00Z", seq: 2 },
      w: { id: "w", versionId: "tv1", contentHash: "h".repeat(64), kind: "withdrawn" as const, by: "owner" as const, device: "Mac", at: "2026-11-16T12:00:00Z", seq: 3 },
      old: { id: "old", versionId: "tv1", contentHash: "h".repeat(64), kind: "approved" as const, by: "owner" as const, device: "Mac", at: "2026-11-07T00:00:00Z", seq: 0 },
    },
  } as unknown as PublishingPlansSnapshot;
  const notices = templateNoticesOf(CH, snapshot, SINCE);
  assert.deepEqual(notices.map((n) => [n.kind, n.itemId, n.decisionId, n.status, n.decidedOn]), [
    ["template", "tv1", "a", "approved", "Mac"],
    ["template", "tv2", "r", "rejected", "Win"],
    ["template", "tv1", "w", "withdrawn", "Mac"],
  ]);
  assert.ok(notices[0].context.some((l) => l.label === "Days (UTC)" && l.value === "mon long 3 h 15:00Z"));
  assert.ok(notices[1].context.some((l) => l.label === "Proposed by" && l.value === "producer"));
  assert.equal(notices[0].readTool, `producer_week_template_get {"channelId":"${CH.channelId}"}`);
  assert.match(reviewFileName("template", "tv1", "a"), /^REVIEW-DECISION-template-tv1-a/);
});

test("plans -- this computer's verdict history, picks and «ни один не подходит» with stable entry ids", () => {
  const activity: PlanReviewActivity = {
    planId: "plan-1",
    channelId: CH.channelId,
    title: "Stills",
    video: "V61",
    groupOf: { i1: "w1", i2: "w1" },
    history: [{ itemKey: "i1", attemptRef: "a1", result: "rejected", rating: 3, note: "Шум", device: "Mac", at: "2026-11-08T10:00:00Z", reasons: ["шум"], markers: [{ start: 0, end: null, note: "тут", region: { x: 0.1, y: 0.2, r: 0.05 } }] }],
    picks: [
      { itemKey: "i2", kind: "pick", attemptRef: "a2", active: true, note: null, device: "Win", at: "2026-11-08T10:01:00Z", covered: [] },
      { itemKey: "i3", kind: "none_fits", attemptRef: null, active: true, note: "Нет", device: "Win", at: "2026-11-08T10:02:00Z", covered: [] },
    ],
    waveFinishedAt: ["2026-11-08T10:02:00Z"],
  };
  const feed = planFeedOfActivity(activity, "Tropico Jazz");
  assert.deepEqual(
    feed.entries.map((e) => e.entryId),
    ["v|plan-1|i1|a1|2026-11-08T10:00:00Z|rejected", "p|plan-1|i2|a2|2026-11-08T10:01:00Z", "n|plan-1|i3|2026-11-08T10:02:00Z"]
  );
  assert.deepEqual(feed.entries[0].marks, [{ start: 0, end: null, note: "тут", region: { x: 0.1, y: 0.2, r: 0.05 } }]);
  assert.equal(feed.entries[0].groupId, "w1");
  assert.deepEqual(feed.waveFinishedAt, ["2026-11-08T10:02:00Z"]);
});

test("plans -- the other computer's report: history verdicts (with the current row's reasons and marks), picks, none fits, waves", () => {
  const row = (result: "accepted" | "rejected", at: string, reportedBy = "owner") => ({ stageId: "review", itemKey: "i1", attemptRef: "a1", result, reportedBy, note: null, rating: 6, reasons: ["цвет"], markers: [{ start: 1, end: 2, note: null }], auditionFile: null, checks: [], metrics: {}, referenceIds: [], at });
  const plan = {
    planId: "plan-w",
    title: "Win plan",
    channelId: CH.channelId,
    items: [{ itemKey: "i1", groupId: "g1", templateLabel: null, targetCount: 1, mode: "fixed" }],
    review: [
      {
        itemKey: "i1",
        groupId: "g1",
        attemptRef: "a1",
        jobId: null,
        seed: null,
        params: {},
        stages: [],
        verdict: row("accepted", "2026-11-08T11:00:00Z"),
        playable: true,
        jobOutput: null,
        history: [
          { result: "rejected", rating: 2, note: "old", device: "Win", at: "2026-11-07T11:00:00Z" },
          { result: "accepted", rating: 6, note: "ok", device: "Win", at: "2026-11-08T11:00:00Z" },
        ],
      },
    ],
    picks: [],
    noneFits: [{ itemKey: "i1", note: null, device: "Mac", at: "2026-11-08T11:05:00Z", attempts: 2 }],
    events: [{ at: "2026-11-08T11:00:01Z", kind: "group_reviewed", actor: "owner", details: {} }, { at: "2026-11-08T11:00:02Z", kind: "job_done", actor: "factory", details: {} }],
  } as unknown as SharedPlan;
  const feed = planFeedOfPeerPlan(plan, null, SINCE);
  assert.deepEqual(
    feed.entries.map((e) => e.entryId),
    ["v|plan-w|i1|a1|2026-11-08T11:00:00Z|accepted", "n|plan-w|i1|2026-11-08T11:05:00Z"]
  );
  assert.deepEqual(feed.entries[0].reasons, ["цвет"]);
  assert.deepEqual(feed.entries[0].marks, [{ start: 1, end: 2, note: null, region: null }]);
  assert.deepEqual(feed.waveFinishedAt, ["2026-11-08T11:00:01Z"]);
});

test("N1: this computer's sent verdict and pick actions give the ids the owning computer's report gives later", () => {
  const verdicts = [
    { verdictId: "vid00001", planId: "plan-w", ownerDeviceId: "win", itemKey: "i1", attemptRef: "a1", result: "accepted", rating: 6, reasons: ["цвет"], markers: [], note: "ok", at: "2026-11-08T11:00:00.321Z" },
    { verdictId: "vid00002", planId: "plan-unknown", ownerDeviceId: "win", itemKey: "i1", attemptRef: "a1", result: "accepted", rating: null, reasons: [], markers: [], note: null, at: "2026-11-08T11:00:00Z" },
  ] as SharedVerdict[];
  const picks = [
    { pickId: "pid00001", planId: "plan-w", ownerDeviceId: "win", itemKey: "i2", attemptRef: "a3", action: "pick", note: null, at: "2026-11-08T11:01:00Z" },
    { pickId: "pid00002", planId: "plan-w", ownerDeviceId: "win", itemKey: "i2", attemptRef: "a3", action: "unpick", note: null, at: "2026-11-08T11:02:00Z" },
  ] as SharedPickAction[];
  const plans = new Map([["plan-w", { channelId: CH.channelId, title: "Win plan", groupOf: new Map([["i1", "g1"]]) }]]);
  const feeds = planFeedsOfOutgoing({ verdicts, picks }, plans, new Map([[CH.channelId, CH.name]]), SINCE);
  assert.equal(feeds.length, 1, "a plan no report names waits");
  assert.deepEqual(feeds[0].entries.map((e) => e.entryId), ["v|plan-w|i1|a1|2026-11-08T11:00:00Z|accepted", "p|plan-w|i2|a3|2026-11-08T11:01:00Z"]);
  assert.equal(feeds[0].channelName, "Tropico Jazz");
  assert.equal(feeds[0].entries[0].groupId, "g1");
});

// BL-257 (PACKAGE_REVIEW_PLAN.md AC-PR-13; ADR 0070 §4): each owner decision on a final package gives ONE notice, named
// REVIEW-DECISION-package-<video>-<decisionId>.md; decisions before the window give none; a decision a later one overrides says so.
test("BL-257 AC-PR-13: package reviews -- one notice per owner decision, item = the video, the later decision counts", () => {
  const M = "a".repeat(64);
  const snapshot: PackageReviewsSnapshot = {
    exists: true,
    required: { value: true, updatedAt: "2026-11-15T08:00:00Z", by: "owner", device: "Mac" },
    decisions: {
      pr_old: { id: "pr_old", manifestSha256: M, video: "V9", thumbnailSha256: null, kind: "approved", comment: null, by: "owner", device: "Mac", at: "2026-11-07T10:00:00Z" },
      pr_1: { id: "pr_1", manifestSha256: M, video: "V11", thumbnailSha256: "1".repeat(64), kind: "returned", comment: "the intro is cut", by: "owner", device: "Mac", at: "2026-11-15T10:00:00Z" },
      pr_2: { id: "pr_2", manifestSha256: M, video: "V11", thumbnailSha256: "1".repeat(64), kind: "approved", comment: null, by: "owner", device: "Windows", at: "2026-11-15T11:00:00Z" },
    },
  };
  const notices = packageNoticesOf(CH, snapshot, SINCE);
  assert.deepEqual(notices.map((n) => [n.kind, n.itemId, n.decisionId, n.status, n.comment]), [
    ["package", "V11", "pr_1", "returned", "the intro is cut"],
    ["package", "V11", "pr_2", "approved", null],
  ]);
  assert.deepEqual(notices.map((n) => reviewFileName(n.kind, n.itemId, n.decisionId)), ["REVIEW-DECISION-package-V11-pr_1.md", "REVIEW-DECISION-package-V11-pr_2.md"]);
  assert.ok(notices[0].context.some((l) => l.label === "Counts" && l.value.includes("pr_2")), "the return was overridden by the later approval");
  assert.equal(notices[1].context.some((l) => l.label === "Counts"), false);
  assert.equal(notices[1].ytmPlace, "Медиа → «Видео на проверку»");
});

// BL-265 (MEDIA_GATE_PLAN.md AC-MG-07; ADR 0072 §2): a packaging comment wakes the Producer with exactly one file of its own; it never
// overrides an approval ("Counts: no" is never said of the approval because of it).
test("BL-265 AC-MG-07: a packaging comment gives exactly one notice (status packaging_comment); the approval before it still counts", () => {
  const M = "a".repeat(64);
  const snapshot: PackageReviewsSnapshot = {
    exists: true,
    required: { value: true, updatedAt: "2026-11-15T08:00:00Z", by: "owner", device: "Mac" },
    decisions: {
      pr_a: { id: "pr_a", manifestSha256: M, video: "V11", thumbnailSha256: null, kind: "approved", comment: null, by: "owner", device: "Mac", at: "2026-11-15T10:00:00Z", videoSha256: "e".repeat(64), videoSizeBytes: 1000 },
      pr_c: { id: "pr_c", manifestSha256: M, video: "V11", thumbnailSha256: null, kind: "packaging_comment", comment: "a shorter title", by: "owner", device: "Mac", at: "2026-11-15T11:00:00Z", videoSha256: "e".repeat(64), videoSizeBytes: 1000 },
    },
  };
  const notices = packageNoticesOf(CH, snapshot, SINCE);
  assert.deepEqual(notices.map((n) => [n.decisionId, n.status, n.comment]), [
    ["pr_a", "approved", null],
    ["pr_c", "packaging_comment", "a shorter title"],
  ]);
  assert.equal(notices.filter((n) => n.status === "packaging_comment").length, 1);
  assert.deepEqual(notices.map((n) => reviewFileName(n.kind, n.itemId, n.decisionId)), ["REVIEW-DECISION-package-V11-pr_a.md", "REVIEW-DECISION-package-V11-pr_c.md"]);
  assert.equal(notices[0].context.some((l) => l.label === "Counts"), false, "the comment does not override the approval");
});

// Independent review fix 4: "Counts" follows the gate's covering rule -- a later return of the same mp4 under a re-packaged manifest
// overrides an earlier approval made on another manifest of it.
test("BL-265 review fix 4: a later decision on the same mp4 (another manifest) makes the earlier one 'Counts: no'", () => {
  const media = { videoSha256: "e".repeat(64), videoSizeBytes: 1000 };
  const snapshot: PackageReviewsSnapshot = {
    exists: true,
    required: { value: true, updatedAt: "2026-11-15T08:00:00Z", by: "owner", device: "Mac" },
    decisions: {
      pr_a: { id: "pr_a", manifestSha256: "a".repeat(64), video: "V11", thumbnailSha256: null, kind: "approved", comment: null, by: "owner", device: "Mac", at: "2026-11-15T10:00:00Z", seq: 1, ...media },
      pr_r: { id: "pr_r", manifestSha256: "b".repeat(64), video: "V11", thumbnailSha256: null, kind: "returned", comment: "cut", by: "owner", device: "Mac", at: "2026-11-15T11:00:00Z", seq: 2, ...media },
    },
  };
  const notices = packageNoticesOf(CH, snapshot, SINCE);
  assert.ok(notices[0].context.some((l) => l.label === "Counts" && l.value.includes("pr_r")));
  assert.equal(notices[1].context.some((l) => l.label === "Counts"), false);
});

// Owner TG 4817 (PACKAGE_REVIEW_PLAN.md AC-TC-08): the Producer's notice of an approval or a return carries the owner's timed comments
// as seconds + m:ss + text (well-formed only, sorted by time); a decision without them, and a packaging comment, carry none.
test("AC-TC-08: package notices carry the timed comments of an approval or a return; none otherwise", () => {
  const M = "a".repeat(64);
  const base = { manifestSha256: M, video: "V11", thumbnailSha256: null, comment: null, by: "owner" as const, device: "Mac" };
  const snapshot: PackageReviewsSnapshot = {
    exists: true,
    required: { value: true, updatedAt: "2026-11-15T08:00:00Z", by: "owner", device: "Mac" },
    decisions: {
      pr_r: { ...base, id: "pr_r", kind: "returned", comment: "0:05 black frame", at: "2026-11-24T10:00:00Z", timedComments: [{ atSeconds: 65.5, text: "map is wrong" }, { atSeconds: 5, text: "black frame" }, { atSeconds: -3, text: "bad" }] },
      pr_a: { ...base, id: "pr_a", kind: "approved", at: "2026-11-24T11:00:00Z" },
      pr_c: { ...base, id: "pr_c", kind: "packaging_comment", comment: "title", at: "2026-11-24T12:00:00Z", timedComments: [{ atSeconds: 1, text: "x" }] },
    },
  };
  const notices = packageNoticesOf(CH, snapshot, SINCE);
  assert.deepEqual(notices.map((n) => [n.decisionId, n.timedComments]), [
    [
      "pr_r",
      [
        { atSeconds: 5, time: "0:05", text: "black frame" },
        { atSeconds: 65.5, time: "1:05", text: "map is wrong" },
      ],
    ],
    ["pr_a", undefined],
    ["pr_c", undefined],
  ]);
});

// Owner TG 4846 (AC-IS-07, AC-RN-16): each package notice carries the video's issues AS OF its own decision -- a later decision never
// changes an earlier file.
test("AC-IS-07: package notices carry the issues as of their own decision", () => {
  const M = "a".repeat(64);
  const base = { manifestSha256: M, video: "V11", thumbnailSha256: null, by: "owner" as const, device: "Mac" };
  const snapshot: PackageReviewsSnapshot = {
    exists: true,
    required: { value: true, updatedAt: "2026-11-15T08:00:00Z", by: "owner", device: "Mac" },
    decisions: {
      pr_1: { ...base, id: "pr_1", kind: "returned", comment: "0:03 black frame", at: "2026-11-24T10:00:00Z", seq: 1, timedComments: [{ atSeconds: 3, text: "black frame", id: "pr_1.1" }] },
      pr_2: { ...base, id: "pr_2", kind: "approved", comment: null, at: "2026-11-25T10:00:00Z", seq: 2, repliesSeen: [{ issueId: "pr_1.1", status: "fixed", text: "cut" }], issueActions: [{ issueId: "pr_1.1", kind: "resolved" }] },
    },
  };
  const notices = packageNoticesOf(CH, snapshot, SINCE);
  const of = (id: string) => notices.find((n) => n.decisionId === id)!.issues!;
  assert.deepEqual(of("pr_1").map((i) => [i.id, i.state, i.thread.length]), [["pr_1.1", "open", 1]]);
  assert.deepEqual(of("pr_2").map((i) => [i.id, i.state, i.thread.map((t) => t.by)]), [["pr_1.1", "resolved", ["owner", "agent", "owner"]]]);
});

// Owner TG 4836: an approval with a comment or timed comments is labelled as notes for the future (non-blocking); a plain approval is
// not. Review fix 7: a return whose comment is only its timed comments written out shows them once -- no fenced copy.
test("TG 4836 / review fix 7: approval notes are labelled; a generated return comment is not repeated", () => {
  const M = "a".repeat(64);
  const base = { manifestSha256: M, video: "V11", thumbnailSha256: null, by: "owner" as const, device: "Mac" };
  const snapshot: PackageReviewsSnapshot = {
    exists: true,
    required: { value: true, updatedAt: "2026-11-15T08:00:00Z", by: "owner", device: "Mac" },
    decisions: {
      pr_plain: { ...base, id: "pr_plain", kind: "approved", comment: null, at: "2026-11-24T09:00:00Z" },
      pr_notes: { ...base, id: "pr_notes", kind: "approved", comment: "next time a shorter intro", at: "2026-11-24T10:00:00Z" },
      pr_gen: { ...base, id: "pr_gen", kind: "returned", comment: "0:03 black frame", at: "2026-11-24T11:00:00Z", timedComments: [{ atSeconds: 3, text: "black frame" }] },
    },
  };
  const notices = packageNoticesOf(CH, snapshot, SINCE);
  const notes = (id: string) => notices.find((n) => n.decisionId === id)!.context.find((l) => l.label === "Notes")?.value ?? null;
  assert.equal(notes("pr_plain"), null);
  assert.ok(notes("pr_notes")?.startsWith("Одобрено с замечаниями на будущее"));
  assert.ok(notes("pr_notes")?.includes("non-blocking"));
  const gen = notices.find((n) => n.decisionId === "pr_gen")!;
  assert.equal(gen.comment, null);
  assert.deepEqual(gen.timedComments, [{ atSeconds: 3, time: "0:03", text: "black frame" }]);
  assert.ok(gen.context.some((l) => l.label === "Owner's comment"));
});
