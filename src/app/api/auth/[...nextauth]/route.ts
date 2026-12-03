import NextAuth from "next-auth";
import { getToken } from "next-auth/jwt";
import type { NextRequest } from "next/server";
import { authOptions } from "@/lib/auth";
import { remoteAuthContext, remoteGoogleAuthOptions, withRemoteOrigin } from "@/lib/auth-remote";
import { isRemoteRequest } from "@/lib/loopback-guard";

const REMOTE_GOOGLE_PATHS = ["/api/auth/signin/google", "/api/auth/callback/google"];

type Context = { params: Promise<{ nextauth: string[] }> };

// BL-285 (ADR 0067 amendment 4): on the Mac, and for a remote request without a current password session, exactly the old
// handler (`authOptions`, NextAuth's NEXTAUTH_URL origin). A remote request with a current phone session gets the per-request
// options of `src/lib/auth-remote.ts` (Google's return address on the HTTPS Tailscale name; the session stays a phone session).
async function handler(request: NextRequest, context: Context): Promise<Response> {
  if (!isRemoteRequest(request.headers)) return NextAuth(request, context, authOptions);
  const token = await getToken({ req: request, secret: process.env.NEXTAUTH_SECRET }).catch(() => null);
  const remote = await remoteAuthContext(request.headers, token);
  if (!remote) {
    // Fails closed here too, not only in the proxy (review BL-285): Google's sign-in and callback from another device need a
    // current phone session. The password sign-in and the other NextAuth routes keep the old handler.
    if (REMOTE_GOOGLE_PATHS.some((p) => request.nextUrl.pathname.startsWith(p))) {
      return Response.json({ error: "unauthorized", message: "Sign in with the password first." }, { status: 401 });
    }
    return NextAuth(request, context, authOptions);
  }
  return withRemoteOrigin(await NextAuth(request, context, remoteGoogleAuthOptions(authOptions, remote)), remote.origin);
}

export { handler as GET, handler as POST };
