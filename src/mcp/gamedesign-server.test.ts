import assert from "node:assert/strict";
import test from "node:test";
import { createAgentTokenServices, type AgentTokenStore } from "@/lib/agent-tokens/services";
import { createFactoryTokenServices } from "@/lib/factory-agent-tokens/services";
import { createGamedesignTokenServices } from "@/lib/gamedesign-agent-tokens/services";
import { createProducerTokenServices } from "@/lib/producer-agent-tokens/services";
import { createProducerMcpEndpoint } from "@/lib/producer-mcp-endpoint";
import type { RoleTokenStore } from "@/lib/role-agent-tokens";
import { DomainError } from "@/lib/shared-domain";
import { createHash } from "node:crypto";
import { gamedesignVoiceRoleSurface } from "@/lib/gamedesign-voice";
import { harness, HOSTNAME } from "@/test-support/gamedesign-voice-harness";
import { FACTORY_TOOL_NAMES } from "./factory-server";
import { createGamedesignMcpServer, gamedesignStatusView, GAMEDESIGN_TOOL_NAMES, GAMEDESIGN_VOICE_TOOL_NAMES, type GamedesignToolDeps } from "./gamedesign-server";
import { PRODUCER_TOOL_NAMES } from "./producer-tools";
import { WORKER_FACTORY_TOOL_NAMES } from "./worker-factory-tools";

// BL-300 (ADR 0083; owner TG 5919) acceptance, from the requirement: the GameDesign agent has its own token type and endpoint (the
// MCP master switch applies; no other role's or a channel's token is accepted); its tools are sound effects ONLY (create, get its own
// job, get its own file, read the ElevenLabs status); every call is logged; a paid create passes the device mutation gate first.

function memoryTokenStore(): RoleTokenStore {
  const rows: Array<{ id: string; tokenHash: string; label: string | null; createdAt: Date; revoked: boolean }> = [];
  return {
    async replace(input) {
      for (const row of rows) row.revoked = true;
      rows.push({ ...input, createdAt: new Date(), revoked: false });
    },
    async revoke() {
      let n = 0;
      for (const row of rows) if (!row.revoked) { row.revoked = true; n++; }
      return n;
    },
    async findActiveByHash(hash) {
      return rows.find((row) => row.tokenHash === hash && !row.revoked) ?? null;
    },
    async findByHash(hash) {
      const row = rows.find((candidate) => candidate.tokenHash === hash);
      return row ? { ...row, revokedAt: row.revoked ? new Date() : null } : null;
    },
    async listActive() {
      return rows.filter((row) => !row.revoked);
    },
  };
}

const STATUS = {
  units: "characters",
  enabled: true,
  keyConfigured: true,
  keyHint: "abcd",
  keyStatus: "ok",
  gatewayEnabled: true,
  limits: { maxCharsPerJob: 2000, maxCharsPerDay: 20000, maxCharsPerMonth: 100000, maxActiveJobs: 3 },
  outputFormats: ["mp3_44100_128"],
  usage: { todayChars: 100, monthChars: 900, activeJobs: 1, account: { todayChars: 300, monthChars: 4000, otherComputers: [{ deviceId: "d2", hostname: "secret-host" }] } },
  monthlyLimit: { source: "elevenlabs_account", limitChars: 30000, usedChars: 4000, resetAt: "2027-01-01T00:00:00.000Z" },
  models: [{ model: "eleven_v4" }],
};

// AC-20 (BL-302, plan §14): every sfx test below runs with a voice factory that THROWS -- the four sfx tools never depend on it.
const BROKEN_VOICE: GamedesignToolDeps["voice"] = {
  surface: async () => {
    throw new Error("the gamedesign-voice module failed to build");
  },
  takeMeta: async () => {
    throw new Error("the gamedesign-voice module failed to build");
  },
};

function setup(options: { enabled?: boolean; gateFails?: boolean; sounds?: Partial<GamedesignToolDeps["sounds"]>; voice?: GamedesignToolDeps["voice"] } = {}) {
  const state = { enabled: options.enabled ?? true, mutationChecks: 0, created: [] as unknown[] };
  const logged: Array<{ tool: string; outcome: string; errorCode: string | null; target?: string | null }> = [];
  const gamedesign = createGamedesignTokenServices({ store: memoryTokenStore() });
  const sounds: GamedesignToolDeps["sounds"] = {
    status: async () => STATUS,
    async create(input) {
      state.created.push(input);
      return { provider: "elevenlabs", job: { jobId: "el_own", status: "queued" } };
    },
    async getJob(jobId) {
      if (jobId !== "el_own") throw new DomainError({ code: "elevenlabs_job_not_found", message: "not found" });
      return { job: { jobId, status: "done" } };
    },
    async readFile(jobId) {
      if (jobId === "el_big") throw new DomainError({ code: "elevenlabs_file_too_large", message: "too large", details: { bytes: 5_000_000, maxBytes: 4_194_304 } });
      if (jobId !== "el_own") throw new DomainError({ code: "elevenlabs_job_not_found", message: "not found" });
      return { jobId, fileName: "sfx-1.mp3", mimeType: "audio/mpeg", bytes: 7, sha256: "f".repeat(64), data: Buffer.from("ID3-sfx") };
    },
    ...options.sounds,
  };
  const endpoint = createProducerMcpEndpoint({
    roleName: "GameDesign",
    isConnectionEnabled: async () => state.enabled,
    verifyToken: (token) => gamedesign.verifyToken(token),
    createServer: ({ session }) =>
      createGamedesignMcpServer({
        sounds,
        voice: options.voice ?? BROKEN_VOICE,
        async assertMutationAllowed() {
          state.mutationChecks++;
          if (options.gateFails) throw Object.assign(new Error("recovery"), { code: "device_in_recovery_mode" });
        },
        reverify: () => session.reverify(),
        recordCall: async (entry) => void logged.push(entry),
        noteRecorded: (tool) => session.noteRecorded(tool, null),
        origin: "http://127.0.0.1:3000",
      }),
    isProducerTool: (name) => GAMEDESIGN_TOOL_NAMES.includes(name),
    recordRefusedCall: async (call) => void logged.push({ tool: call.tool, outcome: "error", errorCode: call.errorCode }),
  });
  return { endpoint, gamedesign, state, logged };
}

function rpc(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://127.0.0.1:3000/api/mcp/gamedesign", {
    method: "POST",
    headers: { host: "127.0.0.1:3000", "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
  });
}
const LIST_TOOLS = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
const call = (name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
async function toolResult(response: Response) {
  const body = await response.json();
  return { isError: Boolean(body.result.isError), payload: JSON.parse(body.result.content[0].text) as Record<string, unknown> };
}

test("BL-300: the GameDesign token is its own type -- ytom_gd_, and the Producer's, the Factory's or a channel token is refused with 401", async () => {
  const { endpoint, gamedesign } = setup();
  const issued = await gamedesign.issueToken({});
  assert.match(issued.token, /^ytom_gd_[A-Za-z0-9_-]{43}$/);
  const producerToken = (await createProducerTokenServices({ store: memoryTokenStore() }).issueToken({})).token;
  const factoryToken = (await createFactoryTokenServices({ store: memoryTokenStore() }).issueToken({})).token;
  for (const wrong of [producerToken, factoryToken, `ytom_ch_${"a".repeat(43)}`, `ytom_gd_${"a".repeat(43)}`, "garbage"]) {
    const response = await endpoint.handle(rpc(LIST_TOOLS, bearer(wrong)));
    assert.equal(response.status, 401, wrong.slice(0, 8));
    assert.equal(((await response.json()) as { error: { code: string } }).error.code, "AGENT_TOKEN_INVALID");
  }
  assert.equal((await endpoint.handle(rpc(LIST_TOOLS))).status, 401, "no token");
  // Another role's token cannot even be imported as a GameDesign one.
  await assert.rejects(gamedesign.importToken({ token: producerToken }), (error: unknown) => (error as { code?: string }).code === "AGENT_TOKEN_IMPORT_MALFORMED");
  // Revoked: refused on the next request.
  assert.equal((await endpoint.handle(rpc(LIST_TOOLS, bearer(issued.token)))).status, 200);
  await gamedesign.revokeToken();
  assert.equal((await endpoint.handle(rpc(LIST_TOOLS, bearer(issued.token)))).status, 401);
});

test("BL-300: the MCP master switch applies -- off refuses the GameDesign endpoint with 403 before any tool", async () => {
  const { endpoint, gamedesign, logged } = setup({ enabled: false });
  const token = (await gamedesign.issueToken({})).token;
  const response = await endpoint.handle(rpc(call("gamedesign_sfx_create_job", { text: "ding" }), bearer(token)));
  assert.equal(response.status, 403);
  assert.equal(((await response.json()) as { error: { code: string } }).error.code, "MCP_CONNECTION_DISABLED");
  assert.equal(logged.length, 0);
});

// The requirement changed (BL-302, ADR 0084, owner TG 7063/7075): the closed list grows from the four sfx tools to twelve -- the eight
// gamedesign_voice_* tools are added; still nothing about channels, YouTube, music or another role.
test("BL-300/BL-302: exactly the four sound-effect tools and the eight voice-batch tools are listed -- no channels, YouTube, music or anything else", async () => {
  const { endpoint, gamedesign, logged } = setup();
  const token = (await gamedesign.issueToken({})).token;
  const body = (await (await endpoint.handle(rpc(LIST_TOOLS, bearer(token)))).json()) as { result: { tools: Array<{ name: string }> } };
  const names = body.result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    "gamedesign_sfx_create_job",
    "gamedesign_sfx_get_file",
    "gamedesign_sfx_get_job",
    "gamedesign_sfx_get_status",
    "gamedesign_voice_batch_get",
    "gamedesign_voice_batch_list",
    "gamedesign_voice_batch_submit",
    "gamedesign_voice_batch_withdraw",
    "gamedesign_voice_design_submit",
    "gamedesign_voice_get_status",
    "gamedesign_voice_list",
    "gamedesign_voice_pick",
  ]);
  // A tool of another role is unknown here, and the refusal is logged.
  for (const name of ["factory_sfx_create_job", "factory_music_create_job", "factory_speech_create_job", "producer_list_channels"]) {
    const response = await endpoint.handle(rpc(call(name, { channelId: "UC1", text: "x" }), bearer(token)));
    const answer = (await response.json()) as { result?: { isError?: boolean }; error?: unknown };
    assert.ok(answer.error || answer.result?.isError, name);
  }
  assert.deepEqual(logged.map((entry) => [entry.tool, entry.errorCode]), [
    ["factory_sfx_create_job", "TOOL_NOT_FOUND"],
    ["factory_music_create_job", "TOOL_NOT_FOUND"],
    ["factory_speech_create_job", "TOOL_NOT_FOUND"],
    ["producer_list_channels", "TOOL_NOT_FOUND"],
  ]);
});

test("BL-300: create passes the device mutation gate first (a dry run does not), and every call is logged with its job", async () => {
  const { endpoint, gamedesign, state, logged } = setup();
  const token = (await gamedesign.issueToken({})).token;
  const made = await toolResult(await endpoint.handle(rpc(call("gamedesign_sfx_create_job", { text: "coin pickup", durationSeconds: 1.2 }), bearer(token))));
  assert.equal(made.isError, false);
  assert.deepEqual(state.created, [{ text: "coin pickup", durationSeconds: 1.2 }], "the role's input reaches the module unchanged (no channel added here)");
  assert.equal(state.mutationChecks, 1);
  await endpoint.handle(rpc(call("gamedesign_sfx_create_job", { text: "coin pickup", dryRun: true }), bearer(token)));
  assert.equal(state.mutationChecks, 1, "a dry run is a read");
  const notMine = await toolResult(await endpoint.handle(rpc(call("gamedesign_sfx_get_job", { jobId: "el_factory" }), bearer(token))));
  assert.deepEqual([notMine.isError, (notMine.payload.error as { code: string }).code], [true, "elevenlabs_job_not_found"]);
  assert.deepEqual(logged.map((entry) => [entry.tool, entry.outcome, entry.errorCode, entry.target]), [
    ["gamedesign_sfx_create_job", "ok", null, "el_own"],
    ["gamedesign_sfx_create_job", "ok", null, "el_own"],
    ["gamedesign_sfx_get_job", "error", "elevenlabs_job_not_found", "el_factory"],
  ]);
});

test("BL-300: a create naming a channel or a video is refused before anything is made, and logged once", async () => {
  const { endpoint, gamedesign, state, logged } = setup();
  const token = (await gamedesign.issueToken({})).token;
  for (const extra of [{ channelId: "UC1" }, { videoNumber: "V49" }]) {
    const answer = (await (await endpoint.handle(rpc(call("gamedesign_sfx_create_job", { text: "ding", ...extra }), bearer(token)))).json()) as { result?: { isError?: boolean }; error?: unknown };
    assert.ok(answer.error || answer.result?.isError);
  }
  assert.equal(state.created.length, 0);
  assert.equal(state.mutationChecks, 0);
  assert.equal(logged.length, 2, JSON.stringify(logged));
  assert.ok(logged.every((entry) => entry.tool === "gamedesign_sfx_create_job" && entry.outcome === "error"));
});

test("BL-300: a refused mutation gate stops a paid create before the module is called", async () => {
  const { endpoint, gamedesign, state } = setup({ gateFails: true });
  const token = (await gamedesign.issueToken({})).token;
  const refused = await toolResult(await endpoint.handle(rpc(call("gamedesign_sfx_create_job", { text: "ding" }), bearer(token))));
  assert.deepEqual([refused.isError, (refused.payload.error as { code: string }).code], [true, "device_in_recovery_mode"]);
  assert.equal(state.created.length, 0);
});

// BL-300 stage 2 (coordinator decision 1, ADR 0083 §4): the requirement changed -- base64 inside a tool answer is unusable for a
// model (it would have to retype the bytes), so the tool now answers metadata and a loopback download address, never the bytes.
test("BL-300: the file tool answers its own file's name, mime, size, sha256 and download address -- never the bytes; others' and oversize files are refused", async () => {
  const { endpoint, gamedesign } = setup();
  const token = (await gamedesign.issueToken({})).token;
  const file = await toolResult(await endpoint.handle(rpc(call("gamedesign_sfx_get_file", { jobId: "el_own" }), bearer(token))));
  assert.equal(file.isError, false);
  assert.deepEqual(file.payload, {
    jobId: "el_own",
    fileName: "sfx-1.mp3",
    mimeType: "audio/mpeg",
    bytes: 7,
    sha256: "f".repeat(64),
    downloadPath: "/api/mcp/gamedesign/files/el_own",
    downloadUrl: "http://127.0.0.1:3000/api/mcp/gamedesign/files/el_own",
  });
  for (const [jobId, code] of [["el_factory", "elevenlabs_job_not_found"], ["el_big", "elevenlabs_file_too_large"]]) {
    const refused = await toolResult(await endpoint.handle(rpc(call("gamedesign_sfx_get_file", { jobId }), bearer(token))));
    assert.deepEqual([refused.isError, (refused.payload.error as { code: string }).code], [true, code]);
  }
});

test("BL-300: the status read shows the switch, limits and credits used/left -- never the key hint, other computers or models", () => {
  const view = gamedesignStatusView(STATUS);
  assert.deepEqual(view, {
    enabled: true,
    keyConfigured: true,
    gatewayEnabled: true,
    units: "credits",
    creditsPerSecond: 40,
    limits: { maxCreditsPerJob: 2000, maxCreditsPerDay: 20000, maxCreditsPerMonth: 100000, maxActiveJobs: 3 },
    used: { todayCredits: 300, monthCredits: 4000, activeJobs: 1 },
    month: { limitCredits: 30000, usedCredits: 4000, leftCredits: 26000, resetAt: "2027-01-01T00:00:00.000Z" },
    outputFormats: ["mp3_44100_128"],
  });
  assert.doesNotMatch(JSON.stringify(view), /abcd|secret-host|eleven_v4/);
});

// Review fix (ADR 0083 §1): the module's own answers carry this computer's and other computers' usage (names, ids, USD) and each
// output's absolute path and the actor. The role's answers are rebuilt from an allowlist, so none of it -- nor anything new -- passes.
const LEAKY_USAGE = { todayChars: 100, monthChars: 900, activeChars: 40, activeJobs: 1, todayUsd: 0.12, monthUsd: 3.4, account: { ...STATUS.usage.account, todayUsd: 0.5, monthUsd: 7.7, keyKnown: true, otherComputers: [{ deviceId: "d2", hostname: "secret-host", todayChars: 200, monthChars: 3100, todayUsd: 0.38, monthUsd: 4.3, updatedAt: "2026-12-18T09:00:00.000Z", stale: false }] } };
const LEAKY_JOB = {
  jobId: "el_own",
  channelId: "agent:gamedesign",
  requestId: "req-1",
  kind: "sfx",
  model: "eleven_text_to_sound_v2",
  text: "coin pickup",
  params: { durationSeconds: 1.5, promptInfluence: 0.3, loop: false, outputFormat: "mp3_44100_128", internal: "x" },
  status: "done",
  chars: 60,
  chargedChars: 60,
  estimateUsd: 0.0117,
  costUsd: 0.0117,
  costBasis: "list_price",
  outputs: [{ path: "elevenlabs/el_own/sfx-1.mp3", localPath: "/Users/someone/Library/Application Support/YTM/agents/gamedesign/elevenlabs/el_own/sfx-1.mp3", kind: "audio", mimeType: "audio/mpeg", bytes: 7, sha256: "f".repeat(64), sampleRateHz: 44100, durationSeconds: 1.5, assetId: null, note: null }],
  error: null,
  errorCode: null,
  attempts: 1,
  createdBy: "gamedesign",
  createdAt: "2026-12-18T10:00:00.000Z",
  submittedAt: "2026-12-18T10:00:01.000Z",
  finishedAt: "2026-12-18T10:00:03.000Z",
  video: null,
  extraField: "never shown",
};
const ROLE_JOB = {
  jobId: "el_own",
  requestId: "req-1",
  kind: "sfx",
  model: "eleven_text_to_sound_v2",
  text: "coin pickup",
  params: { durationSeconds: 1.5, promptInfluence: 0.3, loop: false, outputFormat: "mp3_44100_128" },
  status: "done",
  chars: 60,
  chargedChars: 60,
  outputs: [{ fileName: "sfx-1.mp3", mimeType: "audio/mpeg", bytes: 7, sha256: "f".repeat(64), durationSeconds: 1.5 }],
  error: null,
  errorCode: null,
  createdAt: "2026-12-18T10:00:00.000Z",
  finishedAt: "2026-12-18T10:00:03.000Z",
};
const FORBIDDEN = /secret-host|d2|localPath|\/Users\/|Usd|createdBy|agent:gamedesign|extraField|internal/;

test("BL-300 review: a dry run answers credits, whether it fits and credits used -- never other computers, ids, USD or anything else", async () => {
  const dryRunAnswer = {
    dryRun: true,
    kind: "sfx",
    chars: 1200,
    credits: 1200,
    creditsNote: "no duration: 1200 credits (30 s) reserved, counted at 40 per second of the result",
    estimateUsd: 0.234,
    allowed: false,
    refusal: { code: "elevenlabs_limit_exceeded", message: "300 characters used or reserved today + 1200 is over the daily limit of 1000.", details: { limit: "per_day", limitChars: 1000, usedChars: 300, chars: 1200 } },
    usage: LEAKY_USAGE,
  };
  const { endpoint, gamedesign } = setup({ sounds: { create: async () => dryRunAnswer } });
  const token = (await gamedesign.issueToken({})).token;
  const answer = await toolResult(await endpoint.handle(rpc(call("gamedesign_sfx_create_job", { text: "coin pickup", dryRun: true }), bearer(token))));
  assert.equal(answer.isError, false);
  assert.deepEqual(answer.payload, {
    dryRun: true,
    credits: 1200,
    creditsNote: "no duration: 1200 credits (30 s) reserved, counted at 40 per second of the result",
    allowed: false,
    refusal: { code: "elevenlabs_limit_exceeded", message: "300 characters used or reserved today + 1200 is over the daily limit of 1000.", details: { limit: "per_day" } },
    used: { todayCredits: 300, monthCredits: 4000, activeJobs: 1 },
  });
  assert.doesNotMatch(JSON.stringify(answer.payload), FORBIDDEN);
});

test("BL-300 review: a made job and a read job show the prompt, status, credits and file names -- never a path, price, actor or scope id", async () => {
  const { endpoint, gamedesign } = setup({
    sounds: {
      create: async () => ({ provider: "elevenlabs", job: { ...LEAKY_JOB, status: "queued", outputs: [] }, usage: LEAKY_USAGE }),
      getJob: async () => ({ job: LEAKY_JOB, usage: LEAKY_USAGE }),
    },
  });
  const token = (await gamedesign.issueToken({})).token;
  const made = await toolResult(await endpoint.handle(rpc(call("gamedesign_sfx_create_job", { text: "coin pickup" }), bearer(token))));
  assert.deepEqual(made.payload, { provider: "elevenlabs", job: { ...ROLE_JOB, status: "queued", outputs: [] } });
  assert.doesNotMatch(JSON.stringify(made.payload), FORBIDDEN);
  const read = await toolResult(await endpoint.handle(rpc(call("gamedesign_sfx_get_job", { jobId: "el_own" }), bearer(token))));
  assert.deepEqual(read.payload, { job: ROLE_JOB });
  assert.doesNotMatch(JSON.stringify(read.payload), FORBIDDEN);
});

test("BL-300 review: a real GameDesign token is refused by the Producer's, the Factory's and the channel endpoint's verifiers", async () => {
  // One store holds the issued token's hash for every role, and the channel store answers a row for any hash: only the token type can
  // refuse it, never a missing row.
  const shared = memoryTokenStore();
  const token = (await createGamedesignTokenServices({ store: shared }).issueToken({})).token;
  assert.match(token, /^ytom_gd_/);
  const invalid = (error: unknown) => (error as { code?: string }).code === "AGENT_TOKEN_INVALID";
  await assert.rejects(createProducerTokenServices({ store: shared }).verifyToken(token), invalid, "Producer");
  await assert.rejects(createFactoryTokenServices({ store: shared }).verifyToken(token), invalid, "Factory");
  const anyRow = { id: "t1", channelId: "UCchannel00000000000000", userId: "u1", tokenHash: "x", label: null, createdAt: new Date() };
  const channelStore: AgentTokenStore = {
    replace: async () => undefined,
    revokeForChannel: async () => 0,
    findActiveByHash: async (tokenHash) => ({ ...anyRow, tokenHash }),
    findByHash: async (tokenHash) => ({ ...anyRow, tokenHash, revokedAt: null }),
    listActive: async () => [anyRow],
  };
  const channel = createAgentTokenServices({ store: channelStore, getChannelConnectedUserId: async () => "u1", getLiveChannelIdForUser: async () => anyRow.channelId });
  await assert.rejects(channel.verifyToken(token), invalid, "channel /api/mcp");
});

// -- BL-302 (ADR 0084, GD_VOICE_PLAN.md §14) stage 3: the eight voice tools over the REAL gamedesign-voice service, elevenlabs-speech
// services and worker and the role's voice registry (fake ElevenLabs; `src/test-support/gamedesign-voice-harness.ts`). Expected values
// are worked out by hand from the plan's acceptance criteria. The owner's decision is the service's owner surface (the Web UI's, stage 4):
// no tool can make it.

type ToolAnswer = { isError: boolean; payload: Record<string, unknown> };
const errorCode = (answer: ToolAnswer) => (answer.payload.error as { code: string } | undefined)?.code;
const batchOf = (answer: ToolAnswer) => answer.payload.batch as { batchId: string; kind: string; status: string; contentHash: string; quote: Record<string, unknown>; progress: Record<string, number> };

/** AC-17 over every answer a test got, refusals included (their message and details too). */
function assertNoSecrets(answers: ToolAnswer[], root: string): void {
  const text = JSON.stringify(answers.map((a) => a.payload));
  for (const secret of ["estimateUsd", "costUsd", "Usd", "localPath", "providerVoiceId", "createdBy", HOSTNAME, "agent:gamedesign", "gamedesign-voice", "el_guard", "el_child", "el_sumire", root]) assert.ok(!text.includes(secret), secret);
}

async function voiceSetup(options: { gateFails?: boolean } = {}) {
  const h = await harness();
  const sounds: GamedesignToolDeps["sounds"] = {
    status: async () => (await h.speech.getStatus()) as Record<string, unknown>,
    create: async (input) => ({ provider: "elevenlabs", ...((await h.speech.createSoundJob(input, "gamedesign", "sfx", { agentScope: "gamedesign" })) as Record<string, unknown>) }),
    getJob: async (jobId) => (await h.speech.getAgentSoundJob(jobId, "gamedesign", "gamedesign")) as Record<string, unknown>,
    readFile: (jobId) => h.speech.readAgentSoundFile(jobId, "gamedesign", "gamedesign"),
  };
  const s = setup({ sounds, gateFails: options.gateFails, voice: { surface: async () => gamedesignVoiceRoleSurface(h.gd), takeMeta: (jobId) => h.voiceFiles.takeMeta(jobId) } });
  const token = (await s.gamedesign.issueToken({})).token;
  const answers: ToolAnswer[] = [];
  const tool = async (name: string, args: Record<string, unknown> = {}): Promise<ToolAnswer> => {
    const answer = await toolResult(await s.endpoint.handle(rpc(call(name, args), bearer(token))));
    answers.push(answer);
    return answer;
  };
  /** Ticks the runner and runs the ElevenLabs worker until nothing is left to send. */
  const renderAll = async () => {
    for (let i = 0; i < 6; i += 1) {
      await h.gd.tick();
      await h.runWorker();
    }
    await h.gd.tick();
  };
  return { h, ...s, tool, answers, renderAll };
}

test("BL-302 AC-20: with a voice module that fails to build, each of the eight voice tools answers gamedesign_voice_unavailable (logged); the sfx tools still answer", async () => {
  const { endpoint, gamedesign, logged } = setup();
  const token = (await gamedesign.issueToken({})).token;
  const args: Record<string, Record<string, unknown>> = {
    gamedesign_voice_get_status: {},
    gamedesign_voice_list: {},
    gamedesign_voice_design_submit: { voices: [{ name: "Sentry", description: "a stern young sentry" }] },
    gamedesign_voice_pick: { voiceId: "vc_gvc", previewId: "p1" },
    gamedesign_voice_batch_submit: { lines: [{ lineId: "L1", voiceId: "vc_gva", text: "Halt!" }] },
    gamedesign_voice_batch_get: { batchId: "gdb_0000000000000001" },
    gamedesign_voice_batch_list: {},
    gamedesign_voice_batch_withdraw: { batchId: "gdb_0000000000000001" },
  };
  assert.deepEqual(Object.keys(args).sort(), [...GAMEDESIGN_VOICE_TOOL_NAMES].sort());
  for (const [name, input] of Object.entries(args)) {
    const answer = await toolResult(await endpoint.handle(rpc(call(name, input), bearer(token))));
    assert.deepEqual([answer.isError, errorCode(answer)], [true, "gamedesign_voice_unavailable"], name);
  }
  assert.deepEqual(logged.map((entry) => [entry.tool, entry.errorCode]), Object.keys(args).map((name) => [name, "gamedesign_voice_unavailable"]));
  const sfx = await toolResult(await endpoint.handle(rpc(call("gamedesign_sfx_get_status"), bearer(token))));
  assert.equal(sfx.isError, false);
});

test("BL-302 AC-1/AC-3/AC-18/AC-17: a speech batch through the tools -- the quote by hand, a dry run stores nothing, it waits for the owner, then per-take files; no answer carries USD, a path, a provider voice id, the actor, the scope id or the hostname", async () => {
  const { h, tool, answers, logged, renderAll } = await voiceSetup();
  try {
    const lines = [{ lineId: "L1", voiceId: "vc_gva", text: "Halt! Who goes there?" }, { lineId: "L2", voiceId: "vc_gva", text: "Run!" }];
    // AC-1: (21 + 4) characters x 2 takes = 50 characters = 50 credits; all of it voice "Guard".
    const dry = await tool("gamedesign_voice_batch_submit", { lines, takes: 2, dryRun: true });
    assert.equal(dry.isError, false, JSON.stringify(dry.payload));
    const quote = dry.payload.quote as Record<string, unknown>;
    assert.deepEqual([dry.payload.dryRun, dry.payload.allowed, dry.payload.refusal, quote.characters, quote.credits, quote.takes, (quote.fits as Record<string, unknown>).today], [true, true, null, 50, 50, 4, true]);
    assert.deepEqual(quote.perVoice, [{ voiceId: "vc_gva", name: "Guard", lines: 2, characters: 50 }]);
    assert.equal(h.store.batches.size, 0, "a dry run stores nothing");
    const made = await tool("gamedesign_voice_batch_submit", { lines, takes: 2, note: "gate guard" });
    const batch = batchOf(made);
    assert.deepEqual([made.isError, batch.status, batch.quote.credits, batch.contentHash], [false, "pending_approval", 50, dry.payload.contentHash]);
    assert.deepEqual(logged.at(-1), { tool: "gamedesign_voice_batch_submit", outcome: "ok", errorCode: null, target: batch.batchId });
    // AC-3: unapproved, nothing is sent after any number of ticks.
    await renderAll();
    assert.deepEqual([h.speechJobs().length, h.calls.length, batchOf(await tool("gamedesign_voice_batch_get", { batchId: batch.batchId })).status], [0, 0, "pending_approval"]);
    // The owner approves in the Web UI (stage 4's route); then the runner voices the 4 takes.
    await h.gd.approve(batch.batchId, { contentHash: batch.contentHash }, "owner");
    await renderAll();
    const got = await tool("gamedesign_voice_batch_get", { batchId: batch.batchId });
    assert.deepEqual([batchOf(got).status, batchOf(got).progress.done, batchOf(got).progress.chargedCredits], ["done", 4, 50]);
    const takes = got.payload.takes as Array<Record<string, unknown>>;
    assert.deepEqual(takes.map((t) => [t.lineId, t.take, t.status]), [["L1", 1, "done"], ["L1", 2, "done"], ["L2", 1, "done"], ["L2", 2, "done"]]);
    // The fake ElevenLabs answers the bytes "ID3-" + text for every take.
    const first = takes[0];
    assert.deepEqual([first.fileName, first.mimeType, first.bytes, first.sha256], ["take-1.mp3", "audio/mpeg", 25, createHash("sha256").update("ID3-Halt! Who goes there?").digest("hex")]);
    assert.equal(first.downloadPath, `/api/mcp/gamedesign/files/${first.jobId}`);
    assert.equal(first.downloadUrl, `http://127.0.0.1:3000/api/mcp/gamedesign/files/${first.jobId}`);
    const listed = await tool("gamedesign_voice_batch_list", {});
    assert.deepEqual((listed.payload.batches as Array<{ batchId: string }>).map((b) => b.batchId), [batch.batchId]);
    await tool("gamedesign_voice_get_status");
    await tool("gamedesign_voice_list", {});
    // AC-17 over every answer of this test.
    assert.ok(answers.every((a) => !a.isError), JSON.stringify(answers.filter((a) => a.isError)));
    assertNoSecrets(answers, h.root);
  } finally {
    await h.cleanup();
  }
});

test("BL-302 AC-9 (amended, owner's Q7): with the ElevenLabs switch off the three spending tools refuse elevenlabs_disabled and store nothing; a dry run answers allowed false", async () => {
  const { h, tool, answers } = await voiceSetup();
  try {
    await h.speech.updateSettings({ enabled: false });
    const calls: Array<[string, Record<string, unknown>]> = [
      ["gamedesign_voice_batch_submit", { lines: [{ lineId: "L1", voiceId: "vc_gva", text: "Halt!" }] }],
      ["gamedesign_voice_design_submit", { voices: [{ name: "Sentry", description: "a stern young sentry" }] }],
      ["gamedesign_voice_pick", { voiceId: "vc_gvc", previewId: "p1" }],
    ];
    for (const [name, args] of calls) assert.equal(errorCode(await tool(name, args)), "elevenlabs_disabled", name);
    const dry = await tool("gamedesign_voice_batch_submit", { lines: [{ lineId: "L1", voiceId: "vc_gva", text: "Halt!" }], dryRun: true });
    assert.deepEqual([dry.payload.allowed, (dry.payload.refusal as { code: string }).code], [false, "elevenlabs_disabled"]);
    assert.deepEqual([h.store.batches.size, h.calls.length], [0, 0]);
    assert.equal((await tool("gamedesign_voice_get_status")).payload.elevenlabsEnabled, false);
    assertNoSecrets(answers, h.root);
  } finally {
    await h.cleanup();
  }
});

test("BL-302: the voice writes pass the device mutation gate first (a dry run does not)", async () => {
  const { h, tool, state } = await voiceSetup({ gateFails: true });
  try {
    const lines = [{ lineId: "L1", voiceId: "vc_gva", text: "Halt!" }];
    assert.equal(errorCode(await tool("gamedesign_voice_batch_submit", { lines })), "device_in_recovery_mode");
    assert.equal(errorCode(await tool("gamedesign_voice_pick", { voiceId: "vc_gvc", previewId: "p1" })), "device_in_recovery_mode");
    assert.equal(errorCode(await tool("gamedesign_voice_batch_withdraw", { batchId: "gdb_0000000000000001" })), "device_in_recovery_mode");
    assert.equal((await tool("gamedesign_voice_batch_submit", { lines, dryRun: true })).isError, false);
    assert.deepEqual([state.mutationChecks, h.store.batches.size, h.calls.length], [3, 0, 0]);
  } finally {
    await h.cleanup();
  }
});

test("BL-302 AC-11: through the tools the role sees only its own batches and voices; a channel voice is unknown; a take's job is not an sfx job; no other role lists a voice tool", async () => {
  const { h, tool, answers } = await voiceSetup();
  try {
    assert.equal(errorCode(await tool("gamedesign_voice_batch_get", { batchId: "gdb_00000000000000ff" })), "gamedesign_batch_not_found");
    const voices = (await tool("gamedesign_voice_list", {})).payload.voices as Array<{ voiceId: string }>;
    assert.deepEqual(voices.map((v) => v.voiceId).sort(), ["vc_gva", "vc_gvb", "vc_gvc"]);
    const refused = await tool("gamedesign_voice_batch_submit", { lines: [{ lineId: "L1", voiceId: "vc_1", text: "Hi" }] });
    assert.deepEqual([errorCode(refused), (refused.payload.error as { details: { voiceId: string } }).details.voiceId], ["voice_not_approved", "vc_1"]);
    const made = batchOf(await tool("gamedesign_voice_batch_submit", { lines: [{ lineId: "L1", voiceId: "vc_gva", text: "Halt!" }] }));
    await h.gd.approve(made.batchId, { contentHash: made.contentHash }, "owner");
    await h.gd.tick();
    const jobId = ((await tool("gamedesign_voice_batch_get", { batchId: made.batchId })).payload.takes as Array<{ jobId: string }>)[0].jobId;
    assert.ok(jobId, "the take has its ElevenLabs job");
    assert.equal(errorCode(await tool("gamedesign_sfx_get_job", { jobId })), "elevenlabs_job_not_found");
    for (const names of [FACTORY_TOOL_NAMES as readonly string[], PRODUCER_TOOL_NAMES, WORKER_FACTORY_TOOL_NAMES]) assert.deepEqual(names.filter((name) => name.startsWith("gamedesign_")), []);
    assertNoSecrets(answers, h.root);
  } finally {
    await h.cleanup();
  }
});

test("BL-302 AC-16: withdraw through the tool -- pending → withdrawn (the owner can no longer approve); approved with 3 of 6 sent → stopped, the unsent 3 cancelled; withdrawn twice → refused", async () => {
  const { h, tool, logged, answers } = await voiceSetup();
  try {
    const lines = ["L1", "L2", "L3"].map((lineId) => ({ lineId, voiceId: "vc_gva", text: "x".repeat(10) }));
    const a = batchOf(await tool("gamedesign_voice_batch_submit", { lines }));
    assert.equal(batchOf(await tool("gamedesign_voice_batch_withdraw", { batchId: a.batchId })).status, "withdrawn");
    assert.deepEqual(logged.at(-1), { tool: "gamedesign_voice_batch_withdraw", outcome: "ok", errorCode: null, target: a.batchId });
    await assert.rejects(h.gd.approve(a.batchId, { contentHash: a.contentHash }, "owner"), (error: unknown) => (error as { code?: string }).code === "gamedesign_batch_invalid_state");
    const b = batchOf(await tool("gamedesign_voice_batch_submit", { lines: lines.map((l) => ({ ...l, text: "w".repeat(10) })), takes: 2 }));
    await h.gd.approve(b.batchId, { contentHash: b.contentHash }, "owner");
    await h.gd.tick();
    await h.runWorker(); // 2 sent and done
    await h.gd.tick(); // 2 more queued
    const third = h.speechJobs().find((j) => j.status === "queued")!;
    h.elStore.jobs.set(third.jobId, { ...third, status: "submitting" }); // the 3rd is already on its way to ElevenLabs
    const stopped = await tool("gamedesign_voice_batch_withdraw", { batchId: b.batchId });
    assert.equal(batchOf(stopped).status, "stopped");
    const takes = (await tool("gamedesign_voice_batch_get", { batchId: b.batchId })).payload.takes as Array<{ status: string }>;
    assert.deepEqual(["done", "created", "cancelled"].map((status) => takes.filter((t) => t.status === status).length), [2, 1, 3]);
    assert.equal(errorCode(await tool("gamedesign_voice_batch_withdraw", { batchId: b.batchId })), "gamedesign_batch_invalid_state");
    assertNoSecrets(answers, h.root);
  } finally {
    await h.cleanup();
  }
});

test("BL-302 AC-25/AC-21: a design batch through the tools; after the owner's yes the drafts list three downloadable previews; pick p2 saves once and a speech batch may name it; pick again or a channel voice is refused", async () => {
  const { h, tool, logged, renderAll, answers } = await voiceSetup();
  try {
    const design = await tool("gamedesign_voice_design_submit", { voices: [{ name: "Sentry", description: "a stern young sentry", previewText: "s".repeat(120) }, { name: "Kid", description: "a cheeky small kid", previewText: "k".repeat(150) }] });
    const d = batchOf(design);
    assert.deepEqual([d.status, d.kind, d.quote.characters, d.quote.credits, d.quote.voices], ["pending_approval", "design", 270, 270, 2]);
    await renderAll();
    assert.equal(h.calls.filter((c) => c.method === "designVoice").length, 0, "nothing before the owner's yes");
    await h.gd.approve(d.batchId, { contentHash: d.contentHash }, "owner");
    await renderAll();
    assert.equal(h.calls.filter((c) => c.method === "designVoice").length, 2);
    const drafts = ((await tool("gamedesign_voice_list", { status: "draft" })).payload.voices as Array<{ voiceId: string; name: string; previews: Array<{ previewId: string; downloadPath: string; downloadUrl: string }> }>).filter((v) => v.name === "Sentry");
    assert.equal(drafts.length, 1);
    const sentry = drafts[0];
    assert.deepEqual(sentry.previews.map((p) => p.previewId), ["p1", "p2", "p3"]);
    assert.equal(sentry.previews[1].downloadPath, `/api/mcp/gamedesign/voices/${sentry.voiceId}/previews/p2`);
    assert.equal(sentry.previews[1].downloadUrl, `http://127.0.0.1:3000/api/mcp/gamedesign/voices/${sentry.voiceId}/previews/p2`);
    const picked = await tool("gamedesign_voice_pick", { voiceId: sentry.voiceId, previewId: "p2" });
    const voice = picked.payload.voice as { status: string; approvedPreviewId: string };
    assert.deepEqual([voice.status, voice.approvedPreviewId], ["approved", "p2"]);
    assert.deepEqual(logged.at(-1), { tool: "gamedesign_voice_pick", outcome: "ok", errorCode: null, target: sentry.voiceId });
    assert.equal(h.calls.filter((c) => c.method === "createVoiceFromDesign").length, 1);
    assert.equal(batchOf(await tool("gamedesign_voice_batch_submit", { lines: [{ lineId: "s1", voiceId: sentry.voiceId, text: "Stop right there." }] })).status, "pending_approval");
    assert.equal(errorCode(await tool("gamedesign_voice_pick", { voiceId: sentry.voiceId, previewId: "p1" })), "voice_invalid_state");
    assert.equal(errorCode(await tool("gamedesign_voice_pick", { voiceId: "vc_1", previewId: "p1" })), "voice_not_found");
    assert.equal(h.calls.filter((c) => c.method === "createVoiceFromDesign").length, 1);
    assertNoSecrets(answers, h.root);
  } finally {
    await h.cleanup();
  }
});
