import assert from "node:assert/strict";
import test from "node:test";

import type { RunpodNetworkVolume } from "@/lib/media-gateway";

import { isDomainError } from "./contracts";
import { NO_NETWORK_VOLUME_HINT, noNetworkVolumeAfterFailure, requireNetworkVolume, resolveNetworkVolume } from "./network-volume";
import { createRuntimeServices } from "./runtimes";

// Requirement (owner OK TG 4017 on the Operator's analysis TG 4016, 2026-12-26): the RunPod network volume is deleted and
// a new one is created later. "No volume" is an expected state: none set, or RunPod's 404 for the set id. A network failure
// is NOT "no volume". No real RunPod call: every source below is a fake.

const volume: RunpodNetworkVolume = { id: "vol-new", name: "models", dataCenterId: "EU-RO-1", sizeGb: 40, usedSizeGb: null, createdAt: null };

function source(opts: { volumeId: string | null; answer: "exists" | "404" | "network" }) {
  const calls: string[] = [];
  return {
    calls,
    getSettings: async () => ({ networkVolumeId: opts.volumeId, activeRuntimeId: null }),
    resolveRunpodClient: async () => ({
      async getNetworkVolume(id: string): Promise<RunpodNetworkVolume | null> {
        calls.push(`getNetworkVolume:${id}`);
        if (opts.answer === "network") throw new Error("fetch failed: ECONNREFUSED");
        return opts.answer === "404" ? null : { ...volume, id };
      },
    }),
  };
}

test("no volume id set: the state is no_network_volume/not_set, informational, with the hint, and RunPod is not called", async () => {
  const s = source({ volumeId: null, answer: "exists" });
  const state = await resolveNetworkVolume(s);
  assert.equal(state.state, "no_network_volume");
  if (state.state !== "no_network_volume") return;
  assert.equal(state.reason, "not_set");
  assert.equal(state.volumeId, null);
  assert.equal(state.severity, "info");
  assert.match(state.hint, /RunPod console/);
  assert.match(state.hint, /Settings/);
  assert.deepEqual(s.calls, []);
});

test("volume id set but RunPod answers 404 (deleted in the console): no_network_volume/not_found naming the id", async () => {
  const s = source({ volumeId: "likj1mmbg2", answer: "404" });
  const state = await resolveNetworkVolume(s);
  assert.deepEqual(
    { state: state.state, reason: "reason" in state ? state.reason : null, volumeId: "volumeId" in state ? state.volumeId : null },
    { state: "no_network_volume", reason: "not_found", volumeId: "likj1mmbg2" }
  );
  assert.deepEqual(s.calls, ["getNetworkVolume:likj1mmbg2"]);
});

test("a network error is not 'no volume': it is thrown as itself", async () => {
  await assert.rejects(resolveNetworkVolume(source({ volumeId: "likj1mmbg2", answer: "network" })), /ECONNREFUSED/);
  await assert.rejects(requireNetworkVolume(source({ volumeId: "likj1mmbg2", answer: "network" })), (e: unknown) => !isDomainError(e) || e.code !== "media_no_network_volume");
  // After a failed S3 listing, an unreachable RunPod does not turn the failure into the no-volume state either.
  assert.equal(await noNetworkVolumeAfterFailure(source({ volumeId: "likj1mmbg2", answer: "network" })), null);
});

test("no cache: the stored id switches from a deleted volume (404) to a new one (exists); the next call reads the new id", async () => {
  const calls: string[] = [];
  let storedId: string | null = "vol-old";
  const s = {
    getSettings: async () => ({ networkVolumeId: storedId, activeRuntimeId: null }),
    resolveRunpodClient: async () => ({
      async getNetworkVolume(id: string): Promise<RunpodNetworkVolume | null> {
        calls.push(`getNetworkVolume:${id}`);
        return id === "vol-old" ? null : { ...volume, id };
      },
    }),
  };
  const before = await resolveNetworkVolume(s);
  assert.deepEqual({ state: before.state, reason: "reason" in before ? before.reason : null }, { state: "no_network_volume", reason: "not_found" });
  storedId = "vol-new";
  const after = await resolveNetworkVolume(s);
  assert.equal(after.state, "ok");
  assert.equal((await requireNetworkVolume(s)).id, "vol-new");
  assert.deepEqual(calls, ["getNetworkVolume:vol-old", "getNetworkVolume:vol-new", "getNetworkVolume:vol-new"]);
  assert.equal(await noNetworkVolumeAfterFailure(s), null); // the volume exists: the S3 failure was something else
});

test("the hint also tells to check which RunPod account the API key belongs to", () => {
  assert.match(NO_NETWORK_VOLUME_HINT, /which RunPod account the API key belongs to/);
});

test("requireNetworkVolume refuses without a volume with media_no_network_volume, the reason and the hint", async () => {
  for (const [volumeId, reason] of [[null, "not_set"], ["likj1mmbg2", "not_found"]] as const) {
    await assert.rejects(requireNetworkVolume(source({ volumeId, answer: "404" })), (e: unknown) => {
      assert.ok(isDomainError(e));
      assert.equal(e.code, "media_no_network_volume");
      assert.deepEqual(e.details, { reason, volumeId, hint: NO_NETWORK_VOLUME_HINT });
      assert.match(e.message, /RunPod console/);
      return true;
    });
  }
});

function runtimesWith(s3: () => Promise<unknown>, s: ReturnType<typeof source>) {
  return createRuntimeServices({ s3, getSettings: s.getSettings, volumeSource: s } as unknown as Parameters<typeof createRuntimeServices>[0]);
}

test("list_runtimes without a volume: an empty list with the informational state, not an error", async () => {
  const s3Fails = async () => ({ listFolders: async () => { throw new Error("RunPod S3 request failed: HTTP 404 NoSuchBucket"); } });
  const notFound = await runtimesWith(s3Fails, source({ volumeId: "likj1mmbg2", answer: "404" })).listRuntimes();
  assert.deepEqual(notFound.runtimes, []);
  assert.equal(notFound.volume?.state, "no_network_volume");
  assert.equal(notFound.volume?.reason, "not_found");
  const notSet = await runtimesWith(async () => { throw new Error("S3 access is not available: datacenter or network volume is not set yet."); }, source({ volumeId: null, answer: "exists" })).listRuntimes();
  assert.equal(notSet.volume?.reason, "not_set");
});

test("list_runtimes: an S3 failure while the volume exists, or RunPod unreachable, stays an error", async () => {
  const s3Fails = async () => ({ listFolders: async () => { throw new Error("RunPod S3 request failed: HTTP 503"); } });
  await assert.rejects(runtimesWith(s3Fails, source({ volumeId: "vol-new", answer: "exists" })).listRuntimes(), /HTTP 503/);
  await assert.rejects(runtimesWith(s3Fails, source({ volumeId: "likj1mmbg2", answer: "network" })).listRuntimes(), /HTTP 503/);
});
