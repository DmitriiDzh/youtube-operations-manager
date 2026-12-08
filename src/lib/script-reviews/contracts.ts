import { DomainError, isDomainError } from "@/lib/shared-domain";
import type { ScriptReviewDecision, ScriptReviewRecord, ScriptReviewsSnapshot, ScriptReviewSentScene, ScriptReviewSentShot, ScriptShotVerdict } from "@/lib/sync-gateway";

export { DomainError, isDomainError };
export type { ScriptReviewDecision, ScriptReviewRecord, ScriptReviewsSnapshot, ScriptReviewSentScene, ScriptReviewSentShot, ScriptShotVerdict };

// BL-295 (ADR 0080, SCRIPT_SHOT_REVIEW_PLAN.md, owner TG 3080/3090): script-by-shot review. The Producer submits an episode's resolved
// shot-cards file (or, before there are shots, the script text) already in the channel's folder; only the owner marks each shot «ок»
// or «вернуть» with a comment and sends scenes, in the Web UI (Медиа → «Сценарий»). A feature module of its own (AGENTS.md §M): it
// imports neither image-reviews nor clip-reviews; the files, the channel check, the store and the draft table are ports; what it
// shares with the other review queues comes from `src/lib/review-items/`.

export type ScriptSourceKind = "shot_cards" | "text";

export const SCRIPT_REVIEW_LIMITS = Object.freeze({
  /** Cards (or paragraphs) per review: a safety bound (~6× an episode's 516); there is no batch cap. */
  shots: 3000,
  cardsFileBytes: 8 * 1024 * 1024,
  textFileBytes: 1024 * 1024,
  linesPerShot: 20,
  lineText: 2000,
  speaker: 80,
  kind: 20,
  delivery: 80,
  action: 4000,
  note: 4000,
  paragraph: 8000,
  imagePath: 500,
  sourcePath: 500,
  /** A shot's duration in seconds. */
  shotSeconds: 600,
  /** A shot's start at most this many seconds (a safety bound: 24 h). */
  startMaxSeconds: 24 * 3600,
  episodeId: 40,
  title: 120,
  reviewNote: 2000,
  comment: 2000,
  /** The Producer's request key. */
  key: 80,
  /** Pending reviews per channel at most. */
  pending: 20,
  /** A frame file at most (as image review). */
  imageMaxBytes: 50 * 1024 * 1024,
  imageMinSide: 16,
  imageMaxSide: 16384,
  listDefault: 50,
  listMax: 200,
});

/** A shot or scene id: `SC-01.01`, `SC-07.03b`, `SC-01`. */
export const SHOT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
/** The one group of a paragraph review («Текст»). */
export const TEXT_SCENE_ID = "TEXT";
/** YTM's copy of a review's validated text, below the channel's `99 Data Exchange/From YTM/`. */
export const SCRIPT_REVIEW_COPY_FOLDER = "script-reviews";
export const SCRIPT_REVIEW_COPY_FILE = "cards.json";
export const SCRIPT_REVIEW_COPY_FORMAT = "ytm-script-review-copy/1";

export type ScriptShotLine = { speaker: string | null; text: string; kind: string | null; delivery: string | null };

/** One validated shot (a paragraph has no frame, timing or lines: its text is `note`). */
export type ScriptShot = {
  shotId: string;
  sceneId: string;
  imagePath: string | null;
  seconds: number | null;
  startSeconds: number | null;
  approx: boolean;
  lines: ScriptShotLine[];
  action: string | null;
  note: string | null;
};

/** YTM's pinned copy (`cards.json`): the validated, normalized shots of one review. */
export type ScriptReviewCopy = { format: typeof SCRIPT_REVIEW_COPY_FORMAT; reviewId: string; episodeId: string; kind: ScriptSourceKind; shots: ScriptShot[] };

export type ScriptSceneStatus = "pending" | "approved" | "returned" | "withdrawn";
export type ScriptReviewStatus = "pending" | "answered" | "withdrawn";

/** A scene of a review as the Producer and the owner read it. */
export type ScriptSceneView = {
  sceneId: string;
  shots: number;
  status: ScriptSceneStatus;
  /** The deciding send (or withdrawal): its id, time and computer; null while pending. */
  decisionId: string | null;
  decidedAt: string | null;
  decidedOn: string | null;
};

/** A review as the Producer reads it (and the owner). Never an absolute path. */
export type ScriptReviewView = {
  reviewId: string;
  channelId: string;
  episodeId: string;
  version: number;
  title: string | null;
  note: string | null;
  source: ScriptReviewRecord["source"];
  copy: ScriptReviewRecord["copy"];
  shotCount: number;
  scenes: ScriptSceneView[];
  /** Shots without a frame at submit. */
  missingImages: string[];
  status: ScriptReviewStatus;
  submittedAt: string;
  device: string | null;
  requestId: string | null;
};

/** A shot in the Producer's `_get`: its verdict from the scene's deciding send (null while the scene is pending or withdrawn). */
export type ScriptShotResultView = {
  shotId: string;
  sceneId: string;
  verdict: ScriptShotVerdict | null;
  comment: string | null;
  contentHash: string;
  text: string | null;
};

/** This computer's copy of a frame or of YTM's text copy: the submitted file, missing here, or a different file now. */
export type ScriptFileState = "ok" | "missing" | "changed";

/** The owner's working mark on a shot (device-local). */
export type ScriptDraftMark = { shotId: string; verdict: "ok" | "return"; comment: string | null; updatedAt: string };

/** One shot on the owner's screen: the text from YTM's copy, the frame's state here, his mark, what was sent. */
export type OwnerScriptShotView = ScriptShot & {
  /** `none`: no frame at submit (text only). */
  frame: ScriptFileState | "none";
  contentHash: string;
  mark: ScriptDraftMark | null;
  sent: ScriptReviewSentShot | null;
  // Stage 2 (plan §4): what the screen shows, by the module's own rules (`model.ts`), so the browser never re-implements them.
  /** The start as shown (`m:ss` / `h:mm:ss`, «≈» first when approximate); null for a paragraph. */
  startLabel: string | null;
  /** The first speaker (the list row), or null. */
  speaker: string | null;
  /** Which text the shot shows: its `lines` / `action`, its `note` verbatim, or none («без текста»). */
  textMode: "structured" | "note" | "none";
  /**
   * Stage 3 (plan §7 item 3): the earlier version whose «ок» on the same content (text + frame) still holds -- shown «ок · из v<n>» and
   * counted as «ок» while the owner has no mark of his own on the shot (his mark always wins; clearing it brings this back). Null when
   * no earlier «ок» matches, the scene was sent, or «ок» is not possible here (the frame is missing or changed on this computer).
   */
  carriedFromVersion: number | null;
};

export type OwnerScriptReviewView = {
  review: ScriptReviewView;
  /** YTM's copy here: `ok`, or the review cannot be marked or sent («файл изменён»). */
  copy: ScriptFileState;
  kind: ScriptSourceKind | null;
  /** Empty when the copy is not `ok`. */
  shots: OwnerScriptShotView[];
  /** The stamp of this computer's marks on the review (the newest `updatedAt`), null with none; the next save names it. */
  draftStamp: string | null;
  /** The first shot without a mark and not sent (the first shot when every one is), null without shots. */
  firstUnseenShotId: string | null;
};

/** A file the ports resolved inside the channel workspace (absolute: never sent to the browser or an agent). */
export type ResolvedScriptFile = { path: string; bytes: number };

export type ScriptReviewsPorts = {
  store: {
    read(channelId: string): Promise<ScriptReviewsSnapshot>;
    addReview(channelId: string, review: ScriptReviewRecord): Promise<void>;
    addDecision(channelId: string, decision: ScriptReviewDecision): Promise<void>;
  };
  /** The owner's working marks (schema 136, device-local). */
  drafts: {
    list(channelId: string, reviewId: string): Promise<Array<{ shotId: string; verdict: string; comment: string | null; updatedAt: Date }>>;
    /** Sets or (verdict null) removes the listed marks; every remaining mark of the review then carries `at` (the stamp moves on every save). */
    write(channelId: string, reviewId: string, marks: ReadonlyArray<{ shotId: string; verdict: "ok" | "return" | null; comment: string | null }>, at: Date): Promise<void>;
    removeShots(channelId: string, reviewId: string, shotIds: readonly string[]): Promise<void>;
    /** Removes the marks of reviews not in `keepReviewIds` that were untouched since `untouchedSince` (strictly before it). */
    prune(channelId: string, keepReviewIds: readonly string[], untouchedSince: Date): Promise<void>;
  };
  /** Whether the channel is available here: a connected channel or an active draft of this computer (`isChannelAvailableHere`). */
  isChannelConnected(channelId: string): Promise<boolean>;
  /** This computer's workspace folder of the channel, or null when none is set. */
  workspace(channelId: string): Promise<string | null>;
  /** The shared workspace rule with the failure classified (`review-items.locateReviewFile`). */
  locateFile(workspace: string, relativePath: string): Promise<({ ok: true } & ResolvedScriptFile) | { ok: false; problem: "outside" | "missing" | "not_file" | "workspace"; reason: string }>;
  readFile(absolutePath: string): Promise<Uint8Array>;
  /** The image's real format and size by its header; null when it cannot be read as an image here. */
  probeImage(absolutePath: string): Promise<{ format: string; width: number; height: number } | null>;
  /** The file's SHA-256 (hex), cached per file stamp. */
  hashFile(absolutePath: string): Promise<string>;
  /** YTM's copy: written once (temporary name, re-hashed, renamed) into `From YTM/script-reviews/<reviewId>/`; answers its relative path. */
  copies: {
    write(workspace: string, reviewId: string, bytes: Uint8Array): Promise<{ relativePath: string; sizeBytes: number; sha256: string }>;
    remove(workspace: string, reviewId: string): Promise<void>;
  };
  /** Throws while the app is paused for a device handoff or recovery (the device mutation gate). */
  assertDeviceAvailable(): Promise<void>;
  deviceLabel(): Promise<string | null>;
  now(): Date;
  randomId(): string;
  withLock<T>(fn: () => Promise<T>): Promise<T>;
  /** An owner send, recorded on the computer it was made on (`script:<reviewId>`). */
  audit(entry: { channelId: string; reviewId: string; detail: Record<string, unknown> }): Promise<void>;
  /** ADR 0066: "the owner just decided" -- the review-notify writer runs in a moment. Optional, never throws, never awaited. */
  notifyOwnerDecision?(): void;
  /** Failures after the fact (an audit, a mark clean-up or a nudge after a stored send; the list's prune): logged, never thrown. */
  logger?: { error(payload: { event: string; context?: Record<string, unknown> }): void };
};
