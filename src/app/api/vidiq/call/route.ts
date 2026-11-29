import { NextResponse } from "next/server";
import { defaultVidiqRouteDeps, readJsonBody, vidiqHandler, type VidiqRouteDeps } from "../shared";

// BL-278 stage 3: the owner's vidIQ search from the Research sub-tab ({ tool, args?, refresh?, maxCredits? }). The caller is `owner`,
// stamped by the module's ownerCall -- a body naming a caller is refused (strict input). The same budget, cache and ledger as the
// Producer's calls; the answer is the envelope with the source label. Reachable from a phone (not Mac-only): it never carries the key.
export function createVidiqCallPostHandler(deps: VidiqRouteDeps = defaultVidiqRouteDeps()) {
  return vidiqHandler(deps, async ({ core, request }) => {
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    return NextResponse.json(await core.ownerCall(body.body));
  });
}

export const POST = createVidiqCallPostHandler();
