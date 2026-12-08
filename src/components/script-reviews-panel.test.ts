import assert from "node:assert/strict";
import test from "node:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { OwnerScriptReviewView } from "@/lib/script-reviews/contracts";
import type { UiLanguage } from "@/lib/ui-text";
import { episodeOf, reviewOf, shotOf } from "@/test-support/script-reviews-screen-fixtures";
import { ScriptReviewScreen, ShotList, type Confirming } from "./script-reviews-panel";
import { CARDS, CH, cardOf, harness } from "@/test-support/script-reviews-harness";
import { sceneGroupsOf, shotStatusOf } from "./script-reviews-model";
import { UiTextProvider } from "./ui-text-provider";

// BL-295 (SCRIPT_SHOT_REVIEW_PLAN.md §4, AC-SR-03/06/07/11/16/20/26/28/29; the owner-confirmed shape relayed by the Producer
// 2026-12-08): what the owner sees, rendered in Russian. Expected texts come from the plan and the brief («кадра нет», «Все кадры»,
// «Одобрить сцену», «≈», «Действие»), not from the implementation.

const BASE = "/api/channels/UC_test/script-reviews";

function html(node: ReactNode, language: UiLanguage = "ru"): string {
  const providerProps = { language, source: "chosen" as const, systemLanguage: language, children: node };
  return renderToStaticMarkup(createElement(UiTextProvider, providerProps));
}

function screen(review: OwnerScriptReviewView, options: { index?: number; comment?: string; fields?: Record<string, string>; listOpen?: boolean; confirming?: Confirming } = {}): string {
  return html(
    createElement(ScriptReviewScreen, {
      review,
      base: BASE,
      index: options.index ?? 0,
      keysActive: true,
      onMove: () => undefined,
      comment: options.comment ?? "",
      fields: options.fields ?? {},
      onComment: () => undefined,
      onMark: () => undefined,
      onSend: () => undefined,
      busy: false,
      notice: null,
      listOpen: options.listOpen ?? false,
      onListOpen: () => undefined,
      confirming: options.confirming ?? null,
      onConfirming: () => undefined,
    })
  );
}

/** The opening tag of the element with this data-testid (to read its attributes), or null. */
const tagOf = (out: string, testId: string) => new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`).exec(out)?.[0] ?? null;
const count = (out: string, needle: string) => out.split(needle).length - 1;

test("AC-SR-26: the start screen is ONE shot -- its frame, id and text, «Кадр 1 из 516 · SC-01» and the «Все кадры» button; never the list", () => {
  const out = screen(episodeOf(516, 22));
  assert.match(out, /Кадр 1 из 516 · SC-01/);
  assert.match(out, /SC-01\.001/);
  assert.match(out, new RegExp(`<img[^>]*src="${BASE}/scr_test/shots/SC-01\\.001/image\\?v=`));
  assert.match(out, />Все кадры</);
  assert.equal(count(out, 'data-testid="list-row"'), 0);
  assert.equal(count(out, 'data-testid="list-scene"'), 0);
});

test("AC-SR-29: «Все кадры» lists all 516 shots under 22 scene headers with per-scene progress -- no «показаны первые N»", () => {
  const review = episodeOf(516, 22);
  const out = html(createElement(ShotList, { review, base: BASE, groups: sceneGroupsOf(review), current: 0, paragraphs: false, onPick: () => undefined, onClose: () => undefined }));
  assert.equal(count(out, 'data-testid="list-row"'), 516);
  assert.equal(count(out, 'data-testid="list-scene"'), 22);
  assert.match(out, /516 кадров/);
  assert.match(out, /0 из 24/);
  assert.doesNotMatch(out, /первые/);
  // Each row: a lazy mini frame, the shot id, the speaker, the start of the line, the chip.
  assert.match(out, /<img[^>]*loading="lazy"/);
  assert.match(out, /SC-22\.516/);
  assert.match(out, /PLAYER-A/);
  assert.match(out, /line 516/);
  assert.match(out, /не смотрел/);
  // With the list open, the one-shot view is still there behind it (navigation only).
  const both = screen(review, { listOpen: true });
  assert.equal(count(both, 'data-testid="list-row"'), 516);
  assert.match(both, /data-testid="shot-text"/);
});

test("AC-SR-19: «Одобрить сцену» is disabled while any shot of the scene is not «ок», enabled when every one is", () => {
  const mark = (id: string, verdict: "ok" | "return") => shotOf(id, { mark: { shotId: id, verdict, comment: verdict === "return" ? "x" : null, updatedAt: "t" } });
  const partly = screen(reviewOf([mark("SC-01.01", "ok"), shotOf("SC-01.02")]));
  assert.match(tagOf(partly, "approve-scene") ?? "", /disabled=""/);
  assert.match(partly, /SC-01 · 1 из 2 · ок 1 · комментарий 0 · не смотрел 1/);
  const commented = screen(reviewOf([mark("SC-01.01", "ok"), mark("SC-01.02", "return")]));
  assert.match(tagOf(commented, "approve-scene") ?? "", /disabled=""/);
  const all = screen(reviewOf([mark("SC-01.01", "ok"), mark("SC-01.02", "ok")]));
  assert.doesNotMatch(tagOf(all, "approve-scene") ?? "missing", /disabled=""/);
  assert.match(all, />Одобрить сцену</);
  assert.match(all, />Отправить сцену</);
});

test("AC-SR-25c: a carried-over shot shows «ок · из v1» in the shot view and in the list; a scene of only such shots can be approved; «ок» / «вернуть» stay", () => {
  const review = reviewOf([shotOf("SC-01.01", { carriedFromVersion: 1 }), shotOf("SC-01.02", { carriedFromVersion: 2 })]);
  const out = screen(review);
  assert.match(out, />ок · из v1</);
  assert.match(out, /SC-01 · 2 из 2 · ок 2 \(из прошлой версии 2\) · комментарий 0 · не смотрел 0/);
  assert.doesNotMatch(tagOf(out, "approve-scene") ?? "missing", /disabled=""/);
  assert.doesNotMatch(tagOf(out, "mark-ok") ?? "missing", /disabled=""/);
  assert.ok(tagOf(out, "mark-return"), "«вернуть» is there to change the carried mark");
  assert.doesNotMatch(out, /Снять отметку/, "a carried «ок» is not his own mark: nothing to clear");
  const list = html(createElement(ShotList, { review, base: BASE, groups: sceneGroupsOf(review), current: 0, paragraphs: false, onPick: () => undefined, onClose: () => undefined }));
  assert.match(list, />ок · из v1</);
  assert.match(list, />ок · из v2</);
  assert.match(list, /2 из 2/);
});

test("AC-SR-20: a sent scene is read-only -- what was sent is shown, no comment field, no «ок» / «вернуть», no approve or send", () => {
  const sent = shotOf("SC-01.01", { sent: { shotId: "SC-01.01", verdict: "return", comment: "дольше держать кадр", contentHash: "h", imageless: false, start: "0:02", text: "x" } });
  const out = screen(reviewOf([sent, shotOf("SC-01.02", { sent: { shotId: "SC-01.02", verdict: "unseen", comment: null, contentHash: "h", imageless: false, start: null, text: null } })], { "SC-01": "returned" }));
  assert.match(out, /Отправлено: вернуть/);
  assert.match(out, /дольше держать кадр/);
  assert.match(out, /Отправлено: возвращена/);
  assert.equal(tagOf(out, "mark-ok"), null);
  assert.equal(tagOf(out, "mark-return"), null);
  assert.equal(tagOf(out, "approve-scene"), null);
  assert.equal(tagOf(out, "send-scene"), null);
  assert.doesNotMatch(out, /<textarea/);
});

test("AC-SR-24: a scene the Producer withdrew is read-only too", () => {
  const out = screen(reviewOf([shotOf("SC-01.01")], { "SC-01": "withdrawn" }));
  assert.match(out, /Отозвана Продюсером/);
  assert.equal(tagOf(out, "mark-ok"), null);
  assert.doesNotMatch(out, /<textarea/);
});

// BL-295 review fix 1: the review comes from the real module (v1 answered «ок», v2 with the same shots marked, then withdrawn), not a
// fixture typed by hand -- a withdrawn scene shows no carried «ок» and no leftover mark: chips, counts and the progress line agree.
test("review fix 1: a withdrawn v2 whose shots equal a v1 «ок» shows no «ок · из v1», no «ок» count and no carried progress", async () => {
  const h = await harness();
  const ids = ["SC-01.01", "SC-01.02", "SC-02.01"];
  const submit = async () => (await h.service.submit({ channelId: CH, episodeId: "EP-01", source: { kind: "shot_cards", path: CARDS } }, { tokenId: "t" })).review.reviewId;
  await h.writeEpisode(ids.map((id) => cardOf(id)));
  const v1 = await submit();
  await h.service.saveDraft(CH, v1, { stamp: null, marks: ids.map((shotId) => ({ shotId, verdict: "ok" as const })) });
  await h.service.send(CH, v1, { sceneIds: ["SC-01", "SC-02"], approve: true }, "owner");
  h.tick();
  await h.writeEpisode(ids.map((id) => cardOf(id, { start: "0:05" })), CARDS, false);
  const v2 = await submit();
  const waiting = await h.service.ownerGet(CH, v2);
  assert.ok(waiting.shots.every((s) => s.carriedFromVersion === 1), "precondition: while v2 waits each shot carries «ок · из v1»");
  await h.service.saveDraft(CH, v2, { stamp: waiting.draftStamp, marks: [{ shotId: "SC-02.01", verdict: "ok" }] });
  await h.service.withdraw({ channelId: CH, reviewId: v2 });
  const review = await h.service.ownerGet(CH, v2);
  const groups = sceneGroupsOf(review);
  assert.deepEqual(review.shots.map((s) => shotStatusOf(s)), ["unseen", "unseen", "unseen"]);
  assert.deepEqual(groups.map((g) => [g.sceneId, g.status, g.counts]), [
    ["SC-01", "withdrawn", { total: 2, ok: 0, carried: 0, comment: 0, unseen: 2 }],
    ["SC-02", "withdrawn", { total: 1, ok: 0, carried: 0, comment: 0, unseen: 1 }],
  ]);
  const out = screen(review);
  assert.match(out, /SC-01 · 0 из 2 · ок 0 · комментарий 0 · не смотрел 2/);
  assert.doesNotMatch(out, /из прошлой версии|ок · из v1/);
  const list = html(createElement(ShotList, { review, base: BASE, groups, current: 0, paragraphs: false, onPick: () => undefined, onClose: () => undefined }));
  assert.doesNotMatch(list, /ок · из v1/);
  assert.match(list, /0 из 2/);
  assert.match(list, /0 из 1/);
});

test("AC-SR-11: a shot without a frame shows «кадра нет» (no image request) and can still be answered, «ок» on its text included", () => {
  const out = screen(reviewOf([shotOf("SC-01.03", { frame: "none" })]));
  assert.match(out, /Кадра нет/);
  assert.doesNotMatch(out, /<img/);
  assert.doesNotMatch(tagOf(out, "mark-ok") ?? "missing", /disabled=""/);
  assert.match(out, /<textarea/);
});

test("AC-SR-17: a frame changed or missing here is not shown and «ок» is disabled with the reason; «вернуть» stays (with a comment)", () => {
  const changed = screen(reviewOf([shotOf("SC-01.01", { frame: "changed" })]), { comment: "" });
  assert.match(changed, /Кадр изменён/);
  assert.doesNotMatch(changed, /<img/);
  assert.match(tagOf(changed, "mark-ok") ?? "", /disabled=""/);
  const missing = screen(reviewOf([shotOf("SC-01.01", { frame: "missing" })]), { comment: "переделать" });
  assert.match(missing, /Кадра нет на этом компьютере/);
  assert.match(tagOf(missing, "mark-ok") ?? "", /disabled=""/);
  assert.doesNotMatch(tagOf(missing, "mark-return") ?? "missing", /disabled=""/);
});

test("AC-SR-18: «вернуть» is disabled without a comment; «ок» is disabled while the field has text («ок» means no remarks)", () => {
  const empty = screen(reviewOf([shotOf("SC-01.01")]), { comment: "" });
  assert.match(tagOf(empty, "mark-return") ?? "", /disabled=""/);
  assert.doesNotMatch(tagOf(empty, "mark-ok") ?? "missing", /disabled=""/);
  const typed = screen(reviewOf([shotOf("SC-01.01")]), { comment: "убрать прохожего" });
  assert.match(tagOf(typed, "mark-ok") ?? "", /disabled=""/);
  assert.doesNotMatch(tagOf(typed, "mark-return") ?? "missing", /disabled=""/);
  assert.match(typed, /очистите комментарий/);
});

test("AC-SR-03 / AC-SR-06: structured lines show each speaker in bold with kind / delivery labels and the action under «Действие» (the note ignored); «≈» before start and duration", () => {
  const out = screen(
    reviewOf([
      shotOf("SC-07.05", {
        approx: true,
        seconds: 0.7,
        startSeconds: 144,
        startLabel: "≈2:24",
        textMode: "structured",
        speaker: "PLAYER-A",
        lines: [
          { speaker: "PLAYER-A", text: "Держись!", kind: "dialogue", delivery: "кричит" },
          { speaker: "PLAYER-B", text: "…иду", kind: "series", delivery: null },
        ],
        action: "Оба бегут к двери",
        note: "НЕ ПОКАЗЫВАТЬ",
      }),
    ])
  );
  assert.match(out, /<span class="font-bold[^"]*">PLAYER-A<\/span>/);
  assert.match(out, /<span class="font-bold[^"]*">PLAYER-B<\/span>/);
  assert.match(out, />dialogue</);
  assert.match(out, />кричит</);
  assert.match(out, />series</);
  assert.match(out, />Действие</);
  assert.match(out, /Оба бегут к двери/);
  assert.doesNotMatch(out, /НЕ ПОКАЗЫВАТЬ/);
  assert.match(out, /Сцена SC-07 · начало ≈2:24 · ≈0,7 с/);
});

test("AC-SR-03 / AC-SR-28: a note-only card shows the note verbatim as plain text -- tags and stars literal, line breaks kept (pre-wrap), never split into speakers", () => {
  const note = "PLAYER-A: <b>стой</b>\n*звёздочки*\n[action] бежит";
  const out = screen(reviewOf([shotOf("SC-01.01", { textMode: "note", note })]));
  assert.match(out, /whitespace-pre-wrap[^>]*>PLAYER-A: &lt;b&gt;стой&lt;\/b&gt;\n\*звёздочки\*\n\[action\] бежит</);
  assert.doesNotMatch(out, /<b>/);
  assert.doesNotMatch(out, /font-bold[^>]*>PLAYER-A/);
});

test("AC-SR-07: a card with no text shows «без текста»", () => {
  assert.match(screen(reviewOf([shotOf("SC-01.01", { textMode: "none", note: null })])), /без текста/);
});

test("AC-SR-16: YTM's copy changed -> «Файл изменён», no shot, nothing to mark or send", () => {
  const out = screen(reviewOf([], {}, { copy: "changed", shots: [] }));
  assert.match(out, /Файл изменён/);
  assert.equal(tagOf(out, "mark-ok"), null);
  assert.equal(tagOf(out, "approve-scene"), null);
});

test("paragraph mode (plan §4): no frame, «Абзац 2 из 3», one group «Текст»", () => {
  const paragraphs = ["P-001", "P-002", "P-003"].map((id) => shotOf(id, { sceneId: "TEXT", frame: "none", imagePath: null, seconds: null, startSeconds: null, startLabel: null, note: `абзац ${id}` }));
  const out = screen(reviewOf(paragraphs, {}, { kind: "text" }), { index: 1 });
  assert.match(out, /Абзац 2 из 3/);
  assert.match(out, /абзац P-002/);
  assert.match(out, /Текст · 0 из 3/);
  assert.doesNotMatch(out, /data-testid="frame-placeholder"/);
  assert.doesNotMatch(out, /<img/);
});

test("«Отправить сцену» and «Отправить серию» ask inside the page with the counts (never a browser dialog)", () => {
  const review = reviewOf([shotOf("SC-01.01", { mark: { shotId: "SC-01.01", verdict: "ok", comment: null, updatedAt: "t" } }), shotOf("SC-01.02")]);
  assert.match(screen(review, { confirming: { type: "scene", sceneId: "SC-01" } }), /Отправить SC-01 Продюсеру как есть: ок 1 · комментарий 0 · не смотрел 1\?/);
  assert.match(screen(review, { confirming: { type: "series" } }), /Отправить Продюсеру 1 сцену с отметками: ок 1 · комментарий 0 · не смотрел 1\?/);
});

test("AC-SR-31: the screen renders in English too (every key exists in both languages)", () => {
  const out = html(
    createElement(ScriptReviewScreen, {
      review: reviewOf([shotOf("SC-01.01", { frame: "none" })]),
      base: BASE,
      index: 0,
      keysActive: false,
      onMove: () => undefined,
      comment: "",
      onComment: () => undefined,
      onMark: () => undefined,
      onSend: () => undefined,
      busy: false,
      notice: null,
      listOpen: false,
      onListOpen: () => undefined,
      confirming: null,
      onConfirming: () => undefined,
    }),
    "en"
  );
  assert.match(out, /Shot 1 of 1 · SC-01/);
  assert.match(out, /No frame/);
  assert.match(out, /Approve scene/);
});

test("a comment typed but not saved holds «Одобрить сцену», «Отправить сцену» and «Отправить серию», naming the shot (it would be lost at send)", () => {
  const review = reviewOf([shotOf("SC-01.01", { mark: { shotId: "SC-01.01", verdict: "ok", comment: null, updatedAt: "t" } }), shotOf("SC-01.02", { mark: { shotId: "SC-01.02", verdict: "ok", comment: null, updatedAt: "t" } })]);
  const held = screen(review, { fields: { "SC-01.02": "фон темнее" } });
  assert.match(tagOf(held, "approve-scene") ?? "", /disabled=""/);
  assert.match(tagOf(held, "send-scene") ?? "", /disabled=""/);
  assert.match(held, /Несохранённый комментарий: SC-01\.02/);
  assert.doesNotMatch(screen(review, { fields: { "SC-01.02": "фон темнее" }, confirming: { type: "series" } }), /Отправить Продюсеру 1 сцену/);
  const free = screen(review, { fields: { "SC-01.02": "" } });
  assert.doesNotMatch(tagOf(free, "approve-scene") ?? "missing", /disabled=""/);
  assert.equal(tagOf(free, "unsaved-comments"), null);
});
