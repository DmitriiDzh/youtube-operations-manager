export { DomainError, isDomainError } from "@/lib/shared-domain";
export type { RoleTokenBinding as GamedesignTokenBinding, RoleTokenSummary as GamedesignTokenSummary, IssuedRoleToken as IssuedGamedesignToken } from "@/lib/role-agent-tokens";

/**
 * BL-300 (ADR 0083; owner TG 5919) -- the GameDesign agent role's own token. Like the Producer's it is bound to NO channel and NO
 * Google identity; it is presented as a Bearer credential on the GameDesign MCP endpoint only (`/api/mcp/gamedesign`), whose only
 * tools make and hand over ElevenLabs sound effects. Only its SHA-256 hash is stored.
 */

/** Distinct from `ytom_ch_`, `ytom_fo_` and `ytom_pr_`, so each endpoint rejects the others' tokens by prefix before any lookup. */
export const GAMEDESIGN_AGENT_TOKEN_PREFIX = "ytom_gd_";
