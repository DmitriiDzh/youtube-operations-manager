import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { resolveAppPaths, resolveLegacyDataDir, resolveLegacyDbPath } from "./services";

// AC-PATH-01
test("resolveAppPaths: Windows resolves under APPDATA", () => {
  const result = resolveAppPaths({
    platform: "win32",
    env: { APPDATA: "C:\\Users\\op\\AppData\\Roaming" },
    homedir: "C:\\Users\\op",
  });

  assert.equal(
    result.appDataDir,
    path.join("C:\\Users\\op\\AppData\\Roaming", "YouTubeOperationsManager")
  );
  assert.equal(result.dbPath, path.join(result.appDataDir, "playlist-manager.db"));
  assert.equal(result.backupsDir, path.join(result.appDataDir, "backups"));
  assert.equal(result.snapshotsDir, path.join(result.appDataDir, "snapshots"));
  assert.equal(result.changeDraftsDir, path.join(result.appDataDir, "change-drafts"));
  assert.equal(result.changeDraftsSyncFallbackDir, path.join(result.appDataDir, "change-drafts-sync-local"));
  assert.equal(result.changeDraftsDiscardedBackupsDir, path.join(result.appDataDir, "change-drafts-discarded-backups"));
  assert.equal(result.editorialProfileDraftsDir, path.join(result.appDataDir, "editorial-profile-drafts"));
  assert.equal(result.editorialProfileSyncFallbackDir, path.join(result.appDataDir, "editorial-profile-sync-local"));
  assert.equal(result.editorialProfileDiscardedBackupsDir, path.join(result.appDataDir, "editorial-profile-discarded-backups"));
  assert.equal(result.aiConnectionsCatalogDraftsDir, path.join(result.appDataDir, "ai-connections-catalog-drafts"));
  assert.equal(result.aiConnectionsCatalogSyncFallbackDir, path.join(result.appDataDir, "ai-connections-catalog-sync-local"));
  assert.equal(result.mediaSessionsShareDir, path.join(result.appDataDir, "media-sessions-share"));
  assert.equal(result.mediaSessionsSyncFallbackDir, path.join(result.appDataDir, "media-sessions-sync-local"));
  assert.equal(result.generationPlansShareDir, path.join(result.appDataDir, "generation-plans-share"));
  assert.equal(result.generationPlansSyncFallbackDir, path.join(result.appDataDir, "generation-plans-sync-local"));
  assert.equal(result.agentTokensShareDir, path.join(result.appDataDir, "agent-tokens-share"));
  assert.equal(result.agentTokensSyncFallbackDir, path.join(result.appDataDir, "agent-tokens-sync-local"));
  assert.equal(result.liveStreamsBufferDir, path.join(result.appDataDir, "live-streams"));
  assert.equal(result.liveStreamsThumbnailsDir, path.join(result.appDataDir, "live-streams-thumbnails"));
  // BL-188: the media-jobs report family keeps its own folders, like every per-device family.
  assert.equal(result.mediaJobsShareDir, path.join(result.appDataDir, "media-jobs-share"));
  assert.equal(result.mediaJobsSyncFallbackDir, path.join(result.appDataDir, "media-jobs-sync-local"));
  // BL-193: the Gemini spend report and the Gemini limits' shared document.
  assert.equal(result.geminiSpendShareDir, path.join(result.appDataDir, "gemini-spend-share"));
  assert.equal(result.geminiSpendSyncFallbackDir, path.join(result.appDataDir, "gemini-spend-sync-local"));
  assert.equal(result.geminiSettingsDocDir, path.join(result.appDataDir, "gemini-settings-doc"));
  assert.equal(result.geminiSettingsSyncFallbackDir, path.join(result.appDataDir, "gemini-settings-sync-local"));
  assert.equal(result.geminiSettingsDiscardedBackupsDir, path.join(result.appDataDir, "gemini-settings-discarded-backups"));
  // BL-236 (owner msg 3823): the ElevenLabs spend report and limits document.
  assert.equal(result.elevenlabsSpendShareDir, path.join(result.appDataDir, "elevenlabs-spend-share"));
  assert.equal(result.elevenlabsSpendSyncFallbackDir, path.join(result.appDataDir, "elevenlabs-spend-sync-local"));
  assert.equal(result.elevenlabsSettingsDocDir, path.join(result.appDataDir, "elevenlabs-settings-doc"));
  assert.equal(result.elevenlabsSettingsSyncFallbackDir, path.join(result.appDataDir, "elevenlabs-settings-sync-local"));
  assert.equal(result.elevenlabsSettingsDiscardedBackupsDir, path.join(result.appDataDir, "elevenlabs-settings-discarded-backups"));
  assert.equal(result.clipReviewsDocDir, path.join(result.appDataDir, "clip-reviews-doc"));
  assert.equal(result.clipReviewsSyncFallbackDir, path.join(result.appDataDir, "clip-reviews-sync-local"));
  assert.equal(result.clipReviewsDiscardedBackupsDir, path.join(result.appDataDir, "clip-reviews-discarded-backups"));
  assert.equal(result.packageReviewsDocDir, path.join(result.appDataDir, "package-reviews-doc"));
  assert.equal(result.packageReviewsSyncFallbackDir, path.join(result.appDataDir, "package-reviews-sync-local"));
  assert.equal(result.packageReviewsDiscardedBackupsDir, path.join(result.appDataDir, "package-reviews-discarded-backups"));
  assert.equal(result.clipReviewUploadsDir, path.join(result.appDataDir, "clip-review-uploads"));
  assert.equal(result.mediaFingerprintsDir, path.join(result.appDataDir, "media-fingerprints"));
  // BL-272 (ADR 0076): the master still images for review, a sync family of their own.
  assert.equal(result.imageReviewsDocDir, path.join(result.appDataDir, "image-reviews-doc"));
  assert.equal(result.imageReviewsSyncFallbackDir, path.join(result.appDataDir, "image-reviews-sync-local"));
  assert.equal(result.imageReviewsDiscardedBackupsDir, path.join(result.appDataDir, "image-reviews-discarded-backups"));
  assert.equal(result.scriptReviewsDocDir, path.join(result.appDataDir, "script-reviews-doc"));
  assert.equal(result.scriptReviewsSyncFallbackDir, path.join(result.appDataDir, "script-reviews-sync-local"));
  assert.equal(result.scriptReviewsDiscardedBackupsDir, path.join(result.appDataDir, "script-reviews-discarded-backups"));
  assert.equal(result.voiceCastingsDocDir, path.join(result.appDataDir, "voice-castings-doc"));
  assert.equal(result.voiceCastingsSyncFallbackDir, path.join(result.appDataDir, "voice-castings-sync-local"));
  assert.equal(result.voiceCastingsDiscardedBackupsDir, path.join(result.appDataDir, "voice-castings-discarded-backups"));
  assert.equal(result.draftChannelsDocDir, path.join(result.appDataDir, "draft-channels-doc"));
  assert.equal(result.draftChannelsSyncFallbackDir, path.join(result.appDataDir, "draft-channels-sync-local"));
  assert.equal(result.draftChannelsDiscardedBackupsDir, path.join(result.appDataDir, "draft-channels-discarded-backups"));
  assert.equal(result.liveStreamsShareDir, path.join(result.appDataDir, "live-streams-share"));
  assert.equal(result.liveStreamsSyncFallbackDir, path.join(result.appDataDir, "live-streams-sync-local"));
  assert.equal(result.aiConnectionsCatalogDiscardedBackupsDir, path.join(result.appDataDir, "ai-connections-catalog-discarded-backups"));
  assert.equal(result.bootstrapConfigPath, path.join(result.appDataDir, "bootstrap-config.json"));
});

// AC-PATH-02
test("resolveAppPaths: macOS resolves under ~/Library/Application Support", () => {
  const result = resolveAppPaths({
    platform: "darwin",
    env: {},
    homedir: "/Users/op",
  });

  assert.equal(
    result.appDataDir,
    path.join("/Users/op", "Library", "Application Support", "YouTubeOperationsManager")
  );
});

// AC-PATH-03
test("resolveAppPaths: Windows without APPDATA falls back to homedir-derived default, never throws", () => {
  const result = resolveAppPaths({
    platform: "win32",
    env: {},
    homedir: "C:\\Users\\op",
  });

  assert.equal(
    result.appDataDir,
    path.join("C:\\Users\\op", "AppData", "Roaming", "YouTubeOperationsManager")
  );
});

test("resolveAppPaths: never falls back to a cwd-relative path regardless of platform", () => {
  const winResult = resolveAppPaths({ platform: "win32", env: {}, homedir: "/home/op" });
  const macResult = resolveAppPaths({ platform: "darwin", env: {}, homedir: "/home/op" });
  const linuxResult = resolveAppPaths({ platform: "linux", env: {}, homedir: "/home/op" });

  for (const result of [winResult, macResult, linuxResult]) {
    assert.ok(path.isAbsolute(result.appDataDir), "appDataDir must be absolute");
    assert.ok(!result.appDataDir.includes(process.cwd()), "must not be derived from cwd");
  }
});

test("resolveLegacyDataDir / resolveLegacyDbPath point at <cwd>/data (migration source only)", () => {
  const cwd = "C:\\repo";
  assert.equal(resolveLegacyDataDir(cwd), path.join(cwd, "data"));
  assert.equal(resolveLegacyDbPath(cwd), path.join(cwd, "data", "playlist-manager.db"));
});
