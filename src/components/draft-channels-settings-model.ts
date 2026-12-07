import { PRODUCER_DRAFT_KEY_LABEL } from "@/lib/agent-tokens/contracts";
import type { UiTextKey } from "@/lib/ui-text";

// BL-290 stage 3 (PRODUCER_DRAFT_CREATE_PLAN.md D8, D9; ADR 0079 Amendment 1; RISK-167): what Settings → Каналы → «Черновые каналы»
// says about who made a draft and who issued its key. Pure, so the choice is tested without rendering. The owner sees at a glance
// which drafts the Producer made (and on which computer), the language the Producer gave (stored and shown only, never sent to
// YouTube) and which draft key the Producer issued.

/** One draft as `GET /api/draft-channels` returns it (the fields this card reads). Absent fields come from an older server. */
export type DraftChannelView = {
  draftId: string;
  title: string;
  createdAt: string;
  createdOn: string | null;
  state?: string;
  createdBy?: "owner" | "producer";
  language?: string | null;
};

/** The card's second line: the owner's drafts keep «Создан {date}»; a Producer draft says so, with the computer when it is known. */
export function draftOriginLine(draft: Pick<DraftChannelView, "createdBy" | "createdOn">, date: string): { key: UiTextKey; values: Record<string, string> } {
  if (draft.createdBy !== "producer") return { key: "settingsCards.draftChannels.createdOn", values: { date } };
  const host = draft.createdOn?.trim() ?? "";
  return host === ""
    ? { key: "settingsCards.draftChannels.createdByProducer", values: { date } }
    : { key: "settingsCards.draftChannels.createdByProducerOn", values: { date, host } };
}

const languageNames = new Map<string, Intl.DisplayNames | null>();

/** «японский (ja)» in the interface language; the tag alone when the runtime has no name for it. Null when the draft has none. */
export function draftLanguageLabel(language: string | null | undefined, uiLanguage: string): string | null {
  const tag = language?.trim() ?? "";
  if (tag === "") return null;
  if (!languageNames.has(uiLanguage)) {
    languageNames.set(uiLanguage, typeof Intl.DisplayNames === "function" ? new Intl.DisplayNames([uiLanguage], { type: "language", fallback: "none" }) : null);
  }
  let name: string | undefined;
  try {
    name = languageNames.get(uiLanguage)?.of(tag);
  } catch {
    name = undefined;
  }
  return name && name.toLowerCase() !== tag.toLowerCase() ? `${name} (${tag})` : tag;
}

/** Whether a key row was issued by the Producer's path (create or rotate): it is about the key, not about who made the draft. */
export function isProducerIssuedKey(label: string | null | undefined): boolean {
  return label === PRODUCER_DRAFT_KEY_LABEL;
}
