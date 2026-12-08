import { createEpisodeRouteHandlers } from "./handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// BL-297: the active series channel's episodes and the status of their 7 approval stages (Медиа → «Эпизоды»).
export const GET = createEpisodeRouteHandlers().get;
