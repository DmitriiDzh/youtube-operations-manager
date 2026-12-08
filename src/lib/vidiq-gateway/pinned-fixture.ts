import baseList from "./fixtures/tools-list.2026-11-26.json";
import update20261209 from "./fixtures/tools-list-update.2026-12-09.json";

// ---------------------------------------------------------------------------
// The pinned vidIQ `tools/list`, read by `contract.ts` and by the test fake (`testing/fake-server.ts`), so the two never diverge.
// It is the full list of 2026-11-26 with later reviewed entries replaced by name. Each update file holds only the entries re-pinned
// on its date, verbatim from that day's live `tools/list`; no fixture file is ever edited.
//
// 2026-12-09: `vidiq_channel_search` (vidIQ made `channelType` an array of 1-3 formats and added `sort: estimatedEarnings`; cost,
// annotations and description unchanged). The same day's live list also changed `vidiq_job_poll` (readOnlyHint false: polling a
// video job can start paid scenes); that change is NOT pinned, so the live check keeps refusing it (vidiq_annotation_drift).
// ---------------------------------------------------------------------------

export type FixtureTool = { name: string; description: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown>; [key: string]: unknown };

const UPDATES: ReadonlyArray<ReadonlyArray<FixtureTool>> = [update20261209 as FixtureTool[]];

function overlay(base: FixtureTool[], updates: ReadonlyArray<ReadonlyArray<FixtureTool>>): FixtureTool[] {
  const byName = new Map(base.map((tool) => [tool.name, tool]));
  for (const update of updates) {
    for (const tool of update) {
      if (!byName.has(tool.name)) throw new Error(`vidIQ contract: the update entry ${tool.name} is not in the base list`);
      byName.set(tool.name, tool);
    }
  }
  return base.map((tool) => byName.get(tool.name)!);
}

/** The pinned list: every tool of 2026-11-26, the re-pinned ones replaced. */
export const PINNED_FIXTURE_TOOLS: ReadonlyArray<FixtureTool> = Object.freeze(overlay(baseList as FixtureTool[], UPDATES));
