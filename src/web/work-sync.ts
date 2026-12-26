import type { MemoryFs } from "unkernel/web";
import { api, WorkConflict } from "./api";

const maxFile = 2 * 1024 * 1024;
const maxTotal = 16 * 1024 * 1024;
const same = (a?: Uint8Array, b?: Uint8Array) =>
  a === b || (!!a && !!b && a.length === b.length && a.every((v, i) => v === b[i]));

export async function revision(data: Uint8Array) {
  const hash = await crypto.subtle.digest("SHA-256", new Uint8Array(data).buffer);
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
}

// MemoryFs emits guest changes only. Remember exactly which bytes we observed
// on both sides, even when the guest keeps editing during an HTTP request.
export class WorkMirror {
  private base = new Map<string, Uint8Array>();
  private directories = new Set<string>();
  private queue = Promise.resolve();
  constructor(private id: string, private fs: MemoryFs) {}

  sync(pull = false) {
    const task = this.queue.then(() => this.reconcile(pull));
    this.queue = task.then(() => {}, () => {});
    return task;
  }

  private local(path: string) {
    const stat = this.fs.stat("/" + path);
    if (!stat) return;
    if (stat.type !== "file") throw new Error("File type changed in /work/" + path);
    if ((stat.size ?? 0) > maxFile) throw new Error("Browser sync limit is 2 MiB per file. Reduce /work/" + path);
    return this.fs.readFile("/" + path);
  }

  private async reconcile(pull: boolean) {
    const copies: string[] = [];
    const paths = new Set(this.base.keys());
    let total = 0;
    const scan = async (dir: string): Promise<void> => {
      for (const name of this.fs.list("/" + dir)) {
        const path = dir ? dir + "/" + name : name;
        const st = this.fs.stat("/" + path);
        if (st?.type === "dir") {
          if (!this.directories.has(path)) {
            await api.mkdir(this.id, path);
            this.directories.add(path);
          }
          await scan(path);
        } else if (st?.type === "file") {
          total += st.size ?? 0;
          if (total > maxTotal) throw new Error("Browser sync limit is 16 MiB. Reduce /work before stopping.");
          paths.add(path);
        }
      }
    };
    await scan("");
    for (const path of paths) {
      const before = this.base.get(path);
      const data = this.local(path);
      if (same(before, data)) continue;
      const expected = before ? await revision(before) : "new";
      try {
        if (data) {
          await api.uploadFile(this.id, path, new Blob([new Uint8Array(data).buffer]), expected);
          this.base.set(path, data);
        } else {
          await api.deleteFile(this.id, path, expected);
          this.base.delete(path);
        }
      } catch (e) {
        if (!(e instanceof WorkConflict)) throw e;
        // The server wins at the original path. Preserve the guest version first.
        if (data) {
          const copy = "conflict-" + crypto.randomUUID() + "-" + path.split("/").pop()!.slice(-60);
          await api.uploadFile(this.id, copy, new Blob([new Uint8Array(data).buffer]), "new");
          copies.push(copy);
        } else copies.push("kept server change to " + path);
        pull = true;
        if (data) this.base.set(path, data);
        else this.base.delete(path);
      }
    }
    if (pull) await this.pull();
    return copies;
  }

  private async pull() {
    const remote = new Map<string, Uint8Array>();
    const dirs = new Set<string>();
    let total = 0;
    const read = async (dir: string): Promise<void> => {
      const { files } = await api.listFiles(this.id, dir);
      for (const f of files) {
        if (f.type === "directory") {
          dirs.add(f.path);
          await read(f.path);
        } else if (f.type === "file") {
          if (f.size > maxFile || total + f.size > maxTotal)
            throw new Error("Browser /work supports 2 MiB per file and 16 MiB total. Move larger files before syncing.");
          const res = await fetch(api.downloadUrl(this.id, f.path), { credentials: "same-origin", cache: "no-store" });
          if (!res.ok || res.headers.get("content-type")?.includes("text/html")) throw new Error("Could not load /work/" + f.path + ". Retry sync.");
          const data = new Uint8Array(await res.arrayBuffer());
          total += data.length;
          remote.set(f.path, data);
        }
      }
    };
    await read("");
    for (const dir of dirs) this.fs.mkdirp("/" + dir);
    // Apply synchronously. Changes made during the download stay dirty.
    for (const path of new Set([...this.base.keys(), ...remote.keys()])) {
      const data = remote.get(path);
      const local = this.local(path);
      if (!same(local, this.base.get(path))) continue;
      if (!same(local, data)) {
        if (data) this.fs.writeFile("/" + path, data);
        else this.fs.rm("/" + path, { force: true });
      }
      if (data) this.base.set(path, data);
      else this.base.delete(path);
    }
    for (const dir of [...this.directories].reverse()) {
      if (!dirs.has(dir) && this.fs.stat("/" + dir)?.type === "dir" && !this.fs.list("/" + dir).length)
        this.fs.rm("/" + dir);
    }
    this.directories = dirs;
  }
}
