import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createBootstrapConfigStore } from "@/lib/bootstrap-config";
import { listChannelConnections } from "@/lib/channel-fanout";
import { createCrossPostingCore } from "@/lib/cross-posting";
import { appDataPaths, getGatewayTrafficLast24h, replaceDraftChannelRows, setChannelWorkspacePath } from "@/lib/db";
import { createLiveStreamsRunner } from "@/lib/live-streams/runner";
import { autoUploadChannels } from "@/lib/publishing";
import { createAutoPrivateUpload, type AutoUploadDeps } from "@/lib/publishing/auto-upload";
import { createPlanSchedule, type PlanScheduleDeps } from "@/lib/publishing/plan-schedule";
import { checkStaticCall, pinnedTool, VIDIQ_ALLOWED_TOOLS } from "@/lib/vidiq-gateway/contract";

// BL-287 stage 4b (DRAFT_CHANNEL_PLAN.md §4.2 "unverified at stage 0" / §7.5; AC-DC-14, 15, 16, 18, 20; RISK-166): the server ticks and
// the background paths never act for a draft. Expected answers written by hand from the plan, negatives only: with an active draft that
// has a workspace folder on this computer, every enumerator a tick walks leaves it out (drafts are never in `channels`), and the ticks
// that would act on YouTube skip a draft id even if one ever reached them -- nothing is scanned, queued, dated, started or read.

const DRAFT = "ytmdraft-TicksTicksTicksTicksTi";
const DRAFT_USER = `ytmdraft-user:${DRAFT}`;

function draftRow(id: string, title: string) {
  return { id, title, createdAt: "2026-12-03T00:00:00.000Z", createdVia: "web_ui", createdOn: null, researchTopicId: null, titleUpdatedAt: null, deletedAt: null, boundChannelId: null, boundAt: null };
}

let prepared: Promise<void> | null = null;
function prepare(): Promise<void> {
  prepared ??= (async () => {
    await replaceDraftChannelRows([draftRow(DRAFT, "Respawn")]);
    const folder = await realpath(await mkdtemp(path.join(tmpdir(), "draft-ticks-")));
    const { deviceId } = await createBootstrapConfigStore(appDataPaths.bootstrapConfigPath).ensureExists();
    await setChannelWorkspacePath(deviceId, DRAFT, folder);
  })();
  return prepared;
}

/** Deps whose named members are given; any other member records its name and answers `fallback`. */
function recording<T extends object>(given: Partial<T>, reached: string[], fallback: unknown = undefined): T {
  return new Proxy(given as T, {
    get: (target, prop) =>
      prop in target
        ? (target as Record<string | symbol, unknown>)[prop]
        : async () => {
            reached.push(String(prop));
            return fallback;
          },
  });
}

// -- Enumerators the ticks walk ---------------------------------------------------------------------------------------------------

test("AC-DC-14: the analytics, reach, evening and BL-284 research collections' channel list never holds a draft", async () => {
  await prepare();
  assert.equal((await listChannelConnections()).some((c) => c.channelId === DRAFT), false);
});

test("AC-DC-15: the automatic upload's channel list never holds a draft", async () => {
  await prepare();
  assert.equal((await autoUploadChannels()).some((c) => c.channelId === DRAFT), false);
});

test("AC-DC-20: cross-posting refuses to connect a social account for a draft (no account, so no post job can exist); none is listed", async () => {
  await prepare();
  const core = createCrossPostingCore();
  await assert.rejects(core.startConnect({ channelId: DRAFT }, "http://localhost:3000/api/social/meta/callback"), (e: unknown) => (e as { code?: string }).code === "not_found");
  assert.deepEqual(await core.listAccounts(DRAFT), []);
});

test("AC-DC-14: vidIQ refuses a draft id in any channel argument before anything is sent or charged", () => {
  const withChannel = VIDIQ_ALLOWED_TOOLS.filter((tool) => Object.keys(pinnedTool(tool).inputSchema.properties ?? {}).includes("channelId"));
  assert.ok(withChannel.length > 0, "some vidIQ tool takes a channelId");
  for (const tool of withChannel) assert.throws(() => checkStaticCall(tool, { channelId: DRAFT }), (e: unknown) => /canonical|channelId/i.test(`${(e as { code?: string }).code} ${(e as Error).message}`), tool);
});

// -- The ticks that act on YouTube skip a draft id ----------------------------------------------------------------------------------

test("AC-DC-15: the automatic upload tick never scans or queues a draft, even if the list named one", async () => {
  const reached: string[] = [];
  const auto = createAutoPrivateUpload(
    recording<AutoUploadDeps>(
      {
        enabled: async () => true,
        channels: async () => [{ channelId: DRAFT, userId: DRAFT_USER }],
        logWaiting: async () => {},
        saveWaiting: async () => {},
        logMismatch: async () => {},
        waiting: new Map(),
        hashCache: new Map(),
        loggedMismatches: new Set(),
      } as Partial<AutoUploadDeps>,
      reached
    )
  );
  const result = await auto.tick();
  assert.deepEqual(result.queued, []);
  for (const member of ["scan", "queue", "videoFile", "hashFile", "triedHashes", "liveVideos", "peerUploads", "slotDecisions"]) assert.equal(reached.includes(member), false, member);
});

test("AC-DC-16: the plan-schedule pass never reads or dates a draft's row on YouTube, even if one existed", async () => {
  const reached: string[] = [];
  const row = { channelId: DRAFT, slotId: "L", videoId: "dQw4w9WgXcQ", status: "done", publishAt: null } as unknown as Awaited<ReturnType<PlanScheduleDeps["rows"]>>[number];
  const schedule = createPlanSchedule(
    recording<PlanScheduleDeps>(
      {
        rows: async () => [row],
        liveWritesEnabled: async () => true,
        dataReadsEnabled: async () => true,
        clock: { now: () => new Date("2026-12-03T12:00:00.000Z") },
        nextQuotaReset: (now: Date) => now,
      },
      reached,
      new Map()
    )
  );
  assert.deepEqual(await schedule.tick(), { changed: 0 });
  for (const member of ["slotDecisions", "read", "write", "update", "audit", "removedVideoIds"]) assert.equal(reached.includes(member), false, member);
});

test("AC-DC-18: the live-streams tick never starts, adopts, stops or checks an encoder for a draft, even if a stream named one", async () => {
  const reached: string[] = [];
  const runner = createLiveStreamsRunner({
    settings: async () => ({ enabled: true, host: { ok: true } }) as Awaited<ReturnType<Parameters<typeof createLiveStreamsRunner>[0]["settings"]>>,
    listStreams: async () => [
      { channelId: DRAFT, intent: "on" },
      { channelId: DRAFT.toUpperCase(), intent: "off" },
    ],
    supervisor: recording<Parameters<typeof createLiveStreamsRunner>[0]["supervisor"]>({}, reached, null),
    event: async (channelId, kind) => void reached.push(`event:${channelId}:${kind}`),
    now: () => Date.parse("2026-12-03T12:00:00.000Z"),
  });
  await runner.tick();
  assert.deepEqual(reached, []);
});

// -- CLI: no CLI path takes a draft past the one write guard -------------------------------------------------------------------------

test("CLI: every CLI command that can write to YouTube goes through the write guard (assertWriteChannel refuses a draft first)", async () => {
  const before = JSON.stringify(await getGatewayTrafficLast24h());
  // The CLI's YouTube commands (video metadata apply, the publishing G1 probe) reach YouTube only through modules pinned by
  // channel-identity/writers-guarded.test.ts (each calls assertWriteChannel, whose first statement refuses a draft: AC-DC-10); the
  // CLI has no channel loop of its own except the G1 probe, which walks listChannelConnections (above: never a draft).
  const g1 = await readFile(path.join(process.cwd(), "src/cli/publishing-g1.ts"), "utf8");
  assert.match(g1, /listChannelConnections/);
  assert.doesNotMatch(g1, /listActiveDraftChannels|withActiveDraftIds|draft-channels/);
  const metadata = await readFile(path.join(process.cwd(), "src/cli/video-metadata.ts"), "utf8");
  assert.doesNotMatch(metadata, /listActiveDraftChannels|withActiveDraftIds|draft-channels/);
  assert.equal(JSON.stringify(await getGatewayTrafficLast24h()), before);
});
