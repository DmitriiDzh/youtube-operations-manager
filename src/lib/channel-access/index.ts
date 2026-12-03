import { getOpenDraftChannel, getSelectedChannelId, setSelectedChannelId } from "@/lib/db";
import { createChannelAccessService } from "./services";

export function createChannelAccessCore() {
  return createChannelAccessService({
    getSelectedChannelId,
    setSelectedChannelId,
    // BL-287 stage 3: the owner's open draft (null in an agent process, and for a draft that is no longer active here).
    getOpenDraftChannelId: async (userId) => (await getOpenDraftChannel(userId))?.draftId ?? null,
  });
}

export { assertAgentMayNotPublish, assertAgentScopeChannel, assertAgentScopeVideo, assertAgentScopeWriteChannel, readStringField } from "./agent-scope";
export type ChannelAccessCore = ReturnType<typeof createChannelAccessCore>;
export { createChannelAccessService } from "./services";
export type { ChannelAccessService } from "./services";
export { LIVE_CHANNEL_MEMO_TTL_MS, recallLiveChannel, liveChannelEpoch, rememberLiveChannel, forgetLiveChannel } from "./live-channel-memo";
export type { LiveChannelInfo } from "./live-channel-memo";
