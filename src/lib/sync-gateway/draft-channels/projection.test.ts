import assert from "node:assert/strict";
import test from "node:test";
import { listDraftChannelRows, replaceDraftChannelRows } from "@/lib/db";
import { isActiveDraftChannel, listActiveDraftChannels } from "@/lib/draft-channels/active";
import { projectDraftChannels } from "./index";
import type { DraftChannelsSnapshot } from "./contracts";

// BL-287 review fix 7: the registry document is merged from every computer, so a peer's record can be malformed (an older or broken
// build, a hand edit). Expected by hand from the finding: the projection never throws on such a record (before, a null title or a
// missing createdAt failed the whole projection on every cycle, leaving the table stale); a record that cannot be trusted is left out
// -- never repaired into an active draft: a malformed id, an id that is not its map key, a missing title / createdAt / createdVia,
// and a malformed tombstone (deletedAt / boundChannelId / boundAt present but not a string). Optional descriptive fields of the wrong
// type become null. A row with a malformed id that is already in the table is never listed as active.

const GOOD = "ytmdraft-GoodGoodGoodGoodGoodGo";
const good = { id: GOOD, title: "Respawn", createdAt: "2026-12-03T10:00:00.000Z", createdVia: "web_ui", createdOn: "mac", researchTopicId: null, titleUpdatedAt: null, deletedAt: null, boundChannelId: null, boundAt: null };

function snapshot(drafts: Record<string, unknown>): DraftChannelsSnapshot {
  return { drafts } as unknown as DraftChannelsSnapshot;
}

test("the projection skips untrustworthy peer records instead of throwing, and keeps the good ones", async () => {
  const bad = (id: string, over: Record<string, unknown>) => [id, { ...good, id, ...over }] as const;
  await projectDraftChannels(
    snapshot(
      Object.fromEntries([
        [GOOD, good],
        bad("ytmdraft-NullTitleNullTitleNull", { title: null }),
        bad("ytmdraft-NoCreatedAtNoCreatedAt", { createdAt: undefined }),
        bad("ytmdraft-NoViaNoViaNoViaNoViaNo", { createdVia: 7 }),
        bad("ytmdraft-x", {}),
        ["ytmdraft-KeyKeyKeyKeyKeyKeyKeyK", { ...good, id: "ytmdraft-OtherOtherOtherOtherOt" }],
        bad("ytmdraft-BadDeletedBadDeletedBa", { deletedAt: 12345 }),
        bad("ytmdraft-BadBoundBadBoundBadBou", { boundChannelId: { id: "UC" } }),
        bad("ytmdraft-BadBoundAtBadBoundAtBa", { boundAt: true }),
        ["ytmdraft-NotAnObjectNotAnObject", "garbage"],
        bad("ytmdraft-OddOptionalOddOptional", { createdOn: 5, researchTopicId: ["t"], titleUpdatedAt: false }),
      ])
    )
  );
  const rows = await listDraftChannelRows();
  assert.deepEqual(rows.map((r) => r.id).sort(), [GOOD, "ytmdraft-OddOptionalOddOptional"].sort());
  const odd = rows.find((r) => r.id === "ytmdraft-OddOptionalOddOptional")!;
  assert.deepEqual([odd.createdOn, odd.researchTopicId, odd.titleUpdatedAt], [null, null, null]);
  assert.equal(await isActiveDraftChannel("ytmdraft-BadDeletedBadDeletedBa"), false, "a broken tombstone is never active");
});

test("a malformed id already in the table is never listed as an active draft", async () => {
  await replaceDraftChannelRows([
    { ...good, id: GOOD },
    { ...good, id: "ytmdraft-x" },
    { ...good, id: "YTMDRAFT-UpperUpperUpperUpperUp" },
  ]);
  assert.deepEqual((await listActiveDraftChannels()).map((d) => d.draftId), [GOOD]);
});
