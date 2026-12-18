import assert from "node:assert/strict";
import test from "node:test";
import { agentTokensReportSchema, countUnknownRoleTokens } from "./contracts";

// BL-300 (ADR 0083 §5), from the requirement: a peer's report naming a role this version does not know (a newer peer) must not cost
// this device the rest of that report -- only that entry is left out. A malformed entry of a known role still refuses the report.

const token = (overrides: Record<string, unknown>) => ({
  hash: "a".repeat(64),
  role: "producer",
  channelId: null,
  userId: null,
  label: null,
  createdAt: "2026-12-18T10:00:00.000Z",
  revokedAt: null,
  ...overrides,
});
const report = (tokens: unknown[]) => ({ format: "ytm-agent-tokens", version: 1, deviceId: "mac-2", updatedAt: "2026-12-18T10:00:00.000Z", tokens });

test("BL-300: a GameDesign token is a role token like the Producer's (no channel, no account)", () => {
  assert.equal(agentTokensReportSchema.safeParse(report([token({ role: "gamedesign", hash: "b".repeat(64) })])).success, true);
  assert.equal(agentTokensReportSchema.safeParse(report([token({ role: "gamedesign", channelId: "UC1", userId: "u1" })])).success, false);
});

test("BL-300: a token of an unknown (newer) role is left out; the peer's other tokens and revocations still count", () => {
  const parsed = agentTokensReportSchema.safeParse(
    report([token({ role: "storyteller", hash: "c".repeat(64) }), token({ revokedAt: "2026-12-18T11:00:00.000Z" })])
  );
  assert.equal(parsed.success, true);
  assert.deepEqual(parsed.success && parsed.data.tokens.map((entry) => [entry.role, entry.revokedAt]), [["producer", "2026-12-18T11:00:00.000Z"]]);
});

test("BL-300: a malformed entry -- a bad hash, a role that is not a string, a missing role -- still refuses the whole report", () => {
  for (const bad of [token({ hash: "nothex" }), token({ role: 7 }), token({ role: undefined })]) {
    assert.equal(agentTokensReportSchema.safeParse(report([bad, token({ hash: "d".repeat(64) })])).success, false, JSON.stringify(bad));
  }
});

test("BL-300: only a well-formed role name counts as an unknown role -- 'Producer', 'producer ', '', a 33-character or a digit-first role refuses the report", () => {
  for (const role of ["Producer", "producer ", "", "a".repeat(33), "9role", "story-teller"]) {
    assert.equal(agentTokensReportSchema.safeParse(report([token({ role, hash: "c".repeat(64) }), token({ hash: "d".repeat(64) })])).success, false, JSON.stringify(role));
  }
  // The longest well-formed name (32 characters) is a newer role: left out, the rest counts.
  const parsed = agentTokensReportSchema.safeParse(report([token({ role: `z${"a".repeat(30)}9`, hash: "c".repeat(64) }), token({ hash: "d".repeat(64) })]));
  assert.equal(parsed.success, true);
  assert.deepEqual(parsed.success && parsed.data.tokens.map((entry) => entry.hash), ["d".repeat(64)]);
});

test("BL-300: the 50,000-entry bound holds before anything is left out -- 50,001 unknown-role entries refuse the report", () => {
  const many = Array.from({ length: 50_001 }, (_, i) => token({ role: "storyteller", hash: i.toString(16).padStart(64, "0") }));
  assert.equal(agentTokensReportSchema.safeParse(report(many)).success, false);
  assert.equal(countUnknownRoleTokens(report(many)), 0);
  assert.equal(agentTokensReportSchema.safeParse(report(many.slice(0, 50_000))).success, true);
});

test("BL-300: the count of left-out entries is only the well-formed unknown roles", () => {
  assert.equal(countUnknownRoleTokens(report([token({ role: "storyteller" }), token({ role: "narrator_2" }), token({}), token({ role: "Producer" })])), 2);
  assert.equal(countUnknownRoleTokens(report([token({})])), 0);
  assert.equal(countUnknownRoleTokens(null), 0);
});
