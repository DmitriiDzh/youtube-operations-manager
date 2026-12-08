import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { cachedSha256OfFile } from "@/lib/file-fingerprint";
import { isPathInsideOrEqual, validateOperatorDirectoryPath } from "@/lib/local-path-validation";
import { createExchangeFs, resolveWorkspaceFile } from "@/lib/workspace-exchange";
import { createLruCache, type LruCache } from "./lru";

// BL-272 (ADR 0076; moved from clip-reviews' files adapter, ADR 0061 §3): a review item's file on this computer -- the shared
// workspace rule (`workspace-exchange`) and a SHA-256 of the file, remembered per path and file stamp so an owner's list does not
// hash an unchanged file on every read -- BL-277: by the shared `file-fingerprint` rule (a file changed in the last 2 s, or replaced
// by a rename, is hashed again; HFS+ keeps whole-second mtimes).

/** A file resolved inside the channel workspace (absolute: never sent to the browser or an agent). */
export type ResolvedReviewFile = { path: string; bytes: number };

/** The shared workspace rule's arguments (the set-time folder check re-run at use time, errors as plain `Error`). */
export function workspaceRuleArgs(workspace: string) {
  return {
    workspace,
    fs: createExchangeFs(),
    validateWorkspacePath: async (candidate: string): Promise<{ ok: true } | { ok: false; reason: string }> => {
      const result = await validateOperatorDirectoryPath(candidate);
      return result.ok ? { ok: true } : { ok: false, reason: result.reason };
    },
    isPathInsideOrEqual,
    unavailable: (reason: string) => new Error(reason),
  };
}

/**
 * `relativePath` relative to the workspace, no `..` or absolute path, its real path strictly inside the workspace's real path, a
 * regular file; `{ ok: false, reason }` otherwise (the file missing included).
 */
export async function resolveReviewFile(workspace: string, relativePath: string): Promise<({ ok: true } & ResolvedReviewFile) | { ok: false; reason: string }> {
  try {
    const file = await resolveWorkspaceFile({ ...workspaceRuleArgs(workspace), relativePath });
    return { ok: true, path: file.path, bytes: file.bytes };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * How many file hashes the process remembers (least recently used dropped first). BL-295 (SCRIPT_SHOT_REVIEW_PLAN.md §2): 4000, was
 * 500 -- one episode's script review alone has 516 frames (an entry is ~100 bytes; clips and stills are unaffected).
 */
export const REVIEW_HASH_CACHE_MAX = 4000;
// The key changed from the earlier clear-all Map so a process still holding one (dev hot reload) starts a fresh cache.
const HASH_KEY = Symbol.for("ytom.reviewItems.hashesLru");
type Holder = typeof globalThis & { [HASH_KEY]?: LruCache<string> };
const holder = globalThis as Holder;

/** The file's SHA-256 (hex), cached per path and file stamp by the `file-fingerprint` rule (LRU, `REVIEW_HASH_CACHE_MAX` entries). */
export async function hashReviewFile(absolutePath: string): Promise<string> {
  return cachedSha256OfFile({ store: (holder[HASH_KEY] ??= createLruCache<string>(REVIEW_HASH_CACHE_MAX)), absolutePath });
}

/**
 * Why a review file could not be used, as a kind the caller can act on (BL-295, SCRIPT_SHOT_REVIEW_PLAN.md §2):
 * - `outside`: not a plain relative path (absolute, `..`, `.`, empty segment, backslash, drive letter), or its real path -- or the
 *   real path of the nearest folder of it that exists -- is not strictly inside the workspace's real path (a symlink out, another
 *   channel's folder), or a link that cannot be resolved (fail closed: where it points is unknown);
 * - `missing`: provably nothing at that path, and the nearest existing folder of it is inside the workspace;
 * - `not_file`: something is there but it is not a regular file;
 * - `workspace`: the workspace folder itself cannot be used here.
 */
export type ReviewFileProblem = "outside" | "missing" | "not_file" | "workspace";

function isPlainRelative(relative: string): boolean {
  if (!relative || relative.length > 500 || relative.startsWith("/") || /^[A-Za-z]:/.test(relative) || relative.includes("\\")) return false;
  return !relative.split("/").some((s) => s === "" || s === "." || s === "..");
}

/**
 * `resolveReviewFile` with the failure classified (the shared rule decides first; the classification never admits a file the rule
 * refused). Read-only.
 */
export async function locateReviewFile(workspace: string, relativePath: string): Promise<({ ok: true } & ResolvedReviewFile) | { ok: false; problem: ReviewFileProblem; reason: string }> {
  if (!isPlainRelative(relativePath)) {
    return { ok: false, problem: "outside", reason: `"${relativePath}" is not a path relative to the channel workspace (use / between folders, no .. or absolute paths)` };
  }
  const resolved = await resolveReviewFile(workspace, relativePath);
  if (resolved.ok) return resolved;
  const validation = await validateOperatorDirectoryPath(workspace);
  if (!validation.ok) return { ok: false, problem: "workspace", reason: resolved.reason };
  const realWorkspace = await realpath(workspace).catch(() => null);
  if (!realWorkspace) return { ok: false, problem: "workspace", reason: resolved.reason };
  const inside = (real: string) => real !== realWorkspace && isPathInsideOrEqual(realWorkspace, real);
  const lexical = path.join(realWorkspace, ...relativePath.split("/"));
  if (await lstat(lexical).catch(() => null)) {
    // Something is there: a link that does not resolve, a link out, or not a regular file.
    const real = await realpath(lexical).catch(() => null);
    if (!real || !inside(real)) return { ok: false, problem: "outside", reason: resolved.reason };
    return { ok: false, problem: "not_file", reason: resolved.reason };
  }
  // Nothing at the path itself: its nearest existing folder decides (a folder linked out of the workspace is outside, never missing).
  let folder = path.dirname(lexical);
  while (folder !== realWorkspace && folder.length > realWorkspace.length && !(await lstat(folder).catch(() => null))) folder = path.dirname(folder);
  if (folder === realWorkspace) return { ok: false, problem: "missing", reason: resolved.reason };
  const realFolder = await realpath(folder).catch(() => null);
  if (!realFolder || !inside(realFolder)) return { ok: false, problem: "outside", reason: resolved.reason };
  return { ok: false, problem: "missing", reason: resolved.reason };
}
