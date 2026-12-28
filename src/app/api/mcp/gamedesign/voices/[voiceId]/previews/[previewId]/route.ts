import { getMcpConnectionEnabled, insertGamedesignCallLogEntry } from "@/lib/db";
import { createGamedesignTokenCore } from "@/lib/gamedesign-agent-tokens";
import { gamedesignVoiceFilesForProduction } from "@/composition/gamedesign-voice";
import { GAMEDESIGN_PREVIEW_DOWNLOAD_LOG_NAME } from "@/mcp/gamedesign-server";
import { gamedesignDownloadGate, gamedesignFileResponse, gamedesignJsonError, gamedesignReadRefusal, type GamedesignDownloadFile } from "../../../../role-download";

// Never cached or prerendered: every download is an authenticated, per-request GameDesign read.
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const VOICE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const PREVIEW_ID = /^p[1-9][0-9]?$/;

export type GamedesignPreviewRouteDeps = {
  isConnectionEnabled(): Promise<boolean>;
  verifyToken(token: string): Promise<{ tokenId: string }>;
  /** A preview of the role's OWN voice (the registry in its scope; `voice_not_found` otherwise), read inside the role folder only. */
  readPreview(voiceId: string, previewId: string): Promise<GamedesignDownloadFile>;
  recordCall(entry: { tool: string; outcome: "ok" | "error"; errorCode: string | null; target: string | null }): Promise<void>;
};

const defaultDeps: GamedesignPreviewRouteDeps = {
  isConnectionEnabled: getMcpConnectionEnabled,
  verifyToken: (token) => createGamedesignTokenCore().verifyToken(token),
  readPreview: (voiceId, previewId) => gamedesignVoiceFilesForProduction().readPreview(voiceId, previewId),
  recordCall: (entry) => insertGamedesignCallLogEntry({ at: new Date(), ...entry }),
};

/**
 * BL-302 (ADR 0084, GD_VOICE_PLAN.md §3): the GameDesign agent downloads a preview of one of its own designed voices as raw bytes, e.g.
 * `curl -sf -H "Authorization: Bearer $YTM_GAMEDESIGN_TOKEN" -o p2.mp3 http://127.0.0.1:<port>/api/mcp/gamedesign/voices/<voiceId>/previews/p2`.
 * The same gate as the role's files route; a channel's voice is not found; a link or a path outside the role folder is
 * `elevenlabs_output_failed`; logged as `gamedesign_voice_preview_download`.
 */
export function createGamedesignPreviewGetHandler(deps: GamedesignPreviewRouteDeps = defaultDeps) {
  return async function GET(request: Request, context: { params: Promise<{ voiceId: string; previewId: string }> }): Promise<Response> {
    const refused = await gamedesignDownloadGate(request, deps);
    if (refused) return refused;

    const { voiceId, previewId } = await context.params;
    const target = typeof voiceId === "string" ? `${voiceId.slice(0, 80)}/${String(previewId).slice(0, 8)}` : null;
    const log = (outcome: "ok" | "error", errorCode: string | null) => deps.recordCall({ tool: GAMEDESIGN_PREVIEW_DOWNLOAD_LOG_NAME, outcome, errorCode, target }).catch(() => undefined);
    if (typeof voiceId !== "string" || !VOICE_ID.test(voiceId) || typeof previewId !== "string" || !PREVIEW_ID.test(previewId)) {
      await log("error", "validation_failed");
      return gamedesignJsonError(400, "validation_failed", "voiceId must be a voice id (letters, digits, '_' and '-', at most 80) and previewId p1, p2 or p3.");
    }
    let file: GamedesignDownloadFile;
    try {
      file = await deps.readPreview(voiceId, previewId);
    } catch (error) {
      return gamedesignReadRefusal(error, log, "preview download");
    }
    await log("ok", null);
    return gamedesignFileResponse(file, "preview");
  };
}

export const GET = createGamedesignPreviewGetHandler();
