# 0057. Speech in designed channel voices: Gemini TTS as a job kind, a shared voice registry, ElevenLabs as its own module

Status: Accepted for building (owner, Telegram msgs 3814–3817, 2026-10-29: all stages in one branch). Request: FO-REQ-0050 (BL-236),
research R-0005. Plan: `docs/roadmap/plans/SUMIRE_VOICE_PLAN.md`.

## Context

The mascot Sumire speaks (greetings, 30–60 s story Shorts). The Operator asked for speech through Gemini TTS (the key we have) and
ElevenLabs (Starter subscription), with a stored, owner-approved voice per channel, "fitted carefully into what exists". Owner
decisions: Gemini output stays its native 24 kHz WAV (no resampling); ElevenLabs on the cheapest plan — whatever output format it
allows (default `mp3_44100_128`), limits counted in **characters**, not dollars; designed voices only, **no cloning anywhere**;
adult voices.

## Decision

1. **Gemini speech is a job kind of `gemini-media`** (`speech`), not a new subsystem: the same table (`kind` is TEXT in SQL), key,
   owner switch, USD limits (shared by the computers on the key, ADR 0039), spend, worker, `From YTM/gemini/<jobId>/` folder and
   manifest (kind `speech`, the real sample rate). Output `take-1.wav`: raw PCM wrapped in a WAV header at Google's rate (shared
   module `src/lib/shared-audio`). Estimate: text length at 5 characters/s × 25 audio tokens/s at the price in force (the documented
   doubling on 2027-01-01 is a dated constant); cost = Google's counts, never below the file's length × the table price.
   `factory_gemini_create_job` does not take speech; the speech surface below does.
2. **A paid voice design is a recorded job** (`voice_design` kind, in each provider's own job table): it passes the provider's
   switch, key and limits and counts in its spend; it is sent at once (row `submitting` → `done`/`failed`), never queued.
3. **The voice registry is a shared module** (`src/lib/voice-registry`, table `channel_voices`, schema v115, device-local). It imports
   no provider: each provider is a `VoiceProviderPort` (`design`, `save`) injected by `src/composition/speech.ts`; the providers
   resolve a job's voice through the registry's resolver only (an APPROVED voice of that channel and provider, else
   `voice_not_approved`). A design keeps every preview as a file in `From YTM/<provider>/voices/<voiceId>/`; the owner approves
   one (Web, or relayed by `factory_voice_pick`): ElevenLabs then saves that generated voice and returns its `voice_id`, Gemini keeps
   the preview's persistent voice id. Names are unique per channel + provider among voices not archived.
4. **ElevenLabs is its own feature module** (`src/lib/elevenlabs-speech`, table `elevenlabs_speech_jobs`), shaped like
   gemini-media, reaching `api.elevenlabs.io` only through the new gateway child `src/lib/media-gateway/elevenlabs-api.ts` (traffic
   category `elevenlabs_api`; key in `xi-api-key` to that origin only; no redirect). Key in the device-secret slot `elevenlabs`
   (last 4 shown). Switch off by default per computer: then no take or design is sent (the only calls left are the owner's free ones --
   checking a key, reading the account's characters on request, saving an approved voice). Limits per take / day / month in characters
   plus active jobs, shared by every computer with the day / month summed over the computers on the same key (see Deviations); USD is a
   list-price estimate for spend views only.
7. **(Review fixes)** A design reserves its draft row (the name) BEFORE the paid call; a failed design archives it with the error,
   unwritten previews leave a draft with the error. One take must fit the call's timeout: Gemini ≤ 2,500 characters with a 6-minute
   long-wait call, ElevenLabs ≤ 5,000 characters with a 4.5-minute call (under fetch's 300 s header wait). A `pcm_*` ElevenLabs format
   is saved as WAV at that format's rate whatever mime comes back. Boot sweeps leave a voice design whose own call may still run.
5. **One MCP surface for both providers** (Factory API 1.40.0): `factory_speech_get_status` / `_create_job` / `_get_job`,
   `factory_voice_list` / `_design` / `_pick` / `_update`. The approval relay is named `pick`, not `approve`: no factory tool
   approves for anyone (AC-FO-09). Channel workers (Agent API 4.14.0): `agent_speech_*` pinned to their channel on the BL-218
   paid terms, `agent_voice_list` read-only; they cannot design, pick, rename or archive.
6. **No cloning, enforced:** no schema of the registry, the providers or MCP accepts audio; no gateway child exposes a clone /
   replicate function or reaches a cloning endpoint (`media-gateway/no-clone.test.ts`).

## Deviations from the approved design (documented)

- **ElevenLabs limits and spend are shared like Gemini's** (owner, Telegram 2026-10-29, msg 3823: «как у других API»): the four
  character limits (per take, day, month, active jobs) live in their own Automerge document, sync family `elevenlabs_settings`
  (`ytm-elevenlabs-settings`, the media-settings engine, ADR 0030's rules: a save publishes only what it changed, local values seed
  the document, a value set differently on two computers is a conflict held until the owner picks one -- startup window / Merge, group
  «Лимиты ElevenLabs»); the switch and the output format stay per computer. Each computer publishes its characters and list-price USD
  for today and the month in a per-device report, family `elevenlabs_spend` (`ytm-elevenlabs-spend` v1), named by an HMAC fingerprint of
  its key (`ytm/elevenlabs-key-fingerprint/v1`); the day and month limits are checked against the sum over the computers with the same
  fingerprint (ADR 0039's rules). ElevenLabs' own character count stays on the Settings card on demand.
- **ElevenLabs jobs are not in the shared media-jobs report** (its `source` enum is strict; widening it breaks older builds'
  parsing). Gemini speech jobs are there (as `audio`). RISK-142.
- (Review item 3) **restart-when-idle waits for ElevenLabs takes and designs** too: a new reason `elevenlabs_job` (queued,
  submitting or running rows of `elevenlabs_speech_jobs`), like `gemini_job`. `stop.sh`'s media-idle check still looks at Gemini only.

## Unverified (no provider call was made while building; the owner makes the first paid ones)

Gemini: the speech request fields (`response_format.type = "audio"`, `speech_config.voice` / `.style`), the voice-design endpoint
and its answer fields (`voice_id` | `id` | `name`; `sample_audio` …), the audio block shape (parsed tolerantly: Interactions `audio`
blocks or classic `candidates[].content.parts[].inlineData`), the TTS prices. ElevenLabs: the `eleven_v4` model id, the
`character-cost` header, the design/save field names, which output formats the Starter plan allows. All marked in code comments;
RISK-143.

## Consequences

Two new tables (schema v115, additive), one traffic category, one secret slot, one gateway child, two feature modules + one shared
module, seven factory and four agent tools. Gemini designed voices live about a year and a project holds at most 200 (RISK-144).

## Amendment 1 (2026-11-14, BL-250, owner msgs 4203 / 4205 / 4207)

The ElevenLabs **monthly** limit is the account's own: `GET /v1/user/subscription` (free) is read and stored on each computer as a
snapshot bound to the key's fingerprint (app setting `elevenlabs_account_snapshot`, no schema change), and its `characterLimit` is the
threshold (msg 4205: «записываем в память это значение и храним как наш порог»). Used = the account's `characterCount` plus this
computer's jobs active or submitted after the read (the other computers are already in the count); past the reset date, only jobs
since the reset. A failed read keeps the stored snapshot. The owner's `maxCharsPerMonth` applies only while no snapshot exists for the
current key. Read at start, before a take when older than 10 minutes, right after the reset date, on key save / check and on the
owner's «Обновить» -- automatically only with the switch on; no periodic read (msg 4207). Per take / per day / active jobs unchanged.
Factory API 1.44.0 / Agent API 4.18.0 (additive). Plan and acceptance criteria: `docs/roadmap/plans/ELEVENLABS_ACCOUNT_LIMIT_PLAN.md`.

## Amendment 2 (2026-11-14, BL-253, FO-REQ-0054 + addition; owner TG 2089 / 2091 via the Operator)

`elevenlabs-speech` also makes **sound effects** (kind `sfx`, `POST /v1/sound-generation`, `eleven_text_to_sound_v2`) and **music**
(kind `music`, `POST /v1/music`, `music_v2_5` — `music_v1` is deprecated by ElevenLabs for 2027-01-31), for the factory only
(`factory_sfx_create_job`, `factory_music_create_job`, Factory API 1.45.0; results via `factory_speech_get_job`). Same switch, same
key, same per-job / day / month / active limits, counted in ElevenLabs credits (what the character limits already count):
sound effects 40 credits per second of a given length (none given: the 30 s maximum is reserved and the job is counted at 40 × the
file's length), music ≈ 900 credits per minute (elevenlabs.io capabilities page and pricing FAQ, read 2026-11-14; an answer's
`character-cost` header wins when sent). Outputs `elevenlabs/<jobId>/sfx-1.*` / `music-1.*`, manifest last with kind, prompt, params
and the account tier (for SOURCES.md). No voice and no audio input; channel workers get no tool. Unverified until the first paid
call: the credits of an automatic-length sound effect, and whether these endpoints send `character-cost`.
Plan and acceptance criteria: `docs/roadmap/plans/ELEVENLABS_SFX_MUSIC_PLAN.md`.

Measured on the first real use (2026-11-14, the Operator's WWE pack, account creator 131 000): sound effects answered
`character-cost` ≈ 11 credits per second (0.5 s → 6, 1.0 s → 11, 1.5 s → 17; 26 jobs = 231), far below the documented 40 — the
header is what is counted, 40/s stays the reservation (an upper bound). Music (`music_v2_5`) sent no `character-cost`: the
account delta (2 885 → 10 544 = 7 659 for 26 sfx + 6 × 90 s) gives ≈ 825 credits per minute, so the 900/min estimate
over-counts music by ~8 % locally; kept on purpose (never under-counted), and the monthly check re-bases on the account's own
count at every read (BL-250).

## Amendment 3 (2026-12-06, BL-291, FO-REQ-0067; WWE ja/ko/es dub pilot)

An ElevenLabs take may be asked with `timestamps: true` (`factory_speech_create_job` 1.60.0 / `agent_speech_create_job` 4.35.0). It
is then fetched from `POST /v1/text-to-speech/{voice_id}/with-timestamps` (same text, model, output format) through the same media
gateway child and toggle, at the same characters and limits, and its per-character timing is saved next to the take as
`<take file name>.alignment.json` (format `elevenlabs-alignment/1`: take, `take_sha256` of the saved file, `voice_id`, `model_id`,
`alignment`, `normalized_alignment` or null), written atomically. Order: the sidecar first (`take_sha256` is computed from the
exact bytes about to be saved, the WAV for pcm, so it equals the saved file's), then the take, then the asset-catalog entry, then the
manifest last; a sidecar that cannot be written fails the job (`elevenlabs_output_failed`, charged) before the take is written, and a
take that cannot be written after its sidecar removes the sidecar again, so no take is ever on disk or in the catalog without its
sidecar. The job names it (`alignmentPath`). An answer that cannot be used whole is refused before anything is saved and counted as possibly charged (never
retried). Without the flag nothing changes. No voice cloning, no new provider. Unverified until the first paid call: the field names
and whether this endpoint sends `character-cost`.

**Note (2026-12-07, BL-291 fix; `factory_speech_create_job` 1.61.0 / `agent_speech_create_job` 4.36.0; owner TG 5457).** A
charged take is never thrown away over its timing. The owner approved this in TG 5457. It replaces "no take without its sidecar" and
"refused whole" above for the timing part. The Producer lost two charged 706-character Japanese takes
(`elevenlabs_unavailable: Maximum call stack size exceeded`). Only an answer without usable audio is still refused
(`elevenlabs_unavailable`, possibly charged, never retried).

When the audio is usable but `alignment` is missing or malformed, or the sidecar cannot be written, the take is saved, catalogued and
manifested without a sidecar. The job is `done` and counted as a plain take. Its output (and the manifest's) has `alignmentPath: null`
(the job also `alignmentLocalPath: null`) and `alignmentError` saying why. A usable `alignment` with a malformed `normalized_alignment`
keeps the sidecar: `normalized_alignment` is null in it, and the output has both `alignmentPath` and `alignmentError`. A take written
after its sidecar still removes the sidecar when it fails.

**Root cause not confirmed.** The incident's answer and stack were not kept; an answer of that size passes in tests. The after-answer
path is now guarded. In the gateway, any non-domain throw between reading the answer and decoding its audio becomes
`elevenlabs_unavailable` (outcome "unknown"), never a bare error. After the audio is decoded, a throw while reading the timing becomes
`alignmentError`, and the audio is still returned. The transport-error classification walks an error's `.cause` chain bounded (16
links, each object once). A chain cut off by a loop or the limit is never "not_sent", so it is never retried or charged twice. That
walk runs only when `fetch()` itself fails, before any answer, so it cannot explain this incident. The worker now logs the stack of
any non-domain error from the call.
