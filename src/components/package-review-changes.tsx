"use client";

import type { ReviewIssue } from "@/lib/package-reviews/issues";
import type { PackageReviewChangesView, PackagingChangeRow, ReviewChangeMark, ReviewChangeRow } from "@/lib/package-reviews/review-changes-view";
import type { UiTextKey } from "@/lib/ui-text";
import { changeLabel, changesStateLine } from "./package-review-changes-model";
import { formatPlayerTime } from "./media-review-player";
import { issueLabel } from "./package-reviews-model";
import { useUiText } from "./ui-text-provider";

// BL-281 stage 4 (REVIEW_CHANGES_PLAN.md §5.6, AC-RC-29/30; owner TG 5304/5308/5311): «Изменения с прошлой проверки» on the owner's
// review card -- one line saying where things stand (all commented / сверка недоступна / first review / nothing changed), then one
// row per change in time order (Δ1, Δ2... -- the same numbers as the teal flags on the timeline; a click seeks there, paused), each
// with its time range, its areas, the agent's comment and what the program found under it; then «Упаковка тоже изменилась» --
// the title, description, tags, thumbnail, translations and caption files that differ, untimed, each with the agent's comment.

const MARK_KEYS: Record<ReviewChangeMark, UiTextKey> = {
  detected: "packageReviews.changes.mark.detected",
  nothing_detected: "packageReviews.changes.mark.nothing_detected",
  uncommented: "packageReviews.changes.mark.uncommented",
  unchecked: "packageReviews.changes.mark.unchecked",
  malformed: "packageReviews.changes.mark.malformed",
};
/** ✅ ❔ ⚠️, and a neutral dot where nothing was compared. */
const MARK_SYMBOLS: Record<ReviewChangeMark, string> = { detected: "✅", nothing_detected: "❔", uncommented: "⚠️", unchecked: "•", malformed: "✎" };
const AREA_KEYS: Record<string, UiTextKey> = {
  picture: "packageReviews.changes.area.picture",
  sound: "packageReviews.changes.area.sound",
  on_screen_text: "packageReviews.changes.area.on_screen_text",
  subtitles: "packageReviews.changes.area.subtitles",
  timing: "packageReviews.changes.area.timing",
};
const FIELD_KEYS: Record<PackagingChangeRow["field"], UiTextKey> = {
  title: "packageReviews.changes.field.title",
  description: "packageReviews.changes.field.description",
  chapters: "packageReviews.changes.field.chapters",
  tags: "packageReviews.changes.field.tags",
  thumbnail: "packageReviews.changes.field.thumbnail",
  localizations: "packageReviews.changes.field.localizations",
  captions: "packageReviews.changes.field.captions",
};
const REASON_KEYS: Record<string, UiTextKey> = {
  no_baseline: "packageReviews.changes.reason.no_baseline",
  no_video_sha256: "packageReviews.changes.reason.no_video_sha256",
  check_failed: "packageReviews.changes.reason.check_failed",
  check_timeout: "packageReviews.changes.reason.check_timeout",
  frame_rate_differs: "packageReviews.changes.reason.frame_rate_differs",
  format_differs: "packageReviews.changes.reason.format_differs",
  empty: "packageReviews.changes.reason.empty",
  compare_failed: "packageReviews.changes.reason.compare_failed",
};

export function rangeLabel(fromSeconds: number, toSeconds: number): string {
  return toSeconds - fromSeconds < 0.05 ? formatPlayerTime(fromSeconds) : `${formatPlayerTime(fromSeconds)}–${formatPlayerTime(toSeconds)}`;
}

export function ReviewChangesList({
  view,
  issues,
  active,
  onSeek,
  thumbnailSrc,
  formatWhen,
}: {
  view: PackageReviewChangesView;
  /** The video's issues, so an entry answering one names it as on the timeline (I1, I2...). */
  issues: readonly ReviewIssue[];
  active: string | null;
  onSeek: (id: string, seconds: number) => void;
  /** The package's current thumbnail (a replaced cover is shown new; the old file is overwritten in place). */
  thumbnailSrc: string | null;
  formatWhen: (iso: string) => string;
}) {
  const { t, formatNumber } = useUiText();
  const line = changesStateLine(view);
  const lineText = line ? t(line.key, line.key === "packageReviews.changes.state.unavailable" && view.state === "unavailable" ? { reason: t(REASON_KEYS[view.reason] ?? "packageReviews.changes.reason.compare_failed") } : line.params) : null;
  const warn = view.state === "unavailable" || (view.state === "ready" && (view.rows.some((r) => r.mark === "uncommented") || view.packaging.some((p) => p.mark === "uncommented")));
  const issueNames = new Map(issues.map((issue, i) => [issue.id, issueLabel(i)]));
  return (
    <section aria-label={t("packageReviews.changes.title")} className="space-y-1.5 rounded-md border border-teal-900/70 bg-teal-950/20 p-2">
      <h3 className="text-sm font-medium text-zinc-100">{t("packageReviews.changes.title")}</h3>
      {lineText && (
        <p data-changes-state={view.state} className={`text-xs font-medium ${warn ? "text-orange-300" : "text-teal-200"}`}>
          {lineText}
        </p>
      )}
      {view.state !== "first_review" && view.baseline && (
        <p className="text-[11px] text-zinc-500">{t(view.baseline.decision === "returned" ? "packageReviews.changes.baseline.returned" : "packageReviews.changes.baseline.approved", { when: formatWhen(view.baseline.decidedAt) })}</p>
      )}
      {view.state === "unavailable" && view.rows.length + view.packaging.length > 0 && <p className="text-[11px] text-zinc-400">{t("packageReviews.changes.uncheckedNote")}</p>}
      {view.state !== "first_review" && view.rows.length > 0 && (
        <ol className="space-y-1">
          {view.rows.map((row, i) => (
            <ChangeRow key={row.id} row={row} label={changeLabel(i)} active={active === row.id} view={view} issueNames={issueNames} onSeek={onSeek} />
          ))}
        </ol>
      )}
      {view.state !== "first_review" && view.malformed > 0 && <p className="text-[11px] text-orange-300">{t("packageReviews.changes.malformed", { count: formatNumber(view.malformed) })}</p>}
      {view.state !== "first_review" && view.packaging.length > 0 && <PackagingChanges rows={view.packaging} thumbnailSrc={thumbnailSrc} />}
    </section>
  );
}

function ChangeRow({ row, label, active, view, issueNames, onSeek }: { row: ReviewChangeRow; label: string; active: boolean; view: Exclude<PackageReviewChangesView, { state: "first_review" }>; issueNames: Map<string, string>; onSeek: (id: string, seconds: number) => void }) {
  const { t, formatNumber } = useUiText();
  const bands = view.state === "ready" ? row.bands.map((b) => view.bands[b]).filter(Boolean) : [];
  const found = bands.map((b) => `${rangeLabel(b.fromSeconds, b.toSeconds)} ${b.kinds.map((k) => t(AREA_KEYS[k])).join(", ")}`).join("; ");
  const removed = bands.reduce((sum, b) => sum + (b.removedSeconds ?? 0), 0);
  const inserted = bands.reduce((sum, b) => sum + (b.insertedSeconds ?? 0), 0);
  const answers = row.issueIds.map((id) => issueNames.get(id)).filter((name): name is string => Boolean(name));
  const missing = row.mark === "uncommented";
  return (
    <li data-change={row.id} data-mark={row.mark} className={`space-y-0.5 rounded-md px-1.5 py-1 ${active ? (missing ? "bg-red-500/10 ring-1 ring-red-500/40" : "bg-teal-500/10 ring-1 ring-teal-500/40") : "hover:bg-zinc-900"}`}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <span role="img" aria-label={t(MARK_KEYS[row.mark])} title={t(MARK_KEYS[row.mark])} className={`w-4 shrink-0 text-center text-xs ${row.mark === "unchecked" ? "text-zinc-500" : row.mark === "malformed" ? "text-orange-300" : ""}`}>
          {MARK_SYMBOLS[row.mark]}
        </span>
        <span className={`flex h-5 min-w-5 shrink-0 items-center justify-center rounded-sm border-l-2 px-1 text-[11px] font-semibold tabular-nums ${missing ? "border-red-400 bg-red-950 text-red-100" : row.mark === "nothing_detected" ? "border-dashed border-teal-400/70 bg-zinc-900 text-teal-200" : "border-teal-400 bg-teal-950 text-teal-100"}`}>{label}</span>
        <button type="button" onClick={() => onSeek(row.id, row.fromSeconds)} title={t("packageReviews.timed.seek", { time: formatPlayerTime(row.fromSeconds) })} className={`shrink-0 font-mono text-xs hover:text-white ${missing ? "text-red-200" : "text-teal-200"}`}>
          {rangeLabel(row.fromSeconds, row.toSeconds)}
        </button>
        <span className="text-[11px] text-zinc-400">{row.areas.map((a) => t(AREA_KEYS[a] ?? "packageReviews.changes.area.picture")).join(" · ")}</span>
      </div>
      <p className={`break-words pl-6 text-sm ${row.text ? "text-zinc-200" : "italic text-red-200"}`}>{row.text ?? t("packageReviews.changes.noComment")}</p>
      {(row.mark === "nothing_detected" || row.mark === "malformed" || found || removed > 0 || inserted > 0 || answers.length > 0) && (
        <p className="pl-6 text-[11px] text-zinc-500">
          {[
            row.mark === "nothing_detected" ? t("packageReviews.changes.mark.nothing_detected") : null,
            row.mark === "malformed" ? t("packageReviews.changes.malformedRow") : null,
            found ? t("packageReviews.changes.found", { list: found }) : null,
            removed > 0 ? t("packageReviews.changes.removed", { seconds: formatNumber(Math.round(removed * 10) / 10) }) : null,
            inserted > 0 ? t("packageReviews.changes.inserted", { seconds: formatNumber(Math.round(inserted * 10) / 10) }) : null,
            answers.length > 0 ? t("packageReviews.changes.answers", { issues: answers.join(", ") }) : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      )}
    </li>
  );
}

function PackagingChanges({ rows, thumbnailSrc }: { rows: PackagingChangeRow[]; thumbnailSrc: string | null }) {
  const { t } = useUiText();
  return (
    <div className="space-y-1 border-t border-teal-900/60 pt-1.5">
      <p className="text-xs font-medium text-zinc-300">{t("packageReviews.changes.packaging.title")}</p>
      <ul className="space-y-1.5">
        {rows.map((row) => (
          <li key={row.field} data-packaging={row.field} data-mark={row.mark} className="space-y-0.5 rounded-md bg-zinc-900/40 px-1.5 py-1">
            <div className="flex items-center gap-2">
              <span role="img" aria-label={t(MARK_KEYS[row.mark])} title={t(MARK_KEYS[row.mark])} className={`w-4 shrink-0 text-center text-xs ${row.mark === "unchecked" ? "text-zinc-500" : ""}`}>
                {MARK_SYMBOLS[row.mark]}
              </span>
              <span className="text-xs font-medium text-zinc-200">{t(FIELD_KEYS[row.field])}</span>
            </div>
            {row.detail?.field === "title" && (
              <div className="space-y-0.5 pl-6 text-xs">
                <p className="break-words text-zinc-500">
                  <span className="mr-1">{t("packageReviews.changes.packaging.before")}</span>
                  <span className="line-through decoration-zinc-600">{row.detail.before}</span>
                </p>
                <p className="break-words text-zinc-200">
                  <span className="mr-1 text-zinc-500">{t("packageReviews.changes.packaging.after")}</span>
                  {row.detail.after}
                </p>
              </div>
            )}
            {row.detail?.field === "tags" && (
              <p className="break-words pl-6 text-xs text-zinc-400">
                {[row.detail.added.length > 0 ? t("packageReviews.changes.packaging.tagsAdded", { tags: row.detail.added.join(", ") }) : null, row.detail.removed.length > 0 ? t("packageReviews.changes.packaging.tagsRemoved", { tags: row.detail.removed.join(", ") }) : null].filter(Boolean).join(" · ")}
              </p>
            )}
            {(row.detail?.field === "localizations" || row.detail?.field === "captions") && row.detail.languages.length > 0 && (
              <p className="pl-6 text-xs text-zinc-400">{t("packageReviews.changes.packaging.languages", { languages: row.detail.languages.join(", ") })}</p>
            )}
            {row.field === "thumbnail" && row.mark !== "unchecked" && thumbnailSrc && (
              <div className="flex items-end gap-2 pl-6">
                {/* eslint-disable-next-line @next/next/no-img-element -- a local file streamed by the route, not an optimisable asset */}
                <img src={thumbnailSrc} alt={t("packageReviews.changes.packaging.thumbnailNew")} className="aspect-video w-32 rounded bg-black object-contain" loading="lazy" />
                <span className="text-[11px] text-zinc-500">{t("packageReviews.changes.packaging.thumbnailNew")}</span>
              </div>
            )}
            {row.texts.length > 0 ? (
              row.texts.map((text, i) => (
                <p key={i} className="break-words pl-6 text-sm text-zinc-200">
                  {text}
                </p>
              ))
            ) : (
              <p className="pl-6 text-sm italic text-red-200">{t("packageReviews.changes.noComment")}</p>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
