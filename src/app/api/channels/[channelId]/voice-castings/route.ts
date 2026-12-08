import { createVoiceCastingRouteHandlers } from "./handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// BL-296: the active channel's voice castings and how many wait for the owner (Медиа → «Кастинг»).
export const GET = createVoiceCastingRouteHandlers().list;
