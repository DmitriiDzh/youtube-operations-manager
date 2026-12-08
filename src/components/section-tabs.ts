// BL-149 (docs/roadmap/plans/APP_ROUTES_PLAN.md): the sub-tabs of each section that has them, and the address rules, in a
// plain module (no "use client"), so the server pages validate a sub-tab address (a real 404) and the client components
// render the same lists -- one owner for each list. Tab names are BL-152 interface-text keys.

// BL-157 (docs/roadmap/plans/SERVERS_MEDIA_PLAN.md AC-SM-01, FO-REQ-0009 §1–§2): Production is split in two. Servers is the
// shared GPU and model infrastructure -- the same for every channel; Media is what the owner reviews for the ACTIVE channel.
export const SERVERS_TABS = [
  { value: "sessions", labelKey: "tabs.servers.sessions", side: "work" },
  // BL-219 (SERVERS_ANALYTICS_PLAN.md, owner msg 3415 a): what was generated and what it cost, on every computer.
  { value: "analytics", labelKey: "tabs.servers.analytics", side: "work" },
  { value: "models", labelKey: "tabs.servers.models", side: "work" },
  { value: "templates", labelKey: "tabs.servers.templates", side: "work" },
  { value: "setup", labelKey: "tabs.servers.setup", side: "setup" },
] as const;

// BL-184 stage 3 (FO-REQ-0024 §4 A; owner, Telegram msgs 2741/2743): Media's first level is what is reviewed -- music, images,
// storyboards, video. The generation plans and jobs (BL-143: the former «Планы» / «Задания» tabs) are the content of the kind tabs,
// each listing those of its kind; `/media/plans` and `/media/jobs` lead to «Музыка», and a plan's review keeps its address.
export const MEDIA_TABS = [
  { value: "music", labelKey: "tabs.media.music", kind: "audio" },
  { value: "images", labelKey: "tabs.media.images", kind: "image" },
  { value: "storyboards", labelKey: "tabs.media.storyboards", kind: null },
  { value: "video", labelKey: "tabs.media.video", kind: "video" },
  // BL-297 (ADR 0082, EPISODE_PAGE_PLAN.md §4): an animated series' episodes and their 7 approval stages -- shown only for a series
  // channel (`mediaTabsFor`); every other channel's Медиа stays exactly as before.
  { value: "episodes", labelKey: "tabs.media.episodes", kind: null, seriesOnly: true },
  // BL-241 (CLIP_REVIEWS_PLAN.md item 5, owner msgs 4010/4011; moved from Content, owner msg 4025): the Producer's clips for
  // review, approved or returned by the owner.
  // BL-272 (ADR 0076, owner TG 2547 via the Producer): the scenes' master still images for review -- step 1 before the clip (step 2).
  { value: "stills", labelKey: "tabs.media.stills", kind: null },
  // BL-295 (ADR 0080, owner TG 3080/3090 via the Producer): an episode's script read one shot at a time, answered per shot and per scene.
  { value: "script", labelKey: "tabs.media.script", kind: null },
  // BL-296 (ADR 0081, owner TG 5443/5444, stage 5 of the series approvals): a character's candidate voices -- pick one or return them.
  { value: "casting", labelKey: "tabs.media.casting", kind: null },
  { value: "clips", labelKey: "tabs.media.clips", kind: null },
  // BL-257 (ADR 0070, owner msgs 4514/4516): the channel's final release packages, approved or returned by the owner before upload.
  { value: "packages", labelKey: "tabs.media.review", kind: null },
] as const;

/** BL-297 (D4): Медиа's tabs for this channel -- «Эпизоды» only for a series (a review of it names an episode). */
export function mediaTabsFor(series: boolean): ReadonlyArray<(typeof MEDIA_TABS)[number]> {
  return MEDIA_TABS.filter((tab) => series || !("seriesOnly" in tab && tab.seriesOnly));
}

/** Where `/media` and the former Plans / Jobs addresses lead. */
export const MEDIA_DEFAULT_TAB = "music";

export const RESEARCH_TABS = [
  { value: "inbox", labelKey: "tabs.research.inbox" },
  { value: "channels", labelKey: "tabs.research.channels" },
  { value: "videos", labelKey: "tabs.research.videos" },
  { value: "discover", labelKey: "tabs.research.discover" },
  { value: "topics", labelKey: "tabs.research.topics" },
  // BL-278 stage 3 (VIDIQ_INTEGRATION_PLAN.md §5 stage 3): vidIQ research for the owner; the button is hidden while the module is off.
  { value: "vidiq", labelKey: "tabs.research.vidiq" },
] as const;

// BL-176 (LIVE_STREAMS_PLAN.md §3.12): Content gets sub-tabs -- today's videos list and the channel's live stream.
// BL-182 (PUBLISHING_PLAN.md §2 stage 1): «Календарь» -- the publishing calendar and the coverage reminder; stage 2: «Публикация»
// -- the channel's publishing defaults and its release packages. BL-266 (owner TG 4730/4732): «Публикация» («Ролики и релизы») is gone --
// «План» carries its videos without a slot, the upload queue and the packages; its settings are in Settings → Channels.
export const CONTENT_TABS = [
  { value: "videos", labelKey: "tabs.content.videos" },
  // BL-225 (WEEKLY_PUBLISHING_PLAN.md stage 1 item 6, owner msg 3534): the week's publishing plan, approved by the owner.
  // BL-267 (owner msg 4572, ADR 0073 §7): «План» (Неделя | Месяц | Шаблон недели); «Календарь» is its «Месяц» view now.
  { value: "week-plan", labelKey: "tabs.content.weekPlan" },
  { value: "streams", labelKey: "tabs.content.streams" },
] as const;

export const ANALYTICS_SUB_TABS = [
  { key: "overview", labelKey: "tabs.analytics.overview" },
  { key: "content", labelKey: "tabs.analytics.content" },
  { key: "audience", labelKey: "tabs.analytics.audience" },
] as const;

// Settings sub-tabs (owner instruction, 2026-09-23: "давай в настройках сделаем 4 категории
// закладок"). "AI Agent" deliberately groups two technically unrelated mechanisms -- the MCP
// connection toggle (how an external AI agent like Codex/Claude connects TO this app) and AI
// provider connections (how this app connects OUT to an AI provider for AI Localization) -- per
// the owner's own explicit choice after this distinction was raised and confirmed understood.
export const SETTINGS_SUB_TABS = [
  { value: "general", labelKey: "tabs.settings.general" },
  { value: "api", labelKey: "tabs.settings.api" },
  { value: "channels", labelKey: "tabs.settings.channels" },
  { value: "ai-agent", labelKey: "tabs.settings.aiAgent" },
  { value: "sync", labelKey: "tabs.settings.sync" },
  // BL-193 (owner, Telegram 2026-10-16, msgs 2864/2867): the paid cloud APIs on one sub-tab -- the RunPod connection (Phase 14
  // slice 6: only the keys; everything else is Servers), Google's Gemini API key with the operator's switch and limits (BL-174),
  // and one password-encrypted file carrying every cloud key to another computer. `/settings/runpod` and `/settings/gemini`
  // redirect here.
  { value: "cloud-apis", labelKey: "tabs.settings.cloudApis" },
  // BL-176 (LIVE_STREAMS_PLAN.md §3.12): this computer's live-streams settings (the module switch, buffer, encoder).
  { value: "live-streams", labelKey: "tabs.settings.liveStreams" },
  { value: "about", labelKey: "tabs.settings.about" },
] as const;

export type ServersTab = (typeof SERVERS_TABS)[number]["value"];
export type MediaTab = (typeof MEDIA_TABS)[number]["value"];
export type ContentTab = (typeof CONTENT_TABS)[number]["value"];
export type ResearchSubTab = (typeof RESEARCH_TABS)[number]["value"];
export type AnalyticsSubTab = (typeof ANALYTICS_SUB_TABS)[number]["key"];
export type SettingsSubTab = (typeof SETTINGS_SUB_TABS)[number]["value"];

const SUB_TABS_BY_SECTION: Record<string, readonly string[]> = {
  servers: SERVERS_TABS.map((t) => t.value),
  media: MEDIA_TABS.map((t) => t.value),
  content: CONTENT_TABS.map((t) => t.value),
  research: RESEARCH_TABS.map((t) => t.value),
  analytics: ANALYTICS_SUB_TABS.map((t) => t.key),
  settings: SETTINGS_SUB_TABS.map((t) => t.value),
};

/**
 * Where a former Content sub-tab address leads now, or null when it is not a former one: BL-241 «Клипы на проверку» moved to Media
 * (owner msg 4025); BL-266 «Публикация» is part of «План» (owner TG 4730/4732).
 */
export function contentSubTabRedirect(sub: string): string | null {
  if (sub === "clips") return "/media/clips";
  if (sub === "publishing") return "/content/week-plan";
  return null;
}

/** AC-RT-01: is `/<section>/<sub>` a sub-tab address? */
export function isSectionSubTab(section: string, sub: string): boolean {
  return SUB_TABS_BY_SECTION[section]?.includes(sub) ?? false;
}

/**
 * AC-RT-04: where the old single address `/dashboard?…` goes -- Home, or the Settings sub-tab that shows a Google Cloud OAuth
 * result (`cloudConnection`) -- keeping every query parameter, repeated ones included.
 */
export function dashboardRedirectTarget(params: Record<string, string | string[] | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value]) query.append(key, v);
  }
  const target = query.has("cloudConnection") ? "/settings/api" : "/home";
  return query.size > 0 ? `${target}?${query.toString()}` : target;
}

/**
 * Review finding (BL-149): a sidebar item leads back to the sub-tab last open in its section (clicking the section you are
 * in keeps you where you are; Settings reopens on the sub-tab you left), else to the section's own address.
 */
export function sectionHref(sectionHref: string, lastPathBySection: Readonly<Record<string, string>>): string {
  return lastPathBySection[sectionHref] ?? sectionHref;
}

/**
 * What a sidebar item may lead back to for a visited path (re-review): only a real sub-tab address (`/settings/sync`), never
 * a mistyped one (that would lead back to a 404); a plan's review counts as Plans (its peer query is not part of the path,
 * and the sidebar must still lead out of it). Null = nothing to remember.
 */
export function rememberablePath(pathname: string): { section: string; path: string } | null {
  const [, section, sub, planId, last, ...rest] = pathname.split("/");
  if (!section || !sub) return null;
  // BL-184 stage 3: a plan's review is remembered as Media's first tab (the former Plans tab is gone).
  if (section === "media" && sub === "plans" && planId && last === "review" && rest.length === 0) return { section: "/media", path: `/media/${MEDIA_DEFAULT_TAB}` };
  // BL-184: a storyboard's review counts as the «Раскадровка» tab.
  if (section === "media" && sub === "storyboards" && planId && last === undefined) return { section: "/media", path: "/media/storyboards" };
  if (planId !== undefined || !isSectionSubTab(section, sub)) return null;
  return { section: `/${section}`, path: pathname };
}

/**
 * BL-157 (AC-SM-02): where an address of the former Production section goes, keeping the rest of the path and the query --
 * plans (and a plan's review) and jobs to Media, everything else to Servers; `/production` itself to Servers (it opened on
 * Sessions, which is Servers' first tab -- review round 1).
 */
export function productionRedirectTarget(segments: readonly string[] | undefined, params: Record<string, string | string[] | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value]) query.append(key, v);
  }
  const rest = (segments ?? []).map((s) => encodeURIComponent(s));
  const section = rest[0] === "plans" || rest[0] === "jobs" ? "/media" : "/servers";
  const target = rest.length > 0 ? `${section}/${rest.join("/")}` : section;
  return query.size > 0 ? `${target}?${query.toString()}` : target;
}

/** The section (`/media`) a path belongs to, among the given section addresses; null when none. */
export function sectionOf(pathname: string, sectionHrefs: readonly string[]): string | null {
  return sectionHrefs.find((href) => pathname === href || pathname.startsWith(`${href}/`)) ?? null;
}
