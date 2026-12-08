import { getServerSession } from "next-auth";
import { NextResponse } from "next/server";
import { authOptions } from "@/lib/auth";
import { createChannelAccessCore } from "@/lib/channel-access";
import { streamLocalFile } from "@/lib/local-file-response";
import { isOwnerBrowserRequest } from "@/lib/loopback-guard";
import { DomainError } from "@/lib/shared-domain";
import { createVoiceCastingsOwnerCore, type VoiceCastingsOwnerSurface } from "@/lib/voice-castings";
import { getVideoMetadataErrorStatus } from "../../../video-metadata/error-status";

// BL-296 (ADR 0081, VOICE_CASTING_REVIEW_PLAN.md §3): the owner's side of the voice castings -- the list with the count waiting for
// him, a variant's audio from this computer's copy (HTTP Range, so the player can seek; the phone too, through the proxy's remote
// gate), and his answer (pick one variant, or return). A Web session and the ACTIVE channel are required (AGENTS.md §F); every rule
// of the answer is the voice-castings module's. No MCP path reaches these handlers (voice-castings/boundaries.test.ts).

export type VoiceCastingRouteDeps = {
  getSession: () => Promise<{ user?: { id?: string | null } } | null>;
  assertActiveChannel: (args: { userId: string; channelId: string }) => Promise<void>;
  service: () => VoiceCastingsOwnerSurface;
  /** The owner's own browser: this computer, or a remote request that passed the proxy's remote gate (never a foreign page). */
  isOwnerBrowser: (request: Request) => boolean;
};

const defaultDeps = (): VoiceCastingRouteDeps => ({
  getSession: () => getServerSession(authOptions),
  assertActiveChannel: async (args) => {
    await createChannelAccessCore().assertActiveChannel(args);
  },
  service: createVoiceCastingsOwnerCore,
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
const forbidden = () => NextResponse.json({ error: "forbidden", message: "Local files are served to the owner's browser only" }, { status: 403 });
const missing = () => NextResponse.json({ error: "voice_casting_file_missing", message: "This variant's file is not on this computer" }, { status: 404 });

export function createVoiceCastingRouteHandlers(deps: VoiceCastingRouteDeps = defaultDeps()) {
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
    /**
     * The channel's castings (pending first; a pending one's variants with this computer's copy: ok | missing | changed, the rest
     * `file: null`) and how many wait. `?view=count` answers only `{ waiting }` from the document, with no file work (the tab's badge).
     */
    list: (request: Request, context: Params<Base>) =>
      guarded(context, async ({ channelId }) => {
        const countOnly = new URL(request.url).searchParams.get("view") === "count";
        return NextResponse.json(countOnly ? await deps.service().ownerWaiting(channelId) : await deps.service().ownerList(channelId));
      }),

    /** POST `{ action: "pick", variantId, comment? }` or `{ action: "return", comment }`. */
    decide: (request: Request, context: Params<Base & { castingId: string }>) =>
      guarded(context, async ({ channelId, castingId }, userId) => {
        const input = await request.json().catch(() => null);
        return NextResponse.json(await deps.service().decide(channelId, castingId, input, userId));
      }),

    /** A variant's audio from this computer's copy, with Range (seeking); never its path. */
    audio: (request: Request, context: Params<Base & { castingId: string; variantId: string }>) =>
      guarded(context, async ({ channelId, castingId, variantId }) => {
        if (!deps.isOwnerBrowser(request)) return forbidden();
        const file = await deps.service().audioFile(channelId, castingId, variantId);
        if (!file) return missing();
        const response = streamLocalFile(file, file.type, request);
        response.headers.set("cache-control", "private, no-cache");
        return response;
      }),
  };
}
