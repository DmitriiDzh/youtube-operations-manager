> Moved verbatim from SYSTEM_MAP.md §2 on 2026-11-17; index: ../SYSTEM_MAP.md

### 2.9an Публикация из YT Manager: загрузка, календарь, напоминание (BL-182, FO-REQ-0023, ADR 0037, `docs/roadmap/plans/PUBLISHING_PLAN.md`) — **этапы 0–1 IMPLEMENTED, влиты в `dev` 2026-10-13; этап 2 IMPLEMENTED, влит в `dev` 2026-10-13 (`3ad95cc`), первая настоящая загрузка ещё не проводилась; этап 3 впереди**

- **Этап 0 (G1).**
  - Возобновляемая загрузка и `deleteVideoById` в шлюзе записи (`youtube-write-gateway/upload.ts`).
  - Своя дневная корзина квоты `videos.insert` (100 вызовов).
  - Проба G1 (`publishing/g1-probe.ts`, CLI только для разработчика `npm run cli:publishing-g1`).
  - Результат 13.10: загрузки не блокируются. `defaultAudioLanguage` принимается. «AI use» ставится, но API его не отдаёт.
- **Этап 1.**
  - Контент → «Календарь»: месячная сетка, покрытие, пустые дни, без даты и с прошедшей датой.
  - «Запланировано» в «Видео».
  - Напоминание «меньше 7 дней»: значок «Контент» и раздел «Публикации» в колокольчике.
  - Перенос даты приватного запланированного видео (`video-details/publish-at-rule.ts`).
  - `agent_get_publishing_calendar` (Agent API 3.16.0, Producer API 1.7.0).
  - Опрос раз в минуту только локальный. Другие каналы обновляются при загрузке дашборда, если данные старше 6 ч.
- **Этап 2** (`docs/ARCHITECTURE.md` §47.3).
  - Общие теги канала (`channelTags`, FO-MSG-0017 / BL-190): пакет с `tags: []` получает теги канала, с непустыми — только свои (сообщение владельца 2817, вариант «б»); окно подтверждения показывает теги каждой строки и их источник; тег с `<`/`>` в пакете — проблема `tags_angle_brackets`.
  - Дефолты публикации канала: `publishing/settings.ts`, семейство синхронизации `channel-publishing-settings` (документ на
    канал), конфликты в «Слиянии»; «Главная» активного канала (с BL-279; до него Настройки → Каналы, до BL-266 — Контент → «Публикация»), время — `UtcTimeField` (12:00 UTC по умолчанию).
  - Пакеты релизов: `publishing/packages.ts`, `package-scan.ts` (`04 Videos/**/V*_release.json`, проверки по правилам YouTube,
    состояние по `Vn_youtube.json`; обход и чтения — общий `src/lib/workspace-videos/`, BL-187). BL-243 (ADR 0063): состояние
    `deleted_on_youtube` — видео записи помечено синхронизацией удалённым (`removed_on_youtube_at`); `uploaded_unknown` — его нет
    в копии; у каждого пакета `existsOnChannel` и `checkedAt` (время завершённой проверки удалений — `channels.removed_check_at`,
    схема v118).
  - Подтверждение: `upload-approval.ts` (хеш манифеста и показанные настройки, квота: корзина `videos.insert` 100 в день и
    `quota-guard.checkUnits`, другой компьютер — семейство `publishing-uploads`).
  - Загрузка: `upload-runner.ts`, таблица `publishing_uploads` (схема v89, только этот компьютер), цикл раз в 5 с в
    `instrumentation.ts`; примитив `setVideoThumbnail` в шлюзе записи. Порядок (сообщения владельца 3510/3511, FO-REQ-0040 п. 4):
    вставка private без `publishAt` → обработка → превью → плейлист → сверка → только потом дата (с чтением после записи); если
    превью, плейлист или сверка не удались — дата не ставится (`steps.publishAt = "withheld"`), видео остаётся private без даты.
  - API: `/api/channels/[id]/publishing-settings(/conflicts)`, `/publishing/packages(/thumbnail)`, `/publishing/uploads(/[uploadId]/cancel|/move)`.
  - Агенты: `agent_get_publishing_calendar` отдаёт пакеты и загрузки (Agent API 3.17.0, Producer API 1.8.0); у работников каналов и фабрики инструментов загрузки нет.
  - **Управление очередью (BL-239, ADR 0059, `docs/roadmap/plans/UPLOAD_QUEUE_CONTROL_PLAN.md`; `docs/ARCHITECTURE.md` §47.7):** одна очередь этого компьютера на все каналы; queued-строки стартуют по месту (`queue_rank`, схема v117, затем возраст), идущая загрузка не прерывается. `publishing/upload-queue-control.ts` (`createUploadQueueControlCore`): список, перемещение, отмена только `queued`, добавление Продюсером (только при включённом переключателе автозагрузки здесь; та же проверка пакета `checkPackageForQueue`, что у автозагрузки; `queueByProducer`; private, дата только из одобренного слота; одна попытка на версию манифеста, кроме строк, которые Продюсер сам поставил и сам отменил; слот, переставший быть одобренным, снимает дату и у строки Продюсера). Аудит с `by` (producer/owner); `queued_by` у строки. Producer API 1.14.0: `producer_upload_queue_list/_add/_move/_cancel` (producer-only). Владелец: стрелки ↑↓ и место «№ k из n» в списке загрузок (`POST .../uploads/[uploadId]/move`).
  - **Остановка идущей загрузки (BL-244, ADR 0064):** `cancel` очереди — единственная отмена для Продюсера и владельца; останавливает и `uploading`/`paused` до последнего куска одним условным `UPDATE` (`stopPublishingUploadBeforeYoutube`: нет `video_id`, нет `finalChunkSentAt`), который либо опережает отметку последнего куска раннером, либо получает отказ `upload_not_cancellable` (`reason: final_chunk_sent`). Аренда (`claimPublishingUpload`) только у активной строки. Без вызова YouTube (сессия истекает сама). Producer API 1.18.0; в Web UI «Остановить загрузку» с подтверждением.
  - **Автоматическая загрузка private (BL-209, ADR 0046, `docs/roadmap/plans/AUTO_PRIVATE_UPLOAD_PLAN.md`; `docs/ARCHITECTURE.md` §47.5):** переключатель `autoPrivateUploadEnabled` (`app_settings`, по умолчанию выключен, на этом компьютере, на карточке Live writes; ставится только через `/api/settings`). `publishing/auto-upload.ts`, свой цикл раз в 5 мин в `instrumentation.ts`: готовый пакет с `sha256` в манифесте, размер и SHA-256 видео совпадают (хеш — только при совпавшем размере, кеш по хешу манифеста, размеру и mtime), не занят здесь и другим компьютером, для этой версии манифеста здесь ещё нет ни одной строки загрузки (автоматической или ручной, любой статус) → `upload-approval.ts` `queueAutomatic` (те же проверки, что у одобрения; без даты, private). Схема v103: `publishing_uploads.automatic`. Строка помечена «автоматически»; `agent_get_publishing_calendar` — `automatic`, `progressPercent`, `finishedAt` (Agent API 3.20.0, Producer API 1.10.0). Инструментов агентов нет. Включать только на одном компьютере; перед новой сессией раннер заново сверяет SHA-256 видео (`video_hash_mismatch`).
  - **Свой пакет владельца (BL-192, `docs/roadmap/plans/NEW_RELEASE_PACKAGE_PLAN.md`) — влито в `dev` (`c16be6c`):** «Новый пакет» в «Публикации». `publishing/package-composer.ts` перечисляет папки `04 Videos/<месяц>/<ММДД Vn>` с видео; из выбранной папки берёт видео, `Thumbnail_*`, название и описание из `*Title_Description*.txt` (строки `TITLE` / `DESCRIPTION`), размер, длительность ffprobe и базовые языки канала; показывает проверки пакета; сохраняет `Vn_release.json` (атомарно, только внутри реальной `04 Videos`, `createdBy: "owner"`). Замена — только пока ролик не загружен и не в очереди здесь или на другом компьютере (то же правило, что у одобрения). Маршруты `GET .../publishing/package-folders`, `POST .../publishing/package-draft`, `POST .../publishing/package`. На YouTube ничего не уходит; новых инструментов агентов нет.

- **BL-235 одно покрытие дней публикации (сообщения владельца 3806/3807, ветка `feature/bl-235-coverage`; `docs/ARCHITECTURE.md` §47.6):**
  - Общий модуль `src/lib/publishing-coverage/` (§M, без модулей-фич): день (дата в поясе канала) `covered` — видео опубликовано
    (публичное), запланировано или «время прошло, ещё не синхронизировано» (меньше 24 ч) на этот день и у него все отслеживаемые переводы (правило «Языков», `shared-language-baseline.missingTrackedLanguages`);
    `missing_translations` — видео есть, переводов не хватает; `gap` — нет (просроченное ≥ 24 ч, без даты, по ссылке, запись эфира приложения, эфир не закрывают). `asOf` —
    последняя синхронизация канала. Правило видео календаря перенесено сюда (`rules.ts`).
  - Пояс канала: пояс его последнего плана недели, иначе пояс владельца, иначе UTC (`src/composition/publishing-coverage.ts`).
  - «Календарь»: клетки — дни канала, пустые дни и жёлтые «без всех переводов» — из покрытия; напоминание, значок и колокольчик: due =
    закрыто подряд меньше 7 дней. «План недели»: строка «Закрыто N из 7 · без видео · без переводов» (одобрения не меняются).
  - MCP (только чтение): `factory_publishing_coverage` (Factory API 1.39.0), `agent_publishing_coverage` (Agent API 4.13.0);
    `agent_get_publishing_calendar` — `coverage.due`, `gapDates`, `missingTranslationDates` по тому же правилу (Producer API 1.13.0).
    Пояс канала кешируется на 5 мин.

### 2.9bc «Собрать неделю»: сборка недели фабрики из Web UI (BL-231, FO-REQ-0046, `docs/roadmap/plans/WEEKLY_BUILD_BUTTON_PLAN.md`, ADR 0055) — **IMPLEMENTED на ветке `feature/bl-231-build-week-button`, не влито; приёмка — после перевода каналов на пакет 2.5.42**

- **Модуль `src/lib/weekly-build/`** (§M; только `channel-workspaces` и `local-path-validation`): запускает запускатор канала
  `<рабочая папка>/06 Workflows/factory_launch.py` (`check`, `13 status --json`, `auto --dry-run --json`, `start … auto [--wake]
  --json`, `stop`, `go`) Python этого компьютера через `execFile` без оболочки, с минимальным окружением (`host.ts`), и читает JSON.
  Перед каждым запуском: запускатор — файл внутри папки, пакет ≥ 2.5.42 в `factory.json`, `check` прошёл (кэш 5 мин). Своих
  записей нет; план в Manager по-прежнему присылает работник канала (`13 push`).
- **Настройка:** путь к Python — `app_settings.weekly_build_settings` (`/api/weekly-build/settings`); пусто — обычные папки, потом PATH.
- **Маршруты владельца** `/api/channels/[channelId]/weekly-build` (GET), `/dry-run`, `/start`, `/stop` (POST); MCP-инструмента нет
  (`no-agent.test.ts`). Ошибки: `weekly_build_unavailable` (409, `details.code`), `weekly_build_job_running` (409), `weekly_build_failed` (502).
- **Web (до BL-267; карточка `weekly-build-card.tsx` удалена на ревью BL-267, её заменила «Собрать неделю по шаблону» —
  `weekly-template-build-card.tsx`; маршруты ниже остались):** карточка «Сборка недели» над планом: календарь
  дат (завтра … +28, только отмеченные; `auto --dates`, перед запуском всегда пробный прогон, отказ фабрики `bad_dates` →
  `weekly_build_bad_dates` 422 с причиной по дате), «Собрать N дней» → подтверждение с пробным прогоном, ход и «Стоп», таблица слотов с проблемами, «Нужна упаковка» →
  «Разбудить агента» (`auto --wake`). Задача отсоединена запускатором: перезапуск сервера её не останавливает.
- **Риск:** RISK-138.

### 2.9bf Удаление локального mp4 после загрузки (BL-238, FO-REQ-0051, ADR 0058, этап 1 — новые загрузки) — **IMPLEMENTED на ветке `feature/fo-req-0051-local-video-cleanup`, не влито**

- **Модуль:** `src/lib/local-video-cleanup/` (§M: его никто не импортирует; строки загрузок и ротаций читает через `db.ts`). Единственный код, который удаляет файл релиза канала.
- **Что удаляется:** только `04 Videos/<MM> <EnglishMonth>/<MMDD> V<n>/V<n> <канал>.mp4` самой загрузки (`allowlist.ts`, имя канала — папка без номера). Каждый компонент проверяется `lstat`: без symlink, папки до конца, в конце обычный файл. Больше ничего (папки сборки чистит сам бандл).
- **Когда:** цикл в `instrumentation.ts`: через 3 мин после старта, затем раз в 30 мин; ждёт при блокировке операции и в режиме восстановления. Берутся загрузки этого компьютера `done`, закончившиеся после включения переключателя (`enabledAt`).
  - Сначала локальные проверки: путь; файл; размер = загруженному; нет в ротации эфира и в активной загрузке.
  - Затем `videos.list status,processingDetails,fileDetails,contentDetails` (1 ед. на 50 видео, read gateway `getVideosCleanupState`): обработано; публичное или private с `publishAt`; `fileDetails.fileSize` = локальному (иначе длительность ffprobe ±2 с).
  - Затем sha256 из пакета, если он есть.
- **Удаление:** метка `….mp4.deleted.json` (`deleted-video/1`, контракт Оператора) пишется через tmp + fsync + rename, затем перечитывается; только после этого unlink. Перед unlink повторно проверяются allowlist, dev/inode/размер и метка.
- **Журнал:** «ждёт» не пишется и проверяется снова. «Отказ» и «удалён» пишутся один раз на загрузку в `local_video_cleanup_log` (v116, device-local) и строкой в `99 Data Exchange/From YTM/cleanup-log.csv`.
- **Переключатель:** `app_settings.local_video_cleanup_settings`, на канал и компьютер, по умолчанию вкл. (сообщение владельца 3900: с первой проверки, старые загрузки не трогаются; «выкл.» владельца сохраняется), не синхронизируется. UI: карточка на «Главной» активного канала (с BL-279; до него Настройки → Каналы, до BL-266 — Контент → Публикация; `LocalVideoCleanupCard`, своя `FeatureErrorBoundary`): переключатель с подтверждением, освобождено ГБ, ожидают, последние удаления/отказы. Маршрут `GET/PUT /api/channels/[channelId]/local-video-cleanup`; MCP-инструмента нет.
- **Не в этом этапе:** очистка старых видео кнопкой владельца, предпросмотр `factory_cleanup_preview`, видео, загруженные не через YT Manager (вариант Б).

### 2.9bl Проверка владельцем итогового пакета (BL-257, owner msgs 4514/4516/4519, ADR 0070, `docs/roadmap/plans/PACKAGE_REVIEW_PLAN.md`) — **IMPLEMENTED на ветке** `feature/bl-257-package-review` (ждёт ревью и разрешения на мердж)

- **Модуль:** `src/lib/package-reviews/` (§M: без других фич, Google и сети; пакеты канала и их файлы даёт слой композиции
  `src/composition/package-reviews.ts` из скана `publishing`). Решающее — ПОСЛЕДНЕЕ решение владельца по SHA-256 манифеста (до загрузки
  можно передумать); одобрение покрывает манифест и SHA-256 файла обложки; отказ без `sha256` видео в манифесте и если mp4 этого
  компьютера не совпадает с ним. Возврат — только с комментарием.
- **Хранение:** семейство синхронизации `package_reviews` (документ Automerge на канал, `<данные приложения>/package-reviews-doc`,
  подпапка Syncthing `package-reviews`): переключатель `required` и решения. Нет документа — ворот нет; документ не читается — всё ждёт.
  Схема БД не меняется.
- **Ворота:** `publishing/package-scan.ts` (порт `ownerReview`, читается раз за скан): неотправленный пакет без других проблем получает
  `owner_review_pending` / `owner_review_returned` и становится `not_ready` для плана недели, автозагрузки, `producer_upload_queue_add` и
  одобрения загрузки. Канал без ворот сканируется как раньше. Исключение «tried»: одобренный манифест, чьи строки загрузки все отменены без
  `video_id` и созданы до одобрения, автозагрузка берёт снова (только пока ворота включены). Загрузчик перед стартом строки в очереди
  проверяет ревью снова: не покрытая одобрением строка отменяется `owner_review_withdrawn` до первого байта. Порядок решений — `seq`
  документа, затем время (RISK-154). При выключенных воротах вкладка ничего не считает ждущим.
- **Владелец:** маршруты `/api/channels/[channelId]/package-reviews` (+ `/decision`, `/video`, `/thumbnail` — HTTP Range, браузер владельца,
  в т.ч. телефон через удалённый доступ). Вкладка Медиа → «Видео на проверку» (`/media/packages`, `src/components/package-reviews-panel.tsx`):
  переключатель, плеер, обложка, тексты, языки, слот, «Одобрить»/«Вернуть» в диалоге; на телефоне — липкая панель действий. Решение
  сбрасывает кэш пакетов плана; слот плана пишет «ждёт вашей проверки в Медиа» / «возвращено: …». Ждущие видео (то же число, что
  `view().waiting`; канал без ворот — 0 без скана) — `GET /api/package-review-alerts` (по каждому подключённому каналу, обработчик в
  `package-reviews/handlers.ts`): бейдж «Медиа» в меню для активного канала, запись колокольчика «N видео ждут проверки» → `/media/packages`
  для остальных (`src/components/package-review-alerts.ts`, как раскадровки; исправление 2026-11-24).
- **Агенты:** только читают коды проблем (Producer API 1.21.0, Agent API 4.19.0, Factory API 1.46.0); файл пробуждения Продюсера
  `REVIEW-DECISION-package-<video>-<decisionId>.md`. Ни один MCP-путь не решает и не переключает (`package-reviews/boundaries.test.ts`).
  Это не писатель YouTube.
- **Комментарии по времени (owner TG 4817, AC-TC-01..09) — IMPLEMENTED на ветке** `feature/video-review-timed-comments`: экран на общем
  `MediaVideoPlayer` (крупно, звук, без автозапуска и петли, `preload="metadata"`, во весь экран) + `package-review-workspace.tsx`; клик в
  поле ставит паузу и берёт момент, комментарий — флажок на шкале и строка списка (правка, удаление). Черновик — на сервере, локально
  (таблица `package_review_drafts`, схема 126, маршрут `…/package-reviews/draft`); уходит одной пачкой с «Одобрить»/«Вернуть»
  (`timedComments` решения). Одобрение может нести общий комментарий — замечания на будущее (owner TG 4836), в т.ч. «Одобрить ещё раз с замечаниями» для одобренного видео. Агенты: раздел «Timed comments» и строка «Notes: Одобрено с замечаниями на будущее» в файле пробуждения, `reviewTimedComments`, `reviewComment` + `reviewCommentKind` (returned / returned_timed / approved_notes) пакета слота плана
  (Factory 1.56.0, Agent 4.29.0, Producer 1.32.0). Замечания (owner TG 4846): каждый комментарий — замечание с id, живущее между
  версиями пакета (канал + код видео); фабрика отвечает полем `reviewReplies` нового манифеста, владелец принимает («Исправлено,
  принимаю») или уточняет — уходит со следующим решением; агенты читают раздел «Issues» и `reviewIssues`. Скорости 0.25–3×,
  ← → 5 с, пробел, < > (TG 4844/4856).

### 2.9bn Шаблон недели вместо одобрения слотов (BL-267, PRD-REQ-0195 A, ADR 0073, `docs/roadmap/plans/WEEK_TEMPLATE_PLAN.md`) — **IMPLEMENTED на ветке** `feature/bl-267-week-template` (ждёт ревью, текст §F у владельца, разрешения на мердж)

- **Шаблон:** `publishing-plans/template.ts` (`week-template/1`: дни `mon..sun`, `kind long|short`, `hours?`, `publishTimeUtc`;
  `horizonWeeks`, `displayTimeZone` только для показа), хранение в семействе `publishing_plans` — карты `templateVersions` (неизменяемые
  версии) и `templateDecisions` (решения владельца), не в генезисе, чтение через конфликт первой записи. «В силе» — новейшее решение
  владельца approved/withdrawn с совпадающим хэшем; иначе нет (fail closed). Службы `template-services.ts`: правка владельца (версия +
  одобрение одним изменением), принять/отклонить, снять — только Web UI; предложение — Продюсер.
- **Сопоставление:** UTC-день и точная минута; short ≤ 180 с, `hours` ±10 %, S-код длиннее 180 с — неясный вид; одна позиция = первый
  созданный слот этого вида (O4), long и short раздельно.
- **Правило даты** (`slotDecisions`, `source: template | owner`): совпал + упаковка готова/загружена + медиа одобрено (на канале с
  проверкой; сведения о медиа — порт `progress`, `publishing-plan-progress` по правилу `package-reviews`); явная дата — один слот.
  Привязка к медиа (`approvalNamesUpload`, `fingerprintCovers`). `approvalStage` и замена (`replacesSlotId`) больше ничего не решают.
  Соцсети (`socialSlotStates`) следуют тому же датированию (O10).
- **Показ слота по шаблону** (owner TG 2756): `slotViewOf` после расчёта `dating` ставит `approval: "approved_by_template"` вместо
  `needs_approval`, когда `dating.source === "template"` и `dating.state` — `dated` или `will_date` (`foreign_date` и `released`
  сохраняют прежнее значение; чужая дата остаётся на YouTube до явного переноса); `approved` — только явная дата владельца. Ворота не меняются: решения
  загрузки читают `dating.source`, все правила `approval === "approved"` (решения, отзыв, удаление, `unlocked`, дубли) как были.
  Экран: «По шаблону · загрузится сам», без кнопки одобрения и без «на YouTube: …» (`datedByTemplate`). Factory 1.57.0, Agent 4.30.0,
  Producer 1.38.0.
- **Своя дата** (`publishing/plan-schedule.ts`): автоматический проход не двигает и не снимает дату, поставленную не этим компьютером
  (`planSync.result: foreign_date`); явный перенос (`explicitPrecheck` / `explicitMove`, тот же `change()` в явном режиме) — может.
- **Перенос** (`publishing-plans` `move()`): владелец (маршрут `/publishing-plans/move`) и Продюсер (`producer_publishing_plan_move_slot`)
  — куда угодно, id сохраняется, одно изменение `moveSlot`, `movedFrom`; дата на YouTube пишется сразу через порт `moveYoutube`
  (`src/composition/publishing-plan-moves.ts` → `publishing.createPlanMoveYoutubeCore`); первую дату не даёт.
- **Экран:** «План» (Неделя | Месяц | Шаблон недели, `week-template-editor.tsx`, `week-template-model.ts`), «Календарь» убран,
  «Собрать неделю по шаблону» (`weekly-template-build-card.tsx`, `composition/weekly-build-template.ts`, weekly-build `startByTemplate` /
  `collectTemplateBuild`, файл `05 Docs/publishing/week-template.json`).
- **Контракты:** Factory 1.52.0 (`factory_publishing_template_get`), Agent 4.23.0 (`agent_publishing_template_get`), Producer 1.25.0
  (`producer_week_template_get` / `_propose`, `producer_publishing_plan_get` / `_list` / `_move_slot`, разрешение `PLAN_MOVE`).

### 2.9bm Ворота только по медиа и правка упаковки после загрузки (BL-265, PRD-REQ-0195 B, ADR 0072, `docs/roadmap/plans/MEDIA_GATE_PLAN.md`) — **IMPLEMENTED на ветке** `feature/bl-265-media-gate` (ждёт ревью и разрешения на мердж)

- **Ворота по медиа:** решение владельца (`package-reviews/model.ts`, `standingDecision`) покрывает mp4 — `videoSha256` + `videoSizeBytes`
  манифеста под кодом видео или его алиасом перекодировки BL-263 (порт `recodeAliases` из `video-projects`, только в композиции и
  `publishing/index.ts`); решение до BL-265 покрывает свой манифест (двойное чтение, без миграции). Один порядок для обоих видов.
  Обложка больше не часть одобрения. Новый вид `packaging_comment` (комментарий к упаковке) ворот не меняет и будит Продюсера.
  Перекодировка копирует только решение до BL-265; решение по mp4 идёт за алиасом без копии.
- **Только жёсткие пределы:** `packageChecks` → блокирующие `problems` и `warnings` (главы, тестовые обложки); `ScannedPackage.warnings`,
  календарь/план (Agent 4.22.0, Factory 1.51.0, Producer 1.24.0).
- **Очередь:** строка `queued` с замороженным `videoSha256` (теперь у каждой новой строки, и у одобрений владельца) берёт перепаковку
  только упаковки (`upload-runner.ts` `takeRepackage`: один раз читаемый манифест, тот же канал/видео/слот/mp4, без блокирующих проблем,
  ворота) — `steps.repackaged`, аудит `publishing.upload_package_refreshed`; другой mp4 → `media_changed`, другой слот →
  `package_slot_changed`, нечитаемый манифест ждёт до 10 мин. «Tried» — по ключу медиа (`triedKeysOf`).
- **Правка упаковки после загрузки:** `publishing/package-metadata.ts` (без нового писателя: `video-details.applyFieldsUpdate`) —
  название/описание/теги из текущего манифеста, тройная проверка, отказ при незавершённой загрузке; маршрут
  `/api/channels/[channelId]/publishing/package-metadata`, кнопки на строке загруженного пакета («План» → «⋯» → пакеты, и на карточке слота; до BL-266 — «Ролики и релизы»)
  (`package-packaging-actions.tsx`), инструмент Продюсера `producer_video_metadata_update` (конфликт — отказ). В `video-details`: Live writes
  прямо перед записью, `channelId` в снимке, `verifyUnchanged`, правило описания в сверке.
- **Переводы упаковки после загрузки (owner TG 4839/4842, ADR 0072 поправка 1):** `publishing/package-localizations.ts`
  (`createPackageLocalizationsCore`; без нового писателя: общий `shared-video-localizations`, source `package_localizations`) —
  переводы из текущего `localizations` манифеста, тройная проверка по языку и полю, любой конфликт — отказ всего вызова (и владельцу),
  язык по умолчанию видео не пишется, лишние языки видео сохраняются; общие ворота с правкой упаковки (`findUploadedPackage` /
  `readUploadedVideo`). Тот же маршрут и инструмент с `localizations: true`; кнопка «Переводы упаковки» в `package-packaging-actions.tsx`.

### 2.9bp Плейлисты из релиз-пакета (владелец, TG 4858/4859, поправка ADR 0051 от 2026-11-24) — **IMPLEMENTED**

- **Пакет:** `yt-release-package/2` — поле `playlists` (0–10 id по шаблону настроек `PLAYLIST_ID_PATTERN`, без повторов; v1 с полем —
  `field_invalid`), `packages.ts parsePlaylists`; строка загрузки замораживает список (`approved-package.ts`, `changedPackageFields`).
- **Шаг плейлиста** (`upload-runner.ts`): `playlistTargets` — плейлист настроек, затем плейлисты пакета, без дублей; по одному за
  проход (проверка канала перед каждой записью). Для плейлиста пакета — чтение владельца (`reads.playlistChannel`, `getPlaylistForUpdate`,
  1 ед.; нет читателя — `ownership_unchecked`), затем проверка наличия (`playlistContainsVideo`, 1 ед., вместо полного обхода), отметка
  `adding` до вставки, `inserted` после ответа 200, `sent_unknown` после неоднозначной ошибки (только перечитывание, без второй
  вставки; не появилось — `unknown_outcome`); чтение обратно до READ_BACK_RETRIES повторов. Отказ чтения/записи закрывает только текущий
  плейлист (причина по фазе), следующий проход берёт следующий. `steps.playlists`, аудит
  `publishing.upload_playlist`; `steps.playlist` — по-прежнему только плейлист настроек.
- **Правило даты:** неудачный плейлист настроек держит дату (как раньше, `plan-schedule.checksPassed` не менялся), но ответ 200 на его
  вставку считается добавлением: не подтверждённое чтением — `added_unverified` (заметка, не ошибка); неудачный плейлист пакета дату не
  держит, но строка `done` получает `step_failed` и заметку. Бюджет квоты: плейлист настроек 52 ед. (было 51), +53 ед. на плейлист пакета
  (`PACKAGE_PLAYLIST_UNITS`).
- **Чтение Продюсера:** `producer_video_playlists` (Producer 1.33.0), модуль `src/lib/video-playlist-membership/` (кэш 10 мин, refresh не чаще
  раза в минуту, кэш старше результата шага плейлиста загрузки не используется) +
  `publishing.listUploadPlaylistRecords` через композицию (`session-deps.ts`).

### 2.9br Настройки публикации канала: защита, исправление категории, проверка Продюсера, перенос на «Главную» (BL-279, owner TG 4963/4964, ADR 0072 поправка 2) — **IMPLEMENTED на ветке** `feature/channel-publishing-defaults` (ждёт ревью и разрешения на мердж)

- **Причина:** строка загрузки замораживает настройки публикации канала (`settingsJson`); канал, который их ни разу не сохранял, получал
  `DEFAULT_PUBLISHING_SETTINGS` (категория Music, субтитры выключены) — так ушли все ролики WWE.
- **Защита:** `upload-approval.ts` `queue()` (одобрение владельца, автозагрузка, добавление Продюсером) отказывает
  `publishing_settings_not_saved`, пока у канала нет ни одного сохранённого поля (`publishingSettingsSaved` = `view.saved.length > 0`, не
  «файл документа есть»). Автозагрузка останавливает только этот канал на тик. Строки, поставленные до сборки, не перепроверяются
  (RISK-160). Панель настроек: бейдж «Не сохранены», предупреждение, первая запись шлёт все поля («Подтвердить и сохранить»).
- **Исправление категории:** `publishing/package-category.ts` (`createPackageCategoryCore`; без нового писателя:
  `video-details.applyFieldsUpdate` с `{ categoryId }`) — только ролики, загруженные пакетом канала (запись загрузки в скане), только
  сохранённая `categoryId` (иначе `publishing_settings_not_saved` / при конфликте `publishing_settings_changed`); привязанные владельцем ролики (BL-221, `youtube.linked`) не входят; ролик с языком аудио `zxx` пропускается (`audio_language_zxx`); `expectedCategoryId` обязателен и Продюсеру; dry run «было → станет»
  (пакетное чтение `getVideosPublishingFields`), запись по одному ролику под `withPackageVideoLock`, сверка нетронутых полей и языков
  переводов, аудит `source: package_category`; первая ошибка останавливает прогон. Маршрут владельца
  `/api/channels/[channelId]/publishing/category-fix`, карточка `channel-category-fix-card.tsx`; инструмент Продюсера
  `producer_video_category_fix` (METADATA_WRITE).
- **Проверка Продюсера:** `publishing/video-publishing-check.ts` (`createVideoPublishingCheckCore`) → `producer_video_publishing_check`
  (READ, Producer 1.35.0): categoryId, языки, лицензия, selfDeclaredMadeForKids, embeddable, containsSyntheticMedia, платное размещение и
  (по `captions: true`) дорожки субтитров против настроек канала и пакета; новый ребёнок чтения не нужен — функция
  `getVideosPublishingFields` в `youtube-read-gateway/data-api.ts` (50 id за вызов).
- **Перенос:** настройки публикации и очистка локальных копий активного канала — на «Главной» (раздел «Настройки канала», вместе с
  карточкой категории), в «Настройки → Каналы» осталась ссылка-указатель; ссылки «⋯» на «Плане» ведут на `/home#…`.

### 2.9bv Сверка изменений между версиями видео на проверке (BL-281, owner TG 5304/5308/5311, ADR 0078, `docs/roadmap/plans/REVIEW_CHANGES_PLAN.md`) — **этапы 1–4 IMPLEMENTED на ветке** `feature/bl-281-review-changes` (не в dev)

- **Что есть:** отпечатки mp4 и фоновое задание, которое их снимает и сравнивает с базой; удержание пакета до комментариев агента
  (коды в скане, экран владельца его не показывает); проверка для агентов (этап 3); список изменений на экране владельца (этап 4).
- **`src/lib/ffmpeg-host/stream.ts` (`runToolStream`):** долгий запуск ffmpeg с stdout потоком и обратным давлением; низкий
  приоритет (`taskpolicy -b` на Mac, `os.setPriority` в других системах), отмена, таймауты простоя и общий, хвост stderr без
  путей (заменяются на `<redacted>`), дочерний процесс убивается при выходе сервера. `runTool` остаётся путём коротких проб.
- **`src/lib/media-fingerprints/` (общий лист, §M; без проверок, пакетов, каналов и БД — `boundaries.test.ts`):** формат v1 —
  картинка 64×36 в оттенках серого (усреднение по площади) на частоте исходника, не выше 30 кадров/с; звук моно 8 кГц, 12
  логарифмических полос 100–3800 Гц, окно 100 мс каждые 25 мс, пол −60 дБ (байт = 0,5 дБ). Файл `<sha256>.fp1` (gzip: заголовок,
  звук, затем потоком картинка). `extractFingerprint` — два прохода через `runToolStream` (звук в памяти ≈ 1,7 МБ/ч, картинка сразу
  в gzip), аппаратное декодирование только на Mac. `compareFingerprints` (чистая): голосование хэшей 8×8 каждые 0,5 с → кандидаты
  сдвига; шаг 100 мс; кадр совпадает, если ни один пиксель не отличается больше чем на 12 уровней (±1 кадр или между соседними
  кадрами), звук — средняя разница полос ≤ 3,5 дБ при лучшем из ±100 мс; два пути Витерби (картинка и звук отдельно), начало от
  сдвига 0; каждый скачок сдвига — изменение времени, расширенное на отрезок, где подходят оба сдвига (срез в неподвижной тишине);
  обрезанный конец — изменение времени в конце; куски < 0,3 с отбрасываются, ближе 1 с — сливаются. Разная частота кадров или
  формат — `unavailable` (`frame_rate_differs` / `format_differs`).
- **Схема v131:** `media_fingerprints` (индекс по SHA-256 mp4: состояние queued/running/ready/failed, попытки, файл, длительность,
  частота, `last_seen_at`), `media_fingerprint_sources` (какой mp4 и какую упаковку указывал манифест при первом взгляде — база для
  будущей сверки упаковки), `review_change_diffs` (кэш сравнений по паре sha; заполняется с этапа 2). Все три — только на этом
  компьютере, не данные YouTube API. Тела — файлы в `<app data>/media-fingerprints/` (`AppPaths.mediaFingerprintsDir`).
- **Задание (`src/composition/review-changes.ts`, проводка `review-changes-production.ts`):** на каналах с включённой проверкой
  владельцем каждый не загруженный пакет, указавший `sha256` и размер mp4: запись источника и снимка упаковки → отметка файла
  (BL-277) → SHA-256 самим заданием (только если совпал с указанным) → извлечение во временный файл → отметка снова; результат
  сохраняется, только если отметка не изменилась (иначе отбрасывается и повторяется). Файл моложе 2 с ждёт; файл с чужим хэшем не
  хэшируется повторно до смены отметки. Одно извлечение за раз на компьютер (флаг процесса и файл-замок `.extracting` с pid),
  сбой — `failed` с кодом, не больше 3 попыток с интервалом 30 мин; строка `running` от умершего процесса снова в очереди при
  первом тике. Решение владельца (`afterChange` в `src/composition/package-reviews.ts`) ставит канал первым и будит задание через 5 с.
- **Цикл:** `src/instrumentation.ts`, только в продакшн-сервере (`next dev` видео не декодирует): первый тик через 3 мин, затем
  каждые 2 мин; ждёт при импорте/миграции и в режиме восстановления; по SIGTERM прерывает ffmpeg.
- **Замеры (Mac mini M4, файл на T9, 927 с 1080p30, загрузка ~8):** извлечение ≈ 80 с на файл при обычном приоритете (≈ 5,2 мин
  на час видео; с `taskpolicy -b`, как работает задание, — 122–135 с, ≈ 8–9 мин на час), SHA-256 ≈ 2 с на 904 МБ (файл в кэше), сравнение пары ≈ 1,2 с (часовая синтетическая пара ≈ 6 с), файл
  отпечатка ≈ 4,3 МБ (≈ 17 МБ на час). Реальная пара V31 `1e2 → 1f` — те же два места, что в спайке; перекодирование `1f`
  другим кодеком — 0 изменений.
- **Этап 2 — поле манифеста `reviewChanges`** (v2, дополнительное; скан передаёт его как есть, никогда не проблема пакета):
  записи `{ fromSeconds, toSeconds, areas ⊂ picture|sound|on_screen_text|subtitles|timing, text 1–2000 без управляющих символов,
  issueIds? }` и `{ areas: ["packaging"], fields ⊂ title|description|tags|thumbnail|localizations|captions|chapters, text }`, не
  больше 200. `package-reviews/review-changes.ts`: строгое чтение (для покрытия; битая запись ничего не покрывает и названа с
  причиной) и мягкое (для показа).
- **Правило покрытия (чистое):** сегмент покрыт, если каждый его вид закрывает правильная запись, «плотная» относительно него (не длиннее
  сегмента + 10 с или ≥ 25 % её отрезка — найденные изменения, точка времени = 1 с; ревью BL-281 вместо «≤ 30 с»; повтор одного
  текста в нескольких записях инструмент проверки называет `text_repeated`), перекрывающая его с запасом ±1 с, с подходящей областью (картинка ←
  picture/on_screen_text/subtitles, звук ← sound, время ← timing/picture/sound). Разница упаковки (снимки
  `media_fingerprint_sources` манифеста решения и текущего; обложка по sha, субтитры по языку и sha, неизвестный sha — не разница)
  покрыта записью `packaging` с этим полем (`chapters` закрывает description). `reviewReplies` не покрывают.
- **Удержание (`reviewGateWithChanges`, ADR 0078 §1–§2):** только вместо `owner_review_pending` — база = последнее одобрение или
  возврат по видео (код или псевдоним перекодировки), его mp4 из решения или из снимка манифеста. Нет решения — первая проверка;
  тот же mp4 — без удержания; базы нет здесь, сравнение не удалось, частоты кадров разные или 60 мин с первой встречи mp4 —
  «сверка недоступна», без удержания. Иначе `owner_review_changes_checking` (идёт сравнение или ещё нет снимка переписанного
  манифеста) или `owner_review_changes_uncommented` `{ uncovered, segments }`. Оба — `not_ready` везде, где `owner_review_pending`
  (план, автозагрузка, добавление Продюсером, одобрение загрузки, перепроверка раннера — отмена `owner_review_withdrawn`). Входы —
  только сохранённые строки (`readReviewChangesInputs`), скан не сравнивает; ошибка чтения — без удержания. Экран владельца не
  показывает удержанный пакет (не в списке, не в `waiting`, колокольчике и значке Медиа; по ключу, даже при других проблемах) и
  отказывает в одобрении и возврате (`package_review_changes_held`); комментарий к упаковке разрешён. Файлов пробуждения нет.
- **Задание, этап 2:** после извлечения — шаг сравнения: для ждущего пакета, чья база отличается от его mp4 и оба сняты,
  `compareFingerprintFiles` в рабочем потоке (`media-fingerprints/off-thread.ts`, вход `compare-worker.mjs` запускает исходники
  модуля из `src/` рабочей папки сервера), до 5 пар за проход; хранится детерминированный ответ (сегменты или
  `frame_rate_differs`, файл не того видео — `compare_failed`); сбой потока, таймаут или нечитаемый файл — до 3 попыток в процессе,
  затем ничего не записывается (удержание отвечает по пределу 60 мин). После записи сбрасывается кэш пакетов плана.
- **Чистка (план §5.2):** mp4 хранится, пока его называет ждущий пакет канала с проверкой или он база такого пакета (оба
  обновляют `last_seen_at` каждый проход), и ещё 30 дней; потом удаляются файл, строка и сравнения с ним; снимки манифестов
  старше срока — когда у их mp4 нет строки индекса; файлы без строки — тоже. Только после прохода, прочитавшего все каналы с проверкой, не чаще раза в 6 ч.
- **Этап 4 — экран владельца (AC-RC-29/30):** `GET /api/channels/[id]/package-reviews` отдаёт у каждого не загруженного пакета
  `reviewChanges` — чистая `reviewChangesViewOf` (`package-reviews/review-changes-view.ts`) из того же состояния, что удержание
  (считается один раз, только сохранённые строки, без новых вызовов): `first_review`; `unavailable` с причиной (записи агента
  показаны без отметки — сравнения не было); `ready` — строки по записям агента (`e<индекс строгого чтения>`: ✅ под записью
  найдено изменение, ❔ не найдено), защитная ⚠️-строка для непокрытого сегмента, полосы найденного, строки упаковки (было → стало
  для заголовка, добавленные/убранные теги, языки переводов и субтитров; старая обложка не хранится — показывается новая), число
  битых записей; `null` — проверка выключена, решение стоит, или пакет удержан. Сбой — «сверка недоступна», список не ломается.
  Экран (`src/components/package-review-changes.tsx`, модель `package-review-changes-model.ts`): строка состояния («Изменения: N,
  все прокомментированы» / «Сверка недоступна: …» / «Первая проверка — сравнивать не с чем» / «Изменений, кроме ответов на
  замечания, нет»), строки Δ1… по времени (клик — переход с паузой), «Упаковка тоже изменилась» без таймкодов; на шкале плеера
  бирюзовые флаги Δ (❔ — пунктир, ⚠️ — красный) и полосы найденного; под плеером «← Предыдущее» / «Следующее изменение →»
  (клавиши N / P по физической клавише, `playerKeyAction` `changeKeys`) и «Только изменения» (каждое изменение ±2 с, остальное
  пропускается, после последнего — пауза); на свёрнутой карточке — число изменений или «не сверено». Тексты en/ru.
- **Этап 3 — проверка для агентов (только чтение, ADR 0078 §6):** `factory_review_changes_check`, `agent_review_changes_check` (тот
  же инструмент, свой канал) и `producer_review_changes_check` — одно ядро `src/composition/review-changes-check.ts`
  (`createReviewChangesCheck`, проводка `createProductionReviewChangesCheck` в `review-changes-production.ts`). Вход `{ channelId,
  video, changes? }`; черновик `changes` (до 200 записей) проверяется вместо списка манифеста только для этого ответа. Ответ:
  состояние (`not_required | uploaded | first_review | same_media | no_baseline | checking | ready | unavailable` с причиной),
  найденные места `s1…` с покрытием, отличия упаковки, разбор каждой записи (ошибки, «плотная», ❔), счётчики и `held` — ответ
  ворот по манифесту на диске (черновик его не меняет, AC-RC-26). Сравнение берётся из `review_change_diffs` по паре sha, покрытие
  считается при каждом вызове; ничего не извлекается и не пишется, при `checking` будится задание. Ответ только о байтах
  манифеста: mp4 в папке пакета с другим размером или хэшем — `unavailable` / `file_differs_from_manifest` (хэш хранится по отметке
  файла). Ошибки: `CHANNEL_NOT_ACTIVE`, `review_changes_video_not_found`, `package_no_workspace`, `package_workspace_unavailable`,
  `validation_failed`.
- **Этап 3 — ожидание:** цель `review_changes` у `factory_wait` / `agent_wait` / `producer_wait` (id — код видео, `channelId`
  обязателен, опрос 15 с; `src/composition/wait-targets.ts` `reviewChangesOutcome`): `checking` — идёт; `ready`, `first_review`,
  `same_media` — `succeeded`; `no_baseline`, `unavailable` — `failed`; `uploaded`, `not_required` — сразу `not_in_review`.
- **Этап 3 — пакет недельного плана:** `reviewChanges { state: uncommented | checking | covered | unavailable, reason?, segments,
  uncoveredSegments, packagingDifferences, uncoveredPackaging }` — только пока пакет не загружен и на проверке из-за смены mp4
  (`publishing-plan-progress` `mediaReviewReaderOf` → `reviewChangesSummaryOf`; строки читаются раз на канал через publishing
  `reviewChangesInputsFor`, тот же вход, что у ворот); в отпечаток слота не входит.
