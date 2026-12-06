import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import {
  AgentTokenFileError,
  RESERVED_TOKEN_FILE_NAMES,
  TOKEN_FILE_MAX_BYTES,
  TOKEN_FILE_NAME_MAX_BYTES,
  TOKEN_FILE_SUFFIX,
  type TokenFileFsOps,
  type TokenFileState,
} from "./contracts";

// BL-290 (PRODUCER_DRAFT_CREATE_PLAN.md D3): see ./contracts.ts.

export type AgentTokenFilesDependencies = {
  /** The token folder, absolute (production: `<homedir>/.config/yt-factory/tokens`). Injected, so a test never touches the real HOME. */
  tokenDir: string;
  fs: TokenFileFsOps;
  /** This process's user id, or null where the platform has none (Windows): the folder must belong to it. */
  getuid(): number | null;
};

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

export function createAgentTokenFiles(deps: AgentTokenFilesDependencies) {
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

  return {
    /** The token folder. */
    dir,

    /** `<dir>/<name>.token`, or `name_invalid`. Nothing is touched. */
    pathFor: checkName,

    /**
     * The folder, created with mode 0700 (parents included) when missing. It must then not be a symlink, must be a directory and
     * must belong to this process's user (POSIX) -- otherwise `dir_unsafe`.
     */
    async ensureDir(): Promise<void> {
      let entry = await lstatOrNull(dir);
      if (!entry) {
        try {
          await deps.fs.mkdir(dir, 0o700);
        } catch (error) {
          throw new AgentTokenFileError("write_failed", errnoOf(error));
        }
        entry = await lstatOrNull(dir);
        if (!entry) throw new AgentTokenFileError("write_failed", "ENOENT");
      }
      if (entry.isSymbolicLink() || !entry.isDirectory()) throw new AgentTokenFileError("dir_unsafe");
      const uid = deps.getuid();
      if (uid !== null && entry.uid !== uid) throw new AgentTokenFileError("dir_unsafe");
    },

    /**
     * What is at `<name>.token`. "Ours" only when it is a regular file (not a symlink) of at most 200 bytes whose trimmed content's
     * SHA-256 the caller's `lookup` recognizes (non-null); anything else there is a `conflict`. The content never leaves this function.
     */
    async inspect<T>(name: string, lookup: (contentSha256: string) => Promise<T | null>): Promise<TokenFileState<T>> {
      const target = checkName(name);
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
      const match = await lookup(contentHash(trimmed));
      return match === null ? { state: "conflict" } : { state: "ours", match };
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
     * Replaces the file at `<name>.token` -- the caller has just found it "ours" (`inspect`) -- with `<key>\n` (0600): a temp file,
     * then an atomic rename over it. Returns the path.
     */
    async replaceOurs(name: string, key: string): Promise<string> {
      const target = checkName(name);
      const temp = await writeTemp(name, key);
      try {
        await deps.fs.rename(temp, target);
      } catch (error) {
        await deps.fs.unlink(temp).catch(() => undefined);
        throw new AgentTokenFileError("write_failed", errnoOf(error));
      }
      await deps.fs.syncDir(dir);
      return target;
    },
  };
}

export type AgentTokenFiles = ReturnType<typeof createAgentTokenFiles>;
