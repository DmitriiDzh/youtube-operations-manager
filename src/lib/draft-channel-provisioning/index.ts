// BL-290 (PRODUCER_DRAFT_CREATE_PLAN.md D13): the orchestrator and its ports. The production wiring (the cores of `draft-channels`,
// `channel-workspaces`, `agent-tokens` and `agent-token-files`, the device gate, `processProvisioningLock()`) is added with the
// Producer tools (plan stage 2), in `producer-mcp-endpoint/session-deps.ts`.

export { createDraftChannelProvisioningService, createProvisioningLock, processProvisioningLock } from "./services";
export type { DraftChannelProvisioningService } from "./services";
export * from "./contracts";
