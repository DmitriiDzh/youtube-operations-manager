import { DomainError, isDomainError } from "@/lib/shared-domain";

export { DomainError, isDomainError };

// BL-295 (ADR 0080, SCRIPT_SHOT_REVIEW_PLAN.md §3): a channel's script-by-shot reviews, the same on every computer -- the
// image-reviews family's shape. One Automerge document per channel; `reviews` and `decisions` are two flat maps that exist from the
// genesis: a review is assigned whole once under its id and never edited, a decision (an owner's send, the Producer's withdrawal) under
// a fresh id. The shots' text is NOT here: it stays in YTM's pinned copy in the channel folder (`copy`); a send carries the text of
// each shot it reports with a comment. The status is derived by the script-reviews module; this family stores.

export type ScriptReviewSourceKind = "shot_cards" | "text";

/** One shot as submitted: its frame pinned (size + SHA-256), or null when no frame was there at submit. */
export type ScriptReviewShotRecord = {
  shotId: string;
  sceneId: string;
  image: { path: string; sizeBytes: number; sha256: string } | null;
  contentHash: string;
};

export type ScriptReviewRecord = {
  reviewId: string;
  channelId: string;
  episodeId: string;
  /** 1 + the highest version of the same episode in the channel, assigned by YTM. */
  version: number;
  title: string | null;
  note: string | null;
  /** The Producer's file as submitted (relative to the channel folder). */
  source: { kind: ScriptReviewSourceKind; path: string; sizeBytes: number; sha256: string };
  /** YTM's own validated copy under `99 Data Exchange/From YTM/script-reviews/<reviewId>/` (relative to the channel folder). */
  copy: { path: string; sizeBytes: number; sha256: string };
  shots: ScriptReviewShotRecord[];
  submittedAt: string;
  /** The Producer token that submitted it. */
  submittedBy: string;
  device: string | null;
  requestId: string | null;
};

export type ScriptShotVerdict = "ok" | "return" | "unseen";

/** One shot in a send. `start`, `text` (and `comment`) only on a shot sent with a comment (`return`). */
export type ScriptReviewSentShot = {
  shotId: string;
  verdict: ScriptShotVerdict;
  comment: string | null;
  contentHash: string;
  /** The shot had no frame at submit: an «ок» on it is on the text only. */
  imageless: boolean;
  /** The shot's start as shown («≈2:24» when approximate), on a commented shot. */
  start: string | null;
  /** The shot's text as the owner read it (lines, action or note), on a commented shot. */
  text: string | null;
};

export type ScriptReviewSentScene = { sceneId: string; status: "approved" | "returned"; shots: ScriptReviewSentShot[] };

/** The owner's send (kind `sent`, one or more scenes) or the Producer's withdrawal (kind `withdrawn`, no scenes); never edited. */
export type ScriptReviewDecision = {
  id: string;
  reviewId: string;
  kind: "sent" | "withdrawn";
  by: "owner" | "producer";
  at: string;
  device: string | null;
  scenes: ScriptReviewSentScene[];
};

export type ScriptReviewsDocument = {
  format: "ytm-script-reviews";
  version: 1;
  channelId: string;
  reviews: Record<string, ScriptReviewRecord>;
  decisions: Record<string, ScriptReviewDecision>;
};

/** The whole document as plain data (empty maps for a channel without a document yet). */
export type ScriptReviewsSnapshot = Pick<ScriptReviewsDocument, "reviews" | "decisions">;

export type MergeResult = { newConflicts: [] };
