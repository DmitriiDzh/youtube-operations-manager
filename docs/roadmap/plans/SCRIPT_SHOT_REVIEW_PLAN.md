# Script-by-shot review: the owner reads an episode one shot at a time and answers per shot (BL-295)

Status: **stages 1–4 built** on `feature/bl-295-script-shot-review` (from `dev` ad935eb4), not merged (needs «да, мерджи»). ADR 0080
and ADR 0034 Amendment 13 (Accepted) record the decisions below; what the build changed against this plan is in §12.

Sources:
- Owner TG 3080 (via the Respawn Producer): a "script-by-shot" review of an animated episode: shot id + board frame + speaker + line +
  duration, a comment per shot; when there are no shots, plain text per paragraph.
- Owner TG 3090: one shot at a time, the text as real YTM text (never baked into an image), the whole episode in one review, **no
  40-item cap**; sheets with many shots on one page were rejected.
- The shape confirmed by the Producer for the coordinator (2026-12-08): the start screen is ONE shot (frame large, text to its right,
  ← / → and arrow keys, a comment and «ок / вернуть» per shot); the list of all shots is navigation only, grouped by scene, each row a
  mini thumbnail, speaker, start of the line and a status; a summary per scene with «одобрить сцену» = every shot ок without comments,
  and per-scene progress; the answer goes back to the Producer per scene or per episode as a REVIEW-DECISION; **no text editing in
  YTM, comments only**.
- Owner TG 5444/5445: queue BL-294 (done) → **BL-295** → BL-296 → BL-297.
- Today's stopgap: the Producer sends each shot as an image review (Медиа → «Кадры», ADR 0076) with the text in the note; 99 cards of
  SC-01..08 sit there now.

Templates (reused, not duplicated): image reviews (ADR 0076, `src/lib/image-reviews/`, BL-294's viewer), clip reviews with comments at
moments and the device-local draft (ADR 0061 amendment 1, BL-293, schema 135), `src/lib/review-items/` (the workspace file rule, the
SHA-256 cache, the deciding rule), `src/lib/timed-comments/` (`clockOf`), `review-notify` (ADR 0066, the Producer's Inbox file),
BL-287's `draft-channels.isChannelAvailableHere`. No YouTube write, no YouTube read, no paid call anywhere in this feature.

## 1. Input contract: the resolved shot-cards file

The Producer submits **the resolved shot-cards file it already writes** (`06 Workflows/18 Shot_Cards v1/run.py` output, e.g.
`99 Data Exchange/To Producer/2026-12-07-respawn-ep01-shot-cards.json`, 516 cards), never raw `shots.json` / `board.json`: resolving
script lines, word ranges, SERIES sub-lines and missing timings is the Producer's pipeline, and YTM must not learn its formats.

**File.** UTF-8 JSON inside the channel's folder (the shared workspace rule), at most 8 MiB. Either a bare array of cards (today's file)
or an envelope `{ "format": "ytm-shot-cards/1", "cards": [...] }`; anything else is `script_review_cards_invalid`.

**A card** (file order = shot order; scenes grouped in order of first appearance):

| Field | Required | Rule |
|---|---|---|
| `shot` | yes | `^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$` (`SC-01.01`, `SC-07.03b`); unique in the file |
| `scene` | yes | same pattern (`SC-01`) |
| `imagePath` | yes | relative to the channel root, ≤ 500 chars, resolved by the shared rule (§2) |
| `seconds` | yes | duration, finite, 0 ≤ s ≤ 600 (`run.py` falls back to `0.0` when no timing is known; such a card is also `approx`) |
| `startSeconds` or `start` | one of them | number ≥ 0, or `m:ss` / `h:mm:ss` (today's file has `start`) |
| `approx` | no | boolean, default false; shown as «≈» before start and duration |
| `lines` | no | ≤ 20 items `{ speaker: string \| null, text, kind?, delivery? }`: `text` 1–2000 chars, `speaker` ≤ 80, `kind` ≤ 20 (`dialogue`, `series`, `vocal`, `insert`…, shown as a small label), `delivery` ≤ 80 |
| `action` | no | ≤ 4000 chars, the action / stage direction |
| `note` | no | ≤ 4000 chars, line breaks kept |

**Why these fields.** The owner's row is shot id + frame + speaker + line + duration. A shot can carry several speakers (SC-07.05:
PLAYER-A and PLAYER-B), a word-range excerpt with «…», a SERIES sub-line and an action, so a single `speaker`/`line` pair is not enough:
`lines[]` + `action` is the structure `run.py` already builds before it joins everything into `note` (the `shots-sample.json`
`resolved_script_lines` has the same `kind` / `character` / `text`). The rest of the sample (`shots_json_entry` camera, chars, props;
`board_shot_frame.rect`) is production data the owner does not review and is not part of the contract.

**Structured text first, `note` verbatim as the fallback.** When a card has `lines` or `action`, the screen shows those. When it has
neither, `note` is shown **verbatim** as plain text (line breaks kept) -- YTM never parses `note` (its header and `[action]` markers are
the resolver's formatting, not a contract). Today's file therefore works unchanged on day one (as text blocks); the Producer is asked to
add `lines` / `action` (and `startSeconds`) to `run.py`'s output for the speaker column and the list rows. A card with none of
`lines`, `action`, `note` (or only whitespace) is allowed and shown «без текста» (a pure visual shot).

**Unknown fields** in a card or the envelope are ignored, not stored, and their names returned once in the submit answer
(`ignoredFields`, sorted, distinct) -- the resolver may grow without breaking the owner's review. A known field with a wrong type or out of
range refuses the whole submit (`script_review_cards_invalid`, details: card index, shot, field) -- never a silently dropped card.

**Bounds.** 1–3000 cards (a safety bound, ~6× today's 516; there is **no batch cap** like image review's 40), control characters
refused except a line break in `text` / `action` / `note`.

**Checked against the real file (2026-12-08, read-only `python3 -I` pass over the 516 cards):** every `shot` and `scene` matches the id
pattern (`SC-07.03b` included), every `start` is `m:ss`, no duplicate shot, `seconds` 0.5–6.0, all seven fields present on every card,
`note` at most 602 characters. So AC-SR-01 is expected to pass on today's file without a resolver change.

**0 shots.** A cards file with an empty array is refused (`script_review_no_shots`, details hint "submit the episode text with
`source.kind: text`"): there is no text in it to fall back to.

**Paragraph fallback (no shots yet).** `source: { kind: "text", path }` names a `.md` / `.txt` script inside the channel folder (UTF-8,
≤ 1 MiB). Paragraphs = text split on one or more blank (whitespace-only) lines, each trimmed, empty ones dropped; ids `P-001`, `P-002`…
in order (stable for the same file); 1–3000 paragraphs, each ≤ 8000 chars; zero paragraphs → `script_review_empty`. Shown as plain text
(a `#` heading is just text, no markdown rendering), one group «Текст», no frame column.

## 2. Validation at submit and when shown

**Submit input** (`producer_script_review_submit`, strict -- an unknown field is `validation_failed`, so a submit can never carry a
verdict):

```text
{ channelId,
  episodeId,            // 1–40, ^[A-Za-z0-9][A-Za-z0-9._-]*$ ("EP-01")
  source: { kind: "shot_cards" | "text", path },   // path relative to the channel root, ≤ 500 chars
  title?,               // ≤ 120, one line ("Respawn EP-01 · board v2")
  note?,                // ≤ 2000, what changed since the last version
  requestId? }          // ^[A-Za-z0-9_.:-]{1,80}$, idempotency
```

Answer: `{ review (the view), replayed, ignoredFields, missingImages }`. Error codes: `validation_failed`, `CHANNEL_NOT_ACTIVE`,
`script_review_workspace_unavailable`, `script_review_file_unavailable` (source missing / not a regular file / over 8 MiB or 1 MiB),
`script_review_path_outside`, `script_review_cards_invalid`, `script_review_no_shots`, `script_review_empty`,
`script_review_image_invalid`, `script_review_duplicate`, `script_review_too_many_pending`, `script_review_request_conflict`, the
device mutation gate's refusal. Withdraw / list / get take `{ channelId, reviewId }` / `{ channelId, episodeId?, status?, limit? }` /
`{ channelId, reviewId, sceneId? }`.

**Versions and rework.** `version` is assigned by YTM: 1 + the highest version of the same `episodeId` in the channel. A new version
may hold the whole episode or **only the reworked scenes** (a smaller cards file -- the usual answer to a «вернуть»). An older pending
version stays answerable until the Producer withdraws it. The same `episodeId` with the same source SHA-256 already pending is
`script_review_duplicate`; a changed file under the same name is simply a new version.

**YTM's own copy (why the Producer's file may change afterwards).** `run.py` writes a fixed name (`<prefix>-shot-cards.json`), so a
re-run overwrites the file the owner is reading. At submit YTM therefore writes the validated, normalized cards (or paragraphs) once
to the channel's `99 Data Exchange/From YTM/script-reviews/<reviewId>/cards.json` (the shared `workspace-exchange.resolveFromYtmFolder`,
as clip attachments since BL-246; temporary name, re-hash, rename) and pins **that** copy (size + SHA-256). The screen and the
Inbox file read the copy; the Producer's original can be overwritten freely. The copy travels with the channel folder, so the owner's
other computer reads it there.

- Mutation gate (device handoff / recovery), the channel **available here** through `draft-channels.isChannelAvailableHere` (a
  connected channel or an active draft of this computer; Respawn works as either) → `CHANNEL_NOT_ACTIVE`; workspace set here →
  `script_review_workspace_unavailable`.
- The source file and every `imagePath` go through `review-items.resolveReviewFile` (the shared `workspace-exchange` rule: relative, no
  empty / `.` / `..` segment, not absolute, the real path strictly inside the channel workspace's real path, a regular file).
- **A path that escapes the channel root** (absolute, `..`, a symlink out, another channel's folder) refuses the **whole submit**
  (`script_review_path_outside`, details: shot) -- one bad card means a bad resolver run.
- **A missing PNG** (the path is valid but no file there) does **not** refuse: the shot is stored with `image: null`, the owner reviews its
  text with a «кадра нет» placeholder, and the answer lists `missingImages` (shot ids). A file that exists but is not PNG/JPEG by its
  header, or is outside 16–16384 px / 50 MiB, refuses the submit (`script_review_image_invalid`, details: shot).
- At submit YTM stores the source file's size and SHA-256 and, per shot, the image's size and SHA-256 and a `contentHash` (SHA-256 of
  the shot's normalized text fields + image SHA-256). 516 images of ~100 KB are hashed once.
- **When shown** YTM's copy (above) is re-read; size and SHA-256 must match, else the review is shown «файл изменён» and nothing can
  be marked or sent (only a hand edit of YTM's own copy can cause this; the Producer submits a new version). Each frame is
  re-resolved and served only if its SHA-256 matches («кадр изменён» / «кадра нет на этом компьютере» otherwise). «ок» on a shot
  needs this computer's frame to match (as image review's approvals), unless the shot had no frame at submit (`image: null`, then the
  «ок» is on the text only and the send says so); «вернуть» is always allowed.
- At most 20 pending reviews per channel (`script_review_too_many_pending`); duplicates as above; `requestId` idempotency exactly as
  image review (same request → the stored review, `replayed: true`).
- **Draft channels (BL-287; Respawn may be one).** The review must work on an active draft exactly as image review does there, so
  stage 1 touches each draft point by name: `draft-channels/inventory.ts` lists the family `script_reviews` as `draft_per_channel`;
  `src/mcp/draft-tools.ts` admits the four `producer_script_review_*` tools through the MCP draft gate (`CHANNEL_NOT_BOUND` stays for
  every YouTube tool); the "connected here" port is `isChannelAvailableHere`; the owner routes work under the open-draft overlay
  (`users.open_draft_id`) like `/image-reviews`; the review-notify writer uses the draft-aware Inbox root. The draft production tests
  (`draft-channels/reviews.production.test.ts`, `mcp/draft-channels-reviews.test.ts`) get the new family and tools.
- **Wrong channel → fail closed.** Every owner route checks the session's active channel equals `[channelId]` and the review belongs
  to that channel's document; a review id of another channel is `not_found`. The Producer's tools act on one channel per call inside
  its scope (ADR 0034).
- The shared SHA-256 cache `REVIEW_HASH_CACHE_MAX` (500) is below one episode's 516 frames: raised to 4000 (entries are ~100 bytes;
  clips and stills unaffected).

## 3. Storage

- **New sync family `script_reviews`** (sync-gateway `script-reviews`, Syncthing subfolder `script-reviews`, one Automerge document per
  channel, fixed genesis actor; the image-reviews shape): `reviews` (written once at submit: id, episodeId, version, title, note,
  source `{kind, path, sha256}` (the Producer's file as submitted), copy `{path, sizeBytes, sha256}` (YTM's copy, §2),
  `shots: [{ shotId, sceneId, image: {path, sizeBytes, sha256} | null, contentHash }]`, submittedAt, device, requestId) and `decisions`
  (fresh ids: the owner's sends and the Producer's withdrawal).
- **The text is not copied into the document.** It stays in YTM's pinned copy in the channel folder (§2): an episode's 185 KB per
  version would grow the synced document forever. Every send record carries the text of each shot it reports with a comment (§5), so
  the Producer receives the words the owner commented on even if the copy is later removed.
- **The owner's working marks are a device-local draft** (the BL-293 / v126 precedent): table `script_review_drafts` (**schema 136**,
  additive) `(channel_id, review_id, shot_id, verdict ok|return, comment, updated_at)`, stamp-guarded (`script_review_draft_changed`),
  removed when its scene is sent, pruned when the review is no longer pending. Marks change freely until the scene is sent. The phone
  (Tailscale) uses the Mac's server, so it sees the same draft; a second computer's marks are not visible until sent (open question 1).
- **Send = immutable decision.** A send record `{ id, reviewId, by: "owner", at, device, scenes: [{ sceneId, status: approved |
  returned, shots: [{ shotId, verdict: ok | return | unseen, comment?, contentHash, text? }] }] }`. A scene's decision is its earliest
  send (time, then id; ADR 0061 §5 via `review-items.earliestDecidingRecord`); a later send of the same scene from another computer is
  kept and does not count. After a scene is sent its shots are read-only (what was sent is shown). A Producer withdrawal counts only
  for scenes not yet sent.
- Status per review is derived: `pending` (a scene unsent), `answered` (all scenes sent), `withdrawn`.

## 4. The owner's screen (Медиа → «Сценарий»)

- New Media tab «Сценарий» (`MEDIA_TABS` value `script`, after «Кадры»), own error boundary in `production-panel.tsx`, badge = pending
  reviews (`?view=count`, document only). Opening a review lands on its **first unseen shot** (first shot if none).
- **One shot** (start screen): the frame large on the left (480×270 boards fit the column up to 960 px wide, see open question 4); to its
  right as **real text**: shot id, scene, start and duration (`clockOf`, «≈» when approx), then each line (speaker in bold, `kind` /
  `delivery` as a small label, the text), the action under «Действие», or the verbatim `note`. Text is rendered as plain text nodes with
  `white-space: pre-wrap` -- no markdown or HTML interpretation. Below: the comment field (multi-line, ≤ 2000) and «ок» / «вернуть»
  («вернуть» needs a comment; «ок» with text in the field asks to clear it first, so «ок» means "no remarks"). Changing an answer is
  allowed until the scene is sent.
- **Moving:** ‹ › buttons, ← / → keys (not while the comment field or a button has text focus), Home / End; after «ок» the next shot
  opens. A counter «Кадр 37 из 516 · SC-03».
- **Scene bar** above the shot: progress of the current scene («SC-03 · 12 из 30 · ок 10 · комментарий 2 · не смотрел 18»),
  «Одобрить сцену» (enabled only when every shot of the scene is «ок»; sends it approved), «Отправить сцену» (sends it as is: returned
  when any shot has a comment; unseen shots are reported as `unseen`). «Отправить серию» in the header sends every unsent scene that has
  at least one mark, one send record, with a confirmation in the page that names the counts (no browser dialog).
- **List** (navigation only): a button «Все кадры» opens a side panel (a full-screen layer on the phone) grouped by scene, scenes
  collapsible with their progress and sent status; rows: mini thumbnail (the 480×270 file itself, `loading="lazy"`), shot id, speaker,
  the start of the first line (or of the action / note), status chip «не смотрел / ок / комментарий / отправлено». Clicking a row
  opens that shot; the list never replaces the one-shot view. 516 rows plus scene headers render without a cap (collapsed scenes and
  lazy images keep it light; virtualization only if the build measures it slow).
- **Phone:** the text goes below the frame; the list is a layer.
- **Paragraph mode:** the same screen without the frame column: «Абзац 12 из 140», the paragraph text, comment, «ок / вернуть»; one
  group «Текст» (so «Отправить сцену» = the whole text).
- All texts are `src/lib/ui-text/locales/{en,ru}/scriptReviews.ts` keys (§6.9 item 11).
- **No text editing:** nothing on the screen changes the script or the cards; only comments and verdicts.

## 5. Returning the decision to the Producer

- **Inbox file** (ADR 0066, `review-notify` new kind `script`, `composition/review-notify.ts` `scriptNoticesOf`): one file per send
  `REVIEW-DECISION-script-<reviewId>-<sendId>.md`, nudged by the send. Context lines: episode, version, source path and SHA-256, scenes
  and their status, counts. A section per scene: every commented shot as a `shotId · start` bullet with sub-bullets `Line:` (one per line), `Action:` (only when there is one), `Text:` (a verbatim note) and `Owner's comment:` (§12 final fix 3; the shot's text
  from the pinned file at send time), the ids of «ок» shots on one line, the `unseen` ids on another. Read tool:
  `producer_script_review_get <reviewId>`. This needs one additive optional field on `ReviewDecisionNotice` (`scriptScenes?`, like
  `timedComments?` for BL-293) and its section in `review-notify/render.ts`; files of other kinds are unchanged.
- **Producer tools (Producer API 1.46.0, `producer-only`)**: `producer_script_review_submit` and `_withdraw` (DRAFT), `_list` and
  `_get` (READ). `_get` returns the review, per scene the deciding send (status, sentAt, device) and per shot `{ shotId, sceneId,
  verdict, comment, contentHash, text? }` (`text` = the lines / action / note as sent for commented shots), plus `missingImages`.
  Channel workers and the factory get none; no MCP path can mark or send (boundaries test). `producer_get_capabilities` lists
  `scriptReviewTools`.
- Nothing unlocks an upload, a package or a clip: a script review is advice to the Producer only.

## 6. Module layout and reuse (AGENTS.md §D, §M)

- `src/lib/script-reviews/`: `contracts.ts` (ports, limits, views, error codes), `schemas.ts` (strict tool inputs; owner draft and send
  inputs), `shot-cards.ts` (pure parser + validator of the cards file and the paragraph splitter -- the single owner of the contract in
  §1), `model.ts` (pure: deciding send per scene, scene progress, review status, first unseen shot), `services.ts` (Producer
  `submit/withdraw/list/get`, owner `ownerList/ownerWaiting/ownerGet/saveDraft/send/shotImage`), `adapters/` (draft table), `index.ts`
  (wiring: `review-items` files, `media-preview` header probe, `isChannelAvailableHere`, lock, audit `script:<reviewId>`,
  review-notify nudge).
- Reused, not copied: `review-items` (`resolveReviewFile`, `hashReviewFile`, `earliestDecidingRecord`; the PNG/JPEG kinds constant and
  the "trimmed text with line breaks, no control characters" rule move there from image-reviews, which re-exports them unchanged),
  `timed-comments.clockOf`, `media-preview` (header probe), `local-file-response` (frame streaming), `review-notify`. The comment at a
  moment (`TimedCommentsBox`) is **not** used: a shot comment has no moment.
- script-reviews imports neither image-reviews nor clip-reviews and they do not import it (source-scan test); disabling or breaking it
  leaves Медиа's other tabs working (own error boundary, own family, own routes).
- Owner routes `/api/channels/[channelId]/script-reviews` (`GET` list, `?view=count`), `/[reviewId]` (`GET` with the parsed cards, file
  states and this computer's draft), `/[reviewId]/draft` (`PUT`), `/[reviewId]/send` (`POST { sceneIds } | { all: true }`),
  `/[reviewId]/shots/[shotId]/image` (owner browser only, `isOwnerBrowserRequest`). The only callers of the owner core (source scan).

## 7. Stages (one branch; merge after the owner's «да, мерджи»)

1. **Core:** `shot-cards.ts` + tests from §1/§8, the sync family, YTM's copy in `From YTM`, schema 136 draft table, services, Producer
   tools (1.46.0), review-notify kind `script` (+ `scriptScenes?` and its render section), the shared-rule moves into `review-items`,
   cache bound 4000, the draft-channel touchpoints of §2.
2. **Owner screen:** routes, the tab, one-shot view, scene bar, list panel, paragraph mode, ui-text en + ru.
3. **Carry-over of unchanged answers** (recommended inside this branch, open question 7): a new version of the same episode pre-marks
   as «ок · из v<n>» every shot whose `contentHash` equals a shot whose deciding send said «ок» in an earlier version; shown as such,
   changeable, a scene of only carried-over shots still needs «Одобрить сцену». So 5 reworked shots do not mean re-reading 511.
4. **Docs and review** (DEVELOPMENT_PLAYBOOK §6.12): `docs/system/media-review.md` section + its `docs/SYSTEM_MAP.md` row,
   `docs/system/component-status.md`, `docs/architecture/media-review.md` + its `docs/ARCHITECTURE.md` row,
   `docs/architecture/persistence-tests.md` (schema 136), `docs/interfaces.md` (the Producer tools and the owner routes),
   `docs/AGENT_OPERATIONS_INTERFACE.md` if it lists Producer tools, ADR 0080 / 0034 Amd 13 → Accepted on merge, BACKLOG and
   ROADMAP_STATUS, independent review.

Not built: text editing, attachments to a shot comment, comments at moments inside a shot, migrating the 99 «Кадры» cards (§10).

## 8. Acceptance criteria (written from the requirement, AGENTS.md §L)

Contract and submit:
- **AC-SR-01** The real EP-01 file (516 cards, 22 scenes, 12 `approx`) submits: 516 shots in file order, scenes SC-01… in order of
  first appearance, no cap error. *(Updated at stage 4: the real files carry `episodeId` / `requestId`, which are not card fields, so
  `ignoredFields` lists them and is not empty.)*
- **AC-SR-02** 3000 cards submit; 3001 → `script_review_cards_invalid` (count). 40 and 41 cards both submit (image review's cap does
  not apply).
- **AC-SR-03** A card with only `note` shows the note verbatim (including `PLAYER-A:` lines and `[action]`), never split into speaker /
  text; a card with `lines` shows each speaker and text separately and ignores `note`.
- **AC-SR-04** A card with an unknown field `camera` submits; `ignoredFields: ["camera"]`; `_get` never returns `camera`.
- **AC-SR-05** `seconds: "2.5"` (string), `seconds: -1`, `seconds: 601`, a duplicate `shot`, `shot: "SC 01"` and
  `lines: [{ speaker: "A", text: "" }]` each refuse the whole submit with card index and field; nothing is stored. `seconds: 0` with
  `approx: true` is accepted.
- **AC-SR-06** `start: "2:24"` and `startSeconds: 144` give the same start; `approx: true` shows «≈2:24 · ≈0.7 s».
- **AC-SR-07** A card with no `lines`, `action` or `note` (or `note: "   "`) is accepted and shown «без текста».
- **AC-SR-08** An empty array → `script_review_no_shots`; a text source with only blank lines → `script_review_empty`.
- **AC-SR-09** Paragraph mode: `"A\n\n\nB\n  \nC"` → P-001 "A", P-002 "B", P-003 "C"; `# Title` stays literal text.
- **AC-SR-10** `imagePath` `../06 Respawn/x.png`, `/Volumes/…/x.png`, a symlink pointing outside the workspace, and a path into another
  channel's folder each refuse the whole submit `script_review_path_outside` naming the shot.
- **AC-SR-11** One PNG deleted before submit: the submit succeeds, `missingImages: ["SC-01.03"]`, that shot shows «кадра нет» and can be
  answered «вернуть»; «ок» on it is allowed (text-only) and the send marks it `image: null`.
- **AC-SR-12** A `.png` that is a JPEG or a text file → `script_review_image_invalid`.
- **AC-SR-13** Channel not available here (not connected; a deleted / bound draft) → `CHANNEL_NOT_ACTIVE`; no workspace →
  `script_review_workspace_unavailable`; paused device → the mutation gate's refusal.
- **AC-SR-14** Same `requestId` twice → the same review, `replayed: true`; same id, different source → `script_review_request_conflict`.

Owner surface:
- **AC-SR-15** Wrong channel fails closed: the owner route with another channel active, or a review id of channel B under channel A,
  answers `not_found` / `CHANNEL_NOT_ACTIVE` and reveals nothing; no Producer or worker MCP tool can mark or send (source scan).
- **AC-SR-16** The Producer's own cards file overwritten after submit → the review still shows and sends the submitted text (YTM's
  copy). YTM's copy changed by one byte → the review shows «файл изменён», draft save and send refuse `script_review_source_changed`.
- **AC-SR-17** A frame changed after submit → that frame is not served and «ок» on that shot refuses `script_review_image_changed`;
  «вернуть» is allowed.
- **AC-SR-18** «вернуть» without a comment refuses; «ок» with a non-empty comment refuses; a 2001-char comment refuses.
- **AC-SR-19** «Одобрить сцену» is refused while any shot of the scene is unseen or commented; with all «ок» it sends `approved`.
- **AC-SR-20** «Отправить сцену» with 2 commented and 3 unseen shots sends `returned` with those verdicts; the scene's shots become
  read-only; a second send of the scene → `script_review_scene_already_sent`.
- **AC-SR-21** Two computers send the same scene offline: after sync the earlier send decides, the later is kept; the Producer's `_get`
  shows the earlier.
- **AC-SR-22** «Отправить серию» sends every unsent scene with at least one mark in one record and writes one Inbox file.
- **AC-SR-23** The Inbox file lists each commented shot with its id, start, speaker and text from the file and the comment, the «ок» ids
  and the unseen ids; `producer_script_review_get` returns the same verdicts and comments.
- **AC-SR-24** Withdrawal by the Producer after SC-01 was sent: SC-01 stays decided; the other scenes become `withdrawn`; marking them
  refuses.
- **AC-SR-25** The draft survives a page reload; a stale save (older stamp) → `script_review_draft_changed`; sending a scene removes its
  draft rows.
- **AC-SR-25a** On an **active draft channel** (BL-287): submit through the Producer's draft key succeeds, the owner (draft open) marks
  and sends a scene, and the REVIEW-DECISION file lands in the draft's Inbox; the same on a deleted or bound draft → `CHANNEL_NOT_ACTIVE`
  / `CHANNEL_NOT_BOUND` as for image review.
- **AC-SR-25b** Rework: after SC-03 is returned, a cards file with only SC-03 submits as v2 of the same `episodeId`; v1 stays as sent;
  the same unchanged file again → `script_review_duplicate`.
- **AC-SR-25c** Carry-over (stage 3): in v2, a shot with the same `contentHash` as a shot sent «ок» in v1 opens pre-marked «ок · из v1»;
  a shot whose text or frame changed opens unseen; the owner can change a carried-over mark before sending.

Screen:
- **AC-SR-26** The start screen is one shot (the first unseen), never the list; the list opens only from «Все кадры».
- **AC-SR-27** ← / → move between shots; while the comment field has focus they move the caret, not the shot.
- **AC-SR-28** Text with `<b>`, `*stars*` and a line break shows literally, the line break kept (plain text nodes).
- **AC-SR-29** The list shows all 516 rows grouped under 22 scene headers with per-scene progress; no «показаны первые N».
- **AC-SR-30** At phone width the text is below the frame and the list is a full-screen layer.
- **AC-SR-31** Every new string exists in en and ru (the ui-text tests).
- **AC-SR-32** Image reviews and clip reviews keep their behaviour and tests unchanged; a thrown error in the «Сценарий» tab leaves
  «Кадры» and «Клипы» working.

## 9. Compatibility

Additive: a new sync family (older builds ignore it), schema 136 (one new table), Producer API 1.46.0 (new tools only), a new
review-notify kind. Agent API and Factory API unchanged. No YouTube call. The only channel files YTM writes are its own copy under
`99 Data Exchange/From YTM/script-reviews/` (the From YTM area, as clip attachments) and the Inbox file of the existing review-notify
writer; the Producer's files are never changed.

## 10. Open questions for the owner (plain words, with the default we build if there is no answer)

1. **Unfinished answers on two computers.** Your «ок» and comments are kept on the computer you are using until you send the scene
   (the phone uses the Mac, so it sees the same). *Default: like that; say if you want unfinished answers to follow you to the other
   computer.*
2. **«Одобрить сцену».** *Default: the button works only when you have already marked every shot of the scene «ок»; it does not mark
   unseen shots for you.*
3. **A shot without its picture.** *Default: you can still read and answer its text; it shows «кадра нет».*
4. **Small board pictures.** The frames are 480×270, so shown large they are a bit soft. *Default: show them up to twice their size;
   if you want sharper, the Producer exports larger frames.*
5. **The 99 shots already in «Кадры» (SC-01..08).** *Default: no transfer; once «Сценарий» works, the Producer sends the whole
   episode there and withdraws the unanswered ones in «Кадры»; your answers already given there stay where they are.*
6. **Paragraph mode.** *Default: when an episode has no shots yet, the Producer sends the script text and you see one paragraph at a
   time, the same way.*
7. **Re-checking a reworked episode.** *Default: the Producer resends only the returned scenes, and inside them the shots that did not
   change come pre-marked «ок · из v1» for you to confirm with «Одобрить сцену»; changed shots start unseen.*
8. **«ок» with a remark.** *Default: «ок» means "no remarks"; any remark goes with «вернуть». Say if you want «ок, но…» (approved with a
   note, as in «Кадры»).*

## 11. Asks to the Producer (not the owner)

- Add `lines: [{ speaker, text, kind, delivery }]`, `action` and `startSeconds` to `run.py`'s cards (it already builds them before
  joining `note`). Until then every shot shows its `note` verbatim and the speaker column / list speaker is empty.
- Submit with `episodeId` and a `requestId`; resend only reworked scenes as a new version; withdraw an old pending version when a newer
  one replaces it.

## 12. As built: deviations from this plan (recorded at stage 4)

- **«Отправить сцену» without comments:** a scene is sent `approved` only when every shot is «ок»; with unseen shots and no comment it
  is sent `returned` (§4 named only the commented case).
- **Unsaved comments block sending:** text typed in a comment field but not saved with «вернуть» holds «Одобрить сцену», «Отправить
  сцену» and «Отправить серию» until saved or cleared (a send carries saved marks only).
- **«Одобрить сцену» has no confirmation** (it needs every shot «ок» already); «Отправить сцену» and «Отправить серию» confirm in the page.
- **Arrow keys** are blocked only while a text field (textarea / input / select / editable) has focus, not on a focused button.
- **`ownerGet` display fields:** each shot also has `startLabel`, `speaker` (first speaker), `textMode` (structured / note / none) and,
  since stage 3, `carriedFromVersion`, so the browser re-implements no text rule.
- **Send records** mark a shot without a frame at submit with `imageless: true` (not `image: null`).
- **Extra error codes** beyond §2: `script_review_not_found`, `script_review_not_pending`, `script_review_shot_not_found`,
  `script_review_source_changed`, `script_review_image_changed`, `script_review_image_missing`, `script_review_draft_changed`,
  `script_review_scene_already_sent`, `script_review_scene_not_all_ok`, `script_review_nothing_to_send`, and the frame route's
  `script_review_frame_missing` (404).
- **Carry-over (stage 3), as §7 item 3 and open question 7 say:** a carried «ок» counts as «ок» for «Одобрить сцену» (that click is the
  confirmation; no separate «подтвердить все»), never sends by itself, and «Отправить серию» picks scenes by the owner's own marks only, so
  a scene of only carried shots still needs «Одобрить сцену». Source: per content hash the newest lower version of the same episode and
  channel whose deciding send answered it; «вернуть» ends the carry, `unseen` is no answer, within one version a return wins. Not carried
  where this computer's frame is missing or changed. Derived on read; the send record (`ScriptReviewSentShot`) is unchanged, so the
  Producer sees carried shots as plain «ок».
- **What counts as "the same content" for carry-over (owner, please check):** the shot's text (lines, action, note) and its frame's
  bytes. Timing (start, duration, «≈») is not content: a re-timed shot with the same text and frame keeps «ок · из v<n>» (ADR 0080 "the
  same content"). A shot with no text at all AND no frame never carries an «ок» -- every such shot would otherwise match every other one.
- **Review fixes (2026-12-08, independent review):** (1) a withdrawn (or sent) scene shows no pre-mark -- no carried «ок», no leftover
  mark of the owner -- in the chip, the counts or the progress line; (2) a send is successful once its record is stored: the audit is
  written first, then the marks are removed and the Inbox nudged, and a failure of any of these three is only logged (a retry of that
  scene is refused as already sent); (3) the owner's list prunes marks the clip-reviews way: under the lock, with the waiting reviews
  read again inside it, and only marks untouched for 60 minutes; (4) cost at 516 shots: one workspace lookup per call, a lean frame path
  (review, shot, pinned file; no carry-over), one frame check per shot in a send, and a submit checks and hashes its frames before the
  process-wide lock, then under it locates each frame again and re-probes only a frame whose size or SHA-256 changed. Measured once
  each before / after (`scale.measure.test.ts`: 516 shots × 10 versions, ~256 KB frames, in-memory store -- the real document read is
  not in these numbers): the lock a submit holds ~350 → ~200 ms cold, ~175 → ~85 ms with cached hashes; the submit's own wall time
  rises, ~350 → ~550 ms cold and ~175 → ~250 ms warm (the frames are located and checked twice); ownerGet ~88-115 → ~81-87 ms
  (within noise here: the harness's workspace lookup is in memory, in production it was one database read per shot, now one per
  call); a frame ~4-5 ms, a mark ~7-14 ms, a scene send ~10-11 ms, unchanged; (5) the empty-shot rule above; (6) the network error
  on the screen is a translated text, the unused `durationLabelOf` is removed (the screen formats the duration in the owner's
  language).
- **Final fixes (2026-12-08, follow-up review and the Producer):** (1) a submit checks the device gate and the channel again as the
  first step under the lock (the frame pass before it can take minutes), so a refusal there writes no copy and no review; (2) a failed
  send audit logs its whole detail (by, copy SHA-256, episode, version, per-scene counts); (3) the Inbox file of kind `script` gives a
  commented shot its own bullet with `Line:` / `Action:` / `Text:` / `Owner's comment:` sub-bullets (English, as the rest of the file),
  continuation lines indented inside their bullet, never one line joined with « — »; the send record carries the text in parts
  (`ScriptReviewSentShot.parts`, optional, alongside `text`) for that, and a send recorded without them shows its `text` as `Text:`.
