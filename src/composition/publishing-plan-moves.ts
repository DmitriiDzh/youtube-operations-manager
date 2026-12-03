import { assertBoundChannel } from "@/lib/channel-identity";
import { createPlanMoveYoutubeCore } from "@/lib/publishing";
import { createPublishingPlansProducerCore, type PlanMoveYoutubePort } from "@/lib/publishing-plans";
import { publishingPlanProgress } from "@/lib/publishing-plan-progress";
import { planSlotDecisions } from "./publishing-plan-slots";

/**
 * BL-267 (ADR 0073 §5, plan §3.7; AGENTS.md §M): the YouTube side of an explicit move, composed at the app layer -- publishing-plans
 * never imports publishing or video-details. Given to the owner's and the Producer's plan surfaces only (no worker or factory path).
 */
export function publishingPlanMoveYoutube(): PlanMoveYoutubePort {
  const core = createPlanMoveYoutubeCore({ slotDecisions: planSlotDecisions });
  // BL-287 stage 4 (ADR 0079 §3.2; owner TG 5373 «план без дат на YouTube»): a draft's plan never reaches YouTube -- CHANNEL_NOT_BOUND
  // before the precheck reads anything and before the write (the write gateway's guard would refuse it too; this answers first).
  return {
    precheck: async (channelId, videoId) => {
      assertBoundChannel(channelId);
      return core.precheck(channelId, videoId);
    },
    write: async (channelId, videoId, slotId, at, by) => {
      assertBoundChannel(channelId);
      return core.write(channelId, videoId, slotId, at, by);
    },
    uploadActive: (channelId, slotId, video) => core.uploadActive(channelId, slotId, video),
  };
}

/** BL-267 (ADR 0073 §5, plan §3.10): the Producer's plan surface -- reads, its template proposal and its immediate move. */
export function producerPublishingPlans() {
  return createPublishingPlansProducerCore(publishingPlanProgress, publishingPlanMoveYoutube());
}
