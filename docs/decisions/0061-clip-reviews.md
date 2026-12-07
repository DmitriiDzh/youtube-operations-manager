# 0061. Clips for review: the Producer submits a channel-folder clip, only the owner approves or returns it

Status: Accepted (owner, Telegram 2026-11-03: msg 4010 the proposal, msg 4011 «Делай»). Amends ADR 0034 (the Producer's tools) for
these tools only; ADR 0051's shared-document pattern is reused.

**Date:** 2026-11-03.
- **Plan:** `docs/roadmap/plans/CLIP_REVIEWS_PLAN.md` (BL-241), acceptance AC-CR-01..16.

## Context

The Producer asks the owner to look at short scene-loop clips (15 s to a few minutes, often over 50 MB) the Factory Operator rendered into the
channel's folder, and today the owner answers in Telegram. The owner wants the queue in the app: watch the clip, approve or send
it back with a comment, on either of his two computers (the channel folder syncs to both by Syncthing).

## Decision

1. **A new feature module `src/lib/clip-reviews/`** (AGENTS.md §M: no other feature module, no Google client, no network) over a
   new sync family `clip_reviews`: one Automerge document per channel, a fixed genesis actor, flat maps `clips` (by clip id, written
   once at submit, never edited) and `decisions` (by a fresh id). Nothing else is stored; no schema change.
2. **The Producer** gets four `producer-only` tools on its own endpoint (Producer API 1.15.0): `producer_clip_review_submit` and
   `producer_clip_review_withdraw` (DRAFT -- a request the owner decides, like `producer_propose`), `producer_clip_review_list` and
   `producer_clip_review_get` (READ). Channel worker agents and the factory get none.
3. **The clip is a file already in the channel folder**, named relative to the workspace root and resolved with the shared
   `workspace-exchange.resolveWorkspaceFile` (no `..`, no absolute path, the real path strictly inside the real workspace, a regular
   file) at submit and again whenever it is served. Only `.mp4`, `.webm`; 5–300 s (amendment 1: 5–2700 s) by ffprobe (±0.5 s), refused when it
   cannot be measured (fail closed); no size cap. The size and SHA-256 are stored: the owner approves exactly that file.
4. **Only the owner decides**, in Медиа → «Клипы» (moved from Контент 2026-11-04, owner msg 4025; Web session, active channel): approve (comment optional) or return (comment
   required), confirmed in the row. Approval needs this computer's file to be the submitted one. A decision on a clip that is no
   longer pending here is refused. Each decision is audited on its computer. The owner's surface is reachable only from the
   clip-review routes (source-scan test); no MCP path reaches it.
5. **Two computers' answers merge by rule**: the earliest owner decision (by time, then id) is the clip's status; a Producer
   withdrawal counts only without an owner decision. Status is derived, never stored, so a merge never conflicts.
6. **Playback** is this computer's copy, streamed with HTTP Range by the shared `local-file-response` to a loopback request only
   (ADR 0029 decision 5); the time range is a media fragment. A missing or changed copy is shown, never fetched from elsewhere.

## Consequences

- Nothing reaches YouTube; the app writes nothing into the channel folder (amended by ADR 0065, BL-246: the owner's comment
  attachments go into `99 Data Exchange/From YTM/clip-reviews/`, nothing else).
- A reworked clip is a new submission (same `sceneId`); the old one keeps its decision.
- Two computers deciding the same clip offline: the later decision is kept in the document but does not count (the earliest
  wins); the screen shows the counting one.

## Compatibility / migration impact

- New sync family (`clip_reviews`, its own Syncthing subfolder `clip-reviews`); a computer without this version ignores it.
- Producer API 1.15.0, additive. Agent API and Factory API unchanged. No database schema change.

## Amendment 1 — long clips and comments at moments (BL-293, owner TG 5440/5441/5442, 2026-12-07 — approved by the owner in Telegram; built on `feature/bl-293-long-clip-review`, not merged)

Context: the Respawn Producer (owner TG 3078) asked to review an EP-01 animatic of 1294.7 s as a clip and to comment on its moments
(«0:57 SC-06»). The owner chose to reuse the package review's comments at moments (owner TG 4817) and keep clips out of the package
review, which stays the release/upload gate.

1. **Length.** A clip is 5–2700 s (45 min) by ffprobe, ±0.5 s (§3 said 5–300 s). Still no size cap; the SHA-256 at submit streams the
   file and playback stays HTTP Range, so a multi-GB file is fine.
2. **Comments at moments are one rule.** Their pure rules move to the shared module `src/lib/timed-comments/` (AGENTS.md §M); package
   review imports them from there with its behaviour unchanged. The comment box is one shared component.
3. **The decision carries them.** An owner decision may carry `timedComments` (sorted by time, ids `<decisionId>.<n>`) and
   `commentGenerated`; both are optional, additive fields of the synced decision record (an older build ignores them). A moment past
   the clip's measured length (+0.5 s) is refused. A return may
   say what to change only at moments; its comment is then their `m:ss text` lines. The Producer reads them on every clip
   (`timedComments: [{ atSeconds, time, text }]`) and in the Inbox decision file.
4. **The owner's draft is device-local** — table `clip_review_drafts` (schema 135, additive), guarded by its stamp like the package
   review's drafts; never synced, never in a snapshot. This is this ADR's first database table (§Compatibility said no schema change).
5. **A clip stays a clip.** It never passes through package review; an approved clip unlocks nothing for an upload (source scan: no file
   of the package gate, uploads or publishing plan imports clip reviews). §4 (only the owner decides, in the Web UI) is unchanged.

Compatibility: Producer API 1.45.0, additive; Agent and Factory API unchanged; schema 135 (one new table, additive); an older build
refuses nothing (it reads the decision without the new fields, and would refuse a clip over 300 s at submit only on that computer).
