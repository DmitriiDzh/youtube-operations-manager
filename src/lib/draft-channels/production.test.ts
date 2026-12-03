import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createChannelConnectionsCore } from "@/lib/channel-connections";
import { getGatewayTrafficLast24h, listDraftChannelRows, listStoredChannels } from "@/lib/db";
import { createDraftChannelsCore } from "./index";

// BL-287 (DRAFT_CHANNEL_PLAN.md AC-DC-02, AC-DC-05): the production wiring on this test process's own isolated database (the
// test runner redirects app data to a temporary folder). A created draft is in the registry and its local projection, never a row
// of `channels`, never a connected channel, and no gateway counted a call. The draft modules import no YouTube gateway at all.

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

test("AC-DC-02 / AC-DC-05: creating a draft writes the registry and its projection only -- not channels, no gateway call", async () => {
  const before = JSON.stringify(await getGatewayTrafficLast24h());
  const created = await createDraftChannelsCore().create({ title: "Respawn" }, { createdVia: "web_ui" });

  assert.equal(created.state, "active");
  assert.deepEqual((await listDraftChannelRows()).map((row) => [row.id, row.title, row.deletedAt, row.boundChannelId]), [[created.draftId, "Respawn", null, null]]);
  assert.equal((await listStoredChannels()).some((c) => c.channelId === created.draftId), false);
  assert.equal((await createChannelConnectionsCore().listConnectedChannels()).some((c) => c.channelId === created.draftId), false);
  assert.equal(JSON.stringify(await getGatewayTrafficLast24h()), before);

  const renamed = await createDraftChannelsCore().rename({ draftId: created.draftId, title: "Respawn S1" });
  assert.equal(renamed.title, "Respawn S1");
  assert.equal((await listDraftChannelRows())[0].title, "Respawn S1");
});

async function sources(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await sources(full)));
    else if (/\.ts$/.test(entry.name) && !entry.name.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

test("AC-DC-05: the draft modules import no YouTube gateway, googleapis or vidIQ", async () => {
  const dirs = ["src/lib/draft-channels", "src/lib/channel-identity", "src/lib/sync-gateway/draft-channels", "src/lib/sync-gateway/draft-channels-sync", "src/app/api/draft-channels"];
  const forbidden = /from\s+["'](@\/lib\/youtube-read-gateway|@\/lib\/youtube-write-gateway|googleapis|@\/lib\/vidiq-[a-z-]+)["']/;
  const offenders: string[] = [];
  for (const dir of dirs) for (const file of await sources(path.join(REPO, dir))) if (forbidden.test(await readFile(file, "utf8"))) offenders.push(path.relative(REPO, file));
  assert.deepEqual(offenders, []);
});
