import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { UiLanguage } from "@/lib/ui-text";
import { RoleVoicesList, VoiceBatchCard, type VoiceBatchCardProps, type VoiceBatchDto } from "./gamedesign-voice-section";
import { UiTextProvider } from "./ui-text-provider";

// BL-302 (GD_VOICE_PLAN.md §8; brief: plain Russian for the owner): what the owner sees of a voice batch. Expected texts come from the
// plan («Одобрить за N кредитов» with an inline confirm row, «Отклонить» with an optional comment, «Остановить» for a running batch,
// the list-price USD for the owner, today's / this month's limits), not from the implementation.

function html(node: ReactNode, language: UiLanguage = "ru"): string {
  const providerProps = { language, source: "chosen" as const, systemLanguage: language, children: node };
  return renderToStaticMarkup(createElement(UiTextProvider, providerProps));
}

const batchOf = (over: Partial<VoiceBatchDto> = {}): VoiceBatchDto => ({
  batchId: "gdb_0000000000000001",
  kind: "speech",
  status: "pending_approval",
  note: "Guard barks for level 2",
  quote: { lines: 3, takes: 6, voices: 2, credits: 60, perVoice: [{ name: "Guard", lines: 2, characters: 40 }, { name: "Child", lines: 1, characters: 20 }], model: "eleven_v4", outputFormat: "mp3_44100_128" },
  contentHash: "a".repeat(64),
  createdAt: "2026-12-15T15:00:00.000Z",
  expiresAt: "2026-12-18T15:00:00.000Z",
  decision: null,
  progress: { takes: 6, done: 0, failed: 0, cancelled: 0, pending: 6, chargedCredits: 0 },
  pausedReason: null,
  failedReason: null,
  estimateUsd: 0.0048,
  ...over,
});

function card(props: Partial<VoiceBatchCardProps> = {}, language: UiLanguage = "ru"): string {
  return html(
    createElement(VoiceBatchCard, {
      batch: batchOf(),
      left: { today: 100, month: 1_000 },
      detail: null,
      showDetail: false,
      onToggleDetail: () => undefined,
      confirming: null,
      onConfirming: () => undefined,
      comment: "",
      onComment: () => undefined,
      onAct: () => undefined,
      busy: false,
      error: null,
      ...props,
    }),
    language
  );
}

test("plan §8: a waiting batch shows what is voiced, its credits and list-price dollars, the limits it fits, «Одобрить за 60 кредитов» and «Отклонить»", () => {
  const out = card();
  assert.ok(out.includes("Озвучка реплик"));
  assert.ok(out.includes("3 реплики, всего 6 дублей"));
  assert.ok(out.includes("Guard: 2 реплики") && out.includes("Child: 1 реплика"));
  assert.ok(out.includes("60 кредитов ≈ 0,0048 $ по прейскуранту ElevenLabs"));
  assert.ok(out.includes("Записка агента: Guard barks for level 2"));
  assert.ok(out.includes("Сегодня осталось 100 кредитов — хватает."));
  assert.match(out, /В этом месяце осталось 1\s?000 кредитов — хватает\./); // the language's digit grouping (a no-break space in Russian)
  assert.ok(out.includes("Ждёт ответа до"));
  assert.ok(out.includes("Одобрить за 60 кредитов"));
  assert.ok(out.includes("Отклонить"));
  assert.ok(!out.includes("Остановить"));
  // Not enough left today: said plainly, the batch still may be approved (it waits).
  const short = card({ left: { today: 10, month: 1_000 } });
  assert.ok(short.includes("Сегодня осталось 10 кредитов — не хватает: остальное подождёт до завтра."));
});

test("plan §8: «Одобрить» opens an inline confirm row with the amount (no browser dialog); «Отклонить» opens an optional comment", () => {
  const confirm = card({ confirming: "approve" });
  assert.ok(confirm.includes('data-testid="gd-voice-confirm-approve"'));
  assert.ok(confirm.includes("Одобрить и запустить? Будет потрачено до 60 кредитов (≈ 0,0048 $)."));
  assert.ok(confirm.includes("Да, одобрить") && confirm.includes("Отмена"));
  assert.ok(!confirm.includes("Одобрить за 60 кредитов"));
  const reject = card({ confirming: "reject" });
  assert.ok(reject.includes("<textarea"));
  assert.ok(reject.includes('placeholder="Комментарий для агента (необязательно)"'));
  assert.ok(reject.includes("Отклонить партию"));
});

test("plan §8: a running batch shows its progress, why it waits and «Остановить» (with its own confirm row); no approve button", () => {
  const running = batchOf({ status: "paused", pausedReason: "per_day", decision: { status: "approved", comment: null, at: "2026-12-15T16:00:00.000Z" }, progress: { takes: 6, done: 2, failed: 1, cancelled: 0, pending: 3, chargedCredits: 20 } });
  const out = card({ batch: running });
  assert.ok(out.includes("на паузе"));
  assert.ok(out.includes("Готово 2 из 6, с ошибкой: 1, потрачено: 20 кредитов"));
  assert.ok(out.includes("На паузе: дневной лимит исчерпан — продолжит завтра"));
  assert.ok(out.includes("Остановить"));
  assert.ok(!out.includes("Одобрить за"));
  const stop = card({ batch: running, confirming: "stop" });
  assert.ok(stop.includes("Остановить партию? Что ещё не отправлено — отменится; что уже отправлено — доделается и будет учтено."));
  assert.ok(stop.includes("Да, остановить"));
});

test("plural forms by hand: 1 кредит, 2 кредита, 21 кредит; English «Approve for 1 credit»; a design batch names its voices", () => {
  assert.ok(card({ batch: batchOf({ quote: { ...batchOf().quote, credits: 1 } }) }).includes("Одобрить за 1 кредит<"));
  assert.ok(card({ batch: batchOf({ quote: { ...batchOf().quote, credits: 2 } }) }).includes("Одобрить за 2 кредита<"));
  assert.ok(card({ batch: batchOf({ quote: { ...batchOf().quote, credits: 21 } }) }).includes("Одобрить за 21 кредит<"));
  assert.ok(card({ batch: batchOf({ quote: { ...batchOf().quote, credits: 1 } }) }, "en").includes("Approve for 1 credit<"));
  const design = card({ batch: batchOf({ kind: "design", quote: { lines: 0, takes: 2, voices: 2, credits: 270, perVoice: [{ name: "Sentry", lines: 0, characters: 120 }, { name: "Kid", lines: 0, characters: 150 }], model: "eleven_ttv_v3", outputFormat: null }, estimateUsd: 0.0216 }) });
  assert.ok(design.includes("Новые голоса"));
  assert.ok(design.includes("2 голоса, по 3 пробы каждого"));
  assert.ok(design.includes("Sentry") && design.includes("Kid"));
  assert.ok(design.includes("270 кредитов ≈ 0,0216 $"));
  assert.ok(design.includes("Модель: eleven_ttv_v3"));
});

test("plan §8: the role's voices with a player per preview from the owner's preview route, the chosen preview marked", () => {
  const out = html(createElement(RoleVoicesList, { voices: [{ voiceId: "vc_gd1", name: "Sentry", description: "a stern young sentry", status: "approved", previews: [{ previewId: "p1" }, { previewId: "p2" }, { previewId: "p3" }], approvedPreviewId: "p2" }] }));
  assert.equal(out.split("<audio").length - 1, 3);
  assert.ok(out.includes('src="/api/gamedesign-voice/voices/vc_gd1/previews/p1"'));
  assert.ok(out.includes("Проба 2 (выбрана)"));
  assert.ok(out.includes("готов"));
});

test("no native browser dialog anywhere in the section (owner's standing UI rule)", async () => {
  const source = await readFile(path.join(process.cwd(), "src/components/gamedesign-voice-section.tsx"), "utf8");
  assert.ok(!/\b(window\.)?(confirm|alert|prompt)\(/.test(source));
});
