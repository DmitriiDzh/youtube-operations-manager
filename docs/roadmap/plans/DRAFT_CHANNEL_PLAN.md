# Draft channels («черновой канал») — plan (BL-287)

Status: **PROPOSED; stages 1–2, 3a, 3b and 4 built on branch `feature/bl-287-draft-channel` (§7.1–§7.5), merged into `dev` at `d1566dde`.** ADR 0079 (Proposed).
Backlog BL-287.
Acceptance criteria: §8 (AC-DC-01..54), written from the requirement before any code (`AGENTS.md` §L).

## 0. Requirement (owner, Telegram 2026-12-03, msgs 5363 / 5368 / 5369 / 5370 «да, начинай»)

The owner wants to test a channel idea **before** a YouTube channel exists:

1. **Can the content be made at all.** The factory and the Producer make 2–3 pilot videos for the idea (images, music,
   storyboards, clips, release packages); the owner reviews them on the usual review tabs.
2. **Is there an audience.** A research topic in «Исследования» linked to the draft finds similar channels; after 5–7 days
   the owner sees their views, growth and what works, plus a short «оценка ниши».
3. **Decision.** Either he creates the YouTube channel (a Brand channel under an existing Google login) and presses
   «Привязать» — everything made for the draft moves to the real channel — or he deletes the draft and nothing ever existed
   on YouTube.

Defaults the owner accepted (TG 5369/5370): the factory and Producer agents work on drafts too; a draft binds only to a new
**empty** YouTube channel; binding only when both of his computers are online and on the same build.

**First users (coordinator relay of the Producer, owner TG 2914).** Animated-series projects with no YouTube channel:
«Respawn» (an existing folder `05 Respawn` in the YouTube root) and a recipes project. The agents today track them under
their own placeholder ids; that naming is the agents' own and is not part of YTM's contract (§B). Needed first: a draft
created **over an existing folder** as its workspace; the agents find it via `listChannels` (`bound: false`) and switch to
the `ytmdraft-…` id; the reviews they need first are the owner package review (long video, timecoded comments), image
review and storyboards — so those work for drafts **before** the bind stage. Future review windows (document review,
long-video review, style comparison grid, audio casting, episode tracker) are a separate, later requirement and **not**
BL-287; they are only named here as future consumers of a draft id (§6.4).

## 1. Scope

**In scope (all stages, one branch `feature/bl-287-draft-channel`, `AGENTS.md` §K.1):** a draft registry; a synthetic
channel id; production work on drafts by the owner and the agents; the reviews; a research-topic link with a niche summary;
deleting a draft; binding a draft to a new empty YouTube channel with every draft-held record moved to the real id on both
computers.

**Out of scope:** creating the YouTube channel (the owner does it on YouTube); any YouTube read or write for a draft; the
future review windows above; any operating instruction for the factory/Producer (§B — only the interface is described).

## 2. Verified facts (dev `e7672dc9`, 2026-12-03)

Every fact below was re-read in the code for this plan; line numbers are at `e7672dc9`. Where something was not read it says so (*unverified*). Documents read for stage 0: `AGENTS.md`, `SYSTEM_MAP.md`
and `ARCHITECTURE.md` (whole), PROJECT_SPEC §8 and §27, PLAYBOOK §6.6 and §6.12, ARCHITECTURE §24, ADR 0004, ADR 0071 and
RISK-155, `WRITE_AUTHORIZATIONS.md` (structure and the latest entries); read only in part or not at all: PROJECT_SPEC §21 /
§30 / §37, PLAYBOOK §6.5 / §6.14, ADR 0010 and 0040, `docs/system/auth-identity.md`, `device-sync.md`, `agent-operations.md`
(their facts were taken from the code instead). Stage 1 reads the rest before code.

### 2.1 Channel identity today

- A channel id is the YouTube `UC…` id everywhere. `channels` (`src/lib/db.ts:188-200`): `id` primary key,
  `uploads_playlist_id TEXT NOT NULL`, `connected_user_id`. `channels` is device-local, a cache re-synced per computer
  (`src/lib/snapshot/contracts.ts:201`).
- **The Web UI's active channel is the Google session.** Switching channel is a NextAuth sign-in as that channel's stored
  identity: `activateStoredChannel` → `signIn("channel-connections", { channelId })`
  (`src/components/use-connected-channels.ts:88-99`, provider `src/lib/auth.ts:455-480`). `users.selected_channel_id` is
  the single "active channel" (ADR 0004) and is **rewritten from the live `channels.list(mine)` answer on every dashboard
  load** (`src/app/api/youtube/channel-info/route.ts:104-109`) and on the implicit channel sync
  (`src/lib/channel-sync/services.ts:229-240`).
- Read scoping: `channel-access.assertActiveChannel` compares the request's `channelId` to `getSelectedChannelId(userId)`
  and throws `CHANNEL_NOT_ACTIVE` (`src/lib/channel-access/services.ts:33-46`); 125 non-test files use
  `assertActiveChannel`/`filterToActiveChannel`/`getActiveChannelId`. In an agent session the selected channel **is** the
  session's bound channel, and only for the session's own `userId` (`src/lib/db.ts:7311-7318`).
- Write guard: `write-context.assertWriteChannel` (`src/lib/write-context/services.ts:311-370`) first calls
  `getWriteChannelContext` (line 312), which resolves the live write channel through `channels.list(mine)`
  (`src/lib/write-context/adapters/youtube-api.ts:29`) — i.e. **a network call happens before any comparison**.
- Credentials: in an agent session the credential ref is always the session's `userId`, never a caller-supplied ref and
  never the device-global active user (`src/lib/cli-auth/services.ts:207-222`). `getAuthenticatedYoutube(userId)` throws
  "User not authenticated" when that user has no stored token (`src/lib/youtube-read-gateway/data-api.ts:60-63`).
- Agent tokens embed the channel id; issuing needs the channel's connected Google identity verified live
  (`requireLiveOwner`, `src/lib/agent-tokens/services.ts:70-85`); **every verification** requires
  `getChannelConnectedUserId(row.channelId) === row.userId` (`src/lib/agent-tokens/services.ts:224-229`).
- The Producer's per-channel tool wrapper (`src/mcp/server.ts:3320-3360`) resolves `resolveConnectedChannelUser(channelId)`
  (`src/lib/channel-connections/index.ts:59-62`) and refuses with `CHANNEL_NOT_ACTIVE` when it is null; otherwise it runs
  the tool in an agent session `{ tokenId, channelId, userId }`.
- `listChannels` for agents: Producer `src/lib/producer-mcp-endpoint/session-deps.ts:36-40`, Factory
  `src/app/api/mcp/factory/route.ts:27-44` — both from `listConnectedChannels()` plus this computer's workspace map.
- Workspaces: `channel_workspaces(device_id, channel_id, path)` device-local; setting one **refuses a channel that is not
  connected** (`CHANNEL_WORKSPACE_CHANNEL_NOT_CONNECTED`, `src/lib/channel-workspaces/services.ts:33-42`); a folder inside
  or containing another channel's folder is refused (`CHANNEL_WORKSPACE_NESTED`, same file :127-133). An existing folder
  is otherwise accepted as is.
- Foreign keys are ON on the app connection (`src/lib/db.ts:4259` comment, and others). **Eight tables declare
  `channel_id … REFERENCES channels(id)`**: `ai_localization_generation_provenance`, `batches`, `change_sets`,
  `channel_editorial_profiles`, `content_proposals`, `creative_assets`, `hypotheses`, `videos`. A row for an id that is not
  in `channels` cannot be inserted there.
- `^UC…{22}$` validation, non-test sites (7, the brief said 4): `cli-auth/schemas.ts:8`, `video-thumbnails/schemas.ts:7`,
  `market-intelligence/schemas.ts:17` (watchlist ids of other channels), `agent-proposals/schemas.ts:7`,
  `vidiq-gateway/contract.ts:136`, `youtube-read-gateway/feed.ts:35`, `components/research-vidiq-model.ts:121`. One
  `UC→UU` derivation: `src/lib/publishing/index.ts:469` (a non-`UC` id maps to itself).
- API versions at `e7672dc9`: Agent 4.33.0 (`src/lib/agent-operations/contracts.ts:177`), Producer 1.41.0
  (`src/mcp/producer-tools.ts:120`), Factory 1.58.0 (`src/mcp/factory-server.ts:261`).
- **Production modules gate on "connected here".** Each has an `isChannelConnected` / `listConnectedChannelIds` port
  backed by `listConnectedChannels()`: storyboards (`storyboards/services.ts:253`, port `storyboards/index.ts:39`), image
  reviews (`image-reviews/services.ts:14`), clip reviews (`clip-reviews/services.ts:30`), and also `gemini-media`,
  `elevenlabs-speech`, `publishing-plans`, `video-projects` (video numbers), `video-costs`, `market-assignments`,
  `channel-workspaces`. The Factory's channel tools reach these modules, so they inherit the gate (e.g. `factory_video_create`
  "channelId (connected here, with a readable workspace folder)", `factory-server.ts:2073`). A draft is refused by all of
  them today; each port becomes draft-aware through `channel-identity` (one helper, not eleven copies).
- **Only `rules.user_id` references `users(id)`** (`db.ts:6661`, an inert table); `agent_channel_tokens.user_id` has no
  foreign key (`db.ts:4298-4305`). A sentinel agent user with no `users` row can therefore be stored on a token.

### 2.1a Release packages and the owner package review

- A release manifest carries `channelId`; the package checks add `other_channel` when it differs from the scanned channel
  (`src/lib/publishing/packages.ts:387`).
- The owner review gate applies only to a package with **no other problem** (`src/lib/publishing/package-scan.ts:291`):
  any problem code keeps a package away from the owner's review (also ADR 0078 §1).
- The scan's channel expectations come from the channel's language baseline (`getChannelExpectedLanguages`, a `channels`
  row) and the publishing settings' captions switch (`src/lib/publishing/index.ts:394-401`). For a draft both are absent.
  **Unverified, stage 3 spike:** which package checks fire with a null baseline and no publishing settings; any that fire
  must not apply to a draft, or no draft package ever reaches the owner.
- The owner's decisions are keyed by the manifest's SHA-256 (`package_review_drafts(channel_id, manifest_sha256)`, ADR
  0070). **Rewriting the manifests' `channelId` at bind would change every hash and drop every approval** — so at bind
  manifests are not rewritten; the scan accepts a tombstoned draft id as the bound channel (alias, §3.5).
- On a draft the owner review is always required (the switch is on and cannot be turned off while unbound): a draft
  package is never "ready" without the owner's decision.

### 2.2 Session-credential reads (the `mine` risk, measured by credential source)

`channels.list({ mine: true })` call sites: `channel-info/route.ts:24`, `youtube/videos/route.ts:20` (debug branch),
`write-context/adapters/youtube-api.ts:29`, `youtube-read-gateway/data-api.ts:99` (`getMyChannelId`) and `:182`
(`getChannelForSync` without an id). But the real class is wider: **any path whose credentials come from
`session.user.id` (the Web UI's real Google user) rather than from the requested channel's connected user.** 40 API route
files take `credentialRef: { userId: session.user.id }` or `getAuthenticatedYoutube(session…)` (all of
`/api/youtube/*`, `/api/video-metadata/*`, channel localizations / videos / details / analytics / reach / batches prepare,
market-intelligence collection approvals). Uploads and the Reporting API have no channel parameter of their own: they act
for whatever channel the credential owns. With a draft open in the Web UI the session is still the real Google user, so
each of these would read (or write) **the real channel** and could show its data under the draft. Stage 1 classifies
every route by credential source in an inventory test (§5).

### 2.3 Sync

24 sync-gateway families (`SyncFamily`, `src/lib/db.ts:9298`; runner `src/lib/sync-gateway/run-all-families.ts:56-104`):

- **9 per-channel documents**, whose channel list is `listStoredChannels()` = every `channels` row
  (`src/lib/db.ts:7501-7504`): `change_drafts`, `channel_language_settings`, `channel_publishing_settings`, `clip_reviews`,
  `editorial_profile`, `image_reviews`, `package_reviews`, `publishing_plans`, `storyboards`. **A draft kept out of
  `channels` syncs nothing in these** — including the three reviews the first users need.
- **15 global documents** (`GLOBAL_DOCUMENT_KEY`): by a grep of each family's sources (stage 1 confirms by reading the
  schemas), 9 embed channel ids in their entries (`agent_tokens`,
  `generation_plans`, `media_jobs`, `media_sessions`, `video_reservations`, `video_costs`, `publishing_uploads`,
  `live_streams`, `live_analytics`), 6 do not (`ai_connections`, `media_settings`, `gemini_settings`, `gemini_spend`,
  `elevenlabs_settings`, `elevenlabs_spend`).
- Document files are named by key with `[^a-zA-Z0-9_-]` replaced (`automerge-core/store.ts:19-22`): a `ytmdraft-…` key is
  file-safe.
- Outside the gateway: `agent-token-sync` (applies `agent_tokens`), `analytics-data-sync` (BL-151 shared files),
  `quota-ledger-sync`, the snapshot import (`device-sync`, transferred tables), and plain files in the workspace or the
  synced folder (package review decisions, review-notify Inbox files whose ledger key embeds the channel id —
  `src/lib/review-notify/render.ts:30-31`).
- Precedent for a re-key across two computers: ADR 0071's local recode — a journal, undo on crash, each computer edits only
  its own rows, a peer's rows follow a **read-time alias** (`replacedBy`), and an older build keeps a stale peer copy
  (RISK-155).
- **No existing report carries a peer's app build.** Per-device reports carry `deviceId` and `updatedAt` only
  (`sync-gateway/per-device-report/index.ts:11`); the review presence files carry what is open
  (`sync-gateway/generation-plans/presence.ts`). The bind precondition needs a new build report (§4.3).

### 2.4 Market intelligence (the research link)

- `market_topics(id, name UNIQUE, created_via, created_at)` (`db.ts:4062`); `market_topic_assignments(topic_id,
  subject_type, subject_id, …)` (`db.ts:4069`). `subject_type` is `channel | video`
  (`market-intelligence/schemas.ts:439-460`); a `channel` subject must be a **watchlist** row
  (`RESEARCH_CHANNEL_NOT_AVAILABLE`, `market-intelligence/services.ts:3501-3510`). A draft cannot be a subject today, and
  should not be: topics group *other* channels.
- Discovery: `market_research_requests(query, monitor_duration_days, …)` (`db.ts:4128`), `market_discovery_candidates`,
  `market_discovery_runs`; watchlist `research_channels`; observations `market_channel_snapshots` /
  `market_video_snapshots`. The BL-284 server tick collects «Исследования» without an open page.
- `niche-discovery.ts` (`groupCandidatesByTopic`, `describeNicheEvidence`) has **no caller** in `src/`.
- **Policy limit (ARCHITECTURE §24, Phase 13 owner decision D1):** competitor data from the YouTube API is kept at most
  30 days and **no metrics are derived from it** — velocity, breakout and emerging-channel values are withheld
  (`basis: "withheld_by_policy"`); raw observations with their times are returned. So «рост» for similar channels cannot
  be a computed growth rate from YouTube API data. vidIQ (BL-278, ADR 0077) is a separate, paid, third-party source.

## 3. Design (ADR 0079)

### 3.1 Identity

- **Synthetic id** `ytmdraft-<22 base64url chars>` (16 random bytes, 128 bits). Never starts with `UC`; matches the agent-token
  channel pattern `^[A-Za-z0-9_-]{1,64}$` (`agent-tokens/services.ts:45`) and the document key rule; safe in file names.
- **New module `src/lib/channel-identity/`** (shared logic, `AGENTS.md` §M): `isDraftChannelId`, `newDraftChannelId`,
  `assertBoundChannel(channelId)` → `DomainError CHANNEL_NOT_BOUND { channelId }`, `resolveRebound(channelId)` → the real
  id for a tombstoned draft (`CHANNEL_REBOUND { channelId }`). Pure except the tombstone lookup port.
- **Registry `draft_channels`** (new table, additive) — `id`, `title`, `created_at`, `created_via`, `research_topic_id`
  (nullable, → `market_topics.id`), `state` (`active | deleted | bound`), `bound_channel_id`, `bound_at`,
  `deleted_at`; and its **own sync family `draft_channels`** (one global Automerge document: the list, deletions and
  rebind records — tombstones are never removed). Drafts are **never inserted into `channels`**: every YouTube loop that
  walks `channels` / `listConnectedChannels` (sync, analytics ticks, auto-upload, live, social) stays blind to drafts by
  construction.
- **Draft-aware channel lists** (one helper in `channel-identity`, used where a draft belongs): the 6 per-channel sync
  families a draft uses (§5.2) enumerate `listStoredChannels() ∪ active drafts`; Producer/Factory/Agent `listChannels`
  append drafts with `bound: false`; the review alert routes include the open draft.

### 3.2 Fail-closed refusals

- `assertWriteChannel` calls `assertBoundChannel(expectedChannelId)` **as its first statement**, before
  `getWriteChannelContext` (no network call for a draft). This extends the one guard (`AGENTS.md` §G), no parallel guard.
- `assertBoundChannel` also runs in: credential resolution for a channel (`resolveConnectedChannelUser`'s YouTube
  callers), the YouTube-side cores (channel sync, analytics/reach collection, uploads/queue, publish dates, captions,
  thumbnails, playlists, live, channel translations/branding, cross-posting, vidIQ own-channel calls), and a route guard
  for every **session-credential** route (§2.2) when the active scope is a draft.
- **Agents on a draft** run in an agent session whose `userId` is a sentinel `ytmdraft-user:<draftId>` that never exists in
  `users`: `getSelectedChannelId` returns the draft id for it (read scope works), and any credential lookup finds no token
  and throws (`data-api.ts:60-63`) — a second, independent fail-closed layer behind `CHANNEL_NOT_BOUND`.
- The Producer wrapper (`server.ts:3330-3343`) resolves a draft to its sentinel user instead of refusing. Agent-token
  verify gains a draft branch: a draft token is valid while the draft is `active` in the registry (instead of
  `getChannelConnectedUserId === row.userId`). Issuing a draft worker token needs the owner's Web UI session only (no live
  Google owner exists).

### 3.3 The owner's draft view (amends ADR 0004)

The Web UI session is always a real Google user (§2.1), so a draft cannot be "selected" by a session switch. **Decision:**
an overlay `users.open_draft_id` (additive column). `channel-access.getActiveChannelId` returns `open_draft_id ?? selected`;
`selected_channel_id` keeps being written by the existing `mine` paths unchanged (harmless while the overlay is set). It is
set only by the owner's explicit «Открыть черновик» (route validates the draft is active) and cleared by any channel switch
or «Закрыть черновик». While it is set:

- the header shows the draft clearly as a draft (spec §8: the active channel is always visible), the layout does **not**
  call `/api/youtube/channel-info`, and YouTube-only tabs (Content, Languages, Analytics, Reach, comments, publishing
  calendar/uploads, live, cross-posting) are not shown;
- every session-credential route refuses with `CHANNEL_NOT_BOUND` (route guard via `channel-identity`, inventory test);
- production and review routes accept the draft through the unchanged `assertActiveChannel`.

Alternatives: write the draft into `selected_channel_id` and stop the `mine` write-back while a draft is selected (touches
two safety-relevant write-backs, rejected); a separate URL-scoped draft section duplicating the review tabs (parallel UI,
`AGENTS.md` §D, rejected).

### 3.4 Data model for a draft

Rows keyed by the draft id live in the "draft may hold data" tables (§5.1); the 8 FK tables are classified YouTube-only
except `channel_editorial_profiles`, which a draft needs: stage 3 rebuilds that one table without the `channels` FK
(a non-additive migration, covered by ADR 0079 under ADR 0001's rule; backup first, row count and content verified).
Correction (review fix 4, §7.6): `creative_assets` needs it too -- a draft's generated files are registered there -- and is rebuilt the
same way in schema 134 (§5.1's Y list predates this and §7.4's audit-table correction).

### 3.5 Binding (owner Web UI only)

Preconditions, all checked again immediately before the move: the draft is `active`; the target `UC…` channel is connected
on this computer and its connected identity's live `mine` answer is that channel (`requireLiveOwner`-style); the target is
**empty** — no uploaded videos on YouTube, hidden ones included, and **no playlists** (owner TG 5373; live reads through the
read gateway: the uploads playlist and `playlists.list(mine)` of the target identity), and no production data in YTM under the target id beyond what connecting creates (`channels` row,
defaults in the language/publishing settings documents); **no other draft is bound to it**; both computers have reported
in the last 10 minutes on the **same build** (new `draft_channels` build report, §4.3).

Flow: dry run (per table / document / file: what moves, counts) → full backup (`backups/migrations/pre-draft-bind-*.db`)
→ owner confirmation (in-app dialog, no native dialog) → **rebind record** `{ draftId, channelId, at, byDevice }` written
to the `draft_channels` document → each computer, on seeing the record, re-keys **its own** local rows and documents
idempotently under a journal (ADR 0071 pattern; resumable after a crash; the same record applied twice changes nothing) →
read-back counts → audit event. The old id becomes a tombstone: every call naming it answers `CHANNEL_REBOUND { channelId }`
(agents switch ids); any row of a peer still keyed by the draft id is read through the alias until that peer re-keys.
Draft worker tokens are revoked and the owner issues new channel tokens (live owner exists now). Nothing is uploaded or
scheduled by the bind itself; the automatic upload sees the channel only from the next tick and only under the channel's
normal settings and owner review gate.

Files are **not rewritten** at bind: release manifests keep the draft id in `channelId` (rewriting would change the
manifest hashes the owner's decisions are keyed by, §2.1a); the package scan, review-notify ledger keys and any other file
format that names the draft id read it through the tombstone as the bound channel. New files after bind carry the real id.

**Open design points for stage 7 (decided in that stage's own spike, before code):**
- Connecting the target already creates per-channel documents (`channel_language_settings`, `channel_publishing_settings`,
  possibly others) on the target id. The six draft documents (§5.2) are moved by renaming the document key; how a target
  document that already exists for one of those six is handled (refuse bind as "not empty", or merge the draft document
  into it) is not yet verified.
- Whether `channel_record_assignments` rows of the draft (research records assigned to it) are re-keyed or follow the
  topic link only.

### 3.6 Deleting a draft

Owner Web UI, with a dry-run list and confirmation. Registry `state = deleted` (tombstone, synced: a peer on its next cycle
deletes its own draft-keyed rows and documents and never resurrects them). Files in the workspace folder are **not**
deleted (§9 Q3). Draft tokens are revoked. Nothing on YouTube is touched (there is nothing there).

### 3.7 Agent interface (additive)

Factory 1.59.0, Producer 1.42.0, Agent 4.34.0 (the next minor of each at merge time): `listChannels` entries gain `bound: boolean` (drafts `false`); production
tools accept a draft id; YouTube-side tools answer `CHANNEL_NOT_BOUND`; a tombstoned id answers `CHANNEL_REBOUND
{ channelId }`. No tool is removed or renamed. How the agents use drafts is their own business (§B).

## 4. Effects per surface

### 4.1 Must work for a draft (local only)

Workspace folder (incl. an existing folder), editorial profile, voices, generation plans and their reviews (music, picks,
re-checks), storyboards, image reviews, clip reviews, Gemini / ElevenLabs jobs, factory media jobs and sessions, video
numbers (ADR 0040 / 0071 reservations and `S` codes), the owner package review (timed comments, review-changes hold),
release packages in the workspace, week template / weekly plan as **drafts** (no dates acted on), cost files, the research
topic link.

### 4.2 Must refuse for a draft (`CHANNEL_NOT_BOUND`, no network call)

Channel/video sync, Content, Languages, Change Sets / Batches, Video Details, own-channel Analytics / Reach / comments /
vidIQ own-channel calls, uploads / queue / automatic upload, publish dates, captions, thumbnails, playlists, live streams,
channel translations / branding, cross-posting, worker YouTube writes, agent token issue via live owner. **Unverified at
stage 0** (listed as acceptance criteria, not facts): that the auto-upload tick, plan scheduling, cross-posting, live
encoders and vidIQ all skip a draft. They should, because they walk `channels` / connected channels, but each is tested.

### 4.3 Peer build report

`draft_channels` family carries a per-device report `{ deviceId, appVersion, schemaVersion, updatedAt }`; bind requires
every peer seen in the last 7 days to have reported within 10 minutes with the same `appVersion` and `schemaVersion`.

## 5. Inventory (measured at `e7672dc9`)

146 tables at `e7672dc9` (`CREATE TABLE IF NOT EXISTS` in `src/lib/db.ts`; stage 1 measures 148 in a migrated database: those, `draft_channels` and `schema_meta`); **67 carry `channel_id`** (counted twice: SQL text and the
Drizzle `text("channel_id")` definitions agree). Stage 1 turns this into a test that fails on an unclassified table or
family (like `SNAPSHOT_DEVICE_LOCAL_TABLES`), so the re-key set is closed.

How the classes were assigned: the D tables were each read (column list and the schema comment next to their `CREATE`);
the Y list is assigned by what the table holds (YouTube data, YouTube writes, analytics, live, social) from its name and
module, and stage 1 confirms each one by reading it. `channel_record_assignments` (Phase 12: per-channel assignment of
globally collected market records, `db.ts:4315`) and `workspace_export_files` (research exports written into a channel
workspace, `db.ts:4535`) are D because a draft has a workspace and may have research records assigned.

### 5.1 Tables

**D — a draft may hold rows; re-keyed at bind, deleted at delete (16 with `channel_id`):** `channel_editorial_profiles`
(FK, rebuilt in stage 3), `channel_voices`, `channel_workspaces`, `channel_record_assignments`, `elevenlabs_speech_jobs`,
`gemini_media_jobs`, `generation_plans`, `media_jobs`, `media_sessions`, `media_fingerprint_sources`,
`package_review_drafts`, `video_reservations`, `workspace_export_files`, `agent_channel_tokens` (revoked, never re-keyed),
`producer_call_log` and `worker_action_log` (history: kept under the old id, read through the tombstone). Since BL-293 (schema 135) also
`clip_review_drafts` (the owner's draft comments on a draft channel's clips; `draft-channels/inventory.ts`).

**D-child — follow a parent id, no re-key needed (16):** `generation_plan_events`, `generation_plan_peer_group_notes`,
`generation_plan_peer_picks`, `generation_plan_peer_verdicts`, `generation_plan_picks`, `generation_plan_rechecks`,
`generation_plan_results`, `generation_plan_review_claims`, `generation_plan_verdict_history`, `media_job_commands_out`,
`media_job_peer_commands`, `media_exchange_files`, `media_exchange_inputs` (by job), `media_capacity_attempts` (by
session), `media_fingerprints`, `review_change_diffs` (by file hash).

**Text keys / JSON holding a channel id (re-key or alias, stage 1 verifies each):** `review_notify_ledger.entry_key`,
`audit_events` details (history: kept), `app_settings` keys that embed a channel id (stage 1 enumerates).

**Y — YouTube only; a draft id must never be written (51 with `channel_id`):** `videos`, `agent_proposals`,
`ai_localization_generation_provenance`, `analytics_breakdown_state`, `analytics_collection_runs`,
`analytics_freshness_probes`, `analytics_video_history`, `analytics_weekly_reports`, `batches`, `change_sets`,
`channel_basic_daily`, `channel_branding`, `channel_branding_events`, `channel_breakdown_daily`,
`channel_format_coverage`, `channel_format_metrics_daily`, `channel_localization_events`, `channel_localizations`,
`channel_metrics_daily`, `channel_reach_daily`, `channel_search_terms_weekly`, `channel_suggested_sources_weekly`,
`channel_traffic_source_daily`, `content_proposals`, `creative_assets`, `hypotheses`, `live_broadcast_analytics`,
`live_stream_events`, `live_stream_library_segments`, `live_stream_segments`, `live_stream_sources`,
`live_stream_videos`, `live_streams`, `live_viewer_samples`, `local_video_cleanup_log`, `publishing_uploads`,
`reporting_jobs`, `reporting_report_files`, `reporting_sync_attempts`, `social_accounts`, `social_post_jobs`,
`suggested_video_titles`, `video_breakdown_daily`, `video_comment_channel_state`, `video_comment_state`,
`video_comments`, `video_edit_audit_events`, `video_metrics_daily`, `video_milestones`, `video_search_terms`,
`video_suggested_sources`. Their 9 YouTube-only children without `channel_id` (`changes`, `batch_attempts`,
`batch_ledger_rows`, `experiments`, `experiment_arm_videos`, `experiment_outcomes`, `hypothesis_evidence`,
`hypothesis_generation_provenance`, `content_proposal_artifacts`) follow.

**G — not channel-scoped (the remaining 54):** `users` (gains `open_draft_id`), `channels`, settings / credentials /
tokens without a channel (`app_settings`, `ai_connections`, `ai_connection_credentials`, `cloud_connection`,
`device_secrets`, `gemini_credentials`, `media_credentials`, `factory_agent_tokens`, `producer_agent_tokens`,
`agent_connections`, `agent_capability_zones`), locks and runtime (`app_operation_locks`, `video_execution_locks`,
`restart_holds`, `restart_requests`, `handoff_log`, `recovery_acknowledgements`, `snapshot_lineage`,
`sync_family_status`, `gateway_call_events`, `quota_ledger`, `logical_paths`, `logical_path_values`, `rules`,
`audit_events`), market intelligence and research (`research_channels`, `research_evidence`, `market_*` 11 tables,
`topic_wikipedia_articles`, `wikipedia_pageviews_daily`, `vidiq_cache`, `vidiq_ledger`), media infrastructure
(`media_gpu_availability_*` 3, `media_workflow_templates`, `media_control_events` — a device-local audit of model and template actions), system topic (`system_topic_*` 4), `review_notify_ledger`.
Stage 1's test lists every one by name.

### 5.2 Sync families (24) and other sync paths

| Family | Kind | Draft |
|---|---|---|
| `editorial_profile`, `storyboards`, `image_reviews`, `clip_reviews`, `package_reviews`, `publishing_plans` | per-channel | **D** — enumerate drafts too; document re-keyed at bind (rename key, merge into an empty target document) |
| `change_drafts`, `channel_language_settings`, `channel_publishing_settings` | per-channel | Y — never a draft document |
| `generation_plans`, `media_jobs`, `media_sessions`, `video_reservations`, `video_costs`, `agent_tokens` | global, entries carry channel id | **D** — each computer rewrites its own entries at bind; peers' entries read via alias |
| `publishing_uploads`, `live_streams`, `live_analytics` | global, entries carry channel id | Y |
| `ai_connections`, `media_settings`, `gemini_settings`, `gemini_spend`, `elevenlabs_settings`, `elevenlabs_spend` | global, no channel id | G |
| **`draft_channels` (new)** | global | registry, tombstones, rebind records, build reports |

Outside the gateway: `agent-token-sync` (D, revocation), `analytics-data-sync` (Y), `quota-ledger-sync` (G), snapshot
import (re-key + the import must never bring draft-keyed rows back after a bind or delete: it applies the tombstones inside
its merge transaction, like the API-retention purge), workspace / synced-folder files (stage 1 spike: list every file
format that embeds a channel id — package review decisions, Inbox / wake files, factory manifests, cost files).

## 6. Research link and «оценка ниши»

### 6.1 Link

The draft holds `research_topic_id` (→ `market_topics.id`); no new `subject_type`, no change to the market-intelligence
contract. The owner creates or picks a topic from the draft card; the topic's watchlist channels and discovery requests
(`market_research_requests` with `monitor_duration_days`, default 7) are the usual «Исследования» pieces. After bind the
link stays on the real channel's card (the topic is not channel-keyed, nothing to re-key).

### 6.2 «Оценка ниши» — what data

Shown on the draft card once the topic has ≥ 2 watchlist channels and ≥ 5 days of observations:
- per similar channel: raw subscriber / view / video counts at each observation time, side by side, with dates
  (allowed: raw observations with times; ARCHITECTURE §24);
- recent videos of those channels with their view counts at observation time (raw);
- niche grouping via `groupCandidatesByTopic` / `describeNicheEvidence` (first real caller; counts, no derived values);
- optional vidIQ figures (paid credits, BL-278 budget) when the owner presses a button;
- a short text summary, written by the Producer through an existing proposal / note surface — never computed by YTM from
  YouTube API data.

**Not shown:** computed growth rates, velocity, breakout or "emerging" verdicts on other channels' YouTube API data
(withheld by policy, Phase 13 D1). Owner question §9 Q2.

### 6.3 Reused pieces

`market_topics`, `market_topic_assignments`, `research_channels`, `market_channel_snapshots`, `market_video_snapshots`,
`market_research_requests`, the BL-284 server tick, `niche-discovery.ts`, the vidIQ research module. Nothing new collects
YouTube data.

### 6.4 Future consumers (not BL-287)

Document review, long-video review, style comparison grid, audio casting, episode tracker — a later requirement; each will
take a channel id that may be a draft and must be classified D in the inventory when it lands.

## 7. Stages

All stages on `feature/bl-287-draft-channel`; merged into `dev` together when the owner says so (`AGENTS.md` §K.1). Effort:
S ≤ 1 day, M 1–2 days, L 3–4 days, XL 5+ days of agent work.

| # | Stage | Effort | Acceptance |
|---|---|---|---|
| 0 | Documents: this plan, ADR 0079, AC list, write-authorization row, RISK-166, BL-287 | S (done) | — |
| 1 | **Foundation — built on the branch (§7.1).** `channel-identity` module; `draft_channels` table (schema 132) + sync family; create / rename / list drafts in Settings → Каналы; `assertWriteChannel` draft check first; the route guard in `src/proxy.ts`; inventory tests (tables from a migrated schema, families, API folders, session-credential routes, writers). The build report moved to stage 7; the workspace/synced-folder file-format spike moved to stage 7 (it decides the bind) | L | AC-DC-01..05, 10, 40; AC-DC-11..21 for HTTP routes and the writers' guard; the route half of AC-DC-22 |
| 2 | **Agents and workspace — built on the branch (§7.2).** Draft workspace over an existing folder; `listChannels` with `bound` (Agent: `channel_list`, see §7.2 correction); Producer wrapper with sentinel user; draft worker token issue/verify; a default-deny draft gate on all three MCP endpoints (moved here from stage 4: opening a draft to agents without it would leave YouTube tools answering with the wrong error, or reading); API versions Factory 1.59 / Producer 1.42 / Agent 4.34 | L | AC-DC-06..09, 21 (MCP), 23..26 |
| 3 | **Owner draft view + first reviews.** `open_draft_id` overlay (ADR 0004 amendment); header; YouTube tabs hidden; per-channel families enumerate drafts; owner package review, image review, storyboards on a draft on both computers (spike first: package checks with no language baseline and no publishing settings, §2.1a); draft-aware connected-channel ports; editorial profile FK rebuild | XL | AC-DC-22, 27..31, 41..42, 54 |
| 4 | **Remaining production surfaces — built on the branch (§7.5).** Clip reviews, generation plans / music, Gemini / ElevenLabs jobs, voices, video numbers, costs, week template / weekly plan drafts — each opened in the stage-2 draft gate's lists; every negative criterion of §4.2 for CLI and the ticks (stage 1 covers HTTP and the writers' guard, stage 2 the three MCP endpoints) | L | AC-DC-11..21 (all entry points), 32 |
| 5 | **Research link + «оценка ниши»** | M | AC-DC-33..36 |
| 6 | **Delete a draft** (dry run, tombstone, peer delete, no resurrection) | M | AC-DC-37..39 |
| 7 | **Bind** (spike first: every workspace / synced-folder file format that names a channel id; then the peer build report in the `draft_channels` family, preconditions, dry run, backup, rebind record, per-computer journalled re-key, tombstone, token reissue, alias for peer rows, snapshot import guard) | XL | AC-DC-43..53 |

Stages 1–3 give the first users (a draft over an existing folder, agents switching to the draft id, package / image /
storyboard reviews) before any bind code exists.

### 7.1 Stage 1 as built (2026-12-03, branch `feature/bl-287-draft-channel`)

- `src/lib/channel-identity/` (pure leaf; `new-id.ts` alone uses `node:crypto`): `isDraftChannelId` (strict shape),
  `looksLikeDraftChannelId` / `assertBoundChannel` (wider on purpose: the prefix in any case, padded or malformed, is refused —
  `CHANNEL_NOT_BOUND`), `route-classes.ts` (every `api/channels/[channelId]/*` folder `youtube_only` or `draft` with the stage
  that opens it; every top-level `api/*` folder `youtube` / `local` / `channels` / `agent_endpoint` / `auth`;
  `DRAFT_OPEN_CHANNEL_ROUTES` empty in stage 1).
- `write-context.assertWriteChannel` resolves the expected channel locally (explicit, else the stored selection) and calls
  `assertBoundChannel` before the live `channels.list(mine)` read and before anything is persisted.
- `src/proxy.ts` refuses a draft id in `/api/channels/<id>/…` (percent-decoded; undecodable → 400) with 409
  `CHANNEL_NOT_BOUND` for every method, unless the folder is a `draft` folder already open (none yet). Routes without a channel in
  the path that use the Web session's Google identity are pinned to `youtube` folders by a test; their refusal for an open draft
  arrives with the overlay in stage 3.
- Every module that imports a writing function of the write gateway is pinned (test) to call `assertWriteChannel`, so the
  stage-1 guard covers all of them (uploads, captions, thumbnails, playlists, live, channel translations and branding, details,
  batches, metadata).
- Registry: sync family `draft_channels` (one global Automerge document, fixed-actor time-0 genesis, a draft assigned whole then
  changed field by field; `deletedAt` / `boundChannelId` only ever set) and table `draft_channels` (schema **132**), a one-way
  projection rebuilt from the whole document after every change, merge and adopt. Device-local in the snapshot, `not_api_data`.
- `src/lib/draft-channels/` (create / rename / list, `inventory.ts` with every table and family classified),
  `GET/POST /api/draft-channels`, `PATCH /api/draft-channels/[draftId]`, the «Черновые каналы» card in Settings → Каналы
  (English and Russian texts). Error codes `CHANNEL_NOT_BOUND` (409) and `DRAFT_CHANNEL_NOT_FOUND` (404).
- Not in stage 1: opening a draft, its workspace, agents on drafts, MCP/CLI/Producer/tick refusals tested per surface (stage 4),
  delete, bind, the build report.

### 7.2 Stage 2 as built (2026-12-03, branch `feature/bl-287-draft-channel`)

- **Workspace.** `channel-workspaces` takes the active drafts as a port (`draft-channels/active.ts`, read from the local
  `draft_channels` projection): `setWorkspace` accepts an active draft (an existing folder used as it is), the BL-272 nesting rule
  counts drafts' folders both ways; `listWorkspaces` stays the connected channels (its callers walk it as channels) and a new
  `listDraftWorkspaces` lists the drafts; `GET /api/channel-workspaces` returns both. Settings → Каналы → «Черновые каналы»: each draft row
  mounts the same workspace and agent-key fields as a channel row.
- **Sentinel user.** `channel-identity.draftAgentUserId` = `ytmdraft-user:<draft id>`. `db.getUserOAuthTokens` answers null for it (the one
  token lookup behind `google-credentials`, `cli-auth`, `channel-connections` and the read client), and the three `users` writers refuse it.
- **Tokens.** `agent-tokens` issue / import for a draft: only an active, well-formed draft, bound to its sentinel user, no live-owner read
  (`DRAFT_CHANNEL_NOT_FOUND` otherwise); verify: a draft row is valid only with exactly its sentinel user and while the draft is active here
  (no channel-connection check). Synced to the other computer by the existing `agent_tokens` family; the peer checks its own registry.
- **Draft gate (default deny), `src/mcp/draft-tools.ts`.** A call naming a draft (a worker's draft session, or a draft id in any top-level
  `…channelId` argument) runs only a tool in its endpoint's open list; every other tool answers `CHANNEL_NOT_BOUND` before its handler.
  Enforced in the channel-worker wrapper (worker copies of factory tools included), the Producer per-channel wrapper and Producer-only
  wrapper, and the Factory server's wrapper. Open in stage 2: worker — `agent_get_capabilities`, `agent_get_channel_workspace`,
  `channel_list`, the two logical-path reads; Producer — `agent_get_channel_workspace` (run under the sentinel user; `resolveConnectedChannelUser`
  is unchanged and still null for drafts); Factory — none. A tool whose input schema demands a `UC…` id answers the SDK's validation
  error before the gate (still before anything runs).
- **Lists.** `producer_list_channels` / `factory_list_channels` add `bound` (true for a connected channel) and append the active drafts
  (`bound: false`); the Producer's portfolio, milestones and live analytics keep walking the connected channels only.
- **Versions.** Agent 4.34.0, Producer 1.42.0, Factory 1.59.0 (additive). No schema change (still 132).
- **Plan corrections made in stage 2.** (1) AC-DC-07's "Agent `listChannels`": the Agent API has no such tool; its `channel_list`
  returns the synced YouTube channels in a strict shape with `uploadsPlaylistId` required. Fitting a draft into that shape would need fake
  values (rejected by ADR 0079 alternative C′) or a breaking type change (AC-DC-26). Built instead: synced channels gain `bound: true`, and
  a draft session's `channel_list` is the draft alone with only `{ channelId, title, bound: false, workspace }`. (2) The MCP part of
  AC-DC-21 and of the §4.2 refusals moved from stage 4 to stage 2 (the draft gate), because stage 2 lets drafts through the wrappers that
  until then refused them only as "not connected". (3) AC-DC-08's "production tool" is, in stage 2, `agent_get_channel_workspace`; the
  production modules still gate on "connected here" and open for drafts in stages 3–4.
- **Not in stage 2:** the owner's draft view, any production tool beyond the workspace read, CLI and tick negatives, delete, bind.

### 7.3 Stage 3a as built (2026-12-03, branch `feature/bl-287-draft-channel`)

Stage 3 was split (coordinator brief): **3a** = the overlay, the editorial profile rebuild, YouTube refusal under an open draft and
AC-DC-22; **3b** = the three reviews on a draft and the agent tools that feed them.

- **Overlay.** `users.open_draft_id` (schema **133**, additive). `channel-access.getActiveChannelId` = open draft ?? stored selection;
  the open draft is read through the registry (deleted / bound → not open) and never in an agent process. `GET/POST/DELETE
  /api/draft-channels/open` (`draft-channels/open-draft.ts`): only an active draft opens (`DRAFT_CHANNEL_NOT_FOUND` 404 otherwise, AC-DC-30);
  one open draft per computer (opening clears every other user's); every sign-in -- a channel switch is one -- clears it (NextAuth `jwt`).
- **Plan correction (ADR 0079 §4 as built).** `assertActiveChannel` accepts the open draft **and still the stored selection**: the
  owner's Google user is usually the connected user of a real channel too, and that channel's background work (server ticks,
  per-channel fan-outs) asserts with it. Strict "draft only" would have stopped real-channel collection while a draft is open.
- **AC-DC-22 guard.** `src/proxy.ts` refuses, for the signed-in user with a draft open, every path `channel-identity.openDraftRouteRefused`
  names (409 `CHANNEL_NOT_BOUND`, any method): the whole `youtube`, `video-metadata` and `decision-engine` folders; `/api/channels` and
  `/api/channels/sync`; `channels/<UC…>/<folder>` unless the folder is a `draft` folder (review fix 2, §7.6: since then every
  `channels/<non-draft id>/…`); the dashboard's all-channel collections
  (`analytics/auto-collect-all`, `analytics/evening-collect`, `reach/sync-all`, `publishing/refresh-stale`); the six research routes that
  collect with the session's credentials. The stage-1 regex missed indirect forms (`credentialRef: { userId }`, `sessionUserId`,
  `getAuthenticatedYoutube(userId)`): the new inventory test matches all three (50 files) and requires each to be refused (or allowed
  with a reason: `channel-connections/health`, which probes each channel's own refresh token at Google's token endpoint). The pattern
  also matches any route importing the read gateway, `google-credentials`, `cli-auth` or `googleapis`; a sweep of the remaining routes
  that pass a session user id positionally found only local reads. `channel-connections` and `agent-tokens` stay open (the switcher, Settings and draft keys need them; their
  credential use is per named channel, not the session's).
- **Web UI.** The layout reads the open draft before anything else and then never calls `/api/youtube/channel-info`; the header shows the
  draft's title with the «черновик» mark and «Закрыть черновик»; Главная, Контент, Аналитика, Языки, Пакеты and Решения are hidden and,
  opened by URL, show «Не привязан к YouTube» with a link to Медиа; the dashboard's Analytics / Reach / evening collections do not start.
  The channel switcher lists the active drafts (Open); Settings → Каналы → «Черновые каналы» has «Открыть» per row. Texts in English and
  Russian.
- **Editorial profile.** `channel_editorial_profiles` rebuilt without `REFERENCES channels(id)` in the same schema 133 (one
  transaction; count and every row compared before the old table is dropped; a failure rolls back; a second run does nothing; the boot
  path's pre-migration backup). The route and the `editorial_profile` family open for drafts in 3b.
- **Spike (§2.1a), result -- a draft package cannot reach the owner's review today:** `packageChecks` adds `no_channel_baseline` whenever
  the channel's language baseline is null (`publishing/packages.ts:403`), and a draft has no `channels` row, so every draft package
  carries a problem and the owner review gate (only for a package with no other problem, `package-scan.ts:291`) never applies; a package
  with captions also gets `captions_invalid` / `channel_disabled` (no publishing settings document); and the owner review gate is "no
  document: no gate" (`ownerReviewGateFor`), against AC-DC-54. To fix in 3b: the scan's channel port says "draft" so the language and
  captions-switch checks do not apply to a draft (never a faked baseline), and the gate is always on for a draft.
- **Decisions for the coordinator / owner (deviations from the plan's text):** (1) `assertActiveChannel` still accepts the stored
  selection under a draft (above); a hand-made request for a real channel's local production route is answered under the draft view;
  (2) Главная and Решения are hidden too and `decision-engine` is refused (the plan listed Content, Languages, Analytics, Reach,
  comments, publishing, live, cross-posting): both show the real channel's YouTube numbers; (3) research collection with the session's
  credentials is refused while a draft is open -- conflicts with stage 5, which must decide; (4) every sign-in closes the draft,
  including the phone's password sign-in (the overlay is per computer, shared by the Mac browser and the phone).
- **Runtime check (dev server on a test HOME, seeded rows, a signed cookie; screenshots outside the repo):** the header shows
  «Respawn» with «черновик», «Сменить канал», «Закрыть черновик»; the sidebar is Медиа / Серверы / Исследования / Настройки / Слияние;
  `/content` shows «Не привязан к YouTube»; the layout made no `channel-info` call; `curl` of `channel-info` and
  `channels/<UC…>/videos` with the cookie answered 409 `CHANNEL_NOT_BOUND`. Until 3b the Media panels answer the draft with
  `CHANNEL_NOT_BOUND` (their routes are not open yet).
- **AC results (3a):** AC-DC-22 met for the routes and the layout (`src/proxy-open-draft.test.ts` with a signed session on a test
  database: 28 session routes, reads and writes, answer 409 with a draft open and pass without; `route-classes.test.ts` inventory;
  `draft-view.inventory.test.ts` for the layout); AC-DC-27 met (`channel-access/services.test.ts`, `proxy-open-draft.test.ts`: overlay,
  `mine` write-back meanwhile ignored, close, sign-in clears, agent process unaffected, a server-tick pass still collects the real
  channel of the same user); AC-DC-30 met (`open-draft.test.ts`,
  `open/handlers.test.ts`); AC-DC-31 met for the new strings (en + ru, `ui-text` tests); AC-DC-42 met (`db-draft-channel-view.test.ts`).
  AC-DC-28/29/41/54 belong to 3b.
- **Not in 3a:** opening the draft-class routes and the per-channel families for drafts, the three reviews, the agent tools for them
  (3b); no API version change (agent contracts unchanged).

### 7.4 Stage 3b as built (2026-12-03, branch `feature/bl-287-draft-channel`)

- **Routes.** `DRAFT_OPEN_CHANNEL_ROUTES` = `package-reviews`, `image-reviews`, `storyboards`, `storyboard-settings`, `editorial-profile`;
  a test pins that every route file in them checks `assertActiveChannel` (the open draft) itself. Another draft's id or a deleted one
  answers `CHANNEL_NOT_ACTIVE` from the route; every other draft folder still answers 409 `CHANNEL_NOT_BOUND` in the proxy.
- **One rule.** `draft-channels/active.ts`: `isChannelAvailableHere(channelId, isConnected)` (a draft-looking id: active in this
  computer's registry, nothing else asked) and `withActiveDraftIds(ids)`. Injected into image-reviews and storyboards (`isChannelConnected`),
  the review-changes check (`channelConnected`) and the fingerprint job (`channels`), the Inbox writer (`reviewNotifyChannels`), and
  the sync families **`package_reviews`, `image_reviews`, `storyboards`, `editorial_profile`** (the three the reviews store in plus
  the editorial profile). `clip_reviews` and `publishing_plans` (§5.2 D) wait for stage 4; the three Y per-channel families never list
  a draft (test). The package-review and storyboard alert routes ask the open draft too (`channel-identity.withOpenDraft`).
- **Package checks (the 3a spike's fix).** `publishing.channelExpectationsFor` (the scan's `channel` port, now exported) answers
  `{ defaultLanguage: null, defaultAudioLanguage: null, captionsEnabled: false, draft: true }` for a draft without reading the language
  baseline or the publishing settings; `packages.ts` skips exactly `no_channel_baseline`, `language_differs`, `audio_language_differs`
  and the captions reason `channel_disabled` for `draft: true`. Every other check, `other_channel` included, is unchanged.
- **Owner review always on (AC-DC-54).** `package-reviews` `gateOf` forces `required` for a draft id on every reader (scan gate,
  changes check, fingerprint job, the owner's screen); `setRequired` refuses for a draft (`package_review_required_for_draft`, 409);
  the view's new `requiredLocked` shows the switch on and locked with its own text (en + ru).
- **Agent tools** (`src/mcp/draft-tools.ts`). Producer: `producer_image_review_submit` / `_list` / `_get` / `_withdraw`,
  `producer_review_changes_check`, `producer_wait`. Factory: `factory_storyboard_create` / `_update` / `_get` / `_list` / `_submit` /
  `_reply` / `_attach_render`, `factory_review_changes_check`, `factory_wait`. Channel worker: the `agent_*` copies of those. A release
  package has no tool of its own (the factory writes the manifest into the draft's folder); its status reaches the Producer as
  REVIEW-DECISION notices and through the changes check. The wait tool is open because the changes check and the storyboard flow
  point to it; each of its targets reads only this computer's rows (a draft has no upload: `not_found`). Kept closed: the calendar
  (`agent_get_publishing_calendar`, YouTube copy + uploads) and every upload, queue, metadata, thumbnail, captions, playlist and paid tool.
- **Versions.** Unchanged (Agent 4.34.0, Producer 1.42.0, Factory 1.59.0): no tool's shape changed, only which ids it accepts, and
  those versions are not released yet (same branch); the version comments and `interfaces.md` say what 3b opens. Schema unchanged (133).
- **Plan corrections.** (1) `video_edit_audit_events` is classified `draft` (history) instead of Y: package-reviews and image-reviews
  audit the owner's decisions there under the channel id, a draft's too (AC-DC-41 holds for the true Y tables; inventory 17 draft / 50 Y).
  (2) §3.1's "one helper in `channel-identity`" is in `draft-channels/active.ts` (it needs the registry; `channel-identity` stays a pure
  leaf); `channel-identity` holds only the pure `withOpenDraft`. (3) The editorial profile **syncs** for a draft, but no surface edits it:
  its editor route is `channels/<id>/ai-localization/profile` (a YouTube folder, with AI generation next to it) and agents read it only
  inside `agent_get_channel_context` (synced YouTube data) -- left closed; a later stage decides. (4) Linking a storyboard to a video
  number works for videos already in the draft's folder; new numbers (`factory_video_create`) are stage 4.
- **Runtime check (dev server on port 3917, a test HOME, a temporary `05 Respawn` folder with an 8 s test video, deleted after):** the
  draft «Respawn» created and opened through the API; «Видео на проверку» lists V1 waiting, the player streams it, the switch shows on
  and locked with the draft text; «Кадры» shows the submitted still waiting; the Media badge counts 2 (package + storyboard). An approval
  and an image return through the routes succeeded; turning the switch off answered 409 `package_review_required_for_draft`; another
  draft's route answered `CHANNEL_NOT_ACTIVE`; `clip-reviews` for the draft 409 `CHANNEL_NOT_BOUND`.
- **AC results (3b).** AC-DC-28 met (`draft-channels/package-review.production.test.ts`: timed comments, return, approval, the gate
  follows; one sync cycle of the family's channel list carries the decisions to a second store; the REVIEW-DECISION notice and its
  ledger key name the draft id; the review-changes hold for a draft's second mp4 is wired -- the fingerprint job and the check list active drafts -- but not exercised by a test, and no Inbox file was written in the runtime check: the writer's root comes from the connected channels' folders, which the test HOME had none of); AC-DC-29 met (`reviews.production.test.ts`: image and storyboard submit -> owner list -> decision on
  the draft only, negatives for another / deleted / unknown draft; the two families' draft enumeration is pinned by a source test, the
  two-store runner test is for packages only); the Media badge counts packages and storyboards (stills have no alert route, as for a
  channel); AC-DC-41 holds (Y writers unchanged; the reclassified audit table above); AC-DC-54 met (`reviews.production`:
  no document -> gate on, switch refused, a draft package is `owner_review_pending`; `packages-draft.test.ts` for the checks). Tool
  negatives: `src/mcp/draft-channels-reviews.test.ts` (exact open lists, no connected-user lookup, worker channel pin, the five wait
  targets local, the Producer endpoint's real session wiring, gateway counters unchanged) plus `draft-channels.test.ts` over every closed tool.
- **Still missing before the feature is worth merging for Respawn:** stage 4 (clip reviews, generation plans / music, Gemini /
  ElevenLabs / media jobs, voices, video numbers, costs) -- without it the factory cannot render or number a draft's videos through YTM;
  the editorial profile editor; delete (6) and bind (7).

### 7.5 Stage 4 as built (2026-12-03, branch `feature/bl-287-draft-channel`)

Built as 4a (production surfaces, their tools, sync, the Inbox root, the Content «План» for a draft) and 4b (the ticks and CLI).

- **Ports.** The "connected here" port of clip-reviews, generation-plans, gemini-media, elevenlabs-speech, video-projects, video-costs
  (service and backfill), publishing-plans, the media-jobs relay, the media-generation routes and the factory's GPU session start goes
  through `draft-channels.isChannelAvailableHere`. `factory_media_test_runtime` still books only a connected channel. Every paid gate
  (the owner's switch, the key, per-job / day / month limits, the factory limits) is untouched: a draft only becomes an accepted id.
- **A draft's folder only while it is active.** `channel-workspaces.getWorkspace` answers "not configured" for a draft-looking id that is
  not active here, even with its row stored -- voices, the music library, the weekly build and job outputs (which find a channel only
  through its folder) refuse a deleted draft before anything is written or paid.
- **Sync.** `clip_reviews` and `publishing_plans` enumerate the active drafts (all six §5.2 D families now do). The global D families
  (`generation_plans`, `media_jobs`, `media_sessions`, `video_reservations`, `video_costs`) never filtered by channel: draft entries
  travel as they are (bind re-keys them, stage 7).
- **Routes.** Every `draft` folder is open (`clip-reviews`, `music-library`, `publishing-plans`, `video-costs`, `video-projects`, `voices`,
  `weekly-build` added); each route checks `assertActiveChannel` itself (pinned). The weekly plan's move port refuses a draft with
  `CHANNEL_NOT_BOUND` before its precheck reads anything (owner TG 5373: plan and template without YouTube dates). The plans summary
  (Media badge) counts the open draft.
- **Agent tools** (`src/mcp/draft-tools.ts`): Factory `factory_plan_*` (not `plan_move`), `factory_gemini_*`, `factory_speech_*`,
  `factory_music_create_job`, `factory_sfx_create_job`, `factory_voice_*`, `factory_media_start/get/stop_session`,
  `factory_media_create/get/cancel_job`, `factory_jobs_list`, `factory_video_create/list/get_cost`, `factory_publishing_plan_get/list/save`,
  `factory_publishing_template_get`; the worker's `agent_*` copies of those it has plus `agent_list/get_generation_plan(s)`; Producer
  `producer_clip_review_*`, `producer_publishing_plan_get/list`, `producer_week_template_get/propose` and the per-channel
  `agent_list/get_generation_plan(s)`. New: on the Factory and Producer-only endpoints an open tool naming a deleted, bound or unknown
  draft answers `CHANNEL_NOT_ACTIVE` before its handler (`assertOpenToolDraftActive`) -- some modules find a channel only through its
  folder. Kept closed: `factory_plan_move`, the calendar coverage, release recode / folder rename, the runtime test,
  `producer_publishing_plan_move_slot`, the older owner-approved `agent_request_media_session` path, every YouTube and vidIQ tool.
- **Ticks and CLI (4b).** The auto-upload tick, the plan-schedule pass and the live-streams tick skip a draft id explicitly (defence in
  depth: their sources never hold one). Analytics / reach / evening / BL-284 collection walk `channel-fanout.listChannelConnections`
  (`channels` rows only), auto-upload `autoUploadChannels`, cross-posting needs a `channels` row to connect an account, vidIQ refuses a
  non-`UC…` channel argument before sending; the CLI's only channel loop (the G1 probe) is `listChannelConnections` and its writes go
  through `assertWriteChannel`. Each is tested.
- **Inbox root (3b risk).** `review-notify` derives the workspace root from the connected channels' **and** the active drafts' folders, so
  a computer with only a draft writes the owner's decisions into `00 YT Producer/Inbox`.
- **Owner's UI.** For a draft, Content shows only «План» (the weekly plan and the week template, with a «без дат на YouTube» note);
  «Видео», «Трансляции», the uploads / packages lines and the tab badges are neither shown nor read (they read YouTube). Texts en + ru.
- **Editorial profile (decision).** Left without an editor for a draft: its editor is `channels/<id>/ai-localization/profile`, a
  YouTube-only folder next to AI translation of titles and descriptions (Change Sets), and nothing a draft produces reads the profile
  before bind (agents see it inside `agent_get_channel_context`, YouTube data). It syncs (3b), so a profile set after bind is the same
  document. A draft-safe editor can come with the bind stage if the owner wants one earlier.
- **Versions.** Unchanged (Agent 4.34.0, Producer 1.42.0, Factory 1.59.0, unreleased on this branch): no tool shape changed; the version
  comments and `interfaces.md` list what stage 4 opens. Schema unchanged (133).
- **Plan corrections.** (1) The Content section is no longer hidden for a draft (3a hid it): its «План» tab is where the owner decides
  the week template and the plan (owner TG 5373). (2) Release recode (ADR 0071 S codes) stays closed for drafts: it lives in publishing
  next to the upload records; new numbers (`factory_video_create`, V and S codes) are open. (3) The live-streams, auto-upload and
  plan-schedule ticks gained explicit draft skips (the plan expected "skip by construction" only).
- **Tests.** `src/lib/draft-channels/production-surfaces.test.ts` (modules on the real wiring: folder, numbers, costs, plans, clips,
  weekly plan + YouTube move refusal, voices' paid design), `ticks.production.test.ts`, `inbox.production.test.ts`,
  `src/mcp/draft-channels-production.test.ts` (exact open lists, closed tools, deleted / unknown drafts, deps reached, worker pin).
- **Not in stage 4:** the research link and «оценка ниши» (5), delete (6), bind (7).

### 7.6 Review fixes (2026-12-03, branch `feature/bl-287-draft-channel`)

The independent review of stages 1–4 found nine points; each was checked, given a negative test that failed first, and fixed.

1. **Plan move.** `factory_plan_move({ planId: <a draft's plan>, channelId: "UC…" })` passed the MCP gate (it sees only `…channelId`
   arguments, the destination) and `movePlan` checked only the destination. `generation-plans.movePlan` now refuses a draft source or
   destination (`CHANNEL_NOT_BOUND`, checkOnly too) before any check or write. **Entity-id audit** (every MCP tool with an id argument,
   from the registered schemas, nested ids included, and the plan / media-generation / Gemini / media-jobs / proposal / social routes):
   no other path. Plan run / rerun and job creation check the session's channel against the plan; job links, storyboard checks, takes,
   clip-review image approvals and plan reads by the Producer are scoped by channel in their modules; a worker's tools are pinned to its
   own plan, session and job; plan import refuses an existing id and links only the channel's own jobs; the owner's plan routes show
   only the active channel's plans; Gemini job cancel checks the active channel; proposals, social and the upload tools cannot hold a
   draft entity (their create tools are closed for drafts; folders of drafts and channels never nest, AC-DC-06); a storyboard's `planId`
   is a label only; a weekly plan's slots live in the channel's own document (inferred from the per-channel document and its ports, not
   traced line by line). The 216 top-level route files the open-draft refusal does not cover were listed: none writes to YouTube for the
   stored real channel; the ones that act on a named channel are the owner's instance-level settings for every channel (social
   accounts / posting / retry -- a retry only marks a job --, GPU session approve / reject / stop, live-stream settings, channel
   connections, agent keys), and a proposal approval acts only in the active channel (the open draft). Left for stage 6: a deleted
   draft's existing GPU session or plan is still reached by its id.
2. **Proxy under an open draft.** `/api/channels/<stored UC>/<draft folder>` passed and `publishing-plans/move` wrote a real publishAt.
   `openDraftRouteRefused` now refuses every `/api/channels/<non-draft id>/…` path while a draft is open; the stage 3a decision
   (`assertActiveChannel` also accepts the stored selection) stays for the paths that never pass the proxy (ticks, fan-outs, CLI).
3. **YouTube reads.** The read gateway refuses a draft channel id in every function that takes one and a draft agent user in its two
   credential constructors; `channel-sync.syncChannel` and `video-metadata.listVideos` refuse before resolving credentials (the client is
   built before the gateway function runs). Test: `youtube-read-gateway/draft-channel-reads.test.ts` (no client touch, counters still).
4. **`creative_assets`.** **Schema 134** (a separate migration, not folded into 133: test databases of the stage 3 runtime checks may
   already be stamped 133) rebuilds it without `REFERENCES channels(id)` -- the editorial-profile pattern plus foreign keys off on the
   connection for the swap (`content_proposal_artifacts` references it), both indexes recreated, `linked_video_id`'s FK kept. Inventory:
   `creative_assets` is `draft` (18 draft, 49 youtube_only tables).
5. **Inbox root.** From the connected channels' folders; the active drafts' folders only when no connected channel has one here.
6. **Registry read failure.** `withActiveDraftIds` and `reviewNotifyChannels` go on with no drafts (`listActiveDraftChannelsOrNone`,
   logged once until a read succeeds); the gates still fail.
7. **Peer records.** The projection skips a record with a malformed id, an id that is not its key, a missing title / createdAt /
   createdVia or a malformed tombstone field; `isActiveRow` requires a well-formed id.
8. **Sign-in.** Closing the open draft in the `jwt` callback is kept; a database error there is logged and no longer fails the sign-in.
9. **`db.ts`.** The draft functions no longer sit between `recordMediaFingerprintSource`'s comment and its function.

Versions unchanged (no tool shape changed; `factory_plan_move` refuses one more case, `docs/interfaces.md`). Schema 134.

## 8. Acceptance criteria (AC-DC)

Written from the requirement (§0) and the binding rules (`AGENTS.md` §F/§G, ADR 0004/0005, spec §8/§27). Expected outcomes
are stated by hand.

**Create and identity**
- **AC-DC-01** Creating a draft with a title returns an id matching `^ytmdraft-[A-Za-z0-9_-]{22}$`; it never starts with
  `UC`; two creations give two different ids.
- **AC-DC-02** A draft never appears as a row in `channels`, and `listConnectedChannels()` never returns it.
- **AC-DC-03** A draft created on computer A appears on computer B after one sync cycle with the same id and title.
- **AC-DC-04** `isDraftChannelId` is true for a draft id, false for any `UC…` id, the empty string and `ytmdraft-` alone.
- **AC-DC-05** Creating a draft makes no YouTube call (gateway traffic counters unchanged).

**Workspace and agents**
- **AC-DC-06** A draft's workspace can be set to an existing non-empty folder; its files are untouched; a folder nested in
  another channel's or draft's folder is refused with `CHANNEL_WORKSPACE_NESTED`.
- **AC-DC-07** Producer, Factory and Agent `listChannels` list the draft with `bound: false` and its workspace; real
  channels carry `bound: true`.
- **AC-DC-08** A Producer per-channel production tool called with the draft id runs (no `CHANNEL_NOT_ACTIVE`); the same
  call with an unknown `ytmdraft-…` id is refused.
- **AC-DC-09** A draft worker token can be issued from the owner's Web UI without any Google identity; it verifies while
  the draft is active and stops verifying immediately after the draft is deleted or bound.

**Refusals (each: `CHANNEL_NOT_BOUND`, zero YouTube calls, nothing written locally)**
- **AC-DC-10** `assertWriteChannel` with a draft `expectedChannelId` (before any `channels.list` call).
- **AC-DC-11** Channel sync / video sync for a draft id.
- **AC-DC-12** Content, Languages, Change Set import/generate, Batch prepare/execute for a draft.
- **AC-DC-13** Video Details read/apply for a draft.
- **AC-DC-14** Own-channel Analytics, Reach, comments collection and vidIQ own-channel calls for a draft; the BL-284 server
  tick and the evening re-collect never collect a draft.
- **AC-DC-15** Upload, queue order/cancel, automatic upload: the auto-upload tick never picks a draft's approved package.
- **AC-DC-16** Publish dates, plan scheduling: a draft's week template / weekly plan never sets a date on YouTube.
- **AC-DC-17** Captions, thumbnails (`video-thumbnails` refuses before its `UC` schema even matters), playlists.
- **AC-DC-18** Live streams: a draft cannot be the channel of a live stream; encoders never start for it.
- **AC-DC-19** Channel translations and channel branding writers.
- **AC-DC-20** Cross-posting: a draft has no social accounts and no post job is created for it.
- **AC-DC-21** Worker YouTube-write tools called with a draft-bound token.
- **AC-DC-22** The `mine` risk: with a draft open in the Web UI and a real Google session active, every session-credential
  route (inventory list) refuses; `/api/youtube/channel-info` is not called by the layout; no screen shows the real
  channel's title, videos or numbers under the draft.

**Agents after changes**
- **AC-DC-23** A draft worker session's credential lookup fails even if `CHANNEL_NOT_BOUND` were bypassed (sentinel user
  has no `users` row; test calls the credential path directly).
- **AC-DC-24** A draft token cannot act for another draft or for a real channel.
- **AC-DC-25** Each of the three API versions is raised by one minor step over the version current on `dev` at merge time (at `e7672dc9`: Factory 1.59.0, Producer 1.42.0, Agent 4.34.0); no tool is removed or renamed.
- **AC-DC-26** An old-build agent client calling `listChannels` still parses the answer (field added only).

**Owner draft view and reviews**
- **AC-DC-27** «Открыть черновик» makes the draft the active scope; the header shows it as a draft; switching to a real
  channel or «Закрыть черновик» clears it; `selected_channel_id` written by `mine` paths meanwhile does not change the
  active scope.
- **AC-DC-28** Owner package review on a draft: packages in its workspace are listed; timecoded comments, approve / return
  and the review-changes hold work; decisions reach the other computer.
- **AC-DC-29** Image review and storyboards on a draft work end to end and sync to the other computer.
- **AC-DC-30** Opening a draft id that is deleted, bound or unknown is refused.
- **AC-DC-31** UI texts for every new string exist in English and Russian (`ui-text` tests).
- **AC-DC-32** Clip reviews, generation plans (music), Gemini / ElevenLabs jobs, voices, video numbers and costs work for
  a draft and sync.

**Research**
- **AC-DC-33** A draft can be linked to one existing or new topic; the link syncs.
- **AC-DC-34** «Оценка ниши» shows raw observations with their dates for the topic's watchlist channels and no derived
  growth, velocity or breakout value from YouTube API data.
- **AC-DC-35** With < 2 watchlist channels or < 5 days of observations it says that the data is not enough yet.
- **AC-DC-36** vidIQ figures are fetched only on the owner's button and spend through the BL-278 budget.

**Delete**
- **AC-DC-37** Deleting shows a dry-run list, then removes every D row and D document of the draft on this computer;
  workspace files are untouched; draft tokens stop verifying.
- **AC-DC-38** The other computer deletes its own draft rows on its next cycle; a later sync from either computer never
  brings the draft back; an older snapshot import never brings its rows back.
- **AC-DC-39** No YouTube call is made by a delete.

**Inventory and data safety**
- **AC-DC-40** Adding a table with `channel_id`, a sync family or a session-credential route without classifying it fails
  the inventory test.
- **AC-DC-41** A draft id cannot be inserted into any Y table (the YouTube-side cores refuse first; inventory test checks
  each Y writer has the guard).
- **AC-DC-42** The editorial profile table rebuild keeps every existing row byte for byte (row count and content
  compared) and takes a backup first.

**Bind**
- **AC-DC-43** Bind is refused when the target's connected identity's live `mine` answer is another channel
  (identity mismatch), or the target is not connected.
- **AC-DC-44** Bind is refused when the target has any uploaded video on YouTube (hidden ones included) **or any playlist**
  (owner TG 5373: playlists are not allowed either), or YTM holds production data under the target id beyond what connecting
  creates; connect-time documents (language / publishing settings defaults) do not count.
- **AC-DC-45** Bind is refused when the other computer has not reported within 10 minutes or reports a different build
  or schema; refused when another draft is already bound to the target.
- **AC-DC-46** The dry run lists every table, document and file to move with counts; nothing changes until the owner
  confirms; a backup exists before the first change.
- **AC-DC-47** After bind, every D row and D document of the draft is under the real id on both computers; counts before
  and after are equal per table (no data loss); the workspace path is unchanged.
- **AC-DC-48** A bind interrupted at any step resumes from its journal on the next start and ends in the same state as an
  uninterrupted bind; applying the same rebind record twice changes nothing.
- **AC-DC-49** After bind, any call naming the draft id answers `CHANNEL_REBOUND` with the real channel id; a peer's
  not-yet-re-keyed rows are shown under the real channel through the alias.
- **AC-DC-50** Draft worker tokens are revoked at bind; new channel tokens can be issued for the real channel.
- **AC-DC-51** A snapshot taken before the bind and imported after it does not resurrect draft-keyed rows.
- **AC-DC-52** The bind itself makes no YouTube write and uploads or schedules nothing; the first automatic upload, if
  any, follows the channel's normal settings and the owner review gate.
- **AC-DC-53** An owner decision (approve / return, timed comments) made on a draft package is still in force on the same
  package after bind, with the manifest file unchanged (no manifest rewritten, its SHA-256 unchanged); the scan shows the
  package under the real channel without an `other_channel` problem.
- **AC-DC-54** On a draft the owner review cannot be switched off; a draft package without the owner's approval is never
  `ready`.

## 9. Questions for the owner (plain words, each with a default)

1. **Название в интерфейсе.** Называть это «Черновой канал»? *По умолчанию: да, «Черновой канал», с пометкой
   «черновик» в шапке.*
2. **Оценка ниши.** Правила YouTube не дают программе считать рост и «взлёты» чужих каналов по данным YouTube. Можно
   показывать только сами цифры по датам (подписчики, просмотры) рядом, плюс короткий вывод Продюсера словами, плюс по
   кнопке — данные vidIQ за кредиты. Так подходит? *По умолчанию: цифры по датам + вывод Продюсера; vidIQ только по
   кнопке.*
3. **Удаление черновика.** Удалять ли вместе с ним папку на диске? *По умолчанию: нет — удаляются только записи в
   программе, файлы в папке остаются.*
4. **Пустой канал для привязки.** «Пустой» значит: на YouTube ни одного загруженного видео (даже скрытого), плейлисты и
   оформление можно. *По умолчанию: так.*
5. **После привязки.** Пилотные ролики становятся обычными пакетами нового канала и сами ничего не загружают;
   проверка видео до публикации на новом канале включена сразу. *По умолчанию: так.*
6. **Тема исследования.** Одна тема на черновик? *По умолчанию: одна.*
7. **Недельный план у черновика.** Можно собирать шаблон недели и план как черновик, без дат на YouTube? *По умолчанию:
   да.*

**Ответы владельца (TG 5373, 2026-12-03):** 1 — да («Черновой канал», пометка «черновик» в шапке); 2 — да (цифры по
датам + вывод Продюсера, vidIQ по кнопке); 3 — да (папка на диске остаётся); **4 — строже, чем по умолчанию: «пустой» =
ни одного видео (даже скрытого) И ни одного плейлиста; плейлисты НЕ допускаются** (AC-DC-44, §3.5); 5 — да (после
привязки ничего не загружается само, проверка видео до публикации включена); 6 — да (одна тема на черновик); 7 — да (шаблон
недели и план без дат на YouTube).
