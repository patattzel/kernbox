import { copySparseFilePreserve } from "./snapshots.js";
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { bundledBoot, bundledKernelUrl, createImageFromKwsparse, fetchDistro } from "unkernel/node";
import type { AppConfig } from "./config.js";
import type { DistroId, DistroOption } from "./types.js";

const execFileAsync = promisify(execFile);

export const MIN_DISK_GIB = 4;
export const DEFAULT_DISK_GIB = 4;
export const GIB_BYTES = 1024 * 1024 * 1024;

function resolveSystemBin(name: string): string {
  for (const dir of ["/sbin", "/usr/sbin", "/bin", "/usr/bin"]) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return name;
}

export function sanitizeDiskSizeGiB(input: unknown, fallback = DEFAULT_DISK_GIB, maxGiB = 256): number {
  const num = typeof input === "number" ? input : typeof input === "string" ? Number.parseInt(input, 10) : NaN;
  if (!Number.isFinite(num)) return Math.max(MIN_DISK_GIB, Math.min(maxGiB, Math.floor(fallback)));
  return Math.max(MIN_DISK_GIB, Math.min(maxGiB, Math.floor(num)));
}

export async function readDiskLogicalBytes(dataImgPath: string, fallbackGiB = DEFAULT_DISK_GIB): Promise<number> {
  try {
    const st = await fsp.stat(dataImgPath);
    if (st.size > 0) return st.size;
  } catch {
    // ignore missing file
  }
  return Math.max(MIN_DISK_GIB, Math.floor(fallbackGiB)) * GIB_BYTES;
}

export async function readDiskLogicalGiB(dataImgPath: string, fallbackGiB = DEFAULT_DISK_GIB): Promise<number> {
  const bytes = await readDiskLogicalBytes(dataImgPath, fallbackGiB);
  return Math.max(MIN_DISK_GIB, Math.round(bytes / GIB_BYTES));
}

/**
 * Safely grows a sparse ext4 OS overlay image (`kwdata.img`) using a staged copy while the VM is stopped.
 * Preserves sparseness via POSIX truncate(2), checks the filesystem with `e2fsck -f -y`,
 * expands ext4 metadata with `resize2fs`, and invalidates any stale `.kwsnap` companion file.
 */
export async function growExt4DiskImage(dataImgPath: string, targetDiskGiB: number): Promise<void> {
  if (!Number.isInteger(targetDiskGiB) || targetDiskGiB < MIN_DISK_GIB) {
    throw new Error(`Disk size must be an integer of at least ${MIN_DISK_GIB} GiB`);
  }
  const targetBytes = targetDiskGiB * GIB_BYTES;
  const st = await fsp.stat(dataImgPath);
  if (targetBytes < st.size) {
    throw new Error(
      `Disk shrinking is not supported (current: ${Math.round(st.size / GIB_BYTES)} GiB, requested: ${targetDiskGiB} GiB)`
    );
  }
  if (targetBytes === st.size) {
    return;
  }

  // Stage on the same filesystem. A failed resize2fs may already have
  // modified ext4 metadata, so truncating an in-place image is unsafe.
  const stage = await fsp.mkdtemp(dataImgPath + ".resize-");
  const image = path.join(stage, "disk.img");
  try {
    await copySparseFilePreserve(dataImgPath, image);
    await fsp.truncate(image, targetBytes);
    const before = await fsp.stat(image);
    await expandFilesystem(image);
    // resize2fs may reserve large unwritten extents on ext4. On lightly used
    // disks a sparse copy releases those reservations without touching live data.
    const grown = await fsp.stat(image);
    if ((grown.blocks - before.blocks) * 512 > 32 * 1024 ** 2 && (process.platform === "darwin" || grown.blocks * 512 <= 256 * 1024 ** 2)) {
      const compact = path.join(stage, "compact.img");
      try {
        await execFileAsync(process.platform === "darwin" ? "gcp" : "cp", ["--sparse=always", "--reflink=never", image, compact], { timeout: 30000 });
        const after = await fsp.stat(compact);
        if (after.size === grown.size && after.blocks < grown.blocks) await fsp.rename(compact, image);
      } catch {
        // Non-GNU cp or insufficient staging space. The expanded image is still valid.
      }
    }
    await fsp.rm(`${dataImgPath}.kwsnap`, { force: true });
    await fsp.rename(image, dataImgPath);
  } finally {
    await fsp.rm(stage, { recursive: true, force: true });
  }
}

async function expandFilesystem(dataImgPath: string): Promise<void> {
  // Run e2fsck -f -y (exit codes 0 = clean, 1 = errors corrected, 2 = corrected/reboot are all success)
  const e2fsckBin = resolveSystemBin("e2fsck");
  try {
    await execFileAsync(e2fsckBin, ["-f", "-y", dataImgPath], { timeout: 120_000 });
  } catch (err: unknown) {
    const execErr = err as { code?: number | string; stderr?: string; stdout?: string; message?: string };
    if (execErr.code !== 1 && execErr.code !== 2) {
      const detail = (execErr.stderr || execErr.stdout || execErr.message || String(err)).trim();
      throw new Error(`e2fsck failed while expanding OS disk: ${detail}`);
    }
  }

  // Expand ext4 filesystem to fill the new sparse size
  const resize2fsBin = resolveSystemBin("resize2fs");
  try {
    await execFileAsync(resize2fsBin, [dataImgPath], { timeout: 120_000 });
  } catch (err: unknown) {
    const execErr = err as { stderr?: string; stdout?: string; message?: string };
    const detail = (execErr.stderr || execErr.stdout || execErr.message || String(err)).trim();
    throw new Error(`resize2fs failed while expanding OS disk: ${detail}`);
  }
}

interface DistroMeta {
  id: DistroId;
  label: string;
  description: string;
  shell: string;
  packageManager: string;
}

const DISTROS: readonly DistroMeta[] = [
  {
    id: "alpine",
    label: "Alpine Linux",
    description: "Fast, minimal (~4 MB image) with apk package manager & full Linux userland.",
    shell: "/bin/ash",
    packageManager: "apk"
  },
  {
    id: "debian",
    label: "Debian 13",
    description: "Full Debian aarch64 userland (~78 MB image) with apt, bash, and glibc.",
    shell: "/bin/bash",
    packageManager: "apt"
  },
  {
    id: "base",
    label: "Base BusyBox",
    description: "Zero-download built-in Linux 7.x + BusyBox shell. Instant boot.",
    shell: "/bin/sh",
    packageManager: "none"
  }
];

export function isValidDistroId(value: unknown): value is DistroId {
  return value === "alpine" || value === "debian" || value === "base";
}

export class DistroManager {
  private readonly config: AppConfig;
  private datadiskTemplatePromise: Promise<Uint8Array> | null = null;
  private readonly inFlightDownloads = new Map<DistroId, Promise<string>>();
  private readonly downloadProgress = new Map<DistroId, number>();

  constructor(config: AppConfig) {
    this.config = config;
    fs.mkdirSync(config.distroCacheDir, { recursive: true });
  }

  private findLocalImage(dir: string, distro: "alpine" | "debian"): string | null {
    if (!fs.existsSync(dir)) return null;
    const directCandidates = [path.join(dir, `${distro}.erofs`), path.join(dir, `${distro}.ext4`)];
    for (const file of directCandidates) {
      if (fs.existsSync(file)) return file;
    }
    // Also search one level deep (unkernel's cacheDir creates a release-version subdirectory)
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        for (const ext of ["erofs", "ext4"]) {
          const candidate = path.join(dir, entry.name, `${distro}.${ext}`);
          if (fs.existsSync(candidate)) return candidate;
        }
      }
    } catch {
      // ignore
    }
    return null;
  }

  findCachedImage(distro: DistroId): string | null {
    if (distro === "base") return null;
    return (
      this.findLocalImage(this.config.bundledDistroDir, distro) ||
      this.findLocalImage(this.config.distroCacheDir, distro)
    );
  }

  listDistros(): DistroOption[] {
    return DISTROS.map((d) => ({
      ...d,
      cached: d.id === "base" ? true : this.findCachedImage(d.id) !== null,
      downloading: this.inFlightDownloads.has(d.id),
      downloadProgress: this.downloadProgress.get(d.id)
    }));
  }

  async resolveDistroPath(distro: DistroId): Promise<string | undefined> {
    if (distro === "base") return undefined;

    // 1. Prefer pre-bundled read-only distro inside Docker image (zero download, works offline)
    const bundled = this.findLocalImage(this.config.bundledDistroDir, distro);
    if (bundled) return bundled;

    // 2. Check existing download in flight
    const existingPromise = this.inFlightDownloads.get(distro);
    if (existingPromise) return existingPromise;

    // 3. Use unkernel's verified fetchDistro into writable cache dir (reuses cached & verified file)
    const p = fetchDistro(distro, {
      cacheDir: this.config.distroCacheDir,
      local: false,
      onProgress: (prog) => {
        if (prog.stage === "download" && prog.total && prog.total > 0) {
          const pct = Math.min(99, Math.round(((prog.loaded ?? 0) / prog.total) * 100));
          this.downloadProgress.set(distro, pct);
        } else if (prog.stage === "done") {
          this.downloadProgress.delete(distro);
        }
      }
    }).finally(() => {
      this.inFlightDownloads.delete(distro);
      this.downloadProgress.delete(distro);
    });

    this.inFlightDownloads.set(distro, p);
    return p;
  }

  async getDataDiskTemplate(): Promise<Uint8Array> {
    if (!this.datadiskTemplatePromise) {
      this.datadiskTemplatePromise = (async () => {
        const wasmPath = fileURLToPath(bundledKernelUrl);
        const bytes = await fsp.readFile(wasmPath);
        const mod = await WebAssembly.compile(bytes);
        const boot = bundledBoot(mod);
        if (!boot.datadisk) {
          throw new Error("Bundled unkernel.wasm does not contain a datadisk template");
        }
        return boot.datadisk;
      })();
    }
    return this.datadiskTemplatePromise;
  }

  async ensureDataDisk(dataImgPath: string, diskSizeGiB = DEFAULT_DISK_GIB): Promise<void> {
    if (fs.existsSync(dataImgPath)) return;
    await fsp.mkdir(path.dirname(dataImgPath), { recursive: true });
    const template = await this.getDataDiskTemplate();
    await createImageFromKwsparse(dataImgPath, template);
    if (diskSizeGiB > MIN_DISK_GIB) {
      await growExt4DiskImage(dataImgPath, diskSizeGiB);
    }
  }
}
