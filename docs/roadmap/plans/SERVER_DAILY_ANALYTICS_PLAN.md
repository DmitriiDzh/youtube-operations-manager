# SERVER_DAILY_ANALYTICS_PLAN.md — the daily collection without an open page (BL-284)

**Requirement.** Owner, Telegram 2897 via the Producer, 2026-12-02: «да, давай сделаем сбор чтобы он не зависел от открытой
страницы». On 2026-12-02 nothing was collected because no Web UI page was opened (the last run was 01.12 10:33Z).

**Today.** The daily YouTube Analytics collection of every connected channel (BL-059/BL-142), the evening re-collect (BL-181),
the weekly report, the history catch-up (BL-118) and the follow-on reads (milestones, breakdowns, search terms, suggested
sources, comments) run only from a page load: `src/app/(app)/layout.tsx` calls `POST /api/analytics/auto-collect-all`,
`POST /api/analytics/evening-collect` and, after the Analytics call, `POST /api/market-intelligence/collect-if-stale`. The
competitor video category backfill (owner TG 2761) is part of the last one: market intelligence's `runCollectionIfStale`, a
different collection (the competitor watchlist, Data API), page-driven in the same way.

## Scope

1. A server-side tick in `src/instrumentation.ts`, like the BL-245 freshness probe: production server only, first check a few
   minutes after start (BL-196 fast startup), then every 15 minutes; paused during an import / migration (operation lock) and
   in recovery mode (`assertDeviceAvailableForMutation`).
2. Analytics part: the same all-channels functions as the page, with no session — every channel is a "background" channel
   with its OWN connected Google user (`channels.connected_user_id`), through the same quota-guarded functions (BL-117
   reserve, quota ledger label), the same 6-hour background failure backoff and the same active-channel check
   (`assertActiveChannel` on that user's stored selection: a user who selected another channel fails closed for this one).
   The process-wide one-run-at-a-time claim (`beginAllChannelsRun`) is shared with both page routes. The freshness gate in
   `collectMetrics` stays the single choke point; the tick only reads it (`isAutoCollectionCurrent`) to stay cheap.
3. Research part: the market intelligence pass (category backfill included) with the same steps as its route: the read-only
   due check, then device sync first, then the collection, with the credentials of the active local auth context (the one
   MCP/CLI use) or, when this computer has none, the first stored channel's connected user.
4. The page keeps calling its routes unchanged; after a tick collected, the gate answers "current".

## Acceptance criteria (written before the implementation)

- **AC-SDA-01** No page, Analytics reads on, the daily boundary passed for a channel: one tick collects every connected channel
  once with its own user (`runAutoCollectionIfStale`, then the weekly report and catch-up plan per channel), imports the
  other computer's rows first, runs the follow-on steps (catch-up, milestones, breakdowns, search terms, suggested sources,
  comments) for the channels collected, and publishes this computer's rows afterwards.
- **AC-SDA-02** While a page run holds the all-channels claim the tick collects nothing (no import, no collection); while the
  tick holds it the page route answers `inProgress`. A second tick right after a collecting one finds every channel current
  and collects nothing.
- **AC-SDA-03** Before the boundary (every channel current) and outside an open evening window: no claim, no peers' import, no
  collection call, no quota-reserve call, no publish. Between midnight and today's daily boundary a channel collected after
  yesterday's boundary is current for every caller (see "Found during implementation").
- **AC-SDA-04** Settings → Analytics reads off: the Analytics part does nothing at all (no channel listed, no claim, no backoff
  recorded). Data API reads off: the research part does nothing.
- **AC-SDA-05** One channel failing: the others are still collected; the failing channel is held back for the backoff period
  and does not make the following ticks due; its reason is logged once (again only when the reason changes, or after it
  succeeded in between).
- **AC-SDA-06** The evening boundary passed (BL-181 window open) and the evening is not settled: the tick runs the evening
  re-collect for every channel with its own user; once every channel's outcome is final the evening is remembered as done
  (the same memory as the page route) and later ticks that evening do nothing.
- **AC-SDA-07** The category backfill runs without a page: with channels due, the tick runs device sync first and then market
  intelligence's `runCollectionIfStale` with the first usable Google user (local auth context, then each connected user); with
  none due it does neither; device sync refusing skips the collection; no user at all skips it and is logged once.
- **AC-SDA-08** No session: a channel without a connected user is skipped (never collected with another user's token); the
  active-channel check is unchanged and fails closed per channel.
- **AC-SDA-09** A due state that does not resolve (quota reserve, a run that marked nothing) re-runs the daily pass at most once
  per background backoff period (6 hours), not on every tick; an unsettled evening (quota reserve) at most once an hour.

## Found during implementation (changes to the criteria above, with the reason)

- **The gate's midnight edge, fixed in the gate (review 2026-12-02).** `isAnalyticsCollectionStale` counted a run on an earlier
  calendar day as stale, so between midnight and the daily boundary (09:05 UTC on the owner's Mac) the gate answered "due" for a
  channel collected yesterday after the boundary: a page load at 08:00 collected, and the tick collected again after 09:05 -- two
  collections in one boundary period, against the owner's rule. The gate now counts a run as stale only when it is older than the
  most recent boundary instant (`mostRecentBoundary`: today's if passed, else yesterday's), and its "mark disagrees" check expects
  "yesterday" as of that boundary. This applies to every caller (page, «Collect now», tick). A first version of this branch only
  held the tick back before the boundary (`isPastDailyBoundary`); it was removed with the gate fix.
- **Retry pacing 6 hours, not 1.** The follow-on steps count failed attempts (milestones, breakdowns, search terms are given up
  after 3), so an hourly retry could exhaust them in 3 hours. 6 hours is the existing background backoff period.
- **Research credentials.** The owner's Mac has no MCP/CLI `auth-context.json`, so the local auth context alone would never let
  the backfill run without a page. The first usable user is taken: the local auth context's, then each stored channel's connected
  user in turn (one whose token does not resolve is passed over). The pass reads only public data of the watchlist channels (any of
  the owner's Google users serves, as the page uses whoever is signed in).
- **Review 2026-12-02, further.** The next tick is armed before a tick runs, and a tick finding the previous one running is skipped;
  a pass has a 2-hour deadline after which its run claim is released (googleapis requests here have no timeout of their own). The
  Analytics pass is a registered non-cancellable operation, so restart-when-idle waits for it. Collected rows are published right
  after the collection, before the follow-ons. The retry pause starts afresh with each boundary period. The research pass rests
  6 hours after one that did nothing (nothing claimed, refused by device sync, no usable user, a failure).

## Not in scope

The Reach / Reporting API `sync-all` (BL-141) is also page-driven; it is not part of this item. No schema change, no new
setting, no UI change (the Analytics strip's "collected at" already reads the stored runs, so it shows a tick's run).
