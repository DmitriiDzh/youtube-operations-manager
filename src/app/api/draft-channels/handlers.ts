import { getServerSession } from "next-auth";
import { NextResponse } from "next/server";
import { authOptions } from "@/lib/auth";
import { createDraftChannelsCore, type DraftChannelsService } from "@/lib/draft-channels";
import { isDomainError } from "@/lib/shared-domain";
import { getVideoMetadataErrorStatus } from "@/app/api/video-metadata/error-status";
import { parseVideoMetadataJsonBody } from "@/app/api/video-metadata/parse-json-body";

// BL-287 (ADR 0079, DRAFT_CHANNEL_PLAN.md stage 1): the owner's draft channels in Settings → Каналы -- list, create, rename.
// Operator-only (a signed-in Web session); not active-channel-scoped (the card manages every draft, like the channels card).
// Nothing here calls YouTube. POST/PATCH are mutating, so `src/proxy.ts`'s device gate covers them.

export type DraftChannelRouteDeps = {
  getSession: () => Promise<{ user?: { id?: string | null } } | null>;
  core: () => Pick<DraftChannelsService, "list" | "create" | "rename">;
};

const defaultDeps: DraftChannelRouteDeps = {
  getSession: () => getServerSession(authOptions),
  // Built per request (cheap: the registry core is one per process), so loading this file opens nothing.
  core: () => createDraftChannelsCore(),
};

function errorResponse(error: unknown) {
  if (isDomainError(error)) {
    return NextResponse.json({ error: error.code, message: error.message, details: error.details }, { status: getVideoMetadataErrorStatus(error.code) });
  }
  return NextResponse.json({ error: "internal_error", message: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
}

const unauthorized = () => NextResponse.json({ error: "Unauthorized" }, { status: 401 });

export function createDraftChannelRouteHandlers(deps: DraftChannelRouteDeps = defaultDeps) {
  return {
    async list() {
      const session = await deps.getSession();
      if (!session?.user?.id) return unauthorized();
      try {
        return NextResponse.json({ drafts: await deps.core().list() });
      } catch (error) {
        return errorResponse(error);
      }
    },

    async create(request: Request) {
      const session = await deps.getSession();
      if (!session?.user?.id) return unauthorized();
      try {
        const body = await parseVideoMetadataJsonBody(request);
        return NextResponse.json({ draft: await deps.core().create(body, { createdVia: "web_ui" }) }, { status: 201 });
      } catch (error) {
        return errorResponse(error);
      }
    },

    async rename(request: Request, context: { params: Promise<{ draftId: string }> }) {
      const session = await deps.getSession();
      if (!session?.user?.id) return unauthorized();
      try {
        const { draftId } = await context.params;
        const body = await parseVideoMetadataJsonBody(request);
        return NextResponse.json({ draft: await deps.core().rename({ draftId, title: body.title }) });
      } catch (error) {
        return errorResponse(error);
      }
    },
  };
}
