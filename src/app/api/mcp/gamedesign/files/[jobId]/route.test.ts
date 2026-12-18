import assert from "node:assert/strict";
import test from "node:test";
import { createGamedesignTokenServices } from "@/lib/gamedesign-agent-tokens/services";
import { createProducerTokenServices } from "@/lib/producer-agent-tokens/services";
import type { RoleTokenStore } from "@/lib/role-agent-tokens";
import { DomainError } from "@/lib/shared-domain";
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
