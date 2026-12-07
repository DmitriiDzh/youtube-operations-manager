# 0079. Draft channels: a synthetic `ytmdraft-…` id outside `channels`, fail-closed for YouTube, bound once to a new empty channel

Status: Proposed (BL-287 stage 0, 2026-12-03; stages 1–4, plan §7.1–§7.5, merged into `dev` at `d1566dde`). Becomes Accepted when the owner
approves the merge of `feature/bl-287-draft-channel` into `dev`.

**Date:** 2026-12-03.
- **Requirement:** the owner, Telegram 2026-12-03, msgs 5363 (request), 5368 (purpose), 5369/5370 (defaults, «да, начинай»);
  first users relayed by the coordinator from the Producer (owner TG 2914).
- **Plan:** `docs/roadmap/plans/DRAFT_CHANNEL_PLAN.md`, acceptance AC-DC-01..54. Backlog BL-287.
- **Builds on / amends:** ADR 0004 (active-channel read scoping — amended by §4 below), ADR 0005 (write gateway, unchanged),
  ADR 0001 (additive schema — one table rebuild, §5), ADR 0071 (the recode's journal-and-alias pattern reused for bind;
  read for this ADR), ADR 0040 (video numbers: a draft reserves numbers like a channel; not re-read in stage 0, stage 4
  checks it), ADR 0010 (persistent channel connections: unchanged -- checked in stage 2: activating a stored identity goes through
  a channel's connection, which a draft never has, and `users` rows are Google identities, which the draft agent user never becomes), ADR 0070 / 0078 (owner package review: decisions keyed by manifest hash, so bind never rewrites manifests), Phase 13
  decision D1 (no derived metrics from competitor API data — limits the niche summary).

## Context

The owner wants to try a channel idea before a YouTube channel exists: the factory and Producer make pilot videos, he
reviews them on the usual review tabs, a research topic shows similar channels, and then he either binds the work to a new
YouTube channel or deletes it. Today a channel id is the YouTube `UC…` id everywhere; the Web UI's active channel is the
Google session (a channel switch is a sign-in as that channel's identity); nine per-channel sync families enumerate the
`channels` table; eight tables carry a foreign key to `channels(id)`; agent tokens and the Producer's per-channel calls need
a live connected Google identity. A draft has none of these.

## Decision

1. **Identity.** A draft's id is `ytmdraft-<22 base64url>`, never starting with `UC`, valid as an agent-token channel id and
   a sync document key. A new shared module `src/lib/channel-identity/` owns `isDraftChannelId`, `newDraftChannelId`,
   `assertBoundChannel` (`CHANNEL_NOT_BOUND`) and the tombstone lookup (`CHANNEL_REBOUND { channelId }`).
2. **Registry, not `channels`.** Drafts live in a new `draft_channels` table and their own `draft_channels` sync family
   (list, research-topic link, deletion and rebind tombstones, a per-device build report). A draft is never inserted into
   `channels`, so every YouTube loop over `channels` / connected channels cannot see it. Where a draft belongs (six
   per-channel families, the agents' `listChannels`, review alerts) one helper adds drafts explicitly.
3. **Fail closed for YouTube.** `assertWriteChannel` calls `assertBoundChannel` first, before its live identity read (extends
   the one guard, `AGENTS.md` §G). The YouTube-side cores and every route whose credentials come from the Web UI session call
   it too, enforced by an inventory test classifying every table, sync family and session-credential route. Agents on a
   draft run under a sentinel user id that has no `users` row, so a credential lookup fails even if a check were missed.
   **Drafts never write to YouTube**; no new writer is created (`docs/WRITE_AUTHORIZATIONS.md`, Proposed row).
   **As built (review fixes, plan §7.6):** the YouTube read side refuses in one place, the read gateway (ADR 0007): every
   `@/lib/youtube-read-gateway` function that takes a channel id calls `assertBoundChannel` before touching its client, and the
   credential constructors (`getAuthenticatedYoutube`, `getAuthenticatedYoutubeAnalytics`) refuse a draft agent user
   (`channel-identity.assertNotDraftAgentUser`). Because a caller builds its client before calling such a function, the two read cores a
   CLI or stdio MCP call reaches with a channel id (`channel-sync.syncChannel`, `video-metadata.listVideos`) also refuse before resolving
   credentials, so for those two a draft id never moves a gateway counter (any other read core reaching the gateway with a draft id
   would have built its client first -- one counted "allowed" client construction, then the refusal, still no YouTube call).
4. **Owner's draft view — amends ADR 0004.** The active channel becomes `users.open_draft_id ?? users.selected_channel_id`.
   The overlay is set only by the owner's explicit «Открыть черновик» and cleared by any channel switch; the existing
   `mine` write-backs to `selected_channel_id` are unchanged. While a draft is open the layout does not call
   `/api/youtube/channel-info`, YouTube tabs are not shown, and session-credential routes refuse. RISK-02 (fixed by ADR 0004) keeps its guarantee for what is shown: exactly one scope is shown at a time, and the real channel's data is not shown under a draft (see "as built" below for what the read check still accepts).
   **As built (stage 3a):** `getActiveChannelId` (what the Web UI shows, list filtering) is the open draft; `assertActiveChannel` accepts
   the open draft **and still the stored selection**, because the owner's Google user is usually also the connected user of a real
   channel whose own background work (server ticks, per-channel fan-outs) asserts with that user -- an open draft must not stop it. The
   real channel's data is still not shown under the draft: the UI asks only for the active (draft) id, and `src/proxy.ts` refuses every
   YouTube route (session credentials, the session channel's lists and sync, Video Details, Decisions) and **every
   `/api/channels/<non-draft id>/…` route, its production folders included** (review fix 2: a real channel's `publishing-plans/move`
   writes a real publishAt on YouTube) while the signed-in user has a draft open. The acceptance of the stored selection above stays for
   the non-proxy paths only (server ticks, per-channel fan-outs, CLI): they never pass the proxy. One open draft per computer: opening clears every other user's, and every
   sign-in (a channel switch is one) clears it.
5. **Schema.** Additive: `draft_channels` (schema 132, stage 1), `users.open_draft_id` (schema 133, stage 3). Two non-additive changes:
   `channel_editorial_profiles` (schema 133) and `creative_assets` (schema 134, review fix 4: a draft's Gemini / ElevenLabs / GPU outputs
   are registered there) are rebuilt without their `channels(id)` foreign key (backup first, rows verified; `creative_assets` keeps
   `linked_video_id REFERENCES videos(id)`, and its swap runs with foreign keys off on that connection because `content_proposal_artifacts`
   references it). The other six FK tables are YouTube-only and stay as they are.
6. **Bind** (owner Web UI only): target connected and its live `mine` identity is the target; target empty (no uploaded
   video on YouTube, hidden ones included, and no playlist — owner TG 5373, no YTM production data beyond connect-time defaults, no other draft bound to it); both computers
   reported within 10 minutes on the same build; dry run → backup → confirmation → a synced rebind record → each computer
   re-keys its own rows and documents under a journal, idempotently and resumably → read-back → audit. The old id is a
   tombstone; peers' not-yet-re-keyed rows are read through an alias; draft tokens are revoked and reissued as channel
   tokens. Files (release manifests above all) are never rewritten: the owner's package decisions are keyed by the
   manifest's hash, so a manifest naming the draft id is read as the bound channel through the tombstone. The bind makes
   no YouTube write and schedules nothing.
7. **Delete**: dry run, confirmation, tombstone synced; each computer deletes its own draft rows and documents; snapshot
   import and sync never resurrect them; workspace files stay.
8. **Production modules' "connected here" ports** (storyboards, image and clip reviews, Gemini, ElevenLabs, publishing
   plans, video numbers, costs, market assignments, workspaces) accept an active draft through one `channel-identity`
   helper. On a draft the owner package review is always required.
   **As built (stage 3b):** the helper is `draft-channels.isChannelAvailableHere` (it needs the registry, so it lives in
   `draft-channels/active.ts`, injected as each module's port; `channel-identity` stays a pure leaf). Opened in 3b: image reviews,
   storyboards, the owner package review (the review-changes check and fingerprint job included); the rest in stage 4. A draft's
   package is checked without the two YouTube channel settings it cannot have -- language baseline and captions switch (the scan is
   told `draft: true`, nothing is faked); every other check is unchanged. The always-on review is enforced in package-reviews' one
   gate function and the switch refuses for a draft.
   **As built (stage 4):** the same helper in every remaining production port (clip reviews, generation plans, Gemini, ElevenLabs,
   video numbers and costs, weekly plan, the media relay and routes, the factory's GPU session start); a draft's workspace exists only
   while the draft is active (`channel-workspaces.getWorkspace`); the open MCP tools refuse a deleted or unknown draft
   (`CHANNEL_NOT_ACTIVE`); the plan's YouTube move refuses a draft; the auto-upload, plan-schedule and live ticks skip a draft id.
   **Review fixes:** a generation plan never moves between a draft and any other channel, refused in `generation-plans.movePlan` for
   the source and the destination (the MCP gate sees only the destination); the review-notify Inbox root comes from the connected
   channels' folders, the drafts' only when there are none; a draft registry read failure leaves the real channels' lists (sync
   families, Inbox) without drafts instead of stopping them, while the gates still fail; the registry projection skips a malformed peer
   record (never repairs a broken tombstone into an active draft).
9. **Agent interface, additive** (next minor of each at merge time; at `e7672dc9`: Factory 1.59.0, Producer 1.42.0, Agent
   4.34.0) — `listChannels` gains `bound`; production
   tools accept a draft id; YouTube tools answer `CHANNEL_NOT_BOUND`; a tombstoned id answers `CHANNEL_REBOUND`.

## Alternatives rejected

- **(A) Synthetic id with an unbounded re-key** (find-and-replace the id wherever it appears): no closed list of places, so
  a missed table or file loses data silently. Rejected for the inventory-closed re-key of §6.
- **(B) An internal channel key with a nullable YouTube id:** hundreds of call sites and every sync family change at once;
  far larger blast radius for the same result.
- **(C′) A placeholder row in `channels`** for the draft (would make the FKs and the nine families work): every consumer of
  `channels` (20 files call `listStoredChannels`) would see a channel with no YouTube behind it; `uploads_playlist_id` would
  need a fake value. Rejected: fail-open by default.
- **Draft in `selected_channel_id`** with the `mine` write-backs paused: changes two safety-relevant write-backs and makes
  "active" depend on which page loaded last. Rejected for the overlay.

## Consequences

- One more identity concept (draft vs bound) that every new channel-scoped table, family or route must classify — the
  inventory test makes forgetting fail the build.
- Bind is a multi-step local operation on two computers; risk recorded as RISK-166.
- «Оценка ниши» shows raw observations and the Producer's words, not computed growth of other channels (Phase 13 D1).

## Amendment 1 — the Producer may create a draft and mint its key (BL-290, PRD-REQ-0220, owner TG 3045) — Accepted (merged dev c8385b4d, owner TG 5419, 2026-12-07)

Plan: `docs/roadmap/plans/PRODUCER_DRAFT_CREATE_PLAN.md` (AC-PD-01..36, plus 11a). Risk: RISK-167.

1. **Who.** One agent role, **the Producer**, may create a draft channel with `producer_draft_channel_create`. Its own
   Producer key authorizes the call, on the Producer endpoint only. No channel worker, draft worker or Factory Operator may
   do this, and there is no CLI or Web route for agents.
2. **What it may do.** In one serialized, idempotent operation, the Producer may:
   - add a draft record to the registry (`createdBy: "producer"`, `createdVia: "mcp"`);
   - set the draft's folder on this computer, to an existing folder that is a direct child of the YouTube root (the
     connected channels' common parent; refused when that root cannot be derived). The folder is never a symlink, never a
     reserved `00 …` folder, never nested in or around another channel's or draft's folder;
   - mint the draft's key.

   With `producer_draft_channel_rotate_key` it may replace the key of an active draft.
3. **This replaces one rule, for this path only.** DRAFT_CHANNEL_PLAN §3.2 said "issuing a draft worker token needs the
   owner's Web UI session only". `channel-workspaces.setWorkspace` was "never reachable from an agent surface". Both now
   allow the Producer path through `draft-channel-provisioning`, and only for a draft id. A real `UC…` channel's key or
   folder is never reachable from an agent.
4. **The key's scope is unchanged** (§3, §9): `ytom_ch_<draftId>.…`, bound to the sentinel user `ytmdraft-user:<draftId>`.
   It is valid for that draft only while it is active, and default-deny on all three endpoints. It never reaches YouTube or
   another channel.
5. **The key is written, not shown.** The server writes it to `~/.config/yt-factory/tokens/<folder>.token`:
   - mode 0600, in a 0700 folder;
   - written atomically and exclusively;
   - a file is replaced only when it already holds a key of the same draft, or (security review) is the leftover key file of a
     draft whose record says it is deleted or bound; the file is checked again right before the replace;
   - never under the reserved role names;
   - (security review) an existing token folder that is open to the group or others (wider than 0700) is refused, never
     tightened; every refusal comes before the folder is created; stale temp files of a crashed write are removed.

   The key never appears in a tool answer, an error, the call log, the registry or a console line. This is hygiene, not a
   boundary: the Producer runs as the same OS user (RISK-167).
6. **Still owner-only:** bind (§6), delete (§7), rename, opening a draft in the Web UI (§4), and every YouTube write.
   The owner package review stays forced on for every draft (§8), whoever created it.
7. **Two computers.** Key rows sync as hashes (BL-160), but files and folder rows are per computer. A create on the
   second computer for the same synced folder resumes the draft and reports the key file missing. A create mints a key
   only for a draft made in that call, or made on that computer with no active key. "Made on that computer" (security
   review) compares the record's `createdOnDevice` with the computer's stable device id, never the host name, which two
   computers can share; a record without a device id is never "made here". So a draft from the other computer
   never gets a key here, even before its key row has arrived: a key minted here would revoke the other computer's key
   through `agent-token-sync` rule 3 (one key per draft, unchanged). Only an explicit rotation replaces a key.
8. **Interface.** Producer API 1.43.0 (additive): the two tools, the permission `DRAFT_CHANNEL_CREATE`, and `createdBy` /
   `language` on the draft entries of `producer_list_channels`. `language` is stored and shown only and is never sent to
   YouTube.
