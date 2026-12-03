import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { createChannelConnectionsCore } from "@/lib/channel-connections";
import { insertVideoEditAuditEvent } from "@/lib/db";
import { nudgeReviewNotify } from "@/lib/review-notify";
import { createPublishingPlansCoreForProduction } from "@/lib/sync-gateway";
import type { PublishingPlansPorts } from "./contracts";
import { agentSurface, createPublishingPlansService, ownerSurface, uploadSurface, type PublishingPlansAgentSurface, type PublishingPlansOwnerSurface, type PublishingPlansService, type PublishingPlansUploadSurface } from "./services";
import { isChannelAvailableHere } from "@/lib/draft-channels/active";

// BL-225 (ADR 0051): the publishing-plans module of THIS server process. The write lock is one per process (keyed on globalThis: the
// MCP routes and the Web routes are compiled separately), so it covers the agents' saves and the owner's decisions together. The
// `progress` port (stage 2: what the release packages say of a slot) is given by the caller's composition layer -- this module
// never imports `publishing` (AGENTS.md §M); without it every slot is `planned` or `vetoed`.
const LOCK_KEY = Symbol.for("ytom.publishingPlans.lock");
type GlobalWithLock = typeof globalThis & { [LOCK_KEY]?: { queue: Promise<unknown> } };

function hostLabel(): string | null {
  try {
    return hostname() || null;
  } catch {
    return null;
  }
}

function service(progress?: PublishingPlansPorts["progress"], moveYoutube?: PublishingPlansPorts["moveYoutube"]): PublishingPlansService {
  const holder = globalThis as GlobalWithLock;
  const lock = (holder[LOCK_KEY] ??= { queue: Promise.resolve() });
  return createPublishingPlansService({
    store: createPublishingPlansCoreForProduction(),
    // BL-287 stage 4 (ADR 0079 §3; owner TG 5373 «шаблон недели и план без дат на YouTube»): a connected channel or an active draft.
    isChannelConnected: (channelId) => isChannelAvailableHere(channelId, async (id) => (await createChannelConnectionsCore().listConnectedChannels()).some((c) => c.channelId === id)),
    deviceLabel: async () => hostLabel(),
    now: () => new Date(),
    randomId: () => randomUUID().replace(/-/g, "").slice(0, 16),
    withLock<T>(fn: () => Promise<T>): Promise<T> {
      const run = lock.queue.then(fn, fn);
      lock.queue = run.catch(() => undefined);
      return run;
    },
    // The owner's decisions are audited on the computer they were made on (the synced record names the device for the others).
    // BL-242: the approval stage names no week or slot (`plan:approval_stage`).
    audit: ({ channelId, weekStart, slotId, detail }) =>
      insertVideoEditAuditEvent({ channelId, videoId: weekStart && slotId ? `plan:${weekStart}:${slotId}` : String(detail.event ?? "").startsWith("publishing_plan.template") ? "plan:template" : "plan:approval_stage", eventType: "RESULT", detail }),
    ...(progress ? { progress } : {}),
    ...(moveYoutube ? { moveYoutube } : {}),
    // BL-248 (ADR 0066): the owner's slot decisions nudge the Producer's Inbox writer (review-notify).
    notifyOwnerDecision: () => nudgeReviewNotify(),
  });
}

/** The agents' surface (MCP: the Factory Operator and a channel's worker): save, get, list -- no decision. */
export function createPublishingPlansAgentCore(progress?: PublishingPlansPorts["progress"]): PublishingPlansAgentSurface {
  return agentSurface(service(progress));
}

/** The owner's surface: used only by the Web UI's publishing-plans routes (AC-WP-05 source scan). */
export function createPublishingPlansOwnerCore(progress?: PublishingPlansPorts["progress"], moveYoutube?: PublishingPlansPorts["moveYoutube"]): PublishingPlansOwnerSurface {
  return ownerSurface(service(progress, moveYoutube));
}

/**
 * BL-225 stage 3: the slots' decisions for the uploads (the composition layer gives them to publishing); read-only. BL-242 R1: with
 * the same `progress` port the screen uses, so the uploads count an approval only while it covers the slot's current package.
 */
export function createPublishingPlansUploadCore(progress?: PublishingPlansPorts["progress"]): PublishingPlansUploadSurface {
  return uploadSurface(service(progress));
}

export { createPublishingPlansService, agentSurface, ownerSurface, uploadSurface, socialSurface, producerSurface } from "./services";
import { producerSurface as producerSurfaceOf, socialSurface as socialSurfaceOf } from "./services";
export type { PublishingPlansService, PublishingPlansAgentSurface, PublishingPlansOwnerSurface, PublishingPlansUploadSurface, PublishingPlansSocialSurface, PublishingPlansProducerSurface } from "./services";
export { TEMPLATE_MATCH_RULES, WEEK_TEMPLATE_FORMAT, isMusicTemplate, matchSlots, positionsBetween, templateDayOf, templateHashOf, templateInForce, templateViewOf, utcTimeOf, validateTemplate, kindOf, fitsEntry } from "./template";
export type { MatchSlot, SlotMatch, TemplatePosition, WeekTemplateView, WeekTemplateContent } from "./template";
export type { TemplateAnswer } from "./template-services";

/** BL-267 (ADR 0073 §5): the Producer's surface (its own endpoint): plan reads, the template read and its proposal. */
export function createPublishingPlansProducerCore(progress?: PublishingPlansPorts["progress"], moveYoutube?: PublishingPlansPorts["moveYoutube"]): import("./services").PublishingPlansProducerSurface {
  return producerSurfaceOf(service(progress, moveYoutube));
}
export { contentHashOf, instantOf, isMonday, weekEndOf, addDays, planViewOf, slotViewOf, decisionStateOf, needsOwner, fingerprintOf, packageReady, lastApprovedPackageOf } from "./model";
export * from "./contracts";
export * from "./schemas";

/** BL-252 stage 2: the slots as cross-posting reads them (the composition layer joins them to the runner); read-only. */
export function createPublishingPlansSocialCore(progress?: PublishingPlansPorts["progress"]): import("./services").PublishingPlansSocialSurface {
  return socialSurfaceOf(service(progress));
}
