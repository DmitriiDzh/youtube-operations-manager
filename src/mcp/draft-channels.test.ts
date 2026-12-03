import assert from "node:assert/strict";
import test from "node:test";
import { runInAgentSession } from "@/lib/agent-session";
import { createCliAuthService } from "@/lib/cli-auth";
import { db, getUserOAuthTokens, replaceDraftChannelRows, saveUserOAuthTokens, upsertOAuthUserFromCli, upsertUserOAuthOnSignIn, users } from "@/lib/db";
import { resolveGoogleCredentials } from "@/lib/google-credentials";
import { getAuthenticatedYoutube } from "@/lib/youtube-read-gateway";
import { createFactoryMcpServer, FACTORY_TOOL_NAMES, type FactoryToolDeps } from "./factory-server";
import { DRAFT_OPEN_AGENT_TOOLS, DRAFT_OPEN_FACTORY_TOOLS, DRAFT_OPEN_PRODUCER_CHANNEL_TOOLS, DRAFT_OPEN_PRODUCER_ONLY_TOOLS } from "./draft-tools";
import { PRODUCER_CHANNEL_TOOLS, PRODUCER_DRAFT_CHANNEL_TOOLS, PRODUCER_ONLY_TOOLS, PRODUCER_PLAYLIST_CHANNEL_TOOLS } from "./producer-tools";
import { createMcpServer, type ProducerSession } from "./server";

// BL-287 stage 2 (DRAFT_CHANNEL_PLAN.md §3.2 / §3.7 / §8 AC-DC-07, 08, 21, 23, 24, 26; ADR 0079 §3, §9). Expected answers written by hand
// from the plan, negatives first: a draft id reaches only the tools open for drafts (stage 2: its workspace folder and instance-level
// reads; stage 3b's review tools: draft-channels-reviews.test.ts); every other tool -- every YouTube read or write above all -- answers CHANNEL_NOT_BOUND before its handler runs (no
// credential, no YouTube call, nothing written); the draft's agent user never has Google credentials even if a check were bypassed;
// the channel lists mark every entry `bound`, real channels unchanged otherwise.

type ToolResult = { isError?: boolean; content: Array<{ text: string }> };
type Tools = Record<string, { handler: (args: unknown) => Promise<ToolResult> }>;

const DRAFT = "ytmdraft-AbCdEfGhIjKlMnOpQrSt_-";
const OTHER_DRAFT = "ytmdraft-ZzZzZzZzZzZzZzZzZzZzZz";
const GONE_DRAFT = "ytmdraft-GoneGoneGoneGoneGone__";
const DRAFT_USER = `ytmdraft-user:${DRAFT}`;

function draftRow(id: string, title: string, gone = false) {
  return { id, title, createdAt: "2026-12-03T00:00:00.000Z", createdVia: "web_ui", createdOn: null, researchTopicId: null, titleUpdatedAt: null, deletedAt: gone ? "2026-12-03T01:00:00.000Z" : null, boundChannelId: null, boundAt: null };
}

async function seedDrafts() {
  await replaceDraftChannelRows([draftRow(DRAFT, "Series pilot"), draftRow(OTHER_DRAFT, "Recipes pilot"), draftRow(GONE_DRAFT, "Deleted idea", true)]);
}

function errorCode(result: ToolResult): string | null {
  if (!result.isError) return null;
  const body = JSON.parse(result.content[0].text) as { error?: string | { code?: string }; code?: string };
  return typeof body.error === "string" ? body.error : (body.error?.code ?? body.code ?? null);
}

function payload(result: ToolResult): Record<string, unknown> {
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

/** A core whose every method records that it was reached (a draft must reach none of them). */
function recordingCore(reached: string[]) {
  return new Proxy({}, {
    get: (_target, prop) => async () => {
      reached.push(`core.${String(prop)}`);
      return {};
    },
  }) as unknown as Parameters<typeof createMcpServer>[0];
}

/** Any nested session/deps method records that it was reached and answers {}. */
function recordingTree(reached: string[], prefix: string): unknown {
  return new Proxy(function () {}, {
    get: (_target, prop) => (prop === "then" ? undefined : recordingTree(reached, `${prefix}.${String(prop)}`)),
    apply: () => {
      reached.push(prefix);
      return Promise.resolve({});
    },
  });
}

// -- AC-DC-23: the draft's agent user never has credentials -----------------------------------------------------------------------

test("AC-DC-23 negative: the draft agent user never gets a users row or a stored token, through any writer", async () => {
  const signIn = { userId: DRAFT_USER, name: null, email: "x@example.invalid", image: null, accessToken: "a", refreshToken: "r", tokenExpiry: null, scope: null };
  await assert.rejects(upsertUserOAuthOnSignIn(signIn));
  await assert.rejects(upsertOAuthUserFromCli({ ...signIn } as Parameters<typeof upsertOAuthUserFromCli>[0]));
  await assert.rejects(saveUserOAuthTokens(DRAFT_USER, { accessToken: "a", refreshToken: "r" }));
});

test("AC-DC-23 negative: even a users row with tokens under the draft agent user's id yields no credentials, on every lookup path", async () => {
  // Inserted directly, bypassing the writers above -- the lookup itself must still fail closed.
  await db.insert(users).values({ id: DRAFT_USER, email: "planted@example.invalid", accessToken: "planted-access", refreshToken: "planted-refresh" } as typeof users.$inferInsert);
  assert.equal(await getUserOAuthTokens(DRAFT_USER), null);
  // Review fix 3: refused even before the token lookup (CHANNEL_NOT_BOUND from the read gateway); was "User not authenticated".
  await assert.rejects(getAuthenticatedYoutube(DRAFT_USER), (e: unknown) => (e as { code?: string }).code === "CHANNEL_NOT_BOUND");
  await assert.rejects(resolveGoogleCredentials({ credentialRef: { userId: DRAFT_USER }, requiredScopes: [] }));
  // In a draft agent session the credential ref is always the session's own (draft) user -- never the device's active user.
  const auth = createCliAuthService();
  const ref = await runInAgentSession({ tokenId: "tok-draft", channelId: DRAFT, userId: DRAFT_USER }, () => auth.resolveEffectiveCredentialRef({}));
  assert.deepEqual(ref, { userId: DRAFT_USER });
});

// -- Agent endpoint: a channel worker on a draft token --------------------------------------------------------------------------

async function inSession<T>(channelId: string, userId: string, reached: string[], fn: (tools: Tools) => Promise<T>): Promise<T> {
  const server = createMcpServer(recordingCore(reached), { connectionEnabled: true, agentSession: { tokenId: `tok-${channelId}`, channelId, reverify: async () => {} } });
  const tools = (server as unknown as { _registeredTools: Tools })._registeredTools;
  return runInAgentSession({ tokenId: `tok-${channelId}`, channelId, userId }, () => fn(tools));
}

test("AC-DC-21 negatives: in a draft session every tool not open for drafts answers CHANNEL_NOT_BOUND before it runs", async () => {
  await seedDrafts();
  const reached: string[] = [];
  await inSession(DRAFT, DRAFT_USER, reached, async (tools) => {
    const closed = Object.keys(tools).filter((name) => !DRAFT_OPEN_AGENT_TOOLS.includes(name));
    assert.ok(closed.includes("apply") && closed.includes("playlist_create") && closed.includes("channel_sync") && closed.includes("agent_publishing_coverage") && closed.includes("agent_live_map_sources"), "the YouTube writes, the sync and the closed factory copies are among them");
    for (const name of closed) {
      const result = await tools[name].handler({ channelId: DRAFT, expectedChannelId: DRAFT, videoId: "v1", playlistId: "p1", title: "T" });
      assert.equal(errorCode(result), "CHANNEL_NOT_BOUND", name);
      assert.deepEqual((payload(result).error as { details?: unknown }).details, { channelId: DRAFT }, name);
    }
  });
  assert.deepEqual(reached, [], "no core method (YouTube read or write) was reached");
});

test("AC-DC-24 negatives: a draft session cannot read another draft's or a real channel's workspace; a real session cannot use a draft id", async () => {
  await seedDrafts();
  await inSession(DRAFT, DRAFT_USER, [], async (tools) => {
    for (const other of [OTHER_DRAFT, "UCabcdefghijklmnopqrstuv"]) {
      assert.equal(errorCode(await tools.agent_get_channel_workspace.handler({ channelId: other })), "CHANNEL_NOT_ACTIVE", other);
    }
  });
  await inSession("UC_DRAFT_TEST_REAL", "user-real", [], async (tools) => {
    assert.equal(errorCode(await tools.agent_get_channel_workspace.handler({ channelId: DRAFT })), "CHANNEL_NOT_ACTIVE");
    // Stage 4 opens the plan copies for drafts: the worker's channel pin answers first (its own channel only); a closed tool still
    // answers CHANNEL_NOT_BOUND.
    assert.equal(errorCode(await tools.agent_plan_list.handler({ channelId: DRAFT })), "CHANNEL_NOT_ACTIVE");
    assert.equal(errorCode(await tools.agent_publishing_coverage.handler({ channelId: DRAFT })), "CHANNEL_NOT_BOUND");
  });
});

test("AC-DC-07 (Agent): in a draft session channel_list is the draft with bound false; its workspace tool runs", async () => {
  await seedDrafts();
  await inSession(DRAFT, DRAFT_USER, [], async (tools) => {
    assert.deepEqual(payload(await tools.channel_list.handler({})), { channels: [{ channelId: DRAFT, title: "Series pilot", bound: false, workspace: null }] });
    const workspace = await tools.agent_get_channel_workspace.handler({ channelId: DRAFT });
    assert.equal(workspace.isError, undefined);
    assert.deepEqual(payload(workspace), { configured: false });
    // The instance-level reads open for drafts run too (no channel, no credential).
    for (const name of ["agent_get_capabilities", "agent_list_logical_paths"]) assert.equal((await tools[name].handler({})).isError, undefined, name);
  });
  // A deleted draft's session (its token no longer verifies; defence in depth) lists nothing.
  await inSession(GONE_DRAFT, `ytmdraft-user:${GONE_DRAFT}`, [], async (tools) => {
    assert.deepEqual(payload(await tools.channel_list.handler({})), { channels: [] });
  });
});

// -- Producer endpoint ----------------------------------------------------------------------------------------------------------

function producer(reached: string[], activeDrafts = new Set([DRAFT, OTHER_DRAFT])) {
  const explicit: Partial<ProducerSession> = {
    tokenId: "tok-producer",
    reverify: async () => {},
    resolveChannelUser: async (channelId) => {
      reached.push(`resolveChannelUser:${channelId}`);
      return channelId === "UC_PRODUCER_REAL" ? "user-real" : null;
    },
    isActiveDraft: async (channelId) => activeDrafts.has(channelId),
    recordCall: async () => {},
    listChannels: async () => [
      { channelId: "UC_PRODUCER_REAL", title: "Real channel", workspace: "/tmp/real" },
      { channelId: DRAFT, title: "Series pilot", workspace: null },
    ],
  };
  const session = new Proxy(explicit, {
    get: (target, prop) => (prop in target ? target[prop as keyof ProducerSession] : recordingTree(reached, `session.${String(prop)}`)),
  }) as ProducerSession;
  const server = createMcpServer(recordingCore(reached), { connectionEnabled: true, producerSession: session });
  return (server as unknown as { _registeredTools: Tools })._registeredTools;
}

test("AC-DC-08 negatives: on the Producer every channel tool and every Producer tool not open for drafts refuses a draft id first", async () => {
  await seedDrafts();
  const reached: string[] = [];
  const tools = producer(reached);
  const channelTools = [...Object.keys(PRODUCER_CHANNEL_TOOLS), ...Object.keys(PRODUCER_DRAFT_CHANNEL_TOOLS), ...Object.keys(PRODUCER_PLAYLIST_CHANNEL_TOOLS)].filter((name) => !DRAFT_OPEN_PRODUCER_CHANNEL_TOOLS.includes(name));
  const producerOnly = PRODUCER_ONLY_TOOLS.filter((name) => !DRAFT_OPEN_PRODUCER_ONLY_TOOLS.includes(name) && name !== "producer_list_channels" && name !== "producer_get_capabilities");
  assert.ok(channelTools.includes("agent_query_channel_analytics") && channelTools.includes("playlist_create"));
  assert.ok(producerOnly.includes("producer_video_thumbnail_replace") && producerOnly.includes("producer_upload_queue_add"));
  for (const name of [...channelTools, ...producerOnly]) {
    const result = await tools[name].handler({ channelId: DRAFT, video: "V1", videoId: "v1", expectedChannelId: DRAFT });
    assert.equal(errorCode(result), "CHANNEL_NOT_BOUND", name);
  }
  assert.deepEqual(reached, [], "no channel user was resolved and no session or core method was reached");
});

test("AC-DC-08: agent_get_channel_workspace runs for an active draft; an unknown, deleted or bound draft id is refused", async () => {
  await seedDrafts();
  const reached: string[] = [];
  const tools = producer(reached);
  const ok = await tools.agent_get_channel_workspace.handler({ channelId: DRAFT });
  assert.equal(ok.isError, undefined);
  assert.deepEqual(payload(ok), { configured: false, forChannelId: DRAFT });
  for (const gone of [GONE_DRAFT, "ytmdraft-NotInTheRegistryAtAll_x"]) {
    assert.equal(errorCode(await tools.agent_get_channel_workspace.handler({ channelId: gone })), "CHANNEL_NOT_ACTIVE", gone);
  }
  assert.deepEqual(reached, [], "a draft never goes through the connected-channel user lookup");
});

test("AC-DC-07 / 26 (Producer): producer_list_channels adds bound -- true for the real channel, false for the draft; nothing else changes", async () => {
  const tools = producer([]);
  assert.deepEqual(payload(await tools.producer_list_channels.handler({})).channels, [
    { channelId: "UC_PRODUCER_REAL", title: "Real channel", workspace: "/tmp/real", bound: true },
    { channelId: DRAFT, title: "Series pilot", workspace: null, bound: false },
  ]);
});

// -- Factory endpoint -----------------------------------------------------------------------------------------------------------

function factory(reached: string[]) {
  const explicit: Partial<FactoryToolDeps> = {
    listChannels: async () => [
      { channelId: "UC_FACTORY_REAL", title: "Real channel", workspace: { configured: true as const, path: "/tmp/real" } },
      { channelId: DRAFT, title: "Series pilot", workspace: { configured: false as const } },
    ],
    recordOutcome: async () => {},
    assertMutationAllowed: async () => {},
  };
  const deps = new Proxy(explicit, {
    get: (target, prop) => (prop in target ? target[prop as keyof FactoryToolDeps] : recordingTree(reached, `deps.${String(prop)}`)),
  }) as FactoryToolDeps;
  const server = createFactoryMcpServer(deps, { connectionEnabled: true, session: { tokenId: "tok-factory", async reverify() {} } });
  return (server as unknown as { _registeredTools: Tools })._registeredTools;
}

test("AC-DC-21 (Factory) negatives: every factory tool refuses a draft id in channelId or toChannelId before it runs", async () => {
  const reached: string[] = [];
  const tools = factory(reached);
  const closed = FACTORY_TOOL_NAMES.filter((name) => !DRAFT_OPEN_FACTORY_TOOLS.includes(name) && name !== "factory_list_channels");
  for (const name of closed) {
    assert.equal(errorCode(await tools[name].handler({ channelId: DRAFT })), "CHANNEL_NOT_BOUND", name);
  }
  assert.equal(errorCode(await tools.factory_plan_move.handler({ planId: "p1", toChannelId: DRAFT })), "CHANNEL_NOT_BOUND");
  assert.deepEqual(reached, [], "no factory dep was reached");
});

test("AC-DC-07 / 26 (Factory): factory_list_channels adds bound -- true for the real channel, false for the draft", async () => {
  const tools = factory([]);
  assert.deepEqual(payload(await tools.factory_list_channels.handler({})), {
    channels: [
      { channelId: "UC_FACTORY_REAL", title: "Real channel", workspace: { configured: true, path: "/tmp/real" }, bound: true },
      { channelId: DRAFT, title: "Series pilot", workspace: { configured: false }, bound: false },
    ],
  });
});
