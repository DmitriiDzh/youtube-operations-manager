import { getServerSession } from "next-auth";
import { NextResponse } from "next/server";
import { authOptions } from "@/lib/auth";
import { createChannelAccessCore } from "@/lib/channel-access";
import { streamLocalFile } from "@/lib/local-file-response";
import { isOwnerBrowserRequest } from "@/lib/loopback-guard";
import { createScriptReviewsOwnerCore, type ScriptReviewsOwnerSurface } from "@/lib/script-reviews";
import { DomainError } from "@/lib/shared-domain";
import { getVideoMetadataErrorStatus } from "../../../video-metadata/error-status";

// BL-295 (ADR 0080, SCRIPT_SHOT_REVIEW_PLAN.md §4/§6): the owner's side of a script-by-shot review -- the channel's reviews (and the
// badge's count), one review with its text, this computer's frame states and his marks, his marks (device-local draft), his sends
// per scene, and a shot's frame. The image-review routes' guards exactly: a Web session and the ACTIVE channel (the open draft on a
// draft channel; AGENTS.md §F, DEVELOPMENT_PLAYBOOK §6.6), the review must belong to that channel (the module's `not_found`), the
// device mutation gate on PUT / POST is the proxy's (`src/proxy.ts`), and a frame goes only to the owner's browser. No MCP path
// reaches these handlers (script-reviews/boundaries.test.ts).

export type ScriptReviewRouteDeps = {
  getSession: () => Promise<{ user?: { id?: string | null } } | null>;
  assertActiveChannel: (args: { userId: string; channelId: string }) => Promise<void>;
  service: () => ScriptReviewsOwnerSurface;
  /** The owner's own browser: this computer, or a remote request that passed the proxy's remote gate (never a foreign page). */
  isOwnerBrowser: (request: Request) => boolean;
};

const defaultDeps = (): ScriptReviewRouteDeps => ({
  getSession: () => getServerSession(authOptions),
  assertActiveChannel: async (args) => {
    await createChannelAccessCore().assertActiveChannel(args);
  },
  service: createScriptReviewsOwnerCore,
  isOwnerBrowser: (request) => isOwnerBrowserRequest(request.headers),
});

function errorResponse(error: unknown) {
  if (error instanceof DomainError) {
    return NextResponse.json({ error: error.code, message: error.message, details: error.details }, { status: getVideoMetadataErrorStatus(error.code) });
  }
  return NextResponse.json({ error: "internal_error", message: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
}

type Params<T> = { params: Promise<T> };
type Base = { channelId: string };
type Review = Base & { reviewId: string };
const forbidden = () => NextResponse.json({ error: "forbidden", message: "Local files are served to the owner's browser only" }, { status: 403 });
const missing = () => NextResponse.json({ error: "script_review_frame_missing", message: "This shot's frame is not on this computer, or it is not the one submitted" }, { status: 404 });

export function createScriptReviewRouteHandlers(deps: ScriptReviewRouteDeps = defaultDeps()) {
  /** The session's user on the active channel, or the answer to send instead. */
  async function guarded<T extends Base>(context: Params<T>, run: (params: T, userId: string) => Promise<Response>): Promise<Response> {
    const session = await deps.getSession();
    const userId = session?.user?.id;
    if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    try {
      const params = await context.params;
      await deps.assertActiveChannel({ userId, channelId: params.channelId });
      return await run(params, userId);
    } catch (error) {
      return errorResponse(error);
    }
  }

  return {
    /** The channel's reviews (pending first) and how many wait. `?view=count` answers only `{ waiting }` from the document (the badge). */
    list: (request: Request, context: Params<Base>) =>
      guarded(context, async ({ channelId }) => {
        const countOnly = new URL(request.url).searchParams.get("view") === "count";
        return NextResponse.json(countOnly ? await deps.service().ownerWaiting(channelId) : await deps.service().ownerList(channelId));
      }),

    /** One review: the text from YTM's pinned copy, each frame's state here, this computer's marks and draft stamp, what was sent. */
    get: (_request: Request, context: Params<Review>) => guarded(context, async ({ channelId, reviewId }) => NextResponse.json(await deps.service().ownerGet(channelId, reviewId))),

    /** PUT `{ stamp, marks: [{ shotId, verdict: ok | return | null, comment? }] }` -- the owner's working marks on this computer. */
    saveDraft: (request: Request, context: Params<Review>) =>
      guarded(context, async ({ channelId, reviewId }) => {
        const input = await request.json().catch(() => null);
        return NextResponse.json(await deps.service().saveDraft(channelId, reviewId, input));
      }),

    /** POST `{ sceneIds, approve? } | { all: true }` -- «Отправить сцену», «Одобрить сцену», «Отправить серию»; with the session's user. */
    send: (request: Request, context: Params<Review>) =>
      guarded(context, async ({ channelId, reviewId }, userId) => {
        const input = await request.json().catch(() => null);
        return NextResponse.json(await deps.service().send(channelId, reviewId, input, userId));
      }),

    /** A shot's frame from this computer's copy, only when it is the submitted file; never its path. */
    image: (request: Request, context: Params<Review & { shotId: string }>) =>
      guarded(context, async ({ channelId, reviewId, shotId }) => {
        if (!deps.isOwnerBrowser(request)) return forbidden();
        const file = await deps.service().shotImage(channelId, reviewId, shotId);
        if (!file) return missing();
        const response = streamLocalFile(file, file.type, request);
        response.headers.set("cache-control", "private, no-cache");
        return response;
      }),
  };
}
