import { getMcpConnectionEnabled, insertGamedesignCallLogEntry } from "@/lib/db";
import { createGamedesignTokenCore } from "@/lib/gamedesign-agent-tokens";
import { errorResponse, verifyRoleRequest } from "@/lib/producer-mcp-endpoint";
import { isLoopbackRequest } from "@/lib/loopback-guard";
import { isDomainError } from "@/lib/shared-domain";
import { getVideoMetadataErrorStatus } from "@/app/api/video-metadata/error-status";
import { gamedesignSoundsForProduction } from "@/composition/speech";
import { GAMEDESIGN_DOWNLOAD_LOG_NAME, type GamedesignSoundFile } from "@/mcp/gamedesign-server";

// Never cached or prerendered: every download is an authenticated, per-request GameDesign read.
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const JOB_ID = /^[A-Za-z0-9_-]{1,80}$/;

export type GamedesignFileRouteDeps = {
  isConnectionEnabled(): Promise<boolean>;
  verifyToken(token: string): Promise<{ tokenId: string }>;
  /** The role's own finished file (`readAgentSoundFile`): another role's or a channel's job is not found; size-bounded; no links. */
  readFile(jobId: string): Promise<GamedesignSoundFile>;
  recordCall(entry: { tool: string; outcome: "ok" | "error"; errorCode: string | null; target: string | null }): Promise<void>;
};

const defaultDeps: GamedesignFileRouteDeps = {
  isConnectionEnabled: getMcpConnectionEnabled,
  verifyToken: (token) => createGamedesignTokenCore().verifyToken(token),
  readFile: (jobId) => gamedesignSoundsForProduction().readFile(jobId),
  recordCall: (entry) => insertGamedesignCallLogEntry({ at: new Date(), ...entry }),
};

function jsonError(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

/**
 * BL-300 (ADR 0083): the GameDesign agent downloads the finished file of one of its own sound-effect jobs as raw bytes, e.g.
 * `curl -sf -H "Authorization: Bearer $YTM_GAMEDESIGN_TOKEN" -o coin.mp3 http://127.0.0.1:<port>/api/mcp/gamedesign/files/<jobId>`
 * -- the file never passes through the model. The same gate as the role's MCP endpoint (loopback, MCP master switch, its own
 * `ytom_gd_` Bearer token: `verifyRoleRequest`), then only the role's own done job, every download (and refusal after the token
 * check) logged on the role's card.
 */
export function createGamedesignFileGetHandler(deps: GamedesignFileRouteDeps = defaultDeps) {
  return async function GET(request: Request, context: { params: Promise<{ jobId: string }> }): Promise<Response> {
    if (!isLoopbackRequest(request.headers)) {
      return errorResponse(403, "AGENT_ENDPOINT_NOT_LOOPBACK", "This endpoint only accepts requests addressed to this computer (localhost / 127.0.0.1).");
    }
    const verified = await verifyRoleRequest(request, { ...deps, roleName: "GameDesign" });
    if (verified instanceof Response) return verified;

    const { jobId } = await context.params;
    const target = typeof jobId === "string" ? jobId.slice(0, 80) : null;
    const log = (outcome: "ok" | "error", errorCode: string | null) =>
      deps.recordCall({ tool: GAMEDESIGN_DOWNLOAD_LOG_NAME, outcome, errorCode, target }).catch(() => undefined);
    if (typeof jobId !== "string" || !JOB_ID.test(jobId)) {
      await log("error", "validation_failed");
      return jsonError(400, "validation_failed", "jobId must be a job id such as el_... (letters, digits, '_' and '-', at most 80).");
    }
    let file: GamedesignSoundFile;
    try {
      file = await deps.readFile(jobId);
    } catch (error) {
      if (isDomainError(error)) {
        await log("error", error.code);
        return jsonError(getVideoMetadataErrorStatus(error.code), error.code, error.message);
      }
      console.error(`[gamedesign-files] download failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      await log("error", "internal_error");
      return jsonError(500, "internal_error", "internal error");
    }
    await log("ok", null);
    const fileName = file.fileName.replace(/[^A-Za-z0-9._-]/g, "_") || "sfx";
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
  };
}

export const GET = createGamedesignFileGetHandler();
