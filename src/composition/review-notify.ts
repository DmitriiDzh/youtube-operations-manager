import { createChannelConnectionsCore } from "@/lib/channel-connections";
import { createChannelWorkspacesCore } from "@/lib/channel-workspaces";
import { clipSourceOf, decidingRecordOf, wellFormedAttachments } from "@/lib/clip-reviews";
import { commentIsTimedText as commentIsClipTimedText, timedCommentsReadout as clipTimedReadout, wellFormedTimedComments as wellFormedClipTimed } from "@/lib/timed-comments";
import { listActiveDraftChannelsOrNone } from "@/lib/draft-channels/active";
import { decidingImageRecordOf } from "@/lib/image-reviews";
import { decidingSceneRecord } from "@/lib/script-reviews";
import { decidingCastingRecord, roundOf, variantLetter } from "@/lib/voice-castings";
import { commentIsTimedText, decisionsOfVideo, issuesOf, issuesReadout, ownerReviewStateOf, standingDecision, timedCommentsReadout, wellFormedTimedComments } from "@/lib/package-reviews";
import {
  deleteReviewNotifyLedgerBefore,
  getReviewNotifySettingsJson,
  getReviewNotifyStateJson,
  insertReviewNotifyLedgerEntries,
  listReviewNotifyLedgerKeys,
  setReviewNotifySettingsJson,
  setReviewNotifyStateJson,
} from "@/lib/db";
import { stat } from "node:fs/promises";
import path from "node:path";
import { listOutgoingPlanReviewActions, listPlanReviewActivity, type PlanReviewActivity } from "@/lib/generation-plans";
import { getProductionAppPaths } from "@/lib/platform-paths/runtime";
import {
  createInboxWriter,
  createReviewNotify,
  defaultInboxOf,
  isDirectory,
  planNoneFitsEntryId,
  planPickEntryId,
  planVerdictEntryId,
  producerFolderOf,
  sweepInboxTemp,
  workspaceRootOf,
  type PlanEntryMark,
  type PlanReviewEntry,
  type PlanReviewFeed,
  type ReviewDecisionNotice,
  type ReviewNoticeLine,
  type ReviewNotify,
} from "@/lib/review-notify";
import { createDefaultLogger } from "@/lib/shared-logger";
import { latestVersion } from "@/lib/storyboards";
import {
  createClipReviewsCoreForProduction,
  createGenerationPlansShareCoreForProduction,
  createImageReviewsCoreForProduction,
  createScriptReviewsCoreForProduction,
  type ScriptReviewsSnapshot,
  createVoiceCastingsCoreForProduction,
  VOICE_CASTING_OWNER_KINDS,
  type VoiceCastingsSnapshot,
  IMAGE_REVIEW_APPROVED_KINDS,
  IMAGE_REVIEW_OWNER_KINDS,
  type ImageReviewDecision,
  type ImageReviewImage,
  type ImageReviewsSnapshot,
  createPackageReviewsCoreForProduction,
  createPublishingPlansCoreForProduction,
  createStoryboardsCoreForProduction,
  type ClipReviewsSnapshot,
  type PackageReviewsSnapshot,
  type PublishingPlansSnapshot,
  type SharedPickAction,
  type SharedPlan,
  type SharedVerdict,
  type StoryboardCommentTarget,
  type StoryboardRecord,
} from "@/lib/sync-gateway";

/**
 * BL-248 (ADR 0066, docs/roadmap/plans/REVIEW_NOTIFY_PLAN.md): the review-notify writer composed at the app layer (AGENTS.md §M) --
 * its sources are the feature modules' documents and plans, read here; review-notify itself imports none of them. The mappers
 * below are pure (exported for their test): only the OWNER's decisions become notices.
 */

type Channel = { channelId: string; name: string | null };

const after = (iso: string, sinceMs: number) => {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms >= sinceMs;
};
const json = (value: Record<string, string>) => JSON.stringify(value);

// --- clips -----------------------------------------------------------------------------------------------------------------

/**
 * BL-280 (FO-REQ-0062 B): the submitted file's SHA-256 and submit time, so the decision file alone says which bytes were decided
 * (the clip's id is the file's own name). A field the stored clip does not carry is left out, never guessed.
 */
/** BL-280 (review): the path from the stored clip; a clip without one (read without a schema) leaves the line out -- rendering
 *  an undefined value would throw and the Producer would get no file. */
function clipFileLine(clip: ClipReviewsSnapshot["clips"][string]): ReviewNoticeLine[] {
  const file = clipSourceOf(clip).file;
  return file !== null ? [{ label: "Clip file", value: file }] : [];
}

function clipSourceLines(clip: ClipReviewsSnapshot["clips"][string]): ReviewNoticeLine[] {
  const source = clipSourceOf(clip);
  return [
    ...(source.sha256 !== null ? [{ label: "Clip SHA-256", value: source.sha256 }] : []),
    ...(source.submittedAt !== null ? [{ label: "Submitted at", value: source.submittedAt }] : []),
  ];
}

/** REVIEW_NOTIFY_PLAN.md §2: an owner `approved` / `returned` record; never the Producer's withdrawal or a submit. */
export function clipNoticesOf(channel: Channel, snapshot: ClipReviewsSnapshot, sinceMs: number): ReviewDecisionNotice[] {
  const all = Object.values(snapshot.decisions);
  const out: ReviewDecisionNotice[] = [];
  for (const decision of all) {
    if (decision.by !== "owner" || (decision.kind !== "approved" && decision.kind !== "returned") || !after(decision.at, sinceMs)) continue;
    const clip = snapshot.clips[decision.clipId];
    const deciding = decidingRecordOf(decision.clipId, all);
    // BL-293 (AC-LC-07): the owner's comments at moments of the clip; a return whose comment is only them written out shows them once.
    const timed = clipTimedReadout(wellFormedClipTimed(decision.timedComments));
    const generated = decision.commentGenerated === true || commentIsClipTimedText(decision.comment, timed);
    const context = [
      ...(clip ? [{ label: "Scene", value: clip.sceneId }, ...clipFileLine(clip), { label: "Producer's note", value: clip.note }, ...clipSourceLines(clip)] : []),
      ...(generated ? [{ label: "Owner's comment", value: "none of its own -- what to change is the timed comments below" }] : []),
      ...(deciding && deciding.id !== decision.id ? [{ label: "Counts", value: `no: an earlier owner decision (${deciding.id}) decides this clip` }] : []),
    ];
    out.push({
      kind: "clip",
      channelId: channel.channelId,
      channelName: channel.name,
      itemId: decision.clipId,
      decisionId: decision.id,
      status: decision.kind,
      comment: generated ? null : decision.comment,
      decidedAt: decision.at,
      decidedOn: decision.device,
      context,
      attachments: wellFormedAttachments(decision.attachments).map((a) => a.path),
      ytmPlace: "Медиа → «Клипы»",
      readTool: `producer_clip_review_get ${json({ channelId: channel.channelId, clipId: decision.clipId })}`,
      ...(timed.length > 0 ? { timedComments: timed } : {}),
    });
  }
  return out;
}

// --- master still images (BL-272, ADR 0076) ---------------------------------------------------------------------------------

const IMAGE_NEXT: Record<string, string> = {
  approved: "the image is approved: make the clip from exactly this file (producer_clip_review_submit with approvedImageId)",
  approved_with_note: "the image is approved WITH this note: apply the note, then make the clip (approvedImageId may name this image)",
  returned: "the image is returned: rework it as the comment says and submit the new file (same sceneId)",
};

/** The Inbox status of the notice that an approval the Producer was told about no longer counts (review: BL-272 item 2). */
export const IMAGE_APPROVAL_OVERTURNED = "approval_overturned";

const decisionText = (d: ImageReviewDecision) => `${d.id} (${d.kind}, ${d.at}${d.device ? `, on ${d.device}` : ""})`;

/**
 * An owner `approved` / `approved_with_note` / `returned` record of an image; never the Producer's withdrawal or a submit. Review
 * (BL-272 item 2): when the deciding record is an owner RETURN and the document also holds a LATER owner approval (the two computers
 * answered offline; the earlier return decides, ADR 0061 §5), the Producer gets one more notice per such approval
 * (`approval_overturned`, its own id `<approvalId>-overturned-by-<returnId>`, dated as the approval so it is in the window exactly when
 * that approval's notice was): the approval does not count and a clip made from the image shows its source as returned. It is written
 * whichever record reached this computer first (the writer cannot know which notice the Producer read first).
 */
export function imageNoticesOf(channel: Channel, snapshot: ImageReviewsSnapshot, sinceMs: number): ReviewDecisionNotice[] {
  const all = Object.values(snapshot.decisions);
  const out: ReviewDecisionNotice[] = [];
  const imageContext = (image: ImageReviewImage | undefined) =>
    image
      ? [
          { label: "Scene", value: image.sceneId },
          { label: "Image file", value: image.imagePath },
          { label: "Image sha256", value: `${image.sha256} (${image.width}×${image.height}, ${image.sizeBytes} bytes)` },
          ...(image.batchId ? [{ label: "Batch", value: image.batchId }] : []),
          ...(image.note ? [{ label: "Producer's note", value: image.note }] : []),
        ]
      : [];
  /** The owner's approvals of the image that a deciding RETURN overrides (made later, so they do not count). */
  const overturnedBy = (deciding: ImageReviewDecision | null) =>
    deciding && deciding.by === "owner" && deciding.kind === "returned"
      ? all.filter((d) => d.imageId === deciding.imageId && d.id !== deciding.id && d.by === "owner" && IMAGE_REVIEW_APPROVED_KINDS.includes(d.kind))
      : [];
  for (const decision of all) {
    if (decision.by !== "owner" || !IMAGE_REVIEW_OWNER_KINDS.includes(decision.kind)) continue;
    const image = Object.hasOwn(snapshot.images, decision.imageId) ? snapshot.images[decision.imageId] : undefined;
    const deciding = decidingImageRecordOf(decision.imageId, all);
    const common = {
      kind: "image" as const,
      channelId: channel.channelId,
      channelName: channel.name,
      itemId: decision.imageId,
      attachments: [] as string[],
      ytmPlace: "Медиа → «Кадры»",
      readTool: `producer_image_review_get ${json({ channelId: channel.channelId, imageId: decision.imageId })}`,
    };
    // This approval was told to the Producer, and an earlier return synced later decides the image instead.
    if (deciding && overturnedBy(deciding).some((d) => d.id === decision.id) && after(decision.at, sinceMs)) {
      out.push({
        ...common,
        decisionId: `${decision.id}-overturned-by-${deciding.id}`,
        status: IMAGE_APPROVAL_OVERTURNED,
        comment: deciding.comment,
        decidedAt: decision.at,
        decidedOn: deciding.device,
        context: [
          ...imageContext(image),
          { label: "Approval that no longer counts", value: decisionText(decision) },
          { label: "Decided by", value: `an earlier owner return ${decisionText(deciding)} (the two computers answered separately): the earliest owner decision counts` },
          {
            label: "Next",
            value: `the image is RETURNED, not approved: do not make a clip from it (approvedImageId ${decision.imageId} is refused now); a clip already sent with it shows the owner its source as returned -- rework the image as the comment says and submit the new file (same sceneId)`,
          },
        ],
      });
    }
    if (!after(decision.at, sinceMs)) continue;
    const overturned = deciding && deciding.id === decision.id ? overturnedBy(deciding) : [];
    const context = [
      ...imageContext(image),
      ...(IMAGE_NEXT[decision.kind] ? [{ label: "Next", value: IMAGE_NEXT[decision.kind] }] : []),
      ...(overturned.length > 0 ? [{ label: "Overturns", value: `the later approval${overturned.length > 1 ? "s" : ""} ${overturned.map(decisionText).join("; ")} no longer count${overturned.length > 1 ? "" : "s"}: this earlier return decides the image` }] : []),
      ...(deciding && deciding.id !== decision.id ? [{ label: "Counts", value: `no: an earlier owner decision (${deciding.id}) decides this image` }] : []),
    ];
    out.push({ ...common, decisionId: decision.id, status: decision.kind, comment: decision.comment, decidedAt: decision.at, decidedOn: decision.device, context });
  }
  return out;
}

// --- voice castings (BL-296, ADR 0081) --------------------------------------------------------------------------------------

const VOICE_NEXT: Record<string, string> = {
  picked: "the owner picked this voice for the character: use exactly the picked variant (apply his comment if there is one)",
  returned: "none of the variants fits: cast new voices as the comment says and submit a new casting of the same character",
};

/**
 * BL-296 (VOICE_CASTING_REVIEW_PLAN.md AC-VC-11): ONE notice per owner answer on a voice casting (picked or returned), never the
 * Producer's withdrawal. Everything comes from the synced document, so the file is the same on either computer. An answer that an
 * EARLIER owner answer of the other computer already decided is named as not counting (ADR 0061 §5: the earliest answer decides).
 */
export function voiceNoticesOf(channel: Channel, snapshot: VoiceCastingsSnapshot, sinceMs: number): ReviewDecisionNotice[] {
  const all = Object.values(snapshot.decisions);
  const castings = Object.values(snapshot.castings).filter((c) => c.channelId === channel.channelId);
  const out: ReviewDecisionNotice[] = [];
  for (const decision of all) {
    if (decision.by !== "owner" || !VOICE_CASTING_OWNER_KINDS.includes(decision.kind) || !after(decision.at, sinceMs)) continue;
    const casting = Object.hasOwn(snapshot.castings, decision.castingId) ? snapshot.castings[decision.castingId] : undefined;
    if (casting && casting.channelId !== channel.channelId) continue;
    const deciding = decidingCastingRecord(decision.castingId, all);
    const variantLine = (index: number) => {
      const v = casting!.variants[index];
      return `${v.audioPath} -- ${v.label ? `${v.label}, ` : ""}${v.durationSeconds} s, sha256 ${v.sha256}`;
    };
    const pickedIndex = casting && decision.variantId ? casting.variants.findIndex((v) => v.variantId === decision.variantId) : -1;
    const context: ReviewNoticeLine[] = casting
      ? [
          { label: "Character", value: casting.character },
          { label: "Round", value: `v${roundOf(casting, castings)}` },
          ...(pickedIndex >= 0 ? [{ label: "Picked variant", value: `${variantLetter(pickedIndex)} (${decision.variantId}): ${variantLine(pickedIndex)}` }] : []),
          ...casting.variants.map((v, index) => ({ label: `Variant ${variantLetter(index)} (${v.variantId})`, value: variantLine(index) })),
          ...(casting.note ? [{ label: "Producer's note", value: casting.note }] : []),
        ]
      : [{ label: "Picked variant", value: decision.variantId ?? "(none)" }];
    // Review fix 2: only the deciding answer says what to do next; a later answer that does not count points at the one that does.
    if (deciding && deciding.id !== decision.id) {
      context.push({ label: "Counts", value: `no: an earlier owner answer (${deciding.id}, ${deciding.kind}) decides this casting` });
      context.push({ label: "Next", value: `follow the deciding answer ${deciding.id} (its own REVIEW-DECISION-voice file; producer_voice_casting_get shows it), not this one` });
    } else if (VOICE_NEXT[decision.kind]) {
      context.push({ label: "Next", value: VOICE_NEXT[decision.kind] });
    }
    out.push({
      kind: "voice",
      channelId: channel.channelId,
      channelName: channel.name,
      itemId: decision.castingId,
      decisionId: decision.id,
      status: decision.kind,
      comment: decision.comment,
      decidedAt: decision.at,
      decidedOn: decision.device,
      context,
      attachments: [],
      ytmPlace: "Медиа → «Кастинг»",
      readTool: `producer_voice_casting_get ${json({ channelId: channel.channelId, castingId: decision.castingId })}`,
    });
  }
  return out;
}

// --- script-by-shot reviews (BL-295, ADR 0080) -----------------------------------------------------------------------------

/**
 * BL-295 (SCRIPT_SHOT_REVIEW_PLAN.md §5): ONE notice per owner send of a script review (one or more scenes), never the Producer's
 * withdrawal. Everything comes from the synced document -- the send record carries each commented shot's start and text -- so the file
 * is the same on either computer and after YTM's copy is gone. A scene of the send that an EARLIER send of the other computer already
 * decided is named as not counting (ADR 0061 §5: the earliest send decides).
 */
export function scriptNoticesOf(channel: Channel, snapshot: ScriptReviewsSnapshot, sinceMs: number): ReviewDecisionNotice[] {
  const all = Object.values(snapshot.decisions);
  const out: ReviewDecisionNotice[] = [];
  for (const send of all) {
    if (send.by !== "owner" || send.kind !== "sent" || !after(send.at, sinceMs)) continue;
    const review = Object.hasOwn(snapshot.reviews, send.reviewId) ? snapshot.reviews[send.reviewId] : undefined;
    const scriptScenes = send.scenes.map((scene) => {
      const deciding = decidingSceneRecord(send.reviewId, scene.sceneId, all);
      const counts = !deciding || deciding.id === send.id;
      return {
        sceneId: scene.sceneId,
        status: counts ? scene.status : `${scene.status} (does not count: the earlier send ${deciding.id} at ${deciding.at}${deciding.device ? ` on ${deciding.device}` : ""} decides this scene)`,
        returned: scene.shots.filter((s) => s.verdict === "return").map((s) => ({ shotId: s.shotId, start: s.start, text: s.text, parts: s.parts ?? null, comment: s.comment ?? "" })),
        ok: scene.shots.filter((s) => s.verdict === "ok").map((s) => s.shotId),
        unseen: scene.shots.filter((s) => s.verdict === "unseen").map((s) => s.shotId),
      };
    });
    const shots = send.scenes.flatMap((s) => s.shots);
    out.push({
      kind: "script",
      channelId: channel.channelId,
      channelName: channel.name,
      itemId: send.reviewId,
      decisionId: send.id,
      status: send.scenes.every((s) => s.status === "approved") ? "approved" : "returned",
      comment: null,
      decidedAt: send.at,
      decidedOn: send.device,
      context: [
        ...(review
          ? [
              { label: "Episode", value: `${review.episodeId} v${review.version}${review.title ? ` (${review.title})` : ""}` },
              { label: "Source", value: `${review.source.path} (sha256 ${review.source.sha256})` },
              { label: "YTM copy", value: `${review.copy.path} (sha256 ${review.copy.sha256})` },
            ]
          : []),
        { label: "Scenes", value: send.scenes.map((s) => `${s.sceneId} ${s.status}`).join(", ") },
        { label: "Shots", value: `${shots.length} sent: ${shots.filter((s) => s.verdict === "ok").length} ok, ${shots.filter((s) => s.verdict === "return").length} returned with a comment, ${shots.filter((s) => s.verdict === "unseen").length} unseen` },
      ],
      attachments: [],
      ytmPlace: "Медиа → «Сценарий»",
      readTool: `producer_script_review_get ${json({ channelId: channel.channelId, reviewId: send.reviewId })}`,
      scriptScenes,
    });
  }
  return out;
}

// --- storyboards and renders -----------------------------------------------------------------------------------------------

function targetText(target: StoryboardCommentTarget): string {
  switch (target.kind) {
    case "storyboard":
      return "the whole storyboard";
    case "keyframe":
      return `keyframe ${target.keyframeId}${target.region ? ` (region x=${target.region.x} y=${target.region.y} r=${target.region.r})` : ""}`;
    case "segment":
      return `segment ${target.segmentId}`;
    case "prop":
      return `prop ${target.propId} on keyframe ${target.keyframeId}`;
  }
}

const excerpt = (text: string) => (text.length > 200 ? `${text.slice(0, 200)}…` : text);

/**
 * §2: the owner's version decisions, the owner's comments and replies (`storyboard`) and the owner's verdicts on a final file
 * (`render`). The Operator's comments and replies, submissions and versions never.
 */
export function storyboardNoticesOf(channel: Channel, records: readonly StoryboardRecord[], sinceMs: number): ReviewDecisionNotice[] {
  const out: ReviewDecisionNotice[] = [];
  for (const record of records) {
    const name = latestVersion(record)?.title ?? null;
    const base = [...(name ? [{ label: "Storyboard", value: name }] : []), ...(record.video ? [{ label: "Video", value: record.video }] : [])];
    const common = {
      channelId: channel.channelId,
      channelName: channel.name,
      itemId: record.id,
      attachments: [] as string[],
      ytmPlace: `Медиа → «Раскадровка» → ${name ? `«${name}»` : record.id} (/media/storyboards/${record.id})`,
      readTool: `factory_storyboard_get ${json({ channelId: channel.channelId, storyboardId: record.id })}`,
    };
    for (const d of Object.values(record.decisions)) {
      if (d.by !== "owner" || !after(d.at, sinceMs)) continue;
      out.push({ ...common, kind: "storyboard", decisionId: d.id, status: d.kind, comment: d.note, decidedAt: d.at, decidedOn: d.device, context: [...base, { label: "Version", value: String(d.versionNumber) }] });
    }
    for (const c of Object.values(record.comments)) {
      if (c.author === "owner" && after(c.createdAt, sinceMs)) {
        out.push({
          ...common,
          kind: "storyboard",
          decisionId: c.id,
          status: "commented",
          comment: c.text,
          decidedAt: c.createdAt,
          decidedOn: c.device,
          context: [...base, { label: "Version", value: String(c.versionNumber) }, { label: "On", value: targetText(c.target) }],
        });
      }
      for (const r of Object.values(c.replies ?? {})) {
        if (r.author !== "owner" || !after(r.createdAt, sinceMs)) continue;
        out.push({
          ...common,
          kind: "storyboard",
          decisionId: r.id,
          status: "replied",
          comment: r.text,
          decidedAt: r.createdAt,
          decidedOn: r.device,
          context: [...base, { label: "Version", value: String(c.versionNumber) }, { label: "Reply to", value: `${c.author}'s comment ${c.id}: ${excerpt(c.text)}` }],
        });
      }
    }
    for (const d of Object.values(record.renderDecisions ?? {})) {
      if (d.by !== "owner" || !after(d.at, sinceMs)) continue;
      const render = record.renders?.[d.renderId];
      out.push({
        ...common,
        kind: "render",
        decisionId: d.id,
        status: d.kind,
        comment: d.note,
        decidedAt: d.at,
        decidedOn: d.device,
        context: [...base, { label: "Render", value: d.renderId }, ...(render ? [{ label: "Version", value: String(render.versionNumber) }, { label: "File (in 99 Data Exchange)", value: render.file }] : [])],
        ytmPlace: `Медиа → «Раскадровка» → ${name ? `«${name}»` : record.id} → «Ролик целиком» (/media/storyboards/${record.id})`,
      });
    }
  }
  return out;
}

// --- week templates --------------------------------------------------------------------------------------------------------

/**
 * BL-267 (AC-WT-04, ADR 0073 §1): every owner decision on a week template -- his own edit (`approved`), an accepted or rejected
 * Producer proposal, the template withdrawn -- one wake file each (`REVIEW-DECISION-template-<versionId>-<decisionId>.md`).
 */
export function templateNoticesOf(channel: Channel, snapshot: PublishingPlansSnapshot, sinceMs: number): ReviewDecisionNotice[] {
  const out: ReviewDecisionNotice[] = [];
  const versions = snapshot.templateVersions ?? {};
  for (const d of Object.values(snapshot.templateDecisions ?? {})) {
    if (d.by !== "owner" || !after(d.at, sinceMs)) continue;
    const version = versions[d.versionId];
    const days = version ? Object.entries(version.days).map(([day, entries]) => `${day} ${(entries ?? []).map((e) => `${e.kind}${e.hours !== undefined ? ` ${e.hours} h` : ""} ${e.publishTimeUtc}Z`).join(", ")}`).join("; ") : null;
    out.push({
      kind: "template",
      channelId: channel.channelId,
      channelName: channel.name,
      itemId: d.versionId,
      decisionId: d.id,
      status: d.kind,
      comment: null,
      decidedAt: d.at,
      decidedOn: d.device,
      context: [
        { label: "Template version", value: d.versionId },
        ...(version ? [{ label: "Proposed by", value: version.by }] : []),
        ...(days ? [{ label: "Days (UTC)", value: days }] : []),
        ...(version ? [{ label: "Horizon", value: `${version.horizonWeeks} weeks` }] : []),
        ...(version?.displayTimeZone ? [{ label: "Display time zone", value: version.displayTimeZone }] : []),
        ...(d.kind === "approved" ? [{ label: "Next", value: "this template is in force: matching slots with a ready package (media approved where the gate is on) get their first date automatically" }] : []),
      ],
      attachments: [],
      ytmPlace: "Контент → «План недели» → «Шаблон недели»",
      readTool: `producer_week_template_get ${json({ channelId: channel.channelId })}`,
    });
  }
  return out;
}

// --- weekly-plan slots -----------------------------------------------------------------------------------------------------

/** §2: every slot decision (approved / revoked / vetoed / restored) -- all are the owner's. */
export function slotNoticesOf(channel: Channel, snapshot: PublishingPlansSnapshot, sinceMs: number): ReviewDecisionNotice[] {
  const out: ReviewDecisionNotice[] = [];
  for (const d of Object.values(snapshot.decisions)) {
    if (d.by !== "owner" || !after(d.at, sinceMs)) continue;
    out.push({
      kind: "slot",
      channelId: channel.channelId,
      channelName: channel.name,
      itemId: `${d.weekStart}_${d.slotId}`,
      decisionId: d.id,
      status: d.kind,
      comment: null,
      decidedAt: d.at,
      decidedOn: d.device,
      context: [
        { label: "Week", value: d.weekStart },
        { label: "Slot", value: d.slotId },
        { label: "Publish at", value: `${d.snapshot.publishAt} (${d.snapshot.timeZone})` },
        ...(d.snapshot.note ? [{ label: "Slot note", value: d.snapshot.note }] : []),
        ...(d.package ? [{ label: "Package", value: `${d.package.video}${d.package.videoId ? ` (${d.package.videoId})` : ""}` }] : []),
        ...(d.replacedBy ? [{ label: "Vetoed because", value: `the owner approved slot ${d.replacedBy}, which replaces this one` }] : []),
      ],
      attachments: [],
      ytmPlace: "Контент → «План недели»",
      readTool: `factory_publishing_plan_get ${json({ channelId: channel.channelId, weekStart: d.weekStart })}`,
    });
  }
  return out;
}

// --- final release packages ----------------------------------------------------------------------------------------------

/**
 * BL-257 (ADR 0070, PACKAGE_REVIEW_PLAN.md AC-PR-13): every owner decision on a final package -- approved or returned -- gives one
 * file `REVIEW-DECISION-package-<video>-<decisionId>.md`. The latest decision on a manifest is the one that counts (the owner may
 * change his mind before the upload); an earlier one says so. BL-265 (ADR 0072 §2, AC-MG-07): a packaging comment gives one file too
 * (status `packaging_comment`); it never changes the gate.
 */
export function packageNoticesOf(channel: Channel, snapshot: PackageReviewsSnapshot, sinceMs: number): ReviewDecisionNotice[] {
  const all = Object.values(snapshot.decisions);
  const gate = ownerReviewStateOf(snapshot);
  const out: ReviewDecisionNotice[] = [];
  for (const d of all) {
    if (d.by !== "owner" || (d.kind !== "approved" && d.kind !== "returned" && d.kind !== "packaging_comment") || !after(d.at, sinceMs)) continue;
    // The gate's own rule (package-reviews `standingDecision`: one order across the decisions that cover the same video -- the same
    // manifest, or the same mp4 under the same code) says which decision stands for what this one decided.
    const standing =
      d.kind === "packaging_comment"
        ? null
        : standingDecision(gate, { manifestSha256: d.manifestSha256, video: d.video || null, videoSha256: d.videoSha256 ?? null, videoSizeBytes: d.videoSizeBytes ?? null });
    const later = standing && standing.id !== d.id ? standing : null;
    const media = typeof d.videoSha256 === "string" ? [{ label: "Video sha256", value: `${d.videoSha256} (${d.videoSizeBytes ?? "?"} bytes)` }] : [];
    // Owner TG 4817 (AC-TC-08): the timed comments sent with an approval or a return, as the package-reviews rule reads them.
    const timed = d.kind === "packaging_comment" ? [] : timedCommentsReadout(wellFormedTimedComments(d.timedComments));
    // Review fix 7: a return whose comment is only its timed comments written out shows them once (in their own section).
    const generated = d.commentGenerated === true || commentIsTimedText(d.comment, timed);
    // Owner TG 4846 (AC-IS-07): the video's issues AS OF this decision (its decisions up to this one, the answers they saw) -- the same
    // bytes on either computer, whatever was decided later.
    const ofVideo = d.kind === "packaging_comment" || !d.video ? [] : decisionsOfVideo(gate.decisions, d.video, new Map());
    const upTo = ofVideo.findIndex((x) => x.id === d.id);
    const issues = upTo === -1 ? [] : issuesReadout(issuesOf(ofVideo.slice(0, upTo + 1)));
    out.push({
      kind: "package",
      channelId: channel.channelId,
      channelName: channel.name,
      itemId: d.video || d.manifestSha256.slice(0, 12),
      decisionId: d.id,
      status: d.kind,
      comment: generated ? null : d.comment,
      decidedAt: d.at,
      decidedOn: d.device,
      context: [
        { label: "Video", value: d.video },
        { label: "Manifest sha256", value: d.manifestSha256 },
        ...media,
        ...(generated ? [{ label: "Owner's comment", value: "none of its own -- what to change is the timed comments and the issues below" }] : []),
        // Owner TG 4836: an approval with a comment or timed comments is an approval WITH NOTES for future videos -- never a return.
        ...(d.kind === "approved" && ((d.comment ?? "").trim() !== "" || timed.length > 0)
          ? [{ label: "Notes", value: "Одобрено с замечаниями на будущее (approved with notes for the future): non-blocking -- take the owner's comment and timed comments into account in the next videos; this video stays approved, nothing to redo" }]
          : []),
        ...(d.kind === "approved" ? [{ label: "Next", value: "the video (this mp4) is approved: every package of it is ready -- a re-package of only its packaging keeps the approval; the automatic upload (or producer_upload_queue_add) takes it; the owner's slot approval gives the date" }] : []),
        ...(d.kind === "returned" ? [{ label: "Next", value: "this mp4 stays out of the upload and the plan; a package with a new mp4 is reviewed again" }] : []),
        ...(d.kind === "packaging_comment"
          ? [{ label: "Next", value: "a comment on the packaging (title, description, tags, thumbnail, translations): it blocks nothing -- re-package if you agree; an uploaded video's texts are fixed with producer_video_metadata_update, its translations with the same tool and localizations: true (dry run first)" }]
          : []),
        ...(later ? [{ label: "Counts", value: `no: a later owner decision (${later.id}) decides this video` }] : []),
      ],
      attachments: [],
      ytmPlace: "Медиа → «Видео на проверку»",
      readTool: `agent_get_publishing_calendar ${json({ channelId: channel.channelId })}`,
      ...(timed.length > 0 ? { timedComments: timed } : {}),
      ...(issues.length > 0 ? { issues } : {}),
    });
  }
  return out;
}

// --- generation plans ------------------------------------------------------------------------------------------------------

const marksOf = (markers: ReadonlyArray<{ start: number; end: number | null; note: string | null; region?: { x: number; y: number; r: number } }>): PlanEntryMark[] =>
  markers.map((m) => ({ start: m.start, end: m.end, note: m.note, region: m.region ?? null }));

const planPlace = (planId: string, title: string | null) => `Медиа → план ${title ? `«${title}»` : planId} → проверка (/media/plans/${planId}/review)`;

/** §2: this computer's plan -- every owner verdict of the history (either computer's), the active picks and «ни один не подходит». */
export function planFeedOfActivity(activity: PlanReviewActivity, channelName: string | null): PlanReviewFeed {
  const entries: PlanReviewEntry[] = [];
  for (const h of activity.history) {
    entries.push({
      entryId: planVerdictEntryId(activity.planId, h.itemKey, h.attemptRef, h.at, h.result),
      type: "verdict",
      itemKey: h.itemKey,
      attemptRef: h.attemptRef,
      groupId: activity.groupOf[h.itemKey] ?? null,
      at: h.at,
      device: h.device,
      result: h.result,
      rating: h.rating,
      reasons: h.reasons,
      marks: marksOf(h.markers),
      note: h.kept ? `(re-check answered: verdict kept) ${h.note ?? ""}`.trim() : h.note,
    });
  }
  for (const p of activity.picks) {
    const none = p.kind === "none_fits";
    entries.push({
      entryId: none ? planNoneFitsEntryId(activity.planId, p.itemKey, p.at) : planPickEntryId(activity.planId, p.itemKey, p.attemptRef ?? "", p.at),
      type: none ? "none_fits" : "pick",
      itemKey: p.itemKey,
      attemptRef: none ? null : p.attemptRef,
      groupId: activity.groupOf[p.itemKey] ?? null,
      at: p.at,
      device: p.device,
      result: null,
      rating: null,
      reasons: [],
      marks: [],
      note: p.note,
    });
  }
  return {
    planId: activity.planId,
    channelId: activity.channelId,
    channelName,
    title: activity.title,
    video: activity.video,
    entries,
    waveFinishedAt: activity.waveFinishedAt,
    ytmPlace: planPlace(activity.planId, activity.title),
    readTool: `factory_plan_get ${json({ planId: activity.planId })}`,
  };
}

/**
 * §2, §8: the other computer's plans as its report shows them (its review entries' verdict history, its active picks and «ни один не
 * подходит», its last events) -- how the owner's verdicts there reach this computer's writer.
 */
export function planFeedOfPeerPlan(plan: SharedPlan, channelName: string | null, sinceMs: number): PlanReviewFeed {
  const groupOf = new Map(plan.items.map((i) => [i.itemKey, i.groupId]));
  const entries: PlanReviewEntry[] = [];
  for (const entry of plan.review) {
    for (const h of entry.history ?? []) {
      if (!after(h.at, sinceMs)) continue;
      // The current verdict row carries the reasons and marks of the newest verdict (the history keeps rating and note only).
      const row = entry.verdict && entry.verdict.reportedBy === "owner" && Date.parse(entry.verdict.at) === Date.parse(h.at) && entry.verdict.result === h.result ? entry.verdict : null;
      entries.push({
        entryId: planVerdictEntryId(plan.planId, entry.itemKey, entry.attemptRef, h.at, h.result),
        type: "verdict",
        itemKey: entry.itemKey,
        attemptRef: entry.attemptRef,
        groupId: entry.groupId,
        at: h.at,
        device: h.device,
        result: h.result,
        rating: h.rating,
        reasons: row?.reasons ?? [],
        marks: row ? marksOf(row.markers) : [],
        note: h.kept ? `(re-check answered: verdict kept) ${h.note ?? ""}`.trim() : h.note,
      });
    }
  }
  for (const p of plan.picks ?? []) {
    if (!after(p.at, sinceMs)) continue;
    entries.push({ entryId: planPickEntryId(plan.planId, p.itemKey, p.attemptRef, p.at), type: "pick", itemKey: p.itemKey, attemptRef: p.attemptRef, groupId: groupOf.get(p.itemKey) ?? null, at: p.at, device: p.device, result: null, rating: null, reasons: [], marks: [], note: p.note });
  }
  for (const n of plan.noneFits ?? []) {
    if (!after(n.at, sinceMs)) continue;
    entries.push({ entryId: planNoneFitsEntryId(plan.planId, n.itemKey, n.at), type: "none_fits", itemKey: n.itemKey, attemptRef: null, groupId: groupOf.get(n.itemKey) ?? null, at: n.at, device: n.device, result: null, rating: null, reasons: [], marks: [], note: n.note });
  }
  return {
    planId: plan.planId,
    channelId: plan.channelId,
    channelName,
    title: plan.title,
    video: null,
    entries,
    waveFinishedAt: plan.events.filter((e) => e.kind === "group_reviewed").map((e) => e.at),
    ytmPlace: planPlace(plan.planId, plan.title),
    readTool: `factory_plan_get ${json({ planId: plan.planId })}`,
  };
}

/**
 * Review N1: the verdicts and pick actions this computer gave on the other computer's plans, before that computer's report shows them
 * applied. Their entry ids are the ones `planFeedOfPeerPlan` gives later (times in whole seconds), so one verdict is written once. A
 * plan no report of the other computer names (channel unknown) waits until one does.
 */
export function planFeedsOfOutgoing(
  actions: { verdicts: readonly SharedVerdict[]; picks: readonly SharedPickAction[] },
  plans: ReadonlyMap<string, { channelId: string; title: string; groupOf: Map<string, string | null> }>,
  names: ReadonlyMap<string, string | null>,
  sinceMs: number
): PlanReviewFeed[] {
  const feeds = new Map<string, PlanReviewFeed>();
  const feedOf = (planId: string) => {
    const plan = plans.get(planId);
    if (!plan) return null;
    let feed = feeds.get(planId);
    if (!feed) {
      feed = { planId, channelId: plan.channelId, channelName: names.get(plan.channelId) ?? null, title: plan.title, video: null, entries: [], waveFinishedAt: [], ytmPlace: planPlace(planId, plan.title), readTool: `factory_plan_get ${json({ planId })}` };
      feeds.set(planId, feed);
    }
    return { feed, groupOf: plan.groupOf };
  };
  for (const v of actions.verdicts) {
    const target = after(v.at, sinceMs) ? feedOf(v.planId) : null;
    if (!target) continue;
    target.feed.entries.push({
      entryId: planVerdictEntryId(v.planId, v.itemKey, v.attemptRef, v.at, v.result),
      type: "verdict",
      itemKey: v.itemKey,
      attemptRef: v.attemptRef,
      groupId: target.groupOf.get(v.itemKey) ?? null,
      at: v.at,
      device: null,
      result: v.result,
      rating: v.rating,
      reasons: v.reasons,
      marks: marksOf(v.markers),
      note: v.kept ? `(re-check answered: verdict kept) ${v.note ?? ""}`.trim() : v.note,
    });
  }
  for (const p of actions.picks) {
    if (p.action !== "pick" && p.action !== "none_fits") continue;
    const target = after(p.at, sinceMs) ? feedOf(p.planId) : null;
    if (!target) continue;
    const none = p.action === "none_fits";
    target.feed.entries.push({
      entryId: none ? planNoneFitsEntryId(p.planId, p.itemKey, p.at) : planPickEntryId(p.planId, p.itemKey, p.attemptRef ?? "", p.at),
      type: none ? "none_fits" : "pick",
      itemKey: p.itemKey,
      attemptRef: none ? null : p.attemptRef,
      groupId: target.groupOf.get(p.itemKey) ?? null,
      at: p.at,
      device: null,
      result: null,
      rating: null,
      reasons: [],
      marks: [],
      note: p.note,
    });
  }
  return [...feeds.values()].filter((f) => f.entries.length > 0);
}

// --- production wiring -----------------------------------------------------------------------------------------------------

/** Review N7: the connected channels (BL-287 stage 3b: and the active drafts) once per run (the sources run one after another within seconds). */
let channelsMemo: { at: number; value: Promise<Channel[]> } | null = null;
export function reviewNotifyChannels(): Promise<Array<{ channelId: string; name: string | null }>> {
  if (!channelsMemo || Date.now() - channelsMemo.at > 10_000) {
    // BL-287 stage 3b (ADR 0079 §3): the active draft channels follow the connected ones, so the owner's decisions on a draft's
    // reviews reach the Producer's Inbox under the draft id (their documents are local and synced like a channel's).
    // Review fix 6: a draft registry read failure means no drafts this run, never no Inbox for the real channels.
    const value = Promise.all([createChannelConnectionsCore().listConnectedChannels(), listActiveDraftChannelsOrNone()]).then(([list, drafts]) => [
      ...list.map((c) => ({ channelId: c.channelId, name: c.title || null })),
      ...drafts.filter((d) => !list.some((c) => c.channelId === d.draftId)).map((d) => ({ channelId: d.draftId, name: d.title || null })),
    ]);
    channelsMemo = { at: Date.now(), value };
    value.catch(() => {
      channelsMemo = null;
    });
  }
  return channelsMemo.value;
}

/**
 * Review N7: a channel's document is read again only when its file changed (size and mtime) -- every 30 s, most documents did not.
 * Keyed by the document's file; a file that cannot be stat'ed is always read.
 */
const documentMemo = new Map<string, { signature: string; value: unknown }>();
async function readDocument<T>(dir: string, channelId: string, read: () => Promise<T>): Promise<T> {
  const file = path.join(dir, `${channelId.replace(/[^a-zA-Z0-9_-]/g, "_")}.automerge`);
  const info = await stat(file).catch(() => null);
  const signature = info ? `${info.size}:${info.mtimeMs}` : null;
  const cached = documentMemo.get(file);
  if (signature !== null && cached && cached.signature === signature) return cached.value as T;
  const value = await read();
  if (signature !== null) documentMemo.set(file, { signature, value });
  return value;
}

/**
 * The workspace root (the one parent of the channels' folders) the Producer's folder and Inbox live in. BL-287 stage 4 (ADR 0079 §3,
 * DRAFT_CHANNEL_PLAN.md §7.5): a computer with only a draft (no connected channel's folder yet) still finds the Inbox from the active
 * drafts' folders -- e.g. `05 Respawn` next to `00 YT Producer` in the same YouTube root. Review fix 5: the drafts' folders count ONLY
 * when no connected channel has a folder here -- a draft folder elsewhere on the disk must never make the root ambiguous (null) and
 * switch the Inbox off for every channel; and a draft registry read failure then only means no root from drafts.
 */
export async function reviewNotifyWorkspaceRoot(): Promise<string | null> {
  const workspaces = createChannelWorkspacesCore();
  const pathsOf = (entries: ReadonlyArray<{ path: string | null }>) => entries.map((e) => e.path).filter((p): p is string => typeof p === "string" && p.length > 0);
  const channels = pathsOf(await workspaces.listWorkspaces());
  if (channels.length > 0) return workspaceRootOf(channels);
  const drafts = await workspaces.listDraftWorkspaces().catch(() => []);
  return workspaceRootOf(pathsOf(drafts));
}
const workspaceRoot = reviewNotifyWorkspaceRoot;

/** Review N2: one channel's broken document is reported and never stops the other channels. */
async function perChannel<T>(read: (channel: Channel) => Promise<T[]>): Promise<{ items: T[]; errors: string[] }> {
  const items: T[] = [];
  const errors: string[] = [];
  for (const channel of await reviewNotifyChannels()) {
    try {
      items.push(...(await read(channel)));
    } catch (error) {
      errors.push(`${channel.channelId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { items, errors };
}

function createProductionReviewNotify(): ReviewNotify {
  const logger = createDefaultLogger();
  const paths = getProductionAppPaths();
  const writeOnce = createInboxWriter();
  return createReviewNotify({
    decisionSources: [
      {
        name: "clips",
        list: (since) => perChannel(async (ch) => clipNoticesOf(ch, await readDocument(paths.clipReviewsDocDir, ch.channelId, () => createClipReviewsCoreForProduction().read(ch.channelId)), Date.parse(since))),
      },
      {
        name: "images",
        list: (since) => perChannel(async (ch) => imageNoticesOf(ch, await readDocument(paths.imageReviewsDocDir, ch.channelId, () => createImageReviewsCoreForProduction().read(ch.channelId)), Date.parse(since))),
      },
      {
        // BL-295 (ADR 0080): each owner send of a script review's scenes.
        name: "scripts",
        list: (since) => perChannel(async (ch) => scriptNoticesOf(ch, await readDocument(paths.scriptReviewsDocDir, ch.channelId, () => createScriptReviewsCoreForProduction().read(ch.channelId)), Date.parse(since))),
      },
      {
        // BL-296 (ADR 0081): each owner answer on a voice casting.
        name: "voice castings",
        list: (since) => perChannel(async (ch) => voiceNoticesOf(ch, await readDocument(paths.voiceCastingsDocDir, ch.channelId, () => createVoiceCastingsCoreForProduction().read(ch.channelId)), Date.parse(since))),
      },
      {
        name: "storyboards",
        list: (since) => perChannel(async (ch) => storyboardNoticesOf(ch, await readDocument(paths.storyboardsDocDir, ch.channelId, () => createStoryboardsCoreForProduction().read(ch.channelId)), Date.parse(since))),
      },
      {
        name: "package reviews",
        list: (since) => perChannel(async (ch) => packageNoticesOf(ch, await readDocument(paths.packageReviewsDocDir, ch.channelId, () => createPackageReviewsCoreForProduction().read(ch.channelId)), Date.parse(since))),
      },
      {
        name: "weekly plans",
        list: (since) =>
          perChannel(async (ch) => {
            const snapshot = await readDocument(paths.publishingPlansDocDir, ch.channelId, () => createPublishingPlansCoreForProduction().read(ch.channelId));
            // BL-267 (AC-WT-04): the owner's template decisions wake the Producer too.
            return [...slotNoticesOf(ch, snapshot, Date.parse(since)), ...templateNoticesOf(ch, snapshot, Date.parse(since))];
          }),
      },
    ],
    planSources: [
      {
        name: "plans (this computer)",
        async list(since) {
          const names = new Map((await reviewNotifyChannels()).map((c) => [c.channelId, c.name]));
          return (await listPlanReviewActivity(since)).map((a) => planFeedOfActivity(a, names.get(a.channelId) ?? null));
        },
      },
      {
        name: "plans (other computer)",
        async list(since) {
          const names = new Map((await reviewNotifyChannels()).map((c) => [c.channelId, c.name]));
          const reports = await createGenerationPlansShareCoreForProduction().listPeerReports();
          return reports.flatMap((r) => r.plans.map((p) => planFeedOfPeerPlan(p, names.get(p.channelId) ?? null, Date.parse(since)))).filter((f) => f.entries.length > 0);
        },
      },
      {
        name: "plans (sent from this computer)",
        async list(since) {
          const names = new Map((await reviewNotifyChannels()).map((c) => [c.channelId, c.name]));
          const plans = new Map<string, { channelId: string; title: string; groupOf: Map<string, string | null> }>();
          for (const report of await createGenerationPlansShareCoreForProduction().listPeerReports()) {
            for (const p of report.plans) if (!plans.has(p.planId)) plans.set(p.planId, { channelId: p.channelId, title: p.title, groupOf: new Map(p.items.map((i) => [i.itemKey, i.groupId])) });
          }
          return planFeedsOfOutgoing(await listOutgoingPlanReviewActions(since), plans, names, Date.parse(since));
        },
      },
    ],
    settings: { read: () => getReviewNotifySettingsJson(), write: (value) => setReviewNotifySettingsJson(value) },
    state: { read: () => getReviewNotifyStateJson(), write: (value) => setReviewNotifyStateJson(value) },
    ledger: {
      has: (keys) => listReviewNotifyLedgerKeys(keys),
      record: (entries, at) => insertReviewNotifyLedgerEntries(entries, at),
      prune: async (before) => void (await deleteReviewNotifyLedgerBefore(before)),
    },
    inbox: {
      async defaultPath() {
        const root = await workspaceRoot();
        return root ? defaultInboxOf(root) : null;
      },
      async producerFolderExists() {
        const root = await workspaceRoot();
        return root ? isDirectory(producerFolderOf(root)) : false;
      },
      isDirectory: (absolutePath) => isDirectory(absolutePath),
      writeOnce: (dir, name, content) => writeOnce(dir, name, content),
      sweepTemp: (dir, before) => sweepInboxTemp(dir, before),
    },
    platform: () => process.platform,
    now: () => new Date(),
    log: (event, context) => logger.error({ event, context }),
  });
}

const CORE_KEY = Symbol.for("youtube-operations-manager.review-notify");

/** One instance per process (the Settings routes and the server's loop are separate bundles; its run lock lives in it). */
export function getReviewNotifyCore(): ReviewNotify {
  const holder = globalThis as unknown as Record<symbol, ReviewNotify | undefined>;
  return (holder[CORE_KEY] ??= createProductionReviewNotify());
}

