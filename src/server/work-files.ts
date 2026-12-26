import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

export function fileRevision(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

export class WorkConflict extends Error {
  constructor() {
    super("The file changed elsewhere. Your changes are still open. Copy your draft before reopening the latest file.");
  }
}

// Serialize browser uploads and editor writes for each path. Keep legacy API
// callers without a precondition working, but never follow a link at the leaf.
const pending = new Map<string, Promise<unknown>>();
export async function changeWorkFile(file: string, bytes: Buffer | null, expected?: string) {
  const previous = pending.get(file);
  const task = (async () => {
    await previous?.catch(() => {});
    const existing = await fsp.lstat(file).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
      return null;
    });
    if (existing && !existing.isFile()) throw new Error("Target is not a regular file");
    const dir = path.dirname(file);
    const temp = path.join(dir, `.kernbox-edit-${crypto.randomUUID()}.tmp`);
    const mode = existing ? existing.mode & 0o777 : 0o644;
    if (bytes) await fsp.mkdir(dir, { recursive: true });
    try {
      if (bytes) {
        const out = await fsp.open(temp, "wx", mode);
        try {
          await out.writeFile(bytes);
          await out.chmod(mode);
        } finally {
          await out.close();
        }
      }
      if (expected !== undefined) {
        if (!existing) {
          if (expected !== "new") throw new WorkConflict();
        } else {
          if (expected === "new" || existing.size > 2 * 1024 * 1024) throw new WorkConflict();
          const input = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
          try {
            if (fileRevision(await input.readFile()) !== expected) throw new WorkConflict();
          } finally {
            await input.close();
          }
        }
      }
      if (!bytes) {
        await fsp.unlink(file);
      } else if (expected === "new") {
        try {
          await fsp.link(temp, file);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new WorkConflict();
          throw err;
        }
      } else {
        await fsp.rename(temp, file);
      }
    } finally {
      if (bytes) await fsp.unlink(temp).catch(() => {});
    }
  })();
  pending.set(file, task);
  try {
    await task;
  } finally {
    if (pending.get(file) === task) pending.delete(file);
  }
}
