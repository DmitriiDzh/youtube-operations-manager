import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// BL-287 (DRAFT_CHANNEL_PLAN.md AC-DC-15..21, structural half; ADR 0079 §3): `write-context.assertWriteChannel` refuses a draft
// first (its own test, AC-DC-10). This pins that every module that sends a YouTube write through the write gateway also goes through
// `assertWriteChannel` -- so a draft reaches no writer, and a new writer that skips the guard fails here. The per-surface behaviour
// (uploads, captions, thumbnails, playlists, live, channel translations and branding, the ticks) is tested in stage 4.

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const LIB = path.join(REPO, "src", "lib");

/** Pure helpers the gateway exports that write nothing. */
const NON_WRITING_IMPORTS = new Set(["pickWritableSnippetFields", "WRITABLE_SNIPPET_FIELDS"]);

async function sources(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await sources(full)));
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

function writingImports(content: string): string[] {
  const names: string[] = [];
  for (const match of content.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s+from\s+["']@\/lib\/youtube-write-gateway["']/g)) {
    if (match[1]) continue;
    for (const raw of match[2].split(",")) {
      const name = raw.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0];
      if (name && !raw.trim().startsWith("type ") && !NON_WRITING_IMPORTS.has(name)) names.push(name);
    }
  }
  return names;
}

test("AC-DC-15..21 (structural): every module that imports a writing function of the write gateway calls assertWriteChannel", async () => {
  const modules = (await readdir(LIB, { withFileTypes: true })).filter((e) => e.isDirectory() && e.name !== "youtube-write-gateway").map((e) => e.name);
  const writers: string[] = [];
  const unguarded: string[] = [];
  for (const name of modules) {
    const files = await sources(path.join(LIB, name));
    const contents = await Promise.all(files.map((f) => readFile(f, "utf8")));
    if (!contents.some((c) => writingImports(c).length > 0)) continue;
    writers.push(name);
    if (!contents.some((c) => /\bassertWriteChannel\s*\(/.test(c))) unguarded.push(name);
  }
  assert.ok(writers.length >= 10, `expected the known writers, found ${writers.join(", ")}`);
  assert.deepEqual(unguarded, []);
});
