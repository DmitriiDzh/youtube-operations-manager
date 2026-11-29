"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { UiTextKey } from "@/lib/ui-text";
import { formatDisplayDateTime } from "@/lib/shared-formatting";
import { ConfirmDialog } from "./confirm-dialog";
import { ToggleSwitch } from "./toggle-switch";
import { useUiText } from "./ui-text-provider";
import { argsFromForm, cellText, formFieldsOf, resultTableOf, VIDIQ_DEDICATED_FORMS, type VidiqFormField } from "./research-vidiq-model";

// BL-278 stage 3 (VIDIQ_INTEGRATION_PLAN.md §5 stage 3, ADR 0077 decisions 8 and 9): the Research tab's «vidIQ» sub-tab. The owner
// runs the allowlisted tools from forms built on the pinned schemas (dedicated forms for channel_search, similar_channels, outliers and
// keyword_research, a generic form for the rest); each form shows the cost and "from cache" before the click (/api/vidiq/preview: no
// network, no ledger row). Calls go through /api/vidiq/call as the owner, under the same budget and cache as the Producer. Results are
// tables under «Оценка vidIQ (сторонние данные)», kept apart from YTM's own data; a channel row offers «Добавить в список наблюдения»
// (a required reason) through Market Intelligence's existing Web route, the owner's own act. The panel talks only to the routes; its
// view types are local (no server code in the bundle).

type DriftState = "ok" | "vidiq_tool_missing" | "vidiq_schema_drift" | "vidiq_cost_changed" | "vidiq_annotation_drift" | null;
type ToolView = { tool: string; cost: { kind: "fixed" | "per_mode"; credits: number }; ttlSeconds: number | null; inputSchema: Record<string, unknown>; drift: DriftState };
type ToolsView = { tools: ToolView[]; driftError: string | null };
type Preview = { tool: string; statedCost: number; cached: boolean; fetchedAt: string | null; runningJob: string | null };
type Envelope = {
  tool: string;
  cached: boolean;
  fetchedAt: string;
  creditsSpent: number;
  isError: boolean;
  budget: { monthly: number; spentInPeriod: number; remaining: number; periodEndsAt: string };
  job?: { mcpJobId: string; status: string };
  data: unknown;
};
type Status = { enabled: boolean; budget: { monthly: number; remaining: number } };

/** Tools the owner does not run from a form: the balance is in Settings, a job is polled from its own result. */
const NOT_A_SEARCH = new Set(["vidiq_balance", "vidiq_job_poll"]);
const PREVIEW_DELAY_MS = 400;

const inputClass = "w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-sm text-zinc-100 focus:border-zinc-500 focus:outline-none";
const primaryButton = "rounded-md bg-indigo-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50";
const secondaryButton = "rounded-md border border-zinc-700 bg-zinc-800 px-3 py-1 text-xs font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-50";

async function readJson(res: Response): Promise<unknown> {
  return (await res.json().catch(() => ({}))) as unknown;
}

const codeOf = (body: unknown) => {
  const code = (body as { error?: unknown })?.error;
  return typeof code === "string" ? code : null;
};

export function ResearchVidiqPanel({ active }: { active: boolean }) {
  const { t } = useUiText();
  const [tools, setTools] = useState<ToolsView | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [toolName, setToolName] = useState("vidiq_similar_channels");
  const [values, setValues] = useState<Record<string, string>>({});
  const [refresh, setRefresh] = useState(false);
  const [preview, setPreview] = useState<{ preview: Preview | null; error: string | null; checking: boolean }>({ preview: null, error: null, checking: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Envelope | null>(null);
  const [jobStatus, setJobStatus] = useState<string | null>(null);
  const [watchTarget, setWatchTarget] = useState<{ channelId: string; label: string } | null>(null);
  const [reason, setReason] = useState("");
  const [watchBusy, setWatchBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [watchError, setWatchError] = useState<string | null>(null);
  // Bumped after every search: the preview is read again (a job start or an isError answer is not cached; only the server knows).
  const [previewNonce, setPreviewNonce] = useState(0);

  const errorText = useCallback(
    (code: string | null) => (code && code.startsWith("vidiq_") ? t(`errors.${code}` as UiTextKey) : t("vidiqResearch.failed")),
    [t]
  );

  const loadStatus = useCallback(async () => {
    const res = await fetch("/api/vidiq");
    if (res.ok) setStatus((await readJson(res)) as Status);
  }, []);

  useEffect(() => {
    if (!active || tools) return;
    let cancelled = false;
    (async () => {
      const res = await fetch("/api/vidiq/tools");
      const body = await readJson(res);
      if (cancelled) return;
      if (res.ok) setTools(body as ToolsView);
      else setError(errorText(codeOf(body)));
      await loadStatus();
    })().catch(() => setError(t("vidiqResearch.failed")));
    return () => {
      cancelled = true;
    };
  }, [active, tools, errorText, loadStatus, t]);

  const tool = tools?.tools.find((entry) => entry.tool === toolName) ?? null;
  const fields: VidiqFormField[] = useMemo(() => (tool ? formFieldsOf(tool.inputSchema, VIDIQ_DEDICATED_FORMS[tool.tool] ?? []) : []), [tool]);
  const args = useMemo(() => argsFromForm(fields, values), [fields, values]);
  const argsKey = JSON.stringify(args);

  // The cost and "from cache" before the click, a moment after the owner stops typing.
  const previewSeq = useRef(0);
  useEffect(() => {
    if (!active || !tool) return;
    const seq = ++previewSeq.current;
    setPreview((p) => ({ ...p, checking: true }));
    const timer = setTimeout(async () => {
      try {
        const res = await fetch("/api/vidiq/preview", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tool: tool.tool, args: JSON.parse(argsKey) }) });
        const body = await readJson(res);
        if (seq !== previewSeq.current) return;
        setPreview(res.ok ? { preview: body as Preview, error: null, checking: false } : { preview: null, error: errorText(codeOf(body)), checking: false });
      } catch {
        if (seq === previewSeq.current) setPreview({ preview: null, error: t("vidiqResearch.failed"), checking: false });
      }
    }, PREVIEW_DELAY_MS);
    return () => clearTimeout(timer);
  }, [active, tool, argsKey, errorText, t, previewNonce]);

  async function send(body: Record<string, unknown>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/vidiq/call", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const answer = await readJson(res);
      if (!res.ok) {
        setError(errorText(codeOf(answer)));
        return null;
      }
      return answer as Envelope;
    } catch {
      setError(t("vidiqResearch.failed"));
      return null;
    } finally {
      setBusy(false);
      void loadStatus();
    }
  }

  async function run() {
    if (!tool) return;
    const answer = await send({ tool: tool.tool, args, ...(refresh ? { refresh: true } : {}) });
    if (!answer) return;
    setResult(answer);
    setJobStatus(answer.job?.status ?? null);
    setPreviewNonce((n) => n + 1);
  }

  async function pollJob(mcpJobId: string) {
    const answer = await send({ tool: "vidiq_job_poll", args: { mcpJobId } });
    if (!answer) return;
    const polled = (answer.data ?? {}) as { status?: unknown; result?: unknown };
    const state = typeof polled.status === "string" ? polled.status : null;
    setJobStatus(state);
    if (state === "completed" && result) setResult({ ...result, job: undefined, data: polled.result ?? null });
    setPreviewNonce((n) => n + 1);
  }

  async function addToWatchlist() {
    if (!watchTarget || reason.trim().length === 0) return;
    setWatchBusy(true);
    setWatchError(null);
    try {
      const res = await fetch("/api/market-intelligence/channels", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ channelId: watchTarget.channelId, reason: reason.trim() }) });
      if (res.ok) {
        // The dialog closes only on success; a failure keeps it open with the reason typed, and says why inside it.
        setNotice(t("vidiqResearch.watchlist.added"));
        setWatchTarget(null);
        setReason("");
      } else {
        setWatchError(t("vidiqResearch.watchlist.failed", { code: codeOf(await readJson(res)) ?? String(res.status) }));
      }
    } catch {
      setWatchError(t("vidiqResearch.watchlist.failed", { code: "network" }));
    } finally {
      setWatchBusy(false);
    }
  }

  if (!tools) {
    return <p className="text-sm text-zinc-400">{error ?? t("vidiqResearch.loading")}</p>;
  }

  const searches = tools.tools.filter((entry) => !NOT_A_SEARCH.has(entry.tool));
  const dedicated = searches.filter((entry) => entry.tool in VIDIQ_DEDICATED_FORMS);
  const others = searches.filter((entry) => !(entry.tool in VIDIQ_DEDICATED_FORMS));
  const toolLabel = (name: string) => (name in VIDIQ_DEDICATED_FORMS ? t(`vidiqResearch.tool.${name}` as UiTextKey) : name);
  const table = result && !result.isError && !result.job ? resultTableOf(result.data) : null;
  const blocked = tool?.drift && tool.drift !== "ok" ? tool.drift : null;

  return (
    <div className="space-y-5">
      <div className="space-y-1">
        <h2 className="text-base font-semibold text-zinc-100">{t("vidiqResearch.title")}</h2>
        <p className="text-sm text-zinc-400">{t("vidiqResearch.intro")}</p>
        {status && <p className="text-xs text-zinc-500">{t("vidiqResearch.budget", { remaining: Math.max(0, status.budget.remaining), monthly: status.budget.monthly })}</p>}
      </div>

      <div className="space-y-3 rounded-lg border border-zinc-800 bg-zinc-900/60 p-4">
        <label className="block space-y-1 text-sm text-zinc-300">
          <span>{t("vidiqResearch.tool")}</span>
          <select
            className={inputClass}
            value={toolName}
            onChange={(event) => {
              setToolName(event.target.value);
              setValues({});
              setResult(null);
              setError(null);
            }}
          >
            <optgroup label={t("vidiqResearch.mainTools")}>
              {dedicated.map((entry) => (
                <option key={entry.tool} value={entry.tool}>
                  {toolLabel(entry.tool)}
                </option>
              ))}
            </optgroup>
            <optgroup label={t("vidiqResearch.otherTools")}>
              {others.map((entry) => (
                <option key={entry.tool} value={entry.tool}>
                  {entry.tool}
                </option>
              ))}
            </optgroup>
          </select>
        </label>

        <div className="grid gap-3 sm:grid-cols-2">
          {fields.map((field) => (
            <FieldInput key={`${toolName}:${field.name}`} field={field} value={values[field.name] ?? ""} onChange={(next) => setValues((v) => ({ ...v, [field.name]: next }))} />
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex items-center gap-2">
            <ToggleSwitch checked={refresh} onChange={setRefresh} label={t("vidiqResearch.refresh.label")} />
            <span className="text-xs text-zinc-400">{t("vidiqResearch.refresh.label")}</span>
          </div>
        </div>

        <p className="text-sm text-zinc-300" aria-live="polite">
          {blocked
            ? t("vidiqResearch.drift", { error: errorText(blocked) })
            : preview.checking
              ? t("vidiqResearch.cost.checking")
              : preview.error
                ? t("vidiqResearch.cost.refused", { error: preview.error })
                : preview.preview
                  ? preview.preview.cached && !refresh
                    ? t("vidiqResearch.cost.cached", { time: preview.preview.fetchedAt ? formatDisplayDateTime(preview.preview.fetchedAt) : "" })
                    : preview.preview.runningJob && !refresh
                      ? t("vidiqResearch.cost.jobRunning")
                      : preview.preview.runningJob && tool
                        ? t("vidiqResearch.cost.paid", { credits: tool.cost.credits })
                        : preview.preview.statedCost === 0
                      ? t("vidiqResearch.cost.free")
                      : t("vidiqResearch.cost.paid", { credits: preview.preview.statedCost })
                  : null}
        </p>

        <button type="button" className={primaryButton} disabled={busy || !tool || Boolean(blocked)} onClick={() => void run()}>
          {busy ? t("vidiqResearch.running") : t("vidiqResearch.run")}
        </button>
        {error && <p className="text-sm text-red-400">{error}</p>}
        {notice && <p className="text-sm text-emerald-400">{notice}</p>}
      </div>

      {result && (
        <section className="space-y-3 rounded-lg border border-amber-900/60 bg-amber-950/10 p-4" aria-label={t("vidiqResearch.thirdPartyLabel")}>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span className="rounded bg-amber-900/40 px-2 py-0.5 text-xs font-semibold text-amber-200">{t("vidiqResearch.thirdPartyLabel")}</span>
            <span className="text-xs text-zinc-400">{t("vidiqResearch.result.fetched", { time: formatDisplayDateTime(result.fetchedAt) })}</span>
            {result.cached && <span className="text-xs text-zinc-400">{t("vidiqResearch.result.fromCache")}</span>}
            <span className="text-xs text-zinc-400">{t("vidiqResearch.result.credits", { credits: result.creditsSpent })}</span>
          </div>
          {result.isError && <p className="text-sm text-amber-300">{t("vidiqResearch.result.toolError")}</p>}
          {result.job && (
            <div className="flex flex-wrap items-center gap-3">
              <p className="text-sm text-zinc-300">{jobStatus && jobStatus !== "inprogress" ? t("vidiqResearch.job.status", { status: jobStatus }) : t("vidiqResearch.job.running", { id: result.job.mcpJobId })}</p>
              <button type="button" className={secondaryButton} disabled={busy} onClick={() => void pollJob(result.job!.mcpJobId)}>
                {t("vidiqResearch.job.check")}
              </button>
            </div>
          )}
          {table ? (
            <div className="space-y-1">
              <p className="text-xs text-zinc-500">{t("vidiqResearch.result.rows", { count: table.rows.length })}</p>
              <div className="overflow-x-auto">
                <table className="min-w-full text-left text-xs text-zinc-300">
                  <thead>
                    <tr className="border-b border-zinc-800 text-zinc-500">
                      {table.columns.map((column) => (
                        <th key={column} className="px-2 py-1 font-medium">
                          {column}
                        </th>
                      ))}
                      {table.channelIdColumn && <th className="px-2 py-1" />}
                    </tr>
                  </thead>
                  <tbody>
                    {table.rows.map((row, index) => {
                      const channelId = table.channelIdColumn ? row[table.channelIdColumn] : null;
                      return (
                        <tr key={index} className="border-b border-zinc-900 align-top">
                          {table.columns.map((column) => (
                            <td key={column} className="max-w-xs px-2 py-1 break-words">
                              {typeof row[column] === "boolean" ? t(row[column] ? "vidiqResearch.cell.yes" : "vidiqResearch.cell.no") : cellText(row[column])}
                            </td>
                          ))}
                          {table.channelIdColumn && (
                            <td className="px-2 py-1">
                              {typeof channelId === "string" && /^UC[0-9A-Za-z_-]{22}$/.test(channelId) && (
                                <button
                                  type="button"
                                  className={secondaryButton}
                                  onClick={() => {
                                    const title = row.channelTitle ?? row.title;
                                    setWatchTarget({ channelId, label: typeof title === "string" && title.length > 0 ? title : channelId });
                                  }}
                                >
                                  {t("vidiqResearch.watchlist.add")}
                                </button>
                              )}
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          ) : (
            !result.job &&
            !result.isError && (
              <div className="space-y-1">
                <p className="text-xs text-zinc-500">{t("vidiqResearch.result.raw")}</p>
                <pre className="max-h-80 overflow-auto rounded bg-zinc-950 p-2 text-xs text-zinc-400">{JSON.stringify(result.data, null, 2)}</pre>
              </div>
            )
          )}
        </section>
      )}

      {watchTarget && (
        <ConfirmDialog
          title={t("vidiqResearch.watchlist.title", { channel: watchTarget.label })}
          description={t("vidiqResearch.watchlist.description")}
          confirmLabel={t("vidiqResearch.watchlist.confirm")}
          confirmBusyLabel={watchBusy ? t("vidiqResearch.watchlist.adding") : null}
          confirmDisabled={reason.trim().length === 0 || watchBusy}
          onCancel={() => {
            setWatchTarget(null);
            setReason("");
            setWatchError(null);
          }}
          onConfirm={() => void addToWatchlist()}
        >
          <label className="block space-y-1 text-sm text-zinc-300">
            <span>{t("vidiqResearch.watchlist.reason")}</span>
            <textarea className={inputClass} rows={3} maxLength={2000} value={reason} onChange={(event) => setReason(event.target.value)} />
          </label>
          {watchError && <p className="mt-2 text-sm text-red-400">{watchError}</p>}
        </ConfirmDialog>
      )}
    </div>
  );
}

/** One form field built from the pinned schema; a boolean is a ToggleSwitch with a visible label (sent only when it differs from the schema's default). */
function FieldInput({ field, value, onChange }: { field: VidiqFormField; value: string; onChange: (value: string) => void }) {
  const { t } = useUiText();
  const label = (
    <span className="flex flex-wrap items-baseline gap-x-2">
      <span className="font-mono text-xs text-zinc-200">{field.name}</span>
      {field.required && <span className="text-xs text-amber-300">{t("vidiqResearch.required")}</span>}
    </span>
  );
  const hint = field.description ? <span className="block text-xs text-zinc-500">{field.description}</span> : null;
  if (field.kind === "boolean") {
    const fallback = field.defaultValue === true;
    const checked = value === "" ? fallback : value === "true";
    return (
      <div className="space-y-1 text-sm text-zinc-300">
        <div className="flex items-center gap-2">
          <ToggleSwitch checked={checked} onChange={(next) => onChange(next === fallback ? "" : String(next))} label={field.name} />
          {label}
        </div>
        {hint}
      </div>
    );
  }
  return (
    <label className="block space-y-1 text-sm text-zinc-300">
      {label}
      {field.kind === "select" ? (
        <select className={inputClass} value={value} onChange={(event) => onChange(event.target.value)}>
          <option value="">{typeof field.defaultValue === "string" ? `(${field.defaultValue})` : "—"}</option>
          {field.options.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      ) : field.kind === "list" ? (
        <>
          <textarea className={inputClass} rows={2} value={value} onChange={(event) => onChange(event.target.value)} />
          <span className="block text-xs text-zinc-500">{t("vidiqResearch.listHint")}</span>
        </>
      ) : (
        <input className={inputClass} type="text" inputMode={field.kind === "integer" || field.kind === "number" ? "numeric" : undefined} value={value} onChange={(event) => onChange(event.target.value)} />
      )}
      {hint}
    </label>
  );
}
