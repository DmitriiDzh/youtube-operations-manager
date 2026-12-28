import { createGamedesignVoiceRouteHandlers } from "../../handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// BL-302: one GameDesign voice batch for the owner (its lines or voices, takes and list-price USD).
export const GET = createGamedesignVoiceRouteHandlers().batch;
