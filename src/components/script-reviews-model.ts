import type { OwnerScriptReviewView, OwnerScriptShotView, ScriptReviewView, ScriptSceneStatus } from "@/lib/script-reviews/contracts";
import type { UiTextKey, UiTextParams } from "@/lib/ui-text";

// BL-295 (ADR 0080, SCRIPT_SHOT_REVIEW_PLAN.md §4): the pure rules of Медиа → «Сценарий» -- what each shot's status chip says, a
// scene's progress and which of its buttons work, how the keys move between shots, where a review opens. Kept apart from the panel so
// it is tested without a browser. The shot's own text rules (start label, first speaker, which text) come from the module through
// the owner route (`OwnerScriptShotView`); nothing here re-implements them. Type-only imports: no server code reaches the browser.

export type ScriptReviewDto = OwnerScriptReviewView;
export type ScriptShotDto = OwnerScriptShotView;
export type ScriptReviewSummary = ScriptReviewView;

/**
 * The chip of a shot in the list (plan §4): «не смотрел / ок / комментарий / отправлено»; stage 3 adds «ок · из v<n>» (`carried`): an
 * «ок» of an earlier version on the same content, while the owner has no mark of his own on the shot (his mark always wins).
 */
export type ShotStatus = "unseen" | "ok" | "carried" | "comment" | "sent";

export function shotStatusOf(shot: Pick<ScriptShotDto, "mark" | "sent" | "carriedFromVersion">): ShotStatus {
  if (shot.sent) return "sent";
  if (shot.mark?.verdict === "ok") return "ok";
  if (shot.mark?.verdict === "return") return "comment";
  if (shot.carriedFromVersion !== null) return "carried";
  return "unseen";
}

export type SceneGroup = {
  sceneId: string;
  /** The scene's shots with their index in the review (the array order is the shot order). */
  shots: Array<{ shot: ScriptShotDto; index: number }>;
  status: ScriptSceneStatus;
  /** `ok` counts every «ок», the carried-over ones included; `carried` is how many of them are carried over (stage 3). */
  counts: { total: number; ok: number; carried: number; comment: number; unseen: number };
  /** Sent or withdrawn: nothing can be marked or sent (what was sent is shown). */
  readOnly: boolean;
};

/** The review's scenes in order of first appearance, each with its shots, progress and status (from the review's scene views). */
export function sceneGroupsOf(review: Pick<ScriptReviewDto, "shots" | "review">): SceneGroup[] {
  const statusOf = new Map(review.review.scenes.map((s) => [s.sceneId, s.status]));
  const groups = new Map<string, SceneGroup>();
  review.shots.forEach((shot, index) => {
    let group = groups.get(shot.sceneId);
    if (!group) {
      const status = statusOf.get(shot.sceneId) ?? "pending";
      group = { sceneId: shot.sceneId, shots: [], status, counts: { total: 0, ok: 0, carried: 0, comment: 0, unseen: 0 }, readOnly: status !== "pending" };
      groups.set(shot.sceneId, group);
    }
    group.shots.push({ shot, index });
    group.counts.total += 1;
    const status = shotStatusOf(shot);
    if (status === "ok") group.counts.ok += 1;
    else if (status === "carried") {
      group.counts.ok += 1;
      group.counts.carried += 1;
    } else if (status === "comment") group.counts.comment += 1;
    else if (status === "unseen") group.counts.unseen += 1;
  });
  return [...groups.values()];
}

/**
 * «Одобрить сцену» works only on a waiting scene whose every shot is marked «ок» (plan §4, open question 2: unseen shots are not marked
 * for him). A carried-over «ок» counts (plan §7 item 3, open question 7): pressing «Одобрить сцену» is how he confirms them.
 */
export function canApproveScene(group: SceneGroup): boolean {
  return !group.readOnly && group.counts.total > 0 && group.counts.ok === group.counts.total;
}

/** «Отправить сцену» works on any waiting scene (sent as it is: unseen shots are reported as unseen). */
export function canSendScene(group: SceneGroup): boolean {
  return !group.readOnly;
}

/**
 * «Отправить серию»: every waiting scene with at least one mark of his own, and what that send carries (carried-over «ок» included in
 * `ok`). A scene of only carried-over shots is not chosen: it still needs «Одобрить сцену» (plan §7 item 3; the server's rule too).
 */
export function seriesSendOf(groups: readonly SceneGroup[]): { scenes: string[]; ok: number; comment: number; unseen: number } {
  const chosen = groups.filter((g) => !g.readOnly && g.counts.ok - g.counts.carried + g.counts.comment > 0);
  return {
    scenes: chosen.map((g) => g.sceneId),
    ok: chosen.reduce((n, g) => n + g.counts.ok, 0),
    comment: chosen.reduce((n, g) => n + g.counts.comment, 0),
    unseen: chosen.reduce((n, g) => n + g.counts.unseen, 0),
  };
}

/** Where a review opens: its first unseen shot (the module's choice), the first shot when it names none it has. */
export function startIndexOf(review: Pick<ScriptReviewDto, "shots" | "firstUnseenShotId">): number {
  const index = review.shots.findIndex((s) => s.shotId === review.firstUnseenShotId);
  return index >= 0 ? index : 0;
}

export type ShotKeyAction = { type: "move"; to: "previous" | "next" | "first" | "last" } | null;

/**
 * The keys of the one-shot view (plan §4, AC-SR-27): ← / → previous / next shot, Home / End first / last. Never while the owner types
 * (the comment field: the arrows move the caret), never with a modifier (the browser's own shortcuts), never while the shot list or a
 * confirmation is open, never while the tab is hidden.
 */
export function shotKeyAction(input: { key: string; typing: boolean; modifier: boolean; blocked: boolean }): ShotKeyAction {
  if (input.typing || input.modifier || input.blocked) return null;
  if (input.key === "ArrowLeft") return { type: "move", to: "previous" };
  if (input.key === "ArrowRight") return { type: "move", to: "next" };
  if (input.key === "Home") return { type: "move", to: "first" };
  if (input.key === "End") return { type: "move", to: "last" };
  return null;
}

/** The index a move lands on, kept inside the review. */
export function movedIndex(index: number, total: number, to: "previous" | "next" | "first" | "last"): number {
  if (total <= 0) return 0;
  if (to === "first") return 0;
  if (to === "last") return total - 1;
  return Math.min(total - 1, Math.max(0, index + (to === "next" ? 1 : -1)));
}

/** Whether a key event's target is a place the owner types in (the arrows then belong to it). */
export function isTypingTarget(target: { tagName?: string; isContentEditable?: boolean } | null): boolean {
  if (!target) return false;
  const tag = (target.tagName ?? "").toUpperCase();
  return tag === "TEXTAREA" || tag === "INPUT" || tag === "SELECT" || target.isContentEditable === true;
}

export const COMMENT_MAX = 2000;

/**
 * Why «ок» cannot be pressed on this shot now, or null when it can (plan §2/§4): a sent or withdrawn scene and a changed copy are
 * read-only; the frame must be the submitted one here (a shot that had no frame at submit is «ок» on its text); «ок» means "no
 * remarks", so a comment in the field must be cleared first.
 */
export function okBlockOf(shot: Pick<ScriptShotDto, "frame">, sceneReadOnly: boolean, comment: string): "read_only" | "frame_changed" | "frame_missing" | "has_comment" | null {
  if (sceneReadOnly) return "read_only";
  if (shot.frame === "changed") return "frame_changed";
  if (shot.frame === "missing") return "frame_missing";
  if (comment.trim()) return "has_comment";
  return null;
}

/** «вернуть» needs a comment (at most 2000 characters); always allowed otherwise on a waiting scene. */
export function returnReady(comment: string, sceneReadOnly: boolean): boolean {
  const text = comment.trim();
  return !sceneReadOnly && text.length > 0 && comment.length <= COMMENT_MAX;
}

/**
 * Shots of a waiting scene whose comment field holds text that is not the saved mark's comment (typed but «вернуть» not pressed, or
 * edited afterwards). A send carries only saved marks, so such text would be lost or go out stale: the screen holds the scene's send
 * until each is saved with «вернуть» or cleared. `fields` holds only fields the owner touched.
 */
export function unsavedCommentsOf(groups: readonly SceneGroup[], fields: Readonly<Record<string, string>>): string[] {
  const out: string[] = [];
  for (const group of groups) {
    if (group.readOnly) continue;
    for (const { shot } of group.shots) {
      if (!Object.hasOwn(fields, shot.shotId)) continue;
      const typed = fields[shot.shotId].trim();
      const saved = shot.mark?.verdict === "return" ? (shot.mark.comment ?? "").trim() : "";
      if (typed !== saved) out.push(shot.shotId);
    }
  }
  return out;
}

/** The start of the shot's text for its list row: the first line, else the action, else the note (one line, cut). */
export function textPreviewOf(shot: Pick<ScriptShotDto, "lines" | "action" | "note" | "textMode">, max = 90): string {
  const raw = shot.textMode === "structured" ? (shot.lines[0]?.text ?? shot.action ?? "") : shot.textMode === "note" ? (shot.note ?? "") : "";
  const line = raw.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Which review the tab shows: the one he chose while it still exists, else the first waiting one (the list's own order), else the first. */
export function pickReview(reviews: readonly Pick<ScriptReviewSummary, "reviewId" | "status">[], chosen: string | null): string | null {
  if (chosen && reviews.some((r) => r.reviewId === chosen)) return chosen;
  return reviews.find((r) => r.status === "pending")?.reviewId ?? reviews[0]?.reviewId ?? null;
}

/** The screen's own error code for a request that got no answer at all (no server code: the connection, not a refusal). */
export const NETWORK_ERROR = "network";

const ERROR_KEYS: Record<string, UiTextKey> = {
  script_review_draft_changed: "scriptReviews.error.draftChanged",
  script_review_source_changed: "scriptReviews.error.sourceChanged",
  script_review_image_changed: "scriptReviews.error.imageChanged",
  script_review_image_missing: "scriptReviews.error.imageMissing",
  script_review_scene_already_sent: "scriptReviews.error.alreadySent",
  script_review_scene_not_all_ok: "scriptReviews.error.notAllOk",
  script_review_not_pending: "scriptReviews.error.notPending",
  script_review_nothing_to_send: "scriptReviews.error.nothingToSend",
  [NETWORK_ERROR]: "scriptReviews.error.network",
};

/**
 * Which text explains a refused or failed request (BL-295 review fix 6): a known code its own text, no answer at all the
 * no-connection text, anything else the generic text with the server's message (an English server message; the frame of it is
 * translated).
 */
export function errorTextKeyOf(body: { error?: string; message?: string }, status: number): { key: UiTextKey; params?: UiTextParams } {
  const key = body.error && Object.hasOwn(ERROR_KEYS, body.error) ? ERROR_KEYS[body.error] : undefined;
  return key ? { key } : { key: "scriptReviews.error.generic", params: { message: body.message ?? body.error ?? String(status) } };
}

/** The frame's address (the owner route); `?v=` changes with the submitted file so a re-submitted frame is never a cached one. */
export function frameSrcOf(base: string, reviewId: string, shot: Pick<ScriptShotDto, "shotId" | "contentHash">): string {
  return `${base}/${encodeURIComponent(reviewId)}/shots/${encodeURIComponent(shot.shotId)}/image?v=${encodeURIComponent(shot.contentHash.slice(0, 12))}`;
}
