import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

// BL-281 (REVIEW_CHANGES_PLAN.md §5.1, AGENTS.md §M, ADR 0036/0078 §7): media-fingerprints is a shared leaf. It knows videos and
// fingerprints only -- no reviews, packages, publishing, channels or database -- and it never starts a process itself: ffmpeg runs
// only through ffmpeg-host.

const FORBIDDEN = [/from "@\/lib\/(package-reviews|publishing|db|channel-[a-z-]+|review-[a-z-]+)["/]/, /from "@\/composition\//, /from "node:child_process"/, /require\("child_process"\)/];

test("media-fingerprints imports no reviews, publishing, channel or database code and never child_process", async () => {
  const dir = path.resolve(process.cwd(), "src/lib/media-fingerprints");
  const violations: string[] = [];
  for (const name of await readdir(dir)) {
    if (!name.endsWith(".ts") || name.includes(".test.")) continue;
    const content = await readFile(path.join(dir, name), "utf8");
    for (const pattern of FORBIDDEN) if (pattern.test(content)) violations.push(`${name}: ${pattern}`);
  }
  assert.deepEqual(violations, []);
});
