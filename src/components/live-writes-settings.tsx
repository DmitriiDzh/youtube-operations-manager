"use client";

import { errorText } from "@/lib/ui-text";
import { ownSettingsUnavailable } from "./settings-unavailable";
import { useCallback, useEffect, useState } from "react";
import { CloudQuotaProgress, type ServiceQuotaStatusView } from "./cloud-quota-progress";
import { ConfirmDialog } from "./confirm-dialog";
import { GatewayTrafficStats, type GatewayTrafficWindowView } from "./gateway-traffic-stats";
import { InfoTooltip } from "./info-tooltip";
import { SettingsSectionRow } from "./settings-section-row";
import { ToggleSwitch } from "./toggle-switch";
import { useT } from "./ui-text-provider";
import { useChannelNames } from "./use-channel-names";
import type { UiTextKey } from "@/lib/ui-text";

/** The reasons with their own text; any other refusal code reads as "refused" (the code in brackets). */
const AUTO_UPLOAD_REASONS = new Set([
  "upload_daily_limit",
  "quota_insufficient",
  "quota_unknown",
  "publishing_settings_changed",
  "publishing_settings_not_saved",
  "upload_tags_too_long",
  "hash_failed",
  "no_connected_account",
  "no_workspace",
  "workspace_unavailable",
  "channel_failed",
]);

/** BL-283: one channel's owner review switch, as `GET /api/package-review-switches` lists it (the review screen's own switch). */
type ReviewSwitch = { channelId: string; required: boolean | null; readable: boolean; failed?: boolean };

type Settings = {
  liveWritesEnabled: boolean;
  /** BL-209 (ADR 0046): null when its read failed -- only this toggle is then hidden, never the Live writes one. */
  autoPrivateUploadEnabled?: boolean | null;
  /** BL-209 follow-up: why the automatic upload is waiting now, written by its watcher (read-only). */
  autoPrivateUploadWaiting?: Array<{ kind: "package" | "channel"; channelId: string; video?: string; reason: string }>;
  gatewayTraffic?: GatewayTrafficWindowView[];
  cloudQuotaStatus?: { dataApi: ServiceQuotaStatusView; tokenRefreshFailed?: boolean };
};

/**
 * "Live writes" is the Gate B toggle (docs/TECHNICAL_DEBT.md RISK-09) -- on by default since ADR 0044 (owner msg 3157); before that it was off by default every
 * session (the web server resets it to false when it starts and when it shuts down,
 * `src/instrumentation.ts`), and turning it on here is layer 1 of the two-layer live-write barrier,
 * never the write itself. The "MCP connection" toggle used to live in this same component --
 * split out into `McpConnectionSettings` 2026-09-23 when Settings gained sub-tabs (owner
 * instruction: 4 categories, MCP connection moved to "AI Agent"). `/api/settings` already applies
 * only the fields present in a POST body, so the two components fetch/save independently without
 * stepping on each other.
 */
export function LiveWritesSettings() {
  const t = useT();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [confirmingLiveWrites, setConfirmingLiveWrites] = useState(false);

  const fetchSettings = useCallback(async () => {
    const res = await fetch("/api/settings");
    if (!res.ok) return;
    const data = (await res.json()) as Settings;
    if (ownSettingsUnavailable(data, ["liveWritesEnabled"])) return;
    setSettings(data);
    setDraft(data);
  }, []);

  useEffect(() => {
    fetchSettings();
  }, [fetchSettings]);

  const { channels } = useChannelNames();

  // BL-283 (owner TG 2888): per channel, the owner package-review switch -- the same one as Media → «Видео на проверку» (one store,
  // its own route), replacing the automatic upload's per-channel pause. Read on its own: a failure hides only this list.
  const [reviewSwitches, setReviewSwitches] = useState<ReviewSwitch[] | null>(null);
  const [switching, setSwitching] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);

  // Read again when the window regains focus or becomes visible: the same switch may have been flipped on the review screen, or on
  // another computer (the review document is synced).
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch("/api/package-review-switches");
        if (!res.ok) return;
        const data = (await res.json()) as { channels?: ReviewSwitch[] };
        if (!cancelled) setReviewSwitches(data.channels ?? []);
      } catch {
        // Non-fatal: the list keeps what it showed; the review screen keeps its own switch.
      }
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    const onFocus = () => void load();
    void load();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  async function setReviewRequired(channelId: string, required: boolean) {
    setSwitching(channelId);
    setSwitchError(null);
    try {
      const res = await fetch("/api/package-review-switches", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ channelId, required }) });
      const data = (await res.json().catch(() => ({}))) as ReviewSwitch & { error?: string; message?: string };
      if (!res.ok) throw new Error(data.message ?? data.error ?? String(res.status));
      setReviewSwitches((list) => (list ?? []).map((s) => (s.channelId === channelId ? { channelId, required: data.required, readable: data.readable } : s)));
    } catch (cause) {
      setSwitchError(t("settingsCards.packageReview.failed", { message: cause instanceof Error ? cause.message : "network" }));
    } finally {
      setSwitching(null);
    }
  }

  async function save(next: Settings) {
    setSaving(true);
    setError(null);
    setSavedNotice(null);
    try {
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Only the fields that changed (the route applies the ones present).
        body: JSON.stringify({
          ...(next.liveWritesEnabled !== settings?.liveWritesEnabled ? { liveWritesEnabled: next.liveWritesEnabled } : {}),
          ...(typeof next.autoPrivateUploadEnabled === "boolean" && next.autoPrivateUploadEnabled !== settings?.autoPrivateUploadEnabled ? { autoPrivateUploadEnabled: next.autoPrivateUploadEnabled } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(errorText(t, data, t("common.errorStatus", { status: String(res.status) })));
        return;
      }
      setSettings(data);
      setDraft(data);
      setSavedNotice(t("common.saved"));
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  }

  if (!draft) return null;

  const dirty = settings && (draft.liveWritesEnabled !== settings.liveWritesEnabled || draft.autoPrivateUploadEnabled !== settings.autoPrivateUploadEnabled);

  return (
    <div className="space-y-4 rounded-xl border border-zinc-800 bg-zinc-900 p-4">
      <SettingsSectionRow
        left={
          <div>
            <h3 className="flex items-center gap-1.5 text-base font-semibold text-zinc-100">
              {t("settingsCard.liveWrites")}
              <InfoTooltip>{t("settingsCards.liveWrites.info")}</InfoTooltip>
            </h3>
            <div className="mt-2 flex items-center gap-2">
              <ToggleSwitch
                label={t("settingsCards.liveWrites.toggle")}
                checked={draft.liveWritesEnabled}
                onChange={(checked) => {
                  if (checked) {
                    setConfirmingLiveWrites(true);
                  } else {
                    setDraft({ ...draft, liveWritesEnabled: false });
                  }
                }}
              />
              <span className="text-sm text-zinc-300">{t("settingsCards.liveWrites.toggle")}</span>
            </div>
            {/* BL-209 (owner msg 3331): the automatic private upload's switch sits next to «Запись в YouTube». Its uploads still
                pause while Live writes are off. */}
            {typeof draft.autoPrivateUploadEnabled === "boolean" && (
              <div className="mt-2 flex items-center gap-2">
                <ToggleSwitch
                  label={t("settingsCards.autoPrivateUpload.toggle")}
                  checked={draft.autoPrivateUploadEnabled}
                  onChange={(checked) => setDraft({ ...draft, autoPrivateUploadEnabled: checked })}
                />
                <span className="text-sm text-zinc-300">{t("settingsCards.autoPrivateUpload.toggle")}</span>
                <InfoTooltip>{t("settingsCards.autoPrivateUpload.info")}</InfoTooltip>
              </div>
            )}
            {/* Review M2(a): two computers that both see the factory's folder must not both upload -- one switch on one computer. */}
            {typeof draft.autoPrivateUploadEnabled === "boolean" && <p className="mt-1 text-xs text-zinc-400">{t("settingsCards.autoPrivateUpload.oneComputer")}</p>}
            {/* BL-283 (owner TG 2888): per channel -- «Проверка видео до публикации», the package-review switch itself. Shown whatever
                the automatic upload's switch is: it also holds the Producer's add and the owner's own upload approval. */}
            {reviewSwitches && reviewSwitches.length > 0 && (
              <div className="mt-2 space-y-1">
                <p className="flex items-center gap-1.5 text-xs text-zinc-400">
                  {t("settingsCards.packageReview.title")}
                  <InfoTooltip>{t("settingsCards.packageReview.info")}</InfoTooltip>
                </p>
                {reviewSwitches.map((review) => {
                  const title = channels?.find((c) => c.channelId === review.channelId)?.title || review.channelId;
                  return (
                    <div key={review.channelId} className="flex items-center gap-2 text-sm text-zinc-300">
                      <ToggleSwitch
                        label={t("settingsCards.packageReview.channelToggle", { channel: title })}
                        checked={review.required === true}
                        disabled={switching !== null || !review.readable || review.failed === true}
                        tone="violet"
                        onChange={(checked) => void setReviewRequired(review.channelId, checked)}
                      />
                      <span>{title}</span>
                      <span className="text-xs text-zinc-500">
                        {review.failed
                          ? t("settingsCards.packageReview.readFailed")
                          : !review.readable
                            ? t("settingsCards.packageReview.unreadable")
                            : review.required
                              ? t("settingsCards.packageReview.on")
                              : t("settingsCards.packageReview.off")}
                      </span>
                    </div>
                  );
                })}
                {switchError && <p className="text-xs text-red-400">{switchError}</p>}
              </div>
            )}
            {/* BL-209 follow-up: one line -- the first reason the automatic upload is waiting, and how many more. */}
            {settings?.autoPrivateUploadEnabled === true && (settings.autoPrivateUploadWaiting ?? []).length > 0 && (() => {
              const list = settings.autoPrivateUploadWaiting ?? [];
              const first = list[0];
              const reason = AUTO_UPLOAD_REASONS.has(first.reason)
                ? t(`settingsCards.autoPrivateUpload.reason.${first.reason}` as UiTextKey)
                : t("settingsCards.autoPrivateUpload.reason.other", { code: first.reason });
              const line =
                first.kind === "package"
                  ? t("settingsCards.autoPrivateUpload.waitingPackage", { video: first.video ?? "", reason })
                  : t("settingsCards.autoPrivateUpload.waitingChannel", { channel: first.channelId, reason });
              return (
                <p className="mt-1 text-xs text-amber-200">
                  {line}
                  {list.length > 1 && ` ${t("settingsCards.autoPrivateUpload.waitingMore", { count: String(list.length - 1) })}`}
                </p>
              );
            })()}
          </div>
        }
        right={
          <>
            <GatewayTrafficStats
              size="lg"
              window={settings?.gatewayTraffic?.find((c) => c.category === "live_writes")}
            />
            {/* Shared with Data API reads elsewhere -- same underlying Google service, owner
                instruction 2026-09-22: "Можем пока что отображать на Live write и на Data reads
                один и тот же счетчик". */}
            <CloudQuotaProgress size="lg" tokenRefreshFailed={settings?.cloudQuotaStatus?.tokenRefreshFailed} status={settings?.cloudQuotaStatus?.dataApi} historyService="data" />
          </>
        }
      />

      {error && <p className="text-xs text-red-400">{error}</p>}
      {savedNotice && !dirty && <p className="text-xs text-emerald-400">{savedNotice}</p>}

      <div className="flex items-center gap-2 border-t border-zinc-800 pt-4">
        <button
          onClick={() => save(draft)}
          disabled={saving || !dirty}
          className="rounded-md bg-indigo-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
        >
          {saving ? t("common.saving") : t("settingsCards.saveApply")}
        </button>
        {dirty && (
          <button onClick={() => setDraft(settings)} className="text-xs text-zinc-500 hover:text-zinc-300">
            {t("settingsCards.discardChanges")}
          </button>
        )}
      </div>

      {confirmingLiveWrites && (
        <ConfirmDialog
          title={t("settingsCards.liveWrites.confirmTitle")}
          description={t("settingsCards.liveWrites.confirmBody")}
          confirmLabel={t("settingsCards.enable")}
          confirmVariant="danger"
          onCancel={() => setConfirmingLiveWrites(false)}
          onConfirm={() => {
            setConfirmingLiveWrites(false);
            setDraft({ ...draft, liveWritesEnabled: true });
          }}
        />
      )}
    </div>
  );
}
