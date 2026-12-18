import { createRoleTokenServices, type RoleTokenStore } from "@/lib/role-agent-tokens";
import { GAMEDESIGN_AGENT_TOKEN_PREFIX } from "./contracts";

export function createGamedesignTokenServices(deps: { store: RoleTokenStore; generateSecret?: () => string }) {
  return createRoleTokenServices({
    kind: { prefix: GAMEDESIGN_AGENT_TOKEN_PREFIX, name: "GameDesign" },
    store: deps.store,
    generateSecret: deps.generateSecret,
  });
}

export type GamedesignTokenServices = ReturnType<typeof createGamedesignTokenServices>;
