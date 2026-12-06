import type { AgentTokenFiles } from "@/lib/agent-token-files/contracts";
import type { DraftChannel, DraftChannelOrigin } from "@/lib/draft-channels/contracts";

/** `local-path-validation`'s result shape (its barrel wires the app-data folder from the database, so it is not imported here). */
export type WorkspacePathValidationResult = { ok: true } | { ok: false; reason: string };

// BL-290 (PRODUCER_DRAFT_CREATE_PLAN.md D4-D7, D12, D13; ADR 0079 Amendment 1; RISK-167): the Producer creates a draft channel for an
// existing folder, sets that folder on this computer and gets the draft's key written to its token file -- in one serialized,
// idempotent operation -- and may rotate a draft's key. An orchestrator over injected ports: `draft-channels` (the registry
// document), `channel-workspaces`, `agent-tokens` and `agent-token-files`. It only ever passes a well-formed, active draft id to a port
// that writes; it never binds, deletes, renames or opens a draft and never reaches YouTube or a real channel's key or folder. The key
// never appears in an answer, an error, a log line or the registry. If this module is removed or throws, drafts, the owner's own
// three-step flow, keys and every other tool work unchanged (AGENTS.md §M).

/**
 * D12: at most this many active drafts created by the Producer at a time (the owner's drafts do not count). Counted on this computer
 * under its lock: two computers creating at the same moment can exceed it until the documents merge (RISK-167).
 */
export const PRODUCER_DRAFT_LIMIT = 10;

/** D4 step 1: the longest workspace path accepted. */
export const DRAFT_WORKSPACE_PATH_MAX = 4096;

export type TokenFileStateName = "written" | "present" | "missing" | "stale";

export type ProducerDraftCreateResult = {
  draftId: string;
  title: string;
  language: string | null;
  /** The folder's real path. */
  workspace: string;
  created: boolean;
  createdAt: string;
  createdBy: "owner" | "producer";
  bound: false;
  tokenFile: { path: string; state: TokenFileStateName };
  /** Only for `missing` / `stale`: what to do to get a key file here. */
  next?: string;
};

export type ProducerDraftRotateResult = {
  draftId: string;
  workspace: string;
  tokenFile: { path: string; state: "written" };
  rotatedAt: string;
  revokedPrevious: number;
};

/** `draft-channels` as this module uses it: the registry document (never the local table, which does not carry `createdBy`). */
export type ProvisioningDraftsPort = {
  /** Every active draft. */
  list(): Promise<DraftChannel[]>;
  get(draftId: string): Promise<DraftChannel | null>;
  create(input: { title: string }, origin: DraftChannelOrigin): Promise<DraftChannel>;
};

/** `channel-workspaces` as this module uses it (this computer's folder rows). */
export type ProvisioningWorkspacesPort = {
  /** The existing set-time check: absolute, exists, a directory, does not overlap app-data. */
  validatePath(candidate: string): Promise<WorkspacePathValidationResult>;
  /** The connected channels with their folder here (`path: null` when unset): the YouTube root is their one parent. */
  listWorkspaces(): Promise<Array<{ channelId: string; path: string | null }>>;
  /** Every folder row stored on this computer, whatever its channel. */
  listStoredWorkspaces(): Promise<Array<{ channelId: string; path: string }>>;
  setWorkspace(input: { channelId: string; path: string }): Promise<unknown>;
};

/** `agent-tokens` as this module uses it. */
export type ProvisioningTokensPort = {
  issueToken(input: { channelId: string }): Promise<{ token: string }>;
  revokeToken(input: { channelId: string }): Promise<{ revoked: number }>;
  listActiveTokens(): Promise<Array<{ channelId: string }>>;
  findChannelOfHash(tokenHash: string): Promise<{ channelId: string; active: boolean } | null>;
};

export type ProvisioningFsPort = {
  realpath(target: string): Promise<string>;
  /** `lstat`: whether the entry itself is a symlink (false when it does not exist). */
  isSymlink(target: string): Promise<boolean>;
};

/** Runs one create or rotate at a time (one lock per process, so two calls cannot both find "not registered"). */
export type ProvisioningLock = <T>(run: () => Promise<T>) => Promise<T>;

export type DraftChannelProvisioningDependencies = {
  drafts: ProvisioningDraftsPort;
  workspaces: ProvisioningWorkspacesPort;
  tokens: ProvisioningTokensPort;
  tokenFiles: AgentTokenFiles;
  fs: ProvisioningFsPort;
  /**
   * BL-290 review: this computer's stable device id (as `draft-channels` records it in `createdOnDevice`), or null. "Made on this
   * computer" compares it, never the host name: two computers with one host name would each mint a key and revoke the other's.
   */
  deviceId(): Promise<string | null>;
  now(): Date;
  /** The device mutation gate (recovery mode, operation lock) before any change. */
  assertDeviceAvailable(): Promise<void>;
  lock: ProvisioningLock;
  /** D12; defaults to PRODUCER_DRAFT_LIMIT. */
  maxProducerDrafts?: number;
};
