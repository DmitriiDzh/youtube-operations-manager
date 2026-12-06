import assert from "node:assert/strict";
import test from "node:test";
import { workspaceRootOf as reviewNotifyWorkspaceRootOf } from "@/lib/review-notify/adapters/fs";
import { workspaceRootOf } from "./root";

// BL-290 (PRODUCER_DRAFT_CREATE_PLAN.md D4): the YouTube root -- the one parent of the given channel folders -- lives in
// channel-workspaces; review-notify re-exports the same function. Expected values by hand (REVIEW_NOTIFY_PLAN.md §8).

test("the one common parent, or null for none, different parents or only relative paths", () => {
  assert.equal(workspaceRootOf(["/Volumes/T9/YouTube/01 Tropico Jazz", "/Volumes/T9/YouTube/02 Japan"]), "/Volumes/T9/YouTube");
  assert.equal(workspaceRootOf(["/Volumes/T9/YouTube/01 Tropico Jazz/"]), "/Volumes/T9/YouTube");
  assert.equal(workspaceRootOf(["/Volumes/T9/YouTube/01 Tropico Jazz", "/Users/me/Other/02 Japan"]), null);
  assert.equal(workspaceRootOf(["relative/01"]), null);
  assert.equal(workspaceRootOf([]), null);
});

test("review-notify keeps the same function (one implementation)", () => {
  assert.equal(reviewNotifyWorkspaceRootOf, workspaceRootOf);
});
