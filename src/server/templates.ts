import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { encodeKwsparse, isZeroBlock } from "unkernel/node";
import { DEFAULT_DISK_GIB, readDiskLogicalGiB, sanitizeDiskSizeGiB } from "./distro-manager.js";
import { sanitizeEgressPolicy } from "./egress-policy.js";
import { copySparseFilePreserve } from "./snapshots.js";
import { sanitizeDesktopBackend, sanitizeSharedMount, sanitizeSwapMode } from "./storage.js";
import type {
  ComputeMode,
  DesktopBackend,
  DesktopSizePreset,
  DistroId,
  InstanceEgressPolicy,
  SharedMountMode,
  SwapMode,
  TemplateMeta,
  TemplateView
} from "./types.js";

const gzipAsync = promisify(zlib.gzip);
const KWSPARSE_BLOCK_SIZE = 4096;

const TEMPLATE_ID_RE = /^[a-z0-9][a-z0-9-]{2,63}$/;
const MAX_RECIPE_BYTES = 32 * 1024;

export function isValidTemplateId(id: string): boolean {
  return TEMPLATE_ID_RE.test(id);
}

export function generateTemplateId(name: string): string {
  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 28) || "template";
  const rand = crypto.randomBytes(4).toString("hex");
  return `${slug}-${rand}`;
}

export function sanitizeTemplateName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim().replace(/\s+/g, " ") : "";
  if (!name) throw new Error("Template name is required");
  return name.slice(0, 48);
}

export function sanitizeTemplateDescription(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().slice(0, 240);
}

export function sanitizeTemplateRecipe(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.replace(/\r\n/g, "\n").trim();
  if (!trimmed) return undefined;
  if (Buffer.byteLength(trimmed, "utf8") > MAX_RECIPE_BYTES) {
    throw new Error(`Blueprint recipe exceeds maximum size (${MAX_RECIPE_BYTES / 1024} KiB)`);
  }
  return trimmed;
}

function sanitizeDesktopSize(raw: unknown): DesktopSizePreset {
  if (raw === "800x600" || raw === "1024x640" || raw === "1280x720") return raw;
  return "1024x640";
}

function sanitizeDistro(raw: unknown): DistroId {
  if (raw === "alpine" || raw === "debian" || raw === "base") return raw;
  return "alpine";
}

function sanitizeComputeMode(raw: unknown): ComputeMode {
  return raw === "browser" ? "browser" : "server";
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

async function copyDirRecursive(srcDir: string, dstDir: string): Promise<void> {
  await fsp.mkdir(dstDir, { recursive: true });
  const entries = await fsp.readdir(srcDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirRecursive(srcPath, dstPath);
    } else if (entry.isSymbolicLink()) {
      const target = await fsp.readlink(srcPath);
      await fsp.symlink(target, dstPath).catch(() => {});
    } else if (entry.isFile()) {
      await fsp.copyFile(srcPath, dstPath);
    }
  }
}

export interface CreateTemplateInput {
  ownerId: string;
  ownerName: string;
  name: string;
  description?: string;
  shared?: boolean;
  distro: DistroId;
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
  sharedMount?: SharedMountMode;
  allowGuestShare?: boolean;
  memoryMiB: number;
  cpus: number;
  swapMode?: SwapMode;
  diskSizeGiB?: number;
  network?: boolean;
  egressPolicy?: InstanceEgressPolicy;
  keepAlive?: boolean;
  startupCommand?: string;
  includeWork?: boolean;
  recipe?: string;
  builtAt?: string;
}

export interface UpdateTemplatePatch {
  name?: string;
  description?: string;
  shared?: boolean;
  startupCommand?: string;
  recipe?: string | null;
  memoryMiB?: number;
  cpus?: number;
  keepAlive?: boolean;
  egressPolicy?: InstanceEgressPolicy;
}

/**
 * Manages reusable custom VM templates / golden images under `<dataDir>/templates/<templateId>/`.
 * Each template stores a sparse ext4 OS overlay (`kwdata.img`), optional `/work` skeleton,
 * optional declarative setup recipe, optional custom OCI rootfs (`distro.ext4`), and safe VM
 * defaults — never secrets or VPN credentials.
 */
export class TemplateStore {
  private readonly rootDir: string;
  private readonly kwsparseInFlight = new Map<string, Promise<string>>();

  constructor(dataDir: string) {
    this.rootDir = path.join(dataDir, "templates");
    fs.mkdirSync(this.rootDir, { recursive: true });
  }

  templatePaths(id: string): {
    dir: string;
    metaPath: string;
    dataImgPath: string;
    customDistroPath: string;
    kwsparsePath: string;
    workDir: string;
  } {
    if (!isValidTemplateId(id)) {
      throw new Error("Invalid template ID");
    }
    const dir = path.join(this.rootDir, id);
    return {
      dir,
      metaPath: path.join(dir, "meta.json"),
      dataImgPath: path.join(dir, "kwdata.img"),
      customDistroPath: path.join(dir, "distro.ext4"),
      kwsparsePath: path.join(dir, "kwdata.kwsparse.gz"),
      workDir: path.join(dir, "work")
    };
  }

  private normalizeMeta(parsed: Partial<TemplateMeta>): TemplateMeta | null {
    if (!parsed || typeof parsed.id !== "string" || !isValidTemplateId(parsed.id)) return null;
    if (typeof parsed.ownerId !== "string" || !parsed.ownerId) return null;
    if (typeof parsed.name !== "string" || !parsed.name.trim()) return null;
    const desktop = Boolean(parsed.desktop);
    return {
      id: parsed.id,
      ownerId: parsed.ownerId,
      ownerName: typeof parsed.ownerName === "string" && parsed.ownerName.trim() ? parsed.ownerName.trim() : parsed.ownerId,
      name: parsed.name.trim().slice(0, 48),
      description: typeof parsed.description === "string" ? parsed.description.slice(0, 240) : "",
      shared: Boolean(parsed.shared),
      distro: sanitizeDistro(parsed.distro),
      computeMode: sanitizeComputeMode(parsed.computeMode),
      desktop,
      desktopSize: sanitizeDesktopSize(parsed.desktopSize),
      desktopBackend: sanitizeDesktopBackend(parsed.desktopBackend),
      ...(typeof parsed.ociImage === "string" && parsed.ociImage.trim() ? { ociImage: parsed.ociImage.trim() } : {}),
      ...(typeof parsed.ociDigest === "string" && parsed.ociDigest.trim() ? { ociDigest: parsed.ociDigest.trim() } : {}),
      ...(Array.isArray(parsed.ociPorts) ? { ociPorts: parsed.ociPorts.filter((p): p is number => typeof p === "number" && Number.isInteger(p) && p >= 1 && p <= 65535) } : {}),
      ...(parsed.customDistroFile === "distro.ext4" ? { customDistroFile: "distro.ext4" } : {}),
      browserGpu: Boolean(parsed.browserGpu),
      browserAudio: parsed.browserAudio !== undefined ? Boolean(parsed.browserAudio) : desktop,
      browserCamera: Boolean(parsed.browserCamera),
      browserSerial: Boolean(parsed.browserSerial),
      browserUsb: Boolean(parsed.browserUsb),
      browserBluetooth: Boolean(parsed.browserBluetooth),
      sharedMount: sanitizeSharedMount(parsed.sharedMount),
      allowGuestShare: Boolean(parsed.allowGuestShare),
      memoryMiB: typeof parsed.memoryMiB === "number" && Number.isFinite(parsed.memoryMiB) ? parsed.memoryMiB : 512,
      cpus: typeof parsed.cpus === "number" && Number.isFinite(parsed.cpus) ? parsed.cpus : 2,
      swapMode: parsed.swapMode ? sanitizeSwapMode(parsed.swapMode, "zram") : undefined,
      diskSizeGiB: sanitizeDiskSizeGiB(parsed.diskSizeGiB, DEFAULT_DISK_GIB),
      network: parsed.network !== false,
      egressPolicy: sanitizeEgressPolicy(parsed.egressPolicy),
      keepAlive: Boolean(parsed.keepAlive),
      startupCommand: typeof parsed.startupCommand === "string" ? parsed.startupCommand.slice(0, 1024) : "",
      includeWork: Boolean(parsed.includeWork),
      recipe: typeof parsed.recipe === "string" && parsed.recipe.trim() ? parsed.recipe : undefined,
      diskBytes: typeof parsed.diskBytes === "number" && Number.isFinite(parsed.diskBytes) ? parsed.diskBytes : 0,
      createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date().toISOString(),
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
      builtAt: typeof parsed.builtAt === "string" ? parsed.builtAt : undefined
    };
  }

  private async readMetaById(id: string): Promise<TemplateMeta | null> {
    if (!isValidTemplateId(id)) return null;
    const { metaPath } = this.templatePaths(id);
    try {
      const raw = await fsp.readFile(metaPath, "utf8");
      return this.normalizeMeta(JSON.parse(raw) as Partial<TemplateMeta>);
    } catch {
      return null;
    }
  }

  private async writeMeta(meta: TemplateMeta): Promise<void> {
    const { metaPath } = this.templatePaths(meta.id);
    const tmp = `${metaPath}.tmp-${crypto.randomBytes(4).toString("hex")}`;
    await fsp.writeFile(tmp, JSON.stringify(meta, null, 2) + "\n", { mode: 0o600 });
    await fsp.rename(tmp, metaPath);
  }

  async listAll(): Promise<TemplateMeta[]> {
    const entries = await fsp.readdir(this.rootDir, { withFileTypes: true }).catch(() => []);
    const out: TemplateMeta[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".tmp-")) continue;
      const meta = await this.readMetaById(entry.name);
      if (meta) out.push(meta);
    }
    out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return out;
  }

  async listOwned(userId: string): Promise<TemplateMeta[]> {
    const all = await this.listAll();
    return all.filter((t) => t.ownerId === userId);
  }

  async listVisible(userId: string): Promise<TemplateView[]> {
    const all = await this.listAll();
    return all
      .filter((t) => t.ownerId === userId || t.shared)
      .map((t) => ({ ...t, isOwner: t.ownerId === userId }));
  }

  async getVisible(userId: string, idOrName: string): Promise<TemplateView | null> {
    const query = idOrName.trim();
    if (!query) return null;
    if (isValidTemplateId(query)) {
      const byId = await this.readMetaById(query);
      if (byId && (byId.ownerId === userId || byId.shared)) {
        return { ...byId, isOwner: byId.ownerId === userId };
      }
    }
    const visible = await this.listVisible(userId);
    const exactId = visible.find((t) => t.id === query);
    if (exactId) return exactId;
    const lower = query.toLowerCase();
    const ownedMatches = visible.filter((t) => t.isOwner && t.name.toLowerCase() === lower);
    if (ownedMatches.length === 1) return ownedMatches[0];
    const sharedMatches = visible.filter((t) => !t.isOwner && t.name.toLowerCase() === lower);
    if (sharedMatches.length === 1 && ownedMatches.length === 0) return sharedMatches[0];
    if (ownedMatches.length > 1 || sharedMatches.length > 1) {
      throw new Error(`Multiple templates named "${query}" — specify the exact template ID instead`);
    }
    return null;
  }

  async getOwned(userId: string, idOrName: string): Promise<TemplateMeta | null> {
    const found = await this.getVisible(userId, idOrName);
    if (!found || !found.isOwner) return null;
    return found;
  }

  async createTemplate(
    input: CreateTemplateInput,
    srcDataImgPath: string,
    srcWorkDir?: string,
    srcCustomDistroPath?: string
  ): Promise<TemplateView> {
    const name = sanitizeTemplateName(input.name);
    const description = sanitizeTemplateDescription(input.description);
    const recipe = sanitizeTemplateRecipe(input.recipe);
    const id = generateTemplateId(name);
    const stageDir = path.join(this.rootDir, `.tmp-${id}-${crypto.randomBytes(3).toString("hex")}`);
    const finalPaths = this.templatePaths(id);

    await fsp.mkdir(stageDir, { recursive: true, mode: 0o700 });
    try {
      const stageImg = path.join(stageDir, "kwdata.img");
      await copySparseFilePreserve(srcDataImgPath, stageImg);
      let diskBytes = await allocatedBytes(stageImg);
      const diskSizeGiB = await readDiskLogicalGiB(stageImg, input.diskSizeGiB ?? DEFAULT_DISK_GIB);

      let customDistroFile: string | undefined;
      if (srcCustomDistroPath && fs.existsSync(srcCustomDistroPath)) {
        const stageDistro = path.join(stageDir, "distro.ext4");
        try {
          await fsp.link(srcCustomDistroPath, stageDistro);
        } catch {
          await copySparseFilePreserve(srcCustomDistroPath, stageDistro);
        }
        diskBytes += await allocatedBytes(stageDistro);
        customDistroFile = "distro.ext4";
      }

      const includeWork = Boolean(input.includeWork && srcWorkDir && fs.existsSync(srcWorkDir));
      if (includeWork && srcWorkDir) {
        await copyDirRecursive(srcWorkDir, path.join(stageDir, "work"));
      }

      const now = new Date().toISOString();
      const desktop = Boolean(input.desktop);
      const meta: TemplateMeta = {
        id,
        ownerId: input.ownerId,
        ownerName: input.ownerName.trim() || input.ownerId,
        name,
        description,
        shared: Boolean(input.shared),
        distro: sanitizeDistro(input.distro),
        computeMode: sanitizeComputeMode(input.computeMode),
        desktop,
        desktopSize: sanitizeDesktopSize(input.desktopSize),
        desktopBackend: sanitizeDesktopBackend(input.desktopBackend),
        ...(input.ociImage ? { ociImage: input.ociImage } : {}),
        ...(input.ociDigest ? { ociDigest: input.ociDigest } : {}),
        ...(input.ociPorts && input.ociPorts.length > 0 ? { ociPorts: input.ociPorts } : {}),
        ...(customDistroFile ? { customDistroFile } : {}),
        browserGpu: Boolean(input.browserGpu),
        browserAudio: input.browserAudio !== undefined ? Boolean(input.browserAudio) : desktop,
        browserCamera: Boolean(input.browserCamera),
        browserSerial: Boolean(input.browserSerial),
        browserUsb: Boolean(input.browserUsb),
        browserBluetooth: Boolean(input.browserBluetooth),
        sharedMount: sanitizeSharedMount(input.sharedMount),
        allowGuestShare: Boolean(input.allowGuestShare),
        memoryMiB: input.memoryMiB,
        cpus: input.cpus,
        ...(input.swapMode ? { swapMode: sanitizeSwapMode(input.swapMode, "zram") } : {}),
        diskSizeGiB,
        network: input.network !== false,
        egressPolicy: sanitizeEgressPolicy(input.egressPolicy),
        keepAlive: Boolean(input.keepAlive),
        startupCommand: (input.startupCommand || "").trim().slice(0, 1024),
        includeWork,
        recipe,
        diskBytes,
        createdAt: now,
        updatedAt: now,
        builtAt: input.builtAt
      };

      await fsp.writeFile(path.join(stageDir, "meta.json"), JSON.stringify(meta, null, 2) + "\n", { mode: 0o600 });
      await fsp.rename(stageDir, finalPaths.dir);
      return { ...meta, isOwner: true };
    } catch (err) {
      await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  /**
   * Creates a template backed by an imported OCI `linux/arm64` ext4 rootfs image
   * (`distro.ext4`, volume label `kwroot`) plus a fresh sparse `kwdata.img` overlay.
   */
  async createOciTemplate(
    input: CreateTemplateInput & { ociImage: string; ociDigest: string; ociPorts?: number[] },
    srcDistroExt4Path: string,
    srcDataImgPath: string
  ): Promise<TemplateView> {
    return this.createTemplate(
      {
        ...input,
        computeMode: "server",
        customDistroFile: "distro.ext4",
        builtAt: input.builtAt ?? new Date().toISOString()
      },
      srcDataImgPath,
      undefined,
      srcDistroExt4Path
    );
  }

  async replaceTemplateDisk(
    userId: string,
    templateId: string,
    srcDataImgPath: string,
    patch: {
      name?: string;
      description?: string;
      shared?: boolean;
      recipe?: string;
      startupCommand?: string;
      memoryMiB?: number;
      cpus?: number;
      diskSizeGiB?: number;
      desktop?: boolean;
      desktopSize?: DesktopSizePreset;
      desktopBackend?: DesktopBackend;
      keepAlive?: boolean;
      egressPolicy?: InstanceEgressPolicy;
      builtAt?: string;
    }
  ): Promise<TemplateView> {
    const existing = await this.getOwned(userId, templateId);
    if (!existing) throw new Error("Template not found or not owned by you");

    const paths = this.templatePaths(existing.id);
    const tmpImg = `${paths.dataImgPath}.tmp-${crypto.randomBytes(4).toString("hex")}`;
    await copySparseFilePreserve(srcDataImgPath, tmpImg);
    await fsp.rename(tmpImg, paths.dataImgPath);
    // Invalidate any cached browser kwsparse export since the disk changed
    await fsp.rm(paths.kwsparsePath, { force: true }).catch(() => {});
    const diskBytes = (await allocatedBytes(paths.dataImgPath)) + (await allocatedBytes(paths.customDistroPath));
    const diskSizeGiB = await readDiskLogicalGiB(
      paths.dataImgPath,
      patch.diskSizeGiB ?? existing.diskSizeGiB ?? DEFAULT_DISK_GIB
    );

    const updated: TemplateMeta = {
      ...existing,
      name: patch.name !== undefined ? sanitizeTemplateName(patch.name) : existing.name,
      description: patch.description !== undefined ? sanitizeTemplateDescription(patch.description) : existing.description,
      shared: patch.shared !== undefined ? Boolean(patch.shared) : existing.shared,
      recipe: patch.recipe !== undefined ? sanitizeTemplateRecipe(patch.recipe) : existing.recipe,
      startupCommand:
        patch.startupCommand !== undefined ? patch.startupCommand.trim().slice(0, 1024) : existing.startupCommand,
      memoryMiB: patch.memoryMiB !== undefined ? patch.memoryMiB : existing.memoryMiB,
      cpus: patch.cpus !== undefined ? patch.cpus : existing.cpus,
      diskSizeGiB,
      desktop: patch.desktop !== undefined ? Boolean(patch.desktop) : existing.desktop,
      desktopSize: patch.desktopSize !== undefined ? sanitizeDesktopSize(patch.desktopSize) : existing.desktopSize,
      desktopBackend:
        patch.desktopBackend !== undefined
          ? sanitizeDesktopBackend(patch.desktopBackend)
          : existing.desktopBackend,
      keepAlive: patch.keepAlive !== undefined ? Boolean(patch.keepAlive) : existing.keepAlive,
      egressPolicy: patch.egressPolicy !== undefined ? sanitizeEgressPolicy(patch.egressPolicy) : existing.egressPolicy,
      diskBytes,
      builtAt: patch.builtAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    await this.writeMeta(updated);
    return { ...updated, isOwner: true };
  }

  async updateTemplate(userId: string, idOrName: string, patch: UpdateTemplatePatch): Promise<TemplateView> {
    const existing = await this.getOwned(userId, idOrName);
    if (!existing) throw new Error("Template not found or not owned by you");

    const updated: TemplateMeta = {
      ...existing,
      name: patch.name !== undefined ? sanitizeTemplateName(patch.name) : existing.name,
      description: patch.description !== undefined ? sanitizeTemplateDescription(patch.description) : existing.description,
      shared: patch.shared !== undefined ? Boolean(patch.shared) : existing.shared,
      startupCommand:
        patch.startupCommand !== undefined ? patch.startupCommand.trim().slice(0, 1024) : existing.startupCommand,
      recipe:
        patch.recipe === null
          ? undefined
          : patch.recipe !== undefined
            ? sanitizeTemplateRecipe(patch.recipe)
            : existing.recipe,
      memoryMiB: patch.memoryMiB !== undefined ? patch.memoryMiB : existing.memoryMiB,
      cpus: patch.cpus !== undefined ? patch.cpus : existing.cpus,
      keepAlive: patch.keepAlive !== undefined ? Boolean(patch.keepAlive) : existing.keepAlive,
      egressPolicy: patch.egressPolicy !== undefined ? sanitizeEgressPolicy(patch.egressPolicy) : existing.egressPolicy,
      updatedAt: new Date().toISOString()
    };
    await this.writeMeta(updated);
    return { ...updated, isOwner: true };
  }

  /**
   * Produces (and caches) a gzip-compressed `kwsparse` image of a template's sparse ext4 disk
   * so Browser-Compute VMs can boot custom templates directly in IndexedDB/OPFS via `DataDiskSpec.template`.
   */
  async ensureTemplateKwsparse(
    userId: string,
    idOrName: string
  ): Promise<{ filePath: string; template: TemplateView }> {
    const template = await this.getVisible(userId, idOrName);
    if (!template) {
      throw new Error("Template not found or not accessible");
    }
    const paths = this.templatePaths(template.id);
    const imgStat = await fsp.stat(paths.dataImgPath).catch(() => null);
    if (!imgStat || !imgStat.isFile()) {
      throw new Error("Template disk image is missing");
    }

    const cachedStat = await fsp.stat(paths.kwsparsePath).catch(() => null);
    if (cachedStat && cachedStat.isFile() && cachedStat.mtimeMs >= imgStat.mtimeMs && cachedStat.size > 0) {
      return { filePath: paths.kwsparsePath, template };
    }

    let pending = this.kwsparseInFlight.get(template.id);
    if (!pending) {
      pending = (async () => {
        const blocks: Array<[number, Uint8Array]> = [];
        const fh = await fsp.open(paths.dataImgPath, "r");
        try {
          const st = await fh.stat();
          const totalSize = st.size;
          const chunkBlocks = 1024; // 4 MiB per read for fast sparse hole skipping
          const chunkBytes = chunkBlocks * KWSPARSE_BLOCK_SIZE;
          const readBuf = Buffer.allocUnsafe(chunkBytes);
          const zeroBuf = Buffer.alloc(chunkBytes);
          let offset = 0;
          while (offset < totalSize) {
            const toRead = Math.min(readBuf.byteLength, totalSize - offset);
            const { bytesRead } = await fh.read(readBuf, 0, toRead, offset);
            if (bytesRead <= 0) break;
            if (readBuf.subarray(0, bytesRead).compare(zeroBuf.subarray(0, bytesRead)) === 0) {
              offset += bytesRead;
              continue;
            }
            for (let inner = 0; inner < bytesRead; inner += KWSPARSE_BLOCK_SIZE) {
              const len = Math.min(KWSPARSE_BLOCK_SIZE, bytesRead - inner);
              const slice = readBuf.subarray(inner, inner + len);
              if (len === KWSPARSE_BLOCK_SIZE && isZeroBlock(slice)) continue;
              if (len < KWSPARSE_BLOCK_SIZE) {
                const padded = new Uint8Array(KWSPARSE_BLOCK_SIZE);
                padded.set(slice);
                if (isZeroBlock(padded)) continue;
                blocks.push([(offset + inner) / KWSPARSE_BLOCK_SIZE, padded]);
              } else {
                blocks.push([(offset + inner) / KWSPARSE_BLOCK_SIZE, new Uint8Array(slice)]);
              }
            }
            offset += bytesRead;
          }
          const rawSparse = encodeKwsparse({
            size: totalSize,
            blockSize: KWSPARSE_BLOCK_SIZE,
            blocks
          });
          const gz = await gzipAsync(rawSparse, { level: 6 });
          const tmpPath = `${paths.kwsparsePath}.tmp-${crypto.randomBytes(4).toString("hex")}`;
          await fsp.writeFile(tmpPath, gz, { mode: 0o600 });
          await fsp.rename(tmpPath, paths.kwsparsePath);
          return paths.kwsparsePath;
        } finally {
          await fh.close();
        }
      })().finally(() => {
        this.kwsparseInFlight.delete(template.id);
      });
      this.kwsparseInFlight.set(template.id, pending);
    }

    const filePath = await pending;
    return { filePath, template };
  }

  async deleteTemplate(userId: string, idOrName: string): Promise<void> {
    const existing = await this.getOwned(userId, idOrName);
    if (!existing) throw new Error("Template not found or not owned by you");
    const { dir } = this.templatePaths(existing.id);
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

export interface StarterBlueprintPreset {
  id: string;
  label: string;
  name: string;
  distro: DistroId;
  description: string;
  recipe: string;
  startupCommand?: string;
  desktop?: boolean;
  desktopSize?: DesktopSizePreset;
  desktopBackend?: DesktopBackend;
}

export const STARTER_BLUEPRINT_PRESETS: readonly StarterBlueprintPreset[] = [
  {
    id: "rakazo-agent-alpine",
    label: "Rakazo Agent Sandbox (Alpine)",
    name: "rakazo-agent-sandbox",
    distro: "alpine",
    description: "Rakazo AI agent sandbox with git, Python 3, Node.js, curl, jq & ripgrep",
    recipe: [
      'grep -q "/community" /etc/apk/repositories || sed -n "s#/main#/community#p" /etc/apk/repositories >> /etc/apk/repositories',
      "apk add --no-cache git python3 py3-pip nodejs npm curl jq ripgrep bash openssh-client ca-certificates",
      "git --version && python3 --version && node -v && rg --version && jq --version"
    ].join("\n")
  },
  {
    id: "rakazo-agent-debian",
    label: "Rakazo Agent Sandbox (Debian)",
    name: "rakazo-agent-debian",
    distro: "debian",
    description: "Debian 13 Rakazo AI agent sandbox with git, Python 3, Node.js, curl, jq & ripgrep",
    recipe: [
      "apt-get update -q",
      "apt-get install -y --no-install-recommends git python3 python3-venv python3-pip nodejs npm curl jq ripgrep bash openssh-client ca-certificates",
      "apt-get clean && rm -rf /var/lib/apt/lists/*",
      "git --version && python3 --version && node -v && rg --version && jq --version"
    ].join("\n")
  },
  {
    id: "computer-use-desktop",
    label: "Computer-Use Desktop (Debian)",
    name: "computer-use-desktop",
    distro: "debian",
    desktop: true,
    desktopSize: "1024x640",
    desktopBackend: "fbdev",
    description: "Ready-to-use Xorg /dev/fb0 + Openbox + tint2 + xterm + xdotool + Python 3 desktop for AI Computer-Use agents",
    startupCommand: "exec /usr/local/bin/start-computer-use-desktop",
    recipe: [
      "export DEBIAN_FRONTEND=noninteractive",
      "apt-get update -q",
      "apt-get install -y --no-install-recommends xserver-xorg-core xserver-xorg-video-fbdev xserver-xorg-input-evdev xinit openbox tint2 xterm x11-utils xdotool xclip dbus-x11 fonts-dejavu-core python3 curl jq git ca-certificates",
      "apt-get clean && rm -rf /var/lib/apt/lists/*",
      "mkdir -p /etc/X11/xorg.conf.d",
      "cat <<'EOF' > /etc/X11/xorg.conf.d/10-kernbox-fbdev.conf",
      'Section "Device"',
      '  Identifier "FBDev"',
      '  Driver "fbdev"',
      '  Option "fbdev" "/dev/fb0"',
      "EndSection",
      'Section "ServerFlags"',
      '  Option "AutoAddDevices" "true"',
      '  Option "BlankTime" "0"',
      '  Option "StandbyTime" "0"',
      '  Option "SuspendTime" "0"',
      '  Option "OffTime" "0"',
      "EndSection",
      "EOF",
      "cat <<'EOF' > /usr/local/bin/start-computer-use-desktop",
      "#!/bin/sh",
      "set -eu",
      "export DISPLAY=:0",
      "export HOME=/home/user",
      "mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix",
      "Xorg :0 -noreset -nolisten tcp vt1 >/work/xorg.log 2>&1 &",
      "XPID=$!",
      "i=0; while [ $i -lt 50 ]; do [ -S /tmp/.X11-unix/X0 ] && break; sleep 0.1; i=$((i+1)); done",
      "openbox-session >/work/openbox.log 2>&1 &",
      "sleep 0.5",
      "tint2 >/dev/null 2>&1 &",
      "xterm -geometry 100x28+24+24 -title 'Kernbox Computer-Use Terminal' >/dev/null 2>&1 &",
      "wait $XPID",
      "EOF",
      "chmod +x /usr/local/bin/start-computer-use-desktop",
      "Xorg -version 2>&1 | head -n 3 || true"
    ].join("\n")
  },
  {
    id: "wayland-desktop-debian",
    label: "Wayland Desktop (Debian + wland)",
    name: "wayland-desktop-debian",
    distro: "debian",
    desktop: true,
    desktopSize: "1280x720",
    desktopBackend: "wayland",
    description: "Native multi-window Wayland compositor (wland) with foot terminal, Mousepad editor, XWayland & Mesa software/GPU rendering",
    startupCommand: "wland foot",
    recipe: [
      "export DEBIAN_FRONTEND=noninteractive",
      "apt-get update -q",
      "apt-get install -y --no-install-recommends foot mousepad xwayland wl-clipboard libwayland-client0 libwayland-egl1 libegl1 libgles2 libvulkan1 mesa-vulkan-drivers dbus-x11 fonts-dejavu-core fonts-liberation git curl jq ca-certificates",
      "apt-get clean && rm -rf /var/lib/apt/lists/*",
      "foot --version && which wland || true"
    ].join("\n")
  }
];

