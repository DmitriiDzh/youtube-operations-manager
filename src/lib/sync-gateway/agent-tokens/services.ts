import { AGENT_TOKENS_REPORT_VERSION, agentTokensReportSchema, countUnknownRoleTokens, type AgentTokensReport } from "./contracts";
import { createPerDeviceReportCore, type PerDeviceReportStore } from "../per-device-report";

export type AgentTokensReportStore = PerDeviceReportStore;

export type AgentTokensShareDeps = {
  store: AgentTokensReportStore;
  ownDeviceId(): Promise<string>;
  clock?: { now(): Date };
};

/**
 * BL-160: the agent tokens report -- the shared per-device report mechanics (`../per-device-report`) with this family's schema. A
 * peer's report is never forgotten: it stays true while its device is quiet, and a revocation in it must still reach a device that
 * comes back after weeks (independent review, BL-160 round 1).
 */
export function createAgentTokensShareCore(deps: AgentTokensShareDeps) {
  const core = createPerDeviceReportCore<AgentTokensReport>({
    schema: agentTokensReportSchema,
    label: "agent tokens report",
    currentVersion: AGENT_TOKENS_REPORT_VERSION,
    ...deps,
    forgetAfterMs: null,
  });
  // BL-300 (ADR 0083 §5): one log line per peer report version that had entries left out (the same report is pulled every cycle).
  const loggedVersion = new Map<string, string>();
  return {
    ...core,
    /**
     * The shared merge, plus how many of the peer's entries were left out as tokens of a role this version does not know (a newer
     * peer's). The stored report no longer has them, so they are counted -- and logged -- here, where the report is applied.
     */
    async mergeIncoming(bytes: Uint8Array, fileDeviceId?: string): Promise<{ accepted: boolean; leftOutUnknownRoleTokens: number }> {
      const result = await core.mergeIncoming(bytes, fileDeviceId);
      if (!result.accepted) return { ...result, leftOutUnknownRoleTokens: 0 };
      let raw: unknown;
      try {
        raw = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        raw = null;
      }
      const leftOut = countUnknownRoleTokens(raw);
      if (leftOut > 0) {
        const report = raw as { deviceId?: unknown; updatedAt?: unknown };
        if (loggedVersion.get(String(report.deviceId)) !== String(report.updatedAt)) {
          loggedVersion.set(String(report.deviceId), String(report.updatedAt));
          console.warn(`[agent-tokens] ${leftOut} token(s) of a role this version does not know left out of ${String(report.deviceId)}'s report (a newer version there); its other tokens and revocations count`);
        }
      }
      return { ...result, leftOutUnknownRoleTokens: leftOut };
    },
  };
}

export type AgentTokensShareCore = ReturnType<typeof createAgentTokensShareCore>;
