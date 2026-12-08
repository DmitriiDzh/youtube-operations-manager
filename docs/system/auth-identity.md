> Moved verbatim from SYSTEM_MAP.md §2 on 2026-11-17; index: ../SYSTEM_MAP.md

### 2.1 Authentication / OAuth — **IMPLEMENTED**

- **Ответственность:** Google OAuth (веб-сессия через NextAuth + CLI/MCP через PKCE-loopback или device flow).
- **Файлы:** `src/lib/auth.ts` (`authOptions`, `YOUTUBE_SCOPES`, `buildGoogleLoopbackAuthUrl`, `startGoogleDeviceAuthorization`, `pollGoogleDeviceAuthorizationToken`, `exchangeGoogleAuthCode`, `revokeGoogleToken`), `src/app/api/auth/[...nextauth]/route.ts`.
- **Точки входа:** веб — `getServerSession(authOptions)` в каждом API route handler; CLI — `npm run cli:video-metadata -- auth login [--device]`.
- **Зависимости:** `src/lib/db.ts` (сохранение токенов в `users`).
- **Read/Write:** сама по себе не пишет в YouTube; получает/обновляет OAuth-токены.
- **Важные ограничения безопасности:** access/refresh токены никогда не логируются и не уходят в браузерный JS; хранение — только на сервере/локально.
- **BL-285 (ADR 0067 поправка 4):** `googleProvider(redirectUri?)` в `auth.ts`; без аргумента — прежний провайдер (callback от `NEXTAUTH_URL`). `src/app/api/auth/[...nextauth]/route.ts` для удалённого запроса с действующей парольной сессией вызывает NextAuth с опциями `remoteGoogleAuthOptions` (`src/lib/auth-remote.ts`): redirect_uri Google = `https://<host>.ts.net/api/auth/callback/google` в запросе согласия и в обмене кода, JWT сохраняет `remote` + эпоху, localhost-адреса ответов переписываются; в остальных случаях — прежние `authOptions`.
- **Phase 8, BL-056 (2026-09-22, owner approval, Telegram msg 356):** `YOUTUBE_SCOPES` расширен новым `YOUTUBE_ANALYTICS_READ_SCOPE` (`yt-analytics.readonly`) — read-only доступ к YouTube Analytics API, нужен для Phase 8's Analytics-адаптера (BL-057, ещё не реализован). Не включает `yt-analytics-monetary.readonly` (доходные метрики) — отдельный, не запрошенный и не одобренный scope. **Re-consent не потребовал отдельного механизма**: все три существующих пути входа (`buildGoogleLoopbackAuthUrl`, NextAuth `authOptions`, `startGoogleDeviceAuthorization`) уже безусловно используют `prompt: "select_account consent"`/полный consent на каждом входе — новый scope просто появится на экране согласия при следующем входе любого пользователя. Уже сохранённый токен существующей сессии не получает новый scope автоматически (нужен повторный вход) — это и есть fail-closed поведение: `resolveGoogleCredentials`'s `requiredScopes`-проверка (уже существующая, ничего нового) отклонит вызов Analytics-адаптера с `AUTH_SCOPE_INSUFFICIENT`, пока пользователь не переавторизуется. Реальная переавторизация настоящего Google-аккаунта не выполнялась агентом (не может быть выполнена автоматически) — владелец должен провести её сам.

### 2.2 Credential resolution — **IMPLEMENTED**

- **Ответственность:** превращение `CredentialRef` (`{ userId }` или явные токены) в `ResolvedCredentials` с проверкой достаточности OAuth-скоупов и автообновлением истёкшего access token.
- **Файлы:** `src/lib/video-metadata/adapters/google-auth.ts` (`resolveGoogleCredentials`, используется всеми доменными модулями, включая `channel-sync`), `src/lib/cli-auth/*` (для CLI/MCP: contracts/schemas/services/adapters/index паттерн — `services.ts`, `adapters/active-auth-storage.ts` — файл `data/auth-context.json` с активным локальным пользователем, `contracts.ts` — типизированные коды ошибок `AUTH_*` и доменные типы).
- **Точки входа:** `authResolver.resolve({ credentialRef, requiredScopes })` — вызывается из `services.ts` каждого доменного модуля.
- **Зависимости:** `src/lib/db.ts` (чтение/обновление токенов), `src/lib/auth.ts` (OAuth2-клиент).
- **Read/Write:** может обновлять (refresh) и персистить токены; не пишет в YouTube.
- **Важные ограничения безопасности:** несоответствие требуемых скоупов → `AUTH_SCOPE_INSUFFICIENT`; истёкший токен без refresh token → `AUTH_REFRESH_TOKEN_MISSING`; отсутствие локального пользователя (CLI/MCP) → `AUTH_USER_NOT_FOUND`.

### 2.3 Channel identity / write-context guardrails — **IMPLEMENTED**

- **Ответственность:** единственная реализация проверки `expectedChannelId` — блокирует write-операции, если активный OAuth-канал не совпадает с ожидаемым (fail-closed).
- **Файлы:** `src/lib/write-context/contracts.ts`, `service.ts` (`assertWriteChannel`, `getWriteChannelContext`, `listKnownChannels`, `selectWriteChannel`), `adapters/youtube-api.ts`.
- **Точки входа:** `writeContext.assertWriteChannel({ credentialRef, credentials, expectedChannelId })` — вызывается из `video-metadata/services.ts` (`applyMetadata`) и `playlist-management/services.ts` (create/update/delete/**addVideosToPlaylist/removeVideosFromPlaylist**). **Исправлено 2026-09-26 (независимый аудит тестов):** add/removeVideosToPlaylist раньше вообще не вызывали этот guardrail, в отличие от всех соседних write-методов в том же файле — доступно через Web/CLI/MCP. Оба метода теперь получили ту же проверку принадлежности плейлиста активному каналу (через `getPlaylistForUpdate`), что уже была у update/delete; `expectedChannelId` стал обязательным полем в `playlistAddVideosInputSchema`/`playlistRemoveVideosInputSchema` (было её вообще не было).
- **Зависимости:** `src/lib/db.ts` (`getSelectedChannelId`/`setSelectedChannelId` — персистентный выбор канала).
- **Read/Write:** сам guardrail не пишет в YouTube; используется исключительно перед write-вызовами.
- **Важные ограничения безопасности:** несовпадение → `WRITE_CHANNEL_MISMATCH`; невозможность определить активный канал → `WRITE_CHANNEL_UNRESOLVED`; отсутствие `expectedChannelId` → `WRITE_CHANNEL_REQUIRED`. **`channel-sync` (Phase 2) этот guardrail не использует — синхронизация read-only и не нуждается в проверке канала записи** (см. `docs/ARCHITECTURE.md` §4.3).

### 2.9bx Черновые каналы (BL-287, ADR 0079 Proposed, `docs/roadmap/plans/DRAFT_CHANNEL_PLAN.md`) — **этапы 1–4 IMPLEMENTED на ветке `feature/bl-287-draft-channel`**

- **Что:** идея канала до создания канала на YouTube; id `ytmdraft-<22 base64url>`, никогда не `UC…`.
- **Файлы:** `src/lib/channel-identity/` (`isDraftChannelId`, `assertBoundChannel` → `CHANNEL_NOT_BOUND`, `route-classes.ts`,
  `new-id.ts`), `src/lib/draft-channels/` (создание / переименование / список, `inventory.ts`), семейство
  `src/lib/sync-gateway/draft-channels{,-sync}/`, таблица `draft_channels` (v132, проекция документа), маршруты
  `/api/draft-channels`, `/api/draft-channels/[draftId]`, карточка `src/components/draft-channels-settings.tsx` (Настройки → Каналы).
- **Безопасность:** `write-context.assertWriteChannel` отказывает черновику первым, до живого чтения `mine`; `src/proxy.ts` отказывает
  `/api/channels/<черновик>/…` (409 `CHANNEL_NOT_BOUND`) для любого метода; черновик никогда не строка `channels`.
- **Этап 2 (агенты и папка):** `draft-channels/active.ts` (активные черновики из проекции); `channel-workspaces` принимает активный
  черновик (существующая папка как есть, правило вложенности учитывает папки черновиков, `listDraftWorkspaces` отдельно от
  `listWorkspaces`); `agent-tokens` выдаёт / импортирует / проверяет ключ черновика без Google-владельца, пользователь ключа —
  `ytmdraft-user:<id>` (`channel-identity.draftAgentUserId`), для него `getUserOAuthTokens` всегда null, а писатели `users` отказывают;
  `src/mcp/draft-tools.ts` — списки инструментов, открытых черновику, и шлюз «по умолчанию отказ» (`CHANNEL_NOT_BOUND` до обработчика) в
  обёртках работника канала, Продюсера и Фабрики; `producer_list_channels` / `factory_list_channels` / `channel_list` с `bound`.
  Версии: Agent 4.36.0, Producer 1.42.0, Factory 1.61.0.
- **Этап 3a (вид черновика у владельца):** `users.open_draft_id` (v133) — надстройка над активным каналом: `channel-access.getActiveChannelId`
  = открытый черновик ?? `selected_channel_id`; `assertActiveChannel` принимает черновик и по-прежнему сохранённый выбор (фоновая работа
  реального канала того же пользователя Google не останавливается). Открыть / закрыть: `GET/POST/DELETE /api/draft-channels/open`
  (`draft-channels/open-draft.ts`; только активный черновик, иначе 404 `DRAFT_CHANNEL_NOT_FOUND`); один открытый черновик на компьютер;
  любой вход (смена канала тоже) закрывает его (`auth.ts` jwt). `src/proxy.ts` при открытом черновике отказывает (409 `CHANNEL_NOT_BOUND`)
  каждому маршруту YouTube (`channel-identity.openDraftRouteRefused`: учётные данные сессии, списки и синхронизация канала сессии,
  любой `channels/<не черновой id>/…`, папки производства тоже — исправление ревью 2, `video-metadata`, `decision-engine`, сбор
  «Исследований»). Шапка: пометка «черновик» и «Закрыть
  черновик»; разделы только для YouTube скрыты и по адресу говорят «Не привязан к YouTube»; `channel-info` для черновика не вызывается.
  Переключатель каналов показывает черновики. `channel_editorial_profiles` без внешнего ключа (v133).
- **Этап 3b (проверки владельца на черновике):** proxy открывает черновику папки `package-reviews`, `image-reviews`, `storyboards`,
  `storyboard-settings`, `editorial-profile` (`DRAFT_OPEN_CHANNEL_ROUTES`; каждый маршрут сам проверяет `assertActiveChannel`). Одно правило
  «доступен здесь» — `draft-channels.isChannelAvailableHere` (черновой id — только активный черновик реестра): порты image-reviews,
  storyboards, проверки изменений пакета; `withActiveDraftIds` — семейства `package_reviews`, `image_reviews`, `storyboards`,
  `editorial_profile`, задача отпечатков, писатель Inbox (`reviewNotifyChannels`); значки «ждут» спрашивают открытый черновик
  (`channel-identity.withOpenDraft`). Проверка пакетов: `publishing.channelExpectationsFor` говорит `draft: true` — не применяются
  `no_channel_baseline`, `language_differs`, `audio_language_differs`, причина субтитров `channel_disabled`; проверка владельцем на
  черновике всегда включена (`package-reviews` `gateOf`, переключатель заблокирован, `package_review_required_for_draft`). MCP: открыты
  `producer_image_review_*`, `producer_review_changes_check`, `producer_wait`, `factory_storyboard_*`, `factory_review_changes_check`,
  `factory_wait` и копии `agent_*` у работника.
- **Этап 4 (производство):** через то же `isChannelAvailableHere` — порты clip-reviews, generation-plans, gemini-media,
  elevenlabs-speech, video-projects, video-costs, publishing-plans, ретранслятор media-jobs, маршруты media-generation и запуск GPU-сессии
  фабрики; `channel-workspaces.getWorkspace` для неактивного чернового id отвечает «не настроено» (голоса, музыкальная библиотека,
  сборка недели, выходы заданий); семейства `clip_reviews`, `publishing_plans` перечисляют черновики; открыты все draft-папки маршрутов;
  YouTube-сторона переноса слота (`composition/publishing-plan-moves.ts`) отвечает `CHANNEL_NOT_BOUND`. MCP: инструменты планов, Gemini,
  речи, голосов, GPU-сессий и заданий, номеров и затрат видео, плана и шаблона недели (Фабрика, копии работника, Продюсер), открытый
  инструмент с удалённым/неизвестным черновиком — `CHANNEL_NOT_ACTIVE` (`draft-tools.assertOpenToolDraftActive`). Тики автозагрузки,
  plan-schedule и трансляций явно пропускают черновой id; корень Inbox — по папкам подключённых каналов, а по папкам активных
  черновиков только когда таких нет (`reviewNotifyWorkspaceRoot`, исправление ревью 5). Web UI: «Контент» для черновика — только «План».
- **Исправления ревью (план §7.6):** план не переносится между черновиком и другим каналом (`generation-plans.movePlan`); шлюз чтения
  отказывает id черновика и его агентскому пользователю, `channel-sync` / `video-metadata` — до учётных данных; `creative_assets` без
  внешнего ключа на `channels` (v134); сбой чтения реестра не останавливает списки настоящих каналов (синхронизация, Inbox); проекция
  пропускает испорченные записи пиров; ошибка базы при закрытии черновика на входе не роняет вход.
- **Проверка сценария по кадрам (BL-295, своя ветка):** открыта черновику так же — порт script-reviews через `isChannelAvailableHere`,
  папка маршрутов `script-reviews` (класс `draft`), семейство `script_reviews` через `withActiveDraftIds` (`draft_per_channel`), таблица
  отметок `script_review_drafts` (класс `draft`), MCP `producer_script_review_*`; тесты `draft-channels/script-reviews.production.test.ts`.
- **Кастинг голосов (BL-296, своя ветка):** открыт черновику так же — порт voice-castings через `isChannelAvailableHere`, папка
  маршрутов `voice-castings` (класс `draft`), семейство `voice_castings` через `withActiveDraftIds` (`draft_per_channel`), MCP
  `producer_voice_casting_*`; тесты `mcp/draft-channels-reviews.test.ts`, `draft-channels/reviews.production.test.ts`.
- **Ещё нет:** редактор редакционного профиля черновика (маршрут `ai-localization/profile` — папка YouTube рядом с ИИ-переводом; до
  привязки его никто не читает), исследование и «оценка ниши» (5), удаление (6), привязка (7).

### 2.9bz Продюсер создаёт черновые каналы (BL-290, ADR 0079 Amendment 1 Proposed, `docs/roadmap/plans/PRODUCER_DRAFT_CREATE_PLAN.md`) — **этапы 1–3 IMPLEMENTED на ветке `feature/bl-290-producer-draft-create`**

- **Что (этап 1):** два модуля без поверхности для агентов. `src/lib/agent-token-files/` (лист): папка
  `<home>/.config/yt-factory/tokens` (0700; не симлинк, своя, без прав группы/других — шире 0700 отказ, не исправляется; создаётся
  только после всех отказов, тогда же удаляются свои временные файлы старше 10 минут), имя `<папка>.token` (не `.`, без управляющих символов, ≤ 200 байт,
  не `producer` / `operator` / `hub`), проверка «наш файл» через внедрённый поиск хэша, создание без перезаписи (временный файл +
  `link`), замена «нашего» (повторная проверка хэша прямо перед `rename`); «наш» — ключ этого черновика или оставшийся файл
  удалённого/привязанного черновика; ключ выпускается только черновику, сделанному на этом компьютере по `createdOnDevice` (id
  устройства, не имя хоста); ошибка — только код fs. `src/lib/draft-channel-provisioning/` (оркестратор на портах
  `draft-channels`, `channel-workspaces`, `agent-tokens`, `agent-token-files`): проверка папки (прямо в корне YouTube — общем родителе
  папок подключённых каналов, не симлинк, не `00 …` / `99 …` / `!…`, без вложения в папки любых каналов и активных черновиков),
  поиск существующего черновика (по папке здесь, по имени папки Продюсера, отказ по названию), предел 10, запись → папка → ключ → файл,
  смена ключа; один замок на процесс.
- **Попутно:** запись реестра черновиков получила необязательные `createdBy` / `workspaceFolder` / `language` (`DraftChannel` их
  отдаёт; проекция-таблица их не хранит, схема не менялась); `channel-workspaces.listStoredWorkspaces`, `agent-tokens.findChannelOfHash`;
  `workspaceRootOf` перенесён в `channel-workspaces/root.ts` (review-notify его реэкспортирует); новые коды ошибок `DRAFT_WORKSPACE_*`,
  `DRAFT_TOKEN_*`, `DRAFT_CHANNEL_TITLE_TAKEN`, `DRAFT_CHANNEL_LIMIT`, `DRAFT_CREATE_INCOMPLETE`.
- **Этап 2 (Producer API 1.43.0):** инструменты `producer_draft_channel_create` / `producer_draft_channel_rotate_key` только на
  эндпоинте Продюсера (`producer-only`; канальный и фабричный эндпоинты — «tool not found»; ни CLI, ни Web-маршрута), разрешение
  `DRAFT_CHANNEL_CREATE` и `draftChannelTools` в `producer_get_capabilities`. Проводка: `producer-mcp-endpoint/draft-provisioning.ts`
  (ядра `draft-channels`, `channel-workspaces`, `agent-tokens`; метка ключа `Producer`; `draftChannelHostLabel` — одно определение
  хоста), загружается лениво из `session-deps.ts`; папку ключей передаёт маршрут (`draftChannelTokenFiles`), без неё оба инструмента
  отвечают `target_unavailable`. Шлюз устройства — тот же `assertDeviceAvailableForMutation`. Строка журнала вызовов: `target` = id
  черновика, `details` = `{ workspace, tokenPath, created?, tokenState }`, без ключа. `producer_list_channels`: у черновиков
  `createdBy` / `language` из документа реестра (список черновиков — по-прежнему из таблицы). Неверно сформированный `draftId` больше
  не повторяется в отказе. Контракт — `docs/interfaces.md` «Producer-created draft channels».
- **Этап 3 (Настройки):** в «Настройки → Каналы → Черновые каналы» у черновика Продюсера вторая строка «Создан Продюсером · <компьютер> ·
  <дата>» (без компьютера — «Создан Продюсером · <дата>»; черновики владельца — как раньше «Создан <дата>») и, если Продюсер указал язык,
  «· язык: японский (ja)» (только показ; по умолчанию вопроса 2 плана). Выбор текста — чистая `src/components/draft-channels-settings-model.ts`.
  В поле ключа агента ключ с меткой `Producer` (`PRODUCER_DRAFT_KEY_LABEL` в `agent-tokens/contracts.ts`; ставится при создании и смене
  ключа Продюсером) показан «активен с <дата> · выдан Продюсером». Тексты — ключи en + ru. AC-PD-04: у черновика, созданного
  инструментом, проверка пакета владельцем включена и не выключается (тест в `draft-channel-tools.test.ts`). Документы: ADR 0034
  Amendment 12, строка `docs/WRITE_AUTHORIZATIONS.md`, RISK-167.
- **Ещё нет:** независимая проверка и полная валидация (этап 4); ADR 0079 Amendment 1 принимается при слиянии владельцем.

### 2.15 Configuration / local state — **IMPLEMENTED**

- **Ответственность:** переменные окружения и локальные файлы состояния.
- **Файлы:** `.env.local` (не в репозитории; обязательные `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `NEXTAUTH_URL`, `NEXTAUTH_SECRET`; опциональные `CLI_OAUTH_CALLBACK_PORT`, `YOUTUBE_TRANSCRIPT_PROVIDER`, `METADATA_GENERATOR_MODE`, `METADATA_GENERATOR_RAW_OUTPUT`, и (Phase 6) `AI_CONNECTIONS_ENCRYPTION_KEY` — base64-encoded 32-byte AES-256-GCM key; без неё AI Connections с credential сохранить нельзя, plaintext-фолбэка нет; и (см. §2.9j, не в `dev`) `CLOUD_CONNECTION_ENCRYPTION_KEY` — та же схема, намеренно отдельный ключ от `AI_CONNECTIONS_ENCRYPTION_KEY`, плюс требует добавления `http://localhost:3000/api/cloud-connection/callback` в Authorized redirect URIs OAuth-клиента в Google Cloud Console). **Обновлено (Pre-Release Cross-Platform Persistence, см. §2.16):** `playlist-manager.db`/`auth-context.json`/`backups/` больше не живут в `<repo>/data/` — они находятся в платформо-зависимой app-data директории (`src/lib/platform-paths`, `resolveAppPaths`): Windows — `%APPDATA%\YouTubeOperationsManager\`, macOS — `~/Library/Application Support/YouTubeOperationsManager/`. `<repo>/data/playlist-manager.db` остаётся действительным только как одноразовый источник миграции при первом запуске на новой машине (никогда не изменяется, никогда не удаляется).
- **Важные ограничения безопасности:** `data/*.db`, `data/auth-context.json`, `data/oauth/`, `data/tokens/`, `credentials/`, `.env*` — всё в `.gitignore` (актуально и для legacy-расположения, и для новой app-data директории, которая физически вне репозитория). Секреты никогда не попадают в логи или к AI-провайдеру. AI-connection credential шифруется отдельно от этого — см. §2.9c.

---
