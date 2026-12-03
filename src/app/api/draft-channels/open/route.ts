import { createOpenDraftRouteHandlers } from "./handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// BL-287 stage 3: the owner's open draft channel (the Web UI's draft view).
const handlers = createOpenDraftRouteHandlers();
export const GET = handlers.current;
export const POST = handlers.open;
export const DELETE = handlers.close;
