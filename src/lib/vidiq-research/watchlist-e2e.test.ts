import assert from "node:assert/strict";
import test from "node:test";
import { getResearchChannelById, listRecordAssignmentChannels, upsertChannel, upsertUserOAuthOnSignIn } from "@/lib/db";
import { createAgentProposalReviewCore, createAgentProposalSubmitCore } from "@/lib/agent-proposals";
import { paidResult } from "@/lib/vidiq-gateway/testing/fake-server";
import { createVidiqHarness, SENTINEL_KEY } from "./testing/harness";

// BL-278 stage 2, AC-VQ-2.8 (VIDIQ_INTEGRATION_PLAN.md §5 "Send-to-watchlist"): no new code path. A channel id taken from a fake
// `vidiq_similar_channels` result is proposed with the existing `producer_propose { kind: "watchlist.add" }` core and lands on the
// watchlist only after the owner approves it through the existing review core (which applies it with Market Intelligence's public
// `addToWatchlist`). The proposal store and the watchlist are the real ones on this test process's isolated database.

const OWNER = "bl278-owner";
const OURS = "UC_bl278_ours";
const FOUND = "UC" + "v".repeat(22);
const OTHER_FOUND = "UC" + "w".repeat(22);
const V = { agentApiVersion: "1.1.0" };

test("AC-VQ-2.8: a UC id from a fake similar_channels result, proposed with watchlist.add, is on the watchlist only after the owner's approval", async () => {
  await upsertUserOAuthOnSignIn({ userId: OWNER, name: "Owner", email: "owner@example.com", image: null, accessToken: null, refreshToken: null, tokenExpiry: null, scope: null });
  await upsertChannel({ channelId: OURS, title: "Our channel", thumbnailUrl: null, uploadsPlaylistId: `UU${OURS}`, connectedUserId: OWNER });

  const h = await createVidiqHarness({ now: new Date("2026-11-26T15:00:00Z") });
  let found: string[];
  try {
    await h.services.saveKey({ apiKey: SENTINEL_KEY });
    h.fake.script.set("vidiq_similar_channels", () => ({
      result: paidResult(5, { similarChannels: [{ channelId: FOUND, channelTitle: "Found one" }, { channelId: OTHER_FOUND, channelTitle: "Found two" }] }),
    }));
    const out = await h.services.producerCall({ tool: "vidiq_similar_channels", args: { niche: "rural japan walks" } });
    found = ((out.data as { similarChannels: Array<{ channelId: string }> }).similarChannels).map((c) => c.channelId);
  } finally {
    await h.close();
  }
  assert.deepEqual(found, [FOUND, OTHER_FOUND]);

  const producer = createAgentProposalSubmitCore();
  const owner = createAgentProposalReviewCore();
  const approvedOne = await producer.submitProducerProposal({ channelId: OURS, kind: "watchlist.add", text: "vidIQ similar channel", payload: { competitorChannelId: found[0], reason: "vidIQ similar channel" } }, V);
  const notApproved = await producer.submitProducerProposal({ channelId: OURS, kind: "watchlist.add", text: "vidIQ similar channel", payload: { competitorChannelId: found[1], reason: "vidIQ similar channel" } }, V);

  // Nothing is added before the owner decides.
  assert.equal(await getResearchChannelById(FOUND), null);
  assert.equal(await getResearchChannelById(OTHER_FOUND), null);

  const decided = await owner.approveAgentProposal({ proposalId: approvedOne.proposalId }, { userId: OWNER });
  assert.equal(decided.status, "applied", decided.applyError ?? "");
  const added = await getResearchChannelById(FOUND);
  assert.deepEqual([added?.reason, added?.createdVia], ["vidIQ similar channel", "mcp"]);
  assert.deepEqual(await listRecordAssignmentChannels("research_channel", FOUND), [OURS]);

  // The one the owner did not approve is still not on the watchlist.
  assert.equal(await getResearchChannelById(OTHER_FOUND), null);
  assert.equal((await owner.listOwnerProposals({ view: "pending" })).proposals.some((p) => p.proposalId === notApproved.proposalId), true);
});
