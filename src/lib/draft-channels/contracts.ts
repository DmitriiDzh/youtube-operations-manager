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
};

export type DraftChannelOrigin = { createdVia: CreatedVia };

export const DRAFT_CHANNEL_TITLE_MAX = 100;
