# Analytics split by content format: Shorts / live / regular (BL-282, PRD-REQ-0212)

**Status: STAGES 1 AND 2 IMPLEMENTED on branch `feature/bl-282-analytics-by-format` (not merged; released together ~10.12, owner TG 5316);
stage 0 plan + acceptance criteria, live probe §2.1.** Owner requirement TG 2809
(2026-12-01), relayed by the Producer as PRD-REQ-0212. Target: stage 1 live by ~05.12, stage 2 by ~10.12.

Requirement in one line: Shorts, live streams (with their replays) and regular long videos never appear as one mixed number,
in the owner's Analytics section or in the Producer / channel-agent API. Each analytics answer is per format; a total exists only
as its own labelled figure. An unknown format is `null` and counted, never guessed as `regular`.

## 1. What exists (inventory, 2026-12-01, `dev` 38c813d0, schema v129, Agent API 4.31.0, Producer API 1.39.0, Factory API 1.57.0)

**Stored data** (`src/lib/db.ts`):
- `channel_metrics_daily` (v45): channel totals per Pacific day for `views`, `estimatedMinutesWatched`, `subscribersGained`,
  `subscribersLost` (`CHANNEL_OVERVIEW_METRIC_NAMES`), from `queryChannelAnalyticsReport` (`dimensions=day`). No format.
- `video_metrics_daily` (v8): per own video per day, one `reports.query` per video (`dimensions=day`, `filters=video==<id>`;
  a multi-video `video,day` query was rejected live, see `analytics-api.ts`). No format.
- `channel_reach_daily` (v38): impressions / CTR per day **per `video_id`** (Reporting API `channel_reach_basic_a1`).
- `channel_traffic_source_daily` (v88): Reporting API `channel_traffic_source_a3`, per day **per `video_id`** and source code.
- `video_breakdown_daily` / `channel_breakdown_daily` (v77): Analytics traffic sources and devices per day, per video (first 90 days)
  and for the channel as a whole (no video, no format).
- `video_search_terms`, `channel_search_terms_weekly`, `video_suggested_sources`, `channel_suggested_sources_weekly`,
  `video_milestones` (v75), `analytics_weekly_reports` (v14, stored JSON snapshots).
- `videos`: `duration_seconds`, `live_broadcast_content` (`none`/`live`/`upcoming` only, so it cannot recognise a replay),
  `view_count`, `tags_json`, `removed_on_youtube_at`. No Shorts flag, no aspect ratio. The orientation shown by BL-259 is an app
  setting filled from packages, not YouTube data. Videos of broadcasts the app itself ran: `listAppBroadcastIds` (used by
  publishing coverage for `live_recording`).
- The device sharing file (`src/lib/analytics-data-sync/contracts.ts`, `formatVersion: 1`) is `.strict()` at every level.

**Existing format code:** `CHANNEL_BREAKDOWN_PRESETS.contentFormat` (`contracts.ts:156`, `dimensions=creatorContentType`,
`estimatedMinutesWatched`, live read, channel-level only), `labelContentFormat` in `breakdown-labels.ts` (maps both casings; the
only value seen live so far is lowerCamelCase `videoOnDemand`), the Audience card that shows it, and the MCP
`agent_query_channel_breakdown` `contentFormat` kind. Nothing stores or filters by format.

**Tools named by the request** (all in `src/mcp/server.ts`, Producer subset in `producer-tools.ts`): `agent_query_channel_analytics`,
`agent_query_channel_breakdown`, `agent_query_channel_reach`, `agent_get_reporting_traffic_sources`, `agent_get_stored_breakdowns`,
`agent_get_stored_search_terms`, `agent_get_stored_suggested_sources`, `agent_query_video_analytics`, `agent_get_video_milestones`,
`agent_find_comparable_videos`, `analytics_weekly_reports_list` / `analytics_weekly_report_get`, `channel_video_list`, `agent_get_video_context`,
`producer_portfolio_overview` and `producer_upload_milestones` (`src/lib/portfolio-overview/`).

**UI** (`src/components/`): `analytics-tab.tsx` with Overview (`channel-overview-panel.tsx`, one line chart with a metric
selector), Content (`content-analytics-panel.tsx`: `reach-panel.tsx`, traffic-source card, top videos and a per-video chart) and
Audience (`audience-analytics-panel.tsx`, breakdown cards including content format). UI languages: `en`, `ru`.

## 2. Facts from the official documentation (checked 2026-12-01 through a summarising page fetch; not yet probed live)

- **Analytics API `creatorContentType`** (https://developers.google.com/youtube/analytics/dimensions): "identifies the type of content
  associated with the user activity metrics in the data row"; values `LIVE_STREAM`, `SHORTS`, `STORY`, `VIDEO_ON_DEMAND` ("a YouTube
  video that does not fall under one of the other dimension values"), `UNSPECIFIED`; data from 2019-01-01.
- **Reports** (https://developers.google.com/youtube/analytics/channel_reports): it is an **optional dimension only, never a filter**.
  It is listed on "User activity by country for specific time periods" (exactly one of `day`/`month`, optional `creatorContentType`,
  metrics include `views`, `estimatedMinutesWatched`, `subscribersGained`, `subscribersLost`, filter 0-1 `video`), on the subscribed
  status, playback, traffic source (`insightTrafficSourceType` + optional `day`), traffic source detail, device, demographics and
  geography reports (all with filter 0-1 `video`), and on "Top videos" (`video` required, `creatorContentType` optional,
  `maxResults` <= 200, `sort` required, **no `video` filter**). It is absent from "Basic user activity statistics" (no dimensions).
- **Reporting API** (https://developers.google.com/youtube/reporting/v1/reports/channel_reports): no content-type dimension.
  `channel_reach_basic_a1` = `date, channel_id, video_id`; `channel_traffic_source_a3` has `live_or_on_demand` (live viewing vs
  later viewing, not a format). Reach and Reporting traffic can only be split through a per-video label.
- **Data API `videos`** (https://developers.google.com/youtube/v3/docs/videos): **no property identifies a Short**.
  `liveStreamingDetails` is present for an upcoming, live or completed live broadcast, which includes Premieres, so it is not a
  certain "live" signal. `fileDetails` (aspect ratio, pixels) is owner-only. Duration and aspect would be a guess (the Shorts
  length limit changed in 2024), so neither is used.
- **Precedent:** a doc-valid shape was rejected live more than once in this codebase (`video,day`; Reach metrics). Every shape below
  is probed read-only before code relies on it (stage 1, step 1).

### 2.1 Live probe results (2026-12-01, read-only `reports.query` through `@/lib/youtube-read-gateway`, WWE and Tropico, 13 requests)

- **Casing:** YouTube returns lowerCamelCase: `shorts`, `videoOnDemand`, `liveStream` and, for the unknown bucket,
  **`creatorContentTypeUnspecified`** (not `UNSPECIFIED`). `STORY` was not seen.
- **Channel `day,creatorContentType`** with the four overview metrics is accepted. WWE 02-29.11: shorts 8127 views / 1679 min,
  videoOnDemand 60 / 79, unspecified 0 / 0; the all-formats `day` report: 8187 views / 1764 min. Views and subscribers add up
  exactly; watch minutes differ by 6 of 1764 (0.34%; Tropico: 4 of 36909), inside the tolerance of criterion 4.
- **Channel-page subscribers** land in `creatorContentTypeUnspecified` rows with 0 views: WWE 4 gained / 1 lost of 17 / 1 in 28 days,
  Tropico 1 of 4 (17 gained / 6 lost over its whole history). So the channel `unknown` bucket carries subscribers, and on a real
  channel `regular` alone does not equal the all-formats subscriber totals (criterion 6 amended).
- **Tropico is not regular-only:** its 24/7 streams give `liveStream` rows (55 views / 646 min in 28 days). A music channel with only
  regular videos is therefore tested on a fixture; on real Tropico the `live` bucket is legitimately non-zero.
- **Replays:** a broadcast that ended 2026-10-20 12:36Z (`7WZyaxtQaho`) has `liveStream` rows on every viewed day up to 11-09, i.e.
  replay views come back as `liveStream` both per video and at channel level. Channel `live` and per-video `live` agree for streams.
- **Long ranges:** a 2025-06-01..2026-11-29 (18 months) channel `day,creatorContentType` request was accepted. Tropico's data starts
  2026-08-05, so it held 115 days; a range with more than a year of real data is still unproven, so the backfill keeps 1-year pieces.
- **Per-video classifier:** the preferred shape (`dimensions=creatorContentType`, `filters=video==<id>`, `metrics=views`) works: a
  Short answers `[shorts 433]`, a long video `[videoOnDemand 12]`; a range before the publish date answers `[]`. **Fallback A** (top
  videos `video,creatorContentType`) is refused: "The query is not supported." **Fallback B** (`day,creatorContentType` with a video
  filter) was accepted for a 7-metric subset only, not proven for the whole collected list; not used.

## 3. Decisions

### 3.1 Two sources, because the acceptance needs both

1. **Channel totals per format** come from YouTube directly: `dimensions=day,creatorContentType`, metrics
   `CHANNEL_OVERVIEW_METRIC_NAMES`, no filter. Only this source can meet "Shorts + regular = old channel total" and "Shorts views
   match Studio's Shorts tab": a sum of per-video rows misses deleted videos and channel-page subscribers (`weekly-report.ts`
   already documents that undercount).
2. **A per-video label** (`videos.content_format`) for everything keyed by `video_id`: reach / CTR, Reporting traffic sources,
   per-video analytics, milestones, comparable videos, stored per-video breakdowns / search terms / suggested sources, video tables,
   uploads counts. These are split by joining to the label when read; no stored row is rewritten.

### 3.2 Values and normalisation (one owner module, AGENTS.md §M)

New module `src/lib/content-format/` (pure, no I/O): the `ContentFormat` type `"shorts" | "live" | "regular"`, a case-insensitive
mapper from YouTube's raw value (`SHORTS`/`shorts` -> `shorts`, `LIVE_STREAM`/`liveStream` -> `live`, `VIDEO_ON_DEMAND`/`videoOnDemand`
-> `regular`; `STORY`, `UNSPECIFIED`, empty or any unrecognised value -> `null`), the video-label rule (§3.3), and the bucket split
(`shorts`, `live`, `regular`, `unknown`) used by every reader. `breakdown-labels.ts` keeps its labels but takes the mapping from it.
Analytics, reach, portfolio, comparable and weekly report depend on it; it depends on nothing. Raw values are stored as YouTube
returned them, mapped on read, so a new YouTube value never needs a data migration.

### 3.3 Per-video label: source and rule

Stored on `videos`: `content_format` (`shorts`/`live`/`regular`/NULL), `content_format_raw` (the deciding raw value),
`content_format_source` (`analytics` | `app_broadcast`), `content_format_checked_at`.

Classifier: the preferred shape (probe §2.1; A refused, B unproven for the full list and not used). The shapes as planned:
1. **Preferred:** per video `dimensions=creatorContentType`, `filters=video==<id>`, `metrics=views`, from one day before the video's
   Pacific publish date to yesterday (the subscribed-status report shape, which lists 0-1 `day` and optional `creatorContentType`).
2. **Fallback A:** "Top videos" `dimensions=video,creatorContentType`, `sort=-views`, `maxResults=200`, one request per calendar
   month of the channel's life; a video never in a month's top 200 stays NULL.
3. **Fallback B:** `day,creatorContentType` on the existing per-video daily query, only if the probe shows every collected metric is
   accepted with it (otherwise it would break the existing collection, so not without that proof).

Rule over the rows of one video (views per raw value): any `live` views -> `live` (the request defines live as streams and their
replays, and YouTube may count later replay views as on-demand; the probe records how it does); else the known value holding the most
views -> that value; only `STORY`/`UNSPECIFIED` rows -> NULL with that raw value; no rows (no views yet) -> NULL, asked again on a
later run. **Certain local signal:** a video of a broadcast the app ran (`listAppBroadcastIds`) is `live`/`app_broadcast` and stays
`live` whatever Analytics answers (the request counts a stream's replay as live); Analytics only fills videos without that signal.
Never used: duration, aspect, `liveBroadcastContent`, `liveStreamingDetails`,
the factory's `S<n>` video code.

Consequence to state in the contracts: channel totals per format are YouTube's classification of the **viewed content per row**;
per-video splits use the **video's label**. For a stream these can differ (replay views), so "sum = total" is promised for the
channel totals, and per-video splits promise only that their buckets (with `unknown`) add up to their own total.

### 3.4 Backfill and quota ("no extra live calls on page open")

- **Page open / tool call:** reads stored tables only. The only live reads stay where they are today (`agent_query_channel_analytics`
  when local data does not cover the range or `refresh: true`, and `agent_query_channel_breakdown`); there, the per-format shape is
  read in the same call path (one extra Analytics request), never on page open.
- **Old per-video days:** need no rewrite. Once the stored video list is labelled, every old per-video day (metrics, reach, traffic,
  milestones, search terms, suggested sources) is split by the join. This is the request's "backfill once from the stored video list".
  Labelling the list costs one Analytics request per unlabelled video (preferred shape), at most 100 per channel per collection run
  (a channel with N videos is labelled in ceil(N/100) runs; runs are the dashboard's daily auto-collection plus the owner's manual
  collection), and one per new video afterwards; a labelled video is never asked again. Order inside the cap: never-asked public
  videos first, newest first; a video that returned no rows is asked again after 1, 3 and 7 days, then weekly; private, scheduled and
  upcoming videos are not asked until they are public. So videos without views cannot starve new ones. The cap may be raised in
  stage 1 once the probe measures the request time.
- **Old channel-level days:** cannot come from the video list. **Deviation from the request's note:** one ranged
  `day,creatorContentType` request per channel from its first stored `channel_metrics_daily` day (split into 1-year pieces if the probe
  shows long ranges are refused), once, tracked in `analytics_breakdown_state` (subject `channel-formats`); afterwards one request per
  collection run over the same days as the existing channel request.
- **Units:** Analytics API requests are not Data API units (counted in the Analytics category of the gateway traffic log). The Data
  API sync is unchanged: zero extra units.
- **Isolation:** labelling and per-format collection run in their own try/catch with their own state. A failure leaves labels NULL
  and per-format days missing; the existing collection and every existing answer are unchanged (§M).

### 3.5 Contract name: `contentFormat`, not `format`

`agent_query_video_analytics` already has `format: "wide"` (output shape) and the research export has `formats`. The new field and
filter are named **`contentFormat`** everywhere: values `"shorts" | "live" | "regular"`; on a row `null` = unknown; as a filter, also
`"unknown"`. **Confirmed final by the Producer (2026-12-01).**

### 3.6 Answers without a filter

Additive, minor version bumps, keeping ADR 0018's rules (local data first, `previousTotals` null rather than 0) for each format:
existing fields keep their meaning (all formats together; descriptions say so, labelled "all formats")
and a new `byFormat: { shorts, live, regular, unknown }` block is always present, plus `unknownFormatVideos` where videos are counted
or grouped. With `contentFormat` given, the answer holds that format only. A format with no rows on days collected per format is a
real zero (YouTube omits zero rows); a day not collected per format makes that format's figures `null` with `formatCoverage` saying
which days are covered, never zero. **Decided by the Producer (2026-12-01): keep the labelled all-formats totals next to
`byFormat`** in every API answer, the weekly report answer included (stage 2).

### 3.7 Device sharing

The sharing file is `.strict()` with `formatVersion: 1`, so a new key would make an older peer reject the whole file. Stage 1 does
not share the new data: each device labels its own videos and collects its own per-format days (in practice the Mac). Sharing it
(a sibling file or `formatVersion: 2` once both devices run the new build) is a later item, recorded as a risk in
`docs/TECHNICAL_DEBT.md` in stage 1.

### 3.7a Stage 1 as built (deviations, 2026-12-01)

- Which ranges were read per format is kept in its own table `channel_format_coverage` (not a subject in `analytics_breakdown_state`,
  whose readers treat subjects as videos); `videos.content_format_attempts` counts the answers without a format (the retry wait).
- No new gateway function: the probed shapes use the existing `queryChannelBreakdownReport` of the read gateway (AGENTS.md §D).
- A labelling request that fails stamps the video like an empty answer (so one refused video cannot hold the queue); labelling stops for
  the run after 3 failures in a row.
- `agent_query_channel_analytics` with `contentFormat` and no per-format data answers `content_format_unavailable`, never the mixed
  number. The three stored-data reads (breakdowns, search terms, suggested sources) carry `contentFormat` per video in stage 1; their
  filter / `byFormat` are left for stage 2. The CLI is unchanged (its analytics commands carry no new options yet).

### 3.7b Stage 2 as built (deviations, 2026-12-01)

- **Versions:** stage 1's Agent API 4.32.0 / Producer API 1.40.0 were not released, so stage 2 folds into them (one bump for the whole
  feature, released together) instead of 4.33.0 / 1.41.0.
- **Review of stage 1 (coordinator, 2026-12-01):** the format step runs after the run is marked and recorded; each request has a 30 s
  timeout; the backfill reads at most 2 one-year pieces per run, newest first (**AC7 amended**: 3 pieces take two runs); a filtered
  answer's `unknownFormatVideos` is counted before the filter; the channel-level count holds only labelable videos (public/unlisted, not
  upcoming, not removed); a filtered channel query keeps the live fallback and passes `analytics_reads_disabled` /
  `youtube_quota_exceeded` through (`formatCoverage.errorCode` without a filter); under a filter an unreadable label store is
  `content_format_unavailable`; video analytics reads labels from `listVideoContentFormats` like Reach.
- **Portfolio:** per-format analytics figures sum the per-format days stored inside the range's covered days (`formatCoverage`
  { daysInRange, daysCovered, coveredRanges }); no covered day -> null. They can differ from the all-formats `analytics` figures when the
  range is only partly covered.
- **Milestones:** "per-format blocks" are `byFormat` sums of the collected windows' views and watch minutes per milestone (no averages).
- **Comparable videos:** also `byFormat` (candidate counts before the format filter) and `excludedForMissingData.format`.
- **Weekly report:** `reportFormatVersion` stays 1 (the new fields are optional); top 5 per format inside `byFormat`.
- **Stored reads:** the filter needs `videoIds` (the channel form is all formats until stage 3: `byFormat: null`, reason
  `not_collected_per_format`; a filter there is a validation error).
- **UI:** the metric cards stay as the labelled all-formats totals that select the metric; the charts below default to the per-format
  small multiples. Traffic sources per format come from the Reporting rows (new local route `reach/traffic-sources`); the Analytics
  channel traffic card stays all formats, now titled so.
- **Not built:** `agent_query_channel_breakdown` with `contentFormat` (a live, unprobed shape; left for a later item); the CLI gains no
  new options.

### 3.8 ADR

No new ADR: no new writer, gateway or role. Stage 1 adds **ADR 0034 Amendment 11** (one paragraph, the precedent for each new stored
dataset the Producer reads): content format as a read dimension, both sources, no write.

## 4. Stages

### Stage 1, ~05.12: stored format + `contentFormat` field and filter in the API (Agent API 4.32.0, Producer API 1.40.0, next free at merge)

0. **Read-only live probe** (coordinator / owner token, WWE and Tropico, `reports.query` only): the three classifier shapes of §3.3,
   `day,creatorContentType` at channel level with the four metrics over 28 days and over the channel's whole stored range, the
   observed casings, how a stream's replay views are classified, and where subscribers gained outside any video (channel page)
   land among the `creatorContentType` values (criteria 4 and 6 depend on it for subscribers). Long ranges answer RISK-97's open
   question for this shape too. Results go into this plan's §2 before code relies on them.
1. `src/lib/content-format/` (§3.2) with its tests.
2. Schema **v130** (next free at merge): `videos.content_format`, `content_format_raw`, `content_format_source`,
   `content_format_checked_at`; table `channel_format_metrics_daily (channel_id, metric_date, content_type_raw, metric_name,
   metric_value, collected_at, PRIMARY KEY (channel_id, metric_date, content_type_raw, metric_name))`. Additive, device-local.
3. Gateway: the probed shapes as functions of `src/lib/youtube-read-gateway/analytics-api.ts` (read gateway only, ADR 0007).
4. Collection: per-format channel days in the existing channel collection; the one-time channel backfill; video labelling (cap 100 per
   channel per run); all in the background collection, never on page open.
5. API: `contentFormat` on video rows of `channel_video_list` (selectable in `fields`), `agent_get_video_context` (metadata),
   `agent_query_video_analytics`, `agent_get_video_milestones`; `contentFormat` filter + `byFormat` on `agent_query_channel_analytics`
   (stored per-format days; the live path reads the per-format shape too), `agent_query_channel_reach` and
   `agent_get_reporting_traffic_sources` (join), `agent_query_video_analytics`, and the video side of `agent_get_stored_breakdowns`,
   `agent_get_stored_search_terms`, `agent_get_stored_suggested_sources`. HTTP routes and the CLI commands behind the same services
   (`analytics list` / `overview` / `comparable-age` / `weekly-reports`, English text) get the same field.
6. Docs: `docs/system/analytics.md` + `docs/architecture/analytics.md` new section, SYSTEM_MAP / ARCHITECTURE index rows, the risk of
   §3.7 and the live-probe risk in `TECHNICAL_DEBT.md`, ADR 0034 Amendment 11, release notes of both API versions, ROADMAP_STATUS.

### Stage 2, ~10.12: UI, portfolio, milestones, comparable, weekly report (folded into Agent API 4.32.0, Producer API 1.40.0, §3.7b)

- **UI** (Analytics section, from stored data only): Overview shows one chart per format for views, watch time and subscribers,
  separate by default; the total is its own chart labelled "All formats". Content: impressions / CTR and traffic sources per format (both
  from the Reporting tables joined to the video label, with an `unknown` bucket; the Analytics channel traffic card stays all
  formats until stage 3);
  top-videos table with a format column and a format filter. Format names and empty states as UI text keys in `en` and `ru`.
- `producer_portfolio_overview`: per channel `byFormat` (`shorts`, `live`, `regular`, `unknown`), each with views, watchMinutes,
  subscribersGained/Lost (channel per-format days), impressions, CTR (reach by label) and uploads (by label); existing fields kept.
- `producer_upload_milestones`: `contentFormat` per upload and a filter.
- `agent_find_comparable_videos`: candidates of the anchor's format by default; `contentFormat` overrides; anchor unknown -> no format
  filter, `formatApplied: null` and a warning in the answer.
- Weekly report: new snapshots carry `byFormat` (channel per-format days and per-video sums by label) and `unknownFormatVideos`;
  stored older snapshots are not recomputed (`byFormat` absent / null).
- `agent_query_channel_breakdown` with `contentFormat`: adds `creatorContentType` to the preset's dimensions and returns that
  format's rows (it cannot be a filter, §2); without it, each row also carries its format.

### Stage 3 (not in the 10.12 promise; proposed next): channel-level stored breakdowns per format

Channel traffic sources / devices / weekly search terms / weekly suggested sources per format need a re-collection with
`creatorContentType` (schema v131, a separate table, the old one stays the all-formats total). Until then, these channel-level answers
carry `byFormat: null` with reason `not_collected_per_format`, and their per-video sides are split by label (stage 1).

### Not in this work

Shorts detection from duration / aspect, YouTube Stories as a fourth format (mapped to unknown), sharing of the new data between
devices (§3.7), any YouTube write.

## 5. Acceptance criteria (fixed before code, from PRD-REQ-0212; AGENTS.md §L)

Values below are written by hand from the request and the documentation, not from an implementation.

**Normalisation and labels (stage 1)**
1. Raw -> format: `SHORTS` and `shorts` -> `shorts`; `LIVE_STREAM` and `liveStream` -> `live`; `VIDEO_ON_DEMAND` and `videoOnDemand`
   -> `regular`; `STORY`, `UNSPECIFIED`, `creatorContentTypeUnspecified` (the value seen live, §2.1), `""`, `"somethingNew"` -> `null`. No input yields `regular` except the on-demand value.
2. Video label from rows (views): `{VIDEO_ON_DEMAND: 500}` -> `regular`; `{SHORTS: 1000}` -> `shorts`;
   `{LIVE_STREAM: 30, VIDEO_ON_DEMAND: 400}` -> `live`; `{SHORTS: 900, VIDEO_ON_DEMAND: 100}` -> `shorts`; `{UNSPECIFIED: 10}` ->
   `null` (raw `UNSPECIFIED`); `{creatorContentTypeUnspecified: 10}` -> `null`; no rows -> `null`, `checked_at` set, asked again on a later run, a labelled video is never asked again.
3. A 30-second video with no Analytics rows stays `null` (duration never decides). A video of an app-run broadcast with no rows is
   `live` / `app_broadcast`, and stays `live` when Analytics later answers `{VIDEO_ON_DEMAND: 50}`. A video that returned no rows is
   asked again after 1, 3, 7 days, then weekly, and never ahead of a never-asked public video; a private or scheduled video is not
   asked.

**Channel totals (stage 1)**
4. Mixed channel, stored days with per-format rows shorts 1000 / regular 400 / `UNSPECIFIED` 5 views and an all-formats total of 1405:
   `byFormat.shorts.views = 1000`, `regular = 400`, `live = 0`, `unknown = 5`; the four add up to the stored total. With real data
   the sum may differ from the separately computed total only by YouTube's rounding (tolerance: at most max(1, 0.5%) per metric, the
   0.4% seen for channel traffic sources in BL-168).
5. `agent_query_channel_analytics` with `contentFormat: "shorts"` returns only shorts rows and totals (1000), never 1405. Without
   `contentFormat` it returns `byFormat` with all four buckets next to the labelled all-formats totals. `contentFormat: "video"` (not
   a value) -> input validation error, no live call.
6. Music channel with only regular videos (a fixture: real Tropico also has `liveStream` rows from its streams, §2.1):
   `byFormat.regular` equals the old totals for views and watch minutes; channel-page subscribers sit in `unknown`
   (`creatorContentTypeUnspecified`, 0 views; amended after the probe, §2.1), so `regular` + `unknown` equals the old subscriber totals;
   `shorts` and `live` are present with zero figures for the covered days, `unknownFormatVideos = 0`; no error. Days not collected per format -> `null` figures and
   `formatCoverage` listing the covered days, never zero.
7. Backfill: a channel with stored `channel_metrics_daily` and no per-format days gets the ranged per-format request(s) in one run
   (count = number of 1-year pieces; amended 2026-12-01: at most 2 pieces per run, newest first, §3.7b); the run after the last piece
   asks only the normal daily range. 250 unlabelled videos -> 100, 100, 50 requests
   over three runs, then none.
8. This work adds no gateway call on page open or to a stored-data tool: with a fake gateway, opening the Analytics page and
   calling each stored-data tool records the same number of calls before and after the change (the existing live Audience breakdown
   cards are unchanged), and the per-format data comes only from stored tables.
9. Isolation: the per-format request or the labelling request fails ("The query is not supported." or quota) -> the existing
   channel and per-video collection still stores its rows, labels stay `null`, `byFormat` is `null` with a reason; no tool errors.

**Joins (stage 1)**
10. Reach rows for video X (shorts, 100 impressions, CTR 10%), Y (`null`, 50, 4%) and Z (not in `videos`, 50, 2%): `shorts` = 100 at
    10%; `unknown` = 100 at 3% (impressions-weighted); buckets add up to the 200 total exactly; `unknownFormatVideos = 2`. The same rule
    for Reporting traffic sources.
11. `channel_video_list` with `fields: ["contentFormat"]` returns it per video, `null` when unknown; `agent_get_video_context` and
    milestone rows carry it. Channel scoping is unchanged: another channel's video is still rejected, whatever `contentFormat` says.

**Stage 2**
12. `producer_portfolio_overview` for WWE 01-30.11 returns `byFormat` with the five figures and uploads per format; its shorts views
    equal the stored per-format channel days for the range. Manual check by the owner: they match YouTube Studio's Shorts tab.
13. Comparable videos: a shorts anchor returns only shorts candidates; `contentFormat: "regular"` returns only regular ones; an
    unknown anchor returns unfiltered candidates with `formatApplied: null` and a warning.
14. A new weekly report has `byFormat` next to its labelled all-formats figures, and the weekly report API answer
    (`analytics_weekly_report_get` / `_list`) carries it (Producer 2026-12-01); a report stored before stage 2 still reads, unchanged,
    with `byFormat` absent / null.
15. UI: the Analytics page **opens on separate per-format charts by default** (owner's main point, Producer 2026-12-01): on WWE (last
    28 days) the Overview shows separate Shorts and Regular charts; the combined total appears only as its own chart labelled "All
    formats", never as the default view and never merged into a format chart; on a music channel the Regular chart has data and Shorts / Live show an empty state, not an error; the top-videos table
    has a format column and filter; every new text exists in `en` and `ru` (the ui-text tests enforce it).
    **Amended by BL-298 (owner TG 5446, 2026-12-07):** the three side-by-side per-format charts are replaced by one switch per screen
    (All · Shorts · Long videos · Live streams) showing one format at full width. **Owner change TG 5462 (2026-12-07):** the rule
    "combined total never the default view" no longer holds -- with no remembered choice a screen opens on «All». Tests:
    `src/components/content-format-model.test.ts`.

## 6. Risks and open questions

- **Probe (main risk to 05.12):** the per-video classifier shapes are documented but not proven; if all three are refused, labels
  rest on app-run broadcasts only and stage 1 delivers channel totals per format plus `null` labels, with a report to the owner.
- **Replay classification:** unknown until the probe; it decides whether channel `live` and per-video `live` agree for streams.
- **Names and shape:** `contentFormat` instead of the requested `format` (§3.5); mixed totals kept and labelled (§3.6).
- **Two devices:** no sharing of the new data in stage 1 (§3.7).
- **RISK-97:** long-range channel queries are not verified against the real API; the one-time channel backfill depends on it (probe).
- **Path to 05.12:** the probe needs the coordinator's run or authorisation; the merge needs the owner's yes (Agent / Producer API
  change) and a restart; labels then fill over ceil(N/100) daily runs, so a full WWE label set may lag the merge by a few days.
- **Deviations from the request:** field name `contentFormat`; duration / aspect not used for Shorts; mixed totals kept, labelled;
  old channel-level days backfilled by a ranged API read, not from the video list. The Factory API is untouched.
- **ETA:** stage 1 by 05.12 is realistic if the probe runs on 02.12 and the preferred shape works. Stage 2 by 10.12 is tight: UI +
  portfolio + milestones + comparable + weekly report fit; channel-level stored breakdowns per format are stage 3.
