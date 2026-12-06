import { lstat, realpath } from "node:fs/promises";
import type { AgentTokenFiles } from "@/lib/agent-token-files";
import { createAgentTokenCore } from "@/lib/agent-tokens";
import { createChannelWorkspacesCore } from "@/lib/channel-workspaces";
import { createDraftChannelsCore, draftChannelHostLabel } from "@/lib/draft-channels";
import { createDraftChannelProvisioningService, processProvisioningLock, type DraftChannelProvisioningService } from "@/lib/draft-channel-provisioning";
import { validateOperatorDirectoryPath } from "@/lib/local-path-validation";

// BL-290 (PRODUCER_DRAFT_CREATE_PLAN.md D13, ADR 0079 Amendment 1): the production wiring of `draft-channel-provisioning` for the
// Producer endpoint -- the cores of `draft-channels` (the registry document), `channel-workspaces`, `agent-tokens` and the token files
// the caller hands in, the device mutation gate, this computer's host label as `draft-channels` records it, and the process's one lock.
// Loaded by `session-deps.ts` only when one of the two draft channel tools is called, so a failing module never takes another Producer
// tool down (AGENTS.md §M). The token files are always injected: the route passes this server user's own folder, a test a temporary one.

/** The label of a key the Producer's path issues (shown in Settings' key list; never token-like). */
export const PRODUCER_DRAFT_KEY_LABEL = "Producer";

export function createProductionDraftProvisioning(options: {
  tokenFiles: AgentTokenFiles;
  /** The device mutation gate (operation lock, recovery mode): the same check as the Producer's other writes. */
  assertDeviceAvailable(): Promise<void>;
}): DraftChannelProvisioningService {
  const drafts = createDraftChannelsCore();
  const workspaces = createChannelWorkspacesCore();
  const tokens = createAgentTokenCore();
  return createDraftChannelProvisioningService({
    drafts: {
      list: () => drafts.list(),
      get: (draftId) => drafts.get(draftId),
      create: (input, origin) => drafts.create(input, origin),
    },
    workspaces: {
      validatePath: (candidate) => validateOperatorDirectoryPath(candidate),
      listWorkspaces: () => workspaces.listWorkspaces(),
      listStoredWorkspaces: () => workspaces.listStoredWorkspaces(),
      setWorkspace: (input) => workspaces.setWorkspace(input),
    },
    tokens: {
      issueToken: ({ channelId }) => tokens.issueToken({ channelId, label: PRODUCER_DRAFT_KEY_LABEL }),
      revokeToken: (input) => tokens.revokeToken(input),
      listActiveTokens: () => tokens.listActiveTokens(),
      findChannelOfHash: (hash) => tokens.findChannelOfHash(hash),
    },
    tokenFiles: options.tokenFiles,
    fs: {
      realpath: (target) => realpath(target),
      async isSymlink(target) {
        try {
          return (await lstat(target)).isSymbolicLink();
        } catch {
          return false;
        }
      },
    },
    hostLabel: draftChannelHostLabel,
    now: () => new Date(),
    assertDeviceAvailable: options.assertDeviceAvailable,
    lock: processProvisioningLock(),
  });
}
