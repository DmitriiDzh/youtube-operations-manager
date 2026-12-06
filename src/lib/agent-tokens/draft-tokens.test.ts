import assert from "node:assert/strict";
import test from "node:test";
import { isDomainError } from "./contracts";
import { createAgentTokenServices, hashAgentToken, type AgentTokenStore, type StoredAgentTokenRow } from "./services";

// BL-287 stage 2 (DRAFT_CHANNEL_PLAN.md §3.2, AC-DC-09 / 23 / 24; ADR 0079 §3). Expected behaviour written by hand from the plan, before
// the draft branch existed: a worker token for a draft is issued from the owner's Web UI without any Google identity (no live owner
// read), is bound to the draft id and to the draft's agent user `ytmdraft-user:<draft id>`, verifies only while the draft is active,
// and stops verifying at once when the draft is deleted or bound, or the token is revoked. A token never reaches another channel.

const DRAFT = "ytmdraft-AbCdEfGhIjKlMnOpQrSt_-";
const OTHER_DRAFT = "ytmdraft-ZzZzZzZzZzZzZzZzZzZzZz";
const DRAFT_USER = `ytmdraft-user:${DRAFT}`;

type Row = StoredAgentTokenRow & { tokenHash: string; revoked: boolean };

function memoryStore() {
  const rows: Row[] = [];
  const store: AgentTokenStore = {
    async replace(input) {
      for (const row of rows) if (row.channelId === input.channelId) row.revoked = true;
      rows.push({ ...input, createdAt: new Date("2026-12-03T00:00:00Z"), revoked: false });
    },
    async revokeForChannel(channelId) {
      let n = 0;
      for (const row of rows) if (row.channelId === channelId && !row.revoked) { row.revoked = true; n++; }
      return n;
    },
    async findActiveByHash(tokenHash) {
      return rows.find((row) => row.tokenHash === tokenHash && !row.revoked) ?? null;
    },
    async findByHash(tokenHash) {
      const row = rows.find((candidate) => candidate.tokenHash === tokenHash);
      return row ? { ...row, revokedAt: row.revoked ? new Date("2026-12-03T01:00:00Z") : null } : null;
    },
    async listActive() {
      return rows.filter((row) => !row.revoked);
    },
  };
  return { store, rows };
}

function setup(options: { activeDrafts?: Set<string>; withDraftPort?: boolean } = {}) {
  const memory = memoryStore();
  const activeDrafts = options.activeDrafts ?? new Set([DRAFT, OTHER_DRAFT]);
  const liveReads: string[] = [];
  const connectedReads: string[] = [];
  let counter = 0;
  const services = createAgentTokenServices({
    store: memory.store,
    getChannelConnectedUserId: async (channelId) => {
      connectedReads.push(channelId);
      return ({ UC_REAL_A: "user-a" } as Record<string, string>)[channelId] ?? null;
    },
    // A draft has no Google identity: the live owner read must never run for one (throwing spy).
    getLiveChannelIdForUser: async (userId) => {
      liveReads.push(userId);
      if (userId.startsWith("ytmdraft-user:")) throw new Error("the live owner read must never run for a draft");
      return userId === "user-a" ? "UC_REAL_A" : null;
    },
    ...(options.withDraftPort === false ? {} : { isActiveDraft: async (channelId: string) => activeDrafts.has(channelId) }),
    generateSecret: () => String(++counter).padStart(43, "s"),
  });
  return { services, memory, activeDrafts, liveReads, connectedReads };
}

async function assertCode(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => isDomainError(error) && error.code === code);
}

test("AC-DC-09 negatives: an unknown, malformed, deleted or bound draft gets no token; nothing is stored, no Google identity read", async () => {
  const { services, memory, activeDrafts, liveReads } = setup({ activeDrafts: new Set([DRAFT]) });
  await assertCode(services.issueToken({ channelId: "ytmdraft-NotInTheRegistryAtAll_x" }), "DRAFT_CHANNEL_NOT_FOUND");
  await assertCode(services.issueToken({ channelId: "ytmdraft-short" }), "DRAFT_CHANNEL_NOT_FOUND");
  await assertCode(services.issueToken({ channelId: "YTMDRAFT-AbCdEfGhIjKlMnOpQrSt_-" }), "DRAFT_CHANNEL_NOT_FOUND");
  activeDrafts.clear(); // deleted or bound since
  await assertCode(services.issueToken({ channelId: DRAFT }), "DRAFT_CHANNEL_NOT_FOUND");
  assert.equal(memory.rows.length, 0);
  assert.deepEqual(liveReads, []);
});

test("AC-DC-09 negative: without the draft registry port every draft token is refused (fail closed)", async () => {
  const { services } = setup({ withDraftPort: false });
  await assertCode(services.issueToken({ channelId: DRAFT }), "DRAFT_CHANNEL_NOT_FOUND");
});

test("AC-DC-09: an active draft's token is issued with no Google identity, bound to the draft and its agent user, and verifies", async () => {
  const { services, memory, liveReads, connectedReads } = setup();
  const issued = await services.issueToken({ channelId: DRAFT, label: "Producer pilot" });
  assert.equal(issued.token, `ytom_ch_${DRAFT}.${"1".padStart(43, "s")}`);
  assert.equal(issued.channelId, DRAFT);
  assert.equal(memory.rows[0].userId, DRAFT_USER);
  assert.equal(memory.rows[0].tokenHash, hashAgentToken(issued.token));
  assert.deepEqual(await services.verifyToken(issued.token), { tokenId: issued.tokenId, channelId: DRAFT, userId: DRAFT_USER });
  assert.deepEqual(liveReads, [], "no live owner read for a draft");
  assert.deepEqual(connectedReads, [], "a draft token is never checked against a channel connection");
});

test("AC-DC-09: the token stops verifying immediately once the draft is deleted or bound; a revoked token is refused", async () => {
  const { services, activeDrafts } = setup();
  const first = await services.issueToken({ channelId: DRAFT });
  activeDrafts.delete(DRAFT);
  await assertCode(services.verifyToken(first.token), "AGENT_TOKEN_INVALID");
  activeDrafts.add(DRAFT);
  assert.equal((await services.verifyToken(first.token)).channelId, DRAFT);
  assert.deepEqual(await services.revokeToken({ channelId: DRAFT }), { revoked: 1 });
  await assertCode(services.verifyToken(first.token), "AGENT_TOKEN_INVALID");
});

test("AC-DC-24: a draft token never acts for another draft or a real channel", async () => {
  const { services, memory } = setup();
  const issued = await services.issueToken({ channelId: DRAFT });
  const secret = issued.token.slice(`ytom_ch_${DRAFT}.`.length);
  // The same secret presented under another channel id: refused (the embedded id must be the row's).
  await assertCode(services.verifyToken(`ytom_ch_${OTHER_DRAFT}.${secret}`), "AGENT_TOKEN_INVALID");
  await assertCode(services.verifyToken(`ytom_ch_UC_REAL_A.${secret}`), "AGENT_TOKEN_INVALID");
  // A stored row whose user is not exactly the draft's agent user (tampered or synced wrong) is refused.
  memory.rows[0].userId = "user-a";
  await assertCode(services.verifyToken(issued.token), "AGENT_TOKEN_INVALID");
  memory.rows[0].userId = `ytmdraft-user:${OTHER_DRAFT}`;
  await assertCode(services.verifyToken(issued.token), "AGENT_TOKEN_INVALID");
});

test("AC-DC-24: a real channel's row carrying a draft agent user is refused, and the real path is unchanged", async () => {
  const { services, memory } = setup();
  const real = await services.issueToken({ channelId: "UC_REAL_A" });
  assert.deepEqual(await services.verifyToken(real.token), { tokenId: real.tokenId, channelId: "UC_REAL_A", userId: "user-a" });
  memory.rows[0].userId = DRAFT_USER;
  await assertCode(services.verifyToken(real.token), "AGENT_TOKEN_INVALID");
});

test("AC-DC-09: a draft token issued on one computer imports on another while the draft is active there; refused once it is not", async () => {
  const source = setup();
  const issued = await source.services.issueToken({ channelId: DRAFT });
  const target = setup();
  const imported = await target.services.importToken({ channelId: DRAFT, token: issued.token });
  assert.equal(imported.channelId, DRAFT);
  assert.equal(target.memory.rows[0].userId, DRAFT_USER);
  assert.equal((await target.services.verifyToken(issued.token)).userId, DRAFT_USER);
  assert.deepEqual(target.liveReads, []);
  const inactive = setup({ activeDrafts: new Set() });
  await assertCode(inactive.services.importToken({ channelId: DRAFT, token: issued.token }), "DRAFT_CHANNEL_NOT_FOUND");
});

test("BL-290 D3: findChannelOfHash names the channel of a hash and whether its token is active -- never a token, hash or user", async () => {
  const { services } = setup();
  const first = await services.issueToken({ channelId: DRAFT });
  const second = await services.issueToken({ channelId: DRAFT }); // revokes the first
  assert.deepEqual(await services.findChannelOfHash(hashAgentToken(second.token)), { channelId: DRAFT, active: true });
  assert.deepEqual(await services.findChannelOfHash(hashAgentToken(first.token)), { channelId: DRAFT, active: false });
  assert.equal(await services.findChannelOfHash(hashAgentToken("ytom_ch_unknown.x")), null);
  assert.equal(await services.findChannelOfHash(second.token), null, "a token instead of a hash finds nothing");
  assert.equal(await services.findChannelOfHash("ABC"), null);
});
