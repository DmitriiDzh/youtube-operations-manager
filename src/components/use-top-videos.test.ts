import assert from "node:assert/strict";
import test from "node:test";
import { rankTopVideos, type TopVideoRow } from "./use-top-videos";

// BL-282 AC15 (PRD-REQ-0212 "video tables get a format column and a format filter"), by hand: the filter is applied before the row
// limit (the top Shorts, not the Shorts among the overall top); "unknown" lists the unlabelled videos; nothing is guessed as regular.
const row = (videoId: string, views: number, contentFormat: TopVideoRow["contentFormat"]): TopVideoRow => ({
  videoId,
  title: videoId,
  thumbnail: null,
  views,
  watchMinutes: 0,
  contentFormat,
});
const rows = [row("r1", 900, "regular"), row("r2", 800, "regular"), row("s1", 50, "shorts"), row("s2", 40, "shorts"), row("u1", 30, null)];

test("rankTopVideos: the format filter applies before the limit", () => {
  assert.deepEqual(rankTopVideos(rows, 2).map((r) => r.videoId), ["r1", "r2"]);
  assert.deepEqual(rankTopVideos(rows, 2, "shorts").map((r) => r.videoId), ["s1", "s2"]);
  assert.deepEqual(rankTopVideos(rows, 5, "unknown").map((r) => r.videoId), ["u1"]);
  assert.deepEqual(rankTopVideos(rows, 5, "live"), []);
  assert.deepEqual(rankTopVideos(rows, 5, "regular").map((r) => r.videoId), ["r1", "r2"]);
});
