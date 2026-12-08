import type { UiTextKey } from "@/lib/ui-text";

// BL-296 (ADR 0081, VOICE_CASTING_REVIEW_PLAN.md §3): the pure rules of Медиа → «Кастинг» -- a casting as the owner's route sends it,
// when each of the two answers can be sent, the answer's body, the player's address and the error texts. Kept apart from the panel so
// it is tested without a browser.

export type CastingStatus = "pending" | "picked" | "returned" | "withdrawn";
export type VoiceFileState = "ok" | "missing" | "changed";

export type VariantDto = {
  variantId: string;
  letter: string;
  audioPath: string;
  label: string | null;
  text: string | null;
  note: string | null;
  sizeBytes: number;
  sha256: string;
  durationSeconds: number;
  /** This computer's copy -- checked only while the casting waits; null otherwise. */
  file: VoiceFileState | null;
};

export type CastingDto = {
  castingId: string;
  /** BL-297: the series episode the Producer named, else null (absent from an older server). */
  episodeId?: string | null;
  channelId: string;
  character: string;
  round: number;
  testText: string | null;
  note: string | null;
  variants: VariantDto[];
  requestId: string | null;
  submittedAt: string;
  device: string | null;
  status: CastingStatus;
  pickedVariantId: string | null;
  comment: string | null;
  decidedAt: string | null;
  decidedOn: string | null;
  decisionId: string | null;
};

/** «Отправить выбор» needs a pending casting, a chosen variant of it, and that variant's file here to be the submitted one. */
export function pickReady(casting: CastingDto, selectedVariantId: string | null): boolean {
  if (casting.status !== "pending" || !selectedVariantId) return false;
  const variant = casting.variants.find((v) => v.variantId === selectedVariantId);
  return variant !== undefined && variant.file === "ok";
}

/** «Вернуть» needs a pending casting and words on what to change. */
export function returnReady(casting: CastingDto, comment: string): boolean {
  return casting.status === "pending" && comment.trim().length > 0;
}

/** The body of the owner's answer (the route's contract): a pick names one variant; a return carries no variant. */
export function decisionBody(action: "pick" | "return", selectedVariantId: string | null, comment: string): Record<string, unknown> {
  const words = comment.trim();
  return action === "pick" ? { action, variantId: selectedVariantId, comment: words.length > 0 ? words : null } : { action, comment: words };
}

/** The variant's audio from this computer's copy (the owner's route, HTTP Range). */
export function audioSrcOf(base: string, castingId: string, variantId: string): string {
  return `${base}/${encodeURIComponent(castingId)}/variants/${encodeURIComponent(variantId)}/audio`;
}

/** A duration as m:ss (14.5 → "0:15"; 75 → "1:15"). */
export function durationLabel(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/** The variant the owner picked, or null. */
export function pickedVariantOf(casting: CastingDto): VariantDto | null {
  return casting.pickedVariantId ? (casting.variants.find((v) => v.variantId === casting.pickedVariantId) ?? null) : null;
}

const ERROR_KEYS: Readonly<Record<string, UiTextKey>> = Object.freeze({
  voice_casting_not_pending: "voiceCastings.error.notPending",
  voice_casting_file_missing: "voiceCastings.error.fileMissing",
  voice_casting_file_changed: "voiceCastings.error.fileChanged",
});

/** The text of a refused answer: a known code has its own words; anything else the generic line with the server's message. */
export function errorTextKeyOf(body: { error?: string; message?: string }, status: number): { key: UiTextKey; params?: Record<string, string> } {
  const known = body.error && Object.hasOwn(ERROR_KEYS, body.error) ? ERROR_KEYS[body.error] : null;
  return known ? { key: known } : { key: "voiceCastings.error.generic", params: { message: body.message ?? body.error ?? String(status) } };
}

/** One player at a time: every other player that is playing is paused (the one just started keeps playing). */
export function pauseOthers<T extends { paused: boolean; pause(): void }>(players: Iterable<T>, playing: T): void {
  for (const player of players) if (player !== playing && !player.paused) player.pause();
}
