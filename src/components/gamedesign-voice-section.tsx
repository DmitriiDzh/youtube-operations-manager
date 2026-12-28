"use client";

import { useCallback, useEffect, useState } from "react";
import type { UiTextKey } from "@/lib/ui-text";
import { formatDisplayDateTime } from "@/lib/shared-formatting";
import { ActionButton } from "./busy-feedback";
import { useT } from "./ui-text-provider";

// BL-302 (ADR 0084, GD_VOICE_PLAN.md §8): the «Озвучка» section of the GameDesign card. The owner's questions, in order: does
// anything wait for me (the batches to approve on top: what will be voiced -- lines, takes, voices --, what it costs in credits and,
// for him only, in list-price dollars, and whether today's / this month's limits hold it), his answer («Одобрить за N кредитов»
// with an inline confirm row, never a browser dialog; «Отклонить» with an optional comment), what is running («Остановить»), the
// role's voices with their previews, and the finished batches folded. No switch of its own: the ElevenLabs switch governs it (Q7).

const API = "/api/gamedesign-voice";

type BatchStatus = "pending_approval" | "approved" | "rendering" | "paused" | "done" | "done_with_errors" | "stopped" | "expired_unsent" | "failed" | "rejected" | "withdrawn" | "expired";
type PausedReason = "per_job" | "per_day" | "per_month" | "active_jobs" | "elevenlabs_disabled" | "elevenlabs_key_missing";

export type VoiceBatchDto = {
  batchId: string;
  kind: "speech" | "design";
  status: BatchStatus;
  note: string | null;
  quote: { lines: number; takes: number; voices: number; credits: number; perVoice: Array<{ name: string; lines: number; characters: number }>; model: string; outputFormat: string | null };
  contentHash: string;
  createdAt: string;
  expiresAt: string;
  decision: { status: "approved" | "rejected"; comment: string | null; at: string } | null;
  progress: { takes: number; done: number; failed: number; cancelled: number; pending: number; chargedCredits: number };
  pausedReason: PausedReason | null;
  failedReason: "gamedesign_batch_changed" | "gamedesign_quote_mismatch" | null;
  estimateUsd: number;
};

type VoiceDto = { voiceId: string; name: string; description: string; status: "draft" | "approved" | "archived"; previews: Array<{ previewId: string }>; approvedPreviewId: string | null };
type StatusDto = { elevenlabsEnabled: boolean; keyConfigured: boolean; limits: { maxCreditsPerDay: number }; used: { todayCredits: number }; month: { leftCredits: number } };
type Overview = { status: StatusDto; voices: VoiceDto[]; batches: VoiceBatchDto[] };
export type VoiceBatchDetail = { lines: Array<{ lineId: string; voiceName: string | null; voiceId: string; text: string; characters: number }>; voices: Array<{ designId: string; name: string; description: string; previewText: string; characters: number }> };

const RUNNING: BatchStatus[] = ["approved", "rendering", "paused"];
const ERROR_KEYS: Record<string, UiTextKey> = {
  gamedesign_batch_changed: "settingsCards.gamedesignVoice.error.changed",
  gamedesign_batch_expired: "settingsCards.gamedesignVoice.error.expired",
  gamedesign_batch_invalid_state: "settingsCards.gamedesignVoice.error.state",
};

const statusKey = (status: BatchStatus) => `settingsCards.gamedesignVoice.status.${status}` as UiTextKey;
const buttonClass = "rounded-md border px-3 py-1.5 text-xs disabled:opacity-50";

/** Dollars as the owner reads them: at least two decimals, up to four (small batches cost fractions of a cent). */
export function usdLabel(usd: number, language: string): string {
  return usd.toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 4 });
}

export type VoiceBatchCardProps = {
  batch: VoiceBatchDto;
  /** Credits still allowed today and this month (from the ElevenLabs limits), for a waiting batch's fit lines. */
  left: { today: number; month: number } | null;
  detail: VoiceBatchDetail | null | "failed";
  showDetail: boolean;
  onToggleDetail: () => void;
  /** Which inline confirm row is open for this batch. */
  confirming: "approve" | "reject" | "stop" | null;
  onConfirming: (which: "approve" | "reject" | "stop" | null) => void;
  comment: string;
  onComment: (text: string) => void;
  onAct: (action: "approve" | "reject" | "stop") => void;
  busy: boolean;
  error: string | null;
};

/** One batch: what it voices, what it costs, and the owner's buttons for its state. Props only (rendered in tests). */
export function VoiceBatchCard({ batch, left, detail, showDetail, onToggleDetail, confirming, onConfirming, comment, onComment, onAct, busy, error }: VoiceBatchCardProps) {
  const t = useT();
  const usd = usdLabel(batch.estimateUsd, t.language);
  const credits = batch.quote.credits;
  const pending = batch.status === "pending_approval";
  const running = RUNNING.includes(batch.status);
  const cancel = (
    <button type="button" onClick={() => onConfirming(null)} disabled={busy} className={`${buttonClass} border-zinc-700 text-zinc-300 hover:border-zinc-500`}>
      {t("settingsCards.gamedesignVoice.cancel")}
    </button>
  );
  return (
    <div data-testid={`gd-voice-batch-${batch.batchId}`} className="space-y-2 rounded-lg border border-zinc-800 p-3 text-xs text-zinc-300">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-zinc-100">{t(`settingsCards.gamedesignVoice.kind.${batch.kind}` as UiTextKey)}</span>
        <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[11px] text-zinc-300">{t(statusKey(batch.status))}</span>
        <span className="text-zinc-500">{t("settingsCards.gamedesignVoice.sentAt", { at: formatDisplayDateTime(batch.createdAt) })}</span>
        {pending && <span className="text-amber-300">{t("settingsCards.gamedesignVoice.expiresAt", { at: formatDisplayDateTime(batch.expiresAt) })}</span>}
      </div>
      {batch.note && <p className="text-zinc-400">{t("settingsCards.gamedesignVoice.note", { note: batch.note })}</p>}
      <p>
        {batch.kind === "speech"
          ? t("settingsCards.gamedesignVoice.speechSummary", { lines: batch.quote.lines, takes: batch.quote.takes })
          : t("settingsCards.gamedesignVoice.designSummary", { voices: batch.quote.voices })}
      </p>
      <ul className="flex flex-wrap gap-x-3 text-zinc-400">
        {batch.quote.perVoice.map((v) => (
          <li key={v.name}>{batch.kind === "speech" ? t("settingsCards.gamedesignVoice.perVoiceLines", { name: v.name, lines: v.lines }) : v.name}</li>
        ))}
      </ul>
      <p className="text-zinc-200">{t("settingsCards.gamedesignVoice.cost", { credits, usd })}</p>
      <p className="text-zinc-500">
        {batch.quote.outputFormat ? t("settingsCards.gamedesignVoice.modelFormat", { model: batch.quote.model, format: batch.quote.outputFormat }) : t("settingsCards.gamedesignVoice.model", { model: batch.quote.model })}
      </p>
      {pending && left && (
        <>
          <p className={credits <= left.today ? "text-zinc-400" : "text-amber-300"}>{t(credits <= left.today ? "settingsCards.gamedesignVoice.todayFits" : "settingsCards.gamedesignVoice.todayShort", { left: left.today })}</p>
          <p className={credits <= left.month ? "text-zinc-400" : "text-amber-300"}>{t(credits <= left.month ? "settingsCards.gamedesignVoice.monthFits" : "settingsCards.gamedesignVoice.monthShort", { left: left.month })}</p>
        </>
      )}
      {!pending && batch.decision?.comment && <p className="text-zinc-400">{t("settingsCards.gamedesignVoice.yourComment", { comment: batch.decision.comment })}</p>}
      {!pending && batch.decision?.status === "approved" && (
        <p>
          {t("settingsCards.gamedesignVoice.progress", { done: batch.progress.done, takes: batch.progress.takes })}
          {batch.progress.failed > 0 && `, ${t("settingsCards.gamedesignVoice.progressFailed", { failed: batch.progress.failed })}`}
          {`, ${t("settingsCards.gamedesignVoice.charged", { credits: batch.progress.chargedCredits })}`}
        </p>
      )}
      {batch.pausedReason && <p className="text-amber-300">{t("settingsCards.gamedesignVoice.paused", { reason: t(`settingsCards.gamedesignVoice.pausedReason.${batch.pausedReason}` as UiTextKey) })}</p>}
      {batch.failedReason && <p className="text-red-400">{t("settingsCards.gamedesignVoice.failedLine", { reason: t(`settingsCards.gamedesignVoice.failedReason.${batch.failedReason}` as UiTextKey) })}</p>}

      <button type="button" onClick={onToggleDetail} className="text-zinc-400 underline hover:text-zinc-200">
        {showDetail ? t("settingsCards.gamedesignVoice.hideDetails") : t(batch.kind === "speech" ? "settingsCards.gamedesignVoice.showLines" : "settingsCards.gamedesignVoice.showVoices")}
      </button>
      {showDetail && detail === "failed" && <p className="text-red-400">{t("settingsCards.gamedesignVoice.detailsFailed")}</p>}
      {showDetail && detail && detail !== "failed" && <BatchDetailTable kind={batch.kind} detail={detail} />}

      {pending && confirming === null && (
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => onConfirming("approve")} className={`${buttonClass} border-emerald-700 text-emerald-300 hover:border-emerald-500`}>
            {t("settingsCards.gamedesignVoice.approve", { credits })}
          </button>
          <button type="button" onClick={() => onConfirming("reject")} className={`${buttonClass} border-zinc-700 text-zinc-300 hover:border-zinc-500`}>
            {t("settingsCards.gamedesignVoice.reject")}
          </button>
        </div>
      )}
      {pending && confirming === "approve" && (
        <div data-testid="gd-voice-confirm-approve" className="flex flex-wrap items-center gap-2 rounded-md border border-emerald-900 bg-emerald-950/30 p-2">
          <span className="text-emerald-200">{t("settingsCards.gamedesignVoice.approveConfirm", { credits, usd })}</span>
          <ActionButton busy={busy} onClick={() => onAct("approve")} className={`${buttonClass} border-emerald-600 text-emerald-200 hover:border-emerald-400`}>
            {t("settingsCards.gamedesignVoice.approveYes")}
          </ActionButton>
          {cancel}
        </div>
      )}
      {pending && confirming === "reject" && (
        <div data-testid="gd-voice-confirm-reject" className="space-y-2 rounded-md border border-zinc-800 p-2">
          <textarea
            value={comment}
            onChange={(e) => onComment(e.target.value)}
            maxLength={1000}
            rows={2}
            placeholder={t("settingsCards.gamedesignVoice.rejectComment")}
            className="w-full rounded-md border border-zinc-700 bg-zinc-800 px-2 py-1 text-xs text-zinc-100"
          />
          <div className="flex gap-2">
            <ActionButton busy={busy} onClick={() => onAct("reject")} className={`${buttonClass} border-red-800 text-red-300 hover:border-red-600`}>
              {t("settingsCards.gamedesignVoice.rejectYes")}
            </ActionButton>
            {cancel}
          </div>
        </div>
      )}
      {running && confirming !== "stop" && (
        <button type="button" onClick={() => onConfirming("stop")} className={`${buttonClass} border-zinc-700 text-zinc-300 hover:border-red-600`}>
          {t("settingsCards.gamedesignVoice.stop")}
        </button>
      )}
      {running && confirming === "stop" && (
        <div data-testid="gd-voice-confirm-stop" className="flex flex-wrap items-center gap-2 rounded-md border border-red-900 bg-red-950/30 p-2">
          <span className="text-red-200">{t("settingsCards.gamedesignVoice.stopConfirm")}</span>
          <ActionButton busy={busy} onClick={() => onAct("stop")} className={`${buttonClass} border-red-700 text-red-200 hover:border-red-500`}>
            {t("settingsCards.gamedesignVoice.stopYes")}
          </ActionButton>
          {cancel}
        </div>
      )}
      {error && (
        <p role="alert" className="text-red-400">
          {error}
        </p>
      )}
    </div>
  );
}

function BatchDetailTable({ kind, detail }: { kind: "speech" | "design"; detail: VoiceBatchDetail }) {
  const t = useT();
  const th = "px-1 py-0.5 text-left font-medium text-zinc-400";
  const td = "px-1 py-0.5 align-top";
  return (
    <div className="max-h-64 overflow-auto rounded-md border border-zinc-800">
      <table className="w-full text-[11px]">
        {kind === "speech" ? (
          <>
            <thead>
              <tr>
                <th className={th}>{t("settingsCards.gamedesignVoice.col.line")}</th>
                <th className={th}>{t("settingsCards.gamedesignVoice.col.voice")}</th>
                <th className={th}>{t("settingsCards.gamedesignVoice.col.text")}</th>
                <th className={th}>{t("settingsCards.gamedesignVoice.col.characters")}</th>
              </tr>
            </thead>
            <tbody>
              {detail.lines.map((l) => (
                <tr key={l.lineId} className="border-t border-zinc-800">
                  <td className={`${td} font-mono text-zinc-500`}>{l.lineId}</td>
                  <td className={td}>{l.voiceName ?? l.voiceId}</td>
                  <td className={`${td} whitespace-pre-wrap text-zinc-200`}>{l.text}</td>
                  <td className={td}>{l.characters}</td>
                </tr>
              ))}
            </tbody>
          </>
        ) : (
          <>
            <thead>
              <tr>
                <th className={th}>{t("settingsCards.gamedesignVoice.col.name")}</th>
                <th className={th}>{t("settingsCards.gamedesignVoice.col.description")}</th>
                <th className={th}>{t("settingsCards.gamedesignVoice.col.previewText")}</th>
                <th className={th}>{t("settingsCards.gamedesignVoice.col.characters")}</th>
              </tr>
            </thead>
            <tbody>
              {detail.voices.map((v) => (
                <tr key={v.designId} className="border-t border-zinc-800">
                  <td className={`${td} text-zinc-200`}>{v.name}</td>
                  <td className={td}>{v.description}</td>
                  <td className={`${td} whitespace-pre-wrap`}>{v.previewText}</td>
                  <td className={td}>{v.characters}</td>
                </tr>
              ))}
            </tbody>
          </>
        )}
      </table>
    </div>
  );
}

/** The role's voices: name, description, state, and a player per preview (the chosen one marked). */
export function RoleVoicesList({ voices }: { voices: VoiceDto[] }) {
  const t = useT();
  if (voices.length === 0) return <p className="text-xs text-zinc-500">{t("settingsCards.gamedesignVoice.voicesEmpty")}</p>;
  return (
    <ul className="space-y-2">
      {voices.map((v) => (
        <li key={v.voiceId} className="space-y-1 rounded-lg border border-zinc-800 p-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-zinc-100">{v.name}</span>
            <span className="text-zinc-500">{t(`settingsCards.gamedesignVoice.voiceStatus.${v.status}` as UiTextKey)}</span>
          </div>
          <p className="text-zinc-400">{v.description}</p>
          <div className="flex flex-wrap gap-3">
            {v.previews.map((p, i) => (
              <label key={p.previewId} className="flex items-center gap-1 text-zinc-400">
                {t(p.previewId === v.approvedPreviewId ? "settingsCards.gamedesignVoice.previewChosen" : "settingsCards.gamedesignVoice.preview", { n: i + 1 })}
                <audio controls preload="none" src={`${API}/voices/${encodeURIComponent(v.voiceId)}/previews/${encodeURIComponent(p.previewId)}`} className="h-7 w-48" />
              </label>
            ))}
          </div>
        </li>
      ))}
    </ul>
  );
}

/** The section itself: loads the overview, holds the open confirm rows and comments, and sends the owner's answers. */
export function GamedesignVoiceSection() {
  const t = useT();
  const [data, setData] = useState<Overview | null>(null);
  const [failed, setFailed] = useState(false);
  const [details, setDetails] = useState<Record<string, VoiceBatchDetail | "failed">>({});
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [confirming, setConfirming] = useState<{ batchId: string; which: "approve" | "reject" | "stop" } | null>(null);
  const [comments, setComments] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    try {
      const res = await fetch(`${API}/batches`, { cache: "no-store" });
      if (!res.ok) throw new Error("load failed");
      setData((await res.json()) as Overview);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const anyRunning = Boolean(data?.batches.some((b) => RUNNING.includes(b.status)));
  useEffect(() => {
    if (!anyRunning) return;
    const timer = setInterval(() => void load(), 30_000);
    return () => clearInterval(timer);
  }, [anyRunning, load]);

  async function toggleDetail(batchId: string) {
    const next = !open[batchId];
    setOpen((o) => ({ ...o, [batchId]: next }));
    if (!next || (details[batchId] && details[batchId] !== "failed")) return;
    try {
      const res = await fetch(`${API}/batches/${encodeURIComponent(batchId)}`, { cache: "no-store" });
      if (!res.ok) throw new Error("detail failed");
      const body = (await res.json()) as VoiceBatchDetail;
      setDetails((d) => ({ ...d, [batchId]: { lines: body.lines, voices: body.voices } }));
    } catch {
      setDetails((d) => ({ ...d, [batchId]: "failed" }));
    }
  }

  async function act(batch: VoiceBatchDto, action: "approve" | "reject" | "stop") {
    setBusy(batch.batchId);
    setErrors((e) => ({ ...e, [batch.batchId]: "" }));
    const body = action === "approve" ? { contentHash: batch.contentHash } : action === "reject" && comments[batch.batchId]?.trim() ? { comment: comments[batch.batchId].trim() } : {};
    try {
      const res = await fetch(`${API}/batches/${encodeURIComponent(batch.batchId)}/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      if (!res.ok) {
        const code = ((await res.json().catch(() => ({}))) as { error?: string }).error ?? String(res.status);
        setErrors((e) => ({ ...e, [batch.batchId]: ERROR_KEYS[code] ? t(ERROR_KEYS[code]) : t("settingsCards.gamedesignVoice.error.generic", { code }) }));
      }
      setConfirming(null);
    } catch {
      setErrors((e) => ({ ...e, [batch.batchId]: t("settingsCards.gamedesignVoice.error.generic", { code: "network" }) }));
    } finally {
      setBusy(null);
      await load();
    }
  }

  const left = data
    ? { today: Math.max(0, data.status.limits.maxCreditsPerDay - data.status.used.todayCredits), month: data.status.month.leftCredits }
    : null;
  const card = (batch: VoiceBatchDto) => (
    <VoiceBatchCard
      key={batch.batchId}
      batch={batch}
      left={left}
      detail={details[batch.batchId] ?? null}
      showDetail={Boolean(open[batch.batchId])}
      onToggleDetail={() => void toggleDetail(batch.batchId)}
      confirming={confirming?.batchId === batch.batchId ? confirming.which : null}
      onConfirming={(which) => setConfirming(which ? { batchId: batch.batchId, which } : null)}
      comment={comments[batch.batchId] ?? ""}
      onComment={(text) => setComments((c) => ({ ...c, [batch.batchId]: text }))}
      onAct={(action) => void act(batch, action)}
      busy={busy === batch.batchId}
      error={errors[batch.batchId] || null}
    />
  );

  const waiting = data?.batches.filter((b) => b.status === "pending_approval") ?? [];
  const running = data?.batches.filter((b) => RUNNING.includes(b.status)) ?? [];
  const finished = data?.batches.filter((b) => b.status !== "pending_approval" && !RUNNING.includes(b.status)) ?? [];

  return (
    <div className="space-y-3 border-t border-zinc-800 pt-3">
      <div className="flex items-center gap-2">
        <h4 className="text-sm font-medium text-zinc-100">{t("settingsCards.gamedesignVoice.title")}</h4>
        <button type="button" onClick={() => void load()} className="text-xs text-zinc-500 underline hover:text-zinc-300">
          {t("settingsCards.gamedesignVoice.refresh")}
        </button>
      </div>
      <p className="text-xs text-zinc-400">{t("settingsCards.gamedesignVoice.info")}</p>
      {failed && <p className="text-xs text-red-400">{t("settingsCards.gamedesignVoice.loadFailed")}</p>}
      {data && (
        <>
          <p className={`text-xs ${data.status.elevenlabsEnabled ? "text-zinc-400" : "text-amber-300"}`}>
            {t(data.status.elevenlabsEnabled ? "settingsCards.gamedesignVoice.switchOn" : "settingsCards.gamedesignVoice.switchOff")}
          </p>
          {!data.status.keyConfigured && <p className="text-xs text-amber-300">{t("settingsCards.gamedesignVoice.keyMissing")}</p>}
          {data.batches.length === 0 && <p className="text-xs text-zinc-500">{t("settingsCards.gamedesignVoice.empty")}</p>}
          {waiting.length > 0 && (
            <section className="space-y-2">
              <h5 className="text-xs font-medium text-amber-300">{t("settingsCards.gamedesignVoice.pendingTitle", { count: waiting.length })}</h5>
              {waiting.map(card)}
            </section>
          )}
          {running.length > 0 && (
            <section className="space-y-2">
              <h5 className="text-xs font-medium text-zinc-300">{t("settingsCards.gamedesignVoice.runningTitle")}</h5>
              {running.map(card)}
            </section>
          )}
          <section className="space-y-2">
            <h5 className="text-xs font-medium text-zinc-300">{t("settingsCards.gamedesignVoice.voicesTitle", { count: data.voices.length })}</h5>
            <RoleVoicesList voices={data.voices} />
          </section>
          {finished.length > 0 && (
            <details className="space-y-2">
              <summary className="cursor-pointer text-xs font-medium text-zinc-400">{t("settingsCards.gamedesignVoice.finishedTitle", { count: finished.length })}</summary>
              <div className="space-y-2 pt-2">{finished.map(card)}</div>
            </details>
          )}
        </>
      )}
    </div>
  );
}
