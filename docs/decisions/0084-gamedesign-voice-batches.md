# 0084. GameDesign voice lines: paid ElevenLabs batches that run only after the owner approves exactly the quoted batch

Status: **Accepted** on the owner's merge (owner answers 2026-12-28: no switch of its own, the ElevenLabs switch governs; voice conversion is a later stage 5; approval window 72 h; built in stages 2-4 on `feature/bl-302-gd-voice`; merged into `dev` 9997e777 on the owner's «Да, мердж», TG 7120). Requested by the owner (TG 7063, TG 7075).
Amends ADR 0083 (the GameDesign role: «sound effects only») and applies the approval model of ADR 0053 (+ Amendment 1) to a new queue.
Builds on ADR 0057 (ElevenLabs speech, designed voices only) and ADR 0081's owner-decision pattern.

**Date:** 2026-12-28. **Backlog:** BL-302. **Plan:** `docs/roadmap/plans/GD_VOICE_PLAN.md`.

## Why a new ADR and not an amendment of 0083

ADR 0083's decision is literally "sound effects only; no speech, music or voices", and its spend model is per call within the owner's
caps, with no per-call consent. This decision adds speech and designed voices to the role **and** introduces a different spend model: a
paid batch runs only after the owner approves that exact batch with its price. That gate (immutable quoted content, owner-only decision,
binding, expiry, idempotent render) is a decision of its own that later roles may reuse; recording it inside 0083 would bury it. 0083
keeps a one-line pointer to this record.

## Context

The owner's GameDesign agent needs NPC lines voiced through ElevenLabs on the owner's one account, key, switch and credit limits. The owner
requires that «каждая платная партия — с моим да и ценой (знаки/кредиты)» (TG 7063), built as a YT Manager feature on the existing role
(TG 7075). The role must still never see a channel, YouTube, a price in USD or another role's work.

## Decision (proposed)

1. **A feature module `src/lib/gamedesign-voice/`** (AGENTS.md §M) owns batches and their runner; it reaches ElevenLabs only through
   `elevenlabs-speech` (no second client) and voices only through `voice-registry`, both given the reserved scope `agent:gamedesign` the way
   BL-300 gave it to sound effects. No switch of its own (owner's answer Q7, 2026-12-28): the owner's ElevenLabs switch governs it; off,
   an approved batch pauses and resumes when the switch is back on. Failing, the four sfx tools are unaffected.
2. **Batches.** The role submits a *design* batch (1–5 voice descriptions) or a *speech* batch (≤ 300 lines × 1–3 takes, ≤ 500 characters
   per line, ≤ 20,000 credits, mp3 only) of its own approved voices. The server stores the canonical content (including each line's
   resolved ElevenLabs voice), its SHA-256 and a quote: exact characters, credits as an upper bound of 1 per character, per-voice
   breakdown and whether it fits the caps. Nothing is sent to ElevenLabs on submit. There is no edit: any change is a new batch.
3. **Only the owner approves**, in the Web UI with his session; the approve call names the content hash the screen showed and succeeds
   once, only from `pending_approval`, only before expiry (72 h). A second approve is a no-op; a reject after approval is refused. Each
   decision is stored and audited. No MCP role, agent token or chat message approves.
4. **Rendering uses only the stored content.** Approval starts the runner; each take is an ordinary `elevenlabs-speech` job (kind
   `speech`, scope `agent:gamedesign`) with a deterministic request id, created only after re-checking the approved hash, the take's quoted
   credits, the approved total and the voice's unchanged identity. The owner's per-job, daily, monthly and active-job caps are checked per
   take and never raised by an approval: a take over a cap pauses the batch until the cap allows it (within 7 days of the approval, then the
   unsent takes are cancelled). At most 2 takes of the role in flight and one active-job slot always left to others. A failed or
   unknown-outcome take is never re-sent by the batch; re-voicing needs a new batch and a new approval. Batch jobs run under their own actor `gamedesign-voice` (a request-id namespace apart
   from the role's sfx). A voice design call (made inline, without a request id) is claimed in its row before the call; a claim found
   after a restart is an unknown outcome and is never sent again.
5. **Picking a designed voice** saves one preview as an account voice (free in credits, one voice slot and one voice operation of the shared
   account) under a role ceiling (default 10 voices).
6. **No voice conversion.** Speech-to-speech stays outside the owner's «designed voices only, no cloning» rule (ADR 0057,
   `no-clone.test.ts`) unless the owner lifts it explicitly; reference audio is never sent to the design endpoint. The owner's answer
   (Q1, 2026-12-28) allows conversion only INTO the role's own registry-designed voices (no IVC/PVC cloning, no real people); it is a
   separate stage 5 of the plan with its own acceptance criteria, and until then the guard stays unchanged.
7. **What the role sees**: characters and credits, statuses, file names, sizes and SHA-256, download addresses on the same loopback gate as
   ADR 0083 §4; never USD, absolute paths, ElevenLabs voice ids, the actor or other computers. USD estimates are shown to the owner only.
8. **Schema v138** (or the next free number at build time): two device-local tables (`gamedesign_voice_batches`, `gamedesign_voice_takes`); voices and jobs use the existing tables.
   GameDesign API 1.2.0 (additive: eight `gamedesign_voice_*` tools).

## Consequences

- The role can spend the owner's ElevenLabs credits on speech and voice design only through batches he approved, within the same caps;
  it writes nothing to YouTube (`docs/WRITE_AUTHORIZATIONS.md`, proposed entry).
- Saved role voices take account voice slots shared with the channels; the owner frees them in ElevenLabs.
- Open owner questions and their defaults are in the plan §12; API facts not yet verified by a real call are in the plan §11.
