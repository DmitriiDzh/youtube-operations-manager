import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { hashReviewFile, resolveReviewFile } from "@/lib/review-items";
import { createVoiceCastingsService } from "@/lib/voice-castings";
import type { AudioProbe, VoiceCastingDecision, VoiceCastingRecord, VoiceCastingsPorts } from "@/lib/voice-castings";

// BL-296: the test harness of the voice-castings service -- real files in a temporary YouTube root (`05 Respawn` is the channel's
// folder, `06 Other` another channel's), the real shared file rule and hash, an in-memory store. ffprobe is the port: a file whose
// text is `AUDIO <seconds>` has an audio stream of that length, `VIDEO <seconds>` has only video, anything else is unreadable.

export const CH = "UC_respawn_channel_00001";
export const OTHER = "UC_other_channel_0000002";

export async function fakeProbe(absolutePath: string): Promise<AudioProbe | null> {
  const text = (await readFile(absolutePath, "utf8")).trim();
  const m = /^(AUDIO|VIDEO) ([0-9.]+)$/.exec(text);
  if (!m) return null;
  return { hasAudio: m[1] === "AUDIO", durationSeconds: Number(m[2]) };
}

export async function harness(options: { connected?: string[]; workspace?: boolean; probe?: VoiceCastingsPorts["probeAudio"] } = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "voice-castings-")));
  const channelDir = path.join(root, "05 Respawn");
  const otherDir = path.join(root, "06 Other");
  await mkdir(path.join(channelDir, "08 Voices"), { recursive: true });
  await mkdir(otherDir, { recursive: true });
  const castings: Record<string, VoiceCastingRecord> = {};
  const decisions: Record<string, VoiceCastingDecision> = {};
  const audits: Array<{ channelId: string; castingId: string; detail: Record<string, unknown> }> = [];
  const logged: string[] = [];
  let nudges = 0;
  let seq = 0;
  let clock = Date.parse("2026-12-08T10:00:00.000Z");
  const connected = new Set(options.connected ?? [CH, OTHER]);
  const ports: VoiceCastingsPorts = {
    store: {
      read: async () => ({ castings: structuredClone(castings), decisions: structuredClone(decisions) }),
      addCasting: async (_ch, c) => void (castings[c.castingId] = structuredClone(c)),
      addDecision: async (_ch, d) => void (decisions[d.id] = structuredClone(d)),
    },
    isChannelConnected: async (id) => connected.has(id),
    workspace: async (id) => (options.workspace === false ? null : id === CH ? channelDir : id === OTHER ? otherDir : null),
    resolveFile: resolveReviewFile,
    probeAudio: options.probe ?? fakeProbe,
    hashFile: hashReviewFile,
    assertDeviceAvailable: async () => undefined,
    deviceLabel: async () => "Mac",
    now: () => new Date((clock += 1000)),
    randomId: () => `r${String(++seq).padStart(4, "0")}`,
    withLock: (fn) => fn(),
    audit: async (entry) => void audits.push(entry),
    notifyOwnerDecision: () => void (nudges += 1),
    logError: (event) => void logged.push(event),
  };
  const service = createVoiceCastingsService(ports);
  const put = async (rel: string, content: string, dir = channelDir) => {
    await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await writeFile(path.join(dir, rel), content);
  };
  return { root, channelDir, otherDir, castings, decisions, audits, logged, nudges: () => nudges, ports, service, put, connected };
}

export const producer = { tokenId: "tok-producer" };
