import { createScriptReviewRouteHandlers } from "./handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// BL-295: the active channel's script reviews and how many wait for the owner (Медиа → «Сценарий»).
export const GET = createScriptReviewRouteHandlers().list;
