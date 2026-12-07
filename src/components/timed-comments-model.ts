// BL-293 (CLIP_REVIEWS_PLAN.md item 26; moved from package-reviews-model.ts, owner TG 4817 PACKAGE_REVIEW_PLAN.md AC-TC-01..06): the
// pure helpers of the comment box at moments -- the package review screen and the clip review screen use the same ones.

import { roundSeconds, TIMED_COMMENT_LIMITS, type DraftTimedComment } from "@/lib/timed-comments";

/** The draft's place on the screen: loaded and saved, being saved, or not saved (the screen offers to try again). */
export type DraftSaveState = "loading" | "saved" | "saving" | "error";

/** A new comment's id (the screen's; letters and digits, as the server accepts). */
export function newCommentId(random: () => number = Math.random): string {
  return `c${Date.now().toString(36)}${Math.floor(random() * 1e9).toString(36)}`.slice(0, 40);
}

/** The draft with one more comment at `atSeconds` (one decimal), kept in time order; an empty text adds nothing. */
export function withComment(list: readonly DraftTimedComment[], comment: DraftTimedComment): DraftTimedComment[] {
  const text = comment.text.trim();
  if (!text || list.length >= TIMED_COMMENT_LIMITS.count) return [...list];
  return [...list, { id: comment.id, atSeconds: roundSeconds(Math.max(0, comment.atSeconds)), text: text.slice(0, TIMED_COMMENT_LIMITS.text) }].sort((a, b) => a.atSeconds - b.atSeconds);
}

/** The draft with one comment's text changed; an empty text leaves it as it was (deleting is its own action). */
export function withEditedComment(list: readonly DraftTimedComment[], id: string, text: string): DraftTimedComment[] {
  const trimmed = text.trim();
  return list.map((c) => (c.id === id && trimmed ? { ...c, text: trimmed.slice(0, TIMED_COMMENT_LIMITS.text) } : c));
}

export function withoutComment(list: readonly DraftTimedComment[], id: string): DraftTimedComment[] {
  return list.filter((c) => c.id !== id);
}

/** Line breaks become spaces as he types (a timed comment is one line). */
export const oneLineText = (value: string) => value.replace(/[\r\n\t]+/g, " ");

/**
 * Review fix 3 (AC-TC-01): the moment a comment being written belongs to. Focusing the box with nothing typed takes the current moment
 * (the video pauses there); playing on or seeking drops a taken moment, so the comment never binds to an old one -- the next focus, or
 * adding it, takes the moment then.
 */
export function nextMoment(taken: number | null, event: { kind: "focus"; text: string; current: number } | { kind: "play" } | { kind: "seek" } | { kind: "retake"; current: number }): number | null {
  switch (event.kind) {
    case "focus":
      return taken === null || event.text.trim() === "" ? event.current : taken;
    case "retake":
      return event.current;
    default:
      return null;
  }
}
