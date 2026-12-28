import { DomainError, isDomainError } from "@/lib/shared-domain";
import type {
  GamedesignRoleVoice,
  GamedesignSpeechPort,
  GamedesignVoiceServices,
  GamedesignVoicesPort,
} from "@/lib/gamedesign-voice";
import type { ElevenlabsAgentScope, ElevenlabsJobView, ElevenlabsSpeechServices } from "@/lib/elevenlabs-speech";
import type { VoiceProviderPort, VoiceRegistryServices, VoiceView } from "@/lib/voice-registry";

// ---------------------------------------------------------------------------
// BL-302 (ADR 0084, GD_VOICE_PLAN.md §2, AGENTS.md §M): the GameDesign voice batches wired to ElevenLabs and to the role's voices.
// `gamedesign-voice` imports neither `elevenlabs-speech` nor `voice-registry`; this file is the ONE place that calls their agent-scope
// functions for the role's speech and voice design (`boundaries.test.ts` greps for others). `createGamedesignVoicePorts` is pure
// (tested over the real modules with fakes); `gamedesignVoiceForProduction` builds the one service per process lazily, and a failing
// build answers `gamedesign_voice_unavailable` without touching the role's sound effects (`gamedesignSoundsForProduction`).
// ---------------------------------------------------------------------------

/** The role's reserved scope (BL-300's id: no channel has a colon). */
export const GAMEDESIGN_SCOPE: ElevenlabsAgentScope = "gamedesign";
export const GAMEDESIGN_SCOPE_ID = "agent:gamedesign";
/** ADR 0084 §4: the actor every batch take and design is recorded under (apart from the role's sfx actor `gamedesign`). */
export const GAMEDESIGN_VOICE_JOB_ACTOR = "gamedesign-voice";

type SpeechCatalog = ReturnType<GamedesignSpeechPort["catalog"]>;
type SpeechSide = Pick<ElevenlabsSpeechServices, "getSettings" | "usage" | "monthlyLimit" | "getKey" | "createJob" | "getAgentSoundJob" | "cancelAgentJob" | "designVoice" | "saveDesignedVoice">;
type RegistrySide = Pick<VoiceRegistryServices, "list" | "design" | "approve">;

/** The ElevenLabs provider of the ROLE's registry: Voice Design v3 in the agent scope (paid, the module's own gate), saving a preview. */
export function gamedesignVoiceProviderPort(speech: () => Promise<Pick<ElevenlabsSpeechServices, "designVoice" | "saveDesignedVoice">>): VoiceProviderPort {
  return {
    async design(input) {
      const designed = await (await speech()).designVoice({ description: input.description, ...(input.previewText ? { previewText: input.previewText } : {}), count: input.count }, GAMEDESIGN_VOICE_JOB_ACTOR, { agentScope: GAMEDESIGN_SCOPE });
      return { previews: designed.previews.map((p) => ({ providerRef: p.generatedVoiceId, audio: p.audio, jobId: designed.jobId })), model: designed.model };
    },
    async save(input) {
      return (await speech()).saveDesignedVoice({ name: input.name, description: input.description, generatedVoiceId: input.providerRef });
    },
  };
}

function roleVoice(v: VoiceView): GamedesignRoleVoice {
  return {
    voiceId: v.voiceId,
    name: v.name,
    description: v.description,
    status: v.status,
    providerVoiceId: v.providerVoiceId,
    model: v.model,
    previews: v.previews.map((p) => ({ previewId: p.previewId, file: p.file, mimeType: p.mimeType, bytes: p.bytes, sha256: p.sha256, durationSeconds: p.durationSeconds })),
    approvedPreviewId: v.approvedPreviewId,
    createdAt: v.createdAt,
  };
}

/** Pure: the two ports `gamedesign-voice` needs, over an `elevenlabs-speech` service and the role's voice registry. */
export function createGamedesignVoicePorts(args: { speech: () => Promise<SpeechSide>; registry: () => Promise<RegistrySide>; catalog: SpeechCatalog }): { speech: GamedesignSpeechPort; voices: GamedesignVoicesPort } {
  const speech: GamedesignSpeechPort = {
    catalog: () => args.catalog,
    async limits() {
      const s = await args.speech();
      const [settings, key] = await Promise.all([s.getSettings(), s.getKey()]);
      const usage = await s.usage();
      const monthly = await s.monthlyLimit(settings, usage);
      return {
        elevenlabsEnabled: settings.enabled,
        keyConfigured: key.configured,
        maxCreditsPerJob: settings.maxCharsPerJob,
        maxCreditsPerDay: settings.maxCharsPerDay,
        maxActiveJobs: settings.maxActiveJobs,
        // The daily and monthly caps hold for every computer on the key (BL-236): the same numbers the module checks.
        todayCredits: usage.account.todayChars,
        monthLimitCredits: monthly.limitChars,
        monthUsedCredits: monthly.usedChars,
        monthResetAt: monthly.resetAt,
        activeJobs: usage.activeJobs,
      };
    },
    async createTake(input) {
      const raw = {
        voice: input.voiceId,
        text: input.text,
        model: input.model,
        outputFormat: input.outputFormat,
        requestId: input.requestId,
        ...(input.voiceSettings ? { voiceSettings: input.voiceSettings } : {}),
        ...(input.seed !== null ? { seed: input.seed } : {}),
      };
      const answer = (await (await args.speech()).createJob(raw, GAMEDESIGN_VOICE_JOB_ACTOR, { agentScope: GAMEDESIGN_SCOPE, expectedProviderVoiceId: input.providerVoiceId })) as { job?: ElevenlabsJobView; replayed?: boolean };
      if (!answer.job) throw new DomainError({ code: "elevenlabs_unavailable", message: "The take was not created." });
      return { jobId: answer.job.jobId, replayed: answer.replayed === true };
    },
    async getTake(jobId) {
      const { job } = (await (await args.speech()).getAgentSoundJob(jobId, GAMEDESIGN_SCOPE, GAMEDESIGN_VOICE_JOB_ACTOR, "speech")) as { job: ElevenlabsJobView };
      return { status: job.status, chargedCredits: job.chargedChars, notCharged: job.costBasis === "not_charged", errorCode: job.errorCode };
    },
    async cancelTake(jobId) {
      return (await (await args.speech()).cancelAgentJob(jobId, GAMEDESIGN_SCOPE, GAMEDESIGN_VOICE_JOB_ACTOR, "speech")).cancelled;
    },
  };
  const voices: GamedesignVoicesPort = {
    async list() {
      return (await (await args.registry()).list({ channelId: GAMEDESIGN_SCOPE_ID, provider: "elevenlabs", includeArchived: true })).voices.map(roleVoice);
    },
    async design(input) {
      const { voice } = await (await args.registry()).design({ channelId: GAMEDESIGN_SCOPE_ID, provider: "elevenlabs", name: input.name, description: input.description, previewText: input.previewText, previews: 3 }, GAMEDESIGN_VOICE_JOB_ACTOR);
      return { voiceId: voice.voiceId, jobId: voice.previews[0]?.jobId ?? null };
    },
    async pick(input) {
      return roleVoice((await (await args.registry()).approve({ channelId: GAMEDESIGN_SCOPE_ID, voiceId: input.voiceId, previewId: input.previewId }, GAMEDESIGN_VOICE_JOB_ACTOR)).voice);
    },
  };
  return { speech, voices };
}

/**
 * AGENTS.md §M / plan §2: the voice module behind a lazy port. A factory that throws (or a module that cannot load) answers
 * `gamedesign_voice_unavailable` for the voice surface only; nothing else is built through here.
 */
export function lazyGamedesignVoice(make: () => Promise<GamedesignVoiceServices>): () => Promise<GamedesignVoiceServices> {
  let built: Promise<GamedesignVoiceServices> | null = null;
  return async () => {
    try {
      built ??= make();
      return await built;
    } catch (error) {
      built = null;
      throw new DomainError({ code: "gamedesign_voice_unavailable", message: "GameDesign voice work is not available on this server right now.", details: { cause: isDomainError(error) ? error.code : "internal_error" } });
    }
  };
}

// -- production ---------------------------------------------------------------------------------------------------------------

const SERVICE_KEY = Symbol.for("youtube-operations-manager.gamedesign-voice");
const LOCK_KEY = Symbol.for("youtube-operations-manager.gamedesign-voice.lock");

async function buildProduction(): Promise<GamedesignVoiceServices> {
  const [{ randomBytes }, path, { mkdir }, gdv, el, vr, db, gate] = await Promise.all([
    import("node:crypto"),
    import("node:path"),
    import("node:fs/promises"),
    import("@/lib/gamedesign-voice"),
    import("@/lib/elevenlabs-speech"),
    import("@/lib/voice-registry"),
    import("@/lib/db"),
    import("@/lib/device-mutation-gate"),
  ]);
  const speech = async () => el.createElevenlabsSpeechCore();
  const roleRoot = async () => {
    const root = path.join(db.appDataPaths.appDataDir, "agent-sounds", GAMEDESIGN_SCOPE);
    await mkdir(root, { recursive: true });
    return root;
  };
  const registry = vr.createAgentVoiceRegistryForProduction(GAMEDESIGN_SCOPE_ID, roleRoot, { elevenlabs: gamedesignVoiceProviderPort(speech) });
  const catalog: SpeechCatalog = {
    models: Object.keys(el.ELEVENLABS_SPEECH_MODELS),
    defaultModel: el.ELEVENLABS_DEFAULT_MODEL,
    designModel: el.ELEVENLABS_DESIGN_MODEL,
    outputFormats: el.ELEVENLABS_OUTPUT_FORMATS.filter((f) => f.startsWith("mp3_")),
    defaultPreviewText: el.ELEVENLABS_LIMITS.defaultPreviewText,
  };
  const ports = createGamedesignVoicePorts({ speech, registry: async () => registry, catalog });
  const holder = globalThis as unknown as Record<symbol, { queue: Promise<unknown> } | undefined>;
  const lock = (holder[LOCK_KEY] ??= { queue: Promise.resolve() });
  return gdv.createGamedesignVoiceServices({
    store: gdv.createGamedesignVoiceStore(),
    ...ports,
    // The owner's decisions are audited on this computer under the role's scope id (as voice castings: `voice:<castingId>`).
    audit: (entry) => db.insertVideoEditAuditEvent({ channelId: GAMEDESIGN_SCOPE_ID, videoId: `gamedesign_voice:${entry.batchId}`, eventType: "RESULT", detail: entry }),
    assertDeviceAvailable: () => gate.assertDeviceAvailableForMutation(db.rawSqlClient),
    clock: { now: () => new Date() },
    generateHexId: () => randomBytes(8).toString("hex"),
    withLock<T>(run: () => Promise<T>): Promise<T> {
      const result = lock.queue.then(run, run);
      lock.queue = result.catch(() => undefined);
      return result;
    },
    log: (line) => console.warn(line),
  });
}

/** The one GameDesign voice service of this process (the MCP route, the Web routes and the runner share it). */
export const gamedesignVoiceForProduction = lazyGamedesignVoice(async () => {
  const holder = globalThis as unknown as Record<symbol, GamedesignVoiceServices | undefined>;
  return (holder[SERVICE_KEY] ??= await buildProduction());
});
