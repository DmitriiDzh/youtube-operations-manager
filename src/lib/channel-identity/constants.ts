/** BL-287 (ADR 0079): the draft channel id prefix and shape, shared by every file of this module (no imports: no cycles). */
export const DRAFT_CHANNEL_ID_PREFIX = "ytmdraft-";

/** A well-formed draft id: the prefix and exactly 22 base64url characters (16 random bytes). */
export const DRAFT_CHANNEL_ID_PATTERN = /^ytmdraft-[A-Za-z0-9_-]{22}$/;
