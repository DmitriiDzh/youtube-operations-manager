import { isDraftChannelId } from "@/lib/channel-identity";
import { DomainError } from "@/lib/shared-domain";

// ---------------------------------------------------------------------------
// BL-287 stage 3 (ADR 0079 §3.3, amends ADR 0004; DRAFT_CHANNEL_PLAN.md AC-DC-27/30): the owner opens a draft channel in the Web UI.
// The Web session stays a real Google user; the open draft is an overlay (`users.open_draft_id`) that `channel-access` reads as the
// active channel (`open draft ?? stored selection`). Opening is only the owner's explicit action and only for a draft that is
// active here; closing, any sign-in and any channel switch clear it. Nothing here calls YouTube.
// ---------------------------------------------------------------------------

export type OpenDraftChannel = { draftId: string; title: string };

export type OpenDraftDependencies = {
  /** The draft, when it is active on this computer (well-formed, in the registry, neither deleted nor bound). */
  getActiveDraft(draftId: string): Promise<OpenDraftChannel | null>;
  /** The draft this user has open, read through the registry (null when none, or no longer active). */
  getOpenDraft(userId: string): Promise<OpenDraftChannel | null>;
  /** Opens (`draftId`) or closes (`null`) -- one open draft per computer. */
  setOpenDraft(userId: string, draftId: string | null): Promise<void>;
};

export function createOpenDraftService(deps: OpenDraftDependencies) {
  return {
    current(userId: string): Promise<OpenDraftChannel | null> {
      return deps.getOpenDraft(userId);
    },

    /** `DRAFT_CHANNEL_NOT_FOUND` for an unknown, deleted, bound or malformed id (AC-DC-30); nothing is written then. */
    async open(userId: string, draftId: unknown): Promise<OpenDraftChannel> {
      const draft = isDraftChannelId(draftId) ? await deps.getActiveDraft(draftId) : null;
      if (!draft) {
        throw new DomainError({ code: "DRAFT_CHANNEL_NOT_FOUND", message: "no active draft channel with this id", details: { draftId: typeof draftId === "string" ? draftId : null } });
      }
      await deps.setOpenDraft(userId, draft.draftId);
      return draft;
    },

    async close(userId: string): Promise<void> {
      await deps.setOpenDraft(userId, null);
    },
  };
}

export type OpenDraftService = ReturnType<typeof createOpenDraftService>;
