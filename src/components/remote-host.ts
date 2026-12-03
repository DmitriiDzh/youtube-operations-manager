"use client";

// BL-251: is this page open on another device (through tailscale serve) rather than on the Mac itself? The server decides
// security on its own (src/proxy.ts); this only picks what the page shows: the password form instead of the Google button on the
// login page. BL-285: the Google connect / reconnect buttons inside the app show on both.
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function isRemoteHost(): boolean {
  if (typeof window === "undefined") return false;
  return !LOOPBACK.has(window.location.hostname.toLowerCase());
}
