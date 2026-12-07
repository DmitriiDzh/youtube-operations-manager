"use client";

import { useCallback, useRef, useState, type RefObject } from "react";
import type { UiTextKey } from "@/lib/ui-text";
import type { DraftTimedComment } from "@/lib/timed-comments";
import { formatPlayerTime } from "./media-review-player";
import type { VideoPlayerHandle } from "./media-video-player";
import { newCommentId, nextMoment, oneLineText, withComment, withEditedComment, withoutComment, type DraftSaveState } from "./timed-comments-model";
import { useT } from "./ui-text-provider";

// BL-293 (CLIP_REVIEWS_PLAN.md item 26; extracted from the package review's workspace, owner TG 4817 PACKAGE_REVIEW_PLAN.md
// AC-TC-01..04): the owner's comment box at moments next to the app's review player, and the list of his comments. He clicks into
// the box -- the video pauses and the moment is taken -- types and presses Enter: the comment becomes a line in the list (time and
// text; a click seeks there). He edits or deletes one until he sends his decision; the draft is the server's (the screen saves every
// change). The package review and the clip review show the same box, each with its own texts.

/** The texts of the box, by place: each screen passes its own keys (a package's comments go to the factory, a clip's to the Producer). */
export type TimedCommentsTexts = Record<
  "title" | "count" | "placeholder" | "add" | "at" | "retake" | "hint" | "empty" | "loading" | "saving" | "saved" | "saveFailed" | "loadFailed" | "reloaded" | "retry" | "edit" | "delete" | "save" | "cancel" | "seek",
  UiTextKey
>;

/** The comment being written and its moment (review fix 3: the moment is taken on focus, dropped by playing on or seeking). */
export function useTimedMoment(player: RefObject<VideoPlayerHandle | null>) {
  const [text, setText] = useState("");
  const [at, setAt] = useState<number | null>(null);
  const takeMoment = (kind: "focus" | "retake") => {
    player.current?.pause();
    const current = player.current?.currentTime() ?? 0;
    setAt((taken) => nextMoment(taken, kind === "focus" ? { kind, text, current } : { kind, current }));
  };
  const onPlay = useCallback((now: boolean) => {
    if (now) setAt((taken) => nextMoment(taken, { kind: "play" }));
  }, []);
  const onSeek = useCallback(() => setAt((taken) => nextMoment(taken, { kind: "seek" })), []);
  return { text, setText, at, setAt, takeMoment, onPlay, onSeek };
}
export type TimedMoment = ReturnType<typeof useTimedMoment>;

export function TimedCommentsBox({
  player,
  moment,
  texts,
  editable,
  draft,
  saveState,
  ready,
  changed,
  active,
  onActive,
  onSeek,
  onDraft,
  onRetry,
}: {
  player: RefObject<VideoPlayerHandle | null>;
  moment: TimedMoment;
  texts: TimedCommentsTexts;
  /** Comments can be written (the item still waits for a decision). */
  editable: boolean;
  /** The draft while editable; the comments sent with the decision otherwise (read-only). */
  draft: DraftTimedComment[];
  saveState: DraftSaveState;
  /** The draft has loaded -- nothing can be written before (a save would replace a draft not seen yet). */
  ready: boolean;
  /** The draft was reloaded because it changed elsewhere (another tab, the phone). */
  changed: boolean;
  active: string | null;
  onActive: (id: string) => void;
  onSeek: (id: string, seconds: number) => void;
  onDraft: (next: DraftTimedComment[]) => void;
  onRetry: () => void;
}) {
  const t = useT();
  const input = useRef<HTMLInputElement | null>(null);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const { text, setText, at, setAt, takeMoment } = moment;

  const add = () => {
    const value = text.trim();
    if (!value) return;
    const when = at ?? player.current?.currentTime() ?? 0;
    const id = newCommentId();
    onDraft(withComment(draft, { id, atSeconds: when, text: value }));
    onActive(id);
    setText("");
    setAt(null);
    input.current?.blur();
  };
  const saveEdit = () => {
    if (!editing) return;
    onDraft(withEditedComment(draft, editing.id, editing.text));
    setEditing(null);
  };

  return (
    <>
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-sm font-medium text-zinc-100">{t(texts.title)}</h3>
        {draft.length > 0 && <span className="text-xs text-amber-300">{t(texts.count, { count: draft.length })}</span>}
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
              aria-label={t(texts.placeholder)}
              placeholder={t(texts.placeholder)}
              className="min-w-0 flex-1 rounded-md border border-zinc-700 bg-zinc-950 px-2 py-2 text-sm text-zinc-100 placeholder:text-zinc-600 disabled:opacity-50 md:py-1.5"
            />
            <button type="submit" disabled={!ready || !text.trim()} className="shrink-0 rounded-md bg-amber-500/90 px-3 py-2 text-sm font-medium text-black hover:bg-amber-400 disabled:opacity-40 md:py-1.5">
              {t(texts.add)}
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
            {at !== null ? (
              <>
                <span className="rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-amber-200">{t(texts.at, { time: formatPlayerTime(at) })}</span>
                <button type="button" onClick={() => takeMoment("retake")} className="text-zinc-400 underline decoration-dotted hover:text-zinc-100">
                  {t(texts.retake)}
                </button>
              </>
            ) : (
              <span>{t(texts.hint)}</span>
            )}
          </div>
        </form>
      )}
      {draft.length > 0 ? (
        <ol className="space-y-1">
          {draft.map((c, i) => (
            <li key={c.id} data-comment={c.id} className={`flex items-start gap-2 rounded-md px-1.5 py-1 ${active === c.id ? "bg-amber-500/10 ring-1 ring-amber-500/40" : "hover:bg-zinc-900"}`}>
              <span className="mt-0.5 flex h-5 min-w-5 shrink-0 items-center justify-center rounded-sm border-l-2 border-amber-400 bg-amber-950 px-1 text-[11px] font-semibold tabular-nums text-amber-100">{i + 1}</span>
              <button type="button" onClick={() => onSeek(c.id, c.atSeconds)} title={t(texts.seek, { time: formatPlayerTime(c.atSeconds) })} className="mt-0.5 shrink-0 font-mono text-xs text-amber-200 hover:text-white">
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
                    aria-label={t(texts.edit)}
                    className="min-w-0 flex-1 rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 text-sm text-zinc-100"
                  />
                  <button type="submit" disabled={!editing.text.trim()} className="rounded-md bg-zinc-200 px-2 py-1 text-xs font-medium text-zinc-900 hover:bg-white disabled:opacity-40">
                    {t(texts.save)}
                  </button>
                  <button type="button" onClick={() => setEditing(null)} className="rounded-md border border-zinc-700 px-2 py-1 text-xs text-zinc-300 hover:bg-zinc-800">
                    {t(texts.cancel)}
                  </button>
                </form>
              ) : (
                <>
                  <p className="min-w-0 flex-1 break-words text-sm text-zinc-200">{c.text}</p>
                  {editable && ready && (
                    <span className="flex shrink-0 items-center">
                      <button type="button" onClick={() => setEditing({ id: c.id, text: c.text })} aria-label={t(texts.edit)} title={t(texts.edit)} className="flex h-8 w-8 items-center justify-center rounded-md text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 md:h-6 md:w-6">
                        {/* ui-text-ignore: a symbol */}✎
                      </button>
                      <button type="button" onClick={() => onDraft(withoutComment(draft, c.id))} aria-label={t(texts.delete)} title={t(texts.delete)} className="flex h-8 w-8 items-center justify-center rounded-md text-zinc-400 hover:bg-red-950 hover:text-red-200 md:h-6 md:w-6">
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
        <p className="text-xs text-zinc-500">{t(texts.empty)}</p>
      ) : null}
      {editable && (
        <p className={`text-xs ${saveState === "error" ? "text-red-400" : "text-zinc-500"}`}>
          {saveState === "loading" && t(texts.loading)}
          {saveState === "saving" && t(texts.saving)}
          {saveState === "saved" && draft.length > 0 && t(texts.saved)}
          {saveState === "error" && (
            <>
              {t(ready ? texts.saveFailed : texts.loadFailed)}{" "}
              <button type="button" onClick={onRetry} className="underline hover:text-red-200">
                {t(texts.retry)}
              </button>
            </>
          )}
        </p>
      )}
      {editable && changed && saveState !== "loading" && <p className="text-xs text-amber-300">{t(texts.reloaded)}</p>}
    </>
  );
}
