# 0081. Voice casting: the Producer submits a character's candidate voices, only the owner picks one or returns them

Status: Accepted (built and verified on `feature/bl-296-voice-casting-review`, 2026-12-08; merge into `dev` needs the owner's «да,
мерджи»). Requested in the owner-approved table of the animated-series approval stages (stage 5, TG 5443/5444), queue TG 5444/5445.
Builds on ADR 0076 (image reviews) and ADR 0066 (decisions wake the Producer); amends ADR 0034 (the Producer's tools) as its
Amendment 14.

**Date:** 2026-12-08. **Backlog:** BL-296. **Plan:** `docs/roadmap/plans/VOICE_CASTING_REVIEW_PLAN.md`.

## Context

For each character of an animated series (project Respawn) the Producer prepares 2–3 candidate voices reading the same test lines
(10–30 s each). Today they reach the owner as mp4 files with audio. He needs a player per variant, the text, and one answer: pick exactly
one variant (a comment optional) or return them all with a comment on what to change; the Producer gets the answer like the other
reviews.

## Decision

1. **A new feature module `src/lib/voice-castings/`** (AGENTS.md §M: no other feature module -- the other review queues and the voice
   registry included --, no Google client, no network) over a new sync family `voice_castings` (one Automerge document per channel:
   `castings` written once, `decisions` under fresh ids). **Not a new kind of image review:** an image review decides one file per
   record and its status rule gates the clip link (ADR 0076 §6); a casting decides one group by naming a member. **Not a copy of script
   reviews:** no working marks, so no device-local table and **no schema change**. Shared logic is taken from `src/lib/review-items/`
   (file rule, SHA-256 cache, deciding rule, text rule), `ffmpeg-host` (ffprobe) and `local-file-response` (HTTP Range).
2. **A casting** is a character (1–80), optional test lines and note, and **2–4 variants** (`v1`… in order, shown A–D), each an audio
   file already in the channel's folder: `.mp3` / `.wav` / `.m4a` / `.aac`, at most 50 MiB, read by ffprobe with an audio stream of
   1–300 s (no ffprobe: refused, fail closed). Path rules as ADR 0076 §3 (no `..`, no absolute path, real path inside the channel's
   folder). Size, SHA-256 and duration are stored; **no copy** is made (the media-file precedent of ADR 0076); a pick needs this
   computer's file of the picked variant to be the submitted one. Two variants with the same path or the same bytes are refused; the files are probed and hashed before the module's lock and re-checked under it (the BL-295 pattern). One pending casting per character (trimmed, case-insensitive), at most
   50 pending per channel, `requestId` idempotency. A rework is a new casting of the same character (`round` v2, v3…).
3. **Only the owner answers**, in Медиа → «Кастинг» (Web session + active channel): `pick` (one `variantId`, comment optional) or
   `return` (comment required). Statuses `pending | picked | returned | withdrawn`; the earliest owner answer counts (ADR 0061 §5), a
   Producer withdrawal only without one. Each answer is audited on its computer (`voice:<castingId>`); an answer is decided once its
   record is stored (a failing audit or nudge after it is only logged, BL-295 review fix 2).
4. **The Producer** gets four `producer-only` tools, Producer API 1.47.0: `producer_voice_casting_submit` / `_withdraw` (DRAFT), `_list` /
   `_get` (READ), open for an active draft channel (BL-287). Channel workers and the factory get none.
5. **Each owner answer wakes the Producer:** review-notify kind `voice`, one file `REVIEW-DECISION-voice-<castingId>-<decisionId>.md`
   with the character, round, status, the picked variant (letter, id, label, path, SHA-256, duration), every variant and the comment;
   a later answer that an earlier one of the other computer decides says it does not count.
6. A pick unlocks nothing and never touches the voice registry (ADR 0057); nothing reaches YouTube or a paid API.

## Consequences

- The audio reaches only the owner's browser (this computer, or his phone through the proxy's remote gate), from this computer's copy.
- Two computers answering offline: the earlier answer counts; the later is kept and named as not counting in its Inbox file.
- Not built: a shortlist of several picks, comments at a moment of a variant, attachments, converting mp4 to audio.

## Compatibility / migration impact

New sync family (older builds ignore it); no schema change (stays 136); Producer API 1.47.0 additive; a new review-notify kind. Agent and
Factory APIs unchanged.
