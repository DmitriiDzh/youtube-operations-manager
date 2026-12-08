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
  type ScriptReviewView,
  type ScriptShot,
  type ScriptShotResultView,
  type ScriptSourceKind,
} from "./contracts";
import { carryOverOf, decidingSceneRecord, firstSpeakerOf, firstUnseenShotId, reviewViewOf, sceneStatusOf, scenesOfReview, sentSceneOf, shotReadoutOf, shotTextOf, sortReviewViews, startLabelOf } from "./model";
import { getScriptReviewInputSchema, listScriptReviewsInputSchema, saveScriptDraftInputSchema, sendScriptScenesInputSchema, submitScriptReviewInputSchema, withdrawScriptReviewInputSchema } from "./schemas";
import { contentHashOf, parseShotCardsJson, splitParagraphs, type ParsedScript } from "./shot-cards";

// BL-295 (ADR 0080, SCRIPT_SHOT_REVIEW_PLAN.md §2-§5): what the Producer and the owner may do with a script review. The Producer
// submits, withdraws, lists and gets; the owner lists, reads, marks (device-local draft) and sends scenes. The two surfaces are built
// separately (`producerSurface`, `ownerSurface`) so no MCP path can hold a mark or a send (the image-reviews pattern, ADR 0076).

const sha256Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export function createScriptReviewsService(ports: ScriptReviewsPorts) {
  const stamp = () => ports.now().toISOString();
  const newId = (prefix: string) => `${prefix}_${ports.randomId()}`.slice(0, 40);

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

  async function requireReview(channelId: string, reviewId: string): Promise<{ review: ScriptReviewRecord; decisions: ScriptReviewDecision[]; carried: Map<string, number> }> {
    const snapshot = await ports.store.read(channelId);
    const review = Object.hasOwn(snapshot.reviews, reviewId) ? snapshot.reviews[reviewId] : undefined;
    if (!review || review.channelId !== channelId) throw new DomainError({ code: "script_review_not_found", message: `No script review ${reviewId} in this channel`, details: { channelId, reviewId } });
    return {
      review,
      decisions: Object.values(snapshot.decisions).filter((d) => d.reviewId === reviewId),
      // Stage 3: the earlier «ок» answers of this episode in this channel's document only (never another channel or episode).
      carried: carryOverOf(review, Object.values(snapshot.reviews), Object.values(snapshot.decisions)),
    };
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
  async function pinFrame(workspace: string, shot: ScriptShot): Promise<ScriptReviewRecord["shots"][number]["image"]> {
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
    const info = await ports.probeImage(located.path);
    if (!info || info.format !== kind.format) throw refuse(`the file is not a ${kind.format.toUpperCase()} image this computer can read`);
    const sideOk = (side: number) => Number.isSafeInteger(side) && side >= SCRIPT_REVIEW_LIMITS.imageMinSide && side <= SCRIPT_REVIEW_LIMITS.imageMaxSide;
    if (!sideOk(info.width) || !sideOk(info.height)) throw refuse(`a frame is ${SCRIPT_REVIEW_LIMITS.imageMinSide}-${SCRIPT_REVIEW_LIMITS.imageMaxSide} px on each side`);
    return { path: imagePath, sizeBytes: located.bytes, sha256: await ports.hashFile(located.path) };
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
    return ports.withLock(async () => {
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
        const image = script.kind === "shot_cards" ? await pinFrame(workspace, shot) : null;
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
  async function readCopy(review: ScriptReviewRecord): Promise<{ state: ScriptFileState; copy: ScriptReviewCopy | null }> {
    const workspace = await ports.workspace(review.channelId);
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

  async function requireCopy(review: ScriptReviewRecord): Promise<ScriptReviewCopy> {
    const { state, copy } = await readCopy(review);
    if (state === "ok" && copy) return copy;
    if (state === "missing") throw new DomainError({ code: "script_review_file_unavailable", message: "YTM's copy of the review's text is not on this computer (yet): nothing can be marked or sent here", details: { reviewId: review.reviewId, path: review.copy.path } });
    throw new DomainError({ code: "script_review_source_changed", message: "YTM's copy of the review's text changed since the submit: nothing can be marked or sent; the Producer submits a new version", details: { reviewId: review.reviewId, path: review.copy.path } });
  }

  /** This computer's frame of a shot: `none` without one at submit, else the pinned file, missing or another one now. */
  async function frameStateOf(review: ScriptReviewRecord, shot: ScriptReviewRecord["shots"][number]): Promise<{ state: ScriptFileState | "none"; file: ResolvedScriptFile | null }> {
    if (!shot.image) return { state: "none", file: null };
    const workspace = await ports.workspace(review.channelId);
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

  /** The owner's list: every review of the channel and how many wait; marks of reviews that no longer wait are pruned here. */
  async function ownerList(channelId: string): Promise<{ reviews: ScriptReviewView[]; waiting: number }> {
    const all = await views(channelId);
    await ports.drafts.prune(channelId, all.filter((v) => v.status === "pending").map((v) => v.reviewId)).catch(() => undefined);
    return { reviews: all, waiting: all.filter((v) => v.status === "pending").length };
  }

  /** The badge: how many reviews wait for the owner -- the document only, no file work. */
  async function ownerWaiting(channelId: string): Promise<{ waiting: number }> {
    return { waiting: (await views(channelId)).filter((v) => v.status === "pending").length };
  }

  /** One review on the owner's screen: the text from YTM's pinned copy, each frame's state here, his marks, what was sent. */
  async function ownerGet(channelId: string, reviewId: string): Promise<OwnerScriptReviewView> {
    const { review, decisions, carried } = await requireReview(channelId, reviewId);
    const view = reviewViewOf(review, decisions);
    const { state, copy } = await readCopy(review);
    const { marks, stamp: draftStamp } = await marksOf(channelId, reviewId);
    if (state !== "ok" || !copy) return { review: view, copy: state, kind: null, shots: [], draftStamp, firstUnseenShotId: null };
    const textOf = new Map(copy.shots.map((s) => [s.shotId, s]));
    const shots: OwnerScriptShotView[] = [];
    for (const shot of review.shots) {
      const text = textOf.get(shot.shotId);
      if (!text) return { review: view, copy: "changed", kind: null, shots: [], draftStamp, firstUnseenShotId: null };
      const sent = sentSceneOf(decidingSceneRecord(reviewId, shot.sceneId, decisions), shot.sceneId)?.shots.find((s) => s.shotId === shot.shotId) ?? null;
      const frame = (await frameStateOf(review, shot)).state;
      shots.push({
        ...text,
        frame,
        contentHash: shot.contentHash,
        mark: sent ? null : (marks.get(shot.shotId) ?? null),
        sent,
        startLabel: startLabelOf(text),
        speaker: firstSpeakerOf(text),
        textMode: shotTextOf(text).mode,
        carriedFromVersion: sent ? null : carriedVersionOf(carried, shot, frame),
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
      await requireCopy(review);
      const shotOf = new Map(review.shots.map((s) => [s.shotId, s]));
      for (const mark of parsed.marks) {
        const shot = shotOf.get(mark.shotId);
        if (!shot) throw new DomainError({ code: "script_review_shot_not_found", message: `Review ${reviewId} has no shot ${mark.shotId}`, details: { reviewId, shotId: mark.shotId } });
        assertScenePending(review, decisions, shot.sceneId);
        if (mark.verdict === "ok") {
          const refusal = frameRefusal(shot.shotId, (await frameStateOf(review, shot)).state);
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
      const { review, decisions, carried } = await requireReview(channelId, reviewId);
      const copy = await requireCopy(review);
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
          if (mark?.verdict === "ok") {
            const refusal = frameRefusal(shot.shotId, (await frameStateOf(review, shot)).state);
            if (refusal) throw refusal;
          }
          // Stage 3: without a mark of his own, a carried-over «ок» (shown «ок · из v<n>» on his screen) goes out as «ок».
          const carriedOk = !mark && carried.has(shot.contentHash) && carriedVersionOf(carried, shot, (await frameStateOf(review, shot)).state) !== null;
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
      await ports.drafts.removeShots(channelId, reviewId, review.shots.filter((s) => sceneIds.includes(s.sceneId)).map((s) => s.shotId));
      await ports.audit({
        channelId,
        reviewId,
        detail: {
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
        },
      });
      // ADR 0066: the Producer's Inbox writer runs soon; it never throws and never holds the send.
      ports.notifyOwnerDecision?.();
      return { review: reviewViewOf(review, [...decisions, record]), decision: record };
    });
  }

  /** A shot's frame on this computer, only when it is the submitted file (size + SHA-256); null otherwise. */
  async function shotImage(channelId: string, reviewId: string, shotId: string): Promise<(ResolvedScriptFile & { type: string }) | null> {
    const { review } = await requireReview(channelId, reviewId);
    const shot = review.shots.find((s) => s.shotId === shotId);
    if (!shot) throw new DomainError({ code: "script_review_shot_not_found", message: `Review ${reviewId} has no shot ${shotId}`, details: { reviewId, shotId } });
    const { state, file } = await frameStateOf(review, shot);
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
