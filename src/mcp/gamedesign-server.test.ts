import assert from "node:assert/strict";
import test from "node:test";
import { createAgentTokenServices, type AgentTokenStore } from "@/lib/agent-tokens/services";
import { createFactoryTokenServices } from "@/lib/factory-agent-tokens/services";
import { createGamedesignTokenServices } from "@/lib/gamedesign-agent-tokens/services";
import { createProducerTokenServices } from "@/lib/producer-agent-tokens/services";
import { createProducerMcpEndpoint } from "@/lib/producer-mcp-endpoint";
import type { RoleTokenStore } from "@/lib/role-agent-tokens";
import { DomainError } from "@/lib/shared-domain";
import { createGamedesignMcpServer, gamedesignStatusView, GAMEDESIGN_TOOL_NAMES, type GamedesignToolDeps } from "./gamedesign-server";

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

function setup(options: { enabled?: boolean; gateFails?: boolean; sounds?: Partial<GamedesignToolDeps["sounds"]> } = {}) {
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

test("BL-300: exactly four sound-effect tools are listed -- no speech, music, voices, channels, YouTube or anything else", async () => {
  const { endpoint, gamedesign, logged } = setup();
  const token = (await gamedesign.issueToken({})).token;
  const body = (await (await endpoint.handle(rpc(LIST_TOOLS, bearer(token)))).json()) as { result: { tools: Array<{ name: string }> } };
  const names = body.result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, ["gamedesign_sfx_create_job", "gamedesign_sfx_get_file", "gamedesign_sfx_get_job", "gamedesign_sfx_get_status"]);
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
