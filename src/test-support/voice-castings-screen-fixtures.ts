import type { CastingDto, VariantDto } from "@/components/voice-castings-model";

// BL-296: what the owner route answers for one casting (`OwnerVoiceCastingView`), built by hand for the screen's tests and screenshots.

export function variantOf(index: number, extra: Partial<VariantDto> = {}): VariantDto {
  const letter = String.fromCharCode(65 + index);
  return {
    variantId: `v${index + 1}`,
    letter,
    audioPath: `08 Voices/PLAYER-A/${letter.toLowerCase()}.mp3`,
    label: null,
    text: null,
    note: null,
    sizeBytes: 240_000,
    sha256: String(index).repeat(64).slice(0, 64),
    durationSeconds: 14 + index,
    file: "ok",
    ...extra,
  };
}

export function castingOf(extra: Partial<CastingDto> = {}, variants: VariantDto[] = [variantOf(0, { label: "Nova" }), variantOf(1, { label: "Onyx", note: "warmer, a little older" }), variantOf(2, { label: "Sage" })]): CastingDto {
  return {
    castingId: "vc_test",
    channelId: "UC_test",
    character: "PLAYER-A",
    round: 1,
    testText: "Respawn in three… two…\nWait. It swings left-handed.",
    note: "The boy is 12; the line should sound curious, not scared.",
    variants,
    requestId: null,
    submittedAt: "2026-12-08T10:00:00.000Z",
    device: "Mac",
    status: "pending",
    pickedVariantId: null,
    comment: null,
    decidedAt: null,
    decidedOn: null,
    decisionId: null,
    ...extra,
  };
}
