import assert from "node:assert/strict";
import test from "node:test";

import { createFactoryMediaDeps } from "./factory-media-deps";

// Requirement (owner OK TG 4017, 2026-12-26): a start without a RunPod network volume is refused with its own code, the
// reason and the hint. A start with a templateId used to reach the template check first (S3) and answer
// media_generation_not_configured; the volume is checked before it. The test process's isolated database has no volume
// id set, so the answer is "not_set" -- decided locally, with no RunPod call.
test("startSession with a templateId and no network volume id answers media_no_network_volume with reason and hint, not media_generation_not_configured", async () => {
  const deps = createFactoryMediaDeps();
  const error = await deps!.startSession({ channelId: "UC_unknown", templateId: "some-template" } as never).then(
    () => null,
    (e: unknown) => e as { code?: string; message?: string; details?: { reason?: string; hint?: string } },
  );
  assert.equal(error?.code, "media_no_network_volume", String(error?.message));
  assert.equal(error?.details?.reason, "not_set");
  assert.match(error?.details?.hint ?? "", /RunPod console/);
});
