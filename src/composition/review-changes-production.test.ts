import assert from "node:assert/strict";
import test from "node:test";
import type { ScannedPackage } from "@/lib/publishing";
import { jobPackagesFromScan, jobPackagesOf } from "./review-changes-production";

// BL-281 stage 1 (REVIEW_CHANGES_PLAN.md §2.3, §5.2): the scan's packages as the fingerprint job takes them -- the stated mp4
// (sha256, size), whether uploaded, and the packaging snapshot (title, description, tags, translations, thumbnail, caption hashes).

const scanned = (extra: Partial<ScannedPackage> = {}): ScannedPackage =>
  ({
    manifestPath: "04 Videos/12 December/1201 V40/V40_release.json",
    folder: "04 Videos/12 December/1201 V40",
    video: "V40",
    title: "T",
    plannedPublishDate: null,
    thumbnailPath: "04 Videos/12 December/1201 V40/V40.jpg",
    sizeBytes: 100,
    durationSeconds: 60,
    state: "not_ready",
    problems: [],
    youtube: null,
    existsOnChannel: null,
    checkedAt: null,
    manifestSha256: "m".repeat(64),
    pkg: {
      channelId: "UC1", video: "V40", mix: null, plannedPublishDate: null, files: { video: "V40.mp4", thumbnail: "V40.jpg" }, sizeBytes: 100, durationSeconds: 60,
      title: "Title", description: "Desc", tags: ["x"], defaultLanguage: "en", defaultAudioLanguage: "en", ready: true, problems: [], sha256: "a".repeat(64),
      localizations: { de: { title: "Titel", description: "Beschreibung" } }, captions: [{ language: "de", file: "V40.de.vtt", name: "Deutsch", sha256: "c".repeat(64) }],
    },
    ...extra,
  }) as ScannedPackage;

test("jobPackagesOf: stated mp4, resolved path, uploaded flag and the packaging snapshot; a package without a parsed manifest is skipped", () => {
  const out = jobPackagesOf([scanned(), scanned({ pkg: null }), scanned({ youtube: { videoId: "v", privacyStatus: "private", publishAt: null } })], (rel) => `/ws/${rel}`);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], {
    manifestSha256: "m".repeat(64),
    video: "V40",
    videoPath: "/ws/04 Videos/12 December/1201 V40/V40.mp4",
    videoSha256: "a".repeat(64),
    sizeBytes: 100,
    uploaded: false,
    packaging: {
      title: "Title", description: "Desc", tags: ["x"], defaultLanguage: "en", localizations: { de: { title: "Titel", description: "Beschreibung" } },
      thumbnail: "V40.jpg", thumbnailPath: "04 Videos/12 December/1201 V40/V40.jpg", captions: [{ language: "de", name: "Deutsch", sha256: "c".repeat(64) }],
    },
  });
  assert.equal(out[1].uploaded, true);
});

// BL-281 (AC-RC-32, ADR 0078 §6): detected changes are never sent to an agent as a wake file -- the Inbox writer (review-notify, its
// composition) reads nothing of the changes, so the Producer's review wake files stay exactly as they were.
test("AC-RC-32: the wake-file writer reads nothing of the review changes", async () => {
  const { readFile, readdir } = await import("node:fs/promises");
  const path = await import("node:path");
  const root = path.resolve(process.cwd(), "src");
  const files = [path.join(root, "composition", "review-notify.ts"), ...(await readdir(path.join(root, "lib", "review-notify"), { recursive: true })).filter((f) => f.endsWith(".ts") && !f.includes(".test.")).map((f) => path.join(root, "lib", "review-notify", f))];
  const offenders: string[] = [];
  for (const file of files) {
    const text = await readFile(file, "utf8");
    if (/reviewChanges|review-changes|media-fingerprints|review_change|ReviewChanges/.test(text)) offenders.push(path.relative(root, file));
  }
  assert.deepEqual(offenders, []);
});


// BL-281 review: a channel with no workspace folder on this computer is an empty, fully read channel (the pruning still runs); a
// workspace that cannot be read right now leaves the pass incomplete (null); uploaded packages are never resolved or hashed.
test("jobPackagesFromScan: no_workspace is an empty complete channel, workspace_unavailable is incomplete", async () => {
  const ports = { resolve: async () => assert.fail("nothing to resolve"), hash: async () => assert.fail("nothing to hash") };
  assert.deepEqual(await jobPackagesFromScan({ status: "no_workspace" }, ports), []);
  assert.equal(await jobPackagesFromScan({ status: "workspace_unavailable", reason: "offline" }, ports), null);
});

test("jobPackagesFromScan: an uploaded package is never resolved or hashed; a waiting one gets its path and thumbnail hash", async () => {
  const asked: string[] = [];
  const uploaded = scanned({ manifestSha256: "u".repeat(64), folder: "04 Videos/12 December/1130 V39", thumbnailPath: "04 Videos/12 December/1130 V39/V39.jpg", youtube: { videoId: "v", privacyStatus: "private", publishAt: null } } as Partial<ScannedPackage>);
  const result = { status: "ok", packages: [scanned(), uploaded] } as unknown as Parameters<typeof jobPackagesFromScan>[0];
  const out = await jobPackagesFromScan(result, {
    resolve: async (rel) => (asked.push(rel), `/ws/${rel}`),
    hash: async (abs) => (abs.endsWith(".jpg") ? "d".repeat(64) : assert.fail("only the thumbnail is hashed here")),
  });
  assert.ok(asked.every((rel) => rel.includes("1201 V40")), "nothing of the uploaded package is resolved");
  assert.equal(out?.[0].videoPath, "/ws/04 Videos/12 December/1201 V40/V40.mp4");
  assert.equal(out?.[0].packaging.thumbnailSha256, "d".repeat(64));
  assert.equal(out?.[1].uploaded, true);
  assert.equal(out?.[1].videoPath, null);
});
