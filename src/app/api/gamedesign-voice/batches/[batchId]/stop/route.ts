import { createGamedesignVoiceRouteHandlers } from "../../../handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// BL-302 (plan §5): the owner's «Остановить» of an approved batch; its unsent takes are cancelled.
export const POST = createGamedesignVoiceRouteHandlers().stop;
