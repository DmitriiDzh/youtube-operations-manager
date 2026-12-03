import { randomBytes } from "node:crypto";
import { DRAFT_CHANNEL_ID_PREFIX } from "./constants";

/** BL-287: a fresh draft channel id -- 16 random bytes (128 bits) as exactly 22 base64url characters after `ytmdraft-`. */
export function newDraftChannelId(random: (size: number) => Buffer = randomBytes): string {
  return `${DRAFT_CHANNEL_ID_PREFIX}${random(16).toString("base64url").slice(0, 22)}`;
}
