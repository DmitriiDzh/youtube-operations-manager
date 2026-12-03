import { createDraftChannelRouteHandlers } from "../handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// BL-287: rename one draft channel.
export const PATCH = createDraftChannelRouteHandlers().rename;
