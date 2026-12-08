# 0080. Script-by-shot review: the Producer submits an episode's resolved shot cards, the owner answers per shot and sends per scene

Status: Accepted (built and verified on `feature/bl-295-script-shot-review`, stages 1–4, 2026-12-08; merge into `dev` needs the owner's «да, мерджи»). Requested by owner TG 3080/3090 via the Respawn Producer, queue TG 5444/5445, 2026-12-08. Builds on ADR 0076 (image reviews),
ADR 0061 and its amendment 1 (clip reviews, the device-local draft), ADR 0066 (decisions wake the Producer); amends ADR 0034 (the
Producer's tools) as its Amendment 13.

**Date:** 2026-12-08. **Backlog:** BL-295. **Plan:** `docs/roadmap/plans/SCRIPT_SHOT_REVIEW_PLAN.md`.

## Context

The owner reviews an animated episode's script shot by shot (516 shots in Respawn EP-01). Image review (ADR 0076) answers one still per
record, caps a batch at 40 and writes one Inbox file per still; the Producer uses it as a stopgap with the text in the note. The owner
wants one shot at a time with the text as real UI text, the whole episode in one review, and answers sent per scene or per episode.

## Decision

1. **A new feature module `src/lib/script-reviews/`** (AGENTS.md §M; imports neither image-reviews nor clip-reviews) over a new sync
   family `script_reviews` (one Automerge document per channel: `reviews` written once, `decisions` with fresh ids). Shared logic is
   taken from `src/lib/review-items/` (file rule, SHA-256 cache, deciding rule; the image kinds and the comment-text rule move there).
2. **The input is the Producer's resolved shot-cards file** (`ytm-shot-cards/1` or today's bare array), validated by one pure parser
   (`shot-cards.ts`). Structured `lines[]` / `action` are shown when present; otherwise `note` is shown verbatim, never parsed. Unknown
   fields are ignored and reported. A text file is the fallback when there are no shots (paragraphs). No batch cap; a 3000-card safety bound.
3. **The text is pinned, not put into the synced document:** at submit YTM writes its validated copy once to the channel's
   `99 Data Exchange/From YTM/script-reviews/<reviewId>/cards.json` (the Producer's resolver overwrites its own file name on every
   run) and stores that copy's size and SHA-256, plus per shot the frame's SHA-256 and a content hash; a changed copy blocks answering.
   Each send record carries the text of the shots it reports with a comment. A new version (`episodeId` + 1, whole episode or only
   the reworked scenes) pre-marks «ок · из v<n>» every shot whose content hash matches a shot of a lower version of the same episode
   and channel whose scene's deciding send said «ок» (the newest such answer counts; a «вернуть», an unsent draft or a frame missing
   here gives none). Derived on read, never stored; changeable; it counts as «ок» for «Одобрить сцену», which confirms it, and never
   sends by itself («Отправить серию» picks scenes by the owner's own marks only).
4. **Working marks are a device-local draft** (schema 136 `script_review_drafts`, the v126 / v135 precedent); **a send is an immutable
   decision** per scene (or several scenes at once); a scene's earliest send decides (ADR 0061 §5); sent scenes are read-only.
5. **Only the owner marks and sends** (Медиа → «Сценарий», session + active channel, audit `script:<reviewId>`). The Producer gets four
   `producer-only` tools, Producer API 1.46.0: `producer_script_review_submit` / `_withdraw` (DRAFT), `_list` / `_get` (READ). Each
   send writes one `REVIEW-DECISION-script-<reviewId>-<sendId>.md` (review-notify kind `script`).
6. Nothing in a script review unlocks an upload, a package or a clip.

## Consequences

- A new version of the cards is a new review; the older one stays answerable until the Producer withdraws it.
- It works on draft channels (BL-287) through the same touchpoints as image review (inventory, MCP draft gate, open-draft overlay,
  draft-aware Inbox root).
- Unsent marks are not visible on the owner's other computer (the phone uses the Mac's server and sees them).
- The 99 stopgap cards in «Кадры» are not migrated.

## Compatibility / migration impact

New sync family (older builds ignore it); schema 136 adds one table; Producer API 1.46.0 additive; a new review-notify kind. Agent and
Factory APIs unchanged. No YouTube call.

## Amendment 1 (2026-12-08, independent review fixes; plan §12)

- **Carry-over, decision 3, narrowed:** "the same content" is the shot's text (lines, action, note) and its frame's bytes; timing is
  not content. A shot with no text and no frame never carries an «ок» (all such shots share one content hash). Only a scene that still
  waits shows a pre-mark: a withdrawn scene shows no carried «ок» and none of the owner's marks.
- **Marks, decision 4, made precise:** a send is decided once its record is stored (a failing audit, mark removal or Inbox nudge
  after it is only logged). Marks of a review that no longer waits are pruned by the owner's list under the module's lock, with the
  waiting reviews read again inside it, and only once untouched for 60 minutes (the clip-reviews rule, BL-293 review fix 1).
