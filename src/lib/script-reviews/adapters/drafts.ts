import { deleteScriptReviewDraftShots, listScriptReviewDrafts, pruneScriptReviewDrafts, writeScriptReviewDrafts } from "@/lib/db";
import type { ScriptReviewsPorts } from "../contracts";

// BL-295 (SCRIPT_SHOT_REVIEW_PLAN.md §3, ADR 0080 decision 4): the owner's working marks in this computer's database (schema 136).

export function createScriptReviewDrafts(): ScriptReviewsPorts["drafts"] {
  return {
    list: (channelId, reviewId) => listScriptReviewDrafts(channelId, reviewId),
    write: (channelId, reviewId, marks, at) => writeScriptReviewDrafts(channelId, reviewId, marks, at),
    removeShots: (channelId, reviewId, shotIds) => deleteScriptReviewDraftShots(channelId, reviewId, shotIds),
    prune: async (channelId, keepReviewIds, untouchedSince) => void (await pruneScriptReviewDrafts(channelId, keepReviewIds, untouchedSince)),
  };
}
