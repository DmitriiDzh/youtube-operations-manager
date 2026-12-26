import type { RunpodNetworkVolume } from "@/lib/media-gateway";

import { DomainError, type MediaNoNetworkVolume } from "./contracts";

/**
 * "No RunPod network volume" (owner, 2026-12-26, the Operator's request on TG 4016/4017): the owner deleted the volume
 * that held the models and creates a new, task-sized one in the RunPod console when GPU work comes back. Until then the
 * volume is an EXPECTED absence: the storage, model and runtime reads answer with this informational state instead of an
 * error, and a session start is refused with the reason and the hint, before any session row or pod exists.
 *
 * The one resolver every media surface uses (§D). RunPod's `GET /network-volumes/{id}` is the only discriminator: its 404
 * (`getNetworkVolume` → null) means "the volume is gone"; any other failure (network, 5xx, a rejected key) is thrown as it
 * is, so "RunPod cannot be reached" is never reported as "there is no volume". Nothing is cached: a new id set in Settings
 * is read on the next call. The stored id is never cleared here (it is account-bound and shared across devices, BL-150).
 */
export const NO_NETWORK_VOLUME_HINT = "Create a network volume in the RunPod console, then choose it (or enter its id) in Settings → Servers → Setup → Network volume. Or check which RunPod account the API key belongs to.";

export type NetworkVolumeState = { state: "ok"; volume: RunpodNetworkVolume } | MediaNoNetworkVolume;

type VolumeSource = {
  getSettings(): Promise<{ networkVolumeId: string | null }>;
  resolveRunpodClient(): Promise<{ getNetworkVolume(id: string): Promise<RunpodNetworkVolume | null> }>;
};

export function noNetworkVolume(reason: MediaNoNetworkVolume["reason"], volumeId: string | null): MediaNoNetworkVolume {
  const message = reason === "not_set" ? "No RunPod network volume is set." : `The RunPod network volume ${volumeId} does not exist on this account (deleted or never created).`;
  return { state: "no_network_volume", reason, volumeId, severity: "info", message, hint: NO_NETWORK_VOLUME_HINT };
}

/** Not set → no RunPod call; set → one `getNetworkVolume` read (404 = gone). Network/auth errors propagate unchanged. */
export async function resolveNetworkVolume(source: VolumeSource): Promise<NetworkVolumeState> {
  const { networkVolumeId } = await source.getSettings();
  if (!networkVolumeId) return noNetworkVolume("not_set", null);
  const volume = await (await source.resolveRunpodClient()).getNetworkVolume(networkVolumeId);
  return volume ? { state: "ok", volume } : noNetworkVolume("not_found", networkVolumeId);
}

/** The refusal a session start gives without a volume: its own code, the reason, the id and the hint. */
export function noNetworkVolumeError(state: MediaNoNetworkVolume): DomainError {
  return new DomainError({
    code: "media_no_network_volume",
    message: `${state.message} A GPU session needs one. ${state.hint}`,
    details: { reason: state.reason, volumeId: state.volumeId, hint: state.hint },
  });
}

/** Throws `media_no_network_volume` when the volume is not set or RunPod answers 404 for it; returns the volume otherwise. */
export async function requireNetworkVolume(source: VolumeSource): Promise<RunpodNetworkVolume> {
  const state = await resolveNetworkVolume(source);
  if (state.state !== "ok") throw noNetworkVolumeError(state);
  return state.volume;
}

/**
 * For the reads that go over S3 only (model and runtime lists): after their S3 call failed, tells whether the failure is
 * the missing volume (→ the state) or something else (→ null: the caller rethrows its original error). A failure of this
 * check itself (RunPod unreachable) is also "something else".
 */
export async function noNetworkVolumeAfterFailure(source: VolumeSource): Promise<MediaNoNetworkVolume | null> {
  const state = await resolveNetworkVolume(source).catch(() => null);
  return state && state.state !== "ok" ? state : null;
}
