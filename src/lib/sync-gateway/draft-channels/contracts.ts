import { DomainError, isDomainError } from "@/lib/shared-domain";

export { DomainError, isDomainError };

// BL-287 (ADR 0079 §2, DRAFT_CHANNEL_PLAN.md §3.1): the registry of draft channels, the same on every computer. One global Automerge
// document (key `global`); drafts sit in one flat map that exists from the genesis, so two computers that each create a draft
// merge instead of one replacing the other. A draft is assigned whole once under its id; afterwards only its fields change in
// place (title last-change-wins). `deletedAt`, `boundChannelId` and `boundAt` are only ever set, never cleared, so a deleted or
// bound draft can never come back through a merge (stages 6-7 set them; stage 1 never does).

export const GLOBAL_DOCUMENT_KEY = "global";

export type DraftChannelRecord = {
  /** `ytmdraft-…` (channel-identity). */
  id: string;
  title: string;
  createdAt: string;
  /** Who created it (`shared-provenance` CreatedVia): `web_ui` in stage 1. */
  createdVia: string;
  /** The computer it was created on (host name), or null. */
  createdOn: string | null;
  /** The «Исследования» topic linked to the draft (stage 5), or null. */
  researchTopicId: string | null;
  titleUpdatedAt: string | null;
  /** Stage 6: when the owner deleted the draft; never cleared. */
  deletedAt: string | null;
  /** Stage 7: the YouTube channel the draft was bound to; never cleared. */
  boundChannelId: string | null;
  boundAt: string | null;
  /**
   * BL-290 (PRODUCER_DRAFT_CREATE_PLAN.md D8, ADR 0079 Amendment 1), all three optional and set once at creation: who created it
   * (missing on older records = the owner), the workspace folder's name (the Producer path only) and a language tag stored and shown
   * only, never sent to YouTube. The local projection table does not carry them; an older peer keeps them in the document.
   */
  createdBy?: "owner" | "producer";
  workspaceFolder?: string;
  language?: string;
  /**
   * BL-290 review: the stable device id (bootstrap config `deviceId`, the one `channel-workspaces` keys folder rows by) of the computer
   * that created it, set once at creation when known. "Made on this computer" compares this, never the host name (two computers can
   * share a host name); a record without it is never "made here". `createdOn` stays the host name, for display only.
   */
  createdOnDevice?: string;
};

export type DraftChannelsDocument = {
  format: "ytm-draft-channels";
  version: 1;
  /** By draft id. */
  drafts: Record<string, DraftChannelRecord>;
};

export type DraftChannelsSnapshot = Pick<DraftChannelsDocument, "drafts">;

export type MergeResult = { newConflicts: [] };
