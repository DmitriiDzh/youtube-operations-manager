import { existsOnChannelOf, VIDEO_DELETED_ON_YOUTUBE } from "@/lib/shared-video-presence";
import { parseUploadRecord, stripBom, VIDEOS_FOLDER, videoNumberOfFolder, walkVideosFolder, type DirEntry } from "@/lib/workspace-videos";
import { compareVideoCodes } from "@/lib/shared-video-code";
import { packagingDifferences, type PackagingField } from "./package-text";
import { CAPTIONS_MAX_BYTES, checkCaptionFile } from "@/lib/video-captions/caption-file";
import {
  imageKindOf,
  packageChecks,
  parseReleasePackage,
  RELEASE_PACKAGE_FILE_PATTERN,
  youtubeRecordFileName,
  type CaptionFacts,
  type ChannelExpectations,
  type PackageProblem,
  type ReleasePackage,
} from "./packages";

// BL-182 stage 2 (PUBLISHING_PLAN.md §2 stage 2 items 1 and 3; FO-REQ-0023 §6 question 1, "the scan"): the channel's release
// packages, found under `<workspace>/04 Videos/`, each checked again and given its state. Read-only: nothing on disk is changed.

export { VIDEOS_FOLDER };
export type { DirEntry };
/** A manifest is a few kilobytes; anything far larger is not one. */
const MANIFEST_MAX_BYTES = 1024 * 1024;

/** A path the preview may serve: an image (by name) under `04 Videos/`, relative, with no `..`; the content is checked too. */
export function isPackageThumbnailPath(relativePath: string): boolean {
  const parts = relativePath.split("/");
  return relativePath.startsWith(`${VIDEOS_FOLDER}/`) && /\.(jpe?g|png)$/i.test(relativePath) && !relativePath.includes("\\") && parts.every((part) => part !== "" && part !== "." && part !== "..");
}

/**
 * BL-243: `uploaded_unknown` -- the upload record names a video the synced copy does not have (uploaded after the last sync): not a
 * confirmation it exists. `deleted_on_youtube` -- the copy has it with the sync's removed mark (`videos.removed_on_youtube_at`).
 */
export type PackageState = "not_ready" | "ready" | "uploaded_private" | "scheduled" | "published" | "uploaded_unknown" | "deleted_on_youtube";

export type ScannedPackage = {
  /** The manifest, relative to the workspace (`/` between folders). */
  manifestPath: string;
  folder: string;
  video: string | null;
  title: string | null;
  plannedPublishDate: string | null;
  thumbnailPath: string | null;
  /** BL-225 stage 2: a v2 package's test thumbnails found on disk (relative to the workspace), for the owner's Test & Compare. */
  testThumbnailPaths?: string[];
  sizeBytes: number | null;
  durationSeconds: number | null;
  /**
   * BL-259 (owner msg 4397): the video's frame -- vertical (taller than wide: a Short) or horizontal -- from ffprobe on this
   * computer, else as last read here (the mp4 may be deleted after upload); null when never known.
   */
  orientation?: "vertical" | "horizontal" | null;
  state: PackageState;
  problems: PackageProblem[];
  /**
   * BL-265 (ADR 0072 §3): what the checks found that YouTube still accepts (chapters, test thumbnails) -- shown, never blocking. Empty
   * once uploaded (the problems are too).
   */
  warnings?: PackageProblem[];
  /** From `Vn_youtube.json`, once uploaded. BL-243: `removedAt` (ISO) when the sync found the video removed on YouTube. */
  youtube: { videoId: string; privacyStatus: string | null; publishAt: string | null; removedAt?: string | null; uploadedAt?: string | null; linked?: true } | null;
  /**
   * BL-243: the uploaded video is in the synced copy, not removed, as of a completed removed check (true), removed on YouTube (false), or
   * unknown -- no upload record, or a video id the copy does not have (null).
   */
  existsOnChannel: boolean | null;
  /**
   * BL-243: when a channel sync last completed its removed-on-YouTube check (ISO; `channels.removed_check_at`), what
   * `existsOnChannel` stands on; null: never (then no video is "on the channel" -- true needs it).
   */
  checkedAt: string | null;
  /**
   * BL-265 (ADR 0072 §7, MEDIA_GATE_PLAN.md §3.1 "Entry point"): for an uploaded package whose video is in the synced copy, the
   * default-language fields whose text differs between the manifest NOW and the copy (title, description; tags are not synced) by the
   * one comparison rule -- the «Упаковка отличается от YouTube» badge. [] when they match; null when unknown (not uploaded, or the
   * video is not in the copy). The packaging fix itself compares all three fields with a fresh read.
   */
  youtubeTextsDiffer?: PackagingField[] | null;
  /** The parsed manifest, for the approval screen (null when it is not a valid one). */
  pkg: ReleasePackage | null;
  /** The manifest file's SHA-256: an approval names it, so a package changed after the owner saw it is refused. */
  manifestSha256: string | null;
};

export type PackageScanResult =
  | { status: "no_workspace" }
  | { status: "workspace_unavailable"; reason: string }
  | {
      status: "ok";
      packages: ScannedPackage[];
    };

export { CLOSED_OWNER_REVIEW_GATE, type OwnerReviewGate } from "./owner-review-gate";
import { CLOSED_OWNER_REVIEW_GATE, type OwnerReviewGate } from "./owner-review-gate";

export type PackageScanDeps = {
  /** The channel's workspace path on this computer, or null when not set (`channel-workspaces`). */
  workspace(channelId: string): Promise<string | null>;
  /** A directory's entries by `lstat`: a symlink is "other", so the walk never leaves the workspace through one. [] when missing. */
  listDir(absolutePath: string): Promise<DirEntry[]>;
  /** The workspace rule (`workspace-exchange.resolveWorkspaceFile`): a regular file whose real path is inside the workspace. */
  resolveFile(workspace: string, relativePath: string): Promise<{ path: string; bytes: number } | null>;
  readText(absolutePath: string, maxBytes: number): Promise<string>;
  readHead(absolutePath: string, bytes: number): Promise<Uint8Array>;
  sha256(absolutePath: string): Promise<string>;
  /** ffprobe's duration in seconds; null when the file cannot be read as a video; "no_ffprobe" when ffprobe is not installed. */
  probeDuration(absolutePath: string, bytes: number): Promise<number | null | "no_ffprobe">;
  /** BL-259: the video stream's width and height (ffprobe, same cache as the duration); null when unknown. Absent: not read. */
  probeFrame?(absolutePath: string, bytes: number): Promise<{ width: number; height: number } | null>;
  /** BL-259: the frames last read on this computer, by video number, and remembering a new one. Absent: no memo. */
  orientations?: { get(channelId: string): Promise<Record<string, "vertical" | "horizontal">>; remember(channelId: string, video: string, orientation: "vertical" | "horizontal"): Promise<void> };
  channel(channelId: string): Promise<ChannelExpectations>;
  /**
   * The channel's synced videos (the local copy). BL-243: `publishedAt` -- YouTube's `snippet.publishedAt` as synced; a video is
   * "on the channel" only when it is not later than the completed removed check (else that check may not have seen it).
   */
  videos(channelId: string): Promise<Array<{ videoId: string; title: string; description?: string; privacyStatus: string; publishAt: string | null; publishedAt?: string }>>;
  /** BL-243: the copy's videos a sync found removed on YouTube, with when (ISO). Absent: none known. */
  removedVideos?(channelId: string): Promise<Array<{ videoId: string; removedAt: string }>>;
  /** BL-243: when a channel sync last completed the removed check (ISO), or null when never. Absent: null. */
  videosCheckedAt?(channelId: string): Promise<string | null>;
  /** Whether `workspace` is usable now (`local-path-validation`, re-run at use time). */
  validateWorkspace(workspace: string): Promise<{ ok: true } | { ok: false; reason: string }>;
  join(...parts: string[]): string;
  clock: { now(): Date };
  /** BL-257 (ADR 0070): the channel's owner-review gate, read once per scan. Absent: no gate (the scan is exactly as before). */
  ownerReview?(channelId: string): Promise<OwnerReviewGate>;
};

/** `04 Videos/<MM Month>/<MMDD Vn>/Vn_release.json` (the shared `workspace-videos` walk). */
function findManifests(deps: PackageScanDeps, workspace: string): Promise<string[]> {
  return walkVideosFolder(deps, workspace, (name) => RELEASE_PACKAGE_FILE_PATTERN.test(name));
}

function stateOf(record: { videoId: string } | null, video: { privacyStatus: string; publishAt: string | null } | undefined, removedAt: string | undefined, problems: PackageProblem[], nowMs: number): PackageState {
  if (record) {
    if (removedAt !== undefined) return "deleted_on_youtube";
    if (!video) return "uploaded_unknown";
    if (video.privacyStatus !== "private") return "published";
    const at = video.publishAt ? Date.parse(video.publishAt) : NaN;
    return Number.isFinite(at) && at > nowMs ? "scheduled" : "uploaded_private";
  }
  return problems.length > 0 ? "not_ready" : "ready";
}

/**
 * Review #5 (BL-225): packages naming the same weekly-plan slot. While none of them is uploaded, each is not ready
 * (`slot_duplicate`: the Operator fixes the slot ids); once one is uploaded, every other one is (`slot_taken`). BL-243: a package
 * whose video was deleted on YouTube holds no slot and is never marked -- the others are judged as if it were not there. Pure.
 */
export function markSharedSlots(packages: ScannedPackage[]): ScannedPackage[] {
  const bySlot = new Map<string, ScannedPackage[]>();
  for (const p of packages) {
    if (p.state === "deleted_on_youtube") continue;
    const slotId = p.pkg?.slotId;
    if (slotId) bySlot.set(slotId, [...(bySlot.get(slotId) ?? []), p]);
  }
  const marks = new Map<ScannedPackage, string>();
  for (const group of bySlot.values()) {
    if (group.length < 2) continue;
    const uploaded = group.some((p) => p.youtube !== null);
    for (const p of group) if (p.youtube === null) marks.set(p, uploaded ? "slot_taken" : "slot_duplicate");
  }
  return packages.map((p) => {
    const code = marks.get(p);
    if (!code) return p;
    return { ...p, state: "not_ready" as const, problems: [...p.problems, { code, params: { slotId: p.pkg?.slotId ?? "" } }] };
  });
}

export function createPackageScan(deps: PackageScanDeps) {
  async function readJson(path: string): Promise<unknown> {
    // The factory's text files carry a BOM; JSON.parse does not accept one.
    return JSON.parse(stripBom(await deps.readText(path, MANIFEST_MAX_BYTES)));
  }

  type Copy = {
    videos: Awaited<ReturnType<PackageScanDeps["videos"]>>;
    removed: Map<string, string>;
    checkedAt: string | null;
    review: OwnerReviewGate | null;
    /** BL-259: the frames last read on this computer, by video number. */
    orientations: Record<string, "vertical" | "horizontal">;
    channelId: string;
  };

  async function scanOne(workspace: string, manifestPath: string, channel: ChannelExpectations, copy: Copy): Promise<ScannedPackage | null> {
    const { videos } = copy;
    const manifest = await deps.resolveFile(workspace, manifestPath);
    if (!manifest) return null;
    const folder = manifestPath.slice(0, manifestPath.lastIndexOf("/"));
    const base: ScannedPackage = {
      manifestPath,
      folder,
      video: null,
      title: null,
      plannedPublishDate: null,
      thumbnailPath: null,
      testThumbnailPaths: [],
      sizeBytes: null,
      durationSeconds: null,
      state: "not_ready",
      problems: [],
      warnings: [],
      youtube: null,
      existsOnChannel: null,
      checkedAt: copy.checkedAt,
      pkg: null,
      manifestSha256: await deps.sha256(manifest.path).catch(() => null),
    };
    let raw: unknown;
    try {
      raw = await readJson(manifest.path);
    } catch {
      return { ...base, problems: [{ code: "invalid_json" }] };
    }
    const parsed = parseReleasePackage(raw);
    if (!parsed.pkg) return { ...base, problems: parsed.problems };
    const pkg = parsed.pkg;
    // BL-263 (plan §2 row 5, AC-SC-03): an S package's `video` must be the code its folder and file are named after (`S14` in a
    // folder of `S15` is not uploaded). Checked only when an S code is involved, so every V package scans exactly as before.
    const fileCode = manifestPath.slice(manifestPath.lastIndexOf("/") + 1).replace(/_release\.json$/, "");
    const expectedCode = videoNumberOfFolder(folder.slice(folder.lastIndexOf("/") + 1)) ?? fileCode;
    if ((pkg.video.startsWith("S") || expectedCode.startsWith("S") || fileCode.startsWith("S")) && (pkg.video !== expectedCode || pkg.video !== fileCode)) {
      return { ...base, problems: [{ code: "field_invalid", params: { field: "video" } }] };
    }

    const videoFile = await deps.resolveFile(workspace, `${folder}/${pkg.files.video}`);
    const probed = videoFile ? await deps.probeDuration(videoFile.path, videoFile.bytes) : null;
    const durationSeconds = typeof probed === "number" ? probed : null;
    // BL-259: taller than wide is vertical (a Short); a square or wider frame is horizontal. Read now, else as last read here.
    const frame = videoFile && deps.probeFrame ? await deps.probeFrame(videoFile.path, videoFile.bytes).catch(() => null) : null;
    const probedOrientation = frame && frame.width > 0 && frame.height > 0 ? (frame.height > frame.width ? ("vertical" as const) : ("horizontal" as const)) : null;
    if (probedOrientation && copy.orientations[pkg.video] !== probedOrientation && deps.orientations) {
      await deps.orientations.remember(copy.channelId, pkg.video, probedOrientation).catch(() => undefined);
    }
    const orientation = probedOrientation ?? copy.orientations[pkg.video] ?? null;
    const thumbnailFile = await deps.resolveFile(workspace, `${folder}/${pkg.files.thumbnail}`);
    const thumbnailKind = thumbnailFile ? imageKindOf(await deps.readHead(thumbnailFile.path, 8)) : null;
    // BL-225 stage 2: every test thumbnail of a v2 package gets the default's checks (exists, JPEG/PNG by content, 2 MB).
    const testThumbnails = [];
    for (const test of (pkg.thumbnails ?? []).filter((t) => t.role === "test")) {
      const file = await deps.resolveFile(workspace, `${folder}/${test.file}`);
      testThumbnails.push({ file: test.file, exists: file !== null, sizeBytes: file?.bytes ?? null, kind: file ? imageKindOf(await deps.readHead(file.path, 8)) : null });
    }
    // BL-269 (VIDEO_CAPTIONS_PLAN.md §3.1): each caption file -- found by the workspace rule, at most CAPTIONS_MAX_BYTES read, its
    // SHA-256 and the format check of those bytes (the duration as probed here, else the manifest's).
    const captionFacts: CaptionFacts[] = [];
    for (const caption of pkg.captions ?? []) {
      const file = await deps.resolveFile(workspace, `${folder}/${caption.file}`);
      if (!file || file.bytes === 0 || file.bytes > CAPTIONS_MAX_BYTES) {
        captionFacts.push({ file: caption.file, exists: file !== null, sizeBytes: file?.bytes ?? null, sha256: null, check: null });
        continue;
      }
      const bytes = await deps.readHead(file.path, file.bytes).catch(() => null);
      captionFacts.push({
        file: caption.file,
        exists: true,
        sizeBytes: file.bytes,
        sha256: await deps.sha256(file.path).catch(() => null),
        check: bytes ? checkCaptionFile(bytes, caption.file, durationSeconds ?? pkg.durationSeconds) : null,
      });
    }
    const recordFile = await deps.resolveFile(workspace, `${folder}/${youtubeRecordFileName(pkg.video)}`);
    let record: { videoId: string; uploadedAt?: string; linked?: true } | null = null;
    if (recordFile) {
      record = await deps.readText(recordFile.path, MANIFEST_MAX_BYTES).then(parseUploadRecord, () => null);
    }
    // BL-243: when the record says the upload happened, so the newest of two deleted uploads speaks for a slot.
    const uploadedAt = record?.uploadedAt ?? null;
    const sameTitle = videos.find((video) => video.title === pkg.title);
    const { problems, warnings } = packageChecks(
      pkg,
      {
        video: { exists: videoFile !== null, sizeBytes: videoFile?.bytes ?? null, durationSeconds, probeFailed: videoFile !== null && probed === null, noProbe: probed === "no_ffprobe" },
        thumbnail: { exists: thumbnailFile !== null, sizeBytes: thumbnailFile?.bytes ?? null, kind: thumbnailKind },
        testThumbnails,
        youtubeRecordExists: recordFile !== null,
        sameTitleVideoId: sameTitle?.videoId ?? null,
        captions: captionFacts,
        orientation,
      },
      channel
    );
    if (recordFile && !record) problems.push({ code: "youtube_record_invalid" });
    // BL-257 (ADR 0070 §2-§3), BL-265 (ADR 0072 §1): a channel that reviews its final packages -- a package not uploaded, with no other
    // problem, is ready only once the owner approved its MEDIA (the manifest's mp4 sha256 + size under this video code). Nothing is
    // hashed here: the owner's approval hashed the mp4, and the runner hashes it again before the first byte.
    if (copy.review?.required && !recordFile && problems.length === 0) {
      // BL-281 (ADR 0078 §1): with the manifest's raw `reviewChanges`, so the hold ahead of the owner reads the agent's entries.
      const reviewProblem = copy.review.problemOf({ manifestSha256: base.manifestSha256, video: pkg.video, videoSha256: pkg.sha256 ?? null, videoSizeBytes: pkg.sizeBytes, reviewChanges: pkg.reviewChanges });
      if (reviewProblem) problems.push(reviewProblem);
    }
    const uploaded = record ? videos.find((video) => video.videoId === record.videoId) : undefined;
    // BL-243: the sync's removed mark wins (the stale row's privacy and date say nothing any more).
    const removedAt = record ? copy.removed.get(record.videoId) : undefined;
    const state = stateOf(record, uploaded, removedAt, problems, deps.clock.now().getTime());
    return {
      ...base,
      video: pkg.video,
      title: pkg.title,
      plannedPublishDate: pkg.plannedPublishDate,
      thumbnailPath: thumbnailFile ? `${folder}/${pkg.files.thumbnail}` : null,
      testThumbnailPaths: testThumbnails.filter((t) => t.exists).map((t) => `${folder}/${t.file}`),
      sizeBytes: pkg.sizeBytes,
      durationSeconds: pkg.durationSeconds,
      orientation,
      state,
      problems: state === "deleted_on_youtube" ? [{ code: VIDEO_DELETED_ON_YOUTUBE }] : record ? [] : problems,
      warnings: record ? [] : warnings,
      youtube: record
        ? removedAt !== undefined
          ? { videoId: record.videoId, privacyStatus: null, publishAt: null, removedAt, uploadedAt, ...(record.linked ? { linked: true as const } : {}) }
          : { videoId: record.videoId, privacyStatus: uploaded?.privacyStatus ?? null, publishAt: uploaded?.publishAt ?? null, removedAt: null, uploadedAt, ...(record.linked ? { linked: true as const } : {}) }
        : null,
      // BL-243: the shared rule (ADR 0063 §1) -- the removed mark is proof; "on the channel" only as of a completed check that
      // could have seen the video.
      youtubeTextsDiffer:
        uploaded && removedAt === undefined && typeof uploaded.description === "string"
          ? packagingDifferences({ title: uploaded.title, description: uploaded.description, tags: null }, { title: pkg.title, description: pkg.description, tags: null })
          : null,
      existsOnChannel: !record ? null : existsOnChannelOf({ removed: removedAt !== undefined, listed: uploaded !== undefined, publishedAt: uploaded?.publishedAt, checkedAt: copy.checkedAt }),
      pkg,
    };
  }

  return {
    /** Every package of the channel, by planned date (undated last), then by video number. */
    async scan(channelId: string, options: { checkedAt?: string | null; removedVideos?: Array<{ videoId: string; removedAt: string }> } = {}): Promise<PackageScanResult> {
      const workspace = await deps.workspace(channelId);
      if (!workspace) return { status: "no_workspace" };
      const validation = await deps.validateWorkspace(workspace);
      if (!validation.ok) return { status: "workspace_unavailable", reason: validation.reason };
      const [channel, videos, removed, checkedAt, manifests, review, orientations] = await Promise.all([
        deps.channel(channelId),
        deps.videos(channelId),
        // BL-243 (ADR 0063): an unreadable mark is "none known" (such packages read as before) and an unreadable sync time null --
        // never a failed scan.
        // (round 6: a caller that read the list itself -- after this scan's read failed -- passes it)
        options.removedVideos ? Promise.resolve(options.removedVideos) : deps.removedVideos ? deps.removedVideos(channelId).catch(() => null) : Promise.resolve([]),
        // BL-243: a caller that already read the check time (the calendar) passes it, so its own and the items' agree.
        options.checkedAt !== undefined ? Promise.resolve(options.checkedAt) : deps.videosCheckedAt ? deps.videosCheckedAt(channelId).catch(() => null) : Promise.resolve(null),
        findManifests(deps, workspace),
        // BL-257: a gate that cannot be read holds every package (fail closed), never a failed scan.
        deps.ownerReview ? deps.ownerReview(channelId).catch(() => CLOSED_OWNER_REVIEW_GATE) : Promise.resolve(null),
        // BL-259: an unreadable memo is none.
        deps.orientations ? deps.orientations.get(channelId).catch(() => ({})) : Promise.resolve({}),
      ]);
      const copy: Copy = { videos, removed: new Map((removed ?? []).map((video) => [video.videoId, video.removedAt])), checkedAt, review, orientations, channelId };
      const packages: ScannedPackage[] = [];
      for (const manifestPath of manifests) {
        const scanned = await scanOne(workspace, manifestPath, channel, copy);
        if (scanned) packages.push(scanned);
      }
      // BL-263 (plan §7): by date, then the shared comparator (V before S, numeric). A V-only tie sorts by number as before.
      const code = (p: ScannedPackage) => p.video ?? p.manifestPath.split("/").pop()?.replace(/_release\.json$/, "") ?? "";
      packages.sort((a, b) => (a.plannedPublishDate ?? "9999").localeCompare(b.plannedPublishDate ?? "9999") || compareVideoCodes(code(a), code(b)));
      return { status: "ok", packages: markSharedSlots(packages) };
    },
  };
}

export type PackageScan = ReturnType<typeof createPackageScan>;
