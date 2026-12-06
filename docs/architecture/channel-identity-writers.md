> Moved verbatim from ARCHITECTURE.md on 2026-11-17; index: ../ARCHITECTURE.md

## BL-210 — a channel's own translations (ADR 0047)

Owner msgs 3343/3345/3347/3350; plan `docs/roadmap/plans/CHANNEL_LOCALIZATIONS_PLAN.md` (its "API facts" section quotes the
`channels` / `channels.update` / `channels.list` reference). The third, narrowly scoped writer of per-language title/description
(`docs/WRITE_AUTHORIZATIONS.md`, PROJECT_SPEC §21), for the channel resource itself. It writes only `localizations`, never `brandingSettings`.

- **Shared validator** (`src/lib/shared-localization-set/`, pure): `validateLocalizationSet(input, { baselineLanguage, limits,
  ownText })` -- moved from `live-streams/localizations.ts`, whose `validateLiveLocalizations` is now a wrapper with the video
  limits (100 characters / 5000 bytes, behaviour unchanged). The description limit is counted in bytes or characters.
- **The set** (`channel-localizations/set.ts`, pure, imported by the card): channel limits 30 / 1000 characters (the documented
  `brandingSettings.channel.title` and description limits; none is documented for `localizations`), `readStoredChannelLocalizations`
  (a stored value that no longer passes is reported, never guessed), `channelDefaultLanguage` (`brandingSettings.channel.defaultLanguage`
  only; both it and `snippet.defaultLanguage` set and different = mismatch), `ownLanguageEntry` and `previewChannelLocalizations`
  (per language new / changed / unchanged, the untouched languages -- an own-language entry included --, `defaultLanguage { current }`,
  problems `default_language_not_set | default_language_mismatch | own_language_in_live | own_language_in_set | empty_set`,
  `quota { writes: 0 | 1, writeUnits, readUnits }`).
- **Storage** (schema v104, device-local, in the snapshot's device-local list): `channel_localizations` (`localizations_json`,
  `updated_at`, `updated_by`, `last_apply_json`, `last_apply_at`; saving the set keeps the last apply and vice versa) and
  `channel_localization_events` (saved / backup / write / verification / failed).
- **The service** (`channel-localizations/services.ts`): `save` (connected channel, validator, replace, event `saved`, no YouTube
  call), `view`, `live` (a `channels.list` with the channel's connected account, read scope), `preview` (adds `setVersion` =
  SHA-256 of the stored column) and `apply(channelId, credentialRef, setVersion)` -- the version must match the stored set (else
  `localizations_changed`) → identity → fresh read → refusals (`channel_default_language_not_set`, `default_language_mismatch`,
  `own_language_in_live`, `validation_failed`) → nothing different: `{ ok: true, writes: 0 }` → backup (`kind:
  "channel_localizations"`, stored under the channel id) → re-read equal to the first (else `update_failed`) → the shared merge
  (`buildSafeLocalizationsPayload` with the channel as a `FreshVideoContext`, only `localizations` used; an own-language entry equal
  to the base text put back unchanged) → `assertLiveWritesAuthorized` → `channels.update part=localizations` → read-back (4 reads,
  5 s apart: "language missing" / "text differs" / "language lost" / "other language changed" / "branding settings changed" / base
  text) → the last result (`ok`, `languages`, `writes`, `backupPath`; or `failure: read_back_mismatch | failed`). A failure before the
  write throws and is also stored as the last result.
- **Surfaces.** `createChannelLocalizationsOwnerCore` (the Web routes only) and `createChannelLocalizationsOperatorCore` =
  `operatorSurface` (view, live, save as `factory`; no apply) for the Factory MCP route; `operatorChannelLocalizations` shapes
  `factory_channel_get_localizations` (codes only). `no-agent-apply.test.ts` scans every MCP and agent path for the apply and the
  gateway write.
- **Gateways.** Read: `getChannelLocalizationsContext` (`part=snippet,brandingSettings,localizations`, by id). Write:
  `updateChannelLocalizations` (one part); the `brandingSettings` primitives are BL-223's own. The quota ledger logs both through the wrapped
  client (`channels.update` 50, `channels.list` 1).
- **Web UI.** «Переводы канала» (`src/components/channel-localizations-panel.tsx`) in the Languages tab under the channel's language
  defaults: rows (language, name, description with character counters), Save, «Проверить на YouTube» (the preview; a missing
  default language says to set it in YouTube Studio → Settings → Channel → Basic info → Language), «Применить» behind
  `ConfirmDialog` sending the preview's `setVersion`, the last result. The row logic reuses `live-stream-localizations-model.ts`
  (`checkRows` takes the validator). Routes: `GET/PUT /api/channels/[channelId]/channel-localizations`, `GET .../preview`,
  `POST .../apply`.
- **Not yet verified against the real API:** the first real apply is the live acceptance.

## BL-223 — the channel branding writer (ADR 0050)

Owner msgs 3482/3488 (FO-REQ-0039); plan `docs/roadmap/plans/CHANNEL_BRANDING_PLAN.md` (its "API facts" section quotes the
`channels`, `channels.update`, `channelBanners.insert` and `channels.list` reference, with the deviations the docs forced). The
only writer of a channel's `brandingSettings` (`docs/WRITE_AUTHORIZATIONS.md`, PROJECT_SPEC §21): description, keywords and banner; nothing else.

- **The draft** (`channel-branding/draft.ts`, pure, imported by the card): `{ description?, keywords?: string[], banner?: { sha256,
  bytes, width, height, mimeType } }`; absent = leave as on YouTube, `""` / `[]` = clear. Checks: description ≤ 1000 characters and
  no `<`/`>`; keywords trimmed, no `"`, serialized space-separated with a spaced keyword in quotes, ≤ 500 characters in that form;
  banner jpeg/png by magic bytes, ≤ 6 MB, ≥ 2048×1152, `width × 9 = height × 16`, its size read from the PNG IHDR or the JPEG SOFn
  header (no dependency). `parseKeywords` reads YouTube's string back as a list (a quoted run = one keyword).
- **Storage** (schema v109, device-local, in the snapshot's device-local list): `channel_branding` (`draft_json`, `updated_at`,
  `updated_by` owner | factory | worker, `last_apply_json`, `last_apply_at`) and `channel_branding_events` (saved / backup /
  banner_upload / write / verification / failed). The banner's bytes: `adapters/banner-store.ts` under
  `<appDataDir>/channel-branding/<channelId>/banner.<ext>` (temp file + rename; one per channel).
- **The service** (`services.ts`): `save` (all fields checked, any refusal → `validation_failed` with every `details.refused`,
  nothing stored; an agent's banner through `workspace-exchange.resolveSentToYtmFile`, its size checked before reading), `view`,
  `live` / `get` (one `channels.list part=snippet,brandingSettings,localizations` with the channel's account), `bannerBytes`,
  `preview` (`planBranding`: per field new / changed / unchanged / cleared; the banner `unchanged` only when the last apply set the
  same SHA-256 and the channel still shows that URL; quota; `draftVersion` = SHA-256 of the stored column, which holds the banner's
  hash) and `apply(channelId, credentialRef, draftVersion)`: version → the stored banner's bytes match its SHA-256 (else
  `branding_changed`) → identity → fresh read → nothing different: `{ ok: true, writes: 0 }` → backup (`kind: "channel_branding"`)
  → re-read equal (else `update_failed`) → `assertLiveWritesAuthorized` + `insertBanner` → `buildBrandingBody` (title as read, the
  six documented settable `brandingSettings.channel` fields as read, the changed draft fields replaced, a cleared one left out, the
  banner URL as read unless uploaded; undocumented fields are not sent) → `assertLiveWritesAuthorized` + `updateBranding` (a failure
  after the upload → `banner_uploaded_not_set`; any failure after the update succeeded → `written_unverified`; a failure keeps the
  previous apply's banner in the last result) → read-back (4 reads, 5 s apart: the draft fields, the banner URL, every other
  branding field, the name, the translations) → the last result.
- **Surfaces.** `createChannelBrandingOwnerCore` (the Web routes only); `agentSurface` / `createChannelBrandingAgentCore` (get,
  save as `factory` or `worker`; no apply) for `src/mcp/factory-channel-deps.ts`, which the Factory route and the channel workers'
  pinned tools (`worker-factory-tools.ts`, saved as `worker`) share; `agentChannelBranding` shapes the get in codes.
  `no-agent-apply.test.ts` scans every MCP and agent path for the apply, the adapter and both primitives.
- **Gateways.** Read: `getChannelBrandingContext`. Write: `insertChannelBanner` (`channelBanners.insert`, media only, ≤ 6 MB) and
  `updateChannelBrandingSettings` (one part). Quota ledger: `channelBanners.insert` 50.
- **Web UI.** «Канал» (`src/components/channel-branding-panel.tsx`) on «Главная» above «Переводы канала»: the name, handle and avatar
  read-only with a YouTube Studio link; description, keywords (comma-separated) and banner (file input, checked in the browser by
  the same `draft.ts`) next to their values on YouTube; Save, «Проверить на YouTube», «Применить» behind `ConfirmDialog`, the last
  result with its code. Routes: `GET/PUT /api/channels/[channelId]/channel-branding`, `GET .../banner`, `GET .../preview`,
  `POST .../apply`.
- **Not yet verified against the real API:** whether YouTube keeps `bannerExternalUrl` exactly as sent, and how it formats keywords;
  the read-back reports either. The first real apply is the live acceptance.

## BL-287 — draft channels, stage 1 (ADR 0079, Proposed)

A draft channel is a channel idea with no YouTube channel. Plan: `docs/roadmap/plans/DRAFT_CHANNEL_PLAN.md` (§7.1 lists what
stage 1 built).

- **Identity rule, one place.** `src/lib/channel-identity/` is a pure leaf (the id generator in `new-id.ts` alone needs
  `node:crypto`). `isDraftChannelId` is the strict shape; `assertBoundChannel` refuses anything with the `ytmdraft-` prefix in any
  case, padded or malformed (`CHANNEL_NOT_BOUND`): fail closed.
- **The write guard is extended, not copied.** `assertWriteChannel` resolves the expected channel from local state first and calls
  `assertBoundChannel` before its live `channels.list(mine)` read; a test pins that every module importing a writing gateway function
  calls `assertWriteChannel`.
- **The proxy is the HTTP choke point.** `draftChannelRouteDecision` (pure, in `route-classes.ts`) runs in `src/proxy.ts` for every
  `/api/*` request and method: a draft id in `/api/channels/<id>/…` is refused unless its folder is a `draft` folder already open.
  Every folder is classified; an unclassified one is refused for a draft and fails the inventory test.
- **Registry.** The truth is the `draft_channels` sync family (one global Automerge document, the image-reviews genesis pattern);
  the `draft_channels` table (schema 132) is a one-way projection. Drafts are never rows of `channels`, so every YouTube loop over
  channels cannot see them.
- **Inventory.** `src/lib/draft-channels/inventory.ts` classifies every table (checked against a freshly migrated schema) and every
  sync family; the set of places a draft's data can live is closed before delete and bind exist.
- **Limits of stage 1.** No route is open for drafts; MCP, CLI, the Producer and the server ticks refuse drafts today only because
  they walk connected channels (tested per surface in stage 4); the owner cannot open a draft yet (overlay, stage 3).

### Stage 2 — agents and workspace (plan §7.2)

- **No credential can exist for a draft session.** Agents on a draft run under `ytmdraft-user:<draft id>`; the one token lookup
  (`db.getUserOAuthTokens`) answers null for it and the `users` writers refuse it -- a layer independent of every `CHANNEL_NOT_BOUND` check.
- **Draft tokens without a Google owner.** `agent-tokens` gets the active-draft check as a port; a draft row verifies only with exactly
  its sentinel user and while the draft is active (read from the local projection on every call). `resolveConnectedChannelUser` is not
  changed: it is null for drafts, so the upload queue, playlists and every other core that resolves a channel's Google user stay closed.
- **Default-deny draft gate, one file.** `src/mcp/draft-tools.ts` holds each endpoint's open list and `assertDraftToolOpen`; the three
  MCP wrappers call it before any handler. A new tool is closed for drafts until a stage opens it deliberately.
- **Drafts are listed apart.** `listWorkspaces` and the Producer's portfolio inputs stay "the connected channels"; drafts are appended
  only where a draft belongs (`listDraftWorkspaces`, the two `list_channels` tools, a draft session's `channel_list`).

### Stage 3a — the owner's draft view (plan §7.3)

- **Overlay, not a session switch.** The Web session stays a real Google user; `users.open_draft_id` (schema 133) is read by
  `channel-access` only (`getActiveChannelId` = open draft ?? selection). CLI and `write-context` read the selection directly and are
  unchanged; an agent process never sees the overlay (`getOpenDraftChannel` answers null under an agent session). The open draft is
  read through the registry, so a draft deleted or bound by the other computer stops being open by itself.
- **Selection still in scope for asserts.** `assertActiveChannel` accepts the open draft and the stored selection: the server ticks and
  the per-channel fan-outs assert a real channel with its connected user, often the owner's own Google user. These paths never pass the
  proxy; over HTTP every `/api/channels/<non-draft id>/…` is refused while a draft is open (review fix 2).
- **The proxy decides by path, the database only when needed.** `openDraftRouteRefused` (pure, `route-classes.ts`) names the YouTube
  routes; only for those the proxy decodes the session JWT (`next-auth/jwt`) and reads the open draft. The inventory test ties every
  credential-building route file to that list (or to an allowance with a reason; none so far).
- **One owner of "which draft is open".** `draft-channels/open-draft.ts` (ports) with `/api/draft-channels/open`; every sign-in clears
  the overlay in NextAuth's `jwt` callback, so a channel switch never needs a separate "close" call.
- **Editorial profile without the FK.** Rebuilt in one transaction (copy, compare every row, drop, rename); the Drizzle definition and
  the baseline `CREATE` no longer declare the reference.

### Stage 3b — the owner's reviews on a draft (plan §7.4)

- **One rule for "connected here".** `draft-channels.isChannelAvailableHere(channelId, isConnected)`: a draft-looking id is decided by
  this computer's registry alone (active only), anything else by the caller's own connected-channel check. Injected as the existing
  port of each module that opens (image-reviews, storyboards, the review-changes check and fingerprint job); the modules themselves
  import nothing new. `withActiveDraftIds` gives the channel lists (four sync families, the Inbox writer).
- **Draft package checks are explicit, not faked.** The scan's channel port says `draft: true`; `packages.ts` skips exactly the checks
  that need a YouTube channel's settings (language baseline, captions switch). Nothing is written to `channels` or to the language /
  publishing settings documents for a draft.
- **The gate is always on in one place.** `package-reviews` `gateOf` forces `required` for a draft id on every reader (scan port,
  changes check, fingerprint job, the owner's screen); the switch refuses to store anything for a draft.
- **MCP opening follows the module.** Each tool opened in `src/mcp/draft-tools.ts` reaches only a local module (no Google client) that
  already takes a draft through the rule above; the worker copies keep their channel pin (another draft or a real channel:
  `CHANNEL_NOT_ACTIVE`).

### Stage 4 — the remaining production surfaces, ticks and the Inbox root (plan §7.5)

- **One rule, every production port.** The "connected here" port of each production module (clip-reviews, generation-plans,
  gemini-media, elevenlabs-speech, video-projects, video-costs, publishing-plans, the media-jobs relay, the media-generation routes, the
  factory's GPU session start) is `draft-channels.isChannelAvailableHere(id, isConnected)`; the runtime test keeps booking only a
  connected channel. No module got a copy of the rule.
- **A draft's folder only while it is active.** `channel-workspaces.getWorkspace` answers `{ configured: false }` for a draft-looking id
  that is not an active draft here, even with its row still stored -- the modules that find a channel only through its folder (voices,
  music library, weekly build, job outputs) refuse a deleted draft before anything is written or paid.
- **MCP.** `src/mcp/draft-tools.ts` lists the stage-4 tools; `assertOpenToolDraftActive` (Factory and Producer-only wrappers) refuses an
  open tool naming a deleted, bound or unknown draft with `CHANNEL_NOT_ACTIVE` before its handler. The worker needs no such check (its
  token verifies only while the draft is active; its tools are pinned to its own channel).
- **YouTube side.** The weekly plan's move port (`composition/publishing-plan-moves.ts`) asserts `assertBoundChannel` before its
  precheck and write. The auto-upload tick, the plan-schedule pass and the live-streams tick skip a draft id (`looksLikeDraftChannelId`)
  -- defence in depth over enumerators that never hold one (`channel-fanout.listChannelConnections`, `autoUploadChannels`, cross-posting's
  `channels` row check, vidIQ's `UC…` argument rule).
- **Inbox root.** `composition/review-notify.reviewNotifyWorkspaceRoot` derives the root from the connected channels' folders; the
  active drafts' folders count only when no connected channel has one here (review fix 5: a draft folder elsewhere made the root
  ambiguous and switched the Inbox off for every channel).

### Review fixes (plan §7.6)

- **Read side in the read gateway.** Every `@/lib/youtube-read-gateway` function that takes a channel id calls
  `channel-identity.assertBoundChannel` before its client; `getAuthenticatedYoutube` / `getAuthenticatedYoutubeAnalytics` call
  `assertNotDraftAgentUser`. `channel-sync.syncChannel` and `video-metadata.listVideos` refuse before resolving credentials.
- **Plan move.** `generation-plans.movePlan` refuses a draft source or destination itself (the MCP gate sees only `…channelId`).
- **Registry reads in unions vs gates.** `draft-channels.listActiveDraftChannelsOrNone` (failure → no drafts, logged once) serves only
  lists that also carry real channels (`withActiveDraftIds`, `reviewNotifyChannels`); `isActiveDraftChannel` / `getActiveDraftChannel` /
  `isChannelAvailableHere` still throw. The projection (`sync-gateway/draft-channels.projectDraftChannels`) skips untrustworthy peer
  records; `isActiveRow` requires a well-formed id.
- **`creative_assets` (schema 134)** rebuilt without its `channels(id)` FK (`rebuildCreativeAssetsWithoutChannelForeignKey`).

## BL-290 — the Producer creates draft channels, stages 1-3 (ADR 0079 Amendment 1, Proposed)

Plan: `docs/roadmap/plans/PRODUCER_DRAFT_CREATE_PLAN.md` (D3–D7, D12, D13). Stage 1 adds two modules and no agent surface yet.

- **`src/lib/agent-token-files/`** (leaf; knows no drafts, channels or database). `createAgentTokenFiles({ tokenDir, fs, getuid })`:
  `pathFor(name)`, `checkDir()` (reads only: a missing folder is fine; refuses a symlink, a non-folder, another user's folder or, on
  POSIX, one with any group/other bit — wider than 0700 is refused, never tightened), `ensureDir()` (creates 0700, the same checks,
  then removes the module's own temp files older than 10 minutes — `STALE_TEMP_FILE_MS`), `inspect(name, lookup)` (after `checkDir`) →
  `free` / `ours` (regular file ≤ 200 bytes whose trimmed SHA-256 the caller's lookup recognizes; carries that `contentSha256`) /
  `conflict`, `writeNew` (temp file `wx` 0600 + fsync, then `link` — EEXIST is a conflict, never an overwrite),
  `replaceOurs(name, key, expectedContentSha256)` (temp, then the file is judged again and must still have that hash — else
  `conflict`, untouched; a vanished file is linked as new — then `rename`). It throws only
  `AgentTokenFileError { kind, errno }` with a fixed message; temp files are removed on every failure. `createAgentTokenFilesCore(home)`
  reads `os.homedir()` only there.
- **`src/lib/draft-channel-provisioning/`** (orchestrator over ports shaped like the real services: `draft-channels` list/get/create,
  `channel-workspaces` validatePath/listWorkspaces/listStoredWorkspaces/setWorkspace, `agent-tokens`
  issueToken/revokeToken/listActiveTokens/findChannelOfHash, `agent-token-files`, fs realpath/isSymlink, the device gate, a lock).
  `create`: validation (D4) → find existing (D5) → nesting → token name and file state (folder checked read-only) → limit (D12) →
  `ensureDir` (the first change: every refusal comes before it) → record → folder → key → file; `rotateKey` (D7), likewise refusals
  before `ensureDir`. "Ours" is this draft's key (`own`) or a leftover key of a draft whose record is deleted or bound (replaceable,
  never `present` / `stale`). "Made on this computer" compares `DraftChannel.createdOnDevice` with the `deviceId` port (the
  bootstrap config's id via `draft-channels.readThisDeviceId`), never the host name; null on either side is never a match. Every create and rotate runs under one lock per process (`processProvisioningLock`, keyed on `globalThis`). Only a
  well-formed draft id ever reaches `setWorkspace` / `issueToken`. Token-file errors map to `DRAFT_TOKEN_*`; nothing carries a key.
- **Supporting changes.** `DraftChannelRecord` / `DraftChannel` gain optional `createdBy` / `workspaceFolder` / `language` (set from
  `DraftChannelOrigin`, validated by `draftChannelOriginSchema`; the Web route's body schema is unchanged; the projection table keeps
  its columns) and `createdOnDevice` (every new draft, from the `deviceId` dependency of `draft-channels`, omitted when the computer
  has no device id; `createdOn`, the host name, is display only). `workspaceRootOf` moved to the pure `channel-workspaces/root.ts`; `review-notify/adapters/fs.ts` re-exports it.
- **Wiring (stage 2, Producer API 1.43.0).** `src/mcp/producer-tools.ts` `PRODUCER_DRAFT_CHANNEL_CREATE_TOOLS` (pinned; in
  `PRODUCER_ONLY_TOOLS`, not in `PRODUCER_DRAFT_TOOLS`), classified `producer-only`; `src/mcp/server.ts` registers
  `producer_draft_channel_create` / `producer_draft_channel_rotate_key` over `ProducerSession.draftChannels` (optional: absent →
  `target_unavailable`), with strict plain-string inputs so the orchestrator's own codes surface, and an unexpected non-domain failure
  answered with a fixed message. `producerRegistration`'s call-log row for them: `target` = a well-formed draft id from the answer or
  refusal, `details` built by `describeDraftChannelCall` (valid JSON within 500 characters). `producer-mcp-endpoint/draft-provisioning.ts`
  builds the orchestrator from the real cores (key label `Producer`, `readThisDeviceId` shared with `draft-channels`, the process
  lock, the Producer's one device mutation gate); `session-deps.ts` loads it on first call and only when the route passes
  `draftChannelTokenFiles` (`createAgentTokenFilesCore()`), so tests always inject a temporary HOME. `producer_list_channels` keeps the
  table's active drafts and adds `createdBy` / `language` from the registry document (null `createdBy` if the document cannot be read).
  `src/lib/producer-mcp-endpoint/draft-channel-tools.test.ts` drives both tools end to end through the real endpoint and wiring.
- **Settings (stage 3).** `src/components/draft-channels-settings-model.ts` (pure) picks the draft card's second line from the
  listed `createdBy` / `createdOn` (`settingsCards.draftChannels.createdByProducerOn` / `createdByProducer`; the owner's drafts keep
  `createdOn`) and names the language in the interface language (`Intl.DisplayNames`, the tag alone when it has no name). The key
  label constant `PRODUCER_DRAFT_KEY_LABEL` lives in `agent-tokens/contracts.ts` (client-safe), used by the Producer wiring at issue
  and by `channel-agent-token-field.tsx` (`settingsCards.token.activeSinceByProducer`). The label is per key row: it says who issued
  that key, so an owner's rotation of a Producer draft's key drops the mark. The AC-PD-36 pin also lists the two Settings readers of
  `language` (they fetch `GET /api/draft-channels` and never send it). AC-PD-04 is tested end to end on a tool-created draft.
