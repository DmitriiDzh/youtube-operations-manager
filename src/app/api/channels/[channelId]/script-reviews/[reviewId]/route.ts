import { createScriptReviewRouteHandlers } from "../handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// BL-295: one script review on the owner's screen -- its shots' text, frame states here, his marks and what was sent.
export const GET = createScriptReviewRouteHandlers().get;
