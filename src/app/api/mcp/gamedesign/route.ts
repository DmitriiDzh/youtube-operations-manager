import { assertDeviceAvailableForMutation } from "@/lib/device-mutation-gate";
import { getMcpConnectionEnabled, insertGamedesignCallLogEntry, rawSqlClient, recordGatewayCallOutcome } from "@/lib/db";
import { createGamedesignTokenCore } from "@/lib/gamedesign-agent-tokens";
import { createProducerMcpEndpoint } from "@/lib/producer-mcp-endpoint";
import { createGamedesignMcpServer, GAMEDESIGN_TOOL_NAMES } from "@/mcp/gamedesign-server";
import { gamedesignSoundsForProduction } from "@/composition/speech";
import { gamedesignVoiceFilesForProduction, gamedesignVoiceRoleForProduction } from "@/composition/gamedesign-voice";

// Never cached or prerendered: every call is an authenticated, per-request GameDesign session.
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// BL-300 (ADR 0083; owner TG 5919). Wiring only: the GameDesign role's endpoint is the Producer's endpoint (the same loopback, master
// switch, Bearer token and refused-call log; AGENTS.md §D) with its own token type (`ytom_gd_`) and its own closed tool list
// (`src/mcp/gamedesign-server.ts`: ElevenLabs sound effects, and BL-302's voice batches the owner approves).

const endpoint = createProducerMcpEndpoint({
  roleName: "GameDesign",
  isConnectionEnabled: getMcpConnectionEnabled,
  verifyToken: (token) => createGamedesignTokenCore().verifyToken(token),
  createServer: ({ session, origin }) =>
    createGamedesignMcpServer({
      sounds: gamedesignSoundsForProduction(),
      // BL-302: built per call, lazily; a failing voice module answers gamedesign_voice_unavailable and never touches the sfx tools.
      voice: { surface: gamedesignVoiceRoleForProduction, takeMeta: (jobId) => gamedesignVoiceFilesForProduction().takeMeta(jobId) },
      assertMutationAllowed: () => assertDeviceAvailableForMutation(rawSqlClient),
      reverify: () => session.reverify(),
      async recordCall(entry) {
        await recordGatewayCallOutcome("mcp_tool_calls", "allowed");
        await insertGamedesignCallLogEntry({ at: new Date(), ...entry });
      },
      noteRecorded: (tool) => session.noteRecorded(tool, null),
      origin,
    }),
  isProducerTool: (name) => GAMEDESIGN_TOOL_NAMES.includes(name),
  async recordRefusedCall(call) {
    await recordGatewayCallOutcome("mcp_tool_calls", "blocked");
    await insertGamedesignCallLogEntry({ at: new Date(), tool: call.tool, outcome: "error", errorCode: call.errorCode });
  },
});

// Stateless Streamable HTTP: only POST is meaningful. GET/DELETE get the endpoint's own explicit 405.
export const POST = endpoint.handle;
export const GET = endpoint.handle;
export const DELETE = endpoint.handle;
