import { createGamedesignVoiceRouteHandlers } from "../handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// BL-302 (GD_VOICE_PLAN.md §8): the owner's GameDesign «Озвучка» card -- the role's voices, the ElevenLabs state, the batches.
export const GET = createGamedesignVoiceRouteHandlers().overview;
