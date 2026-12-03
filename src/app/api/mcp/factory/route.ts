import { createFactoryMcpEndpoint } from "@/lib/factory-mcp-endpoint";
import { createFactoryTokenCore } from "@/lib/factory-agent-tokens";
import { createFactoryMcpServer } from "@/mcp/factory-server";
import { createChannelConnectionsCore } from "@/lib/channel-connections";
import { createChannelWorkspacesCore } from "@/lib/channel-workspaces";
import { listActiveDraftChannels } from "@/lib/draft-channels/active";
import { getMcpConnectionEnabled, rawSqlClient, recordGatewayCallOutcome } from "@/lib/db";
import { assertDeviceAvailableForMutation } from "@/lib/device-mutation-gate";
import { createLogicalPathsCore } from "@/lib/logical-paths";
import { createRestartWhenIdleCore } from "@/lib/restart-when-idle";
import type { FactoryToolDeps } from "@/mcp/factory-server";
import { createFactoryChannelDeps } from "@/mcp/factory-channel-deps";
import { createFactoryMediaDeps } from "../factory-media-deps";

// Factory Operator access (docs/roadmap/plans/FACTORY_OPERATOR_ACCESS_PLAN.md F3). Wiring only (the channel part is shared with the
// channel workers in src/mcp/factory-channel-deps.ts, BL-217): which
// modules the factory tools may reach is pinned by `src/mcp/factory-server.test.ts`. This route never
// imports a YouTube gateway, analytics, change sets, batches, or channel-scope state.

function createFactoryToolDeps(): FactoryToolDeps {
  const logicalPaths = createLogicalPathsCore();
  const channelConnections = createChannelConnectionsCore();
  const channelWorkspaces = createChannelWorkspacesCore();
  return {
    readLogicalPath: (input) => logicalPaths.readPath(input, "factory"),
    listLogicalPaths: () => logicalPaths.listReadable("factory"),
    // Only these keys leave the app: never `connectedEmail`, `connectedAt`, `thumbnailUrl` or any user id.
    listChannels: async () => {
      // BL-287 stage 2 (ADR 0079 §9): the active draft channels follow the connected ones (the tool adds `bound`).
      const [connected, workspaces, drafts, draftWorkspaces] = await Promise.all([
        channelConnections.listConnectedChannels(),
        channelWorkspaces.listWorkspaces(),
        listActiveDraftChannels(),
        channelWorkspaces.listDraftWorkspaces(),
      ]);
      const pathByChannel = new Map([...workspaces, ...draftWorkspaces].map((entry) => [entry.channelId, entry.path]));
      return [...connected.map((channel) => ({ channelId: channel.channelId, title: channel.title })), ...drafts.map((draft) => ({ channelId: draft.draftId, title: draft.title }))].map(
        (channel) => {
          const path = pathByChannel.get(channel.channelId);
          return {
            channelId: channel.channelId,
            title: channel.title,
            workspace: path ? { configured: true as const, path } : { configured: false as const },
          };
        }
      );
    },
    recordOutcome: (outcome) => recordGatewayCallOutcome("mcp_tool_calls", outcome),
    // BL-132 / BL-133: the media core's factory-facing actions, shared with the channel workers (BL-218, ./factory-media-deps.ts).
    media: createFactoryMediaDeps(),
    ...createFactoryChannelDeps(),
    // BL-220 (ADR 0049): the Operator's holds are always `factory`; it releases only those (the module answers not_found otherwise).
    restart: {
      status: async () => ({ ...(await createRestartWhenIdleCore().status()) }),
      hold: async (input) => ({ ...(await createRestartWhenIdleCore().hold({ heldBy: "factory", minutes: input.minutes, reason: input.reason })) }),
      release: async (input) => ({ ...(await createRestartWhenIdleCore().releaseHold({ holdId: input.holdId, by: "factory" })) }),
    },
    assertMutationAllowed: () => assertDeviceAvailableForMutation(rawSqlClient),
  };
}


// Never cached or prerendered: every call is an authenticated, per-request Factory Operator session.
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const endpoint = createFactoryMcpEndpoint({
  isConnectionEnabled: getMcpConnectionEnabled,
  verifyToken: (token) => createFactoryTokenCore().verifyToken(token),
  createServer: ({ session }) => createFactoryMcpServer(createFactoryToolDeps(), { connectionEnabled: true, session }),
});

// Stateless Streamable HTTP: only POST is meaningful. GET/DELETE get the endpoint's own explicit 405
// (after the same loopback check), never Next's generic one.
export const POST = endpoint.handle;
export const GET = endpoint.handle;
export const DELETE = endpoint.handle;
