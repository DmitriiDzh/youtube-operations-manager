# Changes since the owner's last review (BL-281, ADR 0078 draft)

Owner: Telegram 2026-12-01, TG 5304/5308 (relayed by the coordinator); the §8 questions answered in TG 5311 (same day) and applied
below. Stages 1–3 (§6) are built on the branch: the ffmpeg streaming runner, `media-fingerprints`, the fingerprint job (§10), the
comparison, coverage rule and hold (§11), and the agents' check tools, wait target and plan counts (§12). Builds on `PACKAGE_REVIEW_PLAN.md` (BL-257/BL-275: «Видео на проверку», timed comments, issues, `reviewReplies`)
and `MEDIA_GATE_PLAN.md` (BL-265: the gate covers the media only).

## 1. Requirement (owner's words, paraphrased by the coordinator)

When a video comes back for a second review, the owner sees only the agent's replies to his timed comments, but the agent may have
changed other places too. He wants every change between the version he last decided on and the new one listed with a timecode he can
jump to, like his comments, each with the agent's comment on what was changed there. Both ways together:

1. the factory writes a changes list into the new manifest (time or range, area, comment);
2. the program finds changed segments itself (per-second picture and sound fingerprints, no LLM, no tokens), with whole-video shift
   detection (3 s inserted at the start must not mark everything changed).

Hard rule: **no bare system marks** -- every detected change must be covered by an agent comment. Promised to the owner (TG 5311
answer 1): while any detected change is not covered, the video does not reach his review at all -- not listed for him, not counted,
no bell («ждёт комментариев агента» is the agent's state, not a list the owner sees), and he does not decide on it; the agent gets a read-only check that
lists the uncovered places so it comments everything in one pass. Coverage is computed by the program, never asserted by the agent; one
blanket 0:00–end comment does not count. Detected changes are never sent to agents as wake files.

## 2. Stage 0 answers

### 2.1 A. Baseline availability (evidence: code and the WWE folders on T9, read only)

- **The factory overwrites the package mp4 in place.** A package is `04 Videos/<MM Month>/<MMDD Vn>/Vn_release.json` with its mp4
  named in `files.video` in the same folder (`package-scan.ts` `findManifests`, `packages.ts`). Re-packaging after a return writes the
  same folder and the same file name: `1207 V33/V33 Wonderful World Explained.mp4` and `1209 V34/V34 …mp4` (both returned and fixed,
  `33_review_replies.json` / `34_review_replies.json` present) are single files rewritten on 29.11 13:57 and 14:48, with no older copy in
  the folder or its `work/`.
- **Older renders survive only by factory habit, not by contract.** `08 Pieces/<EP>/renders/` keeps some earlier renders
  (`EP-0009_1e2_returned_pr_cb18.mp4` next to `EP-0009_1f.mp4`; `EP-0004_v6..v9`), others are gone (V34 = EP-0012: only `v10`).
  The V31 manifest's `sha256` (`a0dbfa1b…`) equals `EP-0009_1f.mp4`, so the package mp4 was the render copied in place. YTM must not
  depend on `08 Pieces` (an operational folder layout, AGENTS.md §B).
- **The recode (BL-263) changes no mp4 bytes** (`release-recode.ts`: files renamed, manifest rewritten; ADR 0070 §4 amendment), so a
  recoded package has the same `videoSha256` and its media decision follows the alias (ADR 0072 §1). It gives 0 changes trivially; the
  alias matters only for finding the baseline decision. The stricter "same content, different bytes" case is the full re-encode in §3.
- **After upload** the local mp4 may be deleted (`V31 … .mp4.deleted.json`); irrelevant here (the comparison is before upload).
- **Conclusion -- when to fingerprint:** in the background as soon as a package of a gated channel is seen waiting (not uploaded,
  `videoSha256` stated, no fingerprint for that sha yet), and queued first when the owner decides, keyed by `videoSha256`. An approval
  already hashes this computer's mp4 against the manifest (`services.ts` `decide`, ADR 0070 §3); **a return does not** -- it records
  the manifest's stated `sha256` without hashing -- so the job itself hashes the file and fingerprints only if it matches (§5.2). The **baseline** is the fingerprint of the mp4
  of the owner's latest gate decision (approved or returned) on this video (code or recode alias). Between "package appears" and "factory
  re-renders" there are normally hours (the owner reviews first), and an extraction takes minutes (§2.2).
- **No baseline** -- first review of the video; decisions made before this feature (their mp4 is already overwritten); a legacy
  manifest-only decision (BL-257) whose mp4 sha this computer never recorded; a decision made on the other computer for media this one
  never fingerprinted; the file missing or unreadable: the screen says «сверка недоступна» with the reason and **does not hold** the
  package (AC-RC-08/09).

### 2.2 B. Fingerprint robustness spike (scratch scripts, not in the repo)

Method (Node script over ffmpeg raw output, no LLM):
- **Picture:** ffmpeg (`-hwaccel videotoolbox`) → 64×36 grey frames (area scaling). A frame matches when no pixel differs by more than
  12 levels (0–255) against the old frame at the aligned position, ±1 frame, or lies between two neighbouring old frames (motion).
- **Sound:** mono 8 kHz → 12 log bands (100–3800 Hz) per 100 ms window with a 25 ms hop, −60 dB floor; a 100 ms step matches when the
  mean band difference is ≤ 6 dB at the best of ±4 hops (±100 ms).
- **Alignment:** candidate offsets voted by an 8×8 mean-hash of a new frame every 0.5 s against every old frame (only distinctive
  matches vote); then a Viterbi path over the candidate offsets (switch cost 30 steps), **separately for picture and sound** (sound may
  shift against the picture). A frame that does not match under its path's offset is changed; every path jump of ≥ 2 steps is a timing
  change ("inserted" / "removed N s", a point on the new timeline). Runs shorter than 0.3 s are dropped unless they are a jump; runs
  closer than 1 s merge.

| Pair (all real WWE renders or variants of `EP-0009_1f.mp4`, 927.3 s, 1080p30) | Expected | Found |
|---|---|---|
| Real returned → fixed, V31: `1e2_returned` → `1f` (factory log: t01 fridge closed + door swing, Person A redrawn empty-handed; replies at 0.7 s and 39.4 s) | 2 places | `0.0–8.5 picture`, `34.2–52.4 picture`; nothing else, even at hypersensitive thresholds |
| Real older pair EP-0004 `v8` → `v9` (369 s) | unknown | `202.7–211.6 picture` (thermometer and props moved; checked on frames) |
| Full re-encode by another encoder (`h264_videotoolbox` 4 Mb/s, AAC 128k) | 0 | **0** (picture noise 0 pixels > 12 levels; sound p99.9 1.5 dB, max 2.7 dB) |
| Edited: 3 s inserted at 0 (copy of 600–603), picture 300–305 replaced, sound 400–410 silenced, 500–504 cut, 40×40 white box on beige (≈ 20 levels) 700–703, 400×30 bar 720–725 | 0–3, 303–308, 403–413 sound, cut at 503, 699–702, 719–724 | exactly these six (cut reported as "removed 3.8–3.9 s"); no false segment |
| Subtle + off-grid shift (7 source frames = 0.233 s inserted at 100 s, 31 frames cut at 400 s; 120×120 patch moved 25 px; 60×60 patch moved 10 px; brightness +3 %) | see §3.3 | see §3.3 |

Numbers (Mac mini M4, 10 cores; file on the T9 over USB). **The table above is the 10 fps picture run; the chosen format samples the
picture at the source frame rate (30 fps), because 10 fps fails on shifts that are not multiples of 100 ms (§3.3).**
- **Runtime:** extraction is decoding-bound -- 10 fps picture + sound: 57–63 s per 15.5 min (≈ 4 min per hour); 30 fps picture:
  80–110 s per 15.5 min (≈ 7 min per hour; GPU scaling `scale_vt` is untested and may cut it). Comparison 0.3–6.5 s per 15.5 min pair.
- **Storage per hour of video** (compressed, this animation style): picture at 30 fps ≈ 15 MB/h gzip (≈ 10 MB/h zstd); sound bands
  ≈ 1.7 MB/h. Camera footage compresses worse (estimate up to 4×; not measured -- no such channel uses the gate).
- **Thresholds:** picture 12 levels / 1 pixel (8 levels gave a 0.4 s false segment on the re-encode; 28 levels missed the low-contrast
  box); sound 6 dB (re-encode max 2.7 dB). A 32×18 grid missed the bar, so 64×36 stays.
- **Sensitivity floor (measured):** detected a 40×40 px patch at ≈ 20 levels contrast, a 400×30 px bar at 60 % white, a 120×120 patch
  moved 25 px and a 60×60 patch moved 10 px, each for 3–5 s on a 1920×1080 frame. Missed: a global brightness change of +3 % (≈ 8
  levels). Not guaranteed: changes under 12 levels after 30×30 px averaging, or shorter than 0.3 s. The V34 shoe fix (≈ 25 px shift of
  a shoe outline) has no surviving baseline to test; the patch moves of §3.3 are the stand-in.
- **Verdict:** robust enough for the hold on this channel's renders -- zero false segments on every pair at the chosen format and
  thresholds, every synthetic edit above the floor found, shifts and cuts reported as single timing points. The promise depends on the
  floor (accepted by the owner, §8 answer 4) and on fingerprinting before the factory overwrites the mp4 (§2.1).

### 2.3 C. Packaging changes and ADR 0072 (owner TG 5311 answer 3)

ADR 0072 made the gate media-only: a packaging-only re-package never needs or resets an approval, so it **never returns for review**;
this stays (ADR 0078 §4 says so). When a package is under review **because its mp4 changed**, title, description, tags, thumbnail,
translations and caption files that differ from the baseline version are listed in their own untimed list «Упаковка тоже изменилась»
(never timeline marks, no timecodes). **Each needs an agent comment** (a `packaging` entry naming the field); an uncommented packaging
difference holds the package exactly like an uncommented mp4 segment. Showing and checking them needs a snapshot of the baseline's
packaging fields, captured by the stage 1 job when it first sees a package (`media_fingerprint_sources.packaging_json`; the old
manifest is overwritten too).

## 3. Spike details

### 3.1 Scripts (scratchpad, not committed)
`extract.sh` (10 fps picture + 8 kHz sound), `extract30.sh` (30 fps picture), `diff.mjs` (votes, two Viterbi paths, runs, jumps),
`make_synth.sh` / `make_edited.sh` / `make_subtle.sh` (variants of a real render, written only to the scratchpad).

### 3.2 What changed during the spike (lessons for the implementation)
- One joint picture+sound path produced hundreds of false sound segments after a joint where AAC padding moved the sound by a
  fraction of 100 ms; separate paths plus 25 ms sound hops fixed it (0 false segments).
- Without jump reporting a pure cut or a copied insert produced no segment at all; every offset jump must be a change.
- Candidate offsets voted once per second missed the post-cut offset on the coarse grid; voting every 0.5 s fixed it.

### 3.3 Off-grid shift (the decisive result: picture at the source frame rate)
The first runs sampled the picture at 10 fps. Every shift that is a multiple of 100 ms (all of the "edited" variant) was clean, but a
0.233 s insert (7 source frames) put every later sample 33 ms off the old ones, and moving scenes then produced ~25 false picture
segments between 100 s and 400 s (up to 50 levels on ~30 of 2304 pixels at the best offset; the "between two neighbours" tolerance
removed only some). After the 31-frame cut the residual returned to a multiple of 100 ms and the rest was clean again.
Sampling the picture at the source's 30 fps (offsets in whole source frames; renders are constant-frame-rate, so a factory edit is
always whole frames) fixed it:

| Pair, picture at 30 fps (sound unchanged: 25 ms hops) | Expected (new timeline) | Found |
|---|---|---|
| Re-encode | 0 | 0 (picture noise max 0 px; sound max 2.1 dB) |
| Edited (six edits, see §2.2) | the six | the six (cut "removed 3.93 s" for 4.0) |
| Subtle: insert 0.233 s at 100 s; 120×120 patch moved 25 px 200.23–205.23; 60×60 patch moved 10 px 250.23–255.23; brightness +3 % 300.23–305.23; cut 1.033 s at 400.23 | 5 edits | insert at 100.0 ("0.20 s"), `200.3–205.3`, `250.3–255.3`, cut at 400.2–400.4 ("1.00 s"); **brightness +3 % (≈ 8 levels) not detected** (below the 12-level floor); **no false segment** |
| Real V31 `1e2 → 1f` | 2 places | `0.0–8.6 picture`, `34.2–52.4 picture`; nothing else (§3.4) |

So the fingerprint format is **picture 64×36 grey at the source frame rate (≤ 30 fps), sound 12 bands at 25 ms hops**:
- extraction ≈ 7 minutes per hour of 1080p30 on the M4 (80–110 s per 15.5 min, decoding on the GPU, scaling on the CPU);
- comparison 2–6.5 s per 15.5 min pair in single-threaded Node (offset voting grows with the product of lengths: ≈ 10–40 s for an
  hour, to be measured in stage 1; it runs in the background job, never in a request);
- storage ≈ 15 MB per hour gzip (64 MB raw per 15.5 min → 3.9 MB gzip; zstd −19: 2.5 MB), plus ≈ 1.7 MB per hour of sound bands.

### 3.4 Real pair at 30 fps

The real V31 pair at the chosen format gives the same two places as at 10 fps (`0.0–8.6`, `34.2–52.4`, picture only; the factory's
replies at 0.7 s and 39.4 s fall inside them), no timing jump and no sound segment. Analysis 2.2 s.

**Sound floor (honest):** the V31 sound differs at 0.0–0.7 s by 1.8–4.9 dB (the door-swing sound of the redrawn opening, a real
change), under the 6 dB threshold, so it was reported only because the picture changed there too. The re-encode's sound noise
reached 2.1–2.7 dB. Only total silencing (and wholesale replacement in the insert) was tested above the threshold. Stage 1 retunes the
sound threshold between those two (≈ 3.5 dB) with fixtures of a changed sound effect and a re-mix at −3 dB, and AC-RC-04 states it. EP-0004 `v8 → v9` was run at 10 fps only (its shift
is 0, so 10 fps is exact there).

## 4. Contract: the manifest field `reviewChanges`

`yt-release-package/2` gains an optional array written by whoever re-packages after an owner decision. **The list is the primary
record of what changed** (owner TG 5311 answer 5): the agent adds an entry at the moment it makes each edit; the program's detection
is the cross-check that nothing was left out. The contract text in the interfaces docs (stage 3) says so in these words.

```json
"reviewChanges": [
  { "fromSeconds": 0.0, "toSeconds": 8.5, "areas": ["picture"], "text": "Холодильник в начале закрыт, дверь открывается 0.7–1.2 с.", "issueIds": ["pr_cb18ec8803f645d0.1"] },
  { "fromSeconds": 503.0, "toSeconds": 503.0, "areas": ["timing"], "text": "Убрал 4 с паузы перед сменой сцены." },
  { "areas": ["packaging"], "fields": ["title", "thumbnail"], "text": "Короче заголовок, обложка с холодильником." }
]
```

- Timed entry: `fromSeconds` (0 ≤ x ≤ 24 h, one decimal), `toSeconds` (≥ `fromSeconds`; a point is allowed), `areas` (non-empty
  subset of `picture`, `sound`, `on_screen_text`, `subtitles` (burned in), `timing`), `text` (1–2000 characters, no control
  characters), `issueIds?` (the owner's issues this change answers; unknown ids are ignored).
- Packaging entry: `areas: ["packaging"]`, `fields` ⊂ `title | description | tags | thumbnail | localizations | captions | chapters`,
  `text`; no times.
- At most 200 entries. Times are on the NEW video's timeline.
- **Read twice:** leniently for display and for the package scan (a malformed field or entry is never a package problem, like
  `reviewReplies`, AC-IS-03); **strictly for coverage** (a malformed entry covers nothing and is listed with its reason by the check
  tool). This divergence from AC-IS-03 is deliberate: display is forgiving, the hold is not.
- `reviewReplies` (answers to issues) stay as they are and **do not count as coverage**: a reply has one moment, a change has a range.
  An agent answering an issue with a picture fix writes both (the reply, and a `reviewChanges` entry with `issueIds`).

## 5. Design

### 5.1 Modules (AGENTS.md §M, §D)
- `src/lib/ffmpeg-host/`: a new streaming runner (spawn with stdout as a stream, low priority `nice`/`taskpolicy -b` on the Mac, abort,
  idle and total timeouts, stderr scrubbed). `runTool` stays the short-probe path; no feature spawns ffmpeg itself (ADR 0036).
- `src/lib/media-fingerprints/` (new shared leaf, no knowledge of reviews): `extract(path)` → fingerprint (format v1: 64×36 grey at
  the source rate, max 30 fps; 12-band sound at 25 ms hops), `store` (files + index rows), pure `compare(old, new)` → segments
  `[{ fromSeconds, toSeconds, kinds: picture|sound|timing, removedSeconds?, insertedSeconds? }]`. Format version in every file and
  row; a new version recomputes, never mixes.
- `src/lib/package-reviews/`: pure `reviewChanges` strict/lenient read, the coverage rule (§5.4) and the hold state; it takes segments
  as plain data and imports no fingerprint code.
- `src/composition/review-changes.ts`: the background worker (which packages to fingerprint, one extraction at a time per computer),
  the baseline lookup (package-reviews decisions + fingerprint index), and the port the package scan and the review screen read.
  `src/lib/publishing/index.ts` composes `ownerReview` today (`reviewGateOf(ownerReviewStateFor(...))`); the hold is added there through
  a read-only port that returns stored results only (the scan never computes).

### 5.2 Storage (schema 131 -- renumbered from 130 at the merge after BL-282, which took 130 on `dev` c4b0a3b5)
- `media_fingerprints` (device-local): `video_sha256` PK, `size_bytes`, `format_version`, `state` (`queued|running|ready|failed`),
  `error_code`, `attempts`, `duration_seconds`, `frame_rate`, `file_name`, `bytes`, `extract_ms`, `created_at`, `updated_at`,
  `last_seen_at` (as built in stage 1).
- `media_fingerprint_sources`: (`channel_id`, `manifest_sha256`) PK → `video_code`, `video_sha256` (indexed), `size_bytes`,
  `packaging_json` (title, description, tags, default language, translations, thumbnail file and its SHA-256, captions with their
  SHA-256), `first_seen_at`, `last_seen_at` -- the baseline's packaging snapshot and the map that gives a legacy manifest-keyed
  decision its mp4.
- `review_change_diffs`: (`old_sha256`, `new_sha256`, `format_version`) PK → `result_json` (the comparison's whole result: segments,
  or unavailable with its reason), `computed_at`.
- Fingerprint bodies are files under `<app data>/media-fingerprints/<sha256>.fp1` (gzip), not blobs: the DB is ~178 MB and five
  full pre-migration copies are kept (`db-backup`); ≈ 17 MB per hour of video (animation; up to ~4× for camera footage) would multiply there. **Pruning (decided in
  stage 2):** an mp4 is kept while a not-uploaded package of a gated channel names it, or it is the baseline (the owner's latest
  approval or return on the video) of such a package -- the job moves its `last_seen_at` on every pass for both -- and 30 days after
  that; then its file, its row and every comparison naming it go; a manifest snapshot last seen before the cutoff goes once its mp4
  has no index row (also snapshots of mp4s never fingerprinted here); a file with no row goes too. Only after a pass that read every gated channel and its decisions, at most every 6 hours (disk hygiene,
  BL-237 style). The earlier draft ("the latest decided mp4 of any package of the last 90 days") needed decision dates per package;
  the touch rule gives the same protection with one timestamp.
- **Bound to the bytes:** stat (BL-277 `file-fingerprint` stamp) → SHA-256 → extract → stat again; stored only if the stamp is
  unchanged and the hash is the one asked for. An overwrite during extraction discards the result.
- Nothing goes to the synced `package_reviews` document; nothing leaves the computer.

### 5.3 The hold (ADR 0078 §1–§2)
For a package the gate would mark `owner_review_pending` (gate on, not uploaded, no other problem, no standing decision for its media):
1. Baseline = the latest gate decision (approved/returned) of this video (code or recode alias) whose media key differs from the
   package's. None → no hold (first review). Its mp4 sha: the decision's `videoSha256`, else the sources map by its `manifestSha256`.
2. Baseline fingerprint not `ready` (missing, failed, other computer) → the video is shown with the visible error «сверка недоступна»
   (`no_baseline`), no hold (owner TG 5311 answer 2).
3. Current fingerprint or diff not ready → `owner_review_changes_checking` while it is queued/running and less than 60 minutes old
   since the package was first seen with this sha; failed or older → «сверка недоступна» (`check_failed` / `check_timeout`), no hold.
4. Diff ready → coverage (§5.4). Any uncovered mp4 segment **or uncovered packaging difference** (§2.3) →
   `owner_review_changes_uncommented` `{ uncovered, segments }`; none → `owner_review_pending` as today.
- Both new codes: `not_ready` everywhere `owner_review_pending` is (plan, automatic upload, queue add, upload approval, runner
  re-check); listed in `OWNER_REVIEW_PROBLEM_CODES`; **not** in `view().waiting`, the bell or the Media badge; no wake file.
- A held package does not appear for the owner at all (TG 5311 answer 1): not in his review list, not counted, no bell; he cannot
  decide on it from the review screen (the decide route refuses a held package). Only the agents' check tool and the plan's
  problem code show it.

### 5.4 Coverage rule (program-computed)
A detected segment S is covered when at least one well-formed timed entry E satisfies all of:
- **overlap:** `[E.from − 1 s, E.to + 1 s]` intersects S (a timing point S at t needs `E.from − 1 ≤ t ≤ E.to + 1`);
- **area fits:** picture ← `picture | on_screen_text | subtitles`; sound ← `sound`; timing ← `timing | picture | sound`; a
  picture+sound segment needs both a picture-family and a sound area (one entry or two);
- **tight:** ~~E is at most 30 s long~~ (BL-281 review, the coordinator's rule 2026-12-01: 30 s tiles over small changes would pass) E is
  at most S's length + 10 s (a timing point counts 1 s), or at least 25 % of `[E.from, E.to]` is detected change (union of segments,
  a timing point counts 1 s). A long entry over a real large rework passes by the 25 % rule (accepted residual risk, RISK-164); the
  check tool names a text repeated on several entries (`text_repeated`, advisory). A 0:00–end comment on a video with 26 s of change in 927 s (2.8 %) covers nothing; the factory's real "8:00–14:30 explanations
  moved to the plain background" covers its range when most of it changed.
Every well-formed timed entry is a flag on the owner's timeline at its time with its comment (owner TG 5311 answer 4), whether or not
the program found a change there; one with no detected segment under it carries ❔ («программа здесь изменений не нашла») and never
holds. Faint changes below the sensitivity floor (§2.2) reach the owner only through these entries, which the owner accepted.
Packaging differences (§2.3) are covered by a `packaging` entry whose `fields` names the differing field; they are never flags.

### 5.5 Agent tools (read-only; contracts only, AGENTS.md §B)
- `factory_review_changes_check` (Factory API), `agent_review_changes_check` (Agent API, own channel, pinned deps),
  `producer_review_changes_check` (Producer API). Input: `{ video, changes? }` -- `changes` is a draft `reviewChanges` array tested
  instead of the manifest's (the pre-submit pass). ~~The current mp4 is the package folder's file as it is now (hashed; it may already
  differ from the manifest's `sha256` before the manifest is rewritten).~~ **Amended in stage 3:** the check answers only about the
  mp4 the manifest states; the folder's file is hashed and, when it is not those bytes, the answer is `unavailable` /
  `file_differs_from_manifest` (with the file's sha) -- the agent writes the manifest's new `sha256` first, then checks its draft.
  Fingerprinting bytes no manifest names would have needed the job to take unnamed shas and would have started the gate's checking
  clock for them. Output: `state` (`first_review | same_media | no_baseline |
  checking | ready | unavailable`), `jobId` while checking, `baseline { videoSha256, decision kind, decidedAt }`, `current {
  videoSha256 }`, `segments [{ id, fromSeconds, toSeconds, kinds, removedSeconds?, covered, coveredBy[] }]`, `entries [{ index, valid,
  problems[], tight, segments[] }]`, `uncovered`. Cached by the sha pair; starting a check queues the fingerprint job (one per
  computer, deduplicated). New `*_wait` target `review_changes` (ADR 0075) so the agent waits without tokens.
- The plan package (`*_publishing_plan_get`) gains `reviewChangesState` and `reviewChangesUncovered` (counts only).
- API bumps (additive; numbers at merge time): Factory 1.58.0, Agent ~~4.32.0~~ 4.33.0, Producer ~~1.40.0~~ 1.41.0 (renumbered at the merge after BL-282, `dev` c4b0a3b5).
- No tool writes the manifest or the review document; no wake file carries segments (AC-PR-08 holds).

### 5.6 Review screen
- Second flag colour on the timeline for changes (~~amber~~ teal, stage 4: amber was already the owner's unsent comments; the owner's
  issues stay violet); a range shows as a band.
- List «Изменения с прошлой проверки»: ✅ detected and commented (time range, areas, the agent's text, linked issues); ❔ the agent
  described a change the program did not find (still a flag); banner «сверка недоступна: <причина>». An uncommented change holds the
  video, so the owner never sees one (TG 5311 answer 1); stage 4 still renders one as a ⚠️ row should it ever arrive, never drops it.
- «Следующее изменение» / «Предыдущее» (keys N / P; seek to the next / previous change start, paused) and «Только изменения» (play each segment with 2 s before and after,
  skipping the rest); phone width works (AC-PR-15).
- «Упаковка тоже изменилась»: field, before → after (short), agent text; no timecodes.
- Every text in `src/lib/ui-text/locales/en|ru/` (BL-152).

### 5.7 Which computer computes
The one whose scan sees the package files (today the Mac with the T9). Results are local. Whether the second computer holds the same
package folders is not settled by the code read in stage 0 (Q5): if it does not, it shows «сверка недоступна» and does not hold; the
uploads run on the Mac, which holds.

## 6. Stages (one branch `feature/bl-281-review-changes`, one merge on the owner's yes)

1. `ffmpeg-host` streaming runner; `media-fingerprints` (extract, format v1, store, compare) with the stage-0 cases as fixtures
   (short synthetic clips generated in tests, never the owner's files); schema 131; the background fingerprint job (which packages,
   one extraction at a time, the stamp rule, the baseline packaging snapshot) and its nudge on the owner's decision (moved here from
   stage 2 by the coordinator's stage 1 brief).
2. Baseline lookup, the diff job and hold codes in the scan; `reviewChanges` read and coverage rule (mp4 segments and packaging
   differences) in package-reviews; alerts exclude the hold; the held package hidden from the owner.
3. Agent tools, wait target, plan package fields, API bumps, interfaces docs.
4. Review screen (flags, list, next/only-changes, packaging block), texts en/ru.
5. Docs (SYSTEM_MAP 2.9bv, ARCHITECTURE BL-281 row, publishing system/architecture, persistence schema, interfaces, TECHNICAL_DEBT:
   the hold fails open; sensitivity floor), `docs/WRITE_AUTHORIZATIONS.md` «Owner package review» (the hold; still not a writer),
   `docs/PROJECT_SPEC.md` if it has gained a paragraph on the gate by then (none in stage 0), ROADMAP_STATUS after acceptance.

**Effort (revised after stage 0):** stage 1 ≈ 1.5–2 sessions (runner, extraction, compare with fixtures, schema), stage 2 ≈ 1.5
(worker, baseline, hold in the scan, coverage), stage 3 ≈ 1 (three tools, wait target, plan fields), stage 4 ≈ 1.5 (screen), stage 5
≈ 0.5, plus an independent review round: about 6–7 developer sessions in all.

## 7. Acceptance criteria (written from the requirement before any code; AGENTS.md §L)

Detection (pure `compare`, synthetic fixtures with hand-stated expectations):
- AC-RC-01 Identical content, different bytes (full re-encode by another encoder, other bitrate) → 0 segments.
- AC-RC-02 N seconds inserted at the start (N = 3 and N = 0.233) → one segment at 0–N (or a timing point at 0 with `insertedSeconds`
  ≈ N ± 0.1), nothing else changed.
- AC-RC-03 A cut of k seconds in the middle → one timing point at the cut with `removedSeconds` ≈ k ± 0.2; nothing after it is
  changed.
- AC-RC-04 Picture replaced over 5 s with the sound kept → one picture segment of 5 ± 0.2 s; sound replaced or silenced with the
  picture kept → one sound segment; a 1 s sound effect swapped for another, picture kept → one sound segment (the threshold is fixed
  in stage 1 from the re-encode noise, before this fixture is run).
- AC-RC-05 A small local change of ≥ 3 s on 1920×1080 → detected at its time ± 0.3 s when it is ≥ 60×60 px at ≥ 20 levels or
  ≥ 40×40 px at ≥ 30 levels, wherever it sits; a 40×40 px change at 20 levels only when it lines up with the 30 px fingerprint grid.
  (Amended in stage 1: the stage-0 wording "≥ 40×40 at ≥ 20 levels" cannot hold at every position -- a 40 px box split 20/20 across
  two 30 px cells averages to 0.44 × 20 ≈ 9 levels, under the 12-level floor; the spike's box happened to line up. The owner accepted
  faint misses through agent entries, TG 5311 answer 4.)
- AC-RC-06 The sound moved by up to 100 ms against the picture at a joint (encoder padding) → no sound segment.
- AC-RC-07 Static stretches (identical frames for minutes) and silence do not produce segments or spurious offset jumps.
Baseline and hold (package-reviews + composition, with fake stores):
- AC-RC-08 First review (no gate decision on this video) → no comparison, no hold, no list.
- AC-RC-09 Baseline missing (no fingerprint for the decided sha, legacy manifest-only decision with no known mp4, other computer) →
  «сверка недоступна» with the reason, `owner_review_pending` as today.
- AC-RC-10 Same media as the standing decision (incl. a BL-263 recode alias with identical bytes) → no comparison, no hold.
- AC-RC-11 A detected segment not covered → `owner_review_changes_uncommented`, package `not_ready` in plan, automatic upload, queue
  add, upload approval and runner re-check; not in the owner's review list, not counted in `waiting`, the bell or the badge, the
  decide route refuses it; no wake file written (TG 5311 answer 1).
- AC-RC-12 All segments covered → `owner_review_pending`, counted as waiting exactly as today; the owner's approval alone makes it ready.
- AC-RC-13 Comparison running → `owner_review_changes_checking` (not waiting); after 60 min or on failure → unavailable, no hold.
- AC-RC-14 An approved package whose mp4 changed before upload → pending again, compared against the approved mp4.
- AC-RC-15 The hold never makes a package ready: with every hold input forced "covered", a package without the owner's approval stays
  `not_ready` (`owner_review_pending`).
- AC-RC-16 The fingerprint is stored only when the file stamp is unchanged from the hash to the end of extraction; an overwrite during
  extraction discards it and the sha is retried.
Coverage (pure rule, hand-written cases):
- AC-RC-17 Entry 2:00–2:10 `picture` over a picture segment 2:03–2:06 → covered.
- AC-RC-18 Malformed entry (no `text`, `toSeconds < fromSeconds`, unknown area only, text > 2000, control characters, not an object)
  → covers nothing; the check tool lists it with its reason; the package scan reports no problem for it.
- AC-RC-19 Entry 1:00–1:20 over a segment at 3:00–3:05 (no overlap, beyond ±1 s) → segment uncovered; the entry shows as ❔.
- AC-RC-20 Blanket 0:00–end entry, 26 s detected in 927 s → covers nothing (all segments uncovered).
- AC-RC-21 A long entry over a long real change (≥ 25 % of its range detected) → covers it.
- AC-RC-22 Sound-only segment with a `picture`-only entry → uncovered; with `sound` → covered.
- AC-RC-23 Timing point (cut) at 8:23 covered by a point entry at 8:23 `timing` (±1 s).
- AC-RC-24 An agent entry with no detected segment under it (e.g. a colour change below the sensitivity floor) → a timeline flag at
  its time with its comment and ❔, never holds (TG 5311 answer 4).
- AC-RC-25 `reviewReplies` alone (with `atSeconds`) never cover a segment.
- AC-RC-26 Coverage is recomputed from the manifest on disk; nothing the agent sends to a tool can mark a segment covered in the gate
  (the tool's `changes` draft affects only that call's answer).
Tools and screen:
- AC-RC-27 `*_review_changes_check` is read-only (boundaries test: no write to the review document, the manifest or the decisions),
  channel-scoped (another channel's video → not found), returns `checking` + `jobId` for a long video and the cached result on the
  next call; `review_changes` wait returns on the final state.
- AC-RC-28 A draft `changes` with all segments covered answers `uncovered: 0`; the same draft written into the manifest releases the
  hold on the next scan.
- AC-RC-29 The screen lists ✅/❔ rows with times (every timed entry is a flag); a click seeks there paused; «Следующее изменение» walks segments in order;
  «Только изменения» plays only the segments (±2 s); works at < 768 px; texts exist in every UI language.
- AC-RC-30 Packaging differences appear only in the untimed list (no timecodes, no flags). On a package in review for an mp4 change
  an uncommented packaging difference holds it (`owner_review_changes_uncommented`) and a `packaging` entry naming the field covers
  it; a packaging-only re-package never returns for review at all (ADR 0072 unchanged) (TG 5311 answer 3).
- AC-RC-31 A package of a gate-off channel is never fingerprinted and never held.
- AC-RC-32 Detected changes never appear in a wake file; the Producer's existing review wake files are byte-identical.
Added in stage 1 (from the stage 0 risks, §9):
- AC-RC-33 A change at either end is reported: the last seconds replaced, or the ending extended with new content, as a segment
  reaching the new end; the ending trimmed as a timing change at the new end with `removedSeconds`; the first seconds cut as a timing
  change at 0 with `removedSeconds`.
- AC-RC-34 A pair whose frame rates differ (e.g. 30 vs 25 fps) is not compared: `compare` answers unavailable `frame_rate_differs`,
  never segments.
- AC-RC-35 A cut inside a stretch of identical frames and silence is reported as one timing change whose range spans the stretch where
  the cut cannot be placed (so an honest agent entry anywhere in it overlaps), never as a point seconds away from it.
- AC-RC-36 The fingerprint job takes only packages of gate-on channels that are not uploaded and state a `sha256`, hashes the file
  itself and fingerprints it only when the hash is the stated one; one extraction at a time per computer; the owner's decision on a
  channel moves its packages to the front; a failure is recorded and retried a bounded number of times; nothing it writes leaves the
  computer.

## 8. Owner answers (TG 5311, 2026-12-01)

1. A video reaches the owner's review only when every detected change has an agent comment; until then it is held and does not
   appear for him at all (not counted, no bell). He does not decide on an uncommented video (§5.3).
2. Comparison failed or unavailable → the video is shown with the visible error «сверка недоступна», not held (§5.3).
3. Packaging/text changes: their own list without timecodes; each needs an agent comment; uncommented ones hold a video in review
   for an mp4 change; a packaging-only re-package still never returns for review (§2.3, ADR 0072 unchanged).
4. Every timed agent entry is a timeline flag with its time and comment, also where the program found nothing (❔); faint misses are
   acceptable only through these entries (§5.4).
5. The agent tags each change when it makes it: the manifest list is the primary record, the detection the cross-check (§4).
   Q5 (the second computer) was not asked again: the default stands -- the computer that sees the package files compares (§5.7).

## 9. Risks
- The hold fails open (by design) -- recorded in ADR 0078 §2; TECHNICAL_DEBT entry in stage 5.
- Sensitivity floor (§2.2, §3.4): a whole-frame brightness or colour change of a few percent, a tiny low-contrast edit, or a
  quiet sound change can pass undetected; the agent's own list still shows it (❔).
- Timing points in still, silent stretches: where frames and sound are identical for seconds, the alignment cannot tell where in the
  stretch a cut happened. Decided in stage 1: the timing change is reported as a range over the stretch where both offsets fit
  (AC-RC-35), so the ±1 s overlap rule still meets an honest entry.
- Frame rate: the format assumes constant-frame-rate renders. A pair with different rates (30 vs 60 fps) or a variable-rate file is
  sampled at the lower rate with sub-frame residuals (the 10 fps failure of §3.3); stage 1 reports such a pair as «сверка недоступна»
  (`frame_rate_differs`, AC-RC-34) rather than risk false segments. Picture above 30 fps is sampled at 30.
- Per-hour figures are extrapolated from 15.5-minute files; the offset voting grows with the product of the two lengths.
- Camera footage and heavy grain were not measured (no gated channel has them); thresholds are format-versioned for retuning.
- CPU and disk on the Mac: ≈ 7 min of background decoding and ≈ 17 MB per hour of video; one job at a time, low priority.

## 10. Stage 1 (built on the branch, 2026-12-01)

- **Built:** `ffmpeg-host` `runToolStream`; `src/lib/media-fingerprints/` (format v1, `<sha256>.fp1` gzip files, `extractFingerprint`,
  `compareFingerprints`); schema 131 (`media_fingerprints` with an added `attempts` and `last_seen_at`, `media_fingerprint_sources`,
  `review_change_diffs` holding the whole result as `result_json`); the fingerprint job (`src/composition/review-changes.ts`,
  wiring `review-changes-production.ts`, loop in `src/instrumentation.ts`, nudge from the owner's decision). Docs: SYSTEM_MAP 2.9bv,
  `docs/system/publishing.md`, `docs/architecture/publishing.md`, `docs/system/persistence-tests.md`.
- **AC covered by tests:** AC-RC-01..07 (synthetic fingerprints in `compare.test.ts`; generated ffmpeg clips in `extract.test.ts`),
  AC-RC-16, AC-RC-31 (never fingerprinted half), AC-RC-33..36. AC-RC-05 amended (above).
- **Thresholds:** picture 12 levels / 1 pixel; sound 3.5 dB, fixed before the swapped-sound fixture ran.
- **Real pair re-run (read-only, repo code):** V31 `1e2_returned → 1f`: `0.0–8.6 picture+sound` (the door sound now counts at 3.5
  dB) and `34.2–52.4 picture`, nothing else -- the spike's places. A real re-encode of `1f` (`h264_videotoolbox` 4 Mb/s, AAC
  128k) gives 0 segments at the 3.5 dB sound threshold. Extraction ≈ 80 s per 927 s file at normal priority (≈ 5.2 min per
  hour of 1080p30, load ≈ 8), SHA-256 ≈ 2 s per 904 MB (file in the page cache; cold over USB it is bounded by the disk), comparison ≈ 1.2 s per pair, ≈ 4.3 MB per file.
- **Low priority and an hour:** with `taskpolicy -b` (as the job runs) the same extraction took 122–135 s per 927 s file at load ≈ 8
  (≈ 8–9 min per hour of video). An hour-long synthetic pair (30 fps, a 5 s replacement and a 4 s cut) compares in ≈ 6 s
  single-threaded and finds exactly both edits; that is the event-loop block stage 2 must keep off the server's thread.
- **Left for stage 2:** pruning old fingerprint files (needs the baseline lookup); running the comparison off the event loop (a
  worker or child process) before it is called from the job.

## 11. Stage 2 (built on the branch, 2026-12-01)

- **Built:** `package-reviews/review-changes.ts` (pure: strict and lenient `reviewChanges` read, coverage rule, packaging
  differences, `reviewChangesStateOf`, `reviewChangesHoldOf`, `reviewGateWithChanges`, `reviewChangesBaselineOf`) and
  `review-changes-inputs.ts` (the inputs from the v131 rows; `readReviewChangesInputs` in the module's index); the codes
  `owner_review_changes_uncommented` / `owner_review_changes_checking` in `OWNER_REVIEW_PROBLEM_CODES` and composed into the scan's
  and the runner's gate (`publishing` `ownerReviewGateFor`); the runner treats them as the owner's gate (cancel
  `owner_review_withdrawn`); the owner surface hides held packages (the list, `waiting`, the bell and the badge;
  `package_review_changes_held` on approve / return); the weekly plan shows them as the factory's problems and its template slot as
  waiting for the package, never as waiting for the owner; `reviewChanges` passed raw on `ReleasePackage`; the job's comparison step (worker thread, `compare-worker.mjs`) and the
  pruning (§5.2). Texts en/ru for the two problem codes and the error.
- **AC covered by tests:** AC-RC-08..15, AC-RC-17..25, AC-RC-30, AC-RC-32 (the wake-file writer reads nothing of the changes), and
  the scan side of AC-RC-18. AC-RC-26..29 are stages 3–4 (tools, screen); AC-RC-11's "decide route refuses" is covered at the
  service, the route maps the code to 409.
- **Decisions and plan changes in stage 2:**
  - Strict read: `fromSeconds` and `toSeconds` are both required (a point repeats the time); any unknown area makes a timed entry
    malformed (not only "unknown area only"); a `packaging` entry may not carry times or other areas; unknown `issueIds` are
    dropped, never a reason. The lenient read keeps what can be shown (unknown areas dropped, a missing end = the start, text cut
    at 2000, control characters replaced).
  - Text: no control characters at all, line breaks included (as §4 says; a timed comment is one line).
  - A legacy manifest-only decision whose recorded manifest stated the very same mp4 is `same_media` (not in review for a media
    change, nothing held).
  - A manifest rewritten after the comparison (typically to add the agent's entries) has no packaging snapshot until the job's next
    pass (≤ 2 min): `checking`, bounded by 60 min from the first read that met that manifest -- never shown to the owner and then
    hidden again.
  - The checking clock is the earliest sighting of the mp4 on the channel (a manifest rewrite does not restart it); with no row
    yet, the first read in this process that met it (a restart restarts that clock; still bounded).
  - Only deterministic comparison results are stored (segments, `frame_rate_differs`, a file not of its video, the last as
    `compare_failed`); a crashed, timed-out or unreadable comparison is tried up to 3 times in the process and then left alone --
    nothing is stored, so a fault of this computer never becomes permanent, and the 60-minute bound answers `check_timeout` (a
    restart tries again). A damaged stored row reads as `compare_failed`.
  - Known behaviour, accepted: a comparison that lands after the 60-minute bound holds again a package the owner was already shown
    («сверка недоступна» → held until commented). And the two new codes already appear in the existing calendar and plan tool
    outputs (problem codes are open-ended there); their interface docs and the API bumps are stage 3.
  - The owner may still write a packaging comment on a held package (it decides nothing); only approve and return are refused.
  - Thumbnail and caption differences are told only by their file hashes; an unknown hash on either side is no difference.
  - The worker runs the module's sources from `src/` of the server's working folder (as the encoder helper does): the server's
    bundle cannot carry a worker, and the test runner's loader does not reach worker threads.
- **Left for stage 3+:** the agent check tools and the `review_changes` wait target (they reuse `reviewChangesStateOf` with a draft
  list), the plan package fields, the screen.

## 12. Stage 3 (built on the branch, 2026-12-01)

- **Built:** one read-only core `src/composition/review-changes-check.ts` (`createReviewChangesCheck`; production wiring
  `createProductionReviewChangesCheck` in `review-changes-production.ts`) behind `factory_review_changes_check`,
  `agent_review_changes_check` (the same tool over channel-pinned deps; capability `channel_production.check_review_changes`) and
  `producer_review_changes_check`; the wait target `review_changes` (id = the video code, `channelId` required, read every ~~15~~ 30 s -- BL-281 review) for
  `factory_wait` / `agent_wait` / `producer_wait`; the plan packages' `reviewChanges` counts (`reviewChangesSummaryOf` in
  package-reviews, read once per channel by `publishing-plan-progress` through publishing's `reviewChangesInputsFor`); the error
  code `review_changes_video_not_found`; Factory 1.58.0, Agent 4.33.0, Producer 1.41.0 (renumbered after BL-282); contract in `docs/interfaces.md` (tools,
  errors, the manifest field `reviewChanges`, the scan codes); ADR 0075 amended (the target), ADR 0078 status.
- **Output shape:** `state` (`not_required | uploaded | first_review | same_media | no_baseline | checking | ready | unavailable`
  with `reason`), `jobId` / `wait` / `checkingUntil` while checking, `baseline`, `current`, `changesSource`, `segments` (ids `s1…`,
  coverage, `coveredBy`, `missingKinds`), `packaging`, `entries` (validity, problems, tight, segments, `nothingDetected` = ❔),
  `listProblem`, `uncovered` / `uncoveredSegments` / `uncoveredPackaging`, and `held` -- the gate's hold from the manifest on disk.
- **AC covered by tests:** AC-RC-26 (a draft covering everything answers `uncovered: 0` while `held` stays and a call without the
  draft is uncovered again), AC-RC-27 (read-only source scan; another channel `CHANNEL_NOT_ACTIVE` for the worker and the core;
  checking + `jobId`, then the stored result; the wait's outcome table and channel scoping), AC-RC-28 (the same list in the
  manifest gives `held: null`), AC-RC-18 through the tool, and the negatives of the brief (unknown video, malformed draft, a gap,
  unavailable reasons, a file that differs from the manifest). AC-RC-29 is stage 4 (the screen).
- **Decisions:** the §5.5 amendment above; the state set gains `not_required` and `uploaded`; `no_baseline` is a state (not an
  `unavailable` reason); the plan fields are one object `reviewChanges` (not two flat fields) and appear only while the package is
  in review for an mp4 change; tool descriptions carry no version numbers (the bump lives in the three constants only).
- **Version clash (resolved 2026-12-01: BL-282 merged first at `dev` c4b0a3b5; BL-281 is schema 131, Agent 4.33.0, Producer 1.41.0):** BL-282 (`feature/bl-282-analytics-by-format`) also took Agent 4.32.0 / Producer 1.40.0 and schema
  130. The second branch to merge renumbers: the three constants (`src/mcp/factory-server.ts`, `src/lib/agent-operations/contracts.ts`,
  `src/mcp/producer-tools.ts`), their pins in `src/mcp/factory-server.test.ts`, `src/lib/factory-mcp-endpoint/factory-mcp-endpoint.test.ts`,
  `src/lib/agent-operations/services.test.ts`, `src/mcp/server.test.ts`, `src/lib/producer-mcp-endpoint/producer-mcp-endpoint.test.ts`,
  and the version lines in `docs/interfaces.md`.

## 13. Stages 4–5 (built on the branch, 2026-12-01)

- **Built (stage 4):** `package-reviews/review-changes-view.ts` (`reviewChangesViewOf`, pure) and the owner list's
  `items[].reviewChanges` (computed from the state the hold already reads; no new route or live call); `src/components/
  package-review-changes.tsx` (`ReviewChangesList`: state line, baseline line, Δ rows, «Упаковка тоже изменилась») and
  `package-review-changes-model.ts` (stops, ±2 s windows, state line); the workspace's teal flags and bands, «← Предыдущее» /
  «Следующее изменение →» (N / P), «Только изменения»; the folded card's count. Texts en/ru.
- **Decisions:** teal instead of amber (above); N counts timed and packaging rows; ❔ only where a comparison exists (no mark under
  «сверка недоступна»); «только изменения» is the AC's playback mode, not a list filter; no old thumbnail (overwritten in place).
- **AC covered by tests:** AC-RC-29 (`package-review-changes.test.ts`: walk, windows, state lines, rendered rows and states, N / P,
  texts in both languages; `services.test.ts`: the list's field), AC-RC-24 and AC-RC-30 on the screen side
  (`review-changes-view.test.ts`).
- **Visual check:** a temporary uncommitted preview page with fixture data on `next dev` with a fresh temporary HOME (not a copy of
  the real DB: booting a full server on a copy would start its upload, live-stream, Telegram and sync runners with real credentials).
- **Stage 5 docs:** `docs/WRITE_AUTHORIZATIONS.md` «Owner package review» amendment, ADR 0078 status, SYSTEM_MAP 2.9bv,
  ARCHITECTURE BL-281 row, `docs/system/publishing.md`, `docs/architecture/publishing.md`, `docs/interfaces.md` (the owner list),
  `docs/TECHNICAL_DEBT.md` (RISK-164; RISK-163 is BL-282's).
