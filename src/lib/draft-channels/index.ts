import { hostname } from "node:os";
import { newDraftChannelId } from "@/lib/channel-identity/new-id";
import { createBootstrapConfigStore } from "@/lib/bootstrap-config";
import { appDataPaths, getOpenDraftChannel, rawSqlClient, setOpenDraftChannel } from "@/lib/db";
import { assertDeviceAvailableForMutation } from "@/lib/device-mutation-gate";
import { createDraftChannelsRegistryCoreForProduction } from "@/lib/sync-gateway";
import { createDraftChannelsService, type DraftChannelsService } from "./services";
import { getActiveDraftChannel } from "./active";
import { createOpenDraftService, type OpenDraftService } from "./open-draft";

// BL-287 (ADR 0079): the draft-channels module of this server process, over the one registry core of the process.

/** This computer's host name as a draft's `createdOn` records it (display only), or null. */
export function draftChannelHostLabel(): string | null {
  try {
    return hostname() || null;
  } catch {
    return null;
  }
}

/**
 * BL-290 review: this computer's stable device id -- the bootstrap config's `deviceId`, read the same way `channel-workspaces` reads it
 * (never created here) -- or null. A draft's `createdOnDevice`, and `draft-channel-provisioning`'s "made on this computer" check.
 */
export async function readThisDeviceId(): Promise<string | null> {
  try {
    return (await createBootstrapConfigStore(appDataPaths.bootstrapConfigPath).read())?.deviceId || null;
  } catch {
    return null;
  }
}

export function createDraftChannelsCore(): DraftChannelsService {
  return createDraftChannelsService({
    registry: createDraftChannelsRegistryCoreForProduction(),
    newId: () => newDraftChannelId(),
    now: () => new Date(),
    hostLabel: draftChannelHostLabel,
    deviceId: readThisDeviceId,
    assertDeviceAvailable: () => assertDeviceAvailableForMutation(rawSqlClient),
  });
}

/** BL-287 stage 3: the owner's open draft in the Web UI (the `users.open_draft_id` overlay). */
export function createOpenDraftCore(): OpenDraftService {
  return createOpenDraftService({ getActiveDraft: getActiveDraftChannel, getOpenDraft: getOpenDraftChannel, setOpenDraft: setOpenDraftChannel });
}

export { createOpenDraftService } from "./open-draft";
export type { OpenDraftChannel, OpenDraftDependencies, OpenDraftService } from "./open-draft";
export { createDraftChannelsService, toDraftChannel } from "./services";
export type { DraftChannelsDependencies, DraftChannelsRegistryPort, DraftChannelsService } from "./services";
export * from "./contracts";
