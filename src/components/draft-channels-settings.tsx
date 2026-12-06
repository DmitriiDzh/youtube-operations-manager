"use client";

import { useCallback, useEffect, useState } from "react";
import { errorText } from "@/lib/ui-text";
import { formatDisplayDateTime } from "@/lib/shared-formatting";
import { ChannelAgentTokenField } from "./channel-agent-token-field";
import { ChannelWorkspaceField } from "./channel-workspace-field";
import { FeatureErrorBoundary } from "./feature-error-boundary";
import { InfoTooltip } from "./info-tooltip";
import { LoadingIndicator } from "./operation-progress";
import { useT } from "./ui-text-provider";
import { useAppChannel } from "./app-channel";
import { openDraftChannel } from "./use-connected-channels";
import { draftLanguageLabel, draftOriginLine, type DraftChannelView } from "./draft-channels-settings-model";

/**
 * BL-287 (ADR 0079, DRAFT_CHANNEL_PLAN.md stage 1): Settings → Каналы, the owner's draft channels -- list, create, rename. A draft is
 * a channel idea with no YouTube channel; it is marked «черновик» everywhere it is shown. Stage 2: each draft row has the same
 * workspace folder and agent key fields as a channel row (each in its own error boundary). Stage 3: «Открыть» opens the draft as the
 * app's active channel (ADR 0079 §3.3); binding and deleting come in later stages. BL-290 stage 3: a draft the Producer made says
 * «Создан Продюсером · <computer> · <date>» and, when the Producer gave one, its language (shown only, never sent to YouTube).
 */
export function DraftChannelsSettings() {
  const t = useT();
  const [drafts, setDrafts] = useState<DraftChannelView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newTitle, setNewTitle] = useState("");
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<{ draftId: string; title: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const { channel } = useAppChannel();
  const [opening, setOpening] = useState<string | null>(null);

  async function handleOpen(draftId: string) {
    setOpening(draftId);
    setError(null);
    try {
      const { ok } = await openDraftChannel(draftId);
      if (!ok) setError(t("shell.draft.openFailed"));
    } finally {
      setOpening(null);
    }
  }

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/draft-channels");
      const data = (await res.json().catch(() => null)) as { drafts?: DraftChannelView[] } | null;
      if (!res.ok || !data?.drafts) {
        setError(errorText(t, data, t("settingsCards.draftChannels.loadFailed")));
        return;
      }
      setDrafts(data.drafts);
    } catch {
      setError(t("settingsCards.draftChannels.loadFailed"));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleCreate() {
    if (newTitle.trim() === "") return;
    setCreating(true);
    setError(null);
    try {
      const res = await fetch("/api/draft-channels", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: newTitle }) });
      if (!res.ok) {
        setError(errorText(t, await res.json().catch(() => null), t("settingsCards.draftChannels.createFailed")));
        return;
      }
      setNewTitle("");
      await load();
    } catch {
      setError(t("settingsCards.draftChannels.createFailed"));
    } finally {
      setCreating(false);
    }
  }

  async function handleRename() {
    if (!editing || editing.title.trim() === "") return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/draft-channels/${encodeURIComponent(editing.draftId)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: editing.title }),
      });
      if (!res.ok) {
        setError(errorText(t, await res.json().catch(() => null), t("settingsCards.draftChannels.renameFailed")));
        return;
      }
      setEditing(null);
      await load();
    } catch {
      setError(t("settingsCards.draftChannels.renameFailed"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-900 p-4">
      <h3 className="flex items-center gap-1.5 text-base font-semibold text-zinc-100">
        {t("settingsCards.draftChannels.title")}
        <InfoTooltip>{t("settingsCards.draftChannels.info")}</InfoTooltip>
      </h3>

      {drafts === null ? (
        error ? null : <LoadingIndicator className="text-xs text-zinc-500" />
      ) : drafts.length === 0 ? (
        <p className="text-xs text-zinc-500">{t("settingsCards.draftChannels.none")}</p>
      ) : (
        <ul className="space-y-2">
          {drafts.map((d) => (
            <li key={d.draftId} className="space-y-2 rounded-lg border border-dashed border-zinc-700 bg-zinc-950 p-3">
              <div className="flex items-center justify-between gap-3">
                {editing?.draftId === d.draftId ? (
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <input
                      value={editing.title}
                      onChange={(e) => setEditing({ draftId: d.draftId, title: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void handleRename();
                        if (e.key === "Escape") setEditing(null);
                      }}
                      maxLength={100}
                      aria-label={t("settingsCards.draftChannels.rename")}
                      className="min-w-0 flex-1 rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1 text-sm text-zinc-100"
                    />
                    <button onClick={() => void handleRename()} disabled={saving || editing.title.trim() === ""} className="rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50">
                      {t("settingsCards.draftChannels.save")}
                    </button>
                    <button onClick={() => setEditing(null)} className="rounded-md border border-zinc-700 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800">
                      {t("settingsCards.draftChannels.cancel")}
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="min-w-0">
                      <p className="flex items-center gap-2 truncate text-sm text-zinc-200">
                        <span className="truncate">{d.title}</span>
                        <span className="shrink-0 rounded-full bg-amber-950/60 px-2 py-0.5 text-[11px] font-medium text-amber-400">{t("settingsCards.draftChannels.badge")}</span>
                      </p>
                      <p className="truncate text-xs text-zinc-500">
                        {(() => {
                          const origin = draftOriginLine(d, formatDisplayDateTime(d.createdAt));
                          const language = draftLanguageLabel(d.language, t.language);
                          const line = t(origin.key, origin.values);
                          return language ? `${line} · ${t("settingsCards.draftChannels.language", { language })}` : line;
                        })()}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {channel?.draft && channel.id === d.draftId ? (
                        <span className="text-xs font-medium text-emerald-400">{t("settingsCards.draftChannels.opened")}</span>
                      ) : (
                        (d.state === undefined || d.state === "active") && (
                          <button onClick={() => void handleOpen(d.draftId)} disabled={opening !== null} className="rounded-md border border-amber-600/60 px-3 py-1.5 text-xs font-medium text-amber-300 hover:bg-zinc-800 disabled:opacity-50">
                            {t("settingsCards.draftChannels.open")}
                          </button>
                        )
                      )}
                      <button onClick={() => setEditing({ draftId: d.draftId, title: d.title })} className="rounded-md border border-zinc-700 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800">
                        {t("settingsCards.draftChannels.rename")}
                      </button>
                    </div>
                  </>
                )}
              </div>
              <FeatureErrorBoundary label={t("settingsCards.channels.workspaceBoundary")}>
                <ChannelWorkspaceField channelId={d.draftId} />
              </FeatureErrorBoundary>
              <FeatureErrorBoundary label={t("settingsCards.channels.tokenBoundary")}>
                <ChannelAgentTokenField channelId={d.draftId} />
              </FeatureErrorBoundary>
            </li>
          ))}
        </ul>
      )}

      <div className="flex items-center gap-2">
        <input
          value={newTitle}
          onChange={(e) => setNewTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void handleCreate();
          }}
          maxLength={100}
          placeholder={t("settingsCards.draftChannels.newPlaceholder")}
          aria-label={t("settingsCards.draftChannels.newPlaceholder")}
          className="min-w-0 flex-1 rounded-md border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-sm text-zinc-100"
        />
        <button
          onClick={() => void handleCreate()}
          disabled={creating || newTitle.trim() === ""}
          className="shrink-0 rounded-md border border-zinc-700 px-4 py-1.5 text-sm font-medium text-zinc-200 hover:border-zinc-500 hover:bg-zinc-800 disabled:opacity-50"
        >
          {creating ? t("settingsCards.draftChannels.creating") : t("settingsCards.draftChannels.create")}
        </button>
      </div>

      {error && <p className="text-xs text-red-400">{error}</p>}
    </div>
  );
}
