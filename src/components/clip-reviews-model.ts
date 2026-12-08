// BL-241 (CLIP_REVIEWS_PLAN.md item 5, ADR 0061 §6): the pure rules of Контент → «Клипы» -- the clip as the owner's route sends it,
// where the player starts and stops, and when «Одобрить» is possible. Kept apart from the panel so it is tested without a browser.

import { commentIsTimedText, type DraftTimedComment, type TimedCommentReadout } from "@/lib/timed-comments";

export type ClipStatus = "pending" | "approved" | "returned" | "withdrawn";
export type ClipFileState = "ok" | "missing" | "changed";

/** BL-246 (ADR 0065): one file the owner attached to his answer, as the owner's route sends it. */
export type ClipAttachmentDto = { index: number; path: string; name: string; mime: string; size: number; sha256: string; file: ClipFileState };

export type ClipDto = {
  clipId: string;
  /** BL-297: the series episode and stage the Producer named, else null (absent from an older server). */
  episodeId?: string | null;
  episodeStage?: "animatic" | "animation_test" | null;
  channelId: string;
  sceneId: string;
  clipPath: string;
  note: string;
  startSec: number | null;
  endSec: number | null;
  durationSeconds: number;
  sizeBytes: number;
  submittedAt: string;
  device: string | null;
  status: ClipStatus;
  comment: string | null;
  decidedAt: string | null;
  decidedOn: string | null;
  file: ClipFileState;
  /** BL-246: the deciding record's id (its attachments' folder), null while pending. */
  decisionId: string | null;
  attachments: ClipAttachmentDto[];
  /** BL-272 (ADR 0076): the id of the approved master still the clip was made from (present only when the Producer named one). */
  approvedImageId?: string;
  /** BL-272: that still as it is now (absent when none was named; null when this computer's stills do not have it yet). */
  approvedImage?: { imageId: string; sceneId: string; imagePath: string; status: string } | null;
  /** BL-293 (CLIP_REVIEWS_PLAN.md item 25): the owner's comments at moments sent with the deciding answer; [] otherwise. */
  timedComments?: TimedCommentReadout[];
};

/** BL-293: `GET/PUT …/clip-reviews/<clipId>/draft` (`@/lib/clip-reviews` ClipReviewDraft). */
export type ClipReviewDraftDto = { clipId: string; comments: DraftTimedComment[]; updatedAt: string | null };

/** The still statuses the clip card names; anything else (a newer build's status) is shown as "unknown". */
export const SOURCE_IMAGE_STATUSES = ["approved", "approved_with_note", "pending", "returned", "withdrawn"] as const;
export type SourceImageStatus = (typeof SOURCE_IMAGE_STATUSES)[number] | "unknown";

/**
 * BL-272 (review): the clip's source still as the card shows it now -- its status (an unknown one as `unknown`) and whether to
 * highlight it: anything but approved / approved with a note (an earlier answer from the other computer may have returned it after
 * the clip was made, or a newer status this build does not know).
 */
export function sourceImageStateOf(status: string): { status: SourceImageStatus; highlight: boolean } {
  const known = (SOURCE_IMAGE_STATUSES as readonly string[]).includes(status) ? (status as SourceImageStatus) : "unknown";
  return { status: known, highlight: known !== "approved" && known !== "approved_with_note" };
}

/** `m:ss` of a number of seconds (rounded down to the second): 65.4 -> "1:05", 120 -> "2:00". */
export function clockOf(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/** The part the Producer asked to watch, as `start – end` on the clip's clock; null when the whole clip is meant. */
export function rangeOf(clip: Pick<ClipDto, "startSec" | "endSec" | "durationSeconds">): { from: string; to: string } | null {
  if (clip.startSec === null && clip.endSec === null) return null;
  return { from: clockOf(clip.startSec ?? 0), to: clockOf(clip.endSec ?? clip.durationSeconds) };
}

/**
 * The player's address: this computer's copy through the owner's route, with a media fragment (`#t=start,end`, W3C Media Fragments)
 * so the browser starts at the range and pauses at its end.
 */
export function videoSrcOf(base: string, clip: Pick<ClipDto, "clipId" | "startSec" | "endSec">): string {
  const url = `${base}/${encodeURIComponent(clip.clipId)}/video`;
  if (clip.startSec === null && clip.endSec === null) return url;
  const start = clip.startSec ?? 0;
  return clip.endSec === null ? `${url}#t=${start}` : `${url}#t=${start},${clip.endSec}`;
}

/** «Одобрить» needs a waiting clip whose file here is the submitted one; «Вернуть» only a waiting clip. */
export function canApprove(clip: Pick<ClipDto, "status" | "file">): boolean {
  return clip.status === "pending" && clip.file === "ok";
}

/** Whether a return comment can be sent (it is required: what to change). */
export function returnCommentReady(text: string): boolean {
  return text.trim().length > 0 && text.length <= 2000;
}

/** BL-293 (AC-LC-04): a return says what to change -- in its comment or in comments at moments (then the comment may be empty). */
export function returnReady(text: string, timedCount: number): boolean {
  return text.length <= 2000 && (text.trim().length > 0 || timedCount > 0);
}

/**
 * BL-293 (CLIP_REVIEWS_PLAN.md item 24): the decision's body -- the draft's comments go as one batch without the screen's ids, and the
 * draft it was made from is named (its server stamp; null: none), so the server removes only that one.
 */
export function clipDecisionBody(action: "approve" | "return", comment: string, uploadIds: readonly string[], draft: readonly DraftTimedComment[], draftUpdatedAt: string | null) {
  return {
    action,
    comment: comment.trim() || null,
    ...(uploadIds.length > 0 ? { attachments: [...uploadIds] } : {}),
    ...(draft.length > 0 ? { timedComments: draft.map((c) => ({ atSeconds: c.atSeconds, text: c.text })) } : {}),
    draftUpdatedAt,
  };
}

/** BL-293: the comments sent with an answer, as the read-only list and the timeline show them (ids `sent.1`, `sent.2`...). */
export function sentCommentsOf(clip: Pick<ClipDto, "timedComments">): DraftTimedComment[] {
  return (clip.timedComments ?? []).map((c, i) => ({ id: `sent.${i + 1}`, atSeconds: c.atSeconds, text: c.text }));
}

/**
 * BL-293 review fix 2 (as the package review's fix 7): the owner's own comment to show -- null when the answer's comment is only its
 * timed comments written out (a return without a general comment), so the same lines are not shown twice.
 */
export function ownCommentOf(clip: Pick<ClipDto, "comment" | "timedComments">): string | null {
  return commentIsTimedText(clip.comment, clip.timedComments ?? []) ? null : clip.comment;
}

/** BL-293: a clip's length on its row -- seconds below a minute, the clock (`m:ss`, `h:mm:ss`) from a minute on. */
export function lengthLabelOf(seconds: number): { kind: "seconds"; value: number } | { kind: "clock"; value: string } {
  if (seconds < 60) return { kind: "seconds", value: Math.round(seconds) };
  const whole = Math.floor(seconds);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const sec = String(whole % 60).padStart(2, "0");
  return { kind: "clock", value: h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}` };
}

// ---- BL-246 (CLIP_REVIEWS_PLAN.md items 10, 13, 16): the comment's attachments ----

/** The address of one attachment through the owner's route (this computer's copy, loopback only). */
export function attachmentSrcOf(base: string, clipId: string, decisionId: string, index: number): string {
  return `${base}/${encodeURIComponent(clipId)}/attachments/${encodeURIComponent(decisionId)}/${index}`;
}

/** Shown as a picture (a thumbnail that opens the full size) rather than a link. */
export function isImageMime(mime: string): boolean {
  return ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mime);
}

/** Where each piece of a file starts, `pieceBytes` apart: 10 bytes in pieces of 4 -> [0, 4, 8]; an empty file has none. */
export function pieceOffsetsOf(size: number, pieceBytes: number): number[] {
  const offsets: number[] = [];
  for (let offset = 0; offset < size; offset += pieceBytes) offsets.push(offset);
  return offsets;
}

export type ComposerItemState = "uploading" | "ready" | "failed";

/** The decision can be sent with its files: none uploading, none failed (a failed one is removed first). */
export function attachmentsReady(items: ReadonlyArray<{ state: ComposerItemState }>): boolean {
  return items.every((item) => item.state === "ready");
}

/** A whole percentage of a file sent (0..100). */
export function percentOf(sent: number, size: number): number {
  return size <= 0 ? 100 : Math.min(100, Math.floor((sent / size) * 100));
}

// ---- BL-247 (CLIP_REVIEWS_PLAN.md items 18-20, owner msgs 4085/4087): versions of a scene, newest on top ----

/** One version of a scene: the clip and its number (1 = the first submitted). */
export type ClipVersion = { clip: ClipDto; version: number };

/** One row of the screen: a scene, its latest version and the earlier ones (newest first). */
export type ClipScene = {
  sceneId: string;
  latest: ClipVersion;
  earlier: ClipVersion[];
  /** At least one version waits for the owner. */
  waiting: boolean;
  /** How many earlier versions still wait (the latest may wait too, or not). */
  earlierWaiting: number;
};

/**
 * The screen's rows: the clips grouped by `sceneId` (exact match), versions numbered by `submittedAt` (the same moment by
 * `clipId`); waiting scenes first, then the others, each newest (by its latest version) on top. A number is derived on every read:
 * a withdrawn submission keeps its place, and a version that reaches this computer late by sync renumbers the later ones.
 */
export function scenesOf(clips: readonly ClipDto[]): ClipScene[] {
  const bySubmission = (a: ClipDto, b: ClipDto) => a.submittedAt.localeCompare(b.submittedAt) || a.clipId.localeCompare(b.clipId);
  const groups = new Map<string, ClipDto[]>();
  for (const clip of clips) {
    const group = groups.get(clip.sceneId);
    if (group) group.push(clip);
    else groups.set(clip.sceneId, [clip]);
  }
  const scenes: ClipScene[] = [...groups].map(([sceneId, group]) => {
    const versions = [...group].sort(bySubmission).map((clip, i) => ({ clip, version: i + 1 }));
    const latest = versions[versions.length - 1];
    const earlier = versions.slice(0, -1).reverse();
    return { sceneId, latest, earlier, waiting: versions.some((v) => v.clip.status === "pending"), earlierWaiting: earlier.filter((v) => v.clip.status === "pending").length };
  });
  return scenes.sort((a, b) => Number(b.waiting) - Number(a.waiting) || bySubmission(b.latest.clip, a.latest.clip));
}

/** An answered category: the scenes whose latest version carries that answer. */
export type AnsweredGroup = { status: Exclude<ClipStatus, "pending">; scenes: ClipScene[] };

const ANSWERED_ORDER: ReadonlyArray<Exclude<ClipStatus, "pending">> = ["approved", "returned", "withdrawn"];

/**
 * Owner msg 4117: what needs nothing from him folds away by category. The scenes nothing waits on, grouped by their latest
 * version's answer (approved, returned, withdrawn), keeping the given order inside a group; empty groups are left out.
 */
export function answeredGroupsOf(scenes: readonly ClipScene[]): AnsweredGroup[] {
  return ANSWERED_ORDER.map((status) => ({ status, scenes: scenes.filter((s) => !s.waiting && s.latest.clip.status === status) })).filter((g) => g.scenes.length > 0);
}

/** The answered categories the owner left open, as this browser stored them; anything unreadable reads as all folded. */
export function openGroupsFrom(stored: string | null): Set<Exclude<ClipStatus, "pending">> {
  const out = new Set<Exclude<ClipStatus, "pending">>();
  if (!stored) return out;
  try {
    const value: unknown = JSON.parse(stored);
    if (Array.isArray(value)) for (const v of value) if (ANSWERED_ORDER.includes(v as Exclude<ClipStatus, "pending">)) out.add(v as Exclude<ClipStatus, "pending">);
  } catch {
    // folded
  }
  return out;
}
