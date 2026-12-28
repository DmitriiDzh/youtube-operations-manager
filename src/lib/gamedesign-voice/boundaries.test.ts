import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

// BL-302 (ADR 0084, AGENTS.md §M, GD_VOICE_PLAN.md §2/§5.6): gamedesign-voice imports no other feature module and makes no network
// call (ElevenLabs and the voices are injected ports); the role's agent-scope speech and voice design are reached only through the
// gamedesign-voice composition; the role's sound-effect path never depends on this module.

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await sourceFiles(full)));
    else if (/\.tsx?$/.test(entry.name) && !entry.name.includes(".test.")) out.push(full);
  }
  return out;
}

const src = path.join(process.cwd(), "src");
const lib = path.join(src, "lib");
const SHARED = new Set(["db", "shared-domain"]);

test("gamedesign-voice imports only the database and shared-domain, and makes no direct network call", async () => {
  const offenders: string[] = [];
  for (const file of await sourceFiles(path.join(lib, "gamedesign-voice"))) {
    const text = await readFile(file, "utf8");
    for (const match of text.matchAll(/from\s+["']@\/lib\/([^/"']+)/g)) if (!SHARED.has(match[1])) offenders.push(`${path.relative(lib, file)} → ${match[1]}`);
    if (/fetch\(|elevenlabs\.io|googleapis/.test(text)) offenders.push(`${path.relative(lib, file)} (network)`);
  }
  assert.deepEqual(offenders, []);
});

test("agent-scope speech takes and voice designs are created only by the gamedesign-voice composition", async () => {
  const offenders: string[] = [];
  for (const file of await sourceFiles(src)) {
    const rel = path.relative(src, file);
    if (rel === path.join("composition", "gamedesign-voice.ts") || rel.startsWith(path.join("lib", "elevenlabs-speech"))) continue;
    // The route classifier names the owner's route folder `gamedesign-voice`; that is a path segment, not the job actor.
    if (rel === path.join("lib", "channel-identity", "route-classes.ts")) continue;
    const text = await readFile(file, "utf8");
    // createJob / designVoice with an agentScope option, or the batch actor, anywhere else.
    if (/(createJob|designVoice)\([^)]*agentScope/.test(text) || /["']gamedesign-voice["']/.test(text)) offenders.push(rel);
  }
  assert.deepEqual(offenders.filter((rel) => !rel.startsWith(path.join("lib", "gamedesign-voice"))), []);
});

test("the role's sound-effect composition and the sfx path never import gamedesign-voice", async () => {
  const offenders: string[] = [];
  for (const rel of [path.join("composition", "speech.ts"), path.join("lib", "elevenlabs-speech"), path.join("lib", "voice-registry")]) {
    const full = path.join(src, rel);
    const files = rel.endsWith(".ts") ? [full] : await sourceFiles(full);
    for (const file of files) if (/gamedesign-voice/.test(await readFile(file, "utf8"))) offenders.push(path.relative(src, file));
  }
  assert.deepEqual(offenders, []);
});
