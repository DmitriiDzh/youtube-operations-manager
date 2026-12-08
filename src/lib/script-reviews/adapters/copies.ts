import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { workspaceRuleArgs } from "@/lib/review-items";
import { DATA_EXCHANGE_DIR_NAME, FROM_YTM_DIR_NAME, resolveFromYtmFolder } from "@/lib/workspace-exchange";
import { SCRIPT_REVIEW_COPY_FILE, SCRIPT_REVIEW_COPY_FOLDER, type ScriptReviewsPorts } from "../contracts";

// BL-295 (SCRIPT_SHOT_REVIEW_PLAN.md §2 "YTM's own copy", ADR 0080 decision 3): the validated text of a review, written once into the
// channel's `99 Data Exchange/From YTM/script-reviews/<reviewId>/cards.json` through the shared `workspace-exchange` folder rule (as
// clip attachments since BL-246): a fresh folder per review, a temporary name, the bytes re-read and re-hashed, then the rename. The
// Producer's own file can then be overwritten by its next resolver run; the screen and the Inbox read this copy.

const REVIEW_FOLDER = /^[A-Za-z0-9_-]{1,64}$/;
const sha256Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export function createScriptReviewCopies(): ScriptReviewsPorts["copies"] {
  async function remove(workspace: string, reviewId: string): Promise<void> {
    if (!REVIEW_FOLDER.test(reviewId)) return;
    const folder = await resolveFromYtmFolder({ ...workspaceRuleArgs(workspace), segments: [SCRIPT_REVIEW_COPY_FOLDER, reviewId], create: false }).catch(() => null);
    if (!folder) return;
    await rm(folder, { recursive: true, force: true });
    // The `script-reviews` folder goes too when this was its only review (rmdir refuses a folder that is not empty).
    await rmdir(path.dirname(folder)).catch(() => undefined);
  }

  return {
    async write(workspace, reviewId, bytes) {
      if (!REVIEW_FOLDER.test(reviewId)) throw new Error("not a review folder name");
      const parent = await resolveFromYtmFolder({ ...workspaceRuleArgs(workspace), segments: [SCRIPT_REVIEW_COPY_FOLDER], create: true });
      if (!parent) throw new Error("the script-reviews folder could not be made");
      // A fresh folder per review: an existing one (it never should) is refused rather than written into.
      await mkdir(path.join(parent, reviewId));
      try {
        const folder = await resolveFromYtmFolder({ ...workspaceRuleArgs(workspace), segments: [SCRIPT_REVIEW_COPY_FOLDER, reviewId], create: false });
        if (!folder) throw new Error("the review folder disappeared");
        const target = path.join(folder, SCRIPT_REVIEW_COPY_FILE);
        const temporary = path.join(folder, `.copy-${randomBytes(6).toString("hex")}.tmp`);
        await writeFile(temporary, bytes, { flag: "wx" });
        const written = new Uint8Array(await readFile(temporary));
        const sha256 = sha256Of(bytes);
        if (written.length !== bytes.length || sha256Of(written) !== sha256) throw new Error("the copy's written bytes differ");
        if (await lstat(target).catch(() => null)) throw new Error(`${SCRIPT_REVIEW_COPY_FILE} already exists`);
        await rename(temporary, target);
        return { relativePath: [DATA_EXCHANGE_DIR_NAME, FROM_YTM_DIR_NAME, SCRIPT_REVIEW_COPY_FOLDER, reviewId, SCRIPT_REVIEW_COPY_FILE].join("/"), sizeBytes: bytes.length, sha256 };
      } catch (error) {
        await remove(workspace, reviewId).catch(() => undefined);
        throw error;
      }
    },
    remove,
  };
}
