import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { isDomainError } from "@/lib/shared-domain";
import { readAgentOutputFile } from "./agent-output-file";

// BL-300 (ADR 0083), from the requirement: the GameDesign role is handed only a regular file inside its own app-data folder, at most
// the size bound. A symbolic link -- the file itself or any folder on its way -- never hands out a file from elsewhere.

async function fixture() {
  const base = await mkdtemp(path.join(tmpdir(), "agent-output-file-"));
  const root = path.join(base, "agent-sounds", "gamedesign");
  const jobDir = path.join(root, "elevenlabs", "el_1");
  await mkdir(jobDir, { recursive: true });
  const outside = path.join(base, "outside");
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, "secret.mp3"), "SECRET");
  return { base, root, jobDir, outside };
}

async function refusedCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return isDomainError(error) ? error.code : `not a domain error: ${String(error)}`;
  }
  return "not refused";
}

test("BL-300: a regular file inside the role's folder is read whole; a larger one only reports its size", async () => {
  const { base, root, jobDir } = await fixture();
  try {
    await writeFile(path.join(jobDir, "sfx-1.mp3"), "ID3-sound");
    const read = await readAgentOutputFile(path.join(jobDir, "sfx-1.mp3"), 100, root);
    assert.equal("data" in read && read.data.toString("utf8"), "ID3-sound");
    assert.deepEqual(await readAgentOutputFile(path.join(jobDir, "sfx-1.mp3"), 4, root), { tooLarge: 9 });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("BL-300: a symbolic-link file, a linked job folder and a missing file are refused (elevenlabs_output_failed)", async () => {
  const { base, root, jobDir, outside } = await fixture();
  try {
    await symlink(path.join(outside, "secret.mp3"), path.join(jobDir, "sfx-1.mp3"));
    assert.equal(await refusedCode(readAgentOutputFile(path.join(jobDir, "sfx-1.mp3"), 100, root)), "elevenlabs_output_failed");

    // The job folder itself is a link to a folder elsewhere: the file name is ordinary, its real path is not inside the root.
    await symlink(outside, path.join(root, "elevenlabs", "el_2"));
    assert.equal(await refusedCode(readAgentOutputFile(path.join(root, "elevenlabs", "el_2", "secret.mp3"), 100, root)), "elevenlabs_output_failed");

    assert.equal(await refusedCode(readAgentOutputFile(path.join(jobDir, "missing.mp3"), 100, root)), "elevenlabs_output_failed");
    // A real file outside the root, named directly.
    assert.equal(await refusedCode(readAgentOutputFile(path.join(outside, "secret.mp3"), 100, root)), "elevenlabs_output_failed");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
