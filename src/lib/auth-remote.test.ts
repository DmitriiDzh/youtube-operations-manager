import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { mock } from "node:test";
import type { NextAuthOptions } from "next-auth";
import { authOptions, googleProvider } from "./auth";
import { remoteAuthContext, remoteGoogleAuthOptions, withRemoteOrigin } from "./auth-remote";
import { cloudConnectionCallbackRedirectUri } from "./cloud-connection/redirect-uri";
import { remoteHttpsOrigin } from "./loopback-guard";

// BL-285 (owner TG 5342 «сделай чтобы я мог логиниться и с других устройств», ADR 0067 amendment 4). Expected values are the
// requirement's: on a remote request through `tailscale serve` (port-less *.ts.net Host) Google's return addresses are
// https://<that host>/api/auth/callback/google and https://<that host>/api/cloud-connection/callback; on the Mac they stay the
// NEXTAUTH_URL ones; a Google sign-in from a phone keeps the password session (remote flag + the same epoch).

const HOST = "mac-mini.rohu-quillback.ts.net";
const TS = { host: HOST, "x-forwarded-for": "100.64.0.7", "x-forwarded-host": HOST, "tailscale-user-login": "owner@example.com" };
const h = (o: Record<string, string>) => new Headers(o);

type GoogleOpts = {
  authorization: { params: Record<string, string> };
  token?: { request: (ctx: { client: unknown; params: unknown; checks: unknown }) => Promise<{ tokens: unknown }> };
};
const optionsOf = (p: unknown) => (p as { options: GoogleOpts }).options;

test("AC-RG-01 remoteHttpsOrigin: the Tailscale HTTPS name only, for a request that came through tailscale serve", () => {
  assert.equal(remoteHttpsOrigin(h(TS)), `https://${HOST}`);
  assert.equal(remoteHttpsOrigin(h({ ...TS, host: "MAC-MINI.Rohu-Quillback.TS.NET" })), `https://${HOST}`);
  for (const [why, headers] of [
    ["the Mac itself (localhost)", { host: "localhost:3000" }],
    ["the Mac itself (127.0.0.1)", { host: "127.0.0.1:3000" }],
    ["the Mac with Next's own loopback forwarding", { host: "127.0.0.1:3000", "x-forwarded-for": "::ffff:127.0.0.1", "x-forwarded-host": "127.0.0.1:3000" }],
    ["a loopback Host forwarded for a ts.net name (Host decides)", { host: "localhost:3000", "x-forwarded-host": "evil.ts.net", "tailscale-user-login": "x@y" }],
    ["a ts.net name with a port", { ...TS, host: `${HOST}:8443` }],
    ["another domain", { ...TS, host: "evil.example" }],
    ["a look-alike suffix", { ...TS, host: "mac.ts.net.evil.example" }],
    ["a bare suffix", { ...TS, host: ".ts.net" }],
    ["no Host", {}],
  ] as const) {
    assert.equal(remoteHttpsOrigin(h(headers as Record<string, string>)), null, why);
  }
});

test("AC-RG-02 cloud connection: the same redirect_uri for start and callback; localhost on the Mac, the ts.net name remote, refused elsewhere", () => {
  const previous = process.env.NEXTAUTH_URL;
  process.env.NEXTAUTH_URL = "http://localhost:3000";
  try {
    assert.equal(cloudConnectionCallbackRedirectUri(h({ host: "localhost:3000" })), "http://localhost:3000/api/cloud-connection/callback");
    assert.equal(cloudConnectionCallbackRedirectUri(h(TS)), `https://${HOST}/api/cloud-connection/callback`);
    assert.equal(cloudConnectionCallbackRedirectUri(h({ ...TS, host: "127.0.0.1:3000" })), null, "remote, not the HTTPS name: fail closed");
    assert.equal(cloudConnectionCallbackRedirectUri(h({ ...TS, host: "evil.example" })), null);
  } finally {
    if (previous === undefined) delete process.env.NEXTAUTH_URL;
    else process.env.NEXTAUTH_URL = previous;
  }
});

test("AC-RG-03 the Mac's Google provider is unchanged: NextAuth's own callback, no redirect_uri override, no custom token exchange", () => {
  const mac = authOptions.providers.find((p) => p.id === "google");
  assert.ok(mac);
  const o = optionsOf(mac);
  assert.equal(o.authorization.params.redirect_uri, undefined);
  assert.equal(o.token, undefined);
  assert.equal(o.authorization.params.access_type, "offline");
  assert.equal(o.authorization.params.prompt, "select_account consent");
});

test("AC-RG-04 a remote Google provider sends AND exchanges with the same Tailscale redirect_uri, through openid-client's own checks", async () => {
  const uri = `https://${HOST}/api/auth/callback/google`;
  const o = optionsOf(googleProvider(uri));
  assert.equal(o.authorization.params.redirect_uri, uri);
  assert.equal(o.authorization.params.scope, optionsOf(googleProvider()).authorization.params.scope);
  const calls: unknown[][] = [];
  const client = { callback: async (...args: unknown[]) => { calls.push(args); return { access_token: "a" }; } };
  const params = { code: "c", state: "s" };
  const checks = { state: "s", code_verifier: "v" };
  const result = await o.token!.request({ client, params, checks });
  assert.deepEqual(calls, [[uri, params, checks]]);
  assert.deepEqual(result, { tokens: { access_token: "a" } });
});

test("AC-RG-05 remote options: only the Google provider changes; a Google sign-in stays a phone session with the same epoch", async () => {
  const ctx = { origin: `https://${HOST}`, remoteEpoch: 4 };
  const remote = remoteGoogleAuthOptions(authOptions, ctx);
  assert.equal(remote.providers.length, authOptions.providers.length);
  authOptions.providers.forEach((p, i) => {
    if (p.id === "google") assert.equal(optionsOf(remote.providers[i]).authorization.params.redirect_uri, `https://${HOST}/api/auth/callback/google`);
    else assert.equal(remote.providers[i], p);
  });
  assert.equal(remote.callbacks!.signIn, authOptions.callbacks!.signIn, "tokens are stored by the same signIn callback (Mac database only)");
  const jwt = remote.callbacks!.jwt! as (p: unknown) => Promise<Record<string, unknown>>;
  const google = await jwt({ token: { sub: "g-user" }, user: { id: "g-user" }, account: { provider: "google", type: "oauth" } });
  assert.deepEqual([google.sub, google.remote, google.remoteEpoch], ["g-user", true, 4]);
  const later = await jwt({ token: { sub: "g-user", remote: true, remoteEpoch: 4 } });
  assert.deepEqual([later.remote, later.remoteEpoch], [true, 4], "a later session read keeps it");
  const viaPassword = await jwt({ token: { sub: "u" }, user: { id: "u", remote: true, remoteEpoch: 4 }, account: { provider: "remote-password", type: "credentials" } });
  assert.deepEqual([viaPassword.remote, viaPassword.remoteEpoch], [true, 4]);
});

test("AC-RG-06 remote options: come back to the phone's own address; any other origin falls back to the base", async () => {
  const remote = remoteGoogleAuthOptions(authOptions, { origin: `https://${HOST}`, remoteEpoch: 1 });
  const redirect = remote.callbacks!.redirect! as NonNullable<NextAuthOptions["callbacks"]>["redirect"] & ((p: { url: string; baseUrl: string }) => Promise<string>);
  const baseUrl = "http://localhost:3000";
  assert.equal(await redirect({ url: `https://${HOST}/settings/channels`, baseUrl }), `https://${HOST}/settings/channels`);
  assert.equal(await redirect({ url: "https://evil.example/x", baseUrl }), baseUrl);
  assert.equal(await redirect({ url: "https://other.ts.net/x", baseUrl }), baseUrl);
  assert.equal(await redirect({ url: "/home", baseUrl }), `${baseUrl}/home`);
});

test("AC-RG-07 NextAuth's localhost answers are rewritten to the Tailscale address; Google's own URL and the cookies untouched", async () => {
  const origin = `https://${HOST}`;
  const headers = new Headers({ location: "http://localhost:3000/api/auth/error?error=AccessDenied" });
  headers.append("set-cookie", "next-auth.session-token=abc; Path=/; HttpOnly");
  headers.append("set-cookie", "next-auth.state=def; Path=/; HttpOnly");
  const r = await withRemoteOrigin(new Response(null, { status: 302, headers }), origin, "http://localhost:3000");
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), `${origin}/api/auth/error?error=AccessDenied`);
  assert.equal(r.headers.getSetCookie().length, 2);

  const google = "https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=x";
  const g = await withRemoteOrigin(new Response(null, { status: 302, headers: { location: google } }), origin, "http://localhost:3000");
  assert.equal(g.headers.get("location"), google);

  const lookalike = await withRemoteOrigin(new Response(null, { status: 302, headers: { location: "http://localhost:30000/x" } }), origin, "http://localhost:3000");
  assert.equal(lookalike.headers.get("location"), "http://localhost:30000/x");

  const json = await withRemoteOrigin(Response.json({ url: "http://localhost:3000/api/auth/error?error=Callback" }), origin, "http://localhost:3000");
  assert.deepEqual(await json.json(), { url: `${origin}/api/auth/error?error=Callback` });
  const jsonGoogle = await withRemoteOrigin(Response.json({ url: google }), origin, "http://localhost:3000");
  assert.deepEqual(await jsonGoogle.json(), { url: google });
});

test("AC-RG-08 remoteAuthContext: only a current phone session on the Tailscale HTTPS name gets the remote options", async () => {
  const { getRemoteAccess } = await import("./remote-access");
  const ra = getRemoteAccess();
  await ra.setPassword("correct horse");
  await ra.setEnabled(true);
  const { epoch } = await ra.verifyPassword("correct horse", "owner@example.com"); // pins the Tailscale login
  const good = { sub: "u1", remote: true, remoteEpoch: epoch };
  assert.deepEqual(await remoteAuthContext(h(TS), good), { origin: `https://${HOST}`, remoteEpoch: epoch });
  assert.equal(await remoteAuthContext(h(TS), null), null, "no session (no password yet)");
  assert.equal(await remoteAuthContext(h(TS), { sub: "u1" }), null, "a Mac (Google) session token is not a phone session");
  assert.equal(await remoteAuthContext(h({ ...TS, "tailscale-user-login": "intruder@example.com" }), good), null, "another Tailscale login");
  assert.equal(await remoteAuthContext(h({ ...TS, host: "127.0.0.1:3000" }), good), null, "not the HTTPS name");
  assert.equal(await remoteAuthContext(h({ host: "localhost:3000" }), good), null, "the Mac itself keeps the plain options");
  await ra.setPassword("another horse"); // bumps the epoch
  assert.equal(await remoteAuthContext(h(TS), good), null, "a stale epoch");
  await ra.setEnabled(false);
});

test("AC-RG-09 end to end through next-auth's own handler: the Google consent URL carries the Tailscale redirect_uri remotely, localhost on the Mac", async () => {
  // No network: Google's discovery document is replaced by the same endpoints, locally.
  const { Issuer } = await import("openid-client");
  const discover = mock.method(Issuer, "discover", async () => new Issuer({
    issuer: "https://accounts.google.com",
    authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    token_endpoint: "https://oauth2.googleapis.com/token",
    jwks_uri: "https://www.googleapis.com/oauth2/v3/certs",
  }));
  // next-auth's exported handler, its API-route form (the App Router form needs Next's request context); same core underneath.
  const NextAuth = (await import("next-auth")).default as unknown as (req: unknown, res: unknown, options: NextAuthOptions) => Promise<void>;
  const previousUrl = process.env.NEXTAUTH_URL;
  const previousClient = process.env.GOOGLE_CLIENT_ID;
  process.env.NEXTAUTH_URL = "http://localhost:3000";
  process.env.GOOGLE_CLIENT_ID = "test-client.apps.googleusercontent.com";
  // the providers read the client id when built: build the Mac's options again with it set
  const macOptions: NextAuthOptions = { ...authOptions, providers: authOptions.providers.map((p) => (p.id === "google" ? googleProvider() : p)) };
  const secret = "test-secret-bl285";
  const csrf = "t".repeat(64);
  const signIn = async (options: NextAuthOptions, host: string, callbackUrl: string) => {
    const headers: Record<string, string | string[]> = {};
    let json: { url?: string } = {};
    const res = {
      status() { return res; },
      getHeader: (k: string) => headers[k.toLowerCase()],
      setHeader: (k: string, v: string | string[]) => { headers[k.toLowerCase()] = v; },
      json: (b: { url?: string }) => { json = b; },
      send: () => undefined,
      end: () => undefined,
    };
    await NextAuth({
      method: "POST",
      query: { nextauth: ["signin", "google"], login_hint: "owner@example.com" },
      headers: { host },
      cookies: { "next-auth.csrf-token": `${csrf}|${createHash("sha256").update(`${csrf}${secret}`).digest("hex")}` },
      body: { csrfToken: csrf, callbackUrl, json: "true" },
    }, res, { ...options, secret, logger: { error: (code: unknown) => console.error("next-auth", code), warn: () => undefined, debug: () => undefined } });
    return { url: new URL(json.url ?? "http://missing"), cookies: ([] as string[]).concat(headers["set-cookie"] ?? []).join("\n") };
  };
  try {
    const remoteOptions = remoteGoogleAuthOptions(macOptions, { origin: `https://${HOST}`, remoteEpoch: 1 });
    const remote = await signIn(remoteOptions, HOST, `https://${HOST}/settings/channels`);
    assert.equal(remote.url.origin + remote.url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
    assert.equal(remote.url.searchParams.get("redirect_uri"), `https://${HOST}/api/auth/callback/google`);
    assert.equal(remote.url.searchParams.get("login_hint"), "owner@example.com");
    assert.equal(remote.url.searchParams.get("code_challenge_method"), "S256", "PKCE still on");
    assert.ok(remote.url.searchParams.get("state"), "state still on");
    assert.match(remote.cookies, /next-auth\.pkce\.code_verifier=/);
    assert.match(remote.cookies, /next-auth\.callback-url=https%3A%2F%2Fmac-mini\.rohu-quillback\.ts\.net%2Fsettings%2Fchannels/, "comes back to the phone's page");

    const mac = await signIn(macOptions, "localhost:3000", "http://localhost:3000/settings/channels");
    assert.equal(mac.url.searchParams.get("redirect_uri"), "http://localhost:3000/api/auth/callback/google", "the Mac flow is unchanged");
  } finally {
    discover.mock.restore();
    if (previousUrl === undefined) delete process.env.NEXTAUTH_URL;
    else process.env.NEXTAUTH_URL = previousUrl;
    if (previousClient === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = previousClient;
  }
});
