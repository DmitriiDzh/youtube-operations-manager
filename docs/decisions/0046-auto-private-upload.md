# 0046. Automatic private upload of ready release packages: a standing approval given by the owner's switch

Status: Accepted (owner, Telegram msgs 3331 and 3333; FO-REQ-0036 relayed by the Operator, Operator Telegram 2166). Amends ADR 0037 §1
and §3 for one case; everything else in ADR 0037 stands.

**Date:** 2026-10-22.
- **Request:** FO-REQ-0036 and DEV-RESP-0039 with its Addendum.
- **Plan:** `docs/roadmap/plans/AUTO_PRIVATE_UPLOAD_PLAN.md` (BL-209), acceptance AC-AU-01..12.

## Context

ADR 0037 lets the owner upload his release packages from the Web UI, each one on his approval: he picks the packages on a
confirmation screen that binds to the manifest hashes and settings shown, with a date or without one. The factory now finishes
packages unattended and writes the video's SHA-256 into the manifest (`yt-release-package/1`, top-level `sha256`). The owner asked
for the finished packages to reach YouTube by themselves, as private uploads he schedules later.

## Problem

ADR 0037 §3 requires an approval per upload, and §1 keeps every upload out of reach of agents. An automatic upload has no screen to
approve. What stands for the approval, and what keeps it from becoming a path an agent could use, or a way to publish?

## Alternatives

- **Keep the per-upload approval** and only notify the owner when packages are ready. Safe, but it is exactly what he asked to drop.
- **Let the Operator (an agent) queue uploads through a new tool.** Rejected: ADR 0037 §1 keeps uploads away from agents; an agent
  could then decide what reaches YouTube.
- **A standing approval given by the owner's own switch** in the Web UI, limited to the narrowest upload: private, no date. Chosen.

## Decision

1. **The switch is the approval.** A device-local setting `autoPrivateUploadEnabled` (`app_settings.auto_private_upload_enabled`),
   off by default, persistent, one for every channel on this computer, shown next to «Запись в YouTube» on the Live writes card.
   Turning it on is the owner's standing approval of `UPLOAD_PRIVATE` (never `PUBLISH`) for every package that passes the checks
   below. Only the Web UI's `POST /api/settings` sets it; no MCP tool, agent endpoint or CLI command reaches the setter or the
   automatic queue (AC-UP-14 extended, AC-AU-11).
2. **What it may queue.** A package that is `ready` by the same checks as the approval screen, whose manifest has a top-level
   `sha256`, whose video file has exactly the manifest's `sizeBytes` and that SHA-256 (the size first; the hash only when the size
   matches, once per manifest hash, size and mtime), that no upload row here and no other computer holds, and whose manifest hash was
   never auto-queued before (one try per manifest version: a failed or cancelled automatic upload is not retried by itself).
3. **The same queue and the same checks.** The row is queued by `upload-approval.ts` `queueAutomatic`, which shares every check with
   the owner's approval (ready, held here or by a peer at queue time, the `videos.insert` daily bucket, the quota pool, the tags) and
   differs only in having no screen to bind to and no date. A full bucket, a short or unknown quota, or publishing settings in
   conflict make it wait for a later tick; nothing is dropped. An unknown quota is never acknowledged on the owner's behalf.
4. **Never public, never scheduled.** An automatic row always has `publishAt = null`: the insert is private with no `publishAt`, and
   no date is written afterwards. The playlist step runs as for a manual upload (owner msg 3333).
5. **The same runner.** ADR 0037 §2, §4, §6 apply unchanged: the write gateway, the identity check (`assertWriteChannel`) with the
   channel's connected account, `assertLiveWritesAuthorized` before every gateway call (it pauses while Live writes is off), never
   twice.
6. **Traceable.** Each row is marked `automatic` (schema v103, additive); each automatic queue writes an audit event
   `publishing.upload_auto_queued` with the time, channel, video, manifest hash, the switch state and the upload id; a video whose
   SHA-256 differs from its manifest's is logged once per manifest hash (`publishing.auto_upload_hash_mismatch`). A package that
   cannot be queued now, or a channel that is skipped, is recorded once per reason change (`publishing.upload_auto_waiting`) and
   the current reason is shown next to the switch. The Content page
   marks the row «автоматически»; the agents' calendar read reports `automatic`, `progressPercent` and `finishedAt` (Agent API
   3.20.0, Producer API 1.10.0).
7. **Switching it off** queues nothing new; rows already queued stay, and the owner cancels them as today.
8. **One computer only (review M2).** The switch is per computer and there is no cross-computer lock beyond the peer reports: two
   computers that both see the same workspace and both have it on could each start the same package in the minutes before one
   reports it. The owner turns it on on ONE computer only (a visible line under the toggle says so). A package a peer report lists
   in any state (uploading or uploaded) is skipped before it is hashed.
9. **Never re-tried by itself (review M1).** Any earlier upload row of the same manifest version on this computer -- automatic or
   the owner's, done, failed or cancelled -- counts as tried.
10. **The file is checked again before it goes (review L5).** An automatic row carries the manifest's SHA-256; the runner hashes the
   video again right before a new upload session starts (never on a resumed one) and fails the row with `video_hash_mismatch`, not
   retried and before any YouTube call, when it no longer matches.

## Rationale

The switch keeps the decision with the owner (he can turn it off at any time, and Live writes still stops every write), while the
upload it allows is the least consequential one YouTube offers: a private video nobody sees until he schedules it. The SHA-256 check
makes sure the file uploaded is the one the factory declared finished, not a half-written or replaced file. Reusing the approval's
checks and the runner means the automatic path cannot drift from the manual one.

## Consequences

- PROJECT_SPEC §58's lifted non-goal now also covers this standing approval, still only for the owner's own release packages.
- A package composed by the owner in «Новый пакет» (BL-192) carries no `sha256` today, so it uploads only on his approval.
- A wrong file that happens to match its manifest's size and hash would be uploaded private; the factory's hash is the trust anchor.

## Compatibility / migration impact

- Schema v103 adds `publishing_uploads.automatic INTEGER NOT NULL DEFAULT 0` (ADR 0001: additive; every existing row is an approval).
- `yt-release-package/1` gains an optional top-level `sha256`; manifests without it parse as before.
- Agent API 3.20.0 and Producer API 1.10.0: additive fields on `agent_get_publishing_calendar`'s `uploads`.

## Amendment 1 (BL-225, ADR 0051 §7, 2026-10-25; owner msgs 3511/3537)

- **§4 no longer holds for one case.** A `yt-release-package/2` whose `slotId` names a weekly-plan slot the owner APPROVED (and did
  not veto), more than 15 minutes ahead, is queued with that slot's time as `publishAt`: the owner's slot approval is the approval of
  that date. The upload still inserts private without a date and writes it last (BL-224). Every other automatic row is as before:
  private, no date. A package whose slot is vetoed is never queued (`slot_vetoed`).
- **§8 (one computer) now also decides who schedules approved slots** (owner msg 3537): the computer with the switch on.

## Note (BL-239, ADR 0059, 2026-11-01; owner msgs 3928/3930)

- The switch's standing approval also covers a package the **Producer** adds (`producer_upload_queue_add`) on the computer where the
  switch is on (refused elsewhere): the same per-package check (now one function, `checkPackageForQueue`, used by both), the same
  queue step, private, a date only from an approved slot. The row is marked `queued_by = producer`, not `automatic`.
- §9 holds for the automatic tick unchanged. The Producer's add uses the same rule except that a version whose rows the Producer
  itself queued and cancelled may be added again.
- §10: the runner's re-hash now keys on the frozen `videoSha256`, which automatic and Producer rows carry (approval rows never do).

## Amendment 2 (BL-283, 2026-12-02; owner TG 2888 via the Producer, PRD-REQ-0215)

- The per-channel pause added 2026-11-15 (owner TG 2298, `app_settings.auto_private_upload_paused_channels`, Settings «По каналам») is
  removed: the automatic upload takes every connected channel. On a channel whose owner wants to see each video first, the owner
  package-review gate (ADR 0070) keeps a package `not_ready` until he approves its media, and then no per-channel setting holds it (owner: «Если в
  этой проверке я одобрил, то дальше ничего не должно держать для публикации»). Every other check of §2/§3 and Amendment 1 is unchanged
  (ready/gate and the `reviewChanges` hold, vetoed slot, `sha256`/size, held/peer, tried once, quota, daily bucket, Live writes, the
  runner's re-checks); no «approved slot only» rule.
- The old key is never read or written (source-scan test `auto-upload-channels.test.ts`); its getter, setter, the Settings snapshot field
  `autoPrivateUploadPausedChannels` and its `POST /api/settings` handling are gone. The row already stored on a computer is left in place,
  inert: deleting it would need a migration and gains nothing, and the owner needs no one-time action. The snapshot field was read only
  by the Settings card (no agent or Producer contract), so no API version changes.
- Settings shows, in place of the per-channel automatic-upload switches, the review switch per channel («Проверка видео до публикации»,
  ADR 0070 amendment 2026-12-02). Unlike the pause, that switch is synced (the review document), not per computer.
  *Note 2026-12-03 (BL-286, owner TG 5359):* that Settings list is removed again; the review switch is shown only on the channel's
  «Видео на проверку» screen. Nothing else in this amendment changes.
