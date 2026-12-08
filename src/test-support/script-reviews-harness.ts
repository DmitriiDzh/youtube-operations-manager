import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { hashReviewFile, locateReviewFile } from "@/lib/review-items";
import { readImageInfo } from "@/lib/media-preview";
import { createScriptReviewCopies, createScriptReviewsService } from "@/lib/script-reviews";
import type { ScriptReviewDecision, ScriptReviewRecord, ScriptReviewsPorts, ScriptReviewsSnapshot } from "@/lib/script-reviews";

// BL-295: the test harness of the script-reviews service -- real files in a temporary YouTube root (the channel's folder `05 Respawn`
// and a sibling channel `06 Other`), the real shared file rule, header probe, hash and copy writer; an in-memory store and draft table.

/** A PNG of `side` x `side` pixels (one grey colour), so the real header probe reads a real image. */
export function png(side: number, shade = 0x80): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const b of bytes) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header[8] = 8;
  header[9] = 0;
  const rows = Buffer.alloc(side * (side + 1), shade);
  for (let y = 0; y < side; y += 1) rows[y * (side + 1)] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

export const CH = "UC_respawn_channel_00001";
export const OTHER = "UC_other_channel_0000002";
export const SHOTS_DIR = "10 Episodes/EP-01/shots";
export const CARDS = "99 Data Exchange/To Producer/ep01-shot-cards.json";

export const cardOf = (shot: string, extra: Record<string, unknown> = {}) => ({
  shot,
  scene: shot.split(".")[0],
  imagePath: `${SHOTS_DIR}/${shot}.png`,
  start: "0:02",
  seconds: 1.5,
  approx: false,
  note: `${shot} note`,
  ...extra,
});

export async function harness(options: { connected?: string[]; workspaces?: Record<string, string | null> } = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "script-reviews-")));
  const ws = path.join(root, "05 Respawn");
  const other = path.join(root, "06 Other");
  await mkdir(path.join(ws, SHOTS_DIR), { recursive: true });
  await mkdir(path.join(ws, "99 Data Exchange", "To Producer"), { recursive: true });
  await mkdir(path.join(other, SHOTS_DIR), { recursive: true });
  const snapshots = new Map<string, ScriptReviewsSnapshot>();
  const snap = (channelId: string) => {
    if (!snapshots.has(channelId)) snapshots.set(channelId, { reviews: {}, decisions: {} });
    return snapshots.get(channelId) as ScriptReviewsSnapshot;
  };
  const draftRows = new Map<string, { shotId: string; verdict: string; comment: string | null; updatedAt: Date }>();
  const dkey = (c: string, r: string, s: string) => `${c}|${r}|${s}`;
  const audits: Array<{ channelId: string; reviewId: string; detail: Record<string, unknown> }> = [];
  const logged: Array<{ event: string; context?: Record<string, unknown> }> = [];
  let notified = 0;
  let clock = Date.parse("2026-12-08T10:00:00.000Z");
  let counter = 0;
  let paused = false;
  const connected = new Set(options.connected ?? [CH, OTHER]);
  const workspaces: Record<string, string | null> = options.workspaces ?? { [CH]: ws, [OTHER]: other };
  let queue: Promise<unknown> = Promise.resolve();
  const ports: ScriptReviewsPorts = {
    store: {
      read: async (channelId) => JSON.parse(JSON.stringify(snap(channelId))) as ScriptReviewsSnapshot,
      addReview: async (channelId, review: ScriptReviewRecord) => void (snap(channelId).reviews[review.reviewId] = JSON.parse(JSON.stringify(review))),
      addDecision: async (channelId, decision: ScriptReviewDecision) => void (snap(channelId).decisions[decision.id] = JSON.parse(JSON.stringify(decision))),
    },
    drafts: {
      list: async (c, r) => [...draftRows.entries()].filter(([k]) => k.startsWith(`${c}|${r}|`)).map(([, v]) => ({ ...v })),
      write: async (c, r, marks, at) => {
        for (const m of marks) {
          if (m.verdict === null) draftRows.delete(dkey(c, r, m.shotId));
          else draftRows.set(dkey(c, r, m.shotId), { shotId: m.shotId, verdict: m.verdict, comment: m.comment, updatedAt: at });
        }
        for (const [k, v] of draftRows) if (k.startsWith(`${c}|${r}|`)) v.updatedAt = at;
      },
      removeShots: async (c, r, ids) => ids.forEach((id) => draftRows.delete(dkey(c, r, id))),
      // As the database: only rows of reviews not kept AND untouched since `untouchedSince` (strictly older) go.
      prune: async (c, keep, untouchedSince) => {
        for (const [k, v] of [...draftRows.entries()]) {
          if (k.startsWith(`${c}|`) && !keep.includes(k.split("|")[1]) && v.updatedAt.getTime() < ((untouchedSince as Date | undefined)?.getTime() ?? Number.POSITIVE_INFINITY)) draftRows.delete(k);
        }
      },
    },
    isChannelConnected: async (channelId) => connected.has(channelId),
    workspace: async (channelId) => workspaces[channelId] ?? null,
    locateFile: locateReviewFile,
    readFile: async (p) => new Uint8Array(await readFile(p)),
    probeImage: readImageInfo,
    hashFile: hashReviewFile,
    copies: createScriptReviewCopies(),
    assertDeviceAvailable: async () => {
      if (paused) throw Object.assign(new Error("paused"), { name: "DomainError", code: "operation_lock_held" });
    },
    deviceLabel: async () => "Mac",
    now: () => new Date(clock),
    randomId: () => `id${String(++counter).padStart(4, "0")}`,
    withLock<T>(fn: () => Promise<T>): Promise<T> {
      const run = queue.then(fn, fn);
      queue = run.catch(() => undefined);
      return run;
    },
    audit: async (entry) => void audits.push(entry),
    notifyOwnerDecision: () => void notified++,
    logger: { error: (payload) => void logged.push(payload) },
  };
  const service = createScriptReviewsService(ports);
  return {
    root,
    ws,
    other,
    service,
    ports,
    audits,
    logged,
    snap,
    draftRows,
    notified: () => notified,
    tick: (ms = 1000) => void (clock += ms),
    pause: (value: boolean) => void (paused = value),
    /** Writes the frames (PNG) of the given shots and the cards file. */
    async writeEpisode(cards: Array<Record<string, unknown>>, file = CARDS, frames = true) {
      if (frames) for (const c of cards) await writeFile(path.join(ws, c.imagePath as string), png(32));
      await writeFile(path.join(ws, file), JSON.stringify(cards));
    },
  };
}

export async function codeOf(promise: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof promise === "function" ? promise() : promise);
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  return "resolved";
}
