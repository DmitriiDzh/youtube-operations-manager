import { createGamedesignVoiceRouteHandlers } from "../../../handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// BL-302 (plan §5.2): the owner's «Одобрить», bound to the content hash his screen showed.
export const POST = createGamedesignVoiceRouteHandlers().approve;
