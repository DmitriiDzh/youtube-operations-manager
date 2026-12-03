import { createDraftChannelRouteHandlers } from "./handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// BL-287: the owner's draft channels (Settings → Каналы): list and create.
const handlers = createDraftChannelRouteHandlers();
export const GET = handlers.list;
export const POST = handlers.create;
