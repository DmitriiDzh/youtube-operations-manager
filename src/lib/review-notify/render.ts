import { createHash } from "node:crypto";
import { REVIEW_NOTICE_FILE_PREFIX, REVIEW_NOTICE_FORMAT, type PlanReviewEntry, type PlanReviewFeed, type ReviewDecisionNotice, type ReviewNoticeKind } from "./contracts";

// BL-248 (REVIEW_NOTIFY_PLAN.md §4, §7): the pure rules -- file names, a plan pass's id, the Markdown. Nothing here reads the clock or
// names the computer that writes: the same decision gives the same name and the same bytes on any computer (AC-RN-16).

const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

const SAFE_PART = /^[A-Za-z0-9_-]+$/;
const MAX_PART = 64;
const CUT_PART = 48;

/**
 * One part of a file name (REVIEW_NOTIFY_PLAN.md §4): kept as it is when it is only `A-Z a-z 0-9 _ -` and at most 64 long;
 * otherwise every other character becomes `_`, it is cut to 48 and gets `~` + the first 8 hex of its own SHA-256 -- so two
 * different ids never share a name, and the same id always gives the same part.
 */
export function safeNamePart(raw: string): string {
  if (raw.length > 0 && raw.length <= MAX_PART && SAFE_PART.test(raw)) return raw;
  const replaced = raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, CUT_PART);
  return `${replaced}~${sha256Hex(raw).slice(0, 8)}`;
}

/** `REVIEW-DECISION-<kind>-<itemId>-<decisionId>.md`, deterministic from the decision's own ids. */
export function reviewFileName(kind: ReviewNoticeKind, itemId: string, decisionId: string): string {
  return `${REVIEW_NOTICE_FILE_PREFIX}-${kind}-${safeNamePart(itemId)}-${safeNamePart(decisionId)}.md`;
}

/** The ledger key of a single decision (unique across channels and kinds). */
export function singleLedgerKey(notice: Pick<ReviewDecisionNotice, "kind" | "channelId" | "itemId" | "decisionId">): string {
  return `${notice.kind}|${notice.channelId}|${notice.itemId}|${notice.decisionId}`;
}

/** The ledger key of a plan entry. */
export const planLedgerKey = (entryId: string) => `plan|${entryId}`;

/** A plan pass's decision id: the first 16 hex of the SHA-256 of its entry ids, sorted, joined with `\n` (§4). */
export function planPassId(entryIds: readonly string[]): string {
  return sha256Hex([...entryIds].sort().join("\n")).slice(0, 16);
}

/**
 * The stable id of a plan verdict / pick / «ни один не подходит» (§4). The time is in whole seconds: the same verdict read here (the
 * verdicts this computer sent) and later in the owning computer's report must give the same id, whatever millisecond precision
 * either side kept (review N1).
 */
export const planVerdictEntryId = (planId: string, itemKey: string, attemptRef: string, at: string, result: string) => `v|${planId}|${itemKey}|${attemptRef}|${utcSecondsOf(at)}|${result}`;
export const planPickEntryId = (planId: string, itemKey: string, attemptRef: string, at: string) => `p|${planId}|${itemKey}|${attemptRef}|${utcSecondsOf(at)}`;
export const planNoneFitsEntryId = (planId: string, itemKey: string, at: string) => `n|${planId}|${itemKey}|${utcSecondsOf(at)}`;

/** An ISO time as UTC in whole seconds (`2026-11-08T10:00:00Z`); a value that is not a time stays as it is. */
export function utcSecondsOf(at: string): string {
  const ms = Date.parse(at);
  return Number.isFinite(ms) ? `${new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19)}Z` : at;
}

/** An ISO time as UTC with milliseconds; a value that is not a time stays as it is. */
export function utcOf(at: string): string {
  const ms = Date.parse(at);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : at;
}

/** One line of text: a line break inside a value would start a new Markdown line. */
const oneLine = (value: string) => value.replace(/\s*[\r\n]+\s*/g, " ").trim();

/** A YAML scalar: JSON's quoting is valid YAML (double-quoted), null stays null. */
const yaml = (value: string | number | null) => (value === null ? "null" : typeof value === "number" ? String(value) : JSON.stringify(value));

/** A fenced block that the text inside can never close (a fence longer than any backtick run in it). */
function fenced(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}text\n${text}\n${fence}`;
}

/** Inline code that the value inside can never close. */
function code(raw: string): string {
  const value = oneLine(raw);
  const longest = Math.max(0, ...[...value.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = "`".repeat(longest + 1);
  return longest > 0 ? `${ticks} ${value} ${ticks}` : `${ticks}${value}${ticks}`;
}


const KIND_TITLE: Record<ReviewNoticeKind, string> = {
  clip: "clip",
  storyboard: "storyboard",
  render: "storyboard render («Ролик целиком»)",
  plan: "generation plan review pass",
  slot: "weekly-plan slot",
  package: "final release package (owner's package review)",
  template: "week template (dates by template)",
  image: "master still image",
  script: "script review by shot (scenes sent)",
  voice: "voice casting",
};

function frontMatter(fields: Array<[string, string | number | null]>): string {
  return ["---", ...fields.map(([key, value]) => `${key}: ${yaml(value)}`), "---"].join("\n");
}

function channelLine(channelName: string | null, channelId: string): string {
  return channelName ? `${oneLine(channelName)} (${code(channelId)})` : code(channelId);
}

/**
 * A sub-bullet whose value may span lines (BL-295 final fix 3): the first line after the label, every further line indented to the
 * bullet's content (4 spaces), so a line break, a leading `- ` or `## ` inside the text stays inside this bullet.
 */
function subBullet(label: string, value: string): string[] {
  const [first, ...rest] = value.replace(/\r\n?/g, "\n").split("\n");
  return [`  - ${label}: ${first}`, ...rest.map((line) => (line.trim() === "" ? "" : `    ${line}`))];
}

type ReturnedShot = NonNullable<ReviewDecisionNotice["scriptScenes"]>[number]["returned"][number];

/**
 * BL-295 final fix 3 (the Producer's request): a commented shot is never one line joined with « — » (a dash inside a line or an action
 * blurred where the comment starts). The shot id and start head the bullet; under it one «Line:» per line, «Action:» only when there is
 * one, «Text:» for the verbatim note (or the whole text of a send recorded before the parts), and the owner's comment last.
 */
function returnedShotLines(shot: ReturnedShot): string[] {
  const head = `- ${code(shot.shotId)}${shot.start ? ` · ${oneLine(shot.start)}` : ""}`;
  const parts = shot.parts ?? null;
  const body = parts
    ? parts.lines.length > 0 || parts.action !== null
      ? [...parts.lines.flatMap((line) => subBullet("Line", line)), ...(parts.action !== null ? subBullet("Action", parts.action) : [])]
      : subBullet("Text", parts.note ?? "(no text)")
    : subBullet("Text", shot.text ?? "(no text)");
  return [head, ...body, ...subBullet("Owner's comment", shot.comment)];
}

/** The Markdown of one single decision (REVIEW_NOTIFY_PLAN.md §7). */
export function renderDecisionNotice(notice: ReviewDecisionNotice): string {
  const decidedAt = utcOf(notice.decidedAt);
  const lines: string[] = [
    frontMatter([
      ["format", REVIEW_NOTICE_FORMAT],
      ["kind", notice.kind],
      ["channelId", notice.channelId],
      ["itemId", notice.itemId],
      ["decisionId", notice.decisionId],
      ["status", notice.status],
      ["decidedAt", decidedAt],
      ["decidedOn", notice.decidedOn],
    ]),
    "",
    `# Owner review decision: ${KIND_TITLE[notice.kind]} ${oneLine(notice.status)}`,
    "",
    `- Channel: ${channelLine(notice.channelName, notice.channelId)}`,
    `- Item: ${code(notice.itemId)}`,
    ...notice.context.map((line) => `- ${oneLine(line.label)}: ${oneLine(line.value)}`),
    `- Status: **${oneLine(notice.status)}**`,
    `- Decided at: ${decidedAt} (UTC)`,
    `- Decided on: ${notice.decidedOn ? oneLine(notice.decidedOn) : "unknown"}`,
    `- Decision id: ${code(notice.decisionId)}`,
    "",
    "## Owner's comment",
    "",
    notice.comment !== null && notice.comment.length > 0 ? fenced(notice.comment) : "(none)",
    "",
    // Owner TG 4817 (AC-TC-08): only when the decision carries timed comments, so every other notice stays byte-identical.
    ...((notice.timedComments ?? []).length > 0
      ? ["## Timed comments (moments of the video, in seconds and m:ss)", "", ...(notice.timedComments ?? []).map((c) => `- ${c.atSeconds} s (${c.time}): ${oneLine(c.text)}`), ""]
      : []),
    // BL-295 (SCRIPT_SHOT_REVIEW_PLAN.md §5): a section per sent scene, only on a script send (every other notice stays byte-identical).
    ...(notice.scriptScenes ?? []).flatMap((scene) => [
      `## Scene ${code(scene.sceneId)} -- ${oneLine(scene.status)}`,
      "",
      ...(scene.returned.length > 0
        ? scene.returned.flatMap(returnedShotLines)
        : ["- (no commented shots)"]),
      `- ok: ${scene.ok.length > 0 ? scene.ok.map((id) => code(id)).join(", ") : "(none)"}`,
      `- unseen: ${scene.unseen.length > 0 ? scene.unseen.map((id) => code(id)).join(", ") : "(none)"}`,
      "",
    ]),
    // Owner TG 4846 (AC-IS-07): the issues, only when there are some (every other notice stays byte-identical).
    ...((notice.issues ?? []).length > 0
      ? [
          "## Issues (each owner comment at a moment; answer them in the next package's `reviewReplies`)",
          "",
          ...(notice.issues ?? []).flatMap((issue) => [
            `- ${code(issue.id)} at ${issue.atSeconds} s (${issue.time}) -- ${oneLine(issue.state)}`,
            ...issue.thread.map((t) =>
              t.by === "owner"
                ? `  - owner (${oneLine(t.kind ?? "")}${t.at ? `, ${utcOf(t.at)}` : ""})${t.text ? `: ${oneLine(t.text)}` : ""}`
                : `  - agent (${oneLine(t.status ?? "")}${t.atSeconds !== undefined ? `, now ${t.atSeconds} s (${t.time ?? ""})` : ""}): ${oneLine(t.text ?? "")}`
            ),
          ]),
          "",
        ]
      : []),
    "## Attachments (relative to the channel folder)",
    "",
    ...(notice.attachments.length > 0 ? notice.attachments.map((p) => `- ${code(p)}`) : ["(none)"]),
    "",
    "## Where to find it",
    "",
    `- YT Manager: ${oneLine(notice.ytmPlace)}`,
    `- Read: ${code(oneLine(notice.readTool))}`,
    "",
  ];
  return lines.join("\n");
}

function markLine(mark: PlanReviewEntry["marks"][number]): string {
  const span = mark.end === null ? `${mark.start}s` : `${mark.start}s-${mark.end}s`;
  const region = mark.region ? ` region x=${mark.region.x} y=${mark.region.y} r=${mark.region.r}` : "";
  return `${span}${region}${mark.note ? `: ${oneLine(mark.note)}` : ""}`;
}

function entryHeading(entry: PlanReviewEntry): string {
  const attempt = entry.attemptRef ? ` / ${code(entry.attemptRef)}` : "";
  const what = entry.type === "verdict" ? (entry.result ?? "verdict") : entry.type === "pick" ? "picked" : "none fits («ни один не подходит»)";
  return `### ${code(entry.itemKey)}${attempt}: ${what}`;
}

function entryBlock(entry: PlanReviewEntry): string[] {
  const lines = [entryHeading(entry), ""];
  if (entry.groupId) lines.push(`- Wave: ${code(entry.groupId)}`);
  if (entry.rating !== null) lines.push(`- Rating: ${entry.rating}/10`);
  if (entry.reasons.length > 0) lines.push(`- Reasons: ${entry.reasons.map(oneLine).join(", ")}`);
  if (entry.marks.length > 0) lines.push("- Marks:", ...entry.marks.map((m) => `  - ${markLine(m)}`));
  lines.push(`- At: ${utcOf(entry.at)} (UTC), on ${entry.device ? oneLine(entry.device) : "unknown"}`);
  lines.push("");
  lines.push(entry.note !== null && entry.note.length > 0 ? fenced(entry.note) : "(no note)");
  lines.push("");
  return lines;
}

/** Entries in the file's order: oldest first, then by id. */
export function sortPlanEntries(entries: readonly PlanReviewEntry[]): PlanReviewEntry[] {
  return [...entries].sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0) || a.entryId.localeCompare(b.entryId));
}

/** The Markdown of one plan review pass (REVIEW_NOTIFY_PLAN.md §3, §7). */
export function renderPlanPass(feed: Omit<PlanReviewFeed, "entries" | "waveFinishedAt">, entries: readonly PlanReviewEntry[], passId: string): string {
  const sorted = sortPlanEntries(entries);
  const newest = sorted[sorted.length - 1];
  const decidedAt = newest ? utcOf(newest.at) : null;
  const devices = [...new Set(sorted.map((e) => e.device).filter((d): d is string => !!d))].sort();
  const count = (type: PlanReviewEntry["type"], result?: "accepted" | "rejected") => sorted.filter((e) => e.type === type && (result === undefined || e.result === result)).length;
  const lines: string[] = [
    frontMatter([
      ["format", REVIEW_NOTICE_FORMAT],
      ["kind", "plan"],
      ["channelId", feed.channelId],
      ["itemId", feed.planId],
      ["decisionId", passId],
      ["status", "reviewed"],
      ["decidedAt", decidedAt],
      ["decidedOn", devices.length > 0 ? devices.join(", ") : null],
      ["entries", sorted.length],
    ]),
    "",
    `# Owner review pass: generation plan ${feed.title ? oneLine(feed.title) : oneLine(feed.planId)}`,
    "",
    `- Channel: ${channelLine(feed.channelName, feed.channelId)}`,
    `- Plan: ${code(feed.planId)}${feed.title ? ` (${oneLine(feed.title)})` : ""}`,
    ...(feed.video ? [`- Video: ${oneLine(feed.video)}`] : []),
    `- Status: **reviewed** — accepted ${count("verdict", "accepted")}, rejected ${count("verdict", "rejected")}, picked ${count("pick")}, none fits ${count("none_fits")}`,
    `- Last decision at: ${decidedAt ?? "unknown"} (UTC)`,
    `- Decided on: ${devices.length > 0 ? devices.map(oneLine).join(", ") : "unknown"}`,
    `- Pass id: ${code(passId)}`,
    "",
    "## Decisions",
    "",
    ...sorted.flatMap(entryBlock),
    "## Where to find it",
    "",
    `- YT Manager: ${oneLine(feed.ytmPlace)}`,
    `- Read: ${code(oneLine(feed.readTool))}`,
    "",
  ];
  return lines.join("\n");
}
