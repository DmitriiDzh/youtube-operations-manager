import { createVoiceCastingRouteHandlers } from "../../handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// BL-296: the owner's answer on a voice casting -- pick one variant, or return them all with a comment.
export const POST = createVoiceCastingRouteHandlers().decide;
