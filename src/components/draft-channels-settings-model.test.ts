import assert from "node:assert/strict";
import test from "node:test";
import { translate } from "@/lib/ui-text";
import { draftLanguageLabel, draftOriginLine, isProducerIssuedKey } from "./draft-channels-settings-model";

// BL-290 stage 3 (PRODUCER_DRAFT_CREATE_PLAN.md D8: Settings shows «создан Продюсером · <host> · <date>»; D9 and owner question 2's
// default: the language is remembered and shown; AC-PD-03: the creator is shown, in en and ru). Expected texts written by hand from
// the plan; the owner's own drafts keep today's «Создан {date}».

const DATE = "06.12.2026, 10:15";

function rendered(language: "en" | "ru", line: ReturnType<typeof draftOriginLine>) {
  return translate(language, line.key, line.values);
}

test("D8: a Producer draft reads «Создан Продюсером · <computer> · <date>» (en: Created by the Producer · …)", () => {
  const line = draftOriginLine({ createdBy: "producer", createdOn: "Mac-mini" }, DATE);
  assert.equal(rendered("ru", line), "Создан Продюсером · Mac-mini · 06.12.2026, 10:15");
  assert.equal(rendered("en", line), "Created by the Producer · Mac-mini · 06.12.2026, 10:15");
});

test("D8 boundary: a Producer draft with no known computer (null, empty, blank) drops that part, never shows an empty one", () => {
  for (const createdOn of [null, "", "   "]) {
    const line = draftOriginLine({ createdBy: "producer", createdOn }, DATE);
    assert.equal(rendered("ru", line), "Создан Продюсером · 06.12.2026, 10:15", JSON.stringify(createdOn));
    assert.equal(rendered("en", line), "Created by the Producer · 06.12.2026, 10:15");
  }
});

test("D8 negatives: the owner's draft, an old record without createdBy (the owner) and an older server keep «Создан <date>»", () => {
  for (const draft of [{ createdBy: "owner" as const, createdOn: "Mac-mini" }, { createdOn: "Mac-mini" }, { createdBy: undefined, createdOn: null }]) {
    const line = draftOriginLine(draft, DATE);
    assert.equal(rendered("ru", line), "Создан 06.12.2026, 10:15", JSON.stringify(draft));
    assert.equal(rendered("en", line), "Created 06.12.2026, 10:15");
  }
});

test("D9: the language is shown by name in the interface language with its tag; none when the draft has none", () => {
  assert.equal(draftLanguageLabel("ja", "ru"), "японский (ja)");
  assert.equal(draftLanguageLabel("ja", "en"), "Japanese (ja)");
  assert.equal(draftLanguageLabel("ko", "ru"), "корейский (ko)");
  for (const none of [null, undefined, "", "  "]) assert.equal(draftLanguageLabel(none, "ru"), null, JSON.stringify(none));
  assert.equal(translate("ru", "settingsCards.draftChannels.language", { language: "японский (ja)" }), "язык: японский (ja)");
});

test("D9 boundary: a well-formed tag the runtime has no name for is shown as the tag alone, never invented", () => {
  assert.equal(draftLanguageLabel("qaa", "ru"), "qaa");
});

test("the key field marks only the key the Producer's path issued (label «Producer»); the owner's key or another label is not marked", () => {
  assert.equal(isProducerIssuedKey("Producer"), true);
  for (const label of [null, undefined, "", "producer", "Owner", "Producer "]) assert.equal(isProducerIssuedKey(label), false, JSON.stringify(label));
  assert.equal(translate("ru", "settingsCards.token.activeSinceByProducer", { date: DATE }), "активен с 06.12.2026, 10:15 · выпущен Продюсером");
  assert.equal(translate("en", "settingsCards.token.activeSinceByProducer", { date: DATE }), "active since 06.12.2026, 10:15 · issued by the Producer");
});
