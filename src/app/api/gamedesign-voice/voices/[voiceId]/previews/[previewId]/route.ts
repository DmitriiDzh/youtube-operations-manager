import { createGamedesignVoiceRouteHandlers } from "../../../../handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// BL-302 (plan §8): a preview of the role's voice for the owner's player.
export const GET = createGamedesignVoiceRouteHandlers().preview;
