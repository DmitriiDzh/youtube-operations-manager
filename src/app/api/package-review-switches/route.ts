import { createPackageReviewSwitchesHandlers } from "../channels/[channelId]/package-reviews/handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// BL-283 (ADR 0070 amendment 2026-12-02): the owner's review switch of every connected channel -- Settings «Проверка видео до публикации».
export const GET = createPackageReviewSwitchesHandlers().list;
export const PUT = createPackageReviewSwitchesHandlers().set;
