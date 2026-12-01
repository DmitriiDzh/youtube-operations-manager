import type { PackageReviewChangesView, ReviewChangeMark, ReviewChangeRow } from "@/lib/package-reviews/review-changes-view";
import type { UiTextKey } from "@/lib/ui-text";

// BL-281 stage 4 (REVIEW_CHANGES_PLAN.md §5.6, AC-RC-29; owner TG 5304/5308/5311): the review screen's walk through the changes since
// the owner's last decision -- the stops of «следующее / предыдущее изменение», the windows «только изменения» plays (each change with
// 2 s before and after, the rest skipped), and the one-line state above the list. Pure.

/** «Только изменения» plays this much before and after each change. */
export const CHANGE_WINDOW_PAD_SECONDS = 2;
/** A stop this close to the playhead counts as "here": «следующее» goes past it, «предыдущее» before it. */
const STOP_EPSILON = 0.25;

/** The change rows' flag numbers on the timeline and in the list: Δ1, Δ2... in time order (apart from the owner's 1, 2 and I1, I2). */
export function changeLabel(index: number): string {
  return `Δ${index + 1}`;
}

/** Where «следующее / предыдущее изменение» stop: every row's start, in time order, once each. */
export function changeStops(rows: readonly Pick<ReviewChangeRow, "fromSeconds">[]): number[] {
  return [...new Set(rows.map((r) => r.fromSeconds))].sort((a, b) => a - b);
}

/** The next (1) or previous (-1) stop from the playhead, or null when there is none that way. */
export function nextChangeStop(stops: readonly number[], current: number, direction: 1 | -1): number | null {
  if (direction === 1) return stops.find((s) => s > current + STOP_EPSILON) ?? null;
  for (let i = stops.length - 1; i >= 0; i -= 1) if (stops[i] < current - STOP_EPSILON) return stops[i];
  return null;
}

export type ChangeWindow = { start: number; end: number };

/**
 * The windows «только изменения» plays: every row and every detected band, 2 s before and after (never before 0), overlapping ones
 * merged, in time order.
 */
export function changeWindows(view: PackageReviewChangesView | null): ChangeWindow[] {
  if (!view || view.state === "first_review") return [];
  const spans = [...view.rows, ...(view.state === "ready" ? view.bands : [])].map((r) => ({ start: Math.max(0, r.fromSeconds - CHANGE_WINDOW_PAD_SECONDS), end: r.toSeconds + CHANGE_WINDOW_PAD_SECONDS }));
  spans.sort((a, b) => a.start - b.start);
  const out: ChangeWindow[] = [];
  for (const s of spans) {
    const last = out.at(-1);
    if (last && s.start <= last.end) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out;
}

/** What «только изменения» does at the playhead: keep playing inside a window, jump to the next one from a gap, stop after the last. */
export function onlyChangesStep(current: number, windows: readonly ChangeWindow[]): { kind: "stay" } | { kind: "jump"; to: number } | { kind: "end" } {
  if (windows.some((w) => current >= w.start - 0.05 && current < w.end)) return { kind: "stay" };
  const next = windows.find((w) => w.start > current);
  return next ? { kind: "jump", to: next.start } : { kind: "end" };
}

/** The flag tone of a row: a detected change (and an entry nothing could be compared for), ❔ nothing detected or an entry with an error (dashed), ⚠️ no comment. */
export function changeFlagTone(mark: ReviewChangeMark): "change" | "changeQuestion" | "changeMissing" {
  return mark === "nothing_detected" || mark === "malformed" ? "changeQuestion" : mark === "uncommented" ? "changeMissing" : "change";
}

/** The state line above the list (one sentence the owner reads first). Null: nothing to say. */
export function changesStateLine(view: PackageReviewChangesView | null): { key: UiTextKey; params?: Record<string, string | number> } | null {
  if (!view) return null;
  if (view.state === "first_review") return { key: "packageReviews.changes.state.firstReview" };
  if (view.state === "unavailable") return { key: "packageReviews.changes.state.unavailable", params: { reason: view.reason } };
  const total = view.rows.length + view.packaging.length;
  const missing = view.rows.filter((r) => r.mark === "uncommented").length + view.packaging.filter((p) => p.mark === "uncommented").length;
  if (total === 0) return { key: "packageReviews.changes.state.none" };
  if (missing > 0) return { key: "packageReviews.changes.state.missing", params: { count: total, missing } };
  return { key: "packageReviews.changes.state.allCommented", params: { count: total } };
}
