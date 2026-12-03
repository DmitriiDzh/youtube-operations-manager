import assert from "node:assert/strict";
import { access, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

// BL-286 (owner TG 5356-5359, 2026-12-03: «убрать из настроек»): the owner package-review switch was shown in two places -- Settings →
// «Запись в YouTube» (BL-283's per-channel list «Проверка видео до публикации») and the channel's «Видео на проверку» tab. It must be in
// ONE place, the review tab: no Settings component, route or UI text may offer it, and the review tab keeps its own switch, set through
// the channel's own package-reviews route. The names are assembled from parts so this file never matches its own scan.

const SRC = path.resolve(process.cwd(), "src");
const ROUTE = ["package-review", "switches"].join("-");
const SETTINGS_KEYS = ["settingsCards", "packageReview."].join(".");

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await sourceFiles(full)));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

test("BL-286: Settings no longer offers the review switch -- no route, no Settings UI text, nothing fetches it", async () => {
  await assert.rejects(access(path.join(SRC, "app", "api", ROUTE)), "the Settings-only route is gone");
  const offenders: string[] = [];
  for (const file of await sourceFiles(SRC)) {
    const text = await readFile(file, "utf8");
    if (text.includes(`/api/${ROUTE}`) || text.includes(SETTINGS_KEYS)) offenders.push(path.relative(SRC, file));
  }
  assert.deepEqual(offenders, []);
  const card = await readFile(path.join(SRC, "components", "live-writes-settings.tsx"), "utf8");
  assert.equal(card.includes("package-reviews"), false, "the Live writes card reads no review switch");
});

test("BL-286: the «Видео на проверку» tab keeps its own switch, set through the channel's package-reviews route", async () => {
  const panel = await readFile(path.join(SRC, "components", "package-reviews-panel.tsx"), "utf8");
  assert.ok(panel.includes("ToggleSwitch") && panel.includes("packageReviews.switch.label"), "the review tab shows its own switch");
  for (const language of ["en", "ru"]) {
    const texts = await readFile(path.join(SRC, "lib", "ui-text", "locales", language, "packageReviews.ts"), "utf8");
    assert.ok(texts.includes('"packageReviews.switch.label"'), `the switch's label exists in ${language}`);
  }
  // The channel's own route, whose PUT sets the switch (its 401/403/200 contract: package-reviews/handlers.test.ts).
  await access(path.join(SRC, "app", "api", "channels", "[channelId]", "package-reviews", "route.ts"));
});
