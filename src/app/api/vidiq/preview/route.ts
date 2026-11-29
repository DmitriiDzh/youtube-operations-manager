import { NextResponse } from "next/server";
import { defaultVidiqRouteDeps, readJsonBody, vidiqHandler, type VidiqRouteDeps } from "../shared";

// BL-278 stage 3: a form's cost and whether the answer would come from the cache, before the click -- the static checks and a cache
// lookup only: nothing is sent to vidIQ and no ledger row is written.
export function createVidiqPreviewPostHandler(deps: VidiqRouteDeps = defaultVidiqRouteDeps()) {
  return vidiqHandler(deps, async ({ core, request }) => {
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    return NextResponse.json(await core.preview(body.body));
  });
}

export const POST = createVidiqPreviewPostHandler();
