import { isDraftChannelId, looksLikeDraftChannelId } from "@/lib/channel-identity";
import { getDraftChannelRow, listDraftChannelRows, type DraftChannelRow } from "@/lib/db";

// BL-287 stage 2 (ADR 0079 §3, DRAFT_CHANNEL_PLAN.md §3.2): which drafts are active on this computer, read from the local
// `draft_channels` projection (not the Automerge document) -- cheap enough for the agent token check on every call. Active = neither
// deleted nor bound; a malformed id is never active. No registry core, no sync-gateway import: other modules get these two functions
// injected as ports (AGENTS.md §M).

export type ActiveDraftChannel = { draftId: string; title: string };

function isActiveRow(row: DraftChannelRow | null): row is DraftChannelRow {
  // Review fix 7: a malformed id in the table (an older projection, a hand edit) is never an active draft.
  return row !== null && isDraftChannelId(row.id) && row.deletedAt === null && row.boundChannelId === null;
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

/**
 * BL-287 stage 3b (ADR 0079 §3, DRAFT_CHANNEL_PLAN.md §2.1 "production modules gate on connected here"): the one rule a production
 * module's "connected here" port uses once it is draft-aware -- a draft-looking id (any case, malformed included) is available only as
 * an active draft of this computer's registry; any other id is asked of the caller's own connected-channel check. A draft therefore
 * never needs a `channels` row, and a deleted, bound or unknown draft is never available.
 */
export async function isChannelAvailableHere(channelId: string, isConnected: (channelId: string) => Promise<boolean>): Promise<boolean> {
  if (looksLikeDraftChannelId(channelId)) return isActiveDraftChannel(channelId);
  return isConnected(channelId);
}

let draftReadFailureLogged = false;

/**
 * BL-287 review fix 6: the active drafts for a list that also carries real channels (the sync families' channel lists, the Inbox
 * writer, the fingerprint job) -- a registry read failure answers no drafts (logged once until a read succeeds again) instead of
 * stopping the real channels' work. Only for such unions: a gate (`isActiveDraftChannel`, `getActiveDraftChannel`,
 * `isChannelAvailableHere`) still fails on a read error, so a draft is never taken for active by mistake. No consumer prunes by absence
 * (a channel missing from one cycle's list is only skipped in that cycle).
 */
export async function listActiveDraftChannelsOrNone(
  read: () => Promise<ActiveDraftChannel[]> = listActiveDraftChannels,
  log: (message: string) => void = (message) => console.warn(message)
): Promise<ActiveDraftChannel[]> {
  try {
    const drafts = await read();
    draftReadFailureLogged = false;
    return drafts;
  } catch (error) {
    if (!draftReadFailureLogged) {
      draftReadFailureLogged = true;
      log(`[draft-channels] the draft registry could not be read; real channels go on without drafts: ${error instanceof Error ? error.message : String(error)}`);
    }
    return [];
  }
}

/**
 * BL-287 stage 3b: `channelIds` (connected or stored channels) followed by every active draft not already in it. Review fix 6: a draft
 * registry read failure leaves the real channels' list as it is (`listActiveDraftChannelsOrNone`).
 */
export async function withActiveDraftIds(channelIds: readonly string[], read?: () => Promise<ActiveDraftChannel[]>): Promise<string[]> {
  const drafts = (await listActiveDraftChannelsOrNone(read)).map((draft) => draft.draftId);
  return [...channelIds, ...drafts.filter((id) => !channelIds.includes(id))];
}
