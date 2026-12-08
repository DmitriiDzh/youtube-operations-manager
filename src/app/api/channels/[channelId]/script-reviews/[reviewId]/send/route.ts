import { createScriptReviewRouteHandlers } from "../../handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// BL-295: the owner sends scenes («Отправить сцену», «Одобрить сцену», «Отправить серию») -- an immutable decision per scene.
export const POST = createScriptReviewRouteHandlers().send;
