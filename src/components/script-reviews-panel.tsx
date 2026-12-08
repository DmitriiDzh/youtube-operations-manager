"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { UiTextKey } from "@/lib/ui-text";
import { ActionButton, SkeletonLines } from "./busy-feedback";
import {
  canApproveScene,
  canSendScene,
  COMMENT_MAX,
  frameSrcOf,
  isTypingTarget,
  movedIndex,
  okBlockOf,
  pickReview,
  returnReady,
  sceneGroupsOf,
  seriesSendOf,
  shotKeyAction,
  shotStatusOf,
  startIndexOf,
  textPreviewOf,
  unsavedCommentsOf,
  type SceneGroup,
  type ScriptReviewDto,
  type ScriptReviewSummary,
  type ScriptShotDto,
  type ShotStatus,
} from "./script-reviews-model";
import { useT, useUiText } from "./ui-text-provider";
import { useDialogFocus } from "./use-dialog-focus";

// BL-295 (ADR 0080, SCRIPT_SHOT_REVIEW_PLAN.md §4; owner TG 3080/3090, the shape confirmed through the Producer 2026-12-08): Медиа →
// «Сценарий». The owner reads an episode ONE shot at a time: the board frame large on the left (up to twice its 480×270), its text on
// the right as real text (shot id, scene, start and duration, each line with the speaker in bold, the action, or the note verbatim),
// a comment and «ок / вернуть» under it; ‹ › and the arrow keys move between shots. A scene bar above shows the scene's progress with
// «Одобрить сцену» (every shot «ок») and «Отправить сцену»; «Все кадры» opens the list of every shot as navigation only (a side panel,
// a full-screen layer on a phone). Sent scenes are read-only. Comments and verdicts only: nothing here changes the script. Every
// confirmation is inside the page, never a browser dialog.

const CHIP_STYLES: Record<ShotStatus, string> = {
  unseen: "bg-zinc-700/40 text-zinc-300 ring-zinc-600/40",
  ok: "bg-emerald-500/15 text-emerald-300 ring-emerald-500/30",
  // A carried-over «ок» (stage 3): the same green, outlined only, so it reads as «ок» not yet confirmed by «Одобрить сцену».
  carried: "bg-transparent text-emerald-300 ring-emerald-500/40",
  comment: "bg-amber-500/15 text-amber-300 ring-amber-500/30",
  sent: "bg-sky-500/15 text-sky-300 ring-sky-500/30",
};
const CHIP_KEYS: Record<ShotStatus, UiTextKey> = {
  unseen: "scriptReviews.chip.unseen",
  ok: "scriptReviews.chip.ok",
  carried: "scriptReviews.chip.carried",
  comment: "scriptReviews.chip.comment",
  sent: "scriptReviews.chip.sent",
};
const SCENE_STATUS_KEYS: Record<SceneGroup["status"], UiTextKey> = {
  pending: "scriptReviews.scene.pending",
  approved: "scriptReviews.scene.approved",
  returned: "scriptReviews.scene.returned",
  withdrawn: "scriptReviews.scene.withdrawn",
};
const REVIEW_STATUS_KEYS: Record<ScriptReviewSummary["status"], UiTextKey> = {
  pending: "scriptReviews.review.pending",
  answered: "scriptReviews.review.answered",
  withdrawn: "scriptReviews.review.withdrawn",
};
const OK_BLOCK_KEYS: Record<NonNullable<ReturnType<typeof okBlockOf>>, UiTextKey> = {
  read_only: "scriptReviews.ok.readOnly",
  frame_changed: "scriptReviews.ok.frameChanged",
  frame_missing: "scriptReviews.ok.frameMissing",
  has_comment: "scriptReviews.ok.hasComment",
};
const ERROR_KEYS: Record<string, UiTextKey> = {
  script_review_draft_changed: "scriptReviews.error.draftChanged",
  script_review_source_changed: "scriptReviews.error.sourceChanged",
  script_review_image_changed: "scriptReviews.error.imageChanged",
  script_review_image_missing: "scriptReviews.error.imageMissing",
  script_review_scene_already_sent: "scriptReviews.error.alreadySent",
  script_review_scene_not_all_ok: "scriptReviews.error.notAllOk",
  script_review_not_pending: "scriptReviews.error.notPending",
  script_review_nothing_to_send: "scriptReviews.error.nothingToSend",
  // The browser's own: the request got no answer at all (no server code).
  network: "scriptReviews.error.network",
};

export type SendRequest = { sceneIds: string[]; approve?: true } | { all: true };
export type Confirming = { type: "scene"; sceneId: string } | { type: "series" } | null;

export function ScriptReviewsPanel({ channelId, visible }: { channelId: string | null; visible: boolean }) {
  const t = useT();
  const [reviews, setReviews] = useState<ScriptReviewSummary[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const [review, setReview] = useState<ScriptReviewDto | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [index, setIndex] = useState(0);
  // The comment field per shot, kept apart from the review so a re-read never wipes what he is typing.
  const [comments, setComments] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const [confirming, setConfirming] = useState<Confirming>(null);
  // The draft stamp the next save names, and the queue that keeps saves one after another (two quick «ок» never race on a stamp).
  const stamp = useRef<string | null>(null);
  const saves = useRef<Promise<unknown>>(Promise.resolve());
  const opened = useRef<string | null>(null);

  const base = channelId ? `/api/channels/${encodeURIComponent(channelId)}/script-reviews` : null;
  const reviewId = pickReview(reviews ?? [], chosen);

  const loadList = useCallback(async () => {
    if (!base) return;
    try {
      const res = await fetch(base);
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as { reviews: ScriptReviewSummary[] };
      setReviews(body.reviews);
      // The review the tab first opens stays chosen: answering its last scene never jumps the screen to another review.
      setChosen((current) => pickReview(body.reviews, current));
      setListError(null);
    } catch {
      setListError(t("scriptReviews.loadFailed"));
    }
  }, [base, t]);

  /** Re-reads the review (its marks, stamp and what was sent); `land` opens it on its first unseen shot. */
  const loadReview = useCallback(
    async (id: string, land: boolean) => {
      if (!base) return;
      try {
        const res = await fetch(`${base}/${encodeURIComponent(id)}`);
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as ScriptReviewDto;
        stamp.current = body.draftStamp;
        setReview(body);
        setReviewError(null);
        if (land) setIndex(startIndexOf(body));
        else setIndex((current) => Math.min(current, Math.max(0, body.shots.length - 1)));
      } catch {
        setReviewError(t("scriptReviews.loadReviewFailed"));
      }
    },
    [base, t]
  );

  // While visible: the list now, then every minute (the Producer's reviews and the other computer's sends arrive by sync).
  useEffect(() => {
    if (!visible) return;
    void loadList();
    const id = setInterval(() => void loadList(), 60_000);
    return () => clearInterval(id);
  }, [visible, loadList]);

  // A review opened (or another one chosen): read it and land on its first unseen shot.
  useEffect(() => {
    if (!visible || !reviewId || opened.current === reviewId) return;
    opened.current = reviewId;
    setReview(null);
    setComments({});
    setListOpen(false);
    setConfirming(null);
    setNotice(null);
    void loadReview(reviewId, true);
  }, [visible, reviewId, loadReview]);

  const errorTextOf = useCallback(
    (body: { error?: string; message?: string }, status: number) => {
      const key = body.error ? ERROR_KEYS[body.error] : undefined;
      return key ? t(key) : t("scriptReviews.error.generic", { message: body.message ?? body.error ?? String(status) });
    },
    [t]
  );

  /** One mark (or clearing it), saved after any save still on its way; the screen shows it at once. */
  const mark = useCallback(
    (shot: ScriptShotDto, verdict: "ok" | "return" | null, comment: string) => {
      if (!base || !review) return;
      const id = review.review.reviewId;
      const text = comment.trim();
      const optimistic = verdict === null ? null : { shotId: shot.shotId, verdict, comment: verdict === "return" ? text : null, updatedAt: new Date().toISOString() };
      setReview((current) => (current && current.review.reviewId === id ? { ...current, shots: current.shots.map((s) => (s.shotId === shot.shotId ? { ...s, mark: optimistic } : s)) } : current));
      setNotice(null);
      const run = async () => {
        const res = await fetch(`${base}/${encodeURIComponent(id)}/draft`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ stamp: stamp.current, marks: [{ shotId: shot.shotId, verdict, comment: verdict === "return" ? text : null }] }),
        }).catch(() => null);
        const body = res ? ((await res.json().catch(() => ({}))) as { draftStamp?: string | null; error?: string; message?: string }) : { error: "network" };
        if (res?.ok) {
          stamp.current = body.draftStamp ?? null;
          return;
        }
        // Refused (another tab, the phone, a changed frame): show why and re-read what is really stored.
        setNotice(errorTextOf(body, res?.status ?? 0));
        await loadReview(id, false);
      };
      saves.current = saves.current.then(run, run);
    },
    [base, review, errorTextOf, loadReview]
  );

  const send = useCallback(
    async (request: SendRequest) => {
      if (!base || !review) return;
      const id = review.review.reviewId;
      setBusy(true);
      setNotice(null);
      try {
        await saves.current.catch(() => undefined);
        const res = await fetch(`${base}/${encodeURIComponent(id)}/send`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request) });
        const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
        if (!res.ok) setNotice(errorTextOf(body, res.status));
        setConfirming(null);
      } catch {
        setNotice(t("scriptReviews.error.network"));
      } finally {
        // After a send the scene's marks are gone and the stamp may be null: read the review and the list again.
        await loadReview(id, false);
        await loadList();
        setBusy(false);
      }
    },
    [base, review, errorTextOf, loadReview, loadList, t]
  );

  if (!channelId) return null;
  const shot = review?.shots[index] ?? null;
  const comment = shot ? (comments[shot.shotId] ?? (shot.mark?.verdict === "return" ? (shot.mark.comment ?? "") : "")) : "";

  return (
    <section className="min-w-0 space-y-4 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="text-base font-semibold text-zinc-100">{t("scriptReviews.title")}</h2>
          <p className="max-w-3xl text-sm text-zinc-400">{t("scriptReviews.help")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {reviews && reviews.length > 1 && (
            <label className="flex items-center gap-2 text-sm text-zinc-400">
              <span>{t("scriptReviews.review.choose")}</span>
              <select
                value={reviewId ?? ""}
                onChange={(event) => setChosen(event.target.value)}
                className="max-w-[18rem] rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 text-sm text-zinc-100"
              >
                {reviews.map((r) => (
                  <option key={r.reviewId} value={r.reviewId}>
                    {t("scriptReviews.review.option", { episode: r.title ?? r.episodeId, version: r.version, status: t(REVIEW_STATUS_KEYS[r.status]) })}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button
            type="button"
            onClick={() => {
              void loadList();
              if (reviewId) void loadReview(reviewId, false);
            }}
            className="rounded-md border border-zinc-700 px-3 py-1 text-sm text-zinc-300 hover:bg-zinc-800"
          >
            {t("scriptReviews.refresh")}
          </button>
        </div>
      </header>
      {listError && <p className="text-sm text-red-400">{listError}</p>}
      {!reviews && !listError && <SkeletonLines lines={3} />}
      {reviews && reviews.length === 0 && <p className="text-sm text-zinc-500">{t("scriptReviews.empty")}</p>}
      {reviewError && <p className="text-sm text-red-400">{reviewError}</p>}
      {reviews && reviews.length > 0 && !review && !reviewError && <SkeletonLines lines={4} />}
      {review && base && (
        <ScriptReviewScreen
          review={review}
          base={base}
          index={index}
          keysActive={visible}
          onMove={setIndex}
          comment={comment}
          fields={comments}
          onComment={(text) => shot && setComments((current) => ({ ...current, [shot.shotId]: text }))}
          onMark={(verdict) => {
            if (!shot) return;
            mark(shot, verdict, comment);
            if (verdict !== "return") setComments((current) => ({ ...current, [shot.shotId]: "" }));
            // After «ок» the next shot opens (plan §4).
            if (verdict === "ok") setIndex((current) => movedIndex(current, review.shots.length, "next"));
          }}
          onSend={(request) => void send(request)}
          busy={busy}
          notice={notice}
          listOpen={listOpen}
          onListOpen={setListOpen}
          confirming={confirming}
          onConfirming={setConfirming}
        />
      )}
    </section>
  );
}

/**
 * One review on the owner's screen (props only, so it renders in a test): the header with «Все кадры» and «Отправить серию», the
 * scene bar, the one shot, and the shot list when it is open. Never the list in place of the shot.
 */
export function ScriptReviewScreen({
  review,
  base,
  index,
  keysActive,
  onMove,
  comment,
  fields = {},
  onComment,
  onMark,
  onSend,
  busy,
  notice,
  listOpen,
  onListOpen,
  confirming,
  onConfirming,
}: {
  review: ScriptReviewDto;
  base: string;
  index: number;
  /** The tab is shown: the arrow keys belong to it (Media keeps hidden tabs mounted). */
  keysActive: boolean;
  onMove: (index: number) => void;
  comment: string;
  /** The comment fields the owner touched, per shot (to hold a send that would lose typed text). */
  fields?: Readonly<Record<string, string>>;
  onComment: (text: string) => void;
  onMark: (verdict: "ok" | "return" | null) => void;
  onSend: (request: SendRequest) => void;
  busy: boolean;
  notice: string | null;
  listOpen: boolean;
  onListOpen: (open: boolean) => void;
  confirming: Confirming;
  onConfirming: (value: Confirming) => void;
}) {
  const t = useT();
  const { formatNumber } = useUiText();
  const groups = useMemo(() => sceneGroupsOf(review), [review]);
  const total = review.shots.length;
  const shot = review.shots[Math.min(index, Math.max(0, total - 1))] ?? null;
  const group = shot ? (groups.find((g) => g.sceneId === shot.sceneId) ?? null) : null;
  const paragraphs = review.kind === "text";
  const series = seriesSendOf(groups);
  const unsaved = unsavedCommentsOf(groups, fields);
  const seriesUnsaved = unsaved.filter((id) => series.scenes.includes(review.shots.find((s) => s.shotId === id)?.sceneId ?? ""));

  useEffect(() => {
    if (!keysActive || listOpen || confirming !== null || total === 0) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const action = shotKeyAction({ key: event.key, typing: isTypingTarget(event.target as HTMLElement | null), modifier: event.altKey || event.ctrlKey || event.metaKey, blocked: false });
      if (!action) return;
      event.preventDefault();
      onMove(movedIndex(index, total, action.to));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [keysActive, listOpen, confirming, index, total, onMove]);

  if (review.copy !== "ok") {
    return (
      <div className="space-y-2 rounded-lg border border-orange-900 bg-orange-950/30 p-4">
        <ReviewHeading review={review} />
        <p className="text-sm font-medium text-orange-200">{t(review.copy === "changed" ? "scriptReviews.copy.changed" : "scriptReviews.copy.missing")}</p>
        <p className="text-sm text-orange-100/80">{t(review.copy === "changed" ? "scriptReviews.copy.changedHelp" : "scriptReviews.copy.missingHelp")}</p>
      </div>
    );
  }
  if (!shot || !group) return <p className="text-sm text-zinc-500">{t("scriptReviews.noShots")}</p>;

  const position = Math.min(index, total - 1);
  return (
    <div className="min-w-0 space-y-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <ReviewHeading review={review} />
        <span className="text-sm tabular-nums text-zinc-400">
          {t(paragraphs ? "scriptReviews.position.paragraph" : "scriptReviews.position.shot", { index: formatNumber(position + 1), total: formatNumber(total), scene: paragraphs ? t("scriptReviews.textScene") : shot.sceneId })}
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => onListOpen(true)} aria-haspopup="dialog" className="min-h-9 rounded-md border border-zinc-700 px-3 py-1 text-sm text-zinc-200 hover:bg-zinc-800">
            {t(paragraphs ? "scriptReviews.list.openParagraphs" : "scriptReviews.list.open")}
          </button>
          {!paragraphs && (
            <button
              type="button"
              disabled={busy || series.scenes.length === 0 || seriesUnsaved.length > 0}
              onClick={() => onConfirming({ type: "series" })}
              className="min-h-9 rounded-md border border-violet-700 px-3 py-1 text-sm text-violet-200 hover:bg-violet-950/50 disabled:opacity-40"
            >
              {t("scriptReviews.series.send")}
            </button>
          )}
        </div>
      </div>
      {seriesUnsaved.length > 0 && <UnsavedNote shots={seriesUnsaved} />}
      {confirming?.type === "series" && seriesUnsaved.length === 0 && (
        <ConfirmBox
          text={t("scriptReviews.series.confirm", { scenes: series.scenes.length, ok: series.ok, comment: series.comment, unseen: series.unseen })}
          yes={t("scriptReviews.series.confirmYes")}
          busy={busy}
          onYes={() => onSend({ all: true })}
          onNo={() => onConfirming(null)}
        />
      )}
      <SceneBar group={group} unsaved={unsaved.filter((id) => group.shots.some((s) => s.shot.shotId === id))} paragraphs={paragraphs} busy={busy} confirming={confirming} onConfirming={onConfirming} onSend={onSend} />
      {notice && (
        <p role="alert" className="rounded-md border border-red-900 bg-red-950/40 px-3 py-2 text-sm text-red-200">
          {notice}
        </p>
      )}
      <ShotView
        review={review}
        base={base}
        shot={shot}
        group={group}
        paragraphs={paragraphs}
        position={position}
        total={total}
        onMove={onMove}
        comment={comment}
        onComment={onComment}
        onMark={onMark}
        busy={busy}
      />
      {listOpen && <ShotList review={review} base={base} groups={groups} current={position} paragraphs={paragraphs} onPick={(i) => {
            onMove(i);
            onListOpen(false);
          }} onClose={() => onListOpen(false)} />}
    </div>
  );
}

function ReviewHeading({ review }: { review: ScriptReviewDto }) {
  const t = useT();
  return (
    <h3 className="min-w-0 break-words text-sm font-semibold text-zinc-100">
      {review.review.title ?? review.review.episodeId}
      <span className="ml-2 rounded-full bg-sky-500/15 px-2 py-0.5 text-[11px] font-medium tabular-nums text-sky-300 ring-1 ring-sky-500/30">{t("scriptReviews.version", { version: review.review.version })}</span>
    </h3>
  );
}

/** A send is held while a comment field holds text that is not saved (it would be lost or go out stale). */
function UnsavedNote({ shots }: { shots: string[] }) {
  const t = useT();
  return (
    <p data-testid="unsaved-comments" className="rounded-md border border-amber-800 bg-amber-950/40 px-3 py-2 text-sm text-amber-200">
      {t("scriptReviews.unsaved", { shots: shots.join(", ") })}
    </p>
  );
}

function ConfirmBox({ text, yes, busy, onYes, onNo }: { text: string; yes: string; busy: boolean; onYes: () => void; onNo: () => void }) {
  const t = useT();
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md border border-violet-800 bg-violet-950/40 px-3 py-2">
      <p className="min-w-0 flex-1 text-sm text-zinc-100">{text}</p>
      <ActionButton busy={busy} busyLabel={t("scriptReviews.sending")} disabled={busy} onClick={onYes} className="min-h-9 rounded-md bg-violet-600 px-3 py-1 text-sm font-semibold text-white hover:bg-violet-500 disabled:opacity-40">
        {yes}
      </ActionButton>
      <button type="button" disabled={busy} onClick={onNo} className="min-h-9 rounded-md px-3 py-1 text-sm text-zinc-400 hover:text-zinc-200 disabled:opacity-40">
        {t("scriptReviews.cancel")}
      </button>
    </div>
  );
}

/** The scene's progress and its two buttons; a sent or withdrawn scene says so instead (read-only). */
function SceneBar({ group, unsaved, paragraphs, busy, confirming, onConfirming, onSend }: { group: SceneGroup; unsaved: string[]; paragraphs: boolean; busy: boolean; confirming: Confirming; onConfirming: (value: Confirming) => void; onSend: (request: SendRequest) => void }) {
  const t = useT();
  const name = paragraphs ? t("scriptReviews.textScene") : group.sceneId;
  const progressValues = { scene: name, marked: group.counts.ok + group.counts.comment, total: group.counts.total, ok: group.counts.ok, comment: group.counts.comment, unseen: group.counts.unseen };
  // Stage 3: with carried-over «ок» the progress says how many of the «ок» came from an earlier version.
  const progress = group.counts.carried > 0 ? t("scriptReviews.scene.progressCarried", { ...progressValues, carried: group.counts.carried }) : t("scriptReviews.scene.progress", progressValues);
  const approvable = canApproveScene(group);
  const held = unsaved.length > 0;
  return (
    <div className="space-y-2 rounded-lg border border-zinc-800 bg-zinc-950/60 px-3 py-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {/* On a phone the progress takes its own line above the buttons (never squeezed into a narrow column beside them). */}
        <p className="w-full min-w-0 text-sm tabular-nums text-zinc-300 sm:w-auto sm:flex-1">{progress}</p>
        {group.readOnly ? (
          <span data-testid="scene-read-only" className="rounded-full bg-sky-500/15 px-2 py-0.5 text-xs font-medium text-sky-300 ring-1 ring-sky-500/30">
            {t(SCENE_STATUS_KEYS[group.status])}
          </span>
        ) : (
          <>
            <button
              type="button"
              data-testid="approve-scene"
              disabled={busy || !approvable || held}
              title={approvable ? undefined : t("scriptReviews.scene.approveHint")}
              onClick={() => onSend({ sceneIds: [group.sceneId], approve: true })}
              className="min-h-9 rounded-md bg-emerald-600 px-3 py-1 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
            >
              {t(paragraphs ? "scriptReviews.scene.approveText" : "scriptReviews.scene.approve")}
            </button>
            <button
              type="button"
              data-testid="send-scene"
              disabled={busy || !canSendScene(group) || held}
              onClick={() => onConfirming({ type: "scene", sceneId: group.sceneId })}
              className="min-h-9 rounded-md border border-zinc-600 px-3 py-1 text-sm text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
            >
              {t(paragraphs ? "scriptReviews.scene.sendText" : "scriptReviews.scene.send")}
            </button>
          </>
        )}
      </div>
      {!group.readOnly && !approvable && <p className="text-xs text-zinc-500">{t("scriptReviews.scene.approveHint")}</p>}
      {!group.readOnly && held && <UnsavedNote shots={unsaved} />}
      {confirming?.type === "scene" && confirming.sceneId === group.sceneId && !group.readOnly && !held && (
        <ConfirmBox
          text={t("scriptReviews.scene.confirm", { scene: name, ok: group.counts.ok, comment: group.counts.comment, unseen: group.counts.unseen })}
          yes={t("scriptReviews.scene.confirmYes")}
          busy={busy}
          onYes={() => onSend({ sceneIds: [group.sceneId] })}
          onNo={() => onConfirming(null)}
        />
      )}
    </div>
  );
}

/** The one shot: the frame large on the left (text under it on a phone), its text as real text nodes, the comment and «ок / вернуть». */
function ShotView({
  review,
  base,
  shot,
  group,
  paragraphs,
  position,
  total,
  onMove,
  comment,
  onComment,
  onMark,
  busy,
}: {
  review: ScriptReviewDto;
  base: string;
  shot: ScriptShotDto;
  group: SceneGroup;
  paragraphs: boolean;
  position: number;
  total: number;
  onMove: (index: number) => void;
  comment: string;
  onComment: (text: string) => void;
  onMark: (verdict: "ok" | "return" | null) => void;
  busy: boolean;
}) {
  const t = useT();
  const { formatNumber } = useUiText();
  const okBlock = okBlockOf(shot, group.readOnly, comment);
  const canReturn = returnReady(comment, group.readOnly);
  const step = (to: "previous" | "next") => (
    <button
      type="button"
      disabled={to === "previous" ? position === 0 : position >= total - 1}
      onClick={() => onMove(movedIndex(position, total, to))}
      aria-label={t(to === "previous" ? "scriptReviews.previous" : "scriptReviews.next")}
      className="min-h-10 min-w-10 rounded-md border border-zinc-700 px-3 text-lg leading-none text-zinc-100 hover:bg-zinc-800 disabled:opacity-30"
    >
      {to === "previous" ? "‹" : "›"}
    </button>
  );
  const duration = shot.seconds === null ? null : t("scriptReviews.shot.duration", { approx: shot.approx ? "≈" : "", value: formatNumber(Math.round(shot.seconds * 10) / 10, { maximumFractionDigits: 1 }) });
  const text = (
    <div data-testid="shot-text" className="min-w-0 space-y-3">
      {!paragraphs && (
        <div className="space-y-0.5">
          <p className="text-lg font-semibold text-zinc-50">{shot.shotId}</p>
          <p className="text-sm tabular-nums text-zinc-400">{[t("scriptReviews.shot.scene", { scene: shot.sceneId }), shot.startLabel ? t("scriptReviews.shot.start", { start: shot.startLabel }) : null, duration].filter(Boolean).join(" · ")}</p>
        </div>
      )}
      <ShotText shot={shot} />
    </div>
  );
  return (
    <div className="min-w-0 space-y-3">
      <div className={paragraphs ? "space-y-3" : "grid min-w-0 gap-4 lg:grid-cols-[minmax(0,60rem)_minmax(18rem,1fr)]"}>
        {!paragraphs && (
          <div className="min-w-0 space-y-2">
            <Frame review={review} base={base} shot={shot} />
            <div className="flex items-center justify-between gap-2">
              {step("previous")}
              <span className="hidden text-[11px] text-zinc-500 sm:inline">{t("scriptReviews.keys")}</span>
              {step("next")}
            </div>
          </div>
        )}
        <div className="min-w-0 space-y-4">
          {paragraphs && (
            <div className="flex items-center justify-between gap-2">
              {step("previous")}
              <span className="hidden text-[11px] text-zinc-500 sm:inline">{t("scriptReviews.keys")}</span>
              {step("next")}
            </div>
          )}
          {text}
          <Answer shot={shot} group={group} comment={comment} onComment={onComment} onMark={onMark} okBlock={okBlock} canReturn={canReturn} busy={busy} />
        </div>
      </div>
    </div>
  );
}

/** The frame up to twice the board's 480×270 (60rem), or why it is not shown. */
function Frame({ review, base, shot }: { review: ScriptReviewDto; base: string; shot: ScriptShotDto }) {
  const t = useT();
  const [failed, setFailed] = useState<string | null>(null);
  const src = frameSrcOf(base, review.review.reviewId, shot);
  const placeholder = (key: UiTextKey, help: UiTextKey | null) => (
    <div data-testid="frame-placeholder" className="flex aspect-video w-full max-w-[60rem] flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-zinc-700 bg-zinc-950 px-4 text-center">
      <p className="text-sm font-medium text-zinc-300">{t(key)}</p>
      {help && <p className="max-w-md text-xs text-zinc-500">{t(help)}</p>}
    </div>
  );
  if (shot.frame === "none") return placeholder("scriptReviews.frame.none", "scriptReviews.frame.noneHelp");
  if (shot.frame === "missing" || failed === src) return placeholder("scriptReviews.frame.missing", "scriptReviews.frame.missingHelp");
  if (shot.frame === "changed") return placeholder("scriptReviews.frame.changed", "scriptReviews.frame.changedHelp");
  return (
    <div className="w-full max-w-[60rem] overflow-hidden rounded-lg bg-black">
      {/* eslint-disable-next-line @next/next/no-img-element -- a local file streamed by the route, not an optimisable asset */}
      <img key={src} src={src} alt={t("scriptReviews.frame.alt", { shot: shot.shotId })} onError={() => setFailed(src)} className="aspect-video w-full object-contain" />
    </div>
  );
}

/** The shot's text as plain text nodes (`pre-wrap`): its lines and action, or its note verbatim, or «без текста» (AC-SR-03/07/28). */
function ShotText({ shot }: { shot: ScriptShotDto }) {
  const t = useT();
  if (shot.textMode === "none") return <p className="text-sm italic text-zinc-500">{t("scriptReviews.shot.noText")}</p>;
  if (shot.textMode === "note") return <p className="whitespace-pre-wrap break-words text-base leading-relaxed text-zinc-100">{shot.note}</p>;
  return (
    <div className="space-y-3">
      {shot.lines.map((line, i) => (
        <div key={i} className="space-y-0.5">
          <div className="flex flex-wrap items-baseline gap-1.5">
            {line.speaker && <span className="font-bold text-zinc-50">{line.speaker}</span>}
            {[line.kind, line.delivery]
              .filter((label): label is string => label !== null)
              .map((label) => (
                <span key={label} className="rounded bg-zinc-800 px-1.5 py-0.5 text-[11px] text-zinc-400">
                  {label}
                </span>
              ))}
          </div>
          <p className="whitespace-pre-wrap break-words text-base leading-relaxed text-zinc-100">{line.text}</p>
        </div>
      ))}
      {shot.action !== null && (
        <div className="space-y-0.5">
          <p className="text-xs font-semibold uppercase tracking-wide text-zinc-500">{t("scriptReviews.shot.action")}</p>
          <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-zinc-300">{shot.action}</p>
        </div>
      )}
    </div>
  );
}

/** The answer on this shot: what was sent (read-only), or his mark, the comment field and «ок / вернуть». */
function Answer({
  shot,
  group,
  comment,
  onComment,
  onMark,
  okBlock,
  canReturn,
  busy,
}: {
  shot: ScriptShotDto;
  group: SceneGroup;
  comment: string;
  onComment: (text: string) => void;
  onMark: (verdict: "ok" | "return" | null) => void;
  okBlock: ReturnType<typeof okBlockOf>;
  canReturn: boolean;
  busy: boolean;
}) {
  const t = useT();
  if (shot.sent) {
    const key: UiTextKey = shot.sent.verdict === "ok" ? "scriptReviews.sent.ok" : shot.sent.verdict === "return" ? "scriptReviews.sent.return" : "scriptReviews.sent.unseen";
    return (
      <div data-testid="shot-sent" className="space-y-1 rounded-md bg-zinc-950 px-3 py-2 text-sm">
        <p className="text-zinc-300">{t(key)}</p>
        {shot.sent.comment && <p className="whitespace-pre-wrap break-words text-zinc-400">{shot.sent.comment}</p>}
      </div>
    );
  }
  if (group.readOnly) return <p data-testid="shot-sent" className="rounded-md bg-zinc-950 px-3 py-2 text-sm text-zinc-400">{t(SCENE_STATUS_KEYS[group.status])}</p>;
  const status = shotStatusOf(shot);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <StatusChip status={status} version={shot.carriedFromVersion} />
        {status === "carried" && <span className="text-xs text-zinc-500">{t("scriptReviews.carried.help")}</span>}
        {shot.mark && (
          <button type="button" disabled={busy} onClick={() => onMark(null)} className="text-xs text-zinc-400 underline-offset-2 hover:text-zinc-200 hover:underline disabled:opacity-40">
            {t("scriptReviews.mark.clear")}
          </button>
        )}
      </div>
      <label className="block space-y-1">
        <span className="text-xs text-zinc-500">{t("scriptReviews.comment.label")}</span>
        <textarea
          value={comment}
          onChange={(event) => onComment(event.target.value)}
          maxLength={COMMENT_MAX}
          rows={3}
          placeholder={t("scriptReviews.comment.placeholder")}
          className="w-full rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-base text-zinc-100 placeholder:text-zinc-600 sm:text-sm"
        />
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="mark-ok"
          disabled={busy || okBlock !== null}
          onClick={() => onMark("ok")}
          className="min-h-10 rounded-md bg-emerald-600 px-4 py-1 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
        >
          {t("scriptReviews.mark.ok")}
        </button>
        <button
          type="button"
          data-testid="mark-return"
          disabled={busy || !canReturn}
          onClick={() => onMark("return")}
          className="min-h-10 rounded-md border border-amber-700 px-4 py-1 text-sm font-semibold text-amber-200 hover:bg-amber-950/50 disabled:opacity-40"
        >
          {t("scriptReviews.mark.return")}
        </button>
      </div>
      {okBlock && okBlock !== "read_only" && <p className="text-xs text-zinc-500">{t(OK_BLOCK_KEYS[okBlock])}</p>}
    </div>
  );
}

/** A shot's chip; `version` names the earlier version of a carried-over «ок» («ок · из v1»). */
function StatusChip({ status, version }: { status: ShotStatus; version?: number | null }) {
  const t = useT();
  return (
    <span data-testid={`chip-${status}`} className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ${CHIP_STYLES[status]}`}>
      {t(CHIP_KEYS[status], { version: version ?? 0 })}
    </span>
  );
}

/**
 * «Все кадры»: every shot, grouped by scene, as navigation only -- a side panel on a wide screen, a full-screen layer on a phone. Scenes
 * fold (open by default) with their progress and status; each row is a mini frame (the file itself, loaded lazily), the shot id, the
 * speaker, the start of its text and its chip. A row opens its shot and closes the list. No cap on the rows.
 */
export function ShotList({
  review,
  base,
  groups,
  current,
  paragraphs,
  onPick,
  onClose,
}: {
  review: ScriptReviewDto;
  base: string;
  groups: SceneGroup[];
  current: number;
  paragraphs: boolean;
  onPick: (index: number) => void;
  onClose: () => void;
}) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  useDialogFocus(ref, { initial: "container" });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  // The current shot's row in view when the list opens.
  useEffect(() => {
    ref.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "center" });
  }, []);
  const toggle = (sceneId: string) =>
    setFolded((now) => {
      const next = new Set(now);
      if (next.has(sceneId)) next.delete(sceneId);
      else next.add(sceneId);
      return next;
    });
  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/60" onClick={onClose}>
      <div
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={t(paragraphs ? "scriptReviews.list.titleParagraphs" : "scriptReviews.list.title")}
        onClick={(event) => event.stopPropagation()}
        className="flex h-full w-full flex-col bg-zinc-950 outline-none sm:max-w-md sm:border-l sm:border-zinc-800"
      >
        <div className="flex items-center gap-2 border-b border-zinc-800 px-4 py-3 pt-[max(0.75rem,env(safe-area-inset-top))]">
          <h3 className="min-w-0 flex-1 text-sm font-semibold text-zinc-100">{t(paragraphs ? "scriptReviews.list.titleParagraphs" : "scriptReviews.list.title")}</h3>
          <span className="text-xs tabular-nums text-zinc-500">{t("scriptReviews.list.count", { count: review.shots.length })}</span>
          <button type="button" onClick={onClose} className="min-h-9 rounded-md border border-zinc-700 px-3 py-1 text-sm text-zinc-200 hover:bg-zinc-800">
            {t("scriptReviews.list.close")}
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-[env(safe-area-inset-bottom)]">
          {groups.map((group) => {
            const open = !folded.has(group.sceneId);
            return (
              <section key={group.sceneId} data-testid="list-scene">
                <button
                  type="button"
                  onClick={() => toggle(group.sceneId)}
                  aria-expanded={open}
                  className="sticky top-0 z-10 flex w-full min-w-0 items-center gap-2 border-b border-zinc-800 bg-zinc-900 px-4 py-2 text-left"
                >
                  <span aria-hidden className="text-zinc-500">
                    {open ? "▾" : "▸"}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-sm font-semibold text-zinc-100">{paragraphs ? t("scriptReviews.textScene") : group.sceneId}</span>
                  <span className="shrink-0 text-xs tabular-nums text-zinc-400">{t("scriptReviews.list.sceneProgress", { marked: group.counts.ok + group.counts.comment, total: group.counts.total })}</span>
                  {group.readOnly && <span className="shrink-0 rounded-full bg-sky-500/15 px-2 py-0.5 text-[11px] text-sky-300 ring-1 ring-sky-500/30">{t(SCENE_STATUS_KEYS[group.status])}</span>}
                </button>
                {open && (
                  <ul>
                    {group.shots.map(({ shot, index }) => (
                      <li key={shot.shotId} data-testid="list-row">
                        <button
                          type="button"
                          onClick={() => onPick(index)}
                          aria-current={index === current ? "true" : undefined}
                          className={`flex w-full min-w-0 items-center gap-3 border-b border-zinc-900 px-4 py-2 text-left hover:bg-zinc-900 ${index === current ? "bg-zinc-800/70" : ""}`}
                        >
                          {!paragraphs && <Thumb review={review} base={base} shot={shot} />}
                          <span className="min-w-0 flex-1">
                            <span className="flex min-w-0 items-baseline gap-2">
                              <span className="shrink-0 text-sm font-medium tabular-nums text-zinc-100">{shot.shotId}</span>
                              {shot.speaker && <span className="min-w-0 truncate text-xs font-bold text-zinc-300">{shot.speaker}</span>}
                            </span>
                            <span className="block truncate text-xs text-zinc-500">{textPreviewOf(shot) || t("scriptReviews.shot.noText")}</span>
                          </span>
                          <StatusChip status={shotStatusOf(shot)} version={shot.carriedFromVersion} />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function Thumb({ review, base, shot }: { review: ScriptReviewDto; base: string; shot: ScriptShotDto }): ReactNode {
  const t = useT();
  const [failed, setFailed] = useState(false);
  if (shot.frame !== "ok" || failed) {
    return <span className="flex aspect-video w-20 shrink-0 items-center justify-center rounded bg-zinc-900 px-1 text-center text-[10px] leading-tight text-zinc-600">{t("scriptReviews.frame.noneShort")}</span>;
  }
  // eslint-disable-next-line @next/next/no-img-element -- a local file streamed by the route, not an optimisable asset
  return <img src={frameSrcOf(base, review.review.reviewId, shot)} alt="" loading="lazy" onError={() => setFailed(true)} className="aspect-video w-20 shrink-0 rounded bg-black object-cover" />;
}
