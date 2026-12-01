# 0078. Changes since the owner's last review: detected media changes must carry the agent's comment before the package reaches him

Status: Accepted pending the owner's merge (BL-281; stages 1–5 built on `feature/bl-281-review-changes` -- fingerprints, their job,
the comparison, the coverage rule, the hold, the agents' read-only check tools with the `review_changes` wait target, and the owner's
screen; becomes Accepted when the owner approves the merge into `dev`). The requirement is the
owner's (Telegram 2026-12-01, TG 5304/5308, relayed by the coordinator); his answers to the plan's questions (TG 5311, same day,
`docs/roadmap/plans/REVIEW_CHANGES_PLAN.md` §8) are applied below.

**Date:** 2026-12-01.
- **Plan:** `docs/roadmap/plans/REVIEW_CHANGES_PLAN.md`, acceptance AC-RC-01..36. Backlog BL-281.
- **Builds on / amends:** ADR 0070 (owner package review; §2 the gate in the package scan), ADR 0072 (the gate covers the media only;
  packaging never needs or resets an approval), ADR 0070's issues amendment (`reviewReplies`, AC-IS-03), ADR 0075 (wait tools),
  BL-277 (`file-fingerprint`, file stamps on whole-second file systems), ADR 0036 (`ffmpeg-host`, the one place that runs ffmpeg).

## Context

When a package comes back for a second review (the factory re-rendered the mp4 after a return, or after an approval but before the
upload), the owner sees only the agent's replies to his timed comments. The agent may have changed other places too. The owner wants
every change between the version he last decided on and the new one listed with a timecode he can jump to, each with the agent's
comment, and no change shown as a bare system mark.

Stage 0 measured (plan §3): the factory overwrites the package mp4 in place (same folder and file name), so the old version can be
compared only if the program fingerprinted it while it was there. A per-frame 64×36 grey picture fingerprint at the source frame
rate (30 fps) and a 12-band sound fingerprint at 25 ms hops, aligned with offset tracking, found exactly the factory's two logged fixes
on the one real returned-then-fixed pair with a known answer (V31), one plausible change on a second real pair of consecutive renders
(no known answer), every synthetic edit above its sensitivity floor, and no false change on a full re-encode by another encoder.

## Decision

1. **A new hold ahead of the owner, never a substitute for his approval.** On a channel with the owner's review on, a package that is
   not uploaded, has no other problem and whose media has no standing decision (today `owner_review_pending`) is first held by
   `owner_review_changes_uncommented` while a change the program detected since the owner's last gate decision on this video is not
   covered by a well-formed agent entry in the manifest, or by `owner_review_changes_checking` while the comparison is still running
   (bounded, plan §5.3). Both codes keep the package `not_ready` exactly like `owner_review_pending`. A held package does not reach
   the owner at all (TG 5311 answer 1): it is not in his review list, not counted in his waiting number, bell or Media badge, he
   does not decide on it, and no wake file is written. When the hold ends the package is
   `owner_review_pending` as today: only the owner's approval makes it ready (ADR 0070 §2 and ADR 0072 §1 unchanged).
2. **The hold fails open, the approval does not.** No baseline (first review, a decision on media this computer never fingerprinted,
   a legacy manifest-only decision with no known mp4, the file missing) or a comparison that failed or ran past its bound shows the
   owner the video with the visible error «сверка недоступна» and the reason, and does not hold it (TG 5311 answer 2). This is deliberate: the hold is a promise about what the
   owner sees first, not a safety gate; the approval stays fail-closed (AC-PR-07).
3. **Coverage is computed by the program, never asserted by the agent.** The manifest field `reviewChanges` (plan §4) is read
   strictly for coverage: a malformed entry covers nothing; an entry covers a detected segment only when its time range overlaps it
   (±1 s), its areas fit the segment's kind, and the entry is tight against it (at most the segment's length + 10 s, or at least 25 %
   of the entry's range is detected change -- amended in the BL-281 review from "at most 30 s", so tiles of 30 s over small changes do
   not count either), so one blanket 0:00–end comment does not count. The field is otherwise read leniently (never a package problem by itself),
   like `reviewReplies`. Agent replies to issues (`reviewReplies`) do not count as coverage: they have a moment, not a range.
   **The agent's list is the primary record** (TG 5311 answer 5): the agent adds an entry when it makes each edit; the detection is
   the cross-check. Every well-formed timed entry is a flag on the owner's timeline at its time, also where nothing was detected (❔,
   TG 5311 answer 4); changes below the detection floor reach the owner only this way.
4. **Only an mp4 change brings a package back; its packaging differences then need comments too** (TG 5311 answer 3). ADR 0072 is
   unchanged: packaging neither needs nor resets an approval, and **a packaging-only re-package never returns for review**. When a
   package is in review because its mp4 changed, title, description, tags, thumbnail, translations and caption files that differ
   from the baseline are shown as their own untimed list «упаковка тоже изменилась» (no timecodes, no flags); each needs an agent
   entry (area `packaging` naming the field), and an uncommented one holds the package like an uncommented mp4 segment.
5. **Fingerprints are local, keyed by the mp4's SHA-256, and bound to the bytes.** Taken in the background when a package of a gated
   channel is first seen waiting, and queued first when the owner decides (an approval already hashes this computer's mp4 against the
   manifest's `sha256`; a return only records the stated `sha256` without hashing, so the job itself checks that the file hashes to
   it, and fingerprints nothing otherwise). A fingerprint is stored only if the file's stamp (BL-277 rule) did not change between the
   hash and the end of extraction. Device-local SQLite rows (schema 131) index files under `<app data>/media-fingerprints/`; nothing goes into the
   synced `package_reviews` document and no fingerprint leaves the computer.
6. **Agents read, never decide.** `factory_/agent_/producer_review_changes_check` (read-only, job-shaped, cached by the SHA-256 pair)
   lists every detected segment with its coverage, every entry with what is wrong with it, and accepts a draft list to test before
   writing the manifest, so the agent comments everything in one pass. A `review_changes` target joins the `*_wait` tools. No MCP
   path writes the review document (AC-PR-08 holds); no detected change is ever sent as a wake file. (Stage 3: the check answers
   only about the mp4 bytes the manifest states -- a package folder whose file differs answers `file_differs_from_manifest`, so
   the agent writes the manifest's new `sha256` first and then checks; it also reports the gate's own `held` from the manifest
   on disk, which a draft never changes.)
7. **One ffmpeg place.** The long extraction runs through a new streaming runner in `src/lib/ffmpeg-host/` (low priority, one at a
   time per computer, abortable), never a private `spawn("ffmpeg")`.

## Alternatives

- **Only the factory's own list:** an unlisted change would reach the owner unseen. Rejected (requirement: both ways).
- **Only the program's detection, shown as system marks:** the owner forbade bare marks. Rejected.
- **The agent asserts "all covered":** not verifiable. Rejected; coverage is computed.
- **Ask the factory to keep the previous render as the baseline:** its `08 Pieces/<EP>/renders` copies are a habit, not a contract.
  Rejected as a dependency; the program fingerprints at first sight instead.
- **Fingerprints inside the SQLite database:** about 17 MB an hour (animation; more for camera footage) of video, multiplied by the five kept migration backups. Rejected;
  files plus index rows.
- **Hold the package fail-closed when no baseline exists:** every package reviewed before this feature, and every first review on the
  other computer, would stop. Rejected; «сверка недоступна».

## Consequences

- New problem codes in the package scan and the calendar tools; new read tools; Factory, Agent and Producer minor bumps (additive).
- The review screen gains a second flag colour, the changes list and «следующее изменение» / «только изменения» (texts in every UI
  language). Built in stage 4: the flags are teal, not amber -- amber was already the owner's own unsent comments; plus «предыдущее»,
  keys N / P, and a defensive ⚠️ row should an uncommented change ever reach the owner.
- CPU: about 7 minutes of background decoding per hour of video on the Mac M4 (estimated from 15.5-minute files, plan §3.3), at
  low priority.
- `docs/WRITE_AUTHORIZATIONS.md` «Owner package review» gains the hold (still not a YouTube writer; the approval rule unchanged).
  `docs/PROJECT_SPEC.md` has no paragraph on the owner review gate itself (checked by search in stage 0); if one is added for BL-275 /
  BL-265 before this merges, it is amended too. `docs/TECHNICAL_DEBT.md` records that the hold fails open and the sensitivity floor.

## Compatibility / migration impact

Schema 131 adds device-local tables only (additive). The manifest field is optional and additive (`yt-release-package/2`); a build
without this feature ignores it and does not hold. Both computers update together; a computer without the fingerprints shows
«сверка недоступна» and does not hold (plan §5.7).
