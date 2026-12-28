import assert from "node:assert/strict";
import test from "node:test";
import { createGamedesignTokenServices } from "@/lib/gamedesign-agent-tokens/services";
import { createProducerTokenServices } from "@/lib/producer-agent-tokens/services";
import type { RoleTokenStore } from "@/lib/role-agent-tokens";
import { DomainError } from "@/lib/shared-domain";
import { createHash } from "node:crypto";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { harness } from "@/test-support/gamedesign-voice-harness";
import { createGamedesignPreviewGetHandler } from "../../voices/[voiceId]/previews/[previewId]/route";
import { createGamedesignFileGetHandler } from "./route";

// BL-300 stage 2 (ADR 0083 §4; coordinator decision 1), from the requirement: the GameDesign agent downloads the raw file of its own
// done sound job over loopback with its own `ytom_gd_` token. The MCP master switch and the loopback check apply; any other token is a
// 401; another role's or a channel's job, an unfinished job, an oversize file and a linked file are refused; every download is logged.

function memoryStore(): RoleTokenStore {
  const rows: Array<{ id: string; tokenHash: string; label: string | null; createdAt: Date; revoked: boolean }> = [];
  return {
    async replace(input) {
      for (const row of rows) row.revoked = true;
      rows.push({ ...input, createdAt: new Date(), revoked: false });
    },
    async revoke() {
      const active = rows.filter((row) => !row.revoked);
      for (const row of active) row.revoked = true;
      return active.length;
    },
    findActiveByHash: async (hash) => rows.find((row) => row.tokenHash === hash && !row.revoked) ?? null,
    findByHash: async (hash) => {
      const row = rows.find((candidate) => candidate.tokenHash === hash);
      return row ? { ...row, revokedAt: row.revoked ? new Date() : null } : null;
    },
    listActive: async () => rows.filter((row) => !row.revoked),
  };
}

const REFUSALS: Record<string, string> = {
  el_factory: "elevenlabs_job_not_found",
  el_running: "elevenlabs_job_not_done",
  el_big: "elevenlabs_file_too_large",
  el_link: "elevenlabs_output_failed",
};

function setup(options: { enabled?: boolean } = {}) {
  const gamedesign = createGamedesignTokenServices({ store: memoryStore() });
  const producer = createProducerTokenServices({ store: memoryStore() });
  const logged: Array<{ tool: string; outcome: string; errorCode: string | null; target: string | null }> = [];
  const reads: string[] = [];
  const handler = createGamedesignFileGetHandler({
    isConnectionEnabled: async () => options.enabled ?? true,
    verifyToken: (token) => gamedesign.verifyToken(token),
    async readFile(jobId) {
      reads.push(jobId);
      if (REFUSALS[jobId]) throw new DomainError({ code: REFUSALS[jobId] as ConstructorParameters<typeof DomainError>[0]["code"], message: `refused ${jobId}` });
      if (jobId !== "el_own") throw new DomainError({ code: "elevenlabs_job_not_found", message: "not found" });
      return { jobId, fileName: "sfx-1.wav", mimeType: "audio/wav", bytes: 8, sha256: "a".repeat(64), data: Buffer.from("RIFFdata") };
    },
    recordCall: async (entry) => void logged.push(entry),
  });
  return { gamedesign, producer, handler, logged, reads };
}

function get(jobId: string, headers: Record<string, string> = {}) {
  return [
    new Request(`http://127.0.0.1:3000/api/mcp/gamedesign/files/${jobId}`, { headers: { host: "127.0.0.1:3000", ...headers } }),
    { params: Promise.resolve({ jobId }) },
  ] as const;
}
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const codeOf = async (response: Response) => ((await response.json()) as { error: { code: string } }).error.code;

test("BL-300: its own done job's file comes back as raw bytes with its type, name and sha256, uncached, and is logged", async () => {
  const { gamedesign, handler, logged } = setup();
  const token = (await gamedesign.issueToken({})).token;
  const response = await handler(...get("el_own", bearer(token)));
  assert.equal(response.status, 200);
  assert.equal(Buffer.from(await response.arrayBuffer()).toString("utf8"), "RIFFdata");
  assert.equal(response.headers.get("content-type"), "audio/wav");
  assert.equal(response.headers.get("content-disposition"), 'attachment; filename="sfx-1.wav"');
  assert.equal(response.headers.get("content-length"), "8");
  assert.equal(response.headers.get("x-content-sha256"), "a".repeat(64));
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(logged, [{ tool: "gamedesign_sfx_download", outcome: "ok", errorCode: null, target: "el_own" }]);
});

test("BL-300: no token, a wrong token, another role's token or a revoked one is a 401 before any file is read", async () => {
  const { gamedesign, producer, handler, reads, logged } = setup();
  const producerToken = (await producer.issueToken({})).token;
  const old = (await gamedesign.issueToken({})).token;
  await gamedesign.issueToken({}); // rotates: the old one is revoked
  const cases: Array<[Record<string, string>, string]> = [
    [{}, "AGENT_TOKEN_REQUIRED"],
    [bearer(`ytom_gd_${"x".repeat(43)}`), "AGENT_TOKEN_INVALID"],
    [bearer(producerToken), "AGENT_TOKEN_INVALID"],
    [bearer(old), "AGENT_TOKEN_INVALID"],
  ];
  for (const [headers, code] of cases) {
    const response = await handler(...get("el_own", headers));
    assert.deepEqual([response.status, await codeOf(response)], [401, code]);
  }
  assert.deepEqual(reads, []);
  assert.deepEqual(logged, []);
});

test("BL-300: the MCP master switch off is a 403; a request not addressed to this computer is a 403", async () => {
  const off = setup({ enabled: false });
  const token = (await off.gamedesign.issueToken({})).token;
  const refused = await off.handler(...get("el_own", bearer(token)));
  assert.deepEqual([refused.status, await codeOf(refused)], [403, "MCP_CONNECTION_DISABLED"]);

  const on = setup();
  const good = (await on.gamedesign.issueToken({})).token;
  const notLoopback: Array<Record<string, string>> = [{ host: "mac-mini.example.ts.net" }, { origin: "https://evil.example" }, { "x-forwarded-for": "100.64.0.7" }];
  for (const headers of notLoopback) {
    const response = await on.handler(...get("el_own", { ...bearer(good), ...headers }));
    assert.deepEqual([response.status, await codeOf(response)], [403, "AGENT_ENDPOINT_NOT_LOOPBACK"]);
  }
  assert.deepEqual([off.reads, on.reads], [[], []]);
});

test("BL-300: another role's or a channel's job, an unfinished job, an oversize file and a linked file are refused and logged", async () => {
  const { gamedesign, handler, logged } = setup();
  const token = (await gamedesign.issueToken({})).token;
  const expected: Array<[string, number, string]> = [
    ["el_factory", 404, "elevenlabs_job_not_found"],
    ["el_running", 409, "elevenlabs_job_not_done"],
    ["el_big", 413, "elevenlabs_file_too_large"],
    ["el_link", 503, "elevenlabs_output_failed"],
  ];
  for (const [jobId, status, code] of expected) {
    const response = await handler(...get(jobId, bearer(token)));
    assert.deepEqual([response.status, await codeOf(response)], [status, code], jobId);
  }
  const bad = await handler(...get("..%2Fsecret", bearer(token)));
  assert.deepEqual([bad.status, await codeOf(bad)], [400, "validation_failed"]);
  assert.deepEqual(
    logged.map((entry) => [entry.outcome, entry.errorCode, entry.target]),
    [...expected.map(([jobId, , code]) => ["error", code, jobId]), ["error", "validation_failed", "..%2Fsecret"]]
  );
});

// -- BL-302 (ADR 0084, GD_VOICE_PLAN.md §14 AC-18) stage 3: the same route serves the role's done voice takes, and a preview route serves
// its voices' previews -- over the REAL elevenlabs-speech services and the role's voice registry (fake ElevenLabs; the harness).

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

async function voiceRoutes() {
  const h = await harness();
  const gamedesign = createGamedesignTokenServices({ store: memoryStore() });
  const token = (await gamedesign.issueToken({})).token;
  const logged: Array<{ tool: string; outcome: string; errorCode: string | null; target: string | null }> = [];
  const gate = { isConnectionEnabled: async () => true, verifyToken: (t: string) => gamedesign.verifyToken(t), recordCall: async (entry: (typeof logged)[number]) => void logged.push(entry) };
  const files = createGamedesignFileGetHandler({ ...gate, readFile: (jobId) => h.speech.readAgentSoundFile(jobId, "gamedesign", "gamedesign"), readVoiceTake: (jobId) => h.voiceFiles.readTake(jobId) });
  const previews = createGamedesignPreviewGetHandler({ ...gate, readPreview: (voiceId, previewId) => h.voiceFiles.readPreview(voiceId, previewId) });
  const preview = (voiceId: string, previewId: string, headers: Record<string, string> = bearer(token)) =>
    previews(new Request(`http://127.0.0.1:3000/api/mcp/gamedesign/voices/${voiceId}/previews/${previewId}`, { headers: { host: "127.0.0.1:3000", ...headers } }), { params: Promise.resolve({ voiceId, previewId }) });
  return { h, token, logged, files, preview };
}

test("BL-302 AC-18: a done voice take downloads with X-Content-SHA256 equal to batch_get's sha256 (logged as gamedesign_voice_download); a channel's or the Factory's job is 404; the role's own sfx still downloads", async () => {
  const { h, token, logged, files } = await voiceRoutes();
  try {
    const made = (await h.gd.submitSpeech({ lines: [{ lineId: "L1", voiceId: "vc_gva", text: "Halt!" }] })) as { batch: { batchId: string; contentHash: string } };
    await h.gd.approve(made.batch.batchId, { contentHash: made.batch.contentHash }, "owner");
    await h.gd.tick();
    await h.runWorker();
    await h.gd.tick();
    const take = ((await h.gd.getBatch({ batchId: made.batch.batchId })) as { takes: Array<{ jobId: string; status: string }> }).takes[0];
    assert.equal(take.status, "done");
    // batch_get's per-take sha256 is the stored output's (what gamedesign_voice_batch_get answers); the fake answers "ID3-" + text.
    const meta = await h.voiceFiles.takeMeta(take.jobId);
    assert.equal(meta?.sha256, sha256("ID3-Halt!"));
    const response = await files(...get(take.jobId, bearer(token)));
    assert.equal(response.status, 200);
    assert.equal(Buffer.from(await response.arrayBuffer()).toString("utf8"), "ID3-Halt!");
    assert.deepEqual([response.headers.get("x-content-sha256"), response.headers.get("content-type"), response.headers.get("content-disposition")], [meta?.sha256, "audio/mpeg", 'attachment; filename="take-1.mp3"']);
    assert.deepEqual(logged.at(-1), { tool: "gamedesign_voice_download", outcome: "ok", errorCode: null, target: take.jobId });

    // A channel's speech job and the Factory's job (both done, with a file) are not the role's: 404, the pre-BL-302 answer and log name.
    const base = h.elStore.jobs.get(take.jobId)!;
    h.elStore.jobs.set("el_channel", { ...base, jobId: "el_channel", channelId: "UC1", createdBy: "factory", requestId: null });
    h.elStore.jobs.set("el_factory_take", { ...base, jobId: "el_factory_take", createdBy: "factory", requestId: null });
    for (const jobId of ["el_channel", "el_factory_take", "el_unknown"]) {
      const refused = await files(...get(jobId, bearer(token)));
      assert.deepEqual([refused.status, await codeOf(refused)], [404, "elevenlabs_job_not_found"], jobId);
      assert.deepEqual(logged.at(-1), { tool: "gamedesign_sfx_download", outcome: "error", errorCode: "elevenlabs_job_not_found", target: jobId });
    }
    // The role's own sound effect still downloads under its own log name.
    const sfx = (await h.speech.createSoundJob({ text: "coin pickup", durationSeconds: 1 }, "gamedesign", "sfx", { agentScope: "gamedesign" })) as { job: { jobId: string } };
    await h.runWorker();
    const sound = await files(...get(sfx.job.jobId, bearer(token)));
    assert.deepEqual([sound.status, Buffer.from(await sound.arrayBuffer()).toString("utf8")], [200, "ID3-sfx"]);
    assert.equal(logged.at(-1)?.tool, "gamedesign_sfx_download");
  } finally {
    await h.cleanup();
  }
});

test("BL-302 AC-18: a preview of the role's own voice downloads with its sha256; a channel's voice is 404; a preview that is a link out of the role folder is elevenlabs_output_failed; bad ids are 400; the gate applies", async () => {
  const { h, token, logged, preview } = await voiceRoutes();
  try {
    const folder = path.join(h.root, "agent-sounds", "gamedesign", "elevenlabs", "voices", "vc_gvc");
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "preview-2.mp3"), "ID3-preview-two");
    await writeFile(path.join(h.root, "outside.mp3"), "ID3-not-the-role's");
    await symlink(path.join(h.root, "outside.mp3"), path.join(folder, "preview-3.mp3"));

    const ok = await preview("vc_gvc", "p2");
    assert.equal(ok.status, 200);
    assert.equal(Buffer.from(await ok.arrayBuffer()).toString("utf8"), "ID3-preview-two");
    assert.deepEqual([ok.headers.get("x-content-sha256"), ok.headers.get("content-type"), ok.headers.get("cache-control")], [sha256("ID3-preview-two"), "audio/mpeg", "no-store"]);
    assert.deepEqual(logged.at(-1), { tool: "gamedesign_voice_preview_download", outcome: "ok", errorCode: null, target: "vc_gvc/p2" });

    const linked = await preview("vc_gvc", "p3");
    assert.deepEqual([linked.status, await codeOf(linked)], [503, "elevenlabs_output_failed"]);
    const channel = await preview("vc_1", "p1");
    assert.deepEqual([channel.status, await codeOf(channel)], [404, "voice_not_found"]);
    for (const [voiceId, previewId] of [["vc_gvc", "p0"], ["vc_gvc", "..%2Fp1"], ["..%2Fvc", "p1"]]) {
      const bad = await preview(voiceId, previewId);
      assert.deepEqual([bad.status, await codeOf(bad)], [400, "validation_failed"], `${voiceId}/${previewId}`);
    }
    assert.deepEqual(logged.slice(1).map((e) => [e.tool, e.errorCode]), [
      ["gamedesign_voice_preview_download", "elevenlabs_output_failed"],
      ["gamedesign_voice_preview_download", "voice_not_found"],
      ["gamedesign_voice_preview_download", "validation_failed"],
      ["gamedesign_voice_preview_download", "validation_failed"],
      ["gamedesign_voice_preview_download", "validation_failed"],
    ]);
    const before = logged.length;
    const noToken = await preview("vc_gvc", "p2", {});
    assert.deepEqual([noToken.status, await codeOf(noToken)], [401, "AGENT_TOKEN_REQUIRED"]);
    const remote = await preview("vc_gvc", "p2", { ...bearer(token), host: "mac-mini.example.ts.net" });
    assert.deepEqual([remote.status, await codeOf(remote)], [403, "AGENT_ENDPOINT_NOT_LOOPBACK"]);
    assert.equal(logged.length, before, "refused before the token check: nothing read, nothing logged");
  } finally {
    await h.cleanup();
  }
});
