import assert from "node:assert/strict";
import test from "node:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { UiLanguage } from "@/lib/ui-text";
import { castingOf, variantOf } from "@/test-support/voice-castings-screen-fixtures";
import { CastingCard, type CastingCardProps } from "./voice-castings-panel";
import { UiTextProvider } from "./ui-text-provider";

// BL-296 (VOICE_CASTING_REVIEW_PLAN.md §3, AC-VC-14): what the owner sees, rendered in Russian. Expected texts come from the plan and
// the requirement («выбрать вариант», «вернуть», a player per variant, the text shown), not from the implementation.

const BASE = "/api/channels/UC_test/voice-castings";

function html(node: ReactNode, language: UiLanguage = "ru"): string {
  const providerProps = { language, source: "chosen" as const, systemLanguage: language, children: node };
  return renderToStaticMarkup(createElement(UiTextProvider, providerProps));
}

function card(props: Partial<CastingCardProps> = {}, language: UiLanguage = "ru"): string {
  return html(
    createElement(CastingCard, {
      casting: castingOf(),
      base: BASE,
      selectedVariantId: null,
      onSelect: () => undefined,
      comment: "",
      onComment: () => undefined,
      onAnswer: () => undefined,
      busy: null,
      locked: false,
      error: null,
      at: (iso: string) => iso.slice(0, 10),
      ...props,
    }),
    language
  );
}

const tagOf = (out: string, testId: string) => new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`).exec(out)?.[0] ?? null;
const count = (out: string, needle: string) => out.split(needle).length - 1;

test("AC-VC-14: a player per variant (controls: play / pause, seek, time) whose source is the owner's audio route; the test lines and notes as text", () => {
  const out = card();
  assert.equal(count(out, "<audio"), 3);
  assert.equal(count(out, " controls"), 3);
  for (const v of ["v1", "v2", "v3"]) assert.ok(out.includes(`src="${BASE}/vc_test/variants/${v}/audio"`), v);
  assert.ok(out.includes('preload="metadata"'));
  assert.ok(out.includes("Прослушать вариант A"));
  assert.ok(out.includes("Пробные реплики"));
  assert.ok(out.includes("Respawn in three… two…\nWait. It swings left-handed."));
  assert.ok(out.includes("warmer, a little older"));
  assert.ok(out.includes("The boy is 12"));
  assert.ok(out.includes("PLAYER-A"));
  assert.ok(out.includes("Nova") && out.includes("Onyx") && out.includes("Sage"));
  assert.ok(out.includes("0:14") && out.includes("0:15") && out.includes("0:16"));
});

test("AC-VC-14: nothing chosen -- «Выбрать A/B/C» on each card, «Отправить выбор» disabled with «Сначала выберите вариант», «Вернуть» disabled without a comment", () => {
  const out = card();
  assert.ok(out.includes("Выбрать A") && out.includes("Выбрать B") && out.includes("Выбрать C"));
  assert.match(tagOf(out, "send-pick") ?? "", / disabled=""/);
  assert.ok(out.includes("Сначала выберите вариант"));
  assert.match(tagOf(out, "send-return") ?? "", / disabled=""/);
  assert.ok(out.includes("Вернуть — ни один не подходит"));
  assert.equal(count(out, 'data-chosen="true"'), 0);
});

test("AC-VC-14: choosing B marks exactly that card (green, «Выбран») and enables «Отправить выбор: вариант B»", () => {
  const out = card({ selectedVariantId: "v2" });
  assert.equal(count(out, 'data-chosen="true"'), 1);
  assert.match(tagOf(out, "variant-v2") ?? "", /data-chosen="true"/);
  assert.match(tagOf(out, "variant-v2") ?? "", /border-emerald-500/);
  assert.ok(out.includes("Выбран B"));
  assert.ok(out.includes('aria-pressed="true"'));
  assert.equal(count(out, 'aria-pressed="false"'), 2);
  assert.ok(out.includes("Отправить выбор: вариант B"));
  assert.doesNotMatch(tagOf(out, "send-pick") ?? "", / disabled=""/);
});

test("AC-VC-14: a comment enables «Вернуть»; a chosen variant whose file changed here cannot be sent and says why", () => {
  assert.doesNotMatch(tagOf(card({ comment: "моложе" }), "send-return") ?? "", / disabled=""/);
  const changed = card({ casting: castingOf({}, [variantOf(0), variantOf(1, { file: "changed" })]), selectedVariantId: "v2" });
  assert.match(tagOf(changed, "send-pick") ?? "", / disabled=""/);
  assert.ok(changed.includes("Файл изменён"));
  assert.ok(changed.includes("Файл выбранного варианта здесь не тот, что прислан"));
  const missing = card({ casting: castingOf({}, [variantOf(0, { file: "missing" }), variantOf(1)]) });
  assert.ok(missing.includes("Нет на этом компьютере"));
});

test("AC-VC-14: a picked casting shows the pick highlighted, the comment and no answer buttons; a returned one shows the comment", () => {
  const picked = card({ casting: castingOf({ status: "picked", pickedVariantId: "v3", comment: "Sage, но медленнее", decidedAt: "2026-12-08T11:00:00.000Z", decidedOn: "Windows" }) });
  assert.match(tagOf(picked, "variant-v3") ?? "", /data-chosen="true"/);
  assert.ok(picked.includes("Ваш выбор"));
  assert.ok(picked.includes("Вы выбрали вариант C"));
  assert.ok(picked.includes("(на Windows)"));
  assert.ok(picked.includes("Sage, но медленнее"));
  assert.equal(tagOf(picked, "send-pick"), null);
  assert.equal(count(picked, "Выбрать "), 0);
  const returned = card({ casting: castingOf({ status: "returned", comment: "Все слишком взрослые", decidedAt: "2026-12-08T11:00:00.000Z" }) });
  assert.ok(returned.includes("Вы вернули все варианты"));
  assert.ok(returned.includes("Все слишком взрослые"));
  assert.equal(count(returned, 'data-chosen="true"'), 0);
});

test("AC-VC-14: a refused answer is shown in the card; a later round shows v<n>; the English screen has its own texts", () => {
  assert.ok(card({ error: "Не удалось отправить ответ: x" }).includes('role="alert"'));
  assert.ok(card({ casting: castingOf({ round: 2 }) }).includes(">v2<"));
  const en = card({ selectedVariantId: "v1" }, "en");
  assert.ok(en.includes("Send pick: variant A"));
  assert.ok(en.includes("Return -- none fits"));
  assert.ok(en.includes("Test lines"));
});

test("AC-VC-09/14: «Вернуть» asks once in the card before sending (a return cannot be undone); «Да, вернуть» sends, «Отмена» goes back", () => {
  let asked: boolean | null = null;
  const answers: string[] = [];
  const closed = card({ comment: "моложе", onConfirmReturn: (v) => void (asked = v) });
  assert.equal(tagOf(closed, "confirm-return"), null);
  assert.equal(asked, null);
  const open = card({ comment: "моложе", confirmingReturn: true, onAnswer: (a) => void answers.push(a) });
  assert.ok(open.includes("Вернуть все варианты Продюсеру с этим комментарием?"));
  assert.ok(open.includes("Да, вернуть") && open.includes("Отмена"));
  assert.match(tagOf(open, "send-return") ?? "", / disabled=""/);
  assert.deepEqual(answers, [], "rendering never sends");
  // Without a comment there is nothing to confirm.
  assert.equal(tagOf(card({ comment: " ", confirmingReturn: true }), "confirm-return"), null);
});

test("review fix 5: the blocked-pick hint says which: the chosen file is missing here, or it is not the one sent", () => {
  const missing = card({ casting: castingOf({}, [variantOf(0, { file: "missing" }), variantOf(1)]), selectedVariantId: "v1" });
  assert.ok(missing.includes("Файла выбранного варианта ещё нет на этом компьютере"));
  assert.ok(!missing.includes("здесь не тот, что прислан"));
  const changed = card({ casting: castingOf({}, [variantOf(0, { file: "changed" }), variantOf(1)]), selectedVariantId: "v1" });
  assert.ok(changed.includes("Файл выбранного варианта здесь не тот, что прислан"));
});

test("review fix 1: a refused answer stays visible on a casting that is no longer pending (answered on the other computer)", () => {
  const out = card({
    casting: castingOf({ status: "picked", pickedVariantId: "v1", decidedAt: "2026-12-08T11:00:00.000Z", decidedOn: "Windows" }),
    error: "На этот кастинг уже есть ответ (возможно, с другого компьютера). Список обновлён.",
  });
  assert.ok(tagOf(out, "casting-error")?.includes('role="alert"'));
  assert.ok(out.includes("На этот кастинг уже есть ответ"));
  assert.ok(out.includes("Вы выбрали вариант A"), "the real outcome is shown next to the error");
  assert.equal(tagOf(card({ casting: castingOf({ status: "withdrawn", decidedAt: "2026-12-08T11:00:00.000Z" }) }), "casting-error"), null);
});
