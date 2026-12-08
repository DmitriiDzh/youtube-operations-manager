import { createClipEpisodeReader } from "@/lib/clip-reviews";
import { createEpisodeOverviewService, type EpisodeOverviewService } from "@/lib/episode-overview";
import { createImageEpisodeReader } from "@/lib/image-reviews";
import { createScriptEpisodeReader } from "@/lib/script-reviews";
import { createDefaultLogger } from "@/lib/shared-logger";
import { createVoiceEpisodeReader } from "@/lib/voice-castings";
import { packageEpisodeEntries } from "./package-reviews";

// BL-297 (ADR 0082 §3, AGENTS.md §M): the episode view composed at the app layer -- each review module's read-only episode reader is
// one port (no owner surface, no decision); package review's stage 7 comes from its composition's `packageEpisodeEntries` (the
// publishing scan). Used only by the Web UI's episodes route.
export function episodeOverviewForRoutes(): EpisodeOverviewService {
  return createEpisodeOverviewService({
    sources: [
      { name: "script-reviews", stages: ["script"], entries: (id) => createScriptEpisodeReader().entries(id), signalsSeries: true },
      { name: "image-reviews", stages: ["storyboard", "design"], entries: (id) => createImageEpisodeReader().entries(id), signalsSeries: true },
      { name: "clip-reviews", stages: ["animatic", "animation_test"], entries: (id) => createClipEpisodeReader().entries(id), signalsSeries: true },
      { name: "voice-castings", stages: ["casting"], entries: (id) => createVoiceEpisodeReader().entries(id), signalsSeries: true },
      { name: "package-reviews", stages: ["package"], entries: (id) => packageEpisodeEntries(id), signalsSeries: false },
    ],
    logger: createDefaultLogger(),
  });
}
