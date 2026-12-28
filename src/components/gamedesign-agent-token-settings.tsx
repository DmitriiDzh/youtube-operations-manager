"use client";

import { useCallback, useEffect, useState } from "react";
import { formatDisplayDateTime } from "@/lib/shared-formatting";
import { FeatureErrorBoundary } from "./feature-error-boundary";
import { GamedesignVoiceSection } from "./gamedesign-voice-section";
import { RoleAgentTokenSettings } from "./role-agent-token-settings";
import { useT } from "./ui-text-provider";

type GamedesignCall = { at: string; tool: string; outcome: "ok" | "error"; errorCode: string | null; target: string | null };

/** BL-300 (ADR 0083): the GameDesign agent's newest calls on this computer -- sound jobs made, read and downloaded, refused or not. */
function GamedesignCallLog() {
  const t = useT();
  const [calls, setCalls] = useState<GamedesignCall[] | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const res = await fetch("/api/gamedesign-agent-token/calls");
      if (!res.ok) throw new Error("load failed");
      setCalls(((await res.json()) as { calls: GamedesignCall[] }).calls);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2 text-xs font-medium text-zinc-300">
        {t("settingsCards.gamedesignCalls.title")}
        <button onClick={() => load()} className="text-zinc-500 underline hover:text-zinc-300">
          {t("settingsCards.gamedesignCalls.refresh")}
        </button>
      </div>
      {failed && <p className="text-xs text-red-400">{t("settingsCards.gamedesignCalls.loadFailed")}</p>}
      {calls && calls.length === 0 && <p className="text-xs text-zinc-500">{t("settingsCards.gamedesignCalls.empty")}</p>}
      {calls && calls.length > 0 && (
        <ul className="max-h-48 space-y-0.5 overflow-y-auto rounded-lg border border-zinc-800 p-2 font-mono text-[11px] text-zinc-400">
          {calls.map((call, index) => (
            <li key={`${call.at}-${index}`} className="flex flex-wrap gap-x-2">
              <span className="text-zinc-500">{formatDisplayDateTime(call.at)}</span>
              <span className="text-zinc-200">{call.tool}</span>
              <span>{call.target ?? "—"}</span>
              {call.outcome === "error" && (
                <span className="text-red-400">
                  {t("settingsCards.gamedesignCalls.failed")}
                  {call.errorCode ? ` (${call.errorCode})` : ""}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * BL-300 -- the GameDesign role's token card (the shared role-token card on `/api/gamedesign-agent-token`), its call log and (BL-302)
 * the «Озвучка» section in its own error boundary, so a failing voice module never takes the token card down (AGENTS.md §M).
 */
export function GamedesignAgentTokenSettings() {
  const t = useT();
  return (
    <RoleAgentTokenSettings
      endpoint="/api/gamedesign-agent-token"
      placeholder="ytom_gd_..."
      texts={{
        title: "settingsCard.gamedesignToken",
        info: "settingsCards.gamedesignToken.info",
        loadFailed: "settingsCards.gamedesignToken.loadFailed",
        statusUnknown: "settingsCards.gamedesignToken.statusUnknown",
        rotateTitle: "settingsCards.gamedesignToken.rotateTitle",
        revokeTitle: "settingsCards.gamedesignToken.revokeTitle",
        rotateBody: "settingsCards.gamedesignToken.rotateBody",
        revokeBody: "settingsCards.gamedesignToken.revokeBody",
      }}
    >
      <GamedesignCallLog />
      <FeatureErrorBoundary label={t("settingsCards.gamedesignVoice.title")}>
        <GamedesignVoiceSection />
      </FeatureErrorBoundary>
    </RoleAgentTokenSettings>
  );
}
