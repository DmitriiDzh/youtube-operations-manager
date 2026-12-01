"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReviewIssue } from "@/lib/package-reviews/issues";
import type { PackageReviewChangesView } from "@/lib/package-reviews/review-changes-view";
import type { DraftTimedComment, IssueAction } from "@/lib/package-reviews/timed-comments";
import { formatPlayerTime } from "./media-review-player";
import { MediaVideoPlayer, type VideoFlag, type VideoMarker, type VideoPlayerHandle } from "./media-video-player";
import { ReviewChangesList, rangeLabel } from "./package-review-changes";
import { changeFlagTone, changeLabel, changeStops, changeWindows, nextChangeStop, onlyChangesStep } from "./package-review-changes-model";
import { frameOf } from "./media-frame";
import {
  DEFAULT_ISSUE_FILTER,
  ISSUE_FILTER_KEY,
  issueCategory,
  issueFilterCounts,
  issueLabel,
  issueVisible,
  newCommentId,
  nextMoment,
  oneLineText,
  storedIssueFilter,
  toggledIssueFilter,
  withComment,
  withEditedComment,
  withIssueAction,
  withoutComment,
  withoutIssueAction,
  type DraftSaveState,
  type IssueCategory,
  type IssueFilter,
} from "./package-reviews-model";
import { useT, useUiText } from "./ui-text-provider";

// Owner TG 4817 (PACKAGE_REVIEW_PLAN.md AC-TC-01..09; the audio review's "mark at the playhead with its note", plan-review-screen):
// one package's video in the app's own review player, large, with the owner's comments bound to moments. He clicks into the comment
// box -- the video pauses and the moment is taken -- types and presses Enter: the comment becomes a numbered flag on the timeline and a
// line in the list (time and text; a click seeks there). He edits or deletes a comment until he sends his decision; the draft is the
// server's (the panel saves every change). After the decision the sent comments stay on the timeline (blue) and in the list.

export function PackageReviewWorkspace({
  src,
  editable,
  draft,
  saveState,
  ready,
  changed,
  issues,
  issueActions,
  onIssueActions,
  alone,
  onDraft,
  onRetry,
  changes = null,
  thumbnailSrc = null,
  formatWhen = (iso: string) => iso,
}: {
  src: string;
  /** Comments can be written (the package is not uploaded). */
  editable: boolean;
  draft: DraftTimedComment[];
  saveState: DraftSaveState;
  /** Review fix 2: the draft has loaded -- nothing can be written before (a save would replace a draft not seen yet). */
  ready: boolean;
  /** The draft was reloaded because it changed elsewhere (another tab, the phone). */
  changed: boolean;
  /** Owner TG 4846 (AC-IS-06): the video's issues from earlier reviews (any package version), with the factory's answers. */
  issues: ReviewIssue[];
  /** His actions on them waiting in the draft (sent with the next decision). */
  issueActions: IssueAction[];
  onIssueActions: (next: IssueAction[]) => void;
  /** Owner TG 4856: the only video open -- the watching keys work without clicking it first. */
  alone: boolean;
  onDraft: (next: DraftTimedComment[]) => void;
  onRetry: () => void;
  /** BL-281 stage 4 (AC-RC-29/30): the changes since the owner's last decision on this video (null: not in review for a change). */
  changes?: PackageReviewChangesView | null;
  /** The package's current thumbnail, for a replaced cover in «Упаковка тоже изменилась». */
  thumbnailSrc?: string | null;
  formatWhen?: (iso: string) => string;
}) {
  const t = useT();
  const player = useRef<VideoPlayerHandle | null>(null);
  const input = useRef<HTMLInputElement | null>(null);
  const asideRef = useRef<HTMLElement | null>(null);
  const [frame, setFrame] = useState<"vertical" | "horizontal">("horizontal");
  const [text, setText] = useState("");
  const [at, setAt] = useState<number | null>(null);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [onlyChanges, setOnlyChanges] = useState(false);

  // BL-281 stage 4: the change rows (teal flags Δ1, Δ2... and the detected bands on the timeline), their stops and windows.
  const changeRows = useMemo(() => (changes && changes.state !== "first_review" ? changes.rows : []), [changes]);
  const stops = useMemo(() => changeStops(changeRows), [changeRows]);
  const windows = useMemo(() => changeWindows(changes), [changes]);
  const markers: VideoMarker[] = useMemo(
    () => (changes?.state === "ready" ? changes.bands.map((b) => ({ start: b.fromSeconds, end: b.toSeconds, label: rangeLabel(b.fromSeconds, b.toSeconds), tone: b.covered ? ("change" as const) : ("changeMissing" as const) })) : []),
    [changes]
  );

  // Issues are numbered I1, I2... apart from the new draft comments (1, 2...): violet while open, grey when resolved or noted.
  const flags: VideoFlag[] = useMemo(
    () => [
      ...draft.map((c, i) => ({ id: c.id, atSeconds: c.atSeconds, number: i + 1, text: c.text, tone: "draft" as const, active: active === c.id })),
      ...issues.map((issue, i) => ({ id: issue.id, atSeconds: issue.atSeconds, number: issueLabel(i), text: issue.text, tone: issue.state === "open" ? ("issue" as const) : ("closed" as const), active: active === issue.id })),
      ...changeRows.map((row, i) => {
        const text = row.text ?? t("packageReviews.changes.noComment");
        return { id: row.id, atSeconds: row.fromSeconds, number: changeLabel(i), text, tone: changeFlagTone(row.mark), active: active === row.id, label: t("packageReviews.changes.flagLabel", { number: changeLabel(i), time: rangeLabel(row.fromSeconds, row.toSeconds), text }) };
      }),
    ],
    [draft, issues, active, changeRows, t]
  );

  /** The moment is taken when he starts writing (nothing typed yet) or asks for it: the video pauses there (review fix 3). */
  const takeMoment = (kind: "focus" | "retake") => {
    player.current?.pause();
    const current = player.current?.currentTime() ?? 0;
    setAt((taken) => nextMoment(taken, kind === "focus" ? { kind, text, current } : { kind, current }));
  };
  // Playing on or seeking drops a taken moment, so a comment never binds to an old one.
  const onPlayingChange = useCallback((now: boolean) => {
    setPlaying(now);
    if (now) setAt((taken) => nextMoment(taken, { kind: "play" }));
  }, []);
  const onUserSeek = useCallback(() => setAt((taken) => nextMoment(taken, { kind: "seek" })), []);
  const seekTo = (id: string, seconds: number) => {
    setAt((taken) => nextMoment(taken, { kind: "seek" }));
    setActive(id);
    player.current?.seekTo(seconds, "pause");
    asideRef.current?.querySelector(`[data-comment="${CSS.escape(id)}"], [data-change="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  };
  /** «Следующее / предыдущее изменение» (buttons, N / P): the next row's start from the playhead, paused there. */
  const stepChange = (direction: 1 | -1) => {
    const to = nextChangeStop(stops, player.current?.currentTime() ?? 0, direction);
    if (to === null) return;
    const row = changeRows.find((r) => r.fromSeconds === to);
    if (row) seekTo(row.id, to);
  };
  const stepChangeRef = useRef(stepChange);
  useEffect(() => {
    stepChangeRef.current = stepChange;
  });
  const onChangeKey = useCallback((direction: 1 | -1) => stepChangeRef.current(direction), []);
  /** «Только изменения»: on -- play from the change window at (or after) the playhead; while it plays, the gaps are skipped. */
  const toggleOnlyChanges = () => {
    if (onlyChanges) {
      setOnlyChanges(false);
      return;
    }
    if (windows.length === 0) return;
    setOnlyChanges(true);
    const step = onlyChangesStep(player.current?.currentTime() ?? 0, windows);
    player.current?.seekTo(step.kind === "jump" ? step.to : step.kind === "end" ? windows[0].start : (player.current?.currentTime() ?? 0), "play");
  };
  useEffect(() => {
    if (!onlyChanges || !playing) return;
    const id = setInterval(() => {
      const p = player.current;
      if (!p) return;
      const step = onlyChangesStep(p.currentTime(), windows);
      if (step.kind === "jump") p.seekTo(step.to, "keep");
      else if (step.kind === "end") {
        p.pause();
        setOnlyChanges(false);
      }
    }, 100);
    return () => clearInterval(id);
  }, [onlyChanges, playing, windows]);
  const add = () => {
    const value = text.trim();
    if (!value) return;
    const moment = at ?? player.current?.currentTime() ?? 0;
    const id = newCommentId();
    onDraft(withComment(draft, { id, atSeconds: moment, text: value }));
    setActive(id);
    setText("");
    setAt(null);
    input.current?.blur();
  };
  const saveEdit = () => {
    if (!editing) return;
    onDraft(withEditedComment(draft, editing.id, editing.text));
    setEditing(null);
  };

  // Owner TG 4887: the player grows with the width but never above 70% of the screen's height -- a 16:9 one by capping its column's
  // width at 70vh x 16/9 (the frame stays 16:9, the timeline under it as wide as the frame), a vertical one by its height. Review of
  // f05c349d: beside the comments the 16:9 column itself is that wide, so the comments stay right next to the player.
  const vertical = frame === "vertical";
  const playerClass = vertical ? "mx-auto aspect-[9/16] h-[70vh] max-h-[calc(100dvh-11rem)] max-w-full" : "aspect-video w-full";

  return (
    <div className={`grid grid-cols-[minmax(0,1fr)] gap-3 ${vertical ? "xl:grid-cols-[minmax(0,1fr)_22rem]" : "xl:grid-cols-[minmax(0,calc(70vh*16/9))_22rem] xl:justify-start"}`}>
      <div className={`min-w-0 ${vertical ? "" : "w-full max-w-[calc(70vh*16/9)]"}`}>
        {/* The player says itself when the file cannot be played (the package's mp4 not on this computer). */}
        <MediaVideoPlayer
          ref={player}
          src={src}
          markers={markers}
          fps={null}
          autoPlay={false}
          startMuted={false}
          loop={false}
          preload="metadata"
          fullscreen
          rememberRate="ytm.packageReview.playbackRate"
          seekKeys
          keysWithoutFocus={alone}
          compact
          className={playerClass}
          onMetadata={({ width, height }) => setFrame(frameOf(width, height))}
          onPlayingChange={onPlayingChange}
          onUserSeek={onUserSeek}
          flags={flags}
          onFlagClick={(id) => {
            const flag = flags.find((f) => f.id === id);
            if (flag) seekTo(id, flag.atSeconds);
          }}
          onChangeKey={changeRows.length > 0 ? onChangeKey : undefined}
        />
        {/* BL-281 stage 4: the walk through the changes, right under the player (on a phone too, above the lists). */}
        {changeRows.length > 0 && (
          <div role="group" aria-label={t("packageReviews.changes.nav.label")} className="mt-2 flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => stepChange(-1)} className="rounded-md border border-teal-800 px-3 py-2 text-sm text-teal-100 hover:bg-teal-900/40 md:py-1">
              {t("packageReviews.changes.nav.prev")}
            </button>
            <button type="button" onClick={() => stepChange(1)} className="rounded-md border border-teal-600 bg-teal-900/40 px-3 py-2 text-sm font-medium text-teal-50 hover:bg-teal-800/60 md:py-1">
              {t("packageReviews.changes.nav.next")}
            </button>
            <button
              type="button"
              aria-pressed={onlyChanges}
              onClick={toggleOnlyChanges}
              title={t("packageReviews.changes.nav.onlyHint")}
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-2 text-sm md:py-1 ${onlyChanges ? "border-teal-400 bg-teal-500/20 text-teal-50" : "border-zinc-700 text-zinc-300 hover:border-teal-700 hover:text-teal-100"}`}
            >
              <span aria-hidden="true" className={`h-2 w-2 rounded-full ${onlyChanges ? "bg-teal-300" : "border border-current"}`} />
              {t("packageReviews.changes.nav.only")}
            </button>
          </div>
        )}
        {/* Owner TG 4856: the watching keys, said once under the player. */}
        <p className="mt-1 hidden text-[11px] text-zinc-500 md:block">
          {t("packageReviews.keysHint")}
          {changeRows.length > 0 ? ` · ${t("packageReviews.changes.keysHint")}` : ""}
        </p>
      </div>
      <aside ref={asideRef} className="min-w-0 space-y-2 rounded-lg border border-zinc-800 bg-zinc-950/50 p-2 xl:max-h-[82vh] xl:overflow-y-auto">
        {changes && <ReviewChangesList view={changes} issues={issues} active={active} onSeek={seekTo} thumbnailSrc={thumbnailSrc} formatWhen={formatWhen} />}
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="text-sm font-medium text-zinc-100">{t("packageReviews.timed.title")}</h3>
          {draft.length > 0 && <span className="text-xs text-amber-300">{t("packageReviews.timed.count", { count: draft.length })}</span>}
        </div>
        {editable && (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              add();
            }}
            className="space-y-1.5"
          >
            <div className="flex items-center gap-2">
              <input
                ref={input}
                value={text}
                disabled={!ready}
                maxLength={500}
                onFocus={() => {
                  takeMoment("focus");
                }}
                onChange={(event) => setText(oneLineText(event.target.value))}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setText("");
                    setAt(null);
                    event.currentTarget.blur();
                  }
                }}
                aria-label={t("packageReviews.timed.placeholder")}
                placeholder={t("packageReviews.timed.placeholder")}
                className="min-w-0 flex-1 rounded-md border border-zinc-700 bg-zinc-950 px-2 py-2 text-sm text-zinc-100 placeholder:text-zinc-600 disabled:opacity-50 md:py-1.5"
              />
              <button type="submit" disabled={!ready || !text.trim()} className="shrink-0 rounded-md bg-amber-500/90 px-3 py-2 text-sm font-medium text-black hover:bg-amber-400 disabled:opacity-40 md:py-1.5">
                {t("packageReviews.timed.add")}
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
              {at !== null ? (
                <>
                  <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-amber-200">{t("packageReviews.timed.at", { time: formatPlayerTime(at) })}</span>
                  <button type="button" onClick={() => takeMoment("retake")} className="text-zinc-400 underline decoration-dotted hover:text-zinc-100">
                    {t("packageReviews.timed.retake")}
                  </button>
                </>
              ) : (
                <span>{t("packageReviews.timed.hint")}</span>
              )}
            </div>
          </form>
        )}
        {draft.length > 0 ? (
          <ol className="space-y-1">
            {draft.map((c, i) => (
              <li key={c.id} data-comment={c.id} className={`flex items-start gap-2 rounded-md px-1.5 py-1 ${active === c.id ? "bg-amber-500/10 ring-1 ring-amber-500/40" : "hover:bg-zinc-900"}`}>
                <span className="mt-0.5 flex h-5 min-w-5 shrink-0 items-center justify-center rounded-sm border-l-2 border-amber-400 bg-amber-950 px-1 text-[11px] font-semibold tabular-nums text-amber-100">{i + 1}</span>
                <button type="button" onClick={() => seekTo(c.id, c.atSeconds)} title={t("packageReviews.timed.seek", { time: formatPlayerTime(c.atSeconds) })} className="mt-0.5 shrink-0 font-mono text-xs text-amber-200 hover:text-white">
                  {formatPlayerTime(c.atSeconds)}
                </button>
                {editing?.id === c.id ? (
                  <form
                    onSubmit={(event) => {
                      event.preventDefault();
                      saveEdit();
                    }}
                    className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5"
                  >
                    <input
                      autoFocus
                      value={editing.text}
                      maxLength={500}
                      onChange={(event) => setEditing({ id: c.id, text: oneLineText(event.target.value) })}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          event.preventDefault();
                          setEditing(null);
                        }
                      }}
                      aria-label={t("packageReviews.timed.edit")}
                      className="min-w-0 flex-1 rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 text-sm text-zinc-100"
                    />
                    <button type="submit" disabled={!editing.text.trim()} className="rounded-md bg-zinc-200 px-2 py-1 text-xs font-medium text-zinc-900 hover:bg-white disabled:opacity-40">
                      {t("packageReviews.timed.save")}
                    </button>
                    <button type="button" onClick={() => setEditing(null)} className="rounded-md border border-zinc-700 px-2 py-1 text-xs text-zinc-300 hover:bg-zinc-800">
                      {t("packageReviews.timed.cancel")}
                    </button>
                  </form>
                ) : (
                  <>
                    <p className="min-w-0 flex-1 break-words text-sm text-zinc-200">{c.text}</p>
                    {editable && ready && (
                      <span className="flex shrink-0 items-center">
                        <button type="button" onClick={() => setEditing({ id: c.id, text: c.text })} aria-label={t("packageReviews.timed.edit")} title={t("packageReviews.timed.edit")} className="flex h-8 w-8 items-center justify-center rounded-md text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 md:h-6 md:w-6">
                          {/* ui-text-ignore: a symbol */}✎
                        </button>
                        <button type="button" onClick={() => onDraft(withoutComment(draft, c.id))} aria-label={t("packageReviews.timed.delete")} title={t("packageReviews.timed.delete")} className="flex h-8 w-8 items-center justify-center rounded-md text-zinc-400 hover:bg-red-950 hover:text-red-200 md:h-6 md:w-6">
                          {/* ui-text-ignore: a symbol */}×
                        </button>
                      </span>
                    )}
                  </>
                )}
              </li>
            ))}
          </ol>
        ) : editable && saveState !== "loading" ? (
          <p className="text-xs text-zinc-500">{t("packageReviews.timed.empty")}</p>
        ) : null}
        {editable && (
          <p className={`text-xs ${saveState === "error" ? "text-red-400" : "text-zinc-500"}`}>
            {saveState === "loading" && t("packageReviews.timed.loading")}
            {saveState === "saving" && t("packageReviews.timed.saving")}
            {saveState === "saved" && draft.length > 0 && t("packageReviews.timed.saved")}
            {saveState === "error" && (
              <>
                {t(ready ? "packageReviews.timed.saveFailed" : "packageReviews.timed.loadFailed")}{" "}
                <button type="button" onClick={onRetry} className="underline hover:text-red-200">
                  {t("packageReviews.timed.retry")}
                </button>
              </>
            )}
          </p>
        )}
        {editable && changed && saveState !== "loading" && (
          <p className="text-xs text-amber-300">{t("packageReviews.timed.reloaded")}</p>
        )}
        {issues.length > 0 && (
          <IssueList
            issues={issues}
            actions={issueActions}
            canAct={editable && ready}
            active={active}
            onSeek={seekTo}
            onActions={onIssueActions}
          />
        )}
      </aside>
    </div>
  );
}

function rememberedIssueFilter(): IssueFilter {
  if (typeof window === "undefined") return DEFAULT_ISSUE_FILTER;
  try {
    return storedIssueFilter(window.localStorage.getItem(ISSUE_FILTER_KEY));
  } catch {
    return DEFAULT_ISSUE_FILTER; // storage unavailable
  }
}

const STATE_KEYS = { open: "packageReviews.issues.state.open", resolved: "packageReviews.issues.state.resolved", noted: "packageReviews.issues.state.noted" } as const;
const STATUS_KEYS = { fixed: "packageReviews.issues.status.fixed", not_fixed: "packageReviews.issues.status.not_fixed", partly: "packageReviews.issues.status.partly" } as const;
const STATE_STYLE = { open: "bg-violet-500/15 text-violet-200", resolved: "bg-emerald-500/15 text-emerald-300", noted: "bg-zinc-700/50 text-zinc-300" } as const;

/**
 * Owner TG 4846 (AC-IS-04/06): the issues from earlier reviews -- each with its moment, the owner's comment, the factory's answers
 * (status, text, the moment after the edit) and his own later turns. Per issue: «Исправлено, принимаю» or a follow-up, both waiting in
 * the draft until his next approve / return (shown as such, with an undo).
 */
export function IssueList({
  issues,
  actions,
  canAct,
  active,
  onSeek,
  onActions,
  initialFilter,
}: {
  issues: ReviewIssue[];
  actions: IssueAction[];
  canAct: boolean;
  active: string | null;
  onSeek: (id: string, seconds: number) => void;
  onActions: (next: IssueAction[]) => void;
  /** The chips' state to start with instead of this browser's remembered one (tests render a given one). */
  initialFilter?: IssueFilter;
}) {
  const { t, formatNumber } = useUiText();
  const [followUp, setFollowUp] = useState<{ id: string; text: string } | null>(null);
  // Owner TG 5166: «открыто» / «закрыто» chips filter the rows (view only). The list only renders once the issues have been fetched
  // in the browser, so the remembered choice is read on its first render (no server render to mismatch).
  const [filter, setFilter] = useState<IssueFilter>(() => initialFilter ?? rememberedIssueFilter());
  const toggle = (category: IssueCategory) =>
    setFilter((current) => {
      const next = toggledIssueFilter(current, category);
      try {
        window.localStorage.setItem(ISSUE_FILTER_KEY, JSON.stringify(next));
      } catch {
        // not remembered on this browser
      }
      return next;
    });
  const counts = issueFilterCounts(issues);
  // The label keeps the issue's place in the whole list (`I3` on the timeline is `I3` here, whatever is hidden).
  const rows = issues.map((issue, i) => ({ issue, i })).filter(({ issue }) => issueVisible(issue, filter, { actions, editing: followUp?.id ?? null, active }));
  return (
    <div className="space-y-1.5 border-t border-zinc-800 pt-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-medium text-zinc-300">{t("packageReviews.issues.title")}</p>
        <div role="group" aria-label={t("packageReviews.issues.filter.label")} className="flex gap-1.5">
          {(["open", "closed"] as const).map((category) => {
            const on = filter[category];
            const onStyle = category === "open" ? "border-violet-500/70 bg-violet-500/20 text-violet-100" : "border-zinc-400/70 bg-zinc-700/60 text-zinc-100";
            return (
              <button
                key={category}
                type="button"
                aria-pressed={on}
                onClick={() => toggle(category)}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-400 md:py-0.5 ${on ? onStyle : "border-zinc-700 text-zinc-500 hover:border-zinc-500 hover:text-zinc-300"} ${counts[category] === 0 ? "opacity-60" : ""}`}
              >
                <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${on ? "bg-current" : "border border-current"}`} />
                {t(category === "open" ? "packageReviews.issues.filter.open" : "packageReviews.issues.filter.closed")}
                <span className="tabular-nums">{formatNumber(counts[category])}</span>
              </button>
            );
          })}
        </div>
      </div>
      {rows.length === 0 && <p className="text-xs text-zinc-500">{t("packageReviews.issues.filter.none")}</p>}
      <ol className="space-y-2">
        {rows.map(({ issue, i }) => {
          const pending = actions.find((a) => a.issueId === issue.id) ?? null;
          const pinned = pending !== null && !filter[issueCategory(issue)];
          return (
            <li key={issue.id} data-comment={issue.id} className={`space-y-1 rounded-md px-1.5 py-1.5 ${active === issue.id ? "bg-violet-500/10 ring-1 ring-violet-500/40" : "bg-zinc-900/40"}`}>
              <div className="flex items-start gap-2">
                <span className={`mt-0.5 flex h-5 shrink-0 items-center justify-center rounded-sm border-l-2 px-1 text-[11px] font-semibold tabular-nums ${issue.state === "open" ? "border-violet-400 bg-violet-950 text-violet-100" : "border-zinc-500 bg-zinc-900 text-zinc-300"}`}>{issueLabel(i)}</span>
                <button type="button" onClick={() => onSeek(issue.id, issue.atSeconds)} title={t("packageReviews.timed.seek", { time: formatPlayerTime(issue.atSeconds) })} className="mt-0.5 shrink-0 font-mono text-xs text-violet-200 hover:text-white">
                  {formatPlayerTime(issue.atSeconds)}
                </button>
                <span className={`mt-0.5 shrink-0 rounded px-1.5 py-0.5 text-[10px] ${STATE_STYLE[issue.state]}`}>{t(STATE_KEYS[issue.state])}</span>
              </div>
              <ul className="space-y-1 pl-1 text-sm">
                {issue.thread.map((turn, k) => (
                  <li key={k} className="break-words">
                    {turn.by === "owner" ? (
                      <>
                        <span className="mr-1.5 text-xs text-zinc-500">{t(turn.kind === "resolved" ? "packageReviews.issues.turn.resolved" : turn.kind === "follow_up" ? "packageReviews.issues.turn.followUp" : "packageReviews.issues.turn.owner")}</span>
                        {turn.text ? <span className="text-zinc-200">{turn.text}</span> : null}
                      </>
                    ) : (
                      <>
                        <span className="mr-1.5 text-xs text-sky-300">
                          {t("packageReviews.issues.turn.agent", { status: t(STATUS_KEYS[turn.status]) })}
                          {turn.atSeconds !== null ? ` · ${formatPlayerTime(turn.atSeconds)}` : ""}
                        </span>
                        <span className="whitespace-pre-wrap text-zinc-300">{turn.text}</span>
                      </>
                    )}
                  </li>
                ))}
              </ul>
              {pending ? (
                <p className="flex flex-wrap items-center gap-2 text-xs text-amber-200">
                  <span>{pending.kind === "resolved" ? t("packageReviews.issues.pendingResolve") : t("packageReviews.issues.pendingFollowUp", { text: pending.text ?? "" })}</span>
                  {canAct && (
                    <button type="button" onClick={() => onActions(withoutIssueAction(actions, issue.id))} className="underline hover:text-white">
                      {t("packageReviews.issues.undo")}
                    </button>
                  )}
                  {pinned && <span className="basis-full text-[11px] text-zinc-500">{t("packageReviews.issues.filter.pinned")}</span>}
                </p>
              ) : canAct ? (
                followUp?.id === issue.id ? (
                  <form
                    onSubmit={(event) => {
                      event.preventDefault();
                      onActions(withIssueAction(actions, { issueId: issue.id, kind: "follow_up", text: followUp.text }));
                      setFollowUp(null);
                    }}
                    className="flex flex-wrap items-center gap-1.5"
                  >
                    <input
                      autoFocus
                      value={followUp.text}
                      maxLength={500}
                      onChange={(event) => setFollowUp({ id: issue.id, text: oneLineText(event.target.value) })}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          event.preventDefault();
                          setFollowUp(null);
                        }
                      }}
                      aria-label={t("packageReviews.issues.followUpPlaceholder")}
                      placeholder={t("packageReviews.issues.followUpPlaceholder")}
                      className="min-w-0 flex-1 rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-sm text-zinc-100 md:py-1"
                    />
                    <button type="submit" disabled={!followUp.text.trim()} className="rounded-md bg-zinc-200 px-2 py-1.5 text-xs font-medium text-zinc-900 hover:bg-white disabled:opacity-40 md:py-1">
                      {t("packageReviews.timed.save")}
                    </button>
                    <button type="button" onClick={() => setFollowUp(null)} className="rounded-md border border-zinc-700 px-2 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 md:py-1">
                      {t("packageReviews.timed.cancel")}
                    </button>
                  </form>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {issue.state !== "resolved" && (
                      <button type="button" onClick={() => onActions(withIssueAction(actions, { issueId: issue.id, kind: "resolved" }))} className="rounded-md border border-emerald-700/70 px-2 py-1.5 text-xs text-emerald-200 hover:bg-emerald-900/30 md:py-1">
                        {t("packageReviews.issues.resolve")}
                      </button>
                    )}
                    <button type="button" onClick={() => setFollowUp({ id: issue.id, text: "" })} className="rounded-md border border-zinc-700 px-2 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 md:py-1">
                      {t("packageReviews.issues.followUp")}
                    </button>
                  </div>
                )
              ) : null}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
