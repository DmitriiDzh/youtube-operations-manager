import assert from "node:assert/strict";
import test from "node:test";
import { paidResult } from "@/lib/vidiq-gateway/testing/fake-server";
import { createVidiqHarness, SENTINEL_KEY } from "@/lib/vidiq-research/testing/harness";
import { createVidiqCallPostHandler } from "./call/route";
import { createVidiqPreviewPostHandler } from "./preview/route";
import { createVidiqToolsGetHandler } from "./tools/route";
import type { VidiqRouteDeps } from "./shared";

// BL-278 stage 3 (VIDIQ_INTEGRATION_PLAN.md §5 stage 3, AC-VQ-3.1/3.2): the owner's research routes behind the Research tab's «vidIQ»
// sub-tab. The tool list (pinned schemas, costs, TTLs, drift) for the forms; the preview (cost and "from cache" before the click: no
// network, no ledger row); the call, made as caller `owner` (server-stamped, never from the body) under the same budget and cache.
// Session required; no answer ever carries the key.

const session = async () => ({ user: { id: "owner" } });
const json = (method: string, body?: unknown) => new Request("http://127.0.0.1:3000/api/vidiq/call", { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const UC = "UC" + "q".repeat(22);

test("the research routes answer 401 without a Web session and call nothing", async () => {
  let touched = false;
  const core = new Proxy({}, { get: () => () => ((touched = true), Promise.resolve({})) }) as VidiqRouteDeps["core"];
  const deps: VidiqRouteDeps = { getSession: async () => null, core };
  for (const handler of [createVidiqToolsGetHandler(deps), createVidiqPreviewPostHandler(deps), createVidiqCallPostHandler(deps)]) {
    assert.equal((await handler(json("POST", {}))).status, 401);
  }
  assert.equal(touched, false);
});

test("AC-VQ-3.1/3.2: tools, preview, an owner call (caller owner even if the body says producer), a cache hit, and a budget refusal", async () => {
  const h = await createVidiqHarness();
  try {
    const deps: VidiqRouteDeps = { getSession: session, core: h.services };
    const bodies: string[] = [];
    const call = async (handler: (r: Request) => Promise<Response>, request: Request) => {
      const response = await handler(request);
      const text = await response.text();
      bodies.push(text);
      return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
    };
    await h.services.saveKey({ apiKey: SENTINEL_KEY });
    const tools = await call(createVidiqToolsGetHandler(deps), json("GET"));
    assert.equal(tools.status, 200);
    assert.equal((tools.body.tools as unknown[]).length, 18);

    const rowsBefore = (await h.store.listLedger({ limit: 1000 })).length;
    const preview = await call(createVidiqPreviewPostHandler(deps), json("POST", { tool: "vidiq_similar_channels", args: { channelId: UC } }));
    assert.deepEqual(preview.body, { tool: "vidiq_similar_channels", statedCost: 5, cached: false, fetchedAt: null, runningJob: null });
    assert.equal((await h.store.listLedger({ limit: 1000 })).length, rowsBefore, "a preview writes no ledger row");

    h.fake.script.set("vidiq_similar_channels", () => ({ result: paidResult(5, { similarChannels: [{ channelId: "UC" + "v".repeat(22), channelTitle: "Found" }] }) }));
    // A body that names a caller is refused (strict input): the route stamps `owner` itself.
    const smuggled = await call(createVidiqCallPostHandler(deps), json("POST", { tool: "vidiq_similar_channels", args: { channelId: UC }, caller: "producer" }));
    assert.equal(smuggled.status, 400);
    const made = await call(createVidiqCallPostHandler(deps), json("POST", { tool: "vidiq_similar_channels", args: { channelId: UC } }));
    assert.equal(made.status, 200);
    assert.equal(made.body.source, "vidIQ (third-party estimate)");
    assert.equal(made.body.creditsSpent, 5);
    const [row] = (await h.store.listLedger({ limit: 1000 })).filter((r) => r.tool === "vidiq_similar_channels");
    assert.equal(row.caller, "owner");

    const again = await call(createVidiqPreviewPostHandler(deps), json("POST", { tool: "vidiq_similar_channels", args: { channelId: UC } }));
    assert.equal(again.body.cached, true);
    const hit = await call(createVidiqCallPostHandler(deps), json("POST", { tool: "vidiq_similar_channels", args: { channelId: UC } }));
    assert.equal(hit.body.cached, true);
    assert.equal(hit.body.creditsSpent, 0);

    await h.services.updateSettings({ monthlyBudgetCredits: 5 });
    const sent = h.callsOf("vidiq_outliers");
    const refused = await call(createVidiqCallPostHandler(deps), json("POST", { tool: "vidiq_outliers", args: { keyword: "budget travel" } }));
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, "vidiq_budget_exhausted");
    assert.equal(h.callsOf("vidiq_outliers"), sent, "a budget refusal sends nothing");
    for (const body of bodies) assert.equal(body.includes(SENTINEL_KEY), false, body.slice(0, 200));
  } finally {
    await h.close();
  }
});
