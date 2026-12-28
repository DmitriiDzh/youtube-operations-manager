# Architectural Decision Records (ADR) — Policy

Lightweight ADR policy for this repository, introduced in Phase 4.5 (`docs/DEVELOPMENT_PLAYBOOK.md` §6.12 references this).

## When an ADR is required

Write an ADR **before** (or, for a retrospectively reconstructed one, immediately after discovering an undocumented decision already made) any of the following:

- replacing authentication (NextAuth, OAuth flow, credential storage model);
- changing the database migration strategy (e.g. moving off the current idempotent `CREATE TABLE IF NOT EXISTS` pattern to Drizzle Kit migrations — see `docs/ARCHITECTURE.md` §7.2 for the threshold condition);
- replacing the database engine;
- breaking an existing API or MCP tool contract (not just adding a new one);
- replacing a major subsystem (e.g. the YouTube read gateway in `src/lib/youtube-read-gateway/`, the YouTube write gateway in `src/lib/youtube-write-gateway/`, the `write-context` guardrail);
- changing the YouTube write-safety architecture (`docs/PROJECT_SPEC.md` §21, §61–65);
- a significant framework migration (Next.js major version, moving off Drizzle/libSQL, etc.).

**Do not** write an ADR for trivial implementation details — a new domain module following the existing `contracts/schemas/services/adapters` pattern, a new API route, a new CLI command, or a new test does not need one. Those are covered by `docs/DEVELOPMENT_PLAYBOOK.md`'s established patterns instead.

## Format

Each ADR is a numbered Markdown file, `NNNN-short-title.md`, with these sections:

```markdown
# NNNN. Short title

Status: Proposed | Accepted | Superseded by NNNN

## Context
What situation makes this decision necessary?

## Problem
What specifically needs to be decided?

## Alternatives
What options were considered, with real tradeoffs (not a strawman list)?

## Decision
What was actually decided?

## Rationale
Why this option over the alternatives?

## Consequences
What does this make easier or harder going forward?

## Compatibility / migration impact
Does this break an existing contract? Is there a migration path for existing local data (`data/playlist-manager.db`)?
```

## Retrospective ADRs

A decision made before this policy existed (e.g. the Phase 2 choice to keep additive idempotent schema initialization instead of introducing Drizzle Kit migrations, documented inline in `docs/ARCHITECTURE.md` §7.2) may be captured as a retrospective ADR. Such a document must say so explicitly at the top — do not present a reconstructed rationale as if it were written at decision time. `docs/decisions/0001-additive-idempotent-schema-strategy.md` is the first example of this.

## Index

| # | Title | Status |
|---|---|---|
| [0001](0001-additive-idempotent-schema-strategy.md) | Keep additive idempotent schema initialization instead of Drizzle Kit migrations | Accepted (retrospective) |
| [0002](0002-additive-schema-versioning.md) | Layer explicit schema versioning on top of the additive idempotent boot pattern | Accepted |
| [0003](0003-published-release-snapshots.md) | In-repo `published/<version>/` release snapshots, committed directly on `main` | Accepted |
| [0004](0004-active-channel-read-scoping.md) | Every channel-scoped read is filtered to the session's active channel | Accepted |
| [0005](0005-youtube-write-gateway.md) | A single gateway module is the only path any code may use to write to YouTube | Accepted |
| [0006](0006-automerge-for-draft-layer.md) | Adopt Automerge (CRDT) as the source of truth for the draft/change-set layer | Accepted |
| [0007](0007-youtube-read-gateway.md) | A single umbrella gateway, with category-specific children, is the only path any code may use to read from a YouTube-family API | Accepted |
| [0008](0008-cloud-connection.md) | A single, device-persistent Google Cloud OAuth grant, entirely decoupled from per-channel YouTube login | Accepted |
| [0009](0009-defer-write-pipeline-sync-gateway-migration.md) | Reaffirm ADR 0006's exclusion of the write pipeline from Automerge, with stronger evidence | Accepted |
| [0010](0010-persistent-channel-connections.md) | Persistent, re-activatable channel connections without re-consenting to Google each switch | Accepted |
| [0012](0012-automatic-device-sync.md) | Automatic device sync on top of the snapshot handoff (fingerprint, ancestry, human-resolved divergence) | Accepted |
| [0013](0013-in-app-http-mcp-transport.md) | Serve MCP over HTTP from the app; remove stdio and CLI agent mode | Accepted |
| [0014](0014-youtube-reporting-api-gateway-child.md) | YouTube Reporting API as a read-gateway child; a reporting job is not a YouTube write | Accepted |
| [0015](0015-operation-progress-overlay.md) | Shared operation-progress overlay for long writes and syncs; cooperative Cancel | Accepted |
| [0016](0016-batch-cancel.md) | Cooperative cancel for a running Batch; new terminal ledger status CANCELLED | Accepted |
| [0019](0019-research-export.md) | Research export: the Manager writes script-ready files into the channel workspace `exports/` folder; 30-day expiry; no derived competitor metrics | Accepted |
| [0020](0020-send-approved-from-languages.md) | Send approved changes from the Languages tab in one click through the existing live-batch pipeline (no second write path) | Accepted |
| [0021](0021-agent-collection-requests.md) | Agent-created competitor collection requests, approved by a human (blocking run of the regular collection; no force) | Accepted |
| [0022](0022-factory-operator-access.md) | Factory Operator access: a logical path registry and a second, read-only agent role with its own token, endpoint and tools | Accepted |
| [0023](0023-remote-media-generation-sessions.md) | Remote media generation (Phase 14): human-approved RunPod pod sessions, S3-only transport into `99 Data Exchange/From YTM`, per-device key file, single media gateway | Accepted |
| [0024](0024-agent-token-import.md) | Agent token import: the same channel / Factory Operator token registered on several devices by operator paste; channel tokens embed their channel id | Accepted; §3 superseded by 0033 |
| [0026](0026-factory-gpu-sessions.md) | Factory GPU sessions within owner limits (self-approved only inside them), per-session GPU fallback, a no-cost capacity wait and a capacity log | Accepted |
| [0025](0025-factory-media-control.md) | Factory media control: hash-verified model pulls, a deletion guard, a template registry synced on every device, job input media; the factory role writes through a closed list | Accepted |
| [0028](0028-media-sessions-across-devices.md) | RunPod sessions visible across devices (sync-gateway `media-sessions` family, per-device JSON reports checked against live pods), Stop from any device, shared limits per RunPod account id | Accepted |
| [0027](0027-runpod-credentials-transfer.md) | RunPod credentials carried to another device as a password-encrypted file (scrypt + AES-256-GCM), checked with RunPod on import; Web UI only | Accepted |
| [0029](0029-generation-plans.md) | Generation plans: progress derived from media jobs (no mirroring), factory-driven stage runs inside its own sessions, owner review in the app with a waveform player; Factory API 1.5.0 | Accepted |
| [0030](0030-media-settings-sync.md) | Production → Setup settings shared between devices; every conflict decided at startup | Accepted |
| [0031](0031-servers-media-and-cross-channel-work.md) | Servers and Media, other channels' work, plan move, reviewing from two computers | Accepted |
| [0032](0032-macos-system-service.md) | macOS: the server as a launchd system service (as the owner's account, node as the job's executable for Full Disk Access) started at power-on; idleness ends the session (Live writes reset) instead of the process | Accepted |
| [0033](0033-agent-tokens-shared-between-devices.md) | Agent tokens shared between devices: hashes and revocations travel in the `agent-tokens` sync family; one active token per slot, the newest wins; disconnecting no longer revokes | Accepted |
| [0034](0034-producer-role.md) | The Producer role: its own read-only token and endpoint, every channel connected on the device, one channel per call inside that channel's agent scope; portfolio overview and call log | Accepted |
| [0035](0035-gemini-media-generation.md) | Images and video through Google's Gemini API (Nano Banana, Veo 3.1): a separate module with its own gateway child and key file, driven by the Factory Operator only within the owner's limits (off by default) | Accepted |
| [0036](0036-live-streams.md) | A channel's 24/7 live stream of its own public videos, sent from the Mac: a separate module off by default; broadcasts written only by the owner through the write gateway; a rolling buffer of originals on the internal disk; the key never stored | Accepted |
| [0037](0037-publishing-uploads.md) | Uploads and scheduling of the owner's own release packages, from the Web UI, on the owner's approval only | Accepted; §1/§3 amended by 0046 |
| [0038](0038-storyboards.md) | Storyboards: keyframe chains reviewed and approved before first/last-frame video is generated | Accepted |
| [0039](0039-cloud-api-spend-across-computers.md) | Cloud API spend and limits shared by every computer on one account (RunPod account, Gemini key fingerprint); the Gemini limits synced; one password-encrypted file for every cloud key | Accepted |
| [0040](0040-video-numbers-per-device-reservations.md) | Video numbers given by YT Manager: each computer reserves and reports its own (sync family `video-reservations`); the earlier reservation keeps a duplicate, the other computer renumbers only on the owner's choice; jobs inherit the video of their storyboard, else their plan | Accepted for stage 1 (on branch) |
| [0041](0041-video-cost-split-and-reports.md) | The visual cost of each video: a RunPod session's charge split across its jobs by real GPU time (overhead shared, exact to 1/10000 USD), the per-device `video-costs` report, `Vn_cost.json` at upload, older runs linked only on the owner's confirmation | Accepted |
| [0046](0046-auto-private-upload.md) | Automatic private upload of ready release packages: a standing approval given by the owner's switch (private, no date, video SHA-256 checked); amends 0037 §1/§3 | Accepted |
| [0047](0047-channel-localizations-writer.md) | A third localization writer: a channel's own name/description translations, saved locally (owner or Factory Operator), applied to YouTube only by the owner's «Применить» (bound to the previewed set); only `localizations` is written -- a channel without a default language is refused | Accepted |
| [0048](0048-channel-worker-writes.md) | Channel workers' YouTube writes declared as EXECUTE (`youtube_writes`), never `public`, no playlist delete, every write call logged (`worker_action_log`); amends 0011 | Accepted |
| [0049](0049-restart-when-idle.md) | The server restarts itself when nobody works with it: one open request (owner button or developer file), holds, MCP quiet minutes, SIGTERM under the macOS system service only | Accepted |
| [0050](0050-channel-branding-writer.md) | The channel branding writer: description, keywords and banner saved as a local draft (owner, Factory Operator or the channel's worker), written only by the owner's «Применить» as a full read-merge-write of `brandingSettings` (+ `channelBanners.insert`); lifts 0047's no-`brandingSettings` rule for these fields only | Accepted |
| [0051](0051-weekly-publishing-plan.md) | Weekly publishing plan: one Automerge document per channel (family `publishing_plans`), agents draft over MCP, the owner approves per slot content hash (the week at once or one by one, a view not a setting) and vetoes until release; approved slots of v2 packages upload private and get their date last (extends ADR 0046), with the package's translations as a new localization path | Accepted |
| [0056](0056-live-segment-source.md) | A live stream's second source: the owner's selection from the channel's segment library (`04 Videos/Live Segments/seg-<seq>.mp4` + sidecar), played by the same engine; read-only library, owner-only switch at the next pass or Restart | Accepted |
| [0057](0057-speech-voices-elevenlabs.md) | Speech in designed channel voices: Gemini TTS as a `gemini-media` job kind, a shared voice registry (providers injected as ports; only an approved voice speaks), ElevenLabs as its own module with character limits; one provider-neutral MCP surface; no cloning anywhere | Accepted |
| [0058](0058-local-video-cleanup.md) | Local video cleanup: after YouTube has processed an upload, delete only the release's own `V<n> <channel>.mp4` behind a strict allowlist and a durable tombstone (`deleted-video/1`); per-computer switch per channel, off by default; log in the DB and the channel's CSV | Accepted |
| [0059](0059-producer-upload-queue-control.md) | The Producer controls the upload queue: orders queued uploads of every channel, cancels a queued one, adds a ready package under the owner's automatic-upload switch (private; a date only from an approved plan slot); the owner gets ↑↓; schema v117 `queue_rank` / `queued_by`; Producer API 1.14.0 | Accepted |
| [0060](0060-weekly-plan-vetoed-and-replaced-slots.md) | Weekly plan: pulled slots collapse on the screen; an agent may remove a vetoed slot without an upload (its veto outlives it, the id stays taken); a slot may name the slot it replaces, and the owner's approval of it vetoes that one in the same decision; Factory API 1.41.0 / Agent API 4.15.0 | Accepted |
| [0061](0061-clip-reviews.md) | Clips for review: the Producer submits a 30–120 s clip already in the channel folder (relative path, real path inside the workspace, size + SHA-256), only the owner approves or returns it in Контент → «Клипы»; one Automerge document per channel (family `clip_reviews`), earliest owner decision wins; Producer API 1.15.0 | Accepted |
| [0062](0062-weekly-plan-packaged-approval.md) | Weekly plan: one owner approval per packaged video -- channel approval stage `packaged` (default) / `slot`; the approval hash carries the package fingerprint; uploads date only the approved manifest; a slot can take an uploaded video by its package; Factory API 1.42.0 / Agent API 4.16.0 / Producer API 1.16.0 | Accepted |
| [0063](0063-deleted-videos-not-uploaded.md) | A video the sync found removed on YouTube is not "uploaded": package state `deleted_on_youtube`, `existsOnChannel` / `checkedAt`; it holds no slot, cannot be approved and is never dated; calendar `missingOnChannel`, `channel_video_list` `videoIds`; Factory API 1.43.0 / Agent API 4.17.0 / Producer API 1.17.0 | Accepted |
| [0064](0064-stop-running-upload.md) | Stop an upload being sent before its last chunk -- the owner («Остановить загрузку», in-app confirm) and the Producer (`producer_upload_queue_cancel`) through one cancel; one conditional `UPDATE` (no video id, no `finalChunkSentAt`) wins or loses against the runner's last-chunk mark; leases only on active rows; no YouTube call (the session expires); Producer API 1.18.0 | Accepted |
| [0065](0065-clip-comment-attachments.md) | Clips for review: the owner's comment carries up to 10 files (≤ 50 MiB; png/jpg/webp/gif/pdf/txt/md/json/mp4/webm/mov, checked by extension, declared type and first bytes), staged in app data in 4 MiB pieces, then written all-or-nothing to `From YTM/clip-reviews/<clipId>/<decisionId>/`; the decision records `attachments`; Producer API 1.19.0. Amends ADR 0061 | Accepted |
| [0066](0066-review-decisions-wake-producer.md) | The owner's review decisions wake the Producer: one `REVIEW-DECISION-<kind>-<itemId>-<decisionId>.md` per owner decision (clip, storyboard, render, slot; a generation plan per review pass) written atomically into its Inbox by a 30 s production loop, once (device-local ledger, schema v120); per-computer switch «Будить Продюсера» (default on where `00 YT Producer` exists); backfill from 2026-11-08 except plans; shared module `review-notify`, no API change | Accepted |
| [0067](0067-remote-access-tailscale.md) | Access from the owner's other devices over his Tailscale network: `tailscale serve` in front of 127.0.0.1, a request with proxy headers is never loopback (MCP stays Mac-only), the proxy gates remote requests (switch, Mac-only routes, CSRF origin, session epoch, pinned Tailscale login), NextAuth `remote-password` sign-in (scrypt, lockout) for the latest connected identity; state in `<app data>/remote-access.json` | Accepted |
| [0068](0068-social-gateway-cross-posting.md) | Cross-posting to social networks (BL-252): one social gateway (Meta first: Instagram Reels, Facebook Page video), device-local connected accounts, posts fired by an approved week-plan slot; see the ADR for its stages and amendments | Accepted |
| [0069](0069-replace-uploaded-video-thumbnail.md) | Replace the thumbnail of an uploaded video -- one writer `src/lib/video-thumbnails/` for the owner (Content card, week-plan slot) and the Producer (`producer_video_thumbnail_replace`), any video of the channel; image under `04 Videos/` (JPEG/PNG ≤ 2 MB); dry run; refused while the upload's own thumbnail step is pending; backup (`video_thumbnail` snapshot), identity, Live writes, read-back, audit; plan/approval/package untouched; Producer API 1.20.0 | Accepted |
| [0070](0070-owner-package-review.md) | The owner reviews a channel's final release package before it counts as ready (WWE) -- module `src/lib/package-reviews/`, sync family `package_reviews` (switch + decisions, latest owner decision per manifest stands, unreadable = all held); gate in the package scan (`owner_review_pending` / `owner_review_returned`); approval needs the manifest's video sha256 matching this computer's mp4 and covers the thumbnail hash; Media → «Видео на проверку»; Producer API 1.21.0 | Accepted |
| [0071](0071-short-video-code.md) | A second video code `S<n>` for Shorts (BL-263): shared module `src/lib/shared-video-code/`, S numbers given by the factory (refused when known, not counted for the next V), per-device reports v2 only with an S; one-shot local `factory_release_recode` (folder, files, manifest, records, rows; journal, rollback, read-back; V→S `replacedBy` alias for the peer); Factory 1.49.0, Agent 4.21.0, Producer 1.22.0; amendment (owner TG 4584): the owner's package-review decision is carried to the new manifest, Factory 1.50.0 | Accepted |
| [0072](0072-media-only-gate-and-metadata-writer.md) | The owner's package review gates the media only (mp4 `sha256` + `sizeBytes`); a queued upload takes a metadata-only re-package; packaging is fixed after upload from the current manifest through `src/lib/video-details/` (owner click; the Producer refusing any conflict) -- Proposed (BL-265) |
| [0073](0073-week-template-replaces-slot-approval.md) | An owner-approved week template (`week-template/1`, immutable versions in the `publishing_plans` document) replaces slot approval: a slot is dated (YouTube and social posts) when it matches the template (first created slot per position) and its media is owner-approved; off-template slots get a date only from the owner's one-slot «Дать дату вне шаблона»; automatic changes never move a date this computer did not set; the owner and the Producer move any slot anywhere at once, keeping its id (BL-267) | Accepted |
| [0074](0074-video-captions-writer.md) | English captions for WWE long videos -- one writer `src/lib/video-captions/`, `captions.insert` only (no update/delete); package field `captions` (one `en` SRT/VTT, SHA-256, size) only on a channel with the captions switch on and a horizontal video; upload step before the thumbnail (date only after captions + read-back; quota pauses); owner button and `producer_video_captions_add` for uploaded videos; a foreign English track refuses, ASR ignored; record gains mp4 `videoSha256`/`videoSizeBytes`; Producer 1.26.0 / Agent 4.24.0 / Factory 1.53.0 (BL-269) | Accepted |
| [0075](0075-wait-tools.md) | Waiting for long operations without agent tokens: one read-only wait core with per-target ports, `*_wait` MCP tools (cap 240 s, default 50 s, uncounted for restart-when-idle, end on SIGTERM) and a CLI over the caller's own endpoint that survives a restart | Proposed |
| [0076](0076-image-reviews.md) | Master still images for review (BL-272): new module `src/lib/image-reviews/` over sync family `image_reviews` (no schema change); the Producer submits a channel-folder PNG/JPEG (`producer_image_review_submit/_list/_get/_withdraw`, `requestId` idempotency, `batchId` batches), only the owner approves, approves with a note or returns it in Медиа → «Кадры»; each decision wakes the Producer (`REVIEW-DECISION-image-…`); `producer_clip_review_submit` takes an optional `approvedImageId`; shared deciding rule and file adapter in `src/lib/review-items/`; Producer API 1.28.0 | Proposed |
| [0077](0077-vidiq-gateway.md) | vidIQ research (BL-278): its own gateway `src/lib/vidiq-gateway/` over vidIQ's MCP server (API key only, never OAuth; no YouTube writer), the key in device secrets slot `vidiq` (Mac only), a fail-closed allowlist of 18 read tools with pinned schemas, annotations and costs from a dated fixture, a credits ledger and monthly budget (default 150, preflight before sending), a cache with per-tool TTL and a 30-day cap; feature module `src/lib/vidiq-research/` off by default; Producer tools and Phase 9 limits lifted for explicit calls only, every number labelled a third-party estimate; owner answers TG 4961 (earnings shown, credits not a paid call, Mac only); amendment 1 (2026-11-28, review fixes): the owner clears an overcharge block, only a `tools/call` counts as sent, `vidiq_answered_error`, stale `pending` rows become `unknown` | Accepted |
| [0078](0078-review-changes-gate.md) | Changes since the owner's last review (BL-281): detected media changes must carry the agent's comment before the package reaches him; the hold fails open with a visible «сверка недоступна», the owner's approval never does | Accepted pending the owner's merge (see the ADR) |
| [0079](0079-draft-channels.md) | Draft channels (BL-287): a synthetic `ytmdraft-…` id in its own registry and sync family, never in `channels`; `assertBoundChannel` (`CHANNEL_NOT_BOUND`) first in `assertWriteChannel` and on every YouTube-side and session-credential path; an `open_draft_id` overlay amends ADR 0004; bind once to a new empty channel with a journalled per-computer re-key and a tombstone (`CHANNEL_REBOUND`) | Proposed |
| [0080](0080-script-shot-reviews.md) | Script-by-shot review (BL-295): new module `src/lib/script-reviews/` over sync family `script_reviews`; the Producer submits an episode's resolved shot-cards file (or a script text for paragraphs), pinned by SHA-256, no batch cap; the owner marks each shot «ок / вернуть» with a comment in a device-local draft (schema 136) and sends per scene or per episode as immutable decisions (`REVIEW-DECISION-script-…`); Producer API 1.46.0 (ADR 0034 Amendment 13) | Accepted |
| [0081](0081-voice-castings.md) | Voice casting (BL-296): new module `src/lib/voice-castings/` over sync family `voice_castings` (no schema change); the Producer submits a character's 2–4 candidate voices (mp3 / wav / m4a / aac in the channel folder, ffprobe-checked, pinned by SHA-256, no copy); only the owner picks exactly one (comment optional) or returns them (comment required) in Медиа → «Кастинг»; `REVIEW-DECISION-voice-…`; Producer API 1.47.0 (ADR 0034 Amendment 14) | Accepted |
| [0082](0082-episode-view.md) | Episode view (BL-297): optional `episodeId` (+ `episodeStage` for images and clips) on Producer submits and in release manifests, no inference; a channel is a series once a review names an episode; read-only aggregation in `src/lib/episode-overview/` over one episode reader per review module (latest non-withdrawn version per subject, the module's own status; a failing module -> «недоступно»); Медиа → «Эпизоды» with 7 chips per episode opening the filtered review; Producer API 1.48.0 (ADR 0034 Amendment 15) | Accepted |
| [0083](0083-gamedesign-agent-role.md) | GameDesign agent role (BL-300): own token `ytom_gd_` and endpoint `/api/mcp/gamedesign` with four ElevenLabs sound-effect tools only; jobs in the reserved scope `agent:gamedesign` (never a channel), files in the app-data folder, handed over by a loopback download with the same token; every device updated before issuing the token (older devices drop a peer report naming an unknown role; tolerant from this version) |
| [0084](0084-gamedesign-voice-batches.md) | GameDesign voice lines (BL-302): new module `src/lib/gamedesign-voice/` (no switch of its own: the ElevenLabs switch governs); the role submits design or speech batches that are stored immutable with a SHA-256 and a quote (characters, credits); only the owner approves exactly that batch in the Web UI (72 h expiry, idempotent); rendering builds `elevenlabs-speech` jobs in scope `agent:gamedesign` from the stored rows only, per-take caps never raised; no voice conversion; GameDesign API 1.2.0; schema v138 or the next free (amends ADR 0083) | Accepted |
