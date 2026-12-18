import {
  findActiveGamedesignAgentTokenByHash,
  findGamedesignAgentTokenByHash,
  listActiveGamedesignAgentTokens,
  replaceGamedesignAgentToken,
  revokeGamedesignAgentTokens,
} from "@/lib/db";
import { shareAgentTokenChangeSoon } from "@/lib/agent-token-sync";
import type { RoleTokenStore } from "@/lib/role-agent-tokens";

// BL-300: like the Producer's store, a token issued, imported or revoked here is published to the other devices at once (best
// effort, never awaited).

/** `onChanged` defaults to publishing the change to the other devices; injectable for tests. */
export function createGamedesignTokenStore(onChanged: () => void = shareAgentTokenChangeSoon): RoleTokenStore {
  return {
    async replace(input) {
      await replaceGamedesignAgentToken(input);
      onChanged();
    },
    async revoke() {
      const revoked = await revokeGamedesignAgentTokens();
      if (revoked > 0) onChanged();
      return revoked;
    },
    findActiveByHash: (tokenHash) => findActiveGamedesignAgentTokenByHash(tokenHash),
    findByHash: (tokenHash) => findGamedesignAgentTokenByHash(tokenHash),
    listActive: () => listActiveGamedesignAgentTokens(),
  };
}
