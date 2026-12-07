// BL-290 (PRODUCER_DRAFT_CREATE_PLAN.md D3, D13; ADR 0079 Amendment 1): the agents' token files on this computer --
// `<home>/.config/yt-factory/tokens/<name>.token`, one line, mode 0600 in a 0700 folder. A leaf module: it resolves the folder,
// checks a file name, tells whether the file at a path is "ours" through a lookup the caller injects, creates a file exclusively and
// replaces an "ours" one. It writes only inside the token folder and knows nothing about drafts, channels or the database.
//
// The key it writes never appears in a return value, an error (message or fields) or a console line. An fs failure is reported only
// by its code (`EACCES`, `ENOSPC`, ...), never by its message, so no path or content leaks through it.

/** The role keys and the HUB bot token that live in the same folder: never a channel's file name (APFS: compared without case). */
export const RESERVED_TOKEN_FILE_NAMES: readonly string[] = Object.freeze(["producer", "operator", "hub"]);

/** A file larger than this is never a key file (a channel key is about 120 bytes). */
export const TOKEN_FILE_MAX_BYTES = 200;

/** A file name (without `.token`) longer than this, in UTF-8 bytes, is refused. */
export const TOKEN_FILE_NAME_MAX_BYTES = 200;

export const TOKEN_FILE_SUFFIX = ".token";

/**
 * BL-290 review: a temp file of this module (`.<name>.token.<16 hex>.tmp`) older than this is a leftover of a crashed write -- it may
 * hold a key -- and `ensureDir` removes it. A write takes milliseconds, so a temp file this old is never one still being written.
 */
export const STALE_TEMP_FILE_MS = 10 * 60 * 1000;

export type AgentTokenFileErrorKind =
  /**
   * The token folder is a symlink, not a directory, or (POSIX) another user's or open to the group or others (mode wider than 0700:
   * refused, never tightened -- the owner decides who may read the role keys there).
   */
  | "dir_unsafe"
  /** The name is empty, starts with `.`, has a control character or a separator, is too long, or is a reserved role name. */
  | "name_invalid"
  /** Something that is not "ours" is at the path (or appeared there before the final link): never read out, never replaced. */
  | "conflict"
  /** An fs operation failed; `errno` is its code only. */
  | "write_failed";

/** The one error this module throws. Its message is fixed per kind: never a path, a file's content or a key. */
export class AgentTokenFileError extends Error {
  readonly kind: AgentTokenFileErrorKind;
  readonly errno: string | null;
  constructor(kind: AgentTokenFileErrorKind, errno: string | null = null) {
    super(`agent token file: ${kind}${errno ? ` (${errno})` : ""}`);
    this.name = "AgentTokenFileError";
    this.kind = kind;
    this.errno = errno;
  }
}

export function isAgentTokenFileError(value: unknown): value is AgentTokenFileError {
  return value instanceof AgentTokenFileError;
}

/** What `lstat` tells about an entry (never follows a symlink). */
export type TokenFileEntry = {
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  isFile(): boolean;
  size: number;
  uid: number;
  /** The type and permission bits (as `fs.Stats.mode`). */
  mode: number;
  mtimeMs: number;
};

/** The file operations the module uses (injectable: a test makes any one of them fail). */
export type TokenFileFsOps = {
  lstat(target: string): Promise<TokenFileEntry>;
  /** Creates the folder and its missing parents with this mode. */
  mkdir(target: string, mode: number): Promise<void>;
  readFile(target: string): Promise<Buffer>;
  /** The entry names in a folder. */
  readdir(target: string): Promise<string[]>;
  /** Creates `target` only if nothing has its name (`wx`), with `mode`, writes `content` and flushes it to disk. */
  writeExclusive(target: string, content: string, mode: number): Promise<void>;
  /** A hard link: fails with EEXIST when the name is taken, so it can never replace a file. */
  link(from: string, to: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  unlink(target: string): Promise<void>;
  /** Flushes the folder's entries to disk (best effort where the platform cannot). */
  syncDir(target: string): Promise<void>;
};

/**
 * What is at a token path now. `ours` carries what the caller's lookup answered for the file's hash, and that hash (SHA-256 of the
 * trimmed content, the same hash `agent-tokens` stores for a key -- never the content): `replaceOurs` checks it again right before it
 * replaces the file.
 */
export type TokenFileState<T> = { state: "free" } | { state: "ours"; match: T; contentSha256: string } | { state: "conflict" };

/** The module's operations (`createAgentTokenFiles`); see `./services.ts` for each one's rules. */
export type AgentTokenFiles = {
  readonly dir: string;
  pathFor(name: string): string;
  checkDir(): Promise<void>;
  ensureDir(): Promise<void>;
  inspect<T>(name: string, lookup: (contentSha256: string) => Promise<T | null>): Promise<TokenFileState<T>>;
  writeNew(name: string, key: string): Promise<string>;
  replaceOurs(name: string, key: string, expectedContentSha256: string): Promise<string>;
};
