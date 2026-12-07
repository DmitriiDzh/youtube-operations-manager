import path from "node:path";
import { looksLikeDraftChannelId } from "@/lib/channel-identity";
import { isPathInsideOrEqual, type WorkspacePathValidationResult } from "@/lib/local-path-validation/services";
import { DomainError } from "./contracts";
import type { ChannelWorkspaceListEntry, ChannelWorkspaceResult } from "./contracts";
import { getChannelWorkspaceInputSchema, parseWithSchema, setChannelWorkspaceInputSchema } from "./schemas";

export type ChannelWorkspaceStore = {
  get(deviceId: string, channelId: string): Promise<string | null>;
  list(deviceId: string): Promise<Array<{ channelId: string; path: string; updatedAt: Date }>>;
  /** `null` deletes this device's row for the channel. */
  set(deviceId: string, channelId: string, path: string | null): Promise<void>;
};

export type ServiceDependencies = {
  /** This installation's bootstrap `deviceId`, or `null` if none exists yet. Used by every READ:
   * a read must never create the device identity as a side effect (the agent-facing read is
   * deliberately outside the MCP mutation gate). No deviceId means no row can exist for this
   * device yet, so reads answer "not configured". */
  readDeviceId(): Promise<string | null>;
  /** Same `deviceId`, created on first use -- used ONLY by the operator-facing write. */
  ensureDeviceId(): Promise<string>;
  store: ChannelWorkspaceStore;
  /** Every channel currently connected on this installation (`src/lib/channel-connections`). */
  listConnectedChannelIds(): Promise<string[]>;
  /**
   * BL-287 stage 2 (ADR 0079, DRAFT_CHANNEL_PLAN.md §4.1): every active draft channel on this computer (`draft-channels/active`). A
   * draft has a workspace like a connected channel -- usually an existing folder, used as it is. Absent: no drafts.
   */
  listActiveDraftIds?(): Promise<string[]>;
  /** Set-time only (`src/lib/local-path-validation`). Deliberately NOT used by any read below:
   * a read returns the stored string and never touches the workspace path (AC-P11-09). */
  validatePath(candidatePath: string): Promise<WorkspacePathValidationResult>;
  /** Set-time only: the real path of a directory (symlinks resolved), to compare the candidate with the other channels' folders. */
  realpath(candidatePath: string): Promise<string>;
};

export function createChannelWorkspacesServices(deps: ServiceDependencies) {
  const listActiveDraftIds = async (): Promise<string[]> => (deps.listActiveDraftIds ? deps.listActiveDraftIds() : []);

  /** The channels whose folders are compared and may be set: connected here, plus active drafts (BL-287). */
  async function listWorkspaceOwners(): Promise<Set<string>> {
    const [connected, drafts] = await Promise.all([deps.listConnectedChannelIds(), listActiveDraftIds()]);
    return new Set([...connected, ...drafts]);
  }

  async function requireConnectedChannel(channelId: string): Promise<void> {
    if (!(await listWorkspaceOwners()).has(channelId)) {
      throw new DomainError({
        code: "CHANNEL_WORKSPACE_CHANNEL_NOT_CONNECTED",
        message: "channelId is not one of this installation's connected channels or active draft channels",
        details: { channelId },
      });
    }
  }

  /** A real path to compare; a folder that cannot be resolved now (a disk not mounted) is compared as written. */
  async function comparablePath(candidate: string): Promise<string> {
    try {
      return await deps.realpath(candidate);
    } catch {
      return path.resolve(candidate);
    }
  }

  /**
   * BL-272 (review, ADR 0076 §3): a channel's folder is never inside, equal to or around another connected channel's folder on this
   * device -- a file of one channel would otherwise resolve inside the other's workspace (the clip and image reviews' "strictly
   * inside that channel's workspace" rule). Disconnected channels' rows are left out: they cannot be cleared from Settings.
   */
  async function nestedChannelOf(deviceId: string, channelId: string, candidate: string): Promise<string | null> {
    // BL-287 stage 2: an active draft's folder counts like a connected channel's, both ways (AC-DC-06).
    const connected = await listWorkspaceOwners();
    const others = (await deps.store.list(deviceId)).filter((row) => row.channelId !== channelId && connected.has(row.channelId));
    if (others.length === 0) return null;
    const real = await comparablePath(candidate);
    for (const row of others) {
      const other = await comparablePath(row.path);
      if (isPathInsideOrEqual(other, real) || isPathInsideOrEqual(real, other)) return row.channelId;
    }
    return null;
  }

  return {
    /**
     * Agent-facing read (also used by the operator UI). A store lookup that never touches anything
     * at or under the workspace path (the only file involved is reading this app's own bootstrap
     * config for the `deviceId`, never creating it). Channel scoping (active channel) is the MCP/CLI caller's job, same convention as
     * `agent-operations`' `getChannelContext`.
     */
    async getWorkspace(input: unknown): Promise<ChannelWorkspaceResult> {
      const { channelId } = parseWithSchema(getChannelWorkspaceInputSchema, input, "get channel workspace input");
      // BL-287 stage 4 (ADR 0079 §3, DRAFT_CHANNEL_PLAN.md §7.5): a draft's folder exists for this app only while the draft is active
      // here. A deleted, bound or unknown draft id (any draft-looking id, malformed included) answers "not configured" even when its
      // row is still stored, so every module that finds a channel's files through this read (voices, music library, weekly build,
      // Gemini / ElevenLabs / GPU outputs, video numbers) refuses it -- before anything is written or paid.
      if (looksLikeDraftChannelId(channelId) && !(await listActiveDraftIds()).includes(channelId)) return { configured: false };
      const deviceId = await deps.readDeviceId();
      const path = deviceId ? await deps.store.get(deviceId, channelId) : null;
      return path ? { configured: true, path } : { configured: false };
    },

    /** Operator Settings view: one entry per connected channel, `path: null` when unset. Rows for
     * channels no longer connected are not listed (they stay stored, harmlessly, and reappear if
     * the channel is reconnected). */
    async listWorkspaces(): Promise<ChannelWorkspaceListEntry[]> {
      const deviceId = await deps.readDeviceId();
      const [connected, stored] = await Promise.all([
        deps.listConnectedChannelIds(),
        deviceId ? deps.store.list(deviceId) : Promise.resolve([]),
      ]);
      const byChannel = new Map(stored.map((row) => [row.channelId, row]));
      return connected.map((channelId) => {
        const row = byChannel.get(channelId);
        return { channelId, path: row?.path ?? null, updatedAt: row ? row.updatedAt.toISOString() : null };
      });
    },

    /**
     * BL-287 stage 2: one entry per active draft channel, `path: null` when unset -- kept apart from `listWorkspaces` on purpose: its
     * callers walk it as "the connected channels" (review alerts, the agents' channel lists), and a draft is not one of them.
     */
    async listDraftWorkspaces(): Promise<ChannelWorkspaceListEntry[]> {
      const deviceId = await deps.readDeviceId();
      const [drafts, stored] = await Promise.all([listActiveDraftIds(), deviceId ? deps.store.list(deviceId) : Promise.resolve([])]);
      const byChannel = new Map(stored.map((row) => [row.channelId, row]));
      return drafts.map((channelId) => {
        const row = byChannel.get(channelId);
        return { channelId, path: row?.path ?? null, updatedAt: row ? row.updatedAt.toISOString() : null };
      });
    },

    /**
     * BL-290 (PRODUCER_DRAFT_CREATE_PLAN.md D4 step 5, D5): every folder row stored on this device, whatever its channel -- connected,
     * disconnected, or a draft in any state. Read-only; for `draft-channel-provisioning`, whose nesting rule is stricter than BL-272's
     * (a disconnected channel's stored folder counts) and which finds a draft by its folder. Empty before this device has an id.
     */
    async listStoredWorkspaces(): Promise<Array<{ channelId: string; path: string }>> {
      const deviceId = await deps.readDeviceId();
      if (!deviceId) return [];
      return (await deps.store.list(deviceId)).map((row) => ({ channelId: row.channelId, path: row.path }));
    },

    /**
     * Operator-only write -- never reachable from an agent surface, except (BL-290, ADR 0079 Amendment 1) through
     * `draft-channel-provisioning`, the Producer's path, and only for an active draft id. Validates the path once, at set
     * time (absolute, exists, is a directory, does not overlap the app-data directory, BL-272: not inside, equal to or around
     * another connected channel's -- BL-287: or active draft's -- folder on this device -- CHANNEL_WORKSPACE_NESTED). An existing
     * folder is used as it is: nothing inside it is read, created or changed. Nothing is
     * stored when validation fails. `null`/blank clears.
     */
    async setWorkspace(input: unknown): Promise<ChannelWorkspaceResult> {
      const parsed = parseWithSchema(setChannelWorkspaceInputSchema, input, "set channel workspace input");
      await requireConnectedChannel(parsed.channelId);
      const deviceId = await deps.ensureDeviceId();

      const candidate = parsed.path?.trim() ?? "";
      if (candidate === "") {
        await deps.store.set(deviceId, parsed.channelId, null);
        return { configured: false };
      }

      const validation = await deps.validatePath(candidate);
      if (!validation.ok) {
        throw new DomainError({
          code: "CHANNEL_WORKSPACE_PATH_INVALID",
          message: `workspace path rejected: ${validation.reason}`,
          details: { channelId: parsed.channelId, reason: validation.reason },
        });
      }
      const nestedWith = await nestedChannelOf(deviceId, parsed.channelId, candidate);
      if (nestedWith !== null) {
        throw new DomainError({
          code: "CHANNEL_WORKSPACE_NESTED",
          message: `workspace path rejected: it is inside, or contains, the workspace folder of channel ${nestedWith}`,
          details: { channelId: parsed.channelId, otherChannelId: nestedWith },
        });
      }
      await deps.store.set(deviceId, parsed.channelId, candidate);
      return { configured: true, path: candidate };
    },
  };
}

export type ChannelWorkspacesServices = ReturnType<typeof createChannelWorkspacesServices>;
