import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { rawSqlClient, upsertChannel } from "@/lib/db";
import { autoUploadChannels } from "@/lib/publishing";

// BL-283 (owner TG 2888 via the Producer, PRD-REQ-0215, 2026-12-02): «Этот тумблер должен только включать проверку видео до
// публикации. Если в этой проверке я одобрил, то дальше ничего не должно держать для публикации». The automatic upload's
// per-channel pause of 15.11 (owner TG 2298, `app_settings.auto_private_upload_paused_channels`) held WWE's approved packages up to 4
// days. It is gone: no code reads or writes that setting, no route accepts it, and the automatic upload takes every connected
// channel -- on a channel with the review switch on, the package-review gate alone makes a package wait for the owner. The row left
// on a computer (WWE on the owner's Mac) must change nothing without any action by him, so nothing may read it at all.
// The names are assembled from parts so this file never matches its own scan.

const SRC = path.resolve(process.cwd(), "src");
const KEY = ["auto_private_upload", "paused_channels"].join("_");
const GETTER = ["getAutoPrivateUpload", "PausedChannels"].join("");
const SETTER = ["setAutoPrivateUpload", "PausedChannels"].join("");
const FIELD = ["autoPrivateUpload", "PausedChannels"].join("");

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await sourceFiles(full)));
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.includes(".test.")) out.push(full);
  }
  return out;
}

/** The file's code without its comments (a comment may tell the history; only code can read the setting). */
const codeOf = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

test("BL-283: no code reads or writes the old per-channel pause -- not the setting, not its getter/setter, not a request field", async () => {
  const offenders: string[] = [];
  for (const file of await sourceFiles(SRC)) {
    const code = codeOf(await readFile(file, "utf8"));
    for (const name of [KEY, GETTER, SETTER, FIELD]) if (code.includes(name)) offenders.push(`${path.relative(SRC, file)}: ${name}`);
  }
  assert.deepEqual(offenders, []);
});

// The production wiring itself (the test database): a channel listed in the old setting -- as WWE is on the owner's Mac -- is still
// one of the automatic upload's channels.
test("BL-283: a channel listed in the old pause setting is still among the automatic upload's channels", async () => {
  const channelId = "UC_bl283_paused_channel_x";
  await upsertChannel({ channelId, title: "Paused before BL-283", thumbnailUrl: null, uploadsPlaylistId: "UU_bl283_paused_channel_x" });
  await rawSqlClient.execute({ sql: "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)", args: [KEY, JSON.stringify([channelId])] });
  try {
    const listed = await autoUploadChannels();
    assert.deepEqual(listed.filter((c) => c.channelId === channelId), [{ channelId, userId: null }]);
  } finally {
    await rawSqlClient.execute({ sql: "DELETE FROM app_settings WHERE key = ?", args: [KEY] });
  }
});
