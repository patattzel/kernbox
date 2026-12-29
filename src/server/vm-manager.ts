import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Writable } from "node:stream";
import {
  bundledKernelUrl,
  createKernel,
  decodeSnapshot,
  encodeSnapshot,
  loadKernelModule,
  MemoryFs,
  nodeFs,
  type GuestSocket,
  type MountsOption,
  type Pty,
  type TailscaleEvent,
  type TailscaleSpec,
  type WorkerKernel
} from "unkernel/node";

// Cache compiled unkernel WebAssembly.Module instances (UP and SMP) so every
// subsequent VM boot / blueprint build skips reading, SMP-patching & WASM compilation.
const compiledKernelCache = new Map<boolean, Promise<WebAssembly.Module>>();
function getCompiledKernelModule(smp: boolean): Promise<WebAssembly.Module> {
  let cached = compiledKernelCache.get(smp);
  if (!cached) {
    cached = fsp
      .readFile(bundledKernelUrl)
      .then((bytes) => loadKernelModule(bytes, { smp }))
      .catch((err) => {
        compiledKernelCache.delete(smp);
        throw err;
      });
    compiledKernelCache.set(smp, cached);
  }
  return cached;
}
import type { WebSocket } from "ws";
import { exportInstanceArchive, extractInstanceArchive } from "./archive.js";
import { registerKernboxCompatCommand } from "./arm64-compat.js";
import { getInstalledUnkernelVersion } from "./asset-compression.js";
import type { AppConfig } from "./config.js";
import { quotaReached } from "./quotas.js";
import { executeDesktopActionsOnEvdev } from "./desktop-input.js";
import { encodeRgbaToPng } from "./display-png.js";
import {
  DEFAULT_DISK_GIB,
  GIB_BYTES,
  growExt4DiskImage,
  readDiskLogicalBytes,
  readDiskLogicalGiB,
  sanitizeDiskSizeGiB,
  type DistroManager
} from "./distro-manager.js";
import type { DomainRouteStore } from "./domains.js";
import { sanitizeEgressPolicy } from "./egress-policy.js";
import { parseProcNetTcpListeningPorts, registerKernboxGuestCli } from "./guest-cli.js";
import { NetBirdBinaryManager } from "./netbird-binary.js";
import { NetBirdCredentialStore, sanitizeNetBirdConfig } from "./netbird-store.js";
import {
  buildDevcontainerEnvScript,
  cloneGitRepoIntoDir,
  discoverDevcontainerInDir,
  parseGitRepoUrl,
  sanitizeGitBranch
} from "./devcontainer.js";
import { importOciImageToExt4, parseOciImageRef, type OciRegistryAuth } from "./oci-importer.js";
import type { SafeWispServer } from "./safe-wisp.js";
import type { SecretVault } from "./secrets.js";
import type { PublicShareStore } from "./shares.js";
import {
  deterministicMacForInstance,
  generateSnapshotId,
  SnapshotStore,
  type StoredSnapshotMeta
} from "./snapshots.js";
import {
  meshHostnameForMeta,
  meshSlugForName,
  parseDesktopSize,
  sanitizeComputeMode,
  sanitizeDesktopBackend,
  sanitizeDesktopSize,
  sanitizeSharedMount,
  sanitizeSwapMode,
  type InstanceStorage
} from "./storage.js";
import { sanitizeTailscaleConfig, TailscaleCredentialStore, validateControlUrl } from "./tailscale-store.js";
import {
  sanitizeTemplateName,
  sanitizeTemplateRecipe,
  TemplateStore,
  type UpdateTemplatePatch
} from "./templates.js";
import type {
  ComputeMode,
  DesktopAction,
  DesktopBackend,
  DesktopSizePreset,
  DistroId,
  InstanceEgressPolicy,
  InstanceMeta,
  InstanceNetBirdConfig,
  InstanceNetBirdStatusView,
  InstanceSnapshotSummary,
  InstanceStatus,
  InstanceTailscaleConfig,
  InstanceTailscaleStatusView,
  InstanceView,
  SharedMountMode,
  SwapMode,
  TemplateBuildJob,
  TemplateView,
  TerminalTabSummary,
  UserNotification,
  WorkspaceImportJob
} from "./types.js";
import { attachServerWaylandBridge } from "./wayland-bridge.js";
import { WlandBinaryManager } from "./wland-binary.js";

const SCROLLBACK_LIMIT_BYTES = 128 * 1024;
const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 6_000;
const NETBIRD_DAEMON_SOCK = "unix:///tmp/netbird.sock";
const NETBIRD_BIN_MOUNT = "/run/kernbox/netbird-bin";
const NETBIRD_STATE_MOUNT = "/var/lib/netbird";
const WLAND_BIN_MOUNT = "/run/kernbox/wlandr";

function hydrateMemoryFs(mfs: MemoryFs, files: Record<string, string> | undefined): void {
  if (!files) return;
  for (const [rel, b64] of Object.entries(files)) {
    const clean = rel.replace(/^\/+/, "");
    if (!clean || clean.includes("..")) continue;
    try {
      mfs.writeFile(`/${clean}`, Buffer.from(b64, "base64"), { mode: 0o600 });
    } catch {
      // skip invalid entries
    }
  }
}

function snapshotMemoryFs(mfs: MemoryFs, dir = "/"): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (cur: string): void => {
    let entries: string[];
    try {
      entries = mfs.list(cur);
    } catch {
      return;
    }
    for (const name of entries) {
      if (!name || name.startsWith(".")) continue; // skip atomic temp files
      const full = cur === "/" ? `/${name}` : `${cur}/${name}`;
      const st = mfs.stat(full);
      if (!st) continue;
      if (st.type === "dir") {
        walk(full);
      } else if (st.type === "file") {
        try {
          const bytes = mfs.readFile(full);
          out[full.slice(1)] = Buffer.from(bytes).toString("base64");
        } catch {
          // ignore transient reads
        }
      }
    }
  };
  walk(dir);
  return out;
}

class ScrollbackRing {
  private chunks: Uint8Array[] = [];
  private totalBytes = 0;

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    const copy = new Uint8Array(chunk);
    this.chunks.push(copy);
    this.totalBytes += copy.byteLength;
    while (this.totalBytes > SCROLLBACK_LIMIT_BYTES && this.chunks.length > 1) {
      const removed = this.chunks.shift()!;
      this.totalBytes -= removed.byteLength;
    }
    if (this.totalBytes > SCROLLBACK_LIMIT_BYTES && this.chunks.length === 1) {
      const only = this.chunks[0];
      this.chunks[0] = only.subarray(only.byteLength - SCROLLBACK_LIMIT_BYTES);
      this.totalBytes = this.chunks[0].byteLength;
    }
  }

  snapshot(): Buffer {
    if (this.chunks.length === 0) return Buffer.alloc(0);
    return Buffer.concat(this.chunks);
  }
}

export class TerminalSession {
  readonly id: string;
  readonly title: string;
  readonly createdAt: string;
  readonly pty: Pty;
  readonly retainAfterExit: boolean;
  readonly clients = new Set<WebSocket>();
  private readonly scrollback = new ScrollbackRing();
  private closed = false;
  private onEndedCallback: () => void;

  constructor(id: string, title: string, pty: Pty, onEnded: () => void, opts?: { retainAfterExit?: boolean }) {
    this.id = id;
    this.title = title;
    this.createdAt = new Date().toISOString();
    this.pty = pty;
    this.retainAfterExit = Boolean(opts?.retainAfterExit);
    this.onEndedCallback = onEnded;
    void this.pumpOutput();
    void this.watchEnd();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  summary(): TerminalTabSummary {
    return {
      id: this.id,
      title: this.title,
      createdAt: this.createdAt,
      clients: this.clients.size
    };
  }

  attach(ws: WebSocket): void {
    this.clients.add(ws);
    const history = this.scrollback.snapshot();
    if (history.byteLength > 0 && ws.readyState === ws.OPEN) {
      ws.send(history);
    }
  }

  detach(ws: WebSocket): void {
    this.clients.delete(ws);
  }

  async write(data: Uint8Array | string): Promise<void> {
    if (this.closed) return;
    try {
      await this.pty.write(data);
    } catch {
      // PTY closed
    }
  }

  resize(cols: number, rows: number): void {
    if (this.closed) return;
    const safeCols = Math.max(20, Math.min(400, Math.floor(cols)));
    const safeRows = Math.max(5, Math.min(200, Math.floor(rows)));
    try {
      this.pty.resize(safeCols, safeRows);
    } catch {
      // ignore
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.pty.close();
    } catch {
      // ignore
    }
    for (const ws of this.clients) {
      if (ws.readyState === ws.OPEN) {
        ws.close(1000, "Terminal closed");
      }
    }
    this.clients.clear();
  }

  private async pumpOutput(): Promise<void> {
    const reader = this.pty.output.getReader();
    try {
      while (!this.closed) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        this.scrollback.push(value);
        const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        for (const ws of this.clients) {
          if (ws.readyState === ws.OPEN) {
            ws.send(buf);
          }
        }
      }
    } catch {
      // stream terminated
    } finally {
      reader.releaseLock();
    }
  }

  private async watchEnd(): Promise<void> {
    try {
      await this.pty.ended;
    } catch {
      // ignore
    }
    if (this.closed) return;
    this.closed = true;
    const notice = Buffer.from(
      this.retainAfterExit
        ? this.pty.exitCode === 0
          ? "\r\n[Startup command completed · exit 0]\r\n"
          : "\r\n[Startup command failed · " + (this.pty.exitCode == null ? "interrupted" : "exit " + this.pty.exitCode) + " · review logs above]\r\n"
        : "\r\n\x1b[90m[Shell exited — open a new tab or reconnect to start a fresh shell]\x1b[0m\r\n"
    );
    this.scrollback.push(notice);
    for (const ws of this.clients) {
      if (ws.readyState === ws.OPEN) {
        ws.send(notice);
        if (!this.retainAfterExit) {
          ws.close(1000, "Shell exited");
        }
      }
    }
    if (!this.retainAfterExit) {
      this.clients.clear();
      this.onEndedCallback();
    }
  }
}

// Detachable PTYs keep their session ID on wake. Keep that attach handle private
// and derive a stable tab identifier scoped to this user and instance.
function shellTabId(instanceKey: string, pty: Pty): string {
  if (!pty.sessionId) return `tab-${crypto.randomBytes(8).toString("hex")}`;
  const digest = crypto.createHash("sha256").update(instanceKey).update("\0").update(pty.sessionId).digest("hex");
  return `tab-${digest.slice(0, 24)}`;
}

function terminalTitles(rt: RunningInstance): Record<string, string> {
  return Object.fromEntries([...rt.terminals.values()].map(term => [shellTabId(rt.key, term.pty), term.title]));
}

interface RunningInstance {
  oci?: boolean;
  autoWaylandFoot?: boolean;
  launchingFoot?: Promise<void>;
  key: string;
  userId: string;
  instanceId: string;
  status: InstanceStatus;
  errorMessage?: string;
  diskError?: string;
  vm: WorkerKernel | null;
  secretsFs: MemoryFs;
  terminals: Map<string, TerminalSession>;
  nextTabNum: number;
  lastActivityMs: number;
  activeExecCount: number;
  hibernating?: boolean;
  tailscaleStatus?: InstanceTailscaleStatusView;
  netbirdEnabled?: boolean;
  netbirdStateFs?: MemoryFs;
  netbirdStatus?: InstanceNetBirdStatusView;
  netbirdDaemonPty?: Pty | null;
  netbirdUpPty?: Pty | null;
  netbirdPollTimer?: NodeJS.Timeout | null;
  netbirdSaveTimer?: NodeJS.Timeout | null;
  netbirdUnsubscribe?: (() => void) | null;
  cachedPorts?: number[];
  cachedPortsAt?: number;
  startPromise?: Promise<void>;
  stopPromise?: Promise<void>;
  hibernatePromise?: Promise<void>;
}

export class VmManager {
  private readonly config: AppConfig;
  private readonly storage: InstanceStorage;
  private readonly distros: DistroManager;
  private readonly wisp: SafeWispServer;
  private readonly secrets: SecretVault;
  private readonly shares: PublicShareStore;
  private readonly domains: DomainRouteStore | null;
  private readonly snapshots: SnapshotStore;
  private readonly templates: TemplateStore;
  private readonly tailscaleCreds: TailscaleCredentialStore;
  private readonly netbirdCreds: NetBirdCredentialStore;
  private readonly netbirdBin: NetBirdBinaryManager;
  private readonly wlandBin: WlandBinaryManager;
  private readonly runtime = new Map<string, RunningInstance>();
  private readonly egressPolicies = new Map<string, InstanceEgressPolicy>();
  private readonly templateBuilds = new Map<string, TemplateBuildJob>();
  private readonly activeBuildByUser = new Map<string, string>();
  private readonly workspaceImports = new Map<string, WorkspaceImportJob>();
  private readonly activeWorkspaceImportByUser = new Map<string, string>();
  private readonly notificationsByUser = new Map<string, UserNotification[]>();
  private nextNotificationId = 1;
  private idleTimer: NodeJS.Timeout | null = null;
  private onInstanceHibernated: ((userId: string, instanceId: string) => void) | null = null;
  private shuttingDown = false;

  constructor(
    config: AppConfig,
    storage: InstanceStorage,
    distros: DistroManager,
    wisp: SafeWispServer,
    secrets: SecretVault,
    shares: PublicShareStore,
    tailscaleCreds?: TailscaleCredentialStore,
    netbirdCreds?: NetBirdCredentialStore,
    netbirdBin?: NetBirdBinaryManager,
    snapshots?: SnapshotStore,
    templates?: TemplateStore,
    domains?: DomainRouteStore
  ) {
    this.config = config;
    this.storage = storage;
    this.distros = distros;
    this.wisp = wisp;
    this.secrets = secrets;
    this.shares = shares;
    this.domains = domains ?? null;
    this.snapshots = snapshots ?? new SnapshotStore();
    this.templates = templates ?? new TemplateStore(config.dataDir);
    this.tailscaleCreds = tailscaleCreds ?? new TailscaleCredentialStore(config.dataDir);
    this.netbirdCreds = netbirdCreds ?? new NetBirdCredentialStore(config.dataDir);
    this.netbirdBin = netbirdBin ?? new NetBirdBinaryManager(config.dataDir);
    this.wlandBin = new WlandBinaryManager(config.dataDir);

    // Wire per-user inter-VM private mesh (<name>.kernbox.local / <name>.internal)
    this.wisp.setMeshConnector((userId, fromInstanceId, targetRef, port) =>
      this.connectMeshPeer(userId, fromInstanceId, targetRef, port)
    );

    // Wire live per-instance outbound domain egress policy for both Server & Browser VMs
    this.wisp.setEgressPolicyLookup((userId, instanceId) =>
      this.egressPolicies.get(this.key(userId, instanceId))
    );
    void this.primeEgressPolicies();

    // Always run periodic idle check so per-instance idleTimeoutMinutes works even when global IDLE_TIMEOUT_MINUTES=0
    this.idleTimer = setInterval(() => {
      void this.reapIdleInstances();
    }, 60_000);
    this.idleTimer.unref();
  }

  getWlandVersion(): string | null {
    return this.wlandBin.isAvailable() ? this.wlandBin.wlandVersion : null;
  }

  setOnInstanceHibernated(cb: (userId: string, instanceId: string) => void): void {
    this.onInstanceHibernated = cb;
  }

  private async primeEgressPolicies(): Promise<void> {
    try {
      const all = await this.storage.listAllInstances();
      for (const meta of all) {
        this.egressPolicies.set(this.key(meta.userId, meta.id), meta.egressPolicy);
      }
    } catch {
      // ignore startup race
    }
  }

  private key(userId: string, instanceId: string): string {
    return `${userId}\0${instanceId}`;
  }

  pushNotification(
    userId: string,
    instanceId: string,
    instanceName: string,
    message: string,
    kind: "info" | "success" | "error" = "info"
  ): UserNotification {
    const item: UserNotification = {
      id: this.nextNotificationId++,
      instanceId,
      instanceName,
      message: message.trim().slice(0, 300),
      kind,
      createdAt: new Date().toISOString()
    };
    const list = this.notificationsByUser.get(userId) ?? [];
    list.push(item);
    if (list.length > 50) {
      list.splice(0, list.length - 50);
    }
    this.notificationsByUser.set(userId, list);
    return item;
  }

  pollNotifications(userId: string, sinceId = 0): { notifications: UserNotification[]; latestId: number } {
    const list = this.notificationsByUser.get(userId) ?? [];
    const latestId = list.length > 0 ? list[list.length - 1].id : sinceId;
    const notifications = sinceId > 0 ? list.filter((n) => n.id > sinceId) : list.slice(-10);
    return { notifications, latestId };
  }

  private countUserRunning(userId: string): number {
    let count = 0;
    for (const r of this.runtime.values()) {
      if (r.userId === userId && (r.status === "running" || r.status === "starting" || r.status === "waking")) {
        count++;
      }
    }
    return count;
  }

  getRunningSummary(): { totalRunning: number } {
    let totalRunning = 0;
    for (const r of this.runtime.values()) {
      if (r.status === "running" || r.status === "starting" || r.status === "waking") totalRunning++;
    }
    return { totalRunning };
  }

  async listViews(userId: string): Promise<InstanceView[]> {
    const metas = await this.storage.listInstances(userId);
    for (const meta of metas) {
      this.egressPolicies.set(this.key(meta.userId, meta.id), meta.egressPolicy);
    }
    return Promise.all(metas.map((meta) => this.toView(meta)));
  }

  async getView(userId: string, instanceId: string): Promise<InstanceView | null> {
    const meta = await this.storage.readMeta(userId, instanceId);
    if (!meta) return null;
    this.egressPolicies.set(this.key(meta.userId, meta.id), meta.egressPolicy);
    return this.toView(meta);
  }

  private isHibernateCompatible(hibMeta: StoredSnapshotMeta, meta: InstanceMeta, currentVersion: string): boolean {
    if (hibMeta.unkernelVersion && hibMeta.unkernelVersion !== currentVersion) return false;
    if (hibMeta.distro !== meta.distro) return false;
    const targetCpus = Math.max(1, Math.min(this.config.maxCpusPerInstance, meta.cpus || 1));
    if (hibMeta.cpus !== targetCpus) return false;
    if (hibMeta.memoryMiB !== meta.memoryMiB) return false;
    if (hibMeta.desktop !== meta.desktop || hibMeta.desktopSize !== meta.desktopSize) return false;
    if (hibMeta.desktop && sanitizeDesktopBackend(hibMeta.desktopBackend) !== sanitizeDesktopBackend(meta.desktopBackend)) {
      return false;
    }
    if (hibMeta.network !== meta.network) return false;
    if (hibMeta.hasTailscale !== Boolean(meta.network && meta.tailscale?.enabled)) return false;
    return true;
  }

  private async toView(meta: InstanceMeta): Promise<InstanceView> {
    const rt = this.runtime.get(this.key(meta.userId, meta.id));
    const paths = this.storage.instancePaths(meta.userId, meta.id);
    const currentVersion = getInstalledUnkernelVersion();
    const [
      diskUsageBytes,
      diskSizeBytes,
      workUsageBytes,
      secretCount,
      snapshotCount,
      incompatibleSnapshotCount,
      hibMeta,
      tsCreds,
      nbCreds
    ] = await Promise.all([
      this.storage.allocatedFileBytes(paths.dataImgPath),
      readDiskLogicalBytes(paths.dataImgPath, meta.diskSizeGiB),
      this.storage.dirUsageBytes(paths.workDir),
      this.secrets.countEffectiveSecrets(meta.userId, meta.id),
      this.snapshots.count(paths.dir),
      this.snapshots.countIncompatible(paths.dir, currentVersion),
      !rt && meta.computeMode === "server" ? this.snapshots.readHibernateMeta(paths.dir) : Promise.resolve(null),
      this.tailscaleCreds.read(meta.userId, meta.id),
      this.netbirdCreds.read(meta.userId, meta.id)
    ]);
    const effectiveDiskSizeGiB = Math.max(
      this.config.minDiskGiB,
      Math.round(diskSizeBytes / GIB_BYTES) || meta.diskSizeGiB || DEFAULT_DISK_GIB
    );

    let statsView: InstanceView["stats"];
    if (rt?.vm && rt.status === "running") {
      try {
        const st = rt.vm.stats();
        statsView = {
          uptimeMs: Math.round(st.uptimeMs),
          memoryMiB: rt.vm.memoryMiB,
          cpus: st.cpus,
          transport: rt.vm.transport,
          netRxBytes: st.net?.rx ?? 0,
          netTxBytes: st.net?.tx ?? 0,
          diskReads: st.block?.reads ?? 0,
          diskWrites: st.block?.writes ?? 0,
          jitCompiled: st.jit?.compiled ?? 0
        };
      } catch {
        // ignore if transitioning
      }
    }

    const derivedStatus: InstanceStatus = rt?.status ?? (hibMeta ? "hibernated" : "stopped");
    const hibernateCompatible = hibMeta ? this.isHibernateCompatible(hibMeta, meta, currentVersion) : undefined;

    return {
      ...meta,
      diskSizeGiB: effectiveDiskSizeGiB,
      status: derivedStatus,
      errorMessage: rt?.errorMessage,
      diskError: rt?.diskError,
      meshHostname: meshHostnameForMeta(meta),
      diskUsageBytes,
      diskSizeBytes,
      workUsageBytes,
      secretCount,
      publicShareCount: this.shares.countForInstance(meta.userId, meta.id),
      domainRouteCount: this.domains ? this.domains.countForInstance(meta.userId, meta.id) : 0,
      snapshotCount,
      incompatibleSnapshotCount,
      needsMigration: Boolean(meta.legacySwapDefault) || incompatibleSnapshotCount > 0,
      hasCustomRootfs: Boolean(meta.customDistroFile && fs.existsSync(paths.customDistroPath)),
      hibernatedAt: hibMeta ? hibMeta.createdAt : null,
      hibernateSizeBytes: hibMeta ? hibMeta.sizeBytes : null,
      ...(hibernateCompatible !== undefined ? { hibernateCompatible } : {}),
      hasTailscaleAuthKey: Boolean(tsCreds.authKey),
      hasTailscaleState: Boolean(tsCreds.state),
      tailscaleStatus: rt?.tailscaleStatus,
      hasNetBirdSetupKey: Boolean(nbCreds.setupKey),
      hasNetBirdState: Boolean(nbCreds.stateFiles && Object.keys(nbCreds.stateFiles).length > 0),
      netbirdStatus: rt?.netbirdStatus,
      displayActive: Boolean(rt?.vm?.display?.mode),
      listeningPorts: rt?.status === "running" ? rt.cachedPorts : undefined,
      terminals: rt ? [...rt.terminals.values()].map((t) => t.summary()) : [],
      stats: statsView
    };
  }

  private checkServerCapacity(userId: string) {
    if (quotaReached(this.countUserRunning(userId), this.config.maxRunningPerUser)) {
      throw new Error("Running instance limit reached (" + this.config.maxRunningPerUser + "). Create stopped or choose Browser compute.");
    }
  }

  async createInstance(params: {
    autoStart?: boolean;
    userId: string;
    name: string;
    distro: DistroId;
    templateId?: string;
    includeTemplateWork?: boolean;
    computeMode?: ComputeMode;
    desktop?: boolean;
    desktopSize?: DesktopSizePreset;
    desktopBackend?: DesktopBackend;
    browserGpu?: boolean;
    browserAudio?: boolean;
    browserCamera?: boolean;
    browserSerial?: boolean;
    browserUsb?: boolean;
    browserBluetooth?: boolean;
    memoryMiB?: number;
    cpus?: number;
    swapMode?: SwapMode;
    diskSizeGiB?: number;
    network?: boolean;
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
    tailscaleAuthKey?: string;
    netbird?: Partial<InstanceNetBirdConfig>;
    netbirdSetupKey?: string;
  }, workspace?: Parameters<InstanceStorage["createInstanceRecord"]>[1]): Promise<InstanceView> {
    const existing = await this.storage.listInstances(params.userId);
    if (quotaReached(existing.length, this.config.maxInstancesPerUser)) {
      throw new Error(`Instance limit reached (max ${this.config.maxInstancesPerUser} per user)`);
    }

    const cleanName = params.name.trim().slice(0, 48);
    if (!cleanName) {
      throw new Error("Instance name is required");
    }

    let tpl: TemplateView | null = null;
    if (typeof params.templateId === "string" && params.templateId.trim()) {
      tpl = await this.templates.getVisible(params.userId, params.templateId);
      if (!tpl) {
        throw new Error(`Template "${params.templateId}" not found or not accessible`);
      }
    }

    const distro: DistroId = tpl ? tpl.distro : params.distro;
    const hasCustomDistro = Boolean(tpl?.customDistroFile === "distro.ext4");
    const computeMode = hasCustomDistro ? "server" : sanitizeComputeMode(params.computeMode ?? tpl?.computeMode);
    if (params.autoStart && computeMode === "server") this.checkServerCapacity(params.userId);
    const desktop = params.desktop !== undefined ? Boolean(params.desktop) : Boolean(tpl?.desktop);
    const desktopSize = sanitizeDesktopSize(params.desktopSize ?? tpl?.desktopSize);
    const desktopBackend = sanitizeDesktopBackend(params.desktopBackend ?? tpl?.desktopBackend);
    const browserGpu = params.browserGpu !== undefined ? Boolean(params.browserGpu) : Boolean(tpl?.browserGpu);
    const browserAudio =
      params.browserAudio !== undefined ? Boolean(params.browserAudio) : tpl ? tpl.browserAudio : desktop;
    const browserCamera = params.browserCamera !== undefined ? Boolean(params.browserCamera) : Boolean(tpl?.browserCamera);
    const browserSerial = params.browserSerial !== undefined ? Boolean(params.browserSerial) : Boolean(tpl?.browserSerial);
    const browserUsb = params.browserUsb !== undefined ? Boolean(params.browserUsb) : Boolean(tpl?.browserUsb);
    const browserBluetooth =
      params.browserBluetooth !== undefined ? Boolean(params.browserBluetooth) : Boolean(tpl?.browserBluetooth);
    const memoryMiB = Math.max(
      this.config.minMemoryMiB,
      Math.min(this.config.maxMemoryMiB, Math.floor(params.memoryMiB ?? tpl?.memoryMiB ?? this.config.defaultMemoryMiB))
    );
    const cpus = Math.max(
      1,
      Math.min(this.config.maxCpusPerInstance, Math.floor(params.cpus ?? tpl?.cpus ?? this.config.defaultCpus))
    );
    const swapMode = sanitizeSwapMode(params.swapMode ?? tpl?.swapMode, "zram");
    const tplDiskGiB = tpl?.diskSizeGiB ? sanitizeDiskSizeGiB(tpl.diskSizeGiB, DEFAULT_DISK_GIB, this.config.maxDiskGiB) : undefined;
    const requestedDiskGiB =
      params.diskSizeGiB !== undefined
        ? sanitizeDiskSizeGiB(params.diskSizeGiB, this.config.defaultDiskGiB, this.config.maxDiskGiB)
        : undefined;
    const diskSizeGiB = tplDiskGiB
      ? Math.max(tplDiskGiB, requestedDiskGiB ?? tplDiskGiB)
      : (requestedDiskGiB ?? this.config.defaultDiskGiB);
    const network = params.network ?? tpl?.network ?? true;
    const egressPolicy = sanitizeEgressPolicy(params.egressPolicy ?? tpl?.egressPolicy);
    const sharedMount = sanitizeSharedMount(params.sharedMount ?? tpl?.sharedMount);
    const allowGuestShare =
      params.allowGuestShare !== undefined ? Boolean(params.allowGuestShare) : Boolean(tpl?.allowGuestShare);
    const keepAlive = computeMode === "server" ? Boolean(params.keepAlive ?? tpl?.keepAlive) : false;
    const autoStartOnBoot = computeMode === "server" ? Boolean(params.autoStartOnBoot) : false;
    const autoHibernate =
      computeMode === "server"
        ? params.autoHibernate !== undefined
          ? Boolean(params.autoHibernate)
          : this.config.defaultAutoHibernate
        : false;
    const idleTimeoutMinutes =
      computeMode === "server" &&
      typeof params.idleTimeoutMinutes === "number" &&
      Number.isFinite(params.idleTimeoutMinutes) &&
      params.idleTimeoutMinutes >= 0
        ? Math.min(1440, Math.floor(params.idleTimeoutMinutes))
        : null;
    const wakeOnRequest = params.wakeOnRequest !== undefined ? Boolean(params.wakeOnRequest) : true;
    const startupCommand = (params.startupCommand ?? tpl?.startupCommand ?? "").trim().slice(0, 2000);
    const tailscale = sanitizeTailscaleConfig(params.tailscale);
    if (tailscale.controlURL) {
      await validateControlUrl(tailscale.controlURL, this.config.allowPrivateNetwork, this.config.allowedPrivateHosts);
    }
    const netbird = sanitizeNetBirdConfig(params.netbird);
    if (netbird.managementURL) {
      await validateControlUrl(netbird.managementURL, this.config.allowPrivateNetwork, this.config.allowedPrivateHosts);
    }

    const meta = await this.storage.createInstanceRecord({
      userId: params.userId,
      name: cleanName,
      distro,
      templateId: tpl?.id,
      computeMode,
      desktop,
      desktopSize,
      desktopBackend,
      ...(tpl?.ociImage ? { ociImage: tpl.ociImage } : {}),
      ...(tpl?.ociDigest ? { ociDigest: tpl.ociDigest } : {}),
      ...(tpl?.ociPorts && tpl.ociPorts.length > 0 ? { ociPorts: tpl.ociPorts } : {}),
      ...(hasCustomDistro ? { customDistroFile: "distro.ext4" } : {}),
      browserGpu,
      browserAudio,
      browserCamera,
      browserSerial,
      browserUsb,
      browserBluetooth,
      memoryMiB,
      cpus,
      swapMode,
      diskSizeGiB,
      network,
      egressPolicy,
      sharedMount,
      allowGuestShare,
      keepAlive,
      autoStartOnBoot,
      autoHibernate,
      idleTimeoutMinutes,
      wakeOnRequest,
      startupCommand,
      tailscale,
      netbird
    }, workspace);

    this.egressPolicies.set(this.key(params.userId, meta.id), meta.egressPolicy);

    if (typeof params.tailscaleAuthKey === "string" && params.tailscaleAuthKey.trim()) {
      await this.tailscaleCreds.updateAuthKey(params.userId, meta.id, params.tailscaleAuthKey);
    }
    if (typeof params.netbirdSetupKey === "string" && params.netbirdSetupKey.trim()) {
      await this.netbirdCreds.updateSetupKey(params.userId, meta.id, params.netbirdSetupKey);
    }

    const paths = this.storage.instancePaths(params.userId, meta.id);
    if (tpl) {
      const tplPaths = this.templates.templatePaths(tpl.id);
      if (hasCustomDistro && fs.existsSync(tplPaths.customDistroPath)) {
        try {
          await fsp.link(tplPaths.customDistroPath, paths.customDistroPath);
        } catch {
          await this.storage.copySparseFile(tplPaths.customDistroPath, paths.customDistroPath);
        }
      }
      if (fs.existsSync(tplPaths.dataImgPath)) {
        await this.storage.copySparseFile(tplPaths.dataImgPath, paths.dataImgPath);
        const copiedGiB = await readDiskLogicalGiB(paths.dataImgPath, DEFAULT_DISK_GIB);
        if (diskSizeGiB > copiedGiB) {
          await growExt4DiskImage(paths.dataImgPath, diskSizeGiB);
        }
      } else {
        await this.distros.ensureDataDisk(paths.dataImgPath, diskSizeGiB);
      }
      const copyWork = params.includeTemplateWork !== false && tpl.includeWork && fs.existsSync(tplPaths.workDir);
      if (copyWork) {
        await this.storage.copyDirRecursive(tplPaths.workDir, paths.workDir);
      }
    } else {
      await this.distros.ensureDataDisk(paths.dataImgPath, diskSizeGiB);
    }
    return this.toView(meta);
  }

  async updateInstance(
    userId: string,
    instanceId: string,
    patch: {
      name?: string;
      computeMode?: ComputeMode;
      desktop?: boolean;
      desktopSize?: DesktopSizePreset;
      desktopBackend?: DesktopBackend;
      browserGpu?: boolean;
      browserAudio?: boolean;
      browserCamera?: boolean;
      browserSerial?: boolean;
      browserUsb?: boolean;
      browserBluetooth?: boolean;
      memoryMiB?: number;
      cpus?: number;
      swapMode?: SwapMode;
      network?: boolean;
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
      tailscaleAuthKey?: string;
      clearTailscaleAuthKey?: boolean;
      netbird?: Partial<InstanceNetBirdConfig>;
      netbirdSetupKey?: string;
      clearNetBirdSetupKey?: boolean;
    }
  ): Promise<InstanceView> {
    const meta = await this.storage.readMeta(userId, instanceId);
    if (!meta) throw new Error("Instance not found");

    const prevGeometry = {
      computeMode: meta.computeMode,
      desktop: meta.desktop,
      desktopSize: meta.desktopSize,
      desktopBackend: meta.desktopBackend ?? "fbdev",
      memoryMiB: meta.memoryMiB,
      cpus: meta.cpus,
      swapMode: meta.swapMode,
      network: meta.network,
      sharedMount: meta.sharedMount,
      tsEnabled: meta.tailscale.enabled,
      nbEnabled: meta.netbird.enabled
    };

    if (typeof patch.name === "string") {
      const cleanName = patch.name.trim().slice(0, 48);
      if (!cleanName) throw new Error("Instance name cannot be empty");
      meta.name = cleanName;
    }
    if (patch.computeMode === "server" || patch.computeMode === "browser") {
      if (patch.computeMode === "browser" && meta.customDistroFile) {
        throw new Error("Instances imported from an OCI image currently require Server-Compute mode");
      }
      meta.computeMode = patch.computeMode;
      if (meta.computeMode === "browser") {
        meta.keepAlive = false;
        meta.autoStartOnBoot = false;
        meta.autoHibernate = false;
      }
    }
    if (typeof patch.desktop === "boolean") {
      meta.desktop = patch.desktop;
    }
    if (typeof patch.desktopSize === "string") {
      meta.desktopSize = sanitizeDesktopSize(patch.desktopSize);
    }
    if (typeof patch.desktopBackend === "string") {
      meta.desktopBackend = sanitizeDesktopBackend(patch.desktopBackend);
    }
    if (typeof patch.browserGpu === "boolean") {
      meta.browserGpu = patch.browserGpu;
    }
    if (typeof patch.browserAudio === "boolean") {
      meta.browserAudio = patch.browserAudio;
    }
    if (typeof patch.browserCamera === "boolean") {
      meta.browserCamera = patch.browserCamera;
    }
    if (typeof patch.browserSerial === "boolean") {
      meta.browserSerial = patch.browserSerial;
    }
    if (typeof patch.browserUsb === "boolean") {
      meta.browserUsb = patch.browserUsb;
    }
    if (typeof patch.browserBluetooth === "boolean") {
      meta.browserBluetooth = patch.browserBluetooth;
    }
    if (typeof patch.memoryMiB === "number" && Number.isFinite(patch.memoryMiB)) {
      meta.memoryMiB = Math.max(
        this.config.minMemoryMiB,
        Math.min(this.config.maxMemoryMiB, Math.floor(patch.memoryMiB))
      );
    }
    if (typeof patch.cpus === "number" && Number.isFinite(patch.cpus)) {
      meta.cpus = Math.max(1, Math.min(this.config.maxCpusPerInstance, Math.floor(patch.cpus)));
    }
    if (patch.swapMode === "off" || patch.swapMode === "zram" || patch.swapMode === "zswap") {
      meta.swapMode = patch.swapMode;
    }
    if (typeof patch.network === "boolean") {
      meta.network = patch.network;
    }
    if (patch.egressPolicy && typeof patch.egressPolicy === "object") {
      meta.egressPolicy = sanitizeEgressPolicy({ ...meta.egressPolicy, ...patch.egressPolicy });
    }
    if (patch.sharedMount === "off" || patch.sharedMount === "ro" || patch.sharedMount === "rw") {
      meta.sharedMount = patch.sharedMount;
    }
    if (typeof patch.allowGuestShare === "boolean") {
      meta.allowGuestShare = patch.allowGuestShare;
    }
    if (typeof patch.keepAlive === "boolean") {
      meta.keepAlive = patch.keepAlive;
    }
    if (typeof patch.autoStartOnBoot === "boolean") {
      meta.autoStartOnBoot = patch.autoStartOnBoot;
    }
    if (typeof patch.autoHibernate === "boolean") {
      meta.autoHibernate = meta.computeMode === "server" ? patch.autoHibernate : false;
    }
    if (patch.idleTimeoutMinutes === null) {
      meta.idleTimeoutMinutes = null;
    } else if (typeof patch.idleTimeoutMinutes === "number" && Number.isFinite(patch.idleTimeoutMinutes) && patch.idleTimeoutMinutes >= 0) {
      meta.idleTimeoutMinutes = Math.min(1440, Math.floor(patch.idleTimeoutMinutes));
    }
    if (typeof patch.wakeOnRequest === "boolean") {
      meta.wakeOnRequest = patch.wakeOnRequest;
    }
    if (typeof patch.startupCommand === "string") {
      meta.startupCommand = patch.startupCommand.trim().slice(0, 2000);
    }
    if (patch.tailscale && typeof patch.tailscale === "object") {
      const merged = sanitizeTailscaleConfig({ ...meta.tailscale, ...patch.tailscale });
      if (merged.controlURL) {
        await validateControlUrl(merged.controlURL, this.config.allowPrivateNetwork, this.config.allowedPrivateHosts);
      }
      meta.tailscale = merged;
      // Live exit-node switching on an already-running Tailscale client (no reboot required)
      const rt = this.runtime.get(this.key(userId, instanceId));
      if (rt?.vm?.tailscale && rt.status === "running") {
        try {
          rt.vm.tailscale.setExitNode(merged.exitNode || null);
        } catch {
          // ignore if client not ready yet
        }
      }
    }
    if (patch.netbird && typeof patch.netbird === "object") {
      const merged = sanitizeNetBirdConfig({ ...meta.netbird, ...patch.netbird });
      if (merged.managementURL) {
        await validateControlUrl(merged.managementURL, this.config.allowPrivateNetwork, this.config.allowedPrivateHosts);
      }
      meta.netbird = merged;
    }
    const geometryChanged =
      prevGeometry.computeMode !== meta.computeMode ||
      prevGeometry.desktop !== meta.desktop ||
      prevGeometry.desktopSize !== meta.desktopSize ||
      prevGeometry.desktopBackend !== (meta.desktopBackend ?? "fbdev") ||
      prevGeometry.memoryMiB !== meta.memoryMiB ||
      prevGeometry.cpus !== meta.cpus ||
      prevGeometry.swapMode !== meta.swapMode ||
      prevGeometry.network !== meta.network ||
      prevGeometry.sharedMount !== meta.sharedMount ||
      prevGeometry.tsEnabled !== meta.tailscale.enabled ||
      prevGeometry.nbEnabled !== meta.netbird.enabled;
    if (geometryChanged) {
      const paths = this.storage.instancePaths(userId, instanceId);
      if (await this.snapshots.readHibernateMeta(paths.dir)) {
        throw new Error("Stop the instance before changing hardware. Stopping discards saved RAM.");
      }
    }
    if (patch.clearTailscaleAuthKey) {
      await this.tailscaleCreds.updateAuthKey(userId, instanceId, null);
    } else if (typeof patch.tailscaleAuthKey === "string" && patch.tailscaleAuthKey.trim()) {
      await this.tailscaleCreds.updateAuthKey(userId, instanceId, patch.tailscaleAuthKey);
    }
    if (patch.clearNetBirdSetupKey) {
      await this.netbirdCreds.updateSetupKey(userId, instanceId, null);
    } else if (typeof patch.netbirdSetupKey === "string" && patch.netbirdSetupKey.trim()) {
      await this.netbirdCreds.updateSetupKey(userId, instanceId, patch.netbirdSetupKey);
    }

    meta.updatedAt = new Date().toISOString();
    await this.storage.writeMeta(meta);
    this.egressPolicies.set(this.key(userId, instanceId), meta.egressPolicy);
    return this.toView(meta);
  }

  async resetTailscaleIdentity(userId: string, instanceId: string): Promise<InstanceView> {
    const meta = await this.storage.readMeta(userId, instanceId);
    if (!meta) throw new Error("Instance not found");
    await this.tailscaleCreds.clearState(userId, instanceId);
    return this.toView(meta);
  }

  async resetNetBirdIdentity(userId: string, instanceId: string): Promise<InstanceView> {
    const meta = await this.storage.readMeta(userId, instanceId);
    if (!meta) throw new Error("Instance not found");
    await this.netbirdCreds.clearState(userId, instanceId);
    return this.toView(meta);
  }

  async startInstance(userId: string, instanceId: string, opts?: { cold?: boolean }): Promise<InstanceView> {
    const meta = await this.storage.readMeta(userId, instanceId);
    if (!meta) throw new Error("Instance not found");
    if (meta.computeMode === "browser") {
      throw new Error("Browser-compute instances run locally in your browser. Switch compute mode to Server in Settings to start on the server.");
    }

    const k = this.key(userId, instanceId);
    const existing = this.runtime.get(k);
    if (existing) {
      if (existing.status === "running") {
        existing.lastActivityMs = Date.now();
        return this.toView(meta);
      }
      if (existing.startPromise) {
        await existing.startPromise;
        return this.toView(meta);
      }
      if (existing.hibernatePromise) {
        await existing.hibernatePromise;
      }
      if (existing.stopPromise) {
        await existing.stopPromise;
      }
    }

    const paths = this.storage.instancePaths(userId, instanceId);
    if (opts?.cold) return this.bootOrRestoreInstance(meta, undefined, true);

    // A failed wake must never silently turn into a destructive cold boot.
    const hibMeta = await this.snapshots.readHibernateMeta(paths.dir);
    if (!hibMeta) return this.bootOrRestoreInstance(meta);
    if (!this.isHibernateCompatible(hibMeta, meta, getInstalledUnkernelVersion())) {
      throw Object.assign(new Error("Incompatible RAM checkpoint. Restore the original configuration or choose Cold Boot to discard RAM."), { status: 409 });
    }
    const snapBytes = await this.snapshots.readHibernateSnapBytes(paths.dir);
    return this.bootOrRestoreInstance(meta, { snapMeta: hibMeta, snapBytes, isWake: true });
  }

  async wakeInstance(userId: string, instanceId: string, opts?: { waitForPort?: number }): Promise<InstanceView> {
    if (opts?.waitForPort) {
      await this.ensureRunning(userId, instanceId, { waitForPort: opts.waitForPort, allowColdBoot: true });
      const meta = await this.storage.readMeta(userId, instanceId);
      if (!meta) throw new Error("Instance not found");
      return this.toView(meta);
    }
    return this.startInstance(userId, instanceId);
  }

  /**
   * Captures a live RAM checkpoint (dropping clean page caches) and stops the VM atomically
   * without duplicating `kwdata.img`, releasing 100% of guest RAM while enabling sub-second wake.
   */
  async hibernateInstance(userId: string, instanceId: string): Promise<InstanceView> {
    const meta = await this.storage.readMeta(userId, instanceId);
    if (!meta) throw new Error("Instance not found");
    if (meta.computeMode === "browser") {
      throw new Error("Server hibernation is only supported on Server-Compute instances.");
    }

    const k = this.key(userId, instanceId);
    const paths = this.storage.instancePaths(userId, instanceId);
    const rt = this.runtime.get(k);
    if (!rt) {
      const existingHib = await this.snapshots.readHibernateMeta(paths.dir);
      if (existingHib) {
        return this.toView(meta);
      }
      throw new Error("Instance must be running to hibernate");
    }
    if (rt.hibernatePromise) {
      await rt.hibernatePromise;
      return this.toView(meta);
    }
    if (rt.startPromise) {
      await rt.startPromise;
    }
    if (!rt.vm || rt.status !== "running") {
      throw new Error("Instance must be running to hibernate");
    }

    rt.status = "hibernating";
    rt.hibernating = true;
    const currentVersion = getInstalledUnkernelVersion();

    const hibernateTask = (async () => {
      const vm = rt.vm!;
      try {
        await this.snapshots.clearHibernateCheckpoint(paths.dir).catch(() => {});
        await vm.snapshot({
          dropCaches: true,
          commitTimeoutMs: 60_000,
          commit: async (snap) => {
            const encoded = encodeSnapshot(snap);
            await this.snapshots.writeHibernateCheckpoint({
              instanceDir: paths.dir,
              encodedVmSnap: encoded,
              meta: {
                unkernelVersion: currentVersion,
                fingerprint: snap.fingerprint,
                distro: meta.distro,
                cpus: snap.cpus ?? Math.max(1, Math.min(this.config.maxCpusPerInstance, meta.cpus || 1)),
                memoryMiB: meta.memoryMiB,
                diskSizeGiB: await readDiskLogicalGiB(paths.dataImgPath, meta.diskSizeGiB),
                desktop: meta.desktop,
                desktopSize: meta.desktopSize,
                desktopBackend: meta.desktopBackend,
                network: meta.network,
                mac: deterministicMacForInstance(meta.id),
                hasTailscale: Boolean(meta.network && meta.tailscale?.enabled),
                hasNetBird: Boolean(rt.netbirdEnabled),
                terminalTitles: terminalTitles(rt)
              }
            });
          },
          hold: () => "stop"
        });

        await Promise.race([vm.exited, new Promise((r) => setTimeout(r, 4_000))]).catch(() => {});

        // Tear down host-side NetBird timers and browser WS connections AFTER RAM snapshot committed
        await this.cleanupNetBirdRuntime(rt);
        for (const term of rt.terminals.values()) {
          for (const ws of term.clients) {
            try {
              ws.close(1001, "Instance hibernated");
            } catch {
              // ignore
            }
          }
          term.clients.clear();
        }
        rt.terminals.clear();
        rt.vm = null;
        rt.status = "hibernated";
        if (this.runtime.get(k) === rt) {
          this.runtime.delete(k);
        }
        try {
          this.onInstanceHibernated?.(userId, instanceId);
        } catch {
          // ignore
        }
      } catch (err) {
        rt.hibernating = false;
        rt.status = rt.vm ? "running" : "stopped";
        await this.snapshots.clearHibernateCheckpoint(paths.dir).catch(() => {});
        throw err;
      } finally {
        rt.hibernatePromise = undefined;
      }
    })();

    rt.hibernatePromise = hibernateTask;
    await hibernateTask;
    return this.toView(meta);
  }

  /**
   * Ensures a Server-Compute instance is running, transparently waking it from hibernation
   * (with single-flight coalescing across concurrent requests) and optionally waiting until
   * a specific guest loopback TCP port accepts connections.
   */
  async ensureRunning(
    userId: string,
    instanceId: string,
    opts?: { waitForPort?: number; timeoutMs?: number; allowColdBoot?: boolean; requireWakeOnRequest?: boolean }
  ): Promise<void> {
    const k = this.key(userId, instanceId);
    const existing = this.runtime.get(k);
    if (existing?.vm && existing.status === "running") {
      existing.lastActivityMs = Date.now();
      return;
    }

    const meta = await this.storage.readMeta(userId, instanceId);
    if (!meta) throw new Error("Instance not found");
    if (meta.computeMode === "browser") {
      throw new Error("Instance is not running");
    }

    // If a start or hibernate is in flight, serialize cleanly
    if (existing?.startPromise) {
      await existing.startPromise;
    } else {
      if (existing?.hibernatePromise) {
        await existing.hibernatePromise;
      }
      if (existing?.stopPromise) {
        await existing.stopPromise;
      }
      const rtAfterWait = this.runtime.get(k);
      if (!rtAfterWait || rtAfterWait.status !== "running") {
        const paths = this.storage.instancePaths(userId, instanceId);
        const hibMeta = await this.snapshots.readHibernateMeta(paths.dir);
        if (hibMeta) {
          if (opts?.requireWakeOnRequest && !meta.wakeOnRequest) {
            throw new Error("Instance is hibernated (wake-on-request is disabled)");
          }
          await this.startInstance(userId, instanceId);
        } else if (opts?.allowColdBoot && (!opts.requireWakeOnRequest || meta.wakeOnRequest)) {
          await this.startInstance(userId, instanceId);
        } else {
          throw new Error("Instance is not running");
        }
      }
    }

    const rt = this.runtime.get(k);
    if (!rt?.vm || rt.status !== "running") {
      throw new Error("Instance is not running");
    }
    rt.lastActivityMs = Date.now();

    if (opts?.waitForPort && Number.isInteger(opts.waitForPort) && opts.waitForPort >= 1 && opts.waitForPort <= 65535) {
      const deadline = Date.now() + Math.max(2_000, opts.timeoutMs ?? this.config.wakeTimeoutMs);
      let delayMs = 60;
      while (Date.now() < deadline) {
        try {
          const sock = await rt.vm.connect(opts.waitForPort, { timeout: 1_500 });
          await sock.close().catch(() => {});
          return;
        } catch {
          if (Date.now() + delayMs >= deadline) break;
          await new Promise((r) => setTimeout(r, delayMs));
          delayMs = Math.min(250, Math.round(delayMs * 1.4));
        }
      }
    }
  }

  async isHibernated(userId: string, instanceId: string): Promise<boolean> {
    const rt = this.runtime.get(this.key(userId, instanceId));
    if (rt) return rt.status === "hibernating" || rt.status === "hibernated";
    const paths = this.storage.instancePaths(userId, instanceId);
    return (await this.snapshots.readHibernateMeta(paths.dir)) !== null;
  }

  async listSnapshots(userId: string, instanceId: string): Promise<InstanceSnapshotSummary[]> {
    const meta = await this.storage.readMeta(userId, instanceId);
    if (!meta) throw new Error("Instance not found");
    const paths = this.storage.instancePaths(userId, instanceId);
    return this.snapshots.list(paths.dir, getInstalledUnkernelVersion());
  }

  async createSnapshot(
    userId: string,
    instanceId: string,
    opts?: { name?: string; stopAfter?: boolean }
  ): Promise<InstanceSnapshotSummary> {
    const meta = await this.storage.readMeta(userId, instanceId);
    if (!meta) throw new Error("Instance not found");
    if (meta.computeMode === "browser") {
      throw new Error("Server snapshots are only supported on Server-Compute instances.");
    }

    const k = this.key(userId, instanceId);
    const rt = this.runtime.get(k);
    if (!rt?.vm || rt.status !== "running") {
      throw new Error("Instance must be running to capture a live snapshot");
    }

    const paths = this.storage.instancePaths(userId, instanceId);
    const existingCount = await this.snapshots.count(paths.dir);
    if (quotaReached(existingCount, this.config.maxSnapshotsPerInstance)) {
      throw new Error(`Snapshot limit reached (max ${this.config.maxSnapshotsPerInstance} per instance). Delete an older snapshot first.`);
    }

    const cleanName = (opts?.name?.trim() || `Checkpoint ${new Date().toISOString().slice(11, 19)}`).slice(0, 48);
    const snapshotId = generateSnapshotId(cleanName);
    const stopAfter = Boolean(opts?.stopAfter);
    const currentVersion = getInstalledUnkernelVersion();

    let savedMeta: StoredSnapshotMeta | null = null;
    await rt.vm.snapshot({
      dropCaches: true,
      commitTimeoutMs: 45_000,
      commit: async (snap) => {
        const encoded = encodeSnapshot(snap);
        savedMeta = await this.snapshots.writeSnapshot({
          instanceDir: paths.dir,
          snapshotId,
          name: cleanName,
          encodedVmSnap: encoded,
          sourceDataImgPath: paths.dataImgPath,
          meta: {
            unkernelVersion: currentVersion,
            fingerprint: snap.fingerprint,
            distro: meta.distro,
            cpus: snap.cpus ?? Math.max(1, Math.min(this.config.maxCpusPerInstance, meta.cpus || 1)),
            memoryMiB: meta.memoryMiB,
            diskSizeGiB: await readDiskLogicalGiB(paths.dataImgPath, meta.diskSizeGiB),
            desktop: meta.desktop,
            desktopSize: meta.desktopSize,
            desktopBackend: meta.desktopBackend,
            network: meta.network,
            mac: deterministicMacForInstance(meta.id),
            hasTailscale: Boolean(meta.network && meta.tailscale?.enabled),
            hasNetBird: Boolean(rt.netbirdEnabled),
            terminalTitles: terminalTitles(rt)
          }
        });
      },
      hold: () => (stopAfter ? "stop" : "continue")
    });

    if (stopAfter && rt.vm) {
      await Promise.race([rt.vm.exited, new Promise((r) => setTimeout(r, 3_000))]).catch(() => {});
    }

    if (!savedMeta) {
      throw new Error("Snapshot commit did not produce metadata");
    }
    rt.lastActivityMs = Date.now();
    return this.snapshots.toSummary(savedMeta, currentVersion);
  }

  async restoreSnapshot(userId: string, instanceId: string, snapshotId: string): Promise<InstanceView> {
    const meta = await this.storage.readMeta(userId, instanceId);
    if (!meta) throw new Error("Instance not found");
    if (meta.computeMode === "browser") {
      throw new Error("Server snapshots are only supported on Server-Compute instances.");
    }

    const paths = this.storage.instancePaths(userId, instanceId);
    const snapMeta = await this.snapshots.readMeta(paths.dir, snapshotId);
    if (!snapMeta) {
      throw new Error("Snapshot not found");
    }

    const currentVersion = getInstalledUnkernelVersion();
    if (snapMeta.unkernelVersion && snapMeta.unkernelVersion !== currentVersion) {
      throw new Error(
        `Snapshot was captured with unkernel ${snapMeta.unkernelVersion} (current: ${currentVersion}) and cannot be restored after a kernel upgrade.`
      );
    }

    // Stop any running instance first so the disk file is unlocked and clean
    await this.stopInstance(userId, instanceId);
    await this.snapshots.clearHibernateCheckpoint(paths.dir).catch(() => {});

    // Restore the exact sparse disk image + .kwsnap timestamp companion
    await this.snapshots.restoreDiskFiles(paths.dir, snapshotId, paths.dataImgPath);
    const snapBytes = await this.snapshots.readVmSnapBytes(paths.dir, snapshotId);
    const restoredDiskGiB = await readDiskLogicalGiB(paths.dataImgPath, snapMeta.diskSizeGiB ?? meta.diskSizeGiB);

    // Keep instance metadata aligned with restored snapshot geometry
    const restoredBackend = sanitizeDesktopBackend(snapMeta.desktopBackend);
    if (
      meta.cpus !== snapMeta.cpus ||
      meta.memoryMiB !== snapMeta.memoryMiB ||
      meta.diskSizeGiB !== restoredDiskGiB ||
      meta.desktop !== snapMeta.desktop ||
      meta.desktopSize !== snapMeta.desktopSize ||
      meta.desktopBackend !== restoredBackend ||
      meta.network !== snapMeta.network
    ) {
      meta.cpus = snapMeta.cpus;
      meta.memoryMiB = snapMeta.memoryMiB;
      meta.diskSizeGiB = restoredDiskGiB;
      meta.desktop = snapMeta.desktop;
      meta.desktopSize = snapMeta.desktopSize;
      meta.desktopBackend = restoredBackend;
      meta.network = snapMeta.network;
      meta.updatedAt = new Date().toISOString();
      await this.storage.writeMeta(meta);
    }

    return this.bootOrRestoreInstance(meta, { snapMeta, snapBytes });
  }

  async deleteSnapshot(userId: string, instanceId: string, snapshotId: string): Promise<boolean> {
    const meta = await this.storage.readMeta(userId, instanceId);
    if (!meta) throw new Error("Instance not found");
    const paths = this.storage.instancePaths(userId, instanceId);
    return this.snapshots.remove(paths.dir, snapshotId);
  }

  private async bootOrRestoreInstance(
    meta: InstanceMeta,
    restoreOpt?: { snapMeta: StoredSnapshotMeta; snapBytes: Uint8Array; isWake?: boolean },
    discardCheckpoint = false
  ): Promise<InstanceView> {
    const { userId, id: instanceId } = meta;
    const k = this.key(userId, instanceId);
    const existing = this.runtime.get(k);
    if (existing) {
      if (existing.status === "running") {
        existing.lastActivityMs = Date.now();
        return this.toView(meta);
      }
      if (existing.startPromise) {
        await existing.startPromise;
        return this.toView(meta);
      }
      if (existing.hibernatePromise) {
        await existing.hibernatePromise;
      }
      if (existing.stopPromise) {
        await existing.stopPromise;
      }
    }

    // Reserve synchronously before the first await, including restores.
    if (this.resizing.has(k)) throw new Error("Disk resize in progress");
    this.checkServerCapacity(userId);

    this.egressPolicies.set(k, meta.egressPolicy);

    const rt: RunningInstance = {
      oci: Boolean(meta.customDistroFile),
      key: k,
      userId,
      instanceId,
      status: restoreOpt?.isWake ? "waking" : "starting",
      vm: null,
      secretsFs: new MemoryFs(),
      terminals: new Map(),
      nextTabNum: 1,
      lastActivityMs: Date.now(),
      activeExecCount: 0
    };
    this.runtime.set(k, rt);

    const startTask = (async () => {
      try {
        const paths = this.storage.instancePaths(userId, instanceId);
        if (discardCheckpoint) await this.snapshots.clearHibernateCheckpoint(paths.dir);
        await fsp.mkdir(paths.workDir, { recursive: true });
        await this.distros.ensureDataDisk(paths.dataImgPath, meta.diskSizeGiB);
        const distroId = restoreOpt ? restoreOpt.snapMeta.distro : meta.distro;
        const distroPath =
          meta.customDistroFile === "distro.ext4" && fs.existsSync(paths.customDistroPath)
            ? paths.customDistroPath
            : await this.distros.resolveDistroPath(distroId);

        const enableNetwork = restoreOpt ? restoreOpt.snapMeta.network : meta.network;
        const enableTailscale = restoreOpt
          ? restoreOpt.snapMeta.hasTailscale && Boolean(meta.tailscale?.enabled)
          : Boolean(enableNetwork && meta.tailscale?.enabled);
        const enableNetBird = restoreOpt
          ? restoreOpt.snapMeta.hasNetBird
          : Boolean(enableNetwork && meta.netbird?.enabled);
        const mac = restoreOpt ? restoreOpt.snapMeta.mac : deterministicMacForInstance(meta.id);
        const cpus = restoreOpt
          ? restoreOpt.snapMeta.cpus
          : Math.max(1, Math.min(this.config.maxCpusPerInstance, meta.cpus || 1));
        const desktop = restoreOpt ? restoreOpt.snapMeta.desktop : meta.desktop;
        const desktopSize = restoreOpt ? restoreOpt.snapMeta.desktopSize : meta.desktopSize;
        const desktopBackend = restoreOpt ? sanitizeDesktopBackend(restoreOpt.snapMeta.desktopBackend) : meta.desktopBackend;
        const enableWayland = Boolean(desktop && desktopBackend === "wayland");

        let tailscaleSpec: TailscaleSpec | undefined;
        if (enableTailscale) {
          const tsCreds = await this.tailscaleCreds.read(userId, instanceId);
          const validatedControlUrl = meta.tailscale.controlURL
            ? await validateControlUrl(meta.tailscale.controlURL, this.config.allowPrivateNetwork, this.config.allowedPrivateHosts)
            : undefined;
          tailscaleSpec = {
            hostname: meta.tailscale.hostname || meshSlugForName(meta.name) || meta.id,
            ...(validatedControlUrl ? { controlURL: validatedControlUrl } : {}),
            ...(tsCreds.authKey ? { authKey: tsCreds.authKey } : {}),
            ...(tsCreds.state ? { state: tsCreds.state } : {}),
            ...(meta.tailscale.exitNode ? { exitNode: meta.tailscale.exitNode } : {}),
            acceptRoutes: meta.tailscale.acceptRoutes,
            ephemeral: meta.tailscale.ephemeral
          };
          rt.tailscaleStatus = {
            state: "starting",
            name: tailscaleSpec.hostname || meta.name,
            addresses: [],
            peerCount: 0
          };
        }

        const handleTailscaleEvent = (ev: TailscaleEvent) => {
          if (ev.type === "state") {
            void this.tailscaleCreds.saveState(userId, instanceId, ev.state).catch((err) => {
              console.warn(`[vm:${meta.id}] Failed to save encrypted Tailscale state:`, err);
            });
          } else if (ev.type === "authurl") {
            rt.tailscaleStatus = {
              state: rt.tailscaleStatus?.state || "needs-login",
              name: rt.tailscaleStatus?.name || meta.name,
              addresses: rt.tailscaleStatus?.addresses || [],
              peerCount: rt.tailscaleStatus?.peerCount || 0,
              authURL: ev.url
            };
          } else if (ev.type === "status") {
            const st = ev.status;
            rt.tailscaleStatus = {
              state: st.state,
              name: st.name || meta.tailscale?.hostname || meta.name,
              addresses: st.addresses || [],
              authURL: st.authURL || (st.state === "needs-login" ? rt.tailscaleStatus?.authURL : undefined),
              peerCount: st.peers?.length ?? 0,
              exitNode: st.exitNode
                ? { selected: st.exitNode.selected, usable: st.exitNode.usable, reason: st.exitNode.reason }
                : null,
              exitNodes: st.exitNodes?.map((n) => ({
                name: n.name,
                hostname: n.hostname,
                address: n.address,
                online: n.online
              })),
              error: st.error
            };
          }
        };

        // Pre-populate RAM-only secrets & prepare 9p host mounts so createKernel
        // registers them on restore AND fresh boots await them cleanly before startupCommand/exec.
        await this.populateSecretsFs(rt);
        const mountEntries: Array<{
          mountPath: string;
          fs: ReturnType<typeof nodeFs> | MemoryFs;
          readOnly?: boolean;
          inodes?: "backend" | "path";
        }> = [
          { mountPath: "/work", fs: nodeFs(paths.workDir), inodes: "path" },
          { mountPath: "/run/kernbox/secrets", fs: rt.secretsFs, readOnly: true }
        ];

        if (meta.sharedMount !== "off") {
          const sharedDir = await this.storage.ensureUserSharedDir(userId);
          mountEntries.push({
            mountPath: "/shared",
            fs: nodeFs(sharedDir),
            readOnly: meta.sharedMount === "ro",
            inodes: "path"
          });
        }

        let wlandrMounted = false;
        if (enableWayland && this.wlandBin.isAvailable()) {
          try {
            const wlandDir = await this.wlandBin.ensureBinaryDir();
            mountEntries.push({ mountPath: WLAND_BIN_MOUNT, fs: nodeFs(wlandDir), readOnly: true });
            wlandrMounted = true;
          } catch (err) {
            console.warn(`[vm:${meta.id}] Could not prepare bundled wlandr binary:`, err);
          }
        }

        let nbLaunch: { setupKey?: string; managementURL?: string } | null = null;
        if (enableNetBird) {
          const validatedMgmtUrl = meta.netbird.managementURL
            ? await validateControlUrl(meta.netbird.managementURL, this.config.allowPrivateNetwork, this.config.allowedPrivateHosts)
            : undefined;
          const nbBinDir = await this.netbirdBin.ensureBinaryDir();
          const nbCreds = await this.netbirdCreds.read(userId, instanceId);
          const nbStateFs = new MemoryFs();
          hydrateMemoryFs(nbStateFs, nbCreds.stateFiles);
          rt.netbirdEnabled = true;
          rt.netbirdStateFs = nbStateFs;
          rt.netbirdStatus = {
            state: "starting",
            ip: "",
            fqdn: "",
            managementUrl: validatedMgmtUrl || "https://api.netbird.io:443",
            managementConnected: false,
            signalConnected: false,
            peerCount: 0,
            totalPeers: 0,
            relaysAvailable: 0
          };
          rt.netbirdUnsubscribe = nbStateFs.onChange(() => {
            this.scheduleNetBirdStateSave(rt);
          });
          mountEntries.push({ mountPath: NETBIRD_BIN_MOUNT, fs: nodeFs(nbBinDir), readOnly: true });
          mountEntries.push({ mountPath: NETBIRD_STATE_MOUNT, fs: nbStateFs });
          nbLaunch = { setupKey: nbCreds.setupKey, managementURL: validatedMgmtUrl };
        }

        const mounts: MountsOption = {};
        for (const entry of mountEntries) {
          if (entry.readOnly || entry.inodes) {
            mounts[entry.mountPath] = {
              fs: entry.fs,
              ...(entry.readOnly ? { readOnly: true } : {}),
              ...(entry.inodes ? { inodes: entry.inodes } : {})
            };
          } else {
            mounts[entry.mountPath] = entry.fs;
          }
        }

        const decodedRestore = restoreOpt ? decodeSnapshot(restoreOpt.snapBytes) : undefined;
        const restoreTtys = decodedRestore?.ttys ? [...decodedRestore.ttys] : [];
        const compiledKernel = await getCompiledKernelModule(cpus > 1);

        const vm = await createKernel({
          worker: true,
          kernel: compiledKernel,
          ...(decodedRestore ? { restore: decodedRestore, transferRestore: true, mounts } : {}),
          distro: distroPath,
          disks: [{ kind: "file", path: paths.dataImgPath }],
          net: enableNetwork
            ? {
                kind: "net",
                mac,
                backend: {
                  kind: "wisp",
                  servers: this.wisp.url,
                  headers: this.wisp.headersForInstance(userId, instanceId)
                },
                ...(tailscaleSpec ? { tailscale: tailscaleSpec } : {}),
                hostLoopback: false
              }
            : undefined,
          ...(tailscaleSpec ? { onTailscale: handleTailscaleEvent } : {}),
          onDiskError: (_index, err) => {
            const msg = err instanceof Error ? err.message : String(err);
            rt.diskError = msg;
            console.error(`[vm:${meta.id}] Disk flush error:`, msg);
          },
          memoryMiB: meta.memoryMiB,
          cpus,
          ...(meta.swapMode === "zram" ? { zram: true } : meta.swapMode === "zswap" ? { zswap: true } : {}),
          jit: true,
          shm: enableWayland,
          display: desktop && !enableWayland ? parseDesktopSize(desktopSize) : false,
          log: (msg) => {
            if (process.env.DEBUG_VM === "1") {
              console.log(`[vm:${meta.id}] ${msg}`);
            }
          }
        });

        // On fresh boots, await explicit vm.mount() calls so /work, /shared, /run/kernbox/secrets,
        // /run/kernbox/wlandr, and NetBird mounts are 100% mounted before startupCommand or /exec runs.
        // (On restore, createKernel already awaited restoreMounts() for all entries in `mounts`.)
        if (!decodedRestore) {
          for (const entry of mountEntries) {
            const mountOpts =
              entry.readOnly || entry.inodes
                ? {
                    ...(entry.readOnly ? { readOnly: true } : {}),
                    ...(entry.inodes ? { inodes: entry.inodes } : {})
                  }
                : undefined;
            await vm.mount(entry.mountPath, entry.fs, mountOpts);
          }
          if (wlandrMounted) {
            await vm
              .exec(
                "/bin/sh",
                [
                  "-c",
                  `mkdir -p /usr/lib/kw /usr/local/bin && ln -sf ${WLAND_BIN_MOUNT}/wlandr /usr/lib/kw/wlandr && ([ -x /usr/lib/kw/bin/wland ] && [ ! -e /usr/local/bin/wland ] && ln -sf /usr/lib/kw/bin/wland /usr/local/bin/wland || true)`
                ],
                { user: "root" }
              )
              .catch(() => {});
          }
        }

        await registerKernboxCompatCommand(vm);
        await registerKernboxGuestCli(vm, {
          getMeta: () => this.storage.readMeta(userId, instanceId),
          getMeshHostname: (m) => meshHostnameForMeta(m),
          listPeers: () => this.listViews(userId),
          listListeningPorts: () => this.listListeningPorts(userId, instanceId, { fresh: true }),
          listSnapshots: () => this.listSnapshots(userId, instanceId),
          createSnapshot: (label) => this.createSnapshot(userId, instanceId, { name: label }),
          createShare: async (port, ttlHours) => {
            const latestMeta = await this.storage.readMeta(userId, instanceId);
            if (!latestMeta?.allowGuestShare) {
              throw new Error(
                'disabled for this instance — enable "Allow guest CLI public shares" in Instance Settings to allow publishing public /share/ links from inside the VM'
              );
            }
            const share = await this.shares.createShare({
              userId,
              instanceId,
              port,
              label: `Guest CLI :${port}`,
              ttlHours: ttlHours ?? null
            });
            const origin = this.config.appOrigin.replace(/\/+$/, "");
            const url = `${origin}/share/${encodeURIComponent(share.token)}/`;
            this.pushNotification(
              userId,
              instanceId,
              latestMeta.name,
              `Guest CLI published public share for :${port}${share.expiresAt ? ` (expires ${share.expiresAt})` : " (no expiry)"}`,
              "info"
            );
            return { share, url };
          },
          notify: (message, kind) => {
            this.pushNotification(userId, instanceId, meta.name, message, kind);
          },
          appOrigin: this.config.appOrigin
        });

        rt.vm = vm;
        if (restoreOpt?.isWake) {
          await this.snapshots.clearHibernateCheckpoint(paths.dir).catch(err =>
            console.warn("Could not remove consumed checkpoint", err));
        }
        // wlandr dials vsock:1023 immediately. Only the Desktop WebSocket binds it.
        // Keep arbitrary user scripts and restored sessions on their existing paths.
        const deferFoot = enableWayland && meta.startupCommand.trim() === "wland foot";
        rt.autoWaylandFoot = deferFoot;
        rt.status = "running";
        rt.lastActivityMs = Date.now();

        // Re-attach surviving detachable terminal sessions from a restored live snapshot
        // so running shells, editors, or dev servers continue seamlessly with replay output.
        if (restoreTtys.length > 0) {
          const titles = restoreOpt?.snapMeta.terminalTitles ?? {};
          for (const name of Object.values(titles)) {
            if (/^Shell [1-9]\d{0,5}$/.test(name)) rt.nextTabNum = Math.max(rt.nextTabNum, Number(name.slice(6)) + 1);
          }
          for (const ttySnap of restoreTtys) {
            try {
              const pty = await vm.attach(ttySnap, {
                cols: ttySnap.cols || 100,
                rows: ttySnap.rows || 30,
                replay: true
              });
              const key = shellTabId(rt.key, pty);
              const saved = titles[key];
              const id = saved === "⚡ Startup" ? "startup" : key;
              const title = id === "startup" || /^Shell [1-9]\d{0,5}$/.test(saved) ? saved : `Shell ${rt.nextTabNum++}`;
              const session = new TerminalSession(id, title, pty, () => {
                rt.terminals.delete(id);
              });
              rt.terminals.set(id, session);
            } catch (err) {
              console.warn(`[vm:${meta.id}] Could not re-attach restored TTY ${ttySnap.id}:`, err);
            }
          }
        }

        meta.lastStartedAt = new Date().toISOString();
        meta.updatedAt = meta.lastStartedAt;
        await this.storage.writeMeta(meta);

        if (nbLaunch && !restoreOpt) {
          void this.startNetBirdAgent(rt, meta, nbLaunch.setupKey, nbLaunch.managementURL).catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            console.warn(`[vm:${meta.id}] NetBird startup failed: ${msg}`);
            if (rt.netbirdStatus) {
              rt.netbirdStatus = { ...rt.netbirdStatus, state: "error", error: msg };
            }
          });
        }

        if (!restoreOpt) {
          try {
            await this.prepareDevcontainer(meta, paths.dir);
          } catch (err) {
            await vm.stop({ code: 1, reason: "Devcontainer setup failed" }).catch(() => {});
            throw err;
          }
        }

        // Run optional startup command on fresh boots (restored snapshots already have their running state)
        if (!restoreOpt && !deferFoot && meta.startupCommand.trim()) {
          await this.spawnStartupTerminal(rt, meta).catch((err) => {
            console.warn(`[vm:${meta.id}] Failed to spawn startup command: ${err instanceof Error ? err.message : String(err)}`);
          });
        }

        // Watch unexpected VM exits (e.g., user ran `poweroff` inside the shell)
        void vm.exited.then(async () => {
          if (rt.hibernating) {
            return;
          }
          await this.cleanupNetBirdRuntime(rt);
          for (const term of rt.terminals.values()) {
            await term.close();
          }
          rt.terminals.clear();
          if (this.runtime.get(k) === rt) {
            rt.status = "stopped";
            rt.vm = null;
            this.runtime.delete(k);
          }
        });
      } catch (err) {
        if (restoreOpt?.isWake && this.runtime.get(k) === rt) this.runtime.delete(k);
        rt.status = "error";
        rt.errorMessage = err instanceof Error ? err.message : String(err);
        rt.vm = null;
        throw err;
      } finally {
        rt.startPromise = undefined;
      }
    })();

    rt.startPromise = startTask;
    await startTask;
    return this.toView(meta);
  }

  async stopInstance(userId: string, instanceId: string): Promise<InstanceView> {
    const meta = await this.storage.readMeta(userId, instanceId);
    if (!meta) throw new Error("Instance not found");

    const k = this.key(userId, instanceId);
    const paths = this.storage.instancePaths(userId, instanceId);
    const rt = this.runtime.get(k);
    if (!rt) {
      // Stopping a hibernated VM discards its RAM checkpoint and transitions cleanly to stopped
      await this.snapshots.clearHibernateCheckpoint(paths.dir).catch(() => {});
      return this.toView(meta);
    }
    if (rt.stopPromise) {
      await rt.stopPromise;
      return this.toView(meta);
    }
    if (rt.hibernatePromise) {
      await rt.hibernatePromise.catch(() => {});
      await this.snapshots.clearHibernateCheckpoint(paths.dir).catch(() => {});
      return this.toView(meta);
    }
    if (rt.startPromise) {
      try {
        await rt.startPromise;
      } catch {
        this.runtime.delete(k);
        return this.toView(meta);
      }
    }

    rt.status = "stopping";
    const stopTask = (async () => {
      const vm = rt.vm;
      await this.cleanupNetBirdRuntime(rt);
      for (const term of rt.terminals.values()) {
        await term.close();
      }
      rt.terminals.clear();

      if (vm) {
        // Stop any running Xorg cleanly before syncing ext4 so /dev/fb0 and files flush cleanly
        if (meta.desktop) {
          await vm.exec("/bin/sh", ["-c", "pkill -x Xorg 2>/dev/null || true"], { user: "root" }).catch(() => {});
        }
        try {
          await vm.sync({ timeout: 15_000 });
        } catch {
          // continue shutdown
        }
        try {
          // Ask Linux to power off cleanly so ext4 unmounts properly
          const poweroffPromise = vm
            .exec("poweroff", [], { user: "root" })
            .catch(() => {
              vm.write("\npoweroff\n");
            });
          await Promise.race([
            vm.exited,
            (async () => {
              await poweroffPromise;
              await new Promise((r) => setTimeout(r, GRACEFUL_SHUTDOWN_TIMEOUT_MS));
            })()
          ]);
        } catch {
          // fall through to hard stop
        }

        // If still running after graceful timeout, force stop
        try {
          await Promise.race([
            vm.exited,
            vm.stop({ code: 0, reason: "stopped by user" })
          ]);
        } catch {
          // ignore
        }
      }

      rt.vm = null;
      rt.status = "stopped";
      if (this.runtime.get(k) === rt) {
        this.runtime.delete(k);
      }
      await this.snapshots.clearHibernateCheckpoint(paths.dir).catch(() => {});
    })();

    rt.stopPromise = stopTask;
    await stopTask;
    return this.toView(meta);
  }

  async restartInstance(userId: string, instanceId: string): Promise<InstanceView> {
    await this.stopInstance(userId, instanceId);
    return this.startInstance(userId, instanceId, { cold: true });
  }

  async cloneInstance(
    userId: string,
    sourceId: string,
    newName?: string,
    opts?: { includeWork?: boolean }
  ): Promise<InstanceView> {
    const source = await this.storage.readMeta(userId, sourceId);
    if (!source) throw new Error("Source instance not found");

    const existing = await this.storage.listInstances(userId);
    if (quotaReached(existing.length, this.config.maxInstancesPerUser)) {
      throw new Error(`Instance limit reached (max ${this.config.maxInstancesPerUser} per user)`);
    }

    const k = this.key(userId, sourceId);
    const rt = this.runtime.get(k);
    if (rt?.vm && rt.status === "running") {
      await rt.vm.sync({ timeout: 3000 });
    }

    const cloneName = (newName?.trim() || `${source.name} (copy)`).slice(0, 48);
    const clonedMeta = await this.storage.createInstanceRecord({
      userId,
      name: cloneName,
      distro: source.distro,
      templateId: source.templateId,
      computeMode: source.computeMode,
      desktop: source.desktop,
      desktopSize: source.desktopSize,
      desktopBackend: source.desktopBackend,
      ...(source.ociImage ? { ociImage: source.ociImage } : {}),
      ...(source.ociDigest ? { ociDigest: source.ociDigest } : {}),
      ...(source.ociPorts && source.ociPorts.length > 0 ? { ociPorts: source.ociPorts } : {}),
      ...(source.customDistroFile ? { customDistroFile: source.customDistroFile } : {}),
      browserGpu: source.browserGpu,
      browserAudio: source.browserAudio,
      browserCamera: source.browserCamera,
      browserSerial: source.browserSerial,
      browserUsb: source.browserUsb,
      browserBluetooth: source.browserBluetooth,
      memoryMiB: source.memoryMiB,
      cpus: source.cpus,
      swapMode: source.swapMode,
      diskSizeGiB: source.diskSizeGiB,
      network: source.network,
      egressPolicy: source.egressPolicy,
      sharedMount: source.sharedMount,
      allowGuestShare: source.allowGuestShare,
      keepAlive: source.keepAlive,
      autoStartOnBoot: false,
      startupCommand: source.startupCommand
    });
    this.egressPolicies.set(this.key(userId, clonedMeta.id), clonedMeta.egressPolicy);

    const srcPaths = this.storage.instancePaths(userId, sourceId);
    const dstPaths = this.storage.instancePaths(userId, clonedMeta.id);

    if (source.customDistroFile === "distro.ext4" && fs.existsSync(srcPaths.customDistroPath)) {
      try {
        await fsp.link(srcPaths.customDistroPath, dstPaths.customDistroPath);
      } catch {
        await this.storage.copySparseFile(srcPaths.customDistroPath, dstPaths.customDistroPath);
      }
    }
    if (fs.existsSync(srcPaths.dataImgPath)) {
      await this.storage.copySparseFile(srcPaths.dataImgPath, dstPaths.dataImgPath);
    } else {
      await this.distros.ensureDataDisk(dstPaths.dataImgPath, source.diskSizeGiB);
    }
    if (opts?.includeWork !== false) {
      await this.storage.copyDirRecursive(srcPaths.workDir, dstPaths.workDir);
    }

    return this.toView(clonedMeta);
  }

  // ---- Reusable Custom Templates & Declarative Blueprint Builder ----

  async listTemplates(userId: string): Promise<TemplateView[]> {
    return this.templates.listVisible(userId);
  }

  async getTemplate(userId: string, idOrName: string): Promise<TemplateView | null> {
    return this.templates.getVisible(userId, idOrName);
  }

  async exportTemplateKwsparse(
    userId: string,
    idOrName: string
  ): Promise<{ filePath: string; template: TemplateView }> {
    return this.templates.ensureTemplateKwsparse(userId, idOrName);
  }

  async waitForTemplateBuild(userId: string, jobId: string, timeoutMs = 180_000): Promise<TemplateBuildJob> {
    const deadline = Date.now() + Math.max(5_000, Math.min(60 * 60_000, timeoutMs));
    while (true) {
      const job = this.getTemplateBuild(userId, jobId);
      if (!job) throw new Error("Build job not found");
      if (job.status !== "running") return job;
      if (Date.now() >= deadline) return job;
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  async saveInstanceAsTemplate(
    userId: string,
    userName: string,
    instanceId: string,
    opts: {
      name: string;
      description?: string;
      shared?: boolean;
      includeWork?: boolean;
      recipe?: string;
    }
  ): Promise<TemplateView> {
    const source = await this.storage.readMeta(userId, instanceId);
    if (!source) throw new Error("Source instance not found");

    const owned = await this.templates.listOwned(userId);
    if (quotaReached(owned.length, this.config.maxTemplatesPerUser)) {
      throw new Error(`Template limit reached (max ${this.config.maxTemplatesPerUser} per user)`);
    }

    const k = this.key(userId, instanceId);
    const rt = this.runtime.get(k);
    if (rt?.vm && rt.status === "running") {
      await rt.vm.sync({ timeout: 5000 });
    }

    const srcPaths = this.storage.instancePaths(userId, instanceId);
    if (!fs.existsSync(srcPaths.dataImgPath)) {
      await this.distros.ensureDataDisk(srcPaths.dataImgPath, source.diskSizeGiB);
    }

    return this.templates.createTemplate(
      {
        ownerId: userId,
        ownerName: userName,
        name: opts.name,
        description: opts.description,
        shared: Boolean(opts.shared),
        distro: source.distro,
        computeMode: source.computeMode,
        desktop: source.desktop,
        desktopSize: source.desktopSize,
        desktopBackend: source.desktopBackend,
        ...(source.ociImage ? { ociImage: source.ociImage } : {}),
        ...(source.ociDigest ? { ociDigest: source.ociDigest } : {}),
        ...(source.ociPorts && source.ociPorts.length > 0 ? { ociPorts: source.ociPorts } : {}),
        browserGpu: source.browserGpu,
        browserAudio: source.browserAudio,
        browserCamera: source.browserCamera,
        browserSerial: source.browserSerial,
        browserUsb: source.browserUsb,
        browserBluetooth: source.browserBluetooth,
        sharedMount: source.sharedMount,
        allowGuestShare: source.allowGuestShare,
        memoryMiB: source.memoryMiB,
        cpus: source.cpus,
        swapMode: source.swapMode,
        diskSizeGiB: await readDiskLogicalGiB(srcPaths.dataImgPath, source.diskSizeGiB),
        network: source.network,
        egressPolicy: source.egressPolicy,
        keepAlive: source.keepAlive,
        startupCommand: source.startupCommand,
        includeWork: Boolean(opts.includeWork),
        recipe: opts.recipe
      },
      srcPaths.dataImgPath,
      opts.includeWork ? srcPaths.workDir : undefined,
      source.customDistroFile === "distro.ext4" ? srcPaths.customDistroPath : undefined
    );
  }

  async updateTemplate(userId: string, idOrName: string, patch: UpdateTemplatePatch): Promise<TemplateView> {
    const cleanPatch: UpdateTemplatePatch = { ...patch };
    if (typeof cleanPatch.memoryMiB === "number") {
      cleanPatch.memoryMiB = Math.max(
        this.config.minMemoryMiB,
        Math.min(this.config.maxMemoryMiB, Math.floor(cleanPatch.memoryMiB))
      );
    }
    if (typeof cleanPatch.cpus === "number") {
      cleanPatch.cpus = Math.max(1, Math.min(this.config.maxCpusPerInstance, Math.floor(cleanPatch.cpus)));
    }
    return this.templates.updateTemplate(userId, idOrName, cleanPatch);
  }

  async deleteTemplate(userId: string, idOrName: string): Promise<void> {
    await this.templates.deleteTemplate(userId, idOrName);
  }

  listTemplateBuilds(userId: string): TemplateBuildJob[] {
    const jobs: TemplateBuildJob[] = [];
    for (const job of this.templateBuilds.values()) {
      if (job.ownerId === userId) jobs.push({ ...job });
    }
    jobs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    return jobs.slice(0, 10);
  }

  getTemplateBuild(userId: string, jobId: string): TemplateBuildJob | null {
    const job = this.templateBuilds.get(jobId);
    if (!job || job.ownerId !== userId) return null;
    return { ...job };
  }

  private pruneOldBuilds(userId: string): void {
    const finished = [...this.templateBuilds.values()]
      .filter((j) => j.ownerId === userId && j.status !== "running")
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    for (const old of finished.slice(12)) {
      this.templateBuilds.delete(old.id);
    }
  }

  async startTemplateBuild(
    userId: string,
    userName: string,
    params: {
      name: string;
      description?: string;
      shared?: boolean;
      distro: DistroId;
      recipe: string;
      startupCommand?: string;
      memoryMiB?: number;
      cpus?: number;
      diskSizeGiB?: number;
      desktop?: boolean;
      desktopSize?: DesktopSizePreset;
      desktopBackend?: DesktopBackend;
      keepAlive?: boolean;
      egressPolicy?: Partial<InstanceEgressPolicy>;
      rebuildTemplateId?: string;
      timeoutMs?: number;
    }
  ): Promise<TemplateBuildJob> {
    const cleanName = sanitizeTemplateName(params.name);
    const cleanRecipe = sanitizeTemplateRecipe(params.recipe);
    if (!cleanRecipe) {
      throw new Error("Blueprint setup recipe script is required");
    }

    if (this.activeBuildByUser.has(userId)) {
      throw new Error("A template build is already running for your account — wait for it to finish first");
    }

    if (params.rebuildTemplateId) {
      const existing = await this.templates.getOwned(userId, params.rebuildTemplateId);
      if (!existing) throw new Error("Template not found or not owned by you");
    } else {
      const owned = await this.templates.listOwned(userId);
      if (quotaReached(owned.length, this.config.maxTemplatesPerUser)) {
        throw new Error(`Template limit reached (max ${this.config.maxTemplatesPerUser} per user)`);
      }
    }

    const defaultBuildMem = params.distro === "debian" ? Math.max(this.config.defaultMemoryMiB, 1024) : Math.max(this.config.defaultMemoryMiB, 512);
    const memoryMiB = Math.max(
      this.config.minMemoryMiB,
      Math.min(this.config.maxMemoryMiB, Math.floor(params.memoryMiB ?? defaultBuildMem))
    );
    const cpus = Math.max(
      1,
      Math.min(this.config.maxCpusPerInstance, Math.floor(params.cpus ?? this.config.defaultCpus))
    );
    const diskSizeGiB = sanitizeDiskSizeGiB(params.diskSizeGiB, this.config.defaultDiskGiB, this.config.maxDiskGiB);
    const egressPolicy = sanitizeEgressPolicy(params.egressPolicy);
    const desktop = Boolean(params.desktop);
    const desktopSize = sanitizeDesktopSize(params.desktopSize);
    const desktopBackend = sanitizeDesktopBackend(params.desktopBackend);
    const keepAlive = Boolean(params.keepAlive);
    const startupCommand = (params.startupCommand ?? "").trim().slice(0, 1024);

    const jobId = `bld-${crypto.randomBytes(6).toString("hex")}`;
    const job: TemplateBuildJob = {
      id: jobId,
      ownerId: userId,
      templateId: params.rebuildTemplateId,
      name: cleanName,
      distro: params.distro,
      status: "running",
      startedAt: new Date().toISOString(),
      log: `>>> Starting blueprint build "${cleanName}" (${params.distro}, ${memoryMiB} MiB RAM, ${cpus} vCPU, ${diskSizeGiB} GiB disk)...\n`
    };
    this.templateBuilds.set(jobId, job);
    this.activeBuildByUser.set(userId, jobId);

    const appendLog = (chunk: string) => {
      const normalized = chunk.replace(/\r\n/g, "\n");
      job.log += normalized;
      const MAX_LOG = 64 * 1024;
      if (job.log.length > MAX_LOG) {
        job.log = "... [truncated] ...\n" + job.log.slice(job.log.length - (MAX_LOG - 64));
      }
    };

    const timeoutMs = Math.max(15_000, Math.min(60 * 60_000, params.timeoutMs ?? this.config.blueprintBuildTimeoutMs));

    void (async () => {
      const tmpDir = path.join(this.config.dataDir, "tmp", `tpl-build-${jobId}`);
      const tmpDisk = path.join(tmpDir, "kwdata.img");
      let vm: WorkerKernel | null = null;
      try {
        await fsp.mkdir(tmpDir, { recursive: true, mode: 0o700 });
        await this.distros.ensureDataDisk(tmpDisk, diskSizeGiB);

        appendLog(`>>> Preparing ${params.distro} base image...\n`);
        const distroPath = await this.distros.resolveDistroPath(params.distro);

        appendLog(
          `>>> Booting temporary build VM (${memoryMiB} MiB RAM, ${cpus} vCPU, timeout ${Math.round(timeoutMs / 60_000)}m)...\n`
        );
        const compiledKernel = await getCompiledKernelModule(cpus > 1);
        vm = await createKernel({
          worker: true,
          kernel: compiledKernel,
          distro: distroPath,
          disks: [{ kind: "file", path: tmpDisk }],
          net: {
            kind: "net",
            backend: {
              kind: "wisp",
              servers: this.wisp.url,
              headers: this.wisp.headersForInstance(userId, `build-${jobId}`)
            },
            hostLoopback: false
          },
          memoryMiB,
          cpus,
          zram: true,
          jit: true,
          display: false
        });

        await registerKernboxCompatCommand(vm);

        // Alpine base images ship with only `main` enabled in /etc/apk/repositories;
        // automatically enable `community` so packages like `go`, `ripgrep`, `uv`, `tmux`, etc. resolve out of the box.
        if (params.distro === "alpine") {
          await vm
            .exec(
              "/bin/sh",
              [
                "-c",
                'if [ -f /etc/apk/repositories ] && ! grep -q "/community" /etc/apk/repositories; then sed -n "s#/main#/community#p" /etc/apk/repositories >> /etc/apk/repositories; fi'
              ],
              { user: "root" }
            )
            .catch(() => {});
        }

        // Write recipe into temp VM and execute with live streaming output
        const writeRes = await vm.exec(
          "/bin/sh",
          ["-c", "cat > /tmp/kernbox-recipe.sh && chmod 700 /tmp/kernbox-recipe.sh"],
          { user: "root", input: cleanRecipe + "\n" }
        );
        if (writeRes.exitCode !== 0) {
          throw new Error(`Failed to stage recipe script (exit ${writeRes.exitCode})`);
        }

        appendLog(`>>> Running setup recipe...\n`);
        const pty = await vm.spawn("/bin/sh", ["-e", "/tmp/kernbox-recipe.sh"], {
          cols: 120,
          rows: 36,
          user: "root",
          term: "dumb",
          env: {
            DEBIAN_FRONTEND: "noninteractive",
            TERM: "dumb"
          }
        });

        const decoder = new TextDecoder();
        const reader = pty.output.getReader();
        const pumpPromise = (async () => {
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                appendLog(decoder.decode(value, { stream: true }));
              }
            }
            const tail = decoder.decode();
            if (tail) appendLog(tail);
          } catch {
            // stream closed
          } finally {
            try {
              reader.releaseLock();
            } catch {
              // ignore
            }
          }
        })();

        let timedOut = false;
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            pty.ended,
            new Promise<void>((resolve) => {
              timer = setTimeout(() => {
                timedOut = true;
                try {
                  pty.kill("SIGKILL");
                } catch {
                  // ignore
                }
                resolve();
              }, timeoutMs);
            })
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }

        try {
          pty.close();
        } catch {
          // ignore
        }
        await Promise.race([pumpPromise, new Promise((r) => setTimeout(r, 1500))]);

        if (timedOut) {
          throw new Error(
            `Blueprint build timed out after ${Math.round(timeoutMs / 1000)}s — temporary build VM was stopped and cleaned up`
          );
        }

        const exitCode = pty.exitCode;
        job.exitCode = exitCode;
        if (exitCode !== 0) {
          throw new Error(`Recipe exited with code ${exitCode ?? "unknown"}`);
        }

        appendLog(`\n>>> Recipe succeeded! Cleaning package caches & syncing disk...\n`);
        await vm
          .exec(
            "/bin/sh",
            [
              "-c",
              "rm -rf /tmp/kernbox-recipe.sh /var/cache/apk/* /var/cache/apt/archives/*.deb /var/lib/apt/lists/* 2>/dev/null || true; sync"
            ],
            { user: "root" }
          )
          .catch(() => {});
        await vm.sync({ timeout: 10_000 }).catch(() => {});

        try {
          const poweroffP = vm.exec("poweroff", [], { user: "root" }).catch(() => {
            vm?.write("\npoweroff\n");
          });
          await Promise.race([
            vm.exited,
            (async () => {
              await poweroffP;
              await new Promise((r) => setTimeout(r, 3000));
            })()
          ]);
        } catch {
          // ignore
        }
        try {
          await Promise.race([vm.exited, vm.stop({ code: 0, reason: "template build complete" })]);
        } catch {
          // ignore
        }
        vm = null;

        appendLog(`>>> Saving sparse golden image...\n`);
        const builtAt = new Date().toISOString();
        const saved = params.rebuildTemplateId
          ? await this.templates.replaceTemplateDisk(userId, params.rebuildTemplateId, tmpDisk, {
              name: cleanName,
              description: params.description,
              shared: params.shared,
              recipe: cleanRecipe,
              startupCommand,
              memoryMiB,
              cpus,
              diskSizeGiB,
              desktop,
              desktopSize,
              desktopBackend,
              keepAlive,
              egressPolicy,
              builtAt
            })
          : await this.templates.createTemplate(
              {
                ownerId: userId,
                ownerName: userName,
                name: cleanName,
                description: params.description,
                shared: Boolean(params.shared),
                distro: params.distro,
                computeMode: "server",
                desktop,
                desktopSize,
                desktopBackend,
                memoryMiB,
                cpus,
                diskSizeGiB,
                network: true,
                egressPolicy,
                keepAlive,
                startupCommand,
                includeWork: false,
                recipe: cleanRecipe,
                builtAt
              },
              tmpDisk
            );

        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        if (this.activeBuildByUser.get(userId) === jobId) {
          this.activeBuildByUser.delete(userId);
        }
        job.templateId = saved.id;
        job.finishedAt = new Date().toISOString();
        appendLog(`>>> Template "${saved.name}" (${saved.id}) ready!\n`);
        job.status = "succeeded";
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (vm) {
          try {
            await Promise.race([vm.exited, vm.stop({ code: 1, reason: "template build cleanup" })]);
          } catch {
            // ignore
          }
          vm = null;
        }
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        if (this.activeBuildByUser.get(userId) === jobId) {
          this.activeBuildByUser.delete(userId);
        }
        job.error = msg;
        job.finishedAt = new Date().toISOString();
        appendLog(`\n>>> BUILD FAILED: ${msg}\n`);
        job.status = "failed";
      } finally {
        if (vm) {
          try {
            await Promise.race([vm.exited, vm.stop({ code: 1, reason: "template build cleanup" })]);
          } catch {
            // ignore
          }
        }
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        if (this.activeBuildByUser.get(userId) === jobId) {
          this.activeBuildByUser.delete(userId);
        }
        this.pruneOldBuilds(userId);
      }
    })();

    return { ...job };
  }

  async rebuildTemplate(
    userId: string,
    userName: string,
    templateId: string,
    patch?: {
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
      egressPolicy?: Partial<InstanceEgressPolicy>;
    }
  ): Promise<TemplateBuildJob> {
    const existing = await this.templates.getOwned(userId, templateId);
    if (!existing) throw new Error("Template not found or not owned by you");
    const recipe = patch?.recipe !== undefined ? patch.recipe : existing.recipe;
    if (!recipe || !recipe.trim()) {
      throw new Error("This template has no blueprint recipe attached — add a setup recipe before rebuilding");
    }
    return this.startTemplateBuild(userId, userName, {
      name: patch?.name ?? existing.name,
      description: patch?.description ?? existing.description,
      shared: patch?.shared ?? existing.shared,
      distro: existing.distro,
      recipe,
      startupCommand: patch?.startupCommand ?? existing.startupCommand,
      memoryMiB: patch?.memoryMiB ?? existing.memoryMiB,
      cpus: patch?.cpus ?? existing.cpus,
      diskSizeGiB: patch?.diskSizeGiB ?? existing.diskSizeGiB,
      desktop: patch?.desktop ?? existing.desktop,
      desktopSize: patch?.desktopSize ?? existing.desktopSize,
      desktopBackend: patch?.desktopBackend ?? existing.desktopBackend,
      keepAlive: patch?.keepAlive ?? existing.keepAlive,
      egressPolicy: patch?.egressPolicy ?? existing.egressPolicy,
      rebuildTemplateId: existing.id
    });
  }

  /**
   * Imports any `linux/arm64` OCI/Docker image from an OCI Distribution v2 registry
   * directly into a reusable Kernbox template (`distro.ext4` with `LABEL=kwroot` + sparse `kwdata.img`)
   * without requiring a Docker daemon, root privileges, or loop mounts (100% Cloudron-safe).
   */
  async startOciTemplateImport(
    userId: string,
    userName: string,
    params: {
      image: string;
      name?: string;
      description?: string;
      shared?: boolean;
      startupCommand?: string;
      memoryMiB?: number;
      cpus?: number;
      diskSizeGiB?: number;
      desktop?: boolean;
      desktopSize?: DesktopSizePreset;
      desktopBackend?: DesktopBackend;
      keepAlive?: boolean;
      egressPolicy?: Partial<InstanceEgressPolicy>;
      auth?: OciRegistryAuth;
      allowInsecureHttp?: boolean;
    }
  ): Promise<TemplateBuildJob> {
    const parsedRef = parseOciImageRef(params.image);
    const cleanName = sanitizeTemplateName(params.name?.trim() || parsedRef.suggestedName);

    if (this.activeBuildByUser.has(userId)) {
      throw new Error("A template build or OCI import is already running for your account — wait for it to finish first");
    }

    const owned = await this.templates.listOwned(userId);
    if (quotaReached(owned.length, this.config.maxTemplatesPerUser)) {
      throw new Error(`Template limit reached (max ${this.config.maxTemplatesPerUser} per user)`);
    }

    const memoryMiB = Math.max(
      this.config.minMemoryMiB,
      Math.min(this.config.maxMemoryMiB, Math.floor(params.memoryMiB ?? Math.max(this.config.defaultMemoryMiB, 512)))
    );
    const cpus = Math.max(
      1,
      Math.min(this.config.maxCpusPerInstance, Math.floor(params.cpus ?? this.config.defaultCpus))
    );
    const diskSizeGiB = sanitizeDiskSizeGiB(params.diskSizeGiB, this.config.defaultDiskGiB, this.config.maxDiskGiB);
    const egressPolicy = sanitizeEgressPolicy(params.egressPolicy);
    const desktop = Boolean(params.desktop);
    const desktopSize = sanitizeDesktopSize(params.desktopSize);
    const desktopBackend = sanitizeDesktopBackend(params.desktopBackend);
    const keepAlive = Boolean(params.keepAlive);

    const jobId = `oci-${crypto.randomBytes(6).toString("hex")}`;
    const job: TemplateBuildJob = {
      id: jobId,
      ownerId: userId,
      name: cleanName,
      distro: "base",
      status: "running",
      startedAt: new Date().toISOString(),
      log: `>>> Importing OCI linux/arm64 image "${parsedRef.canonical}" as template "${cleanName}"...\n`
    };
    this.templateBuilds.set(jobId, job);
    this.activeBuildByUser.set(userId, jobId);

    const appendLog = (chunk: string) => {
      const normalized = chunk.replace(/\r\n/g, "\n");
      job.log += normalized;
      const MAX_LOG = 64 * 1024;
      if (job.log.length > MAX_LOG) {
        job.log = "... [truncated] ...\n" + job.log.slice(job.log.length - (MAX_LOG - 64));
      }
    };

    void (async () => {
      const tmpDir = path.join(this.config.dataDir, "tmp", `oci-import-${jobId}`);
      const tmpDistroExt4 = path.join(tmpDir, "distro.ext4");
      const tmpDisk = path.join(tmpDir, "kwdata.img");
      try {
        await fsp.mkdir(tmpDir, { recursive: true, mode: 0o700 });
        const result = await importOciImageToExt4({
          tokenTrust: this.config.ociTokenTrust,
          image: parsedRef.raw,
          outputExt4Path: tmpDistroExt4,
          tempDir: tmpDir,
          distroSlug: cleanName,
          auth: params.auth,
          allowPrivateNetwork: this.config.allowPrivateNetwork,
          allowedPrivateHosts: this.config.allowedPrivateHosts,
          allowInsecureHttp: params.allowInsecureHttp,
          maxUnpackedBytes: this.config.maxOciImportBytes,
          onLog: (line) => appendLog(`${line}\n`)
        });

        appendLog(`>>> Preparing sparse ${diskSizeGiB} GiB overlay disk (kwdata.img)...\n`);
        await this.distros.ensureDataDisk(tmpDisk, diskSizeGiB);

        const startupCommand = (
          params.startupCommand !== undefined ? params.startupCommand : result.defaultStartupCommand
        )
          .trim()
          .slice(0, 1024);

        const description =
          params.description?.trim() ||
          `OCI linux/arm64 image ${result.canonicalRef} (${result.layerCount} layer${result.layerCount === 1 ? "" : "s"}, ${(result.ext4Bytes / (1024 * 1024)).toFixed(1)} MiB)`;

        appendLog(`>>> Saving OCI template "${cleanName}"...\n`);
        const saved = await this.templates.createOciTemplate(
          {
            ownerId: userId,
            ownerName: userName,
            name: cleanName,
            description,
            shared: Boolean(params.shared),
            distro: "base",
            computeMode: "server",
            desktop,
            desktopSize,
            desktopBackend,
            memoryMiB,
            cpus,
            diskSizeGiB,
            network: true,
            egressPolicy,
            keepAlive,
            startupCommand,
            includeWork: false,
            ociImage: result.canonicalRef,
            ociDigest: result.digest,
            ociPorts: result.exposedPorts
          },
          tmpDistroExt4,
          tmpDisk
        );

        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        if (this.activeBuildByUser.get(userId) === jobId) {
          this.activeBuildByUser.delete(userId);
        }
        job.templateId = saved.id;
        job.exitCode = 0;
        job.finishedAt = new Date().toISOString();
        appendLog(
          `>>> OCI template "${saved.name}" (${saved.id}) ready! Digest: ${result.digest.slice(0, 19)}${result.exposedPorts.length > 0 ? ` · Exposed ports: ${result.exposedPorts.join(", ")}` : ""}\n`
        );
        job.status = "succeeded";
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        if (this.activeBuildByUser.get(userId) === jobId) {
          this.activeBuildByUser.delete(userId);
        }
        job.error = msg;
        job.exitCode = 1;
        job.finishedAt = new Date().toISOString();
        appendLog(`\n>>> OCI IMPORT FAILED: ${msg}\n`);
        job.status = "failed";
      } finally {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        if (this.activeBuildByUser.get(userId) === jobId) {
          this.activeBuildByUser.delete(userId);
        }
        this.pruneOldBuilds(userId);
      }
    })();

    return { ...job };
  }

  listWorkspaceImports(userId: string): WorkspaceImportJob[] {
    const jobs: WorkspaceImportJob[] = [];
    for (const job of this.workspaceImports.values()) {
      if (job.ownerId === userId) jobs.push({ ...job });
    }
    jobs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    return jobs;
  }

  getWorkspaceImport(userId: string, jobId: string): WorkspaceImportJob | null {
    const job = this.workspaceImports.get(jobId);
    if (!job || job.ownerId !== userId) return null;
    return { ...job };
  }

  private pruneOldWorkspaceImports(userId: string): void {
    const finished = [...this.workspaceImports.values()]
      .filter((j) => j.ownerId === userId && j.status !== "running")
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    for (const old of finished.slice(8)) {
      this.workspaceImports.delete(old.id);
    }
  }

  async waitForWorkspaceImport(userId: string, jobId: string, timeoutMs = 240_000): Promise<WorkspaceImportJob> {
    const deadline = Date.now() + Math.max(5_000, timeoutMs);
    while (Date.now() < deadline) {
      const job = this.getWorkspaceImport(userId, jobId);
      if (!job) throw new Error("Workspace import job not found");
      if (job.status !== "running") return job;
      await new Promise((r) => setTimeout(r, 350));
    }
    throw new Error("Timed out waiting for Git workspace import to finish");
  }

  /**
   * Clones an SSRF-validated Git HTTPS repository, auto-discovers `.devcontainer/devcontainer.json`,
   * resolves or caches its `linux/arm64` OCI base image (or falls back cleanly to Debian/Alpine),
   * creates a Server-VM with the repo in `/work`, injects devcontainer env vars, and runs `postCreateCommand`.
   */
  async startGitWorkspaceImport(
    userId: string,
    userName: string,
    params: {
      repoUrl: string;
      branch?: string;
      token?: string;
      name?: string;
      distro?: DistroId;
      useDevcontainerImage?: boolean;
      strictDevcontainerImage?: boolean;
      runPostCreate?: boolean;
      allowInsecureHttp?: boolean;
      memoryMiB?: number;
      cpus?: number;
      diskSizeGiB?: number;
      desktop?: boolean;
      desktopSize?: DesktopSizePreset;
      desktopBackend?: DesktopBackend;
      network?: boolean;
      autoHibernate?: boolean;
      startupCommand?: string;
      autoStart?: boolean;
    }
  ): Promise<WorkspaceImportJob> {
    const parsedRepo = parseGitRepoUrl(params.repoUrl, { allowInsecureHttp: params.allowInsecureHttp });
    const branch = sanitizeGitBranch(params.branch);

    const existingInstances = await this.storage.listInstances(userId);
    if (quotaReached(existingInstances.length, this.config.maxInstancesPerUser)) {
      throw new Error(`Instance limit reached (max ${this.config.maxInstancesPerUser} per user)`);
    }

    if (params.autoStart !== false) this.checkServerCapacity(userId);
    const existingActiveId = this.activeWorkspaceImportByUser.get(userId);
    if (existingActiveId) {
      const activeJob = this.workspaceImports.get(existingActiveId);
      if (activeJob && activeJob.status === "running") {
        throw new Error(`Another Git workspace import ("${activeJob.name}") is already running. Wait for it to finish.`);
      }
      this.activeWorkspaceImportByUser.delete(userId);
    }

    const cleanName = (params.name?.trim() || parsedRepo.suggestedInstanceName).slice(0, 48);
    const fallbackDistro: DistroId = params.distro === "alpine" || params.distro === "base" ? params.distro : "debian";
    const memoryMiB = Math.max(
      this.config.minMemoryMiB,
      Math.min(this.config.maxMemoryMiB, Math.floor(params.memoryMiB ?? Math.max(this.config.defaultMemoryMiB, 512)))
    );
    const cpus = Math.max(1, Math.min(this.config.maxCpusPerInstance, Math.floor(params.cpus ?? this.config.defaultCpus)));
    const diskSizeGiB = sanitizeDiskSizeGiB(params.diskSizeGiB, this.config.defaultDiskGiB, this.config.maxDiskGiB);
    const useDevcontainerImage = params.useDevcontainerImage === true || params.strictDevcontainerImage === true;
    const runPostCreate = params.runPostCreate === true;
    const autoStart = params.autoStart !== false;

    const jobId = `ws-${crypto.randomBytes(6).toString("hex")}`;
    const job: WorkspaceImportJob = {
      id: jobId,
      ownerId: userId,
      repoUrl: parsedRepo.displayUrl,
      ...(branch ? { branch } : {}),
      name: cleanName,
      status: "running",
      startedAt: new Date().toISOString(),
      forwardPorts: [],
      vscodeExtensions: [],
      log: `>>> Opening Git workspace "${cleanName}" from ${parsedRepo.displayUrl}${branch ? ` (${branch})` : ""}...\n`
    };
    this.workspaceImports.set(jobId, job);
    this.activeWorkspaceImportByUser.set(userId, jobId);

    const MAX_LOG = 128 * 1024;
    const appendLog = (chunk: string) => {
      job.log += chunk;
      if (job.log.length > MAX_LOG) {
        job.log = "... [truncated] ...\n" + job.log.slice(job.log.length - (MAX_LOG - 64));
      }
    };

    void (async () => {
      const tmpDir = path.join(this.config.dataDir, "tmp", `ws-import-${jobId}`);
      const repoDir = path.join(tmpDir, "repo");
      try {
        await fsp.mkdir(tmpDir, { recursive: true, mode: 0o700 });

        await cloneGitRepoIntoDir({
          repoUrl: parsedRepo.raw,
          branch,
          targetDir: repoDir,
          token: params.token,
          allowPrivateNetwork: this.config.allowPrivateNetwork,
          allowedPrivateHosts: this.config.allowedPrivateHosts,
          allowInsecureHttp: params.allowInsecureHttp,
          onLog: (line) => appendLog(`${line}\n`)
        });

        const devc = await discoverDevcontainerInDir(repoDir, "/work");
        if (devc) {
          job.devcontainerPath = devc.sourcePath;
          job.forwardPorts = devc.forwardPorts;
          job.vscodeExtensions = devc.vscodeExtensions;
          appendLog(
            `>>> Found ${devc.sourcePath || "devcontainer.json"}${devc.name ? ` ("${devc.name}")` : ""}${devc.image ? ` · image: ${devc.image}` : ""}${devc.forwardPorts.length > 0 ? ` · ports: ${devc.forwardPorts.join(", ")}` : ""}\n`
          );
        } else {
          appendLog(`>>> No devcontainer.json found — using ${fallbackDistro} workspace.\n`);
        }

        let resolvedTemplateId: string | undefined;
        let resolvedDistro: DistroId = fallbackDistro;

        if (devc?.image && useDevcontainerImage) {
          try {
            const parsedOci = parseOciImageRef(devc.image);
            // Reuse an existing cached OCI template matching this canonical image reference if available
            const owned = await this.templates.listOwned(userId);
            const cached = owned.find(
              (t) => t.customDistroFile === "distro.ext4" && t.ociImage === parsedOci.canonical
            );
            if (cached) {
              resolvedTemplateId = cached.id;
              resolvedDistro = cached.distro;
              job.templateId = cached.id;
              job.ociImage = cached.ociImage;
              appendLog(`>>> Reusing cached OCI template "${cached.name}" (${cached.id}) for ${parsedOci.canonical}.\n`);
            } else {
              if (quotaReached(owned.length, this.config.maxTemplatesPerUser)) throw new Error("Template quota full");
              appendLog(`>>> Pulling devcontainer linux/arm64 OCI image ${parsedOci.canonical}...\n`);
              const tmpDistroExt4 = path.join(tmpDir, "distro.ext4");
              const tmpDisk = path.join(tmpDir, "kwdata.img");
              const ociRes = await importOciImageToExt4({
                tokenTrust: this.config.ociTokenTrust,
                image: devc.image,
                outputExt4Path: tmpDistroExt4,
                tempDir: tmpDir,
                distroSlug: parsedOci.suggestedName,
                allowPrivateNetwork: this.config.allowPrivateNetwork,
                allowedPrivateHosts: this.config.allowedPrivateHosts,
                allowInsecureHttp: params.allowInsecureHttp,
                maxUnpackedBytes: this.config.maxOciImportBytes,
                onLog: (line) => appendLog(`${line}\n`)
              });
              await this.distros.ensureDataDisk(tmpDisk, diskSizeGiB);

              const ownedCount = (await this.templates.listOwned(userId)).length;
              if (!quotaReached(ownedCount, this.config.maxTemplatesPerUser)) {
                const savedTpl = await this.templates.createOciTemplate(
                  {
                    ownerId: userId,
                    ownerName: userName,
                    name: `dc-${parsedOci.suggestedName}`.slice(0, 48),
                    description: `Devcontainer OCI image ${ociRes.canonicalRef} (imported for ${cleanName})`,
                    shared: false,
                    distro: "base",
                    computeMode: "server",
                    desktop: Boolean(params.desktop),
                    desktopSize: sanitizeDesktopSize(params.desktopSize),
                    desktopBackend: sanitizeDesktopBackend(params.desktopBackend),
                    memoryMiB,
                    cpus,
                    diskSizeGiB,
                    network: params.network !== false,
                    egressPolicy: sanitizeEgressPolicy(undefined),
                    keepAlive: false,
                    startupCommand: ociRes.defaultStartupCommand,
                    includeWork: false,
                    ociImage: ociRes.canonicalRef,
                    ociDigest: ociRes.digest,
                    ociPorts: ociRes.exposedPorts
                  },
                  tmpDistroExt4,
                  tmpDisk
                );
                resolvedTemplateId = savedTpl.id;
                resolvedDistro = savedTpl.distro;
                job.templateId = savedTpl.id;
                job.ociImage = ociRes.canonicalRef;
                appendLog(`>>> Cached OCI template "${savedTpl.name}" (${savedTpl.id}).\n`);
              } else {
                throw new Error("Template quota full");
              }
            }
          } catch (ociErr) {
            const ociMsg = ociErr instanceof Error ? ociErr.message : String(ociErr);
            if (params.strictDevcontainerImage) {
              throw new Error(`Devcontainer image "${devc.image}" failed: ${ociMsg}`);
            }
            appendLog(`>>> Warning: devcontainer image "${devc.image}" unavailable (${ociMsg}); falling back to ${fallbackDistro}.\n`);
          }
        }

        job.distro = resolvedDistro;
        const startupCommand = (params.startupCommand ?? (runPostCreate ? devc?.postStartCommand : undefined) ?? "").trim().slice(0, 2000);

        appendLog(`>>> Creating workspace instance "${cleanName}"...\n`);
        const created = await this.createInstance({
          userId,
          name: cleanName,
          distro: resolvedDistro,
          templateId: resolvedTemplateId,
          includeTemplateWork: false,
          computeMode: "server",
          desktop: params.desktop,
          desktopSize: params.desktopSize,
          desktopBackend: params.desktopBackend,
          memoryMiB,
          cpus,
          diskSizeGiB,
          network: params.network !== false,
          autoHibernate: params.autoHibernate,
          startupCommand,
          autoStart
        }, {
          repoDir,
          setup: devc && runPostCreate
            ? { envScript: buildDevcontainerEnvScript(devc), command: devc.postCreateCommand }
            : undefined
        });
        job.instanceId = created.id;
        appendLog(`>>> Repository mounted into /work for instance ${created.id}.\n`);

        if (autoStart) {
          appendLog(`>>> Booting workspace VM (${created.id})...\n`);
          await this.startInstance(userId, created.id);

        } else {
          appendLog(">>> Workspace configured. First-boot setup is pending until you start the VM.\n");
        }

        job.finishedAt = new Date().toISOString();
        appendLog(`>>> Workspace "${created.name}" (${created.id}) is ready! Connect via Web Terminal or VS Code Remote-SSH (kernbox-ssh).\n`);
        job.status = "succeeded";
        this.pushNotification(userId, created.id, created.name, `Git workspace "${created.name}" is ready`, "success");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        job.error = msg;
        job.finishedAt = new Date().toISOString();
        appendLog(`\n>>> WORKSPACE IMPORT FAILED: ${msg}\n`);
        job.status = "failed";
      } finally {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        if (this.activeWorkspaceImportByUser.get(userId) === jobId) {
          this.activeWorkspaceImportByUser.delete(userId);
        }
        this.pruneOldWorkspaceImports(userId);
      }
    })();

    return { ...job };
  }

  async migrateInstances(
    userId: string,
    opts?: {
      instanceId?: string;
      enableZram?: boolean;
      cleanIncompatibleSnapshots?: boolean;
      restartRunning?: boolean;
    }
  ): Promise<{
    migratedCount: number;
    swapEnabledCount: number;
    snapshotsRemoved: number;
    restartedCount: number;
    instances: InstanceView[];
  }> {
    const enableZram = opts?.enableZram !== false;
    const cleanIncompatibleSnapshots = opts?.cleanIncompatibleSnapshots !== false;
    const restartRunning = opts?.restartRunning !== false;
    const currentVersion = getInstalledUnkernelVersion();

    const targets: InstanceMeta[] = [];
    if (opts?.instanceId) {
      const one = await this.storage.readMeta(userId, opts.instanceId);
      if (!one) throw new Error("Instance not found");
      targets.push(one);
    } else {
      const all = await this.storage.listInstances(userId);
      for (const m of all) {
        const paths = this.storage.instancePaths(userId, m.id);
        const incompat = await this.snapshots.countIncompatible(paths.dir, currentVersion);
        if (m.legacySwapDefault || incompat > 0) {
          targets.push(m);
        }
      }
    }

    let migratedCount = 0;
    let swapEnabledCount = 0;
    let snapshotsRemoved = 0;
    let restartedCount = 0;

    for (const meta of targets) {
      const paths = this.storage.instancePaths(userId, meta.id);
      let changed = false;

      if (cleanIncompatibleSnapshots) {
        const removed = await this.snapshots.removeIncompatible(paths.dir, currentVersion);
        if (removed > 0) {
          snapshotsRemoved += removed;
          changed = true;
        }
      }

      if (meta.legacySwapDefault) {
        if (enableZram && meta.swapMode === "off") {
          meta.swapMode = "zram";
          swapEnabledCount += 1;
        }
        delete meta.legacySwapDefault;
        meta.updatedAt = new Date().toISOString();
        await this.storage.writeMeta(meta);
        changed = true;
      }

      if (changed) {
        migratedCount += 1;
        const rt = this.runtime.get(this.key(userId, meta.id));
        if (restartRunning && meta.computeMode === "server" && rt?.status === "running") {
          await this.restartInstance(userId, meta.id);
          restartedCount += 1;
        }
      }
    }

    const instances = await this.listViews(userId);
    return {
      migratedCount,
      swapEnabledCount,
      snapshotsRemoved,
      restartedCount,
      instances
    };
  }

  private readonly resizing = new Set<string>();

  async resizeInstanceDisk(
    userId: string,
    instanceId: string,
    targetDiskSizeGiB: number,
    opts?: { clearSnapshots?: boolean }
  ): Promise<{
    instance: InstanceView;
    previousDiskSizeGiB: number;
    diskSizeGiB: number;
    snapshotsCleared: number;
    snapshotWarning?: string;
  }> {
    const meta = await this.storage.readMeta(userId, instanceId);
    if (!meta) throw new Error("Instance not found");
    if (meta.computeMode === "browser") {
      throw new Error("OS disk expansion is only supported for Server-Compute instances.");
    }

    const rt = this.runtime.get(this.key(userId, instanceId));
    if (rt && rt.status !== "stopped") {
      throw new Error("Stop the instance before expanding its OS disk");
    }

    const requested = Math.floor(Number(targetDiskSizeGiB));
    if (!Number.isFinite(requested) || requested < this.config.minDiskGiB) {
      throw new Error(`Disk size must be at least ${this.config.minDiskGiB} GiB`);
    }
    if (requested > this.config.maxDiskGiB) {
      throw new Error(`Disk size cannot exceed the server limit of ${this.config.maxDiskGiB} GiB`);
    }

    const paths = this.storage.instancePaths(userId, instanceId);
    const key = this.key(userId, instanceId);
    if (this.resizing.has(key)) throw new Error("Disk resize in progress");
    this.resizing.add(key);
    let previousDiskSizeGiB: number;
    try {
      previousDiskSizeGiB = await readDiskLogicalGiB(paths.dataImgPath, meta.diskSizeGiB);
      if (requested <= previousDiskSizeGiB) {
        throw new Error(
          `Target disk size (${requested} GiB) must be larger than the current disk size (${previousDiskSizeGiB} GiB); shrinking is not supported`
        );
      }
      if (await this.snapshots.readHibernateMeta(paths.dir)) {
        throw new Error("Stop the instance before expanding its disk. Stopping discards saved RAM.");
      }
      await this.distros.ensureDataDisk(paths.dataImgPath, meta.diskSizeGiB);
      await growExt4DiskImage(paths.dataImgPath, requested);
    } finally {
      this.resizing.delete(key);
    }

    let snapshotsCleared = 0;
    let snapshotWarning: string | undefined;
    const existingSnapCount = await this.snapshots.count(paths.dir);
    if (existingSnapCount > 0) {
      if (opts?.clearSnapshots) {
        await this.snapshots.removeAll(paths.dir);
        snapshotsCleared = existingSnapCount;
      } else {
        snapshotWarning = `${existingSnapCount} existing live snapshot${existingSnapCount === 1 ? "" : "s"} were captured at ${previousDiskSizeGiB} GiB; restoring them will revert the OS disk size to ${previousDiskSizeGiB} GiB.`;
      }
    }

    meta.diskSizeGiB = requested;
    meta.updatedAt = new Date().toISOString();
    await this.storage.writeMeta(meta);
    const instance = await this.toView(meta);
    return {
      instance,
      previousDiskSizeGiB,
      diskSizeGiB: requested,
      snapshotsCleared,
      ...(snapshotWarning ? { snapshotWarning } : {})
    };
  }

  async resetInstance(userId: string, instanceId: string, keepWork = true): Promise<InstanceView> {
    const meta = await this.storage.readMeta(userId, instanceId);
    if (!meta) throw new Error("Instance not found");

    await this.stopInstance(userId, instanceId);
    const paths = this.storage.instancePaths(userId, instanceId);
    await fsp.rm(paths.dataImgPath, { force: true });
    await fsp.rm(`${paths.dataImgPath}.kwsnap`, { force: true });
    await this.snapshots.removeAll(paths.dir);
    await this.snapshots.clearHibernateCheckpoint(paths.dir).catch(() => {});
    await this.distros.ensureDataDisk(paths.dataImgPath, meta.diskSizeGiB);

    if (!keepWork) {
      await fsp.rm(paths.workDir, { recursive: true, force: true });
      await fsp.mkdir(paths.workDir, { recursive: true });
    }

    meta.updatedAt = new Date().toISOString();
    await this.storage.writeMeta(meta);
    return this.toView(meta);
  }

  async deleteInstance(userId: string, instanceId: string): Promise<void> {
    const meta = await this.storage.readMeta(userId, instanceId);
    if (!meta) throw new Error("Instance not found");
    await this.stopInstance(userId, instanceId);
    this.egressPolicies.delete(this.key(userId, instanceId));
    await this.shares.revokeAllForInstance(userId, instanceId);
    if (this.domains) {
      await this.domains.deleteAllForInstance(userId, instanceId);
    }
    await this.secrets.deleteAllInstanceSecrets(userId, instanceId);
    await this.tailscaleCreds.deleteAll(userId, instanceId);
    await this.netbirdCreds.deleteAll(userId, instanceId);
    await this.storage.deleteInstanceDir(userId, instanceId);
  }

  async exportInstance(userId: string, instanceId: string, outStream: Writable): Promise<void> {
    const meta = await this.storage.readMeta(userId, instanceId);
    if (!meta) throw new Error("Instance not found");

    const rt = this.runtime.get(this.key(userId, instanceId));
    if (rt?.vm && rt.status === "running") {
      await rt.vm.sync({ timeout: 3000 }).catch(() => {});
    }

    const paths = this.storage.instancePaths(userId, instanceId);
    await exportInstanceArchive({
      meta,
      dataImgPath: paths.dataImgPath,
      workDir: paths.workDir,
      outStream
    });
  }

  async importInstance(userId: string, archivePath: string, opts?: { name?: string }): Promise<InstanceView> {
    const existing = await this.storage.listInstances(userId);
    if (quotaReached(existing.length, this.config.maxInstancesPerUser)) {
      throw new Error(`Instance limit reached (max ${this.config.maxInstancesPerUser} per user)`);
    }

    const extracted = await extractInstanceArchive(archivePath, {
      maxLogicalBytes: this.config.maxDiskGiB * GIB_BYTES
    });
    try {
      const m = extracted.manifest;
      const cleanName = (opts?.name?.trim() || m.name).slice(0, 48) || "imported-box";
      const memoryMiB = Math.max(
        this.config.minMemoryMiB,
        Math.min(this.config.maxMemoryMiB, Math.floor(m.memoryMiB || this.config.defaultMemoryMiB))
      );
      const cpus = Math.max(1, Math.min(this.config.maxCpusPerInstance, Math.floor(m.cpus || this.config.defaultCpus)));
      const diskSizeGiB = extracted.dataImgPath
        ? await readDiskLogicalGiB(extracted.dataImgPath, m.diskSizeGiB ?? this.config.defaultDiskGiB)
        : sanitizeDiskSizeGiB(m.diskSizeGiB, this.config.defaultDiskGiB, this.config.maxDiskGiB);

      const meta = await this.storage.createInstanceRecord({
        userId,
        name: cleanName,
        distro: m.distro,
        memoryMiB,
        cpus,
        swapMode: m.swapMode,
        diskSizeGiB,
        network: m.network,
        keepAlive: m.keepAlive,
        autoStartOnBoot: m.autoStartOnBoot,
        startupCommand: m.startupCommand
      });

      const dstPaths = this.storage.instancePaths(userId, meta.id);
      if (extracted.dataImgPath) {
        try {
          await fsp.rename(extracted.dataImgPath, dstPaths.dataImgPath);
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException).code === "EXDEV") {
            // /tmp and /app/data may live on separate filesystems on Cloudron — preserve sparseness!
            await this.storage.copySparseFile(extracted.dataImgPath, dstPaths.dataImgPath);
          } else {
            throw err;
          }
        }
      } else {
        await this.distros.ensureDataDisk(dstPaths.dataImgPath, diskSizeGiB);
      }

      await this.storage.copyDirRecursive(extracted.workDir, dstPaths.workDir);
      return this.toView(meta);
    } finally {
      await fsp.rm(extracted.stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private scheduleNetBirdStateSave(rt: RunningInstance): void {
    if (!rt.netbirdStateFs) return;
    if (rt.netbirdSaveTimer) clearTimeout(rt.netbirdSaveTimer);
    rt.netbirdSaveTimer = setTimeout(() => {
      rt.netbirdSaveTimer = null;
      void this.flushNetBirdState(rt);
    }, 500);
    rt.netbirdSaveTimer.unref?.();
  }

  private async flushNetBirdState(rt: RunningInstance): Promise<void> {
    if (!rt.netbirdStateFs) return;
    try {
      const snap = snapshotMemoryFs(rt.netbirdStateFs);
      if (Object.keys(snap).length > 0) {
        await this.netbirdCreds.saveStateFiles(rt.userId, rt.instanceId, snap);
      }
    } catch (err) {
      console.warn(`[vm:${rt.instanceId}] Failed to persist encrypted NetBird state:`, err);
    }
  }

  private async cleanupNetBirdRuntime(rt: RunningInstance): Promise<void> {
    if (rt.netbirdPollTimer) {
      clearInterval(rt.netbirdPollTimer);
      rt.netbirdPollTimer = null;
    }
    if (rt.netbirdSaveTimer) {
      clearTimeout(rt.netbirdSaveTimer);
      rt.netbirdSaveTimer = null;
    }
    if (rt.netbirdUnsubscribe) {
      try {
        rt.netbirdUnsubscribe();
      } catch {
        // ignore
      }
      rt.netbirdUnsubscribe = null;
    }
    await this.flushNetBirdState(rt);
    for (const p of [rt.netbirdUpPty, rt.netbirdDaemonPty]) {
      if (p) {
        try {
          p.close();
        } catch {
          // ignore
        }
      }
    }
    rt.netbirdUpPty = null;
    rt.netbirdDaemonPty = null;
  }

  private async startNetBirdAgent(
    rt: RunningInstance,
    meta: InstanceMeta,
    setupKey?: string,
    managementURL?: string
  ): Promise<void> {
    const vm = rt.vm;
    if (!vm || rt.status !== "running") return;

    const nbBin = `${NETBIRD_BIN_MOUNT}/netbird`;
    // Make `netbird` directly callable in user shells (ignore read-only failures on base distro)
    await vm
      .exec(
        "/bin/sh",
        ["-c", `mkdir -p /usr/local/bin 2>/dev/null && ln -sf ${nbBin} /usr/local/bin/netbird 2>/dev/null || true`],
        { user: "root" }
      )
      .catch(() => {});

    const daemonEnv: Record<string, string> = {
      NB_DAEMON_ADDR: NETBIRD_DAEMON_SOCK,
      NB_FORCE_RELAY: meta.netbird.forceRelay ? "true" : "false",
      NB_LOG_LEVEL: "info"
    };

    // Distro images (Alpine, Debian) run default shells as uid 1000 (`user`) without CAP_NET_ADMIN,
    // while `/dev/net/tun` is 0600 root:root. Run the NetBird daemon as guest `root` so it can create `wt0`.
    const daemonPty = await vm.spawn(
      nbBin,
      ["service", "run", "--daemon-addr", NETBIRD_DAEMON_SOCK, "--log-file", "/tmp/netbird.log"],
      { user: "root", cols: 120, rows: 30, env: daemonEnv }
    );
    rt.netbirdDaemonPty = daemonPty;
    // Drain daemon output so its PTY buffer never stalls
    void (async () => {
      const reader = daemonPty.output.getReader();
      try {
        while (true) {
          const { done } = await reader.read();
          if (done) break;
        }
      } catch {
        // ignore
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
    })();

    // Wait until daemon Unix socket is listening (up to 6s)
    for (let i = 0; i < 20; i++) {
      if (!rt.vm || rt.status !== "running") return;
      const probe = await vm.exec("/bin/sh", ["-c", "test -S /tmp/netbird.sock"], { user: "root" }).catch(() => null);
      if (probe && probe.exitCode === 0) break;
      await new Promise((r) => setTimeout(r, 300));
    }
    if (!rt.vm || rt.status !== "running") return;

    const upArgs = ["up", "--daemon-addr", NETBIRD_DAEMON_SOCK, "--no-browser"];
    const hostname = meta.netbird.hostname || meshSlugForName(meta.name) || meta.id;
    if (hostname) upArgs.push("--hostname", hostname);
    if (managementURL) upArgs.push("--management-url", managementURL);
    if (meta.netbird.disableDns) upArgs.push("--disable-dns");
    if (meta.netbird.blockInbound) upArgs.push("--block-inbound");

    const upEnv: Record<string, string> = {
      NB_DAEMON_ADDR: NETBIRD_DAEMON_SOCK,
      NB_FORCE_RELAY: meta.netbird.forceRelay ? "true" : "false"
    };
    if (setupKey) {
      // Pass setup key via environment variable so it never appears in process argv
      upEnv.NB_SETUP_KEY = setupKey;
    }

    const upPty = await vm.spawn(nbBin, upArgs, { user: "root", cols: 160, rows: 30, env: upEnv });
    rt.netbirdUpPty = upPty;
    // Watch `netbird up` output for interactive SSO login URLs (`https://...`)
    void (async () => {
      const reader = upPty.output.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          buf += decoder.decode(value, { stream: true });
          // Strip ANSI escape sequences before matching URLs
          const clean = buf.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
          const match = clean.match(/https:\/\/[^\s"'<>]+/i);
          if (match && rt.netbirdStatus && rt.netbirdStatus.state !== "Connected") {
            const url = match[0].replace(/[.,;)]+$/, "");
            rt.netbirdStatus = {
              ...rt.netbirdStatus,
              state: "NeedsLogin",
              authURL: url
            };
          }
          if (buf.length > 8192) buf = buf.slice(-2048);
        }
      } catch {
        // ignore
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
    })();

    const pollStatus = async (): Promise<void> => {
      if (!rt.vm || rt.status !== "running") return;
      try {
        const res = await rt.vm.exec(nbBin, ["status", "--daemon-addr", NETBIRD_DAEMON_SOCK, "--json"], { user: "root" });
        if (res.exitCode !== 0 || !res.stdout) return;
        const raw = typeof res.stdout === "string" ? res.stdout : Buffer.from(res.stdout).toString("utf8");
        const jsonStart = raw.indexOf("{");
        if (jsonStart < 0) return;
        const data = JSON.parse(raw.slice(jsonStart)) as {
          daemonStatus?: string;
          netbirdIp?: string;
          fqdn?: string;
          management?: { url?: string; connected?: boolean; error?: string };
          signal?: { connected?: boolean; error?: string };
          relays?: { available?: number };
          peers?: { connected?: number; total?: number };
        };
        const prevAuthUrl = rt.netbirdStatus?.authURL;
        const daemonState = data.daemonStatus || "Unknown";
        const isConnected = daemonState === "Connected" || Boolean(data.netbirdIp);
        rt.netbirdStatus = {
          state: daemonState,
          ip: data.netbirdIp ? data.netbirdIp.split("/")[0] : "",
          fqdn: data.fqdn || "",
          managementUrl: data.management?.url || managementURL || "https://api.netbird.io:443",
          managementConnected: Boolean(data.management?.connected),
          signalConnected: Boolean(data.signal?.connected),
          peerCount: data.peers?.connected ?? 0,
          totalPeers: data.peers?.total ?? 0,
          relaysAvailable: data.relays?.available ?? 0,
          authURL: isConnected ? undefined : prevAuthUrl,
          error: data.management?.error || data.signal?.error || undefined
        };
        if (isConnected) {
          this.scheduleNetBirdStateSave(rt);
        }
      } catch {
        // ignore transient poll failures
      }
    };

    void pollStatus();
    rt.netbirdPollTimer = setInterval(() => {
      void pollStatus();
    }, 5_000);
    rt.netbirdPollTimer.unref?.();
  }

  private buildRuntimeEnv(rt: RunningInstance, secretEnv: Record<string, string>): Record<string, string> {
    if (!rt.netbirdEnabled) return secretEnv;
    return {
      ...secretEnv,
      NB_DAEMON_ADDR: NETBIRD_DAEMON_SOCK
    };
  }

  private async populateSecretsFs(rt: RunningInstance): Promise<void> {
    const effective = await this.secrets.resolveEffectiveSecrets(rt.userId, rt.instanceId);
    const existing = new Set(rt.secretsFs.list("/"));
    for (const [name, value] of Object.entries(effective)) {
      if (existing.has(name)) {
        rt.secretsFs.rm(`/${name}`, { force: true });
      }
      rt.secretsFs.writeFile(`/${name}`, value, { mode: 0o400 });
      existing.delete(name);
    }
    for (const stale of existing) {
      rt.secretsFs.rm(`/${stale}`, { force: true });
    }
  }

  /**
   * Synchronizes updated user or instance secrets live into the RAM-only
   * /run/kernbox/secrets MemoryFs mount of all matching running VMs.
   */
  async syncSecretsForUser(userId: string, instanceId?: string): Promise<void> {
    for (const rt of this.runtime.values()) {
      if (rt.userId !== userId || rt.status !== "running") continue;
      if (instanceId && rt.instanceId !== instanceId) continue;
      await this.populateSecretsFs(rt);
    }
  }

  async getOrCreateTerminal(
    userId: string,
    instanceId: string,
    tabId?: string,
    size?: { cols: number; rows: number }
  ): Promise<TerminalSession> {
    const k = this.key(userId, instanceId);
    let rt = this.runtime.get(k);
    if (!rt || rt.status !== "running" || !rt.vm) {
      await this.startInstance(userId, instanceId);
      rt = this.runtime.get(k);
    }
    if (!rt || !rt.vm || rt.status !== "running") {
      throw new Error("Instance failed to start");
    }
    rt.lastActivityMs = Date.now();

    if (tabId && tabId !== "default") {
      const found = rt.terminals.get(tabId);
      if (found && (!found.isClosed || found.retainAfterExit)) return found;
    }
    if (tabId === "default" && rt.terminals.size > 0) {
      const firstLive = [...rt.terminals.values()].find((t) => !t.isClosed);
      if (firstLive) return firstLive;
    }

    return this.spawnTerminal(userId, instanceId, size);
  }

  private ociEnvironment() {
    return "[ ! -r /etc/profile.d/kernbox-oci-env.sh ] || . /etc/profile.d/kernbox-oci-env.sh\n";
  }

  private async prepareDevcontainer(meta: InstanceMeta, dir: string): Promise<void> {
    // Kept outside /work so a repository cannot opt itself in. Deferred boots use the same path.
    const file = path.join(dir, "devcontainer-setup.json");
    const raw = await fsp.readFile(file, "utf8").catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
      return undefined;
    });
    if (raw === undefined) return;
    const setup: { envScript: string; command?: string } = JSON.parse(raw);
    const encoded = Buffer.from(setup.envScript).toString("base64");
    const target = "/etc/profile.d/kernbox-devcontainer-env.sh";
    const result = await this.execInInstance(meta.userId, meta.id, "/bin/sh", ["-c",
      `mkdir -p /etc/profile.d && printf '%s' '${encoded}' | base64 -d > ${target} && chmod 644 ${target}`
    ], { user: "root" });
    if (result.exitCode !== 0 || result.timedOut) throw new Error("Could not install devcontainer environment");
    // Consume before invoking user code. A failed non-idempotent command must never be retried silently.
    await fsp.unlink(file);
    if (!setup.command) return;
    const job = this.workspaceImports.get(this.activeWorkspaceImportByUser.get(meta.userId) ?? "");
    const append = (chunk: string) => {
      if (job?.instanceId === meta.id) job.log = (job.log + chunk).slice(-128 * 1024);
    };
    append(">>> Running postCreateCommand\n");
    const res = await this.execInInstance(meta.userId, meta.id, "/bin/sh", ["-c",
      `. ${target} || exit 1\n${setup.command}`
    ], { cwd: "/work", timeoutMs: this.config.blueprintBuildTimeoutMs, onStdout: append, onStderr: append });
    if (res.timedOut) throw new Error("postCreateCommand timed out");
    if (res.exitCode !== 0) throw new Error(`postCreateCommand exited with code ${res.exitCode}`);
  }

  private async spawnStartupTerminal(rt: RunningInstance, meta: InstanceMeta): Promise<void> {
    const cmd = meta.startupCommand.trim();
    if (!cmd || !rt.vm || rt.status !== "running") return;
    const secretEnv = this.buildRuntimeEnv(rt, await this.secrets.resolveEffectiveSecrets(meta.userId, meta.id));
    const script = `[ -f /etc/profile ] && . /etc/profile >/dev/null 2>&1 || true\n` +
      (meta.customDistroFile ? this.ociEnvironment() : "") +
      "[ ! -r /etc/profile.d/kernbox-devcontainer-env.sh ] || . /etc/profile.d/kernbox-devcontainer-env.sh\n" + `cd /work 2>/dev/null || true\n${cmd}`;
    const pty = await rt.vm.spawn("/bin/sh", ["-c", script], {
      cols: 100,
      rows: 30,
      term: "xterm-256color",
      env: secretEnv,
      detachable: true,
      detachTimeout: 120_000
    });
    const session = new TerminalSession("startup", "⚡ Startup", pty, () => {}, { retainAfterExit: true });
    rt.terminals.set("startup", session);
  }

  async spawnTerminal(
    userId: string,
    instanceId: string,
    size?: { cols: number; rows: number }
  ): Promise<TerminalSession> {
    const k = this.key(userId, instanceId);
    const rt = this.runtime.get(k);
    if (!rt || !rt.vm || rt.status !== "running") {
      throw new Error("Instance is not running");
    }
    if (rt.terminals.size >= 8) {
      throw new Error("Maximum 8 terminal tabs per instance");
    }

    const meta = await this.storage.readMeta(userId, instanceId);
    const cols = Math.max(20, Math.min(400, size?.cols ?? 100));
    const rows = Math.max(5, Math.min(200, size?.rows ?? 30));
    const secretEnv = this.buildRuntimeEnv(rt, await this.secrets.resolveEffectiveSecrets(userId, instanceId));

    const pty = meta?.customDistroFile
      ? await rt.vm.spawn("/bin/sh", ["-c", this.ociEnvironment() + "exec /bin/sh -i"], {
          cols, rows, term: "xterm-256color", env: secretEnv, detachable: true, detachTimeout: 120_000
        })
      : meta?.distro === "base"
        ? await rt.vm.spawn("/bin/sh", [], {
            cols,
            rows,
            term: "xterm-256color",
            env: secretEnv,
            detachable: true,
            detachTimeout: 120_000
          })
        : await rt.vm.spawn(undefined, undefined, {
            cols,
            rows,
            term: "xterm-256color",
            env: secretEnv,
            detachable: true,
            detachTimeout: 120_000
          });

    const id = shellTabId(rt.key, pty);
    const title = `Shell ${rt.nextTabNum++}`;
    const session = new TerminalSession(id, title, pty, () => {
      rt.terminals.delete(id);
    });
    rt.terminals.set(id, session);
    rt.lastActivityMs = Date.now();
    return session;
  }

  async closeTerminal(userId: string, instanceId: string, tabId: string): Promise<void> {
    const rt = this.runtime.get(this.key(userId, instanceId));
    if (!rt) return;
    const term = rt.terminals.get(tabId);
    if (!term) return;
    rt.terminals.delete(tabId);
    await term.close();
  }

  touchActivity(userId: string, instanceId: string): void {
    const rt = this.runtime.get(this.key(userId, instanceId));
    if (rt) rt.lastActivityMs = Date.now();
  }

  getRunningVm(userId: string, instanceId: string): WorkerKernel | null {
    const rt = this.runtime.get(this.key(userId, instanceId));
    if (!rt || rt.status !== "running" || !rt.vm) return null;
    rt.lastActivityMs = Date.now();
    return rt.vm;
  }

  async captureScreenshotPng(
    userId: string,
    instanceId: string,
    opts?: { autoStart?: boolean }
  ): Promise<{ png: Buffer; width: number; height: number }> {
    const withStatus = (status: number, message: string): Error => {
      const err = new Error(message) as Error & { status: number };
      err.status = status;
      return err;
    };

    const meta = await this.storage.readMeta(userId, instanceId);
    if (!meta) throw withStatus(404, "Instance not found");
    if (meta.computeMode === "browser") {
      throw withStatus(409, "Server screenshot capture is only available for Server-Compute instances");
    }
    if (!meta.desktop) {
      throw withStatus(409, `Graphical desktop (/dev/fb0) is not enabled on instance "${meta.name}" — enable desktop: true first`);
    }

    let rt = this.runtime.get(this.key(userId, instanceId));
    if (!rt || !rt.vm || rt.status !== "running") {
      if (opts?.autoStart || (await this.isHibernated(userId, instanceId))) {
        await this.startInstance(userId, instanceId);
        rt = this.runtime.get(this.key(userId, instanceId));
      }
    }
    if (!rt || !rt.vm || rt.status !== "running") {
      throw withStatus(409, "Instance is not running");
    }
    if (!rt.vm.bootDisplay) {
      throw withStatus(409, "Instance was started before desktop was enabled — restart the instance to initialize /dev/fb0");
    }

    rt.lastActivityMs = Date.now();
    const frame = await rt.vm.readFrame();
    if (frame && frame.width > 0 && frame.height > 0 && frame.data.byteLength >= frame.width * frame.height * 4) {
      const png = encodeRgbaToPng(frame.data, frame.width, frame.height);
      return { png, width: frame.width, height: frame.height };
    }

    // Freshly booted `desktop: true` VM before any guest client opens /dev/fb0:
    // return an initialized dark RGBA frame matching the configured desktop size.
    const { width, height } = parseDesktopSize(meta.desktopSize);
    const blank = Buffer.alloc(width * height * 4);
    for (let i = 3; i < blank.byteLength; i += 4) {
      blank[i] = 255;
    }
    return { png: encodeRgbaToPng(blank, width, height), width, height };
  }

  async injectDesktopActions(
    userId: string,
    instanceId: string,
    actions: DesktopAction[]
  ): Promise<number> {
    const withStatus = (status: number, message: string): Error => {
      const err = new Error(message) as Error & { status: number };
      err.status = status;
      return err;
    };

    const meta = await this.storage.readMeta(userId, instanceId);
    if (!meta) throw withStatus(404, "Instance not found");
    if (meta.computeMode === "browser") {
      throw withStatus(409, "Server desktop input injection is only available for Server-Compute instances");
    }
    if (!meta.desktop) {
      throw withStatus(409, `Graphical desktop (/dev/fb0) is not enabled on instance "${meta.name}" — enable desktop: true first`);
    }

    let rt = this.runtime.get(this.key(userId, instanceId));
    if ((!rt || !rt.vm || rt.status !== "running") && (await this.isHibernated(userId, instanceId))) {
      await this.startInstance(userId, instanceId);
      rt = this.runtime.get(this.key(userId, instanceId));
    }
    if (!rt || !rt.vm || rt.status !== "running") {
      throw withStatus(409, "Instance is not running");
    }
    if (!rt.vm.evdev || !rt.vm.bootDisplay) {
      throw withStatus(409, "Linux evdev input devices are unavailable — restart the instance with desktop: true");
    }

    rt.lastActivityMs = Date.now();
    const displaySize = parseDesktopSize(meta.desktopSize);
    return executeDesktopActionsOnEvdev(rt.vm.evdev, actions, displaySize);
  }

  /**
   * Attaches a browser `wland/client` WebSocket to a Server-Compute VM's Wayland relay
   * (`vsock:1023` + `/dev/kwshm`). Automatically wakes hibernated instances.
   */
  async attachWaylandBridge(userId: string, instanceId: string, ws: WebSocket): Promise<() => void> {
    const meta = await this.storage.readMeta(userId, instanceId);
    if (!meta) {
      ws.close(1008, "Instance not found");
      return () => {};
    }
    if (meta.computeMode === "browser") {
      ws.close(1008, "Wayland bridge is only for Server-Compute instances");
      return () => {};
    }
    if (!meta.desktop || meta.desktopBackend !== "wayland") {
      ws.close(1008, "Wayland desktop backend is not enabled on this instance");
      return () => {};
    }
    let rt = this.runtime.get(this.key(userId, instanceId));
    if ((!rt || !rt.vm || rt.status !== "running") && (await this.isHibernated(userId, instanceId))) {
      await this.startInstance(userId, instanceId);
      rt = this.runtime.get(this.key(userId, instanceId));
    }
    if (!rt || !rt.vm || rt.status !== "running") {
      ws.close(1011, "Instance is not running");
      return () => {};
    }
    rt.lastActivityMs = Date.now();
    const running = rt;
    return attachServerWaylandBridge(rt.vm, ws, () => this.touchActivity(userId, instanceId), () => {
      // A reload tears down the browser compositor. Only the built-in foot
      // launcher may restart, never arbitrary startup commands or restored PTYs.
      if (!running.autoWaylandFoot || meta.startupCommand.trim() !== "wland foot") return;
      const launch = async () => {
        const previous = running.terminals.get("startup");
        if (previous && !previous.isClosed) {
          // A fast reconnect can arrive before the old guest process exits.
          await Promise.race([previous.pty.ended, new Promise(resolve => setTimeout(resolve, 2000))]);
          if (!previous.isClosed) return;
        }
        if (ws.readyState !== ws.OPEN || running.status !== "running") return;
        await this.spawnStartupTerminal(running, meta);
      };
      const task = (running.launchingFoot ?? Promise.resolve()).then(launch).catch(err => {
        console.warn(`[vm:${meta.id}] Failed to start Wayland terminal:`, err);
      });
      running.launchingFoot = task;
      void task.then(() => {
        if (running.launchingFoot === task) running.launchingFoot = undefined;
      });
    });
  }

  async execInInstance(
    userId: string,
    instanceId: string,
    command: string,
    args: string[] = [],
    opts?: {
      autoStart?: boolean;
      timeoutMs?: number;
      cwd?: string;
      argv?: string[];
      env?: Record<string, string>;
      user?: "root" | "user";
      onStdout?: (chunk: string) => void;
      onStderr?: (chunk: string) => void;
    }
  ): Promise<{
    stdout: string;
    stderr: string;
    exitCode: number | null;
    durationMs: number;
    timedOut: boolean;
    truncated: boolean;
  }> {
    let rt = this.runtime.get(this.key(userId, instanceId));
    if (!rt || !rt.vm || rt.status !== "running") {
      if (opts?.autoStart || (await this.isHibernated(userId, instanceId))) {
        await this.startInstance(userId, instanceId);
        rt = this.runtime.get(this.key(userId, instanceId));
      }
    }
    if (!rt || !rt.vm || rt.status !== "running") {
      throw new Error("Instance is not running");
    }
    rt.lastActivityMs = Date.now();
    rt.activeExecCount += 1;
    try {
      const baseEnv = this.buildRuntimeEnv(rt, await this.secrets.resolveEffectiveSecrets(userId, instanceId));
      const mergedEnv: Record<string, string> = { ...baseEnv };
      if (opts?.env && typeof opts.env === "object") {
        for (const [k, v] of Object.entries(opts.env)) {
          if (/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k) && typeof v === "string" && !v.includes("\0")) {
            mergedEnv[k] = v;
          }
        }
      }

      const timeoutMs = Math.max(1000, Math.min(300_000, Math.floor(opts?.timeoutMs ?? 30_000)));
      const MAX_OUTPUT_CHARS = 1024 * 1024; // 1 MiB per stream
      const startedAt = Date.now();

      const baseCmd = Array.isArray(opts?.argv) && opts.argv.length > 0 ? String(opts.argv[0]) : command;
      const baseArgs = Array.isArray(opts?.argv) && opts.argv.length > 0 ? opts.argv.slice(1).map(String) : args;

      let execCmd = baseCmd;
      let execArgs = baseArgs;
      if (opts?.cwd) {
        // Run inside requested working directory via sh wrapper when cwd is provided
        const safeCwd = opts.cwd.replace(/'/g, "'\\''");
        execCmd = "/bin/sh";
        execArgs = ["-c", `cd '${safeCwd}' && exec "$@"`, "--", baseCmd, ...baseArgs];
      }

      if (rt.oci && !mergedEnv.PATH) {
        execArgs = ["-c", this.ociEnvironment() + 'exec "$@"', "--", execCmd, ...execArgs];
        execCmd = "/bin/sh";
      }

      let timer: NodeJS.Timeout | null = null;
      const timeoutPromise = new Promise<"__TIMEOUT__">((resolve) => {
        timer = setTimeout(() => resolve("__TIMEOUT__"), timeoutMs);
      });

      if (opts?.onStdout || opts?.onStderr) {
        const sub = await rt.vm.spawn(execCmd, execArgs, {
          pty: false,
          env: mergedEnv,
          ...(opts.user ? { user: opts.user } : {})
        });
        void sub.stdin.close().catch(() => {});

        let stdout = "";
        let stderr = "";
        let truncated = false;

        const appendChunk = (sink: "stdout" | "stderr", chunk: string, cb?: (c: string) => void): void => {
          if (!chunk) return;
          const currentLen = sink === "stdout" ? stdout.length : stderr.length;
          const remaining = MAX_OUTPUT_CHARS - currentLen;
          if (remaining <= 0) {
            truncated = true;
            return;
          }
          const slice = chunk.length > remaining ? chunk.slice(0, remaining) : chunk;
          if (slice.length < chunk.length) {
            truncated = true;
          }
          if (sink === "stdout") {
            stdout += slice;
          } else {
            stderr += slice;
          }
          try {
            cb?.(slice);
          } catch {
            // ignore callback errors so guest stream keeps draining
          }
        };

        const pumpPipe = async (
          stream: ReadableStream<Uint8Array>,
          sink: "stdout" | "stderr",
          cb?: (c: string) => void
        ): Promise<void> => {
          const reader = stream.getReader();
          const decoder = new TextDecoder();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!value || value.byteLength === 0) continue;
              appendChunk(sink, decoder.decode(value, { stream: true }), cb);
            }
            const tail = decoder.decode();
            if (tail) appendChunk(sink, tail, cb);
          } catch {
            // pipe terminated
          } finally {
            try {
              reader.releaseLock();
            } catch {
              // ignore
            }
          }
        };

        const outPump = pumpPipe(sub.stdout, "stdout", opts.onStdout);
        const errPump = pumpPipe(sub.stderr, "stderr", opts.onStderr);

        try {
          const raced = await Promise.race([
            Promise.all([outPump, errPump, sub.ended]).then(([, , endInfo]) => endInfo),
            timeoutPromise
          ]);
          const durationMs = Date.now() - startedAt;
          if (raced === "__TIMEOUT__") {
            try {
              sub.kill("SIGKILL");
            } catch {
              // ignore
            }
            await sub.close().catch(() => {});
            await Promise.race([Promise.allSettled([outPump, errPump]), new Promise((r) => setTimeout(r, 200))]);
            const timeoutMsg = `Command timed out after ${timeoutMs}ms`;
            return {
              stdout,
              stderr: stderr ? `${stderr}\n${timeoutMsg}` : timeoutMsg,
              exitCode: 124,
              durationMs,
              timedOut: true,
              truncated
            };
          }
          const exitCode = raced.type === "exit" ? raced.code : sub.exitCode;
          return {
            stdout,
            stderr,
            exitCode,
            durationMs,
            timedOut: false,
            truncated
          };
        } finally {
          if (timer) clearTimeout(timer);
        }
      }

      try {
        const raced = await Promise.race([
          rt.vm.exec(execCmd, execArgs, {
            env: mergedEnv,
            ...(opts?.user ? { user: opts.user } : {})
          }),
          timeoutPromise
        ]);
        const durationMs = Date.now() - startedAt;
        if (raced === "__TIMEOUT__") {
          return {
            stdout: "",
            stderr: `Command timed out after ${timeoutMs}ms`,
            exitCode: 124,
            durationMs,
            timedOut: true,
            truncated: false
          };
        }
        let stdout = typeof raced.stdout === "string" ? raced.stdout : Buffer.from(raced.stdout).toString("utf8");
        let stderr = typeof raced.stderr === "string" ? raced.stderr : Buffer.from(raced.stderr).toString("utf8");
        let truncated = false;
        if (stdout.length > MAX_OUTPUT_CHARS) {
          stdout = stdout.slice(0, MAX_OUTPUT_CHARS);
          truncated = true;
        }
        if (stderr.length > MAX_OUTPUT_CHARS) {
          stderr = stderr.slice(0, MAX_OUTPUT_CHARS);
          truncated = true;
        }
        return {
          stdout,
          stderr,
          exitCode: raced.exitCode,
          durationMs,
          timedOut: false,
          truncated
        };
      } finally {
        if (timer) clearTimeout(timer);
      }
    } finally {
      rt.activeExecCount = Math.max(0, rt.activeExecCount - 1);
      rt.lastActivityMs = Date.now();
    }
  }

  async fetchFromGuest(userId: string, instanceId: string, port: number, targetPath: string, init: RequestInit): Promise<Response> {
    const rt = this.runtime.get(this.key(userId, instanceId));
    if (!rt || !rt.vm || rt.status !== "running") {
      throw new Error("Instance is not running");
    }
    rt.lastActivityMs = Date.now();
    const normalizedPath = targetPath.startsWith("/") ? targetPath : `/${targetPath}`;
    return rt.vm.fetch(`http://127.0.0.1:${port}${normalizedPath}`, init);
  }

  /**
   * Opens a raw bidirectional vsock TCP stream to `127.0.0.1:<port>` inside a running VM.
   * Used for WebSocket upgrade passthrough on `/preview/:id/:port/*` and `/share/:token/*`.
   */
  async connectToGuestPort(userId: string, instanceId: string, port: number, timeoutMs = 10_000): Promise<GuestSocket> {
    const rt = this.runtime.get(this.key(userId, instanceId));
    if (!rt || !rt.vm || rt.status !== "running") {
      throw new Error("Instance is not running");
    }
    rt.lastActivityMs = Date.now();
    return rt.vm.connect(port, { timeout: timeoutMs });
  }

  /**
   * Scans `/proc/net/tcp` and `/proc/net/tcp6` inside a running Server-Compute VM to detect
   * active listening TCP ports (`0A` state) for 1-click Preview & Public Share chips.
   */
  async listListeningPorts(
    userId: string,
    instanceId: string,
    opts?: { fresh?: boolean }
  ): Promise<number[]> {
    const rt = this.runtime.get(this.key(userId, instanceId));
    if (!rt || !rt.vm || rt.status !== "running") {
      return [];
    }
    const now = Date.now();
    if (!opts?.fresh && rt.cachedPorts && rt.cachedPortsAt && now - rt.cachedPortsAt < 2_000) {
      return rt.cachedPorts;
    }
    try {
      const res = await rt.vm.exec(
        "/bin/sh",
        ["-c", "cat /proc/net/tcp 2>/dev/null; echo '---TCP6---'; cat /proc/net/tcp6 2>/dev/null || true"],
        { user: "root" }
      );
      const out = typeof res.stdout === "string" ? res.stdout : Buffer.from(res.stdout).toString("utf8");
      const [tcp4 = "", tcp6 = ""] = out.split("---TCP6---");
      const ports = parseProcNetTcpListeningPorts(tcp4, tcp6);
      rt.cachedPorts = ports;
      rt.cachedPortsAt = Date.now();
      return ports;
    } catch {
      return rt.cachedPorts ?? [];
    }
  }

  /**
   * Connects a raw TCP stream from one running VM to another running VM belonging
   * strictly to the SAME user (`<name>.kernbox.local:<port>` or `<name>.internal:<port>`).
   * Automatically wakes a hibernated peer VM when `wakeOnRequest` is enabled.
   */
  async connectMeshPeer(
    userId: string,
    _fromInstanceId: string,
    targetRef: string,
    port: number
  ): Promise<GuestSocket> {
    const targetMeta = await this.storage.resolveInstanceMeta(userId, targetRef);
    if (!targetMeta) {
      throw new Error(`Mesh peer "${targetRef}" not found`);
    }
    if (!targetMeta.network) {
      throw new Error(`Mesh peer "${targetMeta.name}" has networking disabled`);
    }
    let targetRt = this.runtime.get(this.key(userId, targetMeta.id));
    if (!targetRt || !targetRt.vm || targetRt.status !== "running") {
      if (targetMeta.wakeOnRequest && (await this.isHibernated(userId, targetMeta.id))) {
        await this.ensureRunning(userId, targetMeta.id, { waitForPort: port, requireWakeOnRequest: true });
        targetRt = this.runtime.get(this.key(userId, targetMeta.id));
      }
    }
    if (!targetRt || !targetRt.vm || targetRt.status !== "running") {
      throw new Error(`Mesh peer "${targetMeta.name}" is not running`);
    }
    targetRt.lastActivityMs = Date.now();
    return targetRt.vm.connect(port, { timeout: 10_000 });
  }

  async bootAutoStartInstances(): Promise<number> {
    const all = await this.storage.listAllInstances();
    const candidates = all.filter((m) => m.autoStartOnBoot && m.computeMode !== "browser");
    let started = 0;
    for (const meta of candidates) {
      if (this.shuttingDown) break;
      try {
        console.log(`[vm] Auto-starting instance ${meta.id} (${meta.name}) for user ${meta.userId}`);
        await this.startInstance(meta.userId, meta.id);
        started += 1;
      } catch (err) {
        console.warn(`[vm] Auto-start failed for ${meta.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return started;
  }

  async reapIdleInstances(now = Date.now(), timeoutMs = this.config.idleTimeoutMs): Promise<string[]> {
    const reaped: string[] = [];
    for (const rt of [...this.runtime.values()]) {
      if (rt.status !== "running") continue;
      let activeClients = 0;
      for (const t of rt.terminals.values()) {
        activeClients += t.clients.size;
      }
      if (activeClients > 0 || rt.activeExecCount > 0) {
        rt.lastActivityMs = now;
        continue;
      }
      const meta = await this.storage.readMeta(rt.userId, rt.instanceId).catch(() => null);
      if (meta?.keepAlive) {
        rt.lastActivityMs = now;
        continue;
      }
      const effectiveTimeoutMs =
        meta?.idleTimeoutMinutes != null ? meta.idleTimeoutMinutes * 60_000 : timeoutMs;
      if (effectiveTimeoutMs <= 0) continue;

      if (now - rt.lastActivityMs >= effectiveTimeoutMs) {
        if (meta?.autoHibernate && meta.computeMode === "server") {
          console.log(`[vm] Auto-hibernating idle instance ${rt.instanceId} for user ${rt.userId}`);
          try {
            await this.hibernateInstance(rt.userId, rt.instanceId);
            reaped.push(rt.instanceId);
            continue;
          } catch (err) {
            rt.lastActivityMs = now;
            console.warn(
              `[vm] Auto-hibernate failed for ${rt.instanceId}, keeping VM running: ${err instanceof Error ? err.message : String(err)}`
            );
            continue;
          }
        }
        console.log(`[vm] Auto-stopping idle instance ${rt.instanceId} for user ${rt.userId}`);
        await this.stopInstance(rt.userId, rt.instanceId).catch(() => {});
        reaped.push(rt.instanceId);
      }
    }
    return reaped;
  }

  async shutdownAll(): Promise<void> {
    this.shuttingDown = true;
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    const stops: Promise<unknown>[] = [];
    for (const rt of [...this.runtime.values()]) {
      stops.push(this.stopInstance(rt.userId, rt.instanceId).catch(() => {}));
    }
    await Promise.all(stops);
  }
}
