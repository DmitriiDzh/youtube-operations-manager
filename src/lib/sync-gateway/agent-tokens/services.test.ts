import assert from "node:assert/strict";
import test from "node:test";
import { createAgentTokensShareCore, type AgentTokensReportStore } from "./index";

// BL-300 (ADR 0083 §5), from the requirement: entries of a role this version does not know are left out of a peer's report, and how
// many were left out surfaces where the report is merged (returned, and logged once per report version -- the same report is pulled
// every sync cycle).

function memoryStore(): AgentTokensReportStore {
  let local: string | null = null;
  const peers: Record<string, string> = {};
  return {
    readLocal: async () => local,
    writeLocal: async (json) => void (local = json),
    readPeers: async () => ({ ...peers }),
    writePeer: async (deviceId, json) => void (peers[deviceId] = json),
  };
}

const entry = (role: string, hash: string) => ({ hash, role, channelId: null, userId: null, label: null, createdAt: "2026-12-18T10:00:00.000Z", revokedAt: null });
const bytes = (updatedAt: string, tokens: unknown[]) => new TextEncoder().encode(JSON.stringify({ format: "ytm-agent-tokens", version: 1, deviceId: "mac-2", updatedAt, tokens }));

test("BL-300: a merged peer report returns how many unknown-role entries were left out, and logs it once per report version", async (t) => {
  const warn = t.mock.method(console, "warn", () => undefined);
  const core = createAgentTokensShareCore({ store: memoryStore(), ownDeviceId: async () => "mac-1", clock: { now: () => new Date("2026-12-18T12:00:00.000Z") } });
  const first = bytes("2026-12-18T10:00:00.000Z", [entry("storyteller", "a".repeat(64)), entry("narrator", "b".repeat(64)), entry("producer", "c".repeat(64))]);

  assert.deepEqual(await core.mergeIncoming(first, "mac-2"), { accepted: true, leftOutUnknownRoleTokens: 2 });
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0].arguments[0]), /2 token\(s\).*mac-2/);
  assert.deepEqual((await core.listPeerReports())[0].tokens.map((token) => token.role), ["producer"]);

  // The same report pulled again: counted, not logged again.
  assert.equal((await core.mergeIncoming(first, "mac-2")).leftOutUnknownRoleTokens, 2);
  assert.equal(warn.mock.callCount(), 1);

  // A newer report of that peer with one left out: logged again.
  assert.equal((await core.mergeIncoming(bytes("2026-12-18T11:00:00.000Z", [entry("storyteller", "a".repeat(64))]), "mac-2")).leftOutUnknownRoleTokens, 1);
  assert.equal(warn.mock.callCount(), 2);

  // Nothing left out: nothing logged.
  assert.deepEqual(await core.mergeIncoming(bytes("2026-12-18T11:30:00.000Z", [entry("factory", "d".repeat(64))]), "mac-2"), { accepted: true, leftOutUnknownRoleTokens: 0 });
  assert.equal(warn.mock.callCount(), 2);
});

test("BL-300: a peer report with a malformed role is refused whole at merge, nothing stored", async () => {
  const store = memoryStore();
  const core = createAgentTokensShareCore({ store, ownDeviceId: async () => "mac-1", clock: { now: () => new Date("2026-12-18T12:00:00.000Z") } });
  await assert.rejects(core.mergeIncoming(bytes("2026-12-18T10:00:00.000Z", [entry("Producer", "a".repeat(64)), entry("producer", "c".repeat(64))]), "mac-2"), (error: unknown) => (error as { code?: string }).code === "validation_failed");
  assert.deepEqual(await store.readPeers(), {});
});
