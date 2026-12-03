import { isRemoteRequest, remoteHttpsOrigin } from "@/lib/loopback-guard";

const CALLBACK_PATH = "/api/cloud-connection/callback";

/**
 * Shared by both `/api/cloud-connection/start` and `/api/cloud-connection/callback` -- Google rejects a token exchange whose
 * redirect_uri does not match the one used to start the flow byte-for-byte, so both routes compute it here from the same request
 * shape rather than each building the string independently.
 *
 * On the Mac itself: `${NEXTAUTH_URL}/api/cloud-connection/callback`, exactly as before. BL-285 (owner TG 5342, ADR 0067
 * amendment 4): from the owner's other device through `tailscale serve`, the HTTPS Tailscale address the browser is on
 * (`loopback-guard.remoteHttpsOrigin`); both are registered in the Google OAuth client. A remote request on any other host gets
 * null -- the route refuses it (fail closed) instead of sending the phone to the Mac's localhost.
 */
export function cloudConnectionCallbackRedirectUri(headers: Headers): string | null {
  const remote = remoteHttpsOrigin(headers);
  if (remote) return `${remote}${CALLBACK_PATH}`;
  if (isRemoteRequest(headers)) return null;
  return `${process.env.NEXTAUTH_URL}${CALLBACK_PATH}`;
}
