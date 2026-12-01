// BL-182 stage 2 (PUBLISHING_PLAN.md §2 stage 2 items 5–7; FO-REQ-0023 §4 B5–B7; ADR 0037). The upload queue of this computer,
// advanced by a background tick: one byte stream at a time, and the steps after it (processing, the thumbnail, the playlist, the
// read-back, the publish time, the upload record, a sync) for the uploads already sent. The publish time comes last (owner msgs
// 3510/3511, FO-REQ-0040 item 4): a video is never scheduled before its thumbnail is set and the upload is verified. Every step's outcome is stored
// before the next one starts, so a restart continues at its step. Never twice (ADR 0037 §4): an upload whose answer was lost asks
// its session where it stands; an expired session starts again only while its last chunk was never sent and the channel's recent
// uploads show no video with the package's title; once a video exists its row keeps blocking the package, failed or not. Live
// writes off pauses a job (never fails it); quota and the channel's upload cap pause it until they reset.

import type { StoredPublishingUpload } from "@/lib/db";
import { CLOSED_OWNER_REVIEW_GATE, OWNER_REVIEW_GATE_CODES, type OwnerReviewGate } from "./owner-review-gate";
import { removedMarkFreesSlot, uploadTimeOf } from "@/lib/shared-video-presence";
import { READ_BACK_RETRIES, READ_BACK_RETRY_DELAY_MS } from "@/lib/video-details/read-back";
import type { PublishingSettings } from "./settings";
import { approvalNamesUpload, mediaOfPackageJson, type SlotDecision } from "./slot-decision";
import { packagingDifferences } from "./package-text";
import { parseReleasePackage, tagsLength, type PackageProblem } from "./packages";
import { approvedPackageOf, changedPackageFields } from "./approved-package";

/** The package as the owner approved it (frozen in `package_json`). Paths are relative to the channel workspace. */
/** BL-257 (review M1): the code of a queued row the runner cancelled because the owner's package review no longer covers it. */
export const OWNER_REVIEW_WITHDRAWN = "owner_review_withdrawn";
/** BL-265 (ADR 0072 §4): a queued row whose manifest now names another mp4 (sha256 or size) -- cancelled, nothing sent (AC-MG-15). */
export const MEDIA_CHANGED = "media_changed";
/** BL-265 (ADR 0072 §4): a queued row whose manifest now names another plan slot -- cancelled, nothing sent (AC-MG-16). */
export const PACKAGE_SLOT_CHANGED = "package_slot_changed";
/**
 * BL-265 (MEDIA_GATE_PLAN.md §3.2): a row cancelled `package_slot_changed` before anything was sent is a plan change, not a try: it
 * never makes its package "tried", so the automatic upload or the Producer queues the re-packaged video again under the plan's rules.
 */
export function isPlanChangeCancel(row: { status: string; errorCode: string | null; videoId: string | null }): boolean {
  return row.status === "cancelled" && row.errorCode === PACKAGE_SLOT_CHANGED && row.videoId === null;
}
/** BL-265: how long a queued row waits for a re-packaged manifest that cannot be read before it fails `package_changed` (AC-MG-18). */
export const REPACKAGE_WAIT_MS = 10 * 60_000;
const REPACKAGE_RETRY_MS = 60_000;

export type ApprovedPackage = {
  video: string;
  title: string;
  description: string;
  tags: string[];
  defaultLanguage: string;
  defaultAudioLanguage: string;
  manifestPath: string;
  videoFile: string;
  thumbnailFile: string;
  sizeBytes: number;
  /**
   * BL-209 review L5: the video's SHA-256 from the manifest. The runner checks the file against it right before a new upload session
   * starts (never on a resumed one). BL-265 (AC-MG-21): frozen on every new row whose manifest states it, the owner's approval rows
   * too; it is the row's media identity (with `sizeBytes`), and only a row that froze it takes a re-packaged manifest (ADR 0072 §4).
   * Absent on a row made before BL-265 by the owner's approval.
   */
  videoSha256?: string;
  /**
   * BL-225 stage 3 (ADR 0051 §8): a `yt-release-package/2`'s translations as checked when queued (absent: none). Written after the
   * insert by the shared video translations writer and read back before the date goes on.
   */
  localizations?: Record<string, { title: string; description: string }>;
  /** BL-225 stage 3: the package's own AI flag (absent: the channel's setting, frozen with the row). */
  containsSyntheticMedia?: boolean;
  /** BL-225: the weekly-plan slot the package names. */
  slotId?: string;
  /**
   * BL-269 (VIDEO_CAPTIONS_PLAN.md §3.3, ADR 0074 §7): the package's one English caption file as checked when queued (`file` relative
   * to the workspace). Absent: none -- `steps.captions` is `none` (every row from before BL-269 too).
   */
  captions?: { language: string; file: string; name: string; sha256: string };
  /** BL-269: the video's frame as the scan knew it when queued (the step re-reads YouTube's own before it writes). */
  orientation?: "vertical" | "horizontal" | null;
  /**
   * Package playlists (owner TG 4858/4859): the playlist ids a `yt-release-package/2` names (1..10, checked when queued). The playlist
   * step adds the video to each besides the settings playlist; each must be the channel's own. Absent: none (every older row).
   */
  playlists?: string[];
};

/**
 * Package playlists (owner TG 4858/4859): one playlist's outcome in the playlist step. `settings`: the channel's publishing playlist
 * (also when the package names it too) -- its failure withholds the date as before; `package`: named only by the package -- its
 * failure is reported, never withholds the date. `adding`: the insert is about to be sent (a retry reads before inserting again);
 * `inserted`: YouTube answered the insert and the read-back has not shown it yet (only re-read, never inserted again).
 */
export type PlaylistStepEntry = {
  playlistId: string;
  source: "settings" | "package";
  /**
   * Open: `adding` (about to send), `inserted` (answered 200, being read back), `sent_unknown` (the insert's answer was lost: only
   * read, never sent again). Settled: `added`, `already_there`, `failed`, and -- the settings playlist only -- `added_unverified`
   * (YouTube answered 200 but the read-back never showed it: counts as added, with a note).
   */
  result: "adding" | "inserted" | "sent_unknown" | "added" | "added_unverified" | "already_there" | "failed";
  /**
   * Why it failed: not_found / other_channel (the ownership read), ownership_unchecked (no reader here), ownership_unreadable /
   * membership_unreadable (a read given up on before any insert), write_failed (the insert refused or given up on),
   * read_back_missing (answered 200, never shown), read_back_unreadable (answered 200, the read-back given up on),
   * unknown_outcome (the insert's answer was lost and the re-reads never showed it).
   */
  reason?: "not_found" | "other_channel" | "ownership_unchecked" | "ownership_unreadable" | "membership_unreadable" | "read_back_missing" | "read_back_unreadable" | "write_failed" | "unknown_outcome";
  /** Read-backs that did not show the video yet (at most READ_BACK_RETRIES re-reads). */
  rereads?: number;
  at: string;
};

/** A playlist entry still being worked on (the step stays open while one is). */
export const isOpenPlaylistEntry = (entry: Pick<PlaylistStepEntry, "result">): boolean => entry.result === "adding" || entry.result === "inserted" || entry.result === "sent_unknown";

/** The settings playlist's settled entry as `steps.playlist` (the date rule's): `added_unverified` counts as added (the 200). */
export function settingsPlaylistOutcome(entry: Pick<PlaylistStepEntry, "result">): "added" | "already_there" | "failed" | "none" {
  if (entry.result === "added" || entry.result === "added_unverified") return "added";
  if (entry.result === "already_there" || entry.result === "failed") return entry.result;
  return "none";
}

/** The playlists of an upload in the order they are written: the settings playlist first, then the package's, each once. */
export function playlistTargets(settingsPlaylistId: string | null, packagePlaylists: readonly string[] | undefined): Array<{ playlistId: string; source: "settings" | "package" }> {
  const targets: Array<{ playlistId: string; source: "settings" | "package" }> = settingsPlaylistId ? [{ playlistId: settingsPlaylistId, source: "settings" }] : [];
  for (const playlistId of packagePlaylists ?? []) {
    if (!targets.some((t) => t.playlistId === playlistId)) targets.push({ playlistId, source: "package" });
  }
  return targets;
}

/** The AI flag an upload carries: the package's own, else the channel's setting (BL-225 stage 3). */
export const syntheticMediaOf = (pkg: Pick<ApprovedPackage, "containsSyntheticMedia">, settings: Pick<PublishingSettings, "containsSyntheticMedia">): boolean =>
  pkg.containsSyntheticMedia ?? settings.containsSyntheticMedia;

export type UploadSteps = {
  /** When the last chunk was first sent: from then on the video may exist even if no answer said so (never restarted blindly). */
  finalChunkSentAt?: string;
  /** When YouTube's answer gave the video id: the upload's own time (the record) and the start of the processing wait. */
  uploadedAt?: string;
  /** Unknown answers in a row at the current step (a 5xx, a timeout, a network failure); reset by progress. */
  retries?: number;
  /**
   * The publish time, written last. `withheld`: not written because the thumbnail, the playlist or the read-back failed -- the video
   * stays private without a date. `at_insert`: only a row whose session began before owner msgs 3510/3511 (`publishAtAtInsert`),
   * when the date still went in with the insert; never made for a new row.
   */
  publishAt?: "at_insert" | "set" | "skipped_too_soon" | "withheld" | "failed";
  /**
   * BL-225 stage 3: the package's translations, written first after processing by the shared writer (identity, backup, merge, Live
   * writes, read-back). `none`: the package has none. Anything but `verified` / `none` withholds the date.
   */
  localizations?: "verified" | "mismatch" | "failed" | "none";
  /**
   * BL-269 (VIDEO_CAPTIONS_PLAN.md §3.3, ADR 0074 §7): the package's English captions, after the translations and before the
   * thumbnail, by the captions writer (never an overwrite). `none`: the package has none (every row from before BL-269 too).
   * `refused`: the switch is off now, the video is not horizontal, an English track is already there (foreign, or ours with another
   * file), or the grant lacks youtube.force-ssl. Anything but `none` / `verified` / `already_present` withholds the date.
   */
  captions?: "none" | "verified" | "already_present" | "mismatch" | "failed" | "refused";
  /** BL-269: an insert was attempted (saved before it) with the track ids listed before it -- the lost-answer rule on a retry. */
  captionsAttempt?: { at: string; trackIdsBefore: string[] };
  /** BL-269: the track holding the package's captions (the record's `captions` and "ours" on a retry). */
  captionsTrack?: { trackId: string; language: string; name: string; sha256: string; at: string };
  /** BL-269: read-backs of a track YouTube was still processing (`syncing`), read again later up to READ_BACK_RETRIES times. */
  captionsRereads?: number;
  /**
   * BL-225 stage 3 (ADR 0051 §5, §10): the last change the plan made to the video's date after the upload -- a veto removed it, an
   * approval (or a re-approval with a new time) set it. Read back before it is stored.
   */
  /** BL-267 (ADR 0073 §4): `foreign_date` -- the pass left a date this computer did not set (`youtubePublishAt`: that date). */
  planSync?: { at: string; action: "scheduled" | "unscheduled"; publishAt: string | null; result: "verified" | "mismatch" | "refused" | "video_missing" | "foreign_date"; reason?: string; youtubePublishAt?: string | null };
  thumbnail?: "set" | "failed";
  /** The settings playlist's outcome (none: no settings playlist) -- the date rule reads only this one (owner TG 4858/4859). */
  playlist?: "added" | "already_there" | "none" | "failed";
  /** Package playlists (owner TG 4858/4859): every playlist's own outcome, the settings one included; absent when there is none. */
  playlists?: PlaylistStepEntry[];
  verify?: { result: "verified" | "mismatch"; mismatches: string[] };
  /**
   * Read-backs that differed and were read again later (independent review: YouTube can lag right after processing). The date
   * hangs on the read-back, so a difference is read again up to READ_BACK_RETRIES times, READ_BACK_RETRY_DELAY_MS apart (video-
   * details' own constants), before it counts as a mismatch.
   */
  verifyRereads?: number;
  record?: "written" | "failed";
  /** BL-194 stage 3 (ADR 0041): `Vn_cost.json` next to the package, written with the record (never a reason to fail the upload). */
  cost?: "written" | "failed";
  sync?: "synced" | "failed";
  /** The reason a step failed (shown with the job; the video exists either way). */
  notes?: string[];
  /**
   * BL-265 (ADR 0072 §4): each re-packaged manifest the row took while still queued (before any byte) -- the old and new manifest
   * SHA-256, when, and which packaging fields changed.
   */
  repackaged?: Array<{ from: string; to: string; at: string; fields: string[] }>;
  /** BL-265: since when a re-packaged manifest of this queued row could not be read (half-written); cleared once it is taken. */
  repackageWaitSince?: string;
};

export type UploadHttpProgress = { done: true; videoId: string } | { done: false; storedBytes: number } | { expired: true };

export type UploadCredentials = { credentialRef: { userId: string }; credentials: unknown };

/** What the runner needs; each write below checks Live writes right before its gateway call (the adapters, ADR 0005). */
export type UploadRunnerDeps = {
  store: {
    listActive(): Promise<StoredPublishingUpload[]>;
    update(id: string, from: StoredPublishingUpload["status"], set: Partial<StoredPublishingUpload>): Promise<boolean>;
    /** Takes the row for this runner until `until`; false while another runner's lease runs (review should-fix 6). */
    claim(id: string, owner: string, until: Date, now: Date): Promise<boolean>;
  };
  /** The approver's Google user for the channel, with the upload scope; and the identity check (write-context). */
  credentials(job: StoredPublishingUpload): Promise<UploadCredentials>;
  assertWriteChannel(args: { channelId: string } & UploadCredentials): Promise<void>;
  accessToken(credentials: unknown): Promise<string>;
  liveWritesEnabled(): Promise<boolean>;
  gateway: {
    begin(args: { accessToken: string; resource: InsertResource; contentLength: number; contentType: string; notifySubscribers: boolean }): Promise<{ sessionUri: string }>;
    /** `pace` (BL-233): waits before each slice of the body while the upload is limited; absent = sent at full speed. */
    putChunk(args: { accessToken: string; sessionUri: string; chunk: Buffer; start: number; total: number; contentType: string; pace?: (bytes: number) => Promise<void> }): Promise<UploadHttpProgress>;
    queryOffset(args: { accessToken: string; sessionUri: string; total: number }): Promise<UploadHttpProgress>;
    setThumbnail(credentials: unknown, videoId: string, image: { mimeType: string; bytes: Buffer }): Promise<void>;
    addToPlaylist(credentials: unknown, videoId: string, playlistId: string): Promise<void>;
  };
  reads: {
    /** `videos.list` status and processing of one video; null when YouTube does not return it. */
    uploadState(credentials: unknown, videoId: string): Promise<{ uploadStatus: string | null; rejectionReason: string | null; failureReason: string | null; hasPaidProductPlacement?: boolean | null; hasCustomThumbnail?: boolean | null } | null>;
    /** The channel's newest uploads (first page of its uploads playlist, private ones included for its own user). */
    recentUploads(credentials: unknown, channelId: string): Promise<Array<{ videoId: string; title: string }>>;
    playlistHasVideo(credentials: unknown, playlistId: string, videoId: string): Promise<boolean>;
    /**
     * Package playlists (owner TG 4858/4859): the channel a playlist belongs to (`playlists.list` by id, 1 unit), null when YouTube
     * does not return it. Absent: a package playlist fails closed (`ownership_unchecked`) and is never written.
     */
    playlistChannel?(credentials: unknown, playlistId: string): Promise<string | null>;
    /** The video as YouTube has it now (video-details' snapshot), for the read-back. */
    snapshot(args: { channelId: string; videoId: string } & UploadCredentials): Promise<VideoReadBack>;
  };
  /** The publish time, written last, through video-details' own write path (backup, read-modify-write, read-back, audit). */
  setPublishAt(args: { channelId: string; videoId: string; publishAt: string; containsSyntheticMedia: boolean } & UploadCredentials): Promise<void>;
  /**
   * BL-225 stage 3 (AGENTS.md §F «Upload localizations»): the package's translations onto the video this upload made, by the shared
   * video translations writer -- identity, a fresh read, never the video's own language, backup, the safe merge, Live writes right
   * before its one `videos.update`, read-back, audit. Absent: a package with translations gets its date withheld.
   */
  /**
   * Review #1 (BL-225, ADR 0051 §7): the weekly plan's decision on the row's slot NOW (the composition layer reads the plan module),
   * asked before a queued row starts and right before the date step; absent (the plan module off): the row's own date stands.
   */
  slotDecision?(channelId: string, slotId: string): Promise<SlotDecision | null>;
  /**
   * BL-257 (ADR 0070 §2-§3, review M1), BL-265 (ADR 0072 §1): the channel's owner-review gate NOW (the package-reviews rule,
   * read-only), asked before a queued row starts: a row queued before the gate was switched on, or whose media was returned since, is
   * cancelled before any byte is sent. Absent: no gate.
   */
  ownerReview?(channelId: string): Promise<OwnerReviewGate>;
  /**
   * BL-265 (ADR 0072 §4): a queued row's manifest, read ONCE -- the SHA-256 and the text of the same bytes (no read-twice race); null
   * when it is not there. Absent: the manifest is only hashed, and any change fails the row (`package_changed`, as before).
   */
  readManifest?(channelId: string, manifestPath: string): Promise<{ sha256: string; text: string } | null>;
  /**
   * BL-265 (ADR 0072 §4): the package scan's own checks of that manifest now, with fresh facts about its files (blocking problems
   * only, the owner gate's included); "changed" when the manifest is no longer that SHA-256. Absent: a re-package fails the row.
   */
  packageProblemsNow?(channelId: string, manifestPath: string, manifestSha256: string): Promise<{ problems: PackageProblem[] } | "changed">;
  /**
   * BL-269 (AGENTS.md §F captions writer, ADR 0074 §7): the package's captions onto the video this upload made -- the file read and
   * hashed again, the channel's switch now, the frame, the tracks by language (never an overwrite), quota guard, backup, identity,
   * the attempt mark (`onAttempt`), Live writes right before the one insert, read-back, audit. A refusal is returned (`refused`); a
   * pause or an unknown answer is thrown. Absent: a package with captions gets `failed` and its date withheld.
   */
  writeCaptions?(args: {
    channelId: string;
    videoId: string;
    video: string;
    uploadId: string;
    captions: NonNullable<ApprovedPackage["captions"]>;
    frameFallback: "vertical" | "horizontal" | null;
    ownTracks: Array<{ trackId: string; sha256: string }>;
    adoptAfterAttempt: { trackIdsBefore: string[]; at: string } | null;
    onAttempt(trackIdsBefore: string[]): Promise<void>;
    /** Review #3: the insert was never sent (the client or Live writes refused) -- the mark is taken back (the earlier one restored). */
    onAttemptCleared(): Promise<void>;
  } & UploadCredentials): Promise<
    | { outcome: "verified" | "already_present" | "mismatch" | "pending"; trackId: string; trackName: string | null; detail: string | null }
    | { outcome: "refused"; code: string; detail: string }
  >;
  writeLocalizations?(args: {
    channelId: string;
    videoId: string;
    localizations: Record<string, { title: string; description: string }>;
    expected: { tags: string[]; categoryId: string; defaultLanguage: string; defaultAudioLanguage: string };
  } & UploadCredentials): Promise<{ verified: true } | { verified: false; detail: string }>;
  files: {
    /** A file of the channel's workspace by the workspace rule; null when it is not there (or not inside). */
    resolve(channelId: string, relativePath: string): Promise<{ path: string; bytes: number } | null>;
    readChunk(path: string, start: number, length: number): Promise<Buffer>;
    sha256(path: string): Promise<string>;
    /** Writes `Vn_youtube.json` next to the package (atomically). */
    writeRecord(channelId: string, relativePath: string, record: unknown): Promise<void>;
    /**
     * BL-269 (review #5): the `captions` entries of the `Vn_youtube.json` there now (none or unreadable: []), so the record step keeps
     * a track the other computer added meanwhile. Absent: the record step writes only this upload's own track.
     */
    readRecordCaptions?(channelId: string, relativePath: string): Promise<unknown[]>;
  };
  audit(args: { channelId: string; videoId: string | null; detail: Record<string, unknown> }): Promise<void>;
  /**
   * BL-194 stage 3 (VIDEO_COST_PLAN.md §2 stage 3, ADR 0041): writes `Vn_cost.json` -- the video's visual cost -- into the package's
   * folder (workspace-relative). Absent = not written. A failure is a note on the upload, never a failed step.
   */
  costFile?(args: { channelId: string; video: string; folder: string }): Promise<void>;
  syncChannel(args: { channelId: string } & UploadCredentials): Promise<void>;
  device(): Promise<{ deviceId: string | null; hostname: string | null }>;
  clock: { now(): Date };
  /** The next YouTube quota day (midnight Pacific). */
  nextQuotaReset(now: Date): Date;
  /**
   * BL-233 (FO-REQ-0047): the upload's share of this computer's uplink while live streams run here (the app layer plugs in the
   * live-streams reader; absent = never limited). `mayStart` is asked before an upload starts or resumes and before every chunk
   * -- false holds it with nothing sent or asked; `chunkBytes` sizes a limited chunk; `pace` paces each chunk's body.
   */
  bandwidth?: {
    mayStart(): Promise<boolean>;
    chunkBytes(defaultBytes: number): number;
    pace(bytes: number): Promise<void>;
  };
  /** Bytes per request (a multiple of 256 KB) and how long one tick keeps sending. */
  chunkBytes: number;
  sliceMs: number;
  /** This runner's name for its leases (one per process). */
  runnerId: string;
};

export type InsertResource = {
  snippet: { title: string; description: string; tags?: string[]; categoryId?: string; defaultLanguage?: string; defaultAudioLanguage?: string };
  /** Never a `publishAt` (owner msgs 3510/3511): the date is written last, after the read-back. */
  status: { privacyStatus: "private"; selfDeclaredMadeForKids: boolean; containsSyntheticMedia?: boolean; license?: "youtube" | "creativeCommon"; embeddable?: boolean };
  paidProductPlacementDetails?: { hasPaidProductPlacement: boolean };
};

export type VideoReadBack = {
  title: string | null;
  description: string | null;
  tags: string[] | null;
  categoryId: string | null;
  defaultLanguage: string | null;
  defaultAudioLanguage: string | null;
  privacyStatus: string | null;
  publishAt: string | null;
  selfDeclaredMadeForKids: boolean | null;
  /** YouTube accepts it but does not return it (G1): null is unverifiable, never a mismatch; a value that differs is one. */
  containsSyntheticMedia?: boolean | null;
  license: string | null;
  embeddable: boolean | null;
};

/** video-details' own rule: a publish time 15 minutes ahead or less is not written (the video could publish before the write). */
const PUBLISH_AT_MARGIN_MS = 15 * 60_000;
const PROCESSING_POLL_MS = 30_000;
const PROCESSING_SLOW_POLL_MS = 5 * 60_000;
/** A video YouTube stops returning for this long after its upload was deleted (in Studio); processing longer than a day stops. */
const VIDEO_MISSING_AFTER_MS = 30 * 60_000;
const PROCESSING_GIVE_UP_MS = 24 * 3_600_000;
const UPLOAD_LIMIT_PAUSE_MS = 24 * 3_600_000;
const AUTH_RETRY_MS = 15 * 60_000;
/** Unknown answers in a row before a step gives up (about 40 minutes with the growing wait). */
const MAX_RETRIES = 10;
/** After the last chunk, an unanswered session is asked again this often, for as long as a session lives (about a week). */
const AFTER_LAST_CHUNK_RETRY_MS = 30 * 60_000;
const SESSION_LIFETIME_MS = 7 * 24 * 3_600_000;
const LEASE_MS = 2 * 60_000;
const ACTIVE: ReadonlyArray<StoredPublishingUpload["status"]> = ["queued", "uploading", "processing", "finishing", "paused"];

function parseJson<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

const stepsOf = (job: Pick<StoredPublishingUpload, "stepsJson">) => parseJson<UploadSteps>(job.stepsJson, {});

/**
 * The parts of an error that decide what happens next, whatever its shape: a domain error (its code, `details.status`,
 * `details.reason`, `details.reasons`), a googleapis/gaxios error (`response.status`, `response.data.error.errors[].reason`, or a
 * top-level `errors[]` in older gaxios), or a plain network error (`code` such as ECONNRESET, TimeoutError).
 */
function errorInfo(error: unknown): { code: string | null; reasons: string[]; status: number | null; message: string } {
  const e = error as {
    code?: unknown;
    status?: unknown;
    name?: unknown;
    details?: { reason?: unknown; reasons?: unknown; status?: unknown };
    errors?: Array<{ reason?: unknown }>;
    response?: { status?: unknown; data?: { error?: { errors?: Array<{ reason?: unknown }> } } };
  } | null;
  const status = [e?.details?.status, e?.response?.status, e?.status, e?.code].find((value): value is number => typeof value === "number") ?? null;
  const reasons = [
    e?.details?.reason,
    ...(Array.isArray(e?.details?.reasons) ? e.details.reasons : []),
    ...(Array.isArray(e?.response?.data?.error?.errors) ? e.response.data.error.errors.map((x) => x?.reason) : []),
    ...(Array.isArray(e?.errors) ? e.errors.map((x) => x?.reason) : []),
  ].filter((value): value is string => typeof value === "string");
  const code = typeof e?.code === "string" ? e.code : typeof e?.name === "string" && /^(TimeoutError|AbortError)$/.test(e.name) ? e.name : null;
  return { code, reasons, status, message: error instanceof Error ? error.message : String(error) };
}

/** Codes that only say "it did not work" without saying it was refused (video-details wraps a lost answer into these). */
const AMBIGUOUS_CODES = new Set(["update_failed", "not_found", "backup_infrastructure_unavailable", "internal_error", "TimeoutError", "AbortError"]);

export type UploadErrorOutcome =
  | { kind: "pause"; reason: "live_writes_off" | "quota_exceeded" | "upload_limit" | "auth"; until: Date | null }
  | { kind: "retry"; message: string }
  | { kind: "fail"; code: string; message: string };

/**
 * What an error means for a job (review B3): Live writes off, quota and the upload cap pause it until they come back; a 5xx, a
 * 429, a timeout, a network failure or an answer that does not say "refused" is asked again (a bounded number of times); a
 * refusal (a 4xx, a validation, a wrong channel) fails it.
 */
export function classifyUploadError(error: unknown, now: Date, nextQuotaReset: (now: Date) => Date): UploadErrorOutcome {
  const info = errorInfo(error);
  if (info.code === "live_writes_disabled") return { kind: "pause", reason: "live_writes_off", until: null };
  if (info.code === "youtube_quota_exceeded" || info.reasons.some((r) => r === "quotaExceeded" || r === "dailyLimitExceeded")) {
    return { kind: "pause", reason: "quota_exceeded", until: nextQuotaReset(now) };
  }
  if (info.reasons.includes("uploadLimitExceeded")) return { kind: "pause", reason: "upload_limit", until: new Date(now.getTime() + UPLOAD_LIMIT_PAUSE_MS) };
  if (info.code === "unauthorized" || info.code === "AUTH_SCOPE_INSUFFICIENT" || /invalid_grant/i.test(info.message)) {
    return { kind: "pause", reason: "auth", until: new Date(now.getTime() + AUTH_RETRY_MS) };
  }
  if (info.status !== null) {
    if (info.status >= 500 || info.status === 429 || info.reasons.some((r) => /rateLimitExceeded|backendError/.test(r))) return { kind: "retry", message: info.message };
    return { kind: "fail", code: info.reasons[0] ?? info.code ?? `http_${info.status}`, message: info.message };
  }
  // ECONNRESET, EAI_AGAIN (DNS on a dropped Wi-Fi), ERR_STREAM_PREMATURE_CLOSE, UND_ERR_SOCKET, ... (re-check item 2).
  if (info.code === null || /^(E[A-Z_]+|ERR_[A-Z_]+|UND_ERR_[A-Z_]+)$/.test(info.code) || AMBIGUOUS_CODES.has(info.code)) return { kind: "retry", message: info.message };
  return { kind: "fail", code: info.code, message: info.message };
}

export { normalizeLineEndings } from "./package-text";

/** The UTC instant two read-backs both mean (`...:00Z` and `...:00.000Z` are the same time). */
const sameInstant = (a: string | null, b: string | null) => (a === null || b === null ? a === b : Date.parse(a) === Date.parse(b));

/** Every field the read-back shows differently from what was approved; AI use is not readable (G1) and is not compared. */
export function readBackMismatches(after: VideoReadBack, pkg: ApprovedPackage, settings: PublishingSettings, publishAt: string | null, nowMs: number): string[] {
  const mismatches: string[] = [];
  // Seen on the first real uploads (2026-10-13, V50-V57): YouTube drops a description's trailing line breaks and returns the tags
  // sorted -- the same text and the same tags are no mismatch. BL-265: the one comparison rule (`package-text.ts`), shared with the
  // packaging fix after upload.
  mismatches.push(...packagingDifferences(after, pkg));
  if (after.categoryId !== settings.categoryId) mismatches.push("categoryId");
  if (after.defaultLanguage !== pkg.defaultLanguage) mismatches.push("defaultLanguage");
  if (after.defaultAudioLanguage !== pkg.defaultAudioLanguage) mismatches.push("defaultAudioLanguage");
  const published = publishAt !== null && Date.parse(publishAt) <= nowMs;
  if (after.privacyStatus !== "private" && !(published && after.privacyStatus === "public")) mismatches.push("privacyStatus");
  if (publishAt !== null && !published && !sameInstant(after.publishAt, publishAt)) mismatches.push("publishAt");
  // Independent review: no date is expected yet (a new row before its date step, or an undated one) -- a video that already has
  // one would be scheduled before it was verified.
  if (publishAt === null && after.publishAt !== null && after.publishAt !== undefined) mismatches.push("publishAt");
  if (after.selfDeclaredMadeForKids !== settings.madeForKids) mismatches.push("madeForKids");
  if (after.containsSyntheticMedia !== null && after.containsSyntheticMedia !== undefined && after.containsSyntheticMedia !== syntheticMediaOf(pkg, settings)) mismatches.push("containsSyntheticMedia");
  if (after.license !== settings.license) mismatches.push("license");
  if (after.embeddable !== settings.embeddable) mismatches.push("embeddable");
  return mismatches;
}

/** BL-269 (ADR 0074 §9): the record's mp4 identity -- the frozen SHA-256 (null when the package stated none) and size. */
const mediaIdentityOf = (pkg: ApprovedPackage) => ({ videoSha256: pkg.videoSha256 ?? null, videoSizeBytes: pkg.sizeBytes });

/** BL-269: the captions step lets the date through -- none, verified, already present, or a row from before the step. */
export function captionsPassed(steps: Pick<UploadSteps, "captions">): boolean {
  return steps.captions === undefined || steps.captions === "none" || steps.captions === "verified" || steps.captions === "already_present";
}

/**
 * BL-269 (review #5): the record's `captions` -- the entries already there (another computer's add) kept, one per track id; for the
 * same id the later `at` wins (an overwrite after the upload is newer than the upload's own entry). Pure.
 */
export function mergeRecordCaptions(existing: unknown[], own: Record<string, unknown> | null): Array<Record<string, unknown>> {
  const byId = new Map<string, Record<string, unknown>>();
  const atOf = (entry: Record<string, unknown>) => (typeof entry.at === "string" ? Date.parse(entry.at) : Number.NaN);
  for (const entry of existing) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.trackId === "string" && !byId.has(e.trackId)) byId.set(e.trackId, e);
  }
  if (own && typeof own.trackId === "string") {
    const there = byId.get(own.trackId);
    if (!there || !(atOf(there) > atOf(own))) byId.set(own.trackId, own);
  }
  return [...byId.values()];
}

const recordPath = (pkg: ApprovedPackage) => `${pkg.manifestPath.slice(0, pkg.manifestPath.lastIndexOf("/"))}/${pkg.video}_youtube.json`;

export function createUploadRunner(deps: UploadRunnerDeps) {
  const now = () => deps.clock.now();

  async function pause(job: StoredPublishingUpload, outcome: Extract<UploadErrorOutcome, { kind: "pause" }>): Promise<void> {
    await deps.store.update(job.id, job.status, {
      status: "paused",
      resumeStatus: job.status === "paused" ? job.resumeStatus : job.status,
      pausedReason: outcome.reason,
      pausedUntil: outcome.until,
      updatedAt: now(),
    });
  }

  /** A terminal failure. A row whose video exists keeps it, so the package stays blocked (review B1). */
  async function fail(job: StoredPublishingUpload, code: string, message: string): Promise<void> {
    // BL-244 (ADR 0064): a row stopped meanwhile stays cancelled -- no failure is written over it, and none is audited.
    if (!(await deps.store.update(job.id, job.status, { status: "failed", errorCode: code, errorMessage: message.slice(0, 2000), finishedAt: now(), updatedAt: now() }))) return;
    await deps.audit({ channelId: job.channelId, videoId: job.videoId, detail: { event: "publishing.upload_failed", uploadId: job.id, video: job.video, code, message: message.slice(0, 500) } });
  }

  /**
   * Applies what an error means. A retry is due again after a wait that grows with the retries in a row; after MAX_RETRIES the step
   * gives up through `giveUp` (a finishing step is noted as failed; an upload or the processing wait fails the job).
   */
  async function onError(job: StoredPublishingUpload, error: unknown, giveUp?: (message: string) => Promise<void>): Promise<void> {
    const outcome = classifyUploadError(error, now(), deps.nextQuotaReset);
    if (outcome.kind === "pause") return pause(job, outcome);
    if (outcome.kind === "fail") return giveUp && job.status === "finishing" ? giveUp(outcome.message) : failAfterError(job, outcome.code, outcome.message);
    const steps = stepsOf(job);
    const retries = (steps.retries ?? 0) + 1;
    if (retries > MAX_RETRIES) {
      if (giveUp) return giveUp(outcome.message);
      // After the last chunk the video may exist: the session keeps being asked, slowly, while it can still answer (re-check 1).
      if (job.status === "uploading" && steps.finalChunkSentAt) {
        if (now().getTime() - Date.parse(steps.finalChunkSentAt) > SESSION_LIFETIME_MS) return failAfterError(job, "retries_exhausted", outcome.message);
        await deps.store.update(job.id, job.status, { errorMessage: outcome.message.slice(0, 2000), nextAttemptAt: new Date(now().getTime() + AFTER_LAST_CHUNK_RETRY_MS), stepsJson: JSON.stringify({ ...steps, retries }), updatedAt: now() });
        return;
      }
      return failAfterError(job, "retries_exhausted", outcome.message);
    }
    const waitMs = Math.min(10 * 60_000, 30_000 * retries);
    await deps.store.update(job.id, job.status, { errorMessage: outcome.message.slice(0, 2000), nextAttemptAt: new Date(now().getTime() + waitMs), stepsJson: JSON.stringify({ ...steps, retries }), updatedAt: now() });
  }

  /** While sending, a job whose last chunk may have arrived is never failed into "approvable again" without saying so. */
  async function failAfterError(job: StoredPublishingUpload, code: string, message: string): Promise<void> {
    if (job.status === "uploading" && job.videoId === null && stepsOf(job).finalChunkSentAt) {
      return fail(job, "unknown_outcome", `Every byte was sent, then: ${message}. Look in Studio before approving this package again.`);
    }
    return fail(job, code, message);
  }

  async function identity(job: StoredPublishingUpload): Promise<UploadCredentials> {
    const creds = await deps.credentials(job);
    await deps.assertWriteChannel({ channelId: job.channelId, ...creds });
    return creds;
  }

  /**
   * The video exists: its id is stored before anything else happens to it, and a first `Vn_youtube.json` names it next to the
   * package at once -- so the package reads "uploaded" on every computer that sees the folder, whatever happens next (review B1).
   */
  async function adopt(job: StoredPublishingUpload, pkg: ApprovedPackage, videoId: string, how: "uploaded" | "found"): Promise<void> {
    const uploadedAt = now().toISOString();
    const stepsJson = JSON.stringify({ ...stepsOf(job), uploadedAt, retries: 0 });
    const ok = await deps.store.update(job.id, "uploading", { status: "processing", videoId, storedBytes: job.totalBytes, stepsJson, nextAttemptAt: now(), errorMessage: null, updatedAt: now() });
    if (!ok) return;
    await deps.audit({ channelId: job.channelId, videoId, detail: { event: how === "uploaded" ? "publishing.uploaded" : "publishing.adopted_after_lost_answer", uploadId: job.id, video: job.video } });
    await deps.files
      .writeRecord(job.channelId, recordPath(pkg), { schema: "yt-release-upload/1", channelId: job.channelId, video: pkg.video, videoId, uploadedAt, device: await deps.device(), result: "uploaded", ...mediaIdentityOf(pkg) })
      .catch(() => undefined); // the record step writes it again, and notes it if it still cannot
  }

  /**
   * An expired session: a video with this title among the newest uploads is this upload (adopted). Otherwise a new session -- but
   * only when the last chunk was never sent. Once it was, YouTube may have made the video and the uploads list may not show it
   * yet, so the job stops as `unknown_outcome` for the owner to look in Studio (ADR 0037 §4: "adopts it, or asks the owner").
   */
  async function onExpired(job: StoredPublishingUpload, pkg: ApprovedPackage, creds: UploadCredentials): Promise<void> {
    const found = (await deps.reads.recentUploads(creds.credentials, job.channelId)).find((video) => video.title === pkg.title);
    if (found) return adopt(job, pkg, found.videoId, "found");
    if (stepsOf(job).finalChunkSentAt) {
      return fail(job, "unknown_outcome", "Every byte was sent but the upload session expired before YouTube's answer was read, and no video with this title is among the channel's newest uploads yet. Look in Studio before approving this package again: a second upload could make a duplicate.");
    }
    await deps.store.update(job.id, "uploading", { sessionUri: null, storedBytes: 0, updatedAt: now() });
  }

  /**
   * A publish time set at insert that comes within the margin before the last chunk: nothing is made, the owner picks a new date.
   * Only a row whose session began with the date in the insert (before owner msgs 3510/3511); a new row never has one.
   */
  function publishTimePassed(job: StoredPublishingUpload): boolean {
    return job.publishAtAtInsert && job.publishAt !== null && Date.parse(job.publishAt) - now().getTime() <= PUBLISH_AT_MARGIN_MS;
  }

  /**
   * BL-209 review L5: a row whose video file's SHA-256 is no longer its manifest's. Only a row that froze the hash -- an automatic
   * one, or since BL-239 one the Producer queued -- is checked (false for an approval's row, which never freezes it).
   */
  async function videoHashDiffers(pkg: ApprovedPackage, filePath: string): Promise<boolean> {
    if (!pkg.videoSha256) return false;
    return (await deps.files.sha256(filePath)).toLowerCase() !== pkg.videoSha256;
  }

  /** Cancels a still-queued row before anything was sent, with its code, and audits it under `event`. */
  async function cancelQueued(job: StoredPublishingUpload, code: string, message: string, event: string, detail: Record<string, unknown> = {}): Promise<void> {
    if (await deps.store.update(job.id, "queued", { status: "cancelled", errorCode: code, errorMessage: message, finishedAt: now(), updatedAt: now() })) {
      await deps.audit({ channelId: job.channelId, videoId: null, detail: { event, uploadId: job.id, video: job.video, ...detail } });
    }
  }

  /**
   * BL-265 (ADR 0072 §4, MEDIA_GATE_PLAN.md §3.2): a queued row whose manifest was re-packaged (another SHA-256), before the identity
   * read and before any byte. Only a row that froze the mp4's identity takes it, and only for the same channel, video, slot, mp4
   * `sha256` and `sizeBytes`, with no blocking problem and the owner's media gate passing; the row's package is then replaced in one
   * conditional update and audited. A manifest that cannot be read waits up to REPACKAGE_WAIT_MS (a factory still writing it), then
   * fails. Returns the row and package to go on with, or null when the row stopped (failed, cancelled or waiting).
   */
  async function takeRepackage(job: StoredPublishingUpload, pkg: ApprovedPackage, settings: PublishingSettings, read: { sha256: string; text: string }): Promise<{ job: StoredPublishingUpload; pkg: ApprovedPackage } | null> {
    const steps = stepsOf(job);
    const wait = async (why: string): Promise<null> => {
      const since = steps.repackageWaitSince ?? now().toISOString();
      if (now().getTime() - Date.parse(since) >= REPACKAGE_WAIT_MS) {
        await fail(job, "package_changed", `The package changed on disk after it was approved, and its new manifest could not be used for ${Math.round(REPACKAGE_WAIT_MS / 60_000)} minutes (${why}).`);
        return null;
      }
      await deps.store.update(job.id, "queued", {
        nextAttemptAt: new Date(now().getTime() + REPACKAGE_RETRY_MS),
        stepsJson: JSON.stringify({ ...steps, repackageWaitSince: since }),
        errorMessage: `Waiting for the re-packaged manifest (${why}).`,
        updatedAt: now(),
      });
      return null;
    };
    let raw: unknown;
    try {
      raw = JSON.parse(read.text.replace(/^\uFEFF/, ""));
    } catch {
      return wait("it is not valid JSON");
    }
    const parsed = parseReleasePackage(raw).pkg;
    if (!parsed) return wait("it is not a release package");
    if (parsed.channelId !== job.channelId || parsed.video !== pkg.video) {
      await fail(job, "package_changed", "The package changed on disk after it was approved: its manifest now names another channel or video.");
      return null;
    }
    const frozenSlot = job.slotId ?? pkg.slotId ?? null;
    if ((parsed.slotId ?? null) !== frozenSlot) {
      await cancelQueued(job, PACKAGE_SLOT_CHANGED, "The package was re-packaged for another plan slot, so this upload stopped before anything was sent; it is queued again under the plan's rules.", "publishing.upload_cancelled_slot_changed", { from: frozenSlot, to: parsed.slotId ?? null });
      return null;
    }
    if (parsed.sha256 !== pkg.videoSha256 || parsed.sizeBytes !== pkg.sizeBytes) {
      await cancelQueued(job, MEDIA_CHANGED, "The package now names another video file (its sha256 or size changed), so this upload stopped before anything was sent; the new video waits for the owner's review.", "publishing.upload_cancelled_media_changed", {
        manifestSha256: read.sha256,
        expected: { sha256: pkg.videoSha256, sizeBytes: pkg.sizeBytes },
        found: { sha256: parsed.sha256 ?? null, sizeBytes: parsed.sizeBytes },
      });
      return null;
    }
    const checked = await deps.packageProblemsNow!(job.channelId, pkg.manifestPath, read.sha256);
    if (checked === "changed") return wait("it changed again while it was checked");
    // BL-281: a hold ahead of the owner (a detected change without the agent's comment, or still being compared) is the owner's gate too.
    const review = checked.problems.find((p) => OWNER_REVIEW_GATE_CODES.includes(p.code));
    const blocking = checked.problems.filter((p) => p !== review);
    if (blocking.length > 0) {
      await fail(job, "package_changed", `The package was re-packaged with a problem that blocks the upload: ${blocking.map((p) => p.code).join(", ")}.`);
      return null;
    }
    // The owner's media gate, by the new manifest's key (the same check as before the first byte).
    const gate = deps.ownerReview ? await deps.ownerReview(job.channelId).catch(() => CLOSED_OWNER_REVIEW_GATE) : null;
    const gateProblem = review ?? (gate?.required ? gate.problemOf({ manifestSha256: read.sha256, video: pkg.video, videoSha256: pkg.videoSha256 ?? null, videoSizeBytes: pkg.sizeBytes }) : null);
    if (gateProblem) {
      await cancelQueued(job, OWNER_REVIEW_WITHDRAWN, "The owner has not approved this package's video in package review (or returned it), so the upload stopped before anything was sent.", "publishing.upload_cancelled_owner_review", { manifestSha256: read.sha256, reason: gateProblem.code });
      return null;
    }
    const folder = pkg.manifestPath.slice(0, pkg.manifestPath.lastIndexOf("/"));
    const next: ApprovedPackage = { ...approvedPackageOf(parsed, { manifestPath: pkg.manifestPath, folder, ...(pkg.orientation !== undefined ? { orientation: pkg.orientation } : {}) }, settings), videoSha256: pkg.videoSha256!, sizeBytes: pkg.sizeBytes };
    if (tagsLength(next.tags) > 500) {
      await fail(job, "package_changed", "The package was re-packaged with tags over YouTube's 500 characters.");
      return null;
    }
    const fields = changedPackageFields(pkg, next);
    const rest: UploadSteps = { ...steps };
    delete rest.repackageWaitSince;
    const stepsJson = JSON.stringify({ ...rest, repackaged: [...(steps.repackaged ?? []), { from: job.manifestSha256, to: read.sha256, at: now().toISOString(), fields }] });
    const packageJson = JSON.stringify(next);
    if (!(await deps.store.update(job.id, "queued", { manifestSha256: read.sha256, packageJson, stepsJson, errorMessage: null, updatedAt: now() }))) return null;
    await deps.audit({ channelId: job.channelId, videoId: null, detail: { event: "publishing.upload_package_refreshed", uploadId: job.id, video: job.video, from: job.manifestSha256, to: read.sha256, changedFields: fields } });
    return { job: { ...job, manifestSha256: read.sha256, packageJson, stepsJson, errorMessage: null }, pkg: next };
  }

  async function upload(job: StoredPublishingUpload): Promise<void> {
    const frozen = parseJson<ApprovedPackage | null>(job.packageJson, null);
    const settings = parseJson<PublishingSettings | null>(job.settingsJson, null);
    if (!frozen || !settings) return fail(job, "job_damaged", "The approved package of this upload cannot be read.");
    let pkg: ApprovedPackage = frozen;
    let current = job;
    let hashChecked = false;
    try {
      // Review #1: a slot vetoed since the row was queued -- the row stops here, before anything is read or sent (and before a hold:
      // a vetoed row is cancelled even while uploads are held, BL-233 review).
      if (current.status === "queued" && job.slotId && deps.slotDecision && (await deps.slotDecision(job.channelId, job.slotId))?.kind === "vetoed") {
        if (await deps.store.update(job.id, "queued", { status: "cancelled", errorCode: "slot_vetoed", finishedAt: now(), updatedAt: now() })) {
          await deps.audit({ channelId: job.channelId, videoId: null, detail: { event: "publishing.upload_cancelled_slot_vetoed", uploadId: job.id, video: job.video, slotId: job.slotId } });
        }
        return;
      }
      // BL-257 (review M1): the owner's package review NOW -- a channel whose gate is on uploads only a manifest he approved with
      // this thumbnail file; otherwise the row stops here, before anything is sent (like a vetoed slot, also while uploads are held).
      if (current.status === "queued" && deps.ownerReview) {
        const gate = await deps.ownerReview(job.channelId).catch(() => CLOSED_OWNER_REVIEW_GATE);
        if (gate.required) {
          // BL-265 (ADR 0072 §1): by the media the row froze (an older row without it: its manifest version only).
          const problem = gate.problemOf({ manifestSha256: job.manifestSha256, video: pkg.video, videoSha256: pkg.videoSha256 ?? null, videoSizeBytes: pkg.sizeBytes });
          if (problem) {
            const message = "The owner has not approved this package's video in package review (or returned it), so the upload stopped before anything was sent.";
            if (await deps.store.update(job.id, "queued", { status: "cancelled", errorCode: OWNER_REVIEW_WITHDRAWN, errorMessage: message, finishedAt: now(), updatedAt: now() })) {
              await deps.audit({ channelId: job.channelId, videoId: null, detail: { event: "publishing.upload_cancelled_owner_review", uploadId: job.id, video: job.video, manifestSha256: job.manifestSha256, reason: problem.code } });
            }
            return;
          }
        }
      }
      // BL-233: held while a live stream here starves -- before anything is read, hashed or asked (the next tick asks again).
      if (deps.bandwidth && !(await deps.bandwidth.mayStart())) return;
      if (current.status === "queued") {
        // The files must still be what the owner approved: the same manifest (BL-265: or a re-package of only its packaging, taken
        // here), a video of the same size.
        if (deps.readManifest) {
          const read = await deps.readManifest(job.channelId, pkg.manifestPath);
          if (!read) return fail(job, "package_changed", "The package's manifest is no longer on disk.");
          if (read.sha256 !== job.manifestSha256) {
            // AC-MG-20: a row without the mp4's frozen identity (made before BL-265) never takes a new manifest.
            if (!pkg.videoSha256 || !deps.packageProblemsNow) return fail(job, "package_changed", "The package changed on disk after it was approved.");
            const taken = await takeRepackage(job, pkg, settings, read);
            if (!taken) return;
            job = taken.job;
            current = taken.job;
            pkg = taken.pkg;
          } else if (stepsOf(job).repackageWaitSince) {
            // The manifest went back to the one queued: no longer waiting.
            const rest: UploadSteps = { ...stepsOf(job) };
            delete rest.repackageWaitSince;
            const stepsJson = JSON.stringify(rest);
            if (!(await deps.store.update(job.id, "queued", { stepsJson, errorMessage: null, updatedAt: now() }))) return;
            job = { ...job, stepsJson, errorMessage: null };
            current = job;
          }
        } else {
          const manifest = await deps.files.resolve(job.channelId, pkg.manifestPath);
          if (!manifest || (await deps.files.sha256(manifest.path)) !== job.manifestSha256) return fail(job, "package_changed", "The package changed on disk after it was approved.");
        }
        const videoFile = await deps.files.resolve(job.channelId, pkg.videoFile);
        if (!videoFile || videoFile.bytes !== job.totalBytes) return fail(job, "package_changed", "The video file changed or is missing since it was approved.");
        // Review L5: an automatic row was queued because the file matched its manifest's SHA-256; the file is hashed again before
        // anything reaches YouTube (not even the identity read). A mismatch fails the row for good -- never retried by itself.
        if (await videoHashDiffers(pkg, videoFile.path)) return fail(job, VIDEO_HASH_MISMATCH, "The video file no longer matches the SHA-256 in its manifest, so the upload stopped before anything was sent.");
        hashChecked = true;
        await identity(job);
        if (!(await deps.store.update(job.id, "queued", { status: "uploading", attempts: job.attempts + 1, sessionUri: null, storedBytes: 0, updatedAt: now() }))) return;
        current = { ...job, status: "uploading", attempts: job.attempts + 1, sessionUri: null, storedBytes: 0 };
      }
      const creds = await identity(current);
      const token = await deps.accessToken(creds.credentials);
      const contentType = "video/*";
      let stored = current.storedBytes;
      if (current.sessionUri) {
        // Resuming (a restart, a cut connection, a lost answer): the session is asked first, before anything can fail the job --
        // its last chunk may already have made the video (review B2).
        const progress = await deps.gateway.queryOffset({ accessToken: token, sessionUri: current.sessionUri, total: current.totalBytes });
        if ("expired" in progress) return onExpired(current, pkg, creds);
        if (progress.done) return adopt(current, pkg, progress.videoId, "uploaded");
        stored = progress.storedBytes;
      }
      const videoFile = await deps.files.resolve(current.channelId, pkg.videoFile);
      if (!videoFile || videoFile.bytes !== current.totalBytes) return failAfterError(current, "package_changed", "The video file changed or is missing during the upload.");
      if (!current.sessionUri) {
        // A new session after an expired one (no byte of it kept): the automatic row's file is checked again first.
        if (!hashChecked && (await videoHashDiffers(pkg, videoFile.path))) {
          return fail(current, VIDEO_HASH_MISMATCH, "The video file no longer matches the SHA-256 in its manifest, so the upload stopped before a new session.");
        }
        // Owner msgs 3510/3511 (FO-REQ-0040 item 4): the insert is private and never carries a publish time, whatever the date; the
        // date is written last, after the thumbnail, the playlist and a passing read-back. The column stays (old rows) and is false.
        const publishAtAtInsert = false;
        const resource: InsertResource = {
          snippet: { title: pkg.title, description: pkg.description, tags: pkg.tags, categoryId: settings.categoryId, defaultLanguage: pkg.defaultLanguage, defaultAudioLanguage: pkg.defaultAudioLanguage },
          status: {
            privacyStatus: "private",
            selfDeclaredMadeForKids: settings.madeForKids,
            // BL-225 stage 3: the package's own AI flag when it has one, else the channel's.
            containsSyntheticMedia: syntheticMediaOf(pkg, settings),
            license: settings.license,
            embeddable: settings.embeddable,
          },
          // Only when the owner turned it on (independent review): with it off -- and for an approval from before the setting -- the
          // insert is exactly as before, so a YouTube that refused the part could never stop ordinary uploads.
          ...(settings.paidProductPlacement === true ? { paidProductPlacementDetails: { hasPaidProductPlacement: true } } : {}),
        };
        const { sessionUri } = await deps.gateway.begin({ accessToken: token, resource, contentLength: current.totalBytes, contentType, notifySubscribers: settings.notifySubscribers });
        // The session is stored before the first byte: a restart resumes it rather than starting another.
        if (!(await deps.store.update(current.id, "uploading", { sessionUri, storedBytes: 0, publishAtAtInsert, updatedAt: now() }))) return;
        current = { ...current, sessionUri, storedBytes: 0, publishAtAtInsert };
        stored = 0;
      }
      const deadline = now().getTime() + deps.sliceMs;
      while (stored < current.totalBytes && now().getTime() < deadline) {
        // BL-233: a hold starts between chunks only (a chunk in flight finishes at the limit); the session stays as it is.
        if (deps.bandwidth && !(await deps.bandwidth.mayStart())) break;
        const length = Math.min(deps.bandwidth ? deps.bandwidth.chunkBytes(deps.chunkBytes) : deps.chunkBytes, current.totalBytes - stored);
        const last = stored + length === current.totalBytes;
        if (!stepsOf(current).finalChunkSentAt && publishTimePassed(current)) {
          // Review should-fix 2: the video would go public the moment it is made, before its thumbnail and playlist.
          return fail(current, "publish_at_passed", "The publish time came within 15 minutes before the upload finished, so it was stopped before its last chunk: nothing was published. Approve the package again with a new date.");
        }
        if (last && !stepsOf(current).finalChunkSentAt) {
          // Stored before the last chunk goes: from now on the video may exist, so the job is never cancelled or restarted blindly.
          const stepsJson = JSON.stringify({ ...stepsOf(current), finalChunkSentAt: now().toISOString() });
          if (!(await deps.store.update(current.id, "uploading", { stepsJson, updatedAt: now() }))) return;
          current = { ...current, stepsJson };
        }
        // The lease is renewed before every chunk: a slow chunk never lets another process take the upload (re-check nit).
        if (!(await deps.store.claim(current.id, deps.runnerId, new Date(now().getTime() + LEASE_MS + 10 * 60_000), now()))) return;
        const chunk = await deps.files.readChunk(videoFile.path, stored, length);
        const pace = deps.bandwidth ? (bytes: number) => deps.bandwidth!.pace(bytes) : undefined;
        const progress = await deps.gateway.putChunk({ accessToken: token, sessionUri: current.sessionUri as string, chunk, start: stored, total: current.totalBytes, contentType, ...(pace ? { pace } : {}) });
        if ("expired" in progress) return onExpired(current, pkg, creds);
        if (progress.done) return adopt(current, pkg, progress.videoId, "uploaded");
        stored = progress.storedBytes;
        const stepsJson = JSON.stringify({ ...stepsOf(current), retries: 0 });
        if (!(await deps.store.update(current.id, "uploading", { storedBytes: stored, stepsJson, errorMessage: null, updatedAt: now() }))) return;
        current = { ...current, storedBytes: stored, stepsJson };
      }
    } catch (error) {
      await onError(current, error);
    } finally {
      // Back to a short lease after the pass (a chunk holds it 12 minutes): a restarted process resumes within LEASE_MS.
      await deps.store.claim(job.id, deps.runnerId, new Date(now().getTime() + LEASE_MS), now()).catch(() => undefined);
    }
  }

  async function processing(job: StoredPublishingUpload): Promise<void> {
    const steps = stepsOf(job);
    const since = Date.parse(steps.uploadedAt ?? job.updatedAt.toISOString());
    try {
      const creds = await deps.credentials(job);
      const state = await deps.reads.uploadState(creds.credentials, job.videoId as string);
      const status = state?.uploadStatus ?? null;
      if (status === "processed") {
        await deps.store.update(job.id, "processing", { status: "finishing", nextAttemptAt: now(), stepsJson: JSON.stringify({ ...steps, retries: 0 }), updatedAt: now() });
        return;
      }
      if (status === "rejected" || status === "failed" || status === "deleted") {
        return fail(job, `processing_${status}`, `YouTube ${status} the video: ${state?.rejectionReason ?? state?.failureReason ?? "no reason given"}`);
      }
      const elapsed = now().getTime() - since;
      // Review should-fix 3: a video YouTube no longer returns (deleted in Studio) or processing that never ends stops the wait.
      if (state === null && elapsed > VIDEO_MISSING_AFTER_MS) return fail(job, "video_missing", "YouTube no longer returns the uploaded video (deleted in Studio?).");
      if (elapsed > PROCESSING_GIVE_UP_MS) return fail(job, "processing_timeout", "YouTube was still processing the video after 24 hours.");
      await deps.store.update(job.id, "processing", { nextAttemptAt: new Date(now().getTime() + (elapsed > 30 * 60_000 ? PROCESSING_SLOW_POLL_MS : PROCESSING_POLL_MS)), updatedAt: now() });
    } catch (error) {
      // The video exists: answers that stay unknown never strand it -- it is polled again slowly until processing's own limit.
      await onError(job, error, async (message) => {
        if (now().getTime() - since > PROCESSING_GIVE_UP_MS) return fail(job, "processing_timeout", `YouTube's processing state could not be read for 24 hours: ${message}`);
        await deps.store.update(job.id, "processing", { errorMessage: message.slice(0, 2000), nextAttemptAt: new Date(now().getTime() + PROCESSING_SLOW_POLL_MS), stepsJson: JSON.stringify({ ...stepsOf(job), retries: 0 }), updatedAt: now() });
      });
    }
  }

  async function saveSteps(job: StoredPublishingUpload, steps: UploadSteps): Promise<boolean> {
    return deps.store.update(job.id, "finishing", { stepsJson: JSON.stringify({ ...steps, retries: 0 }), errorMessage: null, updatedAt: now() });
  }

  /**
   * One step after the upload, in order; each outcome is stored before the next. A failed step is noted, the others still run --
   * except the publish time. Owner msgs 3510/3511 (FO-REQ-0040 item 4): it is written last, after the thumbnail, the playlist and
   * a read-back of everything else, and only when the thumbnail is set, the playlist step did not fail and the read-back verified;
   * otherwise it is withheld and the video stays private without a date. The write is then read back on its own.
   */
  async function finishing(job: StoredPublishingUpload): Promise<void> {
    const pkg = parseJson<ApprovedPackage | null>(job.packageJson, null);
    const settings = parseJson<PublishingSettings | null>(job.settingsJson, null);
    if (!pkg || !settings || !job.videoId) return fail(job, "job_damaged", "The approved package of this upload cannot be read.");
    const steps = stepsOf(job);
    const note = (text: string) => (steps.notes = [...(steps.notes ?? []), text.slice(0, 300)]);
    const videoId = job.videoId;
    let step: "localizations" | "captions" | "thumbnail" | "playlist" | "verify" | "publishAt" | "record" | "sync" = "thumbnail";
    // Package playlists (owner TG 4858/4859): the settings playlist and the package's, each once, one per pass.
    const targets = playlistTargets(settings.playlistId, pkg.playlists);
    let currentPlaylist: PlaylistStepEntry | null = null;
    /** What the current playlist was doing when an error came: names the reason `giveUp` records. */
    let playlistPhase: "ownership" | "membership" | "insert" | "readback" = "membership";
    const settledPlaylists: PlaylistStepEntry[] = [];
    const settle = (entry: PlaylistStepEntry, result: "added" | "added_unverified" | "already_there" | "failed", reason?: PlaylistStepEntry["reason"]) => {
      entry.result = result;
      if (reason) entry.reason = reason;
      else delete entry.reason;
      delete entry.rereads;
      entry.at = now().toISOString();
      if (!(steps.playlists ??= []).includes(entry)) steps.playlists.push(entry);
      settledPlaylists.push(entry);
      // Every playlist settled: `steps.playlist` takes the settings playlist's outcome (the date rule's), and the step is over.
      const settledAll = targets.every((t) => {
        const found = steps.playlists?.find((e) => e.playlistId === t.playlistId);
        return found !== undefined && !isOpenPlaylistEntry(found);
      });
      if (settledAll) {
        const own = settings.playlistId ? steps.playlists.find((e) => e.playlistId === settings.playlistId) : undefined;
        steps.playlist = own ? settingsPlaylistOutcome(own) : "none";
      }
    };
    /** Saves the settled playlists' outcome, then audits each (per-playlist results in the row and in the audit). */
    const savePlaylists = async () => {
      const saved = await saveSteps(job, steps);
      if (!saved) return;
      for (const entry of settledPlaylists.splice(0)) {
        await deps.audit({ channelId: job.channelId, videoId, detail: { event: "publishing.upload_playlist", uploadId: job.id, video: job.video, playlistId: entry.playlistId, source: entry.source, result: entry.result, ...(entry.reason ? { reason: entry.reason } : {}) } });
      }
    };
    /** Stores the playlist marks before (and right after) an insert, the retry count kept, so a lost answer is read, not re-sent. */
    const persistPlaylists = async () => {
      const stepsJson = JSON.stringify(steps);
      if (!(await deps.store.update(job.id, "finishing", { stepsJson, updatedAt: now() }))) throw new Error("The upload row changed while its playlists were written.");
      job = { ...job, stepsJson };
    };
    const giveUp = async (message: string) => {
      if (step === "playlist" && currentPlaylist) {
        // A refused (or given-up) playlist read or write settles that playlist only; the next pass goes on with the next playlist.
        // Whether the date waits is the settings playlist's alone (`steps.playlist`).
        const entry = currentPlaylist;
        if (playlistPhase === "readback" && entry.result === "inserted" && entry.source === "settings") {
          // The settings playlist's insert answered 200: that counts (as before); only the read-back could not be made.
          settle(entry, "added_unverified");
        } else {
          const reason: PlaylistStepEntry["reason"] =
            playlistPhase === "ownership" ? "ownership_unreadable"
            : playlistPhase === "membership" ? "membership_unreadable"
            : playlistPhase === "insert" ? "write_failed"
            : entry.result === "sent_unknown" ? "unknown_outcome"
            : "read_back_unreadable";
          settle(entry, "failed", reason);
        }
        note(`playlist ${entry.playlistId}: ${message}`);
        return savePlaylists();
      }
      if (step === "publishAt" || step === "thumbnail" || step === "playlist" || step === "localizations" || step === "captions") steps[step] = "failed";
      else if (step === "verify") steps.verify = { result: "mismatch", mismatches: ["unreadable"] };
      else if (step === "record") steps.record = "failed";
      else steps.sync = "failed";
      note(`${step}: ${message}`);
      await saveSteps(job, steps);
    };
    try {
      const publishAtDue = job.publishAt !== null && steps.publishAt === undefined;
      // A row whose session began before msgs 3510/3511 with the date in the insert: the video already has it. Stored first, so the
      // read-back below checks it; nothing is written for it.
      if (publishAtDue && job.publishAtAtInsert) {
        steps.publishAt = "at_insert";
        return void (await saveSteps(job, steps));
      }
      // The writes below check the channel first, like the upload (review should-fix 1; PUBLISHING_PLAN §3).
      const creds = publishAtDue || steps.thumbnail === undefined || steps.playlist === undefined || steps.localizations === undefined || steps.captions === undefined ? await identity(job) : await deps.credentials(job);
      // BL-225 stage 3 (ADR 0051 §8): the package's translations first, onto this upload's own video; the writer reads back.
      step = "localizations";
      const translations = pkg.localizations && Object.keys(pkg.localizations).length > 0 ? pkg.localizations : null;
      // No translations (every v1 package, and a row from before this step): nothing to write -- noted, and the next step runs now.
      if (steps.localizations === undefined && !translations) steps.localizations = "none";
      if (steps.localizations === undefined && translations) {
        const set = translations;
        if (!deps.writeLocalizations) {
          steps.localizations = "failed";
          note("translations: no writer on this computer");
        } else {
          const result = await deps.writeLocalizations({
            channelId: job.channelId,
            videoId,
            localizations: set,
            expected: { tags: pkg.tags, categoryId: settings.categoryId, defaultLanguage: pkg.defaultLanguage, defaultAudioLanguage: pkg.defaultAudioLanguage },
            ...creds,
          });
          if (result.verified) steps.localizations = "verified";
          else {
            steps.localizations = "mismatch";
            note(`translations read back differently: ${result.detail}`);
          }
        }
        return void (await saveSteps(job, steps));
      }
      // BL-269 (ADR 0074 §7): the package's captions next, before the thumbnail; the writer reads back. Never an overwrite.
      step = "captions";
      if (steps.captions === undefined && !pkg.captions) steps.captions = "none";
      if (steps.captions === undefined && pkg.captions) {
        if (!deps.writeCaptions) {
          steps.captions = "failed";
          note("captions: no writer on this computer");
          return void (await saveSteps(job, steps));
        }
        let previousAttempt: UploadSteps["captionsAttempt"];
        const result = await deps.writeCaptions({
          channelId: job.channelId,
          videoId,
          video: pkg.video,
          uploadId: job.id,
          captions: pkg.captions,
          frameFallback: pkg.orientation ?? null,
          ownTracks: steps.captionsTrack ? [{ trackId: steps.captionsTrack.trackId, sha256: steps.captionsTrack.sha256 }] : [],
          // Once the track is known (a re-read of a syncing one), it is ours by id: no adoption again.
          adoptAfterAttempt: steps.captionsAttempt && !steps.captionsTrack ? { trackIdsBefore: steps.captionsAttempt.trackIdsBefore, at: steps.captionsAttempt.at } : null,
          // Saved before the insert: a lost answer is then adopted on the retry, never inserted twice (AC-CAP-27).
          onAttempt: async (trackIdsBefore) => {
            previousAttempt = steps.captionsAttempt;
            // A re-mark keeps the earlier mark's time: that attempt's insert may have been sent and its track not yet listed, and
            // adoption takes only a track updated at or after the mark (review #3).
            steps.captionsAttempt = { at: previousAttempt?.at ?? now().toISOString(), trackIdsBefore };
            // The retries in a row are kept (review #2): an insert that keeps failing after its mark must reach MAX_RETRIES and give
            // up (`failed`, date withheld), never be retried every 30 s for ever. `steps` carries the row's count as read.
            const stepsJson = JSON.stringify(steps);
            if (!(await deps.store.update(job.id, "finishing", { stepsJson, updatedAt: now() }))) throw new Error("The upload row changed while its captions were written.");
            // An error after this point is handled on the row as saved (onError reads its steps), so the mark survives a lost answer.
            job = { ...job, stepsJson };
          },
          onAttemptCleared: async () => {
            // An earlier run's mark (its insert may have been sent) is kept; only this run's unsent attempt is taken back.
            if (previousAttempt) steps.captionsAttempt = previousAttempt;
            else delete steps.captionsAttempt;
            const stepsJson = JSON.stringify(steps);
            if (await deps.store.update(job.id, "finishing", { stepsJson, updatedAt: now() })) job = { ...job, stepsJson };
          },
          ...creds,
        });
        if (result.outcome === "refused") {
          steps.captions = "refused";
          note(`captions not written (${result.code}): ${result.detail}`);
          return void (await saveSteps(job, steps));
        }
        steps.captionsTrack = { trackId: result.trackId, language: pkg.captions.language, name: result.trackName ?? pkg.captions.name, sha256: pkg.captions.sha256, at: steps.captionsTrack?.at ?? now().toISOString() };
        if (result.outcome === "pending" && (steps.captionsRereads ?? 0) < READ_BACK_RETRIES) {
          // YouTube is still processing the track: read again later (the step stays open), never decided on one read.
          const stepsJson = JSON.stringify({ ...steps, captionsRereads: (steps.captionsRereads ?? 0) + 1, retries: 0 });
          return void (await deps.store.update(job.id, "finishing", { stepsJson, nextAttemptAt: new Date(now().getTime() + READ_BACK_RETRY_DELAY_MS), updatedAt: now() }));
        }
        if (result.outcome === "verified" || result.outcome === "already_present") steps.captions = result.outcome;
        else {
          steps.captions = "mismatch";
          note(`captions read back differently: ${result.detail ?? "still processing"}`);
        }
        return void (await saveSteps(job, steps));
      }
      step = "thumbnail";
      if (steps.thumbnail === undefined) {
        const file = await deps.files.resolve(job.channelId, pkg.thumbnailFile);
        if (!file) {
          steps.thumbnail = "failed";
          note("thumbnail file missing");
        } else {
          const bytes = await deps.files.readChunk(file.path, 0, file.bytes);
          const mimeType = bytes[0] === 0x89 ? "image/png" : "image/jpeg";
          await deps.gateway.setThumbnail(creds.credentials, videoId, { mimeType, bytes });
          steps.thumbnail = "set";
        }
        return void (await saveSteps(job, steps));
      }
      step = "playlist";
      if (steps.playlist === undefined) {
        if (targets.length === 0) {
          steps.playlist = "none";
          return void (await saveSteps(job, steps));
        }
        // One playlist per pass (the identity check above runs before each write): the first one not settled yet.
        const list = (steps.playlists ??= []);
        const target = targets.find((t) => {
          const found = list.find((e) => e.playlistId === t.playlistId);
          return found === undefined || isOpenPlaylistEntry(found);
        });
        if (!target) {
          // Every playlist settled but the step not closed (a row saved between): close it now.
          const own = settings.playlistId ? list.find((e) => e.playlistId === settings.playlistId) : undefined;
          steps.playlist = own ? settingsPlaylistOutcome(own) : "none";
          return void (await saveSteps(job, steps));
        }
        let entry = list.find((e) => e.playlistId === target.playlistId);
        if (!entry) {
          const fresh: PlaylistStepEntry = { playlistId: target.playlistId, source: target.source, result: "adding", at: now().toISOString() };
          // Set before the first read: a read given up on (a 4xx, or ambiguous errors past MAX_RETRIES) settles THIS playlist
          // (`giveUp`), and the next pass goes on with the next one (independent review, blocker 1).
          currentPlaylist = fresh;
          // A package playlist must be the channel's own (read through the read gateway); unknown, foreign or uncheckable: that
          // playlist fails and is never written. The settings playlist is the owner's own choice, written as before.
          if (target.source === "package") {
            if (!deps.reads.playlistChannel) {
              settle(fresh, "failed", "ownership_unchecked");
              note(`playlist ${fresh.playlistId}: its channel cannot be checked on this computer`);
              return savePlaylists();
            }
            playlistPhase = "ownership";
            const owner = await deps.reads.playlistChannel(creds.credentials, fresh.playlistId);
            if (owner === null || owner !== job.channelId) {
              settle(fresh, "failed", owner === null ? "not_found" : "other_channel");
              note(`playlist ${fresh.playlistId}: ${owner === null ? "not found on YouTube" : "not a playlist of this channel"} -- not added`);
              return savePlaylists();
            }
          }
          playlistPhase = "membership";
          if (await deps.reads.playlistHasVideo(creds.credentials, fresh.playlistId, videoId)) {
            settle(fresh, "already_there");
            return savePlaylists();
          }
          list.push(fresh);
          entry = fresh;
        } else {
          currentPlaylist = entry;
          // `adding` (stored before an insert that never answered for sure -- a crash, a pause before sending): read before sending.
          if (entry.result === "adding") {
            playlistPhase = "membership";
            if (await deps.reads.playlistHasVideo(creds.credentials, entry.playlistId, videoId)) {
              settle(entry, "added");
              return savePlaylists();
            }
          }
        }
        if (entry.result === "adding") {
          await persistPlaylists();
          playlistPhase = "insert";
          try {
            await deps.gateway.addToPlaylist(creds.credentials, videoId, entry.playlistId);
          } catch (error) {
            // An ambiguous answer (a timeout, a 5xx, a dropped connection) may have made the item: from now on it is only read,
            // never sent again (a playlist can hold a video twice) -- independent review, should-fix 2.
            if (classifyUploadError(error, now(), deps.nextQuotaReset).kind === "retry") {
              entry.result = "sent_unknown";
              await persistPlaylists().catch(() => undefined);
            }
            throw error;
          }
          entry.result = "inserted";
          await persistPlaylists();
        }
        // Read back (`inserted`: YouTube answered 200; `sent_unknown`: the answer was lost). A read that does not show it yet is
        // read again READ_BACK_RETRIES times, READ_BACK_RETRY_DELAY_MS apart -- never inserted again. Still unseen: a package
        // playlist fails (`read_back_missing`, or `unknown_outcome` after a lost answer); the settings playlist after a 200 is
        // `added_unverified` (a note -- the 200 counts, as before; coordinator's decision, AGENTS.md §D).
        playlistPhase = "readback";
        if (await deps.reads.playlistHasVideo(creds.credentials, entry.playlistId, videoId)) settle(entry, "added");
        else if ((entry.rereads ?? 0) < READ_BACK_RETRIES) {
          entry.rereads = (entry.rereads ?? 0) + 1;
          const stepsJson = JSON.stringify({ ...steps, retries: 0 });
          return void (await deps.store.update(job.id, "finishing", { stepsJson, nextAttemptAt: new Date(now().getTime() + READ_BACK_RETRY_DELAY_MS), updatedAt: now() }));
        } else if (entry.result === "sent_unknown") {
          settle(entry, "failed", "unknown_outcome");
          note(`playlist ${entry.playlistId}: the insert's answer was lost and the video was not in it when read back -- not sent again`);
        } else if (entry.source === "settings") {
          settle(entry, "added_unverified");
          note(`playlist ${entry.playlistId}: YouTube accepted the insert but the read-back did not show the video yet`);
        } else {
          settle(entry, "failed", "read_back_missing");
          note(`playlist ${entry.playlistId}: the video was not in it when read back`);
        }
        return savePlaylists();
      }
      step = "verify";
      if (steps.verify === undefined) {
        const after = await deps.reads.snapshot({ channelId: job.channelId, videoId, ...creds });
        const publishAt = steps.publishAt === "at_insert" || steps.publishAt === "set" ? job.publishAt : null;
        const mismatches = readBackMismatches(after, pkg, settings, publishAt, now().getTime());
        // «Прямая реклама» is not in the snapshot; the upload state read shows it. Checked only when it was sent: YouTube must say
        // true (not returned, or false, is a mismatch the owner sees). The same read carries `contentDetails.hasCustomThumbnail`
        // (independent review): after a set thumbnail, false is a mismatch; not returned (null) leaves thumbnails.set's 200 as the
        // evidence. Read only when one of them is to be checked.
        if (settings.paidProductPlacement === true || steps.thumbnail === "set") {
          const state = await deps.reads.uploadState(creds.credentials, videoId);
          if (settings.paidProductPlacement === true && state?.hasPaidProductPlacement !== true) mismatches.push("paidProductPlacement");
          if (steps.thumbnail === "set" && state?.hasCustomThumbnail === false) mismatches.push("thumbnail");
        }
        if (mismatches.length > 0 && (steps.verifyRereads ?? 0) < READ_BACK_RETRIES) {
          // Read again later, never decided on one read (independent review): the job waits, the step stays open.
          const stepsJson = JSON.stringify({ ...steps, verifyRereads: (steps.verifyRereads ?? 0) + 1, retries: 0 });
          return void (await deps.store.update(job.id, "finishing", { stepsJson, nextAttemptAt: new Date(now().getTime() + READ_BACK_RETRY_DELAY_MS), updatedAt: now() }));
        }
        steps.verify = { result: mismatches.length === 0 ? "verified" : "mismatch", mismatches };
        return void (await saveSteps(job, steps));
      }
      step = "publishAt";
      // Review #1: the plan's word right before the date -- a veto or (on an automatic row, whose date came from the approval) a slot
      // no longer approved withholds it; an approval with another time replaces it.
      let publishAtNow = job.publishAt;
      let slotWithheld: string | null = null;
      if (job.publishAt !== null && steps.publishAt === undefined && job.slotId && deps.slotDecision) {
        const decision = await deps.slotDecision(job.channelId, job.slotId);
        if (decision?.kind === "vetoed") slotWithheld = "the slot was vetoed";
        // BL-242 (ADR 0062 §3): the approval must name this upload's manifest (and video); one of another package is not this one's.
        else if (decision?.kind === "approved" && approvalNamesUpload(decision, { manifestSha256: job.manifestSha256, videoId, media: mediaOfPackageJson(job.packageJson) })) publishAtNow = new Date(decision.publishAt).toISOString();
        // BL-239 review #1: a Producer row's date also came only from the slot's approval (ADR 0059 §4).
        else if (job.automatic || job.queuedBy === "producer") slotWithheld = decision?.kind === "approved" ? "the slot's approval names another package" : "the slot is no longer approved";
      }
      if (publishAtNow !== job.publishAt && publishAtNow !== null) {
        if (!(await deps.store.update(job.id, "finishing", { publishAt: publishAtNow, updatedAt: now() }))) return;
        job = { ...job, publishAt: publishAtNow };
      }
      if (slotWithheld && job.publishAt !== null && steps.publishAt === undefined) {
        steps.publishAt = "withheld";
        note(`publish time not set (${slotWithheld}): the video stays private without a date`);
        return void (await saveSteps(job, steps));
      }
      if (job.publishAt !== null && steps.publishAt === undefined) {
        const failedBefore = [
          // BL-225 stage 3: a package's translations must be on the video, read back, before it gets a date.
          steps.localizations === undefined || steps.localizations === "none" || steps.localizations === "verified" ? null : "translations",
          // BL-269 (ADR 0074 §7, R3): the package's captions on the video, read back, before it gets a date.
          captionsPassed(steps) ? null : "captions",
          steps.thumbnail === "set" ? null : "thumbnail",
          steps.playlist === "failed" ? "playlist" : null,
          steps.verify.result === "verified" ? null : "read-back",
        ].filter(
          (name): name is string => name !== null
        );
        if (failedBefore.length > 0) {
          steps.publishAt = "withheld";
          note(`publish time not set (${failedBefore.join(", ")} failed): the video stays private without a date`);
        } else if (Date.parse(job.publishAt) - now().getTime() <= PUBLISH_AT_MARGIN_MS) {
          steps.publishAt = "skipped_too_soon";
        } else {
          // A write whose answer was lost and is asked again: the date may already be there, and is not written twice.
          const before = await deps.reads.snapshot({ channelId: job.channelId, videoId, ...creds });
          if (!(before.privacyStatus === "private" && sameInstant(before.publishAt, job.publishAt))) {
            await deps.setPublishAt({ channelId: job.channelId, videoId, publishAt: job.publishAt, containsSyntheticMedia: syntheticMediaOf(pkg, settings), ...creds });
          }
          // The date itself, read back: private with exactly this time, or the step failed (the video is not marked scheduled).
          const after = await deps.reads.snapshot({ channelId: job.channelId, videoId, ...creds });
          if (after.privacyStatus === "private" && sameInstant(after.publishAt, job.publishAt)) steps.publishAt = "set";
          else {
            steps.publishAt = "failed";
            note(`publishAt: read back as ${after.publishAt ?? "none"} (${after.privacyStatus ?? "no privacy status"})`);
          }
        }
        return void (await saveSteps(job, steps));
      }
      step = "record";
      if (steps.record === undefined) {
        try {
          // Review #5: the record is rewritten whole -- a caption track the other computer added meanwhile is kept.
          const ownCaption =
            steps.captionsTrack && (steps.captions === "verified" || steps.captions === "already_present" || steps.captions === "mismatch")
              ? { ...steps.captionsTrack, by: "upload", verified: steps.captions !== "mismatch" }
              : null;
          const existingCaptions = deps.files.readRecordCaptions ? await deps.files.readRecordCaptions(job.channelId, recordPath(pkg)).catch(() => []) : [];
          const captions = mergeRecordCaptions(existingCaptions, ownCaption);
          await deps.files.writeRecord(job.channelId, recordPath(pkg), {
            schema: "yt-release-upload/1",
            channelId: job.channelId,
            video: pkg.video,
            videoId,
            publishAt: steps.publishAt === "at_insert" || steps.publishAt === "set" ? job.publishAt : null,
            uploadedAt: steps.uploadedAt ?? now().toISOString(),
            device: await deps.device(),
            result: steps.verify.result,
            mismatches: steps.verify.mismatches,
            // BL-269 (ADR 0074 §9, the Operator's request): the mp4's identity, and the caption track this upload holds as its own.
            ...mediaIdentityOf(pkg),
            ...(captions.length > 0 ? { captions } : {}),
          });
          steps.record = "written";
        } catch (error) {
          steps.record = "failed";
          note(`upload record not written: ${errorInfo(error).message}`);
        }
        if (deps.costFile) {
          try {
            await deps.costFile({ channelId: job.channelId, video: pkg.video, folder: pkg.manifestPath.slice(0, pkg.manifestPath.lastIndexOf("/")) });
            steps.cost = "written";
          } catch (error) {
            steps.cost = "failed";
            note(`${pkg.video}_cost.json not written: ${errorInfo(error).message}`);
          }
        }
        return void (await saveSteps(job, steps));
      }
      step = "sync";
      if (steps.sync === undefined) {
        try {
          await deps.syncChannel({ channelId: job.channelId, ...creds });
          steps.sync = "synced";
        } catch (error) {
          steps.sync = "failed";
          note(`sync after the upload failed: ${errorInfo(error).message}`);
        }
      }
      const problem = steps.verify.result === "mismatch" || steps.localizations === "mismatch" || steps.captions === "mismatch" ? "verify_mismatch" : [steps.publishAt, steps.thumbnail, steps.playlist, steps.record, steps.localizations, steps.captions].includes("failed") || steps.captions === "refused" || (steps.playlists ?? []).some((entry) => entry.result === "failed") ? "step_failed" : steps.publishAt === "skipped_too_soon" ? "publish_at_too_soon" : null;
      if (await deps.store.update(job.id, "finishing", { status: "done", stepsJson: JSON.stringify(steps), errorCode: problem, finishedAt: now(), updatedAt: now() })) {
        await deps.audit({ channelId: job.channelId, videoId, detail: { event: "publishing.upload_done", uploadId: job.id, video: job.video, steps } });
      }
    } catch (error) {
      // A refused write does not undo the upload: it is noted and the next step runs; a pause waits; an unknown answer is asked
      // again a bounded number of times.
      await onError(job, error, giveUp);
    }
  }

  /** A paused job whose reason is gone goes back to the step it was paused at. */
  async function resumePaused(jobs: StoredPublishingUpload[]): Promise<void> {
    const at = now().getTime();
    let liveWrites: boolean | null = null;
    for (const job of jobs) {
      if (job.status !== "paused" || !job.resumeStatus) continue;
      const due = job.pausedReason === "live_writes_off" ? (liveWrites ??= await deps.liveWritesEnabled()) : job.pausedUntil !== null && job.pausedUntil.getTime() <= at;
      if (!due) continue;
      await deps.store.update(job.id, "paused", { status: job.resumeStatus as StoredPublishingUpload["status"], resumeStatus: null, pausedReason: null, pausedUntil: null, nextAttemptAt: now(), updatedAt: now() });
    }
  }

  /** This runner's lease on a row for the pass; a row another process works on is left alone (review should-fix 6). */
  const claim = (job: StoredPublishingUpload) => deps.store.claim(job.id, deps.runnerId, new Date(now().getTime() + LEASE_MS), now());

  return {
    /**
     * One pass: resume what can resume, advance one sent upload by one step, then keep one upload's bytes flowing for a slice.
     * A quota pause holds every queued upload back (the quota is the project's); an upload-cap pause holds that channel's.
     */
    async tick(): Promise<void> {
      await resumePaused(await deps.store.listActive());
      const jobs = (await deps.store.listActive()).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      const at = now().getTime();
      const due = (job: StoredPublishingUpload) => job.nextAttemptAt === null || job.nextAttemptAt.getTime() <= at;
      const afterUpload = jobs.find((job) => (job.status === "processing" || job.status === "finishing") && due(job));
      if (afterUpload && (await claim(afterUpload))) await (afterUpload.status === "processing" ? processing(afterUpload) : finishing(afterUpload));
      const pausedFor = (reason: string) => jobs.filter((job) => job.status === "paused" && job.pausedReason === reason);
      const quotaHeld = pausedFor("quota_exceeded").length > 0;
      const capHeld = new Set(pausedFor("upload_limit").map((job) => job.channelId));
      const liveWritesHeld = pausedFor("live_writes_off").some((job) => job.resumeStatus === "uploading");
      const sending = jobs.find((job) => job.status === "uploading");
      // BL-239 (ADR 0059): the queued rows start in the queue's order (`queueRank`, set by the owner's and the Producer's moves);
      // the order only picks the next start -- a row being sent always goes on first (`sending ??`), never overtaken.
      const queued = jobs.filter((job) => job.status === "queued").sort(compareQueueOrder);
      const next = sending ?? (quotaHeld || liveWritesHeld ? undefined : queued.find((job) => !capHeld.has(job.channelId) && due(job)));
      if (next && due(next) && (await claim(next))) await upload(next);
    },
    /** Whether an upload is being sent or finished now (the idle watcher keeps the session while it is). */
    async isBusy(): Promise<boolean> {
      return (await deps.store.listActive()).some((job) => job.status === "uploading" || job.status === "processing" || job.status === "finishing");
    },
  };
}

/** BL-239 (ADR 0059): the order of the queued rows -- their place, then the older first, then the id (always one order). */
export function compareQueueOrder(a: Pick<StoredPublishingUpload, "queueRank" | "createdAt" | "id">, b: Pick<StoredPublishingUpload, "queueRank" | "createdAt" | "id">): number {
  return a.queueRank - b.queueRank || a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * Whether an upload can still be cancelled or stopped (BL-244, ADR 0064; review B2 before it): only while nothing of it can be on
 * YouTube -- no video id, its last chunk never marked, and once it started sending, bytes still to send: queued, being sent
 * (`uploading`), or paused while queued or sending. Once the last chunk is marked the video may exist (an answer can be lost), so
 * it is finished instead. The store's `stopPublishingUploadBeforeYoutube` checks the same in its one statement.
 */
export function isCancellable(row: Pick<StoredPublishingUpload, "status" | "resumeStatus" | "videoId" | "storedBytes" | "totalBytes" | "stepsJson">): boolean {
  if (row.videoId !== null) return false;
  if (row.status === "queued") return true;
  const sendable = row.storedBytes < row.totalBytes && !stepsOf(row).finalChunkSentAt;
  if (row.status === "uploading") return sendable;
  return row.status === "paused" && (row.resumeStatus === "queued" || row.resumeStatus === "uploading") && sendable;
}

/** BL-244: whether a cancellable row had started sending -- its cancel is a stop («Остановить загрузку», `publishing.upload_stopped`). */
export function isSending(row: Pick<StoredPublishingUpload, "status" | "resumeStatus">): boolean {
  return row.status === "uploading" || (row.status === "paused" && row.resumeStatus === "uploading");
}

/** Whether the upload's date is on the video (written, or in an old row's insert) -- not merely planned (independent review). */
export function isPublishAtSet(row: Pick<StoredPublishingUpload, "stepsJson">): boolean {
  const value = stepsOf(row).publishAt;
  return value === "set" || value === "at_insert";
}

/** BL-209 review L5: an automatic upload whose video no longer matched its manifest's SHA-256 before a session started. */
export const VIDEO_HASH_MISMATCH = "video_hash_mismatch";

/** The owner looked in Studio and found no video: the `unknown_outcome` row stops holding its package (re-check 1). */
export const UNKNOWN_OUTCOME_RELEASED = "unknown_outcome_released";

/**
 * A row that holds its package: under way, done, one whose video exists whatever became of the job (review B1), or one whose
 * outcome is unknown (its last chunk went) until the owner releases it after looking in Studio (re-check 1).
 */
export function holdsPackage(row: Pick<StoredPublishingUpload, "status" | "videoId" | "errorCode">): boolean {
  return (ACTIVE as readonly string[]).includes(row.status) || row.status === "done" || row.videoId !== null || row.errorCode === "unknown_outcome";
}

/**
 * BL-243: whether an upload row holds its weekly-plan slot -- as `holdsPackage`, except a finished row (done or failed) whose
 * video the channel sync found removed on YouTube: that frees the slot once `removedMarkFreesSlot` says so (review round 8: the
 * latest completed removed check, `checkedAt`, at least 24 h after the row's upload by `uploadTimeOf`; no upload time: freed). Its
 * video NUMBER stays held (`holdsPackage`). `removedVideoIds`: the videos marked removed now.
 */
export function holdsSlot(row: Pick<StoredPublishingUpload, "status" | "videoId" | "errorCode" | "stepsJson">, removedVideoIds: ReadonlySet<string>, checkedAt: string | Date | null): boolean {
  if (!holdsPackage(row)) return false;
  const finished = !(ACTIVE as readonly string[]).includes(row.status);
  if (!finished || row.videoId === null || !removedVideoIds.has(row.videoId)) return true;
  return !removedMarkFreesSlot({ uploadedAt: uploadTimeOf(null, row), checkedAt });
}

export type UploadRunner = ReturnType<typeof createUploadRunner>;
export const ACTIVE_UPLOAD_STATUSES = ACTIVE;
