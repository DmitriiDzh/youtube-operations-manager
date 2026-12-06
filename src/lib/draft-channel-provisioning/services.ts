import path from "node:path";
import { z } from "zod";
import { AgentTokenFileError, isAgentTokenFileError, type TokenFileState } from "@/lib/agent-token-files/contracts";
import { isDraftChannelId, looksLikeDraftChannelId } from "@/lib/channel-identity";
import { workspaceRootOf } from "@/lib/channel-workspaces/root";
import type { DraftChannel } from "@/lib/draft-channels/contracts";
import { draftChannelLanguageSchema, draftChannelTitleSchema } from "@/lib/draft-channels/schemas";
import { isPathInsideOrEqual } from "@/lib/local-path-validation/services";
import { PRODUCER_FOLDER_NAME } from "@/lib/review-notify/contracts";
import { DomainError, isDomainError, parseWithSchema } from "@/lib/shared-domain";
import {
  DRAFT_WORKSPACE_PATH_MAX,
  PRODUCER_DRAFT_LIMIT,
  type DraftChannelProvisioningDependencies,
  type ProducerDraftCreateResult,
  type ProducerDraftRotateResult,
  type ProvisioningLock,
  type TokenFileStateName,
} from "./contracts";

// BL-290: see ./contracts.ts. Section numbers refer to PRODUCER_DRAFT_CREATE_PLAN.md.

const createInputSchema = z
  .object({ workspace: z.string(), title: draftChannelTitleSchema, language: draftChannelLanguageSchema.optional() })
  .strict();
const rotateInputSchema = z.object({ draftId: z.string().max(200) }).strict();

const ROTATE_HINT = "call producer_draft_channel_rotate_key; it revokes the key in use elsewhere";

/** A lock that runs one task at a time; each failure is that task's alone. */
export function createProvisioningLock(): ProvisioningLock {
  let queue: Promise<unknown> = Promise.resolve();
  return <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run, run);
    queue = next.catch(() => undefined);
    return next;
  };
}

/** The one lock of this process (keyed on globalThis: the routes and the MCP endpoint are compiled separately). */
const LOCK_KEY = Symbol.for("ytom.draftChannelProvisioning.lock");
export function processProvisioningLock(): ProvisioningLock {
  const holder = globalThis as typeof globalThis & { [LOCK_KEY]?: ProvisioningLock };
  return (holder[LOCK_KEY] ??= createProvisioningLock());
}

const fail = (code: ConstructorParameters<typeof DomainError>[0]["code"], message: string, details?: Record<string, unknown>): never => {
  throw new DomainError({ code, message, details });
};

/** D4 step 4: the Producer's folder and the root's service folders (`00 …`, `99 …`, `!…`). */
function isReservedFolder(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === PRODUCER_FOLDER_NAME.toLowerCase() || lower.startsWith("00 ") || lower.startsWith("99 ") || lower.startsWith("!");
}

/** A token-file module error as this tool's code. Only the fixed kind and the fs code travel: never a path, content or key. */
function tokenFileError(error: unknown, draftId: string | null): unknown {
  if (!isAgentTokenFileError(error)) return error;
  switch (error.kind) {
    case "dir_unsafe":
      return new DomainError({ code: "DRAFT_TOKEN_DIR_UNSAFE", message: "the token folder is a symlink, not a folder, another user's, or open to the group or others (wider than 0700); it was left as it is" });
    case "name_invalid":
      return new DomainError({ code: "DRAFT_TOKEN_FILE_NAME_INVALID", message: "the workspace folder's name cannot be a token file name" });
    case "conflict":
      return new DomainError({
        code: "DRAFT_TOKEN_FILE_CONFLICT",
        message: "a file that is not this draft's key is at the token path; it was left as it is",
        details: draftId ? { draftId } : undefined,
      });
    default:
      return new DomainError({
        code: "DRAFT_TOKEN_FILE_WRITE_FAILED",
        message: "the token file could not be written",
        details: { draftId, errno: error.errno ?? "EUNKNOWN" },
      });
  }
}

export function createDraftChannelProvisioningService(deps: DraftChannelProvisioningDependencies) {
  const limit = deps.maxProducerDrafts ?? PRODUCER_DRAFT_LIMIT;

  async function comparable(target: string): Promise<string> {
    try {
      return await deps.fs.realpath(target);
    } catch {
      return path.resolve(target);
    }
  }

  /**
   * "Ours" = a key row of this same draft, active or revoked (`own`), or -- BL-290 review -- a leftover: a key of another draft whose
   * record says it is deleted or bound (`own: false`), left behind when that draft ended; it may be replaced, never reported as this
   * draft's key. A key of an active draft, of a YouTube channel, a role key, a key whose draft has no record here (it may not have
   * synced yet) or any other text is not ours: a conflict.
   */
  const inspectFor = (name: string, draftId: string | null): Promise<TokenFileState<{ own: boolean; active: boolean }>> =>
    deps.tokenFiles.inspect(name, async (hash) => {
      const row = await deps.tokens.findChannelOfHash(hash);
      if (!row) return null;
      if (draftId !== null && row.channelId === draftId) return { own: true, active: row.active };
      if (!isDraftChannelId(row.channelId)) return null;
      const other = await deps.drafts.get(row.channelId);
      return other !== null && other.state !== "active" ? { own: false, active: false } : null;
    });

  /** The token file's state before any write: a conflict is refused (nothing written). */
  async function inspectOrRefuse(folder: string, draftId: string | null): Promise<TokenFileState<{ own: boolean; active: boolean }>> {
    const fileState = await withTokenFileErrors(draftId, () => inspectFor(folder, draftId));
    if (fileState.state === "conflict") throw tokenFileError(new AgentTokenFileError("conflict"), draftId);
    return fileState;
  }

  async function withTokenFileErrors<T>(draftId: string | null, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      throw tokenFileError(error, draftId);
    }
  }

  /**
   * D2/D11: only a well-formed draft id ever reaches a port that writes. A malformed id is not echoed in the refusal (stage 2, AC-PD-05):
   * it is the caller's free text (up to 200 characters, room for a pasted key), and the refusal reaches the answer.
   */
  function requireDraftId(draftId: string): void {
    if (!isDraftChannelId(draftId)) fail("DRAFT_CHANNEL_NOT_FOUND", "no active draft channel with this id");
  }

  /**
   * Issues the draft's key and writes it: a new file, or over the "ours" one -- only if it still has the hash `inspect` saw. A failed
   * write (a conflict included) revokes the just-issued key (D6).
   */
  async function issueAndWrite(draftId: string, folder: string, fileState: TokenFileState<unknown>): Promise<string> {
    requireDraftId(draftId);
    const { token } = await deps.tokens.issueToken({ channelId: draftId });
    try {
      return await (fileState.state === "ours"
        ? deps.tokenFiles.replaceOurs(folder, token, fileState.contentSha256)
        : deps.tokenFiles.writeNew(folder, token));
    } catch (error) {
      await deps.tokens.revokeToken({ channelId: draftId }).catch(() => undefined);
      throw tokenFileError(error, draftId);
    }
  }

  /** D4: the workspace, checked before anything is written. Returns its real path and folder name. */
  async function validateWorkspace(input: string): Promise<{ real: string; folder: string }> {
    // A trailing separator is dropped first: `lstat("<link>/")` would follow a symlink and hide it from the check below.
    const workspace = input.length > 1 ? input.replace(/[/\\]+$/, "") : input;
    const invalid = (reason: string) => fail("DRAFT_WORKSPACE_PATH_INVALID", `workspace path rejected: ${reason}`, { reason });
    if (workspace.length === 0 || workspace.length > DRAFT_WORKSPACE_PATH_MAX) invalid("empty or too long");
    if (!path.isAbsolute(workspace)) invalid("not absolute");
    if (workspace.split(/[/\\]/).includes("..")) invalid("has a .. segment");
    if (path.normalize(workspace) !== workspace) invalid("not normalized");
    const validation = await deps.workspaces.validatePath(workspace);
    if (!validation.ok) invalid(validation.reason);

    if (await deps.fs.isSymlink(workspace)) fail("DRAFT_WORKSPACE_OUTSIDE_ROOT", "the workspace is a symlink");
    const connected = (await deps.workspaces.listWorkspaces()).map((entry) => entry.path).filter((p): p is string => typeof p === "string" && p.length > 0);
    const root = workspaceRootOf(connected);
    if (root === null) fail("DRAFT_WORKSPACE_ROOT_UNKNOWN", "the YouTube root cannot be derived: no connected channel has a folder here, or their folders have different parents");
    let realRoot: string;
    try {
      realRoot = await deps.fs.realpath(root as string);
    } catch {
      return fail("DRAFT_WORKSPACE_ROOT_UNKNOWN", "the YouTube root cannot be resolved");
    }
    const real = await deps.fs.realpath(workspace);
    if (path.dirname(real) !== realRoot) fail("DRAFT_WORKSPACE_OUTSIDE_ROOT", "the workspace must be a folder directly in the YouTube root");
    const folder = path.basename(real);
    if (isReservedFolder(folder)) fail("DRAFT_WORKSPACE_RESERVED", "the Producer's folder and the root's service folders (00, 99, !) cannot be a draft's workspace");
    return { real, folder };
  }

  /** D5: the draft this workspace already belongs to, or null (TITLE_TAKEN when an active draft has the title but no match). */
  async function findExisting(
    real: string,
    folder: string,
    title: string,
    active: DraftChannel[],
    rows: Array<{ channelId: string; path: string }>,
  ): Promise<{ draft: DraftChannel; hasRow: boolean } | null> {
    const rowOf = new Map(rows.map((row) => [row.channelId, row.path]));
    for (const draft of active) {
      const stored = rowOf.get(draft.draftId);
      if (stored !== undefined && (await comparable(stored)) === real) return { draft, hasRow: true };
    }
    const byFolder = active.find(
      (draft) => draft.createdBy === "producer" && !rowOf.has(draft.draftId) && draft.workspaceFolder !== null && draft.workspaceFolder.toLowerCase() === folder.toLowerCase(),
    );
    if (byFolder) return { draft: byFolder, hasRow: false };
    const sameTitle = active.find((draft) => draft.title.trim().toLowerCase() === title.trim().toLowerCase());
    if (sameTitle) fail("DRAFT_CHANNEL_TITLE_TAKEN", "an active draft channel already has this title", { draftId: sameTitle.draftId });
    return null;
  }

  /** D4 step 5: never inside, equal to or around a YouTube channel's stored folder (connected or not) or another active draft's. */
  async function assertNotNested(real: string, ownDraftId: string | null, active: DraftChannel[], rows: Array<{ channelId: string; path: string }>): Promise<void> {
    const activeIds = new Set(active.map((draft) => draft.draftId));
    for (const row of rows) {
      if (row.channelId === ownDraftId) continue;
      if (looksLikeDraftChannelId(row.channelId) && !activeIds.has(row.channelId)) continue;
      const other = await comparable(row.path);
      if (isPathInsideOrEqual(other, real) || isPathInsideOrEqual(real, other)) {
        fail("CHANNEL_WORKSPACE_NESTED", `workspace path rejected: it is inside, equal to, or contains the workspace folder of channel ${row.channelId}`, {
          otherChannelId: row.channelId,
        });
      }
    }
  }

  async function create(input: unknown): Promise<ProducerDraftCreateResult> {
    const { workspace, title, language } = parseWithSchema(createInputSchema, input, "producer draft channel create");
    await deps.assertDeviceAvailable();
    const { real, folder } = await validateWorkspace(workspace);
    const [active, rows] = await Promise.all([deps.drafts.list(), deps.workspaces.listStoredWorkspaces()]);
    const existing = await findExisting(real, folder, title, active, rows);
    if (existing) requireDraftId(existing.draft.draftId);
    await assertNotNested(real, existing?.draft.draftId ?? null, active, rows);

    const existingId = existing?.draft.draftId ?? null;
    // Every refusal comes before the first change (BL-290 review): the name, the token folder's safety (read only), the file at the
    // path, the limit (D12: only a new draft counts). Only then is the token folder created and its stale temp files removed.
    const tokenPath = await withTokenFileErrors(existingId, async () => deps.tokenFiles.pathFor(folder));
    const fileState = await inspectOrRefuse(folder, existingId);
    if (!existing && active.filter((d) => d.createdBy === "producer").length >= limit) {
      fail("DRAFT_CHANNEL_LIMIT", `at most ${limit} active draft channels created by the Producer at a time`, { limit });
    }
    await withTokenFileErrors(existingId, () => deps.tokenFiles.ensureDir());

    // Step 1: the registry record.
    let draft: DraftChannel;
    let created = false;
    if (existing) {
      draft = existing.draft;
    } else {
      try {
        draft = await deps.drafts.create({ title }, { createdVia: "mcp", createdBy: "producer", workspaceFolder: folder, ...(language ? { language } : {}) });
      } catch (error) {
        // Saved but not projected (D6): the record is in the document; find it by the D5 step 2 rule.
        const known = new Set(active.map((d) => d.draftId));
        const saved = (await deps.drafts.list().catch(() => [] as DraftChannel[])).find(
          (d) => !known.has(d.draftId) && d.createdBy === "producer" && d.workspaceFolder?.toLowerCase() === folder.toLowerCase(),
        );
        if (saved) fail("DRAFT_CREATE_INCOMPLETE", "the draft was saved but is not active on this computer yet; call again", { draftId: saved.draftId, step: "registry" });
        throw error;
      }
      created = true;
      requireDraftId(draft.draftId);
    }
    const draftId = draft.draftId;

    // Step 2: the folder on this computer.
    if (!existing?.hasRow) {
      try {
        await deps.workspaces.setWorkspace({ channelId: draftId, path: real });
      } catch (error) {
        fail("DRAFT_CREATE_INCOMPLETE", "the draft exists but its folder could not be set on this computer; call again", {
          draftId,
          step: "workspace",
          ...(isDomainError(error) ? { causeCode: error.code } : {}),
        });
      }
    }

    // Steps 3-4: the key and its file (D5 table).
    const hasActiveKey = (await deps.tokens.listActiveTokens()).some((row) => row.channelId === draftId);
    // "Made on this computer" (BL-290 review): the record's device id equals this computer's -- never the host name, which two
    // computers can share. A record without a device id (older, or made where none existed yet) is never made here: no key is minted.
    const device = await deps.deviceId();
    const madeHere = created || (device !== null && draft.createdOnDevice !== null && draft.createdOnDevice === device);
    // "Own": the file holds a key of this draft. A leftover of a deleted or bound draft is "ours" to replace, but not this draft's key.
    const own = fileState.state === "ours" && fileState.match.own;
    let state: TokenFileStateName;
    if (own && fileState.state === "ours" && fileState.match.active) {
      state = "present";
    } else if (hasActiveKey) {
      state = own ? "stale" : "missing";
    } else if (madeHere) {
      await issueAndWrite(draftId, folder, fileState);
      state = "written";
    } else {
      state = own ? "stale" : "missing";
    }

    return {
      draftId,
      title: draft.title,
      language: draft.language,
      workspace: real,
      created,
      createdAt: draft.createdAt,
      createdBy: draft.createdBy,
      bound: false,
      tokenFile: { path: tokenPath, state },
      ...(state === "missing" || state === "stale" ? { next: ROTATE_HINT } : {}),
    };
  }

  async function rotate(input: unknown): Promise<ProducerDraftRotateResult> {
    const { draftId } = parseWithSchema(rotateInputSchema, input, "producer draft channel rotate key");
    // D7: a real channel id or a malformed one is refused before any port is asked.
    requireDraftId(draftId);
    await deps.assertDeviceAvailable();
    const draft = await deps.drafts.get(draftId);
    if (!draft || draft.state !== "active") fail("DRAFT_CHANNEL_NOT_FOUND", "no active draft channel with this id", { draftId });
    const row = (await deps.workspaces.listStoredWorkspaces()).find((entry) => entry.channelId === draftId);
    if (!row) fail("DRAFT_CREATE_INCOMPLETE", "the draft has no folder on this computer", { draftId, step: "workspace" });
    const real = await comparable((row as { path: string }).path);
    const folder = path.basename(real);

    const tokenPath = await withTokenFileErrors(draftId, async () => deps.tokenFiles.pathFor(folder));
    const fileState = await inspectOrRefuse(folder, draftId);
    await withTokenFileErrors(draftId, () => deps.tokenFiles.ensureDir());
    const revokedPrevious = (await deps.tokens.listActiveTokens()).filter((t) => t.channelId === draftId).length;
    await issueAndWrite(draftId, folder, fileState);
    return { draftId, workspace: real, tokenFile: { path: tokenPath, state: "written" }, rotatedAt: deps.now().toISOString(), revokedPrevious };
  }

  return {
    /** `producer_draft_channel_create` (§4): create or find the draft for a folder, set the folder, write the key file. */
    create: (input: unknown) => deps.lock(() => create(input)),
    /** `producer_draft_channel_rotate_key` (§4, D7): a new key for an active draft with a folder here, written over its file. */
    rotateKey: (input: unknown) => deps.lock(() => rotate(input)),
  };
}

export type DraftChannelProvisioningService = ReturnType<typeof createDraftChannelProvisioningService>;
