import { getServerSession } from "next-auth";
import { NextResponse } from "next/server";
import { packageReviewsForRoutes } from "@/composition/package-reviews";
import { authOptions } from "@/lib/auth";
import { createChannelAccessCore } from "@/lib/channel-access";
import { createChannelConnectionsCore } from "@/lib/channel-connections";
import { streamLocalFile } from "@/lib/local-file-response";
import { isOwnerBrowserRequest } from "@/lib/loopback-guard";
import type { PackageReviewsOwnerSurface } from "@/lib/package-reviews";
import { DomainError } from "@/lib/shared-domain";
import { getVideoMetadataErrorStatus } from "../../../video-metadata/error-status";

// BL-257 (PACKAGE_REVIEW_PLAN.md stage 2, ADR 0070 §4, §6): the owner's review of the active channel's final release packages -- the
// list with the switch, the switch itself, his decision, and the package's own video and thumbnail (HTTP Range) for the player. A Web
// session and the ACTIVE channel are required (AGENTS.md §F); the media go to the owner's browser on this computer or, through the
// proxy's remote gate, on his phone (BL-251 amendment 2). No MCP path reaches these handlers (AC-PR-08 source scan).

export type PackageReviewRouteDeps = {
  getSession: () => Promise<{ user?: { id?: string | null } } | null>;
  assertActiveChannel: (args: { userId: string; channelId: string }) => Promise<void>;
  service: () => PackageReviewsOwnerSurface;
  /** The owner's own browser: this computer, or a remote request that passed the proxy's remote gate (never a foreign page). */
  isOwnerBrowser: (request: Request) => boolean;
};

const defaultDeps = (): PackageReviewRouteDeps => ({
  getSession: () => getServerSession(authOptions),
  assertActiveChannel: async (args) => {
    await createChannelAccessCore().assertActiveChannel(args);
  },
  service: packageReviewsForRoutes,
  isOwnerBrowser: (request) => isOwnerBrowserRequest(request.headers), // AC-PR-15: the phone plays them too
});

function errorResponse(error: unknown) {
  if (error instanceof DomainError) {
    return NextResponse.json({ error: error.code, message: error.message, details: error.details }, { status: getVideoMetadataErrorStatus(error.code) });
  }
  return NextResponse.json({ error: "internal_error", message: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
}

type Context = { params: Promise<{ channelId: string }> };

export function createPackageReviewRouteHandlers(deps: PackageReviewRouteDeps = defaultDeps()) {
  /** The session's user on the active channel, or the answer to send instead. */
  async function guarded(context: Context, run: (channelId: string) => Promise<Response>): Promise<Response> {
    const session = await deps.getSession();
    const userId = session?.user?.id;
    if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    try {
      const { channelId } = await context.params;
      await deps.assertActiveChannel({ userId, channelId });
      return await run(channelId);
    } catch (error) {
      return errorResponse(error);
    }
  }

  function media(which: "video" | "thumbnail") {
    return (request: Request, context: Context) =>
      guarded(context, async (channelId) => {
        if (!deps.isOwnerBrowser(request)) return NextResponse.json({ error: "forbidden", message: "Local files are served to the owner's browser only" }, { status: 403 });
        const manifest = new URL(request.url).searchParams.get("manifest");
        const file = await deps.service().mediaFile(channelId, manifest, which);
        if (!file) return NextResponse.json({ error: "package_review_file_missing", message: "This package's file is not on this computer" }, { status: 404 });
        return streamLocalFile(file, file.type, request);
      });
  }

  return {
    /** GET: the switch and the channel's packages with their review state (pending first). */
    list: (_request: Request, context: Context) => guarded(context, async (channelId) => NextResponse.json(await deps.service().view(channelId))),
    /** PUT `{ required: boolean }`: the owner's switch. */
    setRequired: (request: Request, context: Context) =>
      guarded(context, async (channelId) => NextResponse.json(await deps.service().setRequired(channelId, await request.json().catch(() => null)))),
    /** POST `{ manifestSha256, kind: approved | returned | packaging_comment (BL-265), comment? }` (a return or a packaging comment needs a comment). */
    decide: (request: Request, context: Context) =>
      guarded(context, async (channelId) => NextResponse.json(await deps.service().decide(channelId, await request.json().catch(() => null)))),
    /**
     * Owner TG 4817 (AC-TC-03/04): GET `?manifest=<sha256>` -- the owner's draft of timed comments for a package of the active
     * channel; PUT `{ manifestSha256, comments: [{ id, atSeconds, text }] }` replaces it whole (`[]` clears it). Local, no sync.
     */
    draft: (request: Request, context: Context) =>
      guarded(context, async (channelId) => NextResponse.json(await deps.service().draft(channelId, new URL(request.url).searchParams.get("manifest")))),
    saveDraft: (request: Request, context: Context) =>
      guarded(context, async (channelId) => NextResponse.json(await deps.service().saveDraft(channelId, await request.json().catch(() => null)))),
    /** GET `?manifest=<sha256>`: the package's own video, with HTTP Range (the player seeks in a multi-GB episode); never its path. */
    video: media("video"),
    /** GET `?manifest=<sha256>`: the package's default thumbnail. */
    thumbnail: media("thumbnail"),
  };
}

export type PackageReviewAlertsDeps = {
  getSession: () => Promise<{ user?: { id?: string | null } } | null>;
  activeChannelId: (userId: string) => Promise<string | null>;
  connectedChannelIds: (userId: string) => Promise<string[]>;
  service: () => Pick<PackageReviewsOwnerSurface, "waiting">;
};

const defaultAlertsDeps = (): PackageReviewAlertsDeps => ({
  getSession: () => getServerSession(authOptions),
  activeChannelId: (userId) => createChannelAccessCore().getActiveChannelId(userId),
  connectedChannelIds: async (userId) => (await createChannelConnectionsCore().listConnectedChannels(userId)).map((c) => c.channelId),
  service: packageReviewsForRoutes,
});

/**
 * Fix of BL-257 (owner report 2026-11-24: WWE V31/V32 waited and neither the Media menu nor the bell said so): `GET
 * /api/package-review-alerts` -- per connected channel, the packages waiting for the owner (the review screen's own count) for the
 * Media menu badge (the active channel) and the bell (the others), the family of `GET /api/storyboard-alerts`. Read-only; a session is
 * required; one channel that cannot be read never hides the others. Here, next to the screen's handlers, because the owner's surface
 * is reached only from this file (AC-PR-08).
 */
export function createPackageReviewAlertsHandler(deps: PackageReviewAlertsDeps = defaultAlertsDeps()) {
  return async (): Promise<NextResponse> => {
    const session = await deps.getSession();
    const userId = session?.user?.id;
    if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    try {
      const [activeChannelId, channelIds] = await Promise.all([deps.activeChannelId(userId), deps.connectedChannelIds(userId)]);
      const service = deps.service();
      const settled = await Promise.allSettled(channelIds.map(async (channelId) => ({ channelId, waiting: await service.waiting(channelId) })));
      const channels = settled.flatMap((r) => (r.status === "fulfilled" && r.value.waiting > 0 ? [r.value] : []));
      return NextResponse.json({ activeChannelId, channels });
    } catch (error) {
      return errorResponse(error);
    }
  };
}

export type PackageReviewSwitchesDeps = {
  getSession: () => Promise<{ user?: { id?: string | null } } | null>;
  /** Every channel connected on THIS computer, whichever Google account connected it (not scoped to the session's user). */
  channelsConnectedHere: () => Promise<string[]>;
  service: () => Pick<PackageReviewsOwnerSurface, "switchState" | "setSwitch">;
};

const defaultSwitchesDeps = (): PackageReviewSwitchesDeps => ({
  getSession: () => getServerSession(authOptions),
  channelsConnectedHere: async () => (await createChannelConnectionsCore().listConnectedChannels()).map((c) => c.channelId),
  service: packageReviewsForRoutes,
});

/** One channel's switch as Settings lists it; `failed`: its review document could not be read at all (shown disabled, never hidden). */
export type PackageReviewSwitchRow =
  | { channelId: string; required: boolean; requiredUpdatedAt: string | null; readable: boolean; failed?: false }
  | { channelId: string; required: null; requiredUpdatedAt: null; readable: false; failed: true };

/**
 * BL-283 (owner TG 2888, PRD-REQ-0215; ADR 0070 amendment 2026-12-02): `GET/PUT /api/package-review-switches` -- the owner's review
 * switch of every channel connected on this computer, for Settings («Проверка видео до публикации»). The SAME switch as the review
 * screen's (one store, one writer: the owner surface's `setSwitch`), shown in two places.
 *
 * The real boundary: ANY signed-in Web session may read and switch the gate of ANY channel connected on this computer (401 without a
 * session; 403 for a channel not connected here, nothing written). It is not limited to the session's active channel nor to the
 * channels its own Google account connected -- Settings lists every channel, as the automatic upload's per-channel pause it replaces
 * did. A documented exception to ADR 0004's active-channel scoping under the accepted single-operator tradeoff (TECHNICAL_DEBT RISK-49).
 * A channel whose document cannot be read is listed as `failed`, never dropped. No MCP path reaches it (AC-PR-08).
 */
export function createPackageReviewSwitchesHandlers(deps: PackageReviewSwitchesDeps = defaultSwitchesDeps()) {
  async function signedIn(run: () => Promise<Response>): Promise<Response> {
    const session = await deps.getSession();
    const userId = session?.user?.id;
    if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    try {
      return await run();
    } catch (error) {
      return errorResponse(error);
    }
  }

  return {
    /** GET: `{ channels: PackageReviewSwitchRow[] }` -- every channel connected here, in order; a failing one as `failed`. */
    list: () =>
      signedIn(async () => {
        const service = deps.service();
        const ids = await deps.channelsConnectedHere();
        const settled = await Promise.allSettled(ids.map((channelId) => service.switchState(channelId)));
        const channels: PackageReviewSwitchRow[] = settled.map((r, i) =>
          r.status === "fulfilled" ? r.value : { channelId: ids[i], required: null, requiredUpdatedAt: null, readable: false, failed: true }
        );
        return NextResponse.json({ channels });
      }),
    /** PUT `{ channelId, required: boolean }`: the owner's switch of one connected channel; answers that channel's switch. */
    set: (request: Request) =>
      signedIn(async () => {
        const body = (await request.json().catch(() => null)) as { channelId?: unknown; required?: unknown } | null;
        const channelId = typeof body?.channelId === "string" ? body.channelId : null;
        if (!channelId || !(await deps.channelsConnectedHere()).includes(channelId)) {
          return NextResponse.json({ error: "CHANNEL_NOT_CONNECTED", message: "The channel is not connected on this computer" }, { status: 403 });
        }
        return NextResponse.json(await deps.service().setSwitch(channelId, { required: body?.required }));
      }),
  };
}
