// ---------------------------------------------------------------------------
// BL-302 (ADR 0084): the GameDesign voice batches' public surface. It imports no other feature module (AGENTS.md §M): ElevenLabs and
// the role's voices are ports wired by `src/composition/gamedesign-voice.ts`, which also builds the one service per process.
// ---------------------------------------------------------------------------

export * from "./contracts";
export {
  createGamedesignVoiceServices,
  gamedesignVoiceOwnerSurface,
  gamedesignVoiceRoleSurface,
  takeRequestId,
  type GamedesignVoiceAuditEntry,
  type GamedesignVoiceDeps,
  type GamedesignVoiceOwnerSurface,
  type GamedesignVoiceRoleSurface,
  type GamedesignVoiceServices,
  type GamedesignVoiceStore,
} from "./services";
export { createGamedesignVoiceStore } from "./adapters/store";
