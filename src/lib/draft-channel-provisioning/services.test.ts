import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { nodeTokenFileFsOps } from "@/lib/agent-token-files/adapters/fs";
import type { TokenFileFsOps } from "@/lib/agent-token-files/contracts";
import { createAgentTokenFiles, tokenDirOf } from "@/lib/agent-token-files/services";
import { createAgentTokenServices, type AgentTokenStore, type StoredAgentTokenRow } from "@/lib/agent-tokens/services";
import { newDraftChannelId } from "@/lib/channel-identity/new-id";
import { createChannelWorkspacesServices, type ChannelWorkspaceStore } from "@/lib/channel-workspaces/services";
import { createDraftChannelsService } from "@/lib/draft-channels/services";
import { createPathValidationFsAdapter } from "@/lib/local-path-validation/adapters/fs";
import { validateWorkspacePath } from "@/lib/local-path-validation/services";
import { isDomainError } from "@/lib/shared-domain";
import type { DraftChannelRecord } from "@/lib/sync-gateway";
import type { ProvisioningLock } from "./contracts";
import { createDraftChannelProvisioningService, createProvisioningLock } from "./services";

// BL-290 stage 1 (PRODUCER_DRAFT_CREATE_PLAN.md D4-D7, D12; AC-PD-02, 05, 07-25, 30-34, 36). Expected behaviour written by hand from
// the plan's acceptance criteria before the orchestrator existed (AGENTS.md §L). The real `draft-channels`, `channel-workspaces`,
// `agent-tokens` and `agent-token-files` services run over memory stores and temp folders -- never the real HOME, database or token
// folder. "No key in output": every answer, every error (message and details), the registry document, the folder rows and the
// console are searched for `ytom_` and for every secret actually issued.

const CHANNEL_A = "UCaaaaaaaaaaaaaaaaaaaaaa";
const CHANNEL_B = "UCbbbbbbbbbbbbbbbbbbbbbb";
const CHANNEL_OLD = "UCoooooooooooooooooooooo";
const DRAFT_ID = /^ytmdraft-[A-Za-z0-9_-]{22}$/;
const POSIX = process.platform !== "win32";
const uid = typeof process.getuid === "function" ? process.getuid() : null;

// ---- console capture (AC-PD-05: no key in a console line) ------------------------------------------------------------------------
const consoleLines: string[] = [];
const originals = { log: console.log, warn: console.warn, error: console.error, info: console.info };
beforeEach(() => {
  for (const name of ["log", "warn", "error", "info"] as const) console[name] = (...args: unknown[]) => void consoleLines.push(args.map(String).join(" "));
});
afterEach(() => Object.assign(console, originals));

const issuedKeys: string[] = [];
after(() => {
  for (const line of consoleLines) {
    assert.ok(!line.includes("ytom_"), `console line carries a key: ${line}`);
    for (const key of issuedKeys) assert.ok(!line.includes(key.split(".")[1]), "console line carries an issued secret");
  }
});

// ---- shared state of "the registry" (one Automerge document everywhere) and the per-computer pieces ------------------------------
type Shared = {
  drafts: Record<string, DraftChannelRecord>;
  /** The local `draft_channels` table (what "active on this computer" reads); lags the document when the projection fails. */
  table: Set<string>;
  projectionFails: { value: boolean };
};
const newShared = (): Shared => ({ drafts: {}, table: new Set(), projectionFails: { value: false } });
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

type TokenRow = StoredAgentTokenRow & { tokenHash: string; revoked: boolean };
function memoryTokenStore() {
  const rows: TokenRow[] = [];
  const store: AgentTokenStore = {
    async replace(input) {
      for (const row of rows) if (row.channelId === input.channelId) row.revoked = true;
      rows.push({ ...input, createdAt: new Date("2026-12-06T00:00:00Z"), revoked: false });
    },
    async revokeForChannel(channelId) {
      let n = 0;
      for (const row of rows) {
        if (row.channelId === channelId && !row.revoked) {
          row.revoked = true;
          n++;
        }
      }
      return n;
    },
    async findActiveByHash(tokenHash) {
      return rows.find((row) => row.tokenHash === tokenHash && !row.revoked) ?? null;
    },
    async findByHash(tokenHash) {
      const row = rows.find((candidate) => candidate.tokenHash === tokenHash);
      return row ? { ...row, revokedAt: row.revoked ? new Date("2026-12-06T01:00:00Z") : null } : null;
    },
    async listActive() {
      return rows.filter((row) => !row.revoked);
    },
  };
  return { store, rows };
}

function memoryWorkspaceStore() {
  const rows = new Map<string, { path: string; updatedAt: Date }>();
  let failNextSet = false;
  const store: ChannelWorkspaceStore = {
    async get(deviceId, channelId) {
      return rows.get(`${deviceId}|${channelId}`)?.path ?? null;
    },
    async list(deviceId) {
      return [...rows.entries()].filter(([key]) => key.startsWith(`${deviceId}|`)).map(([key, value]) => ({ channelId: key.split("|")[1], ...value }));
    },
    async set(deviceId, channelId, value) {
      if (failNextSet) {
        failNextSet = false;
        throw new Error("SQLITE_BUSY");
      }
      if (value === null) rows.delete(`${deviceId}|${channelId}`);
      else rows.set(`${deviceId}|${channelId}`, { path: value, updatedAt: new Date("2026-12-06T00:00:00Z") });
    },
  };
  return { store, rows, failNextSetOnce: () => void (failNextSet = true) };
}

async function tempDir(prefix: string): Promise<string> {
  return realpath(await mkdtemp(path.join(tmpdir(), prefix)));
}

type EnvOptions = {
  shared?: Shared;
  host?: string | null;
  device?: string;
  /** This computer cannot read its device id (`deviceId()` answers null); its folder rows still use `device`. */
  noDeviceId?: boolean;
  tokenStore?: ReturnType<typeof memoryTokenStore>;
  workspaceStore?: ReturnType<typeof memoryWorkspaceStore>;
  fsOps?: TokenFileFsOps;
  getuid?: () => number | null;
  lock?: ProvisioningLock;
  limit?: number;
  /** Reuse another env's folders, device and stores (the same computer). */
  sameComputerAs?: Computer;
  /** Connected channels and their folder names in the root; `null` = connected without a folder here. */
  connected?: Record<string, string | null>;
};
type Computer = { base: string; device: string; tokenStore: ReturnType<typeof memoryTokenStore>; workspaceStore: ReturnType<typeof memoryWorkspaceStore> };
type Env = Awaited<ReturnType<typeof makeEnv>>;

async function makeEnv(options: EnvOptions = {}) {
  const shared = options.shared ?? newShared();
  const base = options.sameComputerAs?.base ?? (await tempDir("bl290-prov-"));
  const root = path.join(base, "YouTube");
  const home = path.join(base, "home");
  const appData = path.join(base, "app-data");
  const device = options.device ?? options.sameComputerAs?.device ?? "device-mac";
  const host = options.host === undefined ? "mac" : options.host;
  const tokenStore = options.tokenStore ?? options.sameComputerAs?.tokenStore ?? memoryTokenStore();
  const workspaceStore = options.workspaceStore ?? options.sameComputerAs?.workspaceStore ?? memoryWorkspaceStore();
  const connected = options.connected ?? { [CHANNEL_A]: "01 Tropico", [CHANNEL_B]: "02 Japan" };
  if (!options.sameComputerAs) {
    await mkdir(root, { recursive: true });
    await mkdir(home, { recursive: true });
    await mkdir(appData, { recursive: true });
    for (const name of ["06 WWE ja", "07 WWE ko", "08 WWE es", "00 YT Producer", "00 Tools", "99 YT Manager Data", "!Temporary"]) await mkdir(path.join(root, name));
    for (const [channelId, folder] of Object.entries(connected)) {
      if (folder === null) continue;
      await mkdir(path.join(root, folder), { recursive: true });
      await workspaceStore.store.set(device, channelId, path.join(root, folder));
    }
  }
  let gateCalls = 0;
  let gateFails = false;
  const drafts = createDraftChannelsService({
    registry: {
      read: async () => ({ drafts: clone(shared.drafts) }),
      addDraft: async (record) => {
        if (shared.drafts[record.id]) throw new Error("duplicate id");
        shared.drafts[record.id] = clone(record);
        if (shared.projectionFails.value) throw new Error("projection failed after the save");
        shared.table.add(record.id);
      },
      renameDraft: async (id, title, at) => void Object.assign(shared.drafts[id], { title, titleUpdatedAt: at }),
    },
    newId: () => newDraftChannelId(),
    now: () => new Date("2026-12-06T10:00:00.000Z"),
    hostLabel: () => host,
    deviceId: async () => (options.noDeviceId ? null : device),
    assertDeviceAvailable: async () => undefined,
  });
  const workspaces = createChannelWorkspacesServices({
    readDeviceId: async () => device,
    ensureDeviceId: async () => device,
    store: workspaceStore.store,
    listConnectedChannelIds: async () => Object.keys(connected),
    listActiveDraftIds: async () => [...shared.table],
    validatePath: (candidate) => validateWorkspacePath(candidate, { appDataDir: appData, ...createPathValidationFsAdapter() }),
    realpath: (candidate) => realpath(candidate),
  });
  const tokens = createAgentTokenServices({
    store: tokenStore.store,
    getChannelConnectedUserId: async (channelId) => (channelId in connected ? `user-${channelId}` : null),
    getLiveChannelIdForUser: async (userId) => {
      if (userId.startsWith("ytmdraft-user:")) throw new Error("the live owner read must never run for a draft");
      return userId.replace(/^user-/, "");
    },
    isActiveDraft: async (channelId) => shared.table.has(channelId),
  });
  const tokenDir = tokenDirOf(home);
  const tokenFiles = createAgentTokenFiles({ tokenDir, fs: options.fsOps ?? nodeTokenFileFsOps, getuid: options.getuid ?? (() => uid) });
  const calls = { issue: 0, setWorkspace: 0, listStored: 0, revoke: 0 };
  const service = createDraftChannelProvisioningService({
    drafts,
    workspaces: {
      validatePath: (candidate) => validateWorkspacePath(candidate, { appDataDir: appData, ...createPathValidationFsAdapter() }),
      listWorkspaces: () => workspaces.listWorkspaces(),
      listStoredWorkspaces: () => (calls.listStored++, workspaces.listStoredWorkspaces()),
      setWorkspace: (input) => (calls.setWorkspace++, workspaces.setWorkspace(input)),
    },
    tokens: {
      issueToken: async (input) => {
        calls.issue++;
        const issued = await tokens.issueToken(input);
        issuedKeys.push(issued.token);
        return issued;
      },
      revokeToken: (input) => (calls.revoke++, tokens.revokeToken(input)),
      listActiveTokens: () => tokens.listActiveTokens(),
      findChannelOfHash: (hash) => tokens.findChannelOfHash(hash),
    },
    tokenFiles,
    fs: {
      realpath: (target) => realpath(target),
      isSymlink: async (target) => {
        try {
          return (await lstat(target)).isSymbolicLink();
        } catch {
          return false;
        }
      },
    },
    deviceId: async () => (options.noDeviceId ? null : device),
    now: () => new Date("2026-12-06T12:00:00.000Z"),
    assertDeviceAvailable: async () => {
      gateCalls++;
      if (gateFails) throw new Error("recovery mode is on");
    },
    lock: options.lock ?? createProvisioningLock(),
    maxProducerDrafts: options.limit,
  });
  return {
    service,
    shared,
    base,
    root,
    home,
    appData,
    device,
    tokenDir,
    tokenStore,
    workspaceStore,
    drafts,
    workspaces,
    tokens,
    calls,
    gateCalls: () => gateCalls,
    failGate: () => void (gateFails = true),
    at: (name: string) => path.join(root, name),
    tokenPath: (folder: string) => path.join(tokenDir, `${folder}.token`),
    activeKeysOf: (channelId: string) => tokenStore.rows.filter((row) => row.channelId === channelId && !row.revoked),
  };
}

/** AC-PD-05: nothing the caller or the owner can read holds a key. */
function assertNoKey(env: Env, ...outputs: unknown[]) {
  const texts = outputs.map((output) =>
    output instanceof Error ? `${output.message} ${JSON.stringify((output as { details?: unknown }).details ?? null)} ${String((output as { cause?: unknown }).cause ?? "")}` : JSON.stringify(output),
  );
  texts.push(JSON.stringify(env.shared.drafts), JSON.stringify([...env.workspaceStore.rows.entries()]));
  for (const text of texts) {
    assert.ok(!text.includes("ytom_"), `a key prefix leaked: ${text.slice(0, 300)}`);
    for (const key of issuedKeys) assert.ok(!text.includes(key.split(".")[1]), "an issued secret leaked");
  }
}

async function errorOf(promise: Promise<unknown>): Promise<Error & { code?: string; details?: Record<string, unknown> }> {
  try {
    await promise;
  } catch (error) {
    return error as Error & { code?: string; details?: Record<string, unknown> };
  }
  assert.fail("expected a refusal");
}

const exists = (target: string) => lstat(target).then(() => true, () => false);

/** A refusal leaves nothing: no record, no folder row besides the connected channels', no key row, no token file. */
async function assertNothingWritten(env: Env, connectedRows = 2) {
  assert.deepEqual(Object.keys(env.shared.drafts), []);
  assert.equal(env.workspaceStore.rows.size, connectedRows);
  assert.equal(env.tokenStore.rows.length, 0);
  assert.deepEqual(await readdir(env.tokenDir).catch(() => []), []);
}

// ---- create: happy path ----------------------------------------------------------------------------------------------------------

test("AC-PD-01/02/05: a new draft for <root>/06 WWE ja -- record, folder, key, a 0600 one-line file that verifies; no key anywhere", async () => {
  const env = await makeEnv();
  const answer = await env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan", language: "ja" });
  assert.match(answer.draftId, DRAFT_ID);
  assert.deepEqual(answer, {
    draftId: answer.draftId,
    title: "WWE Japan",
    language: "ja",
    workspace: env.at("06 WWE ja"),
    created: true,
    createdAt: "2026-12-06T10:00:00.000Z",
    createdBy: "producer",
    bound: false,
    tokenFile: { path: path.join(env.home, ".config", "yt-factory", "tokens", "06 WWE ja.token"), state: "written" },
  });

  const file = env.tokenPath("06 WWE ja");
  const content = await readFile(file, "utf8");
  assert.equal(content.split("\n").length, 2, "exactly one line");
  assert.ok(content.endsWith("\n"));
  const entry = await lstat(file);
  assert.ok(entry.isFile());
  if (POSIX) {
    assert.equal(entry.mode & 0o777, 0o600);
    assert.equal((await stat(env.tokenDir)).mode & 0o777, 0o700);
  }
  assert.deepEqual(await env.tokens.verifyToken(content.trim()), {
    tokenId: env.activeKeysOf(answer.draftId)[0].id,
    channelId: answer.draftId,
    userId: `ytmdraft-user:${answer.draftId}`,
  });

  const record = env.shared.drafts[answer.draftId];
  assert.equal(record.createdBy, "producer");
  assert.equal(record.createdVia, "mcp");
  assert.equal(record.createdOn, "mac");
  assert.equal(record.workspaceFolder, "06 WWE ja");
  assert.equal(record.language, "ja");
  assert.equal(await env.workspaces.getWorkspace({ channelId: answer.draftId }).then((r) => (r.configured ? r.path : null)), env.at("06 WWE ja"));
  assert.equal(env.gateCalls(), 1);
  assertNoKey(env, answer);
});

test("AC-PD-36: a valid language tag is stored and returned; English, en_US and a 36-character tag are validation_failed with nothing created", async () => {
  const env = await makeEnv();
  const answer = await env.service.create({ workspace: env.at("08 WWE es"), title: "WWE Latam", language: "es-419" });
  assert.equal(answer.language, "es-419");
  assert.equal(env.shared.drafts[answer.draftId].language, "es-419");
  const none = await env.service.create({ workspace: env.at("07 WWE ko"), title: "WWE Korea" });
  assert.equal(none.language, null);
  assert.equal("language" in env.shared.drafts[none.draftId], false, "no language: no field stored");

  const fresh = await makeEnv();
  const long = "en-abcdefgh-abcdefgh-abcdefgh-abcdef";
  assert.equal(long.length, 36);
  for (const language of ["English", "en_US", long, ""]) {
    const error = await errorOf(fresh.service.create({ workspace: fresh.at("06 WWE ja"), title: "x", language }));
    assert.ok(isDomainError(error) && error.code === "validation_failed", language);
  }
  for (const input of [{ workspace: fresh.at("06 WWE ja") }, { workspace: fresh.at("06 WWE ja"), title: "x", extra: 1 }, { title: "x" }, null]) {
    const error = await errorOf(fresh.service.create(input));
    assert.ok(isDomainError(error) && error.code === "validation_failed", JSON.stringify(input));
  }
  await assertNothingWritten(fresh);
  assert.equal(fresh.gateCalls(), 0, "refused before the gate");
});

// ---- idempotency -----------------------------------------------------------------------------------------------------------------

test("AC-PD-07: the same workspace again (also with a trailing slash, another title or language) is the same draft, 'present', no new key, the file unchanged", async () => {
  const env = await makeEnv();
  const first = await env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan", language: "ja" });
  const bytes = await readFile(env.tokenPath("06 WWE ja"));
  for (const input of [
    { workspace: env.at("06 WWE ja"), title: "WWE Japan", language: "ja" },
    { workspace: `${env.at("06 WWE ja")}/`, title: "Another title", language: "ko" },
    { workspace: env.at("06 WWE ja"), title: "Third" },
  ]) {
    const again = await env.service.create(input);
    assert.deepEqual(again, { ...first, created: false, tokenFile: { path: first.tokenFile.path, state: "present" } }, JSON.stringify(input));
  }
  assert.equal(env.tokenStore.rows.length, 1);
  assert.deepEqual(await readFile(env.tokenPath("06 WWE ja")), bytes);
  assert.equal(env.shared.drafts[first.draftId].title, "WWE Japan");
  assert.equal(env.shared.drafts[first.draftId].language, "ja");
  assert.equal(Object.keys(env.shared.drafts).length, 1);
});

test("AC-PD-08: the owner's own draft with this folder here and a key he kept -- returned as it is, 'missing', no new key, no file", async () => {
  const env = await makeEnv();
  const owner = await env.drafts.create({ title: "Owner idea" }, { createdVia: "web_ui" });
  await env.workspaces.setWorkspace({ channelId: owner.draftId, path: env.at("07 WWE ko") });
  const kept = await env.tokens.issueToken({ channelId: owner.draftId });
  issuedKeys.push(kept.token);

  const answer = await env.service.create({ workspace: env.at("07 WWE ko"), title: "WWE Korea", language: "ko" });
  assert.deepEqual(answer, {
    draftId: owner.draftId,
    title: "Owner idea",
    language: null,
    workspace: env.at("07 WWE ko"),
    created: false,
    createdAt: owner.createdAt,
    createdBy: "owner",
    bound: false,
    tokenFile: { path: env.tokenPath("07 WWE ko"), state: "missing" },
    next: "call producer_draft_channel_rotate_key; it revokes the key in use elsewhere",
  });
  assert.equal(env.tokenStore.rows.length, 1);
  assert.equal((await env.tokens.verifyToken(kept.token)).channelId, owner.draftId);
  assert.equal(await exists(env.tokenPath("07 WWE ko")), false);
  assertNoKey(env, answer);
});

test("AC-PD-09: an active draft already has the title (any case, spaces) and no folder here -- DRAFT_CHANNEL_TITLE_TAKEN with its id, nothing created", async () => {
  const env = await makeEnv();
  const owner = await env.drafts.create({ title: "WWE Japan" }, { createdVia: "web_ui" });
  const error = await errorOf(env.service.create({ workspace: env.at("06 WWE ja"), title: "  wwe JAPAN  " }));
  assert.ok(isDomainError(error) && error.code === "DRAFT_CHANNEL_TITLE_TAKEN");
  assert.deepEqual(error.details, { draftId: owner.draftId });
  assert.deepEqual(Object.keys(env.shared.drafts), [owner.draftId]);
  assert.equal(env.workspaceStore.rows.size, 2);
  assert.equal(env.tokenStore.rows.length, 0);
  assert.equal(await exists(env.tokenPath("06 WWE ja")), false);
});

test("AC-PD-10: a Producer draft with no active key -- file missing, or holding its revoked key -- gets a new key written", async () => {
  const env = await makeEnv();
  const first = await env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" });
  await env.tokens.revokeToken({ channelId: first.draftId });
  await rm(env.tokenPath("06 WWE ja"));
  const again = await env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" });
  assert.equal(again.draftId, first.draftId);
  assert.equal(again.created, false);
  assert.equal(again.tokenFile.state, "written");
  const key = (await readFile(env.tokenPath("06 WWE ja"), "utf8")).trim();
  assert.equal((await env.tokens.verifyToken(key)).channelId, first.draftId);

  // The file holds a revoked key of this draft ("ours", stale): replaced.
  await env.tokens.revokeToken({ channelId: first.draftId });
  const third = await env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" });
  assert.equal(third.tokenFile.state, "written");
  const newer = (await readFile(env.tokenPath("06 WWE ja"), "utf8")).trim();
  assert.notEqual(newer, key);
  assert.equal((await env.tokens.verifyToken(newer)).channelId, first.draftId);
  assertNoKey(env, again, third);
});

test("D5: an active key elsewhere and the file holding a revoked key of this draft -- 'stale', no new key", async () => {
  const env = await makeEnv();
  const first = await env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" });
  const owner = await env.tokens.issueToken({ channelId: first.draftId }); // the owner issued one in Settings; the file now holds a revoked key
  issuedKeys.push(owner.token);
  const again = await env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" });
  assert.equal(again.tokenFile.state, "stale");
  assert.equal(again.next, "call producer_draft_channel_rotate_key; it revokes the key in use elsewhere");
  assert.equal(env.tokenStore.rows.length, 2);
  assert.equal((await env.tokens.verifyToken(owner.token)).channelId, first.draftId);
});

test("AC-PD-11: the other computer (same record and key rows, no folder row, no file) resumes the draft by folder name -- 'missing', no key change", async () => {
  const a = await makeEnv();
  const created = await a.service.create({ workspace: a.at("06 WWE ja"), title: "WWE Japan" });
  const keyA = (await readFile(a.tokenPath("06 WWE ja"), "utf8")).trim();
  const b = await makeEnv({ shared: a.shared, tokenStore: a.tokenStore, host: "win", device: "device-win" });
  const answer = await b.service.create({ workspace: b.at("06 WWE ja"), title: "WWE Japan" });
  assert.equal(answer.draftId, created.draftId);
  assert.equal(answer.created, false);
  assert.equal(answer.workspace, b.at("06 WWE ja"));
  assert.equal(answer.tokenFile.state, "missing");
  assert.equal(answer.tokenFile.path, b.tokenPath("06 WWE ja"));
  assert.equal(a.tokenStore.rows.length, 1);
  assert.equal((await a.tokens.verifyToken(keyA)).channelId, created.draftId);
  assert.equal(await exists(b.tokenPath("06 WWE ja")), false);
  assert.equal(await b.workspaces.getWorkspace({ channelId: created.draftId }).then((r) => (r.configured ? r.path : null)), b.at("06 WWE ja"));
  assertNoKey(b, answer);
});

test("AC-PD-11a: the record arrived before the key row -- 'missing' and no key here; the other computer's key still verifies after its row arrives", async () => {
  const a = await makeEnv();
  const created = await a.service.create({ workspace: a.at("06 WWE ja"), title: "WWE Japan" });
  const keyA = (await readFile(a.tokenPath("06 WWE ja"), "utf8")).trim();
  const b = await makeEnv({ shared: a.shared, host: "win", device: "device-win" }); // its own token store: no row yet
  const answer = await b.service.create({ workspace: b.at("06 WWE ja"), title: "WWE Japan" });
  assert.equal(answer.tokenFile.state, "missing");
  assert.equal(b.tokenStore.rows.length, 0, "no key minted here");
  assert.equal(b.calls.issue, 0);
  // The key row arrives (agent-token-sync); the key verifies here and nothing revoked it.
  b.tokenStore.rows.push(...clone(a.tokenStore.rows).map((row) => ({ ...row, createdAt: new Date(row.createdAt) })));
  assert.equal((await b.tokens.verifyToken(keyA)).channelId, created.draftId);
});

// ---- BL-290 security review, finding 1: "made on this computer" is the device id, never the host name ----------------------------

test("review 1: another computer with the same host name but its own device id -- 'missing', no key minted (the first computer's key survives)", async () => {
  const a = await makeEnv({ host: "mac" });
  const created = await a.service.create({ workspace: a.at("06 WWE ja"), title: "WWE Japan" });
  const keyA = (await readFile(a.tokenPath("06 WWE ja"), "utf8")).trim();
  const b = await makeEnv({ shared: a.shared, host: "mac", device: "device-mac-2" }); // its own token store: the key row has not arrived
  const answer = await b.service.create({ workspace: b.at("06 WWE ja"), title: "WWE Japan" });
  assert.equal(answer.draftId, created.draftId);
  assert.equal(answer.tokenFile.state, "missing");
  assert.equal(b.calls.issue, 0, "no key minted on the second computer");
  assert.equal(b.tokenStore.rows.length, 0);
  assert.equal(await exists(b.tokenPath("06 WWE ja")), false);
  assert.equal((await a.tokens.verifyToken(keyA)).channelId, created.draftId);
});

test("review 1: the same device id -- the computer that made the draft (the owner's draft too) gets a key written when none is active", async () => {
  const env = await makeEnv({ host: "mac" });
  const owner = await env.drafts.create({ title: "Owner idea" }, { createdVia: "web_ui" });
  assert.equal(env.shared.drafts[owner.draftId].createdOnDevice, "device-mac");
  await env.workspaces.setWorkspace({ channelId: owner.draftId, path: env.at("07 WWE ko") });
  const answer = await env.service.create({ workspace: env.at("07 WWE ko"), title: "Owner idea" });
  assert.equal(answer.created, false);
  assert.equal(answer.tokenFile.state, "written");
  assert.equal((await env.tokens.verifyToken((await readFile(env.tokenPath("07 WWE ko"), "utf8")).trim())).channelId, owner.draftId);

  // A computer whose host name differs but whose device id is the same (the host was renamed) is still this computer.
  const renamed = await makeEnv({ sameComputerAs: env, shared: env.shared, host: "mac-renamed" });
  await env.tokens.revokeToken({ channelId: owner.draftId });
  await rm(env.tokenPath("07 WWE ko"));
  assert.equal((await renamed.service.create({ workspace: env.at("07 WWE ko"), title: "Owner idea" })).tokenFile.state, "written");
});

test("review 1: a record without a device id (older, same host name) or a computer that cannot read its own -- never made here, no key minted", async () => {
  const env = await makeEnv({ host: "mac" });
  const OLD = newDraftChannelId();
  env.shared.drafts[OLD] = {
    id: OLD,
    title: "Old draft",
    createdAt: "2026-12-01T00:00:00.000Z",
    createdVia: "web_ui",
    createdOn: "mac",
    researchTopicId: null,
    titleUpdatedAt: null,
    deletedAt: null,
    boundChannelId: null,
    boundAt: null,
  };
  env.shared.table.add(OLD);
  await env.workspaces.setWorkspace({ channelId: OLD, path: env.at("07 WWE ko") });
  const answer = await env.service.create({ workspace: env.at("07 WWE ko"), title: "Old draft" });
  assert.equal(answer.tokenFile.state, "missing");
  assert.equal(env.calls.issue, 0);

  // This computer cannot read its device id: a draft it made earlier (recorded with "device-mac") is not "made here" now.
  const created = await env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" });
  assert.equal(created.tokenFile.state, "written", "made in this call: written");
  await env.tokens.revokeToken({ channelId: created.draftId });
  await rm(env.tokenPath("06 WWE ja"));
  const blind = await makeEnv({ sameComputerAs: env, shared: env.shared, noDeviceId: true });
  const again = await blind.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" });
  assert.equal(again.tokenFile.state, "missing");
  assert.equal(blind.calls.issue, 0);
});

test("AC-PD-12: two concurrent creates of the same new workspace (two service instances, one process lock) make one draft and one key", async () => {
  const lock = createProvisioningLock();
  const a = await makeEnv({ lock });
  const twin = await makeEnv({ lock, sameComputerAs: a, shared: a.shared });
  const [x, y] = await Promise.all([
    a.service.create({ workspace: a.at("06 WWE ja"), title: "WWE Japan" }),
    twin.service.create({ workspace: a.at("06 WWE ja"), title: "WWE Japan" }),
  ]);
  assert.equal(x.draftId, y.draftId);
  assert.deepEqual([x.created, y.created].sort(), [false, true]);
  assert.equal(Object.keys(a.shared.drafts).length, 1);
  assert.equal(a.tokenStore.rows.length, 1);
});

// ---- workspace refusals ----------------------------------------------------------------------------------------------------------

test("AC-PD-13/14/20: missing, relative, '..', non-normalized, a file, too long, or overlapping app-data -- DRAFT_WORKSPACE_PATH_INVALID, nothing written", async () => {
  const env = await makeEnv();
  await writeFile(env.at("05 file"), "x");
  const cases = [
    env.at("05 Missing"),
    "06 WWE ja",
    "relative/06 WWE ja",
    `${env.root}/../YouTube/06 WWE ja`,
    `${env.root}/./06 WWE ja`,
    `${env.root}//06 WWE ja`,
    env.at("05 file"),
    "",
    `/${"a".repeat(4096)}`,
  ];
  for (const workspace of cases) {
    const error = await errorOf(env.service.create({ workspace, title: "x" }));
    assert.ok(isDomainError(error) && error.code === "DRAFT_WORKSPACE_PATH_INVALID", `${workspace.slice(0, 80)}: ${error.code}`);
  }
  await assertNothingWritten(env);

  // AC-PD-20: a folder in the root around the app-data directory (app-data placed inside it).
  const around = env.at("05 Holder");
  await mkdir(path.join(around, "data"), { recursive: true });
  const error = await errorOf(createDraftChannelProvisioningService(providerDepsWithAppData(env, path.join(around, "data"))).create({ workspace: around, title: "x" }));
  assert.ok(isDomainError(error) && error.code === "DRAFT_WORKSPACE_PATH_INVALID");
  assert.match(String(error.details?.reason), /app-data/);
  await assertNothingWritten(env);
});

/** The env's ports with another app-data directory (AC-PD-20) -- and a base to override single ports from (AC-PD-29). */
function providerDepsWithAppData(env: Env, appData: string) {
  return {
    drafts: env.drafts,
    workspaces: {
      validatePath: (candidate: string) => validateWorkspacePath(candidate, { appDataDir: appData, ...createPathValidationFsAdapter() }),
      listWorkspaces: () => env.workspaces.listWorkspaces(),
      listStoredWorkspaces: () => env.workspaces.listStoredWorkspaces(),
      setWorkspace: (input: { channelId: string; path: string }) => env.workspaces.setWorkspace(input),
    },
    tokens: env.tokens,
    tokenFiles: createAgentTokenFiles({ tokenDir: env.tokenDir, fs: nodeTokenFileFsOps, getuid: () => uid }),
    fs: { realpath: (target: string) => realpath(target), isSymlink: async (target: string) => (await lstat(target)).isSymbolicLink() },
    deviceId: async () => env.device,
    now: () => new Date(),
    assertDeviceAvailable: async () => undefined,
    lock: createProvisioningLock(),
  };
}

test("AC-PD-15: a folder outside the root, or a grandchild of the root -- DRAFT_WORKSPACE_OUTSIDE_ROOT", async () => {
  const env = await makeEnv();
  const outside = path.join(env.base, "elsewhere");
  await mkdir(outside);
  await mkdir(path.join(env.at("06 WWE ja"), "sub"));
  for (const workspace of [outside, path.join(env.at("06 WWE ja"), "sub"), env.root]) {
    const error = await errorOf(env.service.create({ workspace, title: "x" }));
    assert.ok(isDomainError(error) && error.code === "DRAFT_WORKSPACE_OUTSIDE_ROOT", `${workspace}: ${error.code}`);
  }
  await assertNothingWritten(env);
});

test("AC-PD-16: a symlink under the root, to outside or to another folder under the root (also written with a trailing slash) -- OUTSIDE_ROOT", async () => {
  const env = await makeEnv();
  const outside = path.join(env.base, "elsewhere");
  await mkdir(outside);
  await symlink(outside, env.at("09 Link out"));
  await symlink(env.at("06 WWE ja"), env.at("09 Link in"));
  for (const workspace of [env.at("09 Link out"), env.at("09 Link in"), `${env.at("09 Link in")}/`]) {
    const error = await errorOf(env.service.create({ workspace, title: "x" }));
    assert.ok(isDomainError(error) && error.code === "DRAFT_WORKSPACE_OUTSIDE_ROOT", `${workspace}: ${error.code}`);
  }
  await assertNothingWritten(env);
});

test("AC-PD-17: no connected channel's folder here, or two different parents -- DRAFT_WORKSPACE_ROOT_UNKNOWN (drafts' folders never make a root)", async () => {
  const none = await makeEnv({ connected: { [CHANNEL_A]: null } });
  const error = await errorOf(none.service.create({ workspace: none.at("06 WWE ja"), title: "x" }));
  assert.ok(isDomainError(error) && error.code === "DRAFT_WORKSPACE_ROOT_UNKNOWN");
  await assertNothingWritten(none, 0);

  // An owner's draft with a folder in the root does not make a root either.
  const draft = await none.drafts.create({ title: "Idea" }, { createdVia: "web_ui" });
  await none.workspaces.setWorkspace({ channelId: draft.draftId, path: none.at("07 WWE ko") });
  const again = await errorOf(none.service.create({ workspace: none.at("06 WWE ja"), title: "x" }));
  assert.ok(isDomainError(again) && again.code === "DRAFT_WORKSPACE_ROOT_UNKNOWN");

  const split = await makeEnv({ connected: { [CHANNEL_A]: "01 Tropico", [CHANNEL_B]: "Nested/02 Japan" } });
  const two = await errorOf(split.service.create({ workspace: split.at("06 WWE ja"), title: "x" }));
  assert.ok(isDomainError(two) && two.code === "DRAFT_WORKSPACE_ROOT_UNKNOWN");
  await assertNothingWritten(split);
});

test("AC-PD-18: '00 YT Producer' (any case), '00 Tools', '99 YT Manager Data' and '!Temporary' -- DRAFT_WORKSPACE_RESERVED", async () => {
  const env = await makeEnv();
  await mkdir(env.at("00 yt producer x")).catch(() => undefined);
  for (const name of ["00 YT Producer", "00 Tools", "99 YT Manager Data", "!Temporary", "00 yt producer x"]) {
    const error = await errorOf(env.service.create({ workspace: env.at(name), title: "x" }));
    assert.ok(isDomainError(error) && error.code === "DRAFT_WORKSPACE_RESERVED", `${name}: ${error.code}`);
  }
  await assertNothingWritten(env);
});

test("AC-PD-19: equal to a connected channel's folder, inside or around a stored folder (a disconnected channel's too, an active draft's) -- NESTED", async () => {
  const env = await makeEnv();
  // A disconnected channel's stored folder (it still counts here) and an owner's active draft whose folder sits deeper.
  await mkdir(env.at("04 Old"));
  await env.workspaceStore.store.set(env.device, CHANNEL_OLD, env.at("04 Old"));
  await mkdir(path.join(env.at("05 Holder"), "inner"), { recursive: true });
  const ownerDraft = await env.drafts.create({ title: "Inner idea" }, { createdVia: "web_ui" });
  await env.workspaceStore.store.set(env.device, ownerDraft.draftId, path.join(env.at("05 Holder"), "inner"));
  await mkdir(path.join(env.at("03 Group"), "deeper"), { recursive: true });
  await env.workspaceStore.store.set(env.device, "UCdisconnectedDeeper00000", path.join(env.at("03 Group"), "deeper"));
  const before = env.workspaceStore.rows.size;
  for (const [name, other] of [
    ["01 Tropico", CHANNEL_A],
    ["04 Old", CHANNEL_OLD],
    ["05 Holder", ownerDraft.draftId],
    ["03 Group", "UCdisconnectedDeeper00000"],
  ] as const) {
    const error = await errorOf(env.service.create({ workspace: env.at(name), title: `t ${name}` }));
    assert.ok(isDomainError(error) && error.code === "CHANNEL_WORKSPACE_NESTED", `${name}: ${error.code}`);
    assert.equal(error.details?.otherChannelId, other);
  }
  // Inside a stored folder: a disconnected channel whose stored folder is the root itself contains every candidate.
  await env.workspaceStore.store.set(env.device, "UCrootFolderChannel000000", env.root);
  const inside = await errorOf(env.service.create({ workspace: env.at("06 WWE ja"), title: "x" }));
  assert.ok(isDomainError(inside) && inside.code === "CHANNEL_WORKSPACE_NESTED");
  assert.equal(inside.details?.otherChannelId, "UCrootFolderChannel000000");
  assert.equal(Object.keys(env.shared.drafts).length, 1, "only the owner's draft");
  assert.equal(env.workspaceStore.rows.size, before + 1);
  assert.equal(env.tokenStore.rows.length, 0);

  // A deleted draft's leftover folder row does not count.
  const fresh = await makeEnv();
  const gone = await fresh.drafts.create({ title: "Gone" }, { createdVia: "web_ui" });
  await fresh.workspaceStore.store.set(fresh.device, gone.draftId, fresh.at("06 WWE ja"));
  fresh.shared.drafts[gone.draftId].deletedAt = "2026-12-05T00:00:00.000Z";
  fresh.shared.table.delete(gone.draftId);
  const ok = await fresh.service.create({ workspace: fresh.at("06 WWE ja"), title: "WWE Japan" });
  assert.notEqual(ok.draftId, gone.draftId);
  assert.equal(ok.tokenFile.state, "written");
});

// ---- token file refusals ---------------------------------------------------------------------------------------------------------

test("AC-PD-21: another channel's key, a role key or any text at the token path -- CONFLICT, byte-identical, nothing created, content nowhere", async () => {
  const env = await makeEnv();
  const other = await env.tokens.issueToken({ channelId: CHANNEL_A });
  issuedKeys.push(other.token);
  await mkdir(env.tokenDir, { recursive: true, mode: 0o700 });
  for (const content of [`${other.token}\n`, "ytom_pr_producerRoleKeyText\n", "some notes, not a key\n"]) {
    await writeFile(env.tokenPath("06 WWE ja"), content);
    const error = await errorOf(env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" }));
    assert.ok(isDomainError(error) && error.code === "DRAFT_TOKEN_FILE_CONFLICT", error.code);
    assert.equal(await readFile(env.tokenPath("06 WWE ja"), "utf8"), content);
    assert.ok(!`${error.message}${JSON.stringify(error.details ?? null)}`.includes(content.trim()));
    assertNoKey(env, error);
  }
  assert.deepEqual(Object.keys(env.shared.drafts), []);
  assert.equal(env.workspaceStore.rows.size, 2);
  assert.equal(env.tokenStore.rows.length, 1, "only the other channel's key");
});

test("AC-PD-22: the token path is a symlink -- CONFLICT, target unchanged; the folder is a symlink or another user's -- DRAFT_TOKEN_DIR_UNSAFE", async () => {
  const env = await makeEnv();
  await mkdir(env.tokenDir, { recursive: true, mode: 0o700 });
  const target = path.join(env.base, "target.txt");
  await writeFile(target, "target\n");
  await symlink(target, env.tokenPath("06 WWE ja"));
  const error = await errorOf(env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" }));
  assert.ok(isDomainError(error) && error.code === "DRAFT_TOKEN_FILE_CONFLICT");
  assert.equal(await readFile(target, "utf8"), "target\n");
  assert.deepEqual(Object.keys(env.shared.drafts), []);

  const linked = await makeEnv();
  const real = path.join(linked.base, "real-tokens");
  await mkdir(real);
  await mkdir(path.dirname(linked.tokenDir), { recursive: true });
  await symlink(real, linked.tokenDir);
  const dirError = await errorOf(linked.service.create({ workspace: linked.at("06 WWE ja"), title: "WWE Japan" }));
  assert.ok(isDomainError(dirError) && dirError.code === "DRAFT_TOKEN_DIR_UNSAFE");
  assert.deepEqual(await readdir(real), []);
  await assertNothingWritten({ ...linked, tokenDir: real } as Env);

  if (uid !== null) {
    const foreign = await makeEnv({ getuid: () => uid + 1 });
    await mkdir(foreign.tokenDir, { recursive: true, mode: 0o700 }); // closed to others: only the owner check refuses it
    const foreignError = await errorOf(foreign.service.create({ workspace: foreign.at("06 WWE ja"), title: "WWE Japan" }));
    assert.ok(isDomainError(foreignError) && foreignError.code === "DRAFT_TOKEN_DIR_UNSAFE");
    await assertNothingWritten(foreign);
  }
});

test("AC-PD-23: a folder named producer, Operator, HUB or starting with a dot -- DRAFT_TOKEN_FILE_NAME_INVALID before anything is written", async () => {
  const env = await makeEnv();
  for (const name of ["producer", "Operator", "HUB", ".hidden"]) {
    await mkdir(env.at(name));
    const error = await errorOf(env.service.create({ workspace: env.at(name), title: `t ${name}` }));
    assert.ok(isDomainError(error) && error.code === "DRAFT_TOKEN_FILE_NAME_INVALID", `${name}: ${error.code}`);
  }
  await assertNothingWritten(env);
  assert.equal(await exists(env.tokenDir), false, "not even the token folder");
});

function failingFs(step: "writeExclusive" | "link" | "rename"): TokenFileFsOps {
  const fail = () => Object.assign(new Error("ENOSPC: no space left on device, open '/private/secret/where'"), { code: "ENOSPC" });
  return {
    ...nodeTokenFileFsOps,
    async writeExclusive(target, content, mode) {
      if (step === "writeExclusive") {
        await nodeTokenFileFsOps.writeExclusive(target, content.slice(0, 4), mode);
        throw fail();
      }
      return nodeTokenFileFsOps.writeExclusive(target, content, mode);
    },
    async link(from, to) {
      if (step === "link") throw fail();
      return nodeTokenFileFsOps.link(from, to);
    },
    async rename(from, to) {
      if (step === "rename") throw fail();
      return nodeTokenFileFsOps.rename(from, to);
    },
  };
}

test("AC-PD-24: the write fails (ENOSPC at write, and at link) -- WRITE_FAILED { draftId, errno }, the key revoked, no temp file; a retry writes it", async () => {
  for (const step of ["writeExclusive", "link"] as const) {
    const env = await makeEnv({ fsOps: failingFs(step) });
    const error = await errorOf(env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" }));
    assert.ok(isDomainError(error) && error.code === "DRAFT_TOKEN_FILE_WRITE_FAILED", `${step}: ${error.code}`);
    const draftId = Object.keys(env.shared.drafts)[0];
    assert.deepEqual(error.details, { draftId, errno: "ENOSPC" });
    assert.ok(!error.message.includes("/private/secret") && !error.message.includes("no space left"));
    assert.equal(env.activeKeysOf(draftId).length, 0, "the just-issued key was revoked");
    assert.equal(env.tokenStore.rows.length, 1);
    assert.deepEqual(await readdir(env.tokenDir), [], "no temp file, no final file");
    assertNoKey(env, error);

    const retry = await makeEnv({ sameComputerAs: env, shared: env.shared });
    const answer = await retry.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" });
    assert.equal(answer.draftId, draftId);
    assert.equal(answer.tokenFile.state, "written");
    assert.equal((await env.tokens.verifyToken((await readFile(env.tokenPath("06 WWE ja"), "utf8")).trim())).channelId, draftId);
  }
});

test("AC-PD-25: a file appearing at the final path before the link is not overwritten -- CONFLICT, the issued key revoked", async () => {
  const racing: TokenFileFsOps = {
    ...nodeTokenFileFsOps,
    async link(from, to) {
      await writeFile(to, "appeared\n");
      return nodeTokenFileFsOps.link(from, to);
    },
  };
  const env = await makeEnv({ fsOps: racing });
  const error = await errorOf(env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" }));
  assert.ok(isDomainError(error) && error.code === "DRAFT_TOKEN_FILE_CONFLICT");
  const draftId = Object.keys(env.shared.drafts)[0];
  assert.equal(env.activeKeysOf(draftId).length, 0);
  assert.equal(await readFile(env.tokenPath("06 WWE ja"), "utf8"), "appeared\n");
  assert.deepEqual(await readdir(env.tokenDir), ["06 WWE ja.token"]);
  assertNoKey(env, error);
});

// ---- steps that fail half-way (D6) -----------------------------------------------------------------------------------------------

test("D6: the record saved but not projected -- DRAFT_CREATE_INCOMPLETE { step: registry }; once projected, the next call resumes it", async () => {
  const env = await makeEnv();
  env.shared.projectionFails.value = true;
  const error = await errorOf(env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" }));
  assert.ok(isDomainError(error) && error.code === "DRAFT_CREATE_INCOMPLETE");
  const draftId = Object.keys(env.shared.drafts)[0];
  assert.deepEqual(error.details, { draftId, step: "registry" });
  assert.equal(env.tokenStore.rows.length, 0);

  env.shared.projectionFails.value = false;
  env.shared.table.add(draftId); // the next registry change or merge rebuilds the table
  const answer = await env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" });
  assert.equal(answer.draftId, draftId);
  assert.equal(answer.created, false);
  assert.equal(answer.tokenFile.state, "written");
  assert.equal(Object.keys(env.shared.drafts).length, 1);
});

test("D6: the folder cannot be stored -- DRAFT_CREATE_INCOMPLETE { step: workspace }; the next call resumes the draft", async () => {
  const env = await makeEnv();
  env.workspaceStore.failNextSetOnce();
  const error = await errorOf(env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" }));
  assert.ok(isDomainError(error) && error.code === "DRAFT_CREATE_INCOMPLETE");
  const draftId = Object.keys(env.shared.drafts)[0];
  assert.equal(error.details?.draftId, draftId);
  assert.equal(error.details?.step, "workspace");
  assert.equal(env.tokenStore.rows.length, 0);
  const answer = await env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" });
  assert.equal(answer.draftId, draftId);
  assert.equal(answer.tokenFile.state, "written");
});

test("the device gate refusing stops the create and the rotate before anything is written", async () => {
  const env = await makeEnv();
  env.failGate();
  await assert.rejects(env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" }), /recovery mode/);
  await assertNothingWritten(env);

  const other = await makeEnv();
  const created = await other.service.create({ workspace: other.at("06 WWE ja"), title: "WWE Japan" });
  const rows = JSON.stringify(other.tokenStore.rows);
  const bytes = await readFile(other.tokenPath("06 WWE ja"));
  other.failGate();
  await assert.rejects(other.service.rotateKey({ draftId: created.draftId }), /recovery mode/);
  assert.equal(JSON.stringify(other.tokenStore.rows), rows);
  assert.deepEqual(await readFile(other.tokenPath("06 WWE ja")), bytes);
});

// ---- limit -----------------------------------------------------------------------------------------------------------------------

test("AC-PD-30: at 10 active Producer drafts the next new one is DRAFT_CHANNEL_LIMIT; resuming works; the owner's drafts do not count", async () => {
  const env = await makeEnv();
  await env.drafts.create({ title: "Owner one" }, { createdVia: "web_ui" });
  await env.drafts.create({ title: "Owner two" }, { createdVia: "web_ui" });
  const names = Array.from({ length: 11 }, (_, i) => `${10 + i} Mirror`);
  for (const name of names) await mkdir(env.at(name));
  const made = [];
  for (const name of names.slice(0, 10)) made.push(await env.service.create({ workspace: env.at(name), title: name }));
  assert.equal(made.filter((m) => m.created).length, 10);
  const error = await errorOf(env.service.create({ workspace: env.at(names[10]), title: names[10] }));
  assert.ok(isDomainError(error) && error.code === "DRAFT_CHANNEL_LIMIT");
  assert.equal(Object.keys(env.shared.drafts).length, 12);
  assert.equal(await exists(env.tokenPath(names[10])), false);
  const resumed = await env.service.create({ workspace: env.at(names[0]), title: names[0] });
  assert.equal(resumed.draftId, made[0].draftId);
  assert.equal(resumed.tokenFile.state, "present");
});

// ---- rotate ----------------------------------------------------------------------------------------------------------------------

test("AC-PD-31: rotate -- a new key verifies, the old one is refused, the file holds the new key (0600), revokedPrevious 1, no key in the answer", async () => {
  const env = await makeEnv();
  const created = await env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" });
  const oldKey = (await readFile(env.tokenPath("06 WWE ja"), "utf8")).trim();
  const answer = await env.service.rotateKey({ draftId: created.draftId });
  assert.deepEqual(answer, {
    draftId: created.draftId,
    workspace: env.at("06 WWE ja"),
    tokenFile: { path: env.tokenPath("06 WWE ja"), state: "written" },
    rotatedAt: "2026-12-06T12:00:00.000Z",
    revokedPrevious: 1,
  });
  const newKey = (await readFile(env.tokenPath("06 WWE ja"), "utf8")).trim();
  assert.notEqual(newKey, oldKey);
  assert.equal((await env.tokens.verifyToken(newKey)).channelId, created.draftId);
  const refused = await errorOf(env.tokens.verifyToken(oldKey));
  assert.ok(isDomainError(refused) && refused.code === "AGENT_TOKEN_INVALID");
  if (POSIX) assert.equal((await lstat(env.tokenPath("06 WWE ja"))).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(env.tokenDir), ["06 WWE ja.token"]);
  assertNoKey(env, answer);
});

test("D7 / question 4: the Producer may rotate the owner's draft (folder set here, no file yet) -- written, the owner's key revoked", async () => {
  const env = await makeEnv();
  const owner = await env.drafts.create({ title: "Owner idea" }, { createdVia: "web_ui" });
  await env.workspaces.setWorkspace({ channelId: owner.draftId, path: env.at("07 WWE ko") });
  const kept = await env.tokens.issueToken({ channelId: owner.draftId });
  issuedKeys.push(kept.token);
  const answer = await env.service.rotateKey({ draftId: owner.draftId });
  assert.equal(answer.revokedPrevious, 1);
  assert.equal(answer.tokenFile.state, "written");
  await assert.rejects(env.tokens.verifyToken(kept.token));
  assert.equal((await env.tokens.verifyToken((await readFile(env.tokenPath("07 WWE ko"), "utf8")).trim())).channelId, owner.draftId);
});

test("AC-PD-32: rotating a UC id, a malformed, unknown, deleted or bound draft -- DRAFT_CHANNEL_NOT_FOUND with no key change", async () => {
  const env = await makeEnv();
  const created = await env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" });
  const deleted = await env.service.create({ workspace: env.at("07 WWE ko"), title: "WWE Korea" });
  const bound = await env.service.create({ workspace: env.at("08 WWE es"), title: "WWE Latam" });
  env.shared.drafts[deleted.draftId].deletedAt = "2026-12-06T11:00:00.000Z";
  env.shared.drafts[bound.draftId].boundChannelId = CHANNEL_B;
  env.shared.drafts[bound.draftId].boundAt = "2026-12-06T11:00:00.000Z";
  const rowsBefore = JSON.stringify(env.tokenStore.rows);
  const callsBefore = { ...env.calls };
  for (const draftId of [CHANNEL_A, "ytmdraft-short", "ytmdraft-AAAAAAAAAAAAAAAAAAAAA!", "ytmdraft-ZZZZZZZZZZZZZZZZZZZZZZ", deleted.draftId, bound.draftId]) {
    const error = await errorOf(env.service.rotateKey({ draftId }));
    assert.ok(isDomainError(error) && error.code === "DRAFT_CHANNEL_NOT_FOUND", `${draftId}: ${error.code}`);
  }
  assert.equal(JSON.stringify(env.tokenStore.rows), rowsBefore);
  assert.equal(env.calls.issue, callsBefore.issue);
  assert.equal(env.calls.revoke, callsBefore.revoke);
  assert.equal(env.calls.listStored, callsBefore.listStored, "no folder lookup for a refused id");
  assert.ok(created.draftId);
});

test("AC-PD-33: rotating with a conflicting file or a symlink at the token path is refused; with no folder here -- INCOMPLETE { step: workspace }", async () => {
  const env = await makeEnv();
  const created = await env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" });
  const rows = () => JSON.stringify(env.tokenStore.rows);
  const before = rows();
  await writeFile(env.tokenPath("06 WWE ja"), "some notes, not a key\n");
  const conflict = await errorOf(env.service.rotateKey({ draftId: created.draftId }));
  assert.ok(isDomainError(conflict) && conflict.code === "DRAFT_TOKEN_FILE_CONFLICT");
  assert.equal(await readFile(env.tokenPath("06 WWE ja"), "utf8"), "some notes, not a key\n");
  await rm(env.tokenPath("06 WWE ja"));
  const target = path.join(env.base, "target.txt");
  await writeFile(target, "target\n");
  await symlink(target, env.tokenPath("06 WWE ja"));
  const linked = await errorOf(env.service.rotateKey({ draftId: created.draftId }));
  assert.ok(isDomainError(linked) && linked.code === "DRAFT_TOKEN_FILE_CONFLICT");
  assert.equal(await readFile(target, "utf8"), "target\n");
  assert.equal(rows(), before);

  const owner = await env.drafts.create({ title: "No folder" }, { createdVia: "web_ui" });
  const incomplete = await errorOf(env.service.rotateKey({ draftId: owner.draftId }));
  assert.ok(isDomainError(incomplete) && incomplete.code === "DRAFT_CREATE_INCOMPLETE");
  assert.deepEqual(incomplete.details, { draftId: owner.draftId, step: "workspace" });
  assert.equal(rows(), before);
});

test("AC-PD-34: the rotate write fails after the issue -- WRITE_FAILED; a retry finds the file still 'ours' (a revoked key of the draft) and succeeds", async () => {
  const env = await makeEnv();
  const created = await env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" });
  const oldKey = (await readFile(env.tokenPath("06 WWE ja"), "utf8")).trim();
  const broken = await makeEnv({ sameComputerAs: env, shared: env.shared, fsOps: failingFs("rename") });
  const error = await errorOf(broken.service.rotateKey({ draftId: created.draftId }));
  assert.ok(isDomainError(error) && error.code === "DRAFT_TOKEN_FILE_WRITE_FAILED");
  assert.deepEqual(error.details, { draftId: created.draftId, errno: "ENOSPC" });
  assert.equal(await readFile(env.tokenPath("06 WWE ja"), "utf8"), `${oldKey}\n`);
  await assert.rejects(env.tokens.verifyToken(oldKey), "the old key is revoked");
  assert.deepEqual(await readdir(env.tokenDir), ["06 WWE ja.token"]);
  assertNoKey(env, error);

  const retry = await env.service.rotateKey({ draftId: created.draftId });
  assert.equal(retry.tokenFile.state, "written");
  assert.equal((await env.tokens.verifyToken((await readFile(env.tokenPath("06 WWE ja"), "utf8")).trim())).channelId, created.draftId);
});

// ---- BL-290 security review, findings 2, 4 and 6 ---------------------------------------------------------------------------------

test("review 4: a refusal writes nothing, not even the token folder -- the limit, a bad path, a reserved name", async () => {
  const env = await makeEnv({ limit: 0 });
  const limit = await errorOf(env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" }));
  assert.ok(isDomainError(limit) && limit.code === "DRAFT_CHANNEL_LIMIT", limit.code);
  const badPath = await errorOf(env.service.create({ workspace: "relative/06 WWE ja", title: "WWE Japan" }));
  assert.ok(isDomainError(badPath) && badPath.code === "DRAFT_WORKSPACE_PATH_INVALID");
  const reserved = await errorOf(env.service.create({ workspace: env.at("00 Tools"), title: "Tools" }));
  assert.ok(isDomainError(reserved) && reserved.code === "DRAFT_WORKSPACE_RESERVED");
  await assertNothingWritten(env);
  assert.equal(await exists(env.tokenDir), false, "no token folder");
  assert.equal(await exists(path.dirname(env.tokenDir)), false, "nor its parent");
});

test("review 4: a token folder open to the group or others (0755) -- DRAFT_TOKEN_DIR_UNSAFE for create and rotate, nothing written, the mode left as it was", async () => {
  if (!POSIX || uid === null) return;
  const env = await makeEnv();
  const created = await env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" });
  const before = await readFile(env.tokenPath("06 WWE ja"), "utf8");
  await chmod(env.tokenDir, 0o755);
  const rotate = await errorOf(env.service.rotateKey({ draftId: created.draftId }));
  assert.ok(isDomainError(rotate) && rotate.code === "DRAFT_TOKEN_DIR_UNSAFE", rotate.code);
  const create = await errorOf(env.service.create({ workspace: env.at("07 WWE ko"), title: "WWE Korea" }));
  assert.ok(isDomainError(create) && create.code === "DRAFT_TOKEN_DIR_UNSAFE", create.code);
  assert.deepEqual(Object.keys(env.shared.drafts), [created.draftId], "no second draft");
  assert.equal(env.tokenStore.rows.length, 1, "no key issued");
  assert.equal(await readFile(env.tokenPath("06 WWE ja"), "utf8"), before);
  assert.equal((await stat(env.tokenDir)).mode & 0o777, 0o755);
});

test("review 2: a file swapped in at the token path during the rotate write -- CONFLICT, the swapped-in file untouched, the issued key revoked", async () => {
  const env = await makeEnv();
  const created = await env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" });
  const swapping: TokenFileFsOps = {
    ...nodeTokenFileFsOps,
    async writeExclusive(target, content, mode) {
      await nodeTokenFileFsOps.writeExclusive(target, content, mode);
      await writeFile(env.tokenPath("06 WWE ja"), "the owner's notes\n");
    },
  };
  const racing = await makeEnv({ sameComputerAs: env, shared: env.shared, fsOps: swapping });
  const error = await errorOf(racing.service.rotateKey({ draftId: created.draftId }));
  assert.ok(isDomainError(error) && error.code === "DRAFT_TOKEN_FILE_CONFLICT", error.code);
  assert.equal(await readFile(env.tokenPath("06 WWE ja"), "utf8"), "the owner's notes\n");
  assert.deepEqual(await readdir(env.tokenDir), ["06 WWE ja.token"], "no temp file left");
  assert.equal(env.activeKeysOf(created.draftId).length, 0, "the key issued for the failed write is revoked");
  assertNoKey(env, error);
});

test("review 6: the file left by a deleted or a bound draft is replaced by the new draft's key -- written, no permanent conflict", async () => {
  for (const ending of ["deleted", "bound"] as const) {
    const env = await makeEnv();
    const first = await env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" });
    const leftover = await readFile(env.tokenPath("06 WWE ja"), "utf8");
    // The draft ends (its record keeps a tombstone); its key row may stay active, its file stays in the token folder.
    Object.assign(env.shared.drafts[first.draftId], ending === "deleted" ? { deletedAt: "2026-12-06T11:00:00.000Z" } : { boundChannelId: CHANNEL_OLD, boundAt: "2026-12-06T11:00:00.000Z" });
    env.shared.table.delete(first.draftId);

    const again = await env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan again" });
    assert.notEqual(again.draftId, first.draftId, ending);
    assert.equal(again.created, true);
    assert.equal(again.tokenFile.state, "written", ending);
    const key = (await readFile(env.tokenPath("06 WWE ja"), "utf8")).trim();
    assert.notEqual(`${key}\n`, leftover);
    assert.equal((await env.tokens.verifyToken(key)).channelId, again.draftId);
    assert.deepEqual(await readdir(env.tokenDir), ["06 WWE ja.token"]);
    assertNoKey(env, again);
  }
});

test("review 6: a leftover with an active key of the new draft elsewhere is 'missing' (rotate replaces it); an active draft's key or a key without a record stays a CONFLICT", async () => {
  const env = await makeEnv();
  const first = await env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" });
  // Another active draft's key at another folder's path: a conflict, byte-identical.
  const firstKey = await readFile(env.tokenPath("06 WWE ja"), "utf8");
  await writeFile(env.tokenPath("07 WWE ko"), firstKey);
  const taken = await errorOf(env.service.create({ workspace: env.at("07 WWE ko"), title: "WWE Korea" }));
  assert.ok(isDomainError(taken) && taken.code === "DRAFT_TOKEN_FILE_CONFLICT", taken.code);
  assert.equal(await readFile(env.tokenPath("07 WWE ko"), "utf8"), firstKey);

  // A key of a draft id with no record here (its record may not have synced yet): a conflict.
  const ghost = newDraftChannelId();
  env.shared.table.add(ghost);
  const ghostKey = await env.tokens.issueToken({ channelId: ghost });
  issuedKeys.push(ghostKey.token);
  env.shared.table.delete(ghost);
  await writeFile(env.tokenPath("08 WWE es"), `${ghostKey.token}\n`);
  const unknown = await errorOf(env.service.create({ workspace: env.at("08 WWE es"), title: "WWE Latam" }));
  assert.ok(isDomainError(unknown) && unknown.code === "DRAFT_TOKEN_FILE_CONFLICT", unknown.code);
  assert.equal(await readFile(env.tokenPath("08 WWE es"), "utf8"), `${ghostKey.token}\n`);
  assert.equal(Object.keys(env.shared.drafts).length, 1, "no draft created by the refusals");

  // The first draft is deleted; a draft made on another computer for the same folder name, its key active there, is resumed here.
  Object.assign(env.shared.drafts[first.draftId], { deletedAt: "2026-12-06T11:00:00.000Z" });
  env.shared.table.delete(first.draftId);
  const other = await makeEnv({ shared: env.shared, tokenStore: env.tokenStore, host: "win", device: "device-win" });
  const elsewhere = await other.service.create({ workspace: other.at("06 WWE ja"), title: "WWE Japan" });
  assert.equal(elsewhere.tokenFile.state, "written", "its key is active, in the other computer's file");
  const resumed = await env.service.create({ workspace: env.at("06 WWE ja"), title: "WWE Japan" });
  assert.equal(resumed.draftId, elsewhere.draftId);
  assert.equal(resumed.tokenFile.state, "missing", "a leftover is never this draft's key");
  assert.equal(await readFile(env.tokenPath("06 WWE ja"), "utf8"), firstKey, "left until a rotate");
  const rotated = await env.service.rotateKey({ draftId: elsewhere.draftId });
  assert.equal(rotated.tokenFile.state, "written");
  assert.equal((await env.tokens.verifyToken((await readFile(env.tokenPath("06 WWE ja"), "utf8")).trim())).channelId, elsewhere.draftId);
});

// ---- scope (D2, D11; AC-PD-29) ---------------------------------------------------------------------------------------------------

test("AC-PD-29: a port that hands back a UC id is never passed to setWorkspace or issueToken", async () => {
  const env = await makeEnv();
  const fake = {
    draftId: CHANNEL_A,
    title: "x",
    createdAt: "2026-12-06T10:00:00.000Z",
    createdVia: "mcp",
    createdOn: "mac",
    researchTopicId: null,
    state: "active" as const,
    boundChannelId: null,
    createdBy: "producer" as const,
    workspaceFolder: "06 WWE ja",
    language: null,
    createdOnDevice: "device-mac",
  };
  const calls: string[] = [];
  const service = createDraftChannelProvisioningService({
    ...providerDepsWithAppData(env, env.appData),
    drafts: { list: async () => [], get: async () => fake, create: async () => fake },
    workspaces: {
      validatePath: (candidate) => validateWorkspacePath(candidate, { appDataDir: env.appData, ...createPathValidationFsAdapter() }),
      listWorkspaces: () => env.workspaces.listWorkspaces(),
      listStoredWorkspaces: async () => [{ channelId: CHANNEL_A, path: env.at("01 Tropico") }],
      setWorkspace: async (input) => void calls.push(`setWorkspace ${input.channelId}`),
    },
    tokens: {
      issueToken: async (input) => (calls.push(`issue ${input.channelId}`), { token: "never" }),
      revokeToken: async (input) => (calls.push(`revoke ${input.channelId}`), { revoked: 0 }),
      listActiveTokens: async () => [],
      findChannelOfHash: async () => null,
    },
  });
  const created = await errorOf(service.create({ workspace: env.at("06 WWE ja"), title: "x" }));
  assert.ok(isDomainError(created) && created.code === "DRAFT_CHANNEL_NOT_FOUND");
  const rotated = await errorOf(service.rotateKey({ draftId: CHANNEL_A }));
  assert.ok(isDomainError(rotated) && rotated.code === "DRAFT_CHANNEL_NOT_FOUND");
  assert.deepEqual(calls, []);
});

test("AC-PD-29: the orchestrator and the token file module import no YouTube gateway, no channel-connections, no write-context, no database", async () => {
  const offenders: string[] = [];
  for (const dir of ["src/lib/draft-channel-provisioning", "src/lib/agent-token-files"]) {
    for (const entry of await readdir(path.resolve(process.cwd(), dir), { recursive: true })) {
      const name = String(entry);
      if (!/\.tsx?$/.test(name) || name.includes(".test.")) continue;
      const text = await readFile(path.resolve(process.cwd(), dir, name), "utf8");
      if (/youtube-(read|write)-gateway|googleapis|@\/lib\/(channel-connections|write-context|db|sync-gateway)(\/|["'])|fetch\(/.test(text)) offenders.push(`${dir}/${name}`);
    }
  }
  assert.deepEqual(offenders, []);
});
