import {
  DomainError,
  isDomainError,
  parseWithSchema,
  formatZodError,
  type DomainErrorCode,
  type DomainErrorShape,
} from "@/lib/shared-domain";

export type { DomainErrorCode, DomainErrorShape };
export { DomainError, isDomainError, parseWithSchema, formatZodError };

/**
 * Phase 12 (`docs/roadmap/plans/PHASE_12_PLAN.md` slice 12.1) -- channel tokens. A token IS an
 * agent's identity and its channel binding at once (owner decision: one agent = one channel). The
 * operator issues it in Settings -> Channels; the agent presents it as a Bearer credential on the
 * app's MCP endpoint (docs/decisions/0013-in-app-http-mcp-transport.md). Only its SHA-256 hash is stored.
 */

/** Recognizable prefix so a leaked token is identifiable in a secret scanner / config review. */
export const AGENT_TOKEN_PREFIX = "ytom_ch_";

/**
 * BL-290 (PRODUCER_DRAFT_CREATE_PLAN.md D8, ADR 0079 Amendment 1): the label of a draft key the Producer's path issued (create or
 * rotate). It says who issued that key row, not who created the draft. Settings' key field shows it as «выпущен Продюсером».
 */
export const PRODUCER_DRAFT_KEY_LABEL = "Producer";

/** What a verified token grants: the bound channel and the Google identity recorded at issue. */
export type AgentTokenBinding = {
  tokenId: string;
  channelId: string;
  userId: string;
};

/** Operator-facing metadata -- never the token or its hash. */
export type AgentTokenSummary = {
  tokenId: string;
  channelId: string;
  label: string | null;
  createdAt: string;
};

export type IssuedAgentToken = AgentTokenSummary & {
  /** Plaintext, returned exactly once at issue time and never retrievable again. */
  token: string;
};
