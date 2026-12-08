> Index: ../ARCHITECTURE.md

## BL-278 — vidIQ research through one gateway (ADR 0077)

Stage 1 of `docs/roadmap/plans/VIDIQ_INTEGRATION_PLAN.md`: the gateway, the key, the credits ledger and budget, the Settings card.
Owner answers TG 4961 (2026-11-26): earnings estimates shown as vidIQ estimates; credits are not a BL-228 paid call (the budget and
the ledger are the only gate); the key on the Mac only (stored there; since ADR 0077 amendment 2, TG 5157, it may be entered
from the owner's other devices).

- **Data flow.** Settings card → `/api/vidiq/*` (Web session) → `createVidiqResearchCore()` (one per process on `globalThis`) →
  `getVidiqGateway()` (one per process; its live `tools/list` cache is shared) → vidIQ's MCP server over Streamable HTTP. Nothing
  else imports either module (inventory and boundary tests); `src/instrumentation.ts` starts nothing for them.
- **Gateway boundary.** Only `src/lib/vidiq-gateway/` names `mcp.vidiq.com` or imports `@modelcontextprotocol/sdk/client`; callers
  use its barrel, and only `src/lib/vidiq-research/` may (so the switch, the budget and the ledger sit in front of every call). The
  URL is a constant; `createVidiqGateway({ endpoint })` accepts only a loopback URL (tests). Neither module imports `write-context`,
  `youtube-write-gateway` or `youtube-read-gateway`: there is no YouTube writer here (`docs/WRITE_AUTHORIZATIONS.md` unchanged).
- **Pinned contract, fail closed.** `contract.ts` reads the 18 allowlisted tools from the dated fixture and pins each cost (and
  `comment_insights` per mode) and TTL. A call is refused with no network for a tool off the list, an unknown property, a handle or URL
  where a canonical id belongs, or a pinned-schema failure (`userGoal` is stripped first). With the live list (kept an hour, re-read
  once before any drift refusal) it is refused for a missing tool, a live schema that requires more or rejects the arguments, a
  changed or unreadable Cost sentence, or `readOnlyHint` false (except `comment_insights`). Pinned and live schemas are compiled by
  separate validator instances, with `$id`/`$schema` dropped. A charge above the pin (from the ledger) marks the tool drifted until
  the owner acknowledges it (`vidiq_overcharge_ack_at`; ADR 0077 amendment 1): older overcharges stop blocking, a later one blocks
  again, the rows keep counting.
- **Transport and errors.** One fresh SDK client per operation; one operation in flight per process (queue on `globalThis`).
  `tools/call` goes through `client.request` with `CallToolResultSchema`, never `client.callTool` (which validates against a cached
  output schema and could throw after vidIQ charged). A wrapped `fetch` records the HTTP status, `Retry-After` and whether the
  `tools/call` POST left: a timeout or lost connection after it left is `vidiq_outcome_unknown`; an HTTP 4xx or JSON-RPC error answer
  to it is `vidiq_answered_error`; before it, `vidiq_unavailable`. Only a `tools/call` can report `requestSent: true`: a failed free
  `tools/list` or handshake never does ("nothing was charged"). The services send the call `checkLive` passed (`callChecked`, which
  takes only an object `checkLive` issued for the same key, once), so no list is read between the check and the send. Every
  error has a fixed message; SDK/transport text (which embeds the response body) is never logged or returned. A result that quotes the
  key is scrubbed in the gateway. Results over 256 KB are refused but still report `_credits.used`.
- **Budget arithmetic.** Spent in the period = Σ over the period's rows of `credits_used` where vidIQ reported it, else the stated
  cost (pending, unknown, job_pending). Refused rows and failures before sending record 0; a 5xx or timeout after sending records
  `unknown` and counts the stated cost (never over-spends). An answered error records `failed` at the stated cost, settled to 0 only
  when the free balance read after it equals the pre-call snapshot (total and renewal date); a timeout is never settled. A `pending`
  row older than 15 minutes (a process that ended mid-call) becomes `unknown` before the status or a call reads the ledger. The period ends at the snapshot's `renewableResetsAt` (rolled forward by
  whole months once past) and starts one calendar month earlier; without a snapshot, the UTC month. The preflight runs under one lock
  per process, so two calls cannot both pass it.
- **Key handling.** Device-secret slot `vidiq` (ADR 0042), hint = last 4 characters, saved only after a free `vidiq_balance` with it
  succeeds; never in a log, an answer, an error, the ledger, `app_settings` or browser code (sentinel tests). The snapshot carries the
  slot's version, so a new key discards it. The key route is Mac-only (`src/proxy.ts`).
- **Contract changes.** The fixture is the 2026-11-26 contract; a vidIQ change refuses the affected tool until a new dated fixture and
  reviewed pins land. A re-pin is a dated update file holding only the re-pinned entries, verbatim from that day's live list;
  `pinned-fixture.ts` overlays it on the base list for both `contract.ts` and the test fake, and `VIDIQ_CONTRACT_DATE` moves to its
  date. 2026-12-09: `vidiq_channel_search` (`channelType` became an array of 1-3 formats, `sort` gained `estimatedEarnings`). The
  same day's `vidiq_job_poll` change (`readOnlyHint` false: polling a video job can start paid scenes) was deliberately not pinned,
  so the gateway refuses it (`vidiq_annotation_drift`) until the owner decides.

### Stage 2: the cache, jobs and the Producer tools

- **Call order, step 4.** After the static checks (and, for `vidiq_job_poll`, the pollable-job check) a fresh row of `vidiq_cache`
  for the same cache key answers at 0 credits with a `cache_hit` ledger row (`creditsUsed: 0`, stated 0), before the overcharge and
  live drift checks, `maxCredits` and the budget: nothing is sent, so none of them applies (plan §5 stage 1, step 4). `refresh: true`
  skips the lookup. After the stated cost, `maxCredits` refuses a call that would be sent (`vidiq_max_credits_exceeded`, before the
  budget). A stage 1 test that repeated the same call to prove an overcharge block now passes `refresh: true` (a plain repeat is a hit).
- **Cache key and storage.** `vidiqCacheKey` = SHA-256 of `tool + "\n" + canonical JSON` (sorted keys; null, undefined, empty strings
  and top-level `userGoal` dropped -- the same canonical text whose hash the ledger stores). TTL per tool from `contract.ts`, capped at
  30 days in the service and by the table's CHECK. `fetched_at` / `expires_at` are unix SECONDS, because the 30-day retention pass
  (`youtube-data-policy`, classification `non_authorized`, clock `fetched_at`) compares in seconds; that pass and the backup scrub delete
  rows past 30 days, and a write deletes rows already expired. Stored: vidIQ's body (structured content, or its JSON text) without
  `_credits`; never `_meta`, never an `isError` answer, never `vidiq_balance` / `vidiq_job_poll`. Device-local, not synced, not in the
  research export (vidIQ's terms §5(t) forbid redistributing).
- **Single-flight.** Every call runs under the module's per-process lock, so an identical second call waits and then hits the cache. A
  first call that fails caches nothing (the second is sent); `refresh: true` calls are each sent. An identical call (no `refresh`)
  while its job is still running -- a `job_pending` row of the same tool and argument hash, recorded within the tool's TTL -- is
  answered with that job at 0 credits (`cached: true`, `job: { mcpJobId, status: "inprogress" }`, a `cache_hit` row); nothing is sent.
- **Asynchronous jobs.** A `vidiq_comment_insights` answer with `mcpJobId` makes its row `job_pending` and writes a placeholder cache
  row keyed by the job id (`jobPlaceholderKey`: SHA-256 of `job\n<mcpJobId>`; `result_json` NULL, the starting call's tool and
  canonical arguments), never served. Being keyed by the job, it never replaces the call's cached answer (that stays until a new job
  completes, so `refresh` loses nothing) and each job settles only its own placeholder. It keeps the arguments out of the ledger
  (hash-only by design) while surviving a restart. A poll is allowed for the newest row with that job id that is `job_pending`, or
  `failed` with `vidiq_job_failed` / `vidiq_job_expired` while its credits are unknown or above 0 (the refund may still land); a poll
  of a job that already completed is `vidiq_job_completed` (nothing sent; repeat the starting call to read the cached result), any
  other id `vidiq_job_unknown`. The poll's `status`: `completed` stores `result` under the starting call's cache key (from the
  placeholder's tool and canonical arguments), drops the placeholder and marks the row `ok`; `failed` / `expired` mark it `failed` and
  drop the placeholder; `refunded: true` (with any status) or status `refunded` sets credits 0. The poll itself is a free `ok` row with
  no job id. A free call (a poll, `trend_categories`) is never refused by the budget, even an over-spent one. A cache write that fails
  is logged with fixed text and never loses the call's answer (its charge is already in the ledger).
- **Producer tools.** `src/mcp/server.ts` registers `producer_vidiq_tools`, `producer_vidiq_call` and `producer_vidiq_balance`
  (`producer-only`, `PRODUCER_VIDIQ_TOOLS`, Producer API 1.37.0, permission `VIDIQ_RESEARCH`); each calls `ProducerSession.vidiq.*`,
  which `producer-mcp-endpoint/session-deps.ts` wires to the module's `listTools` / `producerCall` / `producerBalance` through a
  dynamic import on first use (AGENTS.md §M: a failing module answers only these tools with its error). The general Producer wrapper
  logs every call in `producer_call_log`. The answer is the envelope `{ source: "vidIQ (third-party estimate)", tool, cached,
  fetchedAt, creditsSpent, isError, balance, budget, job?, data }`; `data` is untrusted third-party text (RISK-162). The tool list
  publishes only the pinned schemas, never vidIQ's live descriptions. Send-to-watchlist is the existing `producer_propose
  watchlist.add`; RISK-122 names vidIQ as a source of numbers a proposal's text may quote.

### Stage 3: the Research sub-tab

- **Routes** (Web session; not Mac-only, they never carry the key): `GET /api/vidiq/tools` (the module's `listTools`), `POST
  /api/vidiq/preview` (static checks, a cache lookup and the same running-job lookup as the call path -- one function,
  `runningJobFor`, so a join shows as 0 credits with `runningJob`; no network, no ledger row, so typing never fills the ledger), `POST
  /api/vidiq/call` (`ownerCall`: caller `owner` stamped in the module; a body naming a caller is refused by the strict schema).
- **UI.** `research-vidiq-panel.tsx` talks only to those routes and to the existing `POST /api/market-intelligence/channels`
  (`addToWatchlist`, `createdVia: web_ui` stamped by that route) for «Добавить в список наблюдения» with a required reason; the pure
  form and table helpers are in `research-vidiq-model.ts`. `research-tab.tsx` reads the switch from the local `GET /api/vidiq`, hides the
  sub-tab button while it is off, and sends `/research/vidiq` to Channels then.
