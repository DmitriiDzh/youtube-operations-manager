import { earliestDecidingRecord, episodeKeyOf, type EpisodeEntry } from "@/lib/review-items";
import type { ScriptReviewsSnapshot } from "@/lib/sync-gateway";
import { clockOf } from "@/lib/timed-comments";
import { EMPTY_SHOT_CONTENT_HASH } from "./shot-cards";
import type { ScriptReviewDecision, ScriptReviewRecord, ScriptReviewSentScene, ScriptReviewStatus, ScriptReviewView, ScriptSceneStatus, ScriptSceneView, ScriptShot } from "./contracts";

// BL-295 (ADR 0080, SCRIPT_SHOT_REVIEW_PLAN.md §1/§3): pure rules. A scene's decision is its EARLIEST owner send (time, then id; ADR 0061
// §5 through the shared `review-items` rule) -- a later send of the same scene from the other computer is kept and does not count; a
// Producer withdrawal counts only for scenes no send covers. The review's status is derived, never stored.

/**
 * What the screen and the Inbox show of a shot's text (§1): its structured `lines` / `action` when it has either, else its `note`
 * verbatim (never parsed), else nothing («без текста»).
 */
export function shotTextOf(shot: Pick<ScriptShot, "lines" | "action" | "note">): { mode: "structured"; lines: ScriptShot["lines"]; action: string | null } | { mode: "note"; note: string } | { mode: "none" } {
  if (shot.lines.length > 0 || shot.action !== null) return { mode: "structured", lines: shot.lines, action: shot.action };
  if (shot.note !== null) return { mode: "note", note: shot.note };
  return { mode: "none" };
}

/** One line of a shot as read out: `SPEAKER (kind, delivery): text`, `(kind, delivery) text` without a speaker, else the text. */
export function lineReadoutOf(line: ScriptShot["lines"][number]): string {
  const labels = [line.kind, line.delivery].filter((v): v is string => v !== null);
  const who = line.speaker ? `${line.speaker}${labels.length > 0 ? ` (${labels.join(", ")})` : ""}: ` : labels.length > 0 ? `(${labels.join(", ")}) ` : "";
  return `${who}${line.text}`;
}

/**
 * BL-295 final fix 3: the shot's text in parts, as a send record carries them for the Inbox file -- each line read out on its own, the
 * action, or (only without lines and action) the note verbatim. A shot with no text has no parts at all.
 */
export function shotReadoutPartsOf(shot: Pick<ScriptShot, "lines" | "action" | "note">): { lines: string[]; action: string | null; note: string | null } {
  const text = shotTextOf(shot);
  if (text.mode === "structured") return { lines: text.lines.map(lineReadoutOf), action: text.action, note: null };
  return { lines: [], action: null, note: text.mode === "note" ? text.note : null };
}

/** The shot's text as one plain block (the send record and the Inbox file): `SPEAKER (delivery): text` lines, `Action: …`, or the note. */
export function shotReadoutOf(shot: Pick<ScriptShot, "lines" | "action" | "note">): string {
  const text = shotTextOf(shot);
  if (text.mode === "note") return text.note;
  if (text.mode === "none") return "(no text)";
  const parts = shotReadoutPartsOf(shot);
  return [...parts.lines, ...(parts.action !== null ? [`Action: ${parts.action}`] : [])].join("\n");
}

/** The first speaker of the shot (the list row and the Inbox line), or null. */
export function firstSpeakerOf(shot: Pick<ScriptShot, "lines">): string | null {
  return shot.lines.find((l) => l.speaker !== null)?.speaker ?? null;
}

/** The start as shown: `m:ss` / `h:mm:ss`, «≈» first when approximate; null for a paragraph. */
export function startLabelOf(shot: Pick<ScriptShot, "startSeconds" | "approx">): string | null {
  if (shot.startSeconds === null) return null;
  return `${shot.approx ? "≈" : ""}${clockOf(shot.startSeconds)}`;
}

/** Scene ids of a review in order of first appearance. */
export function scenesOfReview(review: Pick<ScriptReviewRecord, "shots">): string[] {
  return [...new Set(review.shots.map((s) => s.sceneId))];
}

const OWNER_SEND = ["sent"] as const;

/** The record that decides a scene of a review: its earliest owner send, else the earliest withdrawal of the review; null while pending. */
export function decidingSceneRecord(reviewId: string, sceneId: string, decisions: readonly ScriptReviewDecision[]): ScriptReviewDecision | null {
  const candidates = decisions.filter((d) => d.reviewId === reviewId && ((d.by === "owner" && d.kind === "sent" && d.scenes.some((s) => s.sceneId === sceneId)) || (d.by === "producer" && d.kind === "withdrawn")));
  return earliestDecidingRecord(candidates, OWNER_SEND);
}

/** The scene's part of a deciding send (null for a withdrawal or while pending). */
export function sentSceneOf(record: ScriptReviewDecision | null, sceneId: string): ScriptReviewSentScene | null {
  if (!record || record.kind !== "sent") return null;
  return record.scenes.find((s) => s.sceneId === sceneId) ?? null;
}

export function sceneStatusOf(record: ScriptReviewDecision | null, sceneId: string): ScriptSceneStatus {
  if (!record) return "pending";
  if (record.kind === "withdrawn") return "withdrawn";
  return sentSceneOf(record, sceneId)?.status ?? "pending";
}

export function sceneViewsOf(review: ScriptReviewRecord, decisions: readonly ScriptReviewDecision[]): ScriptSceneView[] {
  return scenesOfReview(review).map((sceneId) => {
    const record = decidingSceneRecord(review.reviewId, sceneId, decisions);
    return {
      sceneId,
      shots: review.shots.filter((s) => s.sceneId === sceneId).length,
      status: sceneStatusOf(record, sceneId),
      decisionId: record?.id ?? null,
      decidedAt: record?.at ?? null,
      decidedOn: record?.device ?? null,
    };
  });
}

/** `pending` while a scene is pending, `answered` when every scene was sent, `withdrawn` otherwise (some scenes withdrawn, none pending). */
export function reviewStatusOf(scenes: readonly Pick<ScriptSceneView, "status">[]): ScriptReviewStatus {
  if (scenes.some((s) => s.status === "pending")) return "pending";
  if (scenes.every((s) => s.status === "approved" || s.status === "returned")) return "answered";
  return "withdrawn";
}

export function reviewViewOf(review: ScriptReviewRecord, decisions: readonly ScriptReviewDecision[]): ScriptReviewView {
  const scenes = sceneViewsOf(review, decisions);
  return {
    reviewId: review.reviewId,
    channelId: review.channelId,
    episodeId: review.episodeId,
    version: review.version,
    title: review.title,
    note: review.note,
    source: review.source,
    copy: review.copy,
    shotCount: review.shots.length,
    scenes,
    missingImages: review.shots.filter((s) => s.image === null).map((s) => s.shotId),
    status: reviewStatusOf(scenes),
    submittedAt: review.submittedAt,
    device: review.device,
    requestId: review.requestId,
  };
}

/**
 * BL-297 (ADR 0082 §3, EPISODE_PAGE_PLAN.md D5): the episode view's entries -- per episode its latest version (highest `version`, then
 * the newest submit) that is not wholly withdrawn, one entry per scene of it that is not withdrawn, with the scene's status. Pure:
 * the store's snapshot only (no copy is read, no draft mark is touched).
 */
export function scriptEpisodeEntriesOf(snapshot: ScriptReviewsSnapshot, channelId: string): EpisodeEntry[] {
  const decisions = Object.values(snapshot.decisions);
  const latest = new Map<string, { review: ScriptReviewRecord; scenes: ScriptSceneView[] }>();
  for (const review of Object.values(snapshot.reviews)) {
    if (review.channelId !== channelId) continue;
    const scenes = sceneViewsOf(review, decisions).filter((s) => s.status !== "withdrawn");
    if (scenes.length === 0) continue;
    const key = episodeKeyOf(review.episodeId);
    const known = latest.get(key)?.review;
    if (!known || review.version > known.version || (review.version === known.version && review.submittedAt > known.submittedAt)) latest.set(key, { review, scenes });
  }
  return [...latest.values()].flatMap(({ review, scenes }) =>
    scenes.map((scene) => ({ episodeId: review.episodeId, stage: "script" as const, subject: `${episodeKeyOf(review.episodeId)}|${scene.sceneId}`, status: scene.status as Exclude<ScriptSceneStatus, "withdrawn"> }))
  );
}

/** Pending first, oldest first (the queue); then the rest, newest first. */
export function sortReviewViews<T extends Pick<ScriptReviewView, "status" | "submittedAt" | "reviewId">>(views: readonly T[]): T[] {
  const pending = views.filter((v) => v.status === "pending").sort((a, b) => a.submittedAt.localeCompare(b.submittedAt) || a.reviewId.localeCompare(b.reviewId));
  const rest = views.filter((v) => v.status !== "pending").sort((a, b) => b.submittedAt.localeCompare(a.submittedAt) || a.reviewId.localeCompare(b.reviewId));
  return [...pending, ...rest];
}

/** The first shot (in order) with no mark that was not sent; the first shot when every one is marked or sent; null without shots. */
export function firstUnseenShotId(shotIds: readonly string[], marked: ReadonlySet<string>, sent: ReadonlySet<string>): string | null {
  return shotIds.find((id) => !marked.has(id) && !sent.has(id)) ?? shotIds[0] ?? null;
}

/**
 * Stage 3, carry-over (plan §7 item 3, AC-SR-25c, open question 7): which «ок» of an earlier version of the same episode still holds
 * for a new version, by content hash -> the version it comes from. Only reviews of the same channel and `episodeId` with a LOWER version
 * count, and in them only each scene's deciding owner send (an unsent draft, a later non-deciding send, a withdrawal or a pending scene
 * never does). Per hash the newest earlier version that answered it decides: «ок» carries from that version, «вернуть» carries nothing;
 * a shot sent `unseen` is no answer, so an older answer of that hash still holds. Within one version a «вернуть» beats an «ок» (two shots
 * with the same text and frame, e.g. identical paragraphs). Derived on read, never stored: a v1 send that arrives by sync after v2 exists
 * counts at once.
 */
export function carryOverOf(
  review: Pick<ScriptReviewRecord, "reviewId" | "channelId" | "episodeId" | "version">,
  reviews: readonly ScriptReviewRecord[],
  decisions: readonly ScriptReviewDecision[]
): Map<string, number> {
  const earlier = reviews
    .filter((r) => r.reviewId !== review.reviewId && r.channelId === review.channelId && r.episodeId === review.episodeId && r.version < review.version)
    .sort((a, b) => a.version - b.version || a.reviewId.localeCompare(b.reviewId));
  const latest = new Map<string, { verdict: "ok" | "return"; version: number }>();
  for (const older of earlier) {
    for (const sceneId of scenesOfReview(older)) {
      const sent = sentSceneOf(decidingSceneRecord(older.reviewId, sceneId, decisions), sceneId);
      for (const shot of sent?.shots ?? []) {
        if (shot.verdict !== "ok" && shot.verdict !== "return") continue;
        // Review fix 5: a shot with no text and no frame carries nothing (every such shot has this one hash).
        if (shot.contentHash === EMPTY_SHOT_CONTENT_HASH) continue;
        const known = latest.get(shot.contentHash);
        if (known && known.version === older.version && known.verdict === "return") continue;
        latest.set(shot.contentHash, { verdict: shot.verdict, version: older.version });
      }
    }
  }
  const out = new Map<string, number>();
  for (const [hash, answer] of latest) if (answer.verdict === "ok") out.set(hash, answer.version);
  return out;
}
