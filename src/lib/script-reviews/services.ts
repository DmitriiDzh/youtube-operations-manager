import { createHash } from "node:crypto";
import { reviewImageFileTypeOf } from "@/lib/review-items";
import { parseWithSchema } from "@/lib/shared-domain";
import {
  DomainError,
  SCRIPT_REVIEW_COPY_FORMAT,
  SCRIPT_REVIEW_LIMITS,
  type OwnerScriptReviewView,
  type OwnerScriptShotView,
  type ResolvedScriptFile,
  type ScriptDraftMark,
  type ScriptFileState,
  type ScriptReviewCopy,
  type ScriptReviewDecision,
  type ScriptReviewRecord,
  type ScriptReviewSentShot,
  type ScriptReviewsPorts,
  type ScriptReviewsSnapshot,
  type ScriptReviewView,
  type ScriptShot,
  type ScriptShotResultView,
  type ScriptSourceKind,
} from "./contracts";
import { carryOverOf, decidingSceneRecord, firstSpeakerOf, firstUnseenShotId, reviewViewOf, sceneStatusOf, scenesOfReview, sentSceneOf, shotReadoutOf, shotReadoutPartsOf, shotTextOf, sortReviewViews, startLabelOf } from "./model";
import { getScriptReviewInputSchema, listScriptReviewsInputSchema, saveScriptDraftInputSchema, sendScriptScenesInputSchema, submitScriptReviewInputSchema, withdrawScriptReviewInputSchema } from "./schemas";
import { contentHashOf, parseShotCardsJson, splitParagraphs, type ParsedScript } from "./shot-cards";

// BL-295 (ADR 0080, SCRIPT_SHOT_REVIEW_PLAN.md §2-§5): what the Producer and the owner may do with a script review. The Producer
// submits, withdraws, lists and gets; the owner lists, reads, marks (device-local draft) and sends scenes. The two surfaces are built
// separately (`producerSurface`, `ownerSurface`) so no MCP path can hold a mark or a send (the image-reviews pattern, ADR 0076).

const sha256Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Review fix 3 (the clip-reviews rule): the owner's list prunes marks of reviews that no longer wait only once untouched this long. */
export const SCRIPT_DRAFT_PRUNE_MINUTES = 60;

export function createScriptReviewsService(ports: ScriptReviewsPorts) {
  const stamp = () => ports.now().toISOString();
  const newId = (prefix: string) => `${prefix}_${ports.randomId()}`.slice(0, 40);
  /** A failure after the fact (the send is stored, the prune is housekeeping): logged, never thrown. */
  const logError = (event: string, context: Record<string, unknown>, error: unknown) => {
    try {
      ports.logger?.error({ event, context: { ...context, message: error instanceof Error ? error.message : String(error) } });
    } catch {
      // A logger that fails changes nothing.
    }
  };

  async function assertChannel(channelId: string): Promise<void> {
    if (!(await ports.isChannelConnected(channelId))) {
      throw new DomainError({ code: "CHANNEL_NOT_ACTIVE", message: "This channel is not available on this computer -- producer_list_channels lists the channels you can use.", details: { channelId } });
    }
  }

  async function requireWorkspace(channelId: string): Promise<string> {
    const workspace = await ports.workspace(channelId);
    if (!workspace) throw new DomainError({ code: "script_review_workspace_unavailable", message: "The channel has no workspace folder on this computer (Settings → Channels)", details: { channelId } });
    return workspace;
  }

  /** The review of this channel (refused when it is not one), with the document it was read from. */
  async function findReview(channelId: string, reviewId: string): Promise<{ review: ScriptReviewRecord; snapshot: ScriptReviewsSnapshot }> {
    const snapshot = await ports.store.read(channelId);
    const review = Object.hasOwn(snapshot.reviews, reviewId) ? snapshot.reviews[reviewId] : undefined;
    if (!review || review.channelId !== channelId) throw new DomainError({ code: "script_review_not_found", message: `No script review ${reviewId} in this channel`, details: { channelId, reviewId } });
    return { review, snapshot };
  }

  /**
   * The review and its decisions; with `carry`, stage 3's earlier «ок» answers of this episode in this channel's document only (never
   * another channel or episode). Review fix 4: only `ownerGet` and `send` ask for the carry-over, never a frame request or a mark.
   */
  async function requireReview(channelId: string, reviewId: string, carry = false): Promise<{ review: ScriptReviewRecord; decisions: ScriptReviewDecision[]; carried: Map<string, number> }> {
    const { review, snapshot } = await findReview(channelId, reviewId);
    const all = Object.values(snapshot.decisions);
    return { review, decisions: all.filter((d) => d.reviewId === reviewId), carried: carry ? carryOverOf(review, Object.values(snapshot.reviews), all) : new Map() };
  }

  async function views(channelId: string): Promise<ScriptReviewView[]> {
    const snapshot = await ports.store.read(channelId);
    const decisions = Object.values(snapshot.decisions);
    return sortReviewViews(Object.values(snapshot.reviews).filter((r) => r.channelId === channelId).map((r) => reviewViewOf(r, decisions)));
  }

  // --- the Producer ------------------------------------------------------------------------------------------------------------

  /** The source file, read once: outside the channel folder refuses as such, anything else unusable as file_unavailable. */
  async function readSource(workspace: string, kind: ScriptSourceKind, sourcePath: string): Promise<{ bytes: Uint8Array; sha256: string }> {
    // §1: a script text is a .md / .txt file (a shot-cards file is checked by its content: it must parse as the contract).
    if (kind === "text" && !/\.(md|txt)$/i.test(sourcePath)) {
      throw new DomainError({ code: "script_review_file_unavailable", message: "A script text is a .md or .txt file", details: { path: sourcePath, reason: "not .md or .txt" } });
    }
    const located = await ports.locateFile(workspace, sourcePath);
    if (!located.ok) {
      if (located.problem === "outside") throw new DomainError({ code: "script_review_path_outside", message: `The source file is outside the channel folder: ${located.reason}`, details: { path: sourcePath, shot: null } });
      if (located.problem === "workspace") throw new DomainError({ code: "script_review_workspace_unavailable", message: located.reason, details: { path: sourcePath } });
      throw new DomainError({ code: "script_review_file_unavailable", message: `The source file cannot be used: ${located.reason}`, details: { path: sourcePath, reason: located.reason } });
    }
    const max = kind === "shot_cards" ? SCRIPT_REVIEW_LIMITS.cardsFileBytes : SCRIPT_REVIEW_LIMITS.textFileBytes;
    if (located.bytes > max) throw new DomainError({ code: "script_review_file_unavailable", message: `The source file is over ${max} bytes`, details: { path: sourcePath, reason: "too large", sizeBytes: located.bytes } });
    const bytes = await ports.readFile(located.path);
    if (bytes.length > max) throw new DomainError({ code: "script_review_file_unavailable", message: `The source file is over ${max} bytes`, details: { path: sourcePath, reason: "too large", sizeBytes: bytes.length } });
    return { bytes, sha256: sha256Of(bytes) };
  }

  function parseSource(kind: ScriptSourceKind, bytes: Uint8Array): ParsedScript {
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new DomainError({ code: "script_review_cards_invalid", message: "The source file is not UTF-8 text", details: { index: null, shot: null, field: null, reason: "not UTF-8" } });
    }
    return kind === "shot_cards" ? parseShotCardsJson(text) : splitParagraphs(text);
  }

  /** A frame: pinned (size + SHA-256) when it is a PNG/JPEG here, null when provably not there; anything else refuses the submit. */
  async function pinFrame(workspace: string, shot: ScriptShot, checked?: { sizeBytes: number; sha256: string }): Promise<ScriptReviewRecord["shots"][number]["image"]> {
    const imagePath = shot.imagePath as string;
    const located = await ports.locateFile(workspace, imagePath);
    if (!located.ok) {
      if (located.problem === "missing") return null;
      if (located.problem === "outside") throw new DomainError({ code: "script_review_path_outside", message: `Shot ${shot.shotId}: its frame is outside the channel folder (${located.reason})`, details: { shot: shot.shotId, path: imagePath } });
      if (located.problem === "workspace") throw new DomainError({ code: "script_review_workspace_unavailable", message: located.reason, details: { shot: shot.shotId } });
      throw new DomainError({ code: "script_review_image_invalid", message: `Shot ${shot.shotId}: its frame is not a regular file`, details: { shot: shot.shotId, path: imagePath } });
    }
    const kind = reviewImageFileTypeOf(located.path);
    const refuse = (reason: string) => new DomainError({ code: "script_review_image_invalid", message: `Shot ${shot.shotId}: ${reason}`, details: { shot: shot.shotId, path: imagePath } });
    if (!kind) throw refuse("a frame is a .png, .jpg or .jpeg file");
    if (located.bytes > SCRIPT_REVIEW_LIMITS.imageMaxBytes) throw refuse(`a frame is at most ${SCRIPT_REVIEW_LIMITS.imageMaxBytes} bytes`);
    if (checked && checked.sizeBytes === located.bytes) {
      // The very bytes the pass before the lock already probed (same SHA-256): its format and size checks hold for them.
      const sha256 = await ports.hashFile(located.path);
      if (sha256 === checked.sha256) return { path: imagePath, sizeBytes: located.bytes, sha256 };
    }
    const info = await ports.probeImage(located.path);
    if (!info || info.format !== kind.format) throw refuse(`the file is not a ${kind.format.toUpperCase()} image this computer can read`);
    const sideOk = (side: number) => Number.isSafeInteger(side) && side >= SCRIPT_REVIEW_LIMITS.imageMinSide && side <= SCRIPT_REVIEW_LIMITS.imageMaxSide;
    if (!sideOk(info.width) || !sideOk(info.height)) throw refuse(`a frame is ${SCRIPT_REVIEW_LIMITS.imageMinSide}-${SCRIPT_REVIEW_LIMITS.imageMaxSide} px on each side`);
    return { path: imagePath, sizeBytes: located.bytes, sha256: await ports.hashFile(located.path) };
  }

  /**
   * Review fix 4: hashing a whole episode's frames (516 of them) must not hold the process-wide lock every mark and send waits for. So
   * the submit first runs its frame checks OUTSIDE the lock; this fills the hash cache (`hashFile` is cached per file stamp) and
   * answers, per frame path, the size and SHA-256 of the file it checked. Every error of this pass is discarded. Under the lock the
   * checks run again and alone decide: each frame is located again (inside the channel folder, a regular file, its type and size
   * limit), and only when its size and SHA-256 now are the ones checked before is the header probe not repeated (the same bytes give the
   * same probe); a frame that changed meanwhile has another stamp, is hashed afresh and fully checked there. So what is pinned is always
   * the file the check under the lock saw, and the order of refusals (replay, duplicate, too many pending, then the files) stays as it
   * was. A known `requestId` skips this pass (a replay does no file work).
   */
  async function checkFramesBeforeLock(channelId: string, source: { kind: ScriptSourceKind; path: string }, requestId: string | null): Promise<Map<string, { sizeBytes: number; sha256: string }>> {
    const checked = new Map<string, { sizeBytes: number; sha256: string }>();
    try {
      if (requestId !== null) {
        const snapshot = await ports.store.read(channelId);
        if (Object.values(snapshot.reviews).some((r) => r.channelId === channelId && r.requestId === requestId)) return checked;
      }
      const workspace = await ports.workspace(channelId);
      if (!workspace) return checked;
      const script = parseSource(source.kind, (await readSource(workspace, source.kind, source.path)).bytes);
      if (script.kind !== "shot_cards") return checked;
      for (const shot of script.shots) {
        const image = await pinFrame(workspace, shot, checked.get(shot.imagePath as string));
        if (image) checked.set(image.path, { sizeBytes: image.sizeBytes, sha256: image.sha256 });
      }
    } catch {
      // Nothing to do: the pass under the lock reports it.
    }
    return checked;
  }

  /**
   * `producer_script_review_submit`. Idempotent by `requestId` (a known one with the same request answers the stored review,
   * `replayed: true`, before any file work; with another request it is refused). Every other rule is checked first; a refusal stores
   * nothing and leaves no copy behind.
   */
  async function submit(input: unknown, producer: { tokenId: string }): Promise<{ review: ScriptReviewView; replayed: boolean; ignoredFields: string[]; missingImages: string[] }> {
    const parsed = parseWithSchema(submitScriptReviewInputSchema, input, "script review");
    const { channelId, episodeId, source } = parsed;
    const title = parsed.title ?? null;
    const note = parsed.note ?? null;
    const requestId = parsed.requestId ?? null;
    await ports.assertDeviceAvailable();
    await assertChannel(channelId);
    const checked = await checkFramesBeforeLock(channelId, source, requestId);
    return ports.withLock(async () => {
      // BL-295 final fix 1: the frame pass above can take minutes (516 uncached frames); the device gate and the channel are checked
      // again here, so a handoff, a recovery or a disconnected channel meanwhile refuses before anything is read, copied or stored. The
      // calls before the pass stay as the fast refusal.
      await ports.assertDeviceAvailable();
      await assertChannel(channelId);
      const snapshot = await ports.store.read(channelId);
      const decisions = Object.values(snapshot.decisions);
      const reviews = Object.values(snapshot.reviews).filter((r) => r.channelId === channelId);
      if (requestId !== null) {
        const known = reviews.find((r) => r.requestId === requestId);
        if (known) {
          if (known.episodeId !== episodeId || known.source.kind !== source.kind || known.source.path !== source.path || known.title !== title || known.note !== note) {
            throw new DomainError({ code: "script_review_request_conflict", message: `requestId ${requestId} was already used for another submit (review ${known.reviewId})`, details: { requestId, reviewId: known.reviewId } });
          }
          const view = reviewViewOf(known, decisions);
          return { review: view, replayed: true, ignoredFields: [], missingImages: view.missingImages };
        }
      }
      const workspace = await requireWorkspace(channelId);
      const file = await readSource(workspace, source.kind, source.path);
      const script = parseSource(source.kind, file.bytes);
      const current = reviews.map((r) => reviewViewOf(r, decisions));
      const pending = current.filter((v) => v.status === "pending");
      const duplicate = pending.find((v) => v.episodeId === episodeId && v.source.sha256 === file.sha256);
      if (duplicate) {
        throw new DomainError({ code: "script_review_duplicate", message: `This file of ${episodeId} already waits for the owner as review ${duplicate.reviewId} (v${duplicate.version})`, details: { reviewId: duplicate.reviewId, version: duplicate.version } });
      }
      if (pending.length >= SCRIPT_REVIEW_LIMITS.pending) {
        throw new DomainError({ code: "script_review_too_many_pending", message: `At most ${SCRIPT_REVIEW_LIMITS.pending} script reviews of a channel wait for the owner at once`, details: { pending: pending.length } });
      }
      const shots: ScriptReviewRecord["shots"] = [];
      for (const shot of script.shots) {
        const image = script.kind === "shot_cards" ? await pinFrame(workspace, shot, checked.get(shot.imagePath as string)) : null;
        shots.push({ shotId: shot.shotId, sceneId: shot.sceneId, image, contentHash: contentHashOf(shot, image?.sha256 ?? null) });
      }
      const reviewId = newId("scr");
      const copy: ScriptReviewCopy = { format: SCRIPT_REVIEW_COPY_FORMAT, reviewId, episodeId, kind: script.kind, shots: script.shots };
      const written = await ports.copies.write(workspace, reviewId, new TextEncoder().encode(`${JSON.stringify(copy, null, 1)}\n`));
      const version = 1 + Math.max(0, ...reviews.filter((r) => r.episodeId === episodeId).map((r) => r.version));
      const review: ScriptReviewRecord = {
        reviewId,
        channelId,
        episodeId,
        version,
        title,
        note,
        source: { kind: source.kind, path: source.path, sizeBytes: file.bytes.length, sha256: file.sha256 },
        copy: { path: written.relativePath, sizeBytes: written.sizeBytes, sha256: written.sha256 },
        shots,
        submittedAt: stamp(),
        submittedBy: producer.tokenId,
        device: await ports.deviceLabel(),
        requestId,
      };
      try {
        await ports.store.addReview(channelId, review);
      } catch (error) {
        await ports.copies.remove(workspace, reviewId).catch(() => undefined);
        throw error;
      }
      const view = reviewViewOf(review, []);
      return { review: view, replayed: false, ignoredFields: script.ignoredFields, missingImages: view.missingImages };
    });
  }

  /** `producer_script_review_withdraw`: the scenes not yet sent leave the owner's queue; sent scenes stay decided. */
  async function withdraw(input: unknown): Promise<{ review: ScriptReviewView }> {
    const { channelId, reviewId } = parseWithSchema(withdrawScriptReviewInputSchema, input, "script review");
    await ports.assertDeviceAvailable();
    await assertChannel(channelId);
    return ports.withLock(async () => {
      const { review, decisions } = await requireReview(channelId, reviewId);
      const view = reviewViewOf(review, decisions);
      if (view.status !== "pending") throw new DomainError({ code: "script_review_not_pending", message: `Review ${reviewId} is ${view.status}, not pending`, details: { reviewId, status: view.status } });
      const record: ScriptReviewDecision = { id: newId("scw"), reviewId, kind: "withdrawn", by: "producer", at: stamp(), device: await ports.deviceLabel(), scenes: [] };
      await ports.store.addDecision(channelId, record);
      return { review: reviewViewOf(review, [...decisions, record]) };
    });
  }

  async function list(input: unknown): Promise<{ reviews: ScriptReviewView[]; pending: number }> {
    const { channelId, episodeId, status, limit } = parseWithSchema(listScriptReviewsInputSchema, input, "script reviews");
    await assertChannel(channelId);
    const all = (await views(channelId)).filter((v) => !episodeId || v.episodeId === episodeId);
    return { reviews: all.filter((v) => !status || v.status === status).slice(0, limit ?? SCRIPT_REVIEW_LIMITS.listDefault), pending: all.filter((v) => v.status === "pending").length };
  }

  /** `producer_script_review_get`: the review, per scene its deciding send and per shot the verdict and comment as sent. */
  async function get(input: unknown) {
    const { channelId, reviewId, sceneId } = parseWithSchema(getScriptReviewInputSchema, input, "script review");
    await assertChannel(channelId);
    const { review, decisions } = await requireReview(channelId, reviewId);
    const view = reviewViewOf(review, decisions);
    const sceneIds = scenesOfReview(review);
    if (sceneId !== undefined && !sceneIds.includes(sceneId)) throw new DomainError({ code: "script_review_not_found", message: `Review ${reviewId} has no scene ${sceneId}`, details: { reviewId, sceneId } });
    const scenes = view.scenes
      .filter((s) => sceneId === undefined || s.sceneId === sceneId)
      .map((scene) => {
        const sent = sentSceneOf(decidingSceneRecord(reviewId, scene.sceneId, decisions), scene.sceneId);
        const shots: ScriptShotResultView[] = review.shots
          .filter((s) => s.sceneId === scene.sceneId)
          .map((shot) => {
            const result = sent?.shots.find((s) => s.shotId === shot.shotId) ?? null;
            return { shotId: shot.shotId, sceneId: shot.sceneId, verdict: result?.verdict ?? null, comment: result?.comment ?? null, contentHash: result?.contentHash ?? shot.contentHash, text: result?.text ?? null };
          });
        return { sceneId: scene.sceneId, status: scene.status, sentAt: sent ? scene.decidedAt : null, device: sent ? scene.decidedOn : null, decisionId: scene.decisionId, shots };
      });
    return { review: view, scenes, missingImages: view.missingImages };
  }

  // --- the owner ---------------------------------------------------------------------------------------------------------------

  /** YTM's copy of the review's text here: the pinned bytes (size + SHA-256) parsed, or why not. */
  async function readCopy(review: ScriptReviewRecord, workspace: string | null): Promise<{ state: ScriptFileState; copy: ScriptReviewCopy | null }> {
    if (!workspace) return { state: "missing", copy: null };
    const located = await ports.locateFile(workspace, review.copy.path).catch(() => null);
    if (!located?.ok) return { state: "missing", copy: null };
    if (located.bytes !== review.copy.sizeBytes) return { state: "changed", copy: null };
    const bytes = await ports.readFile(located.path).catch(() => null);
    if (!bytes) return { state: "missing", copy: null };
    if (bytes.length !== review.copy.sizeBytes || sha256Of(bytes) !== review.copy.sha256) return { state: "changed", copy: null };
    try {
      const copy = JSON.parse(new TextDecoder().decode(bytes)) as ScriptReviewCopy;
      if (copy.format !== SCRIPT_REVIEW_COPY_FORMAT || !Array.isArray(copy.shots)) return { state: "changed", copy: null };
      return { state: "ok", copy };
    } catch {
      return { state: "changed", copy: null };
    }
  }

  async function requireCopy(review: ScriptReviewRecord, workspace: string | null): Promise<ScriptReviewCopy> {
    const { state, copy } = await readCopy(review, workspace);
    if (state === "ok" && copy) return copy;
    if (state === "missing") throw new DomainError({ code: "script_review_file_unavailable", message: "YTM's copy of the review's text is not on this computer (yet): nothing can be marked or sent here", details: { reviewId: review.reviewId, path: review.copy.path } });
    throw new DomainError({ code: "script_review_source_changed", message: "YTM's copy of the review's text changed since the submit: nothing can be marked or sent; the Producer submits a new version", details: { reviewId: review.reviewId, path: review.copy.path } });
  }

  /**
   * This computer's frame of a shot: `none` without one at submit, else the pinned file, missing or another one now. The caller looks
   * the channel's workspace up once per call (review fix 4: not once per shot).
   */
  async function frameStateOf(workspace: string | null, shot: ScriptReviewRecord["shots"][number]): Promise<{ state: ScriptFileState | "none"; file: ResolvedScriptFile | null }> {
    if (!shot.image) return { state: "none", file: null };
    if (!workspace) return { state: "missing", file: null };
    const located = await ports.locateFile(workspace, shot.image.path).catch(() => null);
    if (!located?.ok) return { state: "missing", file: null };
    if (located.bytes !== shot.image.sizeBytes) return { state: "changed", file: null };
    const sha = await ports.hashFile(located.path).catch(() => null);
    if (sha === null) return { state: "missing", file: null };
    return sha === shot.image.sha256 ? { state: "ok", file: { path: located.path, bytes: located.bytes } } : { state: "changed", file: null };
  }

  function frameRefusal(shotId: string, state: ScriptFileState | "none"): DomainError | null {
    if (state === "changed") return new DomainError({ code: "script_review_image_changed", message: `Shot ${shotId}: its frame on this computer is not the one submitted -- «ок» needs the submitted frame («вернуть» is allowed)`, details: { shotId } });
    if (state === "missing") return new DomainError({ code: "script_review_image_missing", message: `Shot ${shotId}: its frame is not on this computer -- it cannot be «ок» unseen («вернуть» is allowed)`, details: { shotId } });
    return null;
  }

  /** Stage 3: the version a shot's carried-over «ок» comes from, only where an «ок» is possible here (the submitted frame, or none). */
  function carriedVersionOf(carried: ReadonlyMap<string, number>, shot: ScriptReviewRecord["shots"][number], frame: ScriptFileState | "none"): number | null {
    if (frame !== "ok" && frame !== "none") return null;
    return carried.get(shot.contentHash) ?? null;
  }

  async function marksOf(channelId: string, reviewId: string): Promise<{ marks: Map<string, ScriptDraftMark>; stamp: string | null }> {
    const rows = await ports.drafts.list(channelId, reviewId);
    const marks = new Map<string, ScriptDraftMark>();
    let newest: number | null = null;
    for (const row of rows) {
      newest = newest === null ? row.updatedAt.getTime() : Math.max(newest, row.updatedAt.getTime());
      if (row.verdict === "ok" || row.verdict === "return") marks.set(row.shotId, { shotId: row.shotId, verdict: row.verdict, comment: row.comment, updatedAt: row.updatedAt.toISOString() });
    }
    return { marks, stamp: newest === null ? null : new Date(newest).toISOString() };
  }

  /**
   * The owner's list: every review of the channel and how many wait. Marks of reviews that no longer wait are pruned here -- review fix
   * 3, the clip-reviews rule: the waiting ids are read again under the lock every submit and mark takes (a review submitted, and marked,
   * after the list above was read keeps its marks), and only marks untouched for SCRIPT_DRAFT_PRUNE_MINUTES go (a withdrawal or a send
   * from the other computer never wipes what the owner is marking right now).
   */
  async function ownerList(channelId: string): Promise<{ reviews: ScriptReviewView[]; waiting: number }> {
    const all = await views(channelId);
    await ports
      .withLock(async () => {
        const waitingNow = (await views(channelId)).filter((v) => v.status === "pending").map((v) => v.reviewId);
        await ports.drafts.prune(channelId, waitingNow, new Date(ports.now().getTime() - SCRIPT_DRAFT_PRUNE_MINUTES * 60_000));
      })
      .catch((error: unknown) => logError("script_review.draft_prune_failed", { channelId }, error));
    return { reviews: all, waiting: all.filter((v) => v.status === "pending").length };
  }

  /** The badge: how many reviews wait for the owner -- the document only, no file work. */
  async function ownerWaiting(channelId: string): Promise<{ waiting: number }> {
    return { waiting: (await views(channelId)).filter((v) => v.status === "pending").length };
  }

  /** One review on the owner's screen: the text from YTM's pinned copy, each frame's state here, his marks, what was sent. */
  async function ownerGet(channelId: string, reviewId: string): Promise<OwnerScriptReviewView> {
    const { review, decisions, carried } = await requireReview(channelId, reviewId, true);
    const view = reviewViewOf(review, decisions);
    const workspace = await ports.workspace(channelId);
    const { state, copy } = await readCopy(review, workspace);
    const { marks, stamp: draftStamp } = await marksOf(channelId, reviewId);
    if (state !== "ok" || !copy) return { review: view, copy: state, kind: null, shots: [], draftStamp, firstUnseenShotId: null };
    const textOf = new Map(copy.shots.map((s) => [s.shotId, s]));
    // Each scene's deciding record once (review fix 4), with its sent shots by id.
    const sceneOf = new Map(
      scenesOfReview(review).map((sceneId) => {
        const record = decidingSceneRecord(reviewId, sceneId, decisions);
        return [sceneId, { pending: sceneStatusOf(record, sceneId) === "pending", sent: new Map((sentSceneOf(record, sceneId)?.shots ?? []).map((s) => [s.shotId, s])) }];
      })
    );
    const shots: OwnerScriptShotView[] = [];
    for (const shot of review.shots) {
      const text = textOf.get(shot.shotId);
      if (!text) return { review: view, copy: "changed", kind: null, shots: [], draftStamp, firstUnseenShotId: null };
      const scene = sceneOf.get(shot.sceneId);
      const sent = scene?.sent.get(shot.shotId) ?? null;
      const frame = (await frameStateOf(workspace, shot)).state;
      // Review fix 1: only a scene that still waits shows a pre-mark -- his own mark or a carried «ок». A sent scene shows what was sent;
      // a withdrawn one shows neither (its marks may still be stored for a while, review fix 3).
      const pending = scene?.pending === true;
      shots.push({
        ...text,
        frame,
        contentHash: shot.contentHash,
        mark: pending ? (marks.get(shot.shotId) ?? null) : null,
        sent,
        startLabel: startLabelOf(text),
        speaker: firstSpeakerOf(text),
        textMode: shotTextOf(text).mode,
        carriedFromVersion: pending ? carriedVersionOf(carried, shot, frame) : null,
      });
    }
    const first = firstUnseenShotId(
      shots.map((s) => s.shotId),
      // A carried-over «ок» is not unseen: the review opens on the first shot that changed (AC-SR-25c).
      new Set(shots.filter((s) => s.mark || s.carriedFromVersion !== null).map((s) => s.shotId)),
      new Set(shots.filter((s) => s.sent).map((s) => s.shotId))
    );
    return { review: view, copy: "ok", kind: copy.kind, shots, draftStamp, firstUnseenShotId: first };
  }

  /** The scene of `sceneId` must still wait: sent → already sent, withdrawn → not pending. */
  function assertScenePending(review: ScriptReviewRecord, decisions: readonly ScriptReviewDecision[], sceneId: string): void {
    const status = sceneStatusOf(decidingSceneRecord(review.reviewId, sceneId, decisions), sceneId);
    if (status === "approved" || status === "returned") throw new DomainError({ code: "script_review_scene_already_sent", message: `Scene ${sceneId} was already sent: its shots are read-only`, details: { reviewId: review.reviewId, sceneId, status } });
    if (status === "withdrawn") throw new DomainError({ code: "script_review_not_pending", message: `Scene ${sceneId} was withdrawn by the Producer`, details: { reviewId: review.reviewId, sceneId, status } });
  }

  /**
   * The owner's marks (Web UI only, device-local): «ок» needs this computer's frame to be the submitted one (unless the shot had no
   * frame at submit); «вернуть» is always allowed; a shot of a sent or withdrawn scene, a changed copy or a stale stamp refuses. A
   * refusal writes nothing.
   */
  async function saveDraft(channelId: string, reviewId: string, input: unknown): Promise<{ draftStamp: string | null; marks: ScriptDraftMark[] }> {
    const parsed = parseWithSchema(saveScriptDraftInputSchema, input, "script review marks");
    await requireReview(channelId, reviewId);
    return ports.withLock(async () => {
      const { review, decisions } = await requireReview(channelId, reviewId);
      const workspace = await ports.workspace(channelId);
      await requireCopy(review, workspace);
      const shotOf = new Map(review.shots.map((s) => [s.shotId, s]));
      for (const mark of parsed.marks) {
        const shot = shotOf.get(mark.shotId);
        if (!shot) throw new DomainError({ code: "script_review_shot_not_found", message: `Review ${reviewId} has no shot ${mark.shotId}`, details: { reviewId, shotId: mark.shotId } });
        assertScenePending(review, decisions, shot.sceneId);
        if (mark.verdict === "ok") {
          const refusal = frameRefusal(shot.shotId, (await frameStateOf(workspace, shot)).state);
          if (refusal) throw refusal;
        }
      }
      const current = await marksOf(channelId, reviewId);
      if (current.stamp !== parsed.stamp) {
        throw new DomainError({ code: "script_review_draft_changed", message: "Your marks changed meanwhile (another tab or the phone): reload them and mark again", details: { reviewId, stamp: current.stamp } });
      }
      // A stamp strictly after the stored one, so the next save always names a new stamp.
      const at = new Date(Math.max(ports.now().getTime(), current.stamp === null ? 0 : Date.parse(current.stamp) + 1));
      await ports.drafts.write(
        channelId,
        reviewId,
        parsed.marks.map((m) => ({ shotId: m.shotId, verdict: m.verdict, comment: m.verdict === "return" ? (m.comment ?? "").trim() : null })),
        at
      );
      const after = await marksOf(channelId, reviewId);
      return { draftStamp: after.stamp, marks: [...after.marks.values()] };
    });
  }

  /**
   * The owner's send (Web UI only): one immutable record for the chosen scenes. «Отправить сцену» sends a scene as it is (approved
   * only when every shot is «ок», else returned; shots without a mark are `unseen`); «Одобрить сцену» (`approve`) refuses unless every
   * shot is «ок»; «Отправить серию» (`all`) sends every unsent scene with at least one mark. Each commented shot carries its start and
   * text from YTM's pinned copy. A refusal writes nothing. Stage 3: a shot without a mark of his own but with a carried-over «ок» counts
   * as «ок» (so «Одобрить сцену» confirms a scene of only carried-over shots), yet only his own marks choose the scenes of `all`: a scene
   * of only carried-over shots is never swept out by «Отправить серию», it still needs «Одобрить сцену» (plan §7 item 3).
   */
  async function send(channelId: string, reviewId: string, input: unknown, userId: string): Promise<{ review: ScriptReviewView; decision: ScriptReviewDecision }> {
    const parsed = parseWithSchema(sendScriptScenesInputSchema, input, "script review send");
    await requireReview(channelId, reviewId);
    return ports.withLock(async () => {
      const { review, decisions, carried } = await requireReview(channelId, reviewId, true);
      const workspace = await ports.workspace(channelId);
      const copy = await requireCopy(review, workspace);
      const textOf = new Map(copy.shots.map((s) => [s.shotId, s]));
      const { marks } = await marksOf(channelId, reviewId);
      const allScenes = scenesOfReview(review);
      let sceneIds: string[];
      if ("all" in parsed) {
        sceneIds = allScenes.filter((sceneId) => sceneStatusOf(decidingSceneRecord(reviewId, sceneId, decisions), sceneId) === "pending" && review.shots.some((s) => s.sceneId === sceneId && marks.has(s.shotId)));
        if (sceneIds.length === 0) throw new DomainError({ code: "script_review_nothing_to_send", message: "No unsent scene has a mark yet", details: { reviewId } });
      } else {
        sceneIds = [...new Set(parsed.sceneIds)];
        for (const sceneId of sceneIds) {
          if (!allScenes.includes(sceneId)) throw new DomainError({ code: "script_review_not_found", message: `Review ${reviewId} has no scene ${sceneId}`, details: { reviewId, sceneId } });
          assertScenePending(review, decisions, sceneId);
        }
        sceneIds = allScenes.filter((s) => sceneIds.includes(s));
      }
      const scenes: ScriptReviewDecision["scenes"] = [];
      for (const sceneId of sceneIds) {
        const shots: ScriptReviewSentShot[] = [];
        for (const shot of review.shots.filter((s) => s.sceneId === sceneId)) {
          const mark = marks.get(shot.shotId) ?? null;
          // The frame is read (and hashed) once, and only where an «ок» depends on it (review fix 4).
          const frame = mark?.verdict === "ok" || (!mark && carried.has(shot.contentHash)) ? (await frameStateOf(workspace, shot)).state : null;
          if (mark?.verdict === "ok" && frame !== null) {
            const refusal = frameRefusal(shot.shotId, frame);
            if (refusal) throw refusal;
          }
          // Stage 3: without a mark of his own, a carried-over «ок» (shown «ок · из v<n>» on his screen) goes out as «ок».
          const carriedOk = !mark && frame !== null && carriedVersionOf(carried, shot, frame) !== null;
          const text = textOf.get(shot.shotId);
          const commented = mark?.verdict === "return";
          shots.push({
            shotId: shot.shotId,
            verdict: mark ? mark.verdict : carriedOk ? "ok" : "unseen",
            comment: commented ? mark.comment : null,
            contentHash: shot.contentHash,
            imageless: shot.image === null,
            start: commented && text ? startLabelOf(text) : null,
            text: commented && text ? shotReadoutOf(text) : null,
            parts: commented && text ? shotReadoutPartsOf(text) : null,
          });
        }
        const allOk = shots.every((s) => s.verdict === "ok");
        if (!("all" in parsed) && parsed.approve === true && !allOk) {
          throw new DomainError({
            code: "script_review_scene_not_all_ok",
            message: `«Одобрить сцену» needs every shot of ${sceneId} marked «ок»`,
            details: { reviewId, sceneId, notOk: shots.filter((s) => s.verdict !== "ok").map((s) => s.shotId) },
          });
        }
        scenes.push({ sceneId, status: allOk ? "approved" : "returned", shots });
      }
      const record: ScriptReviewDecision = { id: newId("scs"), reviewId, kind: "sent", by: "owner", at: stamp(), device: await ports.deviceLabel(), scenes };
      await ports.store.addDecision(channelId, record);
      // Review fix 2: from here on the send HAS happened (the record is stored and syncs) -- nothing after it may report an error, or the
      // owner would see a failed send that went out (and a retry be refused as already sent). The audit first, then the clean-up and the
      // nudge; each failure is only logged. A mark left behind by a failed clean-up is never shown (its scene is sent) and the list
      // prunes it once the review no longer waits.
      const sentShotIds = review.shots.filter((s) => sceneIds.includes(s.sceneId)).map((s) => s.shotId);
      // BL-295 final fix 2: the audit detail is built once; a failed audit logs it whole, so what was sent is never lost with the audit.
      const auditDetail = {
        event: "script_review.sent",
        at: record.at,
        decisionId: record.id,
        reviewId,
        episodeId: review.episodeId,
        version: review.version,
        copySha256: review.copy.sha256,
        scenes: scenes.map((s) => ({ sceneId: s.sceneId, status: s.status, ok: s.shots.filter((x) => x.verdict === "ok").length, returned: s.shots.filter((x) => x.verdict === "return").length, unseen: s.shots.filter((x) => x.verdict === "unseen").length })),
        by: userId,
        device: record.device,
      };
      await ports.audit({ channelId, reviewId, detail: auditDetail }).catch((error: unknown) => logError("script_review.audit_failed", { channelId, reviewId, decisionId: record.id, detail: auditDetail }, error));
      await ports.drafts.removeShots(channelId, reviewId, sentShotIds).catch((error: unknown) => logError("script_review.draft_remove_failed", { channelId, reviewId, decisionId: record.id }, error));
      // ADR 0066: the Producer's Inbox writer runs soon; it never holds the send.
      try {
        ports.notifyOwnerDecision?.();
      } catch (error) {
        logError("script_review.notify_failed", { channelId, reviewId, decisionId: record.id }, error);
      }
      return { review: reviewViewOf(review, [...decisions, record]), decision: record };
    });
  }

  /** A shot's frame on this computer, only when it is the submitted file (size + SHA-256); null otherwise. */
  // Review fix 4: the lean path every frame and list thumbnail takes -- the review of this channel, the shot, the pinned file; no
  // decisions, no carry-over, no copy.
  async function shotImage(channelId: string, reviewId: string, shotId: string): Promise<(ResolvedScriptFile & { type: string }) | null> {
    const { review } = await findReview(channelId, reviewId);
    const shot = review.shots.find((s) => s.shotId === shotId);
    if (!shot) throw new DomainError({ code: "script_review_shot_not_found", message: `Review ${reviewId} has no shot ${shotId}`, details: { reviewId, shotId } });
    const { state, file } = await frameStateOf(shot.image ? await ports.workspace(channelId) : null, shot);
    const kind = file ? reviewImageFileTypeOf(file.path) : null;
    return state === "ok" && file && kind ? { ...file, type: kind.type } : null;
  }

  return { submit, withdraw, list, get, ownerList, ownerWaiting, ownerGet, saveDraft, send, shotImage };
}

export type ScriptReviewsService = ReturnType<typeof createScriptReviewsService>;

/** What the Producer gets (MCP): submit, withdraw, list, get -- never a mark or a send. */
export type ScriptReviewsProducerSurface = Pick<ScriptReviewsService, "submit" | "withdraw" | "list" | "get">;
export function producerSurface(service: ScriptReviewsProducerSurface): ScriptReviewsProducerSurface {
  return { submit: (input, producer) => service.submit(input, producer), withdraw: (input) => service.withdraw(input), list: (input) => service.list(input), get: (input) => service.get(input) };
}

/** What the owner's Web UI routes get (stage 2 wires them): the list, the badge count, one review, his marks, the send, a frame. */
export type ScriptReviewsOwnerSurface = Pick<ScriptReviewsService, "ownerList" | "ownerWaiting" | "ownerGet" | "saveDraft" | "send" | "shotImage">;
export function ownerSurface(service: ScriptReviewsOwnerSurface): ScriptReviewsOwnerSurface {
  return {
    ownerList: (channelId) => service.ownerList(channelId),
    ownerWaiting: (channelId) => service.ownerWaiting(channelId),
    ownerGet: (channelId, reviewId) => service.ownerGet(channelId, reviewId),
    saveDraft: (channelId, reviewId, input) => service.saveDraft(channelId, reviewId, input),
    send: (channelId, reviewId, input, userId) => service.send(channelId, reviewId, input, userId),
    shotImage: (channelId, reviewId, shotId) => service.shotImage(channelId, reviewId, shotId),
  };
}
