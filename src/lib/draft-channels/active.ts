import { isDraftChannelId } from "@/lib/channel-identity";
import { getDraftChannelRow, listDraftChannelRows, type DraftChannelRow } from "@/lib/db";

// BL-287 stage 2 (ADR 0079 §3, DRAFT_CHANNEL_PLAN.md §3.2): which drafts are active on this computer, read from the local
// `draft_channels` projection (not the Automerge document) -- cheap enough for the agent token check on every call. Active = neither
// deleted nor bound; a malformed id is never active. No registry core, no sync-gateway import: other modules get these two functions
// injected as ports (AGENTS.md §M).

export type ActiveDraftChannel = { draftId: string; title: string };

function isActiveRow(row: DraftChannelRow | null): row is DraftChannelRow {
  return row !== null && row.deletedAt === null && row.boundChannelId === null;
}

/** One active draft (well-formed id, in this computer's registry, neither deleted nor bound), or null. */
export async function getActiveDraftChannel(channelId: string): Promise<ActiveDraftChannel | null> {
  if (!isDraftChannelId(channelId)) return null;
  const row = await getDraftChannelRow(channelId);
  return isActiveRow(row) ? { draftId: row.id, title: row.title } : null;
}

/** True only for a well-formed draft id that is in this computer's registry and neither deleted nor bound. */
export async function isActiveDraftChannel(channelId: string): Promise<boolean> {
  return (await getActiveDraftChannel(channelId)) !== null;
}

/** Every active draft on this computer, oldest first. */
export async function listActiveDraftChannels(): Promise<ActiveDraftChannel[]> {
  return (await listDraftChannelRows()).filter(isActiveRow).map((row) => ({ draftId: row.id, title: row.title }));
}
