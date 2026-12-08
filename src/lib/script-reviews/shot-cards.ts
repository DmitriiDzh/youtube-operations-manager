import { createHash } from "node:crypto";
import { hasControlCharacters } from "@/lib/review-items";
import { DomainError, SCRIPT_REVIEW_LIMITS, SHOT_ID_PATTERN, TEXT_SCENE_ID, type ScriptShot, type ScriptShotLine, type ScriptSourceKind } from "./contracts";

// BL-295 (SCRIPT_SHOT_REVIEW_PLAN.md §1, ADR 0080 decision 2): the ONE owner of the input contract -- the Producer's resolved
// shot-cards file (a bare array, or the `ytm-shot-cards/1` envelope) and the paragraph fallback of a script text. Pure: no file, no
// clock. A known field with a wrong type or out of range refuses the whole file (card index, shot, field); unknown fields are
// ignored and named once (`ignoredFields`). File order is shot order -- never sorted, never checked for increasing starts (an
// `approx` card's start may be earlier than the one before it).

export type ParsedScript = {
  kind: ScriptSourceKind;
  shots: ScriptShot[];
  /** Scene ids in order of first appearance. */
  scenes: string[];
  /** Unknown field names, sorted, distinct (`lines[].x` for a line's). */
  ignoredFields: string[];
};

export const SHOT_CARDS_FORMAT = "ytm-shot-cards/1";

const CARD_FIELDS = new Set(["shot", "scene", "imagePath", "seconds", "startSeconds", "start", "approx", "lines", "action", "note"]);
const LINE_FIELDS = new Set(["speaker", "text", "kind", "delivery"]);
const ENVELOPE_FIELDS = new Set(["format", "cards"]);

type Where = { index: number; shot: string | null };

function invalid(where: Where | null, field: string | null, reason: string): DomainError {
  const at = where ? `card ${where.index}${where.shot ? ` (${where.shot})` : ""}` : "the file";
  return new DomainError({
    code: "script_review_cards_invalid",
    message: `The shot cards file is not valid: ${at}${field ? `, field ${field}` : ""}: ${reason}`,
    details: { index: where?.index ?? null, shot: where?.shot ?? null, field, reason },
  });
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** A line break written as CRLF or CR is a line break. */
const normalizeBreaks = (value: string) => value.replace(/\r\n?/g, "\n");

/**
 * An optional text field: absent, null, "" or only whitespace = none (null); otherwise trimmed, at most `max` characters, no control
 * character (a line break only when `breaks`).
 */
function optionalText(card: Record<string, unknown>, field: string, max: number, breaks: boolean, where: Where, label = field): string | null {
  const raw = card[field];
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw invalid(where, label, "must be a string");
  const value = normalizeBreaks(raw).trim();
  if (value.length === 0) return null;
  if (value.length > max) throw invalid(where, label, `at most ${max} characters`);
  if (hasControlCharacters(value, breaks)) throw invalid(where, label, breaks ? "control characters (other than a line break)" : "control characters or a line break");
  return value;
}

function id(card: Record<string, unknown>, field: string, where: Where): string {
  const raw = card[field];
  if (typeof raw !== "string" || !SHOT_ID_PATTERN.test(raw)) throw invalid(where, field, "letters, digits, '.', '_' or '-', starting with a letter or digit, at most 40");
  return raw;
}

/** `m:ss` (minutes any number) or `h:mm:ss`, seconds optionally with a fraction; null when not of that form. */
export function secondsOfClock(value: string): number | null {
  const short = /^(\d{1,4}):([0-5]\d(?:\.\d+)?)$/.exec(value);
  if (short) return Number(short[1]) * 60 + Number(short[2]);
  const long = /^(\d{1,3}):([0-5]\d):([0-5]\d(?:\.\d+)?)$/.exec(value);
  if (long) return Number(long[1]) * 3600 + Number(long[2]) * 60 + Number(long[3]);
  return null;
}

function startOf(card: Record<string, unknown>, where: Where): number {
  const inRange = (n: number) => Number.isFinite(n) && n >= 0 && n <= SCRIPT_REVIEW_LIMITS.startMaxSeconds;
  let fromClock: number | null = null;
  if (card.start !== undefined && card.start !== null) {
    if (typeof card.start !== "string") throw invalid(where, "start", "must be a string m:ss or h:mm:ss");
    fromClock = secondsOfClock(card.start);
    if (fromClock === null || !inRange(fromClock)) throw invalid(where, "start", "must be m:ss or h:mm:ss");
  }
  if (card.startSeconds !== undefined && card.startSeconds !== null) {
    // Both may be present and differ (the resolver's `start` is rounded): startSeconds is the precise one and wins.
    if (typeof card.startSeconds !== "number" || !inRange(card.startSeconds)) throw invalid(where, "startSeconds", `a number 0-${SCRIPT_REVIEW_LIMITS.startMaxSeconds}`);
    return card.startSeconds;
  }
  if (fromClock === null) throw invalid(where, "startSeconds", "startSeconds or start is required");
  return fromClock;
}

function linesOf(card: Record<string, unknown>, where: Where, ignored: Set<string>): ScriptShotLine[] {
  const raw = card.lines;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw invalid(where, "lines", "must be an array");
  if (raw.length > SCRIPT_REVIEW_LIMITS.linesPerShot) throw invalid(where, "lines", `at most ${SCRIPT_REVIEW_LIMITS.linesPerShot} lines`);
  return raw.map((line, i) => {
    const label = (field: string) => `lines[${i}].${field}`;
    if (!isRecord(line)) throw invalid(where, `lines[${i}]`, "must be an object");
    for (const key of Object.keys(line)) if (!LINE_FIELDS.has(key)) ignored.add(`lines[].${key}`);
    const text = optionalText(line, "text", SCRIPT_REVIEW_LIMITS.lineText, true, where, label("text"));
    if (text === null) throw invalid(where, label("text"), `1-${SCRIPT_REVIEW_LIMITS.lineText} characters`);
    return {
      speaker: optionalText(line, "speaker", SCRIPT_REVIEW_LIMITS.speaker, false, where, label("speaker")),
      text,
      kind: optionalText(line, "kind", SCRIPT_REVIEW_LIMITS.kind, false, where, label("kind")),
      delivery: optionalText(line, "delivery", SCRIPT_REVIEW_LIMITS.delivery, false, where, label("delivery")),
    };
  });
}

function cardOf(card: unknown, index: number, seen: Set<string>, ignored: Set<string>): ScriptShot {
  if (!isRecord(card)) throw invalid({ index, shot: null }, null, "a card must be an object");
  const where: Where = { index, shot: typeof card.shot === "string" ? card.shot : null };
  for (const key of Object.keys(card)) if (!CARD_FIELDS.has(key)) ignored.add(key);
  const shotId = id(card, "shot", where);
  if (seen.has(shotId)) throw invalid(where, "shot", "the same shot id is already in the file");
  seen.add(shotId);
  const sceneId = id(card, "scene", where);
  const imagePath = card.imagePath;
  if (typeof imagePath !== "string" || imagePath.length === 0 || imagePath.length > SCRIPT_REVIEW_LIMITS.imagePath) {
    throw invalid(where, "imagePath", `a path relative to the channel folder, 1-${SCRIPT_REVIEW_LIMITS.imagePath} characters`);
  }
  if (hasControlCharacters(imagePath, false)) throw invalid(where, "imagePath", "control characters");
  const seconds = card.seconds;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0 || seconds > SCRIPT_REVIEW_LIMITS.shotSeconds) {
    throw invalid(where, "seconds", `a number 0-${SCRIPT_REVIEW_LIMITS.shotSeconds}`);
  }
  const startSeconds = startOf(card, where);
  if (card.approx !== undefined && card.approx !== null && typeof card.approx !== "boolean") throw invalid(where, "approx", "must be true or false");
  return {
    shotId,
    sceneId,
    imagePath,
    seconds,
    startSeconds,
    approx: card.approx === true,
    lines: linesOf(card, where, ignored),
    action: optionalText(card, "action", SCRIPT_REVIEW_LIMITS.action, true, where),
    note: optionalText(card, "note", SCRIPT_REVIEW_LIMITS.note, true, where),
  };
}

const scenesOf = (shots: readonly ScriptShot[]) => [...new Set(shots.map((s) => s.sceneId))];

/** The shot-cards file's value (already JSON-parsed): a bare array of cards or the `ytm-shot-cards/1` envelope. */
export function parseShotCards(value: unknown): ParsedScript {
  const ignored = new Set<string>();
  let cards: unknown;
  if (Array.isArray(value)) {
    cards = value;
  } else if (isRecord(value) && value.format === SHOT_CARDS_FORMAT && Array.isArray(value.cards)) {
    for (const key of Object.keys(value)) if (!ENVELOPE_FIELDS.has(key)) ignored.add(key);
    cards = value.cards;
  } else {
    throw invalid(null, null, `a JSON array of cards or { "format": "${SHOT_CARDS_FORMAT}", "cards": [...] }`);
  }
  const list = cards as unknown[];
  if (list.length === 0) {
    throw new DomainError({ code: "script_review_no_shots", message: "The shot cards file has no cards: submit the episode text with source.kind: text", details: { hint: "submit the episode text with `source.kind: text`" } });
  }
  if (list.length > SCRIPT_REVIEW_LIMITS.shots) throw invalid(null, "cards", `at most ${SCRIPT_REVIEW_LIMITS.shots} cards (this file has ${list.length})`);
  const seen = new Set<string>();
  const shots = list.map((card, index) => cardOf(card, index, seen, ignored));
  return { kind: "shot_cards", shots, scenes: scenesOf(shots), ignoredFields: [...ignored].sort() };
}

/** The shot-cards file's text (UTF-8 already decoded; a leading BOM is ignored). */
export function parseShotCardsJson(text: string): ParsedScript {
  let value: unknown;
  try {
    value = JSON.parse(text.replace(/^﻿/, ""));
  } catch (error) {
    throw invalid(null, null, `not JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  return parseShotCards(value);
}

/**
 * The paragraph fallback (§1): the text split on one or more blank (whitespace-only) lines, each paragraph trimmed, empty ones dropped;
 * ids P-001, P-002... in order; one group `TEXT`. Shown as plain text (a `#` heading stays literal).
 */
export function splitParagraphs(text: string): ParsedScript {
  const lines = normalizeBreaks(text.replace(/^﻿/, "")).split("\n");
  const paragraphs: string[] = [];
  let current: string[] = [];
  const flush = () => {
    const joined = current.join("\n").trim();
    if (joined.length > 0) paragraphs.push(joined);
    current = [];
  };
  for (const line of lines) {
    if (line.trim().length === 0) flush();
    else current.push(line);
  }
  flush();
  if (paragraphs.length === 0) throw new DomainError({ code: "script_review_empty", message: "The script text has no paragraphs", details: {} });
  if (paragraphs.length > SCRIPT_REVIEW_LIMITS.shots) throw invalid(null, "paragraphs", `at most ${SCRIPT_REVIEW_LIMITS.shots} paragraphs (this text has ${paragraphs.length})`);
  const shots = paragraphs.map((paragraph, i): ScriptShot => {
    const shotId = `P-${String(i + 1).padStart(3, "0")}`;
    const where = { index: i, shot: shotId };
    if (paragraph.length > SCRIPT_REVIEW_LIMITS.paragraph) throw invalid(where, "text", `a paragraph is at most ${SCRIPT_REVIEW_LIMITS.paragraph} characters`);
    if (hasControlCharacters(paragraph, true)) throw invalid(where, "text", "control characters (other than a line break)");
    return { shotId, sceneId: TEXT_SCENE_ID, imagePath: null, seconds: null, startSeconds: null, approx: false, lines: [], action: null, note: paragraph };
  });
  return { kind: "text", shots, scenes: [TEXT_SCENE_ID], ignoredFields: [] };
}

/**
 * A shot's content hash (§2): SHA-256 of its normalized text (lines, action, note -- as validated, so an ignored field, `action: ""` and
 * an absent action give the same hash) and its frame's SHA-256 (null without one). Stage 3's carry-over compares it across versions.
 */
export function contentHashOf(shot: Pick<ScriptShot, "lines" | "action" | "note">, imageSha256: string | null): string {
  const canonical = JSON.stringify(["ytm-shot-content/1", shot.lines.map((l) => [l.speaker, l.text, l.kind, l.delivery]), shot.action, shot.note, imageSha256]);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Review fix 5: the content hash that every shot with no text (no lines, no action, no note) and no frame shares. Such a shot says
 * nothing that an earlier «ок» could have approved, so it never carries one (`carryOverOf`); the owner answers it himself. Timing
 * (start, duration, «≈») is not content and never blocks a carry-over (ADR 0080: "the same content").
 */
export const EMPTY_SHOT_CONTENT_HASH = contentHashOf({ lines: [], action: null, note: null }, null);
