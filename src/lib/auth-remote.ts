import type { NextAuthOptions } from "next-auth";
import type { JWT } from "next-auth/jwt";
import { googleProvider } from "./auth";
import { remoteHttpsOrigin } from "./loopback-guard";

// BL-285 (owner TG 5342 «сделай чтобы я мог логиниться и с других устройств», ADR 0067 amendment 4): Google sign-in -- connecting
// a channel, renewing an expiring or dead grant -- from the owner's other device through `tailscale serve`. NextAuth 4.24 takes
// its whole origin from NEXTAUTH_URL (`utils/detect-origin.js`; the Mac's localhost) and that stays global and unchanged. For one
// request at a time, and only when that request already carries a CURRENT password session (switch on, the same epoch, the pinned
// Tailscale login), the Google provider gets this request's HTTPS Tailscale address as its return address, the session stays a
// password session, and NextAuth's localhost redirects are rewritten to that address. Every other request -- the Mac, a remote
// request without a password session (the password sign-in itself), any other host -- gets the plain `authOptions`.

export const GOOGLE_CALLBACK_PATH = "/api/auth/callback/google";

export type RemoteAuthContext = { origin: string; remoteEpoch: unknown };

/**
 * Null unless the request came through `tailscale serve` on a port-less `*.ts.net` Host AND its session token is a current phone
 * session. The proxy's remote gate already demands both for the Google sign-in paths; checked again here because this is what
 * decides the return address and the flags of the new session.
 */
export async function remoteAuthContext(headers: Headers, token: JWT | null): Promise<RemoteAuthContext | null> {
  const origin = remoteHttpsOrigin(headers);
  if (!origin || !token || token.remote !== true) return null;
  const { getRemoteAccess } = await import("./remote-access");
  if (!(await getRemoteAccess().sessionValid(token.remoteEpoch, headers.get("tailscale-user-login")))) return null;
  return { origin, remoteEpoch: token.remoteEpoch };
}

function defaultRedirect(url: string, baseUrl: string): string {
  // next-auth's own default (`core/lib/default-callbacks.js`)
  if (url.startsWith("/")) return `${baseUrl}${url}`;
  try {
    if (new URL(url).origin === baseUrl) return url;
  } catch {
    // not a URL: fall through to the base
  }
  return baseUrl;
}

/** `base` with the Google provider pointed at this request's HTTPS Tailscale address. Nothing else in `base` changes. */
export function remoteGoogleAuthOptions(base: NextAuthOptions, ctx: RemoteAuthContext): NextAuthOptions {
  const redirectUri = `${ctx.origin}${GOOGLE_CALLBACK_PATH}`;
  const baseJwt = base.callbacks?.jwt;
  const baseRedirect = base.callbacks?.redirect;
  return {
    ...base,
    providers: base.providers.map((p) => (p.id === "google" ? googleProvider(redirectUri) : p)),
    callbacks: {
      ...base.callbacks,
      // A Google sign-in issues a fresh token (next-auth's callback route never passes the old one in): it switches the active
      // channel like `channel-connections` and stays a phone session -- the same epoch, so a password change or switch-off still
      // ends it and the proxy keeps checking it. The channel's tokens go only to the database here on the Mac (`signIn`).
      async jwt(params) {
        const token = baseJwt ? await baseJwt(params) : params.token;
        if (params.account?.provider === "google") {
          token.remote = true;
          token.remoteEpoch = ctx.remoteEpoch;
        }
        return token;
      },
      // The page sends its own address (`https://<mac>.<tailnet>.ts.net/...`) as the place to come back to.
      async redirect({ url, baseUrl }) {
        try {
          if (new URL(url).origin === ctx.origin) return url;
        } catch {
          // relative or malformed: the base behaviour below
        }
        return baseRedirect ? baseRedirect({ url, baseUrl }) : defaultRedirect(url, baseUrl);
      },
    },
  };
}

function swapOrigin(value: string, localOrigin: string, remoteOrigin: string): string {
  if (!value.startsWith(localOrigin)) return value;
  const rest = value.slice(localOrigin.length);
  return rest === "" || "/?#".includes(rest[0]) ? `${remoteOrigin}${rest}` : value;
}

/**
 * NextAuth answers with `${NEXTAUTH_URL}/...` addresses (its error page, the callback URL, the sign-in page): on the phone those
 * point at the phone's own localhost. Rewrites the `Location` header and a `{ url }` JSON body (`signIn(..., { redirect: false })`
 * and the client's JSON sign-in) from the Mac's local origin to the Tailscale origin; everything else, cookies included, is kept.
 */
export async function withRemoteOrigin(response: Response, remoteOrigin: string, localUrl = process.env.NEXTAUTH_URL): Promise<Response> {
  let localOrigin: string;
  try {
    localOrigin = new URL(localUrl ?? "").origin;
  } catch {
    return response;
  }
  const headers = new Headers(response.headers);
  const location = headers.get("location");
  if (location) headers.set("location", swapOrigin(location, localOrigin, remoteOrigin));
  let body: BodyInit | null = response.body;
  if ((headers.get("content-type") ?? "").includes("application/json")) {
    const text = await response.text();
    body = text;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === "object" && typeof (parsed as { url?: unknown }).url === "string") {
        body = JSON.stringify({ ...parsed, url: swapOrigin((parsed as { url: string }).url, localOrigin, remoteOrigin) });
      }
    } catch {
      // not JSON after all: passed through as it was
    }
  }
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}
