import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPathValidationFsAdapter } from "@/lib/local-path-validation/adapters/fs";
import { validateWorkspacePath } from "@/lib/local-path-validation/services";
import { isDomainError } from "./contracts";
import { createChannelWorkspacesServices, type ChannelWorkspaceStore } from "./services";

// BL-287 stage 2 (DRAFT_CHANNEL_PLAN.md §4.1, AC-DC-06; owner TG 2914 relay: a draft over an existing project folder). Expected
// behaviour written by hand from the plan: an active draft's workspace can be set to an existing non-empty folder, used as it is (no
// file inside is read, created, changed or removed); a folder inside or around another channel's or draft's folder is refused with
// CHANNEL_WORKSPACE_NESTED, both ways; a draft that is not active is refused like a channel that is not connected. Temp folders only.

const DEVICE = "device-this";
const DRAFT = "ytmdraft-AbCdEfGhIjKlMnOpQrSt_-";
const OTHER_DRAFT = "ytmdraft-ZzZzZzZzZzZzZzZzZzZzZz";

function memoryStore() {
  const rows = new Map<string, { path: string; updatedAt: Date }>();
  const store: ChannelWorkspaceStore = {
    async get(deviceId, channelId) {
      return rows.get(`${deviceId}|${channelId}`)?.path ?? null;
    },
    async list(deviceId) {
      return [...rows.entries()].filter(([key]) => key.startsWith(`${deviceId}|`)).map(([key, value]) => ({ channelId: key.split("|")[1], ...value }));
    },
    async set(deviceId, channelId, value) {
      if (value === null) rows.delete(`${deviceId}|${channelId}`);
      else rows.set(`${deviceId}|${channelId}`, { path: value, updatedAt: new Date("2026-12-03T00:00:00Z") });
    },
  };
  return { store, rows };
}

function services(appData: string, drafts: string[] = [DRAFT, OTHER_DRAFT], connected = ["UC_A"]) {
  const memory = memoryStore();
  return {
    memory,
    core: createChannelWorkspacesServices({
      readDeviceId: async () => DEVICE,
      ensureDeviceId: async () => DEVICE,
      store: memory.store,
      listConnectedChannelIds: async () => connected,
      listActiveDraftIds: async () => drafts,
      validatePath: (candidate) => validateWorkspacePath(candidate, { appDataDir: appData, ...createPathValidationFsAdapter() }),
      realpath: (candidate) => realpath(candidate),
    }),
  };
}

async function withRoot(run: (root: string, appData: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "draft-workspaces-test-"));
  try {
    const appData = path.join(root, "app-data");
    await mkdir(appData);
    await run(root, appData);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function snapshot(dir: string): Promise<Array<[string, string, number]>> {
  const out: Array<[string, string, number]> = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const full = path.join(entry.parentPath, entry.name);
    const info = await stat(full);
    out.push([path.relative(dir, full), entry.isFile() ? await readFile(full, "utf8") : "<dir>", info.mtimeMs]);
  }
  return out.sort((a, b) => a[0].localeCompare(b[0]));
}

async function assertCode(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => isDomainError(error) && error.code === code);
}

test("AC-DC-06 negatives: a draft that is not active (unknown, deleted or bound) gets no folder; nothing stored", () =>
  withRoot(async (root, appData) => {
    const folder = path.join(root, "project");
    await mkdir(folder);
    const { core, memory } = services(appData, [DRAFT]);
    await assertCode(core.setWorkspace({ channelId: OTHER_DRAFT, path: folder }), "CHANNEL_WORKSPACE_CHANNEL_NOT_CONNECTED");
    await assertCode(core.setWorkspace({ channelId: "ytmdraft-short", path: folder }), "CHANNEL_WORKSPACE_CHANNEL_NOT_CONNECTED");
    assert.equal(memory.rows.size, 0);
  }));

test("AC-DC-06 negatives: a draft folder inside, equal to or around another channel's or draft's folder is CHANNEL_WORKSPACE_NESTED", () =>
  withRoot(async (root, appData) => {
    const youtubeRoot = path.join(root, "YouTube");
    const channelFolder = path.join(youtubeRoot, "channel");
    const draftFolder = path.join(youtubeRoot, "draft-other");
    await mkdir(path.join(channelFolder, "inner"), { recursive: true });
    await mkdir(path.join(draftFolder, "inner"), { recursive: true });
    const { core } = services(appData);
    await core.setWorkspace({ channelId: "UC_A", path: channelFolder });
    await core.setWorkspace({ channelId: OTHER_DRAFT, path: draftFolder });
    await assertCode(core.setWorkspace({ channelId: DRAFT, path: path.join(channelFolder, "inner") }), "CHANNEL_WORKSPACE_NESTED");
    await assertCode(core.setWorkspace({ channelId: DRAFT, path: channelFolder }), "CHANNEL_WORKSPACE_NESTED");
    await assertCode(core.setWorkspace({ channelId: DRAFT, path: youtubeRoot }), "CHANNEL_WORKSPACE_NESTED");
    await assertCode(core.setWorkspace({ channelId: DRAFT, path: path.join(draftFolder, "inner") }), "CHANNEL_WORKSPACE_NESTED");
    // And the other way round: a channel's folder inside a draft's is refused too.
    await assertCode(core.setWorkspace({ channelId: "UC_A", path: path.join(draftFolder, "inner") }), "CHANNEL_WORKSPACE_NESTED");
  }));

test("AC-DC-06: an active draft's workspace is an existing non-empty folder, stored as written; its files are untouched", () =>
  withRoot(async (root, appData) => {
    const folder = path.join(root, "05 Existing project");
    await mkdir(path.join(folder, "02 Episodes", "E01"), { recursive: true });
    await writeFile(path.join(folder, "README.md"), "series bible\n");
    await writeFile(path.join(folder, "02 Episodes", "E01", "script.txt"), "scene 1\n");
    const before = await snapshot(folder);
    const { core } = services(appData);
    assert.deepEqual(await core.setWorkspace({ channelId: DRAFT, path: folder }), { configured: true, path: folder });
    assert.deepEqual(await core.getWorkspace({ channelId: DRAFT }), { configured: true, path: folder });
    assert.deepEqual(await snapshot(folder), before, "no file inside the folder is created, changed or removed");
  }));

test("AC-DC-06: drafts are listed apart -- listWorkspaces stays the connected channels, listDraftWorkspaces has the active drafts", () =>
  withRoot(async (root, appData) => {
    const folder = path.join(root, "project");
    await mkdir(folder);
    const { core } = services(appData);
    await core.setWorkspace({ channelId: DRAFT, path: folder });
    assert.deepEqual(await core.listWorkspaces(), [{ channelId: "UC_A", path: null, updatedAt: null }]);
    assert.deepEqual(await core.listDraftWorkspaces(), [
      { channelId: DRAFT, path: folder, updatedAt: "2026-12-03T00:00:00.000Z" },
      { channelId: OTHER_DRAFT, path: null, updatedAt: null },
    ]);
  }));
