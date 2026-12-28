import { createHash } from "node:crypto";
import path from "node:path";
import type { StoredElevenlabsSpeechJob } from "@/lib/db";
import { ELEVENLABS_SPEECH_TIMEOUT_MS } from "@/lib/media-gateway";
import {
  ELEVENLABS_ACTIVE_STATUSES,
  ELEVENLABS_ALIGNMENT_FORMAT,
  ELEVENLABS_ALIGNMENT_SUFFIX,
  ELEVENLABS_LIMITS,
  ELEVENLABS_MANIFEST_FILE,
  ELEVENLABS_MUSIC_MODEL,
  ELEVENLABS_OUTPUT_SUBDIR,
  ELEVENLABS_SFX_MODEL,
  ELEVENLABS_SPEECH_MODELS,
  ELEVENLABS_USD_PER_CREDIT,
  mp3SecondsOf,
  musicUsd,
  sfxCredits,
  isDomainError,
  ownEntry,
  agentScopeOfChannelId,
  type ElevenlabsAlignmentSidecar,
  type ElevenlabsCostBasis,
  type ElevenlabsJobManifest,
  type ElevenlabsJobOutput,
  type ElevenlabsMusicParams,
  type ElevenlabsSfxParams,
  type ElevenlabsSpeechParams,
} from "./contracts";
import { ceil4 } from "@/lib/shared-money";
import { audioOfFormat, createElevenlabsSpeechServices, jobView, listPriceUsd, rateOfFormat, type ElevenlabsSpeechDeps } from "./services";

// BL-236 (ADR 0057): runs queued ElevenLabs takes. One `tick()` every few seconds from `src/instrumentation.ts`; every status
// change is a compare-and-set from the status the job was read in. Money rules as gemini-media's: provably never received or
// refused by ElevenLabs → not charged; sent and then lost → its characters at the list price ("unknown_outcome", never
// under-counted); done → the characters ElevenLabs reports (else the text's) at the list price.

/** Review item 7: how long a voice design's own call may still be running (its timeout plus a minute). */
const VOICE_DESIGN_CALL_WINDOW_MS = ELEVENLABS_SPEECH_TIMEOUT_MS + 60_000;

type Failure = { errorCode: string; error: string; charged: boolean };

export function createElevenlabsWorker(deps: ElevenlabsSpeechDeps) {
  const services = createElevenlabsSpeechServices(deps);
  const inFlight = new Set<string>();
  const now = () => deps.clock.now();

  async function fail(job: StoredElevenlabsSpeechJob, from: StoredElevenlabsSpeechJob["status"], failure: Failure): Promise<void> {
    await deps.store.updateJob(job.jobId, from, {
      status: "failed",
      errorCode: failure.errorCode,
      error: failure.error.slice(0, 2000),
      costUsd: failure.charged ? job.estimateUsd : 0,
      costBasis: failure.charged ? "unknown_outcome" : "not_charged",
      chargedChars: failure.charged ? job.chars : 0,
      nextAttemptAt: null,
      finishedAt: now(),
      updatedAt: now(),
    });
  }

  function classify(error: unknown): { retry: true; errorCode: string; message: string } | { retry: false; failure: Failure } {
    const message = error instanceof Error ? error.message : String(error);
    if (!isDomainError(error)) {
      // BL-291 fix: a non-domain error here is a defect, and the job row keeps only its message -- the stack goes to the server log.
      console.error("[elevenlabs-speech] unexpected error from the ElevenLabs call:", error instanceof Error ? error.stack : error);
      return { retry: false, failure: { errorCode: "elevenlabs_unavailable", error: message, charged: true } };
    }
    const details = (error.details ?? {}) as Record<string, unknown>;
    switch (error.code) {
      case "elevenlabs_rate_limited":
        return { retry: true, errorCode: error.code, message };
      case "elevenlabs_unavailable":
        if (details.outcome === "unknown") return { retry: false, failure: { errorCode: "elevenlabs_unavailable", error: message, charged: true } };
        return { retry: true, errorCode: error.code, message };
      case "elevenlabs_request_rejected":
        return { retry: false, failure: { errorCode: details.blocked ? "elevenlabs_blocked" : "elevenlabs_invalid_request", error: message, charged: false } };
      case "elevenlabs_key_invalid":
      case "elevenlabs_payment_required":
      case "media_gateway_disabled":
        return { retry: false, failure: { errorCode: error.code, error: message, charged: false } };
      default:
        return { retry: false, failure: { errorCode: "elevenlabs_unavailable", error: message, charged: true } };
    }
  }

  async function run(job: StoredElevenlabsSpeechJob): Promise<void> {
    const attempts = job.attempts + 1;
    const submittedAt = job.submittedAt ?? now();
    if (!(await deps.store.updateJob(job.jobId, "queued", { status: "submitting", attempts, submittedAt, nextAttemptAt: null, updatedAt: now() }))) return;
    job.submittedAt = submittedAt;
    let apiKey: string | null;
    try {
      apiKey = await services.readApiKey();
    } catch (error) {
      await fail(job, "submitting", { errorCode: "elevenlabs_key_missing", error: error instanceof Error ? error.message : String(error), charged: false });
      return;
    }
    if (!apiKey) {
      await fail(job, "submitting", { errorCode: "elevenlabs_key_missing", error: "The ElevenLabs API key was removed from this computer.", charged: false });
      return;
    }
    let dir: string;
    try {
      // BL-300 (ADR 0083): an agent role's job (the reserved scope id) goes to its app-data folder, never to a channel workspace.
      const scope = agentScopeOfChannelId(job.channelId);
      if (scope && !deps.workspace.resolveAgentOutputRoot) throw new Error("agent sound effects are not available on this server");
      const root = scope ? await deps.workspace.resolveAgentOutputRoot!(scope) : await deps.workspace.resolveOutputRoot(job.channelId);
      dir = path.join(root, ELEVENLABS_OUTPUT_SUBDIR, job.jobId);
    } catch (error) {
      await fail(job, "submitting", { errorCode: "elevenlabs_output_failed", error: `The output folder is not available: ${error instanceof Error ? error.message : String(error)}`, charged: false });
      return;
    }
    const params = JSON.parse(job.paramsJson) as ElevenlabsSpeechParams & Partial<ElevenlabsSfxParams> & Partial<ElevenlabsMusicParams>;
    let result: Awaited<ReturnType<ElevenlabsSpeechDeps["api"]["textToSpeech"]>>;
    // BL-291: a take asked with its timing goes to `/with-timestamps`; the gateway refuses an answer without usable audio whole (nothing
    // to save); usable audio with unusable timing comes back with `alignmentError` and is saved without a sidecar (with one, when only
    // normalized_alignment was dropped).
    let timing: Awaited<ReturnType<ElevenlabsSpeechDeps["api"]["textToSpeechWithTimestamps"]>> | null = null;
    try {
      if (job.kind === "sfx") {
        result = await deps.api.soundGeneration(apiKey, { text: job.text, modelId: job.model, outputFormat: params.outputFormat, durationSeconds: params.durationSeconds ?? null, promptInfluence: params.promptInfluence ?? null, loop: params.loop ?? false });
      } else if (job.kind === "music") {
        result = await deps.api.composeMusic(apiKey, { prompt: job.text, modelId: job.model, outputFormat: params.outputFormat, durationMs: Math.round((params.durationSeconds ?? 0) * 1000), forceInstrumental: params.forceInstrumental ?? true });
      } else if (params.timestamps === true) {
        timing = await deps.api.textToSpeechWithTimestamps(apiKey, { voiceId: params.voice.providerVoiceId, text: job.text, modelId: job.model, outputFormat: params.outputFormat });
        result = timing;
      } else {
        // BL-302: an agent role's take carries its approved voice settings and seed (absent on every other take).
        result = await deps.api.textToSpeech(apiKey, { voiceId: params.voice.providerVoiceId, text: job.text, modelId: job.model, outputFormat: params.outputFormat, ...(params.voiceSettings ? { voiceSettings: params.voiceSettings } : {}), ...(params.seed !== undefined ? { seed: params.seed } : {}) });
      }
    } catch (error) {
      const verdict = classify(error);
      if (!verdict.retry) {
        await fail(job, "submitting", verdict.failure);
        return;
      }
      if (attempts < ELEVENLABS_LIMITS.maxAttempts) {
        const backoff = ELEVENLABS_LIMITS.retryBackoffMs[Math.min(attempts - 1, ELEVENLABS_LIMITS.retryBackoffMs.length - 1)];
        await deps.store.updateJob(job.jobId, "submitting", { status: "queued", errorCode: verdict.errorCode, error: verdict.message.slice(0, 2000), nextAttemptAt: new Date(now().getTime() + backoff), updatedAt: now() });
      } else {
        await fail(job, "submitting", { errorCode: verdict.errorCode, error: `${verdict.message} (after ${attempts} attempts)`, charged: false });
      }
      return;
    }
    const file = audioOfFormat(params.outputFormat, result.audio);
    // BL-253: a sound effect without a length reserved the 30 s maximum; it is counted at 40 credits per second of what came back.
    // An mp3 carries no length in its header here: its constant bitrate gives it (review finding 1).
    const seconds = file.durationSeconds ?? mp3SecondsOf(params.outputFormat, file.data.length);
    const measured = job.kind === "sfx" && params.durationSeconds == null && seconds ? Math.min(job.chars, sfxCredits(seconds)) : null;
    const chargedChars = result.chargedChars ?? measured ?? job.chars;
    const costUsd = job.kind === "speech" ? listPriceUsd(job.model, chargedChars) : job.kind === "music" ? musicUsd(chargedChars) : ceil4(chargedChars * ELEVENLABS_USD_PER_CREDIT);
    const costBasis: ElevenlabsCostBasis = "list_price";
    const stem = job.kind === "sfx" ? "sfx-1" : job.kind === "music" ? "music-1" : "take-1";
    const name = `${stem}.${file.extension}`;
    const localPath = path.join(dir, name);
    // BL-291 (review): with timing, the sidecar first (its `take_sha256` is the answer's bytes as they will be saved: the WAV for pcm),
    // then the take, and only then the catalog entry -- never a take in the catalog that silently lacks its sidecar. A take that cannot
    // be written takes its sidecar away again. Fix 2026-12-07 (ADR 0057 Amendment 3 note): a charged take is never thrown away over its
    // timing -- when ElevenLabs' timing is unusable, or the sidecar cannot be written, the take is saved without one and its output says
    // so (`alignmentPath: null`, `alignmentError`). Without timing: the take, the catalog entry, the manifest, as before.
    let sidecarLocal: string | null = null;
    let sidecarName: string | null = null;
    let alignmentError: string | null = timing ? timing.alignmentError : null;
    if (timing?.alignment) {
      const candidateName = `${name}${ELEVENLABS_ALIGNMENT_SUFFIX}`;
      const candidateLocal = path.join(dir, candidateName);
      const arrays = (a: NonNullable<typeof timing.normalizedAlignment>) => ({ characters: a.characters, character_start_times_seconds: a.characterStartTimesSeconds, character_end_times_seconds: a.characterEndTimesSeconds });
      const sidecar: ElevenlabsAlignmentSidecar = {
        format: ELEVENLABS_ALIGNMENT_FORMAT,
        take: name,
        take_sha256: createHash("sha256").update(file.data).digest("hex"),
        voice_id: params.voice.providerVoiceId,
        model_id: job.model,
        alignment: arrays(timing.alignment),
        normalized_alignment: timing.normalizedAlignment ? arrays(timing.normalizedAlignment) : null,
      };
      try {
        await deps.files.writeManifest(candidateLocal, sidecar);
        sidecarName = candidateName;
        sidecarLocal = candidateLocal;
      } catch (error) {
        await deps.files.removeOutput(candidateLocal).catch(() => undefined);
        alignmentError = `${candidateName} could not be written: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500);
      }
    }
    let written: { bytes: number; sha256: string };
    try {
      written = await deps.files.writeOutput(localPath, file.data);
    } catch (error) {
      if (sidecarLocal) await deps.files.removeOutput(sidecarLocal).catch(() => undefined);
      await deps.store.updateJob(job.jobId, "submitting", {
        status: "failed",
        errorCode: "elevenlabs_output_failed",
        error: `The ${job.kind === "speech" ? "speech" : job.kind === "sfx" ? "sound effect" : "music"} was generated (and charged) but could not be written: ${error instanceof Error ? error.message : String(error)}`.slice(0, 2000),
        costUsd,
        costBasis,
        chargedChars,
        finishedAt: now(),
        updatedAt: now(),
      });
      return;
    }
    let assetId: string | null = null;
    let note: string | null = null;
    // BL-300: an agent role's sound belongs to no channel, so it is not put into any channel's asset catalog.
    if (!agentScopeOfChannelId(job.channelId)) try {
      assetId =
        (await deps.assets.findByLocalPath(job.channelId, localPath))?.assetId ??
        (
          await deps.assets.register({
            channelId: job.channelId,
            assetType: "generated_audio",
            referenceKind: "local_path",
            referenceValue: localPath,
            title: `${job.model} ${job.kind === "speech" ? "speech" : job.kind} ${job.jobId}`,
            provenance:
              job.kind === "speech"
                ? { source: "elevenlabs_speech", jobId: job.jobId, model: job.model, voice: params.voice, outputFormat: params.outputFormat, text: job.text.slice(0, 2000), sha256: written.sha256, bytes: written.bytes }
                : { source: `elevenlabs_${job.kind}`, jobId: job.jobId, model: job.model, params, prompt: job.text.slice(0, 2000), sha256: written.sha256, bytes: written.bytes },
          })
        ).assetId;
    } catch (error) {
      note = `not registered in the asset catalog: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300);
    }
    let output: ElevenlabsJobOutput = {
      path: `${ELEVENLABS_OUTPUT_SUBDIR}/${job.jobId}/${name}`,
      localPath,
      kind: "audio",
      mimeType: file.mimeType,
      bytes: written.bytes,
      sha256: written.sha256,
      // An mp3's rate is the format's (ElevenLabs encodes at it); a WAV's is read from its header.
      sampleRateHz: file.sampleRateHz ?? rateOfFormat(params.outputFormat),
      durationSeconds: file.durationSeconds,
      assetId,
      note,
    };
    // A sidecar with `alignmentError` beside it: its normalized_alignment was dropped (null) for that reason (review item 3).
    if (sidecarLocal && sidecarName) output = { ...output, alignmentPath: `${ELEVENLABS_OUTPUT_SUBDIR}/${job.jobId}/${sidecarName}`, alignmentLocalPath: sidecarLocal, ...(alignmentError ? { alignmentError } : {}) };
    else if (timing) output = { ...output, alignmentPath: null, alignmentLocalPath: null, alignmentError: alignmentError ?? "no timing was saved" };
    const finishedAt = now();
    const manifest: ElevenlabsJobManifest = {
      schema: "ytm.elevenlabs-job-manifest",
      schemaVersion: 1,
      jobId: job.jobId,
      channelId: job.channelId,
      kind: job.kind === "sfx" || job.kind === "music" ? job.kind : "speech",
      model: job.model,
      text: job.text,
      ...(job.kind === "speech" ? { voice: params.voice } : { params: job.kind === "sfx" ? { durationSeconds: params.durationSeconds ?? null, promptInfluence: params.promptInfluence ?? null, loop: params.loop ?? false, outputFormat: params.outputFormat } : { durationSeconds: params.durationSeconds ?? 0, forceInstrumental: params.forceInstrumental ?? true, outputFormat: params.outputFormat }, tier: (await services.accountSnapshot().catch(() => null))?.tier ?? null }),
      outputFormat: params.outputFormat,
      status: "done",
      chars: job.chars,
      chargedChars,
      estimateUsd: job.estimateUsd,
      costUsd,
      costBasis,
      createdBy: job.createdBy,
      createdAt: job.createdAt.toISOString(),
      submittedAt: job.submittedAt ? job.submittedAt.toISOString() : null,
      finishedAt: finishedAt.toISOString(),
      device: await deps.device(),
      video: job.video ?? null,
      outputs: [{ path: output.path, kind: "audio", mimeType: output.mimeType, bytes: output.bytes, sha256: output.sha256, sampleRateHz: output.sampleRateHz, durationSeconds: output.durationSeconds, assetId: output.assetId, note: output.note, ...(output.alignmentPath !== undefined ? { alignmentPath: output.alignmentPath } : {}), ...(output.alignmentError !== undefined ? { alignmentError: output.alignmentError } : {}) }],
    };
    try {
      // The manifest last: a folder with a manifest is complete.
      await deps.files.writeManifest(path.join(dir, ELEVENLABS_MANIFEST_FILE), manifest);
    } catch (error) {
      await deps.store.updateJob(job.jobId, "submitting", { status: "failed", errorCode: "elevenlabs_output_failed", error: `The file was written but manifest.json was not: ${error instanceof Error ? error.message : String(error)}`.slice(0, 2000), outputsJson: JSON.stringify([output]), costUsd, costBasis, chargedChars, finishedAt, updatedAt: finishedAt });
      return;
    }
    await deps.store.updateJob(job.jobId, "submitting", { status: "done", outputsJson: JSON.stringify([output]), costUsd, costBasis, chargedChars, error: null, errorCode: null, finishedAt, updatedAt: finishedAt });
  }

  function track(jobId: string, work: () => Promise<void>): Promise<void> {
    inFlight.add(jobId);
    return work()
      .catch((error) => console.error(`[elevenlabs-speech] job ${jobId}:`, error instanceof Error ? error.message : error))
      .finally(() => inFlight.delete(jobId));
  }

  return {
    /** One pass: fail queued takes when the switch is off (never sent, 0), fail abandoned half-sent ones, start due queued ones. */
    async tick(): Promise<Promise<void>[]> {
      const started: Promise<void>[] = [];
      const settings = await services.getSettings();
      const at = now().getTime();
      for (const job of await deps.store.listJobs({ statuses: ["submitting"], limit: 200 })) {
        if (inFlight.has(job.jobId) || at - job.updatedAt.getTime() < ELEVENLABS_LIMITS.staleSubmittingMs) continue;
        await fail(job, "submitting", { errorCode: "elevenlabs_interrupted", error: "The job was left half-sent; it may have been charged.", charged: true });
      }
      for (const job of (await deps.store.listJobs({ statuses: ["queued"], limit: 200 })).reverse()) {
        if (inFlight.has(job.jobId)) continue;
        if (!settings.enabled) {
          await fail(job, "queued", { errorCode: "elevenlabs_disabled", error: "Speech through ElevenLabs was turned off before the job was sent.", charged: false });
          continue;
        }
        const runnable = job.kind === "speech" ? Boolean(ownEntry(ELEVENLABS_SPEECH_MODELS, job.model)) : job.kind === "sfx" ? job.model === ELEVENLABS_SFX_MODEL : job.kind === "music" && job.model === ELEVENLABS_MUSIC_MODEL;
        if (!runnable) {
          await fail(job, "queued", { errorCode: "elevenlabs_invalid_request", error: `${job.model} is not offered here; the job was not sent.`, charged: false });
          continue;
        }
        if (inFlight.size >= ELEVENLABS_LIMITS.inFlightPerProcess) break;
        if (job.nextAttemptAt && job.nextAttemptAt.getTime() > at) continue;
        started.push(track(job.jobId, () => run(job)));
      }
      return started;
    },

    /** At startup: a job left `submitting` was cut mid-call -- failed at its characters (it may have been charged). */
    async bootSweep(): Promise<number> {
      const stuck = await deps.store.listJobs({ statuses: ["submitting"], limit: 1000 });
      const at = now().getTime();
      for (const job of stuck) {
        if (inFlight.has(job.jobId)) continue;
        // Review item 7: a voice design is sent by its own call, not by this worker -- left alone while that call may still run.
        if (job.kind === "voice_design" && at - job.updatedAt.getTime() < VOICE_DESIGN_CALL_WINDOW_MS) continue;
        await fail(job, "submitting", { errorCode: "elevenlabs_interrupted", error: "The app stopped while the request was with ElevenLabs; it may have been charged.", charged: true });
      }
      return stuck.length;
    },

    async hasActiveJobs(): Promise<boolean> {
      return (await deps.store.listJobs({ statuses: ELEVENLABS_ACTIVE_STATUSES, limit: 1 })).length > 0;
    },

    view: jobView,
  };
}

export type ElevenlabsWorker = ReturnType<typeof createElevenlabsWorker>;
