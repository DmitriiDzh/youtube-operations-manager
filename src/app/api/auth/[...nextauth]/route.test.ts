import assert from "node:assert/strict";
import { test } from "node:test";
import { NextRequest } from "next/server";

// BL-285 review finding 2 (ADR 0067 amendment 4): Google's sign-in and callback from another device need a current phone
// session; the route refuses them on its own, not only through the proxy. Expected values come from that requirement.
const ctx = { params: Promise.resolve({ nextauth: [] as string[] }) };
const remoteHeaders = { host: "mac-mini.example.ts.net", "tailscale-user-login": "owner@example.com" };

test("BL-285 route: a remote Google sign-in or callback without a phone session is refused with 401, before NextAuth runs", async () => {
  process.env.NEXTAUTH_SECRET ??= "test-secret-bl285";
  const { GET, POST } = await import("./route");
  for (const [handler, method, path] of [
    [POST, "POST", "/api/auth/signin/google"],
    [GET, "GET", "/api/auth/callback/google?code=c&state=s"],
  ] as const) {
    const res = await handler(new NextRequest(`https://mac-mini.example.ts.net${path}`, { method, headers: remoteHeaders }), ctx);
    assert.equal(res.status, 401, `${method} ${path}`);
    assert.equal((await res.json()).error, "unauthorized");
  }
});
