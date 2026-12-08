import assert from "node:assert/strict";
import { symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { hashReviewFile } from "@/lib/review-items";
import { CH, OTHER, harness, producer } from "@/test-support/voice-castings-harness";
import { DomainError } from "./contracts";
import { createVoiceCastingsService, ownerSurface, producerSurface } from "./services";

// BL-296 (docs/roadmap/plans/VOICE_CASTING_REVIEW_PLAN.md §4, AC-VC-01..10, 16). Expected values come from the plan (written from the
// owner-approved requirement), never from the implementation: 2-4 variants, mp3 / wav / m4a / aac with an audio stream of 1-300 s,
// pick exactly one (comment optional) or return (comment required), the earliest owner answer counts.
// The harness (`src/test-support/voice-castings-harness.ts`): real files, the real shared file rule and hash, ffprobe as a port.

async function codeOf(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof DomainError) return error.code;
    throw error;
  }
  throw new Error("expected a refusal");
}

async function threeVariants(h: Awaited<ReturnType<typeof harness>>) {
  await h.put("08 Voices/PLAYER-A/a.mp3", "AUDIO 14.5");
  await h.put("08 Voices/PLAYER-A/b.wav", "AUDIO 15");
  await h.put("08 Voices/PLAYER-A/c.m4a", "AUDIO 13.25");
  return {
    channelId: CH,
    character: "PLAYER-A",
    testText: "Respawn in three…\nTwo…",
    note: "the boy is 12",
    variants: [
      { audioPath: "08 Voices/PLAYER-A/a.mp3", label: "Nova" },
      { audioPath: "08 Voices/PLAYER-A/b.wav", note: "warmer" },
      { audioPath: "08 Voices/PLAYER-A/c.m4a", text: "Respawn in three… two… one!" },
    ],
  };
}

test("AC-VC-01: three audio variants in the channel folder become one pending casting, variants v1..v3 pinned by size, SHA-256 and duration", async () => {
  const h = await harness();
  const input = await threeVariants(h);
  const { casting, replayed } = await h.service.submit(input, producer);
  assert.equal(replayed, false);
  assert.equal(casting.status, "pending");
  assert.equal(casting.character, "PLAYER-A");
  assert.equal(casting.round, 1);
  assert.equal(casting.testText, "Respawn in three…\nTwo…");
  assert.equal(casting.note, "the boy is 12");
  assert.deepEqual(
    casting.variants.map((v) => [v.variantId, v.letter, v.audioPath, v.label, v.text, v.note, v.durationSeconds, v.sizeBytes]),
    [
      ["v1", "A", "08 Voices/PLAYER-A/a.mp3", "Nova", null, null, 14.5, "AUDIO 14.5".length],
      ["v2", "B", "08 Voices/PLAYER-A/b.wav", null, null, "warmer", 15, "AUDIO 15".length],
      ["v3", "C", "08 Voices/PLAYER-A/c.m4a", null, "Respawn in three… two… one!", null, 13.25, "AUDIO 13.25".length],
    ]
  );
  assert.equal(casting.variants[0].sha256, await hashReviewFile(path.join(h.channelDir, "08 Voices/PLAYER-A/a.mp3")));
  assert.equal(casting.pickedVariantId, null);
  assert.ok(!JSON.stringify(casting).includes(h.root), "no absolute path in the answer");
  assert.equal(Object.keys(h.castings).length, 1);
  // The Producer reads it back by list and get.
  assert.deepEqual((await h.service.list({ channelId: CH })).pending, 1);
  assert.equal((await h.service.get({ channelId: CH, castingId: casting.castingId })).casting.castingId, casting.castingId);
});

test("AC-VC-01: an .aac variant is accepted; the extension check is case-insensitive", async () => {
  const h = await harness();
  await h.put("08 Voices/x/one.AAC", "AUDIO 10");
  await h.put("08 Voices/x/two.MP3", "AUDIO 30");
  const { casting } = await h.service.submit({ channelId: CH, character: "Мия", variants: [{ audioPath: "08 Voices/x/one.AAC" }, { audioPath: "08 Voices/x/two.MP3" }] }, producer);
  assert.equal(casting.variants.length, 2);
  assert.equal(casting.testText, null);
});

test("AC-VC-02: one variant or five are refused; the same file twice is voice_casting_variant_duplicate; nothing is stored", async () => {
  const h = await harness();
  // Distinct bytes per file (review fix 4 refuses two variants with the same audio).
  for (const n of ["1", "2", "3", "4", "5"]) await h.put(`08 Voices/v${n}.mp3`, `AUDIO 1${n}`);
  const variants = (n: number) => Array.from({ length: n }, (_, i) => ({ audioPath: `08 Voices/v${i + 1}.mp3` }));
  assert.equal(await codeOf(() => h.service.submit({ channelId: CH, character: "A", variants: variants(1) }, producer)), "validation_failed");
  assert.equal(await codeOf(() => h.service.submit({ channelId: CH, character: "A", variants: variants(5) }, producer)), "validation_failed");
  assert.equal(await codeOf(() => h.service.submit({ channelId: CH, character: "A", variants: [{ audioPath: "08 Voices/v1.mp3" }, { audioPath: "08 Voices/v1.mp3" }] }, producer)), "voice_casting_variant_duplicate");
  assert.equal(Object.keys(h.castings).length, 0);
  // Four is the spare and is accepted.
  assert.equal((await h.service.submit({ channelId: CH, character: "A", variants: variants(4) }, producer)).casting.variants.length, 4);
});

test("AC-VC-02: a submit carrying a status, a pick or an unknown field is refused (strict input)", async () => {
  const h = await harness();
  const input = await threeVariants(h);
  for (const extra of [{ status: "picked" }, { pickedVariantId: "v1" }, { decision: "picked" }]) {
    assert.equal(await codeOf(() => h.service.submit({ ...input, ...extra }, producer)), "validation_failed");
  }
  assert.equal(Object.keys(h.castings).length, 0);
});

test("AC-VC-03: another extension, no audio stream, an unreadable file, a duration outside 1-300 s, an empty file -> voice_casting_not_audio with details.variant", async () => {
  const h = await harness();
  await h.put("08 Voices/ok.mp3", "AUDIO 12");
  await h.put("08 Voices/clip.mp4", "AUDIO 12");
  await h.put("08 Voices/video.m4a", "VIDEO 12");
  await h.put("08 Voices/junk.wav", "not audio at all");
  await h.put("08 Voices/short.mp3", "AUDIO 0.5");
  await h.put("08 Voices/long.mp3", "AUDIO 301");
  await h.put("08 Voices/empty.mp3", "");
  for (const bad of ["clip.mp4", "video.m4a", "junk.wav", "short.mp3", "long.mp3", "empty.mp3"]) {
    try {
      await h.service.submit({ channelId: CH, character: "A", variants: [{ audioPath: "08 Voices/ok.mp3" }, { audioPath: `08 Voices/${bad}` }] }, producer);
      assert.fail(`${bad} accepted`);
    } catch (error) {
      assert.ok(error instanceof DomainError, bad);
      assert.equal(error.code, "voice_casting_not_audio", bad);
      assert.equal((error.details as { variant: string }).variant, "B", bad);
    }
  }
  // The bounds themselves are allowed.
  await h.put("08 Voices/one.mp3", "AUDIO 1");
  await h.put("08 Voices/max.mp3", "AUDIO 300");
  assert.equal((await h.service.submit({ channelId: CH, character: "A", variants: [{ audioPath: "08 Voices/one.mp3" }, { audioPath: "08 Voices/max.mp3" }] }, producer)).casting.status, "pending");
  assert.equal(Object.keys(h.castings).length, 1);
});

test("AC-VC-03: no ffprobe on this computer refuses the submit (fail closed), nothing stored", async () => {
  const h = await harness({
    probe: async () => {
      throw new DomainError({ code: "voice_casting_probe_unavailable", message: "no ffprobe", details: {} });
    },
  });
  const input = await threeVariants(h);
  assert.equal(await codeOf(() => h.service.submit(input, producer)), "voice_casting_probe_unavailable");
  assert.equal(Object.keys(h.castings).length, 0);
});

test("AC-VC-04: a missing file, '..', an absolute path, a symlink out of the folder, another channel's folder -> voice_casting_file_unavailable; nothing stored", async () => {
  const h = await harness();
  await h.put("08 Voices/ok.mp3", "AUDIO 12");
  await h.put("theirs.mp3", "AUDIO 12", h.otherDir);
  await writeFile(path.join(h.root, "outside.mp3"), "AUDIO 12");
  await symlink(path.join(h.root, "outside.mp3"), path.join(h.channelDir, "08 Voices", "link.mp3"));
  await symlink(path.join(h.otherDir, "theirs.mp3"), path.join(h.channelDir, "08 Voices", "theirs-link.mp3"));
  const bad = ["08 Voices/missing.mp3", "../outside.mp3", "../06 Other/theirs.mp3", path.join(h.root, "outside.mp3"), "08 Voices/link.mp3", "08 Voices/theirs-link.mp3"];
  for (const audioPath of bad) {
    try {
      await h.service.submit({ channelId: CH, character: "A", variants: [{ audioPath: "08 Voices/ok.mp3" }, { audioPath }] }, producer);
      assert.fail(`${audioPath} accepted`);
    } catch (error) {
      assert.ok(error instanceof DomainError, audioPath);
      assert.equal(error.code, "voice_casting_file_unavailable", audioPath);
      const details = error.details as { variant: string; reason: string };
      assert.equal(details.variant, "B", audioPath);
      assert.equal(typeof details.reason, "string");
    }
  }
  assert.equal(Object.keys(h.castings).length, 0);
});

test("AC-VC-05: a channel neither connected nor an active draft is CHANNEL_NOT_ACTIVE; no folder here is voice_casting_workspace_unavailable", async () => {
  const h = await harness({ connected: [OTHER] });
  const input = await threeVariants(h);
  assert.equal(await codeOf(() => h.service.submit(input, producer)), "CHANNEL_NOT_ACTIVE");
  assert.equal(await codeOf(() => h.service.list({ channelId: CH })), "CHANNEL_NOT_ACTIVE");
  const noFolder = await harness({ workspace: false });
  assert.equal(await codeOf(async () => noFolder.service.submit(await threeVariants(noFolder), producer)), "voice_casting_workspace_unavailable");
  assert.equal(Object.keys(h.castings).length + Object.keys(noFolder.castings).length, 0);
});

test("AC-VC-05: a casting of another channel is voice_casting_not_found for get, withdraw, the owner's answer and the audio", async () => {
  const h = await harness();
  const { casting } = await h.service.submit(await threeVariants(h), producer);
  const ref = { channelId: OTHER, castingId: casting.castingId };
  assert.equal(await codeOf(() => h.service.get(ref)), "voice_casting_not_found");
  assert.equal(await codeOf(() => h.service.withdraw(ref)), "voice_casting_not_found");
  assert.equal(await codeOf(() => h.service.decide(OTHER, casting.castingId, { action: "pick", variantId: "v1" }, "owner")), "voice_casting_not_found");
  assert.equal(await codeOf(() => h.service.audioFile(OTHER, casting.castingId, "v1")), "voice_casting_not_found");
  assert.deepEqual((await h.service.list({ channelId: OTHER })).castings, []);
  assert.equal(Object.keys(h.decisions).length, 0);
});

test("AC-VC-06: a requestId retry answers the stored casting (replayed); the same id for another request is a conflict", async () => {
  const h = await harness();
  const input = { ...(await threeVariants(h)), requestId: "cast-player-a-1" };
  const first = await h.service.submit(input, producer);
  const again = await h.service.submit(input, producer);
  assert.equal(again.replayed, true);
  assert.equal(again.casting.castingId, first.casting.castingId);
  assert.equal(await codeOf(() => h.service.submit({ ...input, note: "another note" }, producer)), "voice_casting_request_conflict");
  assert.equal(Object.keys(h.castings).length, 1);
});

test("AC-VC-06: a second pending casting of the same character (trimmed, any case) is voice_casting_duplicate; after an answer a new round is v2", async () => {
  const h = await harness();
  const input = await threeVariants(h);
  const { casting } = await h.service.submit(input, producer);
  assert.equal(await codeOf(() => h.service.submit({ ...input, character: "  player-a " }, producer)), "voice_casting_duplicate");
  await h.service.decide(CH, casting.castingId, { action: "return", comment: "все слишком взрослые" }, "owner");
  const second = await h.service.submit(input, producer);
  assert.equal(second.casting.round, 2);
  assert.equal((await h.service.get({ channelId: CH, castingId: casting.castingId })).casting.round, 1);
});

test("AC-VC-07: withdraw takes a pending casting back; an answered or withdrawn one is voice_casting_not_pending", async () => {
  const h = await harness();
  const { casting } = await h.service.submit(await threeVariants(h), producer);
  const { casting: withdrawn } = await h.service.withdraw({ channelId: CH, castingId: casting.castingId });
  assert.equal(withdrawn.status, "withdrawn");
  assert.equal(withdrawn.comment, null);
  assert.equal(await codeOf(() => h.service.withdraw({ channelId: CH, castingId: casting.castingId })), "voice_casting_not_pending");
  assert.equal(await codeOf(() => h.service.decide(CH, casting.castingId, { action: "pick", variantId: "v1" }, "owner")), "voice_casting_not_pending");
  assert.equal(h.audits.length, 0, "a withdrawal is the Producer's, not an owner answer");
  const second = await h.service.submit(await threeVariants(h), producer);
  await h.service.decide(CH, second.casting.castingId, { action: "pick", variantId: "v2" }, "owner");
  assert.equal(await codeOf(() => h.service.withdraw({ channelId: CH, castingId: second.casting.castingId })), "voice_casting_not_pending");
});

test("AC-VC-08: the owner picks exactly one variant (comment optional): status picked, pickedVariantId, audited, the Producer nudged", async () => {
  const h = await harness();
  const { casting } = await h.service.submit(await threeVariants(h), producer);
  const { casting: picked } = await h.service.decide(CH, casting.castingId, { action: "pick", variantId: "v2", comment: "  чуть медленнее в конце  " }, "owner-1");
  assert.equal(picked.status, "picked");
  assert.equal(picked.pickedVariantId, "v2");
  assert.equal(picked.comment, "чуть медленнее в конце");
  assert.equal(Object.values(h.decisions).length, 1);
  assert.equal(h.audits.length, 1);
  assert.equal(h.audits[0].detail.event, "voice_casting.picked");
  assert.equal(h.audits[0].detail.variantId, "v2");
  assert.equal(h.audits[0].detail.audioPath, "08 Voices/PLAYER-A/b.wav");
  assert.equal(h.audits[0].detail.by, "owner-1");
  assert.equal(h.nudges(), 1);
  // A plain pick has no comment.
  const h2 = await harness();
  const c2 = await h2.service.submit(await threeVariants(h2), producer);
  assert.equal((await h2.service.decide(CH, c2.casting.castingId, { action: "pick", variantId: "v1" }, "owner")).casting.comment, null);
  // A second answer is refused.
  assert.equal(await codeOf(() => h.service.decide(CH, casting.castingId, { action: "return", comment: "нет" }, "owner")), "voice_casting_not_pending");
});

test("AC-VC-08: a pick without a variant or of an unknown one is refused; the picked file must be the submitted one on this computer", async () => {
  const h = await harness();
  const { casting } = await h.service.submit(await threeVariants(h), producer);
  const decide = (input: unknown) => h.service.decide(CH, casting.castingId, input, "owner");
  assert.equal(await codeOf(() => decide({ action: "pick" })), "validation_failed");
  assert.equal(await codeOf(() => decide({ action: "pick", variantId: "v4" })), "voice_casting_variant_not_found");
  assert.equal(await codeOf(() => decide({ action: "pick", variantId: "../x" })), "validation_failed");
  await h.put("08 Voices/PLAYER-A/a.mp3", "AUDIO 99.9"); // replaced with other bytes
  assert.equal(await codeOf(() => decide({ action: "pick", variantId: "v1" })), "voice_casting_file_changed");
  await h.put("08 Voices/PLAYER-A/c.m4a", "AUDIO 13.26"); // same size, other bytes
  assert.equal(await codeOf(() => decide({ action: "pick", variantId: "v3" })), "voice_casting_file_changed");
  const { rm } = await import("node:fs/promises");
  await rm(path.join(h.channelDir, "08 Voices/PLAYER-A/b.wav"));
  assert.equal(await codeOf(() => decide({ action: "pick", variantId: "v2" })), "voice_casting_file_missing");
  assert.equal(Object.keys(h.decisions).length, 0);
  assert.equal(h.audits.length, 0);
  // The owner's list shows each variant's file state while the casting waits.
  const listed = (await h.service.ownerList(CH)).castings[0];
  assert.deepEqual(listed.variants.map((v) => v.file), ["changed", "missing", "changed"]);
});

test("AC-VC-09: a return needs a comment (none, empty, only spaces refused), carries no variantId, and needs no file here", async () => {
  const h = await harness();
  const { casting } = await h.service.submit(await threeVariants(h), producer);
  const decide = (input: unknown) => h.service.decide(CH, casting.castingId, input, "owner");
  assert.equal(await codeOf(() => decide({ action: "return" })), "validation_failed");
  assert.equal(await codeOf(() => decide({ action: "return", comment: "" })), "validation_failed");
  assert.equal(await codeOf(() => decide({ action: "return", comment: "   \n " })), "validation_failed");
  assert.equal(await codeOf(() => decide({ action: "return", comment: "нет", variantId: "v1" })), "validation_failed");
  assert.equal(await codeOf(() => decide({ action: "approve" })), "validation_failed");
  const { rm } = await import("node:fs/promises");
  await rm(path.join(h.channelDir, "08 Voices/PLAYER-A"), { recursive: true });
  const { casting: returned } = await decide({ action: "return", comment: "Голос моложе и с хрипотцой" });
  assert.equal(returned.status, "returned");
  assert.equal(returned.pickedVariantId, null);
  assert.equal(returned.comment, "Голос моложе и с хрипотцой");
  assert.equal(h.audits[0].detail.event, "voice_casting.returned");
});

test("AC-VC-10: two computers answering offline -- the earliest owner answer counts, the later is kept and does not; a withdrawal counts only without one", async () => {
  const h = await harness();
  const { casting } = await h.service.submit(await threeVariants(h), producer);
  const base = { castingId: casting.castingId, by: "owner" as const, device: "Windows" };
  h.decisions.late = { ...base, id: "late", kind: "picked", variantId: "v1", comment: null, at: "2026-12-08T12:00:00.000Z" };
  h.decisions.early = { ...base, id: "early", kind: "returned", variantId: null, comment: "нет", at: "2026-12-08T11:00:00.000Z" };
  h.decisions.wd = { ...base, id: "wd", by: "producer", kind: "withdrawn", variantId: null, comment: null, at: "2026-12-08T10:30:00.000Z" };
  const view = (await h.service.get({ channelId: CH, castingId: casting.castingId })).casting;
  assert.equal(view.status, "returned");
  assert.equal(view.decisionId, "early");
  assert.equal(view.pickedVariantId, null);
  assert.equal(view.decidedOn, "Windows");
});

test("AC-VC-08/14: the owner's list checks files only while a casting waits; the badge count reads the document only", async () => {
  const h = await harness();
  const first = await h.service.submit(await threeVariants(h), producer);
  await h.put("08 Voices/B/1.mp3", "AUDIO 11");
  await h.put("08 Voices/B/2.mp3", "AUDIO 12");
  await h.service.submit({ channelId: CH, character: "PLAYER-B", variants: [{ audioPath: "08 Voices/B/1.mp3" }, { audioPath: "08 Voices/B/2.mp3" }] }, producer);
  await h.service.decide(CH, first.casting.castingId, { action: "pick", variantId: "v3" }, "owner");
  const { castings, waiting } = await h.service.ownerList(CH);
  assert.equal(waiting, 1);
  assert.deepEqual(castings.map((c) => [c.character, c.status]), [["PLAYER-B", "pending"], ["PLAYER-A", "picked"]]);
  assert.deepEqual(castings[0].variants.map((v) => v.file), ["ok", "ok"]);
  assert.deepEqual(castings[1].variants.map((v) => v.file), [null, null, null]);
  assert.deepEqual(await h.service.ownerWaiting(CH), { waiting: 1 });
});

test("AC-VC-14: a variant's audio is served from this computer's copy with its browser type; null when not here; an unknown variant is refused", async () => {
  const h = await harness();
  const { casting } = await h.service.submit(await threeVariants(h), producer);
  const a = await h.service.audioFile(CH, casting.castingId, "v1");
  assert.equal(a?.type, "audio/mpeg");
  assert.equal(a?.path, path.join(h.channelDir, "08 Voices/PLAYER-A/a.mp3"));
  assert.equal((await h.service.audioFile(CH, casting.castingId, "v2"))?.type, "audio/wav");
  assert.equal((await h.service.audioFile(CH, casting.castingId, "v3"))?.type, "audio/mp4");
  assert.equal(await codeOf(() => h.service.audioFile(CH, casting.castingId, "v9")), "voice_casting_variant_not_found");
  const { rm } = await import("node:fs/promises");
  await rm(path.join(h.channelDir, "08 Voices/PLAYER-A/a.mp3"));
  assert.equal(await h.service.audioFile(CH, casting.castingId, "v1"), null);
});

test("review lesson (BL-295 fix 2): a failing audit or nudge after the answer is stored does not fail the answer; it is logged", async () => {
  const h = await harness();
  const { casting } = await h.service.submit(await threeVariants(h), producer);
  h.ports.audit = async () => {
    throw new Error("audit db locked");
  };
  h.ports.notifyOwnerDecision = () => {
    throw new Error("nudge failed");
  };
  const service = createVoiceCastingsService(h.ports);
  const { casting: picked } = await service.decide(CH, casting.castingId, { action: "pick", variantId: "v1" }, "owner");
  assert.equal(picked.status, "picked");
  assert.deepEqual(h.logged, ["voice_casting.audit_failed", "voice_casting.notify_failed"]);
  assert.equal(await codeOf(() => service.decide(CH, casting.castingId, { action: "pick", variantId: "v2" }, "owner")), "voice_casting_not_pending");
});

test("the Producer's surface has no decision; the owner's has no submit (two separately built surfaces)", async () => {
  const h = await harness();
  assert.deepEqual(Object.keys(producerSurface(h.service)).sort(), ["get", "list", "submit", "withdraw"]);
  assert.deepEqual(Object.keys(ownerSurface(h.service)).sort(), ["audioFile", "decide", "ownerList", "ownerWaiting"]);
});

test("review fix 4: two variants with the same bytes (a copy, or the same file under a case-changed path) are voice_casting_variant_duplicate", async () => {
  const h = await harness();
  await h.put("08 Voices/a.mp3", "AUDIO 12");
  await h.put("08 Voices/copy-of-a.mp3", "AUDIO 12");
  await h.put("08 Voices/b.mp3", "AUDIO 13");
  try {
    await h.service.submit({ channelId: CH, character: "A", variants: [{ audioPath: "08 Voices/a.mp3" }, { audioPath: "08 Voices/b.mp3" }, { audioPath: "08 Voices/copy-of-a.mp3" }] }, producer);
    assert.fail("accepted");
  } catch (error) {
    assert.ok(error instanceof DomainError);
    assert.equal(error.code, "voice_casting_variant_duplicate");
    assert.deepEqual([(error.details as { variant: string }).variant, (error.details as { sameAs: string }).sameAs], ["C", "A"]);
  }
  // On a case-insensitive disk (macOS) "A.MP3" and "a.mp3" are one file: the same bytes, refused the same way.
  const { stat } = await import("node:fs/promises");
  const caseInsensitive = await stat(path.join(h.channelDir, "08 Voices", "A.MP3")).then(() => true, () => false);
  if (caseInsensitive) {
    assert.equal(await codeOf(() => h.service.submit({ channelId: CH, character: "A", variants: [{ audioPath: "08 Voices/a.mp3" }, { audioPath: "08 Voices/A.MP3" }] }, producer)), "voice_casting_variant_duplicate");
  }
  assert.equal(Object.keys(h.castings).length, 0);
});

test("review fix 3: the files are probed and hashed before the lock; under it an unchanged file is not probed again; a replay does no file work", async () => {
  const h = await harness();
  let locked = false;
  const probes: boolean[] = [];
  const probe = h.ports.probeAudio;
  h.ports.probeAudio = async (p) => (probes.push(locked), probe(p));
  h.ports.withLock = async (fn) => {
    locked = true;
    try {
      return await fn();
    } finally {
      locked = false;
    }
  };
  const service = createVoiceCastingsService(h.ports);
  const input = { ...(await threeVariants(h)), requestId: "r-1" };
  await service.submit(input, producer);
  assert.deepEqual(probes, [false, false, false], "three probes, all before the lock");
  probes.length = 0;
  assert.equal((await service.submit(input, producer)).replayed, true);
  assert.deepEqual(probes, [], "a replay probes nothing");
});

test("review fix 3: a file replaced between the check before the lock and the lock is pinned as it is under the lock", async () => {
  const h = await harness();
  const input = await threeVariants(h);
  const withLock = h.ports.withLock;
  h.ports.withLock = async (fn) => {
    await h.put("08 Voices/PLAYER-A/b.wav", "AUDIO 16.5");
    return withLock(fn);
  };
  const { casting } = await createVoiceCastingsService(h.ports).submit(input, producer);
  assert.equal(casting.variants[1].durationSeconds, 16.5);
  assert.equal(casting.variants[1].sha256, await hashReviewFile(path.join(h.channelDir, "08 Voices/PLAYER-A/b.wav")));
});

// -- BL-297 (EPISODE_PAGE_PLAN.md AC-EP-07/08): the episode a casting belongs to ---------------------------------------------------------

test("AC-EP-07/08: a casting's optional episodeId is stored and returned; a bad id is refused; a requestId replay compares it", async () => {
  const h = await harness();
  const input = await threeVariants(h);
  assert.equal(await codeOf(() => h.service.submit({ ...input, episodeId: "EP 01" }, producer)), "validation_failed");
  assert.equal(await codeOf(() => h.service.submit({ ...input, episodeId: "x".repeat(41) }, producer)), "validation_failed");
  assert.equal(Object.keys(h.castings).length, 0);
  const { casting } = await h.service.submit({ ...input, episodeId: "EP-01", requestId: "rq-ep" }, producer);
  assert.equal(casting.episodeId, "EP-01");
  assert.equal((await h.service.get({ channelId: CH, castingId: casting.castingId })).casting.episodeId, "EP-01");
  assert.equal((await h.service.submit({ ...input, episodeId: "EP-01", requestId: "rq-ep" }, producer)).replayed, true);
  assert.equal(await codeOf(() => h.service.submit({ ...input, episodeId: "EP-02", requestId: "rq-ep" }, producer)), "voice_casting_request_conflict");
  assert.equal(await codeOf(() => h.service.submit({ ...input, requestId: "rq-ep" }, producer)), "voice_casting_request_conflict");
});
