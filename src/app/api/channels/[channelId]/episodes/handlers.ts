import { getServerSession } from "next-auth";
import { NextResponse } from "next/server";
import { authOptions } from "@/lib/auth";
import { createChannelAccessCore } from "@/lib/channel-access";
import { DomainError } from "@/lib/shared-domain";
import { episodeOverviewForRoutes } from "@/composition/episode-overview";
import type { EpisodeOverviewService } from "@/lib/episode-overview";
import { getVideoMetadataErrorStatus } from "../../../video-metadata/error-status";

// BL-297 (ADR 0082, EPISODE_PAGE_PLAN.md §5): the owner's episode view of an animated series -- per episode the 7 approval stages and
// their status, read from the review modules (each one a port; a failing one shows its stages as unavailable). Read-only: there is
// no POST. A Web session and the ACTIVE channel are required (AGENTS.md §F), checked before any module is read; an active draft
// channel works like BL-295/296.

export type EpisodeRouteDeps = {
  getSession: () => Promise<{ user?: { id?: string | null } } | null>;
  assertActiveChannel: (args: { userId: string; channelId: string }) => Promise<void>;
  service: () => EpisodeOverviewService;
};

const defaultDeps = (): EpisodeRouteDeps => ({
  getSession: () => getServerSession(authOptions),
  assertActiveChannel: async (args) => {
    await createChannelAccessCore().assertActiveChannel(args);
  },
  service: episodeOverviewForRoutes,
});

function errorResponse(error: unknown) {
  if (error instanceof DomainError) {
    return NextResponse.json({ error: error.code, message: error.message, details: error.details }, { status: getVideoMetadataErrorStatus(error.code) });
  }
  return NextResponse.json({ error: "internal_error", message: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
}

export function createEpisodeRouteHandlers(deps: EpisodeRouteDeps = defaultDeps()) {
  return {
    /** GET: `{ channelId, episodes: [{ episodeId, stages: [7] }], unavailable }`; `?view=flag` answers only `{ series, complete }` (Медиа's tab). */
    get: async (request: Request, context: { params: Promise<{ channelId: string }> }): Promise<Response> => {
      const session = await deps.getSession();
      const userId = session?.user?.id;
      if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      try {
        const { channelId } = await context.params;
        await deps.assertActiveChannel({ userId, channelId });
        const flagOnly = new URL(request.url).searchParams.get("view") === "flag";
        return NextResponse.json(flagOnly ? await deps.service().isSeries(channelId) : await deps.service().overview(channelId));
      } catch (error) {
        return errorResponse(error);
      }
    },
  };
}
