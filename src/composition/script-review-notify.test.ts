import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createInboxWriter, createReviewNotify, isDirectory, renderDecisionNotice, sweepInboxTemp, type ReviewLedgerEntry } from "@/lib/review-notify";
import type { ScriptReviewDecision, ScriptReviewsSnapshot } from "@/lib/sync-gateway";
import { CH, cardOf, harness } from "@/test-support/script-reviews-harness";
import { scriptNoticesOf } from "./review-notify";

// BL-295 (SCRIPT_SHOT_REVIEW_PLAN.md §5, AC-SR-22/23; ADR 0066): each owner send of a script review writes ONE file
// `REVIEW-DECISION-script-<reviewId>-<sendId>.md` into the Producer's Inbox, listing each commented shot with its id, start, speaker
// and text and the comment, the «ок» ids and the unseen ids. The chain is real from the owner's send to the file on disk (the
// script-reviews service on real files, the composition's mapper, the review-notify writer with its real Inbox writer); only the synced
// document is in memory. The Producer's withdrawal writes none.

const CHANNEL = { channelId: CH, name: "Respawn" };

test("AC-SR-22/23: «Отправить серию» writes ONE Inbox file with every commented shot, the ok ids and the unseen ids; a withdrawal writes none", async () => {
  const h = await harness();
  try {
    const inbox = path.join(h.root, "00 YT Producer", "Inbox");
    await mkdir(inbox, { recursive: true });
    await h.writeEpisode([
      cardOf("SC-01.01", { start: "2:24", approx: true, lines: [{ speaker: "PIP", text: "Wait. It swings left-handed.", kind: "dialogue", delivery: "curious" }] }),
      cardOf("SC-01.02"),
      cardOf("SC-02.01"),
      cardOf("SC-02.02", { note: "PLAYER-A: Left!\n[action] runs" }),
      cardOf("SC-03.01"),
    ]);
    const { review } = await h.service.submit({ channelId: CH, episodeId: "EP-01", source: { kind: "shot_cards", path: "99 Data Exchange/To Producer/ep01-shot-cards.json" } }, { tokenId: "tok" });
    h.tick(60_000);
    await h.service.saveDraft(CH, review.reviewId, {
      stamp: null,
      marks: [
        { shotId: "SC-01.01", verdict: "return", comment: "louder, please" },
        { shotId: "SC-01.02", verdict: "ok" },
        { shotId: "SC-02.02", verdict: "return", comment: "wrong side" },
      ],
    });
    const { decision } = await h.service.send(CH, review.reviewId, { all: true }, "owner");
    const doc = h.snap(CH);
    h.tick(60_000);
    await h.service.withdraw({ channelId: CH, reviewId: review.reviewId });

    const ledger = new Map<string, ReviewLedgerEntry>();
    const settings = { value: JSON.stringify({ enabled: true, inboxPath: inbox }) as string | null, state: null as string | null };
    const notify = createReviewNotify({
      decisionSources: [{ name: "scripts", list: async (since) => scriptNoticesOf(CHANNEL, doc, Date.parse(since)) }],
      planSources: [],
      settings: { read: async () => settings.value, write: async (json) => void (settings.value = json) },
      state: { read: async () => settings.state, write: async (json) => void (settings.state = json) },
      ledger: { has: async (keys) => new Set(keys.filter((k) => ledger.has(k))), record: async (entries) => entries.forEach((e) => ledger.set(e.key, e)), prune: async () => undefined },
      inbox: { defaultPath: async () => inbox, producerFolderExists: async () => true, isDirectory, writeOnce: createInboxWriter(), sweepTemp: sweepInboxTemp },
      platform: () => "darwin",
      now: () => new Date("2026-12-08T11:00:00.000Z"),
      log: () => undefined,
    });
    await notify.tick();

    assert.deepEqual(await readdir(inbox), [`REVIEW-DECISION-script-${review.reviewId}-${decision.id}.md`]);
    const text = await readFile(path.join(inbox, `REVIEW-DECISION-script-${review.reviewId}-${decision.id}.md`), "utf8");
    assert.match(text, /kind: "?script"?/);
    assert.match(text, /status: "?returned"?/);
    assert.match(text, /Медиа → «Сценарий»/);
    assert.match(text, /producer_script_review_get/);
    assert.match(text, /Episode: EP-01 v1/);
    // SC-03 had no mark: not part of «Отправить серию».
    assert.match(text, /Scenes: SC-01 returned, SC-02 returned/);
    // BL-295 final fix 3 (the Producer's request replaced the one-line « — » shape): the shot heads its bullet, each part is a sub-bullet.
    assert.ok(text.includes("## Scene `SC-01` -- returned\n\n- `SC-01.01` · ≈2:24\n  - Line: PIP (dialogue, curious): Wait. It swings left-handed.\n  - Owner's comment: louder, please\n- ok: `SC-01.02`\n- unseen: (none)\n"), text);
    // A verbatim note keeps its line break inside its «Text:» bullet.
    assert.ok(text.includes("## Scene `SC-02` -- returned\n\n- `SC-02.02` · 0:02\n  - Text: PLAYER-A: Left!\n    [action] runs\n  - Owner's comment: wrong side\n- ok: (none)\n- unseen: `SC-02.01`\n"), text);
    assert.doesNotMatch(text, /SC-03/);
  } finally {
    await rm(h.root, { recursive: true, force: true });
  }
});

test("AC-SR-21: a later send of the same scene from the other computer still gets its file, naming the earlier send that decides", () => {
  const shot = (verdict: "ok" | "return") => ({ shotId: "SC-01.01", verdict, comment: verdict === "return" ? "no" : null, contentHash: "h", imageless: false, start: verdict === "return" ? "0:02" : null, text: verdict === "return" ? "PIP: hi" : null });
  const send = (id: string, at: string, device: string, verdict: "ok" | "return"): ScriptReviewDecision => ({ id, reviewId: "scr_1", kind: "sent", by: "owner", at, device, scenes: [{ sceneId: "SC-01", status: verdict === "ok" ? "approved" : "returned", shots: [shot(verdict)] }] });
  const snapshot: ScriptReviewsSnapshot = {
    reviews: {},
    decisions: {
      a: send("s_win", "2026-12-08T10:00:00.000Z", "Windows", "return"),
      b: send("s_mac", "2026-12-08T10:05:00.000Z", "Mac", "ok"),
      w: { id: "w", reviewId: "scr_1", kind: "withdrawn", by: "producer", at: "2026-12-08T10:06:00.000Z", device: "Mac", scenes: [] },
      old: { ...send("s_old", "2026-12-07T00:00:00.000Z", "Mac", "ok"), reviewId: "scr_0" },
    },
  };
  const notices = scriptNoticesOf(CHANNEL, snapshot, Date.parse("2026-12-08T00:00:00.000Z"));
  assert.deepEqual(notices.map((n) => [n.decisionId, n.status]).sort(), [["s_mac", "approved"], ["s_win", "returned"]]);
  const later = notices.find((n) => n.decisionId === "s_mac")!;
  assert.match(later.scriptScenes?.[0].status ?? "", /does not count: the earlier send s_win/);
  assert.equal(notices.find((n) => n.decisionId === "s_win")!.scriptScenes?.[0].status, "returned");
});

// BL-295 final fix 3 (the Producer's request, written from it by hand): a commented shot is never joined onto one line with « — »;
// under the shot's id and start, one «Line:» bullet per line, «Action:» only when the shot has one, «Text:» for a verbatim note, and
// the owner's comment in a bullet of its own; a value spanning lines keeps its continuation lines indented inside its bullet.
test("final fix 3: a two-line shot with dashes in its text and action, and a multi-line comment, keeps every part in its own bullet", async () => {
  const h = await harness();
  try {
    await h.writeEpisode([
      cardOf("SC-06.27", {
        start: "0:42",
        note: null,
        lines: [
          { speaker: "PLAYER-BIGSWORD", text: "Pull! Pull!", kind: "dialogue", delivery: "excited, O.S." },
          { speaker: "PIP", text: "Wait — not yet", kind: null, delivery: null },
        ],
        action: "Pip lunges at the rope —",
      }),
      cardOf("SC-06.28", { start: "0:45", note: null, lines: [{ speaker: "PIP", text: "Got it — I think." }] }),
    ]);
    const { review } = await h.service.submit({ channelId: CH, episodeId: "EP-06", source: { kind: "shot_cards", path: "99 Data Exchange/To Producer/ep01-shot-cards.json" } }, { tokenId: "tok" });
    h.tick(60_000);
    await h.service.saveDraft(CH, review.reviewId, {
      stamp: null,
      marks: [
        { shotId: "SC-06.27", verdict: "return", comment: "Too fast — hold the beat.\n- and the rope should snap\n## not a heading" },
        { shotId: "SC-06.28", verdict: "return", comment: "fine — but louder" },
      ],
    });
    await h.service.send(CH, review.reviewId, { sceneIds: ["SC-06"] }, "owner");
    const [notice] = scriptNoticesOf(CHANNEL, h.snap(CH), Date.parse("2026-12-08T00:00:00.000Z"));
    const text = renderDecisionNotice(notice);
    const section = text.slice(text.indexOf("## Scene `SC-06`"), text.indexOf("## Attachments"));
    assert.equal(
      section,
      [
        "## Scene `SC-06` -- returned",
        "",
        "- `SC-06.27` · 0:42",
        "  - Line: PLAYER-BIGSWORD (dialogue, excited, O.S.): Pull! Pull!",
        "  - Line: PIP: Wait — not yet",
        "  - Action: Pip lunges at the rope —",
        "  - Owner's comment: Too fast — hold the beat.",
        "    - and the rope should snap",
        "    ## not a heading",
        "- `SC-06.28` · 0:45",
        "  - Line: PIP: Got it — I think.",
        "  - Owner's comment: fine — but louder",
        "- ok: (none)",
        "- unseen: (none)",
        "",
        "",
      ].join("\n")
    );
  } finally {
    await rm(h.root, { recursive: true, force: true });
  }
});

test("final fix 3: a send recorded before the parts shows its whole text in one «Text:» bullet; CRLF in a comment stays inside", () => {
  const shot = { shotId: "SC-01.01", verdict: "return" as const, comment: "first\r\nsecond", contentHash: "h", imageless: false, start: "0:02", text: "PIP: hi\nAction: waves —" };
  const snapshot: ScriptReviewsSnapshot = { reviews: {}, decisions: { a: { id: "s1", reviewId: "scr_1", kind: "sent", by: "owner", at: "2026-12-08T10:00:00.000Z", device: "Mac", scenes: [{ sceneId: "SC-01", status: "returned", shots: [shot] }] } } };
  const text = renderDecisionNotice(scriptNoticesOf(CHANNEL, snapshot, 0)[0]);
  assert.ok(text.includes("- `SC-01.01` · 0:02\n  - Text: PIP: hi\n    Action: waves —\n  - Owner's comment: first\n    second\n- ok: (none)\n"), text);
});
