import { decidingImageRecord, EPISODE_ID_PATTERN, imageStatusFrom, latestPerSubject, reviewImageFileTypeOf, type EpisodeEntry } from "@/lib/review-items";
import type { ImageReviewsSnapshot } from "@/lib/sync-gateway";
import { type ImageReviewDecision, type ImageReviewImage, type ImageReviewStatus, type ImageReviewView } from "./contracts";

// BL-272 (ADR 0076): pure rules. The status is derived from the decisions, never stored (ADR 0061 §5): the earliest owner decision
// counts, a Producer withdrawal only without one -- the shared `review-items` image status rule (one owner: the clips' link uses it too).

export function decidingImageRecordOf(imageId: string, decisions: readonly ImageReviewDecision[]): ImageReviewDecision | null {
  return decidingImageRecord(imageId, decisions);
}

export function imageViewOf(image: ImageReviewImage, decisions: readonly ImageReviewDecision[]): ImageReviewView {
  const record = decidingImageRecordOf(image.imageId, decisions);
  const status: ImageReviewStatus = imageStatusFrom(record);
  return {
    imageId: image.imageId,
    channelId: image.channelId,
    sceneId: image.sceneId,
    imagePath: image.imagePath,
    note: image.note,
    batchId: image.batchId,
    requestId: image.requestId,
    width: image.width,
    height: image.height,
    sizeBytes: image.sizeBytes,
    sha256: image.sha256,
    submittedAt: image.submittedAt,
    device: image.device,
    status,
    comment: record?.by === "owner" ? record.comment : null,
    decidedAt: record?.at ?? null,
    decidedOn: record?.device ?? null,
    ...episodeOf(image),
  };
}

/**
 * BL-297 review fix: the record comes from either computer's document (no schema on read), so the episode fields are taken only when
 * they are the expected shape -- both together, as a submit stores them; anything else reads as no episode (never a throw).
 */
function episodeOf(image: ImageReviewImage): { episodeId: string | null; episodeStage: "storyboard" | "design" | null } {
  const record = image as { episodeId?: unknown; episodeStage?: unknown };
  const stage = record.episodeStage === "storyboard" || record.episodeStage === "design" ? record.episodeStage : null;
  return typeof record.episodeId === "string" && EPISODE_ID_PATTERN.test(record.episodeId) && stage !== null ? { episodeId: record.episodeId, episodeStage: stage } : { episodeId: null, episodeStage: null };
}

/**
 * BL-297 (ADR 0082 §3, EPISODE_PAGE_PLAN.md D5): the episode view's entries -- per episode, stage and scene the latest image not
 * withdrawn, with its status (approved_with_note counts as approved). Only images that name an episode. Pure: the store's snapshot
 * only, no file is resolved or hashed.
 */
export function imageEpisodeEntriesOf(snapshot: ImageReviewsSnapshot, channelId: string): EpisodeEntry[] {
  const decisions = Object.values(snapshot.decisions);
  const candidates = Object.values(snapshot.images)
    .map((image) => ({ image, episode: episodeOf(image) }))
    .filter(({ image, episode }) => image.channelId === channelId && episode.episodeId !== null)
    .map(({ image, episode }) => {
      const status = imageStatusFrom(decidingImageRecord(image.imageId, decisions));
      return { episode, status, subject: `${episode.episodeId!.toUpperCase()}|${episode.episodeStage}|${String(image.sceneId)}`, at: String(image.submittedAt), key: image.imageId, withdrawn: status === "withdrawn" };
    });
  return latestPerSubject(candidates).map(({ episode, status, subject }) => ({
    episodeId: episode.episodeId!,
    stage: episode.episodeStage!,
    subject,
    status: status === "pending" ? "pending" : status === "returned" ? "returned" : "approved",
  }));
}

/** Pending first, oldest first (the queue); then the rest, newest first. */
export function sortImageViews<T extends Pick<ImageReviewView, "status" | "submittedAt" | "imageId">>(views: readonly T[]): T[] {
  const pending = views.filter((v) => v.status === "pending").sort((a, b) => a.submittedAt.localeCompare(b.submittedAt) || a.imageId.localeCompare(b.imageId));
  const rest = views.filter((v) => v.status !== "pending").sort((a, b) => b.submittedAt.localeCompare(a.submittedAt) || a.imageId.localeCompare(b.imageId));
  return [...pending, ...rest];
}

/** The image's kind by its extension (the format its header must have, the browser type), or null for anything else. */
export function imageFileTypeOf(filePath: string): { format: "png" | "jpeg"; type: string } | null {
  return reviewImageFileTypeOf(filePath);
}
