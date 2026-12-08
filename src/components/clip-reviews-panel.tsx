"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DraftTimedComment } from "@/lib/timed-comments";
import type { UiTextKey } from "@/lib/ui-text";
import { ActionButton, SkeletonLines } from "./busy-feedback";
import { AttachmentDropZone, DecisionAttachments, useAttachmentComposer } from "./clip-attachments";
import { ClipReviewWorkspace } from "./clip-review-workspace";
import {
  answeredGroupsOf,
  canApprove,
  clipDecisionBody,
  lengthLabelOf,
  openGroupsFrom,
  ownCommentOf,
  rangeOf,
  returnReady,
  scenesOf,
  sentCommentsOf,
  sourceImageStateOf,
  videoSrcOf,
  type ClipDto,
  type ClipReviewDraftDto,
  type ClipScene,
  type ClipStatus,
  type SourceImageStatus,
} from "./clip-reviews-model";
import type { DraftSaveState } from "./timed-comments-model";
import { filterByEpisode, type EpisodeFilter } from "./episodes-model";
import { EpisodeFilterBar } from "./episode-filter-bar";
import { useT, useUiText } from "./ui-text-provider";
import { useUserTimezone } from "./use-user-timezone";

// BL-241 (CLIP_REVIEWS_PLAN.md item 5, ADR 0061; owner msgs 4010/4011): Контент → «Клипы». The questions the owner brings, in order:
// does anything wait for me (the line on top and the waiting rows first), what is this clip about (scene and the Producer's note on
// one compact row), and what does it look like (the row opens an inline player on this computer's copy, at the Producer's range).
// He answers in the row: «Одобрить» (a comment optional) or «Вернуть» (a comment required), each confirmed in the row itself --
// never a browser dialog. Answered clips stay below, folded into the same compact rows.
// BL-247 (CLIP_REVIEWS_PLAN.md items 18-20, owner msgs 4085/4087): one row per scene -- its latest version, `v<n>`; opened, the
// earlier versions below it (each still answerable while it waits). Waiting scenes first, the newest on top.

const STATUS_STYLES: Record<ClipStatus, string> = {
  pending: "bg-amber-500/15 text-amber-300 ring-amber-500/30",
  approved: "bg-emerald-500/15 text-emerald-300 ring-emerald-500/30",
  returned: "bg-red-500/15 text-red-300 ring-red-500/30",
  withdrawn: "bg-zinc-700/40 text-zinc-300 ring-zinc-600/40",
};
const STATUS_KEYS: Record<ClipStatus, UiTextKey> = {
  pending: "clipReviews.status.pending",
  approved: "clipReviews.status.approved",
  returned: "clipReviews.status.returned",
  withdrawn: "clipReviews.status.withdrawn",
};
const DECIDED_KEYS: Record<Exclude<ClipStatus, "pending">, UiTextKey> = {
  approved: "clipReviews.decided.approved",
  returned: "clipReviews.decided.returned",
  withdrawn: "clipReviews.decided.withdrawn",
};
const ERROR_KEYS: Record<string, UiTextKey> = {
  clip_review_not_pending: "clipReviews.error.not_pending",
  clip_review_file_missing: "clipReviews.error.file_missing",
  clip_review_file_changed: "clipReviews.error.file_changed",
  // BL-246: the answer's attachments.
  clip_attachment_upload_unknown: "clipReviews.error.attachment_gone",
  clip_attachment_upload_incomplete: "clipReviews.attach.waitUploads",
  clip_attachment_too_many: "clipReviews.error.attachment_too_many",
  clip_attachment_type_mismatch: "clipReviews.error.attachment_gone",
  clip_attachment_upload_corrupt: "clipReviews.error.attachment_gone",
  // BL-293: the owner's comments at moments changed meanwhile (another tab, the phone).
  clip_review_draft_changed: "clipReviews.error.draft_changed",
};

const GROUP_KEYS: Record<Exclude<ClipStatus, "pending">, UiTextKey> = {
  approved: "clipReviews.group.approved",
  returned: "clipReviews.group.returned",
  withdrawn: "clipReviews.group.withdrawn",
};
// Owner msg 4117: which answered categories this browser keeps open (folded by default).
const OPEN_GROUPS_KEY = "ytm.clipReviews.openGroups";

type Confirm = { clipId: string; action: "approve" | "return" } | null;

export function ClipReviewsPanel({
  channelId,
  visible,
  episodeFilter = null,
  onClearEpisodeFilter,
}: {
  channelId: string | null;
  visible: boolean;
  /** BL-297 (D8): only this episode's clips of this stage (the animatic or the animation tests), under a bar with «Показать все». */
  episodeFilter?: EpisodeFilter | null;
  onClearEpisodeFilter?: () => void;
}) {
  const t = useT();
  const { language, formatNumber } = useUiText();
  const ownerZone = useUserTimezone();
  const [clips, setClips] = useState<ClipDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{ clipId: string; text: string } | null>(null);
  // BL-247: several rows can be open at once. A scene's row is opened by its scene (`scene:<sceneId>`), so a new version arriving
  // keeps it open; an earlier version's row by its clipId.
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [openGroups, setOpenGroups] = useState<ReadonlySet<Exclude<ClipStatus, "pending">>>(() => new Set());
  useEffect(() => {
    try {
      setOpenGroups(openGroupsFrom(window.localStorage.getItem(OPEN_GROUPS_KEY)));
    } catch {
      // storage unavailable: everything stays folded
    }
  }, []);
  const toggleGroup = (status: Exclude<ClipStatus, "pending">) =>
    setOpenGroups((current) => {
      const next = new Set(current);
      if (next.has(status)) next.delete(status);
      else next.add(status);
      try {
        window.localStorage.setItem(OPEN_GROUPS_KEY, JSON.stringify([...next]));
      } catch {
        // not remembered on this browser
      }
      return next;
    });

  const base = channelId ? `/api/channels/${encodeURIComponent(channelId)}/clip-reviews` : null;
  // BL-246: the files on the answer being written (one answer at a time: the row's confirmation).
  const composer = useAttachmentComposer(base, confirm?.clipId ?? null);

  // BL-293 (CLIP_REVIEWS_PLAN.md items 23-24, as the package review's drafts): each waiting clip's draft of comments at moments -- the
  // server's (this computer), loaded when its row opens and saved whole on every change, one save at a time per clip (the last one
  // wins). Nothing is written before it has loaded; every save names the stored draft it replaces and the answer names the draft it
  // was made from, so a draft saved meanwhile elsewhere is never overwritten or lost -- the server refuses and the screen reloads it.
  type DraftEntry = { comments: DraftTimedComment[]; state: DraftSaveState; loaded: boolean; changed: boolean };
  const [drafts, setDrafts] = useState<Record<string, DraftEntry>>({});
  const requested = useRef<Set<string>>(new Set());
  const stamps = useRef<Map<string, string | null>>(new Map());
  const saveChains = useRef<Map<string, Promise<unknown>>>(new Map());
  const saveSeq = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    requested.current = new Set();
    stamps.current = new Map();
    setDrafts({});
  }, [base]);
  const loadDraft = useCallback(
    async (clipId: string, force = false) => {
      if (!base || (requested.current.has(clipId) && !force)) return;
      requested.current.add(clipId);
      saveSeq.current.set(clipId, (saveSeq.current.get(clipId) ?? 0) + 1);
      setDrafts((d) => ({ ...d, [clipId]: { comments: d[clipId]?.comments ?? [], state: "loading", loaded: false, changed: force } }));
      try {
        const res = await fetch(`${base}/${encodeURIComponent(clipId)}/draft`);
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as ClipReviewDraftDto;
        stamps.current.set(clipId, body.updatedAt);
        setDrafts((d) => ({ ...d, [clipId]: { comments: body.comments, state: "saved", loaded: true, changed: d[clipId]?.changed ?? false } }));
      } catch {
        requested.current.delete(clipId);
        setDrafts((d) => ({ ...d, [clipId]: { comments: d[clipId]?.comments ?? [], state: "error", loaded: false, changed: false } }));
      }
    },
    [base]
  );
  const saveDraft = useCallback(
    (clipId: string, comments: DraftTimedComment[]) => {
      if (!base) return;
      const seq = (saveSeq.current.get(clipId) ?? 0) + 1;
      saveSeq.current.set(clipId, seq);
      setDrafts((d) => ({ ...d, [clipId]: { comments, state: "saving", loaded: true, changed: false } }));
      const run = async () => {
        // The base is read when the save runs: the answer of the save before it in the chain.
        const res = await fetch(`${base}/${encodeURIComponent(clipId)}/draft`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ baseUpdatedAt: stamps.current.get(clipId) ?? null, comments }),
        });
        const body = (await res.json().catch(() => ({}))) as Partial<ClipReviewDraftDto> & { error?: string };
        if (!res.ok) throw new Error(body.error ?? String(res.status));
        stamps.current.set(clipId, body.updatedAt ?? null);
      };
      const chain = (saveChains.current.get(clipId) ?? Promise.resolve()).then(run, run);
      saveChains.current.set(clipId, chain.catch(() => undefined));
      chain.then(
        () => {
          if (saveSeq.current.get(clipId) === seq) setDrafts((d) => ({ ...d, [clipId]: { ...d[clipId], comments: d[clipId]?.comments ?? comments, state: "saved", loaded: true, changed: false } }));
        },
        (error: unknown) => {
          if (error instanceof Error && error.message === "clip_review_draft_changed") void loadDraft(clipId, true);
          else if (saveSeq.current.get(clipId) === seq) setDrafts((d) => ({ ...d, [clipId]: { ...d[clipId], comments: d[clipId]?.comments ?? comments, state: "error", loaded: true, changed: false } }));
        }
      );
    },
    [base, loadDraft]
  );
  const draftOf = (clipId: string) => drafts[clipId]?.comments ?? [];
  /** The answer buttons wait for the draft: loaded, and not failing or being saved. */
  const draftReady = (clipId: string) => drafts[clipId]?.loaded === true && drafts[clipId]?.state === "saved";

  const load = useCallback(async () => {
    if (!base) return;
    try {
      const res = await fetch(base);
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as { clips: ClipDto[] };
      setClips(body.clips);
      setError(null);
    } catch {
      setError(t("clipReviews.loadFailed"));
    }
  }, [base, t]);

  // While visible: now, then every minute (the Producer's clips and the other computer's answers arrive by sync).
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

  function ask(clipId: string, action: "approve" | "return") {
    composer.clear(true);
    setConfirm({ clipId, action });
    setComment("");
    setActionError(null);
  }

  async function decide(clip: ClipDto, action: "approve" | "return") {
    if (!base) return;
    setBusy(clip.clipId);
    setActionError(null);
    try {
      // A draft save still on its way would otherwise land after the answer and bring the draft back.
      await saveChains.current.get(clip.clipId);
      const res = await fetch(`${base}/${encodeURIComponent(clip.clipId)}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        // BL-293 (item 24): the draft's comments at moments go with the answer as one batch, naming the draft they come from.
        body: JSON.stringify(clipDecisionBody(action, comment, composer.uploadIds, draftOf(clip.clipId), stamps.current.get(clip.clipId) ?? null)),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
      if (!res.ok) {
        const key = body.error ? ERROR_KEYS[body.error] : undefined;
        // The clip was answered meanwhile: the server dropped the staged files, so the chips go too.
        if (body.error === "clip_review_not_pending") composer.clear(false);
        // BL-293: the draft changed elsewhere -- reload it; nothing was decided.
        if (body.error === "clip_review_draft_changed") void loadDraft(clip.clipId, true);
        setActionError({ clipId: clip.clipId, text: key ? t(key) : t("clipReviews.error.generic", { message: body.message ?? body.error ?? String(res.status) }) });
        await load();
        return;
      }
      // The server moved the staged files into the channel folder: nothing to drop.
      composer.clear(false);
      // The server removed the draft with the answer; the sent comments come back with the clip.
      saveSeq.current.set(clip.clipId, (saveSeq.current.get(clip.clipId) ?? 0) + 1);
      stamps.current.set(clip.clipId, null);
      setDrafts((d) => ({ ...d, [clip.clipId]: { comments: [], state: "saved", loaded: true, changed: false } }));
      setConfirm(null);
      setComment("");
      await load();
    } catch {
      setActionError({ clipId: clip.clipId, text: t("clipReviews.error.generic", { message: "network" }) });
    } finally {
      setBusy(null);
    }
  }

  const scenes = useMemo(() => scenesOf(filterByEpisode(clips ?? [], episodeFilter)), [clips, episodeFilter]);

  // BL-293: an open row of a waiting clip loads its draft once (a reload brings it back from the server). A scene's row shows its
  // latest version; an earlier version's row (open by its clipId) only inside its open scene.
  useEffect(() => {
    for (const scene of scenes) {
      if (!open.has(`scene:${scene.sceneId}`) && confirm?.clipId !== scene.latest.clip.clipId) continue;
      for (const { clip } of [scene.latest, ...scene.earlier]) {
        const shown = clip.clipId === scene.latest.clip.clipId || open.has(clip.clipId) || confirm?.clipId === clip.clipId;
        if (shown && clip.status === "pending") void loadDraft(clip.clipId);
      }
    }
  }, [scenes, open, confirm, loadDraft]);

  if (!channelId) return null;

  const waitingScenes = scenes.filter((scene) => scene.waiting);
  const answeredGroups = answeredGroupsOf(scenes);
  const toggle = (key: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  /** A clip's row: a scene's latest version (with its earlier ones inside) or, nested, one earlier version. */
  const renderRow = (clip: ClipDto, version: number, scene: ClipScene | null) => {
    const nested = scene === null;
    const openKey = scene ? `scene:${scene.sceneId}` : clip.clipId;
    // An answer being written stays on screen even when a newer version moved its clip into «Earlier versions».
    const expanded = open.has(openKey) || confirm?.clipId === clip.clipId;
    const earlierWaiting = scene?.earlierWaiting ?? 0;
    const range = rangeOf(clip);
    const confirming = confirm?.clipId === clip.clipId ? confirm.action : null;
    const rowBusy = busy === clip.clipId;
    return (
      <li key={openKey} className={`rounded-lg border ${clip.status === "pending" ? "border-zinc-700 bg-zinc-900" : "border-zinc-800 bg-zinc-950/60"}`}>
        <button
          type="button"
          onClick={() => {
            // Closing the row being answered cancels that answer (its staged files go too).
            if (expanded && confirm?.clipId === clip.clipId) {
              composer.clear(true);
              setConfirm(null);
            }
            if (open.has(openKey) || !expanded) toggle(openKey);
          }}
          aria-expanded={expanded}
          title={t(expanded ? "clipReviews.collapse" : "clipReviews.expand")}
          className="flex w-full items-center gap-3 px-3 py-2 text-left hover:bg-zinc-800/40"
        >
          <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ${STATUS_STYLES[clip.status]}`}>{t(STATUS_KEYS[clip.status])}</span>
          {nested ? (
            <span className="shrink-0 text-sm font-medium tabular-nums text-zinc-300">{t("clipReviews.version", { version })}</span>
          ) : (
            <>
              <span className="shrink-0 font-medium text-zinc-100">{clip.sceneId}</span>
              {version > 1 && (
                <span className="shrink-0 rounded-full bg-sky-500/15 px-2 py-0.5 text-[11px] font-medium tabular-nums text-sky-300 ring-1 ring-sky-500/30">
                  {t("clipReviews.version", { version })}
                </span>
              )}
            </>
          )}
          <span className="min-w-0 flex-1 truncate text-sm text-zinc-400">{clip.note}</span>
          {earlierWaiting > 0 && (
            <span className="shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-300 ring-1 ring-amber-500/30">{t("clipReviews.versions.olderWaiting", { count: earlierWaiting })}</span>
          )}
          {clip.file !== "ok" && (
            <span className="shrink-0 rounded-full bg-orange-500/15 px-2 py-0.5 text-[11px] text-orange-300 ring-1 ring-orange-500/30">
              {t(clip.file === "missing" ? "clipReviews.file.missing" : "clipReviews.file.changed")}
            </span>
          )}
          <span className="shrink-0 text-xs tabular-nums text-zinc-500">
            {(() => {
              // BL-293: a long clip's length reads as a clock (21:34), a short one in seconds.
              const length = lengthLabelOf(clip.durationSeconds);
              return length.kind === "clock" ? length.value : t("clipReviews.duration", { seconds: formatNumber(length.value) });
            })()}
          </span>
          <span className="hidden shrink-0 text-xs text-zinc-500 sm:inline">{at(clip.submittedAt)}</span>
          <span aria-hidden className="shrink-0 text-zinc-500">
            {expanded ? "▾" : "▸"}
          </span>
        </button>
        {expanded && (
          <div className="@container space-y-3 border-t border-zinc-800 px-3 py-3">
            {/* Owner TG 4887: on a card from 56rem (a laptop) the player takes the width and the description, the source still and the
                answer sit beside it, so Approve / Return stay next to the video; narrower, the answer comes right under the player and
                the description, the still and the details follow it (review of f05c349d). */}
            <div className="grid grid-cols-[minmax(0,1fr)] gap-3 @4xl:grid-cols-[minmax(0,1fr)_20rem]">
              <div className="min-w-0 space-y-3">
                {clip.file === "missing" ? (
                  <p className="rounded-md border border-orange-900 bg-orange-950/40 px-3 py-2 text-sm text-orange-200">{t("clipReviews.file.missingHelp")}</p>
                ) : (
                  <ClipReviewWorkspace
                    src={videoSrcOf(base!, clip)}
                    startSec={clip.startSec}
                    endSec={clip.endSec}
                    replayLabel={range ? t("clipReviews.replayRange") : null}
                    editable={clip.status === "pending"}
                    comments={clip.status === "pending" ? draftOf(clip.clipId) : sentCommentsOf(clip)}
                    saveState={drafts[clip.clipId]?.state ?? "loading"}
                    ready={drafts[clip.clipId]?.loaded === true}
                    changed={drafts[clip.clipId]?.changed === true}
                    onDraft={(next) => saveDraft(clip.clipId, next)}
                    onRetry={() => {
                      if (drafts[clip.clipId]?.loaded) saveDraft(clip.clipId, draftOf(clip.clipId));
                      else void loadDraft(clip.clipId, true);
                    }}
                  />
                )}
                {clip.file === "changed" && <p className="rounded-md border border-orange-900 bg-orange-950/40 px-3 py-2 text-sm text-orange-200">{t("clipReviews.file.changedHelp")}</p>}
              </div>
              <div className="flex min-w-0 flex-col gap-3">
                <p className="max-w-[90ch] whitespace-pre-wrap text-sm text-zinc-200">{clip.note}</p>
                {clip.approvedImage !== undefined && <ClipSourceImage channelId={channelId} clip={clip} />}
                <dl className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-zinc-500">
                  {range && <dd>{t("clipReviews.range", range)}</dd>}
                  <dd>{clip.device ? t("clipReviews.submittedOn", { when: at(clip.submittedAt), device: clip.device }) : t("clipReviews.submitted", { when: at(clip.submittedAt) })}</dd>
                  <dd>{t("clipReviews.size", { megabytes: formatNumber(clip.sizeBytes / 1_048_576, { maximumFractionDigits: 1 }) })}</dd>
                  <dd className="break-all font-mono" title={t("clipReviews.path")}>
                    {clip.clipPath}
                  </dd>
                </dl>
                {clip.status !== "pending" && clip.decidedAt && (
                  <div className="rounded-md bg-zinc-900 px-3 py-2 text-sm">
                    <p className="text-zinc-300">
                      {t(DECIDED_KEYS[clip.status], { when: at(clip.decidedAt) })}
                      {clip.decidedOn ? ` ${t("clipReviews.decidedOn", { device: clip.decidedOn })}` : ""}
                    </p>
                    {/* BL-293 review fix 2: a comment that is only the timed comments written out is not shown twice. */}
                    {ownCommentOf(clip) && (
                      <p className="mt-1 whitespace-pre-wrap text-zinc-400">
                        <span className="text-zinc-500">{t("clipReviews.yourComment")}: </span>
                        {ownCommentOf(clip)}
                      </p>
                    )}
                    {clip.decisionId && clip.attachments.length > 0 && <DecisionAttachments base={base!} clipId={clip.clipId} decisionId={clip.decisionId} attachments={clip.attachments} />}
                  </div>
                )}
                {clip.status === "pending" && !confirming && (
                  <div className="flex flex-wrap items-center gap-2 @max-4xl:order-first">
                    <button
                      type="button"
                      disabled={!canApprove(clip) || busy !== null}
                      onClick={() => ask(clip.clipId, "approve")}
                      className="rounded-md bg-violet-600 px-3 py-1 text-sm font-semibold text-white hover:bg-violet-500 disabled:opacity-40"
                      title={canApprove(clip) ? undefined : t("clipReviews.approveBlocked")}
                    >
                      {t("clipReviews.action.approve")}
                    </button>
                    <button type="button" disabled={busy !== null} onClick={() => ask(clip.clipId, "return")} className="rounded-md border border-zinc-600 px-3 py-1 text-sm text-zinc-200 hover:bg-zinc-800 disabled:opacity-40">
                      {t("clipReviews.action.return")}
                    </button>
                    {!canApprove(clip) && <span className="text-xs text-zinc-500">{t("clipReviews.approveBlocked")}</span>}
                  </div>
                )}
                {clip.status === "pending" && confirming && (
                  <div className={`space-y-2 rounded-md border px-3 py-2 @max-4xl:order-first ${confirming === "approve" ? "border-violet-800 bg-violet-950/30" : "border-red-900 bg-red-950/30"}`}>
                    <p className="text-sm font-medium text-zinc-100">{t(confirming === "approve" ? "clipReviews.confirm.approveTitle" : "clipReviews.confirm.returnTitle")}</p>
                    <AttachmentDropZone composer={composer} disabled={rowBusy}>
                      {(onPaste) => (
                        <textarea
                          value={comment}
                          onChange={(event) => setComment(event.target.value)}
                          onPaste={onPaste}
                          maxLength={2000}
                          rows={confirming === "return" ? 3 : 2}
                          aria-label={t(confirming === "approve" ? "clipReviews.confirm.approveComment" : "clipReviews.confirm.returnTitle")}
                          placeholder={t(confirming === "approve" ? "clipReviews.confirm.approveComment" : "clipReviews.confirm.returnPlaceholder")}
                          className="w-full rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 text-sm text-zinc-100 placeholder:text-zinc-600"
                        />
                      )}
                    </AttachmentDropZone>
                    {/* BL-293: what goes with the answer besides the comment -- the draft's comments at moments, in one batch. */}
                    {draftOf(clip.clipId).length > 0 && (
                      <p className="text-xs text-zinc-300">
                        {t("clipReviews.timed.willSend", { count: draftOf(clip.clipId).length })}
                        {confirming === "return" ? ` ${t("clipReviews.timed.returnOptional")}` : ""}
                      </p>
                    )}
                    <div className="flex items-center gap-2">
                      <ActionButton
                        busy={rowBusy}
                        busyLabel={t("clipReviews.action.saving")}
                        disabled={busy !== null || !composer.ready || (clip.file !== "missing" && !draftReady(clip.clipId)) || (confirming === "return" && !returnReady(comment, draftOf(clip.clipId).length))}
                        onClick={() => void decide(clip, confirming)}
                        className={`rounded-md px-3 py-1 text-sm font-semibold text-white disabled:opacity-40 ${confirming === "approve" ? "bg-violet-600 hover:bg-violet-500" : "bg-red-700 hover:bg-red-600"}`}
                      >
                        {t(confirming === "approve" ? "clipReviews.confirm.approveYes" : "clipReviews.confirm.returnYes")}
                      </ActionButton>
                      <button
                        type="button"
                        disabled={rowBusy}
                        onClick={() => {
                          composer.clear(true);
                          setConfirm(null);
                        }}
                        className="rounded-md px-3 py-1 text-sm text-zinc-400 hover:text-zinc-200 disabled:opacity-40"
                      >
                        {t("clipReviews.action.cancel")}
                      </button>
                      {!composer.ready && <span className="text-xs text-zinc-500">{t(composer.hasFailed ? "clipReviews.attach.removeFailed" : "clipReviews.attach.waitUploads")}</span>}
                    </div>
                  </div>
                )}
                {actionError?.clipId === clip.clipId && <p className="text-sm text-red-400 @max-4xl:order-first">{actionError.text}</p>}
              </div>
            </div>
            {scene && scene.earlier.length > 0 && (
              <div className="space-y-1.5 border-t border-zinc-800 pt-3">
                <h4 className="text-xs font-semibold uppercase tracking-wide text-zinc-500">{t("clipReviews.versions.earlier")}</h4>
                <ul className="space-y-1.5">{scene.earlier.map((earlier) => renderRow(earlier.clip, earlier.version, null))}</ul>
              </div>
            )}
          </div>
        )}
      </li>
    );
  };

  return (
    <section className="space-y-4 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="text-base font-semibold text-zinc-100">{t("clipReviews.title")}</h2>
          <p className="max-w-3xl text-sm text-zinc-400">{t("clipReviews.help")}</p>
        </div>
        <button type="button" onClick={() => void load()} className="rounded-md border border-zinc-700 px-3 py-1 text-sm text-zinc-300 hover:bg-zinc-800">
          {t("clipReviews.refresh")}
        </button>
      </header>
      <EpisodeFilterBar filter={episodeFilter} onClear={onClearEpisodeFilter} empty={clips !== null && scenes.length === 0} />
      {error && <p className="text-sm text-red-400">{error}</p>}
      {!clips && !error && <SkeletonLines lines={3} />}
      {clips && clips.length === 0 && <p className="text-sm text-zinc-500">{t("clipReviews.empty")}</p>}
      {clips && clips.length > 0 && (
        <>
          <p className={`text-sm font-medium ${waitingScenes.length > 0 ? "text-amber-300" : "text-zinc-400"}`}>{waitingScenes.length > 0 ? t("clipReviews.waiting", { count: waitingScenes.length }) : t("clipReviews.noneWaiting")}</p>
          {waitingScenes.length > 0 && <ul className="space-y-2">{waitingScenes.map((scene) => renderRow(scene.latest.clip, scene.latest.version, scene))}</ul>}
          {answeredGroups.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-zinc-500">{t("clipReviews.decidedHeading")}</h3>
              {answeredGroups.map((group) => {
                // BL-297: filtered to one episode, its answered groups are open (the owner came from the episode row).
                const groupOpen = openGroups.has(group.status) || episodeFilter !== null;
                return (
                  <div key={group.status} className="space-y-1.5">
                    <button
                      type="button"
                      onClick={() => toggleGroup(group.status)}
                      aria-expanded={groupOpen}
                      title={t(groupOpen ? "clipReviews.group.hide" : "clipReviews.group.show")}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm text-zinc-300 hover:bg-zinc-800/40"
                    >
                      <span aria-hidden className="text-zinc-500">
                        {groupOpen ? "▾" : "▸"}
                      </span>
                      <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ${STATUS_STYLES[group.status]}`}>{t(GROUP_KEYS[group.status], { count: formatNumber(group.scenes.length) })}</span>
                    </button>
                    {groupOpen && <ul className="space-y-1.5">{group.scenes.map((scene) => renderRow(scene.latest.clip, scene.latest.version, scene))}</ul>}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </section>
  );
}

const SOURCE_IMAGE_STATUS_KEYS = {
  approved: "clipReviews.sourceImage.status.approved",
  approved_with_note: "clipReviews.sourceImage.status.approved_with_note",
  pending: "clipReviews.sourceImage.status.pending",
  returned: "clipReviews.sourceImage.status.returned",
  withdrawn: "clipReviews.sourceImage.status.withdrawn",
  unknown: "clipReviews.sourceImage.status.unknown",
} as const satisfies Record<SourceImageStatus, string>;

/**
 * BL-272 (ADR 0076): the master still a clip was made from -- its large thumbnail (the image-reviews route) next to the clip, opening
 * the full-size file in a new tab, with the still's status NOW; anything but approved / approved with a note is highlighted (review:
 * an earlier answer synced from the other computer may have returned it). A still this computer's stills do not have yet is named.
 */
function ClipSourceImage({ channelId, clip }: { channelId: string; clip: ClipDto }) {
  const t = useT();
  const image = clip.approvedImage;
  if (!image) return <p className="text-xs text-zinc-500">{t("clipReviews.sourceImageGone", { imageId: clip.approvedImageId ?? "" })}</p>;
  const base = `/api/channels/${encodeURIComponent(channelId)}/image-reviews/${encodeURIComponent(image.imageId)}`;
  const state = sourceImageStateOf(image.status);
  return (
    <div className={`flex min-w-0 flex-wrap items-center gap-3 rounded-md border p-2 ${state.highlight ? "border-amber-500/50 bg-amber-500/10" : "border-zinc-800 bg-zinc-950/60"}`}>
      <a href={`${base}/image`} target="_blank" rel="noreferrer" title={t("clipReviews.sourceImageOpen")} className="block w-40 shrink-0 overflow-hidden rounded bg-black sm:w-48">
        {/* eslint-disable-next-line @next/next/no-img-element -- a local file streamed by the route, not an optimisable asset */}
        <img src={`${base}/preview`} alt="" loading="lazy" className="aspect-video w-full object-cover" />
      </a>
      <div className="min-w-0 space-y-1 text-xs">
        <p className="flex flex-wrap items-center gap-1.5 text-sm text-zinc-200">
          <span>{t("clipReviews.sourceImage", { scene: image.sceneId })}</span>
          <span className={`rounded-full px-2 py-0.5 text-[11px] ring-1 ${state.highlight ? "bg-amber-500/15 text-amber-200 ring-amber-500/40" : "bg-emerald-500/15 text-emerald-300 ring-emerald-500/30"}`}>
            {t(SOURCE_IMAGE_STATUS_KEYS[state.status])}
          </span>
        </p>
        {state.highlight && <p className="text-amber-200">{t("clipReviews.sourceImage.notApproved")}</p>}
        <p className="break-all font-mono text-zinc-500">{image.imagePath}</p>
      </div>
    </div>
  );
}
