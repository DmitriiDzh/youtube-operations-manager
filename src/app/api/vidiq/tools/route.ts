import { NextResponse } from "next/server";
import { defaultVidiqRouteDeps, vidiqHandler, type VidiqRouteDeps } from "../shared";

// BL-278 stage 3: the Research sub-tab's forms -- each allowlisted tool's cost rule, pinned input schema (without userGoal), TTL and
// drift state. Free (vidIQ's tool list, kept an hour); no credits.
export function createVidiqToolsGetHandler(deps: VidiqRouteDeps = defaultVidiqRouteDeps()) {
  return vidiqHandler(deps, async ({ core }) => NextResponse.json(await core.listTools()));
}

export const GET = createVidiqToolsGetHandler();
