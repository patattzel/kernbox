import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import type { DesktopBackend, DesktopSizePreset, DistroId, InstanceSnapshotSummary } from "./types.js";

const execFileAsync = promisify(execFile);
const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);

const SNAPSHOT_ID_RE = /^[a-z0-9][a-z0-9-]{2,63}$/;

export interface StoredSnapshotMeta {
  id: string;
  name: string;
  createdAt: string;
  sizeBytes: number;
  ramSnapBytes: number;
  diskSnapBytes: number;
  unkernelVersion: string;
  fingerprint: string;
  distro: DistroId;
  cpus: number;
  memoryMiB: number;
  diskSizeGiB?: number;
  desktop: boolean;
  desktopSize: DesktopSizePreset;
  desktopBackend?: DesktopBackend;
  network: boolean;
  mac: string;
  hasTailscale: boolean;
  hasNetBird: boolean;
  terminalTitles?: Record<string, string>;
}

export function isValidSnapshotId(id: string): boolean {
  return SNAPSHOT_ID_RE.test(id);
}

export function generateSnapshotId(name: string): string {
  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "snap";
  const rand = crypto.randomBytes(4).toString("hex");
  return `${slug}-${rand}`;
}

/**
 * Deterministic locally-administered unicast MAC address per instance ID
 * (`02:4b:42:xx:yy:zz`, "KB" = Kernbox) so snapshot restores always match
 * the exact network MAC recorded in `KernelSnapshot`.
 */
export function deterministicMacForInstance(instanceId: string): string {
  const hash = crypto.createHash("sha256").update(`kernbox-mac:${instanceId}`).digest();
  const b3 = hash[0].toString(16).padStart(2, "0");
  const b4 = hash[1].toString(16).padStart(2, "0");
  const b5 = hash[2].toString(16).padStart(2, "0");
  return `02:4b:42:${b3}:${b4}:${b5}`;
}

/**
 * Copies a sparse disk image preserving both sparseness (holes) and exact
 * nanosecond mtime timestamps (required by unkernel's `.kwsnap` disk identity check).
 */
export async function copySparseFilePreserve(src: string, dst: string): Promise<void> {
  await fsp.mkdir(path.dirname(dst), { recursive: true });
  try {
    await execFileAsync("cp", ["--sparse=always", "--reflink=auto", "--preserve=timestamps", src, dst]);
  } catch {
    // JS Date rounds the mtime, which invalidates the disk identity on restore.
    // BSD cp on APFS can clone the sparse image and retain nanoseconds.
    if (process.platform === "darwin") await execFileAsync("/bin/cp", ["-cp", src, dst]);
    else await execFileAsync("cp", ["-p", src, dst]);
  }
  const [source, copy] = await Promise.all([fsp.stat(src, { bigint: true }), fsp.stat(dst, { bigint: true })]);
  if (source.size !== copy.size || source.mtimeNs !== copy.mtimeNs) {
    throw new Error("Snapshot copy did not retain the disk size and exact modification time");
  }
}

async function allocatedBytes(filePath: string): Promise<number> {
  try {
    const st = await fsp.stat(filePath);
    if (typeof st.blocks === "number" && st.blocks > 0) {
      return st.blocks * 512;
    }
    return st.size;
  } catch {
    return 0;
  }
}

export interface SnapshotPaths {
  dir: string;
  metaPath: string;
  vmSnapPath: string;
  diskImgPath: string;
  diskKwsnapPath: string;
}

export class SnapshotStore {
  snapshotsRoot(instanceDir: string): string {
    return path.join(instanceDir, "snapshots");
  }

  snapshotPaths(instanceDir: string, snapshotId: string): SnapshotPaths {
    if (!isValidSnapshotId(snapshotId)) {
      throw new Error(`Invalid snapshot ID: ${snapshotId}`);
    }
    const dir = path.join(this.snapshotsRoot(instanceDir), snapshotId);
    return {
      dir,
      metaPath: path.join(dir, "meta.json"),
      vmSnapPath: path.join(dir, "vm.snap"),
      diskImgPath: path.join(dir, "kwdata.img"),
      diskKwsnapPath: path.join(dir, "kwdata.img.kwsnap")
    };
  }

  async list(instanceDir: string, currentUnkernelVersion: string): Promise<InstanceSnapshotSummary[]> {
    const root = this.snapshotsRoot(instanceDir);
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(root, { withFileTypes: true });
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }

    const out: InstanceSnapshotSummary[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !isValidSnapshotId(entry.name)) continue;
      const meta = await this.readMeta(instanceDir, entry.name);
      if (!meta) continue;
      out.push(this.toSummary(meta, currentUnkernelVersion));
    }
    out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return out;
  }

  async readMeta(instanceDir: string, snapshotId: string): Promise<StoredSnapshotMeta | null> {
    if (!isValidSnapshotId(snapshotId)) return null;
    const { metaPath, vmSnapPath, diskImgPath } = this.snapshotPaths(instanceDir, snapshotId);
    try {
      const raw = await fsp.readFile(metaPath, "utf8");
      const parsed = JSON.parse(raw) as StoredSnapshotMeta;
      if (parsed.id !== snapshotId) return null;
      if (!fs.existsSync(vmSnapPath) || !fs.existsSync(diskImgPath)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  async count(instanceDir: string): Promise<number> {
    const list = await this.list(instanceDir, "");
    return list.length;
  }

  async countIncompatible(instanceDir: string, currentUnkernelVersion: string): Promise<number> {
    if (!currentUnkernelVersion) return 0;
    const list = await this.list(instanceDir, currentUnkernelVersion);
    return list.filter((s) => !s.compatible).length;
  }

  async removeIncompatible(instanceDir: string, currentUnkernelVersion: string): Promise<number> {
    if (!currentUnkernelVersion) return 0;
    const list = await this.list(instanceDir, currentUnkernelVersion);
    let removed = 0;
    for (const s of list) {
      if (!s.compatible && (await this.remove(instanceDir, s.id))) {
        removed += 1;
      }
    }
    return removed;
  }

  toSummary(meta: StoredSnapshotMeta, currentUnkernelVersion: string): InstanceSnapshotSummary {
    return {
      id: meta.id,
      name: meta.name,
      createdAt: meta.createdAt,
      sizeBytes: meta.sizeBytes,
      ramSnapBytes: meta.ramSnapBytes,
      diskSnapBytes: meta.diskSnapBytes,
      unkernelVersion: meta.unkernelVersion,
      compatible: !currentUnkernelVersion || meta.unkernelVersion === currentUnkernelVersion,
      distro: meta.distro,
      cpus: meta.cpus,
      memoryMiB: meta.memoryMiB,
      diskSizeGiB: meta.diskSizeGiB,
      desktop: meta.desktop
    };
  }

  /**
   * Saves a committed VM snapshot (`vm.snap`) + sparse timestamp-preserved copy of `kwdata.img`
   * and its `.kwsnap` companion file.
   */
  async writeSnapshot(params: {
    instanceDir: string;
    snapshotId: string;
    name: string;
    encodedVmSnap: Uint8Array;
    sourceDataImgPath: string;
    meta: Omit<StoredSnapshotMeta, "id" | "name" | "createdAt" | "sizeBytes" | "ramSnapBytes" | "diskSnapBytes">;
  }): Promise<StoredSnapshotMeta> {
    const sp = this.snapshotPaths(params.instanceDir, params.snapshotId);
    await fsp.mkdir(sp.dir, { recursive: true, mode: 0o700 });

    try {
      const compressedSnap = await gzipAsync(params.encodedVmSnap, { level: 3 });
      await fsp.writeFile(sp.vmSnapPath, compressedSnap, { mode: 0o600 });
      await copySparseFilePreserve(params.sourceDataImgPath, sp.diskImgPath);
      await fsp.chmod(sp.diskImgPath, 0o600).catch(() => {});

      const srcKwsnap = `${params.sourceDataImgPath}.kwsnap`;
      if (fs.existsSync(srcKwsnap)) {
        await fsp.copyFile(srcKwsnap, sp.diskKwsnapPath);
        await fsp.chmod(sp.diskKwsnapPath, 0o600).catch(() => {});
      }

      const ramSnapBytes = compressedSnap.byteLength;
      const diskSnapBytes = await allocatedBytes(sp.diskImgPath);
      const stored: StoredSnapshotMeta = {
        ...params.meta,
        id: params.snapshotId,
        name: params.name,
        createdAt: new Date().toISOString(),
        ramSnapBytes,
        diskSnapBytes,
        sizeBytes: ramSnapBytes + diskSnapBytes
      };

      const tmpMeta = `${sp.metaPath}.tmp`;
      await fsp.writeFile(tmpMeta, JSON.stringify(stored, null, 2) + "\n", { mode: 0o600 });
      await fsp.rename(tmpMeta, sp.metaPath);
      return stored;
    } catch (err) {
      await fsp.rm(sp.dir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  /**
   * Restores the snapshot's sparse `kwdata.img` (+ `.kwsnap`) back into the instance's
   * active disk path while preserving exact nanosecond timestamps.
   */
  async restoreDiskFiles(instanceDir: string, snapshotId: string, targetDataImgPath: string): Promise<void> {
    const sp = this.snapshotPaths(instanceDir, snapshotId);
    if (!fs.existsSync(sp.diskImgPath)) {
      throw new Error("Snapshot disk image is missing");
    }
    const tmpDisk = `${targetDataImgPath}.restore-${crypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      await copySparseFilePreserve(sp.diskImgPath, tmpDisk);
      await fsp.rename(tmpDisk, targetDataImgPath);
    } catch (err) {
      await fsp.rm(tmpDisk, { force: true }).catch(() => {});
      throw err;
    }

    const targetKwsnap = `${targetDataImgPath}.kwsnap`;
    if (fs.existsSync(sp.diskKwsnapPath)) {
      const tmpKw = `${targetKwsnap}.restore-${crypto.randomBytes(4).toString("hex")}.tmp`;
      try {
        await fsp.copyFile(sp.diskKwsnapPath, tmpKw);
        await fsp.rename(tmpKw, targetKwsnap);
      } catch (err) {
        await fsp.rm(tmpKw, { force: true }).catch(() => {});
        throw err;
      }
    } else {
      await fsp.rm(targetKwsnap, { force: true }).catch(() => {});
    }
  }

  async readVmSnapBytes(instanceDir: string, snapshotId: string): Promise<Uint8Array> {
    const sp = this.snapshotPaths(instanceDir, snapshotId);
    const raw = await fsp.readFile(sp.vmSnapPath);
    const buf = raw.byteLength >= 2 && raw[0] === 0x1f && raw[1] === 0x8b ? await gunzipAsync(raw) : raw;
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  async remove(instanceDir: string, snapshotId: string): Promise<boolean> {
    if (!isValidSnapshotId(snapshotId)) return false;
    const sp = this.snapshotPaths(instanceDir, snapshotId);
    if (!fs.existsSync(sp.dir)) return false;
    await fsp.rm(sp.dir, { recursive: true, force: true });
    return true;
  }

  async removeAll(instanceDir: string): Promise<void> {
    await fsp.rm(this.snapshotsRoot(instanceDir), { recursive: true, force: true });
  }

  // --- Dedicated Auto-Hibernate Checkpoint Store (<instanceDir>/hibernate/) ---
  // Uses kwdata.img in-place (zero disk image duplication) guarded by unkernel's .kwsnap
  // generation/mtime check and exact device/CPU/version compatibility checks.

  hibernatePaths(instanceDir: string): { dir: string; metaPath: string; vmSnapPath: string } {
    const dir = path.join(instanceDir, "hibernate");
    return {
      dir,
      metaPath: path.join(dir, "meta.json"),
      vmSnapPath: path.join(dir, "vm.snap")
    };
  }

  async readHibernateMeta(instanceDir: string): Promise<StoredSnapshotMeta | null> {
    const { metaPath, vmSnapPath } = this.hibernatePaths(instanceDir);
    try {
      const raw = await fsp.readFile(metaPath, "utf8");
      const parsed = JSON.parse(raw) as StoredSnapshotMeta;
      if (parsed.id !== "hibernate") return null;
      if (!fs.existsSync(vmSnapPath)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  async writeHibernateCheckpoint(params: {
    instanceDir: string;
    encodedVmSnap: Uint8Array;
    meta: Omit<StoredSnapshotMeta, "id" | "name" | "createdAt" | "sizeBytes" | "ramSnapBytes" | "diskSnapBytes">;
  }): Promise<StoredSnapshotMeta> {
    const hp = this.hibernatePaths(params.instanceDir);
    await fsp.mkdir(hp.dir, { recursive: true, mode: 0o700 });
    try {
      // Level 1 gzip for fast suspend/wake latency while shrinking RAM pages 3–5x
      const compressedSnap = await gzipAsync(params.encodedVmSnap, { level: 1 });
      const tmpSnap = `${hp.vmSnapPath}.tmp-${crypto.randomBytes(4).toString("hex")}`;
      await fsp.writeFile(tmpSnap, compressedSnap, { mode: 0o600 });
      await fsp.rename(tmpSnap, hp.vmSnapPath);

      const ramSnapBytes = compressedSnap.byteLength;
      const stored: StoredSnapshotMeta = {
        ...params.meta,
        id: "hibernate",
        name: "hibernate",
        createdAt: new Date().toISOString(),
        ramSnapBytes,
        diskSnapBytes: 0,
        sizeBytes: ramSnapBytes
      };
      const tmpMeta = `${hp.metaPath}.tmp-${crypto.randomBytes(4).toString("hex")}`;
      await fsp.writeFile(tmpMeta, JSON.stringify(stored, null, 2) + "\n", { mode: 0o600 });
      await fsp.rename(tmpMeta, hp.metaPath);
      return stored;
    } catch (err) {
      await fsp.rm(hp.dir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  async readHibernateSnapBytes(instanceDir: string): Promise<Uint8Array> {
    const hp = this.hibernatePaths(instanceDir);
    const raw = await fsp.readFile(hp.vmSnapPath);
    const buf = raw.byteLength >= 2 && raw[0] === 0x1f && raw[1] === 0x8b ? await gunzipAsync(raw) : raw;
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  async clearHibernateCheckpoint(instanceDir: string): Promise<void> {
    await fsp.rm(this.hibernatePaths(instanceDir).dir, { recursive: true, force: true });
  }
}
