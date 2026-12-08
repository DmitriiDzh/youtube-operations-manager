import { createVoiceCastingRouteHandlers } from "../../../../handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// BL-296: one variant's audio from this computer's copy of the channel folder (HTTP Range, so the player can seek).
export const GET = createVoiceCastingRouteHandlers().audio;
