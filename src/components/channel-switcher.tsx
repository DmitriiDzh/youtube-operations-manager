"use client";

import { useT } from "./ui-text-provider";
import { useEffect, useRef, useState } from "react";
import { signIn } from "next-auth/react";
import { activateStoredChannel, openDraftChannel, useConnectedChannels } from "./use-connected-channels";
import type { PlanChannelWork } from "@/lib/generation-plans/contracts";
import { waitingLabel } from "./channel-work";

/**
 * Topbar "Switch channel" control (owner instruction, 2026-09-23, following BL-071's Settings
 * "Channels" section: "перерабатываем кнопку Switch Channel, она должна предлагать список из уже
 * подключенных каналов и внизу кнопку добавить новый... максимально использовать тот функционал
 * что уже есть"). Reuses `useConnectedChannels`/`activateStoredChannel` unchanged -- this
 * component adds only the dropdown UI, never a second way to fetch or activate a channel.
 *
 * Previously this button called `signIn("google")` directly, always forcing Google's consent
 * screen even to switch to an already-connected channel -- that path is now reserved for "+
 * Connect a new channel" at the bottom of the list; picking an existing row reactivates it the
 * same way Settings → Channels' "Activate" button does.
 */
export function ChannelSwitcher({ channelWork, draftOpen = false }: { channelWork?: readonly PlanChannelWork[]; draftOpen?: boolean } = {}) {
  const { channels, refetch } = useConnectedChannels();
  const t = useT();
  const [open, setOpen] = useState(false);
  const [activatingChannelId, setActivatingChannelId] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  // BL-287 stage 3 (ADR 0079 §3.3): the active draft channels, read when the list opens; picking one opens it (not a sign-in).
  const [drafts, setDrafts] = useState<{ draftId: string; title: string }[]>([]);
  const [draftFailed, setDraftFailed] = useState(false);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    fetch("/api/draft-channels")
      .then((res) => (res.ok ? (res.json() as Promise<{ drafts: { draftId: string; title: string; state: string }[] }>) : { drafts: [] }))
      .then((data) => {
        if (!cancelled) setDrafts(data.drafts.filter((d) => d.state === "active"));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [open]);

  async function handleOpenDraft(draftId: string) {
    setActivatingChannelId(draftId);
    setDraftFailed(false);
    try {
      const { ok } = await openDraftChannel(draftId);
      if (ok) setOpen(false);
      else setDraftFailed(true);
    } finally {
      setActivatingChannelId(null);
    }
  }

  useEffect(() => {
    if (!open) return;
    function handleClickOutside(event: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [open]);

  async function handleActivate(channelId: string) {
    setActivatingChannelId(channelId);
    try {
      const { ok } = await activateStoredChannel(channelId);
      if (ok) {
        setOpen(false);
        await refetch();
      }
    } finally {
      setActivatingChannelId(null);
    }
  }

  return (
    <div className="relative" ref={containerRef}>
      <button
        onClick={() => setOpen((o) => !o)}
        className="ml-2 rounded-full border border-border px-3 py-1 text-xs font-medium text-muted transition-colors hover:border-accent hover:text-white max-md:ml-0 max-md:whitespace-nowrap max-md:px-2.5"
      >
        {t("channelSwitcher.switch")}
      </button>

      {open && (
        <div className="absolute left-0 z-50 mt-2 w-72 rounded-lg border border-zinc-700 bg-zinc-900 shadow-xl max-md:fixed max-md:inset-x-3 max-md:top-14 max-md:w-auto">
          <ul className="max-h-72 overflow-y-auto p-1">
            {channels === null && (
              <li className="px-3 py-2 text-xs text-zinc-500">{t("common.loading")}</li>
            )}
            {channels?.length === 0 && (
              <li className="px-3 py-2 text-xs text-zinc-500">{t("channelSwitcher.none")}</li>
            )}
            {channels?.map((c) => (
              <li key={c.channelId}>
                <button
                  onClick={() => handleActivate(c.channelId)}
                  // BL-287 stage 3: with a draft open no real channel is the active one -- picking any of them leaves the draft.
                  disabled={(c.isActive && !draftOpen) || activatingChannelId === c.channelId}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-zinc-200 hover:bg-zinc-800 disabled:cursor-default disabled:opacity-60 disabled:hover:bg-transparent"
                >
                  {c.thumbnailUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={c.thumbnailUrl} alt="" className="h-6 w-6 shrink-0 rounded-full" />
                  ) : (
                    <div className="h-6 w-6 shrink-0 rounded-full bg-zinc-700" />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{c.title}</span>
                    {/* BL-157 (AC-BL-03): the tracks waiting for review in this channel, split passed / rejected. */}
                    {(() => {
                      const label = waitingLabel(t, channelWork?.find((w) => w.channelId === c.channelId));
                      return label ? <span className="block truncate text-[11px] text-amber-300">{label}</span> : null;
                    })()}
                  </span>
                  {c.isActive && !draftOpen ? (
                    <span className="shrink-0 text-[10px] font-medium text-emerald-400">{t("channelSwitcher.active")}</span>
                  ) : activatingChannelId === c.channelId ? (
                    <span className="shrink-0 text-[10px] text-zinc-500">{t("channelSwitcher.activating")}</span>
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
          {drafts.length > 0 && (
            <div className="border-t border-zinc-800 p-1">
              <p className="px-2 pb-1 pt-1.5 text-[11px] font-medium uppercase tracking-wide text-zinc-500">{t("channelSwitcher.drafts")}</p>
              <ul className="max-h-40 overflow-y-auto">
                {drafts.map((d) => (
                  <li key={d.draftId}>
                    <button
                      onClick={() => handleOpenDraft(d.draftId)}
                      disabled={activatingChannelId === d.draftId}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-zinc-200 hover:bg-zinc-800 disabled:opacity-60"
                    >
                      <span className="min-w-0 flex-1 truncate">{d.title}</span>
                      <span className="shrink-0 rounded-full border border-amber-500/50 px-1.5 text-[10px] text-amber-300">{t("shell.draft.badge")}</span>
                      <span className="shrink-0 text-[10px] text-zinc-400">{activatingChannelId === d.draftId ? t("channelSwitcher.activating") : t("channelSwitcher.openDraft")}</span>
                    </button>
                  </li>
                ))}
              </ul>
              {draftFailed && <p className="px-2 py-1 text-xs text-red-400" role="alert">{t("shell.draft.openFailed")}</p>}
            </div>
          )}
          <div className="border-t border-zinc-800 p-1">
            <button
              onClick={() => signIn("google")}
              className="w-full rounded-md px-2 py-1.5 text-left text-sm font-medium text-indigo-400 hover:bg-zinc-800"
            >
              {t("channelSwitcher.connectNew")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
