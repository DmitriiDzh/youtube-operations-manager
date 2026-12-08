"use client";

import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from "react";
import type { UiTextKey } from "@/lib/ui-text";
import { ActionButton, SkeletonLines } from "./busy-feedback";
import { audioSrcOf, decisionBody, durationLabel, errorTextKeyOf, pauseOthers, pickedVariantOf, pickReady, returnReady, type CastingDto, type CastingStatus, type VariantDto } from "./voice-castings-model";
import { useT, useUiText } from "./ui-text-provider";
import { filterByEpisode, type EpisodeFilter } from "./episodes-model";
import { EpisodeFilterBar } from "./episode-filter-bar";
import { useUserTimezone } from "./use-user-timezone";

// BL-296 (ADR 0081, VOICE_CASTING_REVIEW_PLAN.md §3; owner TG 5443/5444): Медиа → «Кастинг». The questions the owner brings, in order:
// does anything wait for me (the line on top, waiting castings first), what does each candidate sound like (one large card per variant
// with its own player -- play / pause, seek, time -- and the text it reads; starting one player pauses the others), and his answer:
// choose exactly one card (it turns green, «Выбран») and «Отправить выбор» (a comment optional), or «Вернуть — ни один не подходит»
// with a comment. No browser dialog: choosing is the first step, sending the second. Answered castings fold below with the pick shown.

const STATUS_STYLES: Record<CastingStatus, string> = {
  pending: "bg-amber-500/15 text-amber-300 ring-amber-500/30",
  picked: "bg-emerald-500/15 text-emerald-300 ring-emerald-500/30",
  returned: "bg-red-500/15 text-red-300 ring-red-500/30",
  withdrawn: "bg-zinc-700/40 text-zinc-300 ring-zinc-600/40",
};
const STATUS_KEYS: Record<CastingStatus, UiTextKey> = {
  pending: "voiceCastings.status.pending",
  picked: "voiceCastings.status.picked",
  returned: "voiceCastings.status.returned",
  withdrawn: "voiceCastings.status.withdrawn",
};
const DECIDED_KEYS: Record<Exclude<CastingStatus, "pending">, UiTextKey> = {
  picked: "voiceCastings.decided.picked",
  returned: "voiceCastings.decided.returned",
  withdrawn: "voiceCastings.decided.withdrawn",
};

export type CastingCardProps = {
  casting: CastingDto;
  /** The owner's route base, `/api/channels/<id>/voice-castings`. */
  base: string;
  selectedVariantId: string | null;
  onSelect: (variantId: string) => void;
  comment: string;
  onComment: (value: string) => void;
  onAnswer: (action: "pick" | "return") => void;
  /** Which answer is being sent for this casting, or null. */
  busy: "pick" | "return" | null;
  /** Another casting's answer is being sent (every answer button waits). */
  locked: boolean;
  error: string | null;
  /** A time as the owner reads it. */
  at: (iso: string) => string;
  /** Starting one player pauses every other one (the panel's rule). */
  onPlay?: (event: SyntheticEvent<HTMLAudioElement>) => void;
  /** «Вернуть» asks once in the card before it is sent (a return cannot be undone). */
  confirmingReturn?: boolean;
  onConfirmReturn?: (value: boolean) => void;
};

/** One casting: header, the test lines, a large card per variant, and the answer bar (pending) or what was decided. */
export function CastingCard({ casting, base, selectedVariantId, onSelect, comment, onComment, onAnswer, busy, locked, error, at, onPlay, confirmingReturn = false, onConfirmReturn }: CastingCardProps) {
  const t = useT();
  const pending = casting.status === "pending";
  const picked = pickedVariantOf(casting);
  const selected = pending ? casting.variants.find((v) => v.variantId === selectedVariantId) ?? null : null;
  const canPick = pickReady(casting, selectedVariantId);
  const canReturn = returnReady(casting, comment);
  const sharedText = casting.testText;
  const commentId = `vc-comment-${casting.castingId}`;

  const variantCard = (variant: VariantDto) => {
    const isChosen = pending ? variant.variantId === selectedVariantId : variant.variantId === casting.pickedVariantId;
    const fileProblem = variant.file === "missing" || variant.file === "changed" ? variant.file : null;
    const dimmed = !pending && casting.status === "picked" && !isChosen;
    return (
      <li
        key={variant.variantId}
        data-testid={`variant-${variant.variantId}`}
        data-chosen={isChosen ? "true" : "false"}
        className={`flex min-w-0 flex-col gap-3 rounded-xl border-2 p-4 transition-colors ${
          isChosen ? "border-emerald-500 bg-emerald-950/30 shadow-[0_0_0_3px_rgba(16,185,129,0.25)]" : "border-zinc-700 bg-zinc-900"
        } ${dimmed ? "opacity-60" : ""}`}
      >
        <div className="flex min-w-0 items-center gap-3">
          <span
            aria-hidden="true"
            className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-xl font-bold ${isChosen ? "bg-emerald-500 text-zinc-950" : "bg-zinc-800 text-zinc-100"}`}
          >
            {variant.letter}
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-base font-semibold text-zinc-100">{t("voiceCastings.variant", { letter: variant.letter })}</p>
            <p className="truncate text-xs text-zinc-400">
              {variant.label ? `${variant.label} · ` : ""}
              <span className="tabular-nums">{t("voiceCastings.duration", { duration: durationLabel(variant.durationSeconds) })}</span>
            </p>
          </div>
          {isChosen && (
            <span className="shrink-0 rounded-full bg-emerald-500/20 px-2.5 py-1 text-xs font-semibold text-emerald-300 ring-1 ring-emerald-500/40">
              ✓ {t(pending ? "voiceCastings.chosenBadge" : "voiceCastings.pickedBadge")}
            </span>
          )}
        </div>
        <audio
          controls
          preload="metadata"
          src={audioSrcOf(base, casting.castingId, variant.variantId)}
          aria-label={t("voiceCastings.player", { letter: variant.letter })}
          onPlay={onPlay}
          className="w-full"
        >
          {t("voiceCastings.noAudio")}
        </audio>
        {variant.text && (
          <div className="space-y-1">
            <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">{t("voiceCastings.variantText")}</p>
            <p className="whitespace-pre-wrap break-words text-sm text-zinc-200">{variant.text}</p>
          </div>
        )}
        {variant.note && <p className="whitespace-pre-wrap break-words text-sm text-zinc-400">{variant.note}</p>}
        {fileProblem && (
          <p className="rounded-md bg-orange-500/10 px-2 py-1.5 text-xs text-orange-200 ring-1 ring-orange-500/30">
            <span className="font-semibold">{t(fileProblem === "missing" ? "voiceCastings.file.missing" : "voiceCastings.file.changed")}. </span>
            {t(fileProblem === "missing" ? "voiceCastings.file.missingHelp" : "voiceCastings.file.changedHelp")}
          </p>
        )}
        {pending && (
          <button
            type="button"
            aria-pressed={isChosen}
            disabled={busy !== null || locked}
            onClick={() => onSelect(variant.variantId)}
            className={`mt-auto min-h-11 w-full rounded-lg px-3 py-2 text-base font-semibold disabled:opacity-40 ${
              isChosen ? "bg-emerald-600 text-white hover:bg-emerald-500" : "border border-zinc-600 text-zinc-100 hover:border-emerald-600 hover:bg-emerald-950/40"
            }`}
          >
            {isChosen ? `✓ ${t("voiceCastings.chosen", { letter: variant.letter })}` : t("voiceCastings.choose", { letter: variant.letter })}
          </button>
        )}
      </li>
    );
  };

  return (
    <article data-testid={`casting-${casting.castingId}`} className={`min-w-0 space-y-4 rounded-xl border p-4 ${pending ? "border-zinc-700 bg-zinc-900/60" : "border-zinc-800 bg-zinc-950/60"}`}>
      <header className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <h3 className="flex min-w-0 flex-wrap items-center gap-2 text-lg font-semibold text-zinc-100">
            <span className="break-words">{casting.character}</span>
            {casting.round > 1 && <span className="rounded-full bg-sky-500/15 px-2 py-0.5 text-xs font-medium tabular-nums text-sky-300 ring-1 ring-sky-500/30">{t("voiceCastings.round", { round: casting.round })}</span>}
            <span className={`rounded-full px-2 py-0.5 text-xs font-medium ring-1 ${STATUS_STYLES[casting.status]}`}>{t(STATUS_KEYS[casting.status])}</span>
          </h3>
          <p className="text-xs text-zinc-500">{casting.device ? t("voiceCastings.submittedOn", { when: at(casting.submittedAt), device: casting.device }) : t("voiceCastings.submitted", { when: at(casting.submittedAt) })}</p>
        </div>
      </header>
      {casting.note && (
        <p className="max-w-3xl whitespace-pre-wrap break-words text-sm text-zinc-300">
          <span className="text-zinc-500">{t("voiceCastings.producerNote")}: </span>
          {casting.note}
        </p>
      )}
      {sharedText && (
        <div className="max-w-3xl space-y-1 rounded-lg border border-zinc-800 bg-zinc-950/70 px-3 py-2">
          <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">{t("voiceCastings.testText")}</p>
          <p className="whitespace-pre-wrap break-words text-base leading-relaxed text-zinc-100">{sharedText}</p>
        </div>
      )}
      <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">{casting.variants.map(variantCard)}</ul>
      {pending ? (
        <div className="max-w-3xl space-y-2 rounded-lg border border-zinc-700 bg-zinc-950/60 p-3">
          <label htmlFor={commentId} className="text-sm font-medium text-zinc-200">
            {t("voiceCastings.comment.label")}
          </label>
          <textarea
            id={commentId}
            value={comment}
            onChange={(event) => onComment(event.target.value)}
            maxLength={2000}
            rows={3}
            placeholder={t("voiceCastings.comment.placeholder")}
            className="w-full rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-base text-zinc-100 placeholder:text-zinc-600 sm:text-sm"
          />
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            <ActionButton
              busy={busy === "pick"}
              busyLabel={t("voiceCastings.action.saving")}
              disabled={!canPick || busy !== null || locked}
              onClick={() => onAnswer("pick")}
              data-testid="send-pick"
              className="min-h-11 rounded-lg bg-emerald-600 px-4 py-2 text-base font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
            >
              {selected ? t("voiceCastings.action.send", { letter: selected.letter }) : t("voiceCastings.action.chooseFirst")}
            </ActionButton>
            <button
              type="button"
              disabled={!canReturn || busy !== null || locked || confirmingReturn}
              onClick={() => onConfirmReturn?.(true)}
              data-testid="send-return"
              className="min-h-11 rounded-lg border border-red-800 px-4 py-2 text-base text-red-200 hover:bg-red-950/50 disabled:opacity-40"
            >
              {t("voiceCastings.action.return")}
            </button>
          </div>
          {confirmingReturn && canReturn && (
            <div data-testid="confirm-return" className="space-y-2 rounded-md border border-red-900 bg-red-950/40 px-3 py-2">
              <p className="text-sm font-medium text-zinc-100">{t("voiceCastings.confirm.returnTitle")}</p>
              <div className="flex flex-col gap-2 sm:flex-row">
                <ActionButton
                  busy={busy === "return"}
                  busyLabel={t("voiceCastings.action.saving")}
                  disabled={busy !== null || locked}
                  onClick={() => onAnswer("return")}
                  data-testid="confirm-return-yes"
                  className="min-h-11 rounded-lg bg-red-700 px-4 py-2 text-base font-semibold text-white hover:bg-red-600 disabled:opacity-40"
                >
                  {t("voiceCastings.confirm.returnYes")}
                </ActionButton>
                <button type="button" disabled={busy !== null} onClick={() => onConfirmReturn?.(false)} className="min-h-11 rounded-lg px-4 py-2 text-base text-zinc-400 hover:text-zinc-200 disabled:opacity-40">
                  {t("voiceCastings.confirm.cancel")}
                </button>
              </div>
            </div>
          )}
          <p className="text-xs text-zinc-500">
            {selected && !canPick
              ? t(selected.file === "missing" ? "voiceCastings.hint.pickBlockedMissing" : "voiceCastings.hint.pickBlockedChanged")
              : !selected && !canReturn
                ? t("voiceCastings.hint.choose")
                : !canReturn
                  ? t("voiceCastings.hint.returnNeedsComment")
                  : ""}
          </p>
        </div>
      ) : (
        casting.decidedAt && (
          <div className="max-w-3xl rounded-md bg-zinc-900 px-3 py-2 text-sm">
            <p className="text-zinc-300">
              {t(DECIDED_KEYS[casting.status as Exclude<CastingStatus, "pending">], { letter: picked?.letter ?? "?", when: at(casting.decidedAt) })}
              {casting.decidedOn ? ` ${t("voiceCastings.decidedOn", { device: casting.decidedOn })}` : ""}
            </p>
            {casting.comment && (
              <p className="mt-1 whitespace-pre-wrap break-words text-zinc-400">
                <span className="text-zinc-500">{t("voiceCastings.yourComment")}: </span>
                {casting.comment}
              </p>
            )}
          </div>
        )
      )}
      {/* Review fix 1: a refused answer stays visible whatever the casting's state now (e.g. answered on the other computer). */}
      {error && (
        <p role="alert" data-testid="casting-error" className="max-w-3xl rounded-md bg-red-950/40 px-3 py-2 text-sm text-red-300 ring-1 ring-red-900">
          {error}
        </p>
      )}
    </article>
  );
}

export function VoiceCastingsPanel({
  channelId,
  visible,
  episodeFilter = null,
  onClearEpisodeFilter,
}: {
  channelId: string | null;
  visible: boolean;
  /** BL-297 (D8): only this episode's castings, under a bar with «Показать все». */
  episodeFilter?: EpisodeFilter | null;
  onClearEpisodeFilter?: () => void;
}) {
  const t = useT();
  const { language } = useUiText();
  const ownerZone = useUserTimezone();
  const [castings, setCastings] = useState<CastingDto[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [comments, setComments] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<{ castingId: string; action: "pick" | "return" } | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [showDone, setShowDone] = useState(false);
  const [confirmingReturn, setConfirmingReturn] = useState<string | null>(null);
  const root = useRef<HTMLElement | null>(null);

  const base = channelId ? `/api/channels/${encodeURIComponent(channelId)}/voice-castings` : null;

  const load = useCallback(async () => {
    if (!base) return;
    try {
      const res = await fetch(base);
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as { castings: CastingDto[] };
      setCastings(body.castings);
      setLoadError(null);
    } catch {
      setLoadError(t("voiceCastings.loadFailed"));
    }
  }, [base, t]);

  // While visible: now, then every minute (the Producer's castings and the other computer's answers arrive by sync).
  useEffect(() => {
    if (!visible) return;
    void load();
    const id = setInterval(() => void load(), 60_000);
    return () => clearInterval(id);
  }, [visible, load]);

  // Leaving the tab stops every player.
  useEffect(() => {
    if (visible) return;
    root.current?.querySelectorAll("audio").forEach((audio) => audio.pause());
  }, [visible]);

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

  /** One player at a time: starting one pauses every other player of the tab. */
  const onPlay = useCallback((event: SyntheticEvent<HTMLAudioElement>) => {
    if (root.current) pauseOthers(root.current.querySelectorAll("audio"), event.currentTarget);
  }, []);

  async function answer(casting: CastingDto, action: "pick" | "return") {
    if (!base) return;
    setBusy({ castingId: casting.castingId, action });
    setErrors((current) => ({ ...current, [casting.castingId]: "" }));
    try {
      const res = await fetch(`${base}/${encodeURIComponent(casting.castingId)}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(decisionBody(action, selected[casting.castingId] ?? null, comments[casting.castingId] ?? "")),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
        const { key, params } = errorTextKeyOf(body, res.status);
        setErrors((current) => ({ ...current, [casting.castingId]: t(key, params) }));
        await load();
        return;
      }
      setComments((current) => ({ ...current, [casting.castingId]: "" }));
      setConfirmingReturn(null);
      root.current?.querySelectorAll("audio").forEach((audio) => audio.pause());
      await load();
    } catch {
      setErrors((current) => ({ ...current, [casting.castingId]: t("voiceCastings.error.generic", { message: "network" }) }));
    } finally {
      setBusy(null);
    }
  }

  if (!channelId || !base) return null;

  const shown = filterByEpisode(castings ?? [], episodeFilter);
  const waiting = shown.filter((c) => c.status === "pending");
  const answered = shown.filter((c) => c.status !== "pending");
  // Review fix 1: an answered casting whose answer from here was just refused stays in sight (not folded) with its error.
  const refused = answered.filter((c) => errors[c.castingId]);
  const done = answered.filter((c) => !errors[c.castingId]);
  const card = (casting: CastingDto) => (
    <CastingCard
      key={casting.castingId}
      casting={casting}
      base={base}
      selectedVariantId={selected[casting.castingId] ?? null}
      onSelect={(variantId) => setSelected((current) => ({ ...current, [casting.castingId]: variantId }))}
      comment={comments[casting.castingId] ?? ""}
      onComment={(value) => setComments((current) => ({ ...current, [casting.castingId]: value }))}
      onAnswer={(action) => void answer(casting, action)}
      busy={busy?.castingId === casting.castingId ? busy.action : null}
      locked={busy !== null && busy.castingId !== casting.castingId}
      error={errors[casting.castingId] || null}
      at={at}
      onPlay={onPlay}
      confirmingReturn={confirmingReturn === casting.castingId}
      onConfirmReturn={(value) => setConfirmingReturn(value ? casting.castingId : null)}
    />
  );

  return (
    <section ref={root} className="min-w-0 space-y-4 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="text-base font-semibold text-zinc-100">{t("voiceCastings.title")}</h2>
          <p className="max-w-3xl text-sm text-zinc-400">{t("voiceCastings.help")}</p>
        </div>
        <button
          type="button"
          onClick={() => {
            setErrors({});
            void load();
          }}
          className="rounded-md border border-zinc-700 px-3 py-1 text-sm text-zinc-300 hover:bg-zinc-800"
        >
          {t("voiceCastings.refresh")}
        </button>
      </header>
      <EpisodeFilterBar filter={episodeFilter} onClear={onClearEpisodeFilter} empty={castings !== null && shown.length === 0} />
      {loadError && <p className="text-sm text-red-400">{loadError}</p>}
      {!castings && !loadError && <SkeletonLines lines={3} />}
      {castings && castings.length === 0 && <p className="text-sm text-zinc-500">{t("voiceCastings.empty")}</p>}
      {castings && castings.length > 0 && (
        <>
          <p className={`text-sm font-medium ${waiting.length > 0 ? "text-amber-300" : "text-zinc-400"}`}>{waiting.length > 0 ? t("voiceCastings.waiting", { count: waiting.length }) : t("voiceCastings.noneWaiting")}</p>
          {waiting.map(card)}
          {refused.map(card)}
          {done.length > 0 && (
            <div className="space-y-3">
              {episodeFilter ? null : (
                <button type="button" aria-expanded={showDone} onClick={() => setShowDone((v) => !v)} className="text-sm text-zinc-400 hover:text-zinc-200">
                  {showDone ? t("voiceCastings.decidedHide") : t("voiceCastings.decidedShow", { count: done.length })}
                </button>
              )}
              {/* BL-297: filtered to one episode, its answered castings are shown open (the owner came from the episode row). */}
              {(showDone || episodeFilter) && done.map(card)}
            </div>
          )}
        </>
      )}
    </section>
  );
}
