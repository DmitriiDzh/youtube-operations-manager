import { createGamedesignTokenStore } from "./adapters/store";
import { createGamedesignTokenServices } from "./services";

/** BL-300 -- the GameDesign role's token; see `./contracts.ts`. */
export function createGamedesignTokenCore() {
  return createGamedesignTokenServices({ store: createGamedesignTokenStore() });
}

export type GamedesignTokenCore = ReturnType<typeof createGamedesignTokenCore>;
export type { GamedesignTokenBinding, GamedesignTokenSummary, IssuedGamedesignToken } from "./contracts";
export { GAMEDESIGN_AGENT_TOKEN_PREFIX } from "./contracts";
