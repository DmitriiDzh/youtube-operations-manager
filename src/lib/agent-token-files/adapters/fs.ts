import { link, lstat, mkdir, open, readdir, readFile, rename, unlink } from "node:fs/promises";
import type { TokenFileFsOps } from "../contracts";

// BL-290 (PRODUCER_DRAFT_CREATE_PLAN.md D3): the real file operations.

export const nodeTokenFileFsOps: TokenFileFsOps = {
  lstat: (target) => lstat(target),
  mkdir: async (target, mode) => void (await mkdir(target, { recursive: true, mode })),
  readFile: (target) => readFile(target),
  readdir: (target) => readdir(target),
  async writeExclusive(target, content, mode) {
    const handle = await open(target, "wx", mode);
    try {
      // The mode given to open() is reduced by the umask; set it exactly.
      await handle.chmod(mode);
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
  link: (from, to) => link(from, to),
  rename: (from, to) => rename(from, to),
  unlink: (target) => unlink(target),
  async syncDir(target) {
    // Windows cannot open a folder for fsync; the entries are still written. Best effort everywhere.
    try {
      const handle = await open(target, "r");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch {
      // ignored on purpose
    }
  },
};
