import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import {
  AgentTokenFileError,
  RESERVED_TOKEN_FILE_NAMES,
  STALE_TEMP_FILE_MS,
  TOKEN_FILE_MAX_BYTES,
  TOKEN_FILE_NAME_MAX_BYTES,
  TOKEN_FILE_SUFFIX,
  type AgentTokenFiles,
  type TokenFileEntry,
  type TokenFileFsOps,
  type TokenFileState,
} from "./contracts";

// BL-290 (PRODUCER_DRAFT_CREATE_PLAN.md D3): see ./contracts.ts.

export type AgentTokenFilesDependencies = {
  /** The token folder, absolute (production: `<homedir>/.config/yt-factory/tokens`). Injected, so a test never touches the real HOME. */
  tokenDir: string;
  fs: TokenFileFsOps;
  /** This process's user id, or null where the platform has none (Windows): the folder must belong to it and be closed to others. */
  getuid(): number | null;
  /** Milliseconds since the epoch (stale temp files); defaults to `Date.now`. */
  now?(): number;
};

/** A temp file name this module makes (`tempNameIn`): `.<name>.token.<16 hex>.tmp`. */
const TEMP_FILE_PATTERN = /^\..+\.token\.[0-9a-f]{16}\.tmp$/;

/** The token folder below a home folder. */
export function tokenDirOf(home: string): string {
  return path.join(home, ".config", "yt-factory", "tokens");
}

/** SHA-256 hex of a file's trimmed content -- the same hash `agent-tokens` stores for a key (`hashAgentToken`). */
function contentHash(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/** The fs error's code only (never its message, which carries the path). */
function errnoOf(error: unknown): string {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^E[A-Z0-9]{1,20}$/.test(code) ? code : "EUNKNOWN";
}

/** Whether a name is refused as a token file name (see `checkName`). */
export function tokenFileNameProblem(name: string): string | null {
  if (typeof name !== "string" || name.length === 0) return "empty";
  if (name.startsWith(".")) return "starts with a dot";
  if (/[\u0000-\u001f\u007f]/.test(name)) return "control character";
  if (/[/\\]/.test(name)) return "path separator";
  if (Buffer.byteLength(name, "utf8") > TOKEN_FILE_NAME_MAX_BYTES) return "too long";
  if (RESERVED_TOKEN_FILE_NAMES.includes(name.toLowerCase())) return "reserved role name";
  return null;
}

export function createAgentTokenFiles(deps: AgentTokenFilesDependencies): AgentTokenFiles {
  const dir = deps.tokenDir;

  function checkName(name: string): string {
    if (tokenFileNameProblem(name) !== null) throw new AgentTokenFileError("name_invalid");
    return path.join(dir, `${name}${TOKEN_FILE_SUFFIX}`);
  }

  async function lstatOrNull(target: string) {
    try {
      return await deps.fs.lstat(target);
    } catch (error) {
      if (errnoOf(error) === "ENOENT") return null;
      throw new AgentTokenFileError("write_failed", errnoOf(error));
    }
  }

  const tempNameIn = (name: string) => path.join(dir, `.${name}${TOKEN_FILE_SUFFIX}.${randomBytes(8).toString("hex")}.tmp`);

  /** Writes `<key>\n` to a fresh temp file in the token folder; removed again on a failure. */
  async function writeTemp(name: string, key: string): Promise<string> {
    const temp = tempNameIn(name);
    try {
      await deps.fs.writeExclusive(temp, `${key}\n`, 0o600);
    } catch (error) {
      // EEXIST: someone else's file has the temp name -- never removed. Anything else: ours, possibly half-written.
      if (errnoOf(error) !== "EEXIST") await deps.fs.unlink(temp).catch(() => undefined);
      throw new AgentTokenFileError("write_failed", errnoOf(error));
    }
    return temp;
  }

  /** An existing folder that is a symlink, not a directory, another user's or (POSIX) open to the group or others is `dir_unsafe`. */
  function assertSafeDir(entry: TokenFileEntry): void {
    if (entry.isSymbolicLink() || !entry.isDirectory()) throw new AgentTokenFileError("dir_unsafe");
    const uid = deps.getuid();
    if (uid !== null && (entry.uid !== uid || (entry.mode & 0o077) !== 0)) throw new AgentTokenFileError("dir_unsafe");
  }

  /** The folder as it is now, checked; null when it does not exist. Reads only. */
  async function checkedDir(): Promise<TokenFileEntry | null> {
    const entry = await lstatOrNull(dir);
    if (entry) assertSafeDir(entry);
    return entry;
  }

  /** Removes this module's temp files older than STALE_TEMP_FILE_MS (a crashed write's leftovers may hold a key). Best effort. */
  async function removeStaleTemps(): Promise<void> {
    const now = (deps.now ?? Date.now)();
    let names: string[];
    try {
      names = await deps.fs.readdir(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!TEMP_FILE_PATTERN.test(name)) continue;
      const target = path.join(dir, name);
      try {
        const entry = await deps.fs.lstat(target);
        if (entry.isFile() && !entry.isSymbolicLink() && now - entry.mtimeMs > STALE_TEMP_FILE_MS) await deps.fs.unlink(target);
      } catch {
        // gone already, or not removable: left for the next write
      }
    }
  }

  /** The file at `target` as `inspect` judges it ("ours" = the lookup recognizes its hash). The content never leaves this function. */
  async function judge<T>(target: string, lookup: (contentSha256: string) => Promise<T | null>): Promise<TokenFileState<T>> {
    const entry = await lstatOrNull(target);
    if (!entry) return { state: "free" };
    if (entry.isSymbolicLink() || !entry.isFile() || entry.size > TOKEN_FILE_MAX_BYTES) return { state: "conflict" };
    let content: string;
    try {
      content = (await deps.fs.readFile(target)).toString("utf8");
    } catch (error) {
      if (errnoOf(error) === "ENOENT") return { state: "free" };
      throw new AgentTokenFileError("write_failed", errnoOf(error));
    }
    const trimmed = content.trim();
    if (trimmed.length === 0) return { state: "conflict" };
    const contentSha256 = contentHash(trimmed);
    const match = await lookup(contentSha256);
    return match === null ? { state: "conflict" } : { state: "ours", match, contentSha256 };
  }

  return {
    /** The token folder. */
    dir,

    /** `<dir>/<name>.token`, or `name_invalid`. Nothing is touched. */
    pathFor: checkName,

    /**
     * Reads only: a missing folder is fine; an existing one must not be a symlink, must be a directory and (POSIX) must belong to this
     * process's user with no group or other permission bits (mode at most 0700) -- otherwise `dir_unsafe`. A wider folder is refused,
     * never tightened.
     */
    async checkDir(): Promise<void> {
      await checkedDir();
    },

    /**
     * The folder, created with mode 0700 (parents included) when missing, then checked as `checkDir`. Then this module's temp files
     * older than STALE_TEMP_FILE_MS are removed. The only operation besides the two writes that changes anything: a caller runs it
     * after its refusals.
     */
    async ensureDir(): Promise<void> {
      let entry = await checkedDir();
      if (!entry) {
        try {
          await deps.fs.mkdir(dir, 0o700);
        } catch (error) {
          throw new AgentTokenFileError("write_failed", errnoOf(error));
        }
        entry = await lstatOrNull(dir);
        if (!entry) throw new AgentTokenFileError("write_failed", "ENOENT");
        assertSafeDir(entry);
      }
      await removeStaleTemps();
    },

    /**
     * What is at `<name>.token`, after `checkDir` (never read through an unsafe folder). "Ours" only when it is a regular file (not a
     * symlink) of at most 200 bytes whose trimmed content's SHA-256 the caller's `lookup` recognizes (non-null); anything else there is
     * a `conflict`. The content never leaves this function.
     */
    async inspect<T>(name: string, lookup: (contentSha256: string) => Promise<T | null>): Promise<TokenFileState<T>> {
      const target = checkName(name);
      await checkedDir();
      return judge(target, lookup);
    },

    /**
     * A new file holding `<key>\n` (0600): a temp file in the same folder, then a hard link to the final name -- which fails if
     * anything appeared there (`conflict`), so nothing is ever overwritten -- then the temp file is removed. Returns the path.
     */
    async writeNew(name: string, key: string): Promise<string> {
      const target = checkName(name);
      const temp = await writeTemp(name, key);
      try {
        await deps.fs.link(temp, target);
      } catch (error) {
        throw errnoOf(error) === "EEXIST" ? new AgentTokenFileError("conflict") : new AgentTokenFileError("write_failed", errnoOf(error));
      } finally {
        await deps.fs.unlink(temp).catch(() => undefined);
      }
      await deps.fs.syncDir(dir);
      return target;
    },

    /**
     * Replaces the file at `<name>.token` -- the caller has found it "ours" (`inspect`), with `expectedContentSha256` its hash -- with
     * `<key>\n` (0600): a temp file, then the file is judged again (BL-290 review: something may have been swapped in since `inspect`);
     * only when it is still a regular file of at most 200 bytes with that same hash is the temp file renamed over it. Anything else there
     * is a `conflict` and stays untouched; a file that disappeared is written as `writeNew` would (never over anything). The window
     * between this last check and the rename is a few system calls (RISK-167). Returns the path.
     */
    async replaceOurs(name: string, key: string, expectedContentSha256: string): Promise<string> {
      const target = checkName(name);
      const temp = await writeTemp(name, key);
      try {
        const now = await judge(target, async (hash) => (hash === expectedContentSha256 ? true : null));
        if (now.state === "conflict") throw new AgentTokenFileError("conflict");
        try {
          if (now.state === "free") await deps.fs.link(temp, target);
          else await deps.fs.rename(temp, target);
        } catch (error) {
          throw now.state === "free" && errnoOf(error) === "EEXIST" ? new AgentTokenFileError("conflict") : new AgentTokenFileError("write_failed", errnoOf(error));
        }
      } finally {
        // After a rename the temp name is gone (ENOENT, ignored); after a link or a refusal it is removed here.
        await deps.fs.unlink(temp).catch(() => undefined);
      }
      await deps.fs.syncDir(dir);
      return target;
    },
  };
}
