import { createScriptReviewRouteHandlers } from "../../handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// BL-295: the owner's working marks («ок» / «вернуть» with a comment) on this computer, until the scene is sent.
export const PUT = createScriptReviewRouteHandlers().saveDraft;
