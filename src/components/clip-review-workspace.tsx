"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DraftTimedComment } from "@/lib/timed-comments";
import { frameOf } from "./media-frame";
import { MediaVideoPlayer, type VideoFlag, type VideoPlayerHandle } from "./media-video-player";
import { TimedCommentsBox, useTimedMoment, type TimedCommentsTexts } from "./timed-comments-box";
import type { DraftSaveState } from "./timed-comments-model";
import { useT } from "./ui-text-provider";

// BL-293 (CLIP_REVIEWS_PLAN.md item 26; owner TG 5440-5442): one clip in the app's review player -- the package review's -- with the
// owner's comments at moments: the same comment box, numbered flags on the timeline and the list (a click on a time seeks there).
// While the clip waits the comments are his draft (the panel saves every change); after his answer the sent ones stay, read-only.

const CLIP_TIMED_TEXTS: TimedCommentsTexts = {
  title: "clipReviews.timed.title",
  count: "clipReviews.timed.count",
  placeholder: "clipReviews.timed.placeholder",
  add: "clipReviews.timed.add",
  at: "clipReviews.timed.at",
  retake: "clipReviews.timed.retake",
  hint: "clipReviews.timed.hint",
  empty: "clipReviews.timed.empty",
  loading: "clipReviews.timed.loading",
  saving: "clipReviews.timed.saving",
  saved: "clipReviews.timed.saved",
  saveFailed: "clipReviews.timed.saveFailed",
  loadFailed: "clipReviews.timed.loadFailed",
  reloaded: "clipReviews.timed.reloaded",
  retry: "clipReviews.timed.retry",
  edit: "clipReviews.timed.edit",
  delete: "clipReviews.timed.delete",
  save: "clipReviews.timed.save",
  cancel: "clipReviews.timed.cancel",
  seek: "clipReviews.timed.seek",
};
const CLIP_SENT_TEXTS: TimedCommentsTexts = { ...CLIP_TIMED_TEXTS, title: "clipReviews.timed.sentTitle" };

export function ClipReviewWorkspace({
  src,
  startSec,
  endSec,
  replayLabel,
  editable,
  comments,
  saveState,
  ready,
  changed,
  onDraft,
  onRetry,
}: {
  /** This computer's copy through the owner's route (with the Producer's range as a media fragment). */
  src: string;
  startSec: number | null;
  /** The end of the Producer's range (the fragment stops the first play there; a replay of the range stops there too). */
  endSec: number | null;
  /** «Play the range again» when the Producer named one; null otherwise. */
  replayLabel: string | null;
  /** The clip waits for the owner: the comments are his draft and can be written. */
  editable: boolean;
  /** The draft while editable; the comments sent with the answer otherwise. */
  comments: DraftTimedComment[];
  saveState: DraftSaveState;
  ready: boolean;
  changed: boolean;
  onDraft: (next: DraftTimedComment[]) => void;
  onRetry: () => void;
}) {
  const t = useT();
  const player = useRef<VideoPlayerHandle | null>(null);
  const asideRef = useRef<HTMLDivElement | null>(null);
  const moment = useTimedMoment(player);
  const { onPlay, onSeek, setAt } = moment;
  const [active, setActive] = useState<string | null>(null);
  const [frame, setFrame] = useState<"vertical" | "horizontal">("horizontal");

  const flags: VideoFlag[] = useMemo(
    () => comments.map((c, i) => ({ id: c.id, atSeconds: c.atSeconds, number: i + 1, text: c.text, tone: editable ? ("draft" as const) : ("sent" as const), active: active === c.id })),
    [comments, editable, active]
  );
  const seekTo = useCallback(
    (id: string, seconds: number) => {
      setAt(null);
      setActive(id);
      player.current?.seekTo(seconds, "pause");
      asideRef.current?.querySelector(`[data-comment="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    },
    [setAt]
  );
  // A replay of the Producer's range plays from its start and pauses at its end, as the media fragment does on the first play.
  const [replaying, setReplaying] = useState(false);
  const [playing, setPlaying] = useState(false);
  const onPlayingChange = useCallback(
    (now: boolean) => {
      setPlaying(now);
      if (!now) setReplaying(false);
      onPlay(now);
    },
    [onPlay]
  );
  const onUserSeek = useCallback(() => {
    setReplaying(false);
    onSeek();
  }, [onSeek]);
  useEffect(() => {
    if (!replaying || !playing || endSec === null) return;
    const id = setInterval(() => {
      if ((player.current?.currentTime() ?? 0) >= endSec) {
        player.current?.pause();
        setReplaying(false);
      }
    }, 100);
    return () => clearInterval(id);
  }, [replaying, playing, endSec]);
  const vertical = frame === "vertical";

  return (
    <div className="space-y-2">
      {/* Owner TG 4887: as wide as the column, never taller than 70% of the screen; a vertical clip gets a 9:16 frame of that height. */}
      <MediaVideoPlayer
        ref={player}
        src={src}
        markers={[]}
        fps={null}
        autoPlay={false}
        startMuted={false}
        loop={false}
        preload="metadata"
        initialTime={startSec}
        fullscreen
        rememberRate="ytm.clipReview.playbackRate"
        seekKeys
        compact
        className={vertical ? "mx-auto aspect-[9/16] h-[70vh] max-h-[calc(100dvh-11rem)] max-w-full" : "aspect-video w-full max-w-[calc(70vh*16/9)]"}
        onMetadata={({ width, height }) => setFrame(frameOf(width, height))}
        onPlayingChange={onPlayingChange}
        onUserSeek={onUserSeek}
        flags={flags}
        onFlagClick={(id) => {
          const flag = flags.find((f) => f.id === id);
          if (flag) seekTo(id, flag.atSeconds);
        }}
      />
      {replayLabel && (
        <button
          type="button"
          onClick={() => {
            setReplaying(true);
            player.current?.seekTo(startSec ?? 0, "play");
          }}
          className="text-xs text-sky-400 hover:text-sky-300"
        >
          {replayLabel}
        </button>
      )}
      {(editable || comments.length > 0) && (
        <div ref={asideRef} className="space-y-2 rounded-lg border border-zinc-800 bg-zinc-950/50 p-2">
          <TimedCommentsBox
            player={player}
            moment={moment}
            texts={editable ? CLIP_TIMED_TEXTS : CLIP_SENT_TEXTS}
            editable={editable}
            draft={comments}
            saveState={saveState}
            ready={ready}
            changed={changed}
            active={active}
            onActive={setActive}
            onSeek={seekTo}
            onDraft={onDraft}
            onRetry={onRetry}
          />
        </div>
      )}
      <p className="hidden text-[11px] text-zinc-500 md:block">{t("clipReviews.keysHint")}</p>
    </div>
  );
}
