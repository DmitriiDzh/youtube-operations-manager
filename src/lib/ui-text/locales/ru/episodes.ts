import type { episodes as en } from "../en/episodes";

// BL-297 (ADR 0082, EPISODE_PAGE_PLAN.md §4): Медиа → «Эпизоды» -- эпизоды сериала и семь согласований каждого; этап открывает свою
// проверку только по этому эпизоду.
export const episodes: Record<keyof typeof en, string> = {
  "episodes.title": "Эпизоды",
  "episodes.help": "Строка — эпизод сериала и семь его согласований. Нажмите на этап, чтобы открыть его проверку только по этому эпизоду.",
  "episodes.refresh": "Обновить",
  "episodes.loadFailed": "Не удалось загрузить эпизоды.",
  "episodes.empty": "Пока ни одна проверка не привязана к эпизоду. Когда Продюсер пришлёт для эпизода сценарий, кадры, клипы, кастинг или пакет, он появится здесь.",
  "episodes.unavailableNote": "Часть проверок сейчас не прочитать — их этапы помечены «недоступно».",
  "episodes.pair": "Раскадровка → аниматик: одно согласование",
  "episodes.stage.script": "Сценарий",
  "episodes.stage.storyboard": "Раскадровка",
  "episodes.stage.animatic": "Аниматик",
  "episodes.stage.design": "Персонажи и фоны",
  "episodes.stage.casting": "Голоса",
  "episodes.stage.animation_test": "Тесты анимации",
  "episodes.stage.package": "Финал и пакет",
  "episodes.status.none": "нет материалов",
  "episodes.status.pending": "ждёт",
  "episodes.status.approved": "одобрено",
  "episodes.status.returned": "возвращено",
  "episodes.status.unavailable": "недоступно",
  "episodes.counts": "{approved} из {total} одобрено",
  "episodes.chipLabel": "{episode}, этап {number} «{stage}»: {status}. Открыть проверку",
  "episodes.filter.label": "Эпизод {episode} · {stage}",
  "episodes.filter.empty": "по этому эпизоду здесь пока ничего нет",
  "episodes.filter.clear": "Показать все",
};
