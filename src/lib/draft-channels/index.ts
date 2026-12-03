import { hostname } from "node:os";
import { newDraftChannelId } from "@/lib/channel-identity/new-id";
import { rawSqlClient } from "@/lib/db";
import { assertDeviceAvailableForMutation } from "@/lib/device-mutation-gate";
import { createDraftChannelsRegistryCoreForProduction } from "@/lib/sync-gateway";
import { createDraftChannelsService, type DraftChannelsService } from "./services";

// BL-287 (ADR 0079): the draft-channels module of this server process, over the one registry core of the process.

function hostLabel(): string | null {
  try {
    return hostname() || null;
  } catch {
    return null;
  }
}

export function createDraftChannelsCore(): DraftChannelsService {
  return createDraftChannelsService({
    registry: createDraftChannelsRegistryCoreForProduction(),
    newId: () => newDraftChannelId(),
    now: () => new Date(),
    hostLabel,
    assertDeviceAvailable: () => assertDeviceAvailableForMutation(rawSqlClient),
  });
}

export { createDraftChannelsService, toDraftChannel } from "./services";
export type { DraftChannelsDependencies, DraftChannelsRegistryPort, DraftChannelsService } from "./services";
export * from "./contracts";
