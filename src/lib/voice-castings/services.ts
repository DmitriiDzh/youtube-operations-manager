import { parseWithSchema } from "@/lib/shared-domain";
import {
  DomainError,
  VOICE_CASTING_LIMITS as L,
  type OwnerVoiceCastingView,
  type ResolvedVoiceFile,
  type VoiceCastingDecision,
  type VoiceCastingRecord,
  type VoiceCastingsPorts,
  type VoiceCastingVariant,
  type VoiceCastingView,
  type VoiceFileState,
} from "./contracts";
import { audioTypeOf, castingViewOf, characterKey, sortCastingViews, variantLetter } from "./model";
import { getCastingInputSchema, listCastingsInputSchema, ownerCastingDecisionInputSchema, submitCastingInputSchema, withdrawCastingInputSchema } from "./schemas";

// BL-296 (ADR 0081, VOICE_CASTING_REVIEW_PLAN.md): what the Producer and the owner may do with a voice casting. The Producer submits,
// withdraws, lists and gets; the owner lists, listens and answers (pick one variant or return). The two surfaces are built separately
// (`producerSurface`, `ownerSurface`) so no MCP path can hold a decision function (the image-reviews pattern, ADR 0076).

export function createVoiceCastingsService(ports: VoiceCastingsPorts) {
  const stamp = () => ports.now().toISOString();
  const newId = (prefix: string) => `${prefix}_${ports.randomId()}`.slice(0, 40);
  const logError = (event: string, context: Record<string, unknown>, error: unknown) => {
    try {
      ports.logError?.(event, context, error);
    } catch {
      // logging never fails a decision
    }
  };

  async function assertChannel(channelId: string): Promise<void> {
    if (!(await ports.isChannelConnected(channelId))) {
      throw new DomainError({ code: "CHANNEL_NOT_ACTIVE", message: "This channel is not connected on this computer -- producer_list_channels lists the channels you can use.", details: { channelId } });
    }
  }

  async function requireWorkspace(channelId: string): Promise<string> {
    const workspace = await ports.workspace(channelId);
    if (!workspace) throw new DomainError({ code: "voice_casting_workspace_unavailable", message: "The channel has no workspace folder on this computer (Settings → Channels)", details: { channelId } });
    return workspace;
  }

  type Loaded = { casting: VoiceCastingRecord; decisions: VoiceCastingDecision[]; all: VoiceCastingRecord[] };

  async function requireCasting(channelId: string, castingId: string): Promise<Loaded> {
    const snapshot = await ports.store.read(channelId);
    const casting = Object.hasOwn(snapshot.castings, castingId) ? snapshot.castings[castingId] : undefined;
    if (!casting || casting.channelId !== channelId) throw new DomainError({ code: "voice_casting_not_found", message: `No casting ${castingId} in this channel`, details: { channelId, castingId } });
    return { casting, decisions: Object.values(snapshot.decisions), all: Object.values(snapshot.castings).filter((c) => c.channelId === channelId) };
  }

  function notPending(view: VoiceCastingView): DomainError {
    return new DomainError({ code: "voice_casting_not_pending", message: `Casting ${view.castingId} is ${view.status}, not pending`, details: { castingId: view.castingId, status: view.status } });
  }

  /** This computer's copy of a variant, resolved by the shared workspace rule; null when it is not here (or not allowed). */
  async function localFile(channelId: string, variant: VoiceCastingVariant, workspace?: string | null): Promise<ResolvedVoiceFile | null> {
    const root = workspace === undefined ? await ports.workspace(channelId) : workspace;
    if (!root || !audioTypeOf(variant.audioPath)) return null;
    const resolved = await ports.resolveFile(root, variant.audioPath).catch(() => null);
    return resolved?.ok ? { path: resolved.path, bytes: resolved.bytes } : null;
  }

  /** Missing here, the submitted file, or another one (size, then the SHA-256 -- cached per size and time by the shared hash). */
  async function fileStateOf(channelId: string, variant: VoiceCastingVariant, workspace?: string | null): Promise<VoiceFileState> {
    const file = await localFile(channelId, variant, workspace);
    if (!file) return "missing";
    if (file.bytes !== variant.sizeBytes) return "changed";
    const sha = await ports.hashFile(file.path).catch(() => null);
    if (sha === null) return "missing";
    return sha === variant.sha256 ? "ok" : "changed";
  }

  async function views(channelId: string): Promise<VoiceCastingView[]> {
    const snapshot = await ports.store.read(channelId);
    const decisions = Object.values(snapshot.decisions);
    const all = Object.values(snapshot.castings).filter((c) => c.channelId === channelId);
    return sortCastingViews(all.map((casting) => castingViewOf(casting, decisions, all)));
  }

  /** One variant checked and pinned: inside the channel folder, an audio kind ffprobe reads with an audio stream, 1-300 s, ≤ 50 MiB. */
  async function pinVariant(workspace: string, index: number, input: { audioPath: string; label?: string; text?: string; note?: string }): Promise<VoiceCastingVariant> {
    const variant = variantLetter(index);
    const { audioPath } = input;
    if (!audioTypeOf(audioPath)) {
      throw new DomainError({ code: "voice_casting_not_audio", message: `Variant ${variant}: a voice variant is a .mp3, .wav, .m4a or .aac file`, details: { variant, audioPath } });
    }
    const resolved = await ports.resolveFile(workspace, audioPath);
    if (!resolved.ok) {
      throw new DomainError({ code: "voice_casting_file_unavailable", message: `Variant ${variant}: the audio file cannot be used: ${resolved.reason}`, details: { variant, audioPath, reason: resolved.reason } });
    }
    if (resolved.bytes > L.maxBytes || resolved.bytes === 0) {
      throw new DomainError({ code: "voice_casting_not_audio", message: `Variant ${variant}: a voice variant is 1 byte to ${L.maxBytes} bytes`, details: { variant, audioPath, sizeBytes: resolved.bytes } });
    }
    const probe = await ports.probeAudio(resolved.path);
    if (!probe || !probe.hasAudio) {
      throw new DomainError({ code: "voice_casting_not_audio", message: `Variant ${variant}: the file has no audio this computer can read`, details: { variant, audioPath } });
    }
    const seconds = probe.durationSeconds;
    if (seconds === null || !Number.isFinite(seconds) || seconds < L.minSeconds || seconds > L.maxSeconds) {
      throw new DomainError({ code: "voice_casting_not_audio", message: `Variant ${variant}: a voice variant lasts ${L.minSeconds}-${L.maxSeconds} s`, details: { variant, audioPath, durationSeconds: seconds } });
    }
    const sha256 = await ports.hashFile(resolved.path);
    return {
      variantId: `v${index + 1}`,
      audioPath,
      label: input.label ?? null,
      text: input.text ?? null,
      note: input.note ?? null,
      sizeBytes: resolved.bytes,
      sha256,
      durationSeconds: Math.round(seconds * 1000) / 1000,
    };
  }

  /**
   * `producer_voice_casting_submit`. Idempotent by `requestId`: a known one with the same request answers the stored casting
   * (`replayed: true`) -- even after a file changed or the owner answered; with a different request it is refused. Every other rule is
   * checked first; a refusal stores nothing.
   */
  async function submit(input: unknown, producer: { tokenId: string }): Promise<{ casting: VoiceCastingView; replayed: boolean }> {
    const parsed = parseWithSchema(submitCastingInputSchema, input, "voice casting");
    const { channelId } = parsed;
    const testText = parsed.testText ?? null;
    const note = parsed.note ?? null;
    const requestId = parsed.requestId ?? null;
    const variantsIn = parsed.variants.map((v) => ({ audioPath: v.audioPath, label: v.label ?? null, text: v.text ?? null, note: v.note ?? null }));
    await ports.assertDeviceAvailable();
    await assertChannel(channelId);

    type Snapshot = Awaited<ReturnType<typeof ports.store.read>>;
    /** A known requestId: the stored casting (replayed) or a conflict; null when the id is new or not given. */
    const replayOf = (snapshot: Snapshot): { casting: VoiceCastingView; replayed: true } | null => {
      if (requestId === null) return null;
      const decisions = Object.values(snapshot.decisions);
      const all = Object.values(snapshot.castings).filter((c) => c.channelId === channelId);
      const known = all.find((c) => c.requestId === requestId);
      if (!known) return null;
      const same =
        known.character === parsed.character &&
        known.testText === testText &&
        known.note === note &&
        (known.episodeId ?? null) === (parsed.episodeId ?? null) &&
        JSON.stringify(known.variants.map((v) => ({ audioPath: v.audioPath, label: v.label, text: v.text, note: v.note }))) === JSON.stringify(variantsIn);
      if (!same) {
        throw new DomainError({ code: "voice_casting_request_conflict", message: `requestId ${requestId} was already used for another submit (casting ${known.castingId})`, details: { requestId, castingId: known.castingId } });
      }
      return { casting: castingViewOf(known, decisions, all), replayed: true };
    };
    /** The cheap rules on the document: one pending casting per character, the channel's pending cap. */
    const assertQueueRoom = (snapshot: Snapshot) => {
      const decisions = Object.values(snapshot.decisions);
      const all = Object.values(snapshot.castings).filter((c) => c.channelId === channelId);
      const pending = all.map((casting) => castingViewOf(casting, decisions, all)).filter((v) => v.status === "pending");
      const duplicate = pending.find((v) => characterKey(v.character) === characterKey(parsed.character));
      if (duplicate) {
        throw new DomainError({ code: "voice_casting_duplicate", message: `A casting of ${parsed.character} already waits for the owner (${duplicate.castingId}): withdraw it first`, details: { castingId: duplicate.castingId } });
      }
      if (pending.length >= L.pending) {
        throw new DomainError({ code: "voice_casting_too_many_pending", message: `At most ${L.pending} castings of a channel wait for the owner at once`, details: { pending: pending.length } });
      }
    };
    /** Review fix 4: two variants with the same bytes (a copy, or one file named twice with another case) are one voice. */
    const assertDistinctBytes = (variants: VoiceCastingVariant[]) => {
      for (const [index, v] of variants.entries()) {
        const earlier = variants.findIndex((other) => other.sha256 === v.sha256);
        if (earlier < index) {
          throw new DomainError({ code: "voice_casting_variant_duplicate", message: `Variant ${variantLetter(index)} is the same audio as variant ${variantLetter(earlier)}`, details: { variant: variantLetter(index), sameAs: variantLetter(earlier), audioPath: v.audioPath } });
        }
      }
    };

    const seen = new Set<string>();
    for (const [index, v] of variantsIn.entries()) {
      if (seen.has(v.audioPath)) {
        throw new DomainError({ code: "voice_casting_variant_duplicate", message: `Variant ${variantLetter(index)} names the same file as an earlier variant`, details: { variant: variantLetter(index), audioPath: v.audioPath } });
      }
      seen.add(v.audioPath);
    }

    // Review fix 3 (the BL-295 pattern): the files are probed and hashed BEFORE the process-wide lock, so a slow disk never holds the
    // other submits and the owner's answers; a requestId replay does no file work at all.
    const before = await ports.store.read(channelId);
    let checked: VoiceCastingVariant[] | null = null;
    if (!replayOf(before)) {
      assertQueueRoom(before);
      const workspace = await requireWorkspace(channelId);
      checked = [];
      for (const [index, v] of parsed.variants.entries()) checked.push(await pinVariant(workspace, index, v));
      assertDistinctBytes(checked);
    }

    return ports.withLock(async () => {
      // BL-295 final fix 1: the device gate and the channel are checked again under the lock (they may have changed while waiting).
      await ports.assertDeviceAvailable();
      await assertChannel(channelId);
      const snapshot = await ports.store.read(channelId);
      const replay = replayOf(snapshot);
      if (replay) return replay;
      assertQueueRoom(snapshot);
      const workspace = await requireWorkspace(channelId);
      // Under the lock each file is checked again (size, then the cached SHA-256); one replaced meanwhile is pinned as it is now.
      const variants: VoiceCastingVariant[] = [];
      for (const [index, v] of parsed.variants.entries()) {
        const pinned = checked?.[index] ?? null;
        const now = await ports.resolveFile(workspace, v.audioPath).catch(() => null);
        const unchanged = pinned !== null && now?.ok === true && now.bytes === pinned.sizeBytes && (await ports.hashFile(now.path).catch(() => null)) === pinned.sha256;
        variants.push(unchanged && pinned ? pinned : await pinVariant(workspace, index, v));
      }
      assertDistinctBytes(variants);
      const decisions = Object.values(snapshot.decisions);
      const all = Object.values(snapshot.castings).filter((c) => c.channelId === channelId);
      const casting: VoiceCastingRecord = {
        castingId: newId("vc"),
        channelId,
        character: parsed.character,
        testText,
        note,
        variants,
        requestId,
        submittedAt: stamp(),
        submittedBy: producer.tokenId,
        device: await ports.deviceLabel(),
        ...(parsed.episodeId !== undefined ? { episodeId: parsed.episodeId } : {}),
      };
      await ports.store.addCasting(channelId, casting);
      return { casting: castingViewOf(casting, decisions, [...all, casting]), replayed: false };
    });
  }

  /** `producer_voice_casting_withdraw`: a pending casting leaves the owner's queue. */
  async function withdraw(input: unknown): Promise<{ casting: VoiceCastingView }> {
    const { channelId, castingId } = parseWithSchema(withdrawCastingInputSchema, input, "voice casting");
    await ports.assertDeviceAvailable();
    await assertChannel(channelId);
    return ports.withLock(async () => {
      await ports.assertDeviceAvailable();
      await assertChannel(channelId);
      const { casting, decisions, all } = await requireCasting(channelId, castingId);
      const view = castingViewOf(casting, decisions, all);
      if (view.status !== "pending") throw notPending(view);
      const record: VoiceCastingDecision = { id: newId("vd"), castingId, kind: "withdrawn", by: "producer", variantId: null, comment: null, device: await ports.deviceLabel(), at: stamp() };
      await ports.store.addDecision(channelId, record);
      return { casting: castingViewOf(casting, [...decisions, record], all) };
    });
  }

  async function get(input: unknown): Promise<{ casting: VoiceCastingView }> {
    const { channelId, castingId } = parseWithSchema(getCastingInputSchema, input, "voice casting");
    await assertChannel(channelId);
    const { casting, decisions, all } = await requireCasting(channelId, castingId);
    return { casting: castingViewOf(casting, decisions, all) };
  }

  async function list(input: unknown): Promise<{ castings: VoiceCastingView[]; pending: number }> {
    const { channelId, status, character, limit } = parseWithSchema(listCastingsInputSchema, input, "voice castings");
    await assertChannel(channelId);
    const all = (await views(channelId)).filter((v) => !character || characterKey(v.character) === characterKey(character));
    const pending = all.filter((v) => v.status === "pending").length;
    return { castings: all.filter((v) => !status || v.status === status).slice(0, limit ?? L.listDefault), pending };
  }

  /**
   * The owner's list: every casting of the channel and how many wait for him. This computer's copy of each variant (resolved, size,
   * SHA-256) is checked only for a pending casting -- the only kind he can pick from; the rest are `file: null`.
   */
  async function ownerList(channelId: string): Promise<{ castings: OwnerVoiceCastingView[]; waiting: number }> {
    const all = await views(channelId);
    const workspace = await ports.workspace(channelId);
    const castings: OwnerVoiceCastingView[] = [];
    for (const view of all) {
      const variants = [];
      for (const variant of view.variants) variants.push({ ...variant, file: view.status === "pending" ? await fileStateOf(channelId, variant, workspace) : null });
      castings.push({ ...view, variants });
    }
    return { castings, waiting: all.filter((v) => v.status === "pending").length };
  }

  /** The badge: how many castings wait for the owner -- the document only, no file work. */
  async function ownerWaiting(channelId: string): Promise<{ waiting: number }> {
    return { waiting: (await views(channelId)).filter((v) => v.status === "pending").length };
  }

  /**
   * The owner's answer (Web UI only): the casting must be pending on this computer; a pick names exactly one of its variants and needs
   * this computer's file of that variant to be the submitted one (size and SHA-256); a return needs a comment and no file. A refusal
   * writes nothing; once the record is stored the answer has happened (a failing audit or nudge is only logged).
   */
  async function decide(channelId: string, castingId: string, input: unknown, userId: string): Promise<{ casting: VoiceCastingView }> {
    const parsed = parseWithSchema(ownerCastingDecisionInputSchema, input, "voice casting decision");
    await requireCasting(channelId, castingId);
    return ports.withLock(async () => {
      const { casting, decisions, all } = await requireCasting(channelId, castingId);
      const view = castingViewOf(casting, decisions, all);
      if (view.status !== "pending") throw notPending(view);
      let variant: VoiceCastingVariant | null = null;
      if (parsed.action === "pick") {
        variant = casting.variants.find((v) => v.variantId === parsed.variantId) ?? null;
        if (!variant) throw new DomainError({ code: "voice_casting_variant_not_found", message: `Casting ${castingId} has no variant ${parsed.variantId}`, details: { castingId, variantId: parsed.variantId } });
        const file = await fileStateOf(channelId, variant);
        if (file === "missing") throw new DomainError({ code: "voice_casting_file_missing", message: "This variant's file is not on this computer: it cannot be picked unheard", details: { castingId, variantId: variant.variantId } });
        if (file === "changed") throw new DomainError({ code: "voice_casting_file_changed", message: "This variant's file on this computer is not the one the Producer submitted", details: { castingId, variantId: variant.variantId } });
      }
      const comment = (parsed.comment ?? "").trim() || null;
      const record: VoiceCastingDecision = {
        id: newId("vd"),
        castingId,
        kind: parsed.action === "pick" ? "picked" : "returned",
        by: "owner",
        variantId: variant?.variantId ?? null,
        comment,
        device: await ports.deviceLabel(),
        at: stamp(),
      };
      await ports.store.addDecision(channelId, record);
      const detail = {
        event: `voice_casting.${record.kind}`,
        at: record.at,
        decisionId: record.id,
        castingId,
        character: casting.character,
        variantId: record.variantId,
        audioPath: variant?.audioPath ?? null,
        sha256: variant?.sha256 ?? null,
        comment,
        by: userId,
        device: record.device,
      };
      await ports.audit({ channelId, castingId, detail }).catch((error: unknown) => logError("voice_casting.audit_failed", { channelId, castingId, detail }, error));
      try {
        ports.notifyOwnerDecision?.();
      } catch (error) {
        logError("voice_casting.notify_failed", { channelId, castingId, decisionId: record.id }, error);
      }
      return { casting: castingViewOf(casting, [...decisions, record], all) };
    });
  }

  /** A variant's audio on this computer (the shared workspace rule again), with its type; null when not here. */
  async function audioFile(channelId: string, castingId: string, variantId: string): Promise<(ResolvedVoiceFile & { type: string }) | null> {
    const { casting } = await requireCasting(channelId, castingId);
    const variant = casting.variants.find((v) => v.variantId === variantId);
    if (!variant) throw new DomainError({ code: "voice_casting_variant_not_found", message: `Casting ${castingId} has no variant ${variantId}`, details: { castingId, variantId } });
    const file = await localFile(channelId, variant);
    const type = file ? audioTypeOf(file.path) ?? audioTypeOf(variant.audioPath) : null;
    return file && type ? { ...file, type } : null;
  }

  return { submit, withdraw, get, list, ownerList, ownerWaiting, decide, audioFile };
}

export type VoiceCastingsService = ReturnType<typeof createVoiceCastingsService>;

/** What the Producer gets (MCP): submit, withdraw, list, get -- never a decision. */
export type VoiceCastingsProducerSurface = Pick<VoiceCastingsService, "submit" | "withdraw" | "list" | "get">;
export function producerSurface(service: VoiceCastingsProducerSurface): VoiceCastingsProducerSurface {
  return { submit: (input, producer) => service.submit(input, producer), withdraw: (input) => service.withdraw(input), list: (input) => service.list(input), get: (input) => service.get(input) };
}

/** What the owner's Web UI routes get: the list, the waiting count (the badge), the answer and a variant's audio. */
export type VoiceCastingsOwnerSurface = Pick<VoiceCastingsService, "ownerList" | "ownerWaiting" | "decide" | "audioFile">;
export function ownerSurface(service: VoiceCastingsOwnerSurface): VoiceCastingsOwnerSurface {
  return {
    ownerList: (channelId) => service.ownerList(channelId),
    ownerWaiting: (channelId) => service.ownerWaiting(channelId),
    decide: (channelId, castingId, input, userId) => service.decide(channelId, castingId, input, userId),
    audioFile: (channelId, castingId, variantId) => service.audioFile(channelId, castingId, variantId),
  };
}
