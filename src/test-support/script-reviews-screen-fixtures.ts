import type { OwnerScriptReviewView, OwnerScriptShotView, ScriptSceneStatus } from "@/lib/script-reviews/contracts";

// BL-295 stage 2: what the owner route answers for one review (`OwnerScriptReviewView`), built by hand for the screen's tests.

export function shotOf(shotId: string, extra: Partial<OwnerScriptShotView> = {}): OwnerScriptShotView {
  return {
    shotId,
    sceneId: shotId.split(".")[0],
    imagePath: `10 Episodes/EP-01/shots/${shotId}.png`,
    seconds: 1.5,
    startSeconds: 2,
    approx: false,
    lines: [],
    action: null,
    note: `${shotId} note`,
    frame: "ok",
    contentHash: `hash-${shotId}`.padEnd(64, "0"),
    mark: null,
    sent: null,
    startLabel: "0:02",
    speaker: null,
    textMode: "note",
    carriedFromVersion: null,
    ...extra,
  };
}

/** A pending review of these shots; `statuses` sets a scene's status (pending by default). */
export function reviewOf(shots: OwnerScriptShotView[], statuses: Record<string, ScriptSceneStatus> = {}, extra: Partial<OwnerScriptReviewView> = {}): OwnerScriptReviewView {
  const sceneIds = [...new Set(shots.map((s) => s.sceneId))];
  const scenes = sceneIds.map((sceneId) => ({ sceneId, shots: shots.filter((s) => s.sceneId === sceneId).length, status: statuses[sceneId] ?? "pending", decisionId: null, decidedAt: null, decidedOn: null }));
  return {
    review: {
      reviewId: "scr_test",
      channelId: "UC_test",
      episodeId: "EP-01",
      version: 1,
      title: null,
      note: null,
      source: { kind: "shot_cards", path: "99 Data Exchange/To Producer/ep01.json", sizeBytes: 1, sha256: "0".repeat(64) },
      copy: { path: "99 Data Exchange/From YTM/script-reviews/scr_test/cards.json", sizeBytes: 1, sha256: "0".repeat(64) },
      shotCount: shots.length,
      scenes,
      missingImages: shots.filter((s) => s.frame === "none").map((s) => s.shotId),
      status: scenes.some((s) => s.status === "pending") ? "pending" : "answered",
      submittedAt: "2026-12-08T10:00:00.000Z",
      device: "Mac",
      requestId: null,
    },
    copy: "ok",
    kind: "shot_cards",
    shots,
    draftStamp: null,
    firstUnseenShotId: shots[0]?.shotId ?? null,
    ...extra,
  };
}

/** An episode of `count` shots spread over `scenes` scenes in order (SC-01.01 …), like Respawn EP-01's 516 in 22. */
export function episodeOf(count: number, scenes: number): OwnerScriptReviewView {
  const shots: OwnerScriptShotView[] = [];
  for (let i = 0; i < count; i += 1) {
    const scene = Math.floor((i * scenes) / count) + 1;
    const id = `SC-${String(scene).padStart(2, "0")}.${String(i + 1).padStart(3, "0")}`;
    shots.push(shotOf(id, { speaker: "PLAYER-A", textMode: "structured", lines: [{ speaker: "PLAYER-A", text: `line ${i + 1}`, kind: "dialogue", delivery: null }], note: null }));
  }
  return reviewOf(shots);
}
