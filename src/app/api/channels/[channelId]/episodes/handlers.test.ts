import assert from "node:assert/strict";
import test from "node:test";
import { createEpisodeOverviewService, type EpisodeOverviewService } from "@/lib/episode-overview";
import { DomainError } from "@/lib/shared-domain";
import { createEpisodeRouteHandlers, type EpisodeRouteDeps } from "./handlers";

// BL-297 (docs/roadmap/plans/EPISODE_PAGE_PLAN.md AC-EP-10): the episodes route needs a Web session and the ACTIVE channel (an active
// draft too), checked before any review module is read; `?view=flag` answers only `{ series }`.

const DRAFT = "ytmdraft-AAAAAAAAAAAAAAAAAAAAAA";

function setup(session: EpisodeRouteDeps["getSession"] extends () => Promise<infer S> ? S : never, active = ["UC_active", DRAFT]) {
  const reads: string[] = [];
  const service: EpisodeOverviewService = createEpisodeOverviewService({
    sources: [
      {
        name: "script",
        stages: ["script"],
        signalsSeries: true,
        entries: async (channelId) => {
          reads.push(channelId);
          return channelId === DRAFT ? [{ episodeId: "EP-01", stage: "script", subject: "EP-01|SC-01", status: "pending" }] : [];
        },
      },
    ],
  });
  const handlers = createEpisodeRouteHandlers({
    getSession: async () => session,
    assertActiveChannel: async ({ channelId }) => {
      if (!active.includes(channelId)) throw new DomainError({ code: "CHANNEL_NOT_ACTIVE", message: "not the active channel" });
    },
    service: () => service,
  });
  return { handlers, reads };
}

const ctx = (channelId: string) => ({ params: Promise.resolve({ channelId }) });
const get = (query = "") => new Request(`http://localhost/api/channels/x/episodes${query}`);

test("AC-EP-10: no session -> 401; another channel -> refused and no module is read", async () => {
  const anonymous = setup(null);
  assert.equal((await anonymous.handlers.get(get(), ctx("UC_active"))).status, 401);
  const other = setup({ user: { id: "u1" } });
  const res = await other.handlers.get(get(), ctx("UC_other"));
  assert.equal(res.status, 403);
  assert.equal(((await res.json()) as { error: string }).error, "CHANNEL_NOT_ACTIVE");
  assert.equal((await other.handlers.get(get("?view=flag"), ctx("UC_other"))).status, 403);
  assert.deepEqual(other.reads, []);
});

test("AC-EP-10: the active draft channel gets its rows and series flag; an ordinary active channel is not a series", async () => {
  const { handlers } = setup({ user: { id: "u1" } });
  const overview = (await (await handlers.get(get(), ctx(DRAFT))).json()) as { episodes: Array<{ episodeId: string; stages: Array<{ stage: string; status: string }> }> };
  assert.deepEqual(overview.episodes.map((e) => e.episodeId), ["EP-01"]);
  assert.equal(overview.episodes[0].stages[0].status, "pending");
  assert.deepEqual(await (await handlers.get(get("?view=flag"), ctx(DRAFT))).json(), { series: true, complete: true });
  assert.deepEqual(await (await handlers.get(get("?view=flag"), ctx("UC_active"))).json(), { series: false, complete: true });
});
