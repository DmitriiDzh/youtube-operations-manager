# Voice casting review: the owner listens to 2–4 candidate voices of a character and picks one or returns them (BL-296)

Status: **built** on `feature/bl-296-voice-casting-review` (from `dev` 0b8aa4b3), not merged (needs «да, мерджи»). ADR 0081 and ADR 0034 Amendment 14 record
the decisions below.

Sources:
- Owner-approved table of the animated-series approval stages (project Respawn), TG 5443/5444; stage 5 is **voice casting**.
- Queue TG 5444/5445: BL-294 → BL-295 → **BL-296** → BL-297. Estimate 1–1.5 days: keep it small.
- Today the Producer sends the candidate voices as mp4 files with audio, which is clumsy.

What the owner needs (the requirement, in plain words):
1. Per character the Producer sends 2–3 audio variants (10–30 s each; mp3 / wav / m4a): candidate voices reading the same test lines,
   optionally with the test-line text and a note per variant.
2. Per variant: an audio player (play / pause, seek, time) and the text.
3. His answer: **«выбрать вариант»** (exactly one) with an optional free comment, or **«вернуть»** (none fits) with a comment saying what
   to change.
4. The answer goes back to the Producer like the other reviews: a `REVIEW-DECISION-…` file in its Inbox (review-notify) and a
   Producer API `_get` / `_list`.

## 1. Reuse or a new module

**Decision: a small new feature module `src/lib/voice-castings/`, modelled line by line on `src/lib/image-reviews/` (ADR 0076), with
the shared parts taken from `src/lib/review-items/`.** Considered:

- *A new kind inside image reviews (or clip reviews).* Rejected. An image review decides **one file per record**; a casting decides
  **one group, by naming one of its members**. The image status rule lives in `review-items` and gates the clip link (`approvedImageId`,
  ADR 0076 §6); adding an audio kind and a "pick" decision would change a contract other code relies on, and ADR 0076 already declined
  kinds for that reason. Clip reviews are video with timed comments and attachments: none of that fits.
- *A copy of script reviews (BL-295).* Rejected: a casting has no working marks, so it needs no device-local draft table and no schema
  change; a pick plus a comment is one POST.
- *The voice registry (`src/lib/voice-registry/`, ADR 0057).* Not related: it holds the channel's designed TTS voices and their
  provider handles. A casting pick unlocks nothing and never touches the registry; the variants may come from anywhere.

What is shared, not copied: the workspace file rule and the SHA-256 cache (`resolveReviewFile`, `hashReviewFile`), the deciding rule
(`earliestDecidingRecord`), the text rule (`reviewTextSchema`, `hasControlCharacters`), the ffprobe wrapper (`ffmpeg-host`),
`local-file-response` (HTTP Range for seeking), review-notify (a new kind `voice`), `draft-channels.isChannelAvailableHere`.

## 2. Contract

**Storage.** A new sync family `voice_castings` (sync-gateway `voice-castings`, Syncthing subfolder `voice-castings`): one Automerge
document per channel, a fixed genesis actor, flat maps `castings` (written once at submit) and `decisions` (fresh ids). **No database
schema change** (live stays 136). The status is derived, never stored (ADR 0061 §5).

**A casting** (`producer_voice_casting_submit`):

| Field | Rule |
|---|---|
| `channelId` | a channel connected here, or an active draft (BL-287) |
| `character` | 1–80 characters, one line (e.g. `PLAYER-A`, `Мия`) |
| `testText` | optional, 1–4000, line breaks kept: the lines every variant reads |
| `note` | optional, 1–2000: what to listen for |
| `variants` | **2–4** items (2–3 is the usual case; one spare so a fourth candidate is not refused) |
| `variants[].audioPath` | relative to the channel folder, ≤ 500 characters, the shared workspace rule |
| `variants[].label` | optional, 1–80, one line (e.g. `Nova`, `ElevenLabs Rachel`) |
| `variants[].text` | optional, 1–4000: this variant's own text when it differs from `testText` |
| `variants[].note` | optional, 1–1000 |
| `requestId` | optional idempotency key (`^[A-Za-z0-9_.:-]{1,80}$`) |

Each variant file: extension `.mp3`, `.wav`, `.m4a` or `.aac` (they play in Safari on the phone and in Chrome), at most 50 MiB, read
by ffprobe with an audio stream and a duration of 1–300 s (10–30 s is typical; the bound only catches a wrong file). A cover-art video
stream inside an mp3 / m4a is allowed. Without ffprobe on this computer the submit is refused (`voice_casting_probe_unavailable`, fail
closed: the owner never gets an unchecked file). YTM stores per variant its id (`v1`… in the given order, shown A, B, C, D), path,
size, SHA-256 and duration. No copy is made (the media-file precedent of ADR 0076 §3; script reviews copy only because the Producer's
resolver overwrites its own file): **a pick needs this computer's file of the picked variant to be the submitted one** (size and
SHA-256), and a changed file is shown.

**Other submit rules.** A path that is absolute, contains `..`, leaves the channel folder through a symlink or names another channel's
folder refuses the whole submit (`voice_casting_file_unavailable`, details.reason and details.variant); so does a missing file. The same
file twice in one casting is `voice_casting_variant_duplicate`. **One pending casting per character** (trimmed, case-insensitive):
another is `voice_casting_duplicate` (details.castingId) — withdraw the old one first. At most 50 pending per channel. A known
`requestId` with the same request answers the stored casting (`replayed: true`); with a different request it is
`voice_casting_request_conflict`. A rework is a new casting of the same character: the owner sees `v<n>` (its round).

**Owner decisions** (Web UI only): `{ action: "pick", variantId, comment? }` or `{ action: "return", comment }` (comment required).
Statuses: `pending | picked | returned | withdrawn`. The earliest owner decision counts; a Producer withdrawal only without one.

**Producer API 1.47.0**: `producer_voice_casting_submit` and `_withdraw` (DRAFT), `_list` and `_get` (READ), all `producer-only`;
`producer_get_capabilities` lists `voiceCastingTools`. Open for an active draft channel. Channel workers and the factory get none.

**Inbox file**: `REVIEW-DECISION-voice-<castingId>-<decisionId>.md` (review-notify kind `voice`), with the character, the round, the
status, the picked variant (letter, id, label, path, SHA-256, duration), every variant listed, the owner's comment verbatim and the read
tool `producer_voice_casting_get`.

## 3. Screen

Медиа → **«Кастинг»** (en «Casting»; «Голоса» is already the designed-voices card in Медиа → Музыка), right after «Сценарий», with a
badge of waiting castings (`?view=count`, the document only). Per casting, pending first:

- a header: character, `v<n>`, status, when submitted; the Producer's note; the test lines as real text (once, when shared);
- a card per variant, large: letter A/B/C, label, a native audio player (`<audio controls preload="metadata">`: play / pause, seek,
  time, served from this computer's copy with HTTP Range, the owner's browser only), its own text and note, a warning when the file is
  missing or changed here, and a big «Выбрать A» button; **one plays at a time** (starting one pauses the others); the chosen card has
  a thick green ring and «Выбран»;
- under the cards: one comment field, «Отправить выбор: вариант B» (needs a chosen variant whose file is OK) and «Вернуть — ни один не
  подходит» (needs the comment; asks once in the card, a return cannot be undone); answered castings fold below with the picked variant highlighted and the comment.

One column at phone width (390 px), two or three from `sm` / `xl`; buttons wrap to full width. Every text is a ui-text key in en and ru.

## 4. Acceptance criteria (from the requirement, before the code)

- **AC-VC-01** A submit with 2–4 variants, each an mp3 / wav / m4a / aac in the channel folder that ffprobe reads with an audio stream
  of 1–300 s and at most 50 MiB, stores a pending casting: variants `v1`… in order with size, SHA-256 and duration; the answer holds no
  absolute path.
- **AC-VC-02** One variant or five are refused (`validation_failed`); the same path twice, or two files with the same bytes (review fix 4), is `voice_casting_variant_duplicate`. Nothing
  is stored on any refusal.
- **AC-VC-03** Not audio: another extension, a file ffprobe reads without an audio stream (or cannot read), a duration outside 1–300 s,
  more than 50 MiB → `voice_casting_not_audio` (details.variant); no ffprobe → `voice_casting_probe_unavailable`.
- **AC-VC-04** A missing file, `..`, an absolute path, a symlink out of the folder, another channel's folder →
  `voice_casting_file_unavailable` (details.variant, details.reason); nothing stored.
- **AC-VC-05** Channel: not connected and not an active draft → `CHANNEL_NOT_ACTIVE`; no folder here →
  `voice_casting_workspace_unavailable`; a casting of another channel is `voice_casting_not_found` for get, withdraw, decision and audio;
  owner routes need a session (401) and the active channel.
- **AC-VC-06** `requestId` replay answers the stored casting (`replayed: true`); a different request with it is
  `voice_casting_request_conflict`; a second pending casting of the same character is `voice_casting_duplicate`.
- **AC-VC-07** Withdraw: a pending casting becomes `withdrawn`; an answered or withdrawn one is `voice_casting_not_pending`.
- **AC-VC-08** Pick: exactly one variant of that casting — an unknown `variantId` is `voice_casting_variant_not_found`, a missing one is
  `validation_failed`; the picked variant's file here must be the submitted one (`voice_casting_file_missing` /
  `voice_casting_file_changed`); the comment is optional; the status becomes `picked` with `pickedVariantId`; a second answer is
  `voice_casting_not_pending`. Each owner answer is audited (`voice:<castingId>`).
- **AC-VC-09** Return: needs a comment (`validation_failed` without, or with only spaces); carries no `variantId`; needs no file here.
- **AC-VC-10** Two computers answering offline: after sync the earliest owner answer counts; the later one is kept and does not.
- **AC-VC-11** Each owner answer writes `REVIEW-DECISION-voice-<castingId>-<decisionId>.md` naming the character, status, picked
  variant (letter, id, label, path, SHA-256), all variants and the comment verbatim; a Producer withdrawal writes nothing.
- **AC-VC-12** Producer API 1.47.0 lists exactly the four tools, `producer-only`, submit / withdraw in `draftTools`, `voiceCastingTools`
  in capabilities; no MCP path reaches the owner's surface (source scan); the tool answers carry `forChannelId`.
- **AC-VC-13** Active draft channels: the four tools are open for a draft; the family enumerates drafts; a deleted draft is refused.
- **AC-VC-14** Screen: the tab and badge; per variant a player whose source is the audio route; the chosen card marked; «Отправить
  выбор» disabled without a chosen variant (or with its file not OK), «Вернуть» disabled without a comment; answered castings show the
  pick; all text in en and ru; the audio route streams with Range to the owner's browser only (403 otherwise, 404 when not here).
- **AC-VC-15** Sync: a casting submitted on one computer and the answer given on the other reach both after one cycle; additions on both
  sides at once are all kept.
- **AC-VC-16** Nothing reaches YouTube or a paid API; a pick unlocks nothing; the voice registry is untouched.

## 5. Not built

Several picks per character (a shortlist), a comment at a moment of a variant, attachments, the owner uploading his own reference, a
pinned copy of the audio, converting mp4 to audio (the Producer sends audio files).
