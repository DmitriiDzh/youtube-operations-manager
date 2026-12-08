import { createScriptReviewRouteHandlers } from "../../../../handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// BL-295: a shot's frame from this computer's copy of the channel folder (the submitted file only).
export const GET = createScriptReviewRouteHandlers().image;
