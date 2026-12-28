import { getMcpConnectionEnabled, insertGamedesignCallLogEntry } from "@/lib/db";
import { createGamedesignTokenCore } from "@/lib/gamedesign-agent-tokens";
import { isDomainError } from "@/lib/shared-domain";
import { gamedesignSoundsForProduction } from "@/composition/speech";
import { gamedesignVoiceFilesForProduction } from "@/composition/gamedesign-voice";
import { GAMEDESIGN_DOWNLOAD_LOG_NAME, GAMEDESIGN_VOICE_DOWNLOAD_LOG_NAME, type GamedesignSoundFile } from "@/mcp/gamedesign-server";
import { gamedesignDownloadGate, gamedesignFileResponse, gamedesignJsonError, gamedesignReadRefusal, type GamedesignDownloadFile } from "../../role-download";

// Never cached or prerendered: every download is an authenticated, per-request GameDesign read.
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const JOB_ID = /^[A-Za-z0-9_-]{1,80}$/;

export type GamedesignFileRouteDeps = {
  isConnectionEnabled(): Promise<boolean>;
  verifyToken(token: string): Promise<{ tokenId: string }>;
  /** The role's own finished file (`readAgentSoundFile`): another role's or a channel's job is not found; size-bounded; no links. */
  readFile(jobId: string): Promise<GamedesignSoundFile>;
  /** BL-302: the role's own done SPEECH take of a voice batch (kind and actor pinned), asked only when the sfx read found nothing. */
  readVoiceTake?(jobId: string): Promise<GamedesignDownloadFile>;
  recordCall(entry: { tool: string; outcome: "ok" | "error"; errorCode: string | null; target: string | null }): Promise<void>;
};

const defaultDeps: GamedesignFileRouteDeps = {
  isConnectionEnabled: getMcpConnectionEnabled,
  verifyToken: (token) => createGamedesignTokenCore().verifyToken(token),
  readFile: (jobId) => gamedesignSoundsForProduction().readFile(jobId),
  readVoiceTake: (jobId) => gamedesignVoiceFilesForProduction().readTake(jobId),
  recordCall: (entry) => insertGamedesignCallLogEntry({ at: new Date(), ...entry }),
};

const notFound = (error: unknown) => isDomainError(error) && error.code === "elevenlabs_job_not_found";

/**
 * BL-300 (ADR 0083): the GameDesign agent downloads the finished file of one of its own sound-effect jobs as raw bytes, e.g.
 * `curl -sf -H "Authorization: Bearer $YTM_GAMEDESIGN_TOKEN" -o coin.mp3 http://127.0.0.1:<port>/api/mcp/gamedesign/files/<jobId>`
 * -- the file never passes through the model. The same gate as the role's MCP endpoint (`../../role-download.ts`), then only the role's
 * own done job, every download (and refusal after the token check) logged on the role's card. BL-302 (ADR 0084): a job that is not one
 * of its sound effects may be one of its done voice takes (logged as `gamedesign_voice_download`); anything else stays not found.
 */
export function createGamedesignFileGetHandler(deps: GamedesignFileRouteDeps = defaultDeps) {
  return async function GET(request: Request, context: { params: Promise<{ jobId: string }> }): Promise<Response> {
    const refused = await gamedesignDownloadGate(request, deps);
    if (refused) return refused;

    const { jobId } = await context.params;
    const target = typeof jobId === "string" ? jobId.slice(0, 80) : null;
    let logName = GAMEDESIGN_DOWNLOAD_LOG_NAME;
    const log = (outcome: "ok" | "error", errorCode: string | null) => deps.recordCall({ tool: logName, outcome, errorCode, target }).catch(() => undefined);
    if (typeof jobId !== "string" || !JOB_ID.test(jobId)) {
      await log("error", "validation_failed");
      return gamedesignJsonError(400, "validation_failed", "jobId must be a job id such as el_... (letters, digits, '_' and '-', at most 80).");
    }
    let file: GamedesignDownloadFile;
    try {
      try {
        file = await deps.readFile(jobId);
      } catch (error) {
        if (!notFound(error) || !deps.readVoiceTake) throw error;
        try {
          file = await deps.readVoiceTake(jobId);
          logName = GAMEDESIGN_VOICE_DOWNLOAD_LOG_NAME;
        } catch (voiceError) {
          // Neither a sound of the role nor one of its takes: the same answer as before BL-302.
          if (notFound(voiceError)) throw error;
          logName = GAMEDESIGN_VOICE_DOWNLOAD_LOG_NAME;
          throw voiceError;
        }
      }
    } catch (error) {
      return gamedesignReadRefusal(error, log, "download");
    }
    await log("ok", null);
    return gamedesignFileResponse(file, "sfx");
  };
}

export const GET = createGamedesignFileGetHandler();
