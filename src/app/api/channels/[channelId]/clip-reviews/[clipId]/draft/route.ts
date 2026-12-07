import { createClipReviewRouteHandlers } from "../../handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// BL-293 (CLIP_REVIEWS_PLAN.md item 23): the owner's draft of comments at moments on one clip (kept on this computer until he sends
// them with his decision).
const handlers = createClipReviewRouteHandlers();
export const GET = handlers.draft;
export const PUT = handlers.saveDraft;
