import type { CreatedVia } from "@/lib/shared-provenance";

// BL-287 (ADR 0079, DRAFT_CHANNEL_PLAN.md): draft channels -- a channel idea worked on before a YouTube channel exists. This module
// owns creating, renaming and listing drafts; the registry itself is the `draft_channels` sync family (one global Automerge
// document) and the id rule is `channel-identity`. It never calls YouTube (pinned by `boundaries.test.ts`) and never touches
// `channels`: a draft is not a YouTube channel.

/** A draft as the Web UI and the API see it. `state` is derived: bound > deleted > active (stages 6-7 add the last two). */
export type DraftChannel = {
  draftId: string;
  title: string;
  createdAt: string;
  createdVia: string;
  createdOn: string | null;
  researchTopicId: string | null;
  state: "active" | "deleted" | "bound";
  boundChannelId: string | null;
  /** BL-290 (PRODUCER_DRAFT_CREATE_PLAN.md D8): who created it; a record without the field was created by the owner. */
  createdBy: DraftChannelCreator;
  /** BL-290: the workspace folder's name the Producer created it for, or null (the owner's drafts). */
  workspaceFolder: string | null;
  /** BL-290 (D9): a BCP-47 tag, stored and shown only -- never sent to YouTube, never a default language at bind. */
  language: string | null;
  /**
   * BL-290 review: the device id of the computer that created it (a random id, not a secret), or null for older records and a computer
   * without one. `draft-channel-provisioning`'s "made on this computer" compares it; `createdOn` (the host name) is for display only.
   */
  createdOnDevice: string | null;
};

export type DraftChannelCreator = "owner" | "producer";

/**
 * How a draft is created. `createdBy`, `workspaceFolder` and `language` are set only by the Producer's path
 * (`draft-channel-provisioning`, BL-290); the owner's Web route passes only `createdVia`, and its body schema stays `{ title }`.
 */
export type DraftChannelOrigin = { createdVia: CreatedVia; createdBy?: DraftChannelCreator; workspaceFolder?: string; language?: string };

/** BL-290 (D9): a language tag -- BCP-47 shaped, at most 35 characters. */
export const DRAFT_CHANNEL_LANGUAGE_PATTERN = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
export const DRAFT_CHANNEL_LANGUAGE_MAX = 35;

export const DRAFT_CHANNEL_TITLE_MAX = 100;
