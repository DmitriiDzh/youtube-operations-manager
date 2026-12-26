# YouTube Operations Manager -- Interfaces: Web UI, CLI, MCP, API

<- [Back to README](../README.md)

Use this as the operational reference after setup: covers channel workflows across metadata, transcripts, playlists, and automation surfaces. (The auto-playlisting "Rules" engine and the "Manual" playlist-management UI tab were removed 2026-09-20, per the project owner's decision -- see `docs/ROADMAP_STATUS.md`. The underlying playlist API routes/MCP/CLI tools listed below remain, used by MCP/CLI independent of any Web UI tab.)

## Web UI (`http://localhost:3000`)

### Login flow

1. Open home page.
2. Click **Sign in with Google**.
3. On success, app redirects to `/home` (BL-149; `/dashboard` itself now redirects to `/home`).

### Dashboard tabs

- **Sync** (read-only, Phase 2)
  - Trigger full-channel synchronization (`/api/channels/sync`), enumerating the uploads playlist and
    batch-fetching video metadata (up to 50 IDs per request).
  - Browse locally synchronized channels (`/api/channels`) and their videos with existing localization
    languages (`/api/channels/[channelId]/videos`).
  - No YouTube writes occur in this tab.
- **Localizations** (Phase 3 read-only view + Phase 4 import/change-set/approval)
  - Overview table of existing localizations per synchronized video (`/api/channels/[channelId]/localizations`),
    with search and status (All/Missing/Complete) filtering.
  - Click a video to see its original metadata plus every existing remote locale's title/description
    (`/api/channels/[channelId]/localizations/[videoId]`).
  - Export selected/filtered/all videos to XLSX (`/api/channels/[channelId]/localizations/export`).
  - **Import (Phase 4):** upload an edited XLSX export to preview proposed changes
    (`/api/channels/[channelId]/localizations/import/preview`, no persistence), then create a persistent
    Change Set from the same file (`/api/channels/[channelId]/localizations/import`).
  - **Change Set review (Phase 4):** browse change sets for the channel, filter by status/language/video,
    approve or reject individual changes or bulk-approve all valid/non-conflicting ones
    (`/api/channels/[channelId]/change-sets/**`, see below).
  - No YouTube writes exist anywhere in this tab, including after approval: an "approved" change is a local
    database state only. Conflict detection compares each row's export-time baseline against the last
    *synchronized* remote value, not a live YouTube check (re-sync the channel to refresh it).

---

## CLI (`npm run cli:video-metadata -- ...`)

**The CLI is the operator's tool only** (`docs/decisions/0013-in-app-http-mcp-transport.md`): it runs
only while Settings → AI Agent → "Operator CLI access" is on and refuses otherwise. The former agent
mode is removed: `--agentToken` is rejected with `AGENT_TOKEN_INVALID` and `YTOM_AGENT_TOKEN` is not
read. AI agents use the app's MCP endpoint (see the MCP section).

CLI prints JSON envelopes on stdout (`{ ok: true|false, ... }`) and uses non-zero exit on failure.

### Auth commands

```bash
npm run cli:video-metadata -- auth login
npm run cli:video-metadata -- auth login --device
npm run cli:video-metadata -- auth whoami
npm run cli:video-metadata -- auth list-users
npm run cli:video-metadata -- auth select-user --userId <USER_ID>
npm run cli:video-metadata -- auth list-channels
npm run cli:video-metadata -- auth select-channel --channelId <UC...>
npm run cli:video-metadata -- auth logout
npm run cli:video-metadata -- auth revoke [--userId <USER_ID>]
```

### Metadata commands

```bash
npm run cli:video-metadata -- list [--channelId <CHANNEL_ID>] [--maxResults 25] [--userId <USER_ID>]
npm run cli:video-metadata -- transcript --videoId <VIDEO_ID> [--userId <USER_ID>]
npm run cli:video-metadata -- preview --videoId <VIDEO_ID> --editorialPrompt "..." [--userId <USER_ID>]
npm run cli:video-metadata -- apply --videoId <VIDEO_ID> --finalTitle "..." --description "..." --expectedChannelId <UC...> [--dryRun] [--userId <USER_ID>]
```

### Playlist commands

```bash
npm run cli:video-metadata -- playlist list [--userId <USER_ID>]
npm run cli:video-metadata -- playlist create --title "..." [--expectedChannelId <UC...>] [--description "..."] [--privacyStatus private|public|unlisted] [--userId <USER_ID>]
npm run cli:video-metadata -- playlist update --playlistId <PLAYLIST_ID> --expectedChannelId <UC...> [--title "..."] [--description "..."] [--privacyStatus private|public|unlisted] [--userId <USER_ID>]
npm run cli:video-metadata -- playlist delete --playlistId <PLAYLIST_ID> --expectedChannelId <UC...> [--userId <USER_ID>]
npm run cli:video-metadata -- playlist add --playlistId <PLAYLIST_ID> --expectedChannelId <UC...> --videoIds <VIDEO1,VIDEO2,...> [--userId <USER_ID>]
npm run cli:video-metadata -- playlist remove --playlistId <PLAYLIST_ID> --expectedChannelId <UC...> --videoIds <VIDEO1,VIDEO2,...> [--userId <USER_ID>]
```

### Channel-sync commands (CLI parity for the MCP `channel_*` tools, Phase 7)

```bash
npm run cli:video-metadata -- channel sync [--channelId <UC...>] [--userId <USER_ID>]
npm run cli:video-metadata -- channel list [--userId <USER_ID>]
npm run cli:video-metadata -- channel video-list --channelId <UC...> [--userId <USER_ID>]
```

`channel sync` reads from YouTube and writes only to the local `channels`/`videos` tables --
never a YouTube write, but still a local mutation, so it goes through the same
device-availability gate (`assertDeviceAvailableForMutation` -- the operation lock and
recovery-mode check only, not a channel-identity check; that requirement is satisfied
elsewhere, by `write-context.assertWriteChannel`, for the tools that actually touch YouTube) as
`apply`/`playlist create`. `channel list`/`channel video-list` are read-only.

### Change Set / Batch commands (CLI parity for the MCP `changeset_*`/`batch_*` tools, Phase 7)

```bash
npm run cli:video-metadata -- changeset list --channelId <UC...>
npm run cli:video-metadata -- changeset get --channelId <UC...> --changeSetId <ID> [--status pending|approved|rejected|conflict|invalid|all] [--language <LANG>] [--videoId <VIDEO_ID>]
npm run cli:video-metadata -- changeset preview --channelId <UC...> --file <path/to/workbook.xlsx>
npm run cli:video-metadata -- changeset import --channelId <UC...> --file <path/to/workbook.xlsx>
npm run cli:video-metadata -- batch list --channelId <UC...>
npm run cli:video-metadata -- batch get --channelId <UC...> --batchId <ID>
```

`--file` is read from the local filesystem (unlike the MCP tools' `fileBase64`, which exists
only because MCP's JSON transport has no binary field -- the CLI has direct filesystem access,
so no base64 round-trip). `changeset preview` never persists anything; `changeset import`
persists a new Change Set and is gated like `channel sync` above -- neither ever writes to
YouTube. `changeset list`/`changeset get`/`batch list`/`batch get` are read-only. `batch get`
verifies the batch belongs to `--channelId` before returning anything (`AGENTS.md` §F).

None of these commands have an apply-class equivalent (approve/execute a Change Set or Batch) --
that remains Web-UI-only, same as the equivalent MCP tools.

### AI Localization commands (CLI parity for the MCP `ai_localization_*` tools, BL-075/BL-078)

```bash
npm run cli:video-metadata -- ai-localization generate --channelId <UC...> --videoIds <id1,id2,...> --targetLanguages <lang1,lang2,...> [--providerName mock] [--connectionId <CONNECTION_ID>]
npm run cli:video-metadata -- ai-localization create-change-set --channelId <UC...> --proposalsJson <json> [--provenanceJson <json>] [--evidenceJson <json>] [--rationale <text>]
```

`generate` calls the same `generateProposals` function the Web UI's own "Generate with AI" step
calls -- persists nothing. Omitting both `--providerName` and `--connectionId` uses the
deterministic mock provider (no network call, no cost); `--connectionId` routes through a real,
user-configured AI Connection and makes a genuine outbound call to that provider (capped at 50
(video, language) targets per call). `create-change-set` persists the reviewed (optionally edited)
proposals as a new Change Set, `source: "ai_localization"` -- the exact same persistence path
`changeset import` (XLSX) already uses, so approval/conflict-revalidation/Batch/dry-run are
unaffected; it is gated like `changeset import` above. `--proposalsJson`/`--provenanceJson` take a
JSON-encoded value (an array of `{videoId, language, title?, description?}` objects, and the
`generationContext` a prior `generate` call returned, respectively) -- there is no reasonable flat
CLI-flag equivalent for that shape. `--evidenceJson`/`--rationale` (Phase 7 slice F, owner spec
§12/§13) are optional, caller-supplied research citations/reasoning for the Change Set's proposals
as a whole (not per-proposal, `docs/TECHNICAL_DEBT.md` RISK-55) -- `--evidenceJson` is a
JSON-encoded `EvidenceReference[]` (`url`, `retrievedAt`, `description`, `claimSupported`,
`sourceType`, optional `excerpt`), `--rationale` is plain text. Every `create-change-set` call
(this CLI command, the MCP tool, and the Web route) records which transport created the Change
Set (`createdVia`/`agentApiVersion`, SERVER-STAMPED, never caller-supplied) -- see
`docs/AGENT_OPERATIONS_INTERFACE.md` §4e. Neither command has an apply-class equivalent, same as
Change Sets above; there is also no CLI/MCP command for the channel editorial profile (see
`docs/ARCHITECTURE.md` §11's BL-075/BL-078 entry for what this slice deliberately left out).

### Agent Operations commands (CLI parity for the MCP `agent_*` tools, Phase 7 -- see `docs/AGENT_OPERATIONS_INTERFACE.md` §7 for which slice is currently implemented)

```bash
npm run cli:video-metadata -- agent capabilities
npm run cli:video-metadata -- agent channel-context --channelId <UC...>
npm run cli:video-metadata -- agent video-context --channelId <UC...> --videoId <VIDEO_ID> [--include metadata,localizations]
npm run cli:video-metadata -- agent channel-analytics --channelId <UC...> --startDate <YYYY-MM-DD> --endDate <YYYY-MM-DD>
npm run cli:video-metadata -- agent video-analytics --channelId <UC...> [--videoId <VIDEO_ID>] [--startDate <YYYY-MM-DD>] [--endDate <YYYY-MM-DD>] [--metricNames views,likes,...]
npm run cli:video-metadata -- agent list-assets --channelId <UC...> [--videoId <VIDEO_ID>] [--assetType thumbnail|source_image|...]
npm run cli:video-metadata -- agent get-asset-context --channelId <UC...> --assetId <ASSET_ID>
npm run cli:video-metadata -- asset register --channelId <UC...> --assetType <type> --referenceKind url|local_path|external_artifact_id --referenceValue <value> [--title <t>] [--description <d>] [--linkedVideoId <id>] [--provenanceJson <json>]
npm run cli:video-metadata -- agent get-generation-provenance --channelId <UC...> --changeSetId <CHANGE_SET_ID>
npm run cli:video-metadata -- agent create-content-proposal --channelId <UC...> [--objective <text>] [--topicConcept <text>] [--rationale <text>] [--evidenceJson <json>] [--briefJson <json>] [--referenceVideoIds <id1,id2,...>] [--referenceAssetIds <id1,id2,...>]
npm run cli:video-metadata -- agent get-content-proposal --channelId <UC...> --proposalId <PROPOSAL_ID>
npm run cli:video-metadata -- agent list-content-proposals --channelId <UC...>
npm run cli:video-metadata -- agent register-external-artifact --channelId <UC...> --proposalId <PROPOSAL_ID> --assetType <type> --referenceKind url|external_artifact_id --referenceValue <value> [--title <t>] [--description <d>] [--linkedVideoId <id>] [--provenanceJson <json>]
npm run cli:video-metadata -- agent list-proposal-artifacts --channelId <UC...> --proposalId <PROPOSAL_ID>
npm run cli:video-metadata -- agent list-operations-files
npm run cli:video-metadata -- agent get-operations-file --path <RELATIVE_PATH>
npm run cli:video-metadata -- agent channel-workspace --channelId <UC...>
npm run cli:video-metadata -- agent find-comparable-videos --channelId <UC...> --anchorVideoId <VIDEO_ID> --sort publicationProximity|durationProximity|performanceMetric|titleTokenOverlap [--publicationWindowDays <N>] [--durationToleranceSeconds <N>] [--performanceMetric <name>] [--performanceThresholdOperator '>='|'<='] [--performanceThresholdValue <N>] [--limit <N>] [--contentFormat shorts|live|regular|unknown]
npm run cli:video-metadata -- agent list-asset-performance --channelId <UC...> [--assetType thumbnail|source_image|...] [--performanceMetric <name> --performanceDayOffset <N>] [--sort linkedVideoPublicationDate|lifetimeViewCount|performanceMetric] [--limit <N>]
```

`agent capabilities` is read-only with no channel/credential resolution at all (instance-level
information, not channel-scoped). Returns product version, this interface's own version, the
capabilities actually reachable right now, the full permission-class vocabulary and what's
actually granted (always `READ`+`DRAFT`), named future extension points, and the local schema
version.

`agent channel-context`/`agent video-context` are channel-scoped reads: like
`ai-localization`/`changeset`/`batch` above, this CLI namespace resolves the local active-user
identity and explicitly checks it against the requested `--channelId` before calling the
underlying service (the service functions themselves do no such checking). Both are read-only —
they read only already-synced local data, never a live YouTube call. `--include` on
`video-context` takes a comma-separated subset of `metadata,localizations`; omitted, both
sections are returned.

`agent channel-analytics`/`agent video-analytics` are agent-oriented wrappers over the existing
`analytics overview`/`analytics list` commands below -- same underlying data, same YouTube-call
classification (`channel-analytics` is a **live** Analytics API read that counts against quota;
`video-analytics` is a local read only), but the response additionally carries explicit metric
definitions, the request's own period/filters echoed back, and a data-freshness note. Unlike
`channel-context`/`video-context` above, these two do NOT get an explicit `assertActiveChannel`
check from this CLI namespace itself -- they forward a resolved `credentialRef` straight into the
existing `analyticsCore`, which already performs that check internally (mirrors this CLI's own
pre-existing `analytics overview`/`analytics list` commands, not the `ai-localization` pattern).
`--metricNames` on `video-analytics` is comma-separated; omitted, every metric this instance
actually collects is described.

`agent list-assets`/`agent get-asset-context` are channel-scoped reads over the new asset
catalog, same `assertActiveChannel` pattern as `channel-context`/`video-context` above. `asset
register` is a separate namespace (not under `agent`) -- the operator-facing way the catalog gets
populated, never a live YouTube call, gated like any other local mutation.
`--provenanceJson` takes a JSON-encoded object.

`agent get-generation-provenance` is a channel-scoped read over the pre-existing
`ai-localization` provenance record for a Change Set (editorial-profile version, effective
context, `changeSetId`/`channelId`/creation time) -- same `assertActiveChannel` pattern. Reports
`{ provenance: null }`, never an error, for a Change Set with none recorded (e.g. XLSX import).
The returned `profileVersion`/`effectiveContext` were supplied by whoever created the Change Set,
not independently verified by this server. See `docs/AGENT_OPERATIONS_INTERFACE.md` for the full
design.

`agent create-content-proposal` (Phase 7 slice G, owner spec §18) persists a new, write-once
Content Proposal -- no update, no approval workflow (the owner spec describes none for this
domain). `--evidenceJson` takes a JSON-encoded `EvidenceReference[]` (same shape as
`ai-localization create-change-set`'s own `--evidenceJson`), `--briefJson` a JSON-encoded
`ContentProposalBrief` (proposedTitleDirection, thumbnailDirection, visualBrief, audioBrief,
durationHint, publicationHypothesis, localizationStrategy, experimentDesign, expectedMetrics,
requiredProductionOutputs), `--referenceVideoIds`/`--referenceAssetIds` a comma-separated list of
ids -- each validated to actually belong to `--channelId`. Mutates local state, gated like
`ai-localization create-change-set`. `createdVia`/`agentApiVersion` are SERVER-STAMPED
(`"cli"`/`null`), never taken from flags. `agent get-content-proposal`/`agent
list-content-proposals` are the same `assertActiveChannel`-checked, read-only pattern as
`agent get-asset-context`/`agent list-assets` above. See `docs/AGENT_OPERATIONS_INTERFACE.md`
§4f for the full design.

`agent register-external-artifact` (Phase 7 slice G2, owner spec §19) is "a lightweight way for
external agent workflows to return created artifacts to the system" -- it registers a new asset
(delegating to `asset-catalog`'s own `registerAsset`, never a second, parallel asset-insert path)
and links it to an existing, channel-owned Content Proposal. `--referenceKind` accepts only
`url`/`external_artifact_id` here -- **not** `local_path` (owner spec §17: the agent must receive
only explicitly cataloged/authorized assets; `local_path` registration remains available only via
the pre-existing, operator-only `asset register` command above). When `--referenceKind url` is
given, `--referenceValue` must actually be an http(s) URL -- the schema validates the shape, not
just the label (RISK-58, `docs/TECHNICAL_DEBT.md`); a filesystem path or `file://` URI is
rejected. `external_artifact_id` remains an intentionally opaque, unvalidated identifier this
application never resolves. `--provenanceJson` takes a
JSON-encoded object, same convention as `asset register`'s own flag. Mutates local state (a new
asset row plus a new link row), gated like `create-content-proposal`. `createdVia`/
`agentApiVersion` are SERVER-STAMPED (`"cli"`/`null`), never taken from flags. `agent
list-proposal-artifacts` is the same `assertActiveChannel`-checked, read-only pattern as `agent
get-asset-context`/`agent list-assets` -- it hydrates each link with its full `CreativeAsset` and
silently drops a link whose asset is somehow missing rather than fabricating one. See
`docs/AGENT_OPERATIONS_INTERFACE.md` §4f for the full design.

`agent channel-workspace --channelId <UC...>` (Phase 11, `docs/AGENT_OPERATIONS_INTERFACE.md`
§4m) prints the local production-workspace folder path the operator set for that channel on this
device: `{ configured: true, path }` exactly as stored, or `{ configured: false }`. It performs the
same `assertActiveChannel` check as `agent channel-context`, and it never touches anything at or under
the workspace path.
**No command in this CLI can set or clear the path.** Only the Web UI's Settings → Channels card
can.

`agent list-operations-files`/`agent get-operations-file` (Phase 7 slice I, owner spec §3/§30)
surface the contents of an operator-configured, out-of-repository folder holding Codex's own
operating instructions. Unlike every other `agent` command, neither takes `--channelId` and
neither calls `assertActiveChannel` -- this is instance-level, not channel-scoped (one global
path). Both return `{ configured: false }`, never an error or a silently empty list, if the
operator hasn't set a path yet (Settings tab only -- **no command in this CLI can set or change
it**, matching the `local_path` self-authorization concern already established for
`register-external-artifact`). `list-operations-files` returns each file/folder's path (relative
to the workspace root, POSIX-normalized -- the absolute base path is never exposed), whether it's
a directory, and its size in bytes (`null` for directories); only `.md`/`.txt`/`.json`/`.yaml`/
`.yml` files are listed, dotfiles/dot-directories are always excluded, and the result is bounded
by a depth/file-count cap (`truncated: true` if hit). `get-operations-file --path <RELATIVE_PATH>`
reads one file's content (capped at 200,000 bytes, `truncated: true` if the real file is larger)
-- a path that tries to escape the workspace (`..` segments, an absolute path, or a symlink
resolving outside it, including into this app's own app-data directory) is rejected with the same
`OPERATIONS_FILE_NOT_AVAILABLE` error as a genuinely nonexistent file, never distinguishable. Both
are pure filesystem reads, never gated by the device-availability check. See
`docs/AGENT_OPERATIONS_INTERFACE.md` §4j for the full design.

`agent find-comparable-videos` (Phase 7 slice K, owner spec §10) is a channel-scoped read
(`assertActiveChannel`, same pattern as `agent list-assets` above) that finds already-synced
videos on `--channelId` comparable to `--anchorVideoId`, by publication proximity, duration
proximity, and/or an age-aligned (days-since-publish, capped at 365) already-collected performance
metric threshold -- local reads only, never a live YouTube call. It does **not** support "same
content family," "similar target audience," or "similar metadata pattern" matching -- no data
source for any of those exists in this application. `--performanceMetric`/
`--performanceThresholdOperator`+`--performanceThresholdValue`/`--sort performanceMetric` each
require a resolvable credential (only ever used when a performance metric is actually requested).
`--performanceThresholdOperator`/`--performanceThresholdValue` must be given together — one without
the other is rejected as `validation_failed`, never silently treated as "no threshold." Videos
missing the data a requested `--durationToleranceSeconds`/performance filter needs are counted in
the response's `excludedForMissingData`, never silently coerced to a fabricated `0` or dropped
without being counted. `sharedTitleTokens` on each candidate is a literal lowercase word-overlap
set, never topic/semantic similarity, never produced by an embedding model. The response's `anchor`
block and `performanceAlignment` report the anchor's own facts and the exact comparison day, so
each candidate's distance fields are interpretable without a second call. Since 4.32.0 (BL-282) the
candidates are of the anchor's own content format by default; `--contentFormat` picks one
(`shorts`, `live`, `regular`, `unknown`), and an anchor of unknown format is unfiltered. See
`docs/AGENT_OPERATIONS_INTERFACE.md` §4g for the full design.

`agent list-asset-performance` (Phase 7 slice L, owner spec §16) is a channel-scoped read
(`assertActiveChannel`, same pattern as `agent list-assets` above) that joins the existing asset
catalog (`linkedVideoId` -- an operator/agent-asserted "this asset was used on this video"
association, never verified against YouTube, no time range) against each linked video's own
already-collected performance data -- local reads only, never a live YouTube call. Always reports
each video's LIFETIME totals (`viewCount`/`likeCount`/`commentCount`/`durationSeconds`, plus
`lifetimeCountersAsOf` -- when the channel sync last refreshed them, NOT when analytics were
collected); `--performanceMetric`/`--performanceDayOffset` must be given together (the domain
schema itself enforces this) and additionally compute an age-aligned value at the exact,
caller-supplied day -- NEVER derived from wall-clock "now" (the same lesson independent review
found the hard way in slice K, round 1). A video with real data at later days but no day-0
coverage (published before regular collection began) correctly reports `null` here while its row
and lifetime counters stay intact -- this is a JOIN, not a filter, so a null performance value is
never grounds for exclusion. `--sort lifetimeViewCount` ranks by a NON-age-fair total that
structurally favors older videos -- never itself a "performed better" signal. Only an asset's own
broken link (unlinked, or `linkedVideoId` not resolving to a video on the SAME channel -- one
combined count, since a channel-scoped read cannot further distinguish "never synced" from "on
another channel") is excluded, counted in `excludedForMissingLink`. Does **not** support
thumbnail-CTR/impressions-based questions (this application's own analytics collection never
fetches YouTube's impressions/CTR metrics at all), `metadata/version` linkage, `experiment/outcome`
linkage (Phase 10), or Content Proposal reference associations (a structurally different,
draft/unactioned relationship). `--limit` above the maximum is silently clamped, never rejected
(the same lesson independent review found in slice K, round 3). See
`docs/AGENT_OPERATIONS_INTERFACE.md` §4h for the full design.

`agent competitors` (Phase 9 slice 4, `docs/roadmap/plans/PHASE_9_SLICE_4_PLAN.md`) takes no
flags and returns the whole research watchlist (no evidence attached) -- global data, no
`--channelId`/active-channel check, no auth resolution. `agent market-intelligence --channelId
<UC...>` returns that one watchlisted channel's own record plus its evidence history (Phase 13: another channel's API-sourced rows -- `youtube.channels.list`/`youtube.videos.list`/`youtube.videos.batchGetStats` snapshots and "Fetch public snapshot" evidence -- only within the last 30 days, YouTube API Developer Policies III.E.4.d; operator-entered rows of any age), failing with
`RESEARCH_CHANNEL_NOT_AVAILABLE` if it isn't on the watchlist. Neither makes a live YouTube call.
Both are wired via `createMarketIntelligenceCore()` directly, not through `agentOperationsCore` --
see `docs/AGENT_OPERATIONS_INTERFACE.md` §4k for the full design.

### Analytics commands (CLI parity for the MCP `analytics_*` tools, Phase 8 follow-up)

```bash
npm run cli:video-metadata -- analytics list --channelId <UC...> [--startDate <YYYY-MM-DD>] [--endDate <YYYY-MM-DD>] [--videoId <VIDEO_ID>] [--metricNames views,likes,...]
npm run cli:video-metadata -- analytics overview --channelId <UC...> --startDate <YYYY-MM-DD> --endDate <YYYY-MM-DD>
npm run cli:video-metadata -- analytics data-quality --channelId <UC...> --startDate <YYYY-MM-DD> --endDate <YYYY-MM-DD>
npm run cli:video-metadata -- analytics comparable-age --channelId <UC...> --videoIds <id1,id2,...> [--metricName views] [--maxDays 30]
npm run cli:video-metadata -- analytics weekly-reports --channelId <UC...>
npm run cli:video-metadata -- analytics weekly-report-get --channelId <UC...> --weekStartDate <YYYY-MM-DD>
```

All six are read-only. `analytics list` reads already-collected `video_metrics_daily` rows
locally; `analytics overview` is a live Analytics API read (channel-level totals + deltas, counts
against quota); `analytics data-quality` is a local read over `analytics_collection_runs` (see
`docs/ARCHITECTURE.md` §14.9); `analytics comparable-age` is a local read that aligns 2-10 videos'
already-collected rows by days-since-publish (see `docs/ARCHITECTURE.md` §14.10); `analytics
weekly-reports`/`analytics weekly-report-get` read already-generated weekly snapshot rows (see
`docs/ARCHITECTURE.md` §14.11) -- there is no CLI/MCP command to generate one on demand, only the
app's own automatic daily collection does that (the server tick, BL-284, or a dashboard load). Mirrors the equivalent MCP tools exactly -- see
below.

---

### Wait CLI (`npm run --silent wait -- <target> <id>`, BL-271, ADR 0075)

For agents, not the operator CLI: no "Operator CLI access" gate and no database access. It is a thin HTTP client of the caller's own
MCP endpoint, so it waits with exactly that token's rights. Run it from the app folder as a **background** shell command:
`npm --prefix <app folder> run --silent wait -- <target> <id> [--channel <channelId>] [--storyboard <storyboardId>] [--until <until>]
[--timeout <seconds>] [--url <url>] [--token-env <VAR>]`.

- **Token.** Read from the environment variable `YTOM_TOKEN` (or the one `--token-env` names); never accepted as an argument
  (`token_in_argument`), never printed. Its prefix picks the endpoint and tool: `ytom_ch_` → `/api/mcp` `agent_wait`, `ytom_fo_` →
  `/api/mcp/factory` `factory_wait`, `ytom_pr_` → `/api/mcp/producer` `producer_wait`. `--url` / `YTOM_URL` (default
  `http://127.0.0.1:3000`): the token is sent only to a loopback host (127.x, `localhost`, `[::1]`); another host is refused
  (`remote_url_refused`) unless it is `https` and `--allow-remote` is given.
- **Loop.** `*_wait` calls of `min(240, remaining)` seconds, nothing printed in between, until final or `--timeout` (default 14400,
  at most 259200). After `restarting` / `server_stopping` it waits 5 s before the next call.
- **Lost connection** (refused, reset, 502/503/504, a non-JSON page, a call 30 s past its block): retried every 5 s. An app that never
  answered ends any wait after 60 s (`server_unreachable`); once answered, `restart` retries until the deadline and other targets up
  to 10 minutes of continuous loss. HTTP 401 / 403 / 404 (a revoked token, the MCP switch off, a wrong `--url`) and a tool error end
  the wait at once, whatever the body.
- **`restart current`.** Allows 30 s for a request to appear (the developer script's file is taken up within 15 s), pins the request id
  from the first answer, and also counts a server started after the wait began (`no_restart_request` with a later
  `details.serverStartedAt`) as done.
- **Output.** Exactly one line on stdout: `{ target, id, final, outcome, status, snapshot, waitedSeconds, error? }` (`error: { code,
  message }` for usage and endpoint errors). Example: `{"target":"upload","id":"up_8f2","final":true,"outcome":"succeeded","status":"done","snapshot":{"uploadId":"up_8f2","channelId":"UC…","video":"V61","videoId":"abcdefghijk",…},"waitedSeconds":1834}`.
- **Exit codes.** 0 `succeeded`; 1 `failed`, `partly_failed` (incl. an upload `done` with an `errorCode`), `cancelled`, `rejected`, `changes_requested`, `expired`; 2 everything
  else (timeout `still_running`, `blocked`, `not_in_review`, `not_found`, `invalid_request`, `server_unreachable`, `token_missing`,
  `target_unavailable`, usage).

## MCP server (`POST /api/mcp`, served by the running app)

The app itself serves MCP (stateless Streamable HTTP, `src/lib/agent-mcp-endpoint`, route
`src/app/api/mcp/route.ts`); the stdio server and `npm run mcp:video-metadata` no longer exist
(`docs/decisions/0013-in-app-http-mcp-transport.md`). **It exposes tools only to a channel-bound
agent.** Each request is checked in order: loopback `Host`/`Origin` (else `403
AGENT_ENDPOINT_NOT_LOOPBACK`), method `POST` (else `405`), "MCP connection" toggle on (else `403
MCP_CONNECTION_DISABLED`), `Authorization: Bearer <channel token>` present (else `401
AGENT_TOKEN_REQUIRED`) and valid (else `401 AGENT_TOKEN_INVALID`). Errors are explicit; there is no
empty tool list and no `WWW-Authenticate` challenge. The server never exposes a login flow:
channel identities are connected by the operator in the Web UI (Settings → Channels).

The list below is the full tool inventory. Tools marked *(operator-only)* are classified
`operator-only` in `src/mcp/tool-classification.ts`, so they are **never registered for an agent**.
They remain listed only for completeness.

Key MCP tools:

- Context/auth tools:
  - `write_context`
  - `write_channel_list` *(operator-only)*
  - `write_channel_select` *(operator-only)*
  - `whoami`
  - `auth_user_select` *(operator-only)*
- Metadata tools:
  - `list`, `transcript`, `preview`, `apply`
- Playlist tools:
  - `playlist_list`, `playlist_create`, `playlist_update`, `playlist_delete` (owner-only since Agent API 4.0.0: not registered for a channel agent, ADR 0048)
  - `playlist_add_videos`, `playlist_remove_videos`
- Change Set / Batch tools (Phase 7 slice 1, `docs/roadmap/plans/PHASE_7_PLAN.md`; closes part of
  `docs/TECHNICAL_DEBT.md` RISK-04) — all five are **read/propose-only**: none can reach a real
  YouTube write, and none accepts or is gated by `credentialRef` (they read the local database
  only, not the YouTube API):
  - `changeset_list` — `{ channelId }` → `{ changeSets: ChangeSet[] }`
  - `changeset_get` — `{ channelId, changeSetId, status?, language?, videoId? }` →
    `{ changeSet, changes, pagination }`
  - `localization_import_preview` — `{ channelId, filename, fileBase64 }` (workbook bytes,
    base64-encoded — MCP's JSON transport has no native binary field) → the same
    `{ summary, errors, totalErrors }` shape the Web UI's
    `POST .../localizations/import/preview` route returns; **persists nothing**
  - `changeset_create_from_import` — same `{ channelId, filename, fileBase64 }` input, but
    **persists** a new Change Set (mirrors `POST .../localizations/import`) → `{ changeSet,
    summary, errors, totalErrors }`. Never writes to YouTube, but does mutate the local
    database, so — unlike the preview tool above — it IS gated by the same
    device-availability check as `channel_sync`/`apply`.
  - `batch_list` — `{ channelId }` → `{ batches: Batch[] }`
  - `batch_get` — `{ channelId, batchId }` → `{ batch, ledgerRows }`; verifies the batch belongs
    to `channelId` via `requireBatchForChannel` before returning anything (`AGENTS.md` §F).
    A ledger row `status` is one of `PENDING`, `AWAITING_EXECUTION`, `APPLYING`, `SUCCESS`, `FAILED`,
    `CONFLICT`, `UNKNOWN`, `ABORTED_SYSTEMIC`, `DRY_RUN_COMPLETE` or (since 2026-10-03, ADR 0016)
    `CANCELLED` — the operator stopped the batch before that video started; nothing was written for it.
    A cancelled batch ends `ABORTED`.

  Deliberately **not** included in this slice: any apply-class Change Set/Batch tool (creating,
  approving, or executing) — blocked on Gate B's live-write validation track
  (`docs/TECHNICAL_DEBT.md`), tracked separately and unaffected by this slice.
- Channel-sync tools (`BL-008`, `docs/roadmap/BACKLOG.md`) — closes the rest of RISK-04's MCP
  portion:
  - `channel_sync` — `{ channelId?, credentialRef? }` → `{ channel, videoCount, syncedAt, hiddenRemovedVideoIds, removedCheck }`
    (2026-10-14, additive: the ids this sync newly hid as no longer on YouTube; `removedCheck` is `"done"`,
    `"skipped_empty_list"` or `"skipped_not_owner"`). Hidden videos are left out of every video list.
    Reads from YouTube, writes to the local `channels`/`videos` tables only — never a YouTube
    write. **Mutating**: gated by the same device-availability check as `apply`/`playlist_create`
    (it mutates local state even though it never touches YouTube).
  - `channel_list` — `{ credentialRef? }` → `{ channels: SyncedChannel[] }`. Read-only. Since Agent API 4.34.0 (BL-287 stage 2, MCP)
    every synced channel carries `bound: true`; in a draft channel's session the list is the draft alone,
    `[{ channelId, title, bound: false, workspace: string | null }]` (no YouTube fields; `[]` once the draft is deleted or bound).
  - `channel_video_list` — `{ channelId, credentialRef? }` → `{ channelId, videos: SyncedVideo[] }`.
    Read-only. **Tags (FO-REQ-0056 part 2, Agent API 4.28.0 / Producer 1.30.0, additive):** every `SyncedVideo` has
    `tags: string[] | null` -- YouTube's `snippet.tags` as of the last `channel_sync`, in YouTube's order and spelling; `[]` when
    the video has none; `null` when this copy has not read them yet (rows synced before schema v125 `videos.tags_json`, until
    the next sync). `"tags"` is selectable in `fields` and is left out when `fields` does not name it. The sync already reads
    the `snippet` part, so tags cost no extra quota and no tool makes a YouTube call for them.
- AI Localization tools (BL-075/BL-078, `docs/roadmap/BACKLOG.md`) — wrap the exact same two
  service functions the Web UI's own `POST .../ai-localization/{generate,change-sets}` routes
  already call; no new validation/persistence logic. Neither accepts `credentialRef` (mirrors
  `changeset_list`/`changeset_get`'s own convention — always the active local auth context):
  - `ai_localization_generate` — `{ channelId, videoIds, targetLanguages, providerName?,
    connectionId?, editorialBrief? }` → `GenerationResult` (per-target proposals, errors,
    summary, `generationContext` provenance). **Persists nothing.** Omitting both
    `providerName`/`connectionId` uses the deterministic mock provider (no network call);
    `connectionId` makes a real outbound call to a configured AI Connection, capped at 50
    (video, language) targets per call, gated by its own internal device-availability check
    (RISK-30) rather than this tool's own mutation gate.
  - `ai_localization_create_change_set` — `{ channelId, proposals: ReviewedProposal[],
    provenance?, evidence?, rationale? }` → the created `ChangeSet` (`source: "ai_localization"`).
    **Persists** a new Change Set — mutates local state only, never YouTube, gated by the same
    device-availability check as `changeset_create_from_import`. Every resulting Change starts
    `approvalStatus: "pending"` — there is no code path, here or anywhere, that can mark an
    AI-authored proposal already-approved (`AGENTS.md` §G). `evidence`/`rationale` (Phase 7 slice
    F, owner spec §12/§13) are optional, caller-supplied, per-Change-Set (not per-proposal,
    `docs/TECHNICAL_DEBT.md` RISK-55) research citations/reasoning, never independently verified.
    This handler also SERVER-STAMPS `createdVia: "mcp"` and `agentApiVersion` on the resulting
    provenance record — see `agent_get_generation_provenance` below.

  Deliberately **not** included in this slice: `getEditorialProfile`/`saveEditorialProfile` (no
  MCP/CLI tool for either), and any approve/reject/apply path for a Change Set regardless of its
  source — same Gate-B-blocked gap RISK-04 already tracks. `getGenerationProvenance` WAS in this
  list until Phase 7 slice E added `agent_get_generation_provenance` (see the Agent Operations
  Interface tools below) — not an `ai_localization_*`-namespaced tool, but the same underlying
  function.
- Agent Operations Interface tools (Phase 7, `docs/AGENT_OPERATIONS_INTERFACE.md` §7 for current slice status):
  - `agent_get_capabilities` — `{}` (no parameters) → `SystemCapabilities` (product/agent-API
    version, implemented capabilities, data domains, the full permission vocabulary, what's
    actually granted today — `["READ","DRAFT","EXECUTE"]` since Agent API 4.0.0 (ADR 0048), never `APPROVE` — named future extension points, and the
    local schema version). Read-only, no channel scoping (instance-level information). Call this
    first, before assuming any other Agent Operations tool exists.
  - BL-178 additions (2026-10-12, additive, no version bump): `agent_get_channel_context` also returns `languageBaseline`
    (`{ defaultLanguage, defaultAudioLanguage }` or `null`) and `languageDeviations` (`[{ videoId, defaultLanguage,
    defaultAudioLanguage }]`: synced videos whose language fields differ from the baseline, case-insensitive; a Batch aligns
    such a video's `defaultLanguage` when it writes it, PROJECT_SPEC §14). `get_change_set` (Web and MCP) also returns
    `languageAlignments` `[{ videoId, from, to }]`.
  - BL-265 (2026-11-16, Agent API 4.22.0, additive; ADR 0072): `agent_get_publishing_calendar` packages (and the plan tools' slot
    packages) gain `warnings` -- codes that never block (`chapters_first_not_zero`, `chapters_too_few`, `chapter_too_short`,
    `test_thumbnail_*`); every other problem still makes a package `not_ready`. `owner_review_pending` / `owner_review_returned` now
    follow the package's VIDEO (the manifest's mp4 `sha256` + `sizeBytes` under its code): a re-package of only the texts, thumbnail or
    translations keeps the owner's approval.
  - BL-263 (2026-11-16, Agent API 4.21.0, additive; ADR 0071): video codes may be `S<n>` (a WWE Short) besides `V<n>` in
    `agent_video_list` (state `recoded` + `recodedTo`, `series`), `agent_video_get_cost` and the publishing calendar. `agent_video_create`
    still gives only the next V (a given `video` is refused `validation_failed`, `s_codes_factory_only`).
  - BL-256 (2026-11-16, Agent API 4.20.0, additive): `agent_publishing_plan_get` / `_list` -- a plan's and a slot's `updatedBy` may
    be `owner` (he moved the slot's day or time in the Web UI). His move revokes his approval of the old time, so an agent saving the
    old time back never restores it; he may approve the new time in the same step.
  - BL-257 (2026-11-15, Agent API 4.19.0, additive; ADR 0070): `agent_get_publishing_calendar` package problems gain
    `owner_review_pending` (the channel's owner reviews its final packages in the Web UI and has not approved this manifest version)
    and `owner_review_returned` (he returned it -- re-package with his change); such a package is `not_ready`. The calendar carries
    codes only; his comment is in the plan tools' slot `package.reviewComment` and the Producer's Inbox file. No agent tool decides or switches the review.
  - BL-291 (2026-12-06, Agent API 4.35.0, additive; FO-REQ-0067, ADR 0057 amendment 3): `agent_speech_create_job` gains `timestamps?`
    as `factory_speech_create_job` 1.60.0 (ElevenLabs only): the take's per-character timing saved next to it as
    `take-1.<ext>.alignment.json`, named by the job's output (`alignmentPath`).
  - BL-291 fix (2026-12-07, Agent API 4.36.0, additive; ADR 0057 amendment 3 note): as `factory_speech_create_job` 1.61.0 -- a timed take
    with usable audio is saved even when its timing is unusable or its sidecar cannot be written (owner TG 5457); its output then has
    `alignmentPath` / `alignmentLocalPath` null and `alignmentError` (why); a broken `normalized_alignment` alone keeps the sidecar
    with `alignmentError` beside `alignmentPath`.
  - BL-299 (2026-12-12, Agent API 4.37.0, additive; FO-REQ-0071): `agent_gemini_create_job` takes `gemini-nano-banana-3` with the
    image options of `factory_gemini_create_job` 1.62.0 (`task`, `background`, `mimeType`, `thinkingLevel`, a mask edit, 8K, the
    ratios 1:4 4:1 1:8 8:1; an upscale takes no `prompt` and no `aspectRatio`; on every other model and task a missing one stays
    `validation_failed` as in 4.36.0); outputs gain `part`.
  - BL-250 (2026-11-14, Agent API 4.18.0, additive; ADR 0057 amendment 1): `agent_speech_get_status` gains `elevenlabs.accountLimit`
    and `monthlyLimit` as `factory_speech_get_status` 1.44.0; a per_month `elevenlabs_limit_exceeded` adds `source` and `resetAt`.
  - BL-236 (2026-10-29, Agent API 4.14.0, additive; FO-REQ-0050, ADR 0057): `agent_speech_get_status` (READ), `agent_speech_create_job`
    (EXECUTE, domain `channel_production`, capability `channel_production.speech_jobs`; a dry run is free and not logged),
    `agent_speech_get_job` (READ) and `agent_voice_list` (READ) -- the factory tools above for the bound channel only (another channel
    → `CHANNEL_NOT_ACTIVE`; another channel's job id → `gemini_job_not_found`; a reused requestId never names another channel's job),
    within each provider's owner switch and limits. No agent tool designs, picks, renames or archives a voice.
  - BL-235 (2026-10-29, Agent API 4.13.0, additive; owner msgs 3806/3807): `agent_publishing_coverage` (READ, domain
    `channel_production`, capability `channel_production.read_publishing_coverage`) -- `factory_publishing_coverage` (Factory API
    1.39.0, below) for the bound channel only (another channel or none named → `CHANNEL_NOT_ACTIVE`, before any read).
    `agent_get_publishing_calendar` gives the same answer (Producer API 1.13.0 for its copy): `coverage.due` = fewer than
    `thresholdDays` (7) covered days in a row from today in the channel's zone, plus `coverage.coveredDaysInARow`; `gapDates` = the
    next 14 days (channel's dates, `gapDatesTimeZone`) whose status is not `covered`, plus `missingTranslationDates`; entries may be
    kind `published_pending` (publishAt passed < 24 h ago, copy still private). If the coverage read fails: the older rule (latest
    scheduled time within 7 days; `gapDates` UTC days, `gapDatesTimeZone: "UTC"`, `missingTranslationDates: null`).
  - BL-234 (2026-10-29, Agent API 4.12.0, additive): `agent_live_get_status` gains `sources`, as `factory_live_get_status`
    (Factory API 1.38.0, below). Switching the source and choosing segments stay the owner's, in the app (no tool).
  - BL-233 (2026-10-29, Agent API 4.11.0, additive): `agent_live_get_status` gains `encoders` and `upload`, as
    `factory_live_get_status` (Factory API 1.37.0, below).
  - BL-232 (2026-10-29, Agent API 4.10.0, additive): `agent_localization_propose_language_move` (DRAFT) -- input
    `{ channelId, fromLanguage, toLanguage, videoIds? }` (strict; `toLanguage` from YouTube's supported list, `fromLanguage` ≠
    `toLanguage` case-insensitively). Creates one draft source `deletion` Change Set on the caller's own channel: per video with
    `fromLanguage`, a `delete` pair for it and an `add` pair for `toLanguage` carrying the synced text byte-for-byte. Output
    `{ changeSet | null, fromLanguage, toLanguage, movedVideoIds, targetAlreadyPresent: [{ videoId, from, to }],
    skippedOwnLanguageVideoIds, skippedEmptyTextVideoIds, notCarryingSourceVideoIds }` (`skippedEmptyTextVideoIds`: empty `from`
    title -- an empty description is moved as `""`; `notCarryingSourceVideoIds`: only with `videoIds`, named videos without
    `fromLanguage`). A video that already has `toLanguage` keeps it (only `fromLanguage` is deleted; that delete becomes a CONFLICT
    at write time if `toLanguage` holds no title any more). Never approves or writes; the owner approves and sends. As for every
    Batch write, a video whose own language differs from the channel's language baseline is also aligned to the baseline in the
    same `videos.update` (PROJECT_SPEC §14, FO-REQ-0022); `get_change_set`'s `languageAlignments` lists such videos before approval.
    The Web UI equivalent is `POST /api/channels/[channelId]/localizations/languages/[language]/propose-move` (`{ toLanguage }`).
    New error code `send_unpaired_language_move` (409): a send (or a manual Batches selection) that would carry only one half of a
    move (the delete without the add, or the add without the delete), unless the other half is already on YouTube.
  - BL-229 part B (2026-10-27, Agent API 4.9.0, additive): `agent_plan_create` / `_import` / `_update` take the plan's
    `reviewForm` and the waves' `genre` / `reviewForm`, and `owner_verdict` events (`agent_plan_get`) carry `answers`, as the
    `factory_plan_*` tools (Factory API 1.35.0; contract in `docs/roadmap/plans/MUSIC_LIBRARY_PLAN.md` §3).
  - BL-227 (2026-10-26, Agent API 4.8.0, additive): `ai_localization_create_change_set` proposals take an optional `note`
    (1-1000 characters), shown on the review screen; `agent_localization_report_checks` -- a check report on a change set of the
    worker's own channel, as `factory_localization_report_checks` (below).
  - BL-226 (2026-10-26, additive, no version bump): `get_change_set` (Web and MCP) also returns `untitledTranslations`
    `[{ videoId, language }]` -- translations the set would leave without a title (every change not rejected and valid, against
    the synced copy); YouTube refuses the whole video then.
  - BL-178 part C (2026-10-13, additive, no version bump): `agent_get_channel_context` also returns `missingTranslations`
    `{ videoCount, byLanguage, videos: [{ videoId, missingLanguages }] }` -- public or scheduled videos lacking a tracked
    language (no title, or no description where the original has one), measured against the channel's language.
  - `agent_get_channel_context` — `{ channelId }` → `ChannelContext` (title, `lastSyncedAt`
    — `null` if never synced, never fabricated — synced video count, the channel's editorial
    profile or `null` if none was ever saved, and its explicitly tracked languages). Requires
    `channelId` to be the caller's currently-active channel (checked explicitly by the MCP/CLI
    layer, same convention as `ai_localization_*` above — the service function itself does no
    such check). Local read only.
  - `agent_get_video_context` — `{ channelId, videoId, include? }` → `VideoContext`, section-
    selectable: `"metadata"` (title, description, publish date, privacy status, default
    language, last sync time, `durationSeconds`, `liveBroadcastContent`, and since Agent API 4.28.0 / Producer 1.30.0
    `tags` -- the same value as `channel_video_list`'s `tags`: `[]` none, `null` not read yet) and/or `"localizations"` (every existing per-language
    title/description already synced locally). Omitting `include` returns both sections; an
    omitted section is left entirely absent from the response (`undefined`), not an empty
    placeholder, for token efficiency. Requires `channelId` to be the caller's active channel and
    `videoId` to actually belong to it (`DATA_NOT_SYNCED` otherwise — protects against a
    cross-channel `videoId` or a typo). Local read only.

  - `agent_query_channel_analytics` — `{ channelId, startDate, endDate, credentialRef? }` →
    `ChannelAnalyticsContext` (daily rows, current-/previous-period totals, `metricDefinitions`,
    `period`, `freshness`, and, additively from Phase 13, `viewCountingChangeInComparison: boolean` -- true when the two periods straddle YouTube's 2026-08-27 view-counting change, so the totals are not like-for-like). Wraps `analytics_overview` unchanged — a **live** Analytics API read
    that counts against that API's quota. Requires `channelId` to be the caller's active channel
    (checked internally by the wrapped `analyticsCore` call, not a second check in this module).
    **Content format (BL-282, Agent API 4.32.0 / Producer 1.40.0, additive):** optional `contentFormat` (`shorts` | `live` | `regular` |
    `unknown`) answers that format only (daily, buckets, totals; `byFormat: null`), from the stored per-format channel days or one live
    `day,creatorContentType` read; `content_format_unavailable` (409) when the period has no per-format data. Without it the answer adds
    `totalsScope: "all_formats"`, `byFormat: { shorts|live|regular|unknown: { currentTotals, previousTotals|null } } | null`,
    `formatCoverage: { status: ok|unavailable, reason: not_collected|partially_collected|query_failed|null, source, coveredRanges }` and
    `unknownFormatVideos`. The same release adds `contentFormat` (null = unknown) to `channel_video_list` rows (and `fields`),
    `agent_get_video_context` metadata, `agent_get_video_milestones` rows, `agent_query_video_analytics` rows and the `videos` of the three
    stored-data reads; `contentFormat` filter + `byFormat` + `unknownFormatVideos` on `agent_query_channel_reach`,
    `agent_get_reporting_traffic_sources` and `agent_query_video_analytics` (`docs/roadmap/plans/ANALYTICS_BY_FORMAT_PLAN.md`).
    With `contentFormat`, the stored per-format days answer when they cover the period, otherwise ONE live `day,creatorContentType` read
    (also without `refresh`); a live read refused because reads are off or the quota is spent fails with `analytics_reads_disabled` /
    `youtube_quota_exceeded` (without a filter: `formatCoverage.errorCode`). Every filtered answer's `unknownFormatVideos` is counted
    before the filter; the channel-level count holds only videos that can be labelled (public/unlisted, not upcoming, not removed).
    **Stage 2 (same versions, released together):** `producer_portfolio_overview` rows add `byFormat` { shorts|live|regular|unknown:
    { views, watchMinutes, subscribersGained, subscribersLost, impressions, ctr, uploads } } | null, `formatCoverage` { daysInRange,
    daysCovered, coveredRanges } | null and `unknownFormatVideos`; `producer_upload_milestones` takes an optional `contentFormat`, each
    upload carries `contentFormat`, each channel `byFormat` { videos, milestones: [{ milestoneDays, collected, views,
    estimatedMinutesWatched }] } (sums of collected windows) and `unknownFormatVideos`; `agent_get_video_milestones` the same filter,
    `byFormat` and `unknownFormatVideos`; `agent_find_comparable_videos` defaults to the anchor's format (`contentFormat` overrides; an
    unknown anchor: `formatApplied: null` + `warnings`) and adds `contentFormat` on anchor and candidates, `formatSource`, `byFormat`
    { candidates }, `unknownFormatVideos`, `excludedForMissingData.format`; new weekly reports (`analytics_weekly_report_get` / `_list`)
    add `byFormat` { syncedVideoTotals, previousWeekTotals, channelTotals|null, previousWeekChannelTotals|null, topContent } and
    `unknownFormatVideos` (older reports unchanged, without them); `agent_get_stored_breakdowns` / `_search_terms` / `_suggested_sources`
    with `videoIds` take `contentFormat` and add `byFormat` (videos and summed rows per format) and `unknownFormatVideos`; their channel
    form answers `byFormat: null`, `byFormatReason: "not_collected_per_format"` and refuses `contentFormat` (validation).
  - `agent_get_video_milestones` (BL-166, Agent API 3.9.0, `docs/roadmap/plans/VIDEO_MILESTONES_PLAN.md`) — `{ channelId, videoIds? (1-50),
    milestone? (7 | 28), credentialRef? }` → `{ channelId, milestones: [{ videoId, milestoneDays, windowStart, windowEnd, status
    (collected | retry | failed), attempts, lastError, collectedAt, durationSeconds, totals: { views, estimatedMinutesWatched,
    averageViewDuration, averageViewPercentage }, retention: [{ elapsedVideoTimeRatio, audienceWatchRatio, relativeRetentionPerformance }]
    }] }`. The stored day-7 / day-28 milestones of the channel's own videos: window
    = Pacific publish date .. +6 / +27; collected with the Analytics collection once 3 days have passed after the window, at most 25 per channel
    per run, failed after 3 attempts. Values as YouTube returned them (null / `[]` when it returned none); nothing is computed from the curve.
    Only public videos have milestones (a private or scheduled video's `publishedAt` is its upload time). Milestones not yet due or not yet
    attempted, or collected for a window the video no longer has, are not listed; a video of another channel is not listed. Local read only.
  - `agent_get_stored_breakdowns` (BL-168, Agent API 3.10.0, `docs/roadmap/plans/VIDEO_BREAKDOWNS_PLAN.md`) — `{ channelId, videoIds?
    (1-20), startDate, endDate (YYYY-MM-DD, at most 92 days), groupBy? ("total" default | "day"), credentialRef? }` → `{ channelId,
    startDate, endDate, groupBy, channel? | videos? }`. Without `videoIds`: `channel: Subject`; with them: `videos: [{ videoId, publishedAt,
    window: { start, end }, ...Subject }]`, where `Subject = { coverage: { from, through, collectedAt } | null, status (collected | retry |
    failed | not_collected), lastError, trafficSources: Row[], devices: Row[] }` and `Row = { day? (groupBy day only), value (raw
    insightTrafficSourceType / deviceType), label, views, estimatedMinutesWatched }`. Stored per day as YouTube returned them: each public
    video's first 90 days (Pacific publish date .. +89) and the channel from 90 days before its first collection on; `total` sums each value
    over the requested days within the coverage, most views first. Collected once a day with the Analytics collection (latest day =
    yesterday; each read starts 6 days before its first new day; at most 100 subjects per channel per run, the channel first, then the
    least recently read videos; a video is failed after 3 attempts, the channel is never given up). A video of another channel, or one
    that is private, scheduled or never synced, is not listed. Local read only (`agent_query_channel_breakdown` answers trafficSources/deviceType from these same stored days when they cover the period, live otherwise -- BL-197).
  - `agent_get_video_comments` (BL-171, Agent API 3.13.0, `docs/roadmap/plans/VIDEO_COMMENTS_PLAN.md`) — `{ channelId, videoIds (1-20),
    limit? (1-100, default 20), credentialRef? }` → `{ channelId, videos: [{ videoId, title, commentCountAtRead, status (collected |
    disabled | retry | failed | not_collected), readAt, lastError, comments: [{ commentId, text, likeCount, publishedAt, updatedAt,
    replyCount, byChannelOwner }] }] }`, newest comments first. The newest top-level comments (plain text) of the channel's own videos, no
    author data. Read once a Pacific day per channel with the dashboard's collection: the non-private videos' comment counts (1 unit per 50),
    then a video with comments when its count changed or weekly (`disabled`/`failed` only on a new count), the 100 newest; at most 50 videos
    per run. Kept at most 30 days (III.E.4.c, the retention job deletes older rows). A video of another channel is not listed. Local read
    only.
  - `agent_get_experiment_results` (BL-170, Agent API 3.12.0, `docs/roadmap/plans/EXPERIMENT_ARMS_PLAN.md`) — `{ channelId, experimentId,
    credentialRef? }` → `{ channelId, experiment: { experimentId, hypothesisId, status, treatment, controlBaseline, successCriteria,
    stoppingCriteria, plannedDuration }, reachState, reachError, arms: [{ arm, videos: Video[] }] }`.
    - `Video = { videoId, linkedAt, linkedBy, linkedVia, title (null when no longer synced), publishedAt, durationSeconds, published
      (false while private, unlisted, scheduled or no longer synced: no milestones), breakdownCoverage { from, through } | null,
      milestones: Milestone[] }`.
    - `Milestone = { milestoneDays (7 | 28), windowStart, windowEnd, status (collected | retry | failed | due | not_due, as in
      producer_upload_milestones), collectedAt, totals (views, estimatedMinutesWatched, averageViewDuration, averageViewPercentage;
      null unless collected), reach { daysWithData, impressions, ctr } (Reach over the window; nulls with 0 days), trafficSources,
      devices }`, the last two `[{ value, label, views, estimatedMinutesWatched }]` summed over the window from the stored daily rows.
    - Each video's own stored values grouped by arm; no per-arm average, sum or comparison. The retention curve is in
      `agent_get_video_milestones`, the search terms in `agent_get_stored_search_terms`. In an agent's scope another channel's
      experiment is `CHANNEL_NOT_ACTIVE` (the decision engine's check), an unknown one `EXPERIMENT_NOT_FOUND`. Local read only.
  - `agent_get_stored_search_terms` (BL-169, Agent API 3.11.0, `docs/roadmap/plans/VIDEO_SEARCH_TERMS_PLAN.md`) — two forms that do not
    mix:
    - **Videos:** `{ channelId, videoIds (1-20), credentialRef? }` → `{ channelId, videos: [{ videoId, publishedAt, window: { start, end },
      coverage: { from, through, collectedAt } | null, status (collected | retry | failed | not_collected), lastError, terms: Term[] }] }`.
      Each video's terms over its first 90 days so far (`coverage.from` = Pacific publish date .. `coverage.through`). Read once the video
      has 7 days, then every 7 days while its 90 days run, and once more on or after window end + 7; each read replaces the video's terms.
    - **Channel weeks:** `{ channelId, startDate, endDate (YYYY-MM-DD, at most 92 days), groupBy? ("total" default | "week"), credentialRef?
      }` → `{ channelId, startDate, endDate, groupBy, weeks: [{ weekStart, weekEnd, status, collectedAt, lastError, terms? (groupBy week)
      }], terms? (groupBy total) }`. The complete Monday-Sunday weeks (Pacific dates) lying fully inside the range, oldest first; `total`
      sums each term over the weeks that were read (a sum of weekly top-25 lists). The last 13 complete weeks are read, each once complete
      and once more on or after its Sunday + 7; an older week never read stays `not_collected`.
    - `Term = { term, views, estimatedMinutesWatched }`, `insightTrafficSourceDetail` of `YT_SEARCH`, top 25 by views, as YouTube returned
      them, most views first. YouTube gives only a total over a range, never per day, and names a term for only part of the search views
      (the search total is the `YT_SEARCH` row of `agent_get_stored_breakdowns`). Collected with the Analytics collection, at most 100
      queries per channel per run (the weeks first, then the least recently read videos; a week getting no answer ends only the weeks of
      that run); failed after 3 attempts. A video of another channel, or one that is private, unlisted, scheduled or never synced, is not
      listed. Local read only.
  - `agent_get_stored_suggested_sources` (BL-191, Agent API 3.18.0, `docs/roadmap/plans/SUGGESTED_SOURCES_PLAN.md`) — the same two forms,
    schedule, statuses and errors as `agent_get_stored_search_terms`, for the traffic source `RELATED_VIDEO` ("Suggested videos"):
    - **Videos:** `{ channelId, videoIds (1-20), credentialRef? }` → `{ channelId, videos: [{ videoId, publishedAt, window, coverage, status,
      lastError, sources: Source[] }] }`. **Channel weeks:** `{ channelId, startDate, endDate (at most 92 days), groupBy?, credentialRef? }` →
      `{ channelId, startDate, endDate, groupBy, weeks: [{ weekStart, weekEnd, status, collectedAt, lastError, sources? (groupBy week) }],
      sources? (groupBy total) }`.
    - `Source = { videoId, views, estimatedMinutesWatched, source: "ours" | "external", title, channelId, channelTitle }`, the suggesting
      video, top 25 by views per query, most views first. `ours` = a synced video of any channel connected on this computer (title and
      channel from its own data), decided at read time; `external` = anything else, with title and channel from `videos.list` when looked up
      in the last 30 days, else `null`. The lists are partial; the suggested-views total is the `RELATED_VIDEO` row of
      `agent_get_stored_breakdowns`. Local read only.
  - `agent_query_channel_reach` — `{ channelId, startDate, endDate, credentialRef? }` →
    `{ channelId, state, jobCreatedAt, coverage, startDate, endDate, daily, videos, totals }`
    (BL-114, ADR 0014). Thumbnail impressions and click-through rate from the YouTube Reporting API
    Reach report that the app downloads and stores locally -- a **local read**, no live YouTube
    call (these two metrics are not available from the Analytics API, so they are not in
    `agent_query_channel_analytics`). `state` is `no_job`, `waiting_for_first_report` (a job exists
    but YouTube has delivered no file yet, up to ~48 h -- **not** zero impressions) or `ready`.
    Days without data are absent, never zero-filled. `daily` and `videos` (top 50 by impressions,
    keyed by canonical `videoId`) are raw FACT values; `totals` are DERIVED, with the CTR
    **impressions-weighted** (never an average of per-row CTRs); a `ctr` of `null` means the report
    left it empty. `coverage` (`firstDate`/`lastDate`/`importedFiles`) shows which days exist. The
    app's server refreshes the data once a day (06:00 UTC, one retry at 18:00 UTC when no new day
    came; BL-288 — before, when the dashboard was opened); an agent cannot trigger the sync. Requires `channelId` to be the caller's active channel (checked inside the
    service, before any data is read). Maximum range 400 days.
  - `agent_query_video_analytics` — `{ channelId, videoId?, startDate?, endDate?, metricNames?,
    credentialRef? }` → `VideoAnalyticsContext` (raw already-collected rows, `metricDefinitions`,
    `period`/`filters` echoed back, `freshness`). Wraps `analytics_list` unchanged — a local read
    only. Omitting `metricNames` describes every metric this instance actually collects, never an
    invented one.
  - `agent_list_assets` — `{ channelId, videoId?, assetType? }` → `{ assets: CreativeAsset[] }`.
    Local read only over the new asset catalog — never reads/fetches the actual file behind
    `referenceValue`. Requires `channelId` to be the caller's active channel.
  - `agent_get_asset_context` — `{ channelId, assetId }` → `CreativeAsset`. Same channel-scoping
    as `agent_list_assets`; `ASSET_NOT_AVAILABLE` for a nonexistent id or one belonging to another
    channel (never distinguishable). In this slice (D) there is still no agent-callable way to add
    an asset directly — the catalog is populated only via the `asset register` CLI command. Slice
    G2 (below) later adds an agent-callable way to register an asset, but only indirectly, tied to
    a Content Proposal, and only for `referenceKind: url|external_artifact_id` — never
    `local_path`, which remains reachable only via `asset register`.
  - `agent_get_generation_provenance` — `{ channelId, changeSetId }` → `{ provenance:
    StoredGenerationProvenance | null }`. Wraps the pre-existing `ai-localization` provenance
    record (previously only reachable via its own HTTP route, no MCP/CLI tool) — same
    channel-scoping as `agent_get_asset_context`; `{ provenance: null }`, never an error, for a
    Change Set with none recorded. `profileVersion`/`effectiveContext`/`evidence`/`rationale` were
    supplied by whoever created the Change Set, not independently attested by this server.
    `createdVia`/`agentApiVersion` (Phase 7 slice F, owner spec §22) ARE server-stamped, never
    caller-supplied — `createdVia: "mcp"` with the real `agentApiVersion` for a Change Set created
    through this MCP surface, `"cli"`/`null` for the CLI, `"web_ui"`/`null` for the Web UI's own
    "Generate with AI", and `null`/`null` for a row created before this field existed
    (`docs/TECHNICAL_DEBT.md` RISK-54, RESOLVED).
  - `agent_create_content_proposal` (Phase 7 slice G, owner spec §18) — `{ channelId, objective?,
    topicConcept?, rationale?, evidence?, brief?, referenceVideoIds?, referenceAssetIds? }` →
    `ContentProposal`. **Persists** a new, write-once proposal row — no update, no approval
    workflow (the owner spec describes none for this domain; a proposal is a DRAFT object, full
    stop). `referenceVideoIds`/`referenceAssetIds` are each validated to actually belong to
    `channelId`. `createdVia`/`agentApiVersion` are SERVER-STAMPED (`"mcp"` + the real
    `AGENT_API_VERSION`), never taken from the request body. Mutates local state only, gated by
    the same device-availability check as `ai_localization_create_change_set`.
  - `agent_get_content_proposal` — `{ channelId, proposalId }` → `ContentProposal`. Same
    channel-scoping as `agent_get_asset_context`; `CONTENT_PROPOSAL_NOT_AVAILABLE` for a
    nonexistent id or one belonging to another channel (never distinguishable).
  - `agent_list_content_proposals` — `{ channelId }` → `{ proposals: ContentProposal[] }`. Local
    read only, newest first.
  - `agent_register_external_artifact` (Phase 7 slice G2, owner spec §19) — `{ channelId,
    proposalId, assetType, referenceKind, referenceValue, title?, description?, linkedVideoId?,
    provenance? }` → `ProposalArtifactLink`. **Persists** a new asset row (via `asset-catalog`'s
    own `registerAsset`, never a second, parallel asset-insert path) plus a new link row against
    an existing, channel-owned proposal. `referenceKind` accepts only `url`/`external_artifact_id`
    here — never `local_path` (owner spec §17: the agent must receive only explicitly
    cataloged/authorized assets; an agent that could register its own `local_path` would be
    self-authorizing filesystem access). `url` is structurally validated as an actual http(s) URL,
    not merely labeled (RISK-58, `docs/TECHNICAL_DEBT.md`); `external_artifact_id` remains an
    intentionally opaque, unvalidated identifier never resolved by this application.
    `createdVia`/`agentApiVersion` are SERVER-STAMPED (`"mcp"`
    + the real `AGENT_API_VERSION`), never taken from the request body. Mutates local state, gated
    by the same device-availability check as `agent_create_content_proposal`.
  - `agent_list_proposal_artifacts` — `{ channelId, proposalId }` → `{ artifacts:
    ProposalArtifactLink[] }`. Same channel-scoping as `agent_get_content_proposal`; local read
    only, hydrates each link with its full `CreativeAsset` and silently drops a link whose asset is
    somehow missing rather than fabricating one.
  - `agent_list_operations_files` *(operator-only since Phase 12, D2)* (Phase 7 slice I, owner spec §3/§30) — `{}` →
    `{ configured: false } | { configured: true, files: OperationsWorkspaceFileEntry[], truncated:
    boolean }`. NOT channel-scoped (one global, operator-configured path) — no `channelId`, no
    `assertActiveChannel` check, like `agent_get_capabilities`. Lists files/folders under the
    operator-configured operations-workspace directory; `.md`/`.txt`/`.json`/`.yaml`/`.yml` files
    only, dotfiles/dot-directories always excluded, depth/file-count capped. The path itself can
    only be set through the Web UI's Settings tab — no MCP tool or CLI command can set it.
  - `agent_get_operations_file` *(operator-only since Phase 12, D2)* — `{ path }` → `{ configured: false } | { configured: true, path,
    content: string, truncated: boolean }`. Same non-channel-scoped note as
    `agent_list_operations_files`. A `path` that escapes the configured directory (`..` segments,
    an absolute path, or a symlink resolving outside it, including into this app's own app-data
    directory) gets the same `OPERATIONS_FILE_NOT_AVAILABLE` error as a genuinely nonexistent
    file, never distinguishable. Content capped at 200,000 bytes.
  - `agent_find_comparable_videos` (Phase 7 slice K, owner spec §10) — `{ channelId,
    anchorVideoId, credentialRef?, publicationWindowDays?, durationToleranceSeconds?,
    performanceMetric?, performanceThreshold?, sort, limit? }` → `{ anchorVideoId, anchor,
    performanceAlignment, candidates: ComparableVideoCandidate[], excludedForMissingData: {
    duration, performance }, truncated, metricDefinitions, freshness }`. `anchor` carries the
    anchor video's own title/publishedAt/durationSeconds/performanceMetricValue and
    `performanceAlignment` (`{ metricName, dayOffset } | null`) names the exact day-since-publish
    every candidate's (and the anchor's own) `performanceMetricValue` was evaluated at.
    `metricDefinitions`/`freshness` mirror `agent_query_video_analytics`'s own enrichment (owner
    spec §9) — both `null` unless `performanceMetric` was requested. Same channel-scoping as
    `agent_list_assets`, except this tool deliberately lets an explicitly caller-supplied
    `credentialRef` govern which identity's active channel is checked (same convention
    `agent_query_channel_analytics`/`agent_query_video_analytics` already use), not just forwarding
    it downstream. Local
    reads only — never a live YouTube call; the performance-metric path reuses the same
    age-alignment logic as `agent_query_video_analytics`/`analytics_comparable_age`, never a second
    implementation. `anchorVideoId` not belonging to (or not found on) `channelId` fails with
    `DATA_NOT_SYNCED` (the same code `agent_get_video_context` already uses for this shape of
    not-found). Does **not** support "same content family," "similar target audience," or "similar
    metadata pattern" matching — no data source for any of those exists in this application, and
    this capability never approximates them. `sharedTitleTokens` on each candidate is a literal
    lowercase word-overlap set, never topic/semantic similarity, never an embedding model (owner
    spec §10 explicitly rules out embeddings for a first implementation).
    `credentialRef` is optional — if omitted, it is resolved automatically to the caller's own
    active identity (the same resolution every other channel-scoped tool already performs for its
    `assertActiveChannel` check) and is only actually used, internally, when `performanceMetric` is
    requested. Videos missing the data a requested duration/performance filter needs are counted in
    `excludedForMissingData`, never silently coerced to a fabricated `0` or dropped without being
    counted.
  - `agent_list_asset_performance` (Phase 7 slice L, owner spec §16) — `{ channelId, assetType?,
    credentialRef?, performanceMetric?, performanceDayOffset?, sort?, limit? }` → `{ assets:
    AssetPerformanceEntry[], performanceAlignment, excludedForMissingLink: { unlinked,
    linkedVideoNotOnChannel }, truncated, metricDefinitions, freshness }`. Joins the existing asset
    catalog (`linkedVideoId`) against each linked video's own already-collected performance data --
    local reads only, never a live YouTube call. Each `AssetPerformanceEntry.linkedVideo` always
    carries LIFETIME totals (`lifetimeViewCount`/`lifetimeLikeCount`/`lifetimeCommentCount`/
    `durationSeconds`, plus `lifetimeCountersAsOf` — when the channel sync last refreshed them, NOT
    when analytics were collected) and an OPTIONAL `ageAlignedPerformanceValue`, computed only when
    `performanceMetric`+`performanceDayOffset` are BOTH given (enforced by the schema itself) --
    `performanceDayOffset` is ALWAYS caller-supplied, NEVER derived from wall-clock "now" (the exact
    mistake independent review found and fixed in slice K, round 1). A video with real data at
    later days but no day-0 coverage (published before regular collection began for its channel)
    correctly reports `null` here while its row and lifetime counters stay intact — this is a JOIN,
    not a filter, so a null performance value never excludes a row. `sort: "lifetimeViewCount"`
    ranks by a NON-age-fair total that structurally favors older videos — never itself a "performed
    better" signal. `excludedForMissingLink` has only two reasons, not three: `unlinked` and
    `linkedVideoNotOnChannel` — a channel-scoped video read cannot structurally distinguish "never
    synced" from "belongs to a different channel," and asset registration itself already validates
    `linkedVideoId` against the same channel at write time, so a genuine cross-channel link should
    not normally occur. `limit` above the maximum is silently clamped, never rejected (the exact
    mistake independent review found and fixed in slice K, round 3). `credentialRef` is optional —
    if omitted, resolved automatically to the caller's own active identity, only actually used when
    `performanceMetric` is requested. Does **not** support thumbnail-CTR/impressions-based questions
    (this application's own analytics collection never fetches YouTube's impressions/CTR metrics at
    all, never approximated via card/annotation click-through metrics), `metadata/version` linkage
    (`linkedVideoId` has no time range and is never independently verified), `experiment/outcome`
    linkage (Phase 10, doesn't exist yet), or Content Proposal reference associations
    (`content_proposal_artifacts` — a structurally different, draft/unactioned relationship, never
    conflated with actual asset usage). Requires `channelId` to be the caller's currently-active
    channel.

  `get_capabilities` also now registers several already-existing, already-implemented tools it
  previously omitted (`channel_list`, `channel_video_list`, `ai_localization_generate`,
  `ai_localization_create_change_set`, and four more `analytics_*` tools, including
  `analytics_comparable_age`) so its own capability list is honest about everything actually
  reachable today, not just what this module itself implements — an agent CAN already compare
  videos or create a localization draft/proposal today, just through those pre-existing tools
  rather than a dedicated `agent-operations`-specific wrapper for either. Content Proposal
  creation/read (Phase 7 slice G1) is now reachable via `agent_create_content_proposal`/
  `agent_get_content_proposal`/`agent_list_content_proposals` above, and external-artifact
  registration (owner spec §19, slice G2) via `agent_register_external_artifact`/
  `agent_list_proposal_artifacts` above. Deliberately **not** reachable through ANY tool yet:
  experiment history (owner spec §20, deferred to Phase 10) — that remains genuinely
  unimplemented, later work outside this phase.
- Analytics read tools (`docs/roadmap/BACKLOG.md`, "machine-readable analytics for operational
  agents to consume" — `docs/roadmap/FUTURE_PHASES.md` §4 / `docs/PROJECT_SPEC.md` §33):
  - `analytics_list` — `{ channelId, startDate?, endDate?, videoId?, metricNames?, credentialRef? }`
    → `{ channelId, rows: StoredVideoMetricRow[] }`. Local read only (never a live YouTube call) —
    every filter is optional; omitting all of them returns every collected row for the channel.
  - `analytics_overview` — `{ channelId, startDate, endDate, credentialRef? }` → channel-level
    daily series plus current/previous-period totals, the same shape `GET .../analytics/overview`
    returns. **A live Analytics API read** (counts against that quota, unlike `analytics_list`) —
    its own totals lag YouTube Studio's displayed numbers by 1-2 days, see
    `docs/ARCHITECTURE.md` §14.8.
  - `analytics_data_quality` — `{ channelId, startDate, endDate, credentialRef? }` → which dates
    in the range were actually covered by a collection run vs. never collected vs. too recent for
    the API to have reported yet, plus which videos had a recorded collection failure. Local read
    only (reads `analytics_collection_runs`, never calls YouTube) — see
    `docs/ARCHITECTURE.md` §14.9. BL-181 (2026-10-13, additive): also `newestReturned { videoDate, channelDate, ranAt } | null`
    -- the newest dates the Analytics API has returned to this computer (the maximum over its runs; `ranAt` = when the newest video
    date first came back; a date after `videoDate` was not reported to this computer yet); a collection's result also carries `newestVideoDate` /
    `newestChannelDate`. BL-181 stage 1 (additive): `returnLag: [{ date, videoFirstReturnedAt, videoLagHours, channelFirstReturnedAt,
    channelLagHours }]`, newest first -- per date of the range, the first collection run on this computer that asked for it and got it
    back after an earlier run had asked and not got it, and the hours after its Pacific day ended (an upper bound; a date without
    that proof is left out). ARCHITECTURE §14.13.1. BL-245 (2026-11-06, no shape change): the channel columns also count this
    computer's hourly freshness probes (`analytics_freshness_probes`), so they are known to within an hour; the video columns still
    come from the collection runs; `newestReturned` stays over the collection runs only.
  - `agent_get_reporting_status` (BL-181, Agent API 3.14.0, capability `analytics.query_reporting_status`, READ, channel-scoped) —
    `{ channelId, credentialRef? }` → Reach's status block (`job`, `firstFileExpectedBy`, `firstFileOverdue`, `lastAttempt`,
    `nextAutoCheckAt`, `importedFiles`, `files[]` with `lagHours` = createTime − endTime, `firstFileLag[{ date, createTime, lagHours }]`)
    plus `otherReports[]` for `channel_basic_a3` and `channel_traffic_source_a3` (`reportTypeId`, `job`, `lastAttempt`,
    `importedFiles`, `files`, `firstFileLag`). A local read, never a Google call. `GET /api/channels/[id]/reach/status` returns the
    same fields. BL-288 (no field removed or renamed): `nextAutoCheckAt` is when the server's daily job next looks at Reach (06:00
    UTC, the 18:00 UTC retry when no new day came, or now when a slot is unserved) and is always set; each `lastAttempt.failures[]`
    entry may carry `attempts` (failed parses), `createTime`, `parseVersion` and `givenUp: true` (no longer downloaded
    automatically after 3 failed parses).
  - `agent_get_reporting_traffic_sources` (BL-181, owner msg 2702, Agent API 3.15.0, capability
    `analytics.query_reporting_traffic_sources`, READ, channel-scoped) — `{ channelId, startDate, endDate, videoId?, groupBy?:
    "video_day", credentialRef? }` (Pacific days, at most 400) → `{ channelId, state (no_job | waiting_for_first_report | ready),
    jobCreatedAt, coverage { firstDate, lastDate, importedFiles }, startDate, endDate, daily[{ date, trafficSourceType, label, views,
    engagedViews, watchTimeMinutes }], totals[{ trafficSourceType, label, views, engagedViews, watchTimeMinutes }] (most views first),
    files[{ date, createTime, lagHours }], videoId?, videoDaily?, videoDailyTruncated? }`. The stored `channel_traffic_source_a3`
    rows: per day and code the channel's videos summed (the channel-level / deleted-video remainder included); a metric no row
    carried is `null`; `label` is Google's name for the code, `null` for an unknown one. A local read, never a Google call.
  - `agent_get_publishing_calendar` (BL-182 stage 1, Agent API 3.16.0, Producer API 1.7.0; packages and uploads since 3.17.0 / 1.8.0, capability
    `video_context.query_publishing_calendar`, READ, channel-scoped) — `{ channelId, credentialRef? }` → `{ channelId, lastSyncedAt,
    window { from, to } (UTC dates, today ∓14), coverage { coveredThrough, scheduledCount, unscheduledCount, daysCovered, due,
    thresholdDays }, entries[{ videoId, title, kind: published | scheduled | overdue, privacyStatus, at }], unscheduled[...],
    gapDates[] }`. A local read from the synced copy; no agent tool uploads or schedules (ADR 0037).
  - Web only (BL-182 stage 1): `GET /api/channels/[id]/publishing/calendar`, `GET /api/publishing-alerts` (every connected channel's
    coverage, local), `POST /api/publishing/refresh-stale` (once per dashboard load: syncs the other channels whose copy is older than
    6 h). `video-details` preview/apply now also accept `publishAt` on a private video whose current publish time is still ahead
    (rescheduling; the new time must be in the future) -- otherwise `publish_at_already_published` as before.
  - BL-182 stage 2 (Agent API 3.17.0, Producer API 1.8.0): `agent_get_publishing_calendar` also returns `packages` (`{ status: ok |
    no_workspace | unavailable, items?[{ video, title, plannedPublishDate, state: not_ready | ready | uploaded_private | scheduled |
    published | uploaded_unknown, problems[] (codes), videoId }] }`, from this computer's copy of the workspace) and `uploads[{ video,
    status: queued | uploading | processing | finishing | paused | done | failed | cancelled, publishAt, videoId, pausedReason,
    errorCode }]` (this computer's queue). Still read-only: no agent tool uploads, schedules or cancels (ADR 0037 §1).
  - BL-209 (Agent API 3.20.0, Producer API 1.10.0, ADR 0046, additive): each `uploads[]` item also has `automatic` (boolean: queued
    by the owner's automatic-upload switch -- private, never a date), `progressPercent` (integer 0-100, floor of stored / total bytes;
    null when the total is unknown) and `finishedAt` (ISO 8601 when done / failed / cancelled, else null). `yt-release-package/1`
    may carry a top-level `sha256` (hex SHA-256 of the video file); without it a package uploads only on the owner's approval.
    `/api/settings` (Web only) reads and sets `autoPrivateUploadEnabled` (boolean, default false); no MCP tool or CLI command does.
    It also returns `autoPrivateUploadWaiting` (read-only): `[{ kind: package, channelId, video, manifestSha256, reason } | { kind:
    channel, channelId, reason }]`, why the automatic upload is waiting now (`[]` = nothing).
  - **BL-243 (Agent API 4.17.0, Producer API 1.17.0, ADR 0063, additive).** `agent_get_publishing_calendar`'s package `state` gains
    `deleted_on_youtube` (its `Vn_youtube.json` names a video a complete sync marked removed on YouTube; problem
    `video_deleted_on_youtube`); `uploaded_unknown` means only "not in this copy yet", not a confirmation. Each item gains
    `existsOnChannel` (true | false | null; true only as of a completed removed check), `checkedAt` (when a sync last completed
    the removed-on-YouTube check, `channels.removed_check_at`, schema v118, ISO, or null; `true` also needs the video's YouTube
    `publishedAt` not later than it) and `removedAt`; the read also has a top-level `checkedAt` (the same time);
    `agent_video_list` / `factory_video_list` (Factory 1.43.0) videos gain `existsOnChannel` and `removedAt` by the same rule (a
    `published` number whose video was deleted says `existsOnChannel: false`); the read gains
    `missingOnChannel: [{ video, videoId, removedAt }]` (`[]` when packages are not ok). `channel_video_list` takes `videoIds` (1-50):
    `{ channelId, videos, total, offset, nextOffset, removed: [{ videoId, removedAt }], notFound: [videoId], checkedAt }` (`removed`
    as of `checkedAt`, the channel's last completed removed check, or null), only the asked videos
    of the channel in the order asked; without `videoIds` the answers are unchanged.
  - **`yt-release-package/2`** (BL-225 stage 2, ADR 0051; additive to `/1`, which still parses as before; a `/1` manifest's v2 fields
    are ignored): `slotId?` (1-40 of letters, digits, `_`, `-`: the weekly-plan slot), `localizations?` (`{ <YouTube language>: {
    title, description } }`: title ≤ 100 characters, description ≤ 5000 bytes, no `<`/`>`, never the package's own `defaultLanguage`,
    ≤ 50 languages; any refusal -> problem `localizations_invalid` with the languages and reasons), `containsSyntheticMedia?`
    (boolean; absent = the channel's publishing setting), `thumbnails?` (`[{ file, role: default | test }]`, files inside the folder,
    none twice, exactly one `default` -- else `thumbnails_default_count` / `field_invalid`; with it `files.thumbnail` may be left out,
    and if given must be the default). Every thumbnail is JPEG/PNG ≤ 2 MB (`thumbnail_too_large`, `test_thumbnail_too_large`,
    `test_thumbnail_missing`, `test_thumbnail_not_image`); only the default is uploaded, the tests are kept for Test & Compare in
    Studio. «Новый пакет» refuses a thumbnail over 2 MB or not an image (`package_thumbnail_too_large` / `package_thumbnail_not_image`).
    An approved slot's package uploads with the slot's date (written last), its translations and its AI flag (stage 3); audit events
    `publishing.upload_auto_queued` gain `slotId` and the date; `publishing.plan_scheduled` / `publishing.plan_unscheduled` record the
    plan's later date changes on an uploaded video.
    `playlists?` (owner TG 4858/4859, Producer 1.33.0; v2 only -- a `/1` manifest carrying it is `field_invalid`): `["PL…", …]`, 0-10
    playlist ids of the settings pattern (`[A-Za-z0-9_-]{2,64}`), none twice, `[]` = none; anything else -> `field_invalid` (field
    `playlists`). The upload adds the video to each besides the publishing playlist (each once, after the thumbnail, before the date);
    each must be a playlist of the package's channel (else that playlist `failed`, never written). Upload rows' `steps.playlists`:
    `[{ playlistId, source: settings | package, result: added | added_unverified (settings only) | already_there | failed (| adding |
    inserted | sent_unknown while running), reason?: not_found | other_channel | ownership_unchecked | ownership_unreadable |
    membership_unreadable | write_failed | read_back_missing | read_back_unreadable | unknown_outcome, at }]`; audit
    `publishing.upload_playlist` per playlist. Never inserted twice: an insert whose answer was lost is only re-read (3 times, 10 s
    apart) and, never seen, is `unknown_outcome`. A failed package playlist leaves the date as it is (the done row's `errorCode` is
    `step_failed`); a failed publishing playlist withholds it as before -- but its 200 counts as added even when the read-back never
    shows it (`added_unverified`, a note, not a failure).
  - Web only (BL-182 stage 2): `GET/PUT /api/channels/[id]/publishing-settings` (the channel's publishing defaults, synced; PUT the
    changed fields), `GET/POST .../publishing-settings/conflicts` (choose a computer's value), `GET .../publishing/packages` (the
    release packages with state and problems), `GET .../publishing/packages/thumbnail?path=`, `GET/POST .../publishing/uploads` (the
    uploads of this computer; approve a selection `{ items[{ manifestPath, manifestSha256, publishAt | null }], shownSettings,
    acknowledgeUnknownQuota? }`), `POST .../publishing/uploads/[uploadId]/cancel` (before YouTube only, else 409
    `upload_not_cancellable`; since BL-244, ADR 0064, it also stops an upload being sent before its last chunk, as the session's
    user, and answers `{ cancelled: true, uploadId, channelId, video, status, previousStatus, storedBytes, totalBytes }`; 404
    `upload_not_found` for another channel's), `POST .../publishing/uploads/[uploadId]/release` (an `unknown_outcome` upload the owner found
    absent in Studio; else 409 `upload_not_releasable`). New refusals: `upload_package_not_ready`, `upload_package_changed`, `upload_already_queued`,
    `publishing_settings_changed`, `upload_daily_limit` (409); `publish_at_too_soon` (400); `quota_insufficient` / `quota_unknown`.
    BL-279 (owner TG 4963/4964): `publishing_settings_not_saved` (409) -- the channel's publishing settings were never saved, so no
    upload is queued (owner approval, automatic upload and `producer_upload_queue_add` alike).
    `POST /api/channels/[channelId]/publishing/category-fix` (BL-279, ADR 0072 amendment 2; owner session, active channel): `{ dryRun: true }`
    → `{ dryRun: true, channelId, targetCategoryId, videos: [{ video, videoId, title, current, status: write | same | upload_pending |
    not_on_youtube | not_in_channel | audio_language_zxx }], toWrite, quotaUnits }`; `{ expectedCategoryId, videoIds? }` → `{ dryRun: false, channelId,
    targetCategoryId, videos: [{ video, videoId, before, status: written | same | upload_pending | not_on_youtube | not_in_channel | audio_language_zxx |
    failed, backupPath?, maybeWritten?, error? }], written, verified, stoppedAt }` (the category comes only from the channel's saved setting; refusals as
    `producer_video_category_fix`).
    `/api/settings` since BL-183: `analyticsSyncUtcTime`, `analyticsEveningUtcTime`, `userTimezone`.
  - `POST /api/analytics/evening-collect` (BL-181, Web only) — the dashboard's 5-minute evening check: `{ due: false }`,
    `{ due: false, done: true }`, `{ due: true, inProgress | importPending: true }` or `{ due: true, channels: [the active channel's
    outcome: collected | skipped (reason) | failed] }`. `GET/POST /api/settings` gain `analyticsEveningLocalTime` ("HH:MM", `""` =
    off; must be later than `analyticsSyncLocalTime`). Since 2026-10-13 (owner msgs 2725/2727) the fields are
    `analyticsSyncUtcTime` / `analyticsEveningUtcTime` (UTC) and `userTimezone` (the owner's zone, formerly
    `analyticsSyncTimezone`).
  - `analytics_comparable_age` — `{ channelId, videoIds (2-10), metricName? (default "views",
    additive metrics only), maxDays? (default 30), credentialRef? }` → per-video raw daily points
    and a running cumulative total, aligned by each video's own days-since-publish (Pacific-Time
    day 0) rather than calendar date. Local read only (reads already-collected
    `video_metrics_daily`, never calls YouTube). A day with no collected row is never fabricated as
    zero — the cumulative series stops at the last contiguous known day. See
    `docs/ARCHITECTURE.md` §14.10 for the day-alignment math and the real data-coverage caveat
    (videos older than ~1-2 weeks before regular collection started typically have no early-life
    data).
  - `analytics_weekly_reports_list` — `{ channelId, credentialRef? }` → every stored weekly
    report snapshot for the channel, newest week first. Local read only.
  - `analytics_weekly_report_get` — `{ channelId, weekStartDate, credentialRef? }` → one stored
    snapshot, or `{ report: null }` if none exists yet for that week. Local read only. See
    `docs/ARCHITECTURE.md` §14.11 for the snapshot's own content shape (`status: "final"` vs.
    `"provisional"`, `syncedVideoTotals`, `percentChange`, `topContent`, embedded provenance) and
    why there is no MCP/CLI tool to generate one on demand -- only the Web UI's own dashboard-mount
    trigger (`runWeeklyReportIfDue`) ever creates or replaces a snapshot.
  - All six are read-only (no local mutation, no YouTube write) — deliberately excludes
    `collectMetrics`/`runAutoCollectionIfStale`/`runWeeklyReportIfDue` (real local-persistence
    mutations; only the Web UI's own "Collect now" button and the automatic collection (the BL-284
    server tick or a dashboard load) can start a new collection run or generate/replace a weekly report).
- Market intelligence query tools (Phase 9 slice 4, `docs/roadmap/plans/PHASE_9_SLICE_4_PLAN.md`)
  — fulfil the two capability names `agent-operations` reserved since Phase 7
  (`PLANNED_FUTURE_CAPABILITIES`), using those exact literal names rather than an `agent_`-prefixed
  pair. Neither accepts `credentialRef` (neither makes a live YouTube call) and neither is
  channel-scoped — this data describes channels the operator does not necessarily own
  (`docs/ARCHITECTURE.md` §18).
  - `query_competitors` — `{}` → `{ channels: ResearchChannel[] }`, every channel currently on the
    research watchlist (`channelId`, `handleOrUrl`, `reason`, `addedAt`) — no evidence attached,
    just the roster. Local read only, a direct passthrough of the existing `listWatchlist` service
    call.
  - `query_market_intelligence` — `{ channelId }` → `{ channel: ResearchChannel, evidence:
    ResearchEvidence[], channelSnapshots: MarketChannelSnapshot[], videoSnapshots:
    MarketVideoSnapshot[], topicAssignments: MarketTopicAssignment[], dataQualityFlags:
    DataQualityFlag[] }` (the last four fields added in Phase 9 slice 9G, part A — additive, the
    original `{channel, evidence}` shape is unchanged; `MarketVideoSnapshot` itself additively
    gained a `title: string | null` field in Phase 9 slice 9H part C — `null` for any snapshot
    taken before that field existed, never backfilled or guessed — no `AGENT_API_VERSION` bump,
    per that constant's own doc comment: a new, ignorable field on an existing capability's
    contract is not a new capability), one watchlisted channel's own record plus
    its evidence history (Phase 13: another channel's API-sourced rows -- `youtube.channels.list`/`youtube.videos.list`/`youtube.videos.batchGetStats` snapshots and "Fetch public snapshot" evidence -- only within the last 30 days, YouTube API Developer Policies III.E.4.d; operator-entered rows of any age), via the single `getWatchlistEntryContext` service call (one
    existence check feeding both the channel and evidence lookups — an earlier version called
    `getWatchlistEntry`/`listEvidence` separately, found by independent review to double the
    existence check and risk a non-deterministic error shape). Fails with
    `RESEARCH_CHANNEL_NOT_AVAILABLE` (`details: { channelId }`) if `channelId` is not on the
    watchlist. Local read only. Video category (owner TG 2761, schema v129, Agent API 4.31.0 / Producer 1.39.0, additive): every
    `videoSnapshots` row has `categoryId: string | null` -- YouTube's raw `snippet.categoryId` (e.g. `"10"`; no name lookup is done),
    read with the duration by the same `videos.list` details call (plus a category backfill of up to 4 units per channel per collection), so a `youtube.videos.batchGetStats` row shows the
    video's newest category read within the 30-day window; `null` = not captured (a stored video whose category was not read yet -- each
    collection reads the category of up to 200 such videos of the channel, most-viewed first, as new `youtube.videos.list` snapshot rows
    -- or YouTube returned none), never guessed. The public Data API has
    no per-channel default category for another channel: callers aggregate over its videos. `confidence` on an evidence row is uncalibrated free text, not a
    statistical measure — a `fetchPublicSnapshot`-sourced row can read `"high"` even when every
    underlying count was hidden/absent (`docs/roadmap/plans/PHASE_9_PLAN.md` §8, still an open
    vocabulary decision).
  - `agent_list_market_records` (Phase 9 slice 9G, part A) — `{ kind: "topics" |
    "trend_candidates" | "discovery_candidates" }` → `{ kind, topics }` / `{ kind, trendCandidates }`
    / `{ kind, candidates }` respectively. One tool with a `kind` discriminator rather than three
    separate ones (owner spec §28), a thin fan-out over the module's own already-existing
    `listTopics`/`listTrendCandidates`/`listDiscoveryCandidates` — no new service logic.
  - `agent_create_market_research_request` (Phase 9 slice 9G, part B, owner spec §29) — `{ query,
    rationale, monitorDurationDays? }` → the created request, `status: "pending"`. This domain's
    first DRAFT-class capability (`market_intelligence.agent_create_market_research_request`) —
    gated by the same
    device-availability check as `agent_create_content_proposal`. `createdVia`/`agentApiVersion`
    (owner spec §22) are SERVER-STAMPED — `"mcp"` + the real `AGENT_API_VERSION` for this transport,
    `"cli"` + `null` for the CLI command (mirrors `agent_create_content_proposal`'s own convention:
    MCP is the one transport this interface's version actually mediates).
    `monitorDurationDays` is stored and returned as descriptive metadata only — no code path in this
    application ever reads it to decide whether/when to run anything (there is no scheduler here at
    all), which is the structural answer to "this must not automatically create unlimited collection
    jobs." **There is no MCP tool or CLI command to approve or reject a request, and none is ever
    planned without a fresh, explicit owner instruction overriding this slice's own core design** —
    approval is reachable ONLY through the Web UI (`POST
    /api/market-intelligence/research-requests/[requestId]/approve` — no body, uses the approving
    human's own session credentials for the one real `search.list` call this triggers via the
    existing `discoverChannels`/`agent_discover` pipeline; `POST .../reject` — `{ reason }`; `GET
    /api/market-intelligence/research-requests` lists all requests for the review queue), verified
    mechanically by `market-research-request-approval-inventory.test.ts` (scans `src/mcp/**`/
    `src/cli/**`/`src/lib/agent-operations/**`, `src/app/api/**` exempted).
  - All four registered directly against `createMarketIntelligenceCore()` in `src/mcp/server.ts`/
    `src/cli/video-metadata.ts`, not through `agent-operations`'s own service layer —
    `docs/ARCHITECTURE.md` §18 records why (module-independence, `PHASE_9_PLAN.md` §5).
    CLI parity: `agent competitors` / `agent market-intelligence --channelId <UC...>` / `agent
    market-records --kind <kind>` / `agent create-research-request --query <q> --rationale <r>
    [--monitorDurationDays <n>]`.

- **Decision & Experiment Engine (Phase 10 slice 2, `docs/roadmap/plans/PHASE_10_SLICE_2_PLAN.md`):**
  - `agent_list_hypotheses` — `{}` → `{ hypotheses: Hypothesis[] }`, already channel-filtered by the
    service layer (channel-scoped rows narrowed to the caller's active channel, channel-less rows
    always included).
  - `agent_get_hypothesis_trail` — `{ hypothesisId }` → `{ hypothesis, experiments: (Experiment &
    { outcomes: ExperimentOutcome[], arms: Arm[] })[], evidence: HypothesisEvidence[] }` (`arms` since BL-170, Agent API 3.12.0:
    `Arm = { arm, videos: [{ videoId, linkedAt, linkedBy, linkedVia: web_ui | producer_proposal }] }`, `control` first). One combined "trail"
    read (owner spec §25's "few composable tools" rule) rather than five separate list/get tools;
    composed from `decision-engine`'s own `getHypothesisTrail` service function.
    `HYPOTHESIS_NOT_FOUND` for an unknown id. `evidence` added additively in Phase 10 slice 3
    (`docs/roadmap/plans/PHASE_10_SLICE_3_PLAN.md`) — no `AGENT_API_VERSION` bump, per that
    constant's own doc comment (a purely additive, backward-compatible widening of an existing
    tool's output is not a capability-discovery-relevant change).
  - `create_experiment_proposal` — `{ hypothesisId, treatment, controlBaseline, successCriteria,
    stoppingCriteria, responsible, startConditions?, plannedDuration?, sampleCoverageConstraints?,
    budgetEstimate? }` → the created experiment, always `status: "proposed"` (schema is `.strict()`,
    no `status` field accepted at all). The one reserved capability name
    (`PLANNED_FUTURE_CAPABILITIES` since Phase 7, `decision_engine.create_experiment_proposal`),
    gated the same way as
    `agent_create_market_research_request`. `createdVia`: `"mcp"`/`"cli"` (persisted, matches
    `Experiment.createdVia`). The MCP/CLI handler also passes `createdBy: "agent"` in the
    service-layer call's `ctx` (never a real user id, since MCP/CLI callers have no session), but
    `createExperiment`/`insertExperiment` never actually persist `createdBy` anywhere -- the
    `Experiment` type has no such field, only `responsible` (a caller-supplied input value, not an
    identity stamp).
  - `agent_export_research_data` (BL-119, ADR 0019) — `{ channelId, researchChannelIds?, includeOwnChannel?=true, formats?=["csv"] }` (`.strict()`; no path or file name) → `{ generatedAt, exportsDir, files: [{ dataset, format, path, rows, bytes, expiresAt }], watchlistChannels: { exported, withoutSnapshots }, retentionNote }`. `DRAFT`, channel-scoped, passes the mutation gate; writes into the fixed folder `<channel workspace>/99 Data Exchange/From YTM/` (created on the first export; owner-approved exception, ADR 0019 amendment). Errors `RESEARCH_EXPORT_WORKSPACE_NOT_CONFIGURED` / `RESEARCH_EXPORT_WORKSPACE_UNAVAILABLE` / `RESEARCH_EXPORT_WRITE_FAILED`. `query_market_overview` — `{ channelIds?, limit?=50 (max 200), offset?=0 }` → `{ total, offset, limit, channels: [{ channelId, handleOrUrl, latestChannelSnapshot, channelSnapshotCount, videoSnapshotCount, evidenceCount, dataQualityFlags, latestUploadPublishedAt, inactive, pausedAt, pausedReason }], nextOffset }` (the last four BL-163, also on `query_competitors`; no version bump: an additive output field); `READ`, local. `agent_query_channel_reach` also takes `videoId` and `groupBy: "video_day"` (adds `videoDaily`, capped at 5000 rows); `agent_query_video_analytics` takes `format: "wide"` (`wideRows`, `rows` empty); `channel_video_list` takes `fields`, `limit` (max 500), `offset` (→ `{ channelId, videos, total, offset, nextOffset }`). Agent API 3.1.0.
  - `agent_create_collection_request` (ADR 0021) — `{ researchChannelIds?: string[], reason?: string (<= 500) }` (`.strict()`; no force) → `{ created, request, notNeeded: [{ channelId, reason: "collected_recently"|"recent_failure", hoursSince }], alreadyRequested: [{ channelId, requestId }] }`. `DRAFT`, channel-bound, passes the mutation gate; zero YouTube calls. `request` = `{ requestId, channelIds, reason, status, estimate: { channels: [{ channelId, mode, expectedUnits, worstCaseUnits }], totalExpectedUnits, totalWorstCaseUnits, dailyBudgetUnits, unitsSpentToday, remainingTodayUnits, fitsToday }, result, unitsSpentTotal, error, ... }`; units are YouTube quota units, estimates are upper bounds (incremental: about 2, at most 5); `alreadyRequested[].requestId` only for requests assigned to the caller; a `done` request can have every channel skipped_*, read `result`. Errors `MARKET_INTELLIGENCE_QUOTA_DISABLED` (no daily budget), `RESEARCH_CHANNEL_NOT_AVAILABLE`. `agent_get_collection_request` — `{ requestId? }` → `{ request }` or `{ requests }` (latest 20 assigned to the caller); per-channel `result` entries `{ channelId, outcome: completed|partial_budget|failed|skipped_not_stale|skipped_recent_failure|skipped_quota_limited, videosStored, newSnapshotsObservedAt, unitsSpent, categoryBackfill?: { videosRequested, videosStored } }` (owner TG 2761, Agent API 4.31.0, additive: the category backfill's own counts, never inside `videosStored`; its units are inside `unitsSpent`); `COLLECTION_REQUEST_NOT_FOUND` for an unknown or unassigned id. `agent_get_collection_limits` — `{}` → `{ dailyBudgetUnits|null, unitsSpentToday, remainingTodayUnits|null, quotaDayResetsAt, defaultMaxVideosPerChannel, defaultPublishedAfter, staleWindowHours, perChannelOverrides }`; both `READ`, local. CLI: `agent create-collection-request [--researchChannelIds a,b] [--reason ...]`, `agent collection-limits`. Approve/run/reject are Web-only (`POST /api/market-intelligence/collection-requests/[requestId]/approve|reject`, session required; approve blocks until the run finishes). Agent API 3.2.0.
  - Remote media generation, BL-135 additions (Agent API 3.6.0, ADR 0023 amendment 2, additive): `agent_request_media_session` takes `releaseWhenDone?: boolean` (sessions report `releaseWhenDone`; the watcher stops such a running session one minute after its last job finished and its last activity, once it has had a job and none is open). `agent_release_media_session` `{ channelId, sessionId }` → `{ session }` (`DRAFT`, gated): ends this channel's own session -- `pending` withdrawn (`rejected`), `starting`/`running` stopped like the owner's Stop, `stopping` returned as is; `approved` or terminal → `media_session_invalid_state`; another channel's → `media_session_not_found`. Approve/start/reject stay Web-only. Web `POST /api/media-generation/sessions` takes `releaseWhenDone` too.
  - Default `releaseWhenDone` (Agent API 3.7.0, Factory API 1.4.0; DEV-MSG-0001 / FO-MSG-0007, owner 2026-10-07): a session request that omits `releaseWhenDone` -- the owner's, `agent_request_media_session` or `factory_media_start_session` -- takes the owner's Servers → Setup setting (on by default); before, agent and factory requests defaulted to `false`. An explicit `true`/`false` always wins. A session stopped this way has `stopReason` starting with `released after last job`.
  - Generation plans, read-only (Agent API 3.8.0; BL-143 phase 3, ADR 0029).
    - `agent_list_generation_plans` `{ channelId, status? }` → `{ plans: [{ planId, title, status, budget, note, stages, groups, items (no params), progress }] }`.
    - `agent_get_generation_plan` `{ channelId, planId, since? }` → `{ plan, events, more, cursor }`. BL-157: a moved plan shows under its new channel only; its `plan_moved` event reaches the agent without the channel ids (`{ checked }`).
      - Without `since`: the newest 500 events. With it: the page at or after it.
      - Job error texts and session stop reasons are left out.
    - Only the session's active channel; another channel's plan → `plan_not_found`. Classified `bound`, ungated (pure local reads).
  - Remote media generation, BL-132 additions (Agent API 3.5.0, ADR 0025, additive): `agent_list_media_templates` templates add `source` (`factory` = installed from the factory template registry, same id/version on every device; `owner` = imported by the operator on this device) and `models: [{ folder, file, sha256 }]`; parameter `type` may be `image|audio|video` (an INPUT FILE, with `accept: [".png", ...] | null` and `maxBytes | null`, ≤ 500 MB). `agent_create_media_job`: an input parameter's value is a path relative to `<workspace>/99 Data Exchange/Sent to YTM/` (`/` separators, no `..`, not absolute; wrong shape/extension → `media_job_params_invalid`); the file is checked (inside that folder after symlinks, a regular file, 1 byte..maxBytes) and streamed to the volume as `exchange/in/<jobId>-<param>-<name>` BEFORE the job is created and ComfyUI gets the prompt -- `media_input_unavailable` (422) when missing/too large/changed after the check/not uploadable, and then no job exists; the source file is never deleted; the upload is removed by the janitor after the job ends. Jobs add `inputs: [{ parameter, sourcePath, remoteKey, bytes, sha256, uploadedAt, remoteDeleted }]`.
  - Remote media generation (Phase 14 slices 5/6, `docs/AGENT_OPERATIONS_INTERFACE.md` §4q; Agent API 3.4.0 -- `agent_get_media_limits` adds `openSessions`/`maxConcurrentSessions`/`activeSessionCount`, concurrent sessions; every tool takes `channelId` = the caller's active channel, `.strict()`): `agent_list_media_templates` `{ channelId }` → `{ templates: [{ templateId, name, version, parameters: [{ name, type, required, default, min, max, enum, description }], outputNodeIds, nodeCount }] }` (`READ`). `agent_request_media_session` `{ channelId, maxMinutes?, maxUsd?, reason? }` → `{ session }` (`DRAFT`, gated; pending, local estimate, `media_session_conflict` while any session is open on the device; approve/start/stop are Web-only). `agent_get_media_session` `{ channelId, sessionId? }` → `{ session }` | `{ sessions }` (`READ`; another channel's id → `media_session_not_found`). `agent_get_media_limits` `{ channelId }` → `{ maxUsdPerDay, spentTodayUsd, remainingTodayUsd, accountSpentTodayUsd, otherDevicesSpentTodayUsd (Agent API 3.19.0, BL-193: today on the whole RunPod account, from the other computers' reports), defaultMaxMinutes, idleMinutes, watchIntervalSeconds, openSession, deviceHasOpenSession, ready, missing }` (`READ`). `agent_create_media_job` `{ channelId, sessionId, templateId, params }` → `{ job }` (`DRAFT`, gated; `media_session_invalid_state` unless running, `media_job_params_invalid`, `comfyui_rejected` (ComfyUI's own verdict on the prompt, 422), `comfyui_unavailable` (unreachable, 502), `media_workspace_unavailable`). `agent_get_media_job` `{ channelId, jobId?, sessionId? }` → `{ job }` | `{ jobs }` (`READ`; job shape as in the Web API above, `outputs[].localPath` under `<workspace>/99 Data Exchange/From YTM/media/<jobId>/`). `agent_cancel_media_job` `{ channelId, jobId }` → `{ job }` (`DRAFT`, gated).
  - `agent_list_logical_paths` / `agent_get_logical_path` (BL-129, ADR 0022; Agent API 3.3.0) — `{}` / `{ name }` (both `.strict()`; an extra field such as `scope` or `path` is rejected) →
    `{ paths: [{ name, description, configured: false } | { name, description, configured: true, path }] }` / `{ name, path }`. `READ`, local, not channel-scoped
    (an instance-wide registry). Only paths the operator made visible to all agents are returned, with THIS device's value. `agent_get_logical_path` fails with
    `LOGICAL_PATH_NOT_CONFIGURED_ON_DEVICE` when no value is set on this device (never an empty path) and with `LOGICAL_PATH_NOT_FOUND` for an unknown
    name or a path not available to agents (the two are indistinguishable). The string is returned exactly as stored; nothing at or under it is touched.
    No MCP tool can create, set or delete a path: only the operator, through the Settings UI (`/api/logical-paths`).
  - `agent_get_channel_workspace` (Phase 11, `docs/AGENT_OPERATIONS_INTERFACE.md` §4m) —
    `{ channelId }` (`.strict()`) → `{ configured: false } | { configured: true, path: string }`.
    `READ`, channel-scoped (`assertActiveChannel`, like `agent_get_channel_context`).
    It returns the operator-set absolute path for this device exactly as stored and never touches
    anything at or under that path. It only reads the app's own bootstrap config, for the
    `deviceId`, and never creates it. No MCP tool can set or clear it: `PUT /api/channel-workspaces` (Web UI
    only) is the sole setter. Device-local, never synced or handed off. Error codes
    (setter only): `CHANNEL_WORKSPACE_PATH_INVALID` (400),
    `CHANNEL_WORKSPACE_CHANNEL_NOT_CONNECTED` (404) and `CHANNEL_WORKSPACE_NESTED` (409).
  - **There is no MCP tool or CLI command to create a hypothesis from scratch, transition an
    experiment's status, or record an outcome** — all Web-UI-only, verified mechanically by
    `decision-engine-agent-approval-inventory.test.ts` (`PHASE10-INV-02`, same scan technique as
    `market-research-request-approval-inventory.test.ts` above).
  - All three registered directly against `createDecisionEngineCore()` in `src/mcp/server.ts`/
    `src/cli/video-metadata.ts`, not through `agent-operations`'s own service layer — same
    module-independence reasoning as market-intelligence above; `decision-engine`'s own service
    layer already does its own channel-access assertion internally, so no separate check is needed
    in the MCP/CLI handler layer.
    CLI parity: `agent list-hypotheses` / `agent get-hypothesis-trail --hypothesisId <id>` / `agent
    create-experiment-proposal --hypothesisId <id> --treatment <t> --controlBaseline <c>
    --successCriteria <s> --stoppingCriteria <st> --responsible <r> [--startConditions <...>]
    [--plannedDuration <...>] [--sampleCoverageConstraints <...>] [--budgetEstimate <...>]`.

Most tools accept optional `credentialRef`; if omitted, server falls back to active local auth context.

### MCP connection (Settings tab toggle, off by default)

Renamed and inverted 2026-09-21 from the earlier "restricted mode" (owner instruction: *"По
началу MCP / агент от всего отключен и получит доступ только если я зайду в настройки и
переключу этот тумблер... Все взаимодействия MCP / агента должны идти через это переключение"*).

The endpoint reads the persisted setting (`getMcpConnectionEnabled`, `src/lib/db.ts`) **on every
request** and passes it to `createMcpServer(core, { connectionEnabled, agentSession })`, built fresh per
request. **While disconnected (the default, and the state of every newly-created local database), the
endpoint answers `403` and registers nothing** -- no read/propose/create tool is reachable. There is no
environment-variable override: the Settings-tab toggle is the one and only way to grant a connection any
access.

**Since Phase 12 this toggle is the master switch only** (`docs/roadmap/plans/PHASE_12_PLAN.md`). With it
on, a request still gets nothing unless it carries a valid channel token (issued in Settings → Channels,
sent as a Bearer token). A valid token binds that one request to that one channel (see "Channel-bound
agent sessions" below). Write tools remain separately gated by the unrelated "Live writes" toggle
(`docs/decisions/0005-youtube-write-gateway.md`). Turning on "MCP connection" alone never sends anything
to YouTube.

Persisted across restarts once turned on -- unlike "Live writes" (which resets to off every session by
design), this is a one-time setup step, per explicit project-owner instruction. Because the server is
stateless, flipping the setting, or revoking/rotating a token, applies to the very next request; no
client restart is needed.

This is the concrete implementation of Phase 7's "operation-specific permissions and read-only
access to application data" (`docs/roadmap/FUTURE_PHASES.md` §3) taken to its safer, default-deny
conclusion — no MCP client, including a future Codex operations connection, gets any access
until the project owner deliberately opts in.

### Channel-bound agent sessions (Phase 12, `docs/roadmap/plans/PHASE_12_PLAN.md`)

Owner direction, 2026-09-30: *one agent = one channel*; an agent without a token receives
nothing. This replaces BL-091's per-capability zones, which are retired in
`docs/decisions/0011-retire-agent-capability-zones.md`.

- **Token.** In Settings → Channels, each channel row has "Agent token" (Issue / Rotate / Revoke).
  - Backed by `GET/POST/DELETE /api/agent-tokens`.
  - The token is shown once, and only its SHA-256 hash is stored, on this device only.
  - Issuing requires the channel's recorded Google identity to own the channel live. Issuing
    again revokes the previous token.
- **Session.** The token arrives per request as a Bearer credential. A valid token puts that request
  (and only it) into that channel's scope, carried by an `AsyncLocalStorage`
  (`src/lib/agent-session`; there is no process-wide scope, and before every tool handler the wrapper
  asserts that the ambient scope is exactly this request's token, failing closed otherwise):
  - every channel-scoped check uses the bound channel;
  - credentials are always the token's recorded identity, and a caller `credentialRef` /
    `--userId` / `--accessToken` is rejected (`AGENT_SESSION_CREDENTIAL_OVERRIDE`);
  - the operator's selected channel is neither read nor changed.

  The token is re-verified on every MCP call, so revocation takes effect immediately
  (`AGENT_TOKEN_INVALID`). A token is also invalid once its channel is disconnected or reconnected
  under another Google identity, and disconnecting revokes it. The "MCP connection" master switch
  gates every agent request.
- **What an agent session can reach.**
  - Only tools classified `bound` (`src/mcp/tool-classification.ts`, enforced by an inventory test).
  - Operator-only, and never available to an agent: `write_channel_select`, `write_channel_list`,
    `auth_user_select`, `playlist_delete` (since Agent API 4.0.0, ADR 0048), and the global
    operations-workspace tools (owner decision D2: channel folders only).
  - **YouTube writes (ADR 0048, Agent API 4.0.0).** On the bound channel only, through the write-channel guardrail and Live
    writes: `apply` (a real write only with `dryRun: false`), `playlist_create`, `playlist_update`, `playlist_add_videos`,
    `playlist_remove_videos`. `agent_get_capabilities` lists them in the domain `youtube_writes` as `EXECUTE`
    (`grantedPermissions` `READ`, `DRAFT`, `EXECUTE`; never `APPROVE`), and names every other channel tool too (a test ties the
    list to the registry). Since Agent API 4.27.0 (owner TG 4782, ADR 0048 Amendment 1) `privacyStatus: "public"` on
    `playlist_create` / `playlist_update` is accepted for the bound channel's playlist (4.0.0–4.25.0 refused it with
    `AGENT_PUBLIC_NOT_ALLOWED`). A playlist write whose `expectedChannelId` is not the bound channel is refused with
    `WRITE_CHANNEL_MISMATCH` before any credential or YouTube call; the guardrail and the playlist's owner check still follow.
  - **Worker log (BL-215, schema v107 `worker_action_log`, device-local, 90 days).** One row per call of those five tools that
    would really write (refused ones included): `at`, channel, token id, tool, target (video/playlist id; a created playlist's
    id from YouTube's answer), `detail` (JSON, at most 500 characters: changed fields, `privacyStatus`, `videoIds`,
    `failedVideos`), `outcome` `ok`/`error`, `errorCode`. A failed row write never changes the tool's answer.
    `agent_set_privacy` (BL-216, Agent API 4.1.0, EXECUTE): `{ target: "video" | "playlist", id, privacyStatus: "private" |
    "unlisted" | "public", dryRun? (default true) }` → `{ target, id, dryRun, previousPrivacyStatus, privacyStatus, changed }`.
    `public` only for a playlist (Agent API 4.27.0, owner TG 4782); for a video it is refused with `AGENT_PUBLIC_NOT_ALLOWED`
    (403) before any read (before 4.27.0 `public` was an input error for both). Refused: a scheduled video (`AGENT_SCHEDULE_OWNER_ONLY`, 403), the channel's current live broadcast
    (`AGENT_LIVE_BROADCAST_OWNER_ONLY`, 403), a video not in the channel's synced list or a playlist not of the channel
    (`not_found`). A video is written by `video-details` (identity check, backup, Live writes, read-back, bound to the read
    etag), a playlist by the playlist core; no write when the status is already the asked one. Log rows gain
    `previousPrivacyStatus` and `changed`.
    **Operator tools for the worker's channel (BL-217, Agent API 4.2.0, domain `channel_production`).** `agent_plan_get` /
    `_list` / `_todo` / `_create` / `_import` / `_update` / `_close` / `_report` / `_clone_group` / `_request_recheck` /
    `_withdraw_recheck`, `agent_storyboard_get` / `_list` / `_create` / `_update` / `_submit` / `_reply` / `_attach_render`,
    `agent_video_create` / `_list` / `_get_cost`, `agent_jobs_list`, `agent_live_get_status` / `_map_sources` /
    `_save_localizations`, `agent_gemini_get_job`: each is its
    `factory_*` tool (the same input, output and errors, see "Factory Operator MCP endpoint" below) for the bound channel only:
    another channel → `CHANNEL_NOT_ACTIVE`, another channel's plan → `plan_not_found`; where the channel may be left out, the
    bound one is used. Every write is a worker-log row. Not given: shared things (models, templates, runtimes, GPU data and
    settings, storage), `factory_plan_move` and the channel's own translations (ADR 0047).
    **Paid work the Operator's way (BL-218, Agent API 4.3.0):** `agent_factory_start_session` / `_get_session` / `_stop_session`
    / `_create_job` / `_get_job` / `_cancel_job`, `agent_plan_run_stage`, `agent_plan_rerun`, `agent_gemini_get_status`,
    `agent_gemini_create_job` -- the `factory_media_*` / `factory_plan_*` / `factory_gemini_*` tools for the bound channel, on the
    factory's terms (self-approved only within the owner's factory limits and while the factory-sessions switch is on; Gemini
    within its switch and limits; one budget with the Operator). Another channel's session or job → `media_session_not_found` /
    `media_job_not_found`. The owner-approved `agent_request_media_session` path is unchanged.
    `agent_list_worker_actions { limit? 1-100, default 50 }` → `{ actions: [{ at, tool, target, detail, outcome, errorCode }] }`
    (READ, bound channel only).
    Channel branding (BL-223, ADR 0050, Agent API 4.6.0, domain `channel_production`): `agent_channel_get_branding` (READ) and
    `agent_channel_save_branding` (DRAFT, logged) -- `factory_channel_get_branding` / `factory_channel_save_branding` for the bound
    channel only (another channel → `CHANNEL_NOT_ACTIVE`; the banner from the worker's own workspace), the draft recorded as saved
    by `worker`. Only the owner's «Применить» writes it to YouTube.
    Weekly publishing plan (BL-225, ADR 0051, Agent API 4.7.0, domain `channel_production`): `agent_publishing_plan_save` (DRAFT,
    logged), `agent_publishing_plan_get` / `agent_publishing_plan_list` (READ) -- the `factory_publishing_plan_*` tools for the bound
    channel only (another channel → `CHANNEL_NOT_ACTIVE`), saved as `worker`. Agents never approve: only the owner approves, revokes,
    vetoes and restores slots, in the Web UI. Agent API 4.16.0 (BL-242, ADR 0062, additive): the views gain `approvalStage`, the
    state `planned`, `approval: awaiting_package`, `fingerprint` and `package.manifestSha256`, as `factory_publishing_plan_get` 1.42.0;
    the stage is the owner's only.
    Video numbers (BL-221, Agent API 4.5.0, additive): `agent_video_list` videos gain `youtubeVideoId`, `hasVideoFile` and `uploading`, as
    `factory_video_list` (Factory API 1.31.0).
    Restart when idle (BL-220, ADR 0049, Agent API 4.4.0): `agent_restart_status {}` → the same status as `factory_restart_status`
    (READ; not counted as an MCP call for the quiet window); `agent_hold_restart { minutes (whole, 1-60), reason (1-200) }` →
    `{ hold }` with `heldBy: "worker:<bound channel>"` and `agent_release_hold { holdId }` → `{ hold, released }` (DRAFT, local,
    device mutation gate first; another's hold → `not_found`; both logged in the worker log, the hold's id as the target).
    Timed comments (owner TG 4817, Agent API 4.29.0, additive): `agent_publishing_plan_get` / `_list` packages gain `reviewTimedComments: [{ atSeconds, time, text }]` as in Factory 1.56.0.
    Template-dated slots (owner TG 2756, Agent API 4.30.0, additive): `agent_publishing_plan_get` / `_list` -- a slot the week template dates reads `approval: "approved_by_template"` (not `needs_approval`) as in Factory 1.57.0.
    Video category (owner TG 2761, Agent API 4.31.0, additive): `query_market_intelligence` `videoSnapshots` rows gain `categoryId` (see that tool above); `agent_export_research_data`'s video files gain the last column `categoryId` (always empty in `own_video_snapshots`).
    Changes check (BL-281 stage 3, ADR 0078 §6, Agent API 4.33.0, additive): `agent_review_changes_check` is
    `factory_review_changes_check` (below) for the bound channel -- another channel → `CHANNEL_NOT_ACTIVE` (capability
    `channel_production.check_review_changes`, READ, not in the worker log); `agent_wait` takes the target `review_changes`; plan
    packages gain `reviewChanges`; the calendar and plan problem codes `owner_review_changes_uncommented` / `_checking`.
    Wait (BL-271, ADR 0075, Agent API 4.25.0, additive): `agent_wait` is `factory_wait` (below) for the bound channel -- `channelId`
    put in when left out, another channel → `CHANNEL_NOT_ACTIVE`, another channel's upload / session / job / request / storyboard /
    render → `not_found` exactly like a missing id. READ; not logged in the worker log; not counted as an MCP call.
    Video tags (FO-REQ-0056 part 2, Agent API 4.28.0, additive): `channel_video_list` (field `tags`, selectable in `fields`) and
    `agent_get_video_context`'s `metadata.tags` give each video's YouTube tags as of the last `channel_sync` (`[]` none, `null` not
    read yet) -- local copy only, no YouTube call.
  - `list` / `transcript` / `preview` / `channel_sync` are confined to the bound channel.
  - Market tools return only records the operator assigned to that channel (below).
  - Channel-less hypotheses are invisible.
- **Market record assignment (owner decision D1).**
  - Market data is collected once. The operator assigns individual watchlist entries, topics,
    trend candidates, discovery candidates and research requests to channels, using the
    "Visible to agents of:" chips on the Research panels (`GET/PUT /api/market-assignments`).
  - A research request an agent creates is owned by its channel automatically.
- **CLI.** It is the operator's tool and runs only while Settings → AI Agent → "Operator CLI access"
  is on (default off). Otherwise it is refused, so a shell-capable agent cannot run it from the
  project folder.
- **Limit (RISK-87).** This is an in-app wall. It stops agent mistakes, not an agent that
  deliberately finds and reads `data.db` or another agent's client configuration as the same OS user.
  See `docs/AGENT_ISOLATION_SETUP.md`.

---

## Factory Operator MCP endpoint (`POST /api/mcp/factory`, BL-129, ADR 0022)

A second agent role, separate from the channel agents. Technical contract only (no operating instructions for the role).

- **Transport:** stateless Streamable HTTP, loopback only, `Authorization: Bearer ytom_fo_...`. Order of checks: loopback (403 `AGENT_ENDPOINT_NOT_LOOPBACK`),
  POST only (405), the MCP connection switch (403 `MCP_CONNECTION_DISABLED`), a token (401 `AGENT_TOKEN_REQUIRED`), the token (401 `AGENT_TOKEN_INVALID` for an
  unknown, revoked or wrong-type token, including a channel token; 503 `AGENT_ENDPOINT_UNAVAILABLE` if the database cannot answer). The token is re-verified on
  every tool call, so a revocation applies to the next call. A factory token on `/api/mcp` is rejected the same way.
- **Factory API version:** `1.63.0` since the no-network-volume state (owner TG 4017, 2026-12-26; additive except one shape): `factory_media_storage_status` answers `{ storage: { state: "no_network_volume", reason: "not_set" | "not_found", volumeId, severity: "info", message, hint } }` instead of an error when no volume is set or RunPod answers 404 for the set id (a present volume carries `state: "ok"`); `factory_media_list_models` / `factory_media_list_runtimes` answer an empty list plus `volume` (that state) when their S3 listing fails because the volume is missing; `factory_media_start_session` is refused with `media_no_network_volume` (HTTP 409, details `{ reason, volumeId, hint }`) before any session row or pod (also with a `templateId`, checked before the template); `factory_media_pull_model` is refused the same way for a deleted volume. A RunPod network failure is never reported as "no volume" (it stays `runpod_api_unavailable` / `runpod_s3_unavailable`). A plain session request (the owner's, the channel agents') stays local and unchanged, so the Agent API version is unchanged. Consumers (health, summaries) show `severity: "info"` as informational, not as a fault; `1.62.0` since BL-299 (2026-12-12, FO-REQ-0071, additive: `factory_gemini_create_job` takes the image
  model `gemini-nano-banana-3` and its options, its outputs gain `part`, `factory_gemini_get_status`'s Nano Banana 3 entry gains
  `options`; `prompt` and `image.aspectRatio` may be left out only on its upscale -- missing anywhere else they stay `validation_failed`
  as in 1.61.0; Agent API `4.37.0` the same); `1.61.0` since the BL-291 fix (2026-12-07, ADR 0057 amendment 3 note, additive: a timed speech take with usable
  audio is saved without its timing when that is unusable or not writable, its output `alignmentPath` null + `alignmentError`; Agent API
  `4.36.0` the same); `1.60.0` since BL-291 (FO-REQ-0067, ADR 0057 amendment 3, additive: `factory_speech_create_job` gains
  `timestamps?` -- see that tool below; Agent API `4.35.0` the same release, Producer API unchanged: it has no speech tool); `1.59.0` since BL-287 stage 2 (ADR 0079 §9, additive: `factory_list_channels` gains `bound` and lists the active draft channels; a draft id in any `…channelId` argument of any other factory tool answers `CHANNEL_NOT_BOUND` before the tool runs -- «Draft channels for agents»; Agent API `4.34.0` and Producer API `1.42.0` the same release); `1.58.0` since BL-281 stage 3 (ADR 0078 §6, additive: `factory_review_changes_check` and the manifest field `reviewChanges` below, the `factory_wait` target `review_changes`, the plan packages' `reviewChanges` counts, the package scan problem codes `owner_review_changes_uncommented` / `owner_review_changes_checking`; Agent API `4.33.0` and Producer API `1.41.0` the same; BL-282, merged first at `dev` c4b0a3b5, took Agent `4.32.0` / Producer `1.40.0`, so BL-281 is Agent `4.33.0` / Producer `1.41.0`); `1.57.0` since owner TG 2756 (additive: in `factory_publishing_plan_get` / `_list` and the plan `factory_publishing_plan_save` returns, a slot the owner-approved week template dates (`dating.source: "template"`, `dating.state` `dated` or `will_date`; a `foreign_date` slot keeps its earlier value and its YouTube date until an explicit move, a `released` one its earlier value) reads `approval: "approved_by_template"` instead of `needs_approval` -- nothing waits for the owner, its upload takes the template's date by itself; `approved` stays the owner's own approval (his explicit date); `counts.approved` counts both, `counts.needsApproval` neither; the dating rule and the upload gate are unchanged; Agent API `4.30.0` and Producer API `1.38.0` the same); `1.56.0` since owner TG 4817 (PACKAGE_REVIEW_PLAN.md AC-TC-08, additive: plan packages gain `reviewTimedComments: [{ atSeconds, time, text }]` -- the owner's comments at moments of the video sent with his standing package-review decision -- and `reviewCommentKind` (returned | returned_timed | approved_notes; owner TG 4836: `reviewComment` also carries an approval's notes for future videos, non-blocking, wake file line «Notes: Одобрено с замечаниями на будущее»); owner TG 4846: each timed comment is an ISSUE with id `<decisionId>.<n>` that outlives the package version (key: channel + video code or its recode alias) -- `yt-release-package/2` gains the optional `reviewReplies: [{ issueId, status: fixed | not_fixed | partly, text (1-2000), atSeconds? }]` written by whoever re-packages (read leniently: a malformed entry or an unknown issue is ignored, never a package problem; the replies the owner saw are kept in his next decision), plan packages gain `reviewIssues: [{ id, atSeconds, time, state: open | resolved | noted, thread: [{ by: owner | agent, kind?, status?, text, atSeconds?, time?, at }] }]` and `reviewIssueCounts`, and the wake file gains the section «Issues» (as of its decision); the owner resolves («Исправлено, принимаю») or follows up per issue with his next approve / return (Web UI only; no MCP path writes the review document); the wake file `REVIEW-DECISION-package-…` gains the section «Timed comments», one line `<seconds> s (<m:ss>): <text>` per comment, absent when none); `1.55.0` since owner TG 3700 (additive in shape: the Gemini video model is `gemini-omni-1.2-flash` at Google's 1.2 prices, `video.durationSeconds` any whole second 3-15 (at most 10 with a `lastFrame`), `gemini-omni-1.1-flash` a deprecated alias sent and recorded as 1.2, the catalog's video entries gain `durationSeconds` and `aliases`; the default `maxUsdPerJob` is $2 (owner TG 4789, was $1), which every clip fits (the largest, 1080p 15 s, about $1.58); a stored limit, the owner's own or one received through the shared Gemini settings, is kept, and at $1 a 720p 15 s clip ($1.06) and 1080p clips of 10 s or more are refused with `gemini_limit_exceeded` `per_job` until the owner raises it; Agent API `4.26.0` the same through `agent_gemini_*`); `1.54.0` since BL-271 (ADR 0075, additive: `factory_wait` below); `1.53.0` since BL-269 (FO-REQ-0055, ADR 0074, additive: `yt-release-package/2` `captions: [{ language, file, name, sha256 }]`
  is read and checked -- plan / calendar packages gain `captions` and the blocking codes `captions_missing` / `captions_invalid` (reason:
  `channel_disabled`, `not_horizontal`, `orientation_unknown`, `count`, `language`, `name`, `size`, `sha256`, `format`); the upload record
  `yt-release-upload/1` gains `videoSha256` (or null), `videoSizeBytes` and `captions: [{ trackId, language, name, sha256, at, by, verified?, pending? }]` (`pending: true` with `verified: false`: sent, YouTube
  still processing -- re-checked by the next add; the runner's record step keeps entries already there, one per track id, the later `at` wins);
  the factory gets no caption tool; Agent API `4.24.0` the same fields in `agent_get_publishing_calendar` (uploads gain `captions`, the step's
  outcome, once it ran)); `1.52.0` since BL-267 (PRD-REQ-0195 A, ADR 0073, additive: `factory_publishing_template_get` (READ) --
  `{ template: { format: 'week-template/1', channelId, versionId, contentHash, horizonWeeks, displayTimeZone, days: { mon..sun?: [{ kind:
  long | short, hours?, publishTimeUtc }] }, by, at } | null, proposal | null, matchRules: { shortMaxSeconds: 180, hoursTolerance: 0.1,
  time: exact_minute_utc, position: first_created } }` (bundle 2.5.48 reads exactly these); plan slots gain `dating { source: template |
  owner | null, state, position?, heldBy? }`, `foreignPublishAt`, `movedFrom`; `updatedBy` may be `producer`; `factory_publishing_plan_save`
  refuses `slot_dated` (the slot's video has a date on YouTube); `approvalStage` is always `packaged`; `replacesSlotId` holds nothing;
  Agent API `4.23.0` adds `agent_publishing_template_get` for the bound channel); `1.51.0` since BL-265 (PRD-REQ-0195 B, ADR 0072, additive: the plan / calendar packages gain `warnings`
  (codes that never block); the owner's package review gates the video (mp4 `sha256` + `sizeBytes`) only -- a re-package of only its
  packaging stays ready and a queued upload takes it (upload rows gain the error codes `media_changed` / `package_slot_changed`);
  `factory_release_recode` copies only a decision made before BL-265 (a media decision follows the V -> S alias; `review.carried`
  still names it); wake files gain the status `packaging_comment`); `1.50.0` = the BL-263 fix (owner TG 4584, ADR 0071 §4 amendment, additive: `factory_release_recode`
  carries the owner's package-review decision to the new manifest instead of refusing -- `release_recode_approval_standing` reason
  `package_review` gone; result `review: { carried }`; `release_recode_busy` reasons `review_carry_failed`, `manifest_changed`;
  read-back problem `review_carry`); `1.49.0` = BL-263 (ADR 0071, additive: video codes `V<n>` or `S<n>` -- `^(V|S)[1-9][0-9]{0,5}$`, `S` = a
  WWE Short whose number is the factory's piece number -- wherever a video number is taken or returned; `factory_video_create.video`
  (an S code reserved as given; `video_number_taken` 409 with `details.source`; a given V -> `validation_failed` reason
  `v_numbers_are_given`); `factory_video_list` state `recoded` + `recodedTo`, `series`; new WRITE tool `factory_release_recode`, see
  below); `1.48.0` = BL-261 (additive: `factory_release_folder_rename` -- WRITE, local: rename one release
  package's folder under `04 Videos/` and rewrite this computer's upload rows that name it; dry run; refused while the video is sent,
  processed, finished or paused here, unfinished on another computer, or cross-posting its file; no YouTube call); `1.47.0` = BL-256 (additive: `factory_publishing_plan_get` / `_list` -- `updatedBy` may be `owner`, who
  moved a slot's day or time in the app; his move revokes his approval of the old time); `1.46.0` = BL-257 (ADR 0070, additive: `factory_publishing_plan_get` / `_list` slot package problems gain `owner_review_pending` / `owner_review_returned` and the package gains `reviewComment` -- the owner reviews a channel's final packages in Media before they are ready; no factory tool decides); `1.45.0` = BL-253 (`factory_sfx_create_job` / `factory_music_create_job`); `1.44.0` = BL-250 (ADR 0057 amendment 1, additive: `factory_speech_get_status`'s `elevenlabs.accountLimit` -- the account's subscription as last read on this computer, its `characterLimit` the monthly threshold -- and `monthlyLimit { source: elevenlabs_account | settings, limitChars, usedChars, resetAt }`; a per_month `elevenlabs_limit_exceeded` adds `source` and `resetAt`); `1.43.0` = BL-243 (ADR 0063, additive: a plan slot's `statusCode` `video_deleted_on_youtube` with status `failed` -- its only package names a video deleted on YouTube: no date, nothing to approve); `1.42.0` = BL-242 (ADR 0062, additive: the plan's `approvalStage` and state `planned`, a slot's `approval: awaiting_package` and `fingerprint`, `package.manifestSha256` -- see the weekly plan tools below); `1.41.0` = BL-240 (ADR 0060, additive: `replacesSlotId` on plan slots, vetoed slots without an upload removable); `1.40.0` = BL-236 (FO-REQ-0050, ADR 0057, additive: the READ tools `factory_speech_get_status` / `factory_speech_get_job` / `factory_voice_list` and the WRITE tools `factory_speech_create_job` / `factory_voice_design` / `factory_voice_pick` / `factory_voice_update`); `1.39.0` = BL-235 (owner msgs 3806/3807, additive: the READ tool `factory_publishing_coverage`); `1.38.0` = BL-234 (FO-REQ-0048, ADR 0056, additive: `factory_live_get_status` gains `sources` -- each stream's source mode videos | segments, the segment library's availability, the selection and the segment and track playing); `1.37.0` = BL-233 (FO-REQ-0047, additive: `factory_live_get_status` gains `encoders` and `upload` -- this computer's stream encoders in numbers and whether an upload here is limited or held for them); `1.36.0` = BL-230 (`docs/roadmap/plans/PRIVATE_RUNTIME_REPOS_PLAN.md`, ADR 0043 amendment 1: `factory_media_create_runtime` checks every github.com source on GitHub -- a hidden repository is `runtime_repo_private_needs_token` with `details.repo` when no GitHub token is stored on this computer, `runtime_repo_not_visible_to_token` when the stored token cannot see it, `github_token_invalid` when GitHub refuses the token, `github_token_forbidden` on a 403 to the token that is not a rate limit (no Contents read, or SSO not authorized); an unknown commit is `not_found`; the owner's GitHub read token is entered in the Web UI only and reaches only the runtime build pod, no tool touches it; additive in shape); `1.35.0` = BL-229 part B (`docs/roadmap/plans/MUSIC_LIBRARY_PLAN.md` §3, ADR 0054 amendment 1, additive: `factory_plan_create` / `_import` / `_update` take the plan's `reviewForm` and each wave's `genre` and `reviewForm`; the owner's `owner_verdict` events carry `answers`; plans report version 6, written only when it carries a form, a genre or answers, else 5); `1.34.0` = BL-227 (`docs/roadmap/plans/LANGUAGES_REVIEW_PLAN.md`, ADR 0052, additive: the WRITE tool `factory_localization_report_checks` -- a check report on a translation change set, append-only, the newest current; it decides nothing); `1.33.0` = BL-225 (`docs/roadmap/plans/WEEKLY_PUBLISHING_PLAN.md`, ADR 0051, additive: the WRITE tool `factory_publishing_plan_save` and the READ tools `factory_publishing_plan_get` / `factory_publishing_plan_list` -- a channel's weekly plan, synced between the computers; only the owner approves a slot, in the Web UI); `1.32.0` = BL-223 (`docs/roadmap/plans/CHANNEL_BRANDING_PLAN.md`, ADR 0050, additive: the READ tool `factory_channel_get_branding` and the WRITE tool `factory_channel_save_branding` -- a channel's description, keywords and banner saved as a local draft; only the owner's «Применить» in the Web UI sends it to YouTube); `1.31.0` = BL-221 (`docs/roadmap/plans/CONTENT_UX_PLAN.md`, additive: `factory_video_list` videos gain `youtubeVideoId` -- the folder's `Vn_youtube.json`, else this computer's upload, else `video_registry.csv`; null while unknown -- `hasVideoFile` and `uploading` (an upload queued or running on this computer); a `Vn_youtube.json` may also be the owner's link of a video uploaded outside the app, `result: "linked"`, `linkedBy: "owner"`); `1.30.0` = BL-220 (`docs/roadmap/plans/RESTART_WHEN_IDLE_PLAN.md`, ADR 0049, additive: the READ tool `factory_restart_status` and the WRITE tools `factory_hold_restart` / `factory_release_hold`); `1.29.0` = BL-210 (`docs/roadmap/plans/CHANNEL_LOCALIZATIONS_PLAN.md`, ADR 0047, additive: the READ tool `factory_channel_get_localizations` and the WRITE tool `factory_channel_save_localizations` -- a channel's own name/description translations, saved locally; only the owner's «Применить» in the Web UI sends them to YouTube); `1.28.0` = BL-208 (`docs/roadmap/plans/GPU_START_FIXES_PLAN.md`, FO-REQ-0035, additive: `factory_media_start_session` answers `gpuSkipped`, a start whose candidates were all skipped with at least one stock reason waits instead of failing, skip entries carry `kind`; the availability log is snapshotted per CUDA minimum in use and its list/summary and `factory_media_get_gpu_stats` take `minCudaVersion?`; createPod sends `gpu.minCudaVersion`); `1.27.0` = BL-207 (`docs/roadmap/plans/LIVE_LOCALIZATIONS_PLAN.md`, ADR 0045: the WRITE tool `factory_live_save_localizations` -- the stream's title/description translations, local only -- and `factory_live_get_status` gains `localizations`, this computer only, in codes; additive); `1.26.0` = BL-206 (FO-REQ-0033, `docs/roadmap/plans/GPU_STATS_PLAN.md`: the READ tool `factory_media_get_gpu_stats` -- GPU availability per GPU × datacenter by hour and weekday and the sessions' GPU wait, from local data only; the availability log is snapshotted every 15 minutes and no longer stores per-datacenter NONE rows, so `factory_media_list_gpu_availability_log`'s rows lack them from then on while its summary counts stay the same; sessions show `firstApprovedAt`, `firstApprovedApproximate`, `gpuSkipped`; additive except the missing NONE rows); `1.25.0` = BL-205 (FO-REQ-0032, `docs/roadmap/plans/LIVE_SEGMENTS_PLAN.md`: `factory_live_get_status` gains `segments` -- this computer's segment settings (`enabled`, `lengthMinutes`, `switchHourUtc`, `recordingsPlaylist`), the running segment (`broadcastId`, `startedAt`, `switchDueAt`), the last 30 days (`broadcastId`, `startedAt`, `endedAt`, `overlapMs`, `rotation`, `recording`, `playlist`) and failure stages (`authorize | insert | bind | go_live | handover`); codes only, additive); `1.24.0` = BL-201 + BL-202 (FO-REQ-0031, same release: a pod whose container has not started within `settings.capacity.containerStartMinutes` (default 3) is terminated then and placed again up to `containerStuckRetries` (default 1), else `media_container_stuck`; capacity-log result `container_stuck` and `containerSeconds` / `bootSeconds`; sessions show `startStage` (placed | pulling_image | comfy_booting | ready) and `stageSince`; runtime build pods get the same limit) and FO-REQ-0030: a runtime test also checks each template's inputs against the runtime's `/object_info` -- `invalid: [{ nodeId, classType, input, problem: required_missing | unknown_input | bad_value | out_of_range, allowed? }]` per tested template, failing it on anything but `unknown_input`; `media_runtime_incompatible` also carries a template version's `invalid`; additive in shape); `1.23.0` = BL-200 (FO-REQ-0029, ADR 0043: pod runtime profiles -- the READ tools `factory_media_list_runtimes` / `_get_runtime` / `_list_comfy_releases` and the WRITE tools `factory_media_create_runtime` / `_test_runtime` / `_activate_runtime`; `runtimeId?` on `factory_media_start_session`; sessions show `runtimeId` and `comfyVersion`; `media_runtime_not_ready`, `media_runtime_incompatible`, `media_runtime_activation_disabled`; four settings; additive: with no active runtime every session runs the built-in ComfyUI as before); `1.22.0` = BL-134 (FO-REQ-0028, ADR 0042: `factory_media_pull_model` pulls from gated/private Hugging Face repos with the owner's read token stored on this computer -- never readable through any API; new errors `hf_token_missing`, `hf_token_invalid`, `hf_gate_not_accepted` with `details.repoUrl`; a pull and `factory_media_list_models` entries carry `licenseId` / `licenseUrl` from the repo card; `factory_media_get_settings` adds `settings.hfToken: "set" | "not set"`; additive); `1.21.0` = BL-180 (owner msg 2902: the three Veo 3.1 previews leave the Gemini catalog -- `factory_gemini_get_status` lists `gemini-omni-1.1-flash` as the only video model and `factory_gemini_create_job` refuses a Veo id, `gemini_invalid_params` field `model`; not additive); `1.20.0` = BL-194 stage 1 (`docs/roadmap/plans/VIDEO_COST_PLAN.md` §2, ADR 0040: the WRITE tool `factory_video_create` and the READ tool `factory_video_list` -- video numbers given by YT Manager; an optional `videoNumber` on `factory_media_create_job`, `factory_gemini_create_job`, `factory_storyboard_create` / `_update`, `factory_plan_create` / `_update`; jobs, storyboards and plans show `video`; stages 2-4, ADR 0041: the READ tool `factory_video_get_cost` -- one video's visual cost on every computer -- additive); `1.19.0` = BL-193 (ADR 0039: the Gemini limits are shared by every computer on one key -- `factory_gemini_get_status`'s `spend.account`, a create's per-day / per-month check against the key's spend, `otherComputersUsd` in a refusal when others spent; additive in shape); `1.18.0` = BL-189 (FO-REQ-0025 B: the WRITE tool `factory_storyboard_attach_render` -- the Operator's final file of the approved version for the owner's verdict; `factory_storyboard_get` gains `renders` and returns `picks` made on any computer -- additive); `1.17.0` = BL-188 (the READ tool `factory_jobs_list`: every computer's media jobs, RunPod and Gemini, in one list with the computer and its report's age -- codes only, additive); `1.16.0` = BL-184 (FO-REQ-0024, ADR 0038: storyboards -- the WRITE tools `factory_storyboard_create` / `_update` / `_submit` / `_reply` and the READ tools `factory_storyboard_get` / `_list`; `storyboardId` / `segmentId` on `factory_media_create_job` and `factory_gemini_create_job`, `storyboard` on plan items, the frame `role` on template image parameters, and the gate `storyboard_not_approved` -- additive, but a first/last-frame video from two different images is now refused without an approved storyboard); `1.15.0` = BL-179 (FO-REQ-0021: the video model `gemini-omni-1.1-flash` -- text-to-video, first frame, first + last frame, priced by Google's token counts; video catalog entries gain `frames`, `retiresOn` and, for Omni, `usdPerMillionTokens`; frames on a Veo model are refused before any call -- additive); `1.14.0` = BL-176 (FO-REQ-0019, ADR 0036: the READ tool `factory_live_get_status` and the WRITE tool `factory_live_map_sources` -- live streams, additive); `1.13.0` = BL-175 (FO-REQ-0018 §A–§G -- the phone mode of §G deferred by the owner --, DEV-RESP-0021: the owner's picks and "none fits", marker regions, reason chips and pick targets -- additive, no new tool); `1.12.0` = BL-174 (ADR 0035: the READ tools `factory_gemini_get_status` / `factory_gemini_get_job` and the WRITE tool `factory_gemini_create_job` -- images and video through Google's Gemini API within the owner's limits); `1.11.0` = BL-173 (FO-REQ-0017: the WRITE tools `factory_plan_request_recheck` / `factory_plan_withdraw_recheck`, re-check counts, events and `currentFile`); `1.10.0` = BL-172 (FO-REQ-0016: the READ tools `factory_media_get_gpu_availability` and `factory_media_list_gpu_availability_log`); `1.9.0` = BL-159 (FO-REQ-0011: `minCudaVersion` on `factory_media_start_session` and on a registry template, the host CUDA fields, `gpu.cudaVersions`, the early `media_gpu_host_incompatible` refusal); `1.8.0` = BL-157 (FO-REQ-0009: `factory_plan_move`, the events `plan_moved` and `group_reviewed`, `groups[].ownerNote`, `owner_verdict` per verdict with `device`); `1.7.0` = BL-155 (CUDA host check, FO-REQ-0007: jobs carry `errorCode`, `media_gpu_host_incompatible`, the `all jobs failed (release when done)` stop reason, `gpu.minCudaVersion` in `factory_media_get_settings`; `1.6.0` = BL-153, validator-rejected attempts in the owner's review queue, FO-REQ-0008; `1.5.0` = BL-143 generation plans; `1.4.0` = DEV-MSG-0001, default `releaseWhenDone`; `1.3.0` = FO-REQ-0005, `1.2.0` = BL-133 / ADR 0026, `1.1.0` = BL-132's media tools, `1.0.0` = the first four), independent of `AGENT_API_VERSION`.
- **Tools (a closed list; no YouTube call, all inputs `.strict()`):**
  - `factory_get_capabilities` — `{}` → `{ role: "factory_operator", factoryApiVersion, tools: [...], permissions: ["READ", "WRITE"], writeTools: [...] }`.
  - `factory_list_logical_paths` — `{}` → `{ paths: [{ name, description, configured: false } | { name, description, configured: true, path }] }` for every path, with THIS device's value.
  - `factory_get_logical_path` — `{ name }` → `{ name, path }`; errors `LOGICAL_PATH_NOT_CONFIGURED_ON_DEVICE` (defined, no value on this device; never an empty path) and `LOGICAL_PATH_NOT_FOUND`.
  - `factory_list_channels` — `{}` → `{ channels: [{ channelId, title, workspace: { configured: false } | { configured: true, path }, bound }] }`. No account identity, token, video or analytics data. Since 1.59.0 (BL-287 stage 2) `bound` is true for a YouTube channel; the owner's active draft channels follow with `bound: false` (see «Draft channels for agents»).
  - BL-133 tools (ADR 0026, Factory API 1.2.0). `factory_media_start_session` `{ channelId (connected), maxMinutes?, maxUsd? (default: the owner's factory per-session limits), templateId? (its registry `gpu` plan) | gpu? { candidates[], minVramGb?, maxPricePerHr? }, releaseWhenDone? }` → `{ session, approved, heldBy, gpuSkipped }` (WRITE): refused with `media_no_network_volume` (1.63.0, HTTP 409, details `{ reason: not_set | not_found, volumeId, hint }`) when no RunPod network volume is set or it no longer exists, before any row or pod (also when `templateId` is given); approved by the factory only within ALL factory limits (switch, per session, factory day, factory month -- running factory sessions count with their full cap) and the device limits; otherwise `pending` with `heldBy` naming the limit. `gpuSkipped` (1.28.0, BL-208): `[{ gpuTypeId, kind: stock | config, reason }]` from one RunPod catalog read made at start (the start reuses it), `[]` = none skipped, null = the catalog could not be read or the request is held; a reason names its bound `(Settings)` / `(session)`. All candidates skipped with at least one `stock` skip → the session waits (`waiting_capacity`) instead of failing; only `config` skips fail at once. `factory_media_get_session` `{ sessionId? }` → `{ session }` | `{ sessions }` (READ, own sessions only). `factory_media_stop_session` `{ sessionId }` → `{ session }` (WRITE, own sessions: pending withdrawn, waiting ended at no cost, pod terminated). `factory_media_create_job` `{ sessionId, templateId, params }` → `{ job }` (WRITE; own running session; inputs/outputs in the session channel's workspace; `createdBy: factory`), `factory_media_get_job` `{ jobId? | sessionId }` (READ), `factory_media_cancel_job` `{ jobId }` (WRITE). `factory_media_capacity_log` `{ since?, gpuTypeId?, limit? }` → `{ attempts: [{ at, sessionId, datacenterId, gpuTypeId, pricePerHr, result: placed|no_capacity|error, detail }] }` (READ, 90 days). Any other session/job → `media_session_not_found` / `media_job_not_found`.
  - BL-155 (Factory API 1.7.0, `docs/roadmap/plans/CUDA_HOSTS_PLAN.md`, FO-REQ-0007, additive). Every job in `factory_media_get_job` / `create_job` / `cancel_job` carries `errorCode`: `"media_gpu_host_incompatible"` when its `error` says the host's CUDA driver is too old ("CUDA driver version is insufficient", "NVIDIA driver on your system is too old"; not "no kernel image is available", a GPU-architecture mismatch), else `null` -- derived from the text on each read, nothing stored (the channel tools' job shape is unchanged). A session start whose every placement (the first + at most 2 more) landed on an incompatible host fails with `media_gpu_host_incompatible` (503). A release-when-done session whose every job failed stops with `stopReason: "all jobs failed (release when done)"`; others keep `released after last job ...`. `factory_media_get_settings` `gpu` adds `minCudaVersion`.
  - BL-159 (Factory API 1.9.0, `docs/roadmap/plans/PER_SESSION_CUDA_PLAN.md`, FO-REQ-0011, additive). `factory_media_start_session` takes `minCudaVersion?` (one of `gpu.cudaVersions`; the tool checks the shape, the media core the list): the session's own minimum host CUDA. With `templateId` the template's `minCudaVersion` applies unless the call gives one (the call wins, also when lower); the `templateId` is therefore looked up even when `gpu` is given, so an unknown one is now `media_template_not_found` (1.8.0 ignored it then). Channel agents (`agent_request_media_session`) and the Web UI cannot set a session's minimum. It may only RAISE the owner's setting: each placement uses the higher of the two (owner 12.8: 13.0 → 13.0, 12.4 → 12.8, none → 12.8), recomputed at every start and capacity retry; that value drives `allowedCudaVersions`, the host check and `media_gpu_host_incompatible` exactly as in 1.7.0. Session reads (`factory_media_get_session`, and the Agent API's session reads -- additive, no Agent API bump) add `minCudaVersion` (the session's own, null = none), `usedMinCudaVersion` (the last placement attempt's; null = no filter, or none attempted yet -- the start's own answer can still show null) and `hostCudaVersion` (the current pod's host; read once the pod runs, with or without a minimum; null until known and again after a re-placement). `factory_media_capacity_log` entries add `hostCudaVersion` (a `placed` entry's host once known, else null). `factory_media_list_templates` entries add `minCudaVersion`. `agent_create_media_job` can refuse with `media_gpu_host_incompatible` the same way. `factory_media_get_settings` adds `gpu.cudaVersions` (`11.8`, `12.0`–`12.9`, `13.0`, ascending). `factory_media_create_job` and `factory_plan_run_stage` / `factory_plan_rerun` refuse with `media_gpu_host_incompatible` (nothing created; a plan run does not turn it into `plan_mismatch`) when the job's template declares a minimum above the session host's KNOWN CUDA; an unknown host is never refused. RunPod's API as used gives the host's CUDA version only, no driver number.
  - BL-172 (Factory API 1.10.0, `docs/roadmap/plans/GPU_AVAILABILITY_PLAN.md`, FO-REQ-0016, additive; both READ, no pod, no cost).
    - `factory_media_get_gpu_availability` `{ gpuTypeIds?[1–50], dataCenterIds?[1–50], minVramGb? (0–1024; default the Settings' GPU memory minimum, 24 when unset), minCudaVersion? (one of `gpu.cudaVersions`; default the Settings' minimum) }` → `{ availability: { checkedAt, cloud (always `SECURE`: network volumes exist only there, whatever the Settings' cloud), volumeDataCenterId (the configured volume's; null = none), minVramGb, minCudaVersion, gpus: [{ gpuTypeId, displayName, vramGb, pricePerHr, stock, cudaAvailable, dataCenters: [{ dataCenterId, stock, networkVolume, s3Api }] }], dataCenters: [{ dataCenterId, region, countryCode, networkVolumeTypes, s3Api }] } }`. Two live RunPod catalog reads through the media gateway (its switch applies: `media_gateway_disabled`; no credentials: `media_generation_not_configured`).
      - `pricePerHr` is Secure Cloud's on-demand USD/h for one GPU, per GPU type: RunPod gives no per-datacenter price. `stock` is NONE | LOW | MEDIUM | HIGH (RunPod publishes no thresholds).
      - The catalog is asked with `minCudaVersion`, which counts stock only on hosts with at least that CUDA (live read 2026-10-10: with 13.0 an A100 SXM went from HIGH to MEDIUM and AMD GPUs to NONE; 12.8 changed nothing, as every listed host had 12.8 or newer).
      - `cudaAvailable`: whether a CUDA version at or above `minCudaVersion` has capacity now, for the GPU type as a whole. With a minimum, RunPod lists only the versions at or above it, so none listed is `false`; `null` only when no minimum is set and RunPod lists no version.
      - A datacenter missing from a GPU's `dataCenters` had no stock for it. `networkVolume`: RunPod offers network volumes there (`networkVolumeTypes` non-empty). `s3Api`: the datacenter is on RunPod's documented S3-endpoint list (`RUNPOD_S3_DATACENTERS` in the media gateway), not a live check; YT Manager reaches a volume only over S3.
      - GPUs sort by memory, price, id; the top-level `dataCenters` by id; a GPU's own `dataCenters` keep RunPod's order. An unknown filter value gives empty lists. Stock can change between this read and a pod start; the capacity log stays the record of real attempts.
    - `factory_media_list_gpu_availability_log` `{ since?, until? (ISO date-times, inclusive), gpuTypeId?, dataCenterId?, limit? (1–5000, default 1000), summary?, minCudaVersion? (1.28.0; default the Settings' minimum) }` → `{ log: { intervalHours: 0.25 (3 before 1.26.0), retentionDays: 90, lastSnapshotAt, minCudaVersion (1.28.0: the minimum read, null = none), minCudaVersions (the minimums with snapshots in the range, ascending), rows: [{ at, gpuTypeId, dataCenterId, stock, pricePerHr, minCudaVersion }] } }`, newest first (within a snapshot by GPU, then datacenter); with `summary: true` instead `{ log: { …, summary: { snapshots, firstAt, lastAt, entries: [{ gpuTypeId, dataCenterId, snapshots, stock: { HIGH?, MEDIUM?, LOW?, NONE?, UNKNOWN? } }] } } }`, counted over every matching row (`limit` does not apply). Local only, no RunPod call.
      - The server stores a snapshot when the newest is 14 minutes old (nominally every 15 minutes since 1.26.0, BL-206; every 3 hours before), checked every 5 minutes (the first about 5 minutes after start), only while the media gateway is on and RunPod is configured, and never during a snapshot import or in recovery mode. A failed reading is logged and retried 15 minutes later (an hour before 1.26.0).
      - Each snapshot: every GPU of 24 GB or more (fixed, not the Settings' minimum), Secure Cloud (network volumes exist only there), with the Settings' CUDA minimum. Per GPU an overall row (`dataCenterId` `"*"`, always stored, NONE included) and a row per datacenter that offers network volumes where RunPod listed the GPU with a level other than NONE (`null` = listed without a level, shown as `UNKNOWN` in the summary). Since 1.26.0 a datacenter without a row in a snapshot was NONE there; snapshots taken before also stored those NONE rows (they are not rewritten). Datacenters without network volumes are not stored.
      - `summary` (1.26.0): `snapshots` / `firstAt` / `lastAt` are the snapshots taken in the time range (`gpuTypeId` / `dataCenterId` do not narrow them); an entry's `snapshots` are those its GPU was read in and its NONE = those snapshots − its other levels, so old and new snapshots give the same counts as when NONE was stored. A GPU × datacenter that was NONE in every snapshot of the range has no entry -- unless `gpuTypeId` and `dataCenterId` are both given, then it is one all-NONE entry.
      - Kept 90 days, device-local (`media_gpu_availability_log`, schema v81, and `media_gpu_availability_snapshots`, schema v100 -- one row per snapshot: `at`, `rows`, `min_cuda_version`, backfilled from the log's distinct times; since schema v102 the snapshots are in `media_gpu_availability_cuda_snapshots`, keyed by `(at, min_cuda_version)`, `''` = no minimum, the v100 rows copied and the v100 table left unused): each computer keeps its own log.
      - 1.28.0 (BL-208): a tick takes one snapshot per CUDA minimum in use -- the Settings' plus every installed template's `minCudaVersion` (none anywhere: one without a filter) -- all at the same `at`, each due, failing and retried on its own. Every row and count of a read is of one minimum's snapshots only (`minCudaVersion?`, default the Settings'), so two minimums never count as two snapshots.
  - BL-206 (Factory API 1.26.0, `docs/roadmap/plans/GPU_STATS_PLAN.md`, FO-REQ-0033; READ, local, never calls RunPod, no cost).
    - `factory_media_get_gpu_stats` `{ from?, to? (ISO date-times; default the last 7 days to now), gpuTypeIds?[1–50], dataCenterIds?[1–50], hoursUtc?: { from 0–23, to 1–24 } (UTC, `to` exclusive; `from` > `to` wraps past midnight), weekdays?: [1 = Monday … 7 = Sunday], includeSessions? (default false), minCudaVersion? (1.28.0; default the Settings' minimum) }` → `{ stats: { from, to, hoursUtc, weekdays, intervalMinutes: 15, minCudaVersion, minCudaVersions (1.28.0), snapshots, availability: [...], sessions: {...} } }` -- the availability counts one CUDA minimum's snapshots. `from` after `to`, a window over 90 days, or `hoursUtc.from` = `hoursUtc.to` → `invalid_request` (400); a malformed field → `validation_failed`.
      - `availability[]` per GPU × datacenter (`"*"` = RunPod's overall stock; listed only without `dataCenterIds`, or when `"*"` is named), counted inside the hour/weekday window: `snapshots` (those the GPU was read in), `inStock` (a level LOW / MEDIUM / HIGH), `inStockShare` (0..1, 4 decimals, null without snapshots), `unknown` (listed there without a level: neither in stock nor NONE), `stock` per level, `byHourUtc[24]` and `byWeekday[7]` (index 0 = Monday), each `{ snapshots, inStockShare }`. NONE = snapshots − the stored rows of other levels (old and new snapshots alike). A named datacenter without any stored row gets an all-NONE entry per GPU. Counted in SQL per UTC hour and ISO weekday, never row by row.
      - `sessions`: the sessions of THIS computer first approved in the window (any requester -- owner and factory --, filtered by first-approval hour/weekday, by datacenter, and by GPU: a candidate or the GPU obtained): `count`, `ready` (ComfyUI answered), `failed`, `stopped` (ended before ready otherwise: a stop, a reject, an app restart), `open`, `failureRate` (failed / (ready + failed)), `medianWaitMinutes`, `p90WaitMinutes` (nearest rank: the k-th smallest wait, k = ceil(p/100 × n), over the ready sessions; failures excluded), `approximateWaits`, `failures: { reason: n }` (the code the session's error starts with before a `:`, e.g. `media_no_capacity`; any other error text is `other`), `byCandidates: [{ candidates, ...the same counts }]`, `byGpu: [{ gpuTypeId (obtained), ready, medianWaitMinutes, p90WaitMinutes }]`; with `includeSessions` also `list` (newest first, at most 500, `listTruncated`) of wait records `{ sessionId, requestedBy, status, outcome: ready | failed | stopped | open, candidates (the ordered, de-duplicated list a start tries: the session's own plan, else the Settings' GPU and fallback list as they are now; null when the stored plan is unreadable -- that session alone, the call still answers), datacenterId, firstApprovedAt, waitApproximate, readyAt, waitMinutes (readyAt − firstApprovedAt), gpuTypeId (obtained), capacityAttempts, skipped, failureReason, usdCharged }` -- no channel, reason text or error text.
      - The wait starts at the session's first approval: `media_sessions.first_approved_at` (v100) is written once at the approval and never moved by a capacity retry or a re-placement (`approvedAt` is, as before). Sessions from before v100 got the earliest capacity attempt as their first approval (`firstApprovedApproximate` / `waitApproximate` true); a session without attempts has none and is not counted. `gpu_skipped_json` keeps the candidates the first placement skipped before any try with their reason (e.g. `not offered in EU-RO-1 (the volume's datacenter)`; `[]` = none; null = no placement recorded). Session reads (`factory_media_get_session`, the Agent API's session reads -- additive, no Agent API bump) add `firstApprovedAt`, `firstApprovedApproximate` and `gpuSkipped`.
  - BL-143 generation plans (Factory API 1.5.0, ADR 0029). Writes pass the device mutation gate. Plan writes are recorded in `generation_plan_events` with actor `factory`; report rows carry `reportedBy: factory`.
    - `factory_plan_create` `{ planId, title, channelId, budget?, note?, stages[], groups?, items? }`;
    - `factory_plan_import` `{ plan: <ytm-generation-plan/1 file> }` → `+ linkedJobs, importedResults`; the file's `groups: [{ groupId | id, title?, dependsOn?, note? }]` are kept (BL-154, FO-MSG-0010; a group only named by items gets its id as title). A plan's spend counts its linked sessions plus sessions in no plan that ran one of its jobs (an imported plan's earlier sessions).
    - `factory_plan_update` `{ planId, title?, note?, budget?, addStages?, upsertGroups?, upsertItems?, removeStageIds?, removeGroupIds?, removeItemKeys? }`;
    - `factory_plan_close` `{ planId, status: completed|cancelled, note? }` (status only);
    - `factory_plan_report` `{ planId, rows[≤200]: { stageId (not in_app), itemKey, attemptRef, result: done|failed|accepted|rejected, note?, auditionFile? (relative to Sent to YTM), checks?[≤50]: { id, label?, value?, unit?, threshold?, pass, severity: info|warn|fail, atSeconds?, detail? }, metrics?, rating? (1-10), reasons?, markers? } }` → `{ stored }` (idempotent per plan/stage/item/attempt, all-or-nothing; a relayed `owner_review` row never replaces the owner's own verdict → `plan_mismatch`);
    - `factory_plan_run_stage` `{ planId, sessionId, itemKeys? | groupId? }` and `factory_plan_rerun` `{ planId, sessionId, itemKey, seed? }` → `{ created: [{ itemKey, jobId, seed }], skipped: [{ itemKey, missing, reason }], stoppedAt }`.
      - Jobs are created only in a running session the factory started for the plan's channel.
      - Every job's template and params are checked first: a `plan_mismatch` creates none. Input files are checked only when each job is created.
      - The seed goes to the template's `seed` parameter. An item that lists seeds is never run without one; when its seeds run out it is listed in `skipped` (`rerun` refuses).
      - At most 200 jobs per call; runs of one plan are serialized; `rerun` respects `maxAttempts`;
    - `factory_plan_clone_group` `{ planId, groupId, newGroupId, title?, paramsPatch?, seeds? }`.
    - **BL-157 (Factory API 1.8.0, ADR 0031, `docs/roadmap/plans/SERVERS_MEDIA_PLAN.md`, FO-REQ-0009, FO-MSG-0011, additive).**
      - **`factory_plan_move`** `{ planId, channelId, checkOnly? }` → `{ planId, from, to, checked, missing (≤ 500), missingCount, unfinishedJobs, moved }`.
        - Every distinct `auditionFile` of the plan's result rows and every reference `file` is checked in the target channel's `99 Data Exchange/Sent to YTM/` by the player's rules (BL-175 phase 3: a `From YTM/gemini/<jobId>/…` path in that channel's `99 Data Exchange/From YTM/gemini/<jobId>/` -- copy it to the same folder; a copy into Sent to YTM does not count).
        - `checkOnly` changes nothing.
        - Refused with `plan_invalid`, nothing changed, when:
          - a file is missing (`details: { checked, missing, missingCount }`);
          - a job of the plan is queued or running (`details.unfinishedJobs`);
          - the target is the same channel, is not connected, or has no workspace here.
        - Refused with `plan_closed` for a closed plan, and `plan_not_found` for an unknown one.
        - On success the event `plan_moved { from, to, checked }` is recorded.
        - Jobs, sessions, results, verdicts, events and spend stay with the plan.
        - Afterwards `auditionFile`s and references resolve in the new channel. A job output without an `auditionFile` resolves in the channel the job ran on. Runs and plan-linked sessions need the new channel.
      - **Groups** carry `ownerNote`: the owner's note on the wave. The factory's `note` is never overwritten by it, and `upsertGroups` keeps it.
      - **New event `group_reviewed { groupId, accepted, rejected, overridesValidator }`.** It is recorded once each time the owner's verdicts take a wave's waiting count to zero, here or applied from another device.
      - **`owner_verdict` events** now come one per verdict, from the verdict history, each with `device`. A verdict from before 1.8.0 still gives one event from its row.
    - **BL-175 images and video (Factory API 1.13.0, `docs/roadmap/plans/VISUAL_REVIEW_PLAN.md`, FO-REQ-0018, DEV-RESP-0021, additive).**
      - **Inputs:** `factory_plan_create` / `factory_plan_import` take `reviewReasons` (the plan's reason chips, ≤ 20 × ≤ 60, distinct) and `groups[].reviewReasons` (the wave's, which win); `factory_plan_update` takes `reviewReasons` (null removes) and `upsertGroups[].reviewReasons`; items take `pickTarget` (1..targetCount; default 1 for `fixed`, `targetCount` for `until_accepted`; outside → `plan_invalid`). Every marker (verdict, report row, re-check, re-check answer) takes an optional `region { x, y, r }` (0..1: x of the width, y of the height, r of the shorter side; for an image `start` 0; for a video the frame at `start`).
      - **`factory_plan_get`:** items gain `pickTarget`, `picks: [{ attemptRef, device, at, note }]`, `noneFits: { note, device, at, attempts } | null`, `notChosen`; groups gain `counts.picked` / `counts.noneFits`; the owner-review stage's `accepted` count includes picks. Attempts that only external stages report count in `attempts`, `accepted` (picked or accepted at the final stage) and `missing`. Only a pick on an attempt that is in the owner's queue and counted (an in-app attempt or one an external stage reports) shows and decides its item; a ref only a relayed verdict names cannot be picked. Events: `owner_pick { itemKey, attemptRef, device, note?, overridesValidator? }`, `owner_unpick { itemKey, attemptRef, device, reason: withdrawn | moved | rejected | none_fits | left_queue }` (`rejected`: an owner verdict, own, from another computer, or a `rejected` / `failed` review-stage row relayed by `factory_plan_report`; `left_queue`: the picked attempt left the owner's queue -- a report row of the stage right before the review failed it, or rejected it while the plan does not show rejected attempts, or a plan change took it out -- `factory_plan_update`, or the owner's Web `review-rejected` switch with this computer's name as `device` (`reviewRejected` off, a stage removed)), `owner_none_fits { itemKey, device, note, attempts }` or `{ itemKey, device, cleared: true }`, `peer_pick { pickId, fromDevice, itemKey, attemptRef?, action, unchanged? | superseded?, reason? }`; `group_reviewed` gains `picked` / `noneFits`. `factory_plan_todo.waitingReview` leaves out picked and not-chosen attempts.
    - **BL-173 re-checks (Factory API 1.11.0, `docs/roadmap/plans/PLAN_RECHECKS_PLAN.md`, FO-REQ-0017, DEV-RESP-0020, additive).** An attempt the owner already rated goes back to the owner, stored apart from the result rows (`generation_plan_rechecks`, schema v82, device-local on the plan's device).
      - **`factory_plan_request_recheck`** (WRITE) `{ planId, itemKey, attemptRef, recheckId ([A-Za-z0-9][A-Za-z0-9._-]{0,119}, unique in the plan), kind: revision | question, title (≤ 60), note (≤ 1000), auditionFile? (revision only and required, relative to Sent to YTM), markers? (≤ 50, `{ start, end?, note? }`), checks? / metrics? (as report rows) }` → `{ recheck }`.
        - The same id with the same content returns the stored re-check (no second event); other content → `plan_recheck_exists` (409).
        - Refused: `plan_closed`; `plan_mismatch` with `details.reason` `not_rated` (no verdict at the review stage -- own, relayed, or one from another computer not applied yet), `recheck_open` (one per attempt), `revision_without_file`, `question_with_file`, or an unknown item/attempt; `plan_invalid` with `file_missing`, `unsupported_type` (not a type the review player plays), `no_workspace`.
        - Event `recheck_requested { recheckId, kind, itemKey, attemptRef, title }`. `previousVerdict` = the attempt's verdict at opening (result, rating, reasons, markers, note, device, at).
      - **`factory_plan_withdraw_recheck`** (WRITE) `{ planId, recheckId, note? }` → `{ recheck }`; event `recheck_withdrawn { recheckId, itemKey, attemptRef, note? }`; not open → `plan_recheck_closed` (409, `details.status`).
      - **The owner's answer** (Web, below): a verdict (a revision; a question's change) replaces the review-stage row and adds a history row with `recheckId` (`owner_verdict { …, recheckId }`); a question's "keep" adds a history row with `kept` and the note only -- no `owner_verdict`, no count moves. Either way `recheck_answered { recheckId, kind, itemKey, attemptRef, kept, result, device, note? (kept) }`. `group_reviewed` only when the answer wrote the attempt's first review row (a re-check opened on a verdict still on its way from another computer).
      - **Reads:** `factory_plan_todo` → `rechecks: [{ recheckId, kind, itemKey, attemptRef, openedAt }]` (open ones). `progress.rechecksOpen` and `groups[].counts.rechecks` count the open ones (never `waitingReview`, notices or badges). `factory_plan_get` → `progress.rechecks[]`: every re-check with `status` (open | answered | withdrawn), `answer`, `withdrawNote`, `closeReason` and `currentFile` (the newest accepted revision's file, else the attempt's latest reported `auditionFile`; null = job output only) -- the file to deliver.
      - **Move / close:** `factory_plan_move` is refused (`plan_invalid`, `reason: recheck_open`) while a re-check is open and also checks the files of open re-checks and accepted revisions; closing a plan withdraws open re-checks (`recheck_withdrawn { …, reason: "plan_closed" }`).
      - **Two answers from two computers:** the newer verdict wins the row (both stay in the history); when it is a later verdict on an already answered re-check it becomes the re-check's `answer` (`recheck_answered { …, replaced: true }`), so `currentFile` agrees with the verdict. A late answer to a re-check that a later re-check of the same attempt replaced is kept in the history only (`peer_verdict { superseded: true }`).
    - Phase 3 (FO-MSG-0009), A/B references:
      - `factory_plan_create` / `import` take `references: [{ id, label, file (relative to Sent to YTM), lufs?, lra?, truePeak? }]` (≤ 50; BL-175 phase 2: also png/jpg/webp/mp4/webm -- the owner compares a picture or clip with them; the music A/B offers only sound references; phase 3: a `file` may be a `From YTM/gemini/<jobId>/<file>` Gemini output in place);
      - `factory_plan_update` takes `upsertReferences` / `removeReferenceIds`;
      - a `factory_plan_report` row takes `referenceIds` (≤ 5 of the plan's references, e.g. the nearest library tracks; unknown → `plan_mismatch`);
      - `factory_plan_get` progress carries `notices` (stage_complete, budget_80/100, plan_complete, attempts_exhausted, review_waiting `{ count, passed, rejected }` since 1.6.0), and takes `latest: true` for the newest 500 events.
      - 1.6.0 (BL-153): `reviewRejected: boolean` on create/import/update (default false) -- validator-rejected attempts that can be played (an `auditionFile` or a job of the plan) also wait for the owner; they never count as pending, so generation is not held up. `owner_verdict` events carry `overridesValidator: true` when the owner accepts an attempt an earlier stage rejected.
      - `plan_complete` means every item reached its target and nothing is waiting for a later stage.

    Reads:
    - `factory_plan_get` `{ planId, since?, latest? }` → `{ plan, progress, events, more, cursor }`. Events are returned oldest first, at or after `since`. Times have one-second resolution, and a complete page's cursor looks back 60 s (some events are stamped just before they are written), so events repeat across calls; dedupe them. `more` means call again with `cursor`. More than 500 events in one second: the excess of that second is skipped;
    - `factory_plan_list` `{ status?, channelId? }` → `{ plans }`;
    - `factory_plan_todo` `{ planId }` → `{ short, waitingReview: [{ itemKey, attemptRef, validator: passed | rejected }], rerun }`.

    Optional `planId` / `itemKey` / `seed` on `factory_media_create_job` and `planId` on `factory_media_start_session` (checked by the plans module). Jobs and sessions report `plan` / `planId`. Errors: `plan_not_found` (404), `plan_closed` (409), `plan_mismatch` (422), `plan_invalid` (422).
  - BL-143 Web routes (session required):
    - `GET /api/generation-plans`;
    - `GET /api/generation-plans/[planId]?since=`;
    - `GET .../review`;
    - `POST .../verdict` `{ itemKey, attemptRef, result: accepted|rejected, rating?, reasons?, markers?, note? }`;
    - `POST .../group-note` `{ groupId, note }`;
    - `POST .../rerun-request` `{ itemKey, attemptRef?, note? }`;
    - `POST .../close` `{ status }`;
    - Phase 2, other devices' plans:
      - `GET /api/generation-plans/peers` → `{ devices: [{ deviceId, hostname, updatedAt, stale, plans }], outgoing }` (read-only);
      - `POST /api/generation-plans/peers/[deviceId]/[planId]/verdict` (as `.../verdict`): only for an active plan and an attempt in that device's latest report; carried there in this device's sync report;
      - `GET /api/generation-plans/peers/[deviceId]/[planId]/audition`: the file that report names, from this device's copy of the channel workspace, under the same rules as below.

      Sync-gateway family `generation-plans` (Merge tab "Generation plans"): report `ytm-generation-plans` v1 -- version 2 since BL-157 (below), which still reads v1.
    - Phase 3:
      - `GET /api/generation-plans/summary` → `{ waitingReview, waitingPassed, waitingRejected, local, otherDevices }` -- replaced by BL-157 (below): the answer is now per channel, `{ activeChannelId, waitingReview, waitingPassed, waitingRejected, channels }`, and `local` / `otherDevices` are gone;
      - `POST /api/generation-plans/[planId]/review-rejected` `{ reviewRejected: boolean }` -- the owner's switch (BL-153), a `plan_updated` event by the owner;
      - `GET .../reference?id=` (and `.../peers/[deviceId]/[planId]/reference?id=`): a plan reference's file, under the same rules as the audition below;
      - `GET .../review` also returns `references`.
    - BL-157 (ADR 0031, `docs/roadmap/plans/SERVERS_MEDIA_PLAN.md`):
      - **Media is the active channel's.** The channel is resolved on the server (ADR 0004 (b)).
        - `GET /api/generation-plans` and `.../peers` list only plans of the session's active channel; with none active they list nothing.
        - Every `[planId]` and `peers/[deviceId]/[planId]` route answers a plan of another channel with `plan_not_found` (404). The one exception is a claim release (`release: true`): it only removes this device's own claim, so it needs no channel (it works right after a channel switch).
        - `GET /api/media-generation/jobs?scope=active` lists the active channel's jobs.
      - **`GET /api/generation-plans/summary`** → `{ activeChannelId, waitingReview, waitingPassed, waitingRejected, channels }`.
        - The top-level counts are the active channel's. `activeChannelId` names that channel (null when none is active); the bell leaves out exactly that one.
        - `channels` holds one row per channel connected here: `{ channelId, waitingReview, waitingPassed, waitingRejected, plans: [{ planId, title, device, waiting }], batches: [{ planId, groupId, title, waiting }], notices: [{ planId, planTitle, device, notice }] }`. Counts and names only (plan, wave and stage titles, notice kinds, the other device's name), never tracks, files or verdicts.
      - **`POST .../verdict`** (local and peer) takes `replace?: boolean`. Without it, an attempt that already has a verdict is refused with `plan_verdict_exists` (409) and `details.existing: { result, rating, device, at }`. "Already has a verdict" includes one given here, one relayed by the factory, one sent from here, and one on its way from another device.
      - **`POST .../claim`** and **`POST /api/generation-plans/peers/[deviceId]/[planId]/claim`**:
        - The body is `{ scope: attempt|group, itemKey?, attemptRef?, groupId?, release? }`, and the answer is `{ claimId, until }`.
        - A claim says "being reviewed on this computer" and lasts 90 seconds (BL-162; was 10 minutes); calling again renews it (the review screen does every 30 s).
        - The report is published at once, and (BL-162) this device's presence file `<sync folder>/generation-plans/global/<deviceId>.presence.json` (`ytm-review-presence` v1: `{ format, version, deviceId, hostname, updatedAt, claims }`) is rewritten at once.
      - **`GET .../claim`** and **`GET /api/generation-plans/peers/[deviceId]/[planId]/claim`** (BL-162) → `{ claims }`: the other computers' live claims on that plan, read from their presence files (a device without one: from its report). Active channel's plan only (404 otherwise). The review screen polls it every 3 s.
      - **`POST /api/generation-plans/peers/[deviceId]/[planId]/group-note`** (BL-162, FO-REQ-0013 §2.3) `{ groupId, note: string|null }` → `{ note: { noteId, planId, ownerDeviceId, groupId, note, at } }`: the owner's wave note on another device's plan, carried in this device's report (version 3); that device applies it when it was written after the wave's last owner-note change. Active channel's plan only (404); `plan_invalid` with `details.reason: "peer_update_required"` when that device's report is below version 3; `plan_closed`, `plan_mismatch` (unknown wave). On the owning device the note shows as `groups[].ownerNote` and as a `group_note` event `{ groupId, note, noteId, fromDevice, writtenAt }` (`superseded: true` when a later-written note was already there) -- also visible to the factory in `factory_plan_get`; a note written on the owning device itself now carries `writtenAt` too.
      - **`GET .../review`** also returns `batches` (wave context) and `claims` (the other devices' live claims). An entry carries `history` when it has verdicts, and `pendingFrom` while a verdict from another device is on its way.
      - **`GET /api/generation-plans`** and **`GET .../[planId]`** show the owner's view of progress: a track whose verdict is on its way from another device no longer counts as waiting (items, waves, the `review_waiting` notice). `factory_plan_get` / `factory_plan_list` keep the plain progress.
      - **Only the factory links a job or a session to a plan.** `agent_create_media_job` refuses a `plan` field and `agent_request_media_session` a `planId` (`validation_failed`). `POST /api/media-generation/jobs`, `POST /api/media-generation/sessions` and the CLI `media job-create` drop them.
      - **`GET .../peers`** also returns `claims`, each device's report `version`, and (BL-162) `outgoingNotes` (the wave notes sent from here, active channel's plans only).
      - **BL-173 re-checks (Web):** `GET .../review` also returns `rechecks` (the open re-checks as review entries with `recheck`; one answered on another device and not applied yet carries `verdict`, `pendingFrom` and `pendingKept`). `POST .../recheck` `{ recheckId, result, rating?, reasons?, markers?, note? }` or `{ recheckId, kept: true, note? }` → `{ recheck }` (`plan_recheck_closed` when not open or answered on another device; `plan_mismatch` `revision_needs_verdict` for "keep" on a revision; `validation_failed` for any other shape). `GET .../recheck-audition?recheckId=` (loopback only, Range): the revised file, or a question's attempt's current file. Another device's plan: `POST /api/generation-plans/peers/[deviceId]/[planId]/recheck` (same body; the re-check must be open in that device's report, once from here, else `plan_recheck_closed`) and `GET …/peers/[deviceId]/[planId]/recheck-audition?recheckId=`. `.../audition` plays an attempt's accepted revision once there is one. Report version 4 (below).
      - **BL-175 picks (Web):** `GET .../review` also returns `reviewReasons { plan, groups }` and `pickItems [{ itemKey, pickTarget, noneFits }]`; entries carry `media` (`audio` | `image` | `video` | null, by the played file), `picked { device, at, note }` and `notChosen`. `POST .../pick` `{ itemKey, attemptRef?, action: pick | unpick | none_fits | clear_none_fits, note? }` (pick/unpick name the attempt; none_fits needs a note) → `{ itemKey, outcome: applied | unchanged, picks, noneFits }`; `plan_mismatch` with `details.reason` `unknown_attempt` (also an app attempt whose job failed, was interrupted or cancelled) | `rejected` (a `rejected` verdict, or a `failed` one the factory relayed), or `withdrawn_later` | `none_fits_later` | `picked_later` (a newer action already decided it -- e.g. this computer's clock runs behind the other's). The owner's action first applies the pick actions still on their way from other computers (as the tick would), then is weighed against the stored picks. Another device's plan: `POST /api/generation-plans/peers/[deviceId]/[planId]/pick` (same body) → `{ pick }`, carried in this device's report (refused `plan_invalid` `peer_update_required` while that device's report is below v5). `GET .../peers` also returns `outgoingPicks`. `GET .../preview?itemKey=&attemptRef=` and `GET …/peers/[deviceId]/[planId]/preview?…` (loopback only): a JPEG of an image attempt, at most 480 px a side (the original when none can be made); 415 for anything that is not an image.
      - **BL-175 phase 2 (FO-REQ-0018 §E–§F, screen only, no new field):** a picture or clip on the review screen is compared with another attempt, a picture/clip reference (`references[]`, the row's `referenceIds` first) or -- a revision re-check -- «Было» (the attempt's current file) side by side, as a wipe or as the difference; a question re-check about a clip opens paused at its earliest marker; «Как в ленте» shows a picture at 360/246/168/120 px wide; a clip whose rows say `metrics.loop` is `true` gets the seam tools (the last second into the first, five passes, the last and the first frame); `metrics.fps` sets the frame step.
      - **BL-175 phase 3 (FO-REQ-0018 §G):** a plan file (a row's or a revision's `auditionFile`, a reference `file`) may be `From YTM/gemini/<jobId>/<file>` -- a Gemini job's output reviewed where it is (no copy; the same folder proofs as a job output; any other path stays relative to Sent to YTM). `owner_verdict`, `recheck_answered`, `owner_pick` and `owner_none_fits` gain `reviewSeconds` (0..86400): the owner's seconds on the attempt (a pick or "none fits": on the item's attempts since its last decision) before deciding, counted by the review screen while its tab is visible and the owner active (an input within 5 min, or a track / the A/B reference playing; a looping clip does not count); absent = not measured. Web inputs (`…/verdict`, `…/recheck`, `…/pick`, own and peer) take `reviewSeconds` (ignored on `unpick` and `clear_none_fits`). A Gemini path is read only there: `Sent to YTM/From YTM/gemini/…` is not reachable as a Sent to YTM path; From YTM is a buffer, so a Gemini output a plan still names must not be deleted (or the row is re-reported with a Sent to YTM copy). Schema v85 adds the `review_seconds` columns.
      - Report `ytm-generation-plans` is version 5 since BL-175 (reads 1-5): marker `region`s, `reviewReasons` (plan, groups), items' `pickTarget`, `plans[].picks` / `noneFits` / `handledPicks`, entries' `picked` / `notChosen`, and the top-level `picks` (pick actions sent to other devices: `{ pickId, ownerDeviceId, planId, itemKey, attemptRef, action, note, at, covered?, reviewSeconds? }` -- `covered`, ≤ 500, are the attempts a `none_fits` was given on as that computer saw them; the owning computer covers those plus the item's attempts already settled there that were in the owner's queue when it was given, so an attempt that still waits and was not seen -- or entered the queue later -- stays out). `verdicts[]` gain `reviewSeconds?` (phase 3). A version 4 build refuses it ("update the app").
      - Report `ytm-generation-plans` is version 4 since BL-173 (reads 1-4): `plans[].rechecks` (the open re-checks with the row their entry shows), an entry's `currentFile`, and `recheckId` / `kept` on history entries and verdicts. A version 3 build refuses it ("update the app"). Version 3 since BL-162: `groupNotes` on the report and `ownerNoteAt` on each group. A version 2 build refuses version 3 with "update the app".
    - `GET .../audition?itemKey=&attemptRef=` (loopback Host/Origin only, 403 otherwise): the attempt's file (latest reported `auditionFile`, else the job output), resolved inside the channel workspace; allowlisted audio/image/video types; `Range` → 206, unsatisfiable → 416; not on this device → 404; other type → 415.
  - FO-REQ-0005 tools (Factory API 1.3.0). WRITE (device mutation gate first, audited as actor `factory`, no second approval -- agreed with the owner in chat): `factory_media_delete_template` `{ templateId }` → `{ deleted: true }` (a LOCAL template only; a registry one → `media_template_invalid`, unknown → `media_template_not_found`); `factory_media_adopt_template` `{ templateId, newTemplateId }` → `{ localTemplateId, templateId, fileName, indexEntry, template, status: "pending" | "adopted" }` -- `template` is a complete `ytm.media-template` v1 file (models declared from the graph's loader nodes) the factory writes to the registry itself; the local copy is removed by the first sync that has `newTemplateId` installed with the same graph and parameters (`pending`), or at once when it already is (`adopted`); other content under that id never removes it (refused at adopt; listed under the sync's `invalid`); a template a sync would refuse → `media_template_invalid` with `details.problems`. READ: `factory_media_get_settings` `{}` → `{ settings: { factorySessionsEnabled, limits, spentOrReservedUsd: { today, thisMonth }, device (its `spentTodayUsd` is this computer only), gpu, capacity } }` (no secrets). Before 1.3.0 every media refusal (`media_model_in_use`, `media_session_conflict`, ...) and every device-gate refusal came back as `internal_error`; they now keep their codes, the gate's as `operation_lock_held` / `device_in_recovery_mode`.
  - BL-132 media tools (ADR 0025). READ: `factory_media_storage_status` `{}` → `{ storage }` (as `GET /api/media-generation/storage`; since 1.63.0 `storage.state` is `ok` with the volume's fields, or `no_network_volume` with `reason`, `volumeId`, `severity: "info"`, `message`, `hint`); `factory_media_list_models` `{}` → `{ models, registry, registryError, volume? }` (since 1.63.0 `volume` is the `no_network_volume` state, with `models: []`, when the volume is missing; as the Web GET, `usedBy` includes local templates as `source: "owner"`); `factory_media_get_pull` `{ pullId? }` → `{ pull }` | `{ pulls }` (20 newest); `factory_media_list_templates` `{}` → `{ templates: [{ templateId, version, source, name, description, parameters, models, modelsMissing (declared, not on the volume; null if the volume could not be listed), updatedAt }], lastSync }`. WRITE (no Web approval, audited as actor `factory`, each first passes the device mutation gate -- operation lock / recovery mode): `factory_media_pull_model` `{ repoId, file, folder, revision?, sha256 (required, 64 hex), targetName? }` → `{ pull }` (since 1.22.0 a gated/private repo works when the owner stored a Hugging Face read token in Settings → Cloud APIs and accepted the repo's conditions; `pull.licenseId` / `licenseUrl`) (lands at `models/<folder>/<targetName>`, default the base name of `file` -- the repo's sub-folders are dropped since 1.3.0; an existing key is refused, never overwritten; `targetName` is one file name `[A-Za-z0-9_+-][A-Za-z0-9._+-]{0,199}`; files pulled before keep their old keys); `factory_media_cancel_pull` `{ pullId }` → `{ pull }`; `factory_media_delete_model` `{ key }` → `{ deleted }` (refused `media_model_in_use` while any registry/installed/local template uses it, `media_template_registry_unavailable` when the registry cannot be read here, `media_session_conflict` while a session/pull holds the volume); `factory_media_sync_templates` `{ dryRun? }` → `{ result }` (a dry run is a read).
  - **BL-200 pod runtime tools (Factory API 1.23.0, ADR 0043, `docs/roadmap/plans/POD_RUNTIMES_PLAN.md`).** A runtime is one immutable profile on the network volume (`ytm/runtimes/<runtimeId>/runtime.json`): ComfyUI and node packs at exact commits plus pinned pip extras, built once into its own venv over the pod image's Python and torch.
    - **`factory_media_list_runtimes`** (READ) `{}` → `{ runtimes: [{ runtimeId, name, description, comfy: { repo, commit, ref }, customNodes: [{ repo, commit }], pip, createdAt, createdBy, status: created | building | build_failed | built | test_failed | tested, active, ready, build, test: { ok, testedAt, comfyVersion, nodeCount, templates, costUsd, bootSeconds, error } }], activeRuntimeId }` (`activeRuntimeId: null` = the image's built-in ComfyUI; since 1.63.0 an optional `volume` carries the `no_network_volume` state, with `runtimes: []`, when the volume is missing). **`factory_media_get_runtime`** (READ) `{ runtimeId }` → `{ runtime: { ..., templates: [{ templateId, version, ok, missing }] }, builds (this computer's, last 10), tests (last 10) }`. **`factory_media_list_comfy_releases`** (READ) `{}` → `{ repo, releases: [{ tag, name, publishedAt, prerelease }] }` (GitHub, through the media gateway's `github_api` category).
    - **`factory_media_create_runtime`** (WRITE; device mutation gate first) `{ runtimeId ([a-z0-9][a-z0-9-]{2,62}), name?, description?, comfy: { repo? (default https://github.com/comfyanonymous/ComfyUI), ref (a tag or branch, resolved to its commit through GitHub now, or a 40-hex commit) }, customNodes?: [{ repo, commit (40 hex) }] (≤ 50), pip?: ["name==version"] (≤ 100) }` → `{ runtime }`. Every repo must be https and under `settings.runtimeSourceAllowlist`, else `validation_failed` with `details.refused`; the same id twice is refused (profiles are never edited); torch / torchvision / torchaudio cannot be pinned (the build keeps the image's, as a pip constraint, and fails if they change); two packs may not share a folder name. Nothing is built or charged.
    - **`factory_media_test_runtime`** (WRITE) `{ runtimeId, templateIds? (default every registry template), channelId? (default the first connected channel) }` → `{ test: { testId, runtimeId, status: building | starting | passed | failed, templateIds, channelId, sessionId, maxMinutes, error, costUsd, bootSeconds, templates } }` at once; the server advances it about once a minute. An unbuilt runtime is first built on a pod of the cheapest GPU of the owner's list in the volume's datacenter (the template's image, no ports, no env, ≤ 30 min; billed; the GPU is not used -- a CPU host never started the CUDA image, probe 2). Then a GPU session on the runtime under the Operator's factory limits, `maxUsd = runtimeTestMaxUsd`, `maxMinutes = min(15, floor(cap × 60 / price))` (≥ 3, else the test fails). Once running: `/object_info` and `/system_stats`, every template's graph checked for missing `class_type` values, the session stopped, `test.json` written. Passed = every checked template has all its node types. A held session fails the test (withdrawn, nothing billed). Only node presence is checked.
    - **Input check (1.24.0, FO-REQ-0030).** The test reads the whole `/object_info` and, statically, checks each template's graph against its node definitions. A `required` input that is not set by value, link or a template parameter is `required_missing`. A fixed value outside a list (old `[values]` or `["COMBO", { options }]`), or an INT / FLOAT value that ComfyUI's own int() / float() cannot convert, is `bad_value`; a converted number outside `min` / `max` is `out_of_range`. BOOLEAN values, V3 dynamic sub-keys (`images.image0`) and file lists (models, media, fonts, folders, `x.png [output]`) are accepted as ComfyUI accepts them. A result counts only for the graph it checked (`graphSha256`). An input the node does not declare (required / optional / hidden) is the warning `unknown_input`. Linked and parameter-filled inputs are not value-checked, and model / media file lists are not checked. A test result's `templates[].invalid` lists them. `ok` is false when `missing` or a non-warning `invalid` is not empty. A job or factory start of a template VERSION whose last test of the runtime found such problems is refused (`media_runtime_incompatible`, `details.invalid`).
    - **`factory_media_activate_runtime`** (WRITE) `{ runtimeId | null }` → `{ activeRuntimeId, previousRuntimeId }`. A runtime needs status `tested` from a test of every registry template, i.e. without `templateIds` (else `media_runtime_not_ready`, 409); the Operator needs `settings.factoryMayActivateRuntime` (else `media_runtime_activation_disabled`, 403). `null` = the built-in ComfyUI; rollback = the previous id. Not named `_set_` (AC-FO-09 keeps `_set_` names off the factory tool set).
    - **Sessions and jobs.** `factory_media_start_session` `runtimeId?` (absent = the active runtime, `null` = built-in): an unbuilt runtime is refused with `media_runtime_not_ready` before any row or pod; the pod gets `YTM_RUNTIME_ID` (its only value besides `COMFY_TOKEN`); a session shows `runtimeId` and, once running, `comfyVersion`. A start with `templateId`, and `factory_media_create_job`, are refused with `media_runtime_incompatible` (409, `details.missing`) when the template's graph needs a node type the runtime's test did not find; a runtime with no test, and the built-in one, are not checked.
    - **Settings** (`factory_media_get_settings`, shared between computers): `activeRuntimeId` (changed only by the activate action, never by a settings save), `factoryMayActivateRuntime` (default true), `runtimeSourceAllowlist` (default github.com/comfyanonymous/, Comfy-Org/, kijai/, ltdrdata/, huggingface.co/), `runtimeTestMaxUsd` (default 0.5).
  - **BL-174 Gemini tools (Factory API 1.12.0, ADR 0035, `docs/roadmap/plans/GEMINI_MEDIA_PLAN.md`).** Images (Nano Banana) and video (Veo 3.1 until 1.21.0, Omni since 1.15.0) through Google's hosted Gemini API: no server is rented; each result is paid, only within the owner's switch and limits (Settings → Gemini; none of them is settable from MCP).
    - **`factory_gemini_get_status`** (READ) `{}` → `{ enabled (off by default), keyConfigured, keyHint (last 4 characters), keyStatus: ok | payment_required | null, gatewayEnabled, limits: { maxUsdPerJob, maxUsdPerDay, maxUsdPerMonth, maxActiveJobs }, spend: { todayUsd, monthUsd, activeUsd, activeJobs, account (1.19.0, BL-193): { todayUsd, monthUsd, keyKnown, otherComputers: [{ deviceId, hostname, todayUsd, monthUsd, updatedAt, stale }] } }, pricesAsOf, models: [{ model, kind: image, label, sizes, usdPerImage, usdPerMillionTokens } | { model, kind: video, label, resolutions, usdPerSecond, referenceImages, frames, retiresOn (YYYY-MM-DD or null), usdPerMillionTokens? (Omni: input, textAndThinkingOutput, videoOutput), durationSeconds (1.55.0: { min, max, maxWithLastFrame }), aliases (1.55.0: deprecated ids accepted for the model) }] }`; since 1.55.0 the only video entry is `gemini-omni-1.2-flash` (`aliases: ["gemini-omni-1.1-flash"]`). Omni's `usdPerSecond` is an estimate (it is billed by tokens). Spend = finished jobs' costs + active jobs' estimates, this computer's local day / month; `account` adds every other computer that reports the same Gemini key fingerprint (ADR 0039) -- the per-day and per-month limits are checked against `account`, and the four limits are the same on every computer.
    - **`factory_gemini_create_job`** (WRITE; device mutation gate first; `dryRun: true` is a read) `{ channelId (connected here, with a workspace), kind: image | video, model, prompt (image ≤ 10 000, video ≤ 4 000 chars), requestId? ([A-Za-z0-9][A-Za-z0-9._-]{0,119}), dryRun?, image?: { size: 1K | 2K | 4K (8K: Nano Banana 3 only), aspectRatio: 1:1 2:3 3:2 3:4 4:3 4:5 5:4 9:16 16:9 21:9 (Nano Banana 3 also 1:4 4:1 1:8 8:1; none on its upscale), inputs?: { images: [≤ 14], baseImage?, mask? (Nano Banana 3) }, task?, background?, mimeType?, thinkingLevel? (Nano Banana 3, below) }, video?: { resolution: 720p | 1080p, aspectRatio: 16:9 | 9:16, durationSeconds: whole seconds 3-15 (1.55.0; 4 | 6 | 8 before; at most 10 with a lastFrame), inputs?: { firstFrame?, lastFrame? } } }` (since 1.21.0 the schema still accepts `4k`, `personGeneration` and `referenceImages`, but no model takes them: `gemini_invalid_params` naming the field) → `{ job }` (queued; `replayed: true` for a repeated `requestId` with the same content) or, for a dry-run, `{ dryRun: true, estimateUsd, allowed, refusal: { code, message, details? } | null, spend }` (`details` only for `gemini_limit_exceeded`). A dry-run stores nothing, but may create the channel's `99 Data Exchange` exchange folders (the same workspace check as a real create).
      - ONE image or video per job: the estimate and the per-job limit assume one result -- except Nano Banana 3's tasks below, priced for what they return (`layers` as 6 images, `upscale` one per input image, `svg_layering` as 7: the SVG as 6 plus its PNG preview).
      - A missing `prompt`, or an `image` block without `aspectRatio`, is `validation_failed` on every model and task (as before 1.62.0) except a Nano Banana 3 `upscale`, which takes neither (a prompt or aspect ratio given to it: `gemini_invalid_params`); an aspect ratio given but not offered is `gemini_invalid_params`.
      - Models: image `gemini-nano-banana-2.1` (1K/2K/4K), `gemini-3.1-flash-lite-image` (1K), `gemini-3-pro-image` (1K/2K/4K), `gemini-nano-banana-3` (1K/2K/4K/8K, 1.62.0, below); video `gemini-omni-1.2-flash` (since 1.55.0, owner TG 3700: 720p/1080p, any whole second 3-15 s, first frame (up to 15 s) and first + last frame (3-10 s, Google's limit), no reference images, no `personGeneration`; priced by Google's token counts -- $1.50 input, $9 text and thinking, $12 video per 1M tokens, 5,792 video tokens per second at 720p and 8,688 at 1080p, about $0.07 / $0.104 per second -- never below the saved video's table price). `gemini-omni-1.1-flash` (1.15.0-1.54.0; Google routes it to 1.2 from 2026-12-03) is a deprecated alias: accepted, estimated, recorded on the job and sent as `gemini-omni-1.2-flash`; a repeated `requestId` of a job created since 1.55.0 matches with either id; a job stored as 1.1 earlier is replayed by a retry that names 1.1 and, if still queued, is sent as 1.2. The Veo 3.1 previews (`veo-3.1-generate-preview`, `-fast-`, `-lite-`; Google shuts them down 2026-10-22) were removed in 1.21.0 (BL-180). `lastFrame` needs `firstFrame`.
      - Inputs: paths relative to the channel's `99 Data Exchange/Sent to YTM/`, png/jpg/jpeg/webp, ≤ 7 MB each, ≤ 12 MB together; re-checked by SHA-256 before sending.
      - **Nano Banana 3 (1.62.0, BL-299, FO-REQ-0071; Google's pages read 2026-12-12: https://aistudio.google.com/docs/pricing,
        /docs/models/gemini-nano-banana-3, /docs/image-generation).** `gemini-nano-banana-3`: sizes 1K/2K/4K/8K (1,120 / 1,680 / 3,780 /
        11,340 tokens, $0.0336 / $0.0504 / $0.1134 / $0.3402 per image at 2.1's rates: $1.50 input, $7.50 text and thinking, $30 image
        output per 1M tokens), the 10 ratios plus 1:4 4:1 1:8 8:1. Its `image` block also takes (any letter case; on another model each
        is `gemini_invalid_params` naming the field):
        - `task`: `generate` (default); `layers` (ours: split the ONE given image into Google's 3-6 full-canvas PNG layers, layer 0 the
          inpainted background; PNG forced, `background` only `auto`, the layers named in the prompt; priced for 6 images); `upscale`
          (Google's task: 1-14 images, no `prompt`, no `aspectRatio`, size 2K/4K/8K, one result per input in input order; each input
          16-16,384 px a side, ≤ 8192x8192 pixels, within 1:8-8:1; 8K needs a 2K-tier input: more than 2,048 patches of 32x32 px or a
          long side ≥ 4,096 px); `svg_layering` (Google's task: a layered `image/svg+xml` with live text plus a flattened PNG preview; no
          `background`, no `mimeType`; estimated as 6 images + the preview -- UNVERIFIED, Google gives no SVG token count).
        - `background`: `auto` | `transparent` | `opaque` (transparent + `mimeType: image/jpeg` refused: Google answers 400).
        - `mimeType`: `image/png` | `image/jpeg` (Google's default for an opaque result is JPEG).
        - `thinkingLevel`: `minimal` | `medium` (Google's default) | `high` (not with `upscale`: no effect).
        - `inputs.baseImage` + `inputs.mask`: a mask edit (`task` generate only; both count toward the 14 images): the mask a PNG by
          its content, exactly the base image's size, white editable, black kept; a JPEG base image with an EXIF orientation other
          than 1 (rotated or mirrored) is refused (`gemini_invalid_params`, `image.inputs.baseImage`): whether Google matches the mask
          to the stored or the displayed pixels is UNVERIFIED (its pages do not say) -- save it upright or as PNG;
          sent first, tagged `annotations: [{ type: "image_metadata", reference_type: "base_image" | "mask" }]`.
        The rules Google's page names as 400 errors are checked before anything is stored or charged (the sizes from the files'
        headers after they are read); the mask edit's base-image bounds (512x512 to the 2K patch budget) are left to Google, and
        references next to a mask edit are allowed but UNVERIFIED (Google's sample has none). The call is
        one Interactions request through the long-wait transport (10-minute timeout; Google asks for ≥ 300 s), with the `Api-Revision:
        2026-05-20` header of Google's samples. Outputs keep every part in Google's order (`image-<n>.png|jpg|svg`) with `part`:
        `background` / `layer` (layers), `svg` / `preview` (svg_layering), `upscaled` (upscale). Cost: Google's token counts for the
        call, never below the table price of its raster images at the size asked for (an upscale too: 4K is $0.1134 per result, 8K
        $0.3402 -- Google may bill a lower tier it reached, but its answer does not prove one, so the spend is never under-counted).
        Without Google's counts: that table price (`costBasis: price_table`); a layered SVG, which has no table price, costs the larger
        of its preview's table price and the job's estimate -- the estimate is itself the price table's, so its basis is also
        `price_table` (as for an Omni video recorded at its estimate), never `unknown_outcome` (sent, then lost). A 503 is retried like every 5xx (3 attempts); no streaming (Google's pages give no
        streaming advice for images -- UNVERIFIED). No region choice: the gateway calls its one base URL; a "global only / regional 404"
        rule is not stated on Google's Gemini API pages (UNVERIFIED).
      - Refusals: `gemini_disabled`, `gemini_key_missing`, `gemini_limit_exceeded` (409, `details: { limit: per_job | per_day | per_month | active_jobs, limitUsd?, spentUsd?, maxActiveJobs?, activeJobs?, estimateUsd }`), `gemini_invalid_params` (422, `details.field`), `gemini_input_unavailable` (422), `gemini_workspace_unavailable` (409; also a channel not connected here), `gemini_request_exists` (409), `validation_failed`.
    - **`factory_gemini_get_job`** (READ) `{ jobId }` → `{ job }` (unknown: `gemini_job_not_found`, 404) or `{ channelId?, status?, limit? (≤ 50, default 20) }` → `{ jobs }` newest first. Job: `{ jobId, channelId, requestId, kind, model, prompt, params, inputs: [{ role: image | first_frame | last_frame | reference | base_image | mask (1.62.0), path, mimeType, bytes, sha256 }], status: queued | submitting | running | done | failed, estimateUsd, costUsd, costBasis: usage | price_table | not_charged | unknown_outcome, outputs: [{ path ("gemini/<jobId>/image-1.png", relative to From YTM), localPath, kind, mimeType, bytes, sha256, assetId, note, part? (1.62.0, Nano Banana 3) }], error, errorCode, attempts, createdBy, createdAt, submittedAt, finishedAt }`.
      - `errorCode`: `gemini_blocked` (Google's safety filters; change the prompt), `gemini_invalid_request`, `gemini_rate_limited` / `gemini_unavailable` (after 3 attempts with backoff 30 s / 2 min, cost 0; `gemini_unavailable` with `costBasis: unknown_outcome` is also a call that was sent and whose answer was lost or unreadable -- counted at its estimate, not retried), `gemini_payment_required`, `gemini_key_invalid`, `gemini_key_missing`, `gemini_disabled` (switched off before it was sent), `gemini_input_changed`, `gemini_timeout` (sent, no answer: counted at its estimate, not retried -- resubmit with a new `requestId`), `gemini_interrupted` (the app stopped mid-call), `gemini_expired` (a video not collected within 47 h, or whose operation Google no longer has), `gemini_output_failed`, `media_gateway_disabled`.
      - Outputs and `manifest.json` (`{ schema: "ytm.gemini-job-manifest", schemaVersion: 1, jobId, channelId, kind, model, prompt, params, inputs, status: "done", estimateUsd, costUsd, costBasis, createdBy, createdAt, submittedAt, finishedAt, device, outputs }`, written last) land in the channel's `99 Data Exchange/From YTM/gemini/<jobId>/`; files are registered as `generated_image` / `generated_video` assets.
  - **BL-176 live-stream tools (Factory API 1.14.0, ADR 0036, `docs/roadmap/plans/LIVE_STREAMS_PLAN.md`).** A channel's 24/7 loop of its own public videos runs only on the Mac running the app as its system service; only the owner starts, stops or edits a broadcast, in the app.
    - **`factory_live_get_status`** (READ, local, no YouTube call) `{ channelId? }` → `{ streams: [{ device: { deviceId, hostName, thisComputer }, updatedAt, channelId, state: off | ended_by_youtube | starting | live | replaying | no_source | reconnecting, since, playing: { index, total, videoId } | null, health: { lifeCycleStatus, streamStatus, healthStatus, issueTypes } | null, lastInterruption: { at, cause } | null, viewers }] }` -- this computer's streams and those other computers report (the `live-streams` sync family). Never a key, URL or error text.
    - **`factory_live_map_sources`** (WRITE, local; device mutation gate first) `{ channelId, items: [{ videoId (11 chars), file (relative to the channel workspace) }] (1-200) }` → `{ results: [{ videoId, file, status: accepted | refused, reason?, detail? }] }`. Each item: the channel's own video, public now (one `videos.list` per call), a regular file inside the workspace, within 1 s of the video, AAC 44.1/48 kHz ≤ 2 channels. Reasons: `not_channel_video`, `private`, `unlisted`, `scheduled`, `not_found`, `unknown`, `file_unavailable`, `no_video_stream`, `audio_unsupported`, `duration_unknown`, `duration_mismatch`. It only offers files; the owner builds the rotation. No workspace: `live_stream_workspace_unavailable`.
    - **`factory_live_save_localizations`** (WRITE, local, no YouTube call; device mutation gate first; Factory API 1.27.0, BL-207, ADR 0045) `{ channelId, localizations: { <language>: { title, description } } }` (strict) → `{ localizations (the stored set), warnings: [{ code: video_settings_not_saved | video_settings_invalid | baseline_language_in_set | no_baseline, message, language? }] }` (`baseline_language_in_set`: the channel's base language is now in the set, `language` names it -- the step fails on every broadcast until it is removed; `no_baseline`: the channel has no base language, so nothing is written). One set per stream, replaced as a whole; `{}` clears it. Each language: an exact supported YouTube code (a letter-case near-miss gets `hint`, e.g. `pt-br` → `pt-BR`), never the channel's baseline; title 1–100 characters after trimming (stored trimmed); description required, 1–5000 bytes (CRLF line breaks stored and counted as LF); neither with `<` or `>`; ≤ 50 languages. Any refusal refuses the whole call with nothing saved: `validation_failed`, `details.problem` (`not_an_object` | `too_many_languages` | `invalid_languages`) and `details.refused: [{ language, reason: unsupported_language | baseline_language | not_an_entry | title_empty | title_too_long | title_angle_brackets | description_empty | description_too_long | description_angle_brackets, message, hint? }]`. No stream row on this computer: `live_stream_not_found` (404). The set reaches YouTube only through the app's `localizations` step after the video's fields, when the stream's video settings are saved (otherwise the warning, never a refusal) and the set does not hold the channel's base language; other languages on the video are kept.
    - **`factory_live_get_status`** since 1.38.0 (BL-234, FO-REQ-0048, ADR 0056) also returns `sources: [{ channelId, sourceMode: videos | segments, library: { available, reason: workspace_not_configured | workspace_unavailable | library_missing | null } | null (null in videos mode: not looked at; in segments mode read at most every 30 s), selection: { segments, playable, minutes }, current: { seq, title, offsetSeconds, track } | null }]` (this computer's streams only; `current` only in segments mode while playing; `track` = the sidecar track whose `startSec` is the last ≤ the offset). In segments mode `streams[].playing` is null (a segment id `seg-<seq>` is not a YouTube id). The library is `<channel workspace>/04 Videos/Live Segments/seg-<6 digits>.mp4` + `seg-<seq>.json` (`{ seq, durationSec, createdAt, title?, posterFile?, tracks: [{ title, startSec }], ... }`, unknown keys ignored) + optional `seg-<seq>.jpg`, each written as `.part` then renamed; the app lists only complete pairs and never deletes a library file. Only the owner switches the source and chooses segments, in the app. `agent_live_get_status` (Agent API 4.12.0) returns the same for its channel.
    - **`factory_live_get_status`** since 1.37.0 (BL-233, FO-REQ-0047) also returns `encoders: [{ channelId, helperState (running | replaying | restarting | waiting_for_source | starting | null = no fresh status), running, sampledAt, speed (ffmpeg's `speed`, the average since its run began), recentSpeed (from the output time over the last minute; only while an upload runs here, else null), bitrateKbps (sent), targetBitrateKbps (the encoder's setting: the stream's own or the computer's), outTimeSeconds, lagSeconds (output behind the clock in this run), lagEstimated (true = from the speed, for an encoder started before 1.37.0) }]` (the speed and lag use each progress block's own time, `progress.at`, where the helper writes it) (this computer's streams only) and `upload: { active, limit: none | limited | held, capMbps (0 = no limit), guardMinutes (0 = never held), heldSince, heldForChannelId (null when asked for another channel), ceilingReleasedAt } | null` (null = no upload runner in this process). Rules: a stream on → an upload is paced to `capMbps`; a stream below 0.97x for `guardMinutes` → no new chunk until every stream holds 0.99x for a minute, at most 30 minutes. `agent_live_get_status` (Agent API 4.11.0) returns the same for its channel.
    - **`factory_live_get_status`** since 1.27.0 also returns `localizations: [{ channelId, localizations | null, problem: invalid_stored | null, warnings: [video_settings_not_saved | video_settings_invalid | baseline_language_in_set | no_baseline], lastStep: { at, broadcastId, ok, skipped?, failure?: read_back_mismatch | failed } | null }]` (this computer's streams only; codes, never error text).
  - **BL-210 channel translation tools (Factory API 1.29.0, ADR 0047, `docs/roadmap/plans/CHANNEL_LOCALIZATIONS_PLAN.md`).** A channel's OWN name and description in other languages (`channels.localizations`). The Operator prepares a set; only the owner's «Применить» in the Web UI writes it to YouTube -- no tool reaches the apply or a YouTube write (AC-CL-10).
    - **`factory_channel_save_localizations`** (WRITE, local, no YouTube call; device mutation gate first) `{ channelId, localizations: { <language>: { title, description } } }` (strict) → `{ localizations (the stored set) }`. One set per channel, replaced as a whole; `{}` clears it. Each language: an exact supported YouTube code (`pt-br` → hint `pt-BR`), never the channel's base language; title 1–30 characters after trimming (the documented `brandingSettings.channel.title` limit -- the reference states none for `localizations`), description required, 1–1000 characters (CRLF counted as LF); neither with `<` or `>`; ≤ 50 languages. Any refusal refuses the whole call with nothing saved: `validation_failed`, `details.problem` and `details.refused: [{ language, reason: unsupported_language | baseline_language | not_an_entry | title_empty | title_too_long | title_angle_brackets | description_empty | description_too_long | description_angle_brackets, message, hint? }]`. Not connected here: `channel_not_connected` (404).
    - **`factory_channel_get_localizations`** (READ; one `channels.list`, 1 quota unit, never a write) `{ channelId }` (strict) → `{ channelId, stored: { localizations | null, problem: invalid_stored | null, baselineLanguage, updatedAt, updatedBy: owner | factory | null }, live: { defaultLanguage (`brandingSettings.channel.defaultLanguage`, null = not set), localizations } | null, liveUnavailable: null | <error code>, lastApply: { at, ok, languages, writes, failure?: read_back_mismatch | failed, code? } | null }` -- codes only, never the owner's error text or a backup path.
  - **BL-223 channel branding tools (Factory API 1.32.0, ADR 0050, `docs/roadmap/plans/CHANNEL_BRANDING_PLAN.md`).** A channel's own description, keywords and banner (`brandingSettings.channel.description` / `.keywords`, `channelBanners.insert` + `brandingSettings.image.bannerExternalUrl`). The Operator (or the channel's worker, below) prepares a draft; only the owner's «Применить» in the Web UI writes it to YouTube -- no tool reaches the apply, the banner upload or the branding update (AC-CB-09). The name and the avatar have no API write (YouTube Studio only).
    - **`factory_channel_save_branding`** (WRITE, local, no YouTube call; device mutation gate first) `{ channelId, description?, keywords?: [string], bannerFile?, keepBanner?: boolean }` (strict) → `{ draft: { description?, keywords?, banner?: { sha256, bytes, width, height, mimeType } } | null }`. One draft per channel, replaced as a whole (`{}` clears it); a field left out stays as it is on YouTube; `description: ""` / `keywords: []` clear the field on YouTube. Limits from the Data API reference: description ≤ 1000 characters (CRLF counted as LF), no `<`/`>`; keywords written space-separated with a keyword containing a space in double quotes, no `"` inside a keyword, ≤ 500 characters all together; `bannerFile` a path relative to the channel workspace's `99 Data Exchange/Sent to YTM/` (no `..`, no absolute path, the real file inside the folder), JPEG/PNG by content, ≤ 6 MB, ≥ 2048×1152, exactly 16:9, copied into the app's data folder on save; `keepBanner: true` keeps the draft's banner. Any refusal refuses the whole call with nothing saved: `validation_failed`, `details.refused: [{ field: description | keywords | banner, reason: not_a_string | description_too_long | description_angle_brackets | keywords_not_a_list | keyword_empty | keyword_quote | keywords_too_long | banner_path_invalid | banner_unavailable | banner_not_jpeg_or_png | banner_unreadable | banner_too_large | banner_too_small | banner_not_16_9 | banner_exif_rotated, message }]` (a JPEG whose EXIF orientation is not 1 is refused: it is shown rotated or mirrored, and YouTube's handling is undocumented). Not connected here: `channel_not_connected` (404).
    - **`factory_channel_get_branding`** (READ; one `channels.list`, 1 quota unit, never a write) `{ channelId }` (strict) → `{ channelId, stored: { draft | null, problem: invalid_stored | null, updatedAt, updatedBy: owner | factory | worker | null }, live: { title, avatarUrl, customUrl, description, keywords: [string], country, defaultLanguage, unsubscribedTrailer, bannerUrl } | null, liveUnavailable: null | <error code>, lastApply: { at, ok, fields: [description | keywords | banner], writes (0-2), bannerUrl, failure?: read_back_mismatch | banner_uploaded_not_set | written_unverified | failed, code? } | null }` -- codes only, never the owner's error text or a backup path.
  - **BL-225 weekly publishing plan tools (Factory API 1.33.0, ADR 0051, `docs/roadmap/plans/WEEKLY_PUBLISHING_PLAN.md`).** One
    plan per channel and week (a Monday), in the `publishing_plans` sync family (the same on every computer). Nothing is sent to
    YouTube by these tools; an approved slot's package is uploaded and scheduled by the owner's computer (stage 3, ADR 0051 §7).
    - **Translation requests** (BL-227 stage 2, same release 1.34.0): `factory_localization_requests_list` (READ, `{ channelId,
      status? }` -> `{ requests }` newest first) and the WRITE tools `factory_localization_request_claim` (`{ channelId, requestId }`,
      one claim wins, else `request_not_claimable` 409), `factory_localization_request_complete` (`{ channelId, requestId, results:
      [{ videoId, changeSetId }] }` -> `done` | `partly_done`; each set must be the channel's and hold changes of that video) and
      `factory_localization_request_fail` (`{ channelId, requestId, reason }`). A request: `{ requestId, videoIds, languages, mode:
      fill_missing | redo, fields: both | title | description, note, redoOfChangeId, status: requested | in_progress | done |
      partly_done | failed | cancelled, overdue (3 h unclaimed, or 3 h claimed without a result), claimedBy, claimedAt, results,
      failReason, createdAt, updatedAt }`. The worker's `agent_localization_requests_list` / `_request_claim` / `_complete` /
      `_fail` act on its own channel only.
    - **`factory_localization_report_checks`** (WRITE, synced with the change set, device mutation gate first, BL-227) `{ channelId,
      changeSetId, entries: [{ language, field: title | description, verdict: pass | warn | fail, checks: [{ id, result, detail }]
      (<= 50), note? (<= 1000), backTranslation? (<= 6000) }] (1-200) }` -> `{ reportId, reportedAt, replaced }`. Each entry must
      name a (language, field) the set has (`validation_failed`, `details.entries`); another channel's set: `not_found`. The owner's
      approve/reject is recorded next to the then-current verdict; a report never approves, rejects or sends.
    - **`factory_publishing_plan_save`** (WRITE, synced, device mutation gate first) `{ channelId, weekStart, timeZone?, slots?: [{
      slotId, date, publishAt ('YYYY-MM-DDTHH:MM' local in timeZone), lengthHint?, note? }], removeSlotIds? }` (strict; no approval
      or veto field) → `{ plan, changed, unlocked, removed }`. A slot is given whole; a new or changed slot must be in the future and
      inside the week; any change to an approved slot (or the zone) drops its approval; an approved slot cannot be removed. Any refusal
      refuses the call: `validation_failed`, `details.refused: [{ slotId?, field, reason }]` (`week_start_invalid`,
      `week_start_not_monday`, `time_zone_required`, `time_zone_invalid`, `too_many_slots`, `duplicate_slot`, `date_invalid`,
      `outside_week`, `publish_at_invalid`, `date_mismatch`, `in_past`, `unknown_slot`, `slot_approved` (an approval stands, also of
      content changed since), `slot_vetoed`, `slot_uploaded`, `slot_id_in_other_week` -- a slot id is unique in the channel);
      `publishing_plan_channel_unavailable` when the channel is not connected here.
    - **`factory_publishing_plan_get`** (READ) `{ channelId, weekStart }` → `{ plan }`: `weekEnd`, `timeZone`, `state` (`empty`,
      `awaiting_approval`, `approved`, `past`), `counts`, `firstRelease`, and per slot `publishAtUtc`, `contentHash`, `approval`
      (`approved` -- the owner's own approval | `approved_by_template` -- 1.57.0, the week template dates it (`dating.state` `dated` or
      `will_date`), nothing waits for the owner; a template slot in `foreign_date` or `released` keeps its earlier value, and a
      foreign date stays on YouTube until an explicit move | `needs_approval` | `awaiting_package` -- 1.42.0), `approvedAt`, `changedAfterApproval` (the approved content and who changed it), `vetoed`,
      `status` (`planned` | `built` | `packaged` | `uploading` | `scheduled` | `published` | `failed` | `vetoed`: `built` / `packaged`
      from a `yt-release-package/2` naming the slot; the upload statuses from the computer that uploads), `statusCode` (with `failed`:
      the upload's code or `localizations_failed` | `localizations_mismatch` | `thumbnail_failed` | `playlist_failed` |
      `read_back_mismatch` | `publish_at_failed` | `publish_at_too_soon` | `plan_scheduled_failed` | `plan_unscheduled_failed`),
      `videoId`, `package` (`{ video, title, durationSeconds, languages, containsSyntheticMedia, thumbnailPath, testThumbnails, problems }`
      or null), `released`; `publishing_plan_not_found`.
    - **`factory_publishing_plan_list`** (READ) `{ channelId, limit? (1-52, default 12) }` → `{ plans }` (the plan's fields without
      slots, newest week first).
    - **BL-242 approval stage (Factory API 1.42.0, Agent API 4.16.0, ADR 0062, additive).** Every plan view carries `approvalStage`:
      `packaged` (the default; the owner approves each slot together with its package -- one approval per video) or `slot` (the
      BL-225 behaviour: he approves empty slots). Only the owner sets it, on «План недели» (no tool takes it). In `packaged` a slot
      whose package is not ready (problems) or that no package names has `approval: awaiting_package`: not waiting for the owner,
      not counted in `needsApproval`, agents change it freely (never in `unlocked`); a plan whose live future slots all await their
      packages is `state: planned`. A slot with a ready or uploaded package needs approval; its `contentHash` is the slot hash with
      `[video, manifestSha256, videoId|null]` appended and `fingerprint` names that package. Another manifest, another video or a
      changed slot needs the owner again; approvals made in the other stage do not count. A slot takes an already uploaded private
      video when the package's `slotId` names it (the owner's approval then names the video id). `package` gains `manifestSha256`; a slot gains `youtubePublishAt` (the date of its current package's video on YouTube, or null) and `duplicateVideo` (another counting approval names the same video number: no date is given).
      Uploads: an approved slot dates only the approved manifest (or, with a video id, that video).
  - **BL-236 speech and voices (Factory API 1.40.0, FO-REQ-0050, ADR 0057).** One surface over Gemini TTS and ElevenLabs
    (`src/composition/speech.ts`); designed voices only -- no tool takes audio. Keys, switches and limits are set in the Web UI only.
    - **`factory_speech_get_status`** (READ) `{}` → `{ providers: { gemini: { units: usd, enabled, keyConfigured, keyHint, keyStatus,
      gatewayEnabled, limits (the Gemini USD limits), spend, models [{ model, label, audioTokensPerSecond, usdPerMinute,
      usdPerMillionTokens, pricesChangeAt, usdPerMillionTokensAfterChange, maxTextChars }], defaultModel, sampleRateHz: 24000,
      outputFile }, elevenlabs: { units: characters, enabled, keyConfigured, keyHint, keyStatus, gatewayEnabled, limits {
      maxCharsPerJob, maxCharsPerDay, maxCharsPerMonth, maxActiveJobs } (shared by every computer, owner msg 3823), outputFormat (this
      computer's), outputFormats, usage { todayChars, monthChars, activeChars, activeJobs, todayUsd, monthUsd (this computer), account {
      todayChars, monthChars, todayUsd, monthUsd, keyKnown, otherComputers } (every computer on the same key: what day / month limits
      check) }, accountLimit { tier, characterLimit, characterCount, nextResetAt, readAt } | null (1.44.0, BL-250: the account's
      subscription as stored on this computer; characterLimit is the monthly threshold), monthlyLimit { source: elevenlabs_account |
      settings, limitChars, usedChars, resetAt } (1.44.0: what the per-month check uses now), pricesAsOf, defaultModel, models [{ model,
      label, usdPer1kChars, maxChars }], designModel } } }` (an unreadable provider: `{ available: false, errorCode }`).
    - **`factory_speech_create_job`** (WRITE, gated; `dryRun` is a read) `{ provider: gemini | elevenlabs, channelId, voice (name or
      voiceId of an APPROVED voice of this channel and provider), text, model?, style? (Gemini only), outputFormat? (ElevenLabs only),
      requestId?, dryRun?, videoNumber?, timestamps? (1.60.0, BL-291; ElevenLabs only, Gemini refuses `true` with `gemini_invalid_params`
      field `timestamps`) }` → `{ provider, job }` | dry run `{ provider, dryRun, estimateUsd, allowed, refusal, spend |
      chars + usage }`. Output `From YTM/<provider>/<jobId>/take-1.<wav|mp3>` + `manifest.json` (written last, kind `speech`).
      With `timestamps: true` the take is fetched from ElevenLabs' `POST /v1/text-to-speech/{voice_id}/with-timestamps` (same text,
      model, output format, characters and limits; UNVERIFIED until the first paid call) and
      `take-1.<mp3|wav>.alignment.json` is written atomically next to it, BEFORE the take (order: sidecar, take, asset-catalog entry,
      manifest last; a take write failure removes the sidecar): `{ "format": "elevenlabs-alignment/1", "take": "take-1.mp3",
      "take_sha256": <sha-256 of the saved take>, "voice_id": <ElevenLabs voice id>, "model_id", "alignment": { "characters": [],
      "character_start_times_seconds": [], "character_end_times_seconds": [] }, "normalized_alignment": <same shape> | null }` (seconds from
      the take's start; never the key). The job's `params` gain `timestamps: true`, its output and the manifest's output `alignmentPath`
      (relative to From YTM; the job also `alignmentLocalPath`). 1.61.0 (BL-291 fix, owner TG 5457): a charged take is never thrown
      away over its timing. When the audio is usable but `alignment` is missing or malformed (arrays missing or of other lengths, a
      character not a string or a time not a finite number), its timing cannot be read at all, or the sidecar cannot be written, the
      take is saved, catalogued and manifested WITHOUT a sidecar. The job is `done` at a plain take's money. Its output (and the
      manifest's) has `alignmentPath: null` (the job also `alignmentLocalPath: null`) and `alignmentError`, a short English reason, e.g.
      `alignment: array lengths differ (…)`, `the timing could not be read: …` or `take-1.mp3.alignment.json could not be written: …`.
      A usable `alignment` with a malformed `normalized_alignment` keeps the sidecar (`normalized_alignment: null` in it): the output then
      has both `alignmentPath` and `alignmentError` (`normalized_alignment: …`). No `alignmentError` = the sidecar is there, complete.
      Only an answer without usable audio is refused before anything is saved: no or bad `audio_base64`, not a JSON object, or an
      answer that could not be read (`the answer could not be read: …`). The job then fails `elevenlabs_unavailable`, counted at its
      characters (it may have been charged), not retried. Root cause of the 2026-12-07 incident (two lost 706-character takes,
      `Maximum call stack size exceeded`) not confirmed; the after-answer path is now guarded. Without the flag the
      request, the files and the job are exactly as before. Refusals:
      `voice_not_approved` (details.reason not_found | draft | archived | other_provider), `gemini_disabled` / `elevenlabs_disabled`,
      `*_key_missing`, `gemini_limit_exceeded` / `elevenlabs_limit_exceeded` (details.limit per_job | per_day | per_month |
      active_jobs; ElevenLabs in `limitChars`, `usedChars`, `chars`), `*_invalid_params`, `*_workspace_unavailable`,
      `*_request_exists`, `video_not_found`, `validation_failed`.
    - **`factory_speech_get_job`** (READ) `{ jobId? (gm_… / el_…), provider?, channelId?, status?, limit? (≤ 50) }` → `{ provider, job }`
      or `{ jobs }` (speech takes and voice designs, newest first).
    - **`factory_voice_list`** (READ) `{ channelId, provider?, includeArchived? }` → `{ voices: [{ voiceId, channelId, name, provider,
      providerVoiceId, description, model, status: draft | approved | archived, previews [{ previewId, file (relative to From YTM),
      mimeType, bytes, sha256, sampleRateHz, durationSeconds, providerRef, jobId }], approvedPreviewId, createdAt, createdBy, approvedAt,
      approvedBy, updatedAt }] }`.
    - **`factory_voice_design`** (WRITE, gated, paid) `{ channelId, provider, name (≤ 60, unique per channel+provider among voices not
      archived), description (10-1000), previewText?, previews? (1-3), model? }` → `{ voice }` (draft). Refusals `voice_name_taken`
      (before any charge), the provider's switch / key / limit refusals, `voice_registry_unavailable`.
    - **`factory_voice_pick`** (WRITE, gated) `{ channelId, voiceId, previewId }` → `{ voice }` (approved) -- relays the OWNER's pick
      (named "pick": no factory tool approves for anyone, AC-FO-09). Refusals `voice_not_found`, `voice_invalid_state`.
    - **`factory_voice_update`** (WRITE, gated) `{ channelId, voiceId, name? | archived?: true }` → `{ voice }`.
  - **BL-235 publishing coverage (Factory API 1.39.0, owner msgs 3806/3807).** One answer to "is this publishing day covered" --
    the same as the Content calendar and «План недели» (`src/lib/publishing-coverage`).
    - **`factory_publishing_coverage`** (READ, local, no gate) `{ channelId, days? (1-30, default 7) }` (strict) → `{ channelId,
      asOf (the channel's last sync on this computer, ISO 8601; null = never), timeZone, timeZoneSource: publishing_plan | owner | utc,
      trackedLanguages, channelLanguage, from, to, days: [{ date (YYYY-MM-DD in timeZone; the first is today there), status: covered |
      missing_translations | gap, videoIds (published + scheduled videos of the day, time order), missingLanguages ([] unless
      missing_translations: the day's most complete video's), videos: [{ videoId, title, kind: published | scheduled |
      published_pending | overdue | unlisted | live_recording, at, missingLanguages }] }], summary: { covered, missingTranslations, gaps, coveredDaysInARow } }`; `not_found` when the channel was
      never synced here.
    - Rule: a release covers its day (in `timeZone`) when it is published that day (public, at its publish time), scheduled for it
      (private, future `publishAt`) or published-pending (`publishAt` passed less than 24 h ago, the copy still private: YouTube
      published it, the next sync shows it) and lacks no required translation. Required = the channel's tracked languages
      minus the video's own language, read against the channel's language (`missingTrackedLanguages`, the Languages tab's rule): an
      entry with a non-empty title and, where the original has a description, a non-empty description. No tracked languages = none
      required. Never a release: unlisted videos, recordings of live broadcasts this app ran (its segments and viewer samples),
      overdue videos (`publishAt` passed 24 h ago or more, copy not public), undated private uploads, live/upcoming broadcasts and
      rows the latest sync no longer returned. Several videos on a day: covered if one qualifies. Plan approvals do not count.
    - `timeZone`: the zone of the channel's newest weekly plan (kept 5 min per channel, read again after a plan save here); no
      plan, an invalid zone or a failed read: the owner's own zone (Settings); else UTC.
  - **BL-220 restart-when-idle tools (Factory API 1.30.0, ADR 0049, `docs/roadmap/plans/RESTART_WHEN_IDLE_PLAN.md`).** While a
    restart request is open (the owner's button, or `scripts/macos/restart-when-idle.sh`), the server checks every 15 s and, once
    nothing waits, records `restarting` and sends itself SIGTERM (the system service starts the new build). Only under the macOS
    system service; a request open 24 h becomes `expired`.
    - **`factory_restart_status`** (READ, local; not counted as an MCP call, so polling it never delays a restart) `{}` →
      `{ request: { id, status: open | restarting, requestedBy: owner | developer, requestedAt, restartingAt, ... } | null,
      waitingFor: [{ kind: media_session | media_job | gemini_job | elevenlabs_job (1.40.0, BL-236) | upload | live_stream | operation_lock | operation | batch | hold |
      mcp_quiet | check_failed, count, ids (≤ 5), until | null }], holds: [{ holdId, heldBy: factory | owner | worker:<channelId>,
      reason, createdAt, until, releasedAt, releasedBy, active }], lastRestart: { finishedAt, fromVersion, fromSchema, toVersion,
      toSchema, waitedMinutes, requestedBy, ... } | null, quietMinutes (1-30, default 3), serviceMode }`. A reader that fails is
      `check_failed` (the restart waits).
    - **`factory_hold_restart`** (WRITE, local; device mutation gate first) `{ minutes (whole, 1-60), reason (1-200 characters) }`
      (strict) → `{ hold }` with `heldBy: "factory"`. Ends by itself at `until`. Out of bounds: `validation_failed`.
    - **`factory_release_hold`** (WRITE, local; gate first) `{ holdId }` → `{ hold, released (false when it had already ended) }`.
      Only the Operator's own holds; another's → `not_found`.
  - **BL-271 wait tool (Factory API 1.54.0, ADR 0075, `docs/roadmap/plans/WAIT_TOOLS_PLAN.md`).** **`factory_wait`** (READ, local;
    no mutation gate; not counted as an MCP call, so a long wait never delays a restart) `{ target, id, channelId?, storyboardId?,
    until?, timeoutSeconds? }` → `{ target, id (resolved), final, outcome, status, snapshot, waitedSeconds, nextCallHint? }`. Reads at
    once, then every 5 s (uploads 10 s, translation requests and storyboards 15 s); answers once: final, or after `timeoutSeconds`
    (default 50, clamped to 1-240) with `final: false, outcome: still_running` (never an error). Early, with `final: false`:
    `restarting`, `server_stopping`, `blocked` (an upload paused for `auth` / `live_writes_off`), `not_in_review` (a storyboard draft).
    - Targets (this computer only; plan §2): `upload` (`uploadId`, or the video code with `channelId` -- the newest row; running while
      queued / uploading / processing / finishing / paused for quota or the upload limit; `done` / `failed` / `cancelled`; `done` with
      `errorCode` `verify_mismatch` / `step_failed` / `publish_at_too_soon` is `partly_failed`);
      `media_session` (`until: ready` default -- `running` succeeds, `stopping` / `done` before it fail; `until: ended` -- `done`);
      `media_job` (the Operator sees only factory sessions and their jobs, as its get tools; a worker any of its channel); `gemini_job`,
      `speech_job`, `sound_job` (sfx / music); `translation_request` (`channelId` required; `until:
      finished` default -- `partly_done` is `partly_failed`; `until: claimed`); `storyboard_review` (`channelId`); `storyboard_render`
      (`channelId`, `storyboardId`); `restart` (a request id, or `current`; `done` with `toVersion` / `toSchema`, `expired`,
      `cancelled`); `review_changes` (BL-281 stage 3, Factory 1.58.0: the video code, `channelId` required, read every 30 s; final
      when `factory_review_changes_check` is no longer `checking` -- `ready` / `first_review` / `same_media` succeeded, `no_baseline` /
      `unavailable` failed; `uploaded` / `not_required` answer at once with `not_in_review`; snapshot `state`, `reason`, `held`,
      `segments` (count), `uncovered`, `uncoveredSegments`, `uncoveredPackaging`, `checkingUntil`, `baseline`). Not targets: the weekly build (no state in YT Manager), recode / rename (synchronous).
    - Outcomes: `succeeded`, `failed`, `partly_failed`, `cancelled`, `rejected`, `changes_requested`, `expired`, `still_running`,
      `blocked`, `not_in_review`, `restarting`, `server_stopping`. Errors: `not_found`, `invalid_request`, `target_unavailable` (the
      target's module cannot be read), `no_restart_request` (`details.serverStartedAt`, `details.lastRestart`).
    - Client limit: Claude Code kills an HTTP MCP call after ~60 s unless the server entry sets `"timeout": 300000`
      (`docs/AGENT_ISOLATION_SETUP.md` §3); for longer waits use the Wait CLI (above).
    - Example: `factory_wait { "target": "media_job", "id": "mj_41", "timeoutSeconds": 50 }` →
      `{"target":"media_job","id":"mj_41","final":true,"outcome":"succeeded","status":"done","snapshot":{"jobId":"mj_41","channelId":"UC…","status":"done","outputs":[…],…},"waitedSeconds":35}`.
  - **Manifest field `episodeId`** (BL-297, ADR 0082 §1; `yt-release-package/2`, optional): the series episode the package is, e.g.
    `EP-01` (`^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$`, compared in any case). Read leniently: any other value is ignored and is never a
    package problem; a v1 manifest's value is not read. Only the owner's episode view reads it (stage 7, «Финал и пакет»); no tool
    output changes, so the Factory API version is unchanged.
  - **BL-281 changes check (Factory API 1.58.0, ADR 0078 §6, `docs/roadmap/plans/REVIEW_CHANGES_PLAN.md` §4, §5.4-§5.5).**
    - **Manifest field `reviewChanges`** (`yt-release-package/2`, optional, written by whoever re-packages after an owner decision).
      The list is the primary record of what changed: the agent adds an entry when it makes each edit; the program's detection is the
      cross-check that nothing was left out. At most 200 entries; times on the NEW video's timeline.
      - Timed entry: `{ fromSeconds, toSeconds (both required, 0-86400, one decimal; a point repeats the time; toSeconds >= fromSeconds),
        areas (non-empty, each of picture | sound | on_screen_text | subtitles (burned in) | timing), text (1-2000 characters, no
        control characters, line breaks included), issueIds? (the owner's issues it answers; unknown ids ignored) }`.
      - Packaging entry: `{ areas: ["packaging"], fields (non-empty, each of title | description | tags | thumbnail | localizations |
        captions | chapters), text }`, no times and no other area.
      - Read twice: leniently for display and the package scan (never a package problem, like `reviewReplies`); strictly for
        coverage (a malformed entry covers nothing; the check below lists it with its problems). `reviewReplies` never cover.
    - **Coverage rule (program-computed):** a detected segment is covered when each of its kinds is answered by a well-formed timed
      entry that overlaps it within 1 s on both sides, is tight against it (the entry is at most the segment's length + 10 s, or at
      least 25 % of the entry's range is detected change; a timing point counts 1 s) and has a fitting area: picture <- picture | on_screen_text | subtitles; sound <- sound; timing <-
      timing | picture | sound (one entry or several). When the package is in review because its mp4 changed, a packaging difference
      from the decided version (title, description, tags, thumbnail, localizations, captions -- thumbnail and captions by file hash)
      is covered by a packaging entry naming the field (`chapters` answers description). Anything uncovered holds the package.
    - **Package scan problems:** in place of `owner_review_pending` -- `owner_review_changes_uncommented` (`params: { uncovered,
      segments }`) or `owner_review_changes_checking`; both `not_ready` everywhere `owner_review_pending` is (plan, automatic upload,
      `producer_upload_queue_add`, upload approval, the runner's re-check); the owner does not see a held package. «Сверка
      недоступна» (no baseline here, a comparison that failed or ran 60 minutes) never holds.
    - **`factory_review_changes_check`** (READ, local; no mutation gate) `{ channelId, video (the video code; a V code recoded to an
      S code finds the S package), changes? (a draft `reviewChanges` list, at most 200 entries -- entries are not checked by the
      schema: a malformed one is part of the answer) }` (strict) → `{ channelId, video, manifestSha256, state, reason?, jobId?, wait?
      { target: review_changes, id, channelId }, checkingUntil?, baseline: { videoSha256, decision: approved | returned, decidedAt } |
      null, current: { videoSha256, sizeBytes, fileSha256? }, changesSource: draft | manifest, segments: [{ id (s1...), fromSeconds,
      toSeconds, kinds (picture | sound | timing), removedSeconds?, insertedSeconds?, covered, coveredBy (entry indexes),
      missingKinds }], packaging: [{ field, covered, coveredBy }], entries: [{ index, valid, problems, kind: timed | packaging | null,
      tight, segments (ids), nothingDetected }], listProblem: not_array | null, uncovered, uncoveredSegments, uncoveredPackaging,
      held: owner_review_changes_uncommented | owner_review_changes_checking | null }`.
      - States: `not_required` (owner review off), `uploaded` (no package of the video waits for upload), `first_review`,
        `same_media` (a decision stands for these mp4 bytes), `no_baseline` (the decided mp4 was never fingerprinted here),
        `checking` (the comparison is not stored yet; the background job runs it and the call wakes it), `ready`, `unavailable` with
        `reason` `frame_rate_differs` | `format_differs` | `empty` | `compare_failed` | `check_failed` | `check_timeout` |
        `no_video_sha256` | `file_differs_from_manifest` (the package folder's mp4 is not the size / SHA-256 the manifest states:
        the answer is never about other bytes -- write the manifest, then check) | `video_missing`.
      - `held` is the package scan's hold computed from the manifest ON DISK; a draft changes only this answer's coverage, never the
        gate (AC-RC-26). The comparison is cached by the two mp4s' SHA-256; coverage is recomputed on every call. Problems of an
        entry: `not_object`, `areas_missing`, `area_unknown`, `packaging_mixed`, `fields_missing`, `field_unknown`,
        `times_on_packaging`, `from_invalid`, `to_invalid`, `to_before_from`, `text_missing`, `text_too_long`, `text_control`,
        `over_limit`; advisory on a well-formed entry (it still covers): `text_repeated` (the same text as another entry).
      - Errors: `CHANNEL_NOT_ACTIVE` (not connected here), `review_changes_video_not_found` (404), `package_no_workspace`,
        `package_workspace_unavailable`, `validation_failed` (a bad video code, `changes` not a list or over 200 entries, two
        not-uploaded packages naming the video).
      - It never decides, approves, writes the manifest or the review document, or changes the hold; no wake file carries segments.
    - **Plan packages** (`factory_publishing_plan_get` / `_list`) gain `reviewChanges: { state: uncommented | checking | covered |
      unavailable, reason?, segments, uncoveredSegments, packagingDifferences, uncoveredPackaging }` while the package is not uploaded
      and in review for an mp4 change (absent otherwise); not part of the slot's fingerprint.
  - **BL-184 storyboard tools (Factory API 1.16.0, ADR 0038, `docs/roadmap/plans/STORYBOARD_PLAN.md`).** A storyboard is the keyframes of a video loop, one segment of video between each two (and the last back to the first with `loop`) and a prop table; the owner comments, asks for changes and approves in Media → Раскадровка. Synced between the computers (sync family `storyboards`).
    - **`factory_storyboard_create`** (WRITE; device mutation gate first) `{ channelId (connected, with a workspace), storyboardId? (1-40 [A-Za-z0-9_-]; default sb_<random>), planId?, title (≤ 200), loop, keyframes: [{ id, file (relative to the channel's 99 Data Exchange: "Sent to YTM/..." or "From YTM/gemini|media/<jobId>/..."; .png/.jpg/.jpeg/.webp), caption?, parentKeyframeId? }] (2-24, in order), segments: [{ id, fromKeyframeId, toKeyframeId, action (≤ 4000), durationSeconds (> 0, ≤ 600), model?, settings?, estimateUsd? }] (exactly one per neighbouring pair, plus last -> first with loop), props?: [{ id, name, kind: object | character, cells: { keyframeId: text } }] (≤ 40), notes? }` → `{ storyboard }` (version 1, a draft). Each file's sha256 and size are frozen in the version. Refusals: `validation_failed` (details.field and the id), `storyboard_file_unavailable`, `storyboard_channel_unavailable`.
    - **`factory_storyboard_update`** (WRITE) `{ channelId, storyboardId, the whole content again }` → `{ storyboard, changed, versionNumber }`: a content change (a file's bytes included) makes the next version, a draft until submitted; the same content changes nothing. An approval never carries over to a new version.
    - **`factory_storyboard_submit`** (WRITE) `{ channelId, storyboardId }` → `{ storyboard, alreadySubmitted }`: the latest version goes to the owner's review (`in_review`).
    - **`factory_storyboard_reply`** (WRITE) `{ channelId, storyboardId, commentId, text?, resolve? }` → `{ storyboard, replyId }`; `storyboard_comment_not_found`.
    - **`factory_storyboard_get`** (READ) `{ channelId, storyboardId }` → `{ storyboard }`: summary fields (`state: draft | in_review | changes_requested | approved`, `latestVersion`, `submittedAt`, `lastDecision`, `openComments`, `updatedAt`) plus `versions`, `submissions`, `decisions`, `comments` (targets: storyboard / keyframe with an optional pin `region` / segment / prop cell; threads) and `picks` (the owner's take per segment of a version).
    - **`factory_storyboard_list`** (READ) `{ channelId, state? }` → `{ storyboards: [summary] }`, newest activity first.
    - **The gate (`storyboard_not_approved`, details.reason `no_link | not_found | not_approved | segment_not_found | frames_mismatch`).** A video job whose first and last frames are two different images (by sha256) needs `storyboardId` + `segmentId` of the approved latest version, its segment's from / to keyframes being exactly those frames; a job naming a segment is always checked; without a link it is refused only while the channel's setting (Media → Раскадровка, on by default) is on. One image (a first frame only, or the same file twice) is never gated. `factory_gemini_create_job` checks right after reading the inputs (a dry-run reports it as `refusal`); `factory_media_create_job` hashes the template's `role: first_frame / last_frame` image inputs on this computer before any upload (a template without roles is not seen as first/last-frame); plan runs pass an item's `storyboard: { storyboardId, segmentId }` to every job they create. A job let through with a link records `storyboard: { storyboardId, versionNumber, segmentId }`.
  - **BL-189 the final file of a storyboard (Factory API 1.18.0, `docs/roadmap/plans/STORYBOARD_TAKES_PLAN.md` §2.4-§2.5, FO-REQ-0025 B).**
    - **`factory_storyboard_attach_render`** (WRITE, gated) `{ channelId, storyboardId, versionNumber, file, picks?, notes? }` → `{ storyboard, renderId }`. `versionNumber` must be the approved latest version (`storyboard_not_approved`, details.reason `not_approved`); `file` is a video (`.mp4 .mov .m4v .webm`) relative to the channel's `99 Data Exchange/` (`Sent to YTM/...` or `From YTM/<media|gemini>/<jobId>/...`) on this computer, its sha256 and size frozen; `picks` `{ segmentId: { source: media | gemini, jobId } }` -- each a take of exactly that segment and version on any computer (`validation_failed`, details.field `picks`); omitted: the owner's current picks are recorded. Each call adds a render; none is edited. Nothing is generated or charged.
    - `factory_storyboard_get` returns `renders: [{ renderId, versionNumber, file, sha256, bytes, picks, notes, createdAt, device, state: in_review | approved | changes_requested, decisions: [{ id, kind, by, device, at, note }] }]` (newest first); the owner decides in the Web UI on either computer. `picks` include picks made on another computer (synced).
    - Takes of a storyboard (Web UI) now include other computers' jobs, from their `media-jobs` reports (BL-188).
  - **BL-263 Short codes and the recode (Factory API 1.49.0, `docs/roadmap/plans/SHORT_VIDEO_CODE_PLAN.md`, ADR 0071).**
    - A video code is `V<n>` (YTM gives the next one: the highest V known + 1; S codes never count) or `S<n>` (a Short; given by the
      factory). Every input takes `^(V|S)[1-9][0-9]{0,5}$`. Folder `<MMDD> S<n> Short`; files `S<n>_release.json`, `S<n>_youtube.json`,
      `S<n>_cost.json`, `S<n> <Channel>.mp4`; manifest `video: "S14"` (must equal the folder's and file's code, else `field_invalid`).
    - **`factory_video_create`** gains `video?` -- an S code, reserved as given; refused `video_number_taken` (409, `details.source`:
      `reservation | folder | upload | upload_record | registry`) when known (cancelled reservations included); a given V ->
      `validation_failed` (`details.reason: v_numbers_are_given`). A channel worker's `agent_video_create` refuses `video`
      (`validation_failed`, `s_codes_factory_only`). An S conflict between computers has no `suggestedVideo`; `renumber` refuses an S.
    - **`factory_video_list`**: the result gains `pendingRecodes` (`[{ journal, video, newCode, startedAt, done }]`, unfinished recode
      journals: their S is refused `video_number_taken` source `recode_pending`, links to their V and S `video_not_found` reason
      `recode_pending`); each video gains `series` (`V | S`) and `recodedTo`; state `recoded` = a V some computer reports cancelled
      with `replacedBy` an S (never in dispute, no `youtubeVideoId`, new links `video_not_found` reason `recoded`, still counts toward
      the next V); its runs count under the S in `factory_video_get_cost`.
    - **`factory_release_recode`** (WRITE, gated unless dryRun; Factory endpoint only; no YouTube call) `{ channelId, video (V), newCode
      (S), dryRun? }` → `{ dryRun, video, newCode, from, to, files: [{ from, to }], manifest: { fields, oldSha256, newSha256 }, records:
      { youtube, cost }, rows: { uploads, reservations, jobs, plans, storyboards, socialJobs, orientation }, frame, peerLinks: [{ deviceId,
      hostName, kind: reservation | cost_run, count }], changed, readBack: verified | mismatch | null, readBackProblems? (with mismatch:
      package_not_found | leftover_names | rows | video_list | old_folder_exists | review_carry (1.50.0) -- stop and inspect), recoveredFrom?, clearedJournals?
      (finished journals removed, never undone), warnings? (`journal_not_removed: <path>`), review? (1.50.0, real runs only: `{ carried:
      approved | returned | null }`) }`. **Precondition:** both computers run this
      build before the first real run (an older build freezes this computer's v2 reports; the peer's build is not visible here). Renames the
      folder and every file named after the code as a whole token (`<C>_*`, `<C> *`, `<C>.*`, `Thumbnail_<C>(_X|_base).jpg|jpeg|png`,
      `Thumbnail_<C>_A.logo.json`, `work/<C>_*`), rewrites the manifest's `video` and file fields (never title, description, tags,
      localizations) and the records' `video`, then in one transaction this computer's upload rows (code, paths, new manifest SHA-256;
      `video_id` kept), reservations (V cancelled `replacedBy` S; S in work), job/plan links, finished cross-post jobs, the orientation
      memo; storyboards follow. **Package review (1.50.0, owner TG 4584):** after every check and before the journal or any file
      changes, the owner's latest decision on the old manifest SHA-256 (approved or returned) is copied to the new SHA-256 -- same kind,
      comment, thumbnail hash, device and original `at`, `video` the S code, `carriedFrom` the old SHA-256 (no decision: nothing; a retry
      writes no second copy); copied again after the folder step, so a decision the owner made during the recode stands (`review.carried`
      is that copy's answer; its failure never undoes the recode -- warning `review_carry_failed: ...` and `readBackProblems`
      `review_carry`); the manifest read must be the one the scan hashed, else `release_recode_busy` `manifest_changed` before anything
      is carried; the mp4 and thumbnail bytes are unchanged, so an approved Short stays approved and a returned one keeps its
      comment; audit `release.recoded` gains `carriedReview`. Journal + backups first; a failure undoes every done step. Errors: `release_recode_invalid` (400),
      `_not_found` (404), `_ambiguous`, `_not_short` (reason `folder | horizontal`), `_target_exists`, `_busy` (reason `upload_here | upload_queued |
      job_running | cross_post | live_rotation | video_list_unavailable | step_failed` (`details.step`) `| recovery_pending`
      (`details.journal`: an unfinished journal; a dry run is refused, the next real call undoes it) `| review_carry_failed` (1.50.0: the
      package-review document cannot be read or written; nothing changed) `| manifest_changed` (1.50.0: the manifest changed between
      the scan and the read; nothing changed, run again)), `_elsewhere`, `_approval_standing` (reason
      `plan_slot | plan_slot_date`; `package_review` until 1.49.0) (409), `_rollback_failed` (500, `details.journal`).
    - Sync: the `publishing-uploads`, `video-reservations` and `video-costs` reports are version 2 only when they hold an S code (else
      version 1 exactly as before); this build reads both.
  - **BL-194 video numbers (Factory API 1.20.0, `docs/roadmap/plans/VIDEO_COST_PLAN.md` §2 stage 1, ADR 0040).**
    - **`factory_video_create`** (WRITE, gated) `{ channelId, workingTitle? (≤ 200) }` → `{ video }`: the next free number of the channel -- one above the highest Vn known from the `MMDD Vn` folders of `04 Videos` (an empty one included), `video_registry.csv`, this computer's uploads and every computer's reservations (cancelled ones included). Reserved on this computer and published in its `video-reservations` report. Refused with `video_workspace_unavailable` when the channel is not connected here or its workspace cannot be read (no number is given then). Nothing is generated, charged or sent to YouTube.
    - **`factory_video_list`** (READ, local; no gate) `{ channelId, state?: in_work | packaged | published | cancelled }` → `{ channelId, videos, workspace: ok | not_configured | unavailable, nextVideo }`, highest number first. A video: `{ channelId, video, number, workingTitle, state, sources: [reservation | folder | registry | upload], folder, createdAt, deviceId, hostName, thisComputer, conflict }`; `state` is derived (published: `Vn_youtube.json`, the registry or a finished upload; packaged: `Vn_release.json` or an upload under way; cancelled: only given-up reservations). `conflict` (two computers reserved the number): `{ reservations (winner first), winnerDeviceId, thisComputerInvolved, thisComputerLoses, suggestedVideo }` -- the earlier reservation wins, equal times go to the lower device id; the losing computer takes the next number only on the owner's choice (Web UI), never by itself.
    - **`factory_video_get_cost`** (READ, local; no gate; stages 2-4, ADR 0041) `{ channelId (connected here), video }` → `{ channelId, video, totals: { runpodUsd, geminiUsd, totalUsd, runs, estimated }, runs, computers }`. Every RunPod and Gemini run linked to the video on every computer (the others' from their `video-costs` reports, about 1-2 minutes behind), newest first. A run: `{ runId (runpod:<jobId> | gemini:<jobId> | session:<sessionId>), source, kind: job | session (a RunPod session that ran no job), label (template or model), mediaKind, storyboardId, storyboardVersion, segmentId, planId, status: done | failed | cancelled | active, result: chosen | rejected | failed | active | test | session, usd, basis, estimate, overheadUsd, gpuSeconds, createdAt, finishedAt, deviceId, hostName, thisComputer }`. RunPod `usd` is the job's share of its session's charge (GPU seconds from ComfyUI's events, pod start / idle time shared in proportion, 1/10000 USD by largest remainder so the jobs add up to the charge); `basis` measured | estimated | pending (0 until the session ends). Gemini keeps its own `cost_usd` (`usage` | `price_table` | `not_charged` | `unknown_outcome`), or its estimate while it runs (`estimate`). `computers[].updatedAt`: the age of each peer's report (null for this computer). Refused with `video_costs_unavailable` when the channel is not connected here. No prompt, path or key.
    - **`videoNumber`** (`^V[1-9][0-9]{0,5}$`; since 1.49.0 `^(V|S)[1-9][0-9]{0,5}$`) on the job, storyboard and plan tools: must be a video of that channel that is not cancelled and not in dispute (`video_not_found` 404, `video_in_dispute` 409), checked before anything is uploaded, sent or charged. Omitted on a job: the job takes its storyboard's video, else its plan's (a plan of another channel never lends one); an inherited video that cannot be linked, or a failing lookup, leaves the job unlinked (`video: null`) instead of refusing it. On `factory_storyboard_update` / `factory_plan_update` `null` removes the link and absent keeps it; a storyboard's link is not content (no new version). A moved plan loses its video (it belonged to the old channel).
  - **BL-188 shared jobs read (Factory API 1.17.0, `docs/roadmap/plans/SHARED_MEDIA_JOBS_PLAN.md` §2.7; owner msg 2806: the Operator reads every computer's jobs and sends no commands).**
    - **`factory_jobs_list`** (READ, local; no gate) `{ channelId?, source?: runpod | gemini, mediaKind?: audio | image | video, status? ([a-z_], ≤ 32), planId?, limit? (1-500, default 100) }` → `{ devices: [{ deviceId, hostName, thisComputer, updatedAt, reportAgeSeconds, stale }], jobs: [{ jobId, source, channelId, mediaKind, status, createdBy, label, sessionId, progress, plan, storyboard, costUsd, costIsEstimate, errorCode, createdAt, submittedAt, finishedAt, outputs, device: { deviceId, hostName, thisComputer }, reportAgeSeconds, stale }], total, truncated }`, newest first. This computer's jobs and every peer's `media-jobs` report (unfinished jobs and jobs finished in the last 7 days); `stale` = no report for over 5 minutes. The shared shape for every computer, this one included: never a prompt, parameters, input paths or a provider's error text (this computer's own job in full: `factory_media_get_job` / `factory_gemini_get_job`). Another computer's job is shown, never controlled from here.
- **Not available to this role:** every channel tool, approving/rejecting anyone else's session, `write_*`/`auth_*`, YouTube reads. It cannot create, set or delete a path or a workspace, or issue a token.
- **Tool errors** use the same `{ ok: false, error: { code, message, details } }` shape as the channel server.

## Producer MCP endpoint (`POST /api/mcp/producer`, BL-161, ADR 0034)

An agent role that reads every channel connected on the device, one channel per call (FO-REQ-0012), and proposes watchlist and hypothesis
changes for the owner to approve (FO-REQ-0014, Producer API 1.1.0). Technical contract only. Producer API 1.2.0 (BL-166) adds the upload
milestones, 1.3.0 (BL-168) the stored traffic sources and devices, 1.4.0 (BL-169) the stored search terms, 1.5.0 (BL-170) experiment
arms: the results tool and the `experiment.link_video` proposal, 1.6.0 (BL-171) the stored own-video comments, 1.7.0 / 1.8.0 (BL-182) the
publishing calendar, 1.9.0 (BL-191) the stored "Suggested videos" sources, 1.10.0 (BL-209) the calendar uploads' `automatic`,
`progressPercent` and `finishedAt`.

- **Transport:** as the factory endpoint, with `Authorization: Bearer ytom_pr_...` (the same checks and codes; a channel or factory token is
  401 `AGENT_TOKEN_INVALID` here, and a producer token on `/api/mcp` and `/api/mcp/factory`). Re-verified on every tool call.
- **Producer API version:** `1.48.0` (BL-297, owner TG 5440/5442/5443/5444, ADR 0082 / ADR 0034 Amendment 15; additive:
  `producer_image_review_submit` / `producer_clip_review_submit` take optional `episodeId` + `episodeStage` (images `storyboard` |
  `design`, clips `animatic` | `animation_test`; both or neither), `producer_voice_casting_submit` an optional `episodeId`; `_list` /
  `_get` return them (null when absent), a `requestId` replay compares them (images and castings; clips have no `requestId`) --
  «Episode link» below; Factory and Agent API unchanged);
  `1.47.0` (BL-296, owner TG 5443/5444, ADR 0081 / ADR 0034 Amendment 14; additive: the four voice casting
  tools, `voiceCastingTools` in `producer_get_capabilities`, review-notify kind `voice` -- «Voice casting tools» below; Factory and Agent
  API unchanged); `1.46.0` (BL-295, owner TG 3080/3090, ADR 0080 / ADR 0034 Amendment 13; additive: the four script review
  tools, `scriptReviewTools` in `producer_get_capabilities`, review-notify kind `script` -- «Script review tools» below; Factory and Agent
  API unchanged); `1.45.0` (BL-293, owner TG 5440-5442, ADR 0061 amendment 1; additive: `producer_clip_review_submit` accepts
  5-2700 s (was 5-300 s); every clip of the clip review tools gains `timedComments`, and the clip decision file in the Inbox lists them --
  «Clip review tools» below; Factory and Agent API unchanged); `1.44.0` (BL-292, owner TG 5433/5435, ADR 0019 amendment BL-292; additive:
  `producer_competitor_thumbnails_export`, the permission `RESEARCH_EXPORT` and `researchExportTools` -- «Competitor thumbnail export» below;
  Factory and Agent API unchanged); `1.43.0` (BL-290, PRD-REQ-0220, ADR 0079 Amendment 1; additive: `producer_draft_channel_create` and
  `producer_draft_channel_rotate_key`, the permission `DRAFT_CHANNEL_CREATE` and `draftChannelTools`, `createdBy` / `language` on the draft
  entries of `producer_list_channels` -- «Producer-created draft channels» below; Factory and Agent API unchanged); `1.42.0` (BL-287 stage 2, ADR 0079 §9; additive: `producer_list_channels` gains `bound` and lists the active
  draft channels, `agent_get_channel_workspace` accepts an active draft id, every other tool answers `CHANNEL_NOT_BOUND` for a draft --
  «Draft channels for agents»; as Factory 1.59.0 / Agent 4.34.0); `1.41.0` (BL-281 stage 3, ADR 0078 §6; additive: `producer_review_changes_check` below, `producer_wait`
  target `review_changes`, plan packages' `reviewChanges`, problem codes `owner_review_changes_uncommented` / `_checking`, as Factory
  1.58.0 / Agent 4.33.0); `1.40.0` (BL-282, PRD-REQ-0212; additive: content format on video rows and the analytics reads, see
  «Content format» above); `1.39.0` (owner TG 2761; additive: `query_market_intelligence` `videoSnapshots` rows gain `categoryId`,
  YouTube's raw `snippet.categoryId`, `null` = not captured, as Agent API 4.31.0); `1.38.0` (owner TG 2756; additive: `producer_publishing_plan_get` / `_list` -- a slot the week template
  dates reads `approval: "approved_by_template"` instead of `needs_approval`, as Factory 1.57.0); `1.37.0` (BL-278 stage 2, ADR 0077 decision 8; additive: `producer_vidiq_tools`, `producer_vidiq_call` (permission
  `VIDIQ_RESEARCH`) and `producer_vidiq_balance`, `vidiqTools` in `producer_get_capabilities`, below); `1.36.0` (BL-280, FO-REQ-0062 B; additive: every clip of the clip review tools gains `source`, below; the
  clip decision file gains «Clip SHA-256» / «Submitted at»); `1.35.0` (BL-279, owner TG 4963/4964, ADR 0072 amendment 2; additive: `producer_video_category_fix`
  (METADATA_WRITE, joins `metadataTools`) and `producer_video_publishing_check` (READ), below; `producer_upload_queue_add` refuses
  `publishing_settings_not_saved`; 1.34.0 is another branch's); `1.33.0` (package playlists, owner TG 4858/4859, ADR 0051 amendment 2026-11-24, BL-276; additive: `producer_video_playlists`
  below; release packages may name `playlists`); `1.32.0` (since owner TG 4817, AC-TC-08, additive: `producer_publishing_plan_get` / `_list` packages gain `reviewTimedComments`, the wake file gains «Timed comments»); `1.31.0` (owner TG 4839/4842, ADR 0072 amendment 1, BL-274, additive: `producer_video_metadata_update` takes `localizations: true` -- the package's translations, below); `1.30.0` (FO-REQ-0056 part 2, BL-273, additive: `channel_video_list` / `agent_get_video_context` carry each
  video's synced `tags`, see the channel-sync tools above); `1.29.0` (owner TG 4782, ADR 0048 Amendment 1, additive: the playlist channel tools below, permission
  `PLAYLIST_WRITE`, `playlistTools` / `playlistWriteTools` in `producer_get_capabilities`); `1.28.0` (BL-272, ADR 0076, additive: the image review tools below, `imageReviewTools` in `producer_get_capabilities`, `approvedImageId` on `producer_clip_review_submit`); `1.27.0` (BL-271, ADR 0075, additive: `producer_wait` below); `1.26.0` (since BL-269, ADR 0074, additive: `producer_video_captions_add` below, permission `CAPTIONS_WRITE`,
  `captionsTools` in `producer_get_capabilities`; calendar packages gain `captions`); `1.25.0` (BL-267, ADR 0073, additive: the weekly-plan tools below, permission `PLAN_MOVE`,
  `planTools` / `planMoveTools` in `producer_get_capabilities`); `1.24.0` (BL-265, ADR 0072, additive: `producer_video_metadata_update`, permission `METADATA_WRITE`
  and `metadataTools` in `producer_get_capabilities`; calendar `warnings`; the media-keyed review gate; the queue add's "tried" rule by
  the row's mp4; wake status `packaging_comment`); `1.23.0` = BL-263 (ADR 0071: video codes may be `S<n>` in `agent_get_publishing_calendar`,
  `producer_upload_queue_*` (`video`: `V61` or `S14`) and the wake file names `REVIEW-DECISION-package-S14-...` -- additive; `1.22.0` =
  PRD-REQ-0195 C: `producer_upload_queue_add` also queues a version the owner approved in package review whose rows here were all cancelled before that approval -- same shape); `1.21.0` = BL-257 (ADR 0070: `agent_get_publishing_calendar` and `producer_upload_queue_add` see the package problems `owner_review_pending` / `owner_review_returned` -- the owner's review of the channel's final packages; the Inbox gains `REVIEW-DECISION-package-<video>-<decisionId>.md`; no tool decides -- additive); `1.20.0` = BL-255 ( ADR 0069: `producer_video_thumbnail_replace`, permission `THUMBNAIL_WRITE`, `thumbnailTools` in `producer_get_capabilities` -- additive); `1.19.0` = BL-246, ADR 0065: `producer_clip_review_get` / `_list` give each clip `attachments`, the
  owner's files on the deciding answer -- additive, no tool added); `1.18.0` = BL-244, ADR 0064: `producer_upload_queue_cancel` also stops an upload being sent, or paused, before its last chunk -- refused `upload_not_cancellable` with `details.reason` `final_chunk_sent` | `video_exists` | `status` | `changed` once it may be on YouTube; its result gains `previousStatus`, `storedBytes`, `totalBytes`; same tool); `1.17.0` = BL-243 (ADR 0063: the calendar read's `deleted_on_youtube`, `existsOnChannel` / `checkedAt` / `removedAt`, `missingOnChannel`; `channel_video_list` `videoIds` -- additive); `1.16.0` = BL-242 (ADR 0062: in the packaged approval stage `producer_upload_queue_add` dates only the manifest the owner approved -- same shape; before that `1.15.0`: 1.0.0, plus the three proposal tools in 1.1.0 (BL-163), plus `agent_get_video_milestones` and
  `producer_upload_milestones` in 1.2.0 (BL-166), plus `agent_get_stored_breakdowns` in 1.3.0 (BL-168), plus `agent_get_stored_search_terms`
  in 1.4.0 (BL-169), plus `agent_get_experiment_results` and the proposal kind `experiment.link_video` in 1.5.0 (BL-170), plus
  `agent_get_video_comments` in 1.6.0 (BL-171), plus `agent_get_publishing_calendar` in 1.7.0 and its packages and uploads in 1.8.0
  (BL-182), plus `agent_get_stored_suggested_sources` in 1.9.0 (BL-191), plus the calendar uploads' `automatic` / `progressPercent` /
  `finishedAt` in 1.10.0 (BL-209), plus `producer_live_analytics` in 1.11.0 (BL-214), and in 1.12.0 (BL-221, owner msg 3453) a sample taken while live without a viewer count counts as 0 viewers in its averages and peaks -- same shape), then `1.13.0` (BL-235, the calendar's daily coverage), `1.14.0` (BL-239, ADR 0059: the upload queue tools `producer_upload_queue_list/_add/_move/_cancel`, permission `UPLOAD_QUEUE`) and `1.15.0` (BL-241, ADR 0061: the clip review tools below; `clipReviewTools` in the capabilities, submit / withdraw in `draftTools`), independent of `AGENT_API_VERSION` and the Factory API.
- **Channel tools** -- the channel agent's READ tools under their own names, each with the channel agent's own input and output plus a REQUIRED
  `channelId` (any channel `producer_list_channels` lists): `agent_get_channel_context` (includes the editorial profile), `channel_video_list`,
  `agent_get_video_context`, `agent_query_channel_analytics`, `agent_query_channel_breakdown` (both may read YouTube Analytics live, as for a channel
  agent; the analytics reads switch applies), `agent_query_channel_reach`, `agent_get_video_milestones`, `agent_get_stored_breakdowns`, `agent_get_stored_search_terms`, `agent_get_stored_suggested_sources`, `agent_get_experiment_results`, `agent_get_video_comments`, `agent_get_publishing_calendar`, `agent_query_video_analytics`, `analytics_data_quality`,
  `analytics_comparable_age`, `analytics_weekly_reports_list`, `analytics_weekly_report_get`, `agent_list_asset_performance`,
  `agent_find_comparable_videos`, `query_competitors`, `query_market_intelligence` (its watchlist channel is `watchlistChannelId` here),
  `query_market_overview`, `agent_list_market_records`, `agent_get_collection_request`, `agent_get_collection_limits`, `agent_get_content_proposal`,
  `agent_list_content_proposals`, `agent_list_hypotheses`, `agent_get_hypothesis_trail`, `agent_list_generation_plans`, `agent_get_generation_plan`,
  `agent_get_channel_workspace`. A call runs in that channel's agent scope: it sees exactly what the channel's own agent sees (market records assigned
  to that channel, its hypotheses, ...). A channel not connected on this device: `CHANNEL_NOT_ACTIVE`, nothing read.
- **DRAFT channel tool (BL-170, owner msg 2485, ADR 0034 Amendment 5):** `create_experiment_proposal`, the channel agent's own input plus the
  REQUIRED `channelId`, in that channel's agent scope: an experiment for a hypothesis of that channel, always `proposed` -- only the owner
  approves, runs or abandons it in the Web UI. The only DRAFT channel tool (pinned by the test).
- **Playlist channel tools (owner TG 4782, 2026-11-23, ADR 0048 Amendment 1; Producer 1.29.0, `PLAYLIST_WRITE`):** `playlist_list`
  (READ), `playlist_create`, `playlist_update` (title, description, `privacyStatus` `private` | `unlisted` | `public`),
  `playlist_add_videos`, `playlist_remove_videos` -- the channel agent's own tools with its own input and output (no `credentialRef`) plus the
  REQUIRED `channelId` (any channel connected here), in that channel's agent scope: the write's `expectedChannelId` must be that channel
  (`WRITE_CHANNEL_MISMATCH` otherwise, before any credential or YouTube call), the playlist must be that channel's (read first;
  `WRITE_CHANNEL_MISMATCH` / `not_found`), every write goes through the write gateway with Live writes right before it
  (`live_writes_disabled`). `playlist_add_videos` adds only that channel's own videos in its local synced list: any other id → `not_found`
  for the whole call, nothing called. Real YouTube writes (no dry run), in the Producer call log like every call; a write's row also stores its playlist (`target`) and its details
  (privacy, video ids, the answer's counts) since schema v124, shown on the Producer card in Settings. Not on this endpoint:
  `playlist_delete` and `agent_set_privacy`.
- **Own tools:** `producer_get_capabilities` `{}` → `{ role: "producer", producerApiVersion, permissions: ["READ", "DRAFT", "UPLOAD_QUEUE",
  "THUMBNAIL_WRITE", "METADATA_WRITE", "PLAN_MOVE", "CAPTIONS_WRITE", "PLAYLIST_WRITE"], channelRequired: true, tools, draftTools:
  ["producer_propose", "producer_mark_proposals_done", "create_experiment_proposal", "producer_clip_review_submit",
  "producer_clip_review_withdraw", "producer_week_template_propose"], uploadQueueTools, clipReviewTools, thumbnailTools, metadataTools,
  captionsTools, planTools, planMoveTools, playlistTools: ["playlist_list", "playlist_create", "playlist_update", "playlist_add_videos",
  "playlist_remove_videos"], playlistWriteTools: [the four writes] }` (the lists are `src/mcp/producer-tools.ts`, pinned by its test);
  since 1.37.0 `"VIDIQ_RESEARCH"` and `vidiqTools`, since 1.43.0 `"DRAFT_CHANNEL_CREATE"` (last) and `draftChannelTools:
  ["producer_draft_channel_create", "producer_draft_channel_rotate_key"]` (neither is in `draftTools`: they act at once); since 1.44.0
  `"RESEARCH_EXPORT"` (last) and `researchExportTools: ["producer_competitor_thumbnails_export"]`;
  `producer_list_channels` `{}` → `{ channels: [{ channelId, title, workspace: string | null, bound }] }` (Settings → Channels on this device, this
  device's folder; since 1.42.0 `bound: true`, then the active draft channels with `bound: false`; since 1.43.0 a draft entry also has
  `createdBy: "owner" | "producer" | null` (null only when the draft registry could not be read) and `language: string | null`; a connected
  channel's entry is unchanged); `producer_portfolio_overview` `{ startDate, endDate }` (YYYY-MM-DD, at most 366 days) → `{ startDate, endDate, source: "local",
  channels: [{ channelId, title, analytics: { daysWithData, views, watchMinutes, subscribersGained, subscribersLost }, reach: { state, impressions,
  ctr, daysWithData }, uploads, freshness: { lastVideoSyncAt, lastAnalyticsCollectedAt, reachCoveredThrough } }] }` -- stored data only, `null`
  where nothing is stored (never zero): analytics with no stored day, Reach with no imported day in the range, `uploads` of a channel whose videos
  were never synced here. Analytics days are YouTube's reporting days; uploads count by UTC date. Dates must be real calendar dates.
  `producer_upload_milestones` `{ startDate, endDate }` (YYYY-MM-DD, at most 92 days; BL-166) → `{ startDate, endDate, source: "local", channels:
  [{ channelId, title, reachState (no_job | waiting_for_first_report | ready | unavailable), reachError (why unavailable, else null), uploads: [{ videoId, title, publishedAt,
  durationSeconds, milestones: [{ milestoneDays, windowStart, windowEnd, status (collected | retry | failed | due | not_due), collectedAt, totals:
  { views, estimatedMinutesWatched, averageViewDuration, averageViewPercentage } | null, reach: { daysWithData, impressions, ctr } }] }] | null }] }`
  -- public uploads published in the range by UTC date, oldest first (private, scheduled and upcoming videos are left out); `totals` only when collected; Reach over the same window (impressions summed,
  CTR impressions-weighted), `null` figures when no Reach day is stored in it; `uploads` null for a channel never synced here. No curves.
  `producer_live_analytics` `{ startDate, endDate }` (YYYY-MM-DD UTC, at most 92 days; BL-214, `docs/roadmap/plans/LIVE_ANALYTICS_PLAN.md`) →
  `{ startDate, endDate, source: "local", channels: [{ channelId, title, totals: Figures, days: [{ date } & Figures], broadcasts: [{ broadcastId,
  firstSampleAt, lastSampleAt (ISO) } & Figures & { youtube: { status (collected | failed | unavailable), final, collectedAt, concurrent: { average,
  peak } | null, live: { views, minutesWatched } | null, onDemand: { views, minutesWatched } | null } | null, analyticsCollected }] }] }` with
  `Figures = { samples, onAirMs, notLiveMs, dataGaps, viewerHours, averageViewers, peakViewers, interruptions }` -- from the stream computer's
  own broadcast checks and its stored YouTube Analytics pulls; unknown is null, never 0; `analyticsCollected` = the final pull (4 days after the
  broadcast) is stored. Local read only.
- **Weekly-plan tools (BL-267, ADR 0073, owner TG 4630–4636; Producer 1.25.0):** `producer_week_template_get { channelId }` →
  `{ template | null, proposal | null, matchRules }` (READ, as `factory_publishing_template_get`); `producer_week_template_propose
  { channelId, template: week-template/1 }` (DRAFT: a version the owner accepts, edits or rejects in the Web UI; `proposed: false` when
  identical to the template in force or the pending proposal; `validation_failed` with `details.refused [{ field, reason }]`);
  `producer_publishing_plan_get { channelId, weekStart }` / `_list { channelId, limit? }` (READ, slots with `contentHash`, `dating`,
  `foreignPublishAt`, `movedFrom`); `producer_publishing_plan_move_slot { channelId, slotId, contentHash, toWeekStart, date, publishAt,
  dryRun? }` (`PLAN_MOVE`): moves the slot anywhere at once keeping its id; a dated video's new date is written immediately through
  video-details (identity check, backup, Live writes right before, read-back, audit `publishing.plan_moved` with `by: producer`); never
  a first date; the YouTube write comes before the plan change (a write not verified: refused, plan unchanged); → `{ plan, moved,
  dryRun, from, to, youtube: { effect: moves | plan_only | none, previous, result?, publishAt? }, displaces: [{ slotId, weekStart,
  publishAtUtc, video }] }`.
  Refusals: `publishing_plan_slot_not_found`, `_slot_vetoed`, `_slot_past`, `_changed`, `_already_published`, `_slot_too_soon`,
  `_move_not_here`, `_move_youtube_unavailable`, `_move_youtube_failed`, `_move_upload_active`, `validation_failed` (`toWeekStart` / `date` / `publishAt`: `week_start_not_monday`,
  `date_invalid`, `outside_week`, `publish_at_invalid`, `date_mismatch`, `in_past` (< 30 min), `beyond_horizon` (> 52 weeks),
  `too_many_slots`).
- **Wait tool (BL-271, ADR 0075; Producer 1.27.0):** `producer_wait { target: upload | restart | review_changes, id, channelId?, timeoutSeconds? }` --
  `factory_wait` limited to this computer's uploads (any channel, `uploadId` or the video code with `channelId`), restart requests
  (Q6) and, since 1.41.0, a package's changes check (`review_changes`, the video code with `channelId`); any other target →
  `invalid_request` (logged). READ; in the call log; the Producer's only call not counted as MCP activity.
  Example: `producer_wait { "target": "upload", "id": "V61", "channelId": "UC…", "timeoutSeconds": 50 }`.
- **Playlist read (owner TG 4858/4859; Producer 1.33.0):** `producer_video_playlists { channelId, videoId, refresh? }` (strict; READ) ->
  `{ channelId, videoId, playlists: [{ id, title, privacyStatus }], checkedPlaylists, truncated (over 200 playlists), readAt, cached,
  quotaUnits, note?, uploads: [{ uploadId, video, status, finishedAt, settingsPlaylist, playlists: [{ playlistId, source, result, reason?, at? }] }] }`
  plus `forChannelId`. Checks in order, each failing closed: the channel is connected here (`CHANNEL_NOT_ACTIVE`), the video is that
  channel's by local data -- its synced videos or this computer's uploads (`video_not_in_channel`), both before any YouTube call; then the
  identity check on the channel's sign-in (`WRITE_CHANNEL_MISMATCH` / `WRITE_CHANNEL_UNRESOLVED`). Live reads through the read gateway
  (`src/lib/video-playlist-membership/`): cost 1 (identity) + the playlist list when not kept (its channels.list 1 + 1 per 50 playlists)
  + 1 per playlist checked (`playlistItems.list` by video); the answer is kept 10 minutes per channel and video and the playlist list 10
  minutes per channel (`cached: true`, 0 units); a kept answer older than an upload playlist result of the video is not used; `refresh:
  true` reads now, at most once a minute per channel and video (sooner: the kept answer with `note`). `uploads` is local (0 units). In
  the call log.
- **Captions tool (BL-269, ADR 0074, owner TG 4590/4592/4660; Producer 1.26.0):** `producer_video_captions_add` `{ channelId, video, dryRun?,
  overwrite?, expectedManifestSha256?, expectedTrackId? }` (strict: no file path) → the English captions the package's CURRENT manifest states,
  onto the video its upload record names, through `src/lib/video-captions/` (device gate, quota guard 550 / 800, backup -- an overwrite also
  the replaced track's text via `captions.download` --, identity check, Live writes immediately before the one `captions.insert` /
  `captions.update`, read-back, audit `source: video_captions`, actor `producer`). Without `overwrite` an English standard/forced track refuses
  (`captions_foreign_track` / `captions_own_track_differs`); with it the one English standard non-draft track is replaced (id and name kept;
  `captions_track_ambiguous` / `_forced` / `_draft` refuse; none: an insert). Never a delete, never an ASR track. Dry run `{ dryRun: true,
  mode: insert | update | none, target, englishTracks, units: 51, writeUnits, manifestSha256, ... }`; real `{ mode, written, alreadyPresent,
  trackId, trackName, verified, verificationDetail, pending, backupPath, recorded, uploadStepsMarked, ... }` plus `forChannelId`. Other errors:
  `upload_package_not_ready`, `package_metadata_not_uploaded`, `package_metadata_manifest_changed`, `captions_not_in_package`,
  `captions_missing`, `captions_invalid`, `captions_step_pending`, `captions_upload_unfinished` (the upload record is still the runner's first,
  `result: "uploaded"` -- that upload, maybe on the other computer, has not finished its steps; allowed when this computer's own rows of the
  video all ended), `captions_track_changed`, `captions_scope_missing`, `video_not_in_channel`,
  `youtube_quota_exceeded`, `backup_item_failed`, `WRITE_CHANNEL_MISMATCH`, `live_writes_disabled`, `operation_lock_held` / `device_in_recovery_mode`.
- **Category fix (BL-279, owner TG 4963/4964, ADR 0072 amendment 2; Producer 1.35.0):** `producer_video_category_fix { channelId, dryRun?,
  videoIds? (1-200, apply only), expectedCategoryId (required to apply) }` (strict; METADATA_WRITE; no category of the caller's) → the same shapes as the owner's
  `category-fix` route above, plus `forChannelId`. Sets the category of the channel's videos a release package put on YouTube to the channel's
  SAVED `categoryId` through `video-details` (full snippet read-merge-write, everything else sent back as read; identity check, backup, Live
  writes immediately before each `videos.update`, read-back of the category, the untouched snippet fields, privacy, `publishAt` and the
  localization languages; audit `source: package_category`, actor `producer`). One video at a time; the first failure stops the run
  (`stoppedAt`); a refusal before any write on the first video is the call's error, any failure once the `videos.update` call was made, whatever its code (a read-back that differs, or a quota or reads-disabled error on the read-back), is that video's result with `maybeWritten: true` and its `backupPath`; at least 57 quota units a written video. Errors: `publishing_settings_not_saved` (`details.field: categoryId`),
  `publishing_settings_changed`, `package_metadata_not_uploaded` (`details.videoIds`), `package_no_workspace`, `package_workspace_unavailable`,
  `CHANNEL_NOT_ACTIVE`, `WRITE_CHANNEL_MISMATCH`, `live_writes_disabled`, `video_details_conflict`, `update_failed`, `operation_lock_held` /
  `device_in_recovery_mode`, `validation_failed`.
- **vidIQ research (BL-278 stage 2, ADR 0077 decisions 6 and 8; Producer 1.37.0):** three Producer-only tools (`PRODUCER_VIDIQ_TOOLS`;
  channel agents and the factory have none). Each answers `vidiq_disabled` while the owner has vidIQ off on this computer and
  `vidiq_key_missing` without a key; every call is in the Producer's call log and the vidIQ ledger.
  - `producer_vidiq_tools {}` (READ, free) → `{ contractDate, tools: [18 × { tool, cost: { kind: "fixed", credits } | { kind:
    "per_mode", credits: 5, freeWhen: "mode raw with a cursor" }, ttlSeconds (null: never cached), inputSchema (the pinned JSON Schema
    without userGoal), drift: ok | vidiq_tool_missing | vidiq_schema_drift | vidiq_cost_changed | vidiq_annotation_drift | null }],
    driftReadAt, driftError }` (the free live `tools/list`, kept an hour; `driftError` when it could not be read).
  - `producer_vidiq_call { tool, args?, refresh?, maxCredits? (integer ≥ 0) }` (strict; permission `VIDIQ_RESEARCH`: spends vidIQ credits
    within the owner's monthly budget, no per-call approval) → `{ source: "vidIQ (third-party estimate)", tool, cached, fetchedAt,
    creditsSpent, isError, balance: { totalCredits, renewableResetsAt } | null, budget: { monthly, spentInPeriod, remaining,
    periodEndsAt }, job?: { mcpJobId, status }, data }`. Order: switch, key, allowlist and pinned arguments, then a fresh cached answer
    for the same tool and canonical arguments (0 credits, `cached: true`; `refresh: true` skips it), then the live drift check,
    `maxCredits` (`vidiq_max_credits_exceeded`, details `statedCost`, `maxCredits`), the budget (`vidiq_budget_exhausted`) and the balance
    (`vidiq_insufficient_credits`); sent once, never retried. `data` is vidIQ's answer body without `_credits`: third-party estimates
    and untrusted text (RISK-162). `vidiq_comment_insights` answers `job`; poll with `{ tool: "vidiq_job_poll", args: { mcpJobId } }`
    (free, never refused by the budget; only a job this computer started, else `vidiq_job_unknown`; a job that already completed is
    `vidiq_job_completed`): `completed` caches the job's result under the starting call, `failed` / `expired` / `refunded` settle its
    credits. The same call repeated while its job runs answers that job at 0 credits (`cached: true`, `job`). Further codes as the vidIQ
    API below.
  - `producer_vidiq_balance { refresh? }` (READ, free) → `{ balance (snapshot without the key version) | null, budget: { monthly,
    spentInPeriod, remaining, periodStartsAt, periodEndsAt }, ledger: [the Producer's 20 newest rows] }`.
- **Changes check (BL-281 stage 3, ADR 0078 §6; Producer 1.41.0):** `producer_review_changes_check { channelId, video, changes? }`
  (strict; READ) -- `factory_review_changes_check` (Factory section) for any channel of `producer_list_channels`, with `forChannelId`;
  in the call log. It decides and writes nothing.
- **Publishing fields check (BL-279, owner TG 4964; Producer 1.35.0):** `producer_video_publishing_check { channelId, videoIds? (1-200),
  captions? }` (strict; READ) → `{ channelId, settingsSaved, savedFields, conflictedFields, expected { categoryId, license, madeForKids,
  embeddable, containsSyntheticMedia, paidProductPlacement, captionsEnabled }, videos: [{ videoId, video, found: true, title, privacyStatus,
  madeForKidsEffective, fields: [{ field: categoryId | license | madeForKids | embeddable | containsSyntheticMedia | paidProductPlacement |
  defaultLanguage | defaultAudioLanguage | englishCaptions, youtube, expected, source: saved | default | package | unknown, status: match |
  mismatch | unreadable | unchecked }], mismatches, captionTracks | null, captionsError? } | { videoId, video, found: false, reason:
  not_on_youtube | not_in_channel }], mismatched, captionsChecked, quotaUnits }` plus `forChannelId`. Without `videoIds`: every video a
  release package of the channel put on YouTube (not one the owner only linked, BL-221 `result: "linked"`). `videos.list part=snippet,status,paidProductPlacementDetails` 50 ids a call (1 unit,
  read gateway `getVideosPublishingFields`); `captions: true` adds `captions.list` per video (50 units; at most 50 videos). Errors:
  `CHANNEL_NOT_ACTIVE`, `package_no_workspace`, `package_workspace_unavailable`, `data_api_reads_disabled`, `validation_failed`.
- **Metadata tool (BL-265, ADR 0072, owner TG 4578/4581; Producer 1.24.0):** `producer_video_metadata_update` `{ channelId, video, dryRun? }`
  (strict: no text of the caller's) → dry run `{ dryRun: true, video, videoId, manifestSha256, etag, baseline: upload_row | metadata_apply | unknown,
  fields: [{ field: title | description | tags, youtube, uploaded, manifest, status: same | write | conflict }], changed, audioLanguageLeftOut,
  quotaUnits (54), thumbnail: { path, differs } | null }`; real `{ dryRun: false, video, videoId, manifestSha256, changed, written, skippedConflicts,
  verified, backupPath, audioLanguageLeftOut }`, plus `forChannelId`. Writes an UPLOADED video's default-language title / description / tags from its
  package's current manifest through `video-details` (identity check, backup, Live writes immediately before `videos.update`, read-back of the
  written and untouched fields and the localization languages, audit `source: package_metadata`, actor `producer`); any conflict (YouTube differs
  from both what the upload sent and the package; an unknown baseline makes every difference one) is refused. Errors: `upload_package_not_ready`,
  `package_metadata_not_uploaded`, `package_metadata_invalid`, `upload_steps_pending`, `video_missing`, `video_not_in_channel`,
  `package_metadata_conflict` (`details.conflicts`), `video_details_conflict`, `CHANNEL_NOT_ACTIVE`, `WRITE_CHANNEL_MISMATCH`, `live_writes_disabled`,
  `update_failed`, `operation_lock_held` / `device_in_recovery_mode`. The owner's route: `POST /api/channels/[channelId]/publishing/package-metadata`
  `{ video, dryRun? }` / `{ video, expectedEtag, overwrite?: field[] }` (owner session, active channel; the owner may overwrite a conflicting field).
  **Translations (Producer 1.31.0; owner TG 4839/4842, 2026-11-24; ADR 0072 amendment 1):** `{ channelId, video, dryRun?, expectedManifestSha256?,
  localizations: true }` (a boolean only) fixes, instead of the texts, the video's per-language title/description from the package's current manifest
  `localizations` -- one YouTube write per call. Dry run `{ dryRun: true, kind: "localizations", video, videoId, manifestSha256, etag, baseline:
  upload_row | localizations_apply | unknown, defaultLanguage, languages: [{ language, status: same | write | conflict, uploadedKnown, fields: [{ field:
  title | description, youtube (null: no such language), uploaded (null: not sent / unknown), package, status }] }], kept (languages the video has and the
  package lacks: never touched), ownLanguageSkipped (a package language equal to YouTube's default language: never written), changed, quotaUnits (56) }`;
  real `{ dryRun: false, kind: "localizations", video, videoId, manifestSha256, changed, written, kept, verified }`, plus `forChannelId`. Per language
  and field: YouTube = package same; YouTube = what the upload sent write; otherwise conflict. What the upload sent: the latest verified translations
  fix here, else this computer's finished upload row when its translations step is `verified` (its frozen set) or `none` (nothing sent); otherwise
  unknown (e.g. uploaded from the other computer: the upload record file does not hold translations) -- every difference a conflict. Any conflict
  refuses the whole call (`package_localizations_conflict`, `details.conflicts: [{ language, fields }]`), for the owner too.
  The snippet is sent back only once the video reads its title / description / tags as checked (or as a texts fix on this computer in the
  last 15 minutes sent; a lagging read is re-read a few times, then `update_failed`, nothing sent), and the texts fix and the translations
  fix of one video run one at a time here.
  The write is the shared video translations writer (identity check, backup of the current translations, the languages written re-checked right
  before the write -- else `video_details_conflict`, nothing sent --, Live writes immediately before `videos.update part=snippet,localizations` with
  every other language kept and the snippet as read, read-back), then privacy and `publishAt` read back; audit `source: package_localizations`, actor.
  A read-back that differs is `update_failed` (`details.problem` / `details.changedUntouched`). Also `validation_failed` (the video has no default
  language on YouTube) and the texts path's errors. The owner's route takes the same `localizations: true` (`{ video, dryRun: true, localizations:
  true }` / `{ video, localizations: true, expectedEtag, expectedManifestSha256 }`; no overwrite).
- **Thumbnail tool (BL-255, ADR 0069, owner msgs 4380/4383):** `producer_video_thumbnail_replace` `{ channelId, videoId (11 chars), path (workspace-
  relative, under `04 Videos/`, .jpg/.jpeg/.png), dryRun? }` → `{ channelId, videoId, path, dryRun, file: { bytes, contentType, sha256 }, before:
  { hasCustomThumbnail, privacyStatus, publishAt, url }, after (same shape, or null), units (52), written, backupPath, verified, verificationDetail, imageChanged }`
  plus `forChannelId`. A YouTube write (`thumbnails.set`, 50 units) on any video of a channel connected here: the image is a JPEG/PNG by its first
  bytes, at most 2 MB; dry run = every read and check, no backup, no write. Errors: `thumbnail_file_invalid`, `video_not_in_channel`,
  `thumbnail_step_pending` (this computer's upload of the video has not yet set its own thumbnail), `WRITE_CHANNEL_UNRESOLVED`,
  `WRITE_CHANNEL_MISMATCH`, `live_writes_disabled`, `backup_item_failed`, `operation_lock_held` / `device_in_recovery_mode`. `verified` = custom thumbnail present, privacy / `publishAt` unchanged and the served image differs from the backed-up one (`imageChanged`). Owner route: `GET /api/channels/{channelId}/videos/{videoId}/thumbnail[?vn=Vn]` (vn only orders: the folders named after that number count as the video's own) →
  `{ folders: [{ folder, video, images, own }], currentUrl }`; `POST` same path `{ path, dryRun? }` → the same result (owner session, active channel).
- **Every channel-tool answer** (success or error) carries `forChannelId`; the role's own tools do not, nor does a refusal of the MCP layer
  itself (unknown tool, input the schema rejects). **Every call**, refused or not, is logged (`GET /api/producer-agent-token/calls`, below): a
  refusal of the MCP layer as `TOOL_NOT_FOUND` / `INVALID_PARAMS`, a request the transport rejected as a whole (e.g. a wrong `Accept`
  header) as `REQUEST_REJECTED`. The channel tools take no `credentialRef` here (the channel's own connected
  account is used); passing one is refused at input.
- **Proposal tools (BL-163, FO-REQ-0014 §C, ADR 0034 Amendment 1).** The only DRAFT tools; a proposal changes nothing until the owner
  approves it in the Web UI (Research → Inbox); no tool here can approve, reject or apply (inventory test).
  - `producer_propose` `{ channelId, kind, text (1-4000), payload }` → `{ proposal, forChannelId }`. `kind` / `payload` (strict):
    `watchlist.add` `{ competitorChannelId: "UC...", reason, handleOrUrl? }` (no handle resolution, no YouTube call),
    `watchlist.unfollow` / `watchlist.pause` / `watchlist.resume` / `watchlist.delete` `{ researchChannelId }`, `hypothesis.add`
    `{ statement, evidenceNotes }`, `experiment.link_video` `{ experimentId, videoId, arm }` (BL-170: a synced video of the channel into an
    arm of one of its experiments; arm 1-32 letters, digits, spaces, `_` or `-`; approving links it as `producer_proposal` and needs the
    proposal's channel active, like `hypothesis.add`; refused at submit also with `EXPERIMENT_NOT_FOUND`, `EXPERIMENT_ARM_VIDEO_NOT_FOUND`,
    `EXPERIMENT_ARMS_FROZEN`, `EXPERIMENT_ARM_VIDEO_ALREADY_LINKED`, `EXPERIMENT_ARMS_FULL`; one pending per video and experiment).
    Refused at submit: `CHANNEL_NOT_ACTIVE` (channel not connected here), `RESEARCH_CHANNEL_NOT_AVAILABLE`
    (an entry this channel does not follow, or none), `AGENT_PROPOSAL_NOT_APPLICABLE` (e.g. pausing a paused entry, adding one the channel
    already follows), `AGENT_PROPOSAL_DUPLICATE` (`details.proposalId`; one pending pause / resume / delete per entry whoever proposed it,
    the system's own deletion proposal included -- `details.source` says whose, and a system one is not in the Producer's list; add /
    unfollow per entry and channel), `validation_failed`, and the device gate's `operation_lock_held` / `device_in_recovery_mode`
    (also on mark-done). `text` is stored until 90 days after the decision; the owner's card shows the entry's current newest-upload
    date next to it, so the text need not repeat other channels' statistics (kept 30 days at most).
  - `producer_list_proposals` `{ channelId?, status? }` → `{ proposals }` (plus `forChannelId` when `channelId` is given) -- the
    Producer's own, newest first, at most 500, never the ones it marked read, never decided ones past 90 days; a read that deletes nothing:
    `{ proposalId, source: "producer", kind, channelId, targetId, payload, text, status: pending | applied | rejected | failed, createdAt,
    decidedAt, rejectComment, applyError, doneAt }`.
  - `producer_mark_proposals_done` `{ proposalIds (1-100) }` → `{ marked, notMarked }`: a decided proposal leaves the store; a pending one is
    never marked. Decided proposals also leave 90 days after the decision; pending ones never expire.
  - These calls are logged under the `channelId` they name (null when none), and every answer to a call that names one carries
    `forChannelId`.
- **Clip review tools (BL-241, `docs/roadmap/plans/CLIP_REVIEWS_PLAN.md`, ADR 0061).** `producer-only`; submit and withdraw are DRAFT, list and
  get READ. Only the owner approves or returns a clip (Web UI, Контент → «Клипы»); no tool here can. Nothing reaches YouTube.
  - `producer_clip_review_submit` `{ channelId, sceneId (1-80), clipPath, note (1-2000), startSec?, endSec?, approvedImageId? }` → `{ clip, forChannelId }`.
    `approvedImageId` (1.28.0, BL-272, ADR 0076): the approved master still the clip was made from -- an image of the same channel's
    image reviews whose status is `approved` or `approved_with_note`; else `clip_review_image_not_found` (422: no such image in this
    channel) or `clip_review_image_not_approved` (409, `details.status`). The clip then carries `approvedImageId` (the key is absent on a
    clip submitted without one).
    `clipPath` relative to the channel workspace (`/` between folders, no `..`, not absolute; the real path inside the workspace, a regular
    file), `.mp4` / `.webm`, 5-2700 s by ffprobe (±0.5 s; 1.45.0, BL-293: up to 45 min -- e.g. a whole episode animatic -- was 300 s), any
    size; `0 <= startSec < endSec <= duration`. Errors:
    `CHANNEL_NOT_ACTIVE`, `clip_review_workspace_unavailable`, `clip_review_not_video`, `clip_review_file_unavailable` (`details.reason`),
    `clip_review_probe_unavailable`, `clip_review_duration_out_of_range` (`details.durationSeconds`), `clip_review_duplicate`
    (`details.clipId`), `clip_review_too_many_pending` (50 per channel), `validation_failed`, `operation_lock_held` / `device_in_recovery_mode`.
  - `producer_clip_review_list` `{ channelId, status?, limit? (1-200, default 50) }` → `{ clips, pending, forChannelId }`, pending first
    (oldest first), then the rest newest first. `producer_clip_review_get` `{ channelId, clipId }` → `{ clip, forChannelId }`
    (`clip_review_not_found`). `producer_clip_review_withdraw` `{ channelId, clipId }` → `{ clip, forChannelId }` (a pending clip only:
    `clip_review_not_pending`, `details.status`).
  - A clip: `{ clipId, channelId, sceneId, clipPath, note, startSec, endSec, durationSeconds, sizeBytes, sha256, submittedAt, device,
    status: pending | approved | returned | withdrawn, comment, decidedAt, decidedOn, attachments, source, timedComments }`.
    `timedComments` (1.45.0, BL-293): the comments the owner bound to moments of the clip with the deciding answer --
    `[{ atSeconds (one decimal), time ('m:ss', 'h:mm:ss' past an hour), text (one line, 1-500) }]` sorted by time, at most 200; `[]`
    while pending, for a withdrawn clip and for an answer without them. A return may carry only those: its `comment` is then their
    `m:ss text` lines. The decision file `REVIEW-DECISION-clip-<clipId>-<decisionId>.md` lists them under «Timed comments». `source` (1.36.0, BL-280,
    FO-REQ-0062 B): `{ clipId, file, sha256, submittedAt }` -- which file the clip is: `file` the `clipPath` given at submit, `sha256` the
    SHA-256 of the bytes YT Manager read at submit, both from the stored clip (the same values as `clipPath` / `sha256`); `null` where a
    stored clip lacks the field (never guessed). The owner's routes carry the same `source`. YT Manager writes no channel file for it. `attachments` (1.19.0, BL-246,
    ADR 0065): the files the owner attached to the deciding answer, `[]` otherwise -- `[{ path (relative to the channel workspace,
    `99 Data Exchange/From YTM/clip-reviews/<clipId>/<decisionId>/<name>`), name, mime, size, sha256 }]`; they reach the other
    computer by Syncthing, so check size and SHA-256 before relying on a fresh one. The Producer has no way to add attachments. Shared by both computers (sync family
    `clip_reviews`); the earliest owner answer counts, a withdrawal only without one.
- **Owner routes (Web session + active channel):** `GET /api/channels/[channelId]/clip-reviews` → `{ clips (each also `file: ok | missing |
  changed` -- this computer's copy), waiting }`; `POST .../clip-reviews/[clipId]/decision` `{ action: approve | return, comment? }` (a return
  needs a comment; 409 `clip_review_not_pending` / `clip_review_file_missing` / `clip_review_file_changed`); `GET .../clip-reviews/[clipId]/video`
  (this computer's copy with HTTP Range, loopback requests only). BL-246 (ADR 0065): the list's clips also carry `decisionId` and
  `attachments[]` with `index` and `file: ok | missing | changed`; `POST .../[clipId]/uploads` `{ name, type, size, sha256 }` →
  `{ uploadId, name, mime }`; `PUT .../uploads/[uploadId]?offset=<n>` (a piece of at most 4 MiB) → `{ received, complete }`;
  `DELETE .../uploads/[uploadId]`; the decision body takes `attachments: [uploadId]` (≤ 10); `GET .../[clipId]/attachments/[decisionId]/
  [index]` (loopback only; 404 `clip_attachment_missing` / `clip_attachment_not_found`, 409 `clip_attachment_changed`). Codes:
  `clip_attachment_too_many` 422, `_too_large` 413, `_type_not_allowed` / `_type_mismatch` 415, `_upload_unknown` 404,
  `_upload_offset` / `_upload_incomplete` 409, `_upload_corrupt` 422, `_write_failed` 500. BL-272: a clip with `approvedImageId` also
  carries `approvedImage: { imageId, sceneId, imagePath, status } | null` (that image now; null when it is gone). BL-293
  (CLIP_REVIEWS_PLAN.md items 23-24): the list's clips carry `timedComments` (as above); `GET .../[clipId]/draft` → `{ clipId, comments:
  [{ id, atSeconds, text }], updatedAt | null }` (the owner's draft on this computer; a decided clip reads none) and `PUT .../[clipId]/draft`
  `{ comments, baseUpdatedAt? }` (replaced whole, `[]` removes it; a pending clip only) → the same shape; the decision body also takes
  `timedComments: [{ atSeconds, text }]` (≤ 200; a moment past the clip's `durationSeconds` + 0.5 s is `validation_failed`) and `draftUpdatedAt` (the draft it was made from; null: none), and a return needs a
  comment or at least one timed comment. Code: `clip_review_draft_changed` 409 (the stored draft is not the one named; nothing written).
- **Image review tools (BL-272, ADR 0076; Producer 1.28.0).** `producer-only`; submit and withdraw are DRAFT, list and get READ. Only the
  owner approves, approves with a note, or returns an image (Web UI, Медиа → «Кадры»); no tool here can. Nothing reaches YouTube.
  - `producer_image_review_submit` `{ channelId, sceneId (1-80), imagePath, note? (1-2000), batchId?, requestId? }` → `{ image, replayed,
    forChannelId }`. `imagePath` relative to the channel workspace (`/` between folders, no `..`, not absolute; the real path inside that
    channel's workspace -- a symlink out of it or into another channel's folder is refused -- a regular file); `.png` / `.jpg` / `.jpeg`
    whose header is that format, 16-16384 px a side, at most 50 MiB; size and SHA-256 stored (approval needs the same file). `batchId` /
    `requestId`: `[A-Za-z0-9_.:-]{1,80}`. A known `requestId` with the same request answers the stored image with `replayed: true` (even
    after the file changed or the owner answered); with another request `image_review_request_conflict` (`details.imageId`). Errors:
    `CHANNEL_NOT_ACTIVE`, `image_review_workspace_unavailable`, `image_review_not_image`, `image_review_file_unavailable`
    (`details.reason`), `image_review_duplicate` (`details.imageId`), `image_review_too_many_pending` (200 per channel),
    `image_review_batch_full` (40 per batch), `validation_failed`, `operation_lock_held` / `device_in_recovery_mode`.
  - `producer_image_review_list` `{ channelId, status?, batchId?, limit? (1-200, default 50) }` → `{ images, pending, forChannelId }`,
    pending first (oldest first), then the rest newest first; `pending` counts within the batch when `batchId` is given.
    `producer_image_review_get` `{ channelId, imageId }` → `{ image, forChannelId }` (`image_review_not_found`).
    `producer_image_review_withdraw` `{ channelId, imageId }` → `{ image, forChannelId }` (pending only: `image_review_not_pending`).
  - An image: `{ imageId, channelId, sceneId, imagePath, note ('' when none), batchId, requestId, width, height, sizeBytes, sha256,
    submittedAt, device, status: pending | approved | approved_with_note | returned | withdrawn, comment, decidedAt, decidedOn }`;
    `comment` is the owner's words, always on `approved_with_note` (approved; apply the note) and `returned`, null otherwise. Shared by
    both computers (sync family `image_reviews`); the earliest owner answer counts, a withdrawal only without one. Each owner answer
    also writes `REVIEW-DECISION-image-<imageId>-<decisionId>.md` into the Producer's Inbox (ADR 0066, kind `image`). When an
    owner return decides an image that also has a later owner approval (two computers answered separately; either arrival order), it also writes
    `REVIEW-DECISION-image-<imageId>-<approvalId>-overturned-by-<returnId>.md` with status `approval_overturned` (the approval no
    longer counts; the image is returned).
- **Image review owner routes (Web session + active channel):** `GET /api/channels/[channelId]/image-reviews` → `{ images (each also
  `file: ok | missing | changed` while pending, `null` once answered or withdrawn -- not checked), waiting }`; `?view=count` →
  `{ waiting }` only, from the document (no file work); `POST .../image-reviews/[imageId]/decision` `{ action: approve | approve_with_note | return,
  comment? }` (a note-approval and a return need a comment, a plain approval takes none; 409 `image_review_not_pending` /
  `image_review_file_missing` / `image_review_file_changed`); `GET .../[imageId]/image` (full size) and `.../[imageId]/preview` (a JPEG up
  to 960 px, else the original) -- this computer's copy, to the owner's browser only (403 otherwise; 404 `image_review_file_missing`).
- **Script review tools (BL-295, ADR 0080, `docs/roadmap/plans/SCRIPT_SHOT_REVIEW_PLAN.md`; Producer 1.46.0).** `producer-only`; submit
  and withdraw are DRAFT, list and get READ; open for an active draft channel (BL-287). Only the owner marks shots and sends scenes (Web
  UI, Медиа → «Сценарий»); no tool can. Nothing reaches YouTube.
  - `producer_script_review_submit` `{ channelId, episodeId (1-40, ^[A-Za-z0-9][A-Za-z0-9._-]*$), source: { kind: shot_cards | text,
    path (≤ 500, relative to the channel folder) }, title? (≤ 120), note? (≤ 2000), requestId? }` (strict) → `{ review, replayed,
    ignoredFields, missingImages }`. The cards contract (plan §1): a bare array or `{ format: "ytm-shot-cards/1", cards }`, ≤ 8 MiB,
    1-3000 cards; a text source is `.md` / `.txt`, ≤ 1 MiB, split into paragraphs `P-001`…. `version` = 1 + the episode's highest; a new
    version's shots whose content (text + frame) is unchanged since an earlier version's sent «ок» open pre-marked «ок · из v<n>» for the
    owner (he still sends the scene). Errors: `validation_failed`, `CHANNEL_NOT_ACTIVE`, `script_review_workspace_unavailable` 409,
    `script_review_file_unavailable` 422, `script_review_path_outside` 422 (`details.shot`), `script_review_cards_invalid` 422
    (`details.index` / `shot` / `field`), `script_review_no_shots` 422, `script_review_empty` 422, `script_review_image_invalid` 422,
    `script_review_duplicate` 409, `script_review_too_many_pending` 409 (20 per channel), `script_review_request_conflict` 409,
    `operation_lock_held` / `device_in_recovery_mode`.
  - `producer_script_review_list` `{ channelId, episodeId?, status? (pending | answered | withdrawn), limit? (1-200, default 50) }` →
    `{ reviews, pending }`; `producer_script_review_get` `{ channelId, reviewId, sceneId? }` → `{ review, scenes: [{ sceneId, status,
    sentAt, device, decisionId, shots: [{ shotId, sceneId, verdict: ok | return | unseen | null, comment, contentHash, text }] }],
    missingImages }` (`script_review_not_found`); `producer_script_review_withdraw` `{ channelId, reviewId }` → `{ review }` (scenes not
    yet sent become withdrawn; `script_review_not_pending`).
  - A review: `{ reviewId, channelId, episodeId, version, title, note, source { kind, path, sizeBytes, sha256 }, copy { path, sizeBytes,
    sha256 } (YTM's copy under `99 Data Exchange/From YTM/script-reviews/<reviewId>/cards.json`), shotCount, scenes [{ sceneId, shots,
    status: pending | approved | returned | withdrawn, decisionId, decidedAt, decidedOn }], missingImages, status: pending | answered |
    withdrawn, submittedAt, device, requestId }`. A scene's answer is its earliest send. Each owner send writes
    `REVIEW-DECISION-script-<reviewId>-<sendId>.md` (ADR 0066, kind `script`: per scene the commented shots with start, speaker, text
    and comment, the «ок» ids, the unseen ids).
- **Script review owner routes (Web session + active channel; the review must belong to it, else `script_review_not_found` 404):**
  `GET /api/channels/[channelId]/script-reviews` → `{ reviews, waiting }` (`?view=count` → `{ waiting }` from the document only);
  `GET .../[reviewId]` → `{ review, copy: ok | missing | changed, kind, shots, draftStamp, firstUnseenShotId }`, each shot the copy's
  card (`shotId, sceneId, imagePath, seconds, startSeconds, approx, lines, action, note`) plus `frame: ok | missing | changed | none`,
  `contentHash`, `mark` (this computer's `{ verdict: ok | return, comment, updatedAt }` or null), `sent` (the deciding send's shot or
  null), `startLabel` («≈2:24»), `speaker` (first speaker), `textMode: structured | note | none`, `carriedFromVersion` (stage 3; null when
  none); `PUT .../[reviewId]/draft` `{ stamp, marks: [{ shotId, verdict: ok | return | null, comment? }] }` → `{ draftStamp, marks }`;
  `POST .../[reviewId]/send` `{ sceneIds, approve? } | { all: true }` → `{ review, decision }` (each sent shot `{ shotId, verdict,
  comment, contentHash, imageless, start, text }`); `GET .../[reviewId]/shots/[shotId]/image` -- this computer's frame when it is the
  submitted file, to the owner's browser only (403; 404 `script_review_frame_missing`). Codes besides the submit ones:
  `script_review_shot_not_found` 404, `script_review_source_changed` 409, `script_review_image_changed` 409,
  `script_review_image_missing` 409, `script_review_draft_changed` 409, `script_review_scene_already_sent` 409,
  `script_review_scene_not_all_ok` 409, `script_review_nothing_to_send` 409, `script_review_not_pending` 409.
- **Episode link (BL-297, ADR 0082, `docs/roadmap/plans/EPISODE_PAGE_PLAN.md`; Producer 1.48.0).** Optional on three submits, so the
  owner's Медиа → «Эпизоды» view (Web UI only, read-only) can place an item in an episode's row: `producer_image_review_submit` and
  `producer_clip_review_submit` take `episodeId` (the script reviews' pattern, 1-40) **with** `episodeStage` (images `storyboard` = stage
  2 storyboard pages, `design` = stage 4 characters / sets / props; clips `animatic` = stage 3, `animation_test` = stage 6) -- one without
  the other, a bad id or another stage is `validation_failed`; `producer_voice_casting_submit` takes `episodeId` (stage 5). Script reviews
  (stage 1) already carry their `episodeId`; packages (stage 7) carry it in the manifest. Every image, clip and casting in `_list` /
  `_get` gains `episodeId` (and `episodeStage`), null when not given; an image or casting `requestId` replay with another episode is
  `*_request_conflict` (clip submits have no `requestId`). Without the field an item is not on the episode page; every new version (a
  reworked image, a new clip, a new casting round) must carry it again -- nothing is inherited from an earlier version. A channel shows the view once any script review, or any
  image / clip / casting with an `episodeId`, exists.
- **Voice casting tools (BL-296, ADR 0081, `docs/roadmap/plans/VOICE_CASTING_REVIEW_PLAN.md`; Producer 1.47.0).** `producer-only`;
  submit and withdraw are DRAFT; open for an active draft channel. Only the owner picks or returns, in the Web UI.
  - `producer_voice_casting_submit` `{ channelId, character (1-80, one line), testText? (1-4000), note? (1-2000), variants: 2-4 ×
    { audioPath (relative to the channel folder, ≤ 500), label? (1-80), text? (1-4000), note? (1-1000) }, requestId? }` → `{ casting,
    replayed }`. Each file `.mp3` / `.wav` / `.m4a` / `.aac`, ≤ 50 MiB, an audio stream of 1-300 s by ffprobe; size, SHA-256 and
    duration stored (no copy). Errors: `validation_failed`, `CHANNEL_NOT_ACTIVE`, `voice_casting_workspace_unavailable` 409,
    `voice_casting_file_unavailable` 422 (`details.variant` A-D, `details.reason`), `voice_casting_not_audio` 422 (`details.variant`),
    `voice_casting_probe_unavailable` 503, `voice_casting_variant_duplicate` 422 (the same path or the same bytes twice: `details.sameAs`), `voice_casting_duplicate` 409 (the character already
    waits: `details.castingId`), `voice_casting_too_many_pending` 409 (50 per channel), `voice_casting_request_conflict` 409.
  - `producer_voice_casting_list` `{ channelId, status? (pending | picked | returned | withdrawn), character?, limit? (1-200, default
    50) }` → `{ castings, pending }`; `producer_voice_casting_get` `{ channelId, castingId }` → `{ casting }` (`voice_casting_not_found`);
    `producer_voice_casting_withdraw` `{ channelId, castingId }` → `{ casting }` (`voice_casting_not_pending`).
  - A casting: `castingId, channelId, character, round, testText, note, variants [{ variantId (v1…), letter (A…), audioPath, label,
    text, note, sizeBytes, sha256, durationSeconds }], requestId, submittedAt, device, status, pickedVariantId, comment, decidedAt,
    decidedOn, decisionId`. Each owner answer: `REVIEW-DECISION-voice-<castingId>-<decisionId>.md` in the Inbox (kind `voice`).
- **Voice casting owner routes (Web session + active channel; the casting must belong to it, else `voice_casting_not_found` 404):**
  `GET /api/channels/[channelId]/voice-castings` → `{ castings, waiting }` (a pending casting's variants carry `file: ok | missing |
  changed`, others `null`; `?view=count` → `{ waiting }` from the document only); `POST .../[castingId]/decision` `{ action: "pick",
  variantId, comment? } | { action: "return", comment }` → `{ casting }` (`voice_casting_not_pending` 409, `voice_casting_variant_not_found`
  404, `voice_casting_file_missing` / `voice_casting_file_changed` 409 on a pick); `GET .../[castingId]/variants/[variantId]/audio` --
  this computer's file with HTTP Range, to the owner's browser only (403; 404 `voice_casting_file_missing`). The decision route is behind
  the proxy's device mutation gate.

### Owner review of final release packages (BL-257, ADR 0070, `docs/roadmap/plans/PACKAGE_REVIEW_PLAN.md`)

- **Owner routes (Web session + active channel; remote owner session allowed, not in the proxy's Mac-only list):**
  `GET /api/channels/[channelId]/package-reviews` → `{ channelId, required, requiredUpdatedAt, readable, packages: ok | no_workspace |
  workspace_unavailable, items: [{ manifestSha256, manifestPath, video, title, description, languages, slotId, plannedPublishDate,
  durationSeconds, thumbnailPath, state: pending | approved | returned | uploaded, decision, comment, decidedAt, decidedOn, hasVideoSha256,
  otherProblems, reviewChanges }], waiting }`; `reviewChanges` (BL-281 stage 4, ADR 0078; null when the switch is off, the media has a
  standing decision or the package is uploaded): `{ state: "first_review" }` | `{ state: "unavailable", reason, baseline, rows, packaging,
  malformed }` | `{ state: "ready", baseline: { decision, decidedAt }, rows: [{ id, fromSeconds, toSeconds, areas, text, issueIds, mark:
  detected | nothing_detected | uncommented | unchecked, bands }], bands: [{ fromSeconds, toSeconds, kinds, removedSeconds?,
  insertedSeconds?, covered }], packaging: [{ field, mark, texts, detail }], malformed }` -- read from the recorded rows only (pending first; uploaded ones only when decided, the last 10); `PUT …/package-reviews` `{ required: boolean }`
  → the same view; `POST …/package-reviews/decision` `{ manifestSha256, kind: approved | returned, comment? }` (a return needs a comment) →
  `{ decision, view }`; `GET …/package-reviews/video?manifest=<sha256>` and `…/thumbnail?manifest=<sha256>` -- the package's own files
  under `04 Videos/` (real path checked), HTTP Range, to the owner's browser only (this computer, or a remote request through the
  proxy's remote gate); 404 `package_review_file_missing`.
- **Codes:** `package_review_not_found` 404, `package_review_uploaded` 409, `package_review_no_sha256` 422, `package_review_video_missing`
  409, `package_review_video_mismatch` 409 (`details.expected` / `actual`), `package_review_thumbnail_missing` 409,
  `package_review_workspace_unavailable` 409, `validation_failed` 400.
- **Package scan problems (every consumer: weekly plan, automatic upload, `producer_upload_queue_add`, the owner's upload approval,
  `agent_get_publishing_calendar`):** for a channel whose switch is on, a package not uploaded and with no other problem gets
  `owner_review_pending` (no decision for this manifest, or the approved thumbnail file changed) or `owner_review_returned`
  (`params.comment`), so it is `not_ready`. A channel without a review document scans exactly as before; a document that cannot be read
  holds every package (`owner_review_pending`). Stored in the sync family `package_reviews`; each decision carries the document's
  `seq` (the standing decision is the highest `seq`, then `at`). A queued upload the review no longer covers is cancelled by the runner
  before any byte with `errorCode: owner_review_withdrawn`. With the switch off the list's `waiting` is 0. BL-281 (ADR 0078): a
  package in review for an mp4 change is first held by `owner_review_changes_uncommented` / `owner_review_changes_checking` until
  every detected change has an agent entry (the Factory section's changes check); a held package is not in this list or `waiting`,
  and its approve / return answers `package_review_changes_held`.
- No WRITE, research or collection request, media session or job.

## GameDesign MCP endpoint (`POST /api/mcp/gamedesign`, BL-300, ADR 0083)

- **Transport:** as the Producer's endpoint (loopback 403, POST only 405, MCP switch 403 `MCP_CONNECTION_DISABLED`, 401
  `AGENT_TOKEN_REQUIRED` / `AGENT_TOKEN_INVALID` for any token but a `ytom_gd_` one, 503 `AGENT_ENDPOINT_UNAVAILABLE`), re-verified per call.
- **GameDesign API version:** `1.1.0` (BL-300 stage 2: `gamedesign_sfx_get_file` answers `{ jobId, fileName, mimeType, bytes, sha256,
  downloadPath, downloadUrl }` instead of base64 data; 1.0.0 never left its branch). Versioned independently of every other role.
- **Tools:** `gamedesign_sfx_get_status`, `gamedesign_sfx_create_job` (paid; `text`, `durationSeconds?`, `promptInfluence?`, `loop?`,
  `outputFormat?`, `requestId?`, `dryRun?`; no channel or video), `gamedesign_sfx_get_job`, `gamedesign_sfx_get_file`. Any other name is
  `TOOL_NOT_FOUND` (logged).
- **Answers (allowlisted, ADR 0083 §1):** a dry run `{ dryRun, credits, creditsNote?, allowed, refusal: { code, message, details? { limit } }
  | null, used: { todayCredits, monthCredits, activeJobs } }`; a job `{ jobId, requestId, kind, model, text, params { durationSeconds,
  promptInfluence, loop, outputFormat }, status, chars, chargedChars, outputs: [{ fileName, mimeType, bytes, sha256, durationSeconds }],
  error, errorCode, createdAt, finishedAt }` (create: `{ provider, job, replayed? }`; get: `{ job }`). Never other computers, USD,
  absolute paths, the actor or the scope id.
- **Download:** `GET /api/mcp/gamedesign/files/<jobId>` with the same token: 200 raw bytes (`Content-Type`, `Content-Disposition`,
  `X-Content-SHA256`, `no-store`); 400 `validation_failed`, 404 `elevenlabs_job_not_found` (not the role's), 409 `elevenlabs_job_not_done`,
  413 `elevenlabs_file_too_large` (> 4 MiB), 503 `elevenlabs_output_failed` (gone, a link, or outside the role's folder).

## API Route Handlers (selected)

All routes are App Router handlers and require authenticated session user.

### Metadata API

- `POST /api/video-metadata/transcript`
  - body: `{ "videoId": "..." }`
- `POST /api/video-metadata/preview`
  - body: `{ "videoId": "...", "editorialPrompt": "..." }`
- `POST /api/video-metadata/apply`
  - body: `{ "videoId": "...", "finalTitle": "...", "description": "...", "expectedChannelId": "UC...", "dryRun": true|false }`

### Channel translations API (BL-210, ADR 0047)

Every route: a Web session (401) and the active channel (403); `DomainError` → status.

- `GET /api/channels/[channelId]/channel-localizations` — the stored set, the baseline, who saved it and the last apply (local).
- `PUT /api/channels/[channelId]/channel-localizations` — `{ localizations }` replaces the stored set (local; `{}` clears; refused whole with `details.refused`).
- `GET /api/channels/[channelId]/channel-localizations/preview` — reads the channel (`channels.list`, 1 unit) and answers `{ languages: [{ language, status: new | changed | unchanged }], untouched (the own-language entry included when it equals the base text), defaultLanguage: { current }, problems: [default_language_not_set | default_language_mismatch | own_language_in_live | own_language_in_set | empty_set], quota: { writes (0 or 1), writeUnits, readUnits }, ownLanguage, live, setVersion }`; nothing is written.
- `POST /api/channels/[channelId]/channel-localizations/apply` — body `{ setVersion }` (from the preview). The owner's «Применить», the only path to YouTube: the stored set must still be the previewed one (else 409 `localizations_changed`), identity (`assertWriteChannel`), fresh read, refusals before any write (409 `channel_default_language_not_set` when `brandingSettings.channel.defaultLanguage` is not set -- the owner sets it once in YouTube Studio; 409 `default_language_mismatch`; 409 `own_language_in_live` when YouTube lists an own-language translation differing from the base text; `validation_failed`), backup, re-read (`update_failed` if the channel changed), `assertLiveWritesAuthorized`, ONE `channels.update part=localizations` with the full merged map (an own-language entry equal to the base text sent back unchanged), read-back, audit (`channel_localization_events`) → `{ at, ok, languages, writes, backupPath }` or `{ ok: false, failure: read_back_mismatch, detail, ... }`; also `live_writes_disabled`, `WRITE_CHANNEL_MISMATCH`. This writer never writes the channel's `brandingSettings` (owner msg 3350); the branding writer is BL-223's (ADR 0050, below).

### vidIQ API (BL-278 stage 1, ADR 0077, Settings → Cloud APIs → vidIQ)

Web session required on every route; never MCP. No answer carries the key (only `key.hint`, its last 4 characters); a non-domain
failure answers `{ error: "internal_error" }` with a fixed message. The status answer `VidiqStatusView` is `{ key: { state, hint,
status, verifiedAt }, enabled, balance: { type, planName, totalCredits, renewableCredits, maxRenewableCredits, renewableResetsAt,
addOnCredits, maxAddOnCredits, readAt } | null, budget: { monthly, spentInPeriod, remaining, periodStartsAt, periodEndsAt }, ledger:
[20 newest { id, at, caller, tool, argsSha256, statedCost, creditsUsed, outcome, errorCode, jobId, balanceAfter }], overchargedTools:
[tool names blocked by an overcharge, sorted] }`. Reading it (or making a call) first turns `pending` rows older than 15 minutes
into `unknown` (`vidiq_outcome_unknown`, still counted at the stated cost; ADR 0077 amendment 1).

- `GET /api/vidiq` → the status (local data only, no vidIQ call).
- `PUT /api/vidiq/key` (`{ apiKey }`): checked with vidIQ's free `vidiq_balance` first (`vidiq_key_invalid` 422 stores nothing), then
  stored in the device-secret slot `vidiq`; the first save turns the module on. `DELETE /api/vidiq/key`: removes it, turns the module
  off, drops the balance snapshot. **Mac only** (`src/proxy.ts`, `remote_access_mac_only` from another device).
- `PATCH /api/vidiq/settings` (`{ enabled?, monthlyBudgetCredits? }`, budget an integer 0–100 000): `enabled: true` without a key is
  `vidiq_key_missing` (409).
- `POST /api/vidiq/balance`: one free balance read → the status (`vidiq_disabled` 409 when off).
- `POST /api/vidiq/check`: the free `tools/list` → `{ readAt, report: [18 × { tool, state: ok | vidiq_tool_missing |
  vidiq_schema_drift | vidiq_cost_changed | vidiq_annotation_drift }] }`. A failed list is `vidiq_unavailable` with `requestSent:
  false` (nothing is charged).
- `POST /api/vidiq/overcharge-ack` (no body): the owner's acknowledgement; overcharges recorded until now stop blocking their tools
  (the rows stay and count; a later overcharge blocks again). Local only, works with the module off → the status.
- Codes and statuses: `vidiq_disabled`/`vidiq_key_missing`/drift codes/`vidiq_budget_exhausted`/`vidiq_insufficient_credits` 409,
  `vidiq_key_invalid`/`vidiq_args_invalid`/`vidiq_canonical_id_required` 422, `vidiq_tool_not_allowed` 403, `vidiq_job_unknown` 404,
  `vidiq_rate_limited` 429, `vidiq_unavailable` 503, `vidiq_outcome_unknown` 504 (sent, no usable answer),
  `vidiq_answered_error` 502 (sent, vidIQ answered with an HTTP 4xx or a JSON-RPC error), `vidiq_result_too_large` 502,
  `vidiq_max_credits_exceeded` 409 and `vidiq_job_completed` 409 (stage 2).
- **Stage 3 (the Research tab's «vidIQ» sub-tab; Web session, reachable from a phone -- none carries the key):**
  - `GET /api/vidiq/tools` → as `producer_vidiq_tools`.
  - `POST /api/vidiq/preview` (`{ tool, args? }`) → `{ tool, statedCost, cached, fetchedAt | null, runningJob | null }`: the static checks
    (their codes), a cache lookup and the call path's own running-job lookup -- while the same call's job runs (within the TTL),
    `statedCost: 0` and `runningJob` (a repeat joins it free). Nothing is sent to vidIQ and no ledger row is written. `vidiq_disabled`
    while off.
  - `POST /api/vidiq/call` (`{ tool, args?, refresh?, maxCredits? }`, strict: a `caller` field is 400) → the envelope of
    `producer_vidiq_call`, made as caller `owner` under the same budget, cache and ledger.

### Speech API (BL-236, ADR 0057)

- `GET /api/elevenlabs-speech/settings-sync` (the shared limits on this computer: applied, held, conflicts) and `POST
  /api/elevenlabs-speech/settings-sync/resolve` (`{ field, value }`: the owner's pick of a conflicted limit) -- as Gemini's.
- `GET /api/elevenlabs-speech` (`?subscription=1` also reads the account's characters from ElevenLabs) → the ElevenLabs status +
  `jobs` (10 newest); `PUT` / `DELETE /api/elevenlabs-speech/key` (`{ apiKey }`, checked with ElevenLabs before it is stored; answers
  only the last 4 characters); `POST /api/elevenlabs-speech/key/test`; `PUT /api/elevenlabs-speech/settings` (`{ enabled?,
  maxCharsPerJob?, maxCharsPerDay?, maxCharsPerMonth?, maxActiveJobs?, outputFormat? }`). Web session required; never MCP.
- `GET /api/channels/[channelId]/voices` (`?archived=1`), `PATCH /api/channels/[channelId]/voices/[voiceId]` (`{ name }` | `{ archived:
  true }`), `POST /api/channels/[channelId]/voices/[voiceId]/approve` (`{ previewId }`, recorded as the owner's), `GET
  /api/channels/[channelId]/voices/[voiceId]/previews/[previewId]` (the audio). Web session + the ACTIVE channel; a voice of another
  channel is `voice_not_found`.

### Channel branding API (BL-223, ADR 0050)

Every route: a Web session (401) and the active channel (403); `DomainError` → status.

- `GET /api/channels/[channelId]/channel-branding` — the stored draft, who saved it, the last apply and the channel on YouTube now (`channels.list part=snippet,brandingSettings,localizations`, 1 unit: name, avatar, handle, description, keywords, country, default language, trailer, banner URL; `live: null` with `liveUnavailable: <code>` when it cannot be read).
- `PUT /api/channels/[channelId]/channel-branding` — JSON `{ description?, keywords?, keepBanner? }`, or multipart with the field `draft` (that JSON) and the file `banner`; replaces the draft (local; `{}` clears; refused whole with `details.refused`, as the MCP save; a multipart body without `Content-Length` → 411, over 6 MB + framing → 413).
- `GET /api/channels/[channelId]/channel-branding/banner` — the draft's banner image (local; 404 when none).
- `GET /api/channels/[channelId]/channel-branding/preview` — reads the channel (1 unit) and answers `{ fields: [{ field, status: new | changed | unchanged | cleared }], live, banner: { current, next }, quota: { readUnits, writes (0-2), writeUnits }, draftVersion }`; nothing is written. A banner already set by this app from the same draft and still on the channel is `unchanged`.
- `POST /api/channels/[channelId]/channel-branding/apply` — body `{ draftVersion }` (from the preview). The owner's «Применить», the only path to YouTube: the draft (and the stored banner's SHA-256) must still be the previewed one (else 409 `branding_changed`), identity (`assertWriteChannel`), fresh read, nothing different → nothing written, backup (`kind: "channel_branding"`), re-read (`update_failed` if the channel changed), with a banner `assertLiveWritesAuthorized` + `channelBanners.insert`, then `assertLiveWritesAuthorized` + ONE `channels.update part=brandingSettings` (the title and every documented settable field as read, only the draft's changed fields replaced, the banner URL as read unless replaced), read-back (bounded), audit (`channel_branding_events`) → `{ at, ok, fields, writes, backupPath, banner: { sha256, url } | null }` or `{ ok: false, failure: read_back_mismatch, detail, ... }`; 502 `banner_uploaded_not_set` when the banner was uploaded but the update failed (the channel keeps its old banner); 502 `written_unverified` when the update succeeded but the audit or the read-back read then failed (written, not verified; the last result keeps the new banner URL); a failed apply keeps the banner a previous apply recorded; also `live_writes_disabled`, `WRITE_CHANNEL_MISMATCH`.

### Social accounts check API (BL-252, ADR 0068 amendment 2)

- `GET /api/social/meta/check?channelId=` — the identity read of the channel's connected Meta accounts (read-only, no token in the answer): `{ channelId, checkedAt, networks: [{ network: facebook | instagram, ok, problems, missingScopes, stored, live }], ok, problems, missingScopes, scopes, tokenExpiresAt, facebook, instagram }`. `networks` (2026-11-23, additive) has one entry per connected network and alone decides whether that network may post: `token_invalid` / `page_mismatch` appear on every network (one Page token), `instagram_unlinked` / `instagram_mismatch` / `instagram_unreadable` only on Instagram, `scope_missing` on the networks whose own scopes are missing (Instagram also needs the Page's). The top-level `ok` / `problems` / `missingScopes` are the union (`ok` = every connected network passes). `not_found` when the channel has no connected Meta account.
- `POST /api/social/jobs/retry` — body `{ jobId }`, the owner's retry (Web UI only) of a failed job that never sent its publishing call (else `validation_failed`): `{ retried: true }`. Since 2026-11-23 (owner TG 4780) the job is kept with `ownerRetryAt` set and the runner posts it however late but never before its planned time, if the slot is still approved and the network's check and quota pass. The mark is set only while the job is still failed with no publishing call sent (a conditional update; a job the runner took over in between answers `validation_failed`). It is cleared, with the job's `errorCode`, when the retry can no longer be carried out: the network's own identity code, `retry_slot_not_approved`, `retry_blocked`, `retry_expired` (after 48 h); a full 24 h limit keeps it (`errorCode: retry_waiting_quota`).
- `GET /api/social/jobs?channelId=` — this computer's jobs, newest first (at most 50): `{ jobs: [{ jobId, channelId, slotId, video, network, plannedAt, status, remotePostId, publishAttempted, permalink, errorCode, errorMessage, updatedAt, ownerRetryAt }] }`; `ownerRetryAt` is the pending owner retry's time (Unix ms) or null. No token.

### Weekly publishing plan API (BL-225, ADR 0051)

Every route: a Web session (401) and the active channel (403); `DomainError` → status. No MCP path reaches them (AC-WP-05).

- `GET /api/channels/[channelId]/publishing-plans` — `{ plans, waiting }`: the plans newest week first (no slots) and how many
  future, not vetoed slots wait for the owner (the tab's badge).
- `GET /api/channels/[channelId]/publishing-plans/[weekStart]` — `{ plan }` with every slot; 404 `publishing_plan_not_found`.
- `POST /api/channels/[channelId]/publishing-plans/[weekStart]/decisions` — `{ action: approve | revoke | veto | restore, slots:
  [{ slotId, contentHash? }] }` (approve and revoke name the hash shown; since BL-267 every action takes exactly one slot) → `{ plan, decided }`.
- BL-267 (ADR 0073): `POST .../publishing-plans/move` `{ slotId, contentHash, toWeekStart, date, publishAt, dryRun? }` (the owner's
  move, as `producer_publishing_plan_move_slot`); `GET/POST .../publishing-plans/template` (read; the owner's edit `{ template,
  basedOn? }`), `POST .../template/decisions` `{ action: accept | reject, versionId, contentHash }`, `POST .../template/withdraw`;
  `GET .../weekly-build/template`, `POST .../weekly-build/template/start` `{ week? }`, `POST .../weekly-build/template/collect`.
  Refusals: `publishing_plan_changed` 409 (a hash differs; nothing is approved), `publishing_plan_slot_vetoed` 409,
  `publishing_plan_slot_past` 409, `publishing_plan_slot_not_found` 404. Each decision is synced (by, device, at) and audited on
  this computer (`video_edit_audit_events`, video id `plan:<weekStart>:<slotId>`, `publishing_plan.<kind>`).

### Channel sync API (read-only)

- `GET /api/channels` — list locally synchronized channels
- `GET /api/channels/[channelId]/localization-review` — BL-227, read only: `{ videos: [{ video, upload, counts, languages }] }`, the
  videos with a change not rejected and not yet written; `GET .../localization-review/[videoId]` → `{ review }` (one row per
  language with every set's changes, checks, the agent's report and note; `null` when nothing waits).
- `GET|POST /api/channels/[channelId]/localization-requests` — BL-227 stage 2: list the channel's translation requests, or make one
  (`{ videoIds, languages, mode?, fields?, note?, redoOfChangeId? }` -> 201 `{ request }`; a video not synced on the channel:
  `not_found`); `POST .../localization-requests/[requestId]/cancel` (a finished one: `request_not_claimable` 409).
- `POST /api/channels/[channelId]/change-sets/send-together/plan` — BL-198, read only: `{ changeSetIds, videoIds? }` (BL-227) →
  `{ videoCount, changeCount, languageCount, estimatedUnits, conflicts[], untitled[], inFlightBatchId, inFlightCoversSelection }`
  (`untitled`, BL-226: `[{ videoId, videoTitle, language }]`, translations the send would leave without a title)
- `POST /api/channels/[channelId]/change-sets/send-together` — BL-198: `{ changeSetIds, resolutions?: [{ videoId, language,
  changeSetId }], dryRun?, videoIds? (BL-227: only these videos' changes), changeIds? (BL-227: only these changes -- the review screen's approved rows) }` → 201 `{ batchId, changeCount, videoCount, rejectedChangeIds }`. Errors:
  - `send_merge_conflicts` (409, `details.conflicts`);
  - `send_untitled_translations` (409, `details.untitled`, BL-226; also from the one-set send) -- checked before anything is
    rejected or created;
  - `send_already_in_progress` (409, `details.batchId`, `coversSelection`);
  - `send_nothing_to_send`;
  - `live_writes_disabled`.
  The change-set list (`GET .../change-sets`) adds `writtenCount` per set.
- `POST /api/channels/sync` — synchronize a channel (`{ "channelId"?: "UC...", "onlyIfStale"?: true }`; omitted = the
  authenticated account's own channel). BL-197: `onlyIfStale` (the dashboard's automatic sync) answers
  `{ skipped: true, reason: "fresh", channelId, lastSyncedAt }` without YouTube when the channel last read live for the identity has
  an owned copy at most 6 h old
- `GET /api/channels/[channelId]/videos` — list synchronized videos + existing localization languages

### Agent Operations API (Phase 7 slice A)

- `GET /api/agent-operations/capabilities` — same shape/underlying function as the MCP tool
  `agent_get_capabilities` above (see `docs/AGENT_OPERATIONS_INTERFACE.md`). Read-only, gated by
  the same NextAuth session check as every other route in this app; not channel-scoped.

### Agent tokens and market assignments API (Phase 12, `docs/roadmap/plans/PHASE_12_PLAN.md`)

Both are operator-only and require a NextAuth session. The mutating methods are gated by
`src/proxy.ts`.

- `GET /api/agent-tokens` → `{ tokens: [{ tokenId, channelId, label, createdAt }] }` (metadata only).
- `GET /api/channels/{channelId}/worker-actions` (BL-215, ADR 0048) → `{ actions: [{ at, tool, target, detail, outcome, errorCode }] }`:
  that channel's worker log on this device, newest first, at most 100 rows (the Settings → Channels list «Действия воркера»). Read-only.
- Restart when idle (BL-220, ADR 0049; Settings → О программе), signed-in owner only (401), local, mutating methods behind `src/proxy.ts`'s gate:
  - `GET /api/restart-when-idle` → the status (`factory_restart_status`'s shape).
  - `POST /api/restart-when-idle` → `{ request, joined }` (a second request joins the open one); outside the macOS system service `restart_needs_service` (409).
  - `DELETE /api/restart-when-idle` → `{ request }` (status `cancelled`); none open → `not_found` (404).
  - `PUT /api/restart-when-idle/settings` with `{ quietMinutes }` (whole, 1-30) → `{ quietMinutes }`; otherwise `validation_failed` (400).
  - `DELETE /api/restart-when-idle/holds/{holdId}` → `{ hold, released }` (the owner ends any hold); unknown → `not_found` (404).
- Logical paths and the Factory Operator token (BL-129, ADR 0022), all operator-only (session required, 401 otherwise):
  - `GET /api/logical-paths` → `{ paths: [{ name, audience, description, path | null, status: "exists" | "missing" | null, updatedAt | null }] }` (this device's value; `status` is a one-time check of the stored path).
  - `POST /api/logical-paths` with `{ name, audience: "all_agents" | "factory_only", description? }` → `201 { path: { name } }`; `LOGICAL_PATH_ALREADY_EXISTS` (409), invalid name `validation_failed` (400).
  - `DELETE /api/logical-paths` with `{ name }` → `{ path: { name } }` (also removes its values); `LOGICAL_PATH_NOT_FOUND` (404).
  - `PUT /api/logical-paths/value` with `{ name, path | null }` → `{ value: { name, path | null } }`; `null` or blank clears this device's value; `LOGICAL_PATH_VALUE_INVALID` (400) for a path that is not an absolute existing directory outside app-data; `LOGICAL_PATH_NOT_FOUND` (404) for an unknown name.
  - `DELETE /api/factory-agent-token` is a stop switch: like `DELETE /api/agent-tokens` it passes the recovery-mode gate (it is still refused while an export/import/migration holds the operation lock); every other route above stays gated.
  - `GET /api/factory-agent-token` → `{ token: { tokenId, label, createdAt } | null }`; `POST` (body `{ label? }`, strict) → `201 { token: { ..., token } }` with `cache-control: no-store`, the plaintext exactly once; `DELETE` → `{ revoked: n }`. Issuing again revokes the previous token.
- `POST /api/agent-tokens` with `{ channelId, label? }` → `201 { token: { ..., token } }`, with
  `cache-control: no-store`. The plaintext is returned exactly once. It revokes the channel's
  previous token. Errors: `AGENT_TOKEN_CHANNEL_NOT_CONNECTED` (404),
  `AGENT_TOKEN_IDENTITY_MISMATCH` (409).
- `DELETE /api/agent-tokens` with `{ channelId }` → `{ revoked: n }`. Idempotent.
- `POST /api/agent-tokens/import` with `{ channelId, token, label? }` (BL-130, ADR 0024) → `201 { token: { tokenId, channelId, label, createdAt } }`,
  `cache-control: no-store`, never the plaintext. Registers on this device a token issued on another one (new format
  `ytom_ch_<channelId>.<secret>`); same identity checks as issuing; revokes the channel's previous token here; re-importing the active
  token is a no-op. Errors: `AGENT_TOKEN_IMPORT_MALFORMED` (400), `AGENT_TOKEN_IMPORT_LEGACY_FORMAT` (400),
  `AGENT_TOKEN_CHANNEL_MISMATCH` (409), `AGENT_TOKEN_IMPORT_REVOKED` (409), plus the two issue errors. Normal mutation gate (not a stop switch).
- `POST /api/factory-agent-token/import` with `{ token, label? }` (BL-130) → `201 { token: { tokenId, label, createdAt } }`, same rules;
  errors `AGENT_TOKEN_IMPORT_MALFORMED` (400), `AGENT_TOKEN_IMPORT_REVOKED` (409).
- The Producer token (BL-161): `GET/POST/DELETE /api/producer-agent-token` and `POST /api/producer-agent-token/import`, the same contract as the
  factory token's (`DELETE` is a stop switch too). `GET /api/producer-agent-token/calls` → `{ calls: [{ at, tool, channelId | null, channelTitle | null,
  outcome: "ok" | "error", errorCode | null }] }`, the 30 newest of this device (kept 90 days).
- **Shared between devices (BL-160, ADR 0033):** every token issued, imported, rotated or revoked here reaches the owner's other devices through the
  `agent-tokens` sync family (hashes only); a revocation is final everywhere; one active token per channel / role, the newest wins. Disconnecting a
  channel (`POST /api/channel-connections/disconnect`) no longer revokes its token. Import is still accepted.
- `GET /api/market-assignments?recordKind=<research_channel|topic|trend_candidate|discovery_candidate|research_request>`
  → `{ assignments: [{ recordKind, recordId, channelIds }] }`.
- `PUT /api/market-assignments` with `{ recordKind, recordId, channelIds }` replaces that record's
  channel set. Every channel must be connected and the record must exist.

### Draft channels API (BL-287 stages 1–2, ADR 0079)

- `GET /api/draft-channels` → `{ drafts: [{ draftId, title, createdAt, createdVia, createdOn, researchTopicId, state, boundChannelId }] }`
  (active drafts only, oldest first). Web session required.
- `POST /api/draft-channels` with `{ title }` (trimmed, 1–100 characters, one line) → 201 `{ draft }`; `draftId` is
  `ytmdraft-` + 22 base64url characters. `validation_failed` 400.
- `PATCH /api/draft-channels/[draftId]` with `{ title }` → `{ draft }`; an unknown, deleted or bound draft is
  `DRAFT_CHANNEL_NOT_FOUND` 404.
- Any `/api/channels/<draft id>/…` route answers 409 `{ error: "CHANNEL_NOT_BOUND", details: { channelId } }` from the proxy,
  for every method (stage 1 opens no route for drafts); an undecodable channel segment is 400 `invalid_request`. Every YouTube
  write refuses a draft `expectedChannelId` with `CHANNEL_NOT_BOUND` before any network call (`assertWriteChannel`).
- `GET /api/channel-workspaces` (stage 2) lists the active drafts after the connected channels (`{ channelId: <draft id>, path | null,
  updatedAt | null }`); `PUT /api/channel-workspaces` accepts an active draft id (any existing folder, used as it is; the BL-272
  nesting rule counts drafts' folders too, both ways; an unknown, deleted or bound draft is `CHANNEL_WORKSPACE_CHANNEL_NOT_CONNECTED`).
- `POST /api/agent-tokens` / `POST /api/agent-tokens/import` (stage 2) accept an active draft id: no Google identity is read; the token
  (`ytom_ch_<draft id>.<secret>`) is bound to the draft and to its agent user `ytmdraft-user:<draft id>`, which never has a `users` row or
  a Google token. An unknown, malformed, deleted or bound draft is `DRAFT_CHANNEL_NOT_FOUND` (404). `DELETE /api/agent-tokens` revokes as
  for a channel. A draft token verifies only while its draft is active on the computer verifying it.

#### Draft channels for agents (BL-287 stages 2, 3b and 4; Agent API 4.34.0, Producer API 1.42.0, Factory API 1.59.0; additive)

- A draft channel is a channel idea with no YouTube channel (`ytmdraft-` + 22 base64url characters, never `UC…`). Nothing is ever read
  from or written to YouTube for it.
- **Lists.** `factory_list_channels`, `producer_list_channels`: every entry has `bound` (true: a YouTube channel); the owner's active
  drafts follow the connected channels with `bound: false` and their workspace on this computer. Agent `channel_list` (MCP): synced
  channels carry `bound: true`; a draft session lists only its draft (`{ channelId, title, bound: false, workspace }`).
- **Default deny.** A call that names a draft -- a channel worker's draft session, or a draft id in any top-level argument whose name
  ends in `channelId` (`channelId`, `toChannelId`, `expectedChannelId`, …) -- runs only a tool open for drafts on that endpoint; every
  other tool answers `CHANNEL_NOT_BOUND` (`details: { channelId }`) before it runs: no credential, no YouTube call, nothing written. A
  tool whose input schema demands a `UC…` id answers the input validation error instead (also before it runs). Open today:
  - channel worker (draft token): `agent_get_capabilities`, `agent_get_channel_workspace`, `channel_list`, `agent_list_logical_paths`,
    `agent_get_logical_path`; since stage 3b also `agent_storyboard_create` / `_update` / `_get` / `_list` / `_submit` / `_reply` /
    `_attach_render`, `agent_review_changes_check`, `agent_wait` (own draft only: another draft or a real channel is `CHANNEL_NOT_ACTIVE`);
  - Producer: `agent_get_channel_workspace` for an active draft (an unknown, deleted or bound draft id: `CHANNEL_NOT_ACTIVE`); since stage
    3b also `producer_image_review_submit` / `_list` / `_get` / `_withdraw`, `producer_review_changes_check`, `producer_wait`;
  - Factory: since stage 3b `factory_storyboard_create` / `_update` / `_get` / `_list` / `_submit` / `_reply` / `_attach_render`,
    `factory_review_changes_check`, `factory_wait` (`factory_list_channels` takes no channel).
  Since stage 4 also (the remaining production tools; same paid gates as for a channel -- the owner's switch, the key, the per-job /
  day / month limits and the factory limits; no new spend path):
  - Factory: `factory_plan_create` / `_import` / `_update` / `_close` / `_get` / `_list` / `_todo` / `_report` / `_run_stage` / `_rerun` /
    `_clone_group` / `_request_recheck` / `_withdraw_recheck` (not `factory_plan_move`), `factory_gemini_create_job` / `_get_job` /
    `_get_status`, `factory_speech_create_job` / `_get_job` / `_get_status`, `factory_music_create_job`, `factory_sfx_create_job`,
    `factory_voice_list` / `_design` / `_pick` / `_update`, `factory_media_start_session` / `_get_session` / `_stop_session` /
    `_create_job` / `_get_job` / `_cancel_job`, `factory_jobs_list`, `factory_video_create` / `_list` / `_get_cost`,
    `factory_publishing_plan_get` / `_list` / `_save`, `factory_publishing_template_get`;
  - channel worker: the `agent_*` copies of those it has (`agent_plan_*`, `agent_gemini_*`, `agent_speech_*`, `agent_voice_list`,
    `agent_factory_*` sessions and jobs, `agent_jobs_list`, `agent_video_create` / `_list` / `_get_cost`, `agent_publishing_plan_get` /
    `_list` / `_save`, `agent_publishing_template_get`) and `agent_list_generation_plans` / `agent_get_generation_plan`;
  - Producer: `producer_clip_review_submit` / `_list` / `_get` / `_withdraw`, `producer_publishing_plan_get` / `_list`,
    `producer_week_template_get` / `_propose`, and the per-channel `agent_list_generation_plans` / `agent_get_generation_plan`.
  Still closed for a draft: `factory_plan_move` (both ways: a draft destination `channelId` is refused by the gate, a draft's plan as
  the source -- named only by `planId` -- by the plans core itself, `CHANNEL_NOT_BOUND` `details: { channelId: <the draft> }`, also with
  `checkOnly`; review fix 1), `factory_publishing_coverage` / `agent_publishing_coverage`, `factory_release_recode` /
  `_folder_rename`, `factory_media_test_runtime`, `producer_publishing_plan_move_slot`, the older owner-approved
  `agent_request_media_session` / `agent_create_media_job` path, and every upload, queue, metadata, thumbnail, captions, playlist,
  calendar, live, channel translation / branding and vidIQ tool. On the Factory and Producer endpoints an open tool naming a deleted,
  bound or unknown draft answers `CHANNEL_NOT_ACTIVE` before it runs. The input and output shapes of every tool are unchanged; only
  which channel ids they accept.
- **Production on a draft (stage 4).** Video numbers (`factory_video_create`) are reserved for the draft like for a channel (`V1`, …;
  the factory makes the `MMDD Vn` folder in the draft's workspace); outputs of Gemini / ElevenLabs / GPU jobs and voice previews go to
  the draft's `99 Data Exchange/From YTM/` and are registered as the draft's assets like a channel's (`assetId` set; since the review
  fixes, schema 134 -- before, a draft's job answered `assetId: null` with an error note); costs, clip reviews, generation plans (music) and the weekly plan / week template work as
  for a channel and sync to the other computer. A draft's weekly plan and week template are drafts only: nothing is ever dated on
  YouTube for them (no upload exists; a move's YouTube side answers `CHANNEL_NOT_BOUND`); the owner decides them in the Web UI
  (Контент → План, the only Content tab shown for a draft).
- **Reviews on a draft (stage 3b).** An open tool takes an **active** draft of this computer (an unknown, deleted or bound draft id: the
  module's own "not connected here" answer -- `CHANNEL_NOT_ACTIVE` for image review, `storyboard_channel_unavailable` for storyboards).
  A draft's release package is the same manifest in its workspace (`04 Videos/<MM Month>/<MMDD Vn>/Vn_release.json`, `channelId` = the
  draft id; another id is `other_channel`). On a draft: the owner's package review is **always on** (a package with no other problem
  is `owner_review_pending` until he approves its video; `owner_review_returned` after a return); the package checks that need a
  YouTube channel's settings do not apply (`no_channel_baseline`, `language_differs`, `audio_language_differs`, and the captions
  reason `channel_disabled`) -- every other check is unchanged. The owner's decisions (package, image, storyboard) reach the Producer's
  Inbox as the usual `REVIEW-DECISION-…` files naming the draft id, on either computer (the review documents of active drafts sync like
  a channel's). The Inbox folder's root is the one parent of the connected channels' folders; the drafts' folders give it only when no
  connected channel has a folder on that computer (review fix 5). Nothing is uploaded for a draft: the upload, queue, publishing and calendar tools stay closed.
- **Credentials.** A draft session runs under `ytmdraft-user:<draft id>`; every credential lookup for it fails, so even a tool opened by
  mistake could not reach YouTube. A draft token cannot act for another draft or a real channel (`CHANNEL_NOT_ACTIVE`).

#### Producer-created draft channels (BL-290, Producer API 1.43.0, ADR 0079 Amendment 1; additive)

`docs/roadmap/plans/PRODUCER_DRAFT_CREATE_PLAN.md` §4. Producer endpoint only (`producer-only`): the channel endpoint (a real channel's
token and a draft token) and the Factory endpoint answer the MCP layer's "tool not found"; there is no CLI command and no Web route.
Permission `DRAFT_CHANNEL_CREATE`. Both tools pass the device mutation gate (`operation_lock_held`, `device_in_recovery_mode`) and run one
at a time per server process. A session the route did not wire them for answers `target_unavailable` (the other tools are unchanged).

- **`producer_draft_channel_create`** `{ workspace, title, language? }` (strict; plain strings at the MCP layer -- every value is checked by
  the tool, so a bad value is its own code, not the transport's `INVALID_PARAMS`). `workspace`: an absolute, normalized path (no `..`), at
  most 4096 characters, of an EXISTING folder directly in the YouTube root (the one parent of the connected channels' folders on this
  computer), not a symlink, not `00 YT Producer` and not starting with `00 `, `99 ` or `!`, not inside, equal to or around any folder
  stored here for a YouTube channel (connected or not) or another active draft. `title`: 1-100 characters, one line. `language`: a BCP-47
  tag (`^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$`, at most 35), stored and shown only -- never sent to YouTube, never a default language at bind.
  → `{ draftId, title, language: string | null, workspace (real path), created, createdAt, createdBy: "owner" | "producer", bound: false,
  tokenFile: { path, state: "written" | "present" | "missing" | "stale" }, next? }`. It creates the draft (record `createdBy: "producer"`,
  `createdVia: "mcp"`, `createdOn` = this host, `workspaceFolder` = the folder's name), sets the folder on this computer, issues the draft's
  channel key (`ytom_ch_<draftId>.…`, label `Producer`, bound to `ytmdraft-user:<draftId>` -- the same key an owner-issued draft key is)
  and writes it to `<home>/.config/yt-factory/tokens/<folder name>.token` (one line, mode 0600, folder 0700 when created; a new file by
  exclusive link, never over another file). Idempotent: the same folder (by real path; or, for a Producer-made draft with no folder here,
  by folder name) returns that draft with `created: false`, title and language unchanged, and never issues a second key -- `present` when
  the file holds its active key; `missing` / `stale` (with `next`: call `producer_draft_channel_rotate_key`) when the draft has an active
  key used elsewhere, or was created on another computer; `written` when it had no active key and was created here. At most 10 active
  Producer-created drafts (`DRAFT_CHANNEL_LIMIT`; the owner's drafts and a found draft do not count). An active draft with the same title
  (trimmed, any case) and no folder match is `DRAFT_CHANNEL_TITLE_TAKEN { draftId }`.
- **`producer_draft_channel_rotate_key`** `{ draftId }` (strict) → `{ draftId, workspace, tokenFile: { path, state: "written" }, rotatedAt,
  revokedPrevious }`: any active draft whose folder is set on this computer (the owner's included) gets a new key, written over its token
  file; the previous key is revoked everywhere at once. A `UC…` id or an unknown, deleted, bound or malformed draft id is
  `DRAFT_CHANNEL_NOT_FOUND` (a malformed id is not echoed), with no key work; no folder here is `DRAFT_CREATE_INCOMPLETE { step: workspace }`.
- **Token file contract.** The file at the path is replaced only when it is "ours": a regular file (not a symlink), at most 200 bytes,
  whose trimmed content hashes to a key row of this same draft (active or revoked) or of another draft whose record is deleted or bound
  (a leftover; never reported as this draft's key); it is checked again right before the replace. Anything else is
  `DRAFT_TOKEN_FILE_CONFLICT`, left byte-identical and never read into an answer. The folder name may not be `producer`, `operator` or `hub` (any case; the role keys live
  in the same folder), start with `.`, hold a control character or exceed 200 UTF-8 bytes (`DRAFT_TOKEN_FILE_NAME_INVALID`). An unsafe
  token folder (a symlink, not a folder, another user's, or open to the group or others -- wider than 0700, refused and never
  tightened) is `DRAFT_TOKEN_DIR_UNSAFE`. A refusal writes nothing, not even the token folder. A failed write is
  `DRAFT_TOKEN_FILE_WRITE_FAILED { draftId, errno }` (the fs code only) and the key just issued is revoked.
- **Errors** (`details` in parentheses): `validation_failed`, `DRAFT_WORKSPACE_PATH_INVALID (reason)`, `DRAFT_WORKSPACE_OUTSIDE_ROOT`,
  `DRAFT_WORKSPACE_ROOT_UNKNOWN`, `DRAFT_WORKSPACE_RESERVED`, `CHANNEL_WORKSPACE_NESTED (otherChannelId)`, `DRAFT_CHANNEL_TITLE_TAKEN
  (draftId)`, `DRAFT_CHANNEL_LIMIT (limit)`, `DRAFT_TOKEN_DIR_UNSAFE`, `DRAFT_TOKEN_FILE_NAME_INVALID`, `DRAFT_TOKEN_FILE_CONFLICT`,
  `DRAFT_TOKEN_FILE_WRITE_FAILED (draftId, errno)`, `DRAFT_CREATE_INCOMPLETE (draftId, step: registry | workspace -- call again)`,
  `DRAFT_CHANNEL_NOT_FOUND`, `operation_lock_held`, `device_in_recovery_mode`, `target_unavailable`. An unexpected failure is
  `internal_error` with a fixed message (no path, no file content).
- **Never the key.** No answer, error, call-log row, registry record or console line carries the key. The Producer call log row has
  `target` = the draft id (only a well-formed id from the answer or the refusal) and, for an answer, `details` `{ workspace, tokenPath,
  created?, tokenState }` (paths over the 500-character detail are reduced to `{ workspaceFolder, tokenFile, …, pathsShortened: true }`).
- **Never the owner's.** Neither tool binds, deletes, renames or opens a draft, touches a real channel's key or folder, or reaches YouTube.

#### Competitor thumbnail export (BL-292, Producer API 1.44.0, ADR 0019 amendment BL-292; additive)

`docs/roadmap/plans/COMPETITOR_THUMBNAILS_PLAN.md`. Producer endpoint only (`producer-only`), permission `RESEARCH_EXPORT`. Passes the
device mutation gate; a session not wired for it answers `target_unavailable`.

- **`producer_competitor_thumbnails_export`** `{ channelId, days?=90 (1..365), limit?=50 (1..200), shortsOnly?=false, longOnly?=false,
  sort?="views" ("views" | "publishedAt"), includeOwnChannel?=false, watchlistChannelIds? (1..200), formats?=["csv"] }` (strict; no path or
  file name) → `{ generatedAt, exportsDir, index: [{ format, path, rows, bytes, expiresAt }], images: { written, failed }, items: [{ number,
  videoId, channelId, ownChannel, fileName, status: "written" | "failed", error }], watchlistChannels: { exported }, expiresAt, retentionNote }`.
  The channel must be connected here (`CHANNEL_NOT_ACTIVE`; a draft id is `CHANNEL_NOT_BOUND`); the export runs in the channel's agent scope,
  so only the watchlist channels assigned to it are read (`RESEARCH_CHANNEL_NOT_AVAILABLE` for a named one it cannot see, before any write).
- **Selection** from stored data only (no Data API call): one row per competitor video (views and `observedAt` from its newest snapshot;
  title, publish date and duration from the newest row that has them), published within `days`; `shortsOnly` / `longOnly` by the stored
  duration (≤ 180 s short; unknown duration left out by either; both together `validation_failed`); `sort` views (most first, unknown last,
  ties by videoId) or publishedAt (newest first); `limit` after sorting. With `includeOwnChannel` our public synced videos follow, by the
  same rules and up to `limit`. Numbers run 1..N in that order.
- **Images** through the read gateway (`thumbnail-images.ts`, Data API reads toggle): `https://i.ytimg.com/vi/<videoId>/maxresdefault.jpg`,
  else `hqdefault.jpg`; no redirects, 15 s per request, at most 2 MB, JPEG or WEBP signature, 4 at once. A stored id that is not
  `^[A-Za-z0-9_-]{11}$` is never fetched. One failed image is that item's `error`: `invalid_video_id`, `not_found`, `not_an_image`,
  `too_large`, `timeout`, `network_error`, `reads_disabled`, `write_failed`, `ledger_failed`.
- **Files**, flat in `<workspace>/99 Data Exchange/From YTM/`: `competitor-thumbnails-<UTC>-<rand>-<NNN>-<videoId>.jpg|webp` and
  `competitor-thumbnails-<UTC>-<rand>-index.csv|json`. Index columns: `number, fileName, videoId, channel, channelId, ownChannel, title,
  publishedAt, observedAt, views, durationSeconds, outlierRatio, imageVariant, imageStatus, error` (CSV formula guard on `title` and
  `channel`). `outlierRatio` = our own video's views ÷ the median views of our videos in the selection (≥ 3 known), 2 decimals; always empty
  for competitor rows (`minRatio` and `sort: "ratio"` are refused with `competitor_ratio_not_available`: plan D6, YouTube policy III.E.4.h).
- **Retention.** Every file is recorded in `workspace_export_files` (datasets `competitor_thumbnail_image` / `competitor_thumbnail_index`,
  formats `jpg` / `webp` / `csv` / `json`) before it is written; the research export sweep deletes it at `expiresAt`: a competitor image 30
  days after the oldest observation it took a value from (a non-API row counts as observed at export time), the index with its earliest
  competitor row; our own images (and an own-only index) never expire.
- **Errors:** `CHANNEL_NOT_ACTIVE`, `CHANNEL_NOT_BOUND`, `RESEARCH_EXPORT_WORKSPACE_NOT_CONFIGURED`, `RESEARCH_EXPORT_WORKSPACE_UNAVAILABLE`,
  `RESEARCH_EXPORT_WRITE_FAILED` (the index could not be written: every file of the call is removed), `RESEARCH_CHANNEL_NOT_AVAILABLE`,
  `data_api_reads_disabled` (nothing written), `competitor_ratio_not_available`, `validation_failed`, `operation_lock_held`,
  `device_in_recovery_mode`, `target_unavailable`.

### Channel Workspaces API (Phase 11, `docs/roadmap/plans/PHASE_11_PLAN.md`)

- `GET /api/channel-workspaces` → `{ workspaces: [{ channelId, path | null, updatedAt | null }] }`.
  Returns one entry per connected channel, for this device only.
- `PUT /api/channel-workspaces` with `{ channelId, path | null }` → `{ workspace: { configured,
  path? } }`. This is the only setter anywhere. `null` or blank clears the value.
  - The channel must be connected (`CHANNEL_WORKSPACE_CHANNEL_NOT_CONNECTED`, 404).
  - The path must be absolute, exist, be a directory, and not overlap app-data
    (`CHANNEL_WORKSPACE_PATH_INVALID`, 400).
  - It must not be inside, equal to or around another connected channel's folder on this device
    (`CHANNEL_WORKSPACE_NESTED`, 409; BL-272, ADR 0076 §3).
  - Gated by the `proxy.ts` mutation gate.
- Both require a NextAuth session. They are not active-channel-scoped: the Settings → Channels
  card manages every connected channel.

### Agent proposals API (BL-163, FO-REQ-0014 §C, `docs/roadmap/plans/WATCHLIST_HYGIENE_PROPOSALS_PLAN.md`)

Web UI only: no MCP tool, CLI command or agent-operations code reaches these (`src/lib/agent-proposals/agent-proposal-approval-inventory.test.ts`).

- `GET /api/agent-proposals?view=pending|decided` → `{ proposals, pendingCount }` -- every source (Producer and system); pending (at most 500)
  or the 200 newest decided ones still kept; each proposal as on the Producer side plus `channelTitle`, `targetLabel` (the entry's handle
  while it is on the watchlist), `targetLatestUploadPublishedAt` (the entry's current newest upload, read live from the watchlist; never
  stored on the proposal) and `decidedBy` (the approving session user). `pendingCount` is a SQL count. A read: it deletes nothing.
- `POST /api/agent-proposals/[proposalId]/approve` (no body) → `{ proposal }`: claims it atomically (`pending -> applied`), then makes the change
  through the same services the UI uses (watchlist add, our-channel links, pause/resume, delete; `createHypothesis` with `createdVia: "mcp"`,
  `createdBy: "producer"`). A change that cannot be made leaves it `failed` with `applyError` (HTTP 200), never retried. `AGENT_PROPOSAL_NOT_PENDING`
  (409) once decided, `AGENT_PROPOSAL_NOT_FOUND` (404), `AGENT_PROPOSAL_CHANNEL_NOT_ACTIVE` (409, the proposal stays pending) for a hypothesis
  whose channel is not the session's active channel (also when it stops being active during the approval), `AGENT_PROPOSAL_NOT_APPLICABLE`
  (409, stays pending) for an add whose channel is no longer connected. Approve and reject also delete decided proposals that are done or
  past 90 days.
- `POST /api/agent-proposals/[proposalId]/reject` `{ comment }` (required, 1-2000 after trimming) → `{ proposal }`; nothing else changes.
- `GET /api/market-intelligence/summary` `pending.agentProposals` counts the pending ones into `pending.total` (the Research inbox badge).

### Market Intelligence API (Phase 9 slices 1-4/9A-9E/9G — previously undocumented here, per `AGENTS.md` §H)

All routes are global (not scoped to one owned channel) -- the research watchlist tracks channels
the operator does not necessarily own (`docs/ARCHITECTURE.md` §18).

- `GET /api/market-intelligence/channels` — list the watchlist; `POST` — add a channel (`{ channelId, handleOrUrl?, reason }`)
- `GET /api/market-intelligence/channels/[channelId]` — one watchlist entry + its evidence history (Phase 13: another channel's API-sourced rows -- `youtube.channels.list`/`youtube.videos.list`/`youtube.videos.batchGetStats` snapshots and "Fetch public snapshot" evidence -- only within the last 30 days, YouTube API Developer Policies III.E.4.d; operator-entered rows of any age); `DELETE` — remove it (cascade-deletes its evidence/snapshots)
- `GET /api/market-intelligence/channels/[channelId]/evidence` — the recorded observations for the channel (Phase 13: API-sourced rows only within the last 30 days, operator-entered rows at any age); `POST` — record one manually (`{ observation, source, confidence? }`; `source` is free text but must not be one of the strings the API collection stamps itself, `youtube.channels.list` / `youtube.videos.list` / `youtube.videos.batchGetStats` — `validation_failed`)
- `POST /api/market-intelligence/channels/[channelId]/fetch-public-snapshot` — the one slice-3 action making a real `channels.list` call; records a free-text evidence row
- `POST /api/market-intelligence/collect-if-stale` (Phase 9 slice 9B) — repeatable, budget-aware auto-refresh: every watchlisted channel stale by >24h gets a channel snapshot + up to 50 newest video snapshots, gated by the operator-set daily unit budget (`marketIntelligenceDailyQuotaBudgetUnits`, Settings tab); triggered once per dashboard mount (chained after the two Phase 8 analytics calls), real mutation, gated by `src/proxy.ts` like `analytics/auto-collect`; no request body
- `POST /api/market-intelligence/channels/[channelId]/pause` `{ paused: boolean }` → `{ channel }` (BL-163, FO-REQ-0014 §A): the owner pauses (reason `owner`) or resumes a watchlist entry; a paused entry is never collected. Only a state change is written (a paused entry keeps its first reason; resuming stamps `resumedAt`, after which the detector does not pause it again for the same silence). `RESEARCH_CHANNEL_NOT_AVAILABLE` (404) for an entry not on the watchlist.
- `GET/POST /api/market-intelligence/inactivity` `{ inactiveAfterMonths: 1..60 }` (BL-163): "inactive after N months without uploads", default 6. An entry whose newest stored upload (`MAX(published_at)` of its retained video snapshots) is older is paused (reason `inactive`) with one pending system proposal `watchlist.delete`, evaluated at the start and end of every collection pass. FO-REQ-0015 items 4/6: `query_market_intelligence`'s video rows carry `durationSeconds` / `liveBroadcastContent` (the video's newest values read with `videos.list` within the last 30 days, null when none) and `thumbnailUrl` (YouTube's own URL, built from the id); `channel_video_list` (also as `fields`) and `agent_get_video_context`'s `metadata` carry the own video's stored `durationSeconds` and `liveBroadcastContent`. Every watchlist read (these routes, `watchlist-table`, `query_competitors`, `query_market_overview`, `query_market_intelligence`'s channel record) carries `latestUploadPublishedAt` (raw, null when unknown), `inactive`, `pausedAt`, `pausedReason`; `watchlist-table`'s `status` is `paused` for a paused entry (not a warning). The system proposal stores N, never the upload date. The setting is per computer (RISK-121).
- `GET/POST /api/market-intelligence/collection-depth` and `GET/POST /api/market-intelligence/channels/[channelId]/collection-depth` (operator request 2026-10-04) — the global default and a watchlist entry's override of the competitor collection depth (`maxVideosPerChannel` integer 1..2000 or null, `publishedAfter` `YYYY-MM-DD` or null; null = default / unset = 50 videos, no date), plus (per channel) `collectionProgress` (videos stored, complete, estimated first-collection units). Session only, like the other watchlist routes; Web UI only, no MCP/CLI write contract. MCP read side: `query_market_overview` per-channel `collection`, `query_market_intelligence` `collectionProgress`, data-quality flag `feed_fallback_used`.
- `GET /api/market-intelligence/discover` (Phase 13 slice 13.4) — today's `search.list` usage against its own bucket (`{ searchesUsedToday, dailyLimit: 100, quotaDayStartedAt }`, the quota day starting at midnight Pacific)
- `POST /api/market-intelligence/discover` (Phase 9 slice 9C; quota revised in Phase 13 slice 13.4) — `{ query }`; one `search.list` call (1 unit from its own bucket of 100 calls a day, refused when that bucket is used up; it does not draw on the collection budget), only ever called from an explicit Research-tab UI click, never automatic; upserts discovery candidates (dedup against the watchlist and existing candidates)
- `GET /api/market-intelligence/discovery-candidates` — list all discovery candidates, newest `lastSeenAt` first (Phase 13: a candidate not seen for over 30 days is hidden while `"new"`, or returned with `title: ""`/`reasonDiscovered: null` once the operator has decided on it; rediscovery refreshes `lastSeenAt`, `title` and `reasonDiscovered`)
- `GET /api/market-intelligence/music-chart?region=XX` (Phase 13 slice 13.9) — the current YouTube Music chart for one region of the fixed `MUSIC_CHART_REGIONS` list (anything else is `validation_failed`); 1 unit per region per 30 minutes (in-memory cache), never persisted
- `GET /api/market-intelligence/topics/[topicId]/wikipedia` (Phase 13 slice 13.8) — the topic's linked Wikipedia articles and their 30-day pageview sums; `POST` — link one (`{ article, project? }`, an article title or a `*.wikipedia.org/wiki/...` link)
- `DELETE /api/market-intelligence/topics/[topicId]/wikipedia/[linkId]` — unlink one article from that topic (and only that topic)
- `PATCH /api/market-intelligence/discovery-candidates/[channelId]` — `{ status: "watching" | "ignored" | "archived" }` (never `"promoted"`, which has its own route below)
- `POST /api/market-intelligence/discovery-candidates/[channelId]/promote` — `{ reason }`; adds the candidate to the watchlist and marks it `"promoted"`
- `GET /api/market-intelligence/topics` (Phase 9 slice 9E, part A) — list topics; `POST` — create one (`{ name }`, rejects a normalized-comparison duplicate)
- `DELETE /api/market-intelligence/topics/[topicId]` — removes a topic, cascades its own assignments, detaches (never deletes) any trend candidate tagged with it
- `GET /api/market-intelligence/topics/[topicId]/assignments` — assignments for a topic; `POST` — assign a subject (`{ subjectType: "channel" | "video", subjectId }`; a channel subject must already be on the watchlist, a video subject id is only format-checked)
- `DELETE /api/market-intelligence/topic-assignments/[assignmentId]` — removes one assignment
- `GET /api/market-intelligence/trend-candidates` (Phase 9 slice 9E, part B; `GET` switched to `listTrendCandidatesWithFreshness` in slice 9H part A) — list trend candidates, each paired with a `freshness: "fresh" | "needs_attention"` label (`TREND_EVIDENCE_FRESH_WINDOW_DAYS` = 30, a UI-only addition — the underlying `marketTrendCandidateSchema`/`agent_list_market_records` MCP contract is unchanged); `POST` — create one (`{ title, description?, topicId?, initialEvidence: { evidenceType, referenceId?, description } }`; always starts at status `"emerging"`; creation is rejected without `initialEvidence`, spec §14; a discriminated union on `evidenceType` requires `referenceId` to be a real YouTube channel id for `supporting_channel` / a real video id for `supporting_video`, absent for `signal` — never a free-typed title, `AGENTS.md` §F)
- `PATCH /api/market-intelligence/trend-candidates/[trendCandidateId]` — `{ status, reason }`; changes lifecycle status, writing `reason` as a `"signal"` evidence row in the same action (a status can never move without a corresponding evidence trail)
- `GET /api/market-intelligence/trend-candidates/[trendCandidateId]/evidence` (`GET` switched to `getTrendEvidenceSummary` in slice 9H part A) — evidence for the trend candidate, newest-first, plus `independentChannelCount` (distinct `referenceId`s among `supporting_channel` rows) — the core's own `getTrendEvidence` action (renamed from `listTrendEvidence`, no MCP/CLI caller) keeps its own ascending order unchanged; `POST` — record one (`{ evidenceType, referenceId?, description }`, same per-type `referenceId` shape as above) without changing status
- `GET /api/market-intelligence/channels/[channelId]/intelligence-summary` (Phase 9 slice 9H, part A) — `getChannelIntelligenceSummary`: `getWatchlistEntryContext`'s own fields (minus `videoSnapshots`, see below) plus `subscriberVelocity`/`uploadCadence` (`FieldVelocity`, 7-day window -- **Phase 13 (III.E.4.h): values derived from another channel's API data are withheld.** Phase 13 returns `{ value: null, basis: "withheld_by_policy" }` for both), `recentBreakoutVideos` (always empty in Phase 13; the pre-13 leave-one-out baseline is described in `docs/ARCHITECTURE.md` §18), `emergingChannel` (an assessment whose reason cites the policy), `latestSnapshotPerVideo` (one row per video, not the full append-only series), and a `methodology` object with the named constants driving all of the above (so the UI never hardcodes a copy that could drift)
- `GET /api/market-intelligence/channels/[channelId]/videos/[videoId]/snapshot-history` (Phase 9 slice 9H, part A) — one video's own full snapshot series, filtered server-side before returning — the bounded drill-down `intelligence-summary` deliberately omits (RISK-78, `docs/TECHNICAL_DEBT.md`)
- `GET /api/market-intelligence/overview` (Phase 9 slice 9H, part B) — `getMarketOverview`: aggregates across the whole watchlist — `newDiscoveries` (`status: "new"` discovery candidates), `breakoutVideos`/`emergingChannels` (one `getChannelIntelligenceSummary` call per watchlisted channel, tagged `channelId` and filtered to `isBreakout`/`isEmerging` -- always empty in Phase 13, because those values are withheld, III.E.4.h), `trendCandidates` (direct passthrough of `listTrendCandidatesWithFreshness`), `collectionWarnings` (a channel appears only for `stale_observation`/`quota_limited`/`missing_snapshot` — never the full `DataQualityFlag` set, `hidden_subscriber_count` is deliberately excluded — or a `"failed"` latest collection run, or `neverObserved: true` for a channel with zero snapshots and no successful collection run ever -- Phase 13: expired API snapshots alone do not make a channel "never observed"). Web UI only, no MCP/CLI contract
- `GET /api/market-intelligence/videos-overview` (Phase 9 slice 9H, part C) — `getMarketVideosOverview`: per-video aggregation across the whole watchlist — `title`/`publishedAt`/`viewCount`/`observedAt` (the video's latest known snapshot; `title` is `null` for a pre-migration snapshot), `velocity` (`FieldVelocity`; Phase 13: always `{ value: null, basis: "withheld_by_policy" }`, III.E.4.h), `breakout` (Phase 13: always `null`), `topics` (`{topicId, name}[]`, resolved via one `listTopics()` call plus one new bulk `db.ts` read, `listMarketTopicAssignmentsBySubjectType("video")` — never one call per video). Web UI only, no MCP/CLI contract of its own
- `GET /api/market-intelligence/research-requests` (Phase 9 slice 9G, part B) — list all agent-created research requests, for the Web UI's own review queue
- `POST /api/market-intelligence/research-requests/[requestId]/approve` — no request body; the ONLY way a request moves `pending -> approved` (verified mechanically, see `docs/ARCHITECTURE.md` §18) — uses the approving human's own session credentials for the one real `search.list` call this triggers; records `status: "executed"` + `candidatesFound`/`candidatesNew` on success, `status: "execution_failed"` + `executionError` on failure (never reverts the approval itself)
- `POST /api/market-intelligence/research-requests/[requestId]/reject` — `{ reason }`; the ONLY way a request moves `pending -> rejected`

### Decision & Experiment Engine API (Phase 10 slices 1-4, `docs/roadmap/plans/PHASE_10_SLICE_{1,3,4}_PLAN.md`)

All routes are global (not nested under `/api/channels/[channelId]/...`) — a hypothesis is only
*sometimes* channel-scoped (`channelId` nullable; a "new channel concept" hypothesis has none),
mirroring Market Intelligence's own global routing shape (`docs/ARCHITECTURE.md` §19). Every
route checks the caller's active channel (`channelAccess.assertActiveChannel`) whenever the
resource it resolves to has a non-null `channelId` — including reads, not only creation.

- `GET /api/decision-engine/hypotheses` — list hypotheses, narrowed to the session's active channel for channel-scoped rows, always including channel-less ones; `POST` — create one (`{ channelId?, statement, evidenceNotes }`)
- `GET /api/decision-engine/hypotheses/[hypothesisId]` — one hypothesis
- `GET /api/decision-engine/hypotheses/[hypothesisId]/experiments` — experiments for a hypothesis; `POST` — create one (`{ treatment, controlBaseline, successCriteria, stoppingCriteria, startConditions?, plannedDuration?, sampleCoverageConstraints?, budgetEstimate?, responsible }`; always starts at status `"proposed"`)
- `GET /api/decision-engine/experiments/[experimentId]` — one experiment
- `POST /api/decision-engine/experiments/[experimentId]/transition` — `{ targetStatus }`; the ONLY way `status`/`approvedBy`/`approvedAt` change, via one atomic `UPDATE ... WHERE status IN (<valid predecessors>) ... RETURNING` (`EXPERIMENT_INVALID_TRANSITION` if the row's real current status no longer allows it — including a losing concurrent race); `approvedBy` is server-stamped from the session, never accepted in the request body
- `GET /api/decision-engine/experiments/[experimentId]/outcomes` — outcomes for an experiment, newest-first (append-only, no update/delete route exists); `POST` — record one (`{ outcomeData, dataQualityLimitations?, criteriaMet: "met" | "not_met" | "inconclusive", lessonsLearned? }`; rejected with `EXPERIMENT_NOT_OBSERVABLE` unless the experiment's status is `running`/`concluded`/`abandoned`)
- `GET /api/decision-engine/hypotheses/[hypothesisId]/evidence` — structured evidence references for a hypothesis, newest-first (append-only, no update/delete route exists); `POST` — add one (`{ reference: EvidenceReference, note? }`, Phase 10 slice 3, `docs/roadmap/plans/PHASE_10_SLICE_3_PLAN.md`) — `reference` is a discriminated union (`phase8_metric`/`phase9_channel_snapshot`/`phase9_video_snapshot`/`phase9_trend_candidate`), validated against the real Phase 8/9 row before insert (`validation_failed` if it doesn't exist); the route file (not `decision-engine`'s own module) is the only place that constructs the real resolver against `analyticsCore`/`marketIntelligenceCore` (`src/app/api/decision-engine/evidence-reference-resolver.ts`)
- `POST /api/decision-engine/hypotheses/generate` — AI-generated hypothesis draft, preview only, persists nothing (Phase 10 slice 4, `docs/roadmap/plans/PHASE_10_SLICE_4_PLAN.md`) — `{ channelId?, notes, evidenceReferences?: EvidenceReference[], connectionId? }` → `{ draft: { statement, rationale, providerName, connectionId, evidenceReferences } }`; `connectionId` omitted uses the mock provider; `proxy.ts`-exempt (read-only with respect to local persistence, same classification as `/ai-localization/generate`)
- `POST /api/decision-engine/hypotheses/generate/save` — persists a (possibly human-edited) generated draft: creates the hypothesis, attaches every evidence reference (re-validated, never trusted from the `generate` call), and records one `hypothesis_generation_provenance` row — `{ channelId?, finalStatement, evidenceNotes, evidenceReferences?, generatedStatement, rationale?, providerName, connectionId?, modelId? }` → `{ hypothesis: Hypothesis }`; NOT `proxy.ts`-exempt, a real mutation like the plain `POST /hypotheses` route
- `PUT /api/decision-engine/experiments/[experimentId]/change-set` — attach or detach the Change Set this (localization-type) experiment will execute (Phase 10 slice 5, `docs/roadmap/plans/PHASE_10_SLICE_5_PLAN.md`) — `{ changeSetId: string | null }` → `{ experiment: Experiment }`; only legal in status `proposed`/`approved`, and only while no fresh execution claim is held; attaching validates the Change Set actually exists for the hypothesis's own channel (`EXPERIMENT_CHANGE_SET_NOT_FOUND`/`EXPERIMENT_CHANGE_SET_CHANNEL_MISMATCH`)
- `GET /api/decision-engine/experiments/[experimentId]/arms` — the experiment's videos by arm (BL-170) `{ experimentId, status, channelId, arms }`;
  `POST` the same path `{ videoId, arm }` links a synced video of the hypothesis's channel to an arm (owner only; the experiment `proposed`,
  `approved` or `running`, the video in no arm yet, at most 50 videos; codes `EXPERIMENT_ARM_CHANNEL_REQUIRED`, `EXPERIMENT_ARMS_FROZEN`,
  `EXPERIMENT_ARM_VIDEO_NOT_FOUND`, `EXPERIMENT_ARM_VIDEO_ALREADY_LINKED`, `EXPERIMENT_ARMS_FULL`); `DELETE .../arms/[videoId]` removes one
  (`EXPERIMENT_ARM_VIDEO_NOT_LINKED`, `EXPERIMENT_ARMS_FROZEN`). Never reachable from MCP or CLI (PHASE10-INV-02).
- `POST /api/decision-engine/experiments/[experimentId]/execute` — creates a real Batch from the attached Change Set's own eligible approved changes, via the existing Change Set/Batch pipeline (Phase 10 slice 5) — `{ live?: boolean }` → `{ experiment: Experiment, batchId, videoCount, dryRun }`; requires status `"approved"` with a Change Set attached (`EXPERIMENT_NOT_EXECUTABLE` otherwise); `dryRun` mirrors `/api/channels/[channelId]/batches`' own fail-closed Live Writes gate exactly (`live: true` honored only when that toggle is already on server-side, via `getLiveWritesEnabled()` — never assumed from the request); claim-first internally (`execution_claimed_at`, 15-minute expiry, same precedent as Phase 9's collection claim) so two concurrent calls can never both create a Batch; moves `status` to `"running"` only on success — a manual `POST .../transition {targetStatus:"running"}` is refused (`EXPERIMENT_MUST_USE_EXECUTE`) once a Change Set is attached

MCP/CLI contract: `agent_list_hypotheses`/`agent_get_hypothesis_trail` (read) and `create_experiment_proposal` (draft) exist since slice 2 (`docs/ARCHITECTURE.md` §19) — creating a hypothesis from scratch, AI generation, transitioning status, and recording an outcome remain Web-UI-only, mechanically verified.

### Analytics API (Phase 8 + Studio-Parity S6b, BL-055..059/BL-072 — previously undocumented here)

- BL-282 (stage 2): `GET /api/channels/{id}/analytics/overview` also returns `formats` { status, reason, source, collectedAt, coveredRanges,
  unknownFormatVideos, formats: { shorts|live|regular|unknown: { totals, previousTotals|null, points } } | null } from the stored per-format
  channel days (a live per-format read only with `?refresh=1`; absent if the read failed). `GET /api/channels/{id}/reach` also takes
  `contentFormat`. New `GET /api/channels/{id}/reach/traffic-sources?startDate&endDate` → `getReportingTrafficSources` (stored Reporting
  traffic sources with `byFormat`; local read, no Google call).
- BL-120: `GET /api/channels/{id}/analytics/overview` now answers from the stored channel totals when they cover both periods (`?refresh=1` forces a live Analytics API read) and also returns `source`, `collectedAt`, `channelStartDate`, `previousPeriod { status: full|partial|predates_channel, note }`, `provisionalFromDate`, `granularity`, `buckets` (`?granularity=day|week|month`). New `GET /api/channels/{id}/analytics/history-status` → `{ remainingVideos, hasChannelGap }` (local read). `GET /api/channels/{id}/reach` also takes `videoId` and `groupBy=video_day`.

- `GET /api/channels/[channelId]/analytics` — every locally-collected `video_metrics_daily` row for the channel (read-only, no YouTube call)
- `POST /api/channels/[channelId]/analytics/collect` — `{ startDate, endDate }`; manual per-video collection via the YouTube Analytics API, real local-persistence mutation, gated by the once-a-day freshness gate (`analytics_data_current`)
- `POST /api/channels/[channelId]/analytics/auto-collect` — same collection, triggered once per dashboard mount if stale; no request body
- `GET /api/channels/[channelId]/analytics/overview?startDate=&endDate=` — live channel-level (no video filter) Analytics API read: daily series + current/previous-period totals for the Analytics "Overview" tab and Home's "Channel analytics" card; **never persisted**, not subject to the collection routes' freshness gate (see `docs/ARCHITECTURE.md` §14.8)
- `GET /api/channels/[channelId]/analytics/data-quality?startDate=&endDate=` — local read over `analytics_collection_runs`: covered/uncovered/too-recent dates plus videos with a recorded collection failure (read-only, no YouTube call; see `docs/ARCHITECTURE.md` §14.9) -- previously missing from this list, added here per `AGENTS.md` §H
- `GET /api/channels/[channelId]/analytics/comparable-age?videoIds=a,b,c&metricName=&maxDays=` — local read aligning 2-10 videos' already-collected rows by days-since-publish (`metricName`/`maxDays` optional, default `views`/30; read-only, no YouTube call; see `docs/ARCHITECTURE.md` §14.10)
- `GET /api/channels/[channelId]/analytics/weekly-reports` — every stored weekly report snapshot for the channel, newest week first (read-only, no YouTube call; see `docs/ARCHITECTURE.md` §14.11)
- `GET /api/channels/[channelId]/analytics/weekly-reports/[weekStartDate]` — one stored snapshot by its Monday start date, or `{ report: null }` if none exists yet (read-only, no YouTube call)
- `POST /api/channels/[channelId]/analytics/weekly-reports/generate-if-due` — generates/replaces the current due week's snapshot if one isn't already `"final"`; real local-persistence mutation, gated by `src/proxy.ts` like `analytics/auto-collect`; triggered once per dashboard mount, chained after auto-collect
- `GET /api/channels/[channelId]/analytics/breakdown?startDate=&endDate=&breakdown=` — channel-level breakdown for one of six kinds (`trafficSources`/`deviceType`/`ageGender`/`geography`/`subscribedStatus`/`contentFormat`, see `CHANNEL_BREAKDOWN_PRESETS`); since BL-197 `trafficSources`/`deviceType` are summed from the stored channel days (`analytics_breakdown_daily`) when they cover the period, every other case is a live Analytics API read that is **never persisted**, not subject to the collection routes' freshness gate (see `docs/ARCHITECTURE.md` §14.12)
- `GET /api/channels/[channelId]/videos/[videoId]/analytics/retention?startDate=&endDate=` — live per-video Analytics API read: audience-retention curve (`elapsedVideoTimeRatio` dimension, "Intro" mode only — no "typical retention" comparison line); **never persisted** (see `docs/ARCHITECTURE.md` §14.12)

### Localization API (read-only)

- `GET /api/channels/[channelId]/localizations` — localization overview table (present/missing languages per video)
- `GET /api/channels/[channelId]/localizations/[videoId]` — per-video original metadata + existing remote locales
- `GET /api/channels/[channelId]/localizations/export` — XLSX download; optional `?videoIds=a,b,c` to scope the
  export, otherwise exports the entire synchronized channel

### XLSX import / Change Sets API (Phase 4, local-only — no YouTube writes)

- `POST /api/channels/[channelId]/localizations/import/preview` — multipart `file`; parses and validates the
  workbook, returns a summary + bounded row-error list, **persists nothing**
- `POST /api/channels/[channelId]/localizations/import` — multipart `file`; same parse/validate, then persists
  a new Change Set (only real proposed edits and invalid rows become `Change` rows; no-op rows are counted but
  not stored)
- `GET /api/channels/[channelId]/change-sets` — list change sets for a channel
- `GET /api/channels/[channelId]/change-sets/[changeSetId]` — change set detail; re-validates conflict status
  against the current synced state on every read; query params `?status=pending|approved|rejected|conflict|invalid|all`,
  `&language=`, `&videoId=`, `&page=`, `&pageSize=`
- `POST /api/channels/[channelId]/change-sets/[changeSetId]/changes/[changeId]/approve` — approve one change
  (rejected with `change_not_approvable` if it is currently invalid or conflicted)
- `POST /api/channels/[channelId]/change-sets/[changeSetId]/changes/[changeId]/reject` — reject one change
  (always allowed, including for invalid/conflicted changes)
- `POST /api/channels/[channelId]/change-sets/[changeSetId]/approve-all` — bulk-approve every pending,
  valid, non-conflicting change
- `POST /api/channels/[channelId]/change-sets/[changeSetId]/reject-all` — bulk-reject every pending change

An approved `Change` is never sent to YouTube by any of these routes — Phase 5 is expected to consume
`approvalStatus: "approved"` changes as its write-batch input.

### Playlist / video API used by UI

- `GET /api/youtube/videos`
- `GET /api/youtube/playlists[?refresh=1]` — the Web UI pickers' list, remembered 1 h per signed-in identity (BL-197); `refresh=1` reads live
- `POST /api/youtube/create-playlist`
- `POST /api/youtube/add-to-playlist`
- `POST /api/youtube/remove-from-playlist`
- `GET /api/youtube/channel-info` — the header's channel; read live once per signed-in identity, then remembered 6 h (BL-197)

### Cloud connection API (2026-09-22, `docs/decisions/0008-cloud-connection.md` — on `feature/gateway-traffic-counters`, not yet in `dev`)

A single, device-persistent Google Cloud OAuth grant, entirely independent of the channel-login
session above (though every route still requires one) and of which YouTube channel is active.
These four routes are connect/disconnect status only -- the real Cloud Monitoring API calls
(`src/lib/cloud-quotas/`, `docs/ARCHITECTURE.md` §16) ride along inside `GET /api/settings`
instead, not a route here.

- `GET /api/cloud-connection/start` — redirects the browser to Google's consent screen requesting
  `https://www.googleapis.com/auth/monitoring.read` (narrowed 2026-09-22 from the originally
  broader `cloud-platform` once the Cloud Quotas API that justified it turned out to be
  unnecessary); sets a short-lived httpOnly `state` cookie
- `GET /api/cloud-connection/callback` — exchanges the authorization code, persists the encrypted
  grant, redirects back to `/settings/api?cloudConnection=connected|error` (BL-149; before: `/dashboard`)
- `GET /api/cloud-connection/status` — `{ "connected": false }` or `{ "connected": true,
  "connectedEmail": "...", "scope": "...", "connectedAt": "..." }` — never includes a token
- `POST /api/cloud-connection/disconnect` — revokes the token with Google, clears the stored grant

`start` and `callback` also work from the owner's other devices (BL-285, ADR 0067 amendment 4): only on the Tailscale HTTPS name
(else 403 `remote_access_https_required`) and with a current password session (else 401); the redirect_uri is then
`https://<host>/api/cloud-connection/callback`. `disconnect` stays Mac-only (`remote_access_mac_only`). The same applies to the
NextAuth Google sign-in (`/api/auth/signin/google`, `/api/auth/callback/google`, redirect_uri `https://<host>/api/auth/callback/google`).

### Gemini media API (BL-174, ADR 0035, Settings → Gemini)

Owner-only (Web session required, 401 otherwise); mutating methods pass the device-availability gate. No route ever returns the key.

- `GET /api/gemini-media` — `{ key: { configured, keyHint, status, verifiedAt, updatedAt }, settings: { enabled, maxUsdPerJob, maxUsdPerDay, maxUsdPerMonth, maxActiveJobs }, spend, gatewayEnabled, pricesAsOf, jobs (20 newest, the job shape of factory_gemini_get_job) }`
- `GET /api/gemini-media/settings-sync` (BL-193, ADR 0039 §5) — the shared Gemini limits' state here: `{ checkedAt, lastApplied, pending: [{ field, value, reason }], conflicts: [{ field, values, thisComputer }], error }` (a read; applying is the Gemini share loop's). `POST /api/gemini-media/settings-sync/resolve` `{ field: maxUsdPerJob | maxUsdPerDay | maxUsdPerMonth | maxActiveJobs, value: number }` — the owner's pick of a conflicted limit, shared at once.
- `PUT /api/gemini-media/settings` — any of the settings fields (`enabled` boolean; USD > 0 and ≤ 10 000; `maxActiveJobs` 1–100; unknown field → `validation_failed`) → the settings
- `PUT /api/gemini-media/key` — `{ apiKey }` (printable ASCII, no spaces, 20–200 chars): checked with Google first (`GET /v1beta/models`), stored encrypted under `gemini-media.key` → the key view; a refused key → 422 `gemini_key_invalid`, nothing stored; an empty prepaid balance (402) is stored with `status: payment_required`. Also, with nothing stored: 503 `media_gateway_disabled` (the "Media gateway" toggle must be on to check a key), 503 `gemini_unavailable`, 429 `gemini_rate_limited`, 422 `gemini_request_rejected`, 400/422 `validation_failed`. `DELETE` removes the key and its key file.
- `POST /api/gemini-media/key/test` — the stored key checked again → the key view (`gemini_key_missing` without one)
- `GET /api/gemini-media/status` (BL-188 stage 4) — this computer's `getStatus()` for Media's Gemini form: `{ enabled, keyConfigured, keyHint, keyStatus, gatewayEnabled, limits, spend, pricesAsOf, models }` (the same shape as `factory_gemini_get_status`).
- `POST /api/gemini-media/jobs` (BL-188 stage 4, owner msg 2806 Q3) — the owner's own job on THIS computer: the body of `factory_gemini_create_job` **without** `channelId` (the channel is the session's active one, ADR 0004 (b); a body naming one, a non-object or no active channel → 400 `validation_failed`); `dryRun: true` → 200 `{ dryRun, estimateUsd, allowed, refusal, spend }`, otherwise 201 `{ job }` with `createdBy: "owner"`. The module's own refusals as for the tool (`gemini_disabled`, `gemini_key_missing`, `gemini_limit_exceeded`, `gemini_invalid_params`, `storyboard_not_approved`, ...).
- `POST /api/gemini-media/jobs/[jobId]/cancel` (BL-188 stage 2) — a `queued` job of this computer → `failed` `cancelled_by_owner`, nothing charged; `gemini_cancel_too_late` (409) once sent; `gemini_job_not_found` (404); only a job of the session's active channel (`CHANNEL_NOT_AUTHORIZED`, 403, otherwise).

### Shared media jobs API (BL-188, `docs/roadmap/plans/SHARED_MEDIA_JOBS_PLAN.md`)

Web session required; the channel is the session's active one, never one from the request (ADR 0004 (b)).

- `GET /api/media-jobs?kind=audio|image|video&limit=1..200` — `{ jobs, devices, commands, peerSessions }`: the active channel's RunPod and Gemini jobs of every computer (this computer's in full, the others' as their `media-jobs` report carries them: codes only), newest first.
- `POST /api/media-jobs/commands` — an action on ANOTHER computer's job or session: `{ kind: cancel_job, targetDeviceId, source, jobId }`, `{ kind: create_job, targetDeviceId, sessionId, templateId, params }` (a RunPod run on its running session), `{ kind: create_job, targetDeviceId, source: "gemini", gemini: { kind, model, prompt, image? | video?, storyboardId?, segmentId? } }` (stage 4: a Gemini job run with that computer's key, switch and limits), `{ kind: approve_session | reject_session, targetDeviceId, sessionId, reason? }` → 202 `{ command }`. Checked against that computer's report (`media_job_command_invalid`, 409); this computer is never a target (`validation_failed`). The target applies it once, with its own checks and limits; a run or a session approve it first sees more than 15 minutes later (or dated more than 5 minutes ahead) is `command_expired`. `GET` lists this computer's commands with the answers.

### Live streams API (BL-176, ADR 0036, Content → Трансляции and Settings → Трансляции)

Web session required; channel routes also require the channel to be the active one (ADR 0004). Only `start`, `go-live`, `stop` and `edit` write to YouTube (through the write gateway, with Live writes on and the identity check). No response carries the stream key.

- `GET /api/channels/[channelId]/live-stream` — `{ stream, rotation, sources, module, state, encoder: { running, status }, youtube (last poll), startPreview, events (50 newest), peers (the channel's stream as other computers report it) }`
- `PUT .../live-stream/settings` — `{ title (1-100), description (≤ 5000), privacyStatus, madeForKids, orderMode: sequence | shuffle }`; local.
- `POST .../live-stream/rotation` `{ videoId, originalPath? }` (201; refusals `live_stream_video_refused` 422 with `details.reason`) · `PUT .../rotation` `{ videoIds }` · `DELETE .../rotation/[videoId]` · `POST|DELETE .../rotation/[videoId]/override` `{ reason (≥ 5) }`
- `POST .../live-stream/start/preview` — what Start sends and its units (5 the first time, 4 after); no YouTube call. `POST .../start` · `POST .../go-live` · `POST .../stop` `{ encoderOnly? }` · `POST .../restart` (encoder only, no write) · `POST .../edit/preview` `{ patch }` · `POST .../edit` `{ patch, expected }`
- `GET|PUT /api/live-streams/settings` — `{ enabled (on only on the Mac's system service: else 409 live_streams_host_unsupported), bufferDepth (1-6), warnBelowGb, refuseBelowGb, bitrateKbps, encoder: h264_videotoolbox | libx264, alertMinutes, ffmpegDir, host }`
- `GET /api/live-streams/notices` — `{ notices: [{ channelId, kind: live_stream_down | live_stream_ended | live_stream_source_missing, since, detail? }] }` (the header bell)

### Storyboards API (BL-184, ADR 0038, Media → Раскадровка)

Web session required; every route requires the channel to be the active one (ADR 0004). Nothing here reaches YouTube or a paid API.

- `GET /api/channels/[channelId]/storyboards` — `{ storyboards: [summary] }`.
- `GET .../storyboards/[storyboardId]?version=N` — `{ storyboard, version, files: { keyframeId: ok | differs | missing } (this computer's copy against the frozen sha256), diff (against version N - 1, or null) }`.
- `GET .../storyboards/[storyboardId]/keyframes/[version]/[keyframeId]` — the keyframe image (jpg/png/webp, `no-store`; 404 without a copy here, 415 not an image).
- `POST .../storyboards/[storyboardId]/comments` `{ versionNumber (the latest), target, text }` · `POST .../comments/[commentId]` `{ text }` (a reply) · `PATCH .../comments/[commentId]` `{ state: open | resolved }`.
- `POST .../storyboards/[storyboardId]/decisions` `{ kind: approved | changes_requested, versionNumber (the latest, submitted), note? }` — refusals `storyboard_version_not_latest` / `storyboard_not_submitted` (409).
- `GET .../storyboards/[storyboardId]/takes` — `{ takes: [{ source: media | gemini, jobId, segmentId, versionNumber, status, createdAt, label, error, hasVideo }] }` (the jobs linked to the storyboard); `GET .../takes/[source]/[jobId]` — the take's video with HTTP Range (only from that job's own `From YTM/<source>/<jobId>/` folder); `POST .../picks` `{ versionNumber, segmentId, take: { source, jobId } | null }` (only a take of that segment and version).
- `GET|PUT /api/channels/[channelId]/storyboard-settings` — `{ requireApproved, changedAt, changedBy }`: the gate setting, synced, on by default.
- `GET /api/storyboard-alerts` — `{ activeChannelId, channels: [{ channelId, waiting, storyboardId (when exactly one) }] }`: storyboards in review per connected channel (the Media badge and the bell).

### Video numbers API (BL-194 stage 1, ADR 0040, Content → «План» → «Без слота»; «Публикация» before BL-266)

Session and the ACTIVE channel required (ADR 0004); the channel comes from the address only. The same rules as `factory_video_*`.

- `GET /api/channels/[channelId]/video-projects?state=` — `{ channelId, videos, workspace, nextVideo }` (the `factory_video_list` shape).
- `POST /api/channels/[channelId]/video-projects` `{ workingTitle? }` — «Новый ролик»: `201 { video }`; a `channelId` in the body is refused (400).
- `POST .../video-projects/[video]/renumber` — the computer that lost a duplicate takes the next free number: `{ video, replaced }`; refused (400 `validation_failed`) on the winning computer or without a dispute.
- `POST .../video-projects/[video]/cancel` — gives up a video reserved on this computer: `{ video }` (`video_not_found` for another computer's).
- `PUT /api/channels/[channelId]/storyboards/[storyboardId]/video` `{ videoNumber: "V49" | null }` and `POST /api/generation-plans/[planId]/video` `{ videoNumber }` — the owner's video picker. `GET /api/channels/[channelId]/videos` stays the channel's synced YouTube videos (`channel-sync`), hence the name `video-projects`.
- RunPod `POST /api/media-generation/jobs` and Gemini `POST /api/gemini-media/jobs` accept `videoNumber` (the same rules as the Factory tools).

### Local video cleanup API (BL-238, ADR 0058, Settings → Channels; Content → «Публикация» before BL-266)

- `GET /api/channels/[channelId]/local-video-cleanup` → `{ channelId, enabled, enabledAt, freedBytes, deletedCount, waiting: [{ video, reason, checkedAt }], recent: [{ video, action: deleted | refused, reason, bytes, at, path }] }` for THIS computer. `PUT` with `{ enabled: boolean }` sets the owner's switch and returns the same view. Both require a session and the active channel. There is no MCP tool.
- **File contract (the Operator's workflow bundle):** after a delete, `V<n> <channel>.mp4.deleted.json` sits next to where the mp4 was:
  `{ "schema": "deleted-video/1", "file", "bytes", "sha256" | null, "durationSec" | null, "youtubeVideoId", "privacyStatus", "publishAt" | null, "deletedAt" (ISO), "deletedBy": "ytm-cleanup", "tempDeleted": [] }`.
  `factory_video_list` keeps such a video `published`; its `hasVideoFile` becomes false.
- **Log:** `99 Data Exchange/From YTM/cleanup-log.csv`, header `at,channelId,video,videoId,action,reason,bytes,path`, one line per delete or refusal.

### Servers analytics API (BL-219, `docs/roadmap/plans/SERVERS_ANALYTICS_PLAN.md`, Servers → «Аналитика»)

Read-only, signed-in owner only (401 otherwise); no RunPod, Gemini or YouTube call. Every computer's cost runs (video-costs) plus this
computer's session / job facts.

- `GET /api/servers/analytics?days=7|30|90|all&channelId=&device=all|this&who=all|owner|factory|agent&tz=<IANA>` → `{ period,
  totals { totalUsd, runpodUsd, geminiUsd, previousTotalUsd, estimated }, results { done, failed, byKind }, costPerResultUsd, gpu
  { workHours, paidHours }, losses { idle, failedJobs, failedGemini, failedStarts, totalUsd }, daily[{ day, runpodWorkUsd,
  runpodIdleUsd, geminiUsd }], byLabel, byVideo { videos, unlinkedUsd }, byChannel, byWho, byGpu, computers, channels }`. Defaults:
  30 days, everything, UTC. An unknown value or key is 400.
- `GET /api/servers/analytics/history?…the same filters…&kind=all|runpod|gemini&errors=0|1&day=YYYY-MM-DD&cursor=` → `{ rows, total,
  nextCursor }`, 30 rows a page, newest first: `session` (this computer's, with its jobs and idle part, a failed start's error),
  `gemini` (this computer's), `other_computer` (another computer's run).
- `GET /api/servers/analytics/preview?source=runpod|gemini&jobId=&index=` → a small JPEG of one image output of this computer's job,
  resolved only inside the job's `From YTM/<media|gemini>/<job>/` folder; 404 otherwise.

### Video costs API (BL-194 stages 2-4, ADR 0041, Content → «Ролики в работе»)

Session and the ACTIVE channel required (ADR 0004); the channel (and storyboard) come from the address only; a `channelId` in a body is refused (400).

- `GET /api/channels/[channelId]/video-costs` — `{ channelId, videos: [{ video, totals }] (highest first, every video with a run), unlinked: totals («не привязано»), computers }`.
- `GET .../video-costs/[video]` — the `factory_video_get_cost` shape.
- `GET .../video-costs/backfill` — older runs of THIS computer: `{ workspace: ok | unavailable, matches: [{ storyboardId, title, video, folder, file, bytes, runs }] (a storyboard with no video whose render is a video file of that `MMDD Vn` folder: same name and size, then sha256), withoutVideo: [{ storyboardId, title, runs }], linkable: [{ kind: storyboard | plan, id, title, video, runs }] }`. Changes nothing.
- `POST .../video-costs/backfill/storyboards/[storyboardId]` `{ video }` — the owner confirms a match or picks a video by hand: the storyboards module sets the storyboard's video (synced), then this computer's unlinked runs of it are linked: `{ storyboardId, video, linkedRuns }`. A storyboard already linked to another video is refused (`validation_failed`); the video must pass the video-projects rule (`video_not_found`, `video_in_dispute`).
- `POST .../video-costs/backfill/runs` `{ kind: storyboard | plan, id }` — links this computer's unlinked runs of a storyboard or plan to the video it already has: `{ video, linkedRuns }`.
- **`Vn_cost.json`** (`ytm.video-cost` v1), next to `Vn_release.json`, written at the upload's record step: `{ schema, schemaVersion, channelId, video, computedAt, revision, writtenBy: { deviceId, hostName }, totals, computers: [{ deviceId, hostName, reportUpdatedAt, runs }], runs (as above, without channel/video), previous: { totalUsd, computedAt } | null, note }`. Rewritten only by `writtenBy`'s computer, by merging: a run in the file is never removed (a report's window or a lost report), new runs are added and changed costs updated (`revision` + 1, `previous`, `note`); never while the peers' reports cannot be read.
- **Sync family `video_costs`** (Syncthing subfolder `video-costs`): per-device report `ytm-video-costs` v1, strict, ≤ 20 000 lines; a line carries only the fields of a run above (no device fields; the report names its device).

### Media generation API (Phase 14 slice 1, `docs/roadmap/plans/PHASE_14_PLAN.md`)

Operator-only (session required); never returns a stored secret. Every RunPod call behind these
routes checks the "Media gateway" toggle and counts in the gateway traffic stats.

- `GET /api/media-generation/overview` — `{ credentials, settings, gatewayEnabled, ready, missing[] }`
- `GET|PUT|DELETE /api/media-generation/credentials` — status `{ configured, runpodKeyPrefix, s3AccessKeyId, verifiedAt, updatedAt }` or `{ configured: false, reason: "no_credentials" | "key_file_missing" | "key_file_invalid" }`; PUT body `{ runpodApiKey, s3AccessKeyId?, s3SecretAccessKey? }` (encrypted with the per-device key file); DELETE clears (and removes an unreadable key file)
- `POST /api/cloud-credentials/export` (BL-193, ADR 0039 §6; replaces BL-137's `/api/media-generation/credentials/export`) — `{ password }` (≥ 12 chars) → `{ file: { format: "ytm-cloud-credentials", version: 1, createdAt, sections: ["runpod"?, "gemini"?], hints: { runpodKeyPrefix, s3AccessKeyId, geminiKeyHint (last 4) }, encrypted: { kdf: "scrypt", salt, N, r, p, ciphertext, iv, authTag } }, skipped: [{ section, code, message }] }`; no key in clear; a section whose stored key cannot be read is skipped; `cloud_credentials_not_configured` (409) when no key can be exported. Web session only.
- `POST /api/cloud-credentials/import` (BL-193; replaces `/api/media-generation/credentials/import`) — `{ file, password }`; `file` is `ytm-cloud-credentials` v1 or BL-137's `ytm-runpod-credentials` v1 → `{ imported: { runpod?: <credentials status>, gemini?: <key view> } }`; only the sections in the file are touched; a wrong password / damaged file → 400 `validation_failed`; every present key is checked with its provider (and RunPod's volume-busy refusal) before any is stored -- any refusal (`media_credentials_invalid`, `gemini_key_invalid`, a gateway / reachability code) stores nothing.
- `GET /api/media-generation/sessions/devices` (BL-138, ADR 0028) — `{ devices: [{ deviceId, hostname, updatedAt, stale, sameAccount, spentTodayUsd, sessions: [{ sessionId, channelId, status, requestedBy, gpuTypeId, datacenterId, podId, costPerHr, maxMinutes, maxUsd, createdAt, approvedAt, startedAt, stoppedAt, secondsUsed, usdCharged, stopReason, jobs?, live: "pod_running" | "pod_gone" | "no_pod_yet" | "ended" }] }], unknownPods: [{ podId, name, costPerHr, status }] | null, podsError }` — the other devices' latest reports (sync-gateway `media-sessions`) checked against RunPod's live pods
  - BL-148 (report version 2): an open session may carry `jobs: { counts: { queued, running, done, failed, cancelled }, current: [≤ 5 { jobId, templateId, status, createdBy, submittedAt, planItemKey, progress: { state, percent, nodesTotal, nodesDone, nodesCached, currentNodeType, step, startedAt, updatedAt } | null }] }` — counts over all of the session's jobs, `current` running jobs first, then the queue oldest first; `progress` is BL-144's without `detail` (no ComfyUI error text leaves the device). Version 1 reports (no `jobs`) are still read; an older build refuses version 2 as newer.
- `POST /api/media-generation/sessions/devices/stop` (BL-138) — `{ deviceId, sessionId }` → `{ podId, alreadyGone, confirmed }`; terminates that session's pod through RunPod; refused (`validation_failed`) for another/unknown RunPod account or a pod not named `ytm-media-<id[0..8]>`, `media_session_conflict` for a finished session or one without a pod, `media_session_not_found` when that device did not report it
- `GET /api/media-generation/settings-sync` (BL-150, ADR 0030) — `{ checkedAt, lastApplied: { fields, at } | null, pending: [{ field, value, reason }], conflicts: [{ field, values, thisComputer }], error }`; re-checks when the last check is older than 15 s. `POST /api/media-generation/settings-sync/resolve` — `{ field, value }` (value must be one of the conflicting values) → the same status; the chosen value becomes the shared one and is applied here at once.
- `POST /api/media-generation/credentials/test` — one RunPod read (+ one S3 listing when configured) → `{ runpod, s3, verifiedAt }`
- `GET|PUT /api/media-generation/settings` — `{ datacenterId, gpuTypeId, cloudType, networkVolumeId, templateId, maxUsdPerDay, defaultMaxMinutes, idleMinutes, watchIntervalSeconds }`; PUT is a partial update, GPU/datacenter/volume are checked against RunPod's live catalog (`media_settings_invalid`)
- `PUT /api/media-generation/gateway` — `{ enabled }` (the media gateway toggle; `enabled: false` → 409 `media_session_conflict` while a session is open or a model pull runs, since the toggle gates the only path that can terminate that pod)
- `GET /api/media-generation/catalog` — `{ gpus[], dataCenters[] }` (two RunPod reads, on an explicit "Load")
- `GET|POST|PATCH|DELETE /api/media-generation/network-volumes` — list / create `{ name, datacenterId, sizeGb }` (billed monthly by RunPod); `PATCH { volumeId, sizeGb }` grows a volume up to 4000 GB, the same ceiling as create (RunPod never shrinks one: a size not larger than the live current size is a 400 `validation_failed`, an unknown id a 404 `not_found`); `DELETE { volumeId }` (BL-136) permanently deletes a volume — refused for the configured volume (400 `validation_failed`), an unknown id (404 `not_found`) and a volume any pod has mounted (409 `media_session_conflict`); Web UI only, after a confirmation
- `GET /api/media-generation/templates` — `{ templates: [{ id, name }] }`
- `GET|POST /api/media-generation/sessions` — `{ sessions[], limits }` / the operator's own request `{ channelId, maxMinutes?, maxUsd?, reason? }` → 201 `{ session }` (pending; the estimate `costPerHr × maxMinutes / 60` is computed locally, no RunPod call; `media_session_conflict` while another session is open)
- `POST /api/media-generation/sessions/{sessionId}/approve` — Web-only (fenced from MCP/CLI): preconditions, then the pod is created and the request blocks (tracked operation `media_session_start`) until ComfyUI answers; a failed start terminates the pod → `media_session_start_failed`
- `POST /api/media-generation/sessions/{sessionId}/stop` — `{ reason? }`; terminates the pod and confirms it is gone (never "stop")
- `POST /api/media-generation/sessions/{sessionId}/reject` — `{ reason }` for a pending request
- Session shape: `{ sessionId, channelId, status: pending|approved|starting|running|stopping|done|failed|rejected|interrupted, requestedBy, maxMinutes, maxUsd, estimateUsd, fitsToday, costPerHr, podId, comfyUiProxyUrl, createdAt, startedAt, readyAt, stoppedAt, secondsUsed, usdCharged, stopReason, error }` — never the proxy token
- `GET|POST /api/media-generation/workflow-templates` — list / import `{ name, description?, workflow (ComfyUI API-format graph), parameters: [{ name, type: string|text|number|integer|boolean|enum, nodeId, input, required?, default?, min?, max?, enum?, description? }] }` (operator only, D7); `GET|PUT|DELETE /api/media-generation/workflow-templates/{templateId}` (PUT bumps `version`)
- `GET|POST /api/media-generation/jobs` — list (`?sessionId=&channelId=`) / the operator's own job `{ sessionId, channelId, templateId, params }` → 201 `{ job }` (`submitted`; parameters validated before any ComfyUI call: `media_job_params_invalid`); `GET /api/media-generation/jobs/{jobId}`; `POST /api/media-generation/jobs/{jobId}/cancel`
- Job shape: `{ jobId, sessionId, channelId, templateId, templateVersion, params, status: queued|submitted|generating|transferring|done|failed|cancelled, createdBy, promptId, outputs: [{ nodeId, kind, filename, subfolder, remoteKey, localPath, bytes, sha256, remoteDeleted, assetId, note }], assetIds[], error, createdAt, submittedAt, finishedAt }`; `localPath` is under `<workspace>/99 Data Exchange/From YTM/media/<jobId>/`
- Delivery manifest (FO-REQ-0002): a final job's folder gets `media/<jobId>/manifest.json`, written last via `manifest.json.part` + rename -- for `done` after every output has its final name and BEFORE the row turns `done` (a failed write keeps the job `transferring` and is retried; past the 24 h transfer window the job fails instead), for `failed` with a folder after the transition, best effort (a failed job whose manifest write also fails has none); a job that never reached the transfer has no folder and no manifest. A file pulled into an earlier workspace folder (the channel's workspace was moved mid-transfer) is listed under `missing` with note `delivered outside this folder: <path>`. Content (explicit allowlist, no credentials/pod/billing data): `{ schema: "ytm.media-job-manifest", schemaVersion: 1, jobId, sessionId, channelId, status: done|failed, error, template: { templateId, templateVersion, name }, params, createdBy, createdAt, submittedAt, finishedAt, device: { deviceId, hostname }, outputs: [{ path, kind: image|audio|video|other, comfyKind, nodeId, bytes, sha256, assetId, note }], missing: [{ nodeId, comfyKind, filename, subfolder, note }] }`; `path` is relative to `<jobId>/` with `/` separators. An output whose first segment below the job's folder is `manifest.json` or `manifest.json.part` (file or subfolder, any case) is not pulled (note `reserved file name`). Consumer rule: the folder is complete when `manifest.json` exists AND every `outputs[].path` exists with its `bytes` (optionally `sha256`) -- a file-sync tool may deliver the manifest before a large output.
- `POST /api/media-generation/exchange/janitor` — `{ dryRun?: boolean }` (default true) → `{ dryRun, scanned, deleted[], wouldDelete[], kept: [{ key, reason }] }` (`deleted` only what was really deleted; a dry run lists its candidates in `wouldDelete`); only `exchange/` on the volume, by ledger, terminal jobs only
- `GET|DELETE /api/media-generation/models` — `{ models: [{ key, folder, name, bytes, lastModified, sha256, usedBy: [{ templateId, version, source: factory|owner|registry }] }], registry: ok|unavailable, registryError, pulls: [...], events: [{ at, actor: owner|factory|sync, action, subject, details }] }` (one S3 listing of `models/` plus the recorded pulls and the last 30 audit rows; read-only -- the server's watch loop advances pulls) / `{ key }` deletes one `models/` object (owner: never blocked by `usedBy`, the UI shows it first; refused while a session or a pull holds the volume). `POST /api/media-generation/models/pull` — `{ repoId, file, folder, revision?, sha256?, cpuFlavorId?, vcpuCount? }` → 201 `{ pull: { pullId, podId, repoId, file, expectedKey, status: running|done|failed|timeout, startedAt, finishedAt, bytes, error, revision, commitSha, expectedSha256, actualSha256, expectedBytes, requestedBy: owner|factory } }`. BL-132: before any pod the Hugging Face Hub is read (revision → commit, size, LFS SHA-256; gated/private repos refused); `sha256` defaults to the Hub's (required for a non-LFS file); a mismatch (`media_model_hash_mismatch`), a file larger than the volume's free space (`media_volume_full`), `media_model_gated`, `media_model_not_found`, `huggingface_unavailable` are refused before any cost (an unauthenticated Hub answers 401 for a repo that does not exist, so a mistyped repo id also comes back as `media_model_gated`). The CPU pod downloads that commit into `ytm-staging/<pullId>/`, hashes it, moves it into `models/` only on a match and writes `ytm-pulls/<pullId>.json` `{ ok, sha256, bytes }`; the pull is settled only by that verdict (pulls recorded before BL-132 keep "file present = done"). `POST /api/media-generation/models/pull/{pullId}/cancel`. A GPU session cannot start while a pull is running (AC-P14-18).
- Sessions, BL-133 (ADR 0026): new status `waiting_capacity` (approved, no GPU placeable yet; no pod, nothing billed; holds its concurrency slot; retried every `capacityRetrySeconds`; failed with `media_no_capacity` (503) after `capacityWaitMinutes`; Stop ends it at no cost). Sessions add `approvedBy: owner|factory|null`, `gpuPlan`, `capacity { attempts, nextAttemptAt, waitUntil }`, `requestedBy` may be `factory`; a request may carry `gpu { candidates, minVramGb?, maxPricePerHr? }`. Settings add `gpuFallbackIds`, `gpuMinVramGb`, `gpuMaxPricePerHr`, `capacityRetrySeconds` (30), `capacityWaitMinutes` (30), `factorySessionsEnabled` (true), `factoryMaxUsdPerSession` (2), `factoryMaxMinutesPerSession` (60), `factoryMaxUsdPerDay` (5), `factoryMaxUsdPerMonth` (50). `GET /api/media-generation/capacity` → `{ attempts }` (the capacity log). A registry template may declare `gpu`.
- Sessions, BL-155 (`docs/roadmap/plans/CUDA_HOSTS_PLAN.md`): setting `minCudaVersion` (`"12.8"` default; one of `11.8`, `12.0`–`12.9`, `13.0`, or `null` = no create-pod filter and no host-version check -- since BL-159 the host's version is still read, for display only; the ComfyUI CUDA-device check always applies; shared between computers in the `media-settings` family). Every createPod sends `gpu.allowedCudaVersions` = the known versions ≥ it -- since BL-208 fix I `gpu.minCudaVersion` = the minimum instead (RunPod matches the list exactly, so hosts reporting 13.1/13.2 were excluded; the two fields are mutually exclusive) -- (no matching host = RunPod's "no capacity": fallback list, then `waiting_capacity`). Before `running` the start reads the host's CUDA (RunPod GraphQL `pod.machine.machineSystem.cudaVersion`; unknown does not block) and requires a `cuda` device with `vram_total > 0` in ComfyUI's `/system_stats`; a mismatch terminates the pod (confirmed), logs a capacity attempt `result: error` with `detail` "CUDA driver too old: host X < Y" or "no CUDA device", and places again (at most 2 extra placements per session, each with its own start budget; an unconfirmed terminate ends the start `stopping` instead). Out of placements → `failed`, error `media_gpu_host_incompatible: ...` (503). The billing window runs from the first pod's creation across re-placements. Release-when-done with every job `failed` → `stopReason: "all jobs failed (release when done)"`. The watcher also stops any session still `starting` once `maxMinutes` have passed since its first pod's creation (`stopReason: "max minutes reached (N) while starting"`).
- Sessions, BL-159 (`docs/roadmap/plans/PER_SESSION_CUDA_PLAN.md`): a session row keeps its own `minCudaVersion` (a factory start's, else its template's), the `usedMinCudaVersion` of its last placement (the higher of it and the owner's setting) and the current pod's `hostCudaVersion`; all three are in every session read. A capacity-log entry adds `hostCudaVersion`. A registry template file may declare top-level `minCudaVersion` (one of the accepted versions); a build without BL-159 marks such a file invalid (strict schema) and keeps its installed version -- update both computers before writing one. Schema v71. Not shown in the Web UI yet.
- `GET /api/media-generation/storage` (BL-132) — `{ storage: { volumeId, dataCenterId, sizeGb, usedGb, freeGb, monthlyUsd } }` from RunPod (billed on the rented size).
- `GET /api/media-generation/storage/usage` (BL-136) — `{ usage: { totalBytes, modelsBytes, exchangeBytes, otherBytes, objectCount } }`, the sum of one S3 listing of the whole volume (RunPod's volume API does not report used space); feeds the Models tab's space bar.
- `GET|POST /api/media-generation/workflow-templates/sync` (BL-132) — GET `{ lastSync }`; POST `{ dryRun? }` → `{ result: { at, trigger, dryRun, outcome: ok|unavailable, error, installed, updated, removed, unchanged, pending, invalid: [{ templateId, version, reason }] } }`. The template registry folder is the logical path `media_templates`: `index.json` (`{ schema: "ytm.media-template-index", schemaVersion: 1, templates: [{ templateId, version }] }`) and `<templateId>.v<version>.json` (`{ schema: "ytm.media-template", schemaVersion: 1, templateId, version, name, description, workflow, parameters, models: [{ folder, file, sha256? }] }`); `templateId` matches `^[a-z0-9][a-z0-9-]{1,62}$`. Rules: lower version / same version with other content refused; unreadable index → no change; listed file missing → pending; an id no longer listed is removed; owner templates untouched; known loader nodes may reference only declared models (a parameter on a loader input must be an enum). Automatic: at start and every 60 s when the files changed. Factory-installed templates are read-only in PUT/DELETE (`media_template_invalid`).

### Media CLI (`npm run media -- <command>`, Phase 14 slice 1)

The operator's wrapper target for `scripts/media/*`; runs in-process against the same encrypted
credential store, so no key is ever an argument or an environment variable. Same gates as the main
CLI: "Operator CLI access" must be on; `credentials-test` (it writes `verified_at`), `volume-create`,
`template-create`, `pod-create`, `pod-terminate`, `s3-put`, `s3-rm` pass the device mutation gate. Commands: `status`, `credentials-test`, `credentials-clear` (gated), `settings`,
`gpus`, `cpus`, `datacenters`, `volumes`, `volume-create --name --dc --size`, `volume-copy-probe` (gated; BL-136 step 0: creates a 20 GB test volume, S3-copies the smallest file and the largest file of 0.5–18 GB from the configured volume into it, compares sizes, always deletes the test volume; prints `{ verdict: server-side | pods | inconclusive, ... }`), `templates`,
`template-create --file <body.json>`, `sessions` (read-only; approve/stop/reject are Web-only), `workflow-templates`,
`workflow-template-import --file`, `jobs [sessionId]`, `job-get <id>`, `job-create --file`, `janitor [--delete]`, `models`,
`models-poll` (gated: advances the pulls, terminates finished pull pods), `model-pull --repo --file --folder [--cpu] [--vcpu]`, `model-rm <key>`, `pods`, `pod-get <id>`, `pod-create --file <body.json>`,
`pod-terminate <id>`, `s3-ls [prefix]`, `s3-get <key> <dest>`, `s3-put <file> <key>`, `s3-rm <key>`.
JSON envelope on stdout, non-zero exit on failure. Pod objects carry `comfyUiProxyUrl` (the token-proxy
port on RunPod's HTTP proxy), so no script spells the proxy host itself. There is deliberately no
`pod-stop`: a stopped pod's disk is billed at the doubled rate, so the only idle state is "terminated".
Scripts: `scripts/media/README.md` (status, credentials-test, catalog, volumes, volume-create,
volume-bootstrap, models-pull, template-create, pods, pod-create, pod-terminate, pod-watch, s3,
job-run, exchange-janitor; the pod-side `pod/pod-start.sh`, `pod/Caddyfile`, `pod/extra_model_paths.yaml`,
`pod/template.json`).

-> Next: [docs/troubleshooting.md](./troubleshooting.md)

<- [Back to README](../README.md)
