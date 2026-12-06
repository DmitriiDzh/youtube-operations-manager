import path from "node:path";

/**
 * The workspace root (REVIEW_NOTIFY_PLAN.md §8): the one parent folder of every channel workspace given; null when none is given or
 * they have different parents. BL-290 (PRODUCER_DRAFT_CREATE_PLAN.md D4): moved here from `review-notify/adapters/fs.ts` --
 * `channel-workspaces` owns the workspace concept; review-notify re-exports it. A pure function (only `node:path`), so a shared module
 * may import this file without reaching the database through the module's barrel.
 */
export function workspaceRootOf(channelWorkspaces: readonly string[]): string | null {
  const parents = [...new Set(channelWorkspaces.filter((p) => path.isAbsolute(p)).map((p) => path.dirname(path.resolve(p))))];
  return parents.length === 1 ? parents[0] : null;
}
