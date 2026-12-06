# Producer creates draft channels — plan (BL-290)

Status: **BUILT ON THE BRANCH — stages 1–3 and the security-review fixes (D3, D5, RISK-167) are built on
`feature/bl-290-producer-draft-create`; accepted when the owner approves the merge into `dev`.** Backlog BL-290. Amends ADR 0079
(proposed Amendment 1, written in that file) and needs an ADR 0034 amendment at build time. Acceptance criteria §9
(AC-PD-01..36, plus 11a), written from the request before any code (`AGENTS.md` §L). New risk RISK-167 (`docs/TECHNICAL_DEBT.md`).

## 0. Requirement

PRD-REQ-0220 (Producer, 2026-12-06), from the owner's Telegram msg 3045: «Запроси у разработчика возможность создавать
черновики каналов самостоятельно». First use: three drafts for the WWE language mirrors (`06 WWE ja`, `07 WWE ko`,
`08 WWE es`, PRD-REQ-0219). More will follow.

What the request asks for:

1. `producer_draft_channel_create { workspace, title, language? }`. The workspace is an absolute folder under the YouTube
   root. It must exist, must not be nested in another channel's workspace (`CHANNEL_WORKSPACE_NESTED`) and must not be
   registered already. The tool creates the draft, issues its agent key and **writes the token file itself**
   (`~/.config/yt-factory/tokens/<folder>.token`, mode 0600). The key never appears in the tool's answer or in the agent's
   context. The answer is the `ytmdraft-…` id, the workspace, the token path and when it was created.
2. Drafts in `producer_list_channels` with `bound: false`, or a separate list tool.
3. Guardrails:
   - Producer role only.
   - Drafts stay drafts: binding, deleting and anything that reaches YouTube stay owner-only.
   - The package review is forced on (AC-DC-54).
   - Every create appears in the owner's UI with who created it.
   - Idempotent: the same workspace twice gives the existing draft and no second key.
4. Optional: `producer_draft_channel_rotate_key { draftId }`, writing the new key the same way.

Acceptance (request): the Producer creates the three WWE mirror drafts with the tool. They show in Settings for the owner
and in `producer_list_channels` with `bound: false`. The token files exist (0600) and the Operator's configuration can use
them. The key text never appears in any tool output. Refusals are tested: nested workspace, missing folder, duplicate,
non-Producer caller.

## 1. Scope

**In scope:**
- the two Producer tools: create, and rotate key (the optional item, recommended: question 4);
- the token file writer;
- the creator, language and folder fields on the draft record;
- the creator label in Settings → Каналы → «Черновые каналы»;
- Producer API 1.43.0;
- ADR 0079 Amendment 1, an ADR 0034 amendment, the `docs/WRITE_AUTHORIZATIONS.md` draft row, RISK-167.

**Out of scope:**
- binding and deleting a draft (BL-287 stages 6–7, owner-only);
- any Factory or Agent API change;
- a CLI command or Web route for the Producer;
- a "save key to file" button for the owner (a possible follow-up that would reuse the same writer);
- copying a key to the other computer.

## 2. Verified facts (dev `0c81c2f9`, 2026-12-06)

- **Item 2 of the request already exists.** `producer_list_channels` lists the active drafts after the connected channels,
  with `bound: false` and this computer's folder (`producer-mcp-endpoint/session-deps.ts:44-51`, Producer API 1.42.0). No
  list tool is added.
- **The forced package review already exists.** It covers every draft, whoever created it: `package-reviews` `gateOf`
  forces `required` for a draft id and the switch refuses a change (AC-DC-54, DRAFT_CHANNEL_PLAN §7.4). Only an acceptance
  check is needed.
- **The owner's flow today has three separate steps and no file:**
  1. `POST /api/draft-channels` creates the draft: `draft-channels.create` runs the device gate and adds the record to the
     `draft_channels` Automerge document. The table projection is rebuilt synchronously after the save.
  2. `POST /api/channel-workspaces` sets the folder: `channel-workspaces.setWorkspace`. It checks the path is absolute,
     exists, is a directory and does not overlap app-data, then applies the BL-272 nesting rule against the connected
     channels' and active drafts' folders on this device. The folder rows are **device-local**.
  3. `POST /api/agent-tokens` issues the key: `agent-tokens.issueToken`, `ytom_ch_<draftId>.<43 chars>`, bound to the
     sentinel user `ytmdraft-user:<draftId>`. `store.replace` **revokes the channel's previous active key**. The UI shows
     the key once, and the owner or Operator saves the file by hand.
- **Key rows reach the other computer by themselves; files do not.** Key rows are hashes only and travel through the
  `agent-tokens` sync family (BL-160). The plaintext exists only where it was issued. Token files are per computer
  (`~/.config/yt-factory/README.txt`: "only on this computer, not synced"; file name = the channel's folder name on that
  computer; one line).
- **The token folder holds role keys too.** Today it contains `producer.token`, `operator.token` and `hub.token` (role
  keys and the HUB bot token) next to the channel files. A folder named `producer` would collide with one of them.
- **There is no "YouTube root" setting.** It is derived: `review-notify` `workspaceRootOf` gives the single parent of the
  connected channels' folders, or null when there is none or more than one. The Producer folder is
  `PRODUCER_FOLDER_NAME = "00 YT Producer"` in that root.
- **The Producer endpoint only accepts calls from this computer** (loopback; MCP stays Mac-only under ADR 0067). So the
  token file is always written on the computer the Producer runs on.
- **What the Producer call log keeps.** It is device-local, kept 90 days, and the Settings card shows the newest 30 rows.
  It stores the tool, the channel, the outcome and the error code. `target` / `details` are written only for the playlist
  writes, and arguments are never stored.
- **The `DRAFT` permission is reserved for proposals.** In the Producer's capability report it means "a proposal the owner
  decides" (`producer-tools.ts` `PRODUCER_DRAFT_TOOLS`, pinned by name). Creating a draft acts at once, so it needs its
  own permission class, as `UPLOAD_QUEUE` got one.
- **The draft gate keys on channel arguments.** It (`src/mcp/draft-tools.ts`) acts on a draft id in a top-level
  `…channelId` argument. A tool whose argument is `workspace`, or `draftId`, is not gated by it, so the new tools check
  the draft themselves.
- **Two places say "owner only" and this plan overrides them.**
  - DRAFT_CHANNEL_PLAN §3.2: "Issuing a draft worker token needs the owner's Web UI session only".
  - `channel-workspaces.setWorkspace`'s comment: "Operator-only write -- never reachable from an agent surface".

  Both are overridden **only** through the new orchestrator, **only** for drafts, by ADR 0079 Amendment 1 (§7).
- **Tests already pinning what this plan touches** (stage 2 updates them; no behaviour of theirs changes):
  - `src/lib/channel-workspaces/{services,draft-workspaces}.test.ts` and `src/app/api/channel-workspaces/route.test.ts`;
  - `src/lib/agent-tokens/{services,draft-tokens,import}.test.ts` and `src/app/api/agent-tokens/route.test.ts`;
  - `src/lib/agent-token-sync/services.test.ts`;
  - `src/mcp/draft-channels*.test.ts` (which compare the Producer-only list with the draft open lists);
  - `src/lib/producer-mcp-endpoint/producer-mcp-endpoint.test.ts`;
  - `src/lib/publishing/no-agent-upload-tool.test.ts`;
  - `src/lib/review-notify/boundaries.test.ts` (`workspaceRootOf` moves).
- **The draft gate does not catch `draftId`.** `channel-identity.findDraftChannelArgument` matches only keys ending in
  `channelId` (case-insensitive), so `rotate_key { draftId }` is not gated and needs no entry in the draft open lists. The
  tool checks the draft itself (D7).
- **Doc drift found, not fixed here.** DRAFT_CHANNEL_PLAN's header and ADR 0079's status still say "Proposed / not merged",
  although stages 1–4 were merged into `dev` at `d1566dde` (BACKLOG BL-287). The status change belongs to the owner's
  acceptance of BL-287 and is reported, not made, in this slice.

## 3. Design decisions

**D1. The key is the existing draft channel key; there is no new key type.** It is a `ytom_ch_<draftId>.<secret>` key
issued by `agent-tokens.issueToken` for the draft, bound to the sentinel user `ytmdraft-user:<draftId>` (`AGENTS.md` §D:
one token implementation). What it can do is exactly what an owner-issued draft key can do today:
- it is valid only for that one draft, and only while the draft is active (AC-DC-24);
- every tool outside the draft open lists answers `CHANNEL_NOT_BOUND` before it runs;
- the sentinel user has no Google token, so a credential lookup fails even if the gate were bypassed (AC-DC-23);
- it never reaches YouTube or any other channel.

It **can** start paid jobs (Gemini, ElevenLabs, GPU) for the draft, inside the owner's existing switches, keys and limits
(`docs/WRITE_AUTHORIZATIONS.md` draft row). That is the same as an owner-issued draft key; see RISK-167.

**D2. The Producer can only mint draft keys.** The orchestrator calls `issueToken` only with an id that is an active,
well-formed draft (checked again inside `issueToken`, which already refuses anything else for a draft-looking id). A real
`UC…` id or a deleted, bound or unknown draft is refused with `DRAFT_CHANNEL_NOT_FOUND` before any key work. The
Producer's own key (`ytom_pr_`) is not a channel key, and nothing in this plan lets it mint one for a real channel.

**D3. The token file.** The server process writes it. It runs as the owner's OS user under launchd.

- **Folder:** `<home>/.config/yt-factory/tokens/`, with `<home>` = `os.homedir()`.
  - The folder is injected, so tests never use the real HOME.
  - If the folder is missing it is created with mode 0700, parents included — only after every refusal (the limit, a
    conflict, validation), so a refused call writes nothing, not even the folder (security review).
  - The folder (`lstat`) must not be a symlink, must be a directory and must belong to the process's user (on POSIX).
    Otherwise `DRAFT_TOKEN_DIR_UNSAFE`. This check only reads and runs before the file at the path is read.
  - Security review: on POSIX an existing folder with any group or other permission bit (mode wider than 0700) is also
    `DRAFT_TOKEN_DIR_UNSAFE` — refused, never tightened: the owner decides who may read the role keys kept there.
  - Security review: when the folder is created or found safe before a write, the module's own temp files
    (`.<name>.token.<16 hex>.tmp`) older than 10 minutes are removed — a crashed write's leftover can hold a key.
- **Name:** `<folder>.token`, where `<folder>` is the basename of the validated workspace's real path. The name is refused
  (`DRAFT_TOKEN_FILE_NAME_INVALID`) when:
  - it starts with `.`, has a control character, or is longer than 200 bytes (UTF-8);
  - it equals one of the reserved role names `producer`, `operator`, `hub`, compared without case (APFS is
    case-insensitive).
- **"Ours", the only file ever replaced.** A file at that path counts as ours only if all three hold:
  - it is a regular file, not a symlink (`lstat`);
  - it is at most 200 bytes;
  - its trimmed content's SHA-256 matches a key row of **this same draft**, active or revoked (`agent-tokens` store
    `findByHash`, `row.channelId === draftId`).

  Anything else at that path (another channel's file, a role key, any text) is a conflict, `DRAFT_TOKEN_FILE_CONFLICT`:
  it is never read into an answer and never overwritten.
- **Leftover of an ended draft (security review).** A file whose key row belongs to another draft whose record says it is
  deleted or bound is a leftover: it may be replaced (the safe replace below) instead of blocking the folder forever. It
  is never reported as this draft's key (`present` / `stale`): with an active key of this draft elsewhere the state is
  `missing` and rotate replaces it. A key of an active draft, or of a draft id with no record here (its record may not
  have synced yet), stays a conflict.
- **Writing a new file:** create a temp file in the same folder (`open(…, "wx", 0o600)`), write `<key>\n`, `fsync`. Then
  `link(temp, final)`, which fails with `EEXIST` if anything appeared at the final path, so it never overwrites. Then
  `unlink(temp)` and `fsync` the folder.
- **Replacing an "ours" file** (rotation, or a stale key of this draft): temp file as above, then `rename(temp, final)`.
  Security review: right before the rename the file is judged again and must still be a regular file of at most 200 bytes
  with the hash `inspect` saw; anything else swapped in meanwhile is a conflict and stays untouched (a file that vanished
  is written as a new file). The window between this check and the rename is a few system calls (RISK-167).
- **The key is never written to the answer, an error's message or details, the call log, a console line or the registry.**
  An fs error is reported only as its code (`EACCES`, `ENOSPC`, …), never its message, so no path or content leaks. Temp
  files are removed on every failure path.
- **Windows:** the folder is `%USERPROFILE%\.config\yt-factory\tokens` (the same `homedir` join). The mode bits do
  nothing there and the user profile's ACL applies. `link` works on NTFS. A failure is reported, not worked around.

**D4. Validating the workspace (all before any write).** Error codes are in §4.
1. The input is an absolute string of at most 4096 characters. `path.normalize(input) === input` and no segment is `..`
   (`DRAFT_WORKSPACE_PATH_INVALID`).
2. `channel-workspaces`' existing validation (`validateOperatorDirectoryPath`): the folder exists, is a directory and does
   not overlap app-data. This reuses the existing check rather than a copy.
3. The candidate itself is not a symlink (`lstat`). Its real path's parent equals the real path of the **YouTube root**, so
   it is a direct child of the root (`DRAFT_WORKSPACE_OUTSIDE_ROOT`).
   - The root is the single parent of the **connected channels'** folders on this computer, never drafts' folders. This
     is `workspaceRootOf`, moved from `review-notify/adapters/fs.ts` to `channel-workspaces` as the owner of the workspace
     concept, with review-notify importing it (`AGENTS.md` §M).
   - A null root (no connected channel has a folder here, or they disagree) refuses with `DRAFT_WORKSPACE_ROOT_UNKNOWN`.
     It fails closed.
4. The folder is not the Producer folder (`00 YT Producer`), compared without case. Folders whose name starts with `00 `
   or `99 `, or with `!`, are refused too (`DRAFT_WORKSPACE_RESERVED`; question 3). The root on the Mac today holds
   `!Temporary`, `00 Tools`, `00 YT Operator`, `00 YT Producer`, `01`–`08 …` and `99 YT Manager Data`. The three WWE
   mirror folders `06 WWE ja`, `07 WWE ko` and `08 WWE es` already exist there as direct children (listed read-only
   2026-12-06).
5. Nesting: the candidate is not inside, equal to or around any folder stored on this device for a YouTube channel
   (connected or not: a disconnected channel's stored folder counts here, stricter than BL-272) or for an active draft
   (`CHANNEL_WORKSPACE_NESTED`, with `otherChannelId`). The one exception is the idempotent match in D5.
   `setWorkspace`'s own nesting check runs again when the folder is stored.
6. The token file path passes D3's name and "ours / free" checks.

**D5. Idempotency and resume.** Calls are serialized by one in-process lock around every create and rotate, so two
simultaneous calls cannot both pass "not registered". The draft is found in this order:

1. An active draft whose folder on **this device** has the same real path → that draft (any creator, the owner's
   included).
2. Else an active draft whose record has `workspaceFolder` equal to the basename (without case), was created by the
   Producer, and has **no** folder on this device → that draft, with the folder now set here. This covers resuming after a
   partial failure, and the same synced folder on the other computer.
3. Else, if an active draft has the same title (trimmed, without case) → `DRAFT_CHANNEL_TITLE_TAKEN { draftId }`. This
   protects against duplicating an owner-made draft whose folder is not set on this computer. Duplicates would be
   permanent until delete (stage 6) exists.
4. Else a new draft.

For a found draft the title and language are **not** changed (no silent rename), and the answer has `created: false`.
Then the key and file states:

| Draft's key rows | Token file | Result |
|---|---|---|
| any | not "ours" and not free (conflict) | `DRAFT_TOKEN_FILE_CONFLICT`. Nothing written; for a new draft nothing at all (checked in D4 step 6). |
| an active key | holds that active key | `tokenFile.state: "present"`. No new key. |
| an active key | missing, or holds a revoked key of this draft | `tokenFile.state: "missing"` / `"stale"`. **No new key**, because a new one would revoke the key in use elsewhere (an owner-issued key, or the file on the other computer). The answer says to use rotate. |
| no active key, and the draft was created in this call or its record's `createdOnDevice` is this computer's device id (security review: never the host name `createdOn`, which two computers can share; a record without a device id is never "made here") | missing, or holds a revoked key of this draft (or a leftover, D3) | issue a key and write the file → `"written"`. |
| no active key here, and the draft was created on **another** computer | missing | `"missing"`. **No new key.** The draft record and the key row travel in different sync families (`draft_channels`, `agent-tokens`), so the other computer's key row may simply not have arrived yet. A key minted here would race it: `agent-token-sync` rule 3 keeps the newest `createdAt` per channel and revokes the other, so one computer's file would die silently. Rotation is the explicit way. |

**D6. Order of steps and recovery.** Everything in D4 runs first. Then:
1. registry record;
2. folder (`setWorkspace` through the orchestrator);
3. key;
4. file.

| Fails at | State left | What the tool answers | Next call with the same workspace |
|---|---|---|---|
| validation | nothing | the refusal | the same refusal until fixed |
| step 1 projection (record saved, table not rebuilt) | a draft not yet active here | `DRAFT_CREATE_INCOMPLETE { draftId, step: "registry" }` | resumes (D5 step 2) once the table is rebuilt (the next registry change or merge) |
| step 2 | an active draft, no folder here | `DRAFT_CREATE_INCOMPLETE { step: "workspace" }` | resumes (D5 step 2) |
| step 4 (file) | a key with no file | the just-issued key is revoked (best effort), then `DRAFT_TOKEN_FILE_WRITE_FAILED { draftId, errno }` | no active key, so it issues and writes |
| step 4 and the revoke too | an active key with no file | the same error | `"missing"` → rotate |

The call log failing is ignored, as it is for every call now. The creator stays on the registry record.

**D7. Rotation, `producer_draft_channel_rotate_key { draftId }`.** It works only for an active draft whose folder is set
on this device, and only if the token file is free or "ours". It issues a new key, which revokes the previous one
**wherever it is used** (the other computer's file, an owner-issued key), and writes it (D3, rename). The Producer may
rotate any active draft, the owner's included (question 4). A real channel id, or a deleted, bound, unknown or malformed
draft, gives `DRAFT_CHANNEL_NOT_FOUND` with no key work. If the write fails after the issue, the old key is already
revoked and the file still holds it, so the answer is `DRAFT_TOKEN_FILE_WRITE_FAILED`. A retry finds the file still
"ours" (a revoked key of the draft) and rotates again.

**D8. Who created it (durable, shown to the owner).** The draft record gains three optional fields in the Automerge
document:

| Field | Value |
|---|---|
| `createdBy` | `"owner"` / `"producer"`; missing on old records means the owner |
| `workspaceFolder` | the folder's basename, set by the Producer path only |
| `language` | see D9 |

`createdVia` is `"mcp"` and `createdOn` is the host, as today (display only). Security review: every new draft, the
owner's too, also records `createdOnDevice`, the bootstrap config's `deviceId` (the id `channel-workspaces` keys folder
rows by), when this computer has one; D5's "made on this computer" compares it.

`registry.read()` returns the document as stored (`snapshotOf`), so the new fields reach `draft-channels`. There
`toDraftChannel` must map them, and today it picks fields one by one. The local `draft_channels` table is built by
`trustedRow`, which keeps only the known columns, so it does **not** carry them. D5 step 2 and D12 therefore read the
registry document, never the table.

Settings → Каналы → «Черновые каналы» reads the document
through `draft-channels.list` and shows «создан Продюсером · <host> · <date>», with UI text keys in English and Russian
(`AGENTS.md` §H). Built in stage 3 as «Создан Продюсером · <host> · <date>» (without a known host «Создан Продюсером · <date>»),
followed by «· язык: японский (ja)» when the Producer gave a language (question 2's default: remembered and shown). The key row the
Producer's path issues (create or rotate) carries the label `Producer`, and the key field shows it as «активен с <date> · выдан
Продюсером»; the label belongs to the key row, so an owner's rotation drops it. There is **no schema change**: the projection table does not need these fields. An older-build peer
keeps them in the document and ignores them (its projection checks only the required fields). In addition, the Producer
call log row gets `target = draftId` and `details = { workspace, tokenPath, created, tokenState }`; it never holds the key.
Rotation leaves a call log row with `details.tokenState: "written"`, and a new key row, which Settings' key list already
shows with its date.

**D9. `language?`** It is a BCP-47 tag (`^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$`, at most 35 characters), stored on the record
and returned by the create tool and `producer_list_channels`. It is **used by nothing**: it is never sent to YouTube, and
at bind it does not set a default language (`docs/PROJECT_SPEC.md` §21). Question 2 asks whether to keep it.

**D10. Producer only, and a new permission.** Both tools are added to `PRODUCER_ONLY_TOOLS`, so they are registered only on
the Producer endpoint. The channel endpoint (draft workers included) and the Factory endpoint answer `TOOL_NOT_FOUND`.
There is no CLI command and no Web route. The new permission `DRAFT_CHANNEL_CREATE` is listed in
`producer_get_capabilities` with `draftChannelTools`. Both tools go through the MCP device mutation gate (recovery mode,
operation lock) and `draft-channels`' own `assertDeviceAvailable`.

**D11. The owner keeps bind, delete and YouTube.** No tool or route added here binds, deletes, renames or opens a draft,
or touches a real channel's key or folder. A test pins that the new module imports no YouTube gateway, and that the
orchestrator never calls `setWorkspace` / `issueToken` with a non-draft id.

**D12. Limit.** There may be at most **10 active drafts created by the Producer** at a time; the next create answers
`DRAFT_CHANNEL_LIMIT` (question 5). Resuming or finding an existing draft does not count.

**D13. Module layout and independence (`AGENTS.md` §M).**
- `src/lib/agent-token-files/` (new leaf): resolve the token folder, check a name, "ours" check through an injected hash
  lookup, exclusive create, replace "ours". It writes only inside the token folder and knows nothing about drafts.
- `src/lib/draft-channel-provisioning/` (new orchestrator). Through injected ports it uses:
  - `draft-channels` (`create` with origin, list/get);
  - `channel-workspaces` (validation, `setWorkspace`, `listDraftWorkspaces`, root);
  - `agent-tokens` (`issueToken`, `revokeToken`, `listActiveTokens`, `findByHash`);
  - `agent-token-files`;
  - a lock and a clock.

  It does D4–D7 and D12.
- `src/mcp/server.ts` (Producer registration) and `producer-mcp-endpoint/session-deps.ts` (wiring).

If the orchestrator is removed or throws, drafts, the owner's three-step flow, keys and every other Producer tool work
unchanged.

**D14. Producer API 1.43.0** (the next minor at merge; 1.42.0 on `dev` now). It adds the two tools, the permission
`DRAFT_CHANNEL_CREATE`, `draftChannelTools` in the capability report, and `createdBy` / `language` on the draft entries of
`producer_list_channels`. It is additive: no tool is removed or renamed. The Factory and Agent APIs do not change.

## 4. Tool contracts

`producer_draft_channel_create`:
- **Input** (strict): `{ workspace: string (absolute, ≤ 4096), title: string (1–100, one line), language?: string }`.
- **Answer:**
  `{ draftId, title, language: string|null, workspace (real path), created: boolean, createdAt, createdBy, bound: false,
  tokenFile: { path, state: "written"|"present"|"missing"|"stale" }, next?: string }`.
  `next` is a plain hint only for `missing` / `stale` ("call producer_draft_channel_rotate_key; it revokes the key in use
  elsewhere").

`producer_draft_channel_rotate_key`:
- **Input** (strict): `{ draftId }`.
- **Answer:** `{ draftId, workspace, tokenFile: { path, state: "written" }, rotatedAt, revokedPrevious: number }`.

New error codes (`shared-domain`, HTTP status only where a route exists; none here):

| Code | Meaning |
|---|---|
| `DRAFT_WORKSPACE_PATH_INVALID` | not absolute, `..`, not normalized, missing, not a directory, overlaps app-data |
| `DRAFT_WORKSPACE_OUTSIDE_ROOT` | not a direct child of the YouTube root, or the candidate is a symlink |
| `DRAFT_WORKSPACE_ROOT_UNKNOWN` | the root cannot be derived |
| `DRAFT_WORKSPACE_RESERVED` | `00 YT Producer` / `00 …` |
| `CHANNEL_WORKSPACE_NESTED` | existing code |
| `DRAFT_CHANNEL_TITLE_TAKEN` | an active draft already has this title |
| `DRAFT_CHANNEL_LIMIT` | 10 active Producer-created drafts |
| `DRAFT_TOKEN_DIR_UNSAFE` | the token folder is unsafe (D3) |
| `DRAFT_TOKEN_FILE_NAME_INVALID` | the file name is refused (D3) |
| `DRAFT_TOKEN_FILE_CONFLICT` | something not "ours" is at the token path |
| `DRAFT_TOKEN_FILE_WRITE_FAILED` | `{ draftId, errno }` |
| `DRAFT_CREATE_INCOMPLETE` | `{ draftId, step }` |
| `DRAFT_CHANNEL_NOT_FOUND` | existing code |

## 5. Two computers

- A draft is created on computer A, where the Producer runs. Computer B receives the record (registry family) and the key
  row (hash only), but **no file and no folder row**.
- On B, a create with B's path to the same synced folder resumes the draft (D5 step 2): the folder is set on B and the
  answer is `tokenFile.state: "missing"`. That is the honest state, because the plaintext exists only on A. This holds
  even when A's key row has not reached B yet: the draft was created on another computer, so B never mints (D5 table, last
  row).
- **Folder names can differ per computer.** The token README shows `01 Tropico Jazz` on the Mac and `01 Tropico` on
  Windows. If B's folder has a different name, D5 step 2 does not match. The call then falls to the title check (step 3,
  `DRAFT_CHANNEL_TITLE_TAKEN` with the draft id) or creates a second draft if the title differs too. The Producer is
  expected to create drafts on the computer it runs on (the Mac); on another computer the owner sets the draft's folder in
  Settings.
- To get a key file on B, the owner copies A's file there (as today), or the Producer rotates on B. Rotating **revokes A's
  key**: rotation is one key per draft, `store.replace`.
- One key per draft for both computers stays as it is (ADR 0079 / BL-160). Two keys per draft would be a token-model change
  and is not proposed.

## 6. Touched documents at build time

| Document | Change |
|---|---|
| ADR 0079 | Amendment 1 → Accepted at merge |
| ADR 0034 | new amendment: the Producer acts on drafts |
| `docs/WRITE_AUTHORIZATIONS.md` | draft row: the Producer creates drafts and mints draft keys; still no YouTube write |
| `docs/interfaces.md` | Producer API 1.43.0, tool contracts, the token-file contract |
| `docs/system/auth-identity.md` | §2.9bx |
| `docs/architecture/<agent-operations>` | the matching section |
| `docs/TECHNICAL_DEBT.md` | RISK-167 status |
| `docs/roadmap/BACKLOG.md` | BL-290 |
| `docs/ROADMAP_STATUS.md` | after acceptance |

## 7. ADR 0079 Amendment 1 (proposed text, also in the ADR file)

The text is in `docs/decisions/0079-draft-channels.md` under "Amendment 1". In short:
- an agent role, **the Producer only**, may create a draft, set its folder (a direct child of the YouTube root, never
  nested) and mint its draft key, written by the server into the token file and never shown;
- this replaces "issuing a draft worker token needs the owner's Web UI session only" (DRAFT_CHANNEL_PLAN §3.2) for that one
  path;
- bind, delete, rename and the open-draft overlay stay owner-only;
- the key's scope is unchanged (D1).

## 8. RISK-167 (summary; full entry in `docs/TECHNICAL_DEBT.md`)

**"Key never in output" is hygiene, not a boundary.** The Producer runs as the same OS user and can read the token file
it asked for, so the Producer can in effect give itself, or a worker it starts, the powers of a draft worker on drafts it
creates. Those powers are local production plus paid jobs within the owner's limits, and never YouTube. Before this
change, only a person in the owner's Web UI could make that happen.

New too:
- the server writes a plaintext key to disk, the same exposure as the files the owner keeps today (RISK-07 family);
- an agent can create persistent registry records that only the owner can delete, once stage 6 exists.

Bounded by:
- D1 (draft-only scope, sentinel user, default-deny gate);
- D2, D10 and D11;
- the limit (D12);
- the creator shown in Settings;
- the call log;
- the device mutation gate.

## 9. Acceptance criteria (AC-PD)

Written from PRD-REQ-0220 and this plan's decisions before any code. Tests use a temporary HOME / token folder and a test
database, never the real ones. "No key in output" means the test searches the serialized answer, every error (message and
details), the call log rows, the registry document and captured console output for `ytom_`, and also for the actual issued
secret, which the test reads from the file it wrote.

**Create, happy path**
- **AC-PD-01** The Producer calls create with an existing folder `<root>/06 WWE ja` (root = the connected channels' common
  parent) and a title. The answer has a new `ytmdraft-` + 22-character id, `created: true`, `bound: false`, the workspace
  real path, `tokenFile.path` = `<home>/.config/yt-factory/tokens/06 WWE ja.token` and `state: "written"`.
- **AC-PD-02** The token file exists, is a regular file with mode 0600 (POSIX) and holds exactly one line. The trimmed
  content verifies as a channel key of the new draft (`verifyToken` → `channelId = draftId`,
  `userId = ytmdraft-user:<draftId>`). The token folder is 0700 when the tool created it.
- **AC-PD-03** The draft shows in `GET /api/draft-channels` with `createdBy: "producer"`, `createdVia: "mcp"` and the host.
  The Settings card text shows the creator, with keys in en and ru. It shows in `producer_list_channels` with
  `bound: false` and its folder.
- **AC-PD-04** The draft's package review is required and cannot be switched off (AC-DC-54 holds for a Producer-created
  draft).
- **AC-PD-05** No key in output: no `ytom_` and no issued secret in the answer, the call log row (`target = draftId`,
  details without the key), the registry document or the console, for create, resume, rotate and every refusal and
  failure below.
- **AC-PD-06** The new draft's key cannot act for another draft or for any `UC…` channel. A YouTube tool called with it
  answers `CHANNEL_NOT_BOUND` (AC-DC-23 / 24 hold for a Producer-minted key).

**Idempotency**
- **AC-PD-07** A second create with the same workspace (also with a trailing-slash-free equivalent path, or a different
  title or language) returns the same `draftId`, `created: false`, `tokenFile.state: "present"`, the stored title and
  language unchanged. No new key row; the file is byte-identical.
- **AC-PD-08** The owner created a draft by hand, set this folder on this computer and issued a key he kept. A create with
  that folder returns his draft with `created: false` and `state: "missing"`: no new key, his key still verifies, no file
  written.
- **AC-PD-09** The owner created a draft with title T and no folder here. A create with a new folder and title T (any case,
  surrounding spaces) answers `DRAFT_CHANNEL_TITLE_TAKEN` with his draft id. Nothing is created.
- **AC-PD-10** A draft created by the Producer with no active key (its key revoked) and the file missing: create issues a
  key, writes the file and answers `"written"`.
- **AC-PD-11** Resume on the other computer (simulated: same record and key rows, no folder row, no file): create with that
  computer's path to a folder of the same name returns the same draft, sets the folder there and answers `"missing"`. No
  key row is added or revoked.
- **AC-PD-11a** Record before key row: on a computer that has the record of a draft created on another computer but no key
  row for it yet, a create with that folder answers `"missing"` and issues no key. After the other computer's key row
  arrives, that key still verifies (no key minted here revoked it).
- **AC-PD-12** Two concurrent creates with the same new workspace create exactly one draft and one key.

**Workspace refusals (nothing written: no record, no folder row, no key, no file)**
- **AC-PD-13** Folder missing → `DRAFT_WORKSPACE_PATH_INVALID`.
- **AC-PD-14** Relative path, a path with a `..` segment, a non-normalized path, or a file instead of a folder →
  `DRAFT_WORKSPACE_PATH_INVALID`.
- **AC-PD-15** Folder outside the root, or a grandchild of the root → `DRAFT_WORKSPACE_OUTSIDE_ROOT`.
- **AC-PD-16** A symlink directly under the root that points outside it, and a symlink under the root that points to
  another folder under the root → `DRAFT_WORKSPACE_OUTSIDE_ROOT`.
- **AC-PD-17** The root cannot be derived (no connected channel has a folder here, or two different parents) →
  `DRAFT_WORKSPACE_ROOT_UNKNOWN`.
- **AC-PD-18** `00 YT Producer` (any case), `00 Tools`, `99 YT Manager Data` and `!Temporary` → `DRAFT_WORKSPACE_RESERVED`.
- **AC-PD-19** Nested → `CHANNEL_WORKSPACE_NESTED` with `otherChannelId`, in each of these cases:
  - the folder equals a connected channel's folder;
  - it is inside one;
  - it contains one;
  - it equals another active draft's folder that was not matched (another draft);
  - it equals a stored folder of a disconnected channel.
- **AC-PD-20** The folder overlaps the app-data directory → `DRAFT_WORKSPACE_PATH_INVALID`.

**Token file refusals**
- **AC-PD-21** A file at the token path holds another channel's key, a role key or arbitrary text → `DRAFT_TOKEN_FILE_CONFLICT`.
  The file is byte-identical after the call, nothing is created, and its content appears nowhere in the answer.
- **AC-PD-22** The token path is a symlink (to anywhere) → `DRAFT_TOKEN_FILE_CONFLICT`, and the link target is unchanged.
  The token folder is a symlink, or (POSIX) belongs to another user → `DRAFT_TOKEN_DIR_UNSAFE`.
- **Security review additions** (tests named `review N` in `agent-token-files` and `draft-channel-provisioning`): a folder wider
  than 0700 → `DRAFT_TOKEN_DIR_UNSAFE`, mode unchanged; a refusal (limit, path, reserved name) leaves no token folder; a file
  swapped in during the replace → `DRAFT_TOKEN_FILE_CONFLICT`, untouched, the issued key revoked; temp files older than 10
  minutes removed, fresh ones kept; the same host name with another device id → `missing`, no key; a record without a device
  id → no key; a deleted or bound draft's leftover file → replaced by the new draft's key; an active draft's key or a key
  without a record → conflict.
- **AC-PD-23** Workspace basename `producer`, `Operator` or `HUB`, or a name starting with `.` → `DRAFT_TOKEN_FILE_NAME_INVALID`,
  before anything is written.
- **AC-PD-24** The file write fails (an injected `ENOSPC` at write, and at `link`): the answer is
  `DRAFT_TOKEN_FILE_WRITE_FAILED { draftId, errno }` with no path text from the fs message. The just-issued key is revoked,
  no temp file is left, and a retry writes the file (AC-PD-10).
- **AC-PD-25** A file appearing at the final path between the check and `link` is not overwritten
  (`DRAFT_TOKEN_FILE_CONFLICT`; the issued key is revoked).

**Caller and scope**
- **AC-PD-26** Both tools exist only on the Producer endpoint. On the channel endpoint (a real channel's key and a draft
  key) and the Factory endpoint the call is `TOOL_NOT_FOUND` and nothing is created. There is no CLI command or Web route
  for them.
- **AC-PD-27** No Producer key, a revoked key, or the MCP connection switched off → the endpoint's existing refusal; nothing
  is created.
- **AC-PD-28** Recovery mode or the operation lock is on → the device gate refuses, and nothing is created.
- **AC-PD-29** Neither tool, nor the orchestrator, binds, deletes, renames or opens a draft, or changes a real channel's key
  or folder. This is pinned by an import test (no YouTube gateway, no `channel-connections` write, no `assertWriteChannel`
  bypass) and by calling the orchestrator's ports with a `UC…` id → refused before the port.
- **AC-PD-30** At 10 active Producer-created drafts the next new create is `DRAFT_CHANNEL_LIMIT`. Resuming an existing one
  still works, and owner-created drafts do not count.

**Rotate**
- **AC-PD-31** Rotating an active draft whose file is "ours": a new key verifies, the old one is refused from the next call
  (`AGENT_TOKEN_INVALID`), the file holds the new key and stays 0600, and the answer has `revokedPrevious: 1` and no key.
- **AC-PD-32** Rotating a `UC…` id, or a deleted, bound, unknown or malformed draft → `DRAFT_CHANNEL_NOT_FOUND`, with no
  key row change.
- **AC-PD-33** Rotating when the file is a conflict (AC-PD-21 contents) or a symlink → refused, with no key change. When the
  draft has no folder on this computer → `DRAFT_CREATE_INCOMPLETE { step: "workspace" }`, with no key change.
- **AC-PD-34** The rotate write fails after the issue → `DRAFT_TOKEN_FILE_WRITE_FAILED`. The retry succeeds (the file still
  holds the revoked key of this draft, so it is "ours").

**Interface**
- **AC-PD-35** Producer API is raised one minor step (1.43.0 at `dev` `0c81c2f9`). `producer_get_capabilities` lists
  `DRAFT_CHANNEL_CREATE` and `draftChannelTools` with exactly the two tools. `producer_list_channels` draft entries gain
  `createdBy` and `language`, and connected channels are unchanged. Factory and Agent API versions are unchanged, and no
  tool is removed or renamed.
- **AC-PD-36** `language`: a valid tag is stored and returned. An invalid tag (`"English"`, 36+ characters, `"en_US"`) is
  `validation_failed` and nothing is created. Nothing reads `language` outside the record, the create answer, the list and the
  Settings card that shows it (stage 3, question 2's default «запоминать и показывать»; the card never sends it in a request):
  this is pinned by a test, and it is never sent to YouTube.

## 10. Stages and effort

All stages on this branch; one merge into `dev` after the owner's «да, мерджи» (`AGENTS.md` §K.1). S ≤ 1 day, M 1–2 days.

| # | Stage | Effort | AC |
|---|---|---|---|
| 0 | This plan, ADR 0079 Amendment 1 text, RISK-167, BACKLOG note | S (done) | — |
| 1 | Two new modules. `agent-token-files` (folder, name, "ours", exclusive create, replace) and `draft-channel-provisioning` (D4–D7, D12, lock). Registry fields `createdBy` / `workspaceFolder` / `language`. Move `workspaceRootOf` to `channel-workspaces`. Unit tests with an injected fs and temp folders. | M | 02, 05, 07–25, 30–34, 36 |
| 2 | Producer tools, permission, capability report, `producer_list_channels` fields, call log `target` / `details`, Producer API 1.43.0, endpoint tests (caller, gate, no-key search) | M | 01, 03, 05, 06, 26–29, 35 |
| 3 | Settings card creator label (en + ru), AC-DC-54 check for a Producer draft, docs (ADR 0079 / 0034 amendments, WRITE_AUTHORIZATIONS, interfaces, system/architecture, RISK-167) | S | 03, 04 |
| 4 | Independent review and fixes, full validation | S | all |

Stage 2 also adapts the existing tests listed in §2. Total about 4–5 agent days. That is tight against the PRD's "live ~10.12"; a realistic date is 11–12.12 with review.

## 11. Questions for the owner (plain words, each with a default)

1. **Ключ на втором компьютере.** Продюсер создаёт черновик на Mac, и файл с ключом появляется только на Mac. На другом
   компьютере файла не будет. Если выпустить там новый ключ, ключ на Mac перестанет работать. *По умолчанию: файл только
   там, где работает Продюсер; на другой компьютер вы при необходимости копируете файл сами, как сейчас.*
2. **Язык черновика.** Продюсер может указать язык (ja, ko, es). Программа его только запоминает и показывает, на YouTube
   ничего не отправляет. *По умолчанию: да, запоминать и показывать.*
3. **Какие папки можно брать.** Черновик можно сделать только из папки, которая лежит прямо в папке YouTube (как
   «06 WWE ja»), а не глубже. Служебные папки, имя которых начинается с «00 », «99 » или «!», брать нельзя.
   *По умолчанию: да, так.*
4. **Замена ключа.** Продюсер может сам выпустить новый ключ черновика (старый сразу перестаёт работать), в том числе для
   черновика, который создали вы. *По умолчанию: да, для любого черновика; для каналов YouTube нельзя.*
5. **Предел.** Сколько черновиков Продюсер может держать одновременно. *По умолчанию: 10. Ваши черновики не считаются.*
