import assert from "node:assert/strict";
import test from "node:test";
import { isDomainError } from "@/lib/shared-domain";
import type { DraftChannelRecord, DraftChannelsSnapshot } from "@/lib/sync-gateway";
import { createDraftChannelsService } from "./services";

// BL-287 (DRAFT_CHANNEL_PLAN.md AC-DC-01, stage 1): creating, renaming and listing drafts. Expected values by hand.

function fake(ids: string[]) {
  const drafts: Record<string, DraftChannelRecord> = {};
  let gateCalls = 0;
  const service = createDraftChannelsService({
    registry: {
      read: async (): Promise<DraftChannelsSnapshot> => ({ drafts: JSON.parse(JSON.stringify(drafts)) }),
      addDraft: async (record) => void (drafts[record.id] = record),
      renameDraft: async (id, title, at) => void Object.assign(drafts[id], { title, titleUpdatedAt: at }),
    },
    newId: () => ids.shift()!,
    now: () => new Date("2026-12-03T10:00:00.000Z"),
    hostLabel: () => "mac",
    assertDeviceAvailable: async () => void (gateCalls += 1),
  });
  return { service, drafts, gateCalls: () => gateCalls };
}

const ID = "ytmdraft-AAAAAAAAAAAAAAAAAAAAAA";

test("negatives: an empty, blank, too long or multi-line title, an extra field, or no title is refused before anything is written", async () => {
  const { service, drafts, gateCalls } = fake([ID]);
  for (const input of [{ title: "" }, { title: "   " }, { title: "x".repeat(101) }, { title: "a\nb" }, { title: "ok", extra: 1 }, {}, null]) {
    await assert.rejects(service.create(input, { createdVia: "web_ui" }), (e: unknown) => isDomainError(e) && e.code === "validation_failed", JSON.stringify(input));
  }
  assert.deepEqual(drafts, {});
  assert.equal(gateCalls(), 0);
});

test("negatives: renaming an unknown draft, a non-draft id, or with a bad title is refused", async () => {
  const { service } = fake([ID]);
  await assert.rejects(service.rename({ draftId: ID, title: "x" }), (e: unknown) => isDomainError(e) && e.code === "DRAFT_CHANNEL_NOT_FOUND");
  await assert.rejects(service.rename({ draftId: "UCabcdefghijklmnopqrstuv", title: "x" }), (e: unknown) => isDomainError(e) && e.code === "validation_failed");
  await service.create({ title: "Respawn" }, { createdVia: "web_ui" });
  await assert.rejects(service.rename({ draftId: ID, title: "" }), (e: unknown) => isDomainError(e) && e.code === "validation_failed");
});

test("AC-DC-01: a created draft carries the new id, the trimmed title, the time, who and where; it is listed as active", async () => {
  const { service, gateCalls } = fake([ID]);
  const created = await service.create({ title: "  Respawn  " }, { createdVia: "web_ui" });
  const expected = { draftId: ID, title: "Respawn", createdAt: "2026-12-03T10:00:00.000Z", createdVia: "web_ui", createdOn: "mac", researchTopicId: null, state: "active", boundChannelId: null };
  assert.deepEqual(created, expected);
  assert.deepEqual(await service.list(), [expected]);
  assert.equal(gateCalls(), 1);
});

test("rename changes the title only; deleted and bound drafts are not listed and cannot be renamed", async () => {
  const B = "ytmdraft-BBBBBBBBBBBBBBBBBBBBBB";
  const C = "ytmdraft-CCCCCCCCCCCCCCCCCCCCCC";
  const { service, drafts } = fake([ID, B, C]);
  await service.create({ title: "Respawn" }, { createdVia: "web_ui" });
  await service.create({ title: "Old" }, { createdVia: "web_ui" });
  await service.create({ title: "Bound" }, { createdVia: "web_ui" });
  drafts[B].deletedAt = "2026-12-04T00:00:00.000Z";
  drafts[C].boundChannelId = "UCabcdefghijklmnopqrstuv";
  assert.equal((await service.rename({ draftId: ID, title: "Respawn S1" })).title, "Respawn S1");
  assert.deepEqual((await service.list()).map((d) => d.draftId), [ID]);
  assert.equal((await service.get(B))?.state, "deleted");
  assert.equal((await service.get(C))?.state, "bound");
  for (const id of [B, C]) await assert.rejects(service.rename({ draftId: id, title: "x" }), (e: unknown) => isDomainError(e) && e.code === "DRAFT_CHANNEL_NOT_FOUND");
});
