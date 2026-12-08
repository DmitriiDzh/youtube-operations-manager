import assert from "node:assert/strict";
import { mkdir, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createInboxWriter, createReviewNotify, isDirectory, sweepInboxTemp, type ReviewLedgerEntry } from "@/lib/review-notify";
import type { VoiceCastingsSnapshot } from "@/lib/sync-gateway";
import { CH, harness, producer } from "@/test-support/voice-castings-harness";
import { voiceNoticesOf } from "./review-notify";

// BL-296 (VOICE_CASTING_REVIEW_PLAN.md AC-VC-11; ADR 0066): each owner answer on a voice casting writes ONE file
// `REVIEW-DECISION-voice-<castingId>-<decisionId>.md` into the Producer's Inbox naming the character, the status, the picked variant
// (letter, id, label, path, SHA-256), every variant and the comment verbatim. The chain is real from the owner's answer to the file on
// disk (the voice-castings service on real files, the composition's mapper, the review-notify writer with its real Inbox writer); only
// the synced document is in memory. The Producer's withdrawal writes none.

const CHANNEL = { channelId: CH, name: "Respawn" };

async function writeInbox(root: string, snapshot: () => VoiceCastingsSnapshot) {
  const inbox = path.join(root, "00 YT Producer", "Inbox");
  await mkdir(inbox, { recursive: true });
  const ledger = new Map<string, ReviewLedgerEntry>();
  const settings = { value: JSON.stringify({ enabled: true, inboxPath: inbox }) as string | null, state: null as string | null };
  const notify = createReviewNotify({
    decisionSources: [{ name: "voice castings", list: async (since) => voiceNoticesOf(CHANNEL, snapshot(), Date.parse(since)) }],
    planSources: [],
    settings: { read: async () => settings.value, write: async (json) => void (settings.value = json) },
    state: { read: async () => settings.state, write: async (json) => void (settings.state = json) },
    ledger: { has: async (keys) => new Set(keys.filter((k) => ledger.has(k))), record: async (entries) => entries.forEach((e) => ledger.set(e.key, e)), prune: async () => undefined },
    inbox: { defaultPath: async () => inbox, producerFolderExists: async () => true, isDirectory, writeOnce: createInboxWriter(), sweepTemp: sweepInboxTemp },
    platform: () => "darwin",
    now: () => new Date("2026-12-08T12:00:00.000Z"),
    log: () => undefined,
  });
  return { inbox, tick: () => notify.tick() };
}

test("AC-VC-11: a pick writes ONE Inbox file naming the character, the picked variant (letter, id, label, path, SHA-256), all variants and the comment", async () => {
  const h = await harness();
  await h.put("08 Voices/PLAYER-A/nova.mp3", "AUDIO 14.5");
  await h.put("08 Voices/PLAYER-A/onyx.wav", "AUDIO 15");
  const { casting } = await h.service.submit(
    { channelId: CH, character: "PLAYER-A", note: "the boy is 12", variants: [{ audioPath: "08 Voices/PLAYER-A/nova.mp3", label: "Nova" }, { audioPath: "08 Voices/PLAYER-A/onyx.wav", label: "Onyx" }] },
    producer
  );
  const { casting: picked } = await h.service.decide(CH, casting.castingId, { action: "pick", variantId: "v2", comment: "Onyx, но на полтона выше.\nИ без эха." }, "owner");
  const out = await writeInbox(h.root, () => ({ castings: h.castings, decisions: h.decisions }));
  await out.tick();
  const files = await readdir(out.inbox);
  assert.deepEqual(files, [`REVIEW-DECISION-voice-${casting.castingId}-${picked.decisionId}.md`]);
  const text = await readFile(path.join(out.inbox, files[0]), "utf8");
  assert.match(text, /^kind: "?voice"?$/m);
  assert.match(text, /^status: "?picked"?$/m);
  assert.match(text, /- Character: PLAYER-A/);
  assert.match(text, /- Round: v1/);
  const onyxSha = casting.variants[1].sha256;
  assert.ok(text.includes(`- Picked variant: B (v2): 08 Voices/PLAYER-A/onyx.wav -- Onyx, 15 s, sha256 ${onyxSha}`), text);
  assert.ok(text.includes("- Variant A (v1): 08 Voices/PLAYER-A/nova.mp3 -- Nova, 14.5 s"), text);
  assert.ok(text.includes("- Variant B (v2): 08 Voices/PLAYER-A/onyx.wav -- Onyx, 15 s"), text);
  assert.match(text, /Producer's note: the boy is 12/);
  assert.ok(text.includes("Onyx, но на полтона выше.\nИ без эха."), "the comment verbatim, line break kept");
  assert.ok(text.includes(`producer_voice_casting_get {"channelId":"${CH}","castingId":"${casting.castingId}"}`));
  assert.ok(text.includes("Медиа → «Кастинг»"));
});

test("AC-VC-11: a return writes its file with the comment and no picked variant; a Producer withdrawal writes none", async () => {
  const h = await harness();
  await h.put("08 Voices/A/1.mp3", "AUDIO 12");
  await h.put("08 Voices/A/2.mp3", "AUDIO 13");
  await h.put("08 Voices/B/1.mp3", "AUDIO 12");
  await h.put("08 Voices/B/2.mp3", "AUDIO 13");
  const a = (await h.service.submit({ channelId: CH, character: "PLAYER-A", variants: [{ audioPath: "08 Voices/A/1.mp3" }, { audioPath: "08 Voices/A/2.mp3" }] }, producer)).casting;
  const b = (await h.service.submit({ channelId: CH, character: "PLAYER-B", variants: [{ audioPath: "08 Voices/B/1.mp3" }, { audioPath: "08 Voices/B/2.mp3" }] }, producer)).casting;
  const returned = (await h.service.decide(CH, a.castingId, { action: "return", comment: "Оба слишком взрослые: нужен голос лет двенадцати" }, "owner")).casting;
  await h.service.withdraw({ channelId: CH, castingId: b.castingId });
  const out = await writeInbox(h.root, () => ({ castings: h.castings, decisions: h.decisions }));
  await out.tick();
  const files = await readdir(out.inbox);
  assert.deepEqual(files, [`REVIEW-DECISION-voice-${a.castingId}-${returned.decisionId}.md`]);
  const text = await readFile(path.join(out.inbox, files[0]), "utf8");
  assert.match(text, /^status: "?returned"?$/m);
  assert.ok(!text.includes("Picked variant"), text);
  assert.ok(text.includes("Оба слишком взрослые: нужен голос лет двенадцати"));
  assert.match(text, /submit a new casting of the same character/);
});

test("AC-VC-10/11: an owner answer that an earlier answer from the other computer decides says it does not count", async () => {
  const h = await harness();
  await h.put("08 Voices/A/1.mp3", "AUDIO 12");
  await h.put("08 Voices/A/2.mp3", "AUDIO 13");
  const a = (await h.service.submit({ channelId: CH, character: "PLAYER-A", variants: [{ audioPath: "08 Voices/A/1.mp3" }, { audioPath: "08 Voices/A/2.mp3" }] }, producer)).casting;
  const base = { castingId: a.castingId, by: "owner" as const };
  h.decisions.early = { ...base, id: "early", kind: "returned", variantId: null, comment: "нет", device: "Windows", at: "2026-12-08T11:00:00.000Z" };
  h.decisions.late = { ...base, id: "late", kind: "picked", variantId: "v1", comment: null, device: "Mac", at: "2026-12-08T11:30:00.000Z" };
  const notices = voiceNoticesOf(CHANNEL, { castings: h.castings, decisions: h.decisions }, Date.parse("2026-12-08T00:00:00.000Z"));
  const late = notices.find((n) => n.decisionId === "late");
  const early = notices.find((n) => n.decisionId === "early");
  assert.ok(late?.context.some((l) => l.label === "Counts" && l.value.includes("early")));
  assert.equal(early?.context.some((l) => l.label === "Counts"), false);
  // Review fix 2: the answer that does not count never tells the Producer to use its pick; it points at the deciding answer.
  const lateNext = late?.context.filter((l) => l.label === "Next").map((l) => l.value) ?? [];
  assert.equal(lateNext.length, 1);
  assert.ok(!lateNext[0].includes("use exactly the picked variant"), lateNext[0]);
  assert.ok(lateNext[0].includes("early"));
  assert.ok(early?.context.some((l) => l.label === "Next" && l.value.includes("submit a new casting")));
});
