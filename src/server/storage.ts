import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type {
  ComputeMode,
  DesktopBackend,
  DesktopSizePreset,
  DistroId,
  InstanceEgressPolicy,
  InstanceMeta,
  InstanceNetBirdConfig,
  InstanceTailscaleConfig,
  SharedMountMode,
  SwapMode,
  WorkFileEntry
} from "./types.js";
import { DEFAULT_DISK_GIB, sanitizeDiskSizeGiB } from "./distro-manager.js";
import { sanitizeEgressPolicy } from "./egress-policy.js";
import { sanitizeNetBirdConfig } from "./netbird-store.js";
import { sanitizeTailscaleConfig } from "./tailscale-store.js";

const execFileAsync = promisify(execFile);

const INSTANCE_ID_RE = /^[a-z0-9][a-z0-9-]{2,47}$/;

export function sanitizeComputeMode(input: unknown): ComputeMode {
  return input === "browser" ? "browser" : "server";
}

export function sanitizeSharedMount(input: unknown): SharedMountMode {
  if (input === "ro" || input === "rw") return input;
  return "off";
}

export function sanitizeSwapMode(input: unknown, fallback: SwapMode = "off"): SwapMode {
  if (input === "off" || input === "zram" || input === "zswap") return input;
  return fallback;
}

export function sanitizeDesktopSize(input: unknown): DesktopSizePreset {
  if (input === "800x600" || input === "1024x640" || input === "1280x720") return input;
  return "1024x640";
}

export function sanitizeDesktopBackend(input: unknown): DesktopBackend {
  return input === "wayland" ? "wayland" : "fbdev";
}

export function parseDesktopSize(preset: DesktopSizePreset): { width: number; height: number } {
  const [w, h] = preset.split("x").map((n) => Number.parseInt(n, 10));
  return { width: w || 1024, height: h || 640 };
}

/**
 * Deterministic, filesystem-safe directory name for a user ID (OIDC `sub` or dev user).
 * Uses a sanitized readable prefix plus a short SHA-256 hash suffix to avoid collisions.
 */
export function safeUserDirName(userId: string): string {
  const prefix = userId
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32) || "user";
  const hash = crypto.createHash("sha256").update(userId).digest("hex").slice(0, 12);
  return `${prefix}-${hash}`;
}

export function meshSlugForName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

export function meshHostnameForMeta(meta: Pick<InstanceMeta, "name" | "id">): string {
  const slug = meshSlugForName(meta.name);
  return `${slug || meta.id}.kernbox.local`;
}

export function isValidInstanceId(id: string): boolean {
  return INSTANCE_ID_RE.test(id);
}

export function generateInstanceId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24) || "box";
  const rand = crypto.randomBytes(4).toString("hex");
  return `${slug}-${rand}`;
}

export interface InstancePaths {
  dir: string;
  metaPath: string;
  dataImgPath: string;
  customDistroPath: string;
  workDir: string;
}

export class InstanceStorage {
  readonly dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    fs.mkdirSync(path.join(this.dataDir, "users"), { recursive: true });
  }

  userInstancesDir(userId: string): string {
    return path.join(this.dataDir, "users", safeUserDirName(userId), "instances");
  }

  /**
   * Per-user shared directory mounted at `/shared` across opt-in VMs belonging strictly
   * to the same user (never shared across different Cloudron accounts).
   */
  userSharedDir(userId: string): string {
    return path.join(this.dataDir, "users", safeUserDirName(userId), "shared");
  }

  async ensureUserSharedDir(userId: string): Promise<string> {
    const dir = this.userSharedDir(userId);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  instancePaths(userId: string, instanceId: string): InstancePaths {
    if (!isValidInstanceId(instanceId)) {
      throw new Error(`Invalid instance ID: ${instanceId}`);
    }
    const dir = path.join(this.userInstancesDir(userId), instanceId);
    return {
      dir,
      metaPath: path.join(dir, "meta.json"),
      dataImgPath: path.join(dir, "kwdata.img"),
      customDistroPath: path.join(dir, "distro.ext4"),
      workDir: path.join(dir, "work")
    };
  }

  async listInstances(userId: string): Promise<InstanceMeta[]> {
    const baseDir = this.userInstancesDir(userId);
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(baseDir, { withFileTypes: true });
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }

    const metas: InstanceMeta[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !isValidInstanceId(entry.name)) continue;
      const meta = await this.readMeta(userId, entry.name);
      if (meta && meta.userId === userId) {
        metas.push(meta);
      }
    }
    metas.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return metas;
  }

  async listAllInstances(): Promise<InstanceMeta[]> {
    const usersRoot = path.join(this.dataDir, "users");
    let userDirs: fs.Dirent[];
    try {
      userDirs = await fsp.readdir(usersRoot, { withFileTypes: true });
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }

    const metas: InstanceMeta[] = [];
    for (const userEntry of userDirs) {
      if (!userEntry.isDirectory()) continue;
      const instRoot = path.join(usersRoot, userEntry.name, "instances");
      let instDirs: fs.Dirent[];
      try {
        instDirs = await fsp.readdir(instRoot, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const instEntry of instDirs) {
        if (!instEntry.isDirectory() || !isValidInstanceId(instEntry.name)) continue;
        try {
          const raw = await fsp.readFile(path.join(instRoot, instEntry.name, "meta.json"), "utf8");
          const parsed = JSON.parse(raw) as Partial<InstanceMeta>;
          if (!parsed.userId || parsed.id !== instEntry.name) continue;
          if (safeUserDirName(parsed.userId) !== userEntry.name) continue;
          metas.push({
            ...(parsed as InstanceMeta),
            templateId: typeof parsed.templateId === "string" && parsed.templateId.trim() ? parsed.templateId.trim() : undefined,
            computeMode: sanitizeComputeMode(parsed.computeMode),
            desktop: Boolean(parsed.desktop),
            desktopSize: sanitizeDesktopSize(parsed.desktopSize),
            desktopBackend: sanitizeDesktopBackend(parsed.desktopBackend),
            ...(typeof parsed.ociImage === "string" && parsed.ociImage.trim() ? { ociImage: parsed.ociImage.trim() } : {}),
            ...(typeof parsed.ociDigest === "string" && parsed.ociDigest.trim() ? { ociDigest: parsed.ociDigest.trim() } : {}),
            ...(Array.isArray(parsed.ociPorts) ? { ociPorts: parsed.ociPorts.filter((p): p is number => typeof p === "number" && Number.isInteger(p) && p >= 1 && p <= 65535) } : {}),
            ...(typeof parsed.customDistroFile === "string" && parsed.customDistroFile === "distro.ext4" ? { customDistroFile: "distro.ext4" } : {}),
            browserGpu: parsed.browserGpu !== undefined ? Boolean(parsed.browserGpu) : parsed.distro === "debian",
            browserAudio: parsed.browserAudio !== undefined ? Boolean(parsed.browserAudio) : Boolean(parsed.desktop),
            browserCamera: Boolean(parsed.browserCamera),
            browserSerial: Boolean(parsed.browserSerial),
            browserUsb: Boolean(parsed.browserUsb),
            browserBluetooth: Boolean(parsed.browserBluetooth),
            swapMode: sanitizeSwapMode(parsed.swapMode, "off"),
            ...(parsed.swapMode === undefined ? { legacySwapDefault: true } : {}),
            diskSizeGiB: sanitizeDiskSizeGiB(parsed.diskSizeGiB, DEFAULT_DISK_GIB),
            egressPolicy: sanitizeEgressPolicy(parsed.egressPolicy),
            sharedMount: sanitizeSharedMount(parsed.sharedMount),
            allowGuestShare: Boolean(parsed.allowGuestShare),
            keepAlive: Boolean(parsed.keepAlive),
            autoStartOnBoot: Boolean(parsed.autoStartOnBoot),
            autoHibernate: Boolean(parsed.autoHibernate),
            idleTimeoutMinutes:
              typeof parsed.idleTimeoutMinutes === "number" && Number.isFinite(parsed.idleTimeoutMinutes) && parsed.idleTimeoutMinutes >= 0
                ? Math.min(1440, Math.floor(parsed.idleTimeoutMinutes))
                : null,
            wakeOnRequest: parsed.wakeOnRequest !== undefined ? Boolean(parsed.wakeOnRequest) : true,
            startupCommand: typeof parsed.startupCommand === "string" ? parsed.startupCommand : "",
            tailscale: sanitizeTailscaleConfig(parsed.tailscale),
            netbird: sanitizeNetBirdConfig(parsed.netbird)
          });
        } catch {
          // ignore unreadable or partial metadata
        }
      }
    }
    metas.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return metas;
  }

  async readMeta(userId: string, instanceId: string): Promise<InstanceMeta | null> {
    const { metaPath } = this.instancePaths(userId, instanceId);
    try {
      const raw = await fsp.readFile(metaPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<InstanceMeta>;
      if (parsed.userId !== userId || parsed.id !== instanceId) return null;
      return {
        ...(parsed as InstanceMeta),
        templateId: typeof parsed.templateId === "string" && parsed.templateId.trim() ? parsed.templateId.trim() : undefined,
        computeMode: sanitizeComputeMode(parsed.computeMode),
        desktop: Boolean(parsed.desktop),
        desktopSize: sanitizeDesktopSize(parsed.desktopSize),
        desktopBackend: sanitizeDesktopBackend(parsed.desktopBackend),
        ...(typeof parsed.ociImage === "string" && parsed.ociImage.trim() ? { ociImage: parsed.ociImage.trim() } : {}),
        ...(typeof parsed.ociDigest === "string" && parsed.ociDigest.trim() ? { ociDigest: parsed.ociDigest.trim() } : {}),
        ...(Array.isArray(parsed.ociPorts) ? { ociPorts: parsed.ociPorts.filter((p): p is number => typeof p === "number" && Number.isInteger(p) && p >= 1 && p <= 65535) } : {}),
        ...(typeof parsed.customDistroFile === "string" && parsed.customDistroFile === "distro.ext4" ? { customDistroFile: "distro.ext4" } : {}),
        browserGpu: parsed.browserGpu !== undefined ? Boolean(parsed.browserGpu) : parsed.distro === "debian",
        browserAudio: parsed.browserAudio !== undefined ? Boolean(parsed.browserAudio) : Boolean(parsed.desktop),
        browserCamera: Boolean(parsed.browserCamera),
        browserSerial: Boolean(parsed.browserSerial),
        browserUsb: Boolean(parsed.browserUsb),
        browserBluetooth: Boolean(parsed.browserBluetooth),
        swapMode: sanitizeSwapMode(parsed.swapMode, "off"),
        ...(parsed.swapMode === undefined ? { legacySwapDefault: true } : {}),
        diskSizeGiB: sanitizeDiskSizeGiB(parsed.diskSizeGiB, DEFAULT_DISK_GIB),
        egressPolicy: sanitizeEgressPolicy(parsed.egressPolicy),
        sharedMount: sanitizeSharedMount(parsed.sharedMount),
        allowGuestShare: Boolean(parsed.allowGuestShare),
        keepAlive: Boolean(parsed.keepAlive),
        autoStartOnBoot: Boolean(parsed.autoStartOnBoot),
        autoHibernate: Boolean(parsed.autoHibernate),
        idleTimeoutMinutes:
          typeof parsed.idleTimeoutMinutes === "number" && Number.isFinite(parsed.idleTimeoutMinutes) && parsed.idleTimeoutMinutes >= 0
            ? Math.min(1440, Math.floor(parsed.idleTimeoutMinutes))
            : null,
        wakeOnRequest: parsed.wakeOnRequest !== undefined ? Boolean(parsed.wakeOnRequest) : true,
        startupCommand: typeof parsed.startupCommand === "string" ? parsed.startupCommand : "",
        tailscale: sanitizeTailscaleConfig(parsed.tailscale),
        netbird: sanitizeNetBirdConfig(parsed.netbird)
      };
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  /**
   * Resolves an instance reference by exact ID first, or falls back to a unique
   * case-insensitive match by the user-visible instance name (so REST API & MCP
   * callers can pass either `devbox-1a2b3c4d` or `devbox`).
   */
  async resolveInstanceMeta(userId: string, idOrName: string): Promise<InstanceMeta | null> {
    const raw = idOrName.trim();
    if (!raw || raw.includes("\0") || raw.length > 64) return null;

    if (isValidInstanceId(raw)) {
      const exact = await this.readMeta(userId, raw);
      if (exact) return exact;
    }

    const lower = raw.toLowerCase();
    const all = await this.listInstances(userId);
    const exactNameMatches = all.filter((m) => m.name.trim().toLowerCase() === lower);
    if (exactNameMatches.length === 1) {
      return exactNameMatches[0];
    }
    if (exactNameMatches.length > 1) {
      const ids = exactNameMatches.map((m) => m.id).join(", ");
      throw new Error(`Ambiguous instance name "${raw}" (matches: ${ids}). Pass the full instance ID instead.`);
    }
    const slugMatches = all.filter((m) => meshSlugForName(m.name) === lower);
    if (slugMatches.length === 1) {
      return slugMatches[0];
    }
    if (slugMatches.length > 1) {
      const ids = slugMatches.map((m) => m.id).join(", ");
      throw new Error(`Ambiguous instance name "${raw}" (matches: ${ids}). Pass the full instance ID instead.`);
    }
    return null;
  }

  async writeMeta(meta: InstanceMeta): Promise<void> {
    const paths = this.instancePaths(meta.userId, meta.id);
    await fsp.mkdir(paths.dir, { recursive: true });
    await fsp.mkdir(paths.workDir, { recursive: true });
    const { legacySwapDefault: _omit, ...persistable } = meta;
    const tmpPath = `${paths.metaPath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    await fsp.writeFile(tmpPath, JSON.stringify(persistable, null, 2) + "\n", "utf8");
    await fsp.rename(tmpPath, paths.metaPath);
  }

  async createInstanceRecord(params: {
    userId: string;
    name: string;
    distro: DistroId;
    templateId?: string;
    computeMode?: ComputeMode;
    desktop?: boolean;
    desktopSize?: DesktopSizePreset;
    desktopBackend?: DesktopBackend;
    ociImage?: string;
    ociDigest?: string;
    ociPorts?: number[];
    customDistroFile?: string;
    browserGpu?: boolean;
    browserAudio?: boolean;
    browserCamera?: boolean;
    browserSerial?: boolean;
    browserUsb?: boolean;
    browserBluetooth?: boolean;
    memoryMiB: number;
    cpus: number;
    swapMode?: SwapMode;
    diskSizeGiB?: number;
    network: boolean;
    egressPolicy?: Partial<InstanceEgressPolicy>;
    sharedMount?: SharedMountMode;
    allowGuestShare?: boolean;
    keepAlive?: boolean;
    autoStartOnBoot?: boolean;
    autoHibernate?: boolean;
    idleTimeoutMinutes?: number | null;
    wakeOnRequest?: boolean;
    startupCommand?: string;
    tailscale?: Partial<InstanceTailscaleConfig>;
    netbird?: Partial<InstanceNetBirdConfig>;
  }, workspace?: { repoDir: string; setup?: { envScript: string; command?: string } }): Promise<InstanceMeta> {
    const now = new Date().toISOString();
    const id = generateInstanceId(params.name);
    const desktop = Boolean(params.desktop);
    const idleTimeoutMinutes =
      typeof params.idleTimeoutMinutes === "number" &&
      Number.isFinite(params.idleTimeoutMinutes) &&
      params.idleTimeoutMinutes >= 0
        ? Math.min(1440, Math.floor(params.idleTimeoutMinutes))
        : null;
    const meta: InstanceMeta = {
      id,
      userId: params.userId,
      name: params.name,
      distro: params.distro,
      ...(params.templateId ? { templateId: params.templateId } : {}),
      computeMode: sanitizeComputeMode(params.computeMode),
      desktop,
      desktopSize: sanitizeDesktopSize(params.desktopSize),
      desktopBackend: sanitizeDesktopBackend(params.desktopBackend),
      ...(params.ociImage ? { ociImage: params.ociImage } : {}),
      ...(params.ociDigest ? { ociDigest: params.ociDigest } : {}),
      ...(params.ociPorts && params.ociPorts.length > 0 ? { ociPorts: params.ociPorts } : {}),
      ...(params.customDistroFile === "distro.ext4" ? { customDistroFile: "distro.ext4" } : {}),
      browserGpu: params.browserGpu !== undefined ? Boolean(params.browserGpu) : params.distro === "debian",
      browserAudio: params.browserAudio !== undefined ? Boolean(params.browserAudio) : desktop,
      browserCamera: Boolean(params.browserCamera),
      browserSerial: Boolean(params.browserSerial),
      browserUsb: Boolean(params.browserUsb),
      browserBluetooth: Boolean(params.browserBluetooth),
      memoryMiB: params.memoryMiB,
      cpus: params.cpus,
      swapMode: sanitizeSwapMode(params.swapMode, "zram"),
      diskSizeGiB: sanitizeDiskSizeGiB(params.diskSizeGiB, DEFAULT_DISK_GIB),
      network: params.network,
      egressPolicy: sanitizeEgressPolicy(params.egressPolicy),
      sharedMount: sanitizeSharedMount(params.sharedMount),
      allowGuestShare: Boolean(params.allowGuestShare),
      keepAlive: Boolean(params.keepAlive),
      autoStartOnBoot: Boolean(params.autoStartOnBoot),
      autoHibernate: Boolean(params.autoHibernate),
      idleTimeoutMinutes,
      wakeOnRequest: params.wakeOnRequest !== undefined ? Boolean(params.wakeOnRequest) : true,
      startupCommand: (params.startupCommand ?? "").trim().slice(0, 2000),
      tailscale: sanitizeTailscaleConfig(params.tailscale),
      netbird: sanitizeNetBirdConfig(params.netbird),
      createdAt: now,
      updatedAt: now,
      lastStartedAt: null
    };
    if (workspace) {
      // Install the checkout before publishing meta.json to concurrent readers.
      const paths = this.instancePaths(meta.userId, meta.id);
      await fsp.mkdir(paths.dir, { recursive: true });
      await fsp.rename(workspace.repoDir, paths.workDir);
      if (workspace.setup) {
        await fsp.writeFile(path.join(paths.dir, "devcontainer-setup.json"), JSON.stringify(workspace.setup), { flag: "wx", mode: 0o600 });
      }
    }
    await this.writeMeta(meta);
    return meta;
  }

  async deleteInstanceDir(userId: string, instanceId: string): Promise<void> {
    const { dir } = this.instancePaths(userId, instanceId);
    await fsp.rm(dir, { recursive: true, force: true });
  }

  /**
   * Returns actual allocated disk usage of a sparse file (stat.blocks * 512),
   * falling back to logical size if blocks is unavailable.
   */
  async allocatedFileBytes(filePath: string): Promise<number> {
    try {
      const st = await fsp.stat(filePath);
      if (typeof st.blocks === "number" && st.blocks > 0) {
        return Math.min(st.size, st.blocks * 512);
      }
      return st.size;
    } catch {
      return 0;
    }
  }

  async dirUsageBytes(dirPath: string): Promise<number> {
    let total = 0;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dirPath, { withFileTypes: true });
    } catch {
      return 0;
    }
    for (const entry of entries) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += await this.dirUsageBytes(full);
      } else if (entry.isFile()) {
        try {
          const st = await fsp.lstat(full);
          total += st.size;
        } catch {
          // ignore race
        }
      }
    }
    return total;
  }

  /**
   * Copies a sparse disk image while preserving zero-block sparseness so a 4–32+ GiB
   * sparse ext4 image only allocates its real used blocks on disk.
   */
  async copySparseFile(srcPath: string, dstPath: string): Promise<void> {
    await fsp.mkdir(path.dirname(dstPath), { recursive: true });
    try {
      await execFileAsync("cp", ["--sparse=always", "--reflink=auto", srcPath, dstPath]);
      return;
    } catch {
      // Fallback to portable JS sparse copy when GNU cp is unavailable
    }
    const src = await fsp.open(srcPath, "r");
    const dst = await fsp.open(dstPath, "w");
    try {
      const st = await src.stat();
      await dst.truncate(st.size);
      const chunkSize = 1024 * 1024; // 1 MiB
      const buf = Buffer.allocUnsafe(chunkSize);
      const zeroBuf = Buffer.alloc(chunkSize);
      let offset = 0;
      while (offset < st.size) {
        const toRead = Math.min(chunkSize, st.size - offset);
        const { bytesRead } = await src.read(buf, 0, toRead, offset);
        if (bytesRead <= 0) break;
        const slice = buf.subarray(0, bytesRead);
        if (slice.compare(zeroBuf.subarray(0, bytesRead)) !== 0) {
          await dst.write(slice, 0, bytesRead, offset);
        }
        offset += bytesRead;
      }
    } finally {
      await src.close();
      await dst.close();
    }
  }

  async copyDirRecursive(srcDir: string, dstDir: string): Promise<void> {
    await fsp.mkdir(dstDir, { recursive: true });
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(srcDir, { withFileTypes: true });
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    for (const entry of entries) {
      const src = path.join(srcDir, entry.name);
      const dst = path.join(dstDir, entry.name);
      if (entry.isDirectory()) {
        await this.copyDirRecursive(src, dst);
      } else if (entry.isSymbolicLink()) {
        const target = await fsp.readlink(src);
        await fsp.symlink(target, dst);
      } else if (entry.isFile()) {
        await fsp.copyFile(src, dst);
      }
    }
  }

  /**
   * Safely resolves a user-supplied relative path inside an instance's `/work` folder,
   * rejecting path traversal (`..`), null bytes, and symlink escapes.
   */
  async resolveSafeWorkPath(
    userId: string,
    instanceId: string,
    relPath: string,
    opts?: { allowMissing?: boolean; allowSymlinkLeaf?: boolean }
  ): Promise<string> {
    if (relPath.includes("\0")) {
      throw new Error("Invalid path");
    }
    const { workDir } = this.instancePaths(userId, instanceId);
    await fsp.mkdir(workDir, { recursive: true });
    const rootReal = await fsp.realpath(workDir);
    const cleaned = relPath.replace(/^\/+/, "");
    const candidate = path.resolve(rootReal, cleaned);

    if (candidate !== rootReal && !candidate.startsWith(rootReal + path.sep)) {
      throw new Error("Path escapes workspace root");
    }

    // Refuse symlink leaf entries (including dangling symlinks) unless explicitly allowed (e.g. rm)
    try {
      const lst = await fsp.lstat(candidate);
      if (lst.isSymbolicLink() && !opts?.allowSymlinkLeaf) {
        throw new Error("Refusing to operate through symbolic link");
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }

    // Verify every existing ancestor (and target when not a symlink leaf) stays inside rootReal
    let checkPath = opts?.allowSymlinkLeaf ? path.dirname(candidate) : candidate;
    while (true) {
      try {
        const real = await fsp.realpath(checkPath);
        if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
          throw new Error("Symlink escapes workspace root");
        }
        break;
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          if (!opts?.allowMissing && checkPath === candidate) {
            throw err;
          }
          const parent = path.dirname(checkPath);
          if (parent === checkPath) throw new Error("Invalid path");
          checkPath = parent;
        } else {
          throw err;
        }
      }
    }
    return candidate;
  }

  async listWorkFiles(userId: string, instanceId: string, relDir = ""): Promise<WorkFileEntry[]> {
    const absDir = await this.resolveSafeWorkPath(userId, instanceId, relDir);
    const entries = await fsp.readdir(absDir, { withFileTypes: true });
    const { workDir } = this.instancePaths(userId, instanceId);
    const rootReal = await fsp.realpath(workDir);
    const result: WorkFileEntry[] = [];

    for (const entry of entries) {
      if (/^\.kernbox-edit-[a-f0-9-]{36}\.tmp$/.test(entry.name)) continue;
      const full = path.join(absDir, entry.name);
      let st: fs.Stats;
      try {
        st = await fsp.lstat(full);
      } catch {
        continue;
      }
      const rel = path.relative(rootReal, full).split(path.sep).join("/");
      result.push({
        name: entry.name,
        path: rel,
        type: entry.isDirectory() ? "directory" : entry.isSymbolicLink() ? "symlink" : "file",
        size: entry.isFile() ? st.size : 0,
        modifiedAt: st.mtime.toISOString()
      });
    }

    result.sort((a, b) => {
      if (a.type === "directory" && b.type !== "directory") return -1;
      if (a.type !== "directory" && b.type === "directory") return 1;
      return a.name.localeCompare(b.name);
    });
    return result;
  }
}
