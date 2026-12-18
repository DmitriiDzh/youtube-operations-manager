import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { DomainError } from "@/lib/shared-domain";

/**
 * BL-300 (ADR 0083): reads a finished agent-role sound file for hand-over. The file must be a regular file (not a symbolic link) whose
 * REAL path -- every folder on the way resolved -- lies inside the role's own real output folder, so a linked job folder or file
 * cannot hand out anything else on the computer. The size is checked before reading and again on the open file (a file that grew in
 * between is refused, never read past the bound).
 */
export async function readAgentOutputFile(filePath: string, maxBytes: number, root: string): Promise<{ data: Buffer } | { tooLarge: number }> {
  const refused = (why: string) => new DomainError({ code: "elevenlabs_output_failed", message: `The output file is not available (${why}).` });
  const info = await lstat(filePath).catch(() => null);
  if (!info || !info.isFile()) throw refused(info?.isSymbolicLink() ? "a symbolic link" : "not a regular file");
  const real = await Promise.all([realpath(root), realpath(filePath)]).catch(() => null);
  const relative = real ? path.relative(real[0], real[1]) : "..";
  if (!real || relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) throw refused("outside the role's folder");
  if (info.size > maxBytes) return { tooLarge: info.size };
  const handle = await open(real[1], "r");
  try {
    const size = (await handle.stat()).size;
    if (size > maxBytes) return { tooLarge: size };
    const data = Buffer.alloc(size);
    const { bytesRead } = await handle.read(data, 0, size, 0);
    return { data: data.subarray(0, bytesRead) };
  } finally {
    await handle.close();
  }
}
