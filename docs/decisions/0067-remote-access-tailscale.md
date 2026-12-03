# ADR 0067 — Access from the owner's other devices over Tailscale, with a password

Status: Accepted (2026-11-14, BL-251). Owner, Telegram 2026-11-14: msg 4210 (reach YTM from the phone, a simple password),
4212/4215/4216 (Tailscale chosen, its safety), 4214 (Tailscale installed on the phone), 4219 («Делай 251»), 4221/4224
(Tailscale over ZeroTier). Plan and acceptance criteria: `docs/roadmap/plans/REMOTE_ACCESS_PLAN.md`.

## Context
YT Manager is local-first (`docs/PROJECT_SPEC.md` §37): the server listens on 127.0.0.1 and the Web UI signs in through Google
with YouTube scopes and a localhost callback. The owner wants the same app on his phone. `docs/TECHNICAL_DEBT.md` lists a
network-exposure gate (CSRF, a reachability inventory, deployment assumptions) that any exposure must address.

## Decision
- **Transport:** the owner's own Tailscale network only. `tailscale serve --bg --https=443 http://127.0.0.1:3000`
  (`scripts/macos/remote-access.sh`) publishes the app as `https://<mac>.<tailnet>.ts.net` with a real certificate. The server
  keeps binding 127.0.0.1; no LAN listener, never Funnel (the public internet).
- **Remote = forwarded from another device** (`loopback-guard.isRemoteRequest`), measured on a real `tailscale serve` 1.104.7:
  it keeps the tailnet Host, sets `X-Forwarded-For` to the client's tailnet address and `X-Forwarded-Host`, and writes
  `Tailscale-User-Login/-Name` (overwriting forged ones); it sends no `X-Forwarded-Proto`. Next.js fills in
  `x-forwarded-*` from the socket on EVERY request (loopback values for the Mac's own), so presence alone means nothing
  (security review C1). Remote = a non-loopback Host or forwarded host, a non-loopback forwarded-for address, or any
  `Tailscale-User-*` / `Forwarded` header. Such a request is never loopback: MCP and loopback-only routes stay Mac-only.
- **The gate (`src/proxy.ts`, pages and APIs, before every exemption):** the switch «Доступ с других устройств» (on by default once a password is set, owner msg 4228) off
  → 403; MCP, device handoff / sync, moving or replacing cloud keys (Gemini, ElevenLabs, RunPod, HF, GitHub), agent tokens,
  Google sign-in / cloud connection (localhost callbacks), this computer's paths, the hub relay secret, disconnecting a
  channel, the operation lock and the remote-access settings → 403 Mac-only; a mutating method needs an `Origin` whose host is the request's
  own host (CSRF; the scheme is not compared since no X-Forwarded-Proto arrives); a remote session must carry `remote: true` and the current epoch and come from the pinned Tailscale login.
- **Sign-in:** NextAuth Credentials provider `remote-password` (remote requests only): the switch, the password (scrypt,
  constant-time compare, 5 wrong in 15 min → 15 min lock, persisted), then a session for the most recently connected channel's
  stored identity (no Google round-trip; the `signIn` callback never touches its tokens, like `channel-connections`). The JWT
  carries `remote` and `remoteEpoch`; switching channel from the phone keeps both.
- **State on this Mac only:** `<app data>/remote-access.json` (0600, atomic): switch, hash + salt, epoch, pinned login, failures.
  Not in the database, so a device handoff never carries it. A password change or switch-off bumps the epoch: phone sessions end
  at once. The first successful remote sign-in pins its `Tailscale-User-Login`; later remote requests must carry the same.
- **UI:** the login page shows a password form on a remote host; Google connect / reconnect buttons are hidden there; sign-out
  never follows NextAuth's localhost redirect. Settings → Общие card (changes only on the Mac).

## Consequences
- The network-exposure gate is addressed for this deployment only (the owner's tailnet): CSRF origin check on remote mutations,
  the reachability inventory above, the assumptions written here. Still open: plaintext local token storage (RISK-07), dependency
  advisories (RISK-06), best-effort upload size (RISK-01) -- acceptable inside one person's private network, not beyond it.
- New risk RISK-153 (a proxy that strips the headers; the owner's Tailscale account as the outer trust boundary).
- No MCP / API version change: agents keep their Mac-only endpoints.

## Verification (2026-11-14)
On this Mac with Tailscale 1.104.7, the branch's production build on port 3100 (isolated app data) behind a temporary
`tailscale serve --http=8081`: switch off → every remote page and API 403 while local requests and the MCP loopback check pass;
switch on → MCP, keys, agent tokens, handoff 403 Mac-only, no / foreign Origin 403, the login page 200, a wrong password refused,
the right one pinned the Tailscale login, 5 wrong passwords locked even the right one. HTTPS needs "HTTPS Certificates" enabled
in the tailnet's DNS settings (the owner's admin console) before `remote-access.sh enable`.

**Amendment 1 (2026-11-14, owner msg 4236).** The app shell reads four status routes on every page; a phone session may `GET` `/api/operation-lock`, `/api/device-sync/status`, `/api/device-sync/divergence` and `/api/cloud-connection/status` (only with a current remote session; operation-lock has no session check of its own). Every other method on those routes, and everything else in the Mac-only list, stays refused.

**Amendment 2 (2026-11-14, owner msg 4275: clips sent for review would not play on the phone).** The routes that send the
owner's local media to a browser — clip reviews (the clip and its attachments), storyboard takes, plan auditions — used
ADR 0029 §5's loopback-only rule. They now accept `isOwnerBrowserRequest`: this computer, or a remote request that came
through the proxy's remote gate (switch on, a current phone session: epoch + pinned Tailscale login) and still passes the
route's own session check. A request with a loopback Host and a foreign Origin (a page aiming at localhost) stays refused.
The System topic routes keep the loopback-only rule.

**Amendment 3 (2026-11-14, independent review of amendments 1–2).** The proxy now requires a current phone session for every
remote `/api/*` request, except the sign-in (`/api/auth/*`), the presence ping and the remote-access status read (both GET);
before, a remote request without a cookie went on to the route, whose own session check was then the only barrier. The
Mac-only list is matched on the decoded path (`/api/%6Dcp` is `/api/mcp`). The theme colour applies only below 768 px (desktop
Safari had tinted its tab bar).

**Amendment 3 (2026-11-29, owner TG 5157/5161).** The owner does not want key entry limited to the Mac («не делай такие блокировки
"можно ввести только на этом маке"»). The Gemini (`/api/gemini-media/key`), ElevenLabs (`/api/elevenlabs-speech/key`), Hugging Face
(`/api/media-generation/hf-token`) and GitHub (`/api/media-generation/github-token`) key routes leave `REMOTE_BLOCKED_PREFIXES`, as
the vidIQ key did (ADR 0077 amendment 2). A remote request still needs remote access switched on, a current password session with
the pinned Tailscale login and a same-origin request; the keys stay stored on this Mac only and never return except as a hint.
Still Mac-only: the RunPod credentials, this computer's paths, the relay secret, disconnecting a channel, agent tokens, MCP, the
device handoff/sync, Google sign-in and the operation lock.

**Amendment 4 (2026-12-03, BL-285, owner TG 5342 «сделай чтобы я мог логиниться и с других устройств»).** Google sign-in
(connecting a channel, renewing an expiring or dead grant) and connecting the Google Cloud work from the owner's other devices.
- **Return address per request.** `loopback-guard.remoteHttpsOrigin` (one derivation, also used by the Meta connect of ADR 0068):
  a remote request whose Host is a port-less `*.ts.net` name gives `https://<that host>`; anything else gives none. Google's
  redirect_uri is then `https://<host>/api/auth/callback/google` / `https://<host>/api/cloud-connection/callback`; on the Mac it
  stays `${NEXTAUTH_URL}/...` exactly as before. `NEXTAUTH_URL` is not changed (next-auth 4.24 takes its whole origin from it).
  For NextAuth the route builds per-request options (`src/lib/auth-remote.ts`) only for a remote request that already carries a
  current password session: the Google provider gets the address in its authorization request and in its token exchange (a
  `token.request` running the same openid-client `callback`, so state, PKCE and the ID token stay checked), and NextAuth's
  localhost redirects are rewritten to the Tailscale address. Start and callback derive it from the same Host.
- **Never a way in without the password.** The proxy lets `/api/auth/signin/google`, `/api/auth/callback/google`,
  `/api/cloud-connection/start` and `/api/cloud-connection/callback` through for a remote request only on the Tailscale HTTPS
  name (else 403 `remote_access_https_required`) and only with a current phone session (switch on, same epoch, pinned
  Tailscale login; else 401), on top of the same-origin check for the sign-in POST. The login page on a remote host stays the
  password form. A Google sign-in from the phone keeps the session a phone session (`remote` + the same epoch), like switching
  channel; the channel's tokens are stored on the Mac only (the same `signIn` callback), channel identity checks unchanged.
- **Why the host cannot redirect tokens elsewhere:** a request reaches these routes only through the remote gate (password
  session + pinned login); Google sends the code only to a redirect_uri registered in the OAuth client (the owner registers the
  two https addresses next to the localhost ones), and the code is useless without the PKCE verifier (an httpOnly cookie of
  that same origin) and the client secret, which never leaves the server.
- Still Mac-only: disconnecting the Cloud, disconnecting a channel and everything else in the Mac-only list above. The Google
  connect / reconnect buttons show on the phone (Settings → Channels, the channel switcher, the re-login dialog).
