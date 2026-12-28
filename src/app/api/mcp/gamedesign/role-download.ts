import { getVideoMetadataErrorStatus } from "@/app/api/video-metadata/error-status";
import { isLoopbackRequest } from "@/lib/loopback-guard";
import { errorResponse, verifyRoleRequest } from "@/lib/producer-mcp-endpoint";
import { isDomainError } from "@/lib/shared-domain";

// BL-300 (ADR 0083 §4) / BL-302 (ADR 0084): the GameDesign role's raw-file downloads (its sound files, its voice takes, its voices'
// previews) share one gate and one answer shape: loopback only, the MCP master switch, the role's own `ytom_gd_` Bearer token
// (`verifyRoleRequest`), the bytes with their type, name and SHA-256, uncached; every download (and refusal after the token check)
// is logged on the role's card.

export type GamedesignDownloadFile = { fileName: string; mimeType: string; sha256: string; data: Buffer };

export type GamedesignDownloadGateDeps = {
  isConnectionEnabled(): Promise<boolean>;
  verifyToken(token: string): Promise<{ tokenId: string }>;
};

export type GamedesignDownloadLog = (outcome: "ok" | "error", errorCode: string | null) => Promise<void>;

/** The gate before any file is read: a Response is the refusal, null lets the request through. */
export async function gamedesignDownloadGate(request: Request, deps: GamedesignDownloadGateDeps): Promise<Response | null> {
  if (!isLoopbackRequest(request.headers)) {
    return errorResponse(403, "AGENT_ENDPOINT_NOT_LOOPBACK", "This endpoint only accepts requests addressed to this computer (localhost / 127.0.0.1).");
  }
  const verified = await verifyRoleRequest(request, { ...deps, roleName: "GameDesign" });
  return verified instanceof Response ? verified : null;
}

export function gamedesignJsonError(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

/** A refused read: a domain refusal keeps its code and HTTP status; anything else is a logged internal error. */
export async function gamedesignReadRefusal(error: unknown, log: GamedesignDownloadLog, what: string): Promise<Response> {
  if (isDomainError(error)) {
    await log("error", error.code);
    return gamedesignJsonError(getVideoMetadataErrorStatus(error.code), error.code, error.message);
  }
  console.error(`[gamedesign-files] ${what} failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  await log("error", "internal_error");
  return gamedesignJsonError(500, "internal_error", "internal error");
}

export function gamedesignFileResponse(file: GamedesignDownloadFile, fallbackName: string): Response {
  const fileName = file.fileName.replace(/[^A-Za-z0-9._-]/g, "_") || fallbackName;
  return new Response(new Uint8Array(file.data), {
    status: 200,
    headers: {
      "content-type": file.mimeType,
      "content-length": String(file.data.length),
      "content-disposition": `attachment; filename="${fileName}"`,
      "x-content-sha256": file.sha256,
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    },
  });
}
