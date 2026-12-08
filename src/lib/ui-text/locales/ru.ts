// BL-152: the Russian interface text. Translated by meaning, not word for word (owner, msg 2032, Q3). Each area is typed
// against its English area, so a missing or extra key fails the build.
//
// Glossary -- one translation per term, everywhere:
//   Batch → пакет · Change Set → набор изменений · Live writes → запись в YouTube · Merge (tab) → Слияние ·
//   Servers → Серверы · Media (the section) → Медиа · Research → Исследования · Decisions → Решения · Reach → охват ·
//   Session → сессия · Job → задание · Workflow template → шаблон процесса · Device sync → синхронизация компьютеров ·
//   AI Localization → ИИ-перевод · Watchlist → список наблюдения · Change drafts → черновики изменений ·
//   Privacy (YouTube's own words) → Открытый доступ / Доступ по ссылке / Ограниченный доступ; private (in running text) → «ограниченный доступ» (e.g. «видео с ограниченным доступом») ·
//   Default language → язык по умолчанию · AI connections → Подключения к ИИ · Market intelligence → сбор рыночных данных ·
//   Device → компьютер · Dashboard (opening the app) → приложение («при открытии приложения») · Issue a token → выдать ·
//   Settings (the section, in running text) → «в Настройках»; tab names in quotes are never declined («на вкладке «Сессии»»). Product and service names stay as they are: YouTube, Google Cloud, MCP, CLI, API,
//   RunPod, Syncthing, Factory Operator, Operations Manager.
import type { UiTextKey } from "./en";
import { analytics } from "./ru/analytics";
import { analyticsLabels } from "./ru/analyticsLabels";
import { batches } from "./ru/batches";
import { common } from "./ru/common";
import { content } from "./ru/content";
import { decisions } from "./ru/decisions";
import { errors } from "./ru/errors";
import { languages } from "./ru/languages";
import { liveStreams } from "./ru/liveStreams";
import { media } from "./ru/media";
import { merge } from "./ru/merge";
import { production } from "./ru/production";
import { research } from "./ru/research";
import { researchData } from "./ru/researchData";
import { settings } from "./ru/settings";
import { settingsCards } from "./ru/settingsCards";
import { shell } from "./ru/shell";
import { storyboards } from "./ru/storyboards";
import { musicLibrary } from "./ru/musicLibrary";
import { weeklyBuild } from "./ru/weeklyBuild";
import { weekTemplate } from "./ru/weekTemplate";
import { speech } from "./ru/speech";
import { diskGuard } from "./ru/diskGuard";
import { localVideoCleanup } from "./ru/localVideoCleanup";
import { clipReviews } from "./ru/clipReviews";
import { imageReviews } from "./ru/imageReviews";
import { scriptReviews } from "./ru/scriptReviews";
import { voiceCastings } from "./ru/voiceCastings";
import { episodes } from "./ru/episodes";
import { packageReviews } from "./ru/packageReviews";
import { remoteAccess } from "./ru/remoteAccess";
import { social } from "./ru/social";
import { vidiq } from "./ru/vidiq";

export const ruAreas = { common, shell, settings, production, media, languages, batches, decisions, research, researchData, analytics, content, merge, settingsCards, errors, analyticsLabels, liveStreams, storyboards, musicLibrary, weeklyBuild, weekTemplate, speech, diskGuard, localVideoCleanup, clipReviews, imageReviews, scriptReviews, voiceCastings, episodes, packageReviews, remoteAccess, social, vidiq } as const;

export const ru: Record<UiTextKey, string> = { ...common, ...shell, ...settings, ...production, ...media, ...languages, ...batches, ...decisions, ...research, ...researchData, ...analytics, ...content, ...merge, ...settingsCards, ...errors, ...analyticsLabels, ...liveStreams, ...storyboards, ...musicLibrary, ...weeklyBuild, ...weekTemplate, ...speech, ...diskGuard, ...localVideoCleanup, ...clipReviews, ...imageReviews, ...scriptReviews, ...voiceCastings, ...episodes, ...packageReviews, ...remoteAccess, ...social, ...vidiq };
