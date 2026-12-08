# 0082. Episode view: the seven approval stages of an animated series, aggregated read-only per episode

Status: Accepted (built and verified on `feature/bl-297-episode-page`, 2026-12-08; merge into `dev` needs the owner's «да, мерджи»).
Requested in the owner-approved table of the animated-series approval stages (TG 5440/5442/5443/5444), queue TG 5444/5445. Builds on
ADR 0080 (script reviews), ADR 0076 (image reviews), ADR 0061 (clip reviews), ADR 0081 (voice castings), ADR 0070 (package review);
amends ADR 0034 (the Producer's tools) as its Amendment 15.

**Date:** 2026-12-08. **Backlog:** BL-297. **Plan:** `docs/roadmap/plans/EPISODE_PAGE_PLAN.md`.

## Context

An animated series (project Respawn) goes through seven owner approvals per episode: script, storyboard pages, animatic, characters /
sets / props, voice casting, animation tests, the final episode with its package. Each already has its own review in Медиа; the owner
needs one row per episode that says where each stage stands and opens the right review filtered to that episode. Only script reviews
knew their episode; YTM has no channel type.

## Decision

1. **Explicit episode link, no guessing.** `producer_image_review_submit`, `producer_clip_review_submit` and
   `producer_voice_casting_submit` take an optional `episodeId` (the script reviews' pattern, one rule in `review-items/episodes.ts`;
   rows group it upper-cased). Images and clips serve two stages each, so they also take `episodeStage` — `storyboard` | `design`,
   `animatic` | `animation_test` — both or neither (VALIDATION otherwise). Stored on the synced record (additive, no schema: an older
   build ignores it), returned in `_list` / `_get` (null when absent), compared by a `requestId` replay (images and castings; clip submits have no `requestId`); every new version must carry them
   again (nothing is inherited from an earlier version). A `yt-release-package/2`
   manifest may carry `episodeId` (read leniently: an invalid value is ignored, never a package problem). Producer API **1.48.0**.
   Nothing is inferred from tall pages, long clips, batch ids, scene ids or file names; an item without the field is not on the page.
2. **Series signal, derived.** A channel is a series in YTM once a store-backed review of it (script, image, clip, casting) names an
   episode; only then does Медиа show «Эпизоды». Same on every computer (synced documents), no manual edit, no read of the Producer's
   own channel registry (AGENTS.md §B). The package scan never decides it (cost). An explicit switch is an owner question.
3. **Read-only aggregation, one port per module.** Each review module exports an **episode reader** (`create…EpisodeReader`) that reads
   only its store snapshot and applies its own status rule: one entry per subject at its latest non-withdrawn version (script: the
   episode's latest version, per scene; images and clips: per stage + scene; castings: per character; packages: per manifest the review tab lists -- held ones and older decided uploads left out -- with the
   decision that stands for its media). No file hashing, draft pruning, lock or owner surface; package review exposes
   `readPackageEpisodeEntries` (composition: `packageEpisodeEntries`, used only by the episode composition). The new feature module
   `src/lib/episode-overview/` imports no review module; a failing port marks its stages **unavailable** in every row, the rest still
   shows (AGENTS.md §M).
4. **Status rule per stage:** no entry → none; any returned → returned; else any pending → pending; else approved
   (`approved_with_note`, `picked`, `uploaded` count as approved).
5. **The page.** Route `GET /api/channels/[channelId]/episodes` (`?view=flag` → `{ series, complete }`): Web session + the active channel,
   draft channels open (route class `episodes`, stage 4). Медиа → «Эпизоды»: one compact row per episode, 7 chips (number, name,
   status in words and mark), stages 2 and 3 joined as one pair (the Producer approves them as one step); a chip opens its review
   filtered to the episode (and stage) under a bar with «Показать все». Nothing is decided on this page.

## Consequences

- Until the Producer (and the factory, for manifests) sends `episodeId`, those stages show «нет материалов».
- Items that belong to the whole series (castings, character designs) appear only when tagged with an episode.
- The package stage reads the publishing scan through the package-review media routes' 30 s memo (the page polls once a minute; an
  owner decision drops the memo); the series flag does not scan.
- With the package-review switch off (bound channels only; a draft's is always on) an undecided package counts as approved: nothing
  waits for the owner, as on the review tab.
- Rejected: inferring the stage from image or clip shape (a guess); a channel-type column (schema change and a manual step for an
  existing channel); building the page from the owner list calls (capped at 200, and they hash files and prune drafts).
