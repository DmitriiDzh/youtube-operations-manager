"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isTallImage, isWideStrip } from "@/lib/media-preview/tall";
import type { UiTextKey } from "@/lib/ui-text";
import { ActionButton, SkeletonLines } from "./busy-feedback";
import { answerReady, batchesOf, canApprove, chooseViewerMode, defaultViewerMode, fullSrcOf, previewSrcOf, versionsOf, viewerKeyAction, viewerModeKeys, type ImageAction, type ImageBatch, type ImageDto, type ImageStatus, type ViewerMode } from "./image-reviews-model";
import { filterByEpisode, type EpisodeFilter } from "./episodes-model";
import { EpisodeFilterBar } from "./episode-filter-bar";
import { useT, useUiText } from "./ui-text-provider";
import { useDialogFocus } from "./use-dialog-focus";
import { useUserTimezone } from "./use-user-timezone";

// BL-272 (ADR 0076; owner TG 2547 via the Producer): Медиа → «Кадры». The questions the owner brings, in order: does anything wait for
// me (the line on top, the waiting batches first), what does each still look like (one grid of large thumbnails per batch, any one
// opened full size -- ← / → or PageUp / PageDown through the batch, a 100 % view for details such as a passer-by where the arrows
// scroll and PageUp / PageDown switch), and his answer on each still:
// «Одобрить», «С заметкой» (approved; the note is required and is applied when the clip is made) or «Вернуть» (a comment required)
// -- each confirmed inside the card or the viewer, never in a browser dialog. Answered batches fold below.
// BL-294 (owner TG 5443/5444): a tall sheet (a storyboard page, `isTallImage`) shows its top part in the grid with a «высокий лист»
// marker and opens fitted to the width with vertical scroll; any still can be shown «Вписать», «По ширине» or «100 %» (a shorter
// page is read by width too). Outside the fitted view the size and path fold, the Producer's note and the answer bar stay in sight.

const STATUS_STYLES: Record<ImageStatus, string> = {
  pending: "bg-amber-500/15 text-amber-300 ring-amber-500/30",
  approved: "bg-emerald-500/15 text-emerald-300 ring-emerald-500/30",
  approved_with_note: "bg-teal-500/15 text-teal-200 ring-teal-500/30",
  returned: "bg-red-500/15 text-red-300 ring-red-500/30",
  withdrawn: "bg-zinc-700/40 text-zinc-300 ring-zinc-600/40",
};
const STATUS_KEYS: Record<ImageStatus, UiTextKey> = {
  pending: "imageReviews.status.pending",
  approved: "imageReviews.status.approved",
  approved_with_note: "imageReviews.status.approved_with_note",
  returned: "imageReviews.status.returned",
  withdrawn: "imageReviews.status.withdrawn",
};
const DECIDED_KEYS: Record<Exclude<ImageStatus, "pending">, UiTextKey> = {
  approved: "imageReviews.decided.approved",
  approved_with_note: "imageReviews.decided.approved_with_note",
  returned: "imageReviews.decided.returned",
  withdrawn: "imageReviews.decided.withdrawn",
};
const ERROR_KEYS: Record<string, UiTextKey> = {
  image_review_not_pending: "imageReviews.error.not_pending",
  image_review_file_missing: "imageReviews.error.file_missing",
  image_review_file_changed: "imageReviews.error.file_changed",
};
const CONFIRM: Record<ImageAction, { title: UiTextKey; yes: UiTextKey; placeholder: UiTextKey | null; tone: string; button: string }> = {
  approve: { title: "imageReviews.confirm.approveTitle", yes: "imageReviews.confirm.approveYes", placeholder: null, tone: "border-violet-800 bg-violet-950/40", button: "bg-violet-600 hover:bg-violet-500" },
  approve_with_note: { title: "imageReviews.confirm.noteTitle", yes: "imageReviews.confirm.noteYes", placeholder: "imageReviews.confirm.notePlaceholder", tone: "border-teal-800 bg-teal-950/40", button: "bg-teal-700 hover:bg-teal-600" },
  return: { title: "imageReviews.confirm.returnTitle", yes: "imageReviews.confirm.returnYes", placeholder: "imageReviews.confirm.returnPlaceholder", tone: "border-red-900 bg-red-950/40", button: "bg-red-700 hover:bg-red-600" },
};
// Which answered batches this browser keeps open (folded by default).
const OPEN_DONE_KEY = "ytm.imageReviews.openDone";

type Answer = { imageId: string; action: ImageAction } | null;

export function ImageReviewsPanel({
  channelId,
  visible,
  episodeFilter = null,
  onClearEpisodeFilter,
}: {
  channelId: string | null;
  visible: boolean;
  /** BL-297 (D8): only this episode's stills of this stage (storyboard pages or designs), under a bar with «Показать все». */
  episodeFilter?: EpisodeFilter | null;
  onClearEpisodeFilter?: () => void;
}) {
  const t = useT();
  const { language, formatNumber } = useUiText();
  const ownerZone = useUserTimezone();
  const [images, setImages] = useState<ImageDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{ imageId: string; text: string } | null>(null);
  const [answer, setAnswer] = useState<Answer>(null);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  // The full-size viewer: the batch it walks through and the image shown.
  const [viewer, setViewer] = useState<{ batchKey: string; imageId: string } | null>(null);
  const [openDone, setOpenDone] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    try {
      const stored = JSON.parse(window.localStorage.getItem(OPEN_DONE_KEY) ?? "[]") as unknown;
      if (Array.isArray(stored)) setOpenDone(new Set(stored.filter((v): v is string => typeof v === "string")));
    } catch {
      // storage unavailable: everything stays folded
    }
  }, []);
  const toggleDone = (key: string) =>
    setOpenDone((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      try {
        window.localStorage.setItem(OPEN_DONE_KEY, JSON.stringify([...next]));
      } catch {
        // not remembered on this browser
      }
      return next;
    });

  const base = channelId ? `/api/channels/${encodeURIComponent(channelId)}/image-reviews` : null;

  const load = useCallback(async () => {
    if (!base) return;
    try {
      const res = await fetch(base);
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as { images: ImageDto[] };
      setImages(body.images);
      setError(null);
    } catch {
      setError(t("imageReviews.loadFailed"));
    }
  }, [base, t]);

  // While visible: now, then every minute (the Producer's images and the other computer's answers arrive by sync).
  useEffect(() => {
    if (!visible) return;
    void load();
    const id = setInterval(() => void load(), 60_000);
    return () => clearInterval(id);
  }, [visible, load]);

  const at = useCallback(
    (iso: string) => {
      try {
        return new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short", ...(ownerZone ? { timeZone: ownerZone } : {}) }).format(new Date(iso));
      } catch {
        return iso;
      }
    },
    [language, ownerZone]
  );

  const shownImages = useMemo(() => filterByEpisode(images ?? [], episodeFilter), [images, episodeFilter]);
  const batches = useMemo(() => batchesOf(shownImages), [shownImages]);
  const versions = useMemo(() => versionsOf(images ?? []), [images]);

  function ask(imageId: string, action: ImageAction) {
    setAnswer({ imageId, action });
    setComment("");
    setActionError(null);
  }

  async function decide(image: ImageDto, action: ImageAction) {
    if (!base) return;
    setBusy(image.imageId);
    setActionError(null);
    try {
      const res = await fetch(`${base}/${encodeURIComponent(image.imageId)}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, comment: action === "approve" ? null : comment.trim() }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
      if (!res.ok) {
        const key = body.error ? ERROR_KEYS[body.error] : undefined;
        setActionError({ imageId: image.imageId, text: key ? t(key) : t("imageReviews.error.generic", { message: body.message ?? body.error ?? String(res.status) }) });
        await load();
        return;
      }
      setAnswer(null);
      setComment("");
      await load();
    } catch {
      setActionError({ imageId: image.imageId, text: t("imageReviews.error.generic", { message: "network" }) });
    } finally {
      setBusy(null);
    }
  }

  if (!channelId) return null;

  const waiting = shownImages.filter((image) => image.status === "pending").length;
  const waitingBatches = batches.filter((batch) => batch.waiting > 0);
  const doneBatches = batches.filter((batch) => batch.waiting === 0);
  const viewerBatch = viewer ? batches.find((batch) => batch.key === viewer.batchKey) : undefined;
  const viewerIndex = viewerBatch && viewer ? viewerBatch.images.findIndex((image) => image.imageId === viewer.imageId) : -1;

  /** The answer of one still: three buttons, then the chosen one's confirmation in place (with the required words). */
  const renderAnswer = (image: ImageDto, compact: boolean) => {
    if (image.status !== "pending") return null;
    const choosing = answer?.imageId === image.imageId ? answer.action : null;
    const rowBusy = busy === image.imageId;
    const approvable = canApprove(image);
    if (!choosing) {
      return (
        <div className="space-y-1.5">
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={!approvable || busy !== null} onClick={() => ask(image.imageId, "approve")} className="min-h-9 rounded-md bg-violet-600 px-3 py-1 text-sm font-semibold text-white hover:bg-violet-500 disabled:opacity-40">
              {t("imageReviews.action.approve")}
            </button>
            <button type="button" disabled={!approvable || busy !== null} onClick={() => ask(image.imageId, "approve_with_note")} className="min-h-9 rounded-md border border-teal-700 px-3 py-1 text-sm text-teal-200 hover:bg-teal-950/60 disabled:opacity-40">
              {t("imageReviews.action.approveWithNote")}
            </button>
            <button type="button" disabled={busy !== null} onClick={() => ask(image.imageId, "return")} className="min-h-9 rounded-md border border-zinc-600 px-3 py-1 text-sm text-zinc-200 hover:bg-zinc-800 disabled:opacity-40">
              {t("imageReviews.action.return")}
            </button>
          </div>
          {!approvable && !compact && <p className="text-xs text-zinc-500">{t("imageReviews.approveBlocked")}</p>}
        </div>
      );
    }
    const spec = CONFIRM[choosing];
    return (
      <div className={`space-y-2 rounded-md border px-3 py-2 ${spec.tone}`}>
        <p className="text-sm font-medium text-zinc-100">{t(spec.title)}</p>
        {spec.placeholder && (
          <textarea
            value={comment}
            onChange={(event) => setComment(event.target.value)}
            maxLength={2000}
            rows={2}
            autoFocus
            aria-label={t(spec.title)}
            placeholder={t(spec.placeholder)}
            className="w-full rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 text-base text-zinc-100 placeholder:text-zinc-600 sm:text-sm"
          />
        )}
        {spec.placeholder && isTallImage(image.width, image.height) && <p className="text-xs text-zinc-400">{t("imageReviews.tall.shotHint")}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <ActionButton
            busy={rowBusy}
            busyLabel={t("imageReviews.action.saving")}
            disabled={busy !== null || !answerReady(choosing, comment)}
            onClick={() => void decide(image, choosing)}
            className={`min-h-9 rounded-md px-3 py-1 text-sm font-semibold text-white disabled:opacity-40 ${spec.button}`}
          >
            {t(spec.yes)}
          </ActionButton>
          <button type="button" disabled={rowBusy} onClick={() => setAnswer(null)} className="min-h-9 rounded-md px-3 py-1 text-sm text-zinc-400 hover:text-zinc-200 disabled:opacity-40">
            {t("imageReviews.action.cancel")}
          </button>
        </div>
      </div>
    );
  };

  /** What was decided, with the owner's words. */
  const renderDecided = (image: ImageDto) =>
    image.status !== "pending" && image.decidedAt ? (
      <div className="rounded-md bg-zinc-900 px-3 py-2 text-sm">
        <p className="text-zinc-300">
          {t(DECIDED_KEYS[image.status], { when: at(image.decidedAt) })}
          {image.decidedOn ? ` ${t("imageReviews.decidedOn", { device: image.decidedOn })}` : ""}
        </p>
        {image.comment && (
          <p className="mt-1 whitespace-pre-wrap break-words text-zinc-400">
            <span className="text-zinc-500">{t(image.status === "approved_with_note" ? "imageReviews.yourNote" : "imageReviews.yourComment")}: </span>
            {image.comment}
          </p>
        )}
      </div>
    ) : null;

  const statusPill = (image: ImageDto) => <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ${STATUS_STYLES[image.status]}`}>{t(STATUS_KEYS[image.status])}</span>;
  // Only a checked copy (a pending image) has a badge; an answered one is not checked (`file: null`).
  const fileBadge = (image: ImageDto) =>
    image.file === "missing" || image.file === "changed" ? (
      <span className="shrink-0 rounded-full bg-orange-500/15 px-2 py-0.5 text-[11px] text-orange-300 ring-1 ring-orange-500/30">{t(image.file === "missing" ? "imageReviews.file.missing" : "imageReviews.file.changed")}</span>
    ) : null;
  const versionBadge = (image: ImageDto) => {
    const version = versions.get(image.imageId) ?? 1;
    return version > 1 ? <span className="shrink-0 rounded-full bg-sky-500/15 px-2 py-0.5 text-[11px] font-medium tabular-nums text-sky-300 ring-1 ring-sky-500/30">{t("imageReviews.version", { version })}</span> : null;
  };

  const renderCard = (image: ImageDto, batch: ImageBatch) => (
    <li key={image.imageId} className={`flex min-w-0 flex-col overflow-hidden rounded-lg border ${image.status === "pending" ? "border-zinc-700 bg-zinc-900" : "border-zinc-800 bg-zinc-950/60"}`}>
      <button
        type="button"
        onClick={() => setViewer({ batchKey: batch.key, imageId: image.imageId })}
        // The tall marker is drawn over the picture; a screen reader hears it in the button's name.
        aria-label={isTallImage(image.width, image.height) ? `${t("imageReviews.open", { scene: image.sceneId })} — ${t("imageReviews.tall.short")}` : t("imageReviews.open", { scene: image.sceneId })}
        className="group relative block aspect-video w-full overflow-hidden bg-black"
      >
        {image.file === "missing" ? (
          <span className="flex h-full w-full items-center justify-center px-3 text-center text-xs text-zinc-500">{t("imageReviews.file.missing")}</span>
        ) : (
          <StillImage
            key={previewSrcOf(base!, image)}
            src={previewSrcOf(base!, image)}
            alt=""
            lazy
            // A tall sheet: its top (the server sends the top part; the original, when no preview is made, is cut at its top too).
            // A wide one-row strip is shown whole (contain), never cut at its sides.
            className={`h-full w-full transition group-hover:opacity-90 ${isWideStrip(image.width, image.height) ? "object-contain" : isTallImage(image.width, image.height) ? "object-cover object-top" : "object-cover"}`}
            fallback={<span className="flex h-full w-full items-center justify-center px-3 text-center text-xs text-zinc-500">{t("imageReviews.noPreview")}</span>}
          />
        )}
        {image.file !== "missing" && isTallImage(image.width, image.height) && (
          <>
            {/* The page goes on below: a fade at the tile's foot, and the marker saying so in words. */}
            <span aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-black/90 to-transparent" />
            <span className="pointer-events-none absolute bottom-1.5 left-2 rounded bg-black/75 px-1.5 py-0.5 text-[11px] font-medium text-zinc-100 ring-1 ring-white/20">
              {t("imageReviews.tall.badge", { width: image.width, height: image.height })}
            </span>
          </>
        )}
      </button>
      <div className="flex min-w-0 flex-1 flex-col gap-2 p-3">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="min-w-0 truncate font-medium text-zinc-100">{image.sceneId}</span>
          {versionBadge(image)}
          {statusPill(image)}
          {fileBadge(image)}
        </div>
        {image.note && <p className="line-clamp-3 whitespace-pre-wrap break-words text-sm text-zinc-400">{image.note}</p>}
        {image.file === "changed" && image.status === "pending" && <p className="text-xs text-orange-200">{t("imageReviews.file.changedHelp")}</p>}
        {renderDecided(image)}
        <div className="mt-auto">{renderAnswer(image, false)}</div>
        {actionError?.imageId === image.imageId && <p className="text-sm text-red-400">{actionError.text}</p>}
      </div>
    </li>
  );

  const renderBatch = (batch: ImageBatch) => (
    <section key={batch.key} className="space-y-3">
      <header className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className="min-w-0 break-all text-sm font-semibold text-zinc-200">{batch.batchId ? t("imageReviews.batch", { batchId: batch.batchId }) : t("imageReviews.batch.single")}</h3>
        <span className="text-xs text-zinc-500">
          {batch.waiting > 0 ? t("imageReviews.batch.counts", { waiting: formatNumber(batch.waiting), total: formatNumber(batch.images.length) }) : t("imageReviews.batch.done", { total: batch.images.length })} · {at(batch.latestAt)}
        </span>
      </header>
      {/* Owner TG 4887: as many columns of at least 20rem as the width takes (two from a small tablet, three on a laptop, more on a
          wide screen, one on a phone), so the stills grow with the screen instead of two fixed columns. */}
      <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,20rem),1fr))] gap-3">{batch.images.map((image) => renderCard(image, batch))}</ul>
    </section>
  );

  return (
    <section className="min-w-0 space-y-4 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="text-base font-semibold text-zinc-100">{t("imageReviews.title")}</h2>
          <p className="max-w-3xl text-sm text-zinc-400">{t("imageReviews.help")}</p>
        </div>
        <button type="button" onClick={() => void load()} className="rounded-md border border-zinc-700 px-3 py-1 text-sm text-zinc-300 hover:bg-zinc-800">
          {t("imageReviews.refresh")}
        </button>
      </header>
      <EpisodeFilterBar filter={episodeFilter} onClear={onClearEpisodeFilter} empty={images !== null && shownImages.length === 0} />
      {error && <p className="text-sm text-red-400">{error}</p>}
      {!images && !error && <SkeletonLines lines={3} />}
      {images && images.length === 0 && <p className="text-sm text-zinc-500">{t("imageReviews.empty")}</p>}
      {images && images.length > 0 && (
        <>
          <p className={`text-sm font-medium ${waiting > 0 ? "text-amber-300" : "text-zinc-400"}`}>{waiting > 0 ? t("imageReviews.waiting", { count: waiting }) : t("imageReviews.noneWaiting")}</p>
          {waitingBatches.map(renderBatch)}
          {doneBatches.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-zinc-500">{t("imageReviews.decidedHeading")}</h3>
              {doneBatches.map((batch) => {
                // BL-297: filtered to one episode, its answered batches are open (the owner came from the episode row).
                const open = openDone.has(batch.key) || episodeFilter !== null;
                return (
                  <div key={batch.key} className="space-y-2">
                    <button
                      type="button"
                      onClick={() => toggleDone(batch.key)}
                      aria-expanded={open}
                      title={t(open ? "imageReviews.group.hide" : "imageReviews.group.show")}
                      className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-sm text-zinc-300 hover:bg-zinc-800/40"
                    >
                      <span aria-hidden className="text-zinc-500">
                        {open ? "▾" : "▸"}
                      </span>
                      <span className="min-w-0 truncate">{batch.batchId ? t("imageReviews.batch", { batchId: batch.batchId }) : t("imageReviews.batch.single")}</span>
                      <span className="shrink-0 text-xs text-zinc-500">{t("imageReviews.batch.done", { total: batch.images.length })}</span>
                    </button>
                    {open && renderBatch(batch)}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
      {viewer && viewerBatch && viewerIndex >= 0 && (
        <ImageViewer
          image={viewerBatch.images[viewerIndex]}
          src={fullSrcOf(base!, viewerBatch.images[viewerIndex])}
          tall={isTallImage(viewerBatch.images[viewerIndex].width, viewerBatch.images[viewerIndex].height)}
          index={viewerIndex}
          total={viewerBatch.images.length}
          onMove={(step) => {
            const next = viewerBatch.images[viewerIndex + step];
            if (next) {
              setViewer({ batchKey: viewerBatch.key, imageId: next.imageId });
              if (answer && answer.imageId !== next.imageId) setAnswer(null);
            }
          }}
          onClose={() => setViewer(null)}
          confirming={answer?.imageId === viewerBatch.images[viewerIndex].imageId}
          saving={busy !== null}
          onCancelConfirm={() => setAnswer(null)}
          header={
            <>
              <span className="min-w-0 truncate font-medium text-zinc-100">{viewerBatch.images[viewerIndex].sceneId}</span>
              {versionBadge(viewerBatch.images[viewerIndex])}
              {statusPill(viewerBatch.images[viewerIndex])}
              {fileBadge(viewerBatch.images[viewerIndex])}
            </>
          }
          note={viewerBatch.images[viewerIndex].note ? <p className="whitespace-pre-wrap break-words text-sm text-zinc-300">{viewerBatch.images[viewerIndex].note}</p> : null}
          meta={
            <div className="space-y-2">
              <p className="text-xs text-zinc-500">
                {t("imageReviews.size", { width: viewerBatch.images[viewerIndex].width, height: viewerBatch.images[viewerIndex].height, megabytes: formatNumber(viewerBatch.images[viewerIndex].sizeBytes / 1_048_576, { maximumFractionDigits: 1 }) })}
                {" · "}
                {viewerBatch.images[viewerIndex].device
                  ? t("imageReviews.submittedOn", { when: at(viewerBatch.images[viewerIndex].submittedAt), device: viewerBatch.images[viewerIndex].device! })
                  : t("imageReviews.submitted", { when: at(viewerBatch.images[viewerIndex].submittedAt) })}
                {" · "}
                <span className="break-all font-mono" title={t("imageReviews.path")}>
                  {viewerBatch.images[viewerIndex].imagePath}
                </span>
              </p>
            </div>
          }
          actions={
            <div className="space-y-2">
              {renderDecided(viewerBatch.images[viewerIndex])}
              {renderAnswer(viewerBatch.images[viewerIndex], false)}
              {actionError?.imageId === viewerBatch.images[viewerIndex].imageId && <p className="text-sm text-red-400">{actionError.text}</p>}
            </div>
          }
        />
      )}
    </section>
  );
}

/**
 * The full-size layer over the whole window (not a browser dialog): the image fitted or at 100 % (scrolling). Keys
 * (`viewerKeyAction`): ← / → or PageUp / PageDown through the batch; at 100 % the arrows scroll the image and PageUp / PageDown
 * switch; Esc cancels an open confirmation (or the typing in it) first, otherwise closes. The focus stays inside while it is open
 * and goes back where it was.
 * BL-294: three views -- fitted into the window, fitted to the WIDTH (scrolled vertically, ↑ / ↓ too) and 100 %; a tall sheet opens
 * by width, any other still fitted. Each still starts at its top; the previous / next buttons sit in the top bar in every view
 * (never over the page, and the keyboard focus stays on them when the view changes); outside the fitted view the size and path
 * fold under one button, so the note and the answer bar stay in sight on a laptop and on a phone.
 */
function ImageViewer({
  image,
  src,
  tall,
  index,
  total,
  onMove,
  onClose,
  confirming,
  saving,
  onCancelConfirm,
  header,
  note,
  meta,
  actions,
}: {
  image: ImageDto;
  src: string;
  tall: boolean;
  index: number;
  total: number;
  onMove: (step: -1 | 1) => void;
  onClose: () => void;
  confirming: boolean;
  saving: boolean;
  onCancelConfirm: () => void;
  header: ReactNode;
  /** The Producer's note: always shown (it says what to look at). */
  note: ReactNode;
  /** Size, when and where it was sent, the path: folded outside the fitted view. */
  meta: ReactNode;
  actions: ReactNode;
}) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // The owner's choice holds while he walks the batch; until he chooses, each still opens in its own default (a tall sheet by width).
  // Picking the shown still's own default clears the choice (`chooseViewerMode`), so a tall sheet after «100 %» → «Вписать» on a
  // landscape still still opens by width.
  const [chosen, setChosen] = useState<ViewerMode | null>(null);
  const [showDetails, setShowDetails] = useState(false);
  const mode: ViewerMode = chosen ?? defaultViewerMode(image);
  const { actual, fitWidth } = viewerModeKeys(mode);
  const compact = mode !== "fit";
  const defaultMode = defaultViewerMode(image);
  useDialogFocus(ref, { initial: "container" });
  // Each still starts at its top-left (the scroll box stays mounted between stills).
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0, left: 0 });
  }, [src]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const typing = event.target instanceof HTMLElement && (event.target.tagName === "TEXTAREA" || event.target.tagName === "INPUT" || event.target.isContentEditable);
      const action = viewerKeyAction({ key: event.key, typing, confirming, saving, actual, fitWidth });
      if (!action) return;
      event.preventDefault();
      if (action.type === "cancel_confirm") onCancelConfirm();
      else if (action.type === "close") onClose();
      else if (action.type === "move") onMove(action.step);
      else scrollRef.current?.scrollBy({ left: action.dx, top: action.dy });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, onMove, onCancelConfirm, confirming, saving, actual, fitWidth]);
  const stepButton = (step: -1 | 1, className: string) => (
    <button
      type="button"
      disabled={step < 0 ? index === 0 : index >= total - 1}
      onClick={() => onMove(step)}
      aria-label={t(step < 0 ? "imageReviews.viewer.previous" : "imageReviews.viewer.next")}
      className={className}
    >
      {step < 0 ? "‹" : "›"}
    </button>
  );
  const scrollClass = actual ? "overflow-auto" : fitWidth ? "overflow-y-auto overflow-x-hidden overscroll-contain" : "flex items-center justify-center overflow-hidden p-2";
  // By width: up to the window's width, never enlarged past the file's own width.
  const imageClass = actual ? "max-w-none" : fitWidth ? "mx-auto block h-auto w-auto max-w-full" : "max-h-full max-w-full object-contain";
  return (
    <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={t("imageReviews.viewer.label", { scene: image.sceneId })} className="fixed inset-0 z-50 flex flex-col bg-black outline-none">
      <div className="flex min-w-0 flex-wrap items-center gap-2 border-b border-zinc-800 bg-zinc-950 px-4 py-2 pt-[max(0.5rem,env(safe-area-inset-top))]">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          {header}
          {tall && <span className="shrink-0 rounded-full bg-zinc-700/50 px-2 py-0.5 text-[11px] text-zinc-200 ring-1 ring-zinc-600/60">{t("imageReviews.tall.short")}</span>}
        </div>
        {stepButton(-1, "min-h-9 shrink-0 rounded-md border border-zinc-700 px-3 text-lg leading-none text-zinc-100 hover:bg-zinc-800 disabled:opacity-30")}
        <span className="shrink-0 text-xs tabular-nums text-zinc-400">{t("imageReviews.viewer.position", { index: index + 1, total })}</span>
        {stepButton(1, "min-h-9 shrink-0 rounded-md border border-zinc-700 px-3 text-lg leading-none text-zinc-100 hover:bg-zinc-800 disabled:opacity-30")}
        <div role="group" aria-label={t("imageReviews.viewer.zoom")} className="flex shrink-0 overflow-hidden rounded-md border border-zinc-700">
          {(
            [
              ["fit", "imageReviews.viewer.fit"],
              ["width", "imageReviews.viewer.fitWidth"],
              ["actual", "imageReviews.viewer.actual"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              onClick={() => setChosen(chooseViewerMode(value, defaultMode))}
              aria-pressed={mode === value}
              className={`min-h-9 px-2 py-1 text-xs ${mode === value ? "bg-zinc-700 text-zinc-50" : "text-zinc-300 hover:bg-zinc-800"}`}
            >
              {t(label)}
            </button>
          ))}
        </div>
        <button type="button" onClick={onClose} className="min-h-9 shrink-0 rounded-md border border-zinc-700 px-3 py-1 text-sm text-zinc-200 hover:bg-zinc-800">
          {t("imageReviews.viewer.close")}
        </button>
      </div>
      <div className="relative min-h-0 flex-1">
        <div ref={scrollRef} className={`h-full w-full ${scrollClass}`}>
          {image.file === "missing" ? (
            <p className="p-6 text-center text-sm text-zinc-400">{t("imageReviews.file.missingHelp")}</p>
          ) : (
            <StillImage key={src} src={src} alt={image.sceneId} className={imageClass} fallback={<p className="p-6 text-center text-sm text-zinc-400">{t("imageReviews.file.missingHelp")}</p>} />
          )}
        </div>
      </div>
      <div className="max-h-[45vh] overflow-y-auto border-t border-zinc-800 bg-zinc-950 px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        <div className="space-y-2">
          {note}
          {compact ? (
            <>
              <button type="button" onClick={() => setShowDetails((v) => !v)} aria-expanded={showDetails} className="flex items-center gap-1.5 text-xs text-zinc-400 hover:text-zinc-200">
                <span aria-hidden>{showDetails ? "▾" : "▸"}</span>
                {t(showDetails ? "imageReviews.viewer.hideDetails" : "imageReviews.viewer.showDetails")}
              </button>
              {showDetails && meta}
            </>
          ) : (
            meta
          )}
          {actions}
        </div>
        <p className="mt-2 hidden text-[11px] text-zinc-500 sm:block">{t(actual ? "imageReviews.viewer.keysActual" : fitWidth ? "imageReviews.viewer.keysWidth" : "imageReviews.viewer.keys")}</p>
      </div>
    </div>
  );
}

/**
 * A still from this computer's copy; when it cannot be loaded (an answered still is not checked, so its file may be gone here) the
 * fallback shows instead of a broken image.
 */
function StillImage({ src, alt, className, lazy, fallback }: { src: string; alt: string; className: string; lazy?: boolean; fallback: ReactNode }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <>{fallback}</>;
  // eslint-disable-next-line @next/next/no-img-element -- a local file streamed by the route, not an optimisable asset
  return <img src={src} alt={alt} loading={lazy ? "lazy" : undefined} onError={() => setFailed(true)} className={className} />;
}
