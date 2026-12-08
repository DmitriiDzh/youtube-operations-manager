import assert from "node:assert/strict";
import test from "node:test";
import { translate } from "@/lib/ui-text";
import { chipStyleOf, EPISODE_PAIRED_STAGES, EPISODE_STAGE_ORDER, EPISODE_STAGE_TABS, filterByEpisode, stageLabelKey, stageNumberOf, statusLabelKey } from "./episodes-model";

// BL-297 (docs/roadmap/plans/EPISODE_PAGE_PLAN.md §4, AC-EP-12/13). The owner's table (TG 5443/5444): stage -> the review it opens;
// a chip's filter keeps only that episode's (and, for stills and clips, that stage's) items.

test("AC-EP-12: each stage opens the review the owner's table names; 2 and 3 are the joined pair", () => {
  assert.deepEqual(EPISODE_STAGE_ORDER.map((stage) => [stageNumberOf(stage), stage, EPISODE_STAGE_TABS[stage]]), [
    [1, "script", "script"],
    [2, "storyboard", "stills"],
    [3, "animatic", "clips"],
    [4, "design", "stills"],
    [5, "casting", "casting"],
    [6, "animation_test", "clips"],
    [7, "package", "packages"],
  ]);
  assert.deepEqual(EPISODE_PAIRED_STAGES, ["storyboard", "animatic"]);
});

test("AC-EP-12: the episode filter -- same episode in any case, the stage where items carry one; no filter keeps everything", () => {
  const images = [
    { id: "a", episodeId: "EP-01", episodeStage: "storyboard" },
    { id: "b", episodeId: "ep-01", episodeStage: "design" },
    { id: "c", episodeId: "EP-02", episodeStage: "storyboard" },
    { id: "d", episodeId: null, episodeStage: null },
  ];
  assert.deepEqual(filterByEpisode(images, { episodeId: "EP-01", stage: "storyboard" }).map((i) => i.id), ["a"]);
  assert.deepEqual(filterByEpisode(images, { episodeId: "Ep-01", stage: "design" }).map((i) => i.id), ["b"]);
  assert.deepEqual(filterByEpisode(images, null).map((i) => i.id), ["a", "b", "c", "d"]);
  // Castings, script versions and packages carry no stage: the episode alone decides; an item from an older server (no field) never matches.
  const castings = [{ id: "x", episodeId: "EP-01" }, { id: "y", episodeId: "EP-02" }, { id: "z" }];
  assert.deepEqual(filterByEpisode(castings, { episodeId: "EP-01", stage: "casting" }).map((i) => i.id), ["x"]);
});

test("AC-EP-13: every stage and status has an English and a Russian text; a status is never colour alone", () => {
  for (const stage of EPISODE_STAGE_ORDER) {
    for (const language of ["en", "ru"] as const) assert.notEqual(translate(language, stageLabelKey(stage)), stageLabelKey(stage));
  }
  assert.equal(translate("ru", statusLabelKey("none")), "нет материалов");
  assert.equal(translate("ru", statusLabelKey("pending")), "ждёт");
  assert.equal(translate("ru", statusLabelKey("approved")), "одобрено");
  assert.equal(translate("ru", statusLabelKey("returned")), "возвращено");
  assert.equal(translate("ru", statusLabelKey("unavailable")), "недоступно");
  const marks = (["none", "pending", "approved", "returned", "unavailable"] as const).map((s) => chipStyleOf(s).mark);
  assert.equal(new Set(marks).size, marks.length);
});
