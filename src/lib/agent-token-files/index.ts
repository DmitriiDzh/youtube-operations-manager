import { homedir } from "node:os";
import { nodeTokenFileFsOps } from "./adapters/fs";
import type { AgentTokenFiles } from "./contracts";
import { createAgentTokenFiles, tokenDirOf } from "./services";

// BL-290 (PRODUCER_DRAFT_CREATE_PLAN.md D3, D13): the token files of this server process's user. `homedir()` is read only here.

export function createAgentTokenFilesCore(home: string = homedir()): AgentTokenFiles {
  return createAgentTokenFiles({
    tokenDir: tokenDirOf(home),
    fs: nodeTokenFileFsOps,
    getuid: () => (typeof process.getuid === "function" ? process.getuid() : null),
  });
}

export { nodeTokenFileFsOps } from "./adapters/fs";
export { createAgentTokenFiles, tokenDirOf, tokenFileNameProblem } from "./services";
export type { AgentTokenFilesDependencies } from "./services";
export * from "./contracts";
