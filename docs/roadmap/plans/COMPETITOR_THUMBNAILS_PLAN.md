# BL-292 — Competitor thumbnail export for analysis

Status: **BUILT ON THE BRANCH `feature/bl-292-competitor-thumbnails`, not merged.** Owner approval: Telegram 5433/5435
(2026-12-07). Extends ADR 0019 (research export; amendment "BL-292" in that file). Acceptance criteria §4 were written
from the request before any code (`AGENTS.md` §L).

## 1. Requirement

The owner wants to learn from competitors' thumbnails how to make better ones for his own channels. The Producer looks
at the images as a batch and writes the analysis. YT Manager's part is to put the right images, with their numbers,
where the agent can see them: a batch of competitor thumbnail images for one channel's research watchlist, written into
that channel's `99 Data Exchange/From YTM/` folder, plus one CSV/JSON index.

## 2. Decisions

- **D1. Role.** `agent_export_research_data` exists on the channel agent role only (it is not in `PRODUCER_CHANNEL_TOOLS`),
  so this is one Producer tool, `producer_competitor_thumbnails_export`, with its own permission `RESEARCH_EXPORT`
  (`researchExportTools` in `producer_get_capabilities`). Producer API 1.43.0 → **1.44.0** (additive). Agent API unchanged.
- **D2. One implementation.** The tool lives in `src/lib/research-export/` (the module that owns writing into
  `From YTM` and its ledger): the same folder resolution (`workspace-exchange.resolveFromYtmDir`), the same ledger
  (`workspace_export_files`, no schema change: `dataset` / `format` are free text), the same ledger-only expiry sweep
  (`sweepExpiredResearchExports`, unchanged). Files are flat in `From YTM` (the sweep's rule: `exportsDir` + `fileName`).
- **D3. Data.** Only stored data: the watchlist entries visible to the channel (market-assignment confinement, run in the
  channel's agent scope like the Producer's other market reads) through `getWatchlistEntryContext` (already limited to the
  30-day window), and, with `includeOwnChannel`, the channel's own synced public videos. No Data API call for selection.
- **D4. Images** come from YouTube's public image host through a new read-gateway child
  `src/lib/youtube-read-gateway/thumbnail-images.ts` (ADR 0007; callers import only the barrel), behind the existing
  **Data API reads** toggle (the toggle BL-255 already uses for thumbnail image bytes): fixed URL
  `https://i.ytimg.com/vi/<videoId>/maxresdefault.jpg`, falling back to `hqdefault.jpg`; no redirects; 15 s timeout per
  request; 2 MB cap enforced while reading; JPEG or WEBP signature required; at most 4 downloads at once.
- **D5. Retention (III.E.4.d).** A competitor image expires 30 days after the oldest observation of the snapshot rows its
  values came from (fail closed: a row that is not API-sourced or has no readable time counts as observed at export time).
  The index expires with its earliest competitor row. Our own videos are Authorized Data (`videos: authorized` in
  `youtube-data-policy`), so own images (and an own-only index) have no expiry, like `own_video_snapshots`.
- **D6. The outlier ratio (BLOCKED on the owner).** The request asks for each video's views relative to the median views
  of its channel. For **other channels** that is a derived metric over their API statistics, which ADR 0019 §5,
  `RESEARCH_EXPORT_PLAN.md` (slice 3 "NOT built, awaiting the owner") and `PHASE_13_PLAN.md` AC-P13-02 / D1 forbid
  (YouTube Developer Policies III.E.4.h, III.E.2.a). The owner's approval of BL-292 did not, as relayed, lift that decision,
  so on this branch: competitor rows carry an empty `outlierRatio`; `minRatio` and `sort: "ratio"` are refused with
  `competitor_ratio_not_available`; the ratio is built for **our own** rows only (Phase 13 keeps everything for our own
  channels). The pure function is shared, so enabling it for competitors after an owner decision is a small change plus an
  ADR amendment.
- **D7. Shorts filter.** `shortsOnly` / `longOnly` select by the stored duration only (≤ 180 s is short); unknown duration
  is excluded by either. No Shorts flag is written (ADR 0019 amendment: none is derived).
- **D8. Names.** The Manager names every file: `competitor-thumbnails-<UTC>-<rand>-<NNN>-<videoId>.<jpg|webp>` and
  `competitor-thumbnails-<UTC>-<rand>-index.<csv|json>`. A stored `videoId` must match `^[A-Za-z0-9_-]{11}$` before it goes
  into a file name or URL; nothing in the input names a path.

## 3. Input and output

`producer_competitor_thumbnails_export { channelId, days?=90 (1..365), limit?=50 (1..200), shortsOnly?, longOnly?,
sort?="views" ("views" | "publishedAt"; "ratio" refused, D6), minRatio? (refused, D6), includeOwnChannel?=false,
watchlistChannelIds? (1..200), formats?=["csv"] }` (strict) → `{ generatedAt, exportsDir, index: [{ format, path, rows,
bytes, expiresAt }], images: { written, failed }, items: [{ number, videoId, channelId, ownChannel, fileName, status,
error }], expiresAt, retentionNote }`.

## 4. Acceptance criteria

- **AC-CT-01** Strict input: an unknown field (`path`, `fileName`, `dir`) is rejected; `shortsOnly` and `longOnly` together are
  rejected; `limit` above 200, `days` above 365 are rejected.
- **AC-CT-02** Selection from stored snapshots only: one row per distinct `videoId`; `views` and `observedAt` from that video's
  newest snapshot row; only videos published within `days` before now; no Data API call (only image fetches happen).
- **AC-CT-03** `shortsOnly` keeps duration ≤ 180 s, `longOnly` keeps > 180 s; a video with unknown duration is kept by neither.
- **AC-CT-04** `sort: "views"` = most views first (ties by `videoId`), a video with unknown views last; `sort: "publishedAt"` =
  newest first; `limit` is applied after sorting; numbers run 1..N in that order (own rows after competitor rows).
- **AC-CT-05** Channel scoping: a channel not connected on this computer → `CHANNEL_NOT_ACTIVE` and nothing written; a draft id →
  `CHANNEL_NOT_BOUND`; a watchlist channel not visible to the channel → `RESEARCH_CHANNEL_NOT_AVAILABLE` before any write.
- **AC-CT-06** Image: maxres is tried first; on a non-200 answer hq is tried; the bytes must start with a JPEG or WEBP signature
  (else `not_an_image`); a body over 2 MB is refused while reading even without `Content-Length` (`too_large`); a request
  that does not finish within the timeout is `timeout`; redirects are not followed.
- **AC-CT-07** One failed image never fails the batch: the item is reported with its error code, the index row has
  `imageStatus: failed` and an empty `fileName`, the other images are written.
- **AC-CT-08** Data API reads off → the call is refused with `data_api_reads_disabled` before any file or ledger row.
- **AC-CT-09** At most 4 image downloads run at the same time.
- **AC-CT-10** Files land only in `<workspace>/99 Data Exchange/From YTM/` under the D8 names; a stored id that is not an
  11-character video id is never put in a path or URL (item `invalid_video_id`).
- **AC-CT-11** Index columns, in order: `number, fileName, videoId, channel, channelId, ownChannel, title, publishedAt,
  observedAt, views, durationSeconds, outlierRatio, imageVariant, imageStatus, error`; CSV guards formula-leading `title` and
  `channel` text.
- **AC-CT-12** Every written file has a `workspace_export_files` row recorded before it is written; competitor image expiry =
  oldest observation of the rows it came from + 30 days; index expiry = its earliest competitor expiry; own-only → none.
- **AC-CT-13** The existing sweep deletes the competitor images and the index once expired and leaves own images.
- **AC-CT-14** `includeOwnChannel`: our public videos by the same filters, up to `limit`, `ownChannel: true`, no expiry,
  `outlierRatio` = views ÷ median views of our videos in that selection (needs at least 3 with known views, else empty).
- **AC-CT-15 (BLOCKED, owner decision D6)** competitor `outlierRatio`, `minRatio`, `sort: "ratio"`. Until decided:
  competitor `outlierRatio` empty; `minRatio` or `sort: "ratio"` → `competitor_ratio_not_available`, nothing written.
- **AC-CT-16** The device mutation gate (operation lock, recovery mode) refuses before anything is written.
- **AC-CT-17** No workspace folder → `RESEARCH_EXPORT_WORKSPACE_NOT_CONFIGURED`; a `From YTM` symlink out of the workspace →
  `RESEARCH_EXPORT_WORKSPACE_UNAVAILABLE`.
- **AC-CT-18** A failed image write is that item's failure (`write_failed`, its ledger row marked deleted); a failed index
  write fails the call and removes every file this call wrote (ledger rows marked deleted).
- **AC-CT-19** Producer API 1.44.0; `producer_get_capabilities` lists `RESEARCH_EXPORT` and `researchExportTools`; the tool is
  classified producer-only; a channel agent does not get it; every call is in the Producer call log.

## 5. Not built

The competitor ratio (D6, waits for the owner). No UI. No Agent-role tool. No new toggle (open question: the image host
could get its own toggle per playbook §6.11; it uses Data API reads like BL-255).
