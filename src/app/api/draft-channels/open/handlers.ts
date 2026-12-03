import { getServerSession } from "next-auth";
import { NextResponse } from "next/server";
import { authOptions } from "@/lib/auth";
import { createOpenDraftCore, type OpenDraftService } from "@/lib/draft-channels";
import { isDomainError } from "@/lib/shared-domain";
import { getVideoMetadataErrorStatus } from "@/app/api/video-metadata/error-status";
import { parseVideoMetadataJsonBody } from "@/app/api/video-metadata/parse-json-body";

// BL-287 stage 3 (ADR 0079 §3.3, AC-DC-27/30): the owner's open draft channel in the Web UI. GET: which draft is open (or null);
// POST { draftId }: open an active draft; DELETE: close it. Only a signed-in Web session; nothing here calls YouTube. POST/DELETE are
// mutating, so `src/proxy.ts`'s device gate covers them.

export type OpenDraftRouteDeps = {
  getSession: () => Promise<{ user?: { id?: string | null } } | null>;
  core: () => OpenDraftService;
};

const defaultDeps: OpenDraftRouteDeps = {
  getSession: () => getServerSession(authOptions),
  core: () => createOpenDraftCore(),
};

function errorResponse(error: unknown) {
  if (isDomainError(error)) {
    return NextResponse.json({ error: error.code, message: error.message, details: error.details }, { status: getVideoMetadataErrorStatus(error.code) });
  }
  return NextResponse.json({ error: "internal_error", message: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
}

const unauthorized = () => NextResponse.json({ error: "Unauthorized" }, { status: 401 });

export function createOpenDraftRouteHandlers(deps: OpenDraftRouteDeps = defaultDeps) {
  return {
    async current() {
      const session = await deps.getSession();
      const userId = session?.user?.id;
      if (!userId) return unauthorized();
      try {
        return NextResponse.json({ openDraft: await deps.core().current(userId) });
      } catch (error) {
        return errorResponse(error);
      }
    },

    async open(request: Request) {
      const session = await deps.getSession();
      const userId = session?.user?.id;
      if (!userId) return unauthorized();
      try {
        const body = await parseVideoMetadataJsonBody(request);
        return NextResponse.json({ openDraft: await deps.core().open(userId, body.draftId) });
      } catch (error) {
        return errorResponse(error);
      }
    },

    async close() {
      const session = await deps.getSession();
      const userId = session?.user?.id;
      if (!userId) return unauthorized();
      try {
        await deps.core().close(userId);
        return NextResponse.json({ openDraft: null });
      } catch (error) {
        return errorResponse(error);
      }
    },
  };
}
