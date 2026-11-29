import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReviewIssue } from "@/lib/package-reviews/issues";
import type { IssueAction } from "@/lib/package-reviews/timed-comments";
import { IssueList } from "./package-review-workspace";
import { createTranslator } from "@/lib/ui-text";
import { decisionBody, DEFAULT_ISSUE_FILTER, issueBadgeCounts, issueFilterCounts, issueVisible, storedIssueFilter, toggledIssueFilter, type IssueFilter } from "./package-reviews-model";

// Owner TG 5166: in «Замечания с прошлых проверок» the counts «открыто» / «закрыто» are two chips filtering the list. Each click
// switches its category; a category that is on shows its issues; at first only «открыто» is on. «закрыто» is every state but
// `open` (`resolved` «принято» and `noted` «на будущее»). The filter is view-only: an answer waiting in the draft is still sent
// with the decision, and its issue stays in sight. Expected values below are stated by hand from that requirement.

const issue = (id: string, atSeconds: number, state: ReviewIssue["state"]): ReviewIssue => ({
  id,
  atSeconds,
  originalAtSeconds: atSeconds,
  text: `comment ${id}`,
  state,
  openedIn: "d1",
  thread: [{ by: "owner", kind: "opened", text: `comment ${id}`, at: "2026-11-01T00:00:00Z" }],
});
// I1 open, I2 resolved, I3 noted, I4 open (the list's order is by time).
const ISSUES = [issue("a", 10, "open"), issue("b", 20, "resolved"), issue("c", 30, "noted"), issue("d", 40, "open")];
const none: { actions: IssueAction[]; editing: string | null; active: string | null } = { actions: [], editing: null, active: null };
const shown = (filter: IssueFilter, pinned = none) => ISSUES.filter((i) => issueVisible(i, filter, pinned)).map((i) => i.id);

const render = (props: { actions?: IssueAction[]; initialFilter?: IssueFilter; issues?: ReviewIssue[] } = {}) =>
  renderToStaticMarkup(
    createElement(IssueList, {
      issues: props.issues ?? ISSUES,
      actions: props.actions ?? [],
      canAct: true,
      active: null,
      onSeek: () => undefined,
      onActions: () => assert.fail("rendering never changes the answers"),
      initialFilter: props.initialFilter,
    })
  );
const rowsOf = (html: string) => [...html.matchAll(/data-comment="([^"]+)"/g)].map((m) => m[1]);
const chipsOf = (html: string) => [...html.matchAll(/<button[^>]*aria-pressed="(true|false)"[^>]*>(.*?)<\/button>/g)].map((m) => [m[2].replace(/<[^>]+>/g, ""), m[1]]);

test("TG 5166: «закрыто» counts every state but open (resolved and noted); «открыто» the open ones", () => {
  assert.deepEqual(issueFilterCounts(ISSUES), { open: 2, closed: 2 });
  assert.deepEqual(issueFilterCounts([]), { open: 0, closed: 0 });
  assert.deepEqual(issueFilterCounts([issue("x", 1, "resolved"), issue("y", 2, "resolved")]), { open: 0, closed: 2 });
});

test("TG 5166: at first only the open issues show", () => {
  assert.deepEqual(DEFAULT_ISSUE_FILTER, { open: true, closed: false });
  assert.deepEqual(shown(DEFAULT_ISSUE_FILTER), ["a", "d"]);
});

test("TG 5166: each click switches its own category on or off", () => {
  const both = toggledIssueFilter(DEFAULT_ISSUE_FILTER, "closed");
  assert.deepEqual(both, { open: true, closed: true });
  assert.deepEqual(shown(both), ["a", "b", "c", "d"]);
  const closedOnly = toggledIssueFilter(both, "open");
  assert.deepEqual(closedOnly, { open: false, closed: true });
  assert.deepEqual(shown(closedOnly), ["b", "c"]);
  const off = toggledIssueFilter(closedOnly, "closed");
  assert.deepEqual(off, { open: false, closed: false });
  assert.deepEqual(shown(off), []);
  assert.deepEqual(toggledIssueFilter(off, "open"), DEFAULT_ISSUE_FILTER);
});

test("TG 5166: an issue with a waiting answer, the one being followed up or the one picked on the timeline stays in sight", () => {
  const off = { open: false, closed: false };
  assert.deepEqual(shown(DEFAULT_ISSUE_FILTER, { ...none, actions: [{ issueId: "b", kind: "follow_up", text: "still wrong" }] }), ["a", "b", "d"]);
  assert.deepEqual(shown(off, { ...none, actions: [{ issueId: "a", kind: "resolved" }] }), ["a"]);
  assert.deepEqual(shown(DEFAULT_ISSUE_FILTER, { ...none, editing: "c" }), ["a", "c", "d"]);
  assert.deepEqual(shown(DEFAULT_ISSUE_FILTER, { ...none, active: "b" }), ["a", "b", "d"]);
});

test("TG 5166: the remembered filter is two booleans, anything else is the default", () => {
  assert.deepEqual(storedIssueFilter(null), DEFAULT_ISSUE_FILTER);
  assert.deepEqual(storedIssueFilter('{"open":false,"closed":true}'), { open: false, closed: true });
  assert.deepEqual(storedIssueFilter('{"open":false,"closed":false}'), { open: false, closed: false });
  assert.deepEqual(storedIssueFilter("not json"), DEFAULT_ISSUE_FILTER);
  assert.deepEqual(storedIssueFilter('{"open":1,"closed":true}'), DEFAULT_ISSUE_FILTER);
  assert.deepEqual(storedIssueFilter("[]"), DEFAULT_ISSUE_FILTER);
});

test("TG 5166 render: two pressed/unpressed chips with their counts; only open rows, labels kept from the whole list", () => {
  const html = render();
  assert.deepEqual(chipsOf(html), [["open2", "true"], ["closed2", "false"]]);
  assert.match(html, /role="group" aria-label="Which issues to show"/);
  assert.deepEqual(rowsOf(html), ["a", "d"]);
  // The second open issue is still I4, as on the timeline.
  assert.match(html, />I4</);
  assert.doesNotMatch(html, />I2</);
  assert.doesNotMatch(html, /Choose which issues to show/);
});

test("TG 5166 render: a chip with no issues is still shown", () => {
  const html = render({ issues: [issue("x", 1, "resolved")] });
  assert.deepEqual(chipsOf(html), [["open0", "true"], ["closed1", "false"]]);
});

test("TG 5166 render: both chips off -- a hint instead of an empty list", () => {
  const html = render({ initialFilter: { open: false, closed: false } });
  assert.deepEqual(chipsOf(html), [["open2", "false"], ["closed2", "false"]]);
  assert.deepEqual(rowsOf(html), []);
  assert.match(html, /Choose which issues to show\./);
});

test("TG 5166 render: a hidden category's issue with a waiting answer stays, says why, and the answer still goes with the decision", () => {
  const actions: IssueAction[] = [{ issueId: "c", kind: "follow_up", text: "still wrong" }];
  const html = render({ actions });
  assert.deepEqual(rowsOf(html), ["a", "c", "d"]);
  assert.match(html, /Goes with your decision: «still wrong»/);
  assert.match(html, /Shown because your answer goes with the decision\./);
  assert.match(html, /Undo/);
  // An open issue's answer under the open chip needs no such note.
  assert.doesNotMatch(render({ actions: [{ issueId: "a", kind: "resolved" }] }), /Shown because/);
  // The decision carries every waiting answer; the filter is not part of it.
  assert.deepEqual(decisionBody("f".repeat(64), "approved", "", [], null, actions).issueActions, actions);
});

test("TG 5166: the video row's badge counts like the chips -- closed is resolved plus noted", () => {
  assert.deepEqual(issueBadgeCounts({ open: 2, resolved: 26, noted: 0 }), { open: 2, closed: 26 });
  assert.deepEqual(issueBadgeCounts({ open: 1, resolved: 3, noted: 4 }), { open: 1, closed: 7 });
  assert.deepEqual(issueBadgeCounts(undefined), { open: 0, closed: 0 });
  // The chips' fixture: two open, one resolved, one noted.
  assert.deepEqual(issueBadgeCounts({ open: 2, resolved: 1, noted: 1 }), issueFilterCounts(ISSUES));
  assert.equal(createTranslator("ru")("packageReviews.issues.counts", issueBadgeCounts({ open: 2, resolved: 20, noted: 6 })), "открыто 2 · закрыто 26");
  assert.equal(createTranslator("en")("packageReviews.issues.countsShort", issueBadgeCounts({ open: 2, resolved: 20, noted: 6 })), "2 open · 26 ✓");
});
