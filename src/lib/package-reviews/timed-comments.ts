// Owner TG 4817 (PACKAGE_REVIEW_PLAN.md AC-TC-01..09): the owner's comments bound to a moment of the package's video. BL-293
// (CLIP_REVIEWS_PLAN.md item 22, AC-LC-02): the pure rules moved to the shared `@/lib/timed-comments` (the clip review uses them too);
// they are re-exported here unchanged, so every reader of this file keeps its imports. Only the issue rules (owner TG 4846) are the
// package review's own. Import-free apart from that shared module: the review screen (a client component) uses it.
import { TIMED_COMMENT_CONTROL, TIMED_COMMENT_ID, TIMED_COMMENT_LIMITS, roundSeconds, withCommentIds } from "@/lib/timed-comments";

export {
  TIMED_COMMENT_CONTROL,
  TIMED_COMMENT_LIMITS,
  clockOf,
  commentIsTimedText,
  roundSeconds,
  timedCommentsAsText,
  timedCommentsReadout,
  wellFormedDraft,
  wellFormedTimedComments,
  type DraftTimedComment,
  type TimedComment,
  type TimedCommentReadout,
} from "@/lib/timed-comments";

/** An issue id: a decision id (`pr_` + 16) and its comment number. */
export const ISSUE_ID = TIMED_COMMENT_ID;

/** AC-IS-02: the issue ids of a decision's timed comments -- `<decisionId>.<n>`, n = 1.. in time order (a stored id is kept). */
export const withIssueIds = withCommentIds;

// --- Owner TG 4846 (PACKAGE_REVIEW_PLAN.md AC-IS-01..08): issues across package versions ------------------------------------

/** The factory's answer to one issue, as `reviewReplies` of a re-packaged manifest states it (AC-IS-03). */
export type IssueReply = { issueId: string; status: "fixed" | "not_fixed" | "partly"; text: string; atSeconds?: number };
/** The owner's action on an existing issue, sent with his next approve / return (AC-IS-04). */
export type IssueAction = { issueId: string; kind: "resolved" | "follow_up"; text?: string };

export const ISSUE_LIMITS = Object.freeze({ replies: 200, replyText: 2000, actions: 200 });
const REPLY_STATUSES: readonly string[] = ["fixed", "not_fixed", "partly"];
/** A reply may span lines (no other control characters). */
const REPLY_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f]/;

/** `reviewReplies` read leniently: the well-formed answers, one per issue (the last wins); anything else is ignored (AC-IS-03). */
export function wellFormedReplies(value: unknown): IssueReply[] {
  if (!Array.isArray(value)) return [];
  const byIssue = new Map<string, IssueReply>();
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.issueId !== "string" || !ISSUE_ID.test(r.issueId) || typeof r.status !== "string" || !REPLY_STATUSES.includes(r.status)) continue;
    if (typeof r.text !== "string") continue;
    const text = r.text.trim();
    if (text === "" || text.length > ISSUE_LIMITS.replyText || REPLY_CONTROL.test(text)) continue;
    const at = typeof r.atSeconds === "number" && Number.isFinite(r.atSeconds) && r.atSeconds >= 0 && r.atSeconds <= TIMED_COMMENT_LIMITS.maxSeconds ? roundSeconds(r.atSeconds) : undefined;
    byIssue.set(r.issueId, { issueId: r.issueId, status: r.status as IssueReply["status"], text, ...(at !== undefined ? { atSeconds: at } : {}) });
    if (byIssue.size >= ISSUE_LIMITS.replies) break;
  }
  return [...byIssue.values()];
}

/** The owner's issue actions read leniently: one per issue (the last wins); a follow-up needs a one-line text (AC-IS-04). */
export function wellFormedIssueActions(value: unknown): IssueAction[] {
  if (!Array.isArray(value)) return [];
  const byIssue = new Map<string, IssueAction>();
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const a = raw as Record<string, unknown>;
    if (typeof a.issueId !== "string" || !ISSUE_ID.test(a.issueId)) continue;
    if (a.kind === "resolved") byIssue.set(a.issueId, { issueId: a.issueId, kind: "resolved" });
    else if (a.kind === "follow_up" && typeof a.text === "string") {
      const text = a.text.trim();
      if (text && text.length <= TIMED_COMMENT_LIMITS.text && !TIMED_COMMENT_CONTROL.test(text)) byIssue.set(a.issueId, { issueId: a.issueId, kind: "follow_up", text });
    }
    if (byIssue.size >= ISSUE_LIMITS.actions) break;
  }
  return [...byIssue.values()];
}
