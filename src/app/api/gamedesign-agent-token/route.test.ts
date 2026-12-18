import assert from "node:assert/strict";
import test from "node:test";
import { DomainError } from "@/lib/gamedesign-agent-tokens/contracts";
import { createGamedesignCallsGetHandler } from "./calls/route";
import { createImportGamedesignTokenPostHandler } from "./import/route";
import { createGamedesignTokenDeleteHandler, createGamedesignTokenGetHandler, createGamedesignTokenPostHandler } from "./route";

// BL-300 (ADR 0083), from the requirement: the owner manages the GameDesign token like the Producer's -- 401 without a Web session
// before the core is touched, the plaintext only in the issue answer (uncached), an import answer or error never echoes the token,
// and the call log is the owner's read only.

const fail = async (): Promise<never> => {
  throw new Error("must not be called");
};
const post = (url: string, body: string) => new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body });
const signedIn = async () => ({ user: { id: "user-1" } });

test("BL-300: every unauthenticated method is rejected with 401 before touching the core or the log", async () => {
  const deps = { getSession: async () => null, core: { issueToken: fail, revokeToken: fail, getActiveToken: fail } };
  assert.equal((await createGamedesignTokenGetHandler(deps)()).status, 401);
  assert.equal((await createGamedesignTokenPostHandler(deps)(post("http://localhost/api/gamedesign-agent-token", "{}"))).status, 401);
  assert.equal((await createGamedesignTokenDeleteHandler(deps)()).status, 401);
  assert.equal((await createImportGamedesignTokenPostHandler({ getSession: async () => null, core: { importToken: fail } })(post("http://localhost/api/gamedesign-agent-token/import", "{}"))).status, 401);
  assert.equal((await createGamedesignCallsGetHandler({ getSession: async () => null, listCalls: fail })()).status, 401);
});

test("BL-300: issue answers 201 with the token once and no-store; status and revoke carry no token", async () => {
  const core = {
    issueToken: async () => ({ tokenId: "t1", label: null, createdAt: "2026-12-18T10:00:00.000Z", token: "ytom_gd_secret" }),
    getActiveToken: async () => ({ tokenId: "t1", label: null, createdAt: "2026-12-18T10:00:00.000Z" }),
    revokeToken: async () => ({ revoked: 1 }),
  };
  const issued = await createGamedesignTokenPostHandler({ getSession: signedIn, core })(post("http://localhost/api/gamedesign-agent-token", ""));
  assert.equal(issued.status, 201);
  assert.equal(issued.headers.get("cache-control"), "no-store");
  assert.equal((await issued.json()).token.token, "ytom_gd_secret");
  assert.equal(JSON.stringify(await (await createGamedesignTokenGetHandler({ getSession: signedIn, core })()).json()).includes("ytom_gd_"), false);
  assert.deepEqual(await (await createGamedesignTokenDeleteHandler({ getSession: signedIn, core })()).json(), { revoked: 1 });
});

test("BL-300: an import answer or error never echoes the presented token", async () => {
  const token = `ytom_gd_${"Z".repeat(43)}`;
  const url = "http://localhost/api/gamedesign-agent-token/import";
  const ok = await createImportGamedesignTokenPostHandler({
    getSession: signedIn,
    core: { importToken: async () => ({ tokenId: "t9", label: null, createdAt: "2026-12-18T10:00:00.000Z" }) },
  })(post(url, JSON.stringify({ token })));
  assert.equal(ok.status, 201);
  assert.equal((await ok.text()).includes(token), false);
  const refused = await createImportGamedesignTokenPostHandler({
    getSession: signedIn,
    core: { importToken: async () => { throw new DomainError({ code: "AGENT_TOKEN_IMPORT_REVOKED", message: "revoked" }); } },
  })(post(url, JSON.stringify({ token })));
  assert.equal(refused.status, 409);
  assert.equal((await refused.text()).includes(token), false);
  const crashed = await createImportGamedesignTokenPostHandler({
    getSession: signedIn,
    core: { importToken: async () => { throw new Error(`boom ${token}`); } },
  })(post(url, JSON.stringify({ token })));
  assert.equal(crashed.status, 500);
  assert.equal((await crashed.text()).includes(token), false);
});

test("BL-300: the call log lists the newest 30 calls with their job and refusal code", async () => {
  let asked = 0;
  const at = new Date("2026-12-18T10:00:00.000Z");
  const response = await createGamedesignCallsGetHandler({
    getSession: signedIn,
    listCalls: async (limit) => {
      asked = limit;
      return [{ at, tool: "gamedesign_sfx_download", outcome: "error", errorCode: "elevenlabs_job_not_done", target: "el_1" }];
    },
  })();
  assert.equal(asked, 30);
  assert.deepEqual(await response.json(), {
    calls: [{ at: "2026-12-18T10:00:00.000Z", tool: "gamedesign_sfx_download", outcome: "error", errorCode: "elevenlabs_job_not_done", target: "el_1" }],
  });
});
