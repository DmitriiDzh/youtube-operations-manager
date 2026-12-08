> Index: ../SYSTEM_MAP.md

### 2.9bt Исследование через vidIQ: шлюз, ключ, учёт кредитов и бюджет (BL-278, ADR 0077, `docs/roadmap/plans/VIDIQ_INTEGRATION_PLAN.md`) — **этап 1 IMPLEMENTED (влит в `dev` cb2812fd); этапы 2–3 IMPLEMENTED на ветке `feature/vidiq-stage2-3`, не влиты**

- **Шлюз `src/lib/vidiq-gateway/`** (единственный путь к MCP-серверу vidIQ `https://mcp.vidiq.com/mcp`, ключ API в `Authorization:
  Bearer`, без OAuth): `client.ts` (на каждую операцию свежий SDK `Client` + `StreamableHTTPClientTransport`, одна операция за раз на
  процесс через очередь на `globalThis`, 60 с), `contract.ts` (18 разрешённых инструментов, закреплённые цены и TTL, входные схемы из
  датированных фикстур через `pinned-fixture.ts`: `fixtures/tools-list.2026-11-26.json` плюс записи, перезакреплённые позже,
  каждая дословно из живого списка своей даты — `tools-list-update.2026-12-09.json`: `vidiq_channel_search`, `channelType` стал
  массивом; правила аргументов), `index.ts` (барабан: `createVidiqGateway`,
  `getVidiqGateway`). Перед отправкой: инструмент в списке (`vidiq_tool_not_allowed`), только свойства закреплённой схемы
  (`vidiq_args_invalid`), канонические id каналов и видео (`vidiq_canonical_id_required`), `userGoal` вырезается; затем сверка с живым
  `tools/list` (держится час, перечитывается один раз перед отказом): `vidiq_tool_missing`, `vidiq_schema_drift`, `vidiq_cost_changed`,
  `vidiq_annotation_drift` (исключение — `vidiq_comment_insights`). Ошибки транспорта — фиксированные сообщения
  (`vidiq_key_invalid`, `vidiq_rate_limited`, `vidiq_unavailable`, `vidiq_outcome_unknown`, `vidiq_answered_error` — vidIQ ответил
  на вызов ошибкой HTTP 4xx или JSON-RPC, `vidiq_result_too_large` > 256 КБ). «Отправлено» (`requestSent`) бывает только у
  `tools/call`: сбой бесплатного `tools/list` — «ничего не списано». Отправляется ровно то, что прошло сверку (`callChecked`).
  Счётчик трафика `vidiq_api`. Адрес — константа; подмена только на loopback (тесты). JSON Schema — через публичный экспорт SDK
  `@modelcontextprotocol/sdk/validation/ajv` (ajv 8 из SDK). Ответ, в котором встретился бы ключ, очищается от него.
- **Модуль `src/lib/vidiq-research/`** (`contracts`/`schemas`/`services`/`adapters`/`index`, единственный пользователь шлюза):
  выключатель `vidiq_enabled`, бюджет `vidiq_monthly_budget_credits` (по умолчанию 150, 0–100 000) и снимок баланса
  `vidiq_balance_snapshot` (привязан к версии ключа) и время подтверждения переплат `vidiq_overcharge_ack_at` в `app_settings`
  (локально для компьютера). Порядок вызова под одной блокировкой
  процесса: выключатель → ключ → проверки без сети (и id задания из своего журнала) → сверка с живым списком и переплата →
  заявленная цена → бюджет периода (`vidiq_budget_exhausted`) и баланс аккаунта (`vidiq_insufficient_credits`, перечитывается, если
  старше 10 мин) → строка `pending` → вызов → `_credits.used` и итог → бесплатное чтение баланса. Период — цикл vidIQ
  (`renewableResetsAt`), без снимка — календарный месяц UTC. Повторов нет. Фоновой работы нет. ADR 0077 поправка 1: переплата
  блокирует инструмент, пока владелец не нажмёт «Разблокировать» в карточке (ConfirmDialog; строки журнала остаются и считаются,
  новая переплата блокирует снова); ошибка, на которую vidIQ ответил, — `failed` по заявленной цене, 0 только если баланс после
  вызова совпал со снимком до него (таймаут так не пересчитывается); строки `pending` старше 15 мин (процесс прервался посреди
  вызова) становятся `unknown` при чтении статуса или следующем вызове.
- **Ключ:** слот device-secrets `vidiq` (подсказка — последние 4 символа), хранится только на Маке; вводится и с других устройств владельца
  через удалённый доступ (сессия по паролю, тот же origin; ADR 0077 поправка 2, TG 5157), сохраняется только после бесплатной проверки `vidiq_balance`; первое проверенное сохранение включает
  модуль, удаление ключа выключает и стирает снимок. В файл переноса облачных ключей не входит (owner TG 4961).
- **Журнал `vidiq_ledger`** (schema v127): время, вызывающий (`owner`/`producer`), инструмент, SHA-256 канонических аргументов,
  заявленная цена, `credits_used`, итог (`pending | ok | cache_hit | refused | failed | unknown | job_pending`), код ошибки, id задания,
  баланс после; 90 дней; только этот компьютер; `not_api_data`.
- **Маршруты** `src/app/api/vidiq/*` (сессия Web): `GET /api/vidiq`, `PUT`/`DELETE /api/vidiq/key`, `PATCH /api/vidiq/settings`,
  `POST /api/vidiq/balance`, `POST /api/vidiq/check`, `POST /api/vidiq/overcharge-ack`. **Карточка** «vidIQ» в Настройки → Облачные API (`vidiq-settings.tsx`,
  свой `FeatureErrorBoundary`): ключ (`MaskedSecretInput`), выключатель, статус, «Проверить подключение», баланс с «Обновить»,
  бюджет, 20 последних строк журнала, список заблокированных переплатой инструментов с «Разблокировать». Тексты — область `vidiq` во всех языках.
- **Этап 2 — кэш (schema v128, `vidiq_cache`):** ключ — SHA-256 инструмента и канонического JSON аргументов (`userGoal` и пустые
  значения отброшены), TTL по инструменту из фикстуры (24 ч / 7 дней), не больше 30 дней (CHECK в таблице, `fetched_at`/`expires_at`
  в секундах). Свежий ответ отдаётся на шаге 4 за 0 кредитов со строкой `cache_hit` — до сверки дрейфа, `maxCredits` и бюджета (ничего
  не отправляется); `refresh: true` пропускает кэш. Ответ с `isError`, баланс и `job_poll` не кэшируются; хранится тело ответа без
  `_credits` и `_meta`. Просроченные строки удаляются при записи и общим проходом удержания (`non_authorized`, часы `fetched_at`,
  чистка бэкапов); только этот компьютер; не входит в research-export. Одинаковые вызовы последовательны под блокировкой процесса:
  второй получает ответ из кэша (неудачный первый ничего не кэширует; `refresh` не объединяется).
- **Этап 2 — задания:** начатое `vidiq_comment_insights` оставляет заглушку в кэше под ключом по id задания (`result_json` NULL,
  инструмент и канонические аргументы начального вызова) — она никогда не отдаётся как ответ и не затирает кэшированный ответ того же
  вызова (он остаётся, пока новое задание не завершится). Тот же вызов без `refresh`, пока задание идёт (в пределах TTL), отвечает этим
  заданием за 0 кредитов (`cache_hit`). Опрос `vidiq_job_poll` разрешён для `job_pending` и для строки `failed` (коды
  `vidiq_job_failed`/`vidiq_job_expired`), пока возврат не пришёл; опрос уже завершённого задания — `vidiq_job_completed`.
  `completed` кладёт `result` задания в кэш под начальный вызов и помечает строку `ok`; `failed`/`expired` — `failed`; `refunded: true`
  при любом статусе и статус `refunded` — 0 кредитов. Бесплатный вызов бюджет не отклоняет даже при перерасходе; сбой записи в кэш
  не теряет ответ.
- **Этап 2 — инструменты Продюсера** (Producer API 1.37.0, `PRODUCER_VIDIQ_TOOLS`, `producer-only`): `producer_vidiq_tools` (бесплатно:
  правило цены, закреплённая схема без `userGoal`, TTL, состояние дрейфа), `producer_vidiq_call` (разрешение `VIDIQ_RESEARCH`;
  `{ tool, args?, refresh?, maxCredits? }`; `maxCredits` проверяется после заявленной цены и до бюджета —
  `vidiq_max_credits_exceeded`; ответ — конверт `{ source: "vidIQ (third-party estimate)", tool, cached, fetchedAt, creditsSpent,
  isError, balance, budget, job?, data }`), `producer_vidiq_balance` (бесплатно: снимок, бюджет, 20 последних строк Продюсера). Сессия
  Продюсера подключает модуль динамическим импортом при первом вызове (`producer-mcp-endpoint/session-deps.ts` — единственный файл вне
  модуля и его маршрутов, который его импортирует). Каждый вызов — в `producer_call_log` и в журнале vidIQ. В список наблюдения
  Продюсер отправляет канал существующим `producer_propose { kind: "watchlist.add" }` (владелец одобряет в Web UI). Ответы vidIQ —
  недоверенный сторонний текст (RISK-162).
- **Этап 3 — подвкладка «vidIQ» в Исследованиях** (`research-vidiq-panel.tsx`, `research-vidiq-model.ts`, свой `FeatureErrorBoundary`;
  кнопка скрыта, пока модуль выключен; адрес `/research/vidiq` при выключенном модуле ведёт в «Каналы»): отдельные формы для
  `channel_search`, `similar_channels`, `outliers`, `keyword_research`, общая форма для остальных — по закреплённым схемам
  (`GET /api/vidiq/tools`); цена и «из кэша» до нажатия (`POST /api/vidiq/preview`: без сети и без строки журнала; пока задание того же вызова идёт — 0 кредитов и «задание уже выполняется — повтор бесплатный», та же функция поиска, что и в вызове); вызов
  `POST /api/vidiq/call` от имени `owner` (ставится в модуле; тело с `caller` отклоняется). Результаты — таблица под меткой «Оценка
  vidIQ (сторонние данные)», отдельно от собственных данных YTM; строка канала — «Добавить в список наблюдения» (обязательная
  причина, ConfirmDialog) через существующий `POST /api/market-intelligence/channels` (`addToWatchlist`, `createdVia: web_ui`).
  Логические значения формы — `ToggleSwitch` с видимой подписью. Тексты — область `vidiq` (ключи `vidiqResearch.*`) на en и ru.
