# Episode view: the seven approval stages of an animated series, one row per episode (BL-297)

Status: **built** on `feature/bl-297-episode-page` (from `dev` 8ff0c67c), not merged (needs «да, мерджи»); written before the code (AGENTS.md §L). ADR 0082 and
ADR 0034 Amendment 15 record the contract decisions below.

Sources:
- Owner-approved table of the animated-series approval stages (project Respawn), TG 5440/5442/5443/5444; queue TG 5444/5445:
  BL-294 → BL-295 → BL-296 → **BL-297**. Estimate 2–3 days: small, a read-only aggregation, no decision is made here.

What the owner needs (the requirement, in plain words):
1. For an animated-series channel, Медиа gets an **«Эпизоды»** view: one compact row per episode (EP-01, EP-02 …) with the 7 approval
   stages, each with a status — **ждёт / одобрено / возвращено / нет материалов** — and a click that opens the existing review of that
   stage, filtered to that episode:
   1. Script / synopsis → «Сценарий» (BL-295)
   2. Storyboard pages → «Кадры» (BL-272 / BL-294)
   3. Animatic → «Клипы» (long clip, BL-293)
   4. Characters, sets, props → «Кадры»
   5. Voice casting → «Кастинг» (BL-296)
   6. Animation tests → «Клипы»
   7. Final episode + package → «Видео на проверку» (package review, BL-257)
2. The Producer treats 2 and 3 as one approval («сначала раскадровка, потом звук»).
3. Music channels and ordinary channels look exactly as today.
4. The page keeps working when one review module fails (§M): that stage shows «недоступно».

## 1. How an item names its episode (D1–D3)

Only script reviews have an episode today (`episodeId`, required). The other reviews know a scene, a batch, a character or a video
code — none of them an episode. Guessing from file names, batch ids or scene ids is not honest; **the Producer names the episode
explicitly**, an optional additive field on submit (the `approvedImageId` precedent, ADR 0076):

- **D1 `episodeId`** — optional on `producer_image_review_submit`, `producer_clip_review_submit`, `producer_voice_casting_submit`; the
  same pattern as script reviews (`^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$`, one rule in `review-items`). Stored on the record, returned in
  `_list` / `_get` (null when absent). Rows group by the id **upper-cased**, so `EP-01` and `ep-01` are one row.
- **D2 `episodeStage`** — images and clips each serve two stages, so a submit with `episodeId` must also say which: images
  `storyboard` (stage 2) | `design` (stage 4: characters, sets, props); clips `animatic` (stage 3) | `animation_test` (stage 6).
  `episodeStage` without `episodeId`, or `episodeId` without `episodeStage` on an image or clip → `*_episode_invalid` (VALIDATION).
  No inference from a tall page or a long clip. Voice castings (stage 5) and script reviews (stage 1) need no stage.
- **D3 packages (stage 7)** — a `yt-release-package/2` manifest may carry an optional `episodeId` (same pattern; an invalid value is
  ignored, never a package problem). The package scan passes it to package review; nothing else reads it.
- A `requestId` replay compares the new fields too (same id, another episode → `*_request_conflict`) -- images and castings only;
  clip submits have no `requestId`. Every new version must carry the fields again (only tagged items count; nothing is inherited).
- **Until the Producer (or the factory, for manifests) sends the field, that stage shows «нет материалов»** for every episode. Items
  without an episode are not shown on the page (D7).

Producer API **1.48.0** (minor, additive). The documents of the sync families take the new optional fields without a schema (an older
build ignores them). The DB schema does not change.

## 2. Which channel gets the view (D4)

YTM has no channel type or template field: the factory template `animated-series` lives in the Producer's own registry, which this
repository must not read (§B), and the draft-channel record has no kind. **Smallest honest signal, derived: a channel is a series in
YTM once a review of it names an episode** — any script review (always has one) or any image / clip / casting with `episodeId`. It is
the same on every computer (synced documents), needs no manual edit, and Respawn gets the view with its first episode-linked item.
Ordinary and music channels have none (the field did not exist before), so their Медиа stays exactly as today. The check reads only
the four store-backed modules (cheap); a package naming an episode alone does not turn the view on (a series always has a script first).
Owner question: an explicit switch instead (default: the derived signal).

## 3. Status rule (D5)

Each module reports, through a new read-only, uncapped, side-effect-free **episode reader** in its own public index (no file hashing,
no draft pruning, no owner surface), one entry per **subject** at its **latest non-withdrawn version**, with the module's own status:

| Stage | Subject (latest version wins) | approved | pending | returned |
|---|---|---|---|---|
| 1 script | the episode's latest non-withdrawn review version; each scene of it | scene `approved` | `pending` | `returned` |
| 2 / 4 images | (stage, `sceneId`) — the latest submit | `approved`, `approved_with_note` | `pending` | `returned` |
| 3 / 6 clips | (stage, `sceneId`) — the latest submit | `approved` | `pending` | `returned` |
| 5 casting | `character` — the latest casting | `picked` | `pending` | `returned` |
| 7 package | each package naming the episode **that the review tab lists** (a package held for uncommented / checking changes and an older decided upload are left out, as there) | `approved`, `uploaded`; an undecided one while the review switch is off (nothing waits for the owner) | undecided, review switch on | `returned` |

A withdrawn item counts as absent (the previous version, if any, then decides). Per episode and stage:
- no entry → **нет материалов**; any `returned` → **возвращено** (the Producer has something to fix, even if another item waits);
  else any `pending` → **ждёт**; else (all approved) → **одобрено**;
- the module's reader failed → **недоступно** for that stage in every row (the other stages still show).
Counts (approved / total) are shown in the chip's tooltip and the screen-reader label.

## 4. The page (D6–D8)

- Медиа → **«Эпизоды»** is the first review tab, shown only when the channel is a series (D4). `/media/episodes` on a non-series
  channel shows Медиа's default tab, as any unknown tab.
- One compact row per episode (sorted by id, natural order: EP-2 before EP-10): the id, then 7 chips (number + short name +
  status colour/icon; text, not colour alone). **D6: stages 2 and 3 are one joined pair** «Раскадровка → аниматик» (one frame, two
  chips, each with its own status and link) — the Producer approves them as one step, but they are reviewed in two places.
- Phone width: the chips wrap under the episode id (2 rows), each chip a ≥ 32 px target.
- **D8 click**: opens the stage's tab with an episode filter (`episodeId` + stage); the target review shows only that episode's items
  under a bar «Эпизод EP-01 · <stage> — Показать все» (clearing it shows the full list). The filter lives in Медиа's state, not the URL.
- **D7** items with no episode are not on the page (castings and character designs are often series-wide; the Producer may tag them
  with the episode they first appear in). Owner question (default: not shown).
- Text: `ui-text` keys in en + ru (§H).

## 5. Architecture

- New feature module `src/lib/episode-overview/` (§M): pure model (`model.ts`: rows, status rule) + service with **one port per
  module** (`stages.ts`), each call caught separately. It imports no review module; the composition (`index.ts`) wires each module's
  episode reader (`createScriptEpisodeReader`, `createImageEpisodeReader`, `createClipEpisodeReader`, `createVoiceEpisodeReader`) and
  the package-review composition's read-only `packageEpisodeEntries` (no owner symbol, no decision).
- Shared bits in `src/lib/review-items/episodes.ts`: the episode id pattern, its group key, the entry type.
- Route `GET /api/channels/[channelId]/episodes` (+ `?view=flag` → `{ series, complete }`; `complete: false` when a module failed, so the screen keeps what it knew): Web session + the active channel (§F), as every
  other review route; draft channels work like BL-295/296. Read-only: no POST.

## 6. Acceptance criteria (from the requirement, before code)

- **AC-EP-01** Rows: one per distinct episode (upper-cased) across all stages; sorted naturally; each row has exactly 7 stages in order.
- **AC-EP-02** Status per stage: none → `none`; any returned → `returned`; else any pending → `pending`; else `approved` — checked on
  mixed sets (returned + pending → returned; approved + pending → pending; all approved → approved).
- **AC-EP-03** Latest version wins: image v1 returned, v2 (same stage + scene) approved → approved; script v1 returned, v2 pending →
  pending; casting v1 returned, v2 picked → approved; a withdrawn latest falls back to the earlier version; only withdrawn → none.
- **AC-EP-04** `approved_with_note` and `picked` count as approved; package `uploaded` counts as approved. Review fix: the stage-7
  chip agrees with the tab it opens -- with the review switch off an undecided package is approved, never «ждёт»; a held package and
  an undecided upload are not counted (the tab does not list them); filtered to an episode, the tab's «N ждут» counts that episode.
- **AC-EP-05** One module's reader throws → that stage `unavailable` in every row, the other stages and rows unchanged; all fail →
  the route still answers 200 with every stage unavailable.
- **AC-EP-06** Series signal: a channel with no episode-linked item → `series: false` (the tab is not shown); one script review, or one
  image with `episodeId` → `true`; a failing reader does not make it true.
- **AC-EP-07** Submit contract: `episodeId` with a bad pattern → refused; image/clip `episodeId` without `episodeStage` (or the
  reverse) → refused; an unknown `episodeStage` → refused; a submit without either stays valid and stores neither; a `requestId` replay
  with another episode → `*_request_conflict`.
- **AC-EP-08** The new fields appear in the Producer's `_list` / `_get` (null when absent); Producer API 1.48.0.
- **AC-EP-09** Manifest `episodeId` (v2): a valid one reaches the package entry; an invalid one is ignored and adds no problem.
- **AC-EP-10** Route: no session → 401; a channel that is not the active one → refused (the channel-access error), the readers are
  never called; a draft channel that is active works.
- **AC-EP-11** Readers are read-only: the script reader never prunes drafts, the image reader never hashes or resolves files (source
  scan: the episode readers use only the store and the module's own status rule).
- **AC-EP-12** UI model: the tab list hides «Эпизоды» for a non-series channel and shows it for a series; an episode filter keeps only
  that episode's (and stage's) items in the target list; clearing it keeps all.
- **AC-EP-13** Every new text is a ui-text key in en and ru.

## 7. Not done

Writing anything (the page decides nothing), an episode registry or titles, items without an episode, a URL for the filter. (All
four Producer review tool families, clips included, already accept an active draft channel — `mcp/draft-tools.ts` — so Respawn can
fill every stage while it is a draft.)
