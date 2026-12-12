import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAgentTokenFiles, createAgentTokenFilesCore, nodeTokenFileFsOps, tokenDirOf } from "@/lib/agent-token-files";
import { createAgentTokenCore } from "@/lib/agent-tokens";
import { createAgentMcpEndpoint } from "@/lib/agent-mcp-endpoint";
import { createChannelWorkspacesCore } from "@/lib/channel-workspaces";
import { insertProducerCallLogEntry, listDraftChannelRows, listProducerCallLogEntries, rawSqlClient, upsertChannel, upsertUserOAuthOnSignIn } from "@/lib/db";
import { createDraftChannelsCore } from "@/lib/draft-channels";
import { createFactoryTokenServices } from "@/lib/factory-agent-tokens/services";
import { createFactoryMcpEndpoint } from "@/lib/factory-mcp-endpoint";
import { acquireOperationLock, releaseOperationLock } from "@/lib/operation-lock";
import { createPackageReviewsOwnerCore, readOwnerReviewState } from "@/lib/package-reviews";
import { ownerReviewGateFor } from "@/lib/publishing";
import { createProducerTokenServices } from "@/lib/producer-agent-tokens/services";
import type { RoleTokenStore } from "@/lib/role-agent-tokens";
import { createDraftChannelsRegistryCoreForProduction } from "@/lib/sync-gateway";
import { createDraftChannelRouteHandlers } from "@/app/api/draft-channels/handlers";
import { createFactoryMcpServer, FACTORY_API_VERSION, FACTORY_TOOL_NAMES, type FactoryToolDeps } from "@/mcp/factory-server";
import { PRODUCER_API_VERSION, PRODUCER_DRAFT_CHANNEL_CREATE_TOOLS, PRODUCER_DRAFT_TOOLS, PRODUCER_TOOL_NAMES } from "@/mcp/producer-tools";
import { AGENT_API_VERSION } from "@/lib/agent-operations/contracts";
import { createMcpServer, describeDraftChannelCall } from "@/mcp/server";
import { MCP_TOOL_CLASSIFICATION } from "@/mcp/tool-classification";
import { createProducerMcpEndpoint } from "./index";
import { createProducerSessionDeps } from "./session-deps";

// BL-290 stage 2 (PRODUCER_DRAFT_CREATE_PLAN.md §4, §9 AC-PD-01, 03, 05, 06, 26, 27, 28, 35, 36; ADR 0079 Amendment 1; PRD-REQ-0220).
// Expected answers written by hand from the plan's acceptance criteria, before running this file: the two draft channel tools reach
// the real orchestrator through the REAL Producer session wiring (`createProducerSessionDeps`) on this test process's isolated database,
// the real draft registry, the real folder rows and the real agent-token store. The token folder is a temporary HOME handed in as the
// route hands in the server user's own (`draftChannelTokenFiles`); the real HOME is never touched. "No key in output" searches every
// answer, every error, the Producer call log, the registry document and the console for `ytom_` and for the issued secret itself.

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const USER = "user-bl290";
const REAL = "UC_BL290_REAL_CHANNEL_0001";
const DRAFT_ID = /^ytmdraft-[A-Za-z0-9_-]{22}$/;

function memoryRoleTokenStore(): RoleTokenStore {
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

type Env = {
  root: string;
  home: string;
  tokenDir: string;
  at(name: string): string;
};

let envPromise: Promise<Env> | null = null;

/** One YouTube root for the file: a connected channel's folder in it (so the root derives), the WWE folders and the service folders. */
function env(): Promise<Env> {
  envPromise ??= (async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "bl290-tools-"));
    const root = path.join(base, "YouTube");
    for (const name of ["01 Tropico", "06 WWE ja", "07 WWE ko", "08 WWE es", "09 Lock", "00 YT Producer", "producer"]) await mkdir(path.join(root, name), { recursive: true });
    const home = path.join(base, "home");
    await upsertUserOAuthOnSignIn({ userId: USER, name: "Owner", email: "owner@example.com", image: null, accessToken: null, refreshToken: null, tokenExpiry: null, scope: null });
    await upsertChannel({ channelId: REAL, title: "Tropico", thumbnailUrl: null, uploadsPlaylistId: `UU${REAL}`, connectedUserId: USER });
    await createChannelWorkspacesCore().setWorkspace({ channelId: REAL, path: path.join(root, "01 Tropico") });
    return { root, home, tokenDir: path.join(home, ".config", "yt-factory", "tokens"), at: (name: string) => path.join(root, name) };
  })();
  return envPromise;
}

async function producerEndpoint(options: { enabled?: () => boolean } = {}) {
  const { home } = await env();
  let n = 0;
  const tokens = createProducerTokenServices({ store: memoryRoleTokenStore(), generateSecret: () => `bl290${String(++n)}`.padEnd(43, "p") });
  const endpoint = createProducerMcpEndpoint({
    isConnectionEnabled: async () => (options.enabled ? options.enabled() : true),
    verifyToken: (token) => tokens.verifyToken(token),
    isProducerTool: (name) => PRODUCER_TOOL_NAMES.includes(name),
    recordRefusedCall: async (call) => {
      await insertProducerCallLogEntry({ at: new Date(), tool: call.tool, channelId: call.channelId, outcome: "error", errorCode: call.errorCode });
    },
    // The route's wiring, with a temporary HOME's token folder instead of the server user's own.
    createServer: ({ session }) => createMcpServer(undefined, { connectionEnabled: true, producerSession: createProducerSessionDeps(session, { draftChannelTokenFiles: () => createAgentTokenFilesCore(home) }) }),
  });
  return { endpoint, tokens };
}

function rpc(url: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`http://127.0.0.1:3000${url}`, {
    method: "POST",
    headers: { host: "127.0.0.1:3000", "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
  });
}
const call = (name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** Every raw answer text, refusals included -- searched for keys at the end of each test. */
const seen: string[] = [];

async function tool(endpoint: { handle(request: Request): Promise<Response> }, token: string, name: string, args: Record<string, unknown> = {}) {
  const response = await endpoint.handle(rpc("/api/mcp/producer", call(name, args), bearer(token)));
  const text = await response.text();
  seen.push(text);
  const body = JSON.parse(text) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  const payload = JSON.parse(body.result.content[0].text) as Record<string, unknown>;
  return { isError: Boolean(body.result.isError), payload, code: (payload.error as { code?: string } | undefined)?.code ?? null };
}

/** Captures every console line written while `run` runs. */
async function withConsole<T>(lines: string[], run: () => Promise<T>): Promise<T> {
  const methods = ["log", "info", "warn", "error", "debug"] as const;
  const saved = methods.map((m) => console[m]);
  for (const m of methods) console[m] = (...args: unknown[]) => void lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a) ?? String(a))).join(" "));
  try {
    return await run();
  } finally {
    methods.forEach((m, i) => (console[m] = saved[i]));
  }
}

async function readKey(file: string): Promise<{ key: string; secret: string }> {
  const key = (await readFile(file, "utf8")).trim();
  return { key, secret: key.slice(key.lastIndexOf(".") + 1) };
}

/** AC-PD-05: nothing the tools left behind holds a key -- answers, the call log, the registry document, console lines. */
async function assertNoKey(secrets: string[], consoleLines: string[]) {
  const callLog = JSON.stringify(await listProducerCallLogEntries(200));
  const registry = JSON.stringify(await createDraftChannelsRegistryCoreForProduction().read());
  const rows = JSON.stringify(await listDraftChannelRows());
  for (const [where, text] of [["answers", seen.join("\n")], ["call log", callLog], ["registry", registry], ["table", rows], ["console", consoleLines.join("\n")]] as const) {
    assert.equal(text.includes("ytom_"), false, `no ytom_ in ${where}`);
    for (const secret of secrets) assert.equal(text.includes(secret), false, `no issued secret in ${where}`);
  }
}

async function exists(target: string): Promise<boolean> {
  return lstat(target).then(() => true, () => false);
}

async function activeKeysOf(draftId: string): Promise<number> {
  return (await createAgentTokenCore().listActiveTokens()).filter((row) => row.channelId === draftId).length;
}

let created: { draftId: string; key: string; secret: string } | null = null;
const secrets: string[] = [];

// ---- create, end to end (AC-PD-01, 02, 03, 05) -----------------------------------------------------------------------------------

test("AC-PD-01/02/03/05: the Producer creates the '06 WWE ja' draft through the tool; it lists bound: false; the key is only in the file", async () => {
  const e = await env();
  const { endpoint, tokens } = await producerEndpoint();
  const token = (await tokens.issueToken({})).token;
  const consoleLines: string[] = [];
  const answer = await withConsole(consoleLines, () => tool(endpoint, token, "producer_draft_channel_create", { workspace: e.at("06 WWE ja"), title: "WWE ja", language: "ja" }));
  assert.equal(answer.isError, false, JSON.stringify(answer.payload));
  const a = answer.payload as Record<string, unknown> & { tokenFile: { path: string; state: string } };
  assert.match(String(a.draftId), DRAFT_ID);
  const tokenPath = path.join(e.home, ".config", "yt-factory", "tokens", "06 WWE ja.token");
  assert.deepEqual(
    { ...a, createdAt: typeof a.createdAt },
    {
      draftId: a.draftId,
      title: "WWE ja",
      language: "ja",
      workspace: await realpath(e.at("06 WWE ja")),
      created: true,
      createdAt: "string",
      createdBy: "producer",
      bound: false,
      tokenFile: { path: tokenPath, state: "written" },
    },
  );
  const draftId = String(a.draftId);

  // AC-PD-02: one line, 0600 in a 0700 folder the tool made, a channel key of this draft and its agent user.
  const file = await lstat(tokenPath);
  assert.ok(file.isFile() && !file.isSymbolicLink());
  if (process.platform !== "win32") {
    assert.equal(file.mode & 0o777, 0o600);
    assert.equal((await stat(e.tokenDir)).mode & 0o777, 0o700);
  }
  const raw = await readFile(tokenPath, "utf8");
  assert.equal(raw.split("\n").length, 2, "exactly one line, newline-terminated");
  const { key, secret } = await readKey(tokenPath);
  assert.ok(key.startsWith(`ytom_ch_${draftId}.`));
  assert.deepEqual(await createAgentTokenCore().verifyToken(key), { tokenId: (await createAgentTokenCore().verifyToken(key)).tokenId, channelId: draftId, userId: `ytmdraft-user:${draftId}` });
  secrets.push(secret);
  created = { draftId, key, secret };
  // Stage 3 (D8, Settings' key field): the key row the Producer's path issued is labelled «Producer» -- the only label it ever gets.
  assert.deepEqual((await createAgentTokenCore().listActiveTokens()).filter((row) => row.channelId === draftId).map((row) => row.label), ["Producer"]);

  // AC-PD-03: the owner's list (GET /api/draft-channels) and producer_list_channels (bound: false, its folder, createdBy, language).
  const ownerList = await (await createDraftChannelRouteHandlers({ getSession: async () => ({ user: { id: USER } }), core: () => createDraftChannelsCore() }).list()).json();
  const mine = (ownerList.drafts as Array<Record<string, unknown>>).find((d) => d.draftId === draftId);
  assert.ok(mine);
  assert.deepEqual([mine.createdBy, mine.createdVia, mine.createdOn, mine.language, mine.workspaceFolder, mine.state], ["producer", "mcp", os.hostname() || null, "ja", "06 WWE ja", "active"]);
  const listed = await tool(endpoint, token, "producer_list_channels");
  const channels = listed.payload.channels as Array<Record<string, unknown>>;
  // AC-PD-35: the connected channel is exactly as before (no createdBy / language); the draft entry gains both.
  assert.deepEqual(channels.find((c) => c.channelId === REAL), { channelId: REAL, title: "Tropico", workspace: e.at("01 Tropico"), bound: true });
  assert.deepEqual(channels.find((c) => c.channelId === draftId), { channelId: draftId, title: "WWE ja", workspace: await realpath(e.at("06 WWE ja")), bound: false, createdBy: "producer", language: "ja" });

  // AC-PD-05: the call log row names the draft and the file, never the key.
  const row = (await listProducerCallLogEntries(10)).find((r) => r.tool === "producer_draft_channel_create" && r.outcome === "ok");
  assert.ok(row);
  assert.equal(row.channelId, null);
  assert.equal(row.target, draftId);
  assert.deepEqual(JSON.parse(String(row.detailsJson)), { workspace: await realpath(e.at("06 WWE ja")), tokenPath, created: true, tokenState: "written" });
  await assertNoKey(secrets, consoleLines);
});

test("AC-PD-07/05 (through the tool): the same folder again is the same draft, created false, present; no new key; the file unchanged", async () => {
  const e = await env();
  assert.ok(created, "runs after the create test");
  const { endpoint, tokens } = await producerEndpoint();
  const token = (await tokens.issueToken({})).token;
  const tokenPath = path.join(e.tokenDir, "06 WWE ja.token");
  const before = await readFile(tokenPath);
  const consoleLines: string[] = [];
  const again = await withConsole(consoleLines, () => tool(endpoint, token, "producer_draft_channel_create", { workspace: `${e.at("06 WWE ja")}/`, title: "Another title", language: "es" }));
  assert.equal(again.isError, false, JSON.stringify(again.payload));
  assert.deepEqual([again.payload.draftId, again.payload.created, again.payload.title, again.payload.language, (again.payload.tokenFile as { state: string }).state, again.payload.next], [created.draftId, false, "WWE ja", "ja", "present", undefined]);
  assert.deepEqual(await readFile(tokenPath), before);
  assert.equal(await activeKeysOf(created.draftId), 1);
  const row = (await listProducerCallLogEntries(10)).find((r) => r.tool === "producer_draft_channel_create");
  assert.deepEqual(JSON.parse(String(row?.detailsJson)), { workspace: await realpath(e.at("06 WWE ja")), tokenPath, created: false, tokenState: "present" });
  await assertNoKey(secrets, consoleLines);
});

// ---- rotate, end to end (AC-PD-31 / 32 through the tool, AC-PD-05) ----------------------------------------------------------------

test("AC-PD-31/05 (through the tool): rotate writes a new key over the file, the old key stops verifying, nothing echoes a key", async () => {
  const e = await env();
  assert.ok(created);
  const { endpoint, tokens } = await producerEndpoint();
  const token = (await tokens.issueToken({})).token;
  const tokenPath = path.join(e.tokenDir, "06 WWE ja.token");
  const consoleLines: string[] = [];
  const rotated = await withConsole(consoleLines, () => tool(endpoint, token, "producer_draft_channel_rotate_key", { draftId: created!.draftId }));
  assert.equal(rotated.isError, false, JSON.stringify(rotated.payload));
  assert.deepEqual({ ...rotated.payload, rotatedAt: typeof rotated.payload.rotatedAt }, {
    draftId: created.draftId,
    workspace: await realpath(e.at("06 WWE ja")),
    tokenFile: { path: tokenPath, state: "written" },
    rotatedAt: "string",
    revokedPrevious: 1,
  });
  const next = await readKey(tokenPath);
  secrets.push(next.secret);
  assert.notEqual(next.key, created.key);
  assert.equal((await createAgentTokenCore().verifyToken(next.key)).channelId, created.draftId);
  await assert.rejects(createAgentTokenCore().verifyToken(created.key), (error: unknown) => (error as { code?: string }).code === "AGENT_TOKEN_INVALID");
  if (process.platform !== "win32") assert.equal((await lstat(tokenPath)).mode & 0o777, 0o600);
  const row = (await listProducerCallLogEntries(10)).find((r) => r.tool === "producer_draft_channel_rotate_key");
  assert.deepEqual([row?.outcome, row?.channelId, row?.target, JSON.parse(String(row?.detailsJson))], ["ok", null, created.draftId, { workspace: await realpath(e.at("06 WWE ja")), tokenPath, tokenState: "written" }]);
  created = { draftId: created.draftId, ...next };
  // Stage 3: a rotated key is issued by the Producer's path too, so its row is labelled «Producer» as well.
  assert.deepEqual((await createAgentTokenCore().listActiveTokens()).filter((row) => row.channelId === created!.draftId).map((row) => row.label), ["Producer"]);

  // AC-PD-32 + AC-PD-05: a UC id, a malformed id and a pasted key as draftId -- DRAFT_CHANNEL_NOT_FOUND, no key change, the input not echoed.
  for (const draftId of [REAL, "ytmdraft-short", `ytom_ch_${created.draftId}.${"x".repeat(43)}`]) {
    const refused = await withConsole(consoleLines, () => tool(endpoint, token, "producer_draft_channel_rotate_key", { draftId }));
    assert.equal(refused.code, "DRAFT_CHANNEL_NOT_FOUND", draftId);
    assert.equal(JSON.stringify(refused.payload).includes(draftId), false, `${draftId} is not echoed`);
    const logged = (await listProducerCallLogEntries(1))[0];
    assert.deepEqual([logged.tool, logged.outcome, logged.errorCode, logged.target, logged.detailsJson], ["producer_draft_channel_rotate_key", "error", "DRAFT_CHANNEL_NOT_FOUND", null, null]);
  }
  assert.equal(await activeKeysOf(created.draftId), 1);
  assert.equal((await createAgentTokenCore().verifyToken(created.key)).channelId, created.draftId, "the rotated key still verifies");
  await assertNoKey(secrets, consoleLines);
});

// ---- AC-PD-04: the owner package review is forced on for a Producer-created draft (AC-DC-54) --------------------------------------

test("AC-PD-04: the tool-created draft's package review is on and locked -- the owner cannot switch it off, a package waits for him", async () => {
  assert.ok(created, "runs after the create test");
  const draftId = created.draftId;
  // The owner's own surface: switching it off (or "on", which would store something) is refused; the view says required and locked.
  const owner = createPackageReviewsOwnerCore({ packages: async () => ({ status: "ok", packages: [] }), resolveFile: async () => null, afterChange: () => undefined });
  for (const required of [false, true]) {
    await assert.rejects(owner.setRequired(draftId, { required }), (error: unknown) => (error as { code?: string }).code === "package_review_required_for_draft", String(required));
  }
  const view = await owner.view(draftId);
  assert.deepEqual([view.required, view.requiredLocked], [true, true]);
  // The gate every reader passes through: required, and a package without the owner's decision is held.
  assert.equal((await readOwnerReviewState(draftId)).required, true);
  const gate = await ownerReviewGateFor(draftId);
  assert.deepEqual(gate.problemOf({ manifestSha256: "c".repeat(64), video: "V1", videoSha256: "d".repeat(64), videoSizeBytes: 1000 }), { code: "owner_review_pending" });
  // No Producer tool can switch it: the Producer has no package-review tool at all (the review is the owner's, in the Web UI).
  assert.deepEqual(PRODUCER_TOOL_NAMES.filter((name) => /package_review|review_required/.test(name)), []);
});

// ---- refusals through the tool (AC-PD-05 refusals, 13, 18, 23, 36) ---------------------------------------------------------------

test("AC-PD-13/18/23/36 (through the tool): each refusal has its code, is logged with it, creates nothing and echoes no key", async () => {
  const e = await env();
  const { endpoint, tokens } = await producerEndpoint();
  const token = (await tokens.issueToken({})).token;
  const draftsBefore = (await createDraftChannelsCore().list()).length;
  const filesBefore = await readdir(e.tokenDir);
  const consoleLines: string[] = [];
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ workspace: e.at("10 Missing"), title: "Missing" }, "DRAFT_WORKSPACE_PATH_INVALID"],
    [{ workspace: "06 WWE ja", title: "Relative" }, "DRAFT_WORKSPACE_PATH_INVALID"],
    [{ workspace: e.at("00 YT Producer"), title: "Producer folder" }, "DRAFT_WORKSPACE_RESERVED"],
    [{ workspace: e.at("producer"), title: "Role name" }, "DRAFT_TOKEN_FILE_NAME_INVALID"],
    [{ workspace: e.at("01 Tropico"), title: "Nested" }, "CHANNEL_WORKSPACE_NESTED"],
    // AC-PD-36: an invalid language is validation_failed (not the transport's INVALID_PARAMS), and nothing is created.
    [{ workspace: e.at("07 WWE ko"), title: "WWE ko", language: "English" }, "validation_failed"],
    [{ workspace: e.at("07 WWE ko"), title: "WWE ko", language: "en_US" }, "validation_failed"],
    [{ workspace: e.at("07 WWE ko"), title: "WWE ko", language: "en-abcdefgh-abcdefgh-abcdefgh-abcdef" }, "validation_failed"],
    [{ workspace: e.at("07 WWE ko"), title: "two\nlines" }, "validation_failed"],
    [{ workspace: e.at("07 WWE ko"), title: "" }, "validation_failed"],
  ];
  for (const [args, code] of cases) {
    const refused = await withConsole(consoleLines, () => tool(endpoint, token, "producer_draft_channel_create", args));
    assert.equal(refused.code, code, JSON.stringify(args));
    const logged = (await listProducerCallLogEntries(1))[0];
    assert.deepEqual([logged.tool, logged.outcome, logged.errorCode, logged.detailsJson], ["producer_draft_channel_create", "error", code, null], JSON.stringify(args));
  }
  assert.equal((await createDraftChannelsCore().list()).length, draftsBefore, "no draft created");
  assert.deepEqual(await readdir(e.tokenDir), filesBefore, "no token file written");
  // An unknown key or a wrong type is the transport's refusal (logged as INVALID_PARAMS), nothing created.
  for (const args of [{ workspace: e.at("07 WWE ko"), title: "WWE ko", channelId: REAL }, { workspace: 7, title: "x" }]) {
    const response = await endpoint.handle(rpc("/api/mcp/producer", call("producer_draft_channel_create", args), bearer(token)));
    const text = await response.text();
    seen.push(text);
    assert.match(text, /"isError":true|"error"/);
  }
  assert.equal((await createDraftChannelsCore().list()).length, draftsBefore);
  // AC-PD-36: a valid tag is stored and returned (another folder, then listed).
  const ok = await withConsole(consoleLines, () => tool(endpoint, token, "producer_draft_channel_create", { workspace: e.at("08 WWE es"), title: "WWE es", language: "es-419" }));
  assert.equal(ok.isError, false, JSON.stringify(ok.payload));
  assert.equal(ok.payload.language, "es-419");
  secrets.push((await readKey(String((ok.payload.tokenFile as { path: string }).path))).secret);
  const listed = (await tool(endpoint, token, "producer_list_channels")).payload.channels as Array<Record<string, unknown>>;
  assert.equal(listed.find((c) => c.channelId === ok.payload.draftId)?.language, "es-419");
  await assertNoKey(secrets, consoleLines);
});

// ---- the minted key's scope (AC-PD-06) -------------------------------------------------------------------------------------------

test("AC-PD-06: the Producer-minted key acts only for its draft -- a YouTube tool is CHANNEL_NOT_BOUND; under another id it is refused", async () => {
  assert.ok(created);
  const endpoint = createAgentMcpEndpoint({
    isConnectionEnabled: async () => true,
    verifyToken: (token) => createAgentTokenCore().verifyToken(token),
    createServer: (options) => createMcpServer(undefined, options),
  });
  const send = async (token: string, name: string, args: Record<string, unknown>) => {
    const response = await endpoint.handle(rpc("/api/mcp", call(name, args), bearer(token)));
    return { status: response.status, body: JSON.parse(await response.text()) as Record<string, unknown> };
  };
  // YouTube reads and writes for its own draft: refused before anything runs.
  const own = created.draftId;
  const calls: Array<[string, Record<string, unknown>]> = [
    ["list", { channelId: own }],
    ["apply", { videoId: "v1", finalTitle: "T", description: "D", expectedChannelId: own, dryRun: false }],
    ["playlist_create", { title: "T", expectedChannelId: own }],
    ["channel_sync", { channelId: own }],
  ];
  for (const [name, args] of calls) {
    const { body } = await send(created.key, name, args);
    const result = body.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(result.isError, true, name);
    assert.equal((JSON.parse(result.content[0].text) as { error: { code: string } }).error.code, "CHANNEL_NOT_BOUND", name);
  }
  // A real channel's id with the draft's key: refused (never that channel's data).
  const realCall = await send(created.key, "list", { channelId: REAL });
  const realResult = realCall.body.result as { isError?: boolean; content: Array<{ text: string }> };
  assert.equal(realResult.isError, true);
  assert.equal((JSON.parse(realResult.content[0].text) as { error: { code: string } }).error.code, "CHANNEL_NOT_BOUND", "a draft session is refused before any channel check");
  // The same secret presented for another draft or a UC channel: the token itself is refused (401 AGENT_TOKEN_INVALID).
  for (const other of [`ytom_ch_ytmdraft-ZzZzZzZzZzZzZzZzZzZzZz.${created.secret}`, `ytom_ch_${REAL}.${created.secret}`]) {
    const { status, body } = await send(other, "list", { channelId: created.draftId });
    assert.equal(status, 401);
    assert.equal((body.error as { code: string }).code, "AGENT_TOKEN_INVALID");
  }
});

// ---- caller and scope (AC-PD-26, 27) ---------------------------------------------------------------------------------------------

/** A factory server whose deps answer {} (an unknown tool never reaches them). */
function factoryServerDeps(): FactoryToolDeps {
  const explicit: Partial<FactoryToolDeps> = { listChannels: async () => [], recordOutcome: async () => {}, assertMutationAllowed: async () => {} };
  const any = (): unknown => new Proxy(async () => ({}), { get: (_t, prop) => (prop === "then" ? undefined : any()) });
  return new Proxy(explicit, { get: (target, prop) => (prop in target ? target[prop as keyof FactoryToolDeps] : any()) }) as FactoryToolDeps;
}

test("AC-PD-26: on the channel endpoint (a real channel's session and the draft key) and the factory endpoint both tools are not found", async () => {
  const e = await env();
  assert.ok(created);
  const draftsBefore = (await createDraftChannelsCore().list()).length;
  const channel = createAgentMcpEndpoint({
    isConnectionEnabled: async () => true,
    // The draft key verifies for real; a real channel's session is a fixed binding (issuing one needs a live Google read).
    verifyToken: async (token) => (token === "real-channel-token" ? { tokenId: "tok-real", channelId: REAL, userId: USER } : createAgentTokenCore().verifyToken(token)),
    createServer: (options) => createMcpServer(undefined, options),
  });
  const factoryTokens = createFactoryTokenServices({ store: memoryRoleTokenStore(), generateSecret: () => "f".repeat(43) });
  const factory = createFactoryMcpEndpoint({
    isConnectionEnabled: async () => true,
    verifyToken: (token) => factoryTokens.verifyToken(token),
    createServer: ({ session }) => createFactoryMcpServer(factoryServerDeps(), { connectionEnabled: true, session }),
  });
  const factoryToken = (await factoryTokens.issueToken({})).token;
  const args = { create: { workspace: e.at("07 WWE ko"), title: "WWE ko" }, rotate: { draftId: created.draftId } };
  for (const [endpoint, url, token] of [[channel, "/api/mcp", "real-channel-token"], [channel, "/api/mcp", created.key], [factory, "/api/mcp/factory", factoryToken]] as const) {
    for (const name of PRODUCER_DRAFT_CHANNEL_CREATE_TOOLS) {
      const body = await (await endpoint.handle(rpc(url, call(name, name.endsWith("create") ? args.create : args.rotate), bearer(token)))).json();
      assert.equal(body.result?.isError, true, `${url} ${name}`);
      assert.match(String(body.result.content[0].text), /not found/i, `${url} ${name}`);
    }
  }
  assert.equal((await createDraftChannelsCore().list()).length, draftsBefore);
  assert.equal(await exists(path.join(e.tokenDir, "07 WWE ko.token")), false);
  assert.equal(await activeKeysOf(created.draftId), 1, "no rotation happened");
  assert.equal((await createAgentTokenCore().verifyToken(created.key)).channelId, created.draftId);
  // Registered only for the Producer: classification, the factory's list, a channel session's list.
  const agent = createMcpServer(undefined, { connectionEnabled: true, agentSession: { tokenId: "t", channelId: REAL, async reverify() {} } });
  const agentNames = Object.keys((agent as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
  for (const name of PRODUCER_DRAFT_CHANNEL_CREATE_TOOLS) {
    assert.equal(MCP_TOOL_CLASSIFICATION[name], "producer-only", name);
    assert.equal(agentNames.includes(name), false, name);
    assert.equal((FACTORY_TOOL_NAMES as readonly string[]).includes(name), false, name);
    assert.equal((PRODUCER_DRAFT_TOOLS as readonly string[]).includes(name), false, `${name} is not a DRAFT proposal tool`);
  }
});

async function sources(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await sources(full)));
    else if (/\.tsx?$/.test(entry.name) && !entry.name.includes(".test.")) out.push(full);
  }
  return out;
}

test("AC-PD-26/29: no CLI command or Web route reaches the tools; only the Producer wiring imports the orchestrator", async () => {
  const files = await sources(path.join(REPO, "src"));
  const importers: string[] = [];
  const named: string[] = [];
  for (const file of files) {
    const text = await readFile(file, "utf8");
    const rel = path.relative(REPO, file).split(path.sep).join("/");
    if (/from\s+["']@\/lib\/draft-channel-provisioning(\/[a-z-]+)?["']/.test(text)) importers.push(rel);
    if (/from\s+["']\.\/draft-provisioning["']|import\(["']\.\/draft-provisioning["']\)/.test(text)) importers.push(`${rel} (wiring)`);
    if (text.includes("producer_draft_channel_create") || text.includes("producer_draft_channel_rotate_key")) named.push(rel);
  }
  assert.deepEqual(importers.sort(), ["src/lib/producer-mcp-endpoint/draft-provisioning.ts", "src/lib/producer-mcp-endpoint/session-deps.ts (wiring)"]);
  // The names live in the MCP layer and the orchestrator's hint text only -- never in src/app (a Web route) or src/cli.
  assert.deepEqual(named.sort(), ["src/lib/draft-channel-provisioning/services.ts", "src/mcp/producer-tools.ts", "src/mcp/server.ts", "src/mcp/tool-classification.ts"]);
  // The wiring imports no YouTube gateway, googleapis or channel-connections write (D11).
  const wiring = await readFile(path.join(REPO, "src/lib/producer-mcp-endpoint/draft-provisioning.ts"), "utf8");
  assert.equal(/youtube-(read|write)-gateway|googleapis|channel-connections|write-context/.test(wiring), false);
});

test("AC-PD-27: no Producer key, a revoked key, or the MCP switch off -- the endpoint refuses and nothing is created", async () => {
  const e = await env();
  let enabled = true;
  const { endpoint, tokens } = await producerEndpoint({ enabled: () => enabled });
  const token = (await tokens.issueToken({})).token;
  const draftsBefore = (await createDraftChannelsCore().list()).length;
  const args = { workspace: e.at("07 WWE ko"), title: "WWE ko" };
  assert.equal((await endpoint.handle(rpc("/api/mcp/producer", call("producer_draft_channel_create", args)))).status, 401);
  await tokens.revokeToken();
  const revoked = await endpoint.handle(rpc("/api/mcp/producer", call("producer_draft_channel_create", args), bearer(token)));
  assert.equal(revoked.status, 401);
  assert.equal((await revoked.json()).error.code, "AGENT_TOKEN_INVALID");
  const fresh = (await tokens.issueToken({})).token;
  enabled = false;
  const off = await endpoint.handle(rpc("/api/mcp/producer", call("producer_draft_channel_create", args), bearer(fresh)));
  assert.equal(off.status, 403);
  assert.equal((await off.json()).error.code, "MCP_CONNECTION_DISABLED");
  assert.equal((await createDraftChannelsCore().list()).length, draftsBefore);
  assert.equal(await exists(path.join(e.tokenDir, "07 WWE ko.token")), false);
});

// ---- the device gate (AC-PD-28) --------------------------------------------------------------------------------------------------

test("AC-PD-28: with the operation lock held, or this device in recovery mode, both tools are refused and nothing is written", async () => {
  const e = await env();
  assert.ok(created);
  const { endpoint, tokens } = await producerEndpoint();
  const token = (await tokens.issueToken({})).token;
  const draftsBefore = (await createDraftChannelsCore().list()).map((d) => d.draftId);
  const rowsBefore = await createChannelWorkspacesCore().listStoredWorkspaces();
  const fileBefore = await readFile(path.join(e.tokenDir, "06 WWE ja.token"));
  const assertNothing = async () => {
    assert.deepEqual((await createDraftChannelsCore().list()).map((d) => d.draftId), draftsBefore);
    assert.deepEqual(await createChannelWorkspacesCore().listStoredWorkspaces(), rowsBefore);
    assert.equal(await exists(path.join(e.tokenDir, "09 Lock.token")), false);
    assert.deepEqual(await readFile(path.join(e.tokenDir, "06 WWE ja.token")), fileBefore);
    assert.equal(await activeKeysOf(created!.draftId), 1);
    assert.equal((await createAgentTokenCore().verifyToken(created!.key)).channelId, created!.draftId);
  };

  await acquireOperationLock(rawSqlClient, "import");
  try {
    assert.equal((await tool(endpoint, token, "producer_draft_channel_create", { workspace: e.at("09 Lock"), title: "Lock" })).code, "operation_lock_held");
    assert.equal((await tool(endpoint, token, "producer_draft_channel_rotate_key", { draftId: created.draftId })).code, "operation_lock_held");
  } finally {
    await releaseOperationLock(rawSqlClient);
  }
  await assertNothing();

  const channelId = "UC_BL290_RECOVERY_0000001";
  await rawSqlClient.execute({ sql: "INSERT INTO channels (id, title, uploads_playlist_id) VALUES (?, ?, ?)", args: [channelId, "Recovery test", "UU_BL290"] });
  await rawSqlClient.execute({ sql: "INSERT INTO batches (id, channel_id, status) VALUES (?, ?, ?)", args: ["batch-bl290", channelId, "RUNNING"] });
  await rawSqlClient.execute({ sql: "INSERT INTO batch_ledger_rows (id, batch_id, video_id, change_ids_json, status) VALUES (?, ?, ?, ?, ?)", args: ["row-bl290", "batch-bl290", "video-1", "[]", "UNKNOWN"] });
  try {
    assert.equal((await tool(endpoint, token, "producer_draft_channel_create", { workspace: e.at("09 Lock"), title: "Lock" })).code, "device_in_recovery_mode");
    assert.equal((await tool(endpoint, token, "producer_draft_channel_rotate_key", { draftId: created.draftId })).code, "device_in_recovery_mode");
  } finally {
    await rawSqlClient.execute({ sql: "DELETE FROM batch_ledger_rows WHERE id = ?", args: ["row-bl290"] });
    await rawSqlClient.execute({ sql: "DELETE FROM batches WHERE id = ?", args: ["batch-bl290"] });
    await rawSqlClient.execute({ sql: "DELETE FROM channels WHERE id = ?", args: [channelId] });
  }
  await assertNothing();
  for (const row of (await listProducerCallLogEntries(4)).slice(0, 4)) assert.equal(row.outcome, "error");
});

// ---- interface (AC-PD-35) --------------------------------------------------------------------------------------------------------

test("AC-PD-35: Producer API 1.43.0+ (1.45.0 since BL-292 / BL-293) with DRAFT_CHANNEL_CREATE and exactly two draftChannelTools; Factory and Agent API unchanged", async () => {
  const { endpoint, tokens } = await producerEndpoint();
  const token = (await tokens.issueToken({})).token;
  const capabilities = (await tool(endpoint, token, "producer_get_capabilities")).payload;
  // BL-292 (owner TG 5433/5435, a new requirement after BL-290: producer_competitor_thumbnails_export) raised the Producer API to 1.44.0;
  // BL-290's own surface below is unchanged.
  // BL-293 (clip review timedComments, ADR 0061 amendment 1) then raised it to 1.45.0, BL-295 (script reviews, ADR 0080) to 1.46.0; the
  // draft channel tools are unchanged by them.
  // BL-296 (voice castings, ADR 0081, ADR 0034 Amendment 14) then raised it to 1.47.0; BL-297 (episode view, ADR 0082, ADR 0034
  // Amendment 15) to 1.48.0; the draft channel tools are unchanged by either.
  assert.equal(PRODUCER_API_VERSION, "1.48.0");
  assert.equal(capabilities.producerApiVersion, "1.48.0");
  assert.ok((capabilities.permissions as string[]).includes("DRAFT_CHANNEL_CREATE"));
  assert.deepEqual(capabilities.draftChannelTools, ["producer_draft_channel_create", "producer_draft_channel_rotate_key"]);
  assert.ok((capabilities.tools as string[]).includes("producer_draft_channel_create") && (capabilities.tools as string[]).includes("producer_draft_channel_rotate_key"));
  assert.equal((capabilities.draftTools as string[]).some((name) => name.startsWith("producer_draft_channel")), false);
  // Values as on dev 36228187 (BL-291 raised them to 1.60.0 / 4.35.0): BL-290 changes neither (plan §1 out of scope). The later BL-291
  // fix (2026-12-07) raised them to 1.61.0 / 4.36.0 (MINOR, a new optional speech-output field); still nothing from BL-290.
  // BL-299 (2026-12-12, FO-REQ-0071) raised them to 1.62.0 / 4.37.0 (MINOR, Nano Banana 3 options); still nothing from BL-290.
  assert.equal(FACTORY_API_VERSION, "1.62.0");
  assert.equal(AGENT_API_VERSION, "4.37.0");
});

// ---- AC-PD-36: nothing outside the record, the create answer and the list reads `language` ----------------------------------------

test("AC-PD-36: the draft's language is read only by the record, the create answer and producer_list_channels -- never sent to YouTube", async () => {
  // Every non-test file that imports the draft modules (or is one) and names `language`. A new reader of the draft's language fails this
  // pin and needs its own decision (D9: stored and shown only; never a default language at bind, never sent to YouTube).
  const LANGUAGE_READERS: Record<string, string> = {
    "src/lib/draft-channels/contracts.ts": "the record's field and pattern",
    "src/lib/draft-channels/schemas.ts": "the tag's schema",
    "src/lib/draft-channels/services.ts": "stores it at create, maps it to DraftChannel",
    "src/lib/sync-gateway/draft-channels/contracts.ts": "the Automerge record's optional field",
    "src/lib/draft-channel-provisioning/contracts.ts": "the create answer's type",
    "src/lib/draft-channel-provisioning/services.ts": "passes it to create, returns it in the answer",
    "src/lib/producer-mcp-endpoint/session-deps.ts": "producer_list_channels' draft entries",
  };
  // These import the draft modules and say `language` about something else (YouTube localizations, the tool descriptions).
  const UNRELATED: Record<string, string> = {
    "src/mcp/server.ts": "localization tools; the two descriptions mention the input",
    "src/composition/review-changes-production.ts": "the package's caption language",
  };
  const draftModuleDirs = ["src/lib/draft-channels/", "src/lib/draft-channel-provisioning/", "src/lib/sync-gateway/draft-channels/", "src/lib/sync-gateway/draft-channels-sync/"];
  const readers: string[] = [];
  for (const file of await sources(path.join(REPO, "src"))) {
    const rel = path.relative(REPO, file).split(path.sep).join("/");
    const text = await readFile(file, "utf8");
    const isDraftModule = draftModuleDirs.some((dir) => rel.startsWith(dir));
    const importsDraft = /from\s+["']@\/lib\/(draft-channels|draft-channel-provisioning)(\/[a-z-]+)?["']|import\(["']@\/lib\/(draft-channels|draft-channel-provisioning)["']\)/.test(text);
    if ((isDraftModule || importsDraft) && /\blanguage\b/.test(text) && !(rel in UNRELATED)) readers.push(rel);
  }
  assert.deepEqual(readers.sort(), Object.keys(LANGUAGE_READERS).sort());
  // None of the readers reaches YouTube.
  for (const rel of Object.keys(LANGUAGE_READERS)) {
    if (rel.endsWith("session-deps.ts")) continue; // the Producer's wiring file imports YouTube-facing cores for other tools; its draft lines are pinned above
    assert.equal(/youtube-(read|write)-gateway|googleapis/.test(await readFile(path.join(REPO, rel), "utf8")), false, rel);
  }

  // Stage 3 (owner question 2's default, «запоминать и показывать»): Settings → Каналы → «Черновые каналы» SHOWS the language. The
  // Web UI does not import the draft modules (it fetches GET /api/draft-channels), so its readers are pinned here by what they fetch or
  // import: they show it and never send it anywhere.
  const SETTINGS_READERS: Record<string, string> = {
    "src/components/draft-channels-settings.tsx": "the card: shows «язык: <name> (<tag>)» next to the creator",
    "src/components/draft-channels-settings-model.ts": "the field of the listed draft, the shown name",
  };
  const UI_UNRELATED: Record<string, string> = { "src/app/(app)/layout.tsx": "the language alerts of YouTube channels; it fetches /api/draft-channels/open" };
  const uiReaders: string[] = [];
  for (const file of await sources(path.join(REPO, "src"))) {
    const rel = path.relative(REPO, file).split(path.sep).join("/");
    if (!rel.startsWith("src/components/") && !rel.startsWith("src/app/")) continue;
    const text = await readFile(file, "utf8");
    if (/\/api\/draft-channels|draft-channels-settings-model/.test(text) && /\blanguage\b/.test(text) && !(rel in UI_UNRELATED)) uiReaders.push(rel);
  }
  assert.deepEqual(uiReaders.sort(), Object.keys(SETTINGS_READERS).sort());
  for (const rel of Object.keys(SETTINGS_READERS)) {
    const text = await readFile(path.join(REPO, rel), "utf8");
    assert.equal(/JSON\.stringify\(\{[^}]*language/.test(text), false, `${rel} never sends the language in a request body`);
    assert.equal(/youtube-(read|write)-gateway|googleapis/.test(text), false, rel);
  }
});

// ---- wiring and call-log boundaries ----------------------------------------------------------------------------------------------

test("AGENTS.md §M: without token files wired, both tools answer target_unavailable (logged) and the other Producer tools still answer", async () => {
  const e = await env();
  let n = 0;
  const tokens = createProducerTokenServices({ store: memoryRoleTokenStore(), generateSecret: () => `unwired${String(++n)}`.padEnd(43, "u") });
  const endpoint = createProducerMcpEndpoint({
    isConnectionEnabled: async () => true,
    verifyToken: (token) => tokens.verifyToken(token),
    isProducerTool: (name) => PRODUCER_TOOL_NAMES.includes(name),
    recordRefusedCall: async () => {},
    createServer: ({ session }) => createMcpServer(undefined, { connectionEnabled: true, producerSession: createProducerSessionDeps(session) }),
  });
  const token = (await tokens.issueToken({})).token;
  const draftsBefore = (await createDraftChannelsCore().list()).length;
  assert.equal((await tool(endpoint, token, "producer_draft_channel_create", { workspace: e.at("07 WWE ko"), title: "WWE ko" })).code, "target_unavailable");
  assert.equal((await tool(endpoint, token, "producer_draft_channel_rotate_key", { draftId: created?.draftId ?? "ytmdraft-AbCdEfGhIjKlMnOpQrSt_-" })).code, "target_unavailable");
  const logged = (await listProducerCallLogEntries(1))[0];
  assert.deepEqual([logged.tool, logged.outcome, logged.errorCode], ["producer_draft_channel_rotate_key", "error", "target_unavailable"]);
  assert.equal((await tool(endpoint, token, "producer_list_channels")).isError, false);
  assert.equal((await tool(endpoint, token, "producer_get_capabilities")).isError, false);
  assert.equal((await createDraftChannelsCore().list()).length, draftsBefore);
});

test("D8 boundary: the call-log detail stays valid JSON within 500 characters; the target is only a well-formed draft id from the answer", () => {
  const draftId = "ytmdraft-AbCdEfGhIjKlMnOpQrSt_-";
  const ok = (payload: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: JSON.stringify(payload) }], structuredContent: payload });
  const short = describeDraftChannelCall(ok({ draftId, workspace: "/r/06 WWE ja", created: true, tokenFile: { path: "/h/06 WWE ja.token", state: "written" } }));
  assert.deepEqual(short, { target: draftId, details: JSON.stringify({ workspace: "/r/06 WWE ja", tokenPath: "/h/06 WWE ja.token", created: true, tokenState: "written" }) });
  // Two 290-character paths: over the cap -- only the names are kept, and it parses.
  const long = describeDraftChannelCall(ok({ draftId, workspace: `/${"d".repeat(280)}/06 WWE ja`, created: false, tokenFile: { path: `/${"h".repeat(280)}/06 WWE ja.token`, state: "present" } }));
  assert.ok(long.details !== null && long.details.length <= 500);
  assert.deepEqual(JSON.parse(long.details), { workspaceFolder: "06 WWE ja", tokenFile: "06 WWE ja.token", created: false, tokenState: "present", pathsShortened: true });
  // A 200-character folder name in both: still within the cap, still JSON.
  const name = "n".repeat(200);
  const widest = describeDraftChannelCall(ok({ draftId, workspace: `/${"d".repeat(300)}/${name}`, tokenFile: { path: `/${"h".repeat(300)}/${name}.token`, state: "written" } }));
  assert.ok(widest.details !== null && widest.details.length <= 500);
  assert.equal(JSON.parse(widest.details).tokenState, "written");
  // A refusal: the draft id from its details when well-formed; never a detail; a malformed id is not a target.
  const refusal = (details: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: { code: "X", message: "m", details } }) }], isError: true });
  assert.deepEqual(describeDraftChannelCall(refusal({ draftId, errno: "ENOSPC" })), { target: draftId, details: null });
  assert.deepEqual(describeDraftChannelCall(refusal({ draftId: "ytom_ch_x.secret" })), { target: null, details: null });
  assert.equal(describeDraftChannelCall(ok({ draftId: "UC_not_a_draft", workspace: "/r/x", tokenFile: { path: "/h/x.token", state: "written" } })).target, null);
});

// ---- the error paths after a key exists (AC-PD-05 with AC-PD-21 / 24, through the tool) ------------------------------------------

/** A Producer endpoint whose token files fail `link` with ENOSPC and hand the written content to `seenKeys`. */
async function failingLinkEndpoint(seenKeys: string[]) {
  const { home } = await env();
  let n = 0;
  const tokens = createProducerTokenServices({ store: memoryRoleTokenStore(), generateSecret: () => `failing${String(++n)}`.padEnd(43, "f") });
  const tokenFiles = () =>
    createAgentTokenFiles({
      tokenDir: tokenDirOf(home),
      fs: {
        ...nodeTokenFileFsOps,
        async writeExclusive(target, content, mode) {
          seenKeys.push(content.trim());
          await nodeTokenFileFsOps.writeExclusive(target, content, mode);
        },
        async link() {
          throw Object.assign(new Error(`ENOSPC: no space left on device, link '${home}/secret-path'`), { code: "ENOSPC" });
        },
      },
      getuid: () => (typeof process.getuid === "function" ? process.getuid() : null),
    });
  const endpoint = createProducerMcpEndpoint({
    isConnectionEnabled: async () => true,
    verifyToken: (token) => tokens.verifyToken(token),
    isProducerTool: (name) => PRODUCER_TOOL_NAMES.includes(name),
    recordRefusedCall: async () => {},
    createServer: ({ session }) => createMcpServer(undefined, { connectionEnabled: true, producerSession: createProducerSessionDeps(session, { draftChannelTokenFiles: tokenFiles }) }),
  });
  return { endpoint, token: (await tokens.issueToken({})).token };
}

test("AC-PD-24/05 (through the tool): the file write fails after the key is issued -- WRITE_FAILED with errno only, key revoked, no key anywhere", async () => {
  const e = await env();
  await mkdir(e.at("11 Disk full"));
  const issued: string[] = [];
  const { endpoint, token } = await failingLinkEndpoint(issued);
  const consoleLines: string[] = [];
  const failed = await withConsole(consoleLines, () => tool(endpoint, token, "producer_draft_channel_create", { workspace: e.at("11 Disk full"), title: "Disk full" }));
  assert.equal(failed.code, "DRAFT_TOKEN_FILE_WRITE_FAILED");
  const details = (failed.payload.error as { details: { draftId: string; errno: string } }).details;
  assert.match(details.draftId, DRAFT_ID);
  assert.equal(details.errno, "ENOSPC");
  assert.equal(JSON.stringify(failed.payload).includes("secret-path"), false, "the fs message (a path) does not travel");
  assert.equal(issued.length, 1, "a key was issued and handed to the writer");
  assert.ok(issued[0].startsWith(`ytom_ch_${details.draftId}.`));
  secrets.push(issued[0].slice(issued[0].lastIndexOf(".") + 1));
  // The just-issued key is revoked, no temp file or token file is left, and the row names the draft without details.
  assert.equal(await activeKeysOf(details.draftId), 0);
  await assert.rejects(createAgentTokenCore().verifyToken(issued[0]), (error: unknown) => (error as { code?: string }).code === "AGENT_TOKEN_INVALID");
  assert.deepEqual((await readdir(e.tokenDir)).filter((name) => name.includes("Disk full") || name.startsWith(".")), []);
  const row = (await listProducerCallLogEntries(1))[0];
  assert.deepEqual([row.tool, row.outcome, row.errorCode, row.target, row.detailsJson], ["producer_draft_channel_create", "error", "DRAFT_TOKEN_FILE_WRITE_FAILED", details.draftId, null]);
  // A retry with a working disk writes the file (no active key, made here: AC-PD-10).
  const { endpoint: good, tokens } = await producerEndpoint();
  const retry = await withConsole(consoleLines, async () => tool(good, (await tokens.issueToken({})).token, "producer_draft_channel_create", { workspace: e.at("11 Disk full"), title: "Disk full" }));
  assert.deepEqual([retry.payload.draftId, retry.payload.created, (retry.payload.tokenFile as { state: string }).state], [details.draftId, false, "written"]);
  secrets.push((await readKey(path.join(e.tokenDir, "11 Disk full.token"))).secret);
  await assertNoKey(secrets, consoleLines);
});

test("AC-PD-21/05 (through the tool): a key-looking file not this draft's is a conflict -- left byte-identical, its content nowhere", async () => {
  const e = await env();
  await mkdir(e.at("12 Taken"));
  assert.ok(created);
  // Another draft's real key text (the current 06 key) put at this folder's token path.
  const foreign = `${created.key}\n`;
  const { writeFile } = await import("node:fs/promises");
  const target = path.join(e.tokenDir, "12 Taken.token");
  await writeFile(target, foreign, { mode: 0o600 });
  const { endpoint, tokens } = await producerEndpoint();
  const token = (await tokens.issueToken({})).token;
  const draftsBefore = (await createDraftChannelsCore().list()).length;
  const consoleLines: string[] = [];
  const refused = await withConsole(consoleLines, () => tool(endpoint, token, "producer_draft_channel_create", { workspace: e.at("12 Taken"), title: "Taken" }));
  assert.equal(refused.code, "DRAFT_TOKEN_FILE_CONFLICT");
  assert.equal(await readFile(target, "utf8"), foreign);
  assert.equal((await createDraftChannelsCore().list()).length, draftsBefore, "nothing created");
  assert.equal((await createDraftChannelsCore().list()).some((d) => d.workspaceFolder === "12 Taken"), false);
  await assertNoKey(secrets, consoleLines);
});
