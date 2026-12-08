// BL-152: the English interface text -- the source every other locale translates. One file per area of the app, so
// separate work on separate areas never edits the same file; keys are prefixed by area and must be unique overall.
import { analytics } from "./en/analytics";
import { analyticsLabels } from "./en/analyticsLabels";
import { batches } from "./en/batches";
import { common } from "./en/common";
import { content } from "./en/content";
import { decisions } from "./en/decisions";
import { errors } from "./en/errors";
import { languages } from "./en/languages";
import { liveStreams } from "./en/liveStreams";
import { media } from "./en/media";
import { merge } from "./en/merge";
import { production } from "./en/production";
import { research } from "./en/research";
import { researchData } from "./en/researchData";
import { settings } from "./en/settings";
import { settingsCards } from "./en/settingsCards";
import { shell } from "./en/shell";
import { storyboards } from "./en/storyboards";
import { musicLibrary } from "./en/musicLibrary";
import { weeklyBuild } from "./en/weeklyBuild";
import { weekTemplate } from "./en/weekTemplate";
import { speech } from "./en/speech";
import { diskGuard } from "./en/diskGuard";
import { localVideoCleanup } from "./en/localVideoCleanup";
import { clipReviews } from "./en/clipReviews";
import { imageReviews } from "./en/imageReviews";
import { scriptReviews } from "./en/scriptReviews";
import { voiceCastings } from "./en/voiceCastings";
import { episodes } from "./en/episodes";
import { packageReviews } from "./en/packageReviews";
import { remoteAccess } from "./en/remoteAccess";
import { social } from "./en/social";
import { vidiq } from "./en/vidiq";

export const enAreas = { common, shell, settings, production, media, languages, batches, decisions, research, researchData, analytics, content, merge, settingsCards, errors, analyticsLabels, liveStreams, storyboards, musicLibrary, weeklyBuild, weekTemplate, speech, diskGuard, localVideoCleanup, clipReviews, imageReviews, scriptReviews, voiceCastings, episodes, packageReviews, remoteAccess, social, vidiq } as const;

export const en = { ...common, ...shell, ...settings, ...production, ...media, ...languages, ...batches, ...decisions, ...research, ...researchData, ...analytics, ...content, ...merge, ...settingsCards, ...errors, ...analyticsLabels, ...liveStreams, ...storyboards, ...musicLibrary, ...weeklyBuild, ...weekTemplate, ...speech, ...diskGuard, ...localVideoCleanup, ...clipReviews, ...imageReviews, ...scriptReviews, ...voiceCastings, ...episodes, ...packageReviews, ...remoteAccess, ...social, ...vidiq } as const;

export type UiTextKey = keyof typeof en;
