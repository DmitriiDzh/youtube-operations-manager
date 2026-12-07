# Clips for review: the Producer submits a scene-loop clip, the owner approves or returns it in the app (BL-241)

Sources:
- The owner, Telegram 2026-11-03: msg 4010 (the proposal: a «Клипы на проверку» queue so short scene-loop clips are approved in
  the app instead of Telegram), msg 4011 «Делай».
- ADR 0061 records the decision. Template: the weekly publishing plan (ADR 0051, commit 23bb28cc) for the shared document, the
  Content sub-tab and the badge; the storyboard takes / renders (BL-184 / BL-189) for playing a channel-folder video.

## Behaviour

1. **What a clip is.** A short video the Factory Operator rendered inside the channel's own folder (e.g.
   `03 Images/Scenes/<scene>/preview_30s.mp4`, `03 Images/Loops/Staging/x.mp4`), named by a path RELATIVE to the channel
   workspace root (Settings → Channels, this computer's folder). The Producer never writes into a channel folder; it only names a
   file that is already there.
2. **Submit (Producer, `producer_clip_review_submit`, DRAFT).** Input `{ channelId, sceneId, clipPath, note, startSec?, endSec? }`:
   - `sceneId` 1–80 characters (a free short label), `note` 1–2000 characters (what changed), both trimmed, no control characters;
   - the channel must be connected on this computer (`CHANNEL_NOT_ACTIVE`) and have a workspace folder here
     (`clip_review_workspace_unavailable`);
   - `clipPath` is resolved with the shared `workspace-exchange.resolveWorkspaceFile`: relative, `/` between folders, no empty /
     `.` / `..` segment, not absolute; its REAL path (symlinks resolved) strictly inside the workspace's real path, a regular file
     (`clip_review_file_unavailable`, details.reason);
   - extension `.mp4` or `.webm` only (`.mov` dropped before merge: Chrome often cannot play `video/quicktime`) (`clip_review_not_video`);
   - duration from ffprobe (the shared `ffmpeg-host`) between 5 and 300 seconds (since BL-293, item 21: 2700 seconds; widened before merge: the Producer's loop previews are 15–20 s), with 0.5 s tolerance either side
     (`clip_review_duration_out_of_range`, details.durationSeconds); no ffprobe here or an unreadable duration is refused
     (`clip_review_probe_unavailable`) -- fail closed. No size cap (a 100 MB file is fine);
   - `startSec` / `endSec` optional, both or one: `0 <= startSec < endSec <= duration` (`validation_failed`);
   - at most 50 pending clips per channel (`clip_review_too_many_pending`); the same `clipPath` already pending in the channel is
     refused (`clip_review_duplicate`, details.clipId);
   - the file's size and SHA-256 are stored with the clip (what the owner approves);
   - refused while the app is paused for a device handoff or recovery (the device mutation gate, as the Producer's other writes).
   Returns `{ clip }` with status `pending`.
3. **Withdraw (Producer, `producer_clip_review_withdraw`, DRAFT).** A pending clip of the channel leaves the queue (status
   `withdrawn`); a decided clip is refused (`clip_review_not_pending`, details.status).
4. **Read (Producer, `producer_clip_review_list` / `producer_clip_review_get`, READ).** List one channel's clips (`channelId`
   required; optional `status`, `limit` 1–200, default 50), pending first (oldest first), then the rest newest first. Each clip:
   `{ clipId, channelId, sceneId, clipPath, note, startSec, endSec, durationSeconds, sizeBytes, sha256, submittedAt, device,
   status: pending | approved | returned | withdrawn, comment, decidedAt, decidedOn }`. Get one by `clipId` (`clip_review_not_found`).
5. **The owner (Web UI only).** Медиа → «Клипы» (moved from Контент 2026-11-04, owner msg 4025): the ACTIVE channel's clips, pending first. A row: scene, note, when submitted,
   status chip. Selecting a row expands an inline player that plays the clip from this computer's copy of the channel folder with
   HTTP Range (seek in a 100 MB file), starting at `startSec` and stopping at `endSec` (media fragment `#t=start,end`). If the file
   is not on this computer, or differs from what was submitted (size or SHA-256), the row says so. «Одобрить» and «Вернуть» with a
   comment (required for «Вернуть», optional for «Одобрить»), confirmed in the row, never a browser dialog. A badge on the tab shows
   how many clips wait.
6. **Decisions.** A decision is a record `{ id, clipId, kind: approved | returned | withdrawn, by: owner | producer, comment, device,
   at }`; the clip itself is never edited after submit. A decision on a clip that is not pending on this computer is refused
   (`clip_review_not_pending`, 409). Approval also needs this computer's file to be the submitted one (`clip_review_file_changed` /
   `clip_review_file_missing`, 409): the owner approves exactly what the Producer sent. «Вернуть» is allowed without the file.
   Every owner decision is audited on the computer it was made on (`clip:<clipId>`).
7. **Two computers.** One Automerge document per channel (sync family `clip_reviews`, fixed genesis actor, flat maps `clips` and
   `decisions` from the genesis), synced like the weekly plans. The status is derived: the EARLIEST owner decision (by `at`, then
   id) counts; a Producer withdrawal counts only when no owner decision exists. So two computers that decided the same clip offline
   merge to one answer on both, and an owner decision beats a withdrawal made meanwhile.
8. **Boundaries.** Agents never approve or return: the owner's surface is used only by the Web UI's clip-review routes (source
   scan); no MCP server, agent endpoint or MCP route names it. Channel workers and the factory get no clip-review tool. Nothing
   reaches YouTube. The module `src/lib/clip-reviews/` imports no other feature module, no Google client, no network (AGENTS.md §M).
9. **Versions.** Producer API 1.15.0 (additive): four `producer-only` tools; `producer_get_capabilities` lists `clipReviewTools`;
   submit and withdraw join `draftTools`; permissions unchanged.

## Acceptance criteria

- **AC-CR-01** A submit naming an mp4 of 5–300 s (since BL-293 5–2700 s) inside the channel's workspace stores a pending clip with its size and SHA-256;
  get/list return it with status `pending`, `comment: null`, `decidedAt: null`.
- **AC-CR-02** A `clipPath` with a `..` segment, an absolute path, or a backslash is refused (`clip_review_file_unavailable`);
  nothing is stored.
- **AC-CR-03** A symlink inside the workspace pointing to a file outside it is refused (`clip_review_file_unavailable`), at submit
  and when the owner's route serves it (404).
- **AC-CR-04** A non-video extension (`.txt`, `.png`, `.mkv`) is refused (`clip_review_not_video`); a missing file is refused
  (`clip_review_file_unavailable`).
- **AC-CR-05** A duration of 4 s or 301 s is refused (`clip_review_duration_out_of_range`); 4.6 s and 300.4 s are accepted; no
  ffprobe is `clip_review_probe_unavailable`. `startSec >= endSec` or `endSec > duration` is `validation_failed`.
- **AC-CR-06** A channel not connected on this computer is `CHANNEL_NOT_ACTIVE`; a channel without a workspace folder here is
  `clip_review_workspace_unavailable`. A clip id of channel A asked under channel B is `clip_review_not_found`.
- **AC-CR-07** The owner approves a pending clip: status `approved`, `decidedAt` set, an audit event written. A second decision
  (approve or return) on it is `clip_review_not_pending` (409) and writes nothing. Return without a comment is refused
  (`validation_failed`); with one, status `returned` and the comment readable by the Producer.
- **AC-CR-08** Approval of a clip whose file on this computer differs from the submitted one (size or SHA-256) is
  `clip_review_file_changed`; a missing file `clip_review_file_missing`; return still works. The owner's list marks a clip `changed` by size only (no hashing
  on every badge poll, independent review); the SHA-256 is checked at approval.
- **AC-CR-09** Withdraw of a pending clip makes it `withdrawn`; withdraw of a decided clip is `clip_review_not_pending`; the owner
  cannot decide a withdrawn clip.
- **AC-CR-10** Two computers: a clip submitted on the Mac is on Windows after one sync cycle; the owner returns it on Windows and the
  Mac reads `returned`. The same clip approved on the Mac at 10:00 and returned on Windows at 10:05 (offline) reads `approved` on
  both after the cycle; a withdrawal on the Mac and a return on Windows read `returned` on both.
- **AC-CR-11** The owner's video route needs a session (401), the active channel (403), a loopback request (403); a Range request
  `bytes=10-19` on a known file answers 206 with exactly those 10 bytes and `content-range: bytes 10-19/<size>`; no Range is 200
  with the whole file; an unknown clip 404.
- **AC-CR-12** No MCP server, agent endpoint, MCP route or agent-operations file names the owner's surface or its decision function;
  the owner's core is created only by the clip-review route handlers and the module's own barrel.
- **AC-CR-13** The clip-review module imports no other feature module, no Google client and no network.
- **AC-CR-14** The Producer endpoint lists exactly `producer_clip_review_submit` / `_list` / `_get` / `_withdraw`, classified
  `producer-only`; a channel worker session lists none of them; inputs are strict (an unknown field such as `status: "approved"`
  on submit is refused at input); each call is logged under its channel and answers with `forChannelId`. Producer API 1.15.0.
- **AC-CR-15** The tab badge counts the channel's pending clips (since BL-247: scenes with a pending version, AC-CR-31); a failed read shows no badge.
- **AC-CR-16** The Producer's list shows pending first (oldest first), then decided ones newest first. (Since BL-247 the owner's
  screen orders by AC-CR-30 instead -- owner msg 4085.)

## BL-246 — attachments to the owner's comment (ADR 0065)

Source: the owner, Telegram 2026-11-06, msgs 4076/4078/4079 («да»).

10. **Attaching.** In the row's confirmation (approve or return) the owner can attach files to his comment: paste an image from the
    clipboard (Cmd/Ctrl+V in the comment field; a clipboard file without a name, or with the browser's generic `image.<ext>`, becomes
    `pasted-<n>.<ext of its type>`; a file copied in Finder / Explorer keeps its name; the clipboard's text is not pasted with files), drop files on the
    comment box, or «Прикрепить файл» (a real button over a hidden file input). Each file shows as a chip (an image as a thumbnail)
    with its upload progress, its error, and × to remove it. The decision button waits until every chip is uploaded; a failed chip
    must be removed first.
11. **Limits.** At most 10 files per decision; each 1 byte .. 50 MiB (52,428,800 bytes). Allowed by extension (case ignored): `.png
    .jpg .jpeg .webp .gif .pdf .txt .md .json .mp4 .webm .mov`; anything else is `clip_attachment_type_not_allowed`. The type the
    browser declares must be one of that extension's types (empty and `application/octet-stream` count as "not declared"); the file's
    first bytes must be that kind (PNG / JPEG / WebP / GIF / `%PDF-` / ISO-BMFF `ftyp` or a QuickTime atom / EBML for WebM; `.txt` /
    `.md` UTF-8 text without NUL; `.json` UTF-8 that parses as JSON) -- otherwise `clip_attachment_type_mismatch`.
12. **Names.** NFC; only the last segment after `/` or `\`; control characters removed; `< > : " | ? *` become `_`; whitespace runs one
    space; leading / trailing dots and spaces trimmed; `..`+ runs become one `.`; a Windows device name (`CON`, `PRN`, `AUX`, `NUL`,
    `COM1-9`, `LPT1-9`) gets a leading `_`; the name before the extension at most 100 characters and 200 bytes in UTF-8 (file
    systems count bytes); the extension lowercased; an empty
    name becomes `file-<n>` (n = the file's place, 1-based). Names that collide ignoring case get `-2`, `-3`, ... in order.
13. **Upload (staging).** The panel sends each file to this computer's app data (never the channel folder: Syncthing must never carry
    a half-finished file) in pieces of at most 4 MiB, because every `/api` request passes the proxy, which keeps only the first 40 MB of
    a body and silently drops the rest (`next.config.ts`). `POST .../clip-reviews/[clipId]/uploads` `{ name, type, size, sha256 }`
    (the browser's SHA-256) → `{ uploadId, name, mime }`; `PUT .../uploads/[uploadId]?offset=<n>` the next piece (refused at another
    offset or past the size: `clip_attachment_upload_offset`); the last piece checks the kind (item 11) and the SHA-256
    (`clip_attachment_upload_corrupt`) and drops the upload when either fails; `DELETE .../uploads/[uploadId]` drops it. An upload
    belongs to one clip of one channel. An upload idle for 24 h (its last piece, the upload as a whole) is removed when a new one is
    staged and by a sweep once at server start, which also removes uploads whose clip is no longer pending; a decision refused
    because the clip was answered meanwhile removes the uploads it named. Decision folders in the workspace are never removed by a
    sweep. A failed write answers a fixed message; its detail (paths) goes only to the server log. The chip is ready only when the
    server answered `complete: true` for the last piece.
14. **Writing.** `POST .../decision` `{ action, comment?, attachments?: [uploadId] }`. Before anything is written: the clip pending,
    approval's file check, at most 10 uploads, each complete and of this clip, kind and SHA-256 again. Then the decision's id is made,
    the files are copied to `<workspace>/99 Data Exchange/From YTM/clip-reviews/<clipId>/<decisionId>/<name>` (the folders made by the
    shared `workspace-exchange` rule: plain folders, real path inside the workspace) under a temporary name, their size and SHA-256
    checked, and renamed; only then is the decision recorded. If a copy, a check or the record fails, the decision folder is removed
    and nothing is recorded (all or nothing). The staged uploads are removed after the record.
15. **The record.** The decision gains `attachments: [{ path, name, mime, size, sha256 }]` (`path` relative to the workspace, `/`
    between folders); a decision without attachments has no such field. Older builds read the document without a schema (the maps
    are copied, the views pick named fields), so they ignore it.
16. **Showing.** The owner's list gives each clip `decisionId` and the deciding record's attachments, each with `index` and `file: ok |
    missing | changed` (size only, as for clips). Images show as thumbnails (click opens the full size in a new tab); other files as
    links; a missing one says «файл ещё не пришёл», a changed one «файл изменён». `GET .../clip-reviews/[clipId]/attachments/
    [decisionId]/[index]` serves one to a loopback request only (`local-file-response`): the stored path must be exactly the decision
    folder plus one name; it is resolved again with the shared rule (plain folders, the real file strictly inside the decision
    folder's real path, a regular file); a missing file is 404 `clip_attachment_missing`, a different size or SHA-256 409
    `clip_attachment_changed`. Text files are sent as `text/plain; charset=utf-8`.
17. **Producer.** `producer_clip_review_get` / `_list` give each clip `attachments` (the deciding owner decision's, `[]` otherwise):
    `{ path, name, mime, size, sha256 }`. Producer API 1.19.0, additive. The Producer gets no way to add attachments.

### Acceptance criteria (BL-246)

- **AC-CR-17** Limits: 10 uploads in one decision are recorded with 10 attachments; 11 are `clip_attachment_too_many` and nothing is
  written or recorded. A size of 52,428,800 bytes is accepted at staging; 52,428,801 and 0 are `clip_attachment_too_large` /
  `validation_failed`.
- **AC-CR-18** Types: `.svg`, `.exe`, `.html` and a name without an extension are `clip_attachment_type_not_allowed`; a `.png`
  declared `application/pdf` is `clip_attachment_type_mismatch`; a `.png` whose bytes start `%PDF-` is refused at its last piece
  (`clip_attachment_type_mismatch`); a `.json` that does not parse and a `.txt` with a NUL byte are refused the same way; a real PNG
  declared `""` is accepted as `image/png`.
- **AC-CR-19** Names (by hand from item 12): `photo.PNG` → `photo.png`; `../../etc/passwd.png` → `passwd.png`;
  `C:\Users\x\shot.jpg` → `shot.jpg`; `a<NUL>b<US>.txt` → `ab.txt`; `what?<now>.md` → `what__now_.md`; `..png` (1st) → `file-1.png`;
  `CON.txt` → `_CON.txt`; 300 × `x` + `.pdf` → 100 × `x` + `.pdf`; 90 × `漢` + `.txt` → 66 × `漢` + `.txt`; `  report   final .pdf` → `report final.pdf`; `a...b.json` →
  `a.b.json`; `e` + U+0301 + `.txt` → `é.txt`; the 2nd pasted PNG → `pasted-2.png`; `[shot.png, Shot.png, shot.png]` →
  `[shot.png, Shot-2.png, shot-3.png]`.
- **AC-CR-20** Writing: a return with `hello` (5 bytes) as `note.txt` puts exactly those bytes at `99 Data Exchange/From
  YTM/clip-reviews/<clipId>/<decisionId>/note.txt`, leaves no temporary file, and records `{ path: "99 Data Exchange/From
  YTM/clip-reviews/<clipId>/<decisionId>/note.txt", name: "note.txt", mime: "text/plain", size: 5, sha256:
  "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824" }`; the staged upload is gone.
- **AC-CR-21** All or nothing: when recording the decision fails, the decision folder is removed and no decision exists; when the copy
  of the 3rd of 3 files fails, no file of the decision remains and nothing is recorded; a refusal before writing (`not pending`,
  approval with the clip file missing) creates no folder.
- **AC-CR-22** Serving: 401 without a session, 403 for another channel than the active one, 403 for a non-loopback request; an `ok`
  attachment is sent whole with its type; a stored path outside its decision folder (another decision's folder, `03 Images/x.png`, a
  `..` segment) is 404 `clip_attachment_not_found`; a symlink in the decision folder to a file outside is refused (404); a missing
  file is 404 `clip_attachment_missing`; same size other bytes 409 `clip_attachment_changed`.
- **AC-CR-23** The owner's list carries `decisionId` and each attachment's `index` and `file` (missing when not here, changed when the
  size differs).
- **AC-CR-24** Compatibility: a decision stored without `attachments` reads `attachments: []` in the owner's list and in the Producer's
  get and list.
- **AC-CR-25** The Producer's get and list include the deciding owner decision's attachments `{ path, name, mime, size, sha256 }`; a
  pending or withdrawn clip has `[]`. Producer API 1.19.0; the Producer's clip tools are still exactly submit / list / get / withdraw.
- **AC-CR-26** Channel and clip: staging, a piece, a decision or an attachment of a clip of channel A asked under channel B is
  `clip_review_not_found`; an upload staged for clip X used in a decision on clip Y is `clip_attachment_upload_unknown`.
- **AC-CR-28** (independent review) A failed write's answer carries no path (the detail is logged); removing a chip runs under the
  module lock; a decision or clip id that is not a plain folder name is refused before any folder is made; malformed attachment
  entries in a synced record are skipped, the others keep their places; the start-up sweep removes idle (by the upload's last
  activity), stray and no-longer-usable uploads and keeps one still being sent; `content-disposition` uses an RFC 5987 ext-value.
- **AC-CR-27** Staging: a piece at a wrong offset or past the declared size is `clip_attachment_upload_offset`; a last piece whose
  SHA-256 differs from the declared one is `clip_attachment_upload_corrupt` and drops the upload; a decision naming an unfinished
  upload is `clip_attachment_upload_incomplete`; staged uploads older than 24 h are removed when a new one is staged.

## BL-247 — versions of a scene, newest on top (owner msgs 4085/4087)

Source: the owner, Telegram 2026-11-07, msg 4085 («добавить версионность, чтобы каждый раз правки клипа не приходили новой
строкой. И новые поступления показывать на самом верху»), design accepted msg 4087 («да»). Screen only: the store, the
Producer's tools and their order are unchanged; a version is derived, not stored.

18. **Versions.** The owner's screen groups a channel's clips by `sceneId` (exact match). A scene's versions are numbered 1..n
  by `submittedAt` (oldest = 1; the same moment by `clipId`). One row per scene shows its latest version, marked `v<n>` when there
  is more than one; opened, it shows that version and below it every earlier version, newest first, each with its own status,
  comment and attachments. An earlier version that still waits can be approved or returned from there; nothing is decided for it
  automatically.
  The numbers are derived on every read: a withdrawn submission keeps its number, and a version that reaches a computer late by
  sync renumbers the later ones (accepted: refer to a version by its clip, not its number). A scene's row stays open, and an
  answer being written stays on screen, when a newer version arrives; the row says how many earlier versions still wait.
19. **Order.** Scenes with a waiting version first, then the others; within each, the scene whose latest version came last is on
  top.
20. **Waiting.** The line on the screen and the tab badge count scenes with at least one waiting version.

- **AC-CR-29** Clips A1 (scene `a`, 10:00), B1 (`b`, 10:01), A2 (`a`, 10:02), A3 (`a`, 10:03) make two rows: `a` with latest A3
  as v3 and earlier [A2 v2, A1 v1]; `b` with B1 as v1 and no earlier versions. Two clips submitted at the same moment are
  numbered by `clipId`. Scene `A` and scene `a` are different scenes.
- **AC-CR-30** Order: waiting `a` (latest 10:03), decided `c` (latest 10:05), waiting `b` (latest 10:04), decided `d` (latest
  10:01) show as [`b`, `a`, `c`, `d`]. A scene whose latest version is decided but an earlier one waits counts as waiting.
- **AC-CR-31** The owner's `waiting`: scene `a` with two waiting versions and scene `b` with one is 2; a decided or withdrawn
  version is not counted.
- **AC-CR-32** The Producer's list order (AC-CR-16) and fields are unchanged.

## BL-293 — long clips and comments at moments (owner TG 5440/5441/5442, Respawn Producer, owner TG 3078)

Source: the owner, Telegram 2026-12-07 (msgs 5440–5442), on the Respawn Producer's request (owner TG 3078): he reviews an EP-01
animatic of 1294.7 s as a clip and comments on its moments («0:57 SC-06»). He chose to REUSE the package review's comments at
moments (owner TG 4817, `PACKAGE_REVIEW_PLAN.md` AC-TC-01..09). Clips stay clips: package review stays the release/upload gate, a
clip never goes through it, and an approved clip unlocks nothing for an upload. ADR 0061 amendment 1 records it.

21. **Length.** A clip is 5–2700 s (45 min) by ffprobe, the 0.5 s tolerance unchanged. Nothing else caps a long file: there is no
  size cap, the SHA-256 at submit streams the file (`file-fingerprint`), and the player route answers HTTP Range from a read stream
  (`local-file-response`). The Producer's tool descriptions and the refusal say 5–2700 s.
22. **The shared rules.** The pure rules of a comment at a moment -- `{ atSeconds, text, id? }`, the limits (200 per decision, 500
  characters, one line: no control characters, 0..86400 s, kept to 0.1 s), the lenient read of another computer's list, the draft's
  read, the `m:ss` / `h:mm:ss` spelling, the readout `{ atSeconds, time, text }`, the `m:ss text` lines and the ids
  `<decisionId>.<n>` -- move to the module `src/lib/timed-comments/` (import-free, a client component uses it too). Package review
  imports them from there; its behaviour and its tests are unchanged (a move, not a change). Package review does not refuse a moment
  past the video's end; a clip decision does (review fix 5): a moment past the clip's measured length plus the 0.5 s tolerance is
  `validation_failed` and nothing is stored.
23. **The owner's draft.** While he watches, his comments are a draft on THIS computer (a device-local table `clip_review_drafts`,
  one row per channel and clip, never synced, never in a snapshot), loaded when the clip opens and saved on every change, exactly
  like the package review's: every save names the draft it replaces (`baseUpdatedAt`) and a stale one is refused
  (`clip_review_draft_changed`); only a pending clip of this channel has a draft; `comments: []` removes it.
24. **The decision carries them.** «Одобрить» and «Вернуть» send the draft's comments as one batch (`timedComments`, sorted by
  time, each with its id `<decisionId>.<n>`) and name the draft they were made from (`draftUpdatedAt`): another draft saved meanwhile
  refuses the decision before anything is written (`clip_review_draft_changed`); the draft row goes in the same lock as the
  decision. A return with comments at moments needs no general comment: its comment is then those comments as `m:ss text` lines.
  The record is the synced clip decision (field `timedComments`, optional and additive: an older build ignores it); drafts of a
  clip that is no longer pending are removed when the owner's list is read.
25. **The Producer reads them.** Every clip `producer_clip_review_list` / `_get` / `_submit` / `_withdraw` answers has
  `timedComments: [{ atSeconds, time, text }]` (the deciding OWNER record's, `[]` otherwise); the Inbox file
  `REVIEW-DECISION-clip-…` lists them under «Timed comments». Producer API 1.45.0 (1.44.0 went to BL-292), additive.
26. **The screen.** The opened clip plays in the app's review player (the package review's) with the same comment box («Что не так
  в этот момент?»: the video pauses, the comment takes that moment), the numbered flags on the timeline and the list (a click on a
  time seeks there; edit, delete). After the decision the sent comments stay on the timeline and in the list, read-only. Texts are
  keys in every supported language.
27. **Nothing else changes.** An approved clip is not a package approval: the package gate, the upload queue and the publishing
  plan read nothing from clip reviews (source scan), and approving a clip changes no package's state.

### Acceptance criteria (BL-293)

- **AC-LC-01** A clip measured 1294.7 s is accepted; 2700.5 s is accepted (tolerance); 2701 s is refused
  (`clip_review_duration_out_of_range`, message «5-2700 s»); 4.6 s still accepted, 4 s still refused. (AC-CR-05's 301 s refusal is
  replaced by this one: the requirement changed.)
- **AC-LC-02** `TIMED_COMMENT_LIMITS` and the rules are exported by `@/lib/timed-comments`; `@/lib/package-reviews` re-exports the
  same functions (identity), and `package-reviews/timed-comments.test.ts` passes unchanged.
- **AC-LC-03a** (review fix 5) A clip decision with a moment past `durationSeconds + 0.5` (1295.3 s on a 1294.7 s clip) is
  `validation_failed` and stores nothing; 1295.2 s is accepted.
- **AC-LC-03** A decision with `timedComments` stores them sorted by time, rounded to 0.1 s, with ids `<decisionId>.1..n`; a text
  with a line break or another control character, an empty text, 501 characters, a negative moment, a moment over 86400 s, or 201
  comments is refused at input (`validation_failed`) and nothing is stored.
- **AC-LC-04** A return with comments at moments and no general comment is accepted; its comment is `m:ss text` lines; a return with
  neither is still refused.
- **AC-LC-05** The draft: save → get returns it with `updatedAt`; a save naming another stamp is `clip_review_draft_changed` and
  changes nothing; `comments: []` removes it; a draft of a clip of another channel, or of a decided clip, is refused
  (`clip_review_not_found` / `clip_review_not_pending`). A decision naming the draft it was made from removes it; a decision naming
  another stamp is `clip_review_draft_changed` and records nothing.
- **AC-LC-06** The Producer: `get` / `list` of a clip returned with two comments at moments answer
  `timedComments: [{ atSeconds: 57, time: "0:57", text: "SC-06 …" }, …]`; a pending clip and a withdrawn one answer `[]`; a stored
  malformed entry (synced from another computer) is dropped, never a reason to fail the read.
- **AC-LC-07** The Inbox file of that decision has the «Timed comments» section with `- 57 s (0:57): …`; a clip decision without
  them is byte-identical to before.
- **AC-LC-08** The decision document syncs the field: a decision with `timedComments` added on one computer reads the same on the
  other after a merge.
- **AC-LC-09** Approving a clip leaves every package's review state unchanged, and no file of the package gate, the upload queue or
  the publishing plan imports `@/lib/clip-reviews` (source scan).
- **AC-LC-10** Producer API 1.45.0; the submit description says 5–2700 s.

## Not in scope

- No upload, no YouTube call, no change to the clip file. Since BL-246 (ADR 0065) the app writes into the channel folder only the
  owner's comment attachments, under `99 Data Exchange/From YTM/clip-reviews/`.
- No comments thread or second round on the same clip: a reworked clip is a new submission (same `sceneId`).
- No playback on a computer that does not have the file (Syncthing brings it; the row says it is missing).
