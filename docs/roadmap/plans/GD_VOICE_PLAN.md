# GameDesign voice lines: owner-approved paid batches through ElevenLabs (BL-302)

Status: **done** (stages 1-4). Built on `feature/bl-302-gd-voice` from `dev` 551efea8 (stage 2 core module and schema v138 — §15.1;
stage 3 the role's eight tools, download and preview routes, runner loop, the owner's §12 answers — §15.3; stage 4 owner UI and docs —
§15.4) and merged into `dev` 9997e777 on the owner's «Да, мердж» (TG 7120, 2026-12-28); the Mac was restarted with it (059c873f,
schema 138). ADR 0084 is Accepted; `docs/WRITE_AUTHORIZATIONS.md` carries the entry. Voice conversion stays a later stage 5; live
acceptance (the first real batch) has not happened yet. The sections below are the plan as built, kept for history.

Sources (the requirement):
- Owner TG 7063 (2026-12-28): the GameDesign agent may voice NPC lines through ElevenLabs, the same ElevenLabs account; «каждая платная
  партия — с моим да и ценой (знаки/кредиты)».
- Owner TG 7075: no separate key; a YT Manager feature; the voice tools are added to the EXISTING GameDesign MCP role (ADR 0083, BL-300,
  `src/mcp/gamedesign-server.ts`); shared key, shared credit limits. Flow: voice design from a text description → quote a batch
  (characters + credits) → the OWNER approves that batch in the YT Manager UI → render the batch → files the GD agent downloads.
- Not this repository's work (AGENTS.md §B): the GD agent's catalog, ASR check, local processing, its spend journal and how it runs its
  experiments. Its expected volumes are used below only to size limits and acceptance cases: first use 141 lines, 4,230 characters
  (8,460 with two takes), 7 voice types; an experiment of ~25 lines × 3 base voices + a child voice.

## 1. What exists and what is reused (no second implementation, AGENTS.md §D)

| Need | Existing piece | Gap the build closes |
|---|---|---|
| ElevenLabs HTTP | `src/lib/media-gateway/elevenlabs-api.ts` (the one funnel): `textToSpeech`, `designVoice` (`POST /v1/text-to-voice/design`), `createVoiceFromDesign` (`POST /v1/text-to-voice`) | `textToSpeech` sends only `text` + `model_id`; voice settings and `seed` are added to that same function (no new client) |
| Paid jobs, switch, key, caps, spend share | `src/lib/elevenlabs-speech/` `createJob` (speech), `designVoice`, `limitRefusal`, `usage`, `monthlyLimit`, worker, spend-share across devices | `createJob` and `designVoice` call `connected(channelId)`, which refuses the `agent:` scope; an `agentScope` option is added exactly as BL-300 added it to `createSoundJob` |
| Role's own jobs and files | `ownAgentJob` (pins `kind === "sfx"`), `readAgentSoundFile`, `agent-output-file.ts` (no links, real path inside the role folder, ≤ 4 MiB) | the kind pin becomes a parameter: the sfx tools keep `sfx` only, the voice tools get `speech` only |
| Designed voices | `src/lib/voice-registry/` (draft → approved; approving saves one preview at ElevenLabs; `createVoiceResolver` returns only APPROVED voices of the given scope) | channel-keyed, previews written into the channel's `From YTM/`; it gains the reserved scope `agent:gamedesign` (output root = the role's app-data folder) and refuses that id from every channel caller |
| Role endpoint, token, log, loopback download | `src/mcp/gamedesign-server.ts`, `POST /api/mcp/gamedesign`, `GET /api/mcp/gamedesign/files/<jobId>` (ADR 0083 §1, §4) | eight new tools; the download route serves the role's own speech takes too; a preview route |
| Owner approval of exact content | ADR 0053 + Amendment 1 (System-topic approvals): stored `{action, args}` is the only thing executed; the hash is display only; one-time; expiry; re-check on confirm | the same model, applied to a new local queue (`gamedesign-voice`), decided in the Web UI only |

## 2. Module boundaries (AGENTS.md §M)

- **New feature module `src/lib/gamedesign-voice/`** (contracts / schemas / services / adapters, the house pattern): batches (submit, quote,
  owner decision, withdraw, expiry), the batch runner, the role's views. It imports **no other feature module**: it gets ports —
  `speech` (the new agent-scope functions of `elevenlabs-speech`), `voices` (the `voice-registry` with the role's scope), `usage`
  (limits and used credits, read through `elevenlabs-speech`), `audit`, `clock`, `store`. Wiring in `src/composition/` (next to
  `gamedesignSoundsForProduction` in `speech.ts`, or a new `gamedesign-voice.ts` if `speech.ts` grows too far).
- **No switch of its own (owner's answer to Q7, 28.12).** The module runs on the existing ElevenLabs switch only (the one that governs all
  ElevenLabs spend, `limits.elevenlabsEnabled`): off → the voice tools that would spend or save refuse `elevenlabs_disabled`, the runner
  creates no take and an approved batch waits `paused` (`elevenlabs_disabled`) until the switch is back on. The four sfx tools follow
  the same switch as before; the role's token and the sfx download are unchanged.
- **Failure isolation:** the voice tools are registered behind a lazy port; a failing or absent `gamedesign-voice` makes only those tools
  answer `gamedesign_voice_unavailable`; the sfx tools keep working (test: the module's factory throws → sfx create/get/file still pass).
- `elevenlabs-speech` and `voice-registry` stay unaware of batches: they only gain the scope option. The batch → job binding lives in the
  new module and in one composition function.

## 3. Tools (GameDesign API 1.1.0 → **1.2.0**, additive; the closed list grows from 4 to 12)

All answers are allowlisted like ADR 0083 §1: **credits and characters, never USD, never an absolute path, never the ElevenLabs
`voice_id`, the actor, other computers or the key hint.** Every call is logged on the role's card (refusals too). Local writes pass the
device mutation gate first (`operation_lock_held` / `device_in_recovery_mode`), except `dryRun`.

| Tool | Kind | Input → answer |
|---|---|---|
| `gamedesign_voice_get_status` | read | `{}` → `{ elevenlabsEnabled, keyConfigured, limits {maxCreditsPerJob, maxCreditsPerDay, maxCreditsPerMonth, maxActiveJobs}, used {todayCredits, monthCredits, activeJobs}, month {limitCredits, usedCredits, leftCredits, resetAt}, role {voices, pendingBatches, maxPendingBatches}, batchLimits {maxLines, maxTakes, maxLineChars, maxBatchCredits}, models, outputFormats }` |
| `gamedesign_voice_list` | read | `{ status? }` → `{ voices: [{ voiceId, name, description, status: draft \| approved \| archived, model, previews: [{ previewId, fileName, mimeType, bytes, sha256, durationSeconds, downloadPath, downloadUrl }], approvedPreviewId, createdAt }] }` — only the role's scope, never a channel's voice |
| `gamedesign_voice_design_submit` | local write (paid only after the owner's yes) | `{ voices: [{ name (1–60), description (10–1000), previewText? (100–500: the voice registry's bounds, §15.1) }] (1–5), model?: eleven_ttv_v3, note? (≤ 500), requestId?, dryRun? }` → `{ batch }` status `pending_approval` (or the quote only with `dryRun`) |
| `gamedesign_voice_pick` | free ElevenLabs account write | `{ voiceId, previewId }` → `{ voice }` approved (saves that preview as an account voice through the registry's `approve`, actor `gamedesign-voice`; uses one voice slot and one voice operation, §6) |
| `gamedesign_voice_batch_submit` | local write (paid only after the owner's yes) | `{ lines: [{ lineId ([A-Za-z0-9._-]{1,40}, unique), voiceId (an APPROVED role voice), text (1–500 chars) }] (1–300), takes? (1–3, default 1), model? (a key of `ELEVENLABS_SPEECH_MODELS`, default the module's), outputFormat? (mp3_* only), voiceSettings? { stability, similarityBoost, style (0–1), speed (0.7–1.2), useSpeakerBoost }, seed? (0–4294967295; take n uses seed + n − 1), note?, requestId?, dryRun? }` → `{ batch }` |
| `gamedesign_voice_batch_get` | read | `{ batchId }` → `{ batch }` with per-take `{ lineId, take, status, jobId, credits, fileName, bytes, sha256, downloadPath, downloadUrl }` |
| `gamedesign_voice_batch_list` | read | `{ status?, limit? (≤ 50) }` → `{ batches }` (summaries, newest first, only the role's) |
| `gamedesign_voice_batch_withdraw` | local write | `{ batchId }` → `{ batch }`: before the owner's decision → `withdrawn`; after approval → `stopped` (no new take; queued, unsent takes cancelled; sent ones finish and count) |

`batch` = `{ batchId (gdb_…), kind: design | speech, status, note, quote, contentHash (display only), createdAt, expiresAt, decision {
status, comment, at } | null, progress { takes, done, failed, cancelled, pending, chargedCredits }, pausedReason | null, failedReason |
null }`. Statuses: `pending_approval → approved → rendering ⇄ paused → done | done_with_errors | stopped | expired_unsent | failed`;
`pending_approval → rejected | withdrawn | expired`. `paused` (`pausedReason`: `per_job` (the owner lowered it after the approval), `per_day`, `per_month`, `active_jobs`, `elevenlabs_disabled`,
`elevenlabs_key_missing`) creates no new take and resumes by itself when the reason is gone, within the approval's 7 days; jobs already
queued follow the ElevenLabs module's own switch and key behaviour. `stopped`: the owner's «Остановить» or the role's withdraw — unsent takes
`cancelled` (Q7: there is no separate voice switch; the ElevenLabs switch off pauses, it does not stop). `failed` (`failedReason`: `gamedesign_batch_changed`, `gamedesign_quote_mismatch`): an
integrity check of §5.3 failed; nothing more is sent. A `cancelled` take stays cancelled for good (its request id would only replay the
cancelled job): voicing it is a new batch and a new yes. `quote` = `{ lines, takes, characters, credits, creditsBasis: "1 credit per character (upper bound)", perVoice [{ voiceId, name,
lines, characters }], model, outputFormat, fits { perJob, today, thisMonth }, usedToday, usedThisMonth, limits }`.

Download: `GET /api/mcp/gamedesign/files/<jobId>` (unchanged gate, ADR 0083 §4) also serves the role's own done **speech** takes (log name
`gamedesign_voice_download`); previews: `GET /api/mcp/gamedesign/voices/<voiceId>/previews/<previewId>` (the same gate; real path inside
the role folder). The role downloads each take with `curl` and checks `sha256`, exactly as for sounds.

**Refusal codes** (new ones marked *): `validation_failed`, `gamedesign_voice_unavailable`*,
`elevenlabs_disabled`, `elevenlabs_key_missing`, `elevenlabs_limit_exceeded` (`details.limit` `per_job` + `lineId`, or `per_month` when the
batch alone is over the month's limit), `voice_not_approved` (a draft, archived or unknown role voice — a channel's voice is unknown here),
`gamedesign_batch_too_large`* (over §4's bounds), `gamedesign_pending_limit`* (10 pending per role), `gamedesign_batch_not_found`*
(unknown or not the role's), `gamedesign_batch_request_exists`* (same `requestId`, other content), `gamedesign_batch_invalid_state`*
(withdraw after it finished), `gamedesign_voice_slots_ceiling`* (the role's saved-voice ceiling, §6), `voice_name_taken` (design), `voice_invalid_state` (pick), `operation_lock_held` /
`device_in_recovery_mode`, and on files `elevenlabs_job_not_found` / `elevenlabs_job_not_done` / `elevenlabs_file_too_large` /
`elevenlabs_output_failed`.

## 4. Quote and limits

- **Characters are exact**: `charCount` (code points, audio tags such as `[whispers]` included) of each line × `takes`. A design batch counts
  each voice's preview text (the default preview text when none is given) once per voice.
- **Credits = characters, as an upper bound** (`creditsBasis`). ElevenLabs states 1 credit per character for Eleven v3 on the website and
  that API generations are discounted (UNVERIFIED rate, §11); Flash/Turbo are cheaper. The existing limits already count characters this
  way, so a quote never under-states what the limits will count. Voice design: charged by the preview text's characters, three previews
  per call (help centre; a product guide says billed once for the three — UNVERIFIED which is current; we count once per call, as
  `designVoice` does today, and the account read after the call corrects the month).
- **Bounds per batch** (defaults, constants in the module): ≤ 300 lines, takes 1–3, ≤ 900 takes, ≤ 20,000 credits, ≤ 500 characters per
  line, mp3 formats only (a 500-character line stays far under the 4 MiB download cap at ≤ 192 kbps even for slow speech; WAV would
  not). The first use fits: 141 lines × 2 takes = 282 takes, 8,460 credits.
- **The owner's caps are checked per take, at render, never raised by an approval:** `maxCharsPerJob` (2,000) applies to each take (a
  line), so a line over it is refused at submit (`per_job`); a batch whose total alone exceeds the month's limit is refused at submit
  (`per_month`) because it could never finish; `per_day`, the month's remainder and `active_jobs` are reported in `quote.fits` at submit and
  checked again for every take when it is created. A take refused by a cap **pauses** the batch (`pausedReason: per_day | per_month`) —
  the approval stays, nothing over a cap is sent, the batch resumes after the local midnight / the account's reset and is never re-priced.
- **Feeding a 282-take batch without starving the Operator:** the runner keeps at most 2 of the role's takes queued or running, and only
  while the module's active jobs are below `maxActiveJobs − 1`, so one slot is always left to the Factory Operator and the channels.
- Every take is an ordinary `elevenlabs_speech_jobs` row (kind `speech`, scope `agent:gamedesign`, actor `gamedesign-voice`, §5.4), so it counts in
  this computer's usage, the spend report shared with the other computers and the account month exactly like the Operator's; a design is a
  `voice_design` row. The owner's ElevenLabs card and the Factory's job lists show them (all spend visible, ADR 0083 §2).

## 5. The owner's approval, bound to exactly the quoted batch

Model: ADR 0053 (+ Amendment 1, review 6) — what runs is the **stored** content, never something re-sent by the agent.

1. **Immutable after submit.** `batch_submit` resolves every `voiceId` to the registry's approved voice and stores the canonical content
   `{ schema: "gd-voice-batch/1", kind, model, outputFormat, voiceSettings, seed, takes, lines: [{ lineId, voiceId, providerVoiceId, text,
   characters }] }` with `contentHash = SHA-256(canonical JSON)` and the quote derived from it. There is **no edit tool**: any change (text,
   voice, model, settings, takes, a line added or removed) is a new batch with a new approval; the old one is withdrawn or expires.
2. **The owner decides in the Web UI only** (owner session; no MCP role, no agent token, no Telegram message decides). The approve call
   carries the `contentHash` the screen showed; the store applies one conditional update `pending_approval → approved WHERE content_hash =
   ? AND expires_at > now`. A mismatch is `gamedesign_batch_changed` (the screen reloads), an expired one `gamedesign_batch_expired`, a
   decided one returns its current state (idempotent; a second «Одобрить» changes nothing, «Отклонить» after an approval is refused). The
   decision (who, when, credits approved, the hash) is stored on the batch and written to the app's audit log (`gamedesign_voice:<batchId>`).
3. **Render takes only the stored rows.** Approval starts rendering (default, §12 Q5); the runner builds each take from the stored content.
   Before creating a take it re-checks: status `approved`/`rendering`, the stored content still hashes to the approved hash, the take's
   credits equal its quoted credits, credits charged + reserved + this take ≤ approved credits, and the registry still resolves the line's
   `voiceId` to the same `providerVoiceId` with status `approved` (passed to `elevenlabs-speech` as `expectedProviderVoiceId` and checked
   again under its create lock). A changed or archived voice fails that line's takes (`gamedesign_voice_changed`), never re-voices them.
4. **Idempotency.** Each speech take has a deterministic request id `gdv-<batchId>-<lineId>-t<n>`; `elevenlabs-speech` returns the existing
   job for the same id and content (`getJobByRequest`), so a crash, a restart or a double tick never creates a second paid take. Batch jobs
   are created under their own actor `gamedesign-voice` (not the role's sfx actor `gamedesign`), so the role's own sfx `requestId`s live in
   another namespace and can never collide with or replay a batch take. Take rows move by conditional updates (`pending → created(jobId) →
   done | failed | cancelled`). A take whose outcome is unknown (`unknown_outcome`) is never sent again; a failed take is not retried by the
   batch — re-voicing it is a new batch and a new yes.
4a. **Design batches** are bound the same way. Canonical content `{ schema: "gd-voice-design/1", kind: "design", model: "eleven_ttv_v3",
   previews: 3, voices: [{ designId (d1…d5), name, description, previewText (resolved: the module's default preview text when none was
   given), characters }] }`; one row per voice in `gamedesign_voice_takes` (`line_id = designId`, take 1). `designVoice` calls ElevenLabs
   inline (no worker queue, no request id), so the send rule is ADR 0053's: the runner claims the row `pending → sending` (conditional
   update, `sent_at` stored) **before** the call, then `done (voiceId, jobId) | failed`; a row found `sending` after a restart, or older
   than the design call window, becomes `unknown_outcome` and is never sent again. A name already used by a role voice (not archived) is
   refused at submit (`voice_name_taken`) and re-checked before the call (row `failed`, no call).
5. **Expiry.** A pending batch expires after 72 hours; an approved batch sends takes for 7 days after the approval, then the unsent ones are
   cancelled (`expired_unsent`).
6. **Only one path makes the role's speech:** `elevenlabs-speech` `createJob` / `designVoice` with `agentScope` are called only by the
   `gamedesign-voice` composition (an inventory test greps `src/` for other callers), and the role has no direct create tool.

## 6. Voice design and voice slots

- A design batch, once approved, runs one `designVoice` call per voice (3 previews each, the existing Voice Design v3 path) through the
  registry's `design` with the role's scope; previews land in `<appDataDir>/agent-sounds/gamedesign/elevenlabs/voices/<voiceId>/` and are
  downloadable by the role. The voice is a **draft** until picked.
- `gamedesign_voice_pick` saves one preview as an account voice (`POST /v1/text-to-voice`, free in credits). It takes **one custom voice
  slot and one monthly voice operation** of the shared account (help centre: Starter 10 slots / 65 operations, Creator 30 / 95), shared with
  the channels' voices, and these are not counted by any character limit. So the role gets a ceiling of saved voices (default 10,
  `gamedesign_voice_slots_ceiling`), and ElevenLabs' own refusal when the account is full is passed through as `elevenlabs_unavailable`
  with its message (exact error shape UNVERIFIED). Archiving a role voice in YT Manager does not free the account slot; the owner deletes it
  in ElevenLabs (stated on the card).
- Never sent: `reference_audio_base64` (the design endpoint accepts reference audio; that is outside «designed voices only»).

## 7. Voice conversion (speech-to-speech): not in this plan

The stated experiment has 5 of its 10 timbres by voice conversion. The owner's standing rule (TG 2026-10-29 msg 3816: «designed voices
only, no cloning anywhere») is enforced by `src/lib/media-gateway/no-clone.test.ts` and the gateway's "deliberately absent" note, which name
speech-to-speech. Building it needs the owner's explicit lifting of that rule for this role (§12 Q1); it is not planned here. ElevenLabs'
reference page fetched on 2026-12-28 shows the path as `POST /v1/voice-changer/{voice_id}` (multipart `audio`, `model_id` e.g.
`eleven_multilingual_sts_v2`, `seed`, `remove_background_noise`), and the API pricing page lists "Voice Changer … $0.12 per minute".
**Risk:** the guard's endpoint pattern matches `/v1/speech-to-speech`, not `voice-changer`; widening the guard is a small hardening fix
worth doing in stage 2 regardless of Q1. Alternatives inside the current rule: the 5 extra timbres as 5 more designed voices (a design
batch), or the role's local processing.

**Owner's answer to Q1 (28.12): voice conversion YES, but only INTO the role's own registry-designed voices** — no IVC/PVC cloning, no
real people's voices. It is **not built in stages 2–4**: the no-clone guard stays exactly as it is until a separate **stage 5 — voice
conversion into designed voices** (§13), which unblocks `POST /v1/voice-changer/{voice_id}` only for targets that are approved
registry-designed voices of this role (scope `agent:gamedesign`), never a channel's voice, never an uploaded/cloned voice; its own
approval path (a paid batch with a quote, like speech), input-audio bounds and acceptance criteria are written at that stage.

## 8. Owner UI

Settings → «ИИ-агент» → the GameDesign card gets a section **«Озвучка»** (no switch of its own, Q7: it states that the ElevenLabs
switch governs it): the role's voices (name, description, status, preview players), and **«Партии на одобрение»** at the top when any is pending:

- per batch: kind (дизайн / озвучка), the agent's note, lines, takes, voices (name + description), model, format, **characters, credits and
  the list-price USD estimate** (USD shown to the owner only), whether it fits today's / this month's limits (and how much is left), the
  expiry; expandable full table of lines (line id, voice, text, characters);
- buttons «Одобрить за N кредитов» (an inline confirm row, no native dialog) and «Отклонить» (comment optional);
- running and finished batches below with progress, paused reason and «Остановить».

Owner routes (session, same-origin): `GET /api/gamedesign-voice/batches`, `POST …/<batchId>/approve` `{ contentHash }`, `…/reject`
`{ comment? }`, `…/stop` (no settings route, Q7). Every text is a UI-text key in every language (BL-152).
Default (§12 Q4): reachable from the owner's phone through the proxy's remote gate like the other owner decisions; the token routes stay
Mac-only.

## 9. Data and schema

- Schema **v138** (or the next free number when stage 2 builds it), additive, device-local (not in a snapshot or sync family; the role's endpoint is loopback on one computer):
  `gamedesign_voice_batches` (`batch_id` pk, `role`, `kind`, `status`, `request_id` + `request_hash` unique per role, `content_json`,
  `content_hash`, `quote_json`, `note`, `created_at`, `expires_at`, `decided_at`, `decided_by`, `decision_comment`, `approved_hash`,
  `approved_credits`, `paused_reason`, `finished_at`, `updated_at`) and `gamedesign_voice_takes` (`batch_id`, `line_id`, `take`, unique
  together; `request_id`, `job_id`, `status`, `credits`, `charged_credits`, `error_code`, `updated_at`). No setting of its own (Q7).
- Voices: rows in the existing `channel_voices` with `channel_id = 'agent:gamedesign'` (no schema change); jobs: the existing
  `elevenlabs_speech_jobs`. Files: `<appDataDir>/agent-sounds/gamedesign/elevenlabs/<jobId>/take-1.mp3` and `…/voices/<voiceId>/`.
- Not in snapshots, not synced: a second computer neither sees nor runs this role's batches (it has no role endpoint traffic anyway).

## 10. Risks

1. **Spend size**: the first use is 8,460 credits — 85 % of the default daily cap and 28 % of the default 30,000 monthly — shared with the
   channels. The quote's `fits` and the screen's «осталось» make it visible; caps are never raised by an approval.
2. **Voice slots** (§6) can run out for the channels too; the role ceiling and the card's warning mitigate it.
3. **Unverified API facts** (§11): `voice_settings` / `seed` on `textToSpeech`, credits per character on the API, error shape when slots are
   full. First real call is the owner's batch; the module stores ElevenLabs' answer and the account read corrects the month.
4. **Approval by a stolen owner session** — the same exposure as every owner decision (password session, pinned login); no new gap.
5. **Plaintext role token on the agent side** — unchanged (RISK-105, RISK-117).
6. **The no-clone guard misses the `voice-changer` path** (§7).

## 11. ElevenLabs API facts (fetched 2026-12-28 through a summarising fetcher; to be re-read by stage 2 before coding)

- Voice design `POST /v1/text-to-voice/design` — https://elevenlabs.io/docs/api-reference/text-to-voice/design : `voice_description`
  (required), `model_id` (`eleven_multilingual_ttv_v2` default, `eleven_ttv_v3`, `eleven_ttv_v4`), `text` (100–1000 characters) or
  `auto_generate_text`, `loudness`, `seed`, `guidance_scale`, `should_enhance`, `quality`, `reference_audio_base64`, `prompt_strength`,
  `?output_format=`; answer `previews[].{audio_base_64, generated_voice_id, media_type, duration_secs, language}`, `text`. No price on the page.
- Save a voice `POST /v1/text-to-voice` — https://elevenlabs.io/docs/api-reference/text-to-voice/create : `voice_name`,
  `voice_description`, `generated_voice_id`, `labels?` → `voice_id`. No price or slot statement on the page.
- Speech `POST /v1/text-to-speech/{voice_id}` — https://elevenlabs.io/docs/api-reference/text-to-speech/convert : `text`, `model_id`,
  `language_code`, `voice_settings { stability, similarity_boost, style, use_speaker_boost, speed }` (no numeric ranges on the page), `seed`
  (0–4294967295, determinism not guaranteed), `previous_text` / `next_text`, `apply_text_normalization`, `?output_format=`.
- Voice changer — https://elevenlabs.io/docs/api-reference/speech-to-speech/convert (shows `POST /v1/voice-changer/{voice_id}`).
- Prices — https://elevenlabs.io/pricing/api : TTS $0.08 / 1K characters (Eleven v4, v3, Multilingual v2), $0.04 (v4 Turbo, Flash/Turbo);
  Voice Changer $0.12/min; no credits-per-character rate and no voice-design price stated.
- Eleven v3: "1 credit per character on the website", API "discounted" —
  https://elevenlabs.io/docs/help-center/product/core-capabilities/text-to-speech/how-much-does-it-cost-to-generate-using-eleven-v3-alpha
- Voice design cost: charged by the preview text's characters, three options per generation —
  https://elevenlabs.io/docs/help-center/product/voices/voice-design/how-much-does-voice-design-cost.md
- Slots and voice operations per tier (Free 3/55, Starter 10/65, Creator 30/95, Pro 160/290) —
  https://elevenlabs.io/docs/help-center/account/general/how-many-voice-slots-do-i-get-per-tier-and-how-can-i-increase-it.md

**UNVERIFIED:** the API credit rate per character (we count 1 as the upper bound); whether three previews are billed once; whether
designed voices take a slot (the slot page does not say; we assume they do); the error when slots are full; numeric ranges of
`voice_settings` (the plan's 0–1 and speed 0.7–1.2 are assumptions to re-check); the owner's current tier; the capabilities page
(https://elevenlabs.io/docs/capabilities/voice-design) answered 403 to the fetcher; the voice-changer path name.

## 12. Вопросы владельцу (у каждого — ответ по умолчанию)

1. **Смена голоса (voice conversion) нарушает ваше правило «только придуманные голоса, никакого клонирования».** Разрешить его для
   GameDesign? *По умолчанию: нет, не строим. 5 «конверсионных» тембров эксперимента — либо 5 дополнительных придуманных голосов
   (дизайн), либо обработка на стороне GD.*
   Ответ владельца 28.12: да, но только В собственные придуманные голоса роли из реестра (без IVC/PVC-клонирования, без голосов
   реальных людей); не строится в этапах 2–4 — отдельный этап 5 (§7, §13), охрана no-clone пока без изменений.
2. **Дизайн голоса тоже платный** (символы текста-образца, 3 варианта за раз). Тоже через ваше «да»? *По умолчанию: да, отдельной
   партией «дизайн» с ценой.*
   Ответ владельца 28.12: по умолчанию — дизайн отдельной платной партией с ценой через «да» владельца.
3. **Сохранение выбранного голоса бесплатно, но занимает место для голосов в аккаунте ElevenLabs** (их общее число зависит от тарифа и
   делится с каналами). Кто выбирает вариант и сколько мест отдать GD? *По умолчанию: выбирает агент GD сам, не больше 10 голосов; на
   карточке видно, сколько занято. Какой у вас тариф ElevenLabs сейчас?*
   Ответ владельца 28.12: по умолчанию — выбирает агент GD, не больше 10 голосов; вопрос о тарифе без ответа, остаётся значение по
   умолчанию.
4. **Одобрять партии можно и с телефона** (как другие ваши решения), или только на Mac? *По умолчанию: и с телефона.*
   Ответ владельца 28.12: по умолчанию — и с телефона.
5. **Начинать озвучку сразу после вашего «да»?** *По умолчанию: да; партия, упёршаяся в дневной лимит, ждёт следующего дня сама.*
   Ответ владельца 28.12: да — одобренная партия озвучивается сразу; упёршаяся в дневной лимит ждёт следующего дня.
6. **Срок:** партия ждёт вашего ответа 3 дня, одобренная озвучивается в течение 7 дней. *По умолчанию: так.*
   Ответ владельца 28.12: окно одобрения 72 ч — как построено.
7. **Отдельный выключатель «Озвучка GameDesign»** (выключен, пока вы его не включите; звуковые эффекты он не трогает). *По умолчанию:
   есть, выключен.*
   Ответ владельца 28.12: НЕТ отдельного выключателя — модуль работает только от существующего выключателя ElevenLabs; выключатель
   этапа 2 (настройка `gamedesign_voice_settings`) удалён в этапе 3, маршрута `PUT /api/gamedesign-voice/settings` в этапе 4 нет.

## 13. Stages (one branch `feature/bl-302-gd-voice`, merged into `dev` once, after the owner's «да, мерджи»)

| Stage | Scope (a complete, testable unit) | Budget |
|---|---|---|
| 1 (this) | Plan, ADR 0084 (Proposed), WRITE_AUTHORIZATIONS proposed entry, BL-302 row | done |
| 2 — core | `elevenlabs-speech`: `agentScope` on `createJob` and `designVoice`, `expectedProviderVoiceId`, the kind parameter of `ownAgentJob`/file read; gateway `textToSpeech` `voice_settings` + `seed`; widen the no-clone endpoint pattern (§7); `voice-registry`: reserved scope (output root, refusal from channel callers); new `src/lib/gamedesign-voice/` (contracts, schemas, services: submit/quote/hash, decide, withdraw, expiry, runner step) with the store adapter and migration v138 (or the next free number at build time); service-level tests for AC-1…AC-8, AC-10, AC-12 (runner and service halves), AC-13, AC-14, AC-19, AC-21…AC-25, and the service halves of AC-9 (disabled refusal, cancel) and AC-11 (scope refusal from channel callers, `vc_1` refused, sfx kind pin) | ≤ 100 calls |
| 3 — role surface | 8 tools in `gamedesign-server.ts` (GD API 1.2.0, closed-list test updated), allowlisted views, the download route for speech takes, the preview route, the runner tick (instrumentation; the ElevenLabs switch only, Q7), endpoint tests for the tool halves of AC-9 and AC-11, AC-16…AC-18, AC-20 and AC-25 through the tool | ≤ 100 calls |
| 4 — owner UI + docs | the «Озвучка» section and owner routes, UI-text keys in every language, ADR 0084 → Accepted wording, WRITE_AUTHORIZATIONS final, SYSTEM_MAP / ARCHITECTURE / `docs/system/agent-operations.md` / ROADMAP_STATUS; route tests for AC-15 and the route half of AC-12 (double «Одобрить», «Отклонить» after approval, `gamedesign_batch_changed` / `_expired`); full `npm test`, lint, build; independent review before the merge question | ≤ 100 calls |
| 5 — voice conversion into designed voices (owner's Q1, 28.12; not started, needs its own assignment) | unblock `POST /v1/voice-changer/{voice_id}` in the no-clone guard ONLY for approved registry-designed voices of this role (never a channel voice, never IVC/PVC or a real person); a paid conversion batch through the owner's yes like speech (§5); input-audio bounds and the quote basis (per minute, §11) and its acceptance criteria are written at that stage | — |

## 14. Acceptance criteria (from the requirement; expected values by hand, AGENTS.md §L)

Fixture unless stated: ElevenLabs switch ON, key stored, limits per job 2,000 / per day 10,000 / per month 30,000 / active
5, nothing used; role voices `gv_a` "Guard" and `gv_b` "Child" approved, `gv_c` draft; channel UC1 has an approved voice `vc_1`.

- **AC-1 quote**: lines L1 "Halt! Who goes there?" (21 characters) and L2 "Run!" (4), voice `gv_a`, takes 2 → `quote.characters = 50`,
  `credits = 50`, `perVoice = [{ gv_a, lines 2, characters 50 }]`, `fits.today = true`; `dryRun` stores nothing (no batch, no job).
- **AC-2 first-use size**: 141 lines totalling 4,230 characters, takes 2 → `characters = credits = 8,460`, accepted (≤ 20,000).
- **AC-3 unapproved batch refused**: a submitted batch in `pending_approval` produces no ElevenLabs job and no API call after any number
  of runner ticks; the role has no tool that starts it.
- **AC-4 changed batch refused**: approving with a `contentHash` other than the stored one → `gamedesign_batch_changed`, status stays
  `pending_approval`; changing a stored line in the DB after approval → the runner sends nothing more and marks the batch failed
  with `failedReason: gamedesign_batch_changed`; a new submit with one character changed gets a different `contentHash` and its own `pending_approval`.
- **AC-5 voice changed after approval**: `gv_a` archived after approval → its takes `failed` with `gamedesign_voice_changed`, no job
  created for them; takes of `gv_b` proceed; status `done_with_errors`.
- **AC-6 per-job cap and line cap**: owner's per-job limit set to 300 → a line of 301 characters → `elevenlabs_limit_exceeded`,
  `details.limit = per_job`, `lineId` named; 300 → accepted. Per-job 2,000 (default): 501 characters → `validation_failed` (line cap), 500
  → accepted; the per-job limit applies to each take, never to the batch total (8,460 is not refused by a 2,000 per-job limit).
- **AC-7 day cap at render (boundary)**: three lines of 10 characters, takes 2 (60 credits), day cap 100: used 40 → all 6 takes created
  (40 + 60 = 100, not over); used 41 → 5 takes created, the 6th not, batch `paused` with `per_day` (41 + 50 = 91, + 10 = 101 > 100); after
  the local midnight the 6th is created; the approval is not repeated.
- **AC-8 month cap**: a batch whose credits alone exceed the month's limit → refused at submit with `per_month`.
- **AC-9 switch off** (amended 28.12, justification: «ответ владельца Q7, 28.12» — there is no separate voice switch, so the former
  «voice switch OFF → `gamedesign_voice_disabled`, approved batch `stopped`, sfx still works» has no subject; the ElevenLabs switch is
  the only one, and sfx follows it too): ElevenLabs switch OFF → `gamedesign_voice_batch_submit`, `_design_submit` and `_pick` refuse
  `elevenlabs_disabled` (nothing stored, nothing sent); a dry run answers `allowed: false` with that refusal; the owner may still approve a
  pending batch (no switch precondition on the decision), and that batch, like every approved one, becomes `paused`
  (`elevenlabs_disabled`) at the next tick with no new take and resumes by itself when the switch is back on. Takes already queued
  at the switch-off follow the ElevenLabs worker (failed `elevenlabs_disabled`, charged 0) and are not re-sent by the batch (a new batch
  re-voices them) — an accepted consequence, see §15.3.
- **AC-10 key missing** → `elevenlabs_key_missing` on submit; an approved batch becomes `paused` (`elevenlabs_key_missing`), nothing is
  sent, and resumes once a key is stored.
- **AC-11 isolation**: `gamedesign_voice_batch_get` of an unknown id → `gamedesign_batch_not_found`; `gamedesign_voice_list` never shows
  `vc_1`; a batch line naming `vc_1` → `voice_not_approved`; `gamedesign_sfx_get_job` on a voice take's job id →
  `elevenlabs_job_not_found`; the Factory and Producer tool lists contain no `gamedesign_voice_*` tool; any channel caller naming
  `agent:gamedesign` (Factory voice design / list / speech) → `validation_failed`.
- **AC-12 double approve / double render**: a second «Одобрить» returns the batch unchanged (one audit entry, one decision); «Отклонить»
  after approval → refused; two runner ticks at once, or a restart between creating a job and storing its id, create exactly one
  ElevenLabs job per take (deterministic request id; `replayed`).
- **AC-13 expiry**: pending 72 h + 1 s → `expired`, approve → `gamedesign_batch_expired`; approved 7 days ago with unsent takes → those
  takes `cancelled`, batch `expired_unsent`.
- **AC-14 approved credits ceiling**: a take whose credits differ from its quote (corrupted row) → not created, batch `failed` with
  `gamedesign_quote_mismatch`; charged + reserved never exceeds `approved_credits`.
- **AC-15 who approves**: the approve route without an owner session → 401; with the GameDesign token → refused; no MCP tool of any role
  changes a batch's decision.
- **AC-16 withdraw**: pending → `withdrawn` (approve then → refused); approved with 3 of 6 takes sent → `stopped`, the unsent 3 cancelled.
- **AC-17 allowlist**: no role answer contains `estimateUsd`, `costUsd`, `localPath`, `providerVoiceId`, `createdBy`, a hostname or
  `agent:gamedesign`.
- **AC-18 download**: a done take → the bytes with `X-Content-SHA256` equal to `batch_get`'s `sha256`; another role's or a channel's job →
  404 `elevenlabs_job_not_found`; a preview outside the role folder (symlink) → `elevenlabs_output_failed`.
- **AC-19 voice slots ceiling**: with 10 picked role voices, the 11th pick → `gamedesign_voice_slots_ceiling`, nothing sent.
- **AC-20 module failure**: the `gamedesign-voice` factory throws → the 8 voice tools answer `gamedesign_voice_unavailable`, the 4 sfx tools
  pass their existing tests.
- **AC-21 design quote**: voices "Sentry" (preview text of 120 characters) and "Kid" (150) → `characters = credits = 270`, `voices 2`;
  a voice without a preview text is counted at the character count of the module's default preview text; `dryRun` stores nothing.
- **AC-22 unapproved design sends nothing**: a pending design batch makes no `designVoice` call and no registry row after any ticks.
- **AC-23 design idempotency**: two runner ticks at once → exactly one `designVoice` call per voice; a row left `sending` by a crash →
  `unknown_outcome` at the next start, no second call, the batch `done_with_errors`.
- **AC-24 design names**: a voice named "guard" while the role has an approved "Guard" → `voice_name_taken` at submit; two equal names in
  one batch → `validation_failed`; the channel voice `vc_1`'s name does not collide (another scope).
- **AC-25 pick**: a done design with previews p1–p3 → pick p2 → the voice `approved` with `approvedPreviewId = p2`, exactly one save call,
  and a speech batch may name it; pick on an approved voice → `voice_invalid_state`; pick of `vc_1` → `voice_not_found`.

## 15. Handoff notes

### 15.1 Stage 2 (core) — done (2026-12-28, three commits on `feature/bl-302-gd-voice`)

Built: the seams (`elevenlabs-speech` `createJob`/`designVoice` `agentScope`, `expectedProviderVoiceId`, the agent speech schema with
`voiceSettings`/`seed`, `ownAgentJob` kind parameter, `cancelAgentJob`; gateway `elevenlabsSpeechBody`; worker passes settings and seed;
`voice-registry` reserved scope + `createAgentVoiceRegistryForProduction`; no-clone guard covers `voice-changer`), schema **v138**
(`gamedesign_voice_batches`, `gamedesign_voice_takes`, device-local; setting `gamedesign_voice_settings`), the module
`src/lib/gamedesign-voice/` (contracts, schemas, services with role / owner surfaces, store adapter, boundaries test) and the wiring
`src/composition/gamedesign-voice.ts` (`createGamedesignVoicePorts` pure, `gamedesignVoiceForProduction` lazy → `gamedesign_voice_unavailable`).
Acceptance tests (service halves) in `src/composition/gamedesign-voice.test.ts`: AC-1…AC-8, AC-9/10 (service), AC-11 (service), AC-12…AC-14,
AC-16 (service), AC-19, AC-21…AC-25, §M. Not built: no MCP tool, route, runner loop or UI.

Deviations and choices (for the review): (1) design `previewText` is 100–**500** and `description` ≥ 10 — the registry's bounds, so an
approved design never fails at render on them (plan §3 said 100–1000); (2) a take over a per-job limit lowered after approval pauses the
batch with the extra reason **`per_job`** (spends nothing, resumes if the owner raises it); (3) a pending batch expires AT the 72 h mark
(approve needs `expires_at > now`); (4) `contentHash` = SHA-256 of the stored `content_json` string, built in a fixed key order (no generic
canonicaliser); (5) Q1, Q2 and Q5 are structural (no conversion function; `design` batch kind; the runner picks approved batches),
Q3/Q6/Q7 are constants in `GAMEDESIGN_VOICE_DEFAULTS`, Q4 belongs to the owner routes; (6) the ElevenLabs reference was not re-fetched:
`voice_settings`/`seed` stay UNVERIFIED (§11); (7) the owner's decision is audited through `video_edit_audit_events` with
`channel_id = 'agent:gamedesign'`, `video_id = 'gamedesign_voice:<batchId>'` (the voice-castings pattern).

Review fixes in the same stage: the role's ≤ 2 in-flight takes are counted across ALL its batches (oldest approval first); `pick` also
needs the ElevenLabs switch and key; `approve` is refused while the voice switch is off (the batch keeps waiting); a real-libSQL test of
the v138 helpers (`src/lib/db-gamedesign-voice.test.ts`) found and fixed the request-id uniqueness check (the driver's error carries
it on `cause`). Two test expectations of the first draft were the test's own arithmetic, corrected: AC-4 cancels 3 takes (3 lines × 1
take), AC-13 checks 72 h − 1 s / + 1 s (the plan states only + 1 s).

**Superseded by the owner's Q7 answer (28.12, stage 3):** the separate voice switch above (setting `gamedesign_voice_settings`,
`gamedesign_voice_disabled`, `approve` refused while it is off, «switch off → stopped») was removed; the module runs on the ElevenLabs
switch only (§2, AC-9 amended).

Open for stage 3 (not fixed in stage 2): (a) `tick` holds the module lock across the inline design call (up to 270 s per voice), so an
owner approve / role submit waits behind it — claim under the lock, call outside it; (b) a job created by ElevenLabs' module while its
take row is still `pending` (a crash in that window) and then a stop / failure / expiry: the row becomes `cancelled` but the queued job
is still sent — on stop, look the job up by its request id (`getJobByRequest`) and cancel it; (c) settled batches stay in the tick's
list (limit 200) — bound them by `finished_at`; (d) §11 not re-read.

### 15.2 Handoff for stage 3 (role surface: MCP tools, download/preview routes, runner) and stage 4 (owner UI)

Read: this plan §3, §8, §14 (AC-9/11 tool halves, AC-15…AC-18, AC-20); `src/lib/gamedesign-voice/contracts.ts` (types, codes) and
`services.ts` bottom (`gamedesignVoiceRoleSurface`, `gamedesignVoiceOwnerSurface`, `tick`, `recoverOnStart`);
`src/composition/gamedesign-voice.ts` (`gamedesignVoiceForProduction`, `GAMEDESIGN_VOICE_JOB_ACTOR`); `src/mcp/gamedesign-server.ts` and its
tests (the four sfx tools, the call log, the closed tool list); `src/app/api/mcp/gamedesign/files/` route; `src/instrumentation.ts` (~line 597, the ElevenLabs worker loop)
(where the ElevenLabs worker loop starts).

- **Tools** (GD API 1.1.0 → 1.2.0): the eight `gamedesign_voice_*` tools map 1:1 to the role surface (`getStatus`, `listVoices`,
  `submitDesign`, `pick`, `submitSpeech`, `getBatch`, `listBatches`, `withdraw`), each through `gamedesignVoiceForProduction()` (a throw →
  `gamedesign_voice_unavailable`; the sfx tools never call it — AC-20 test with a throwing factory). The answers are already allowlisted
  (no `providerVoiceId`, USD, paths, actor, scope id); add per-take `fileName`, `bytes`, `sha256`, `downloadPath`, `downloadUrl` for done
  takes from `getAgentSoundJob(jobId, "gamedesign", "gamedesign-voice", "speech")` outputs, and preview `downloadPath`/`downloadUrl`. Log
  each call on the role's card (`target` = batch id).
- **Download**: the files route also serves the role's done speech takes: `readAgentSoundFile(jobId, "gamedesign", "gamedesign-voice",
  "speech")` after the sfx read answers `elevenlabs_job_not_found` (log name `gamedesign_voice_download`). **Preview route**
  `GET /api/mcp/gamedesign/voices/<voiceId>/previews/<previewId>`: the role registry's `previewFile("agent:gamedesign", …)` path, read
  with `readAgentOutputFile` (links / outside the role folder → `elevenlabs_output_failed`, AC-18).
- **Runner**: in the server loop next to the ElevenLabs worker, `recoverOnStart()` once, then `tick()` every ~30 s (it pauses batches
  itself when the ElevenLabs switch is off; cheap when there is nothing to do). Restart needed after the merge.
- **Owner UI + routes (stage 4)**: `GET /api/gamedesign-voice/batches`, `POST …/<batchId>/approve` `{ contentHash }`, `…/reject`
  `{ comment? }`, `…/stop` over `gamedesignVoiceOwnerSurface` (owner session only; the GameDesign token refused — AC-15; NO
  settings route and NO switch, Q7 28.12); the «Озвучка» section of the GameDesign card (a line saying the ElevenLabs switch governs it, voices, «Партии на
  одобрение» with «Одобрить за N кредитов» inline confirm and «Отклонить», running batches with «Остановить»), the list-price USD estimate
  shown to the owner only (compute from the quote's credits and `listPriceUsd` in the route/composition, never in the role's answers);
  every text a UI-text key in every locale (BL-152); then ADR 0084 → Accepted, WRITE_AUTHORIZATIONS final, SYSTEM_MAP / ARCHITECTURE /
  `docs/system/agent-operations.md` / ROADMAP_STATUS.

### 15.3 Handoff for stage 4 (owner UI + docs) — stage 3 done (2026-12-28, four commits on `feature/bl-302-gd-voice`, 82ab492a…)

**Done in stage 3.**
- The owner's answers (TG 7105–7108) applied first: **Q7** — no voice switch of its own (setting `gamedesign_voice_settings`, code
  `gamedesign_voice_disabled`, `setEnabled`/`getSettings` removed; v138 untouched, the switch was an `app_settings` key); the module runs on
  the ElevenLabs switch only; approval has no switch precondition (approved while off → `paused`). AC-9 and the §14 fixture amended
  («ответ владельца Q7, 28.12»); **Q1** — stage 5 (§7, §13); Q2–Q6 recorded under §12.
- Tools: the eight `gamedesign_voice_*` in `src/mcp/gamedesign-server.ts` (names :37, views from :169, tools from :378; GD API **1.2.0** :20),
  built per call through `gamedesignVoiceRoleForProduction` (`src/composition/gamedesign-voice.ts:234`, dynamic import: a broken module →
  `gamedesign_voice_unavailable`, sfx untouched — every old sfx test now runs with a throwing voice factory). Answers are allowlists;
  a done speech take carries `fileName`, `mimeType`, `bytes`, `sha256`, `downloadPath`/`downloadUrl` (from the job's stored output,
  `createGamedesignVoiceFiles.takeMeta`, :147); previews carry `downloadPath`/`downloadUrl`. Writes pass the device gate; each call logged
  with `target` = batch / voice id.
- Downloads: `src/app/api/mcp/gamedesign/role-download.ts` (the shared gate + answer, extracted from the files route); the files route
  falls back to the role's done speech take only on the sfx read's `elevenlabs_job_not_found` (log `gamedesign_voice_download`;
  unknown ids keep the old answer and log name); new `GET /api/mcp/gamedesign/voices/<voiceId>/previews/<previewId>` (log
  `gamedesign_voice_preview_download`; channel voice → 404 `voice_not_found`; link out of the role folder → 503
  `elevenlabs_output_failed`). `readAgentOutputFile` is now exported by `elevenlabs-speech` (one bounded reader, §D).
- Runner: `src/instrumentation.ts:619–641` — its own loop next to the ElevenLabs worker, device gate, `recoverOnStart()` once before the
  first `tick()`, then every 30 s, never overlapping; a load failure only logs.
- Tests (expected values by hand): `src/mcp/gamedesign-server.test.ts` (AC-20, AC-1/AC-3/AC-17 + per-take files, AC-9, device gate,
  AC-11, AC-16, AC-25/AC-21 through the tools), `src/app/api/mcp/gamedesign/files/[jobId]/route.test.ts` (AC-18 takes and previews), the
  shared fixture moved to `src/test-support/gamedesign-voice-harness.ts`. Focused runs only (no full suite / build in this stage).

**Left for stage 4.** Owner routes over `gamedesignVoiceOwnerSurface` (`listBatches`, `getBatch`, `approve`, `reject`, `stop`,
`getStatus`, `listVoices` — no settings route, Q7) with AC-15 and the route half of AC-12; the «Озвучка» section (no switch; a line that
the ElevenLabs switch governs it; the list-price USD for the owner only); UI-text keys in every locale; ADR 0084 → Accepted,
WRITE_AUTHORIZATIONS final, SYSTEM_MAP / ARCHITECTURE / `docs/system/agent-operations.md` (the GameDesign row still says four tools,
GD API 1.1.0) / ROADMAP_STATUS; full `npm test`, lint, build; independent review. A server restart is needed after the merge (new loop).

**Open risks (carried, not fixed here).** (a) `tick` holds the module lock across the inline design calls: a design batch of 5 voices can
hold it up to 5 × 270 s; the role's submit / pick / withdraw and the owner's approve / reject / stop wait behind it (reads do not) —
now live with the runner; claim under the lock, call outside it.
(b) A take whose job was created but whose row is still `pending` (a crash in that window) and that is stopped / expired before the next
tick replays it: the row is `cancelled` but the queued job still runs — look it up by its request id and cancel it (needs an
`elevenlabs-speech` lookup by request id; the window is ≤ one tick after a restart). (c) Settled batches stay in the tick's list (limit
200) — bound by `finished_at`. (d) §11 not re-read. (e) Q7 consequence: takes already queued when the owner turns ElevenLabs off are
failed by its worker (`elevenlabs_disabled`, not charged) and are not re-sent by the batch (a new batch and a new yes) — AC-9 states it.
(f) `restart-when-idle` does not wait for an inline design call; a restart during one leaves an `unknown_outcome` (never re-sent).

### 15.4 Handoff for stage 4b (docs, full suite, build, independent review) — stage 4a done (2026-12-28, three commits on `feature/bl-302-gd-voice`)

**Done in stage 4a.**
- **Owner routes** (`src/app/api/gamedesign-voice/handlers.ts:46`, six `route.ts` files under `src/app/api/gamedesign-voice/`):
  `GET /api/gamedesign-voice/batches` (the card's overview `{ status, voices, batches }`: every `pending_approval` batch first — a separate
  read, so an old pending one never falls off — then the newest others, limit 50), `GET …/batches/<batchId>` (lines / design voices,
  takes, settings), `POST …/<batchId>/approve` `{ contentHash }`, `…/reject` `{ comment? }`, `…/stop`, and
  `GET /api/gamedesign-voice/voices/<voiceId>/previews/<previewId>` (the owner's preview player: HTTP Range, owner browser only, read through
  `gamedesignVoiceFilesForProduction().readPreview`). Session only (401); any `Bearer ytom_…` agent token → 403 `agent_token_refused` before
  the module (`handlers.ts:41`). No settings route (Q7). Decisions are behind the proxy's mutation gate (not exempt); reads are not gated;
  reachable remotely through the proxy's remote gate (no `REMOTE_BLOCKED_PREFIXES` entry, §12 Q4).
- **USD for the owner only:** `gamedesignVoiceOwnerView` (`src/composition/gamedesign-voice.ts:193`, pure) adds `estimateUsd =
  listPriceUsd(quote.model, quote.credits)` to each batch; `gamedesignVoiceOwnerForProduction` (:284). The module's views (shared with the
  role) are unchanged (AC-17).
- **«Озвучка» section** (`src/components/gamedesign-voice-section.tsx`: `VoiceBatchCard` :74, `RoleVoicesList` :247,
  `GamedesignVoiceSection` :274), rendered inside the GameDesign card in its own `FeatureErrorBoundary`
  (`src/components/gamedesign-agent-token-settings.tsx`). 84 keys `settingsCards.gamedesignVoice.*` in `en` and `ru`
  (`src/lib/ui-text/locales/{en,ru}/settingsCards.ts`, from :161/:162).
- **Risk (a) fixed:** `tick` claims at most one design voice under the module lock and makes the call outside it
  (`src/lib/gamedesign-voice/services.ts`: `renderDesign` :559 claims only, `recordDesign` :594 records under the lock again and — after
  re-reading the batch — claims the next voice, `designOutsideLock` :634, `designing` :627 keeps design calls one at a time in the
  process, `tick` :711). A caps / switch refusal of a batch stopped meanwhile now cancels the voice (never stranded `pending`). Checked:
  `elevenlabs-speech` `designVoice` holds its own create lock only around the row insert, not the network call.
- **Tests** (expected values by hand): `src/app/api/gamedesign-voice/handlers.test.ts` (AC-15; AC-12 route half: double approve → one
  audit entry, reject after approve → 409, wrong hash → 409 `gamedesign_batch_changed`, 72 h + 1 s → 410 `gamedesign_batch_expired`; the
  overview's USD 0.0216 / 0.0048), `src/components/gamedesign-voice-section.test.ts` (6, plan §8 texts and Russian plural forms),
  `src/proxy.test.ts` (decisions gated, reads not), the preview route (200 `P1`, Range 206 `bytes 0-0/2`, 416, channel voice
404, foreign page 403), `src/composition/gamedesign-voice.test.ts:393` (risk (a): with a design call held open,
  the owner's reject of another batch, the role's submit and the owner's stop of the same batch complete; d1 `done`, d2 `cancelled`, one
  call — fails on the old code with «the owner's reject waited behind the design call»). Harness: `designGate` option
  (`src/test-support/gamedesign-voice-harness.ts`).

**Not done in 4a (deliberately):** docs below, full `npm test`, `npm run build`, independent review. No screenshot of the section was taken
(no live server run).

**Doc rows stage 4b must change.**
- `docs/decisions/0084-gamedesign-voice-batches.md:3` — `Status: Proposed` → Accepted (with the owner's answers Q1–Q7 and stage 5 for §7).
- `docs/WRITE_AUTHORIZATIONS.md:47` — «PROPOSED, NOT AUTHORIZED YET» → the final entry (owner decides in the Web UI only; routes above).
- `docs/SYSTEM_MAP.md:147–148` (§2.9ce) — four tools → twelve, GD API 1.2.0; add a row for the voice batches (module, routes, card, runner).
- `docs/system/agent-operations.md:104–110` (§2.9ce) — the GameDesign row still says four tools / GD API 1.1.0 and `IMPLEMENTED на ветке
  feature/bl-300…`; add the voice tools, the owner routes and the «Озвучка» section.
- `docs/ARCHITECTURE.md:127` and `docs/architecture/agent-operations.md:260` — add BL-302 (module boundary, composition, runner loop, lock
  claim/call/record split).
- `docs/ROADMAP_STATUS.md` and `docs/roadmap/BACKLOG.md:106` — BL-302 status after the merge (short entry, commit hash).
- `docs/system/component-status.md` — a BL-302 status row if 4b adds one for 2.9ce.

**Still open.** Risks (b)–(f) of §15.3 unchanged. New or remaining after 4a: (g) `tick()` still resolves only after the whole design
chain, so the 30 s runner does not tick meanwhile — a speech batch approved during a design batch starts after it, and the pending-expiry
sweep waits (unchanged from before; the lock half of risk (a) is fixed, this runner half is not). (h) The branch «refused by caps / switch
after the owner stopped the batch → the voice `cancelled`» has no test (the harness gate sits after the module's limits check). (i) A store
error between a claim and its return leaves the voice `sending`; it becomes `unknown_outcome` after the 15-minute call window without
ever being sent (fails closed). (j) Follow-up: the 10-voice cap counts archived voices and can never be freed from here; an owner action to release a voice slot is needed (the cap itself stays at 10, owner's Q3). Fix round 1 (review): decision routes require same-origin + JSON (RISK-169), take n sends seed + n - 1, a permanent createJob error fails the take (charged 0) instead of sticking the batch, the runner follows settling batches only while a sent take is open. A server restart is needed after the merge (new runner loop, new routes).
