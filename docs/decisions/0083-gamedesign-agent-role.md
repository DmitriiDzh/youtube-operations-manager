# 0083. GameDesign agent role: ElevenLabs sound effects only, its own token, scope, folder and loopback download

Status: Accepted (built and verified on `feature/bl-300-gamedesign-mcp`, 2026-12-18, stages 1 and 2; merge into `dev` needs the owner's
«да, мерджи»). Requested by the owner (TG 5919, 2026-12-18). Builds on ADR 0034 (role tokens shared between devices, the Producer's
endpoint) and ADR 0057 / BL-253 (ElevenLabs sound effects, the Factory Operator's).

**Date:** 2026-12-18. **Backlog:** BL-300.

**Amended by ADR 0084 (Proposed, 2026-12-28, BL-302):** voice lines and designed voices through paid batches the owner approves one by
one. Until 0084 is accepted and built, everything below stands unchanged.

## Context

The owner's GameDesign agent (a separate Claude session in its own folder, outside every channel) needs sound effects for game
prototypes. It must not see or touch any channel, YouTube data, speech, music or voices, and its spend must stay inside the owner's one
ElevenLabs switch, key and credit limits.

## Decision

1. **A fourth agent role, `gamedesign`.** Its own token type `ytom_gd_` (module `src/lib/gamedesign-agent-tokens/`, on the shared
   `role-agent-tokens` core; tables `gamedesign_agent_tokens`, `gamedesign_call_log`, migration v137, neither in a snapshot: the token
   table holds only the token's SHA-256 hash and is shared between devices by the `agent-tokens` sync family (§5) like the other roles';
   the call log is device-local), its own endpoint `POST /api/mcp/gamedesign` (the Producer's endpoint code with its own verifier and tool list: loopback,
   the MCP master switch, Bearer token, per-call re-verification, every call -- also a refused one -- logged). A closed list of four tools
   (`src/mcp/gamedesign-server.ts`): `gamedesign_sfx_get_status` (an allowlisted view: switch, key present, the shared limits, credits
   used and left -- never the key hint, other computers, prices or models), `gamedesign_sfx_create_job` (paid; the device mutation gate
   first, except a dry run), `gamedesign_sfx_get_job`, `gamedesign_sfx_get_file`. Their answers are allowlisted the same way: a dry run
   gives credits, whether it fits, the refusal (code, message, which limit) and the credits used, never the module's usage (other
   computers' names and ids, USD spend); a job gives its prompt, params, status, credits and each output's file name, type, size and
   sha256, never a price, an absolute path or the actor. No other role's token works there, and its token works
   nowhere else. Settings → AI Agent has its card (issue, rotate, revoke, use an existing token, its call list). Its token management
   routes are Mac-only (`src/proxy.ts`), and revoking it is a recovery-mode stop switch like the other roles'.
2. **The `agent:` scope.** The role's jobs are ordinary ElevenLabs sound jobs (`createSoundJob`, the same switch, key, per-job / per-day /
   per-month / active-job limits and spend sync as the Factory's) stored under the reserved channel id `agent:gamedesign` and actor
   `gamedesign`. Only the server sets that scope; the role's input names no channel or video (strict schema). A colon never occurs in a
   YouTube or draft channel id, and since stage 2 the module refuses the scope id wherever a caller names a channel (`validation_failed`,
   dry runs included). The role reads only jobs with its scope, actor and kind `sfx` (others are `elevenlabs_job_not_found`). A channel
   worker cannot see, list or create such a job (pinned to its own channel); the owner's ElevenLabs card and the Factory's job lists still
   show them, so all spend stays visible. Its sounds are never put into any channel's asset catalog.
3. **The app-data folder.** Output goes to `<appDataDir>/agent-sounds/gamedesign/elevenlabs/<jobId>/`, never to a channel workspace.
4. **Loopback download (stage 2).** A file is never sent inside a tool answer (base64 would have to be retyped by the model and would be
   sent twice). `gamedesign_sfx_get_file` answers `{ jobId, fileName, mimeType, bytes, sha256, downloadPath, downloadUrl }`; the agent
   downloads with `curl -sf -H "Authorization: Bearer $YTM_GAMEDESIGN_TOKEN" -o <file> <downloadUrl>` (the token read from its
   environment, never typed). `GET /api/mcp/gamedesign/files/<jobId>` runs the same gate as the endpoint (one shared
   `verifyRoleRequest`), serves only the role's own done job, raw bytes with its Content-Type, `Content-Disposition` and
   `X-Content-SHA256`, and logs every download and every refusal after the token check (`gamedesign_sfx_download`). The path comes only
   from the stored job output and must lie inside the role's folder: the file must be a regular file whose real path (every linked
   folder resolved) is inside the role's real folder, at most 4 MiB, checked again on the open file. GameDesign API **1.1.0** (1.0.0, the
   base64 answer, never left the branch).
5. **Sync compatibility.** Role tokens are shared through the `agent-tokens` per-device report. A device older than BL-300 validates a
   peer's report with a strict role enum and therefore ignores the WHOLE report of a device that lists a `gamedesign` token -- that
   device's other new tokens and revocations would stop reaching it. So: **update every computer to this version before issuing a
   GameDesign token.** A report entry is never removed (revoked tokens stay listed for good), so revoking the token does not undo this
   for an old device. From this version on the reader is tolerant: an entry whose `role` is a well-formed role name
   (`^[a-z][a-z0-9_]{0,31}$`) this version does not know is left out and the rest of the report counts (a device accepts no token of a
   role it does not know anyway); every other entry -- a malformed one of a known role, or a role like `Producer` or `producer ` --
   still refuses the report, and so does a list over the 50,000-entry bound (checked before anything is left out). How many entries
   were left out is logged and returned where a peer's report is merged. The report version is unchanged. Not publishing GameDesign tokens at all would remove the
   ordering rule but also cross-device use; that is the owner's call and is not done.

## Consequences

- The role can spend the owner's ElevenLabs credits (`docs/WRITE_AUTHORIZATIONS.md`), within the same switch and limits; it writes
  nothing to YouTube.
- The ordering rule of §5 holds for this release only; later new roles are tolerated by every device from this version on.
- Plaintext token files on the agent's side carry the same risk as the other roles' (`docs/TECHNICAL_DEBT.md` RISK-105, RISK-117).
