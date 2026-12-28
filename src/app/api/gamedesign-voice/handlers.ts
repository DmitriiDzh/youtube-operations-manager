import { getServerSession } from "next-auth";
import { NextResponse } from "next/server";
import { authOptions } from "@/lib/auth";
import { parseRange } from "@/lib/local-file-response";
import { isOwnerBrowserRequest } from "@/lib/loopback-guard";
import { isSameOriginMutation } from "@/lib/remote-access/classify";
import { DomainError } from "@/lib/shared-domain";
import type { GamedesignVoiceFiles, GamedesignVoiceOwnerView } from "@/composition/gamedesign-voice";
import { getVideoMetadataErrorStatus } from "../video-metadata/error-status";

// BL-302 (ADR 0084, GD_VOICE_PLAN.md §5.2, §8): the owner's side of the GameDesign voice batches -- the card's overview (the
// role's voices, the ElevenLabs state, the batches with the list-price USD), one batch with its lines, the owner's «Одобрить» bound to
// the hash his screen showed, «Отклонить», «Остановить», and a voice preview for the card's player. A Web session is required
// (401); an agent's Bearer token is refused outright (AC-15), so no role, channel agent, Factory or Producer token decides anything
// here. No switch route of its own: the ElevenLabs switch governs the module (owner's Q7, 28.12). Every rule of the decision is
// the module's (`gamedesignVoiceOwnerSurface`). Reachable from the owner's other devices through the proxy's remote gate (plan §12
// Q4); the role's token routes stay Mac-only.

export type GamedesignVoiceRouteDeps = {
  getSession: () => Promise<{ user?: { id?: string | null } } | null>;
  service: () => Promise<GamedesignVoiceOwnerView>;
  files: () => Promise<GamedesignVoiceFiles>;
  /** The owner's own browser: this computer, or a remote request that passed the proxy's remote gate (never a foreign page). */
  isOwnerBrowser: (request: Request) => boolean;
};

const defaultDeps = (): GamedesignVoiceRouteDeps => ({
  getSession: () => getServerSession(authOptions),
  service: async () => (await import("@/composition/gamedesign-voice")).gamedesignVoiceOwnerForProduction(),
  files: async () => (await import("@/composition/gamedesign-voice")).gamedesignVoiceFilesForProduction(),
  isOwnerBrowser: (request) => isOwnerBrowserRequest(request.headers),
});

function errorResponse(error: unknown) {
  if (error instanceof DomainError) {
    return NextResponse.json({ error: error.code, message: error.message, details: error.details }, { status: getVideoMetadataErrorStatus(error.code) });
  }
  return NextResponse.json({ error: "internal_error", message: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
}

/** Any agent token (`ytom_…`: a channel agent, the Factory Operator, the Producer, the GameDesign role) is refused here (AC-15). */
const AGENT_TOKEN = /^\s*Bearer\s+ytom_/i;

type Params<T> = { params: Promise<T> };
type BatchParams = { batchId: string };

export function createGamedesignVoiceRouteHandlers(deps: GamedesignVoiceRouteDeps = defaultDeps()) {
  /** The owner's session (never an agent token), or the answer to send instead. */
  async function guarded<T>(request: Request, context: Params<T>, run: (params: T, userId: string) => Promise<Response>, mutation = false): Promise<Response> {
    if (AGENT_TOKEN.test(request.headers.get("authorization") ?? "")) {
      return NextResponse.json({ error: "agent_token_refused", message: "Voice batches are decided by the owner in the Web UI; agent tokens are not accepted here." }, { status: 403 });
    }
    const session = await deps.getSession();
    const userId = session?.user?.id;
    if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (mutation) {
      // A decision comes only from this app's own page (a page on another localhost port sends the Lax cookie too): the Origin
      // host must equal Host (no Origin: only `Sec-Fetch-Site: same-origin`), and the body must be JSON (no preflight-free text/plain).
      const origin = request.headers.get("origin");
      const sameOrigin = origin === null ? request.headers.get("sec-fetch-site") === "same-origin" : isSameOriginMutation(request.headers);
      if (!sameOrigin) return NextResponse.json({ error: "cross_origin_refused", message: "Refused: the request did not come from this app's own page." }, { status: 403 });
      if (!/^application\/json\s*(;|$)/i.test(request.headers.get("content-type") ?? "")) {
        return NextResponse.json({ error: "json_required", message: "The request must be application/json." }, { status: 415 });
      }
    }
    try {
      return await run(await context.params, userId);
    } catch (error) {
      return errorResponse(error);
    }
  }

  const body = async (request: Request) => (await request.json().catch(() => null)) ?? {};

  return {
    /** GET: the card's overview -- `{ status, voices, batches }` (every batch waiting for the owner first, each with `estimateUsd`). */
    overview: (request: Request, context: Params<Record<string, never>>) =>
      guarded(request, context, async () => NextResponse.json(await (await deps.service()).overview())),

    /** GET: one batch with its takes, lines (speech) or voices (design), settings and `estimateUsd`. */
    batch: (request: Request, context: Params<BatchParams>) =>
      guarded(request, context, async ({ batchId }) => NextResponse.json(await (await deps.service()).batch(batchId))),

    /** POST `{ contentHash }`: the hash the owner's screen showed; a second «Одобрить» changes nothing. */
    approve: (request: Request, context: Params<BatchParams>) =>
      guarded(request, context, async ({ batchId }, userId) => NextResponse.json(await (await deps.service()).approve(batchId, await body(request), userId)), true),

    /** POST `{ comment? }`. */
    reject: (request: Request, context: Params<BatchParams>) =>
      guarded(request, context, async ({ batchId }, userId) => NextResponse.json(await (await deps.service()).reject(batchId, await body(request), userId)), true),

    /** POST: the unsent takes are cancelled; a take already sent finishes and counts. */
    stop: (request: Request, context: Params<BatchParams>) =>
      guarded(request, context, async ({ batchId }, userId) => NextResponse.json(await (await deps.service()).stop(batchId, userId)), true),

    /** GET: one preview of the role's voice for the card's player (HTTP Range, so it can seek); the owner's browser only. */
    preview: (request: Request, context: Params<{ voiceId: string; previewId: string }>) =>
      guarded(request, context, async ({ voiceId, previewId }) => {
        if (!deps.isOwnerBrowser(request)) return NextResponse.json({ error: "forbidden", message: "Local files are served to the owner's browser only" }, { status: 403 });
        const file = await (await deps.files()).readPreview(voiceId, previewId);
        const size = file.data.length;
        const headers: Record<string, string> = { "content-type": file.mimeType, "accept-ranges": "bytes", "cache-control": "private, no-cache", "x-content-type-options": "nosniff" };
        const range = parseRange(request.headers.get("range"), size);
        if (range === "invalid") return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${size}` } });
        const start = range?.start ?? 0;
        const end = range?.end ?? Math.max(0, size - 1);
        const slice = size === 0 ? new Uint8Array() : new Uint8Array(file.data.subarray(start, end + 1));
        return new Response(slice, { status: range ? 206 : 200, headers: { ...headers, "content-length": String(slice.length), ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {}) } });
      }),
  };
}
