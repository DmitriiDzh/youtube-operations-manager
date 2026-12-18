---
name: agent-factory
description: The coordinator's procedure for building or changing one of the owner's agent systems with ~/AgentFactory and the agent-builder worker — intake, owner questions, one briefed stage at a time, checks, the owner's yes, merge, registry. Use when the owner asks for a new agent system or a change to how an existing one is built or trained. Not for routine fixes inside an accepted system (its own <id>-dev worker).
---

# agent-factory (координатор)

Методика — `~/AgentFactory` (`decisions.md` главнее всего, `docs/process.md`). Строит `agent-builder`, я держу
ворота. Владельцу пишу простыми словами, по одному вопросу, всегда с вариантом по умолчанию.

## 1. Заявка
1. Записать слова владельца с TG id в `~/AgentFactory/systems/<id>/intake.md`.
2. Спросить по одному, с умолчанием («Предлагаю X, если нет возражений»): цель; кто будет с системой говорить и
   где (свой бот / через другую систему / только терминал); что ей нельзя; нужны ли платные инструменты
   (умолчание: нет; если да — только через токен роли YTM MCP, «да» владельца на систему).
3. Новое решение владельца → строка в `~/AgentFactory/decisions.md` с TG id.

## 2. Этап = один запуск agent-builder
Бриф (агент знает только его): система и путь; этап (spec / каркас / evals / книги / передача); что прочесть
(`systems/<id>/` + нужные `docs/`); что уже решено и что исключено; лимиты — ≤100 вызовов, сколько реальных
прогонов evals и `--max-cost-usd`; результат — коммит на `feat/<id>-<этап>` и handoff-записка. Ожидание — фоном,
без опроса. Следующий этап — **новый** запуск, с прошлой handoff-запиской в брифе.

## 3. Проверка результата (сам, не верю отчёту на слово)
- `python3 ~/AgentFactory/bin/af-lint <system-path>` → 0 ошибок.
- `python3 -m unittest discover -s tests` в `~/AgentFactory`, если менялись инструменты.
- Если трогали скиллы: `python3 ~/AgentFactory/bin/af-eval compare <system-path>` → без регресса (exit ≠ 3).
- `git -C <repo> log/diff` ветки: нет трейлеров, нет `library/`, deny не ослаблен, нет чужих путей.
- В `spec.md` к воротам не осталось `[NEEDS CLARIFICATION`.

## 4. Ворота владельца
- spec, 2–3 eval-кейса, приёмка: короткий отчёт (что сделано, главное, что нужно от него) и вопрос «мерджить?».
- Мерж только после явного «да, мерджи» (не «ок»). Нет ответа — ветка ждёт, в `open-items`.

## 5. Мерж и реестр
1. `git -C <repo> merge --no-ff feat/<id>-<этап>` с русским сообщением, без AI-трейлеров; повторить af-lint.
2. На передаче: строка в `~/AgentFactory/registry.md`. До этого — dev-request каждой другой системе на deny новой
   (иначе их af-lint упадёт); только потом мерж строки реестра. Прогнать af-lint по всем системам реестра.
3. Воркер сопровождения `~/.claude/agents/<id>-dev.md`; в settings других систем — `Agent(<id>-dev)` deny.
4. Отчёт владельцу и пинг в Telegram; `open-items` обновить.

## 6. Обучение и правки позже
Новая книга «конспект готов», 3+ отзыва владельца по скиллу, смена модели → предложить владельцу прогон
(стоит токенов), после «да» — этап «книги» agent-builder. Все принципы — в скилл; провал eval → переписать
формулировку, не выбрасывать (TG 5933). Система свои скиллы не правит: только dev-requests.
