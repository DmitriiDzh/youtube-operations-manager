import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { hashAgentToken } from "@/lib/agent-tokens/services";
import { nodeTokenFileFsOps } from "./adapters/fs";
import { AgentTokenFileError, isAgentTokenFileError, type TokenFileFsOps } from "./contracts";
import { createAgentTokenFilesCore } from "./index";
import { createAgentTokenFiles, tokenDirOf } from "./services";

// BL-290 (PRODUCER_DRAFT_CREATE_PLAN.md D3; AC-PD-02, 21-25). Expected behaviour written by hand from the plan: the token folder is
// `<home>/.config/yt-factory/tokens`, created 0700 when missing and refused when it is a symlink, not a folder or another user's; a file
// name is refused when it starts with a dot, has a control character, is over 200 UTF-8 bytes or is `producer` / `operator` / `hub` in
// any case; a file is "ours" only when it is a regular file of at most 200 bytes whose trimmed content's SHA-256 the caller recognizes;
// a new file is never written over anything; an fs failure reports only its code; no temp file survives. Temp folders only.

const KEY = "ytom_ch_ytmdraft-AbCdEfGhIjKlMnOpQrSt_-.0123456789abcdefghijklmnopqrstuvwxyzABCDEFG";
const uid = typeof process.getuid === "function" ? process.getuid() : null;
const POSIX = process.platform !== "win32";

async function tempHome(): Promise<string> {
  return realpath(await mkdtemp(path.join(tmpdir(), "bl290-files-")));
}

async function setup(fs: TokenFileFsOps = nodeTokenFileFsOps, getuid: () => number | null = () => uid) {
  const home = await tempHome();
  const dir = tokenDirOf(home);
  return { home, dir, files: createAgentTokenFiles({ tokenDir: dir, fs, getuid }) };
}

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const kindOf = (kind: string) => (error: unknown) => isAgentTokenFileError(error) && error.kind === kind;

/** No key, no path: an error's message and fields only carry the fixed kind and an fs code. */
function assertClean(error: unknown, ...forbidden: string[]) {
  const text = `${String((error as Error).message)} ${JSON.stringify(error)} ${String((error as Error).stack ?? "").split("\n")[0]}`;
  for (const word of ["ytom_", ...forbidden]) assert.ok(!text.includes(word), `error text must not contain ${word}: ${text}`);
  assert.equal((error as { cause?: unknown }).cause, undefined);
}

test("the folder is <home>/.config/yt-factory/tokens; the production core resolves it from the home it is given", async () => {
  assert.equal(tokenDirOf("/Users/someone"), path.join("/Users/someone", ".config", "yt-factory", "tokens"));
  const home = await tempHome();
  assert.equal(createAgentTokenFilesCore(home).dir, path.join(home, ".config", "yt-factory", "tokens"));
});

test("names: a folder name gives <dir>/<name>.token; dot names, control characters, separators, >200 bytes and role names are refused (AC-PD-23)", async () => {
  const { dir, files } = await setup();
  assert.equal(files.pathFor("06 WWE ja"), path.join(dir, "06 WWE ja.token"));
  assert.equal(files.pathFor("a".repeat(200)), path.join(dir, `${"a".repeat(200)}.token`), "exactly 200 bytes is accepted");
  assert.equal(files.pathFor("producers"), path.join(dir, "producers.token"), "only the exact role names are reserved");
  for (const name of ["", ".hidden", ".token", "a\u0007b", "a\nb", "a\u007fb", "a/b", "a\\b", "я".repeat(101), "a".repeat(201), "producer", "Operator", "HUB", "PRODUCER"]) {
    assert.throws(() => files.pathFor(name), kindOf("name_invalid"), JSON.stringify(name));
  }
  await assert.rejects(stat(dir), "checking names touches nothing");
});

test("ensureDir: a missing folder is created with its parents, mode 0700 (AC-PD-02)", async () => {
  const { dir, files } = await setup();
  await files.ensureDir();
  const entry = await stat(dir);
  assert.ok(entry.isDirectory());
  if (POSIX) assert.equal(entry.mode & 0o777, 0o700);
  await files.ensureDir(); // an existing safe folder is fine
});

test("ensureDir: a symlinked folder, a file in its place, or (POSIX) another user's folder is dir_unsafe (AC-PD-22)", async () => {
  const linked = await setup();
  const real = path.join(linked.home, "elsewhere");
  await mkdir(real);
  await mkdir(path.dirname(linked.dir), { recursive: true });
  await symlink(real, linked.dir);
  await assert.rejects(linked.files.ensureDir(), kindOf("dir_unsafe"));

  const file = await setup();
  await mkdir(path.dirname(file.dir), { recursive: true });
  await writeFile(file.dir, "not a folder");
  await assert.rejects(file.files.ensureDir(), kindOf("dir_unsafe"));

  if (uid !== null) {
    const other = await setup(nodeTokenFileFsOps, () => uid + 1);
    await mkdir(other.dir, { recursive: true });
    await assert.rejects(other.files.ensureDir(), kindOf("dir_unsafe"));
  }
  const noUid = await setup(nodeTokenFileFsOps, () => null);
  await noUid.files.ensureDir(); // a platform without user ids skips the owner check
});

test("inspect: free when nothing is there; ours only for a regular file whose trimmed content's SHA-256 the lookup recognizes", async () => {
  const { dir, files } = await setup();
  await files.ensureDir();
  const seen: string[] = [];
  const lookup = async (hash: string) => (seen.push(hash), hash === hashAgentToken(KEY) ? { draft: "mine" } : null);
  assert.deepEqual(await files.inspect("06 WWE ja", lookup), { state: "free" });
  assert.deepEqual(seen, []);

  await writeFile(path.join(dir, "06 WWE ja.token"), `  ${KEY}\n\n`);
  assert.deepEqual(await files.inspect("06 WWE ja", lookup), { state: "ours", match: { draft: "mine" }, contentSha256: sha(KEY) });
  assert.equal(seen[0], createHash("sha256").update(KEY, "utf8").digest("hex"), "the hash is SHA-256 of the trimmed content, as agent-tokens stores it");
});

test("inspect: another key, any text, an empty file, >200 bytes, a symlink or a folder at the path is a conflict (AC-PD-21/22)", async () => {
  const { home, dir, files } = await setup();
  await files.ensureDir();
  const lookup = async (hash: string) => (hash === hashAgentToken(KEY) ? true : null);
  const at = (name: string) => path.join(dir, `${name}.token`);

  await writeFile(at("other"), "ytom_ch_UCsomethingElse.secret\n");
  await writeFile(at("text"), "hello\n");
  await writeFile(at("empty"), "\n");
  await writeFile(at("big"), `${KEY}${" ".repeat(201 - KEY.length)}`);
  const target = path.join(home, "target.token");
  await writeFile(target, `${KEY}\n`);
  await symlink(target, at("link"));
  await mkdir(at("folder"));
  for (const name of ["other", "text", "empty", "big", "link", "folder"]) {
    assert.deepEqual(await files.inspect(name, lookup), { state: "conflict" }, name);
  }
  assert.equal(await readFile(target, "utf8"), `${KEY}\n`, "the link target is untouched");
});

test("writeNew: one line `<key>\\n`, mode 0600, and no temp file left (AC-PD-02)", async () => {
  const { dir, files } = await setup();
  await files.ensureDir();
  const written = await files.writeNew("06 WWE ja", KEY);
  assert.equal(written, path.join(dir, "06 WWE ja.token"));
  assert.equal(await readFile(written, "utf8"), `${KEY}\n`);
  const entry = await lstat(written);
  assert.ok(entry.isFile());
  if (POSIX) assert.equal(entry.mode & 0o777, 0o600);
  assert.deepEqual(await readdir(dir), ["06 WWE ja.token"]);
});

test("writeNew never overwrites: an existing file is a conflict and stays byte-identical", async () => {
  const { dir, files } = await setup();
  await files.ensureDir();
  const file = path.join(dir, "06 WWE ja.token");
  await writeFile(file, "ytom_pr_rolekey\n");
  const error = await files.writeNew("06 WWE ja", KEY).then(() => null, (e: unknown) => e);
  assert.ok(kindOf("conflict")(error));
  assertClean(error, KEY.slice(-20), dir);
  assert.equal(await readFile(file, "utf8"), "ytom_pr_rolekey\n");
  assert.deepEqual(await readdir(dir), ["06 WWE ja.token"]);
});

function failing(step: "writeExclusive" | "link" | "rename", code = "ENOSPC"): TokenFileFsOps {
  const fail = () => Object.assign(new Error(`${code}: no space left on device, open '/secret/path/${KEY}'`), { code });
  return {
    ...nodeTokenFileFsOps,
    async writeExclusive(target, content, mode) {
      if (step === "writeExclusive") {
        await nodeTokenFileFsOps.writeExclusive(target, content.slice(0, 5), mode); // a half-written temp file
        throw fail();
      }
      return nodeTokenFileFsOps.writeExclusive(target, content, mode);
    },
    async link(from, to) {
      if (step === "link") throw fail();
      return nodeTokenFileFsOps.link(from, to);
    },
    async rename(from, to) {
      if (step === "rename") throw fail();
      return nodeTokenFileFsOps.rename(from, to);
    },
  };
}

test("an fs failure at write or at link is write_failed with its code only; no temp file and no final file are left (AC-PD-24)", async () => {
  for (const step of ["writeExclusive", "link"] as const) {
    const { dir, files } = await setup(failing(step));
    await files.ensureDir();
    const error = await files.writeNew("06 WWE ja", KEY).then(() => null, (e: unknown) => e);
    assert.ok(error instanceof AgentTokenFileError && error.kind === "write_failed" && error.errno === "ENOSPC", step);
    assertClean(error, KEY.slice(-20), "/secret/path", dir, "no space left");
    assert.deepEqual(await readdir(dir), [], `${step}: nothing left in the folder`);
  }
});

test("a file appearing at the final path between the check and the link is never overwritten: conflict (AC-PD-25)", async () => {
  const racing: TokenFileFsOps = {
    ...nodeTokenFileFsOps,
    async link(from, to) {
      await writeFile(to, "someone else's file\n");
      return nodeTokenFileFsOps.link(from, to);
    },
  };
  const { dir, files } = await setup(racing);
  await files.ensureDir();
  assert.deepEqual(await files.inspect("06 WWE ja", async () => null), { state: "free" });
  await assert.rejects(files.writeNew("06 WWE ja", KEY), kindOf("conflict"));
  assert.equal(await readFile(path.join(dir, "06 WWE ja.token"), "utf8"), "someone else's file\n");
  assert.deepEqual(await readdir(dir), ["06 WWE ja.token"]);
});

test("replaceOurs: the file holds the new key, stays 0600, no temp left; a failed rename keeps the old content (AC-PD-31/34)", async () => {
  const { dir, files } = await setup();
  await files.ensureDir();
  const file = await files.writeNew("06 WWE ja", "ytom_ch_old.key");
  const NEW = `${KEY.slice(0, -1)}H`;
  assert.equal(await files.replaceOurs("06 WWE ja", NEW, sha("ytom_ch_old.key")), file);
  assert.equal(await readFile(file, "utf8"), `${NEW}\n`);
  if (POSIX) assert.equal((await lstat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(dir), ["06 WWE ja.token"]);

  const broken = createAgentTokenFiles({ tokenDir: dir, fs: failing("rename"), getuid: () => uid });
  const error = await broken.replaceOurs("06 WWE ja", KEY, sha(NEW)).then(() => null, (e: unknown) => e);
  assert.ok(error instanceof AgentTokenFileError && error.kind === "write_failed" && error.errno === "ENOSPC");
  assertClean(error, KEY.slice(-20), dir);
  assert.equal(await readFile(file, "utf8"), `${NEW}\n`);
  assert.deepEqual(await readdir(dir), ["06 WWE ja.token"]);
});

test("an fs error without a code is reported as EUNKNOWN, never by its message", async () => {
  const noCode: TokenFileFsOps = {
    ...nodeTokenFileFsOps,
    async link() {
      throw new Error(`weird failure for ${KEY}`);
    },
  };
  const { files } = await setup(noCode);
  await files.ensureDir();
  const error = await files.writeNew("x", KEY).then(() => null, (e: unknown) => e);
  assert.ok(error instanceof AgentTokenFileError && error.errno === "EUNKNOWN");
  assertClean(error, KEY.slice(-20), "weird");
});

// ---- BL-290 security review (findings 2-4). Expected behaviour from the review's requirement, written before the change. ----------

test("review 4: checkDir only reads -- a missing folder is fine and stays missing; a folder wider than 0700 is dir_unsafe, never tightened", async () => {
  const { dir, files } = await setup();
  await files.checkDir();
  await assert.rejects(stat(dir), "checkDir creates nothing");
  if (!POSIX || uid === null) return;
  for (const mode of [0o755, 0o750, 0o701, 0o777]) {
    const wide = await setup();
    await mkdir(wide.dir, { recursive: true });
    await chmod(wide.dir, mode);
    for (const run of [() => wide.files.checkDir(), () => wide.files.ensureDir(), () => wide.files.inspect("06 WWE ja", async () => true)]) {
      await assert.rejects(run(), kindOf("dir_unsafe"), mode.toString(8));
    }
    assert.equal((await stat(wide.dir)).mode & 0o777, mode, "the folder's mode is left as it was");
  }
  const tight = await setup();
  await mkdir(tight.dir, { recursive: true });
  await chmod(tight.dir, 0o700);
  await tight.files.checkDir();
});

test("review 4: inspect never reads through a symlinked token folder -- dir_unsafe, the file behind it never read", async () => {
  const linked = await setup();
  const real = path.join(linked.home, "elsewhere");
  await mkdir(real, { mode: 0o700 });
  await writeFile(path.join(real, "06 WWE ja.token"), `${KEY}\n`);
  await mkdir(path.dirname(linked.dir), { recursive: true });
  await symlink(real, linked.dir);
  let asked = 0;
  await assert.rejects(linked.files.inspect("06 WWE ja", async () => (asked++, true)), kindOf("dir_unsafe"));
  assert.equal(asked, 0);
});

test("review 2: replaceOurs re-checks the file right before the rename -- a file swapped in after inspect is a conflict and stays as it is", async () => {
  let swap: (() => Promise<unknown>) | null = null;
  const swapping: TokenFileFsOps = {
    ...nodeTokenFileFsOps,
    async writeExclusive(target, content, mode) {
      await nodeTokenFileFsOps.writeExclusive(target, content, mode);
      if (swap) await swap();
    },
  };
  const { home, dir, files } = await setup(swapping);
  await files.ensureDir();
  const file = path.join(dir, "06 WWE ja.token");
  await writeFile(file, "ytom_ch_old.key\n", { mode: 0o600 });
  const seen = await files.inspect("06 WWE ja", async (hash) => (hash === sha("ytom_ch_old.key") ? true : null));
  assert.equal(seen.state, "ours");
  const expected = seen.state === "ours" ? seen.contentSha256 : "";

  const target = path.join(home, "target.txt");
  await writeFile(target, "target\n");
  const swaps: Array<[string, () => Promise<unknown>]> = [
    ["another file's content", () => writeFile(file, "someone else's key\n")],
    ["a symlink", async () => (await rm(file), symlink(target, file))],
  ];
  for (const [label, replace] of swaps) {
    swap = replace;
    const error = await files.replaceOurs("06 WWE ja", KEY, expected).then(() => null, (e: unknown) => e);
    swap = null;
    assert.ok(kindOf("conflict")(error), label);
    assertClean(error, KEY.slice(-20), dir);
    assert.deepEqual(await readdir(dir), ["06 WWE ja.token"], `${label}: no temp file left`);
  }
  assert.ok((await lstat(file)).isSymbolicLink(), "the swapped-in symlink is still there");
  assert.equal(await readFile(target, "utf8"), "target\n");

  // The file disappeared after inspect: written as a new file (never over anything).
  await rm(file);
  await writeFile(file, "ytom_ch_old.key\n", { mode: 0o600 });
  swap = () => rm(file);
  assert.equal(await files.replaceOurs("06 WWE ja", KEY, expected), file);
  swap = null;
  assert.equal(await readFile(file, "utf8"), `${KEY}\n`);
  assert.deepEqual(await readdir(dir), ["06 WWE ja.token"]);
});

test("review 3: ensureDir removes this module's temp files older than 10 minutes, keeps fresh ones and every other file", async () => {
  const NOW = Date.parse("2026-12-06T12:00:00.000Z");
  const home = await tempHome();
  const dir = tokenDirOf(home);
  const files = createAgentTokenFiles({ tokenDir: dir, fs: nodeTokenFileFsOps, getuid: () => uid, now: () => NOW });
  await files.ensureDir();
  const old = new Date(NOW - 11 * 60 * 1000);
  const fresh = new Date(NOW - 60 * 1000);
  const entries: Array<[string, Date]> = [
    [".06 WWE ja.token.0123456789abcdef.tmp", old], // a crashed write's leftover: removed
    [".07 WWE ko.token.fedcba9876543210.tmp", fresh], // possibly being written now: kept
    [".notes.tmp", old], // not this module's name: kept
    [".08 WWE es.token.0123.tmp", old], // not the module's format (4 hex characters, not 16): kept
    ["06 WWE ja.token", old], // a key file: kept
  ];
  for (const [name, at] of entries) {
    await writeFile(path.join(dir, name), "ytom_ch_x.y\n", { mode: 0o600 });
    await utimes(path.join(dir, name), at, at);
  }
  await files.checkDir();
  await files.inspect("06 WWE ja", async () => true);
  assert.equal((await readdir(dir)).length, 5, "checkDir and inspect remove nothing");
  await files.ensureDir();
  assert.deepEqual((await readdir(dir)).sort(), [".07 WWE ko.token.fedcba9876543210.tmp", ".08 WWE es.token.0123.tmp", ".notes.tmp", "06 WWE ja.token"]);
});
