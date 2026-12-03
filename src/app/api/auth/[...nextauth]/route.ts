import NextAuth from "next-auth";
import { getToken } from "next-auth/jwt";
import type { NextRequest } from "next/server";
import { authOptions } from "@/lib/auth";
import { remoteAuthContext, remoteGoogleAuthOptions, withRemoteOrigin } from "@/lib/auth-remote";
import { isRemoteRequest } from "@/lib/loopback-guard";

type Context = { params: Promise<{ nextauth: string[] }> };

// BL-285 (ADR 0067 amendment 4): on the Mac, and for a remote request without a current password session, exactly the old
// handler (`authOptions`, NextAuth's NEXTAUTH_URL origin). A remote request with a current phone session gets the per-request
// options of `src/lib/auth-remote.ts` (Google's return address on the HTTPS Tailscale name; the session stays a phone session).
async function handler(request: NextRequest, context: Context): Promise<Response> {
  if (!isRemoteRequest(request.headers)) return NextAuth(request, context, authOptions);
  const token = await getToken({ req: request, secret: process.env.NEXTAUTH_SECRET }).catch(() => null);
  const remote = await remoteAuthContext(request.headers, token);
  if (!remote) return NextAuth(request, context, authOptions);
  return withRemoteOrigin(await NextAuth(request, context, remoteGoogleAuthOptions(authOptions, remote)), remote.origin);
}

export { handler as GET, handler as POST };
