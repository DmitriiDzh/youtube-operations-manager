import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { locateReviewFile } from "./files";

// BL-295 (SCRIPT_SHOT_REVIEW_PLAN.md §2): a review file's failure classified -- only "provably nothing there, inside the channel folder"
// is `missing` (a script review stores the shot without its frame); anything escaping the folder is `outside`, fail closed.

test("BL-295: locateReviewFile tells a file, missing, outside (syntax, link, linked folder, dangling link) and not-a-file apart", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "bl295-locate-")));
  try {
    const ws = path.join(root, "05 Respawn");
    const other = path.join(root, "06 Other");
    await mkdir(path.join(ws, "shots", "sub"), { recursive: true });
    await mkdir(other, { recursive: true });
    await writeFile(path.join(ws, "shots", "a.png"), "a");
    await writeFile(path.join(other, "x.png"), "x");
    await symlink(path.join(other, "x.png"), path.join(ws, "shots", "out.png"));
    await symlink(other, path.join(ws, "linked"));
    await symlink(path.join(root, "nowhere.png"), path.join(ws, "shots", "dangling.png"));
    const problem = async (rel: string) => {
      const r = await locateReviewFile(ws, rel);
      return r.ok ? `ok:${r.bytes}` : r.problem;
    };
    assert.equal(await problem("shots/a.png"), "ok:1");
    assert.equal(await problem("shots/none.png"), "missing");
    assert.equal(await problem("shots/deeper/none.png"), "missing");
    assert.equal(await problem("../06 Other/x.png"), "outside");
    assert.equal(await problem("../06 Other/none.png"), "outside");
    assert.equal(await problem(path.join(other, "x.png")), "outside");
    assert.equal(await problem("shots\\a.png"), "outside");
    assert.equal(await problem("shots/out.png"), "outside");
    assert.equal(await problem("linked/x.png"), "outside");
    assert.equal(await problem("linked/none.png"), "outside");
    assert.equal(await problem("shots/dangling.png"), "outside");
    assert.equal(await problem("shots/sub"), "not_file");
    assert.equal((await locateReviewFile(path.join(root, "absent"), "shots/a.png")).ok, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
