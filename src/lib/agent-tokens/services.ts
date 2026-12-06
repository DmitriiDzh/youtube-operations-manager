import { createHash, randomBytes, randomUUID } from "node:crypto";
import { draftAgentUserId, isDraftChannelId, looksLikeDraftChannelId } from "@/lib/channel-identity";
import { AGENT_TOKEN_PREFIX, DomainError } from "./contracts";
import type { AgentTokenBinding, AgentTokenSummary, IssuedAgentToken } from "./contracts";
import { importAgentTokenInputSchema, issueAgentTokenInputSchema, parseWithSchema, revokeAgentTokenInputSchema } from "./schemas";

export type StoredAgentTokenRow = {
  id: string;
  channelId: string;
  userId: string;
  label: string | null;
  createdAt: Date;
};

export type AgentTokenStore = {
  /** Revokes the channel's active token(s) and inserts the new one atomically. */
  replace(input: { id: string; channelId: string; userId: string; tokenHash: string; label: string | null }): Promise<void>;
  revokeForChannel(channelId: string): Promise<number>;
  findActiveByHash(tokenHash: string): Promise<StoredAgentTokenRow | null>;
  /** Active or revoked (BL-130 import must tell the two apart); `revokedAt` null = active. */
  findByHash(tokenHash: string): Promise<(StoredAgentTokenRow & { revokedAt: Date | null }) | null>;
  listActive(): Promise<StoredAgentTokenRow[]>;
};

export type ServiceDependencies = {
  store: AgentTokenStore;
  /** The Google identity currently recorded as connected to the channel, or null if not connected. */
  getChannelConnectedUserId(channelId: string): Promise<string | null>;
  /** The channel that identity's live OAuth credentials actually own right now (`channels.list mine`). */
  getLiveChannelIdForUser(userId: string): Promise<string | null>;
  /**
   * BL-287 stage 2 (ADR 0079 §3): whether a draft channel is active on this computer (neither deleted nor bound). A draft has no
   * Google identity: its token is bound to the draft id and to the draft's agent user (`draftAgentUserId`), which never has
   * credentials. Absent: every draft token is refused.
   */
  isActiveDraft?(channelId: string): Promise<boolean>;
  /** Injectable for tests; defaults to 32 random bytes. */
  generateSecret?: () => string;
};

/** SHA-256 hex of the full token string. Exported so tests can state expected hashes independently. */
export function hashAgentToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * BL-130 (`docs/roadmap/plans/AGENT_TOKEN_IMPORT_PLAN.md` §2.2): a channel token embeds its channel id,
 * `ytom_ch_<channelId>.<secret>`. YouTube channel ids and base64url never contain `.`, so the first `.`
 * is the separator. A token without one is a legacy token issued before this format.
 */
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CHANNEL_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** A label is stored and shown in plaintext: refuse one that looks like a token (pasted in the wrong field). */
function rejectTokenLikeLabel(label: string | undefined): void {
  if (label && /^ytom_/i.test(label.trim())) {
    throw new DomainError({ code: "validation_failed", message: "label must not be a token" });
  }
}

/** The channel id embedded in a token, or null for a legacy (pre-BL-130) token. */
function embeddedChannelId(token: string): string | null {
  const body = token.slice(AGENT_TOKEN_PREFIX.length);
  const dot = body.indexOf(".");
  return dot === -1 ? null : body.slice(0, dot);
}

function toSummary(row: StoredAgentTokenRow): AgentTokenSummary {
  return { tokenId: row.id, channelId: row.channelId, label: row.label, createdAt: row.createdAt.toISOString() };
}

export function createAgentTokenServices(deps: ServiceDependencies) {
  const generateSecret = deps.generateSecret ?? (() => randomBytes(32).toString("base64url"));

  /**
   * The Google identity connected to `channelId` on this device, verified to own that channel live
   * (not just by the stored `connected_user_id`). Shared by issue and import (AC-P12-11, AC-TI-03).
   */
  async function requireLiveOwner(channelId: string): Promise<string> {
    const userId = await deps.getChannelConnectedUserId(channelId);
    if (!userId) {
      throw new DomainError({
        code: "AGENT_TOKEN_CHANNEL_NOT_CONNECTED",
        message: "channelId is not one of this installation's connected channels",
        details: { channelId },
      });
    }
    const liveChannelId = await deps.getLiveChannelIdForUser(userId);
    if (liveChannelId !== channelId) {
      throw new DomainError({
        code: "AGENT_TOKEN_IDENTITY_MISMATCH",
        message: "the channel's connected Google identity does not currently own this channel -- reconnect the channel first",
        details: { channelId },
      });
    }
    return userId;
  }

  async function isActiveDraft(channelId: string): Promise<boolean> {
    return isDraftChannelId(channelId) && deps.isActiveDraft !== undefined && (await deps.isActiveDraft(channelId));
  }

  /**
   * The user a new or imported token is bound to. A real channel: its live owner (above). BL-287 stage 2: a draft channel (any id with
   * the draft prefix) -- only an active, well-formed draft, bound to its agent user; no Google identity is read, no YouTube call made.
   */
  async function requireTokenOwner(channelId: string): Promise<string> {
    if (!looksLikeDraftChannelId(channelId)) return requireLiveOwner(channelId);
    if (!(await isActiveDraft(channelId))) {
      throw new DomainError({ code: "DRAFT_CHANNEL_NOT_FOUND", message: "no active draft channel with this id", details: { channelId } });
    }
    return draftAgentUserId(channelId);
  }

  return {
    /**
     * Operator-only. Issues a token bound to `channelId` and to the Google identity that owns that
     * channel RIGHT NOW (verified live, not just by the stored `connected_user_id`). Any previous
     * token of the channel is revoked in the same transaction (one agent = one channel).
     */
    async issueToken(input: unknown): Promise<IssuedAgentToken> {
      const parsed = parseWithSchema(issueAgentTokenInputSchema, input, "issue agent token input");
      rejectTokenLikeLabel(parsed.label);
      // The embedded-id format relies on the id never containing `.` (true for every YouTube id); fail
      // closed at issue rather than mint a token that `verifyToken` would then reject on every call.
      if (!CHANNEL_ID_PATTERN.test(parsed.channelId)) {
        throw new DomainError({
          code: "validation_failed",
          message: "channelId has characters a channel token cannot carry",
          details: { channelId: parsed.channelId },
        });
      }
      const userId = await requireTokenOwner(parsed.channelId);

      const token = `${AGENT_TOKEN_PREFIX}${parsed.channelId}.${generateSecret()}`;
      const id = randomUUID();
      const label = parsed.label && parsed.label.length > 0 ? parsed.label : null;
      await deps.store.replace({ id, channelId: parsed.channelId, userId, tokenHash: hashAgentToken(token), label });
      return { tokenId: id, channelId: parsed.channelId, label, createdAt: new Date().toISOString(), token };
    },

    /**
     * Operator-only (BL-130). Registers on THIS device a token already issued on another one, so one
     * agent configuration works on every device. Same checks as issuing; the plaintext never leaves
     * this function (errors never carry it) and only its hash is stored. Like issuing, it revokes the
     * channel's previous active token here. Re-importing the active token is a no-op; a revoked token
     * is refused, never re-activated. Since BL-160 tokens and revocations also reach every device by
     * themselves (`src/lib/agent-token-sync`); import remains for a device without the shared folder.
     */
    async importToken(input: unknown): Promise<AgentTokenSummary> {
      const parsed = parseWithSchema(importAgentTokenInputSchema, input, "import agent token input");
      const token = parsed.token.trim();
      const malformed = () =>
        new DomainError({ code: "AGENT_TOKEN_IMPORT_MALFORMED", message: "this is not a channel agent token (ytom_ch_...)" });
      if (!token.startsWith(AGENT_TOKEN_PREFIX) || token.length > 200) throw malformed();
      const embedded = embeddedChannelId(token);
      if (embedded === null) {
        if (SECRET_PATTERN.test(token.slice(AGENT_TOKEN_PREFIX.length))) {
          throw new DomainError({
            code: "AGENT_TOKEN_IMPORT_LEGACY_FORMAT",
            message: "this token was issued before tokens carried their channel -- issue a new one on the source device and import that",
          });
        }
        throw malformed();
      }
      const secret = token.slice(AGENT_TOKEN_PREFIX.length + embedded.length + 1);
      if (!CHANNEL_ID_PATTERN.test(embedded) || !SECRET_PATTERN.test(secret)) throw malformed();
      if (embedded !== parsed.channelId) {
        throw new DomainError({
          code: "AGENT_TOKEN_CHANNEL_MISMATCH",
          message: "this token belongs to another channel",
          details: { channelId: parsed.channelId, tokenChannelId: embedded },
        });
      }

      rejectTokenLikeLabel(parsed.label);
      const userId = await requireTokenOwner(parsed.channelId);
      const tokenHash = hashAgentToken(token);

      // Already known here: a no-op only for the same binding. A row recorded under a Google identity
      // the channel is no longer connected with can never verify again (independent review), so
      // reporting success for it would be false -- the operator must issue a new token instead.
      const existingOutcome = (existing: (StoredAgentTokenRow & { revokedAt: Date | null }) | null): AgentTokenSummary | null => {
        if (!existing) return null;
        if (existing.revokedAt !== null) {
          throw new DomainError({
            code: "AGENT_TOKEN_IMPORT_REVOKED",
            message: "this token was revoked and cannot be used again -- issue a new one",
          });
        }
        if (existing.channelId !== parsed.channelId) {
          throw new DomainError({ code: "AGENT_TOKEN_CHANNEL_MISMATCH", message: "this token belongs to another channel" });
        }
        if (existing.userId !== userId) {
          throw new DomainError({
            code: "AGENT_TOKEN_IDENTITY_MISMATCH",
            message: "this token was registered here for a different Google account of the channel -- issue a new one",
            details: { channelId: parsed.channelId },
          });
        }
        return toSummary(existing);
      };

      const known = existingOutcome(await deps.store.findByHash(tokenHash));
      if (known) return known;
      const label = parsed.label && parsed.label.length > 0 ? parsed.label : null;
      const id = randomUUID();
      try {
        await deps.store.replace({ id, channelId: parsed.channelId, userId, tokenHash, label });
      } catch (error) {
        // A concurrent import of the same token won the UNIQUE(token_hash) race; this transaction rolled
        // back (its revoke included). Report the winner's row, never a generic failure.
        const raced = existingOutcome(await deps.store.findByHash(tokenHash));
        if (raced) return raced;
        throw error;
      }
      return { tokenId: id, channelId: parsed.channelId, label, createdAt: new Date().toISOString() };
    },

    /** Operator-only. Revokes the channel's active token; idempotent. */
    async revokeToken(input: unknown): Promise<{ revoked: number }> {
      const parsed = parseWithSchema(revokeAgentTokenInputSchema, input, "revoke agent token input");
      return { revoked: await deps.store.revokeForChannel(parsed.channelId) };
    },

    /**
     * BL-290 (PRODUCER_DRAFT_CREATE_PLAN.md D3): which channel a token hash belongs to and whether that token is still active, or null
     * for an unknown hash -- the token file writer's "is this file ours" check. Takes a hash, never a token, and answers no token,
     * hash or user.
     */
    async findChannelOfHash(tokenHash: string): Promise<{ channelId: string; active: boolean } | null> {
      if (!/^[0-9a-f]{64}$/.test(tokenHash)) return null;
      const row = await deps.store.findByHash(tokenHash);
      return row ? { channelId: row.channelId, active: row.revokedAt === null } : null;
    },

    /** Operator-only listing -- metadata only, never the token or its hash. */
    async listActiveTokens(): Promise<AgentTokenSummary[]> {
      return (await deps.store.listActive()).map(toSummary);
    },

    /**
     * Verifies a presented token. Returns the binding, or throws `AGENT_TOKEN_INVALID` for a
     * missing, malformed, unknown, or revoked token -- deliberately one indistinguishable error.
     */
    async verifyToken(token: string | null | undefined): Promise<AgentTokenBinding> {
      const invalid = () => new DomainError({ code: "AGENT_TOKEN_INVALID", message: "agent token is missing, unknown, or revoked" });
      if (typeof token !== "string" || !token.startsWith(AGENT_TOKEN_PREFIX) || token.length > 200) {
        throw invalid();
      }
      const row = await deps.store.findActiveByHash(hashAgentToken(token));
      if (!row) throw invalid();
      // BL-130, defense in depth (AC-TI-09): a token that names a channel is valid only for that
      // channel's row. A legacy token (no embedded channel) is verified exactly as before.
      const embedded = embeddedChannelId(token);
      if (embedded !== null && embedded !== row.channelId) throw invalid();
      // Review round 2: a token is only as valid as the channel connection it was issued for. A
      // channel disconnected (or reconnected under another Google identity) since issue invalidates
      // it immediately -- checked on every verification, including MCP's per-call re-verification.
      // BL-287 stage 2 (ADR 0079 §3): a draft token is valid only while its draft is active here, and only for the draft's own agent
      // user -- never through a channel connection (a draft has none). Deleted or bound: refused from the next call on.
      if (looksLikeDraftChannelId(row.channelId)) {
        if (!isDraftChannelId(row.channelId) || row.userId !== draftAgentUserId(row.channelId)) throw invalid();
        if (!(await isActiveDraft(row.channelId))) throw invalid();
        return { tokenId: row.id, channelId: row.channelId, userId: row.userId };
      }
      if ((await deps.getChannelConnectedUserId(row.channelId)) !== row.userId) throw invalid();
      return { tokenId: row.id, channelId: row.channelId, userId: row.userId };
    },
  };
}

export type AgentTokenServices = ReturnType<typeof createAgentTokenServices>;
