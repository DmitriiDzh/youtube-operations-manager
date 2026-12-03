import assert from "node:assert/strict";
import test from "node:test";
import { packageChecks, parseReleasePackage, type CaptionFacts, type ChannelExpectations, type PackageFacts } from "./packages";

// BL-287 stage 3b (DRAFT_CHANNEL_PLAN.md §2.1a and the 3a spike; ADR 0079 §3). Requirement, not the code: a draft channel has no
// YouTube channel, so it has no language baseline and no publishing settings (captions switch). Its packages are checked without
// those two -- never against a faked baseline -- so `no_channel_baseline`, `language_differs`, `audio_language_differs` and the
// captions reason `channel_disabled` do not apply to a draft; EVERY other check stays exactly as for a YouTube channel (the package
// naming another channel, YouTube's limits, the files, the captions' own rules). Expected values written by hand from that rule.

const DRAFT = "ytmdraft-RespawnRespawnRespawn_";
const SHA = "a".repeat(64);
const CAPTION = { language: "en", file: "V1_captions.en.vtt", name: "", sha256: SHA };
const BASE = {
  schema: "yt-release-package/2",
  channelId: DRAFT,
  video: "V1",
  mix: null,
  plannedPublishDate: null,
  files: { video: "V1.mp4", thumbnail: "V1.jpg" },
  sizeBytes: 1000,
  durationSeconds: 600,
  title: "Respawn, episode 1",
  description: "Pilot.",
  tags: [],
  defaultLanguage: "ru",
  defaultAudioLanguage: "ru",
  ready: true,
  problems: [],
};
const DRAFT_CHANNEL: ChannelExpectations = { channelId: DRAFT, defaultLanguage: null, defaultAudioLanguage: null, captionsEnabled: false, draft: true };
const goodCaption: CaptionFacts = { file: CAPTION.file, exists: true, sizeBytes: 1200, sha256: SHA, check: { ok: true, format: "vtt", cues: 10, lastEndMs: 590_000 } };
const facts = (over: Partial<PackageFacts> = {}): PackageFacts => ({
  video: { exists: true, sizeBytes: 1000, durationSeconds: 600 },
  thumbnail: { exists: true, sizeBytes: 1000, kind: "jpeg" },
  youtubeRecordExists: false,
  sameTitleVideoId: null,
  captions: [],
  orientation: "horizontal",
  ...over,
});
const codes = (extra: Record<string, unknown>, channel: ChannelExpectations = DRAFT_CHANNEL, f: PackageFacts = facts()) => {
  const parsed = parseReleasePackage({ ...BASE, ...extra });
  assert.deepEqual(parsed.problems, []);
  return packageChecks(parsed.pkg!, f, channel).problems.map((p) => (p.code === "captions_invalid" ? `captions_invalid:${p.params?.reason}` : p.code));
};

// -- negatives first: what still applies to a draft ----------------------------------------------------------------------------------

test("negative: a package naming another channel (a real one or another draft) is other_channel on a draft, as anywhere", () => {
  assert.deepEqual(codes({ channelId: "UCabcdefghijklmnopqrstuv" }), ["other_channel"]);
  assert.deepEqual(codes({ channelId: "ytmdraft-RecipesRecipesRecipes_" }), ["other_channel"]);
});

test("negative: YouTube's limits and the files are still checked on a draft", () => {
  assert.deepEqual(codes({ title: "" }), ["title_empty"]);
  assert.deepEqual(codes({ title: "a <b>" }), ["title_angle_brackets"]);
  assert.deepEqual(codes({}, DRAFT_CHANNEL, facts({ thumbnail: { exists: false, sizeBytes: null, kind: null } })), ["thumbnail_missing"]);
  assert.deepEqual(codes({}, DRAFT_CHANNEL, facts({ video: { exists: true, sizeBytes: 999, durationSeconds: 600 } })), ["video_size_differs"]);
  assert.deepEqual(codes({ ready: false, problems: ["mix not rendered"] }), ["factory_not_ready"]);
});

test("negative: on a draft the captions' own rules still apply -- only the channel switch reason stands aside", () => {
  // A language other than en, on a horizontal V video: refused for its language, never for channel_disabled.
  assert.deepEqual(codes({ captions: [{ ...CAPTION, language: "ru" }] }, DRAFT_CHANNEL, facts({ captions: [goodCaption] })), ["captions_invalid:language"]);
  // A vertical frame: not_horizontal, as anywhere.
  assert.deepEqual(codes({ captions: [CAPTION] }, DRAFT_CHANNEL, facts({ captions: [goodCaption], orientation: "vertical" })), ["captions_invalid:not_horizontal"]);
  // A missing caption file.
  assert.deepEqual(codes({ captions: [CAPTION] }, DRAFT_CHANNEL, facts({ captions: [] })), ["captions_missing"]);
});

test("negative: a YouTube channel keeps every channel check (no baseline, a different language, the captions switch off)", () => {
  const real: ChannelExpectations = { channelId: "UC_real", defaultLanguage: null, defaultAudioLanguage: null };
  assert.deepEqual(codes({ channelId: "UC_real" }, real), ["no_channel_baseline"]);
  const en: ChannelExpectations = { channelId: "UC_real", defaultLanguage: "en", defaultAudioLanguage: "en", captionsEnabled: false };
  assert.deepEqual(codes({ channelId: "UC_real", captions: [CAPTION] }, en, facts({ captions: [goodCaption] })), ["language_differs", "audio_language_differs", "captions_invalid:channel_disabled"]);
});

// -- what changes for a draft ---------------------------------------------------------------------------------------------------------

test("§2.1a: a draft package with no baseline and no captions switch has no problem -- so it can reach the owner's review", () => {
  assert.deepEqual(codes({}), []);
  // Any languages the factory chose are the draft's own: there is nothing to differ from.
  assert.deepEqual(codes({ defaultLanguage: "en", defaultAudioLanguage: "de" }), []);
  // Valid English captions on a horizontal long video pass without a channel switch.
  assert.deepEqual(codes({ captions: [CAPTION] }, DRAFT_CHANNEL, facts({ captions: [goodCaption] })), []);
});
