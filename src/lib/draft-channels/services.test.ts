import assert from "node:assert/strict";
import test from "node:test";
import { isDomainError } from "@/lib/shared-domain";
import type { DraftChannelRecord, DraftChannelsSnapshot } from "@/lib/sync-gateway";
import { createDraftChannelsService } from "./services";

// BL-287 (DRAFT_CHANNEL_PLAN.md AC-DC-01, stage 1): creating, renaming and listing drafts. Expected values by hand.

function fake(ids: string[], device: string | null = "device-mac") {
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
    deviceId: async () => device,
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
  // BL-290 (PRODUCER_DRAFT_CREATE_PLAN.md D8) adds createdBy / workspaceFolder / language to every draft; an owner's draft is "owner".
  // BL-290 review: and the device id of the computer it was made on (createdOnDevice).
  const expected = { draftId: ID, title: "Respawn", createdAt: "2026-12-03T10:00:00.000Z", createdVia: "web_ui", createdOn: "mac", researchTopicId: null, state: "active", boundChannelId: null, createdBy: "owner", workspaceFolder: null, language: null, createdOnDevice: "device-mac" };
  assert.deepEqual(created, expected);
  assert.deepEqual(await service.list(), [expected]);
  assert.equal(gateCalls(), 1);
});

test("BL-290 D8: an owner's record stores no Producer field (only, since the review, its device id); the Producer's origin stores createdBy, workspaceFolder and language", async () => {
  // Changed by the BL-290 security review (finding 1): "made on this computer" compares a stable device id, which every new draft
  // records -- the owner's too (plan D5: "the draft was created ... on this computer" covers the owner's drafts).
  const { service, drafts } = fake([ID, "ytmdraft-BBBBBBBBBBBBBBBBBBBBBB"]);
  await service.create({ title: "Owner" }, { createdVia: "web_ui" });
  assert.deepEqual(Object.keys(drafts[ID]).sort(), ["boundAt", "boundChannelId", "createdAt", "createdOn", "createdOnDevice", "createdVia", "deletedAt", "id", "researchTopicId", "title", "titleUpdatedAt"]);
  assert.equal(drafts[ID].createdOnDevice, "device-mac");
  const producer = await service.create({ title: "WWE Japan" }, { createdVia: "mcp", createdBy: "producer", workspaceFolder: "06 WWE ja", language: "ja" });
  assert.deepEqual([producer.createdBy, producer.workspaceFolder, producer.language], ["producer", "06 WWE ja", "ja"]);
  assert.equal(drafts["ytmdraft-BBBBBBBBBBBBBBBBBBBBBB"].createdBy, "producer");
  assert.equal(drafts["ytmdraft-BBBBBBBBBBBBBBBBBBBBBB"].workspaceFolder, "06 WWE ja");
  assert.equal(drafts["ytmdraft-BBBBBBBBBBBBBBBBBBBBBB"].language, "ja");
});

test("BL-290 D8/D9: an origin with a bad language, a folder with a separator, an unknown creator or an extra field is refused, nothing stored", async () => {
  const { service, drafts, gateCalls } = fake([ID]);
  for (const origin of [
    { createdVia: "mcp", language: "English" },
    { createdVia: "mcp", language: "en_US" },
    { createdVia: "mcp", workspaceFolder: "a/b" },
    { createdVia: "mcp", createdBy: "operator" },
    { createdVia: "mcp", extra: 1 },
  ]) {
    await assert.rejects(service.create({ title: "x" }, origin as never), (e: unknown) => isDomainError(e) && e.code === "validation_failed", JSON.stringify(origin));
  }
  assert.deepEqual(drafts, {});
  assert.equal(gateCalls(), 0);
});

test("BL-290 D8: a record without createdBy (older ones) reads as the owner's; unknown values never read as the Producer's", async () => {
  const { service, drafts } = fake([]);
  const base = { title: "Old", createdAt: "2026-12-01T00:00:00.000Z", createdVia: "web_ui", createdOn: null, researchTopicId: null, titleUpdatedAt: null, deletedAt: null, boundChannelId: null, boundAt: null };
  drafts[ID] = { id: ID, ...base };
  drafts["ytmdraft-CCCCCCCCCCCCCCCCCCCCCC"] = { id: "ytmdraft-CCCCCCCCCCCCCCCCCCCCCC", ...base, createdBy: "someone" as never };
  assert.deepEqual((await service.list()).map((d) => [d.createdBy, d.workspaceFolder, d.language, d.createdOnDevice]), [["owner", null, null, null], ["owner", null, null, null]]);
});

test("BL-290 review: a computer without a device id stores no createdOnDevice; an empty or non-text one reads as null", async () => {
  const { service, drafts } = fake([ID], null);
  const created = await service.create({ title: "No device" }, { createdVia: "web_ui" });
  assert.equal(created.createdOnDevice, null);
  assert.equal("createdOnDevice" in drafts[ID], false);
  const base = { title: "Odd", createdAt: "2026-12-01T00:00:00.000Z", createdVia: "web_ui", createdOn: null, researchTopicId: null, titleUpdatedAt: null, deletedAt: null, boundChannelId: null, boundAt: null };
  drafts["ytmdraft-CCCCCCCCCCCCCCCCCCCCCC"] = { id: "ytmdraft-CCCCCCCCCCCCCCCCCCCCCC", ...base, createdOnDevice: "" };
  drafts["ytmdraft-DDDDDDDDDDDDDDDDDDDDDD"] = { id: "ytmdraft-DDDDDDDDDDDDDDDDDDDDDD", ...base, createdOnDevice: 7 as never };
  assert.deepEqual((await service.list()).map((d) => d.createdOnDevice), [null, null, null]);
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
