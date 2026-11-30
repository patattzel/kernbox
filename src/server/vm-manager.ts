import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import type { Writable } from "node:stream";
import {
  createKernel,
  MemoryFs,
  nodeFs,
  type GuestSocket,
  type Pty,
  type TailscaleEvent,
  type TailscaleSpec,
  type WorkerKernel
} from "unkernel/node";
import type { WebSocket } from "ws";
import { exportInstanceArchive, extractInstanceArchive } from "./archive.js";
import type { AppConfig } from "./config.js";
import { registerKernboxCompatCommand } from "./arm64-compat.js";
import type { DistroManager } from "./distro-manager.js";
import type { SafeWispServer } from "./safe-wisp.js";
import type { SecretVault } from "./secrets.js";
import type { PublicShareStore } from "./shares.js";
import { meshHostnameForMeta, meshSlugForName, type InstanceStorage } from "./storage.js";
import { sanitizeTailscaleConfig, TailscaleCredentialStore, validateControlUrl } from "./tailscale-store.js";
import type {
  DistroId,
  InstanceMeta,
  InstanceStatus,
  InstanceTailscaleConfig,
  InstanceTailscaleStatusView,
  InstanceView,
  TerminalTabSummary
} from "./types.js";

const SCROLLBACK_LIMIT_BYTES = 128 * 1024;
const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 6_000;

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
        ? "\r\n\x1b[90m[Startup command finished — review logs above or open a new Shell tab]\x1b[0m\r\n"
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

interface RunningInstance {
  key: string;
  userId: string;
  instanceId: string;
  status: InstanceStatus;
  errorMessage?: string;
  vm: WorkerKernel | null;
  secretsFs: MemoryFs;
  terminals: Map<string, TerminalSession>;
  nextTabNum: number;
  lastActivityMs: number;
  tailscaleStatus?: InstanceTailscaleStatusView;
  startPromise?: Promise<void>;
  stopPromise?: Promise<void>;
}

export class VmManager {
  private readonly config: AppConfig;
  private readonly storage: InstanceStorage;
  private readonly distros: DistroManager;
  private readonly wisp: SafeWispServer;
  private readonly secrets: SecretVault;
  private readonly shares: PublicShareStore;
  private readonly tailscaleCreds: TailscaleCredentialStore;
  private readonly runtime = new Map<string, RunningInstance>();
  private idleTimer: NodeJS.Timeout | null = null;
  private shuttingDown = false;

  constructor(
    config: AppConfig,
    storage: InstanceStorage,
    distros: DistroManager,
    wisp: SafeWispServer,
    secrets: SecretVault,
    shares: PublicShareStore,
    tailscaleCreds?: TailscaleCredentialStore
  ) {
    this.config = config;
    this.storage = storage;
    this.distros = distros;
    this.wisp = wisp;
    this.secrets = secrets;
    this.shares = shares;
    this.tailscaleCreds = tailscaleCreds ?? new TailscaleCredentialStore(config.dataDir);

    // Wire per-user inter-VM private mesh (<name>.kernbox.local / <name>.internal)
    this.wisp.setMeshConnector((userId, fromInstanceId, targetRef, port) =>
      this.connectMeshPeer(userId, fromInstanceId, targetRef, port)
    );

    if (this.config.idleTimeoutMs > 0) {
      this.idleTimer = setInterval(() => {
        void this.reapIdleInstances();
      }, 60_000);
      this.idleTimer.unref();
    }
  }

  private key(userId: string, instanceId: string): string {
    return `${userId}\0${instanceId}`;
  }

  private countUserRunning(userId: string): number {
    let count = 0;
    for (const r of this.runtime.values()) {
      if (r.userId === userId && (r.status === "running" || r.status === "starting")) {
        count++;
      }
    }
    return count;
  }

  getRunningSummary(): { totalRunning: number } {
    let totalRunning = 0;
    for (const r of this.runtime.values()) {
      if (r.status === "running" || r.status === "starting") totalRunning++;
    }
    return { totalRunning };
  }

  async listViews(userId: string): Promise<InstanceView[]> {
    const metas = await this.storage.listInstances(userId);
    return Promise.all(metas.map((meta) => this.toView(meta)));
  }

  async getView(userId: string, instanceId: string): Promise<InstanceView | null> {
    const meta = await this.storage.readMeta(userId, instanceId);
    if (!meta) return null;
    return this.toView(meta);
  }

  private async toView(meta: InstanceMeta): Promise<InstanceView> {
    const rt = this.runtime.get(this.key(meta.userId, meta.id));
    const paths = this.storage.instancePaths(meta.userId, meta.id);
    const [diskUsageBytes, workUsageBytes, secretCount, tsCreds] = await Promise.all([
      this.storage.allocatedFileBytes(paths.dataImgPath),
      this.storage.dirUsageBytes(paths.workDir),
      this.secrets.countEffectiveSecrets(meta.userId, meta.id),
      this.tailscaleCreds.read(meta.userId, meta.id)
    ]);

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

    return {
      ...meta,
      status: rt?.status ?? "stopped",
      errorMessage: rt?.errorMessage,
      meshHostname: meshHostnameForMeta(meta),
      diskUsageBytes,
      workUsageBytes,
      secretCount,
      publicShareCount: this.shares.countForInstance(meta.userId, meta.id),
      hasTailscaleAuthKey: Boolean(tsCreds.authKey),
      hasTailscaleState: Boolean(tsCreds.state),
      tailscaleStatus: rt?.tailscaleStatus,
      terminals: rt ? [...rt.terminals.values()].map((t) => t.summary()) : [],
      stats: statsView
    };
  }

  async createInstance(params: {
    userId: string;
    name: string;
    distro: DistroId;
    memoryMiB?: number;
    cpus?: number;
    network?: boolean;
    keepAlive?: boolean;
    autoStartOnBoot?: boolean;
    startupCommand?: string;
    tailscale?: Partial<InstanceTailscaleConfig>;
    tailscaleAuthKey?: string;
  }): Promise<InstanceView> {
    const existing = await this.storage.listInstances(params.userId);
    if (existing.length >= this.config.maxInstancesPerUser) {
      throw new Error(`Instance limit reached (max ${this.config.maxInstancesPerUser} per user)`);
    }

    const cleanName = params.name.trim().slice(0, 48);
    if (!cleanName) {
      throw new Error("Instance name is required");
    }

    const memoryMiB = Math.max(
      this.config.minMemoryMiB,
      Math.min(this.config.maxMemoryMiB, Math.floor(params.memoryMiB ?? this.config.defaultMemoryMiB))
    );
    const cpus = Math.max(1, Math.min(this.config.maxCpusPerInstance, Math.floor(params.cpus ?? this.config.defaultCpus)));
    const network = params.network ?? true;
    const keepAlive = Boolean(params.keepAlive);
    const autoStartOnBoot = Boolean(params.autoStartOnBoot);
    const startupCommand = (params.startupCommand ?? "").trim().slice(0, 2000);
    const tailscale = sanitizeTailscaleConfig(params.tailscale);
    if (tailscale.controlURL) {
      await validateControlUrl(tailscale.controlURL, this.config.allowPrivateNetwork);
    }

    const meta = await this.storage.createInstanceRecord({
      userId: params.userId,
      name: cleanName,
      distro: params.distro,
      memoryMiB,
      cpus,
      network,
      keepAlive,
      autoStartOnBoot,
      startupCommand,
      tailscale
    });

    if (typeof params.tailscaleAuthKey === "string" && params.tailscaleAuthKey.trim()) {
      await this.tailscaleCreds.updateAuthKey(params.userId, meta.id, params.tailscaleAuthKey);
    }

    const paths = this.storage.instancePaths(params.userId, meta.id);
    await this.distros.ensureDataDisk(paths.dataImgPath);
    return this.toView(meta);
  }

  async updateInstance(
    userId: string,
    instanceId: string,
    patch: {
      name?: string;
      memoryMiB?: number;
      cpus?: number;
      network?: boolean;
      keepAlive?: boolean;
      autoStartOnBoot?: boolean;
      startupCommand?: string;
      tailscale?: Partial<InstanceTailscaleConfig>;
      tailscaleAuthKey?: string;
      clearTailscaleAuthKey?: boolean;
    }
  ): Promise<InstanceView> {
    const meta = await this.storage.readMeta(userId, instanceId);
    if (!meta) throw new Error("Instance not found");

    if (typeof patch.name === "string") {
      const cleanName = patch.name.trim().slice(0, 48);
      if (!cleanName) throw new Error("Instance name cannot be empty");
      meta.name = cleanName;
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
    if (typeof patch.network === "boolean") {
      meta.network = patch.network;
    }
    if (typeof patch.keepAlive === "boolean") {
      meta.keepAlive = patch.keepAlive;
    }
    if (typeof patch.autoStartOnBoot === "boolean") {
      meta.autoStartOnBoot = patch.autoStartOnBoot;
    }
    if (typeof patch.startupCommand === "string") {
      meta.startupCommand = patch.startupCommand.trim().slice(0, 2000);
    }
    if (patch.tailscale && typeof patch.tailscale === "object") {
      const merged = sanitizeTailscaleConfig({ ...meta.tailscale, ...patch.tailscale });
      if (merged.controlURL) {
        await validateControlUrl(merged.controlURL, this.config.allowPrivateNetwork);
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
    if (patch.clearTailscaleAuthKey) {
      await this.tailscaleCreds.updateAuthKey(userId, instanceId, null);
    } else if (typeof patch.tailscaleAuthKey === "string" && patch.tailscaleAuthKey.trim()) {
      await this.tailscaleCreds.updateAuthKey(userId, instanceId, patch.tailscaleAuthKey);
    }
    meta.updatedAt = new Date().toISOString();
    await this.storage.writeMeta(meta);
    return this.toView(meta);
  }

  async resetTailscaleIdentity(userId: string, instanceId: string): Promise<InstanceView> {
    const meta = await this.storage.readMeta(userId, instanceId);
    if (!meta) throw new Error("Instance not found");
    await this.tailscaleCreds.clearState(userId, instanceId);
    return this.toView(meta);
  }

  async startInstance(userId: string, instanceId: string): Promise<InstanceView> {
    const meta = await this.storage.readMeta(userId, instanceId);
    if (!meta) throw new Error("Instance not found");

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
      if (existing.stopPromise) {
        await existing.stopPromise;
      }
    }

    if (this.countUserRunning(userId) >= this.config.maxRunningPerUser) {
      throw new Error(`Running instance limit reached (max ${this.config.maxRunningPerUser} running per user)`);
    }

    const rt: RunningInstance = {
      key: k,
      userId,
      instanceId,
      status: "starting",
      vm: null,
      secretsFs: new MemoryFs(),
      terminals: new Map(),
      nextTabNum: 1,
      lastActivityMs: Date.now()
    };
    this.runtime.set(k, rt);

    const startTask = (async () => {
      try {
        const paths = this.storage.instancePaths(userId, instanceId);
        await fsp.mkdir(paths.workDir, { recursive: true });
        await this.distros.ensureDataDisk(paths.dataImgPath);
        const distroPath = await this.distros.resolveDistroPath(meta.distro);

        let tailscaleSpec: TailscaleSpec | undefined;
        if (meta.network && meta.tailscale?.enabled) {
          const tsCreds = await this.tailscaleCreds.read(userId, instanceId);
          const validatedControlUrl = meta.tailscale.controlURL
            ? await validateControlUrl(meta.tailscale.controlURL, this.config.allowPrivateNetwork)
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

        const vm = await createKernel({
          worker: true,
          distro: distroPath,
          disks: [{ kind: "file", path: paths.dataImgPath }],
          net: meta.network
            ? {
                kind: "net",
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
          memoryMiB: meta.memoryMiB,
          cpus: Math.max(1, Math.min(this.config.maxCpusPerInstance, meta.cpus || 1)),
          jit: true,
          log: (msg) => {
            if (process.env.DEBUG_VM === "1") {
              console.log(`[vm:${meta.id}] ${msg}`);
            }
          }
        });

        // Explicitly mount /work over 9p, RAM-only read-only /run/kernbox/secrets, and helper commands
        await vm.mount("/work", nodeFs(paths.workDir));
        await this.populateSecretsFs(rt);
        await vm.mount("/run/kernbox/secrets", rt.secretsFs, { readOnly: true });
        await registerKernboxCompatCommand(vm);

        rt.vm = vm;
        rt.status = "running";
        rt.lastActivityMs = Date.now();

        meta.lastStartedAt = new Date().toISOString();
        meta.updatedAt = meta.lastStartedAt;
        await this.storage.writeMeta(meta);

        // Run optional startup command in a dedicated persistent "⚡ Startup" terminal tab
        if (meta.startupCommand.trim()) {
          await this.spawnStartupTerminal(rt, meta).catch((err) => {
            console.warn(`[vm:${meta.id}] Failed to spawn startup command: ${err instanceof Error ? err.message : String(err)}`);
          });
        }

        // Watch unexpected VM exits (e.g., user ran `poweroff` inside the shell)
        void vm.exited.then(async () => {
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
    const rt = this.runtime.get(k);
    if (!rt) {
      return this.toView(meta);
    }
    if (rt.stopPromise) {
      await rt.stopPromise;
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
      for (const term of rt.terminals.values()) {
        await term.close();
      }
      rt.terminals.clear();

      if (vm) {
        try {
          await vm.sync({ timeout: 2500 });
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
    })();

    rt.stopPromise = stopTask;
    await stopTask;
    return this.toView(meta);
  }

  async restartInstance(userId: string, instanceId: string): Promise<InstanceView> {
    await this.stopInstance(userId, instanceId);
    return this.startInstance(userId, instanceId);
  }

  async cloneInstance(userId: string, sourceId: string, newName?: string): Promise<InstanceView> {
    const source = await this.storage.readMeta(userId, sourceId);
    if (!source) throw new Error("Source instance not found");

    const existing = await this.storage.listInstances(userId);
    if (existing.length >= this.config.maxInstancesPerUser) {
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
      memoryMiB: source.memoryMiB,
      cpus: source.cpus,
      network: source.network,
      keepAlive: source.keepAlive,
      autoStartOnBoot: false,
      startupCommand: source.startupCommand
    });

    const srcPaths = this.storage.instancePaths(userId, sourceId);
    const dstPaths = this.storage.instancePaths(userId, clonedMeta.id);

    if (fs.existsSync(srcPaths.dataImgPath)) {
      await this.storage.copySparseFile(srcPaths.dataImgPath, dstPaths.dataImgPath);
    } else {
      await this.distros.ensureDataDisk(dstPaths.dataImgPath);
    }
    await this.storage.copyDirRecursive(srcPaths.workDir, dstPaths.workDir);

    return this.toView(clonedMeta);
  }

  async resetInstance(userId: string, instanceId: string, keepWork = true): Promise<InstanceView> {
    const meta = await this.storage.readMeta(userId, instanceId);
    if (!meta) throw new Error("Instance not found");

    await this.stopInstance(userId, instanceId);
    const paths = this.storage.instancePaths(userId, instanceId);
    await fsp.rm(paths.dataImgPath, { force: true });
    await fsp.rm(`${paths.dataImgPath}.kwsnap`, { force: true });
    await this.distros.ensureDataDisk(paths.dataImgPath);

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
    await this.shares.revokeAllForInstance(userId, instanceId);
    await this.secrets.deleteAllInstanceSecrets(userId, instanceId);
    await this.tailscaleCreds.deleteAll(userId, instanceId);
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
    if (existing.length >= this.config.maxInstancesPerUser) {
      throw new Error(`Instance limit reached (max ${this.config.maxInstancesPerUser} per user)`);
    }

    const extracted = await extractInstanceArchive(archivePath);
    try {
      const m = extracted.manifest;
      const cleanName = (opts?.name?.trim() || m.name).slice(0, 48) || "imported-box";
      const memoryMiB = Math.max(
        this.config.minMemoryMiB,
        Math.min(this.config.maxMemoryMiB, Math.floor(m.memoryMiB || this.config.defaultMemoryMiB))
      );
      const cpus = Math.max(1, Math.min(this.config.maxCpusPerInstance, Math.floor(m.cpus || this.config.defaultCpus)));

      const meta = await this.storage.createInstanceRecord({
        userId,
        name: cleanName,
        distro: m.distro,
        memoryMiB,
        cpus,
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
        await this.distros.ensureDataDisk(dstPaths.dataImgPath);
      }

      await this.storage.copyDirRecursive(extracted.workDir, dstPaths.workDir);
      return this.toView(meta);
    } finally {
      await fsp.rm(extracted.stagingDir, { recursive: true, force: true }).catch(() => {});
    }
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

  private async spawnStartupTerminal(rt: RunningInstance, meta: InstanceMeta): Promise<void> {
    const cmd = meta.startupCommand.trim();
    if (!cmd || !rt.vm || rt.status !== "running") return;
    const secretEnv = await this.secrets.resolveEffectiveSecrets(meta.userId, meta.id);
    const script = `[ -f /etc/profile ] && . /etc/profile >/dev/null 2>&1 || true\ncd /work 2>/dev/null || true\n${cmd}`;
    const pty = await rt.vm.spawn("/bin/sh", ["-c", script], {
      cols: 100,
      rows: 30,
      term: "xterm-256color",
      env: secretEnv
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
    const secretEnv = await this.secrets.resolveEffectiveSecrets(userId, instanceId);

    const pty =
      meta?.distro === "base"
        ? await rt.vm.spawn("/bin/sh", [], { cols, rows, term: "xterm-256color", env: secretEnv })
        : await rt.vm.spawn(undefined, undefined, { cols, rows, term: "xterm-256color", env: secretEnv });

    const id = `tab-${crypto.randomBytes(4).toString("hex")}`;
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

  async execInInstance(
    userId: string,
    instanceId: string,
    command: string,
    args: string[] = [],
    opts?: { autoStart?: boolean; timeoutMs?: number; cwd?: string }
  ): Promise<{
    stdout: string;
    stderr: string;
    exitCode: number | null;
    durationMs: number;
    timedOut: boolean;
    truncated: boolean;
  }> {
    let rt = this.runtime.get(this.key(userId, instanceId));
    if ((!rt || !rt.vm || rt.status !== "running") && opts?.autoStart) {
      await this.startInstance(userId, instanceId);
      rt = this.runtime.get(this.key(userId, instanceId));
    }
    if (!rt || !rt.vm || rt.status !== "running") {
      throw new Error("Instance is not running");
    }
    rt.lastActivityMs = Date.now();
    const secretEnv = await this.secrets.resolveEffectiveSecrets(userId, instanceId);
    const timeoutMs = Math.max(1000, Math.min(300_000, Math.floor(opts?.timeoutMs ?? 30_000)));
    const MAX_OUTPUT_CHARS = 1024 * 1024; // 1 MiB per stream
    const startedAt = Date.now();

    let execCmd = command;
    let execArgs = args;
    if (opts?.cwd) {
      // Run inside requested working directory via sh wrapper when cwd is provided
      const safeCwd = opts.cwd.replace(/'/g, "'\\''");
      execCmd = "/bin/sh";
      execArgs = ["-c", `cd '${safeCwd}' && exec "$@"`, "--", command, ...args];
    }

    let timer: NodeJS.Timeout | null = null;
    const timeoutPromise = new Promise<"__TIMEOUT__">((resolve) => {
      timer = setTimeout(() => resolve("__TIMEOUT__"), timeoutMs);
    });

    try {
      const raced = await Promise.race([
        rt.vm.exec(execCmd, execArgs, { env: secretEnv }),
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
   * Connects a raw TCP stream from one running VM to another running VM belonging
   * strictly to the SAME user (`<name>.kernbox.local:<port>` or `<name>.internal:<port>`).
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
    const targetRt = this.runtime.get(this.key(userId, targetMeta.id));
    if (!targetRt || !targetRt.vm || targetRt.status !== "running") {
      throw new Error(`Mesh peer "${targetMeta.name}" is not running`);
    }
    targetRt.lastActivityMs = Date.now();
    return targetRt.vm.connect(port, { timeout: 10_000 });
  }

  async bootAutoStartInstances(): Promise<number> {
    const all = await this.storage.listAllInstances();
    const candidates = all.filter((m) => m.autoStartOnBoot);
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
    if (timeoutMs <= 0) return [];
    const stopped: string[] = [];
    for (const rt of [...this.runtime.values()]) {
      if (rt.status !== "running") continue;
      let activeClients = 0;
      for (const t of rt.terminals.values()) {
        activeClients += t.clients.size;
      }
      if (activeClients > 0) {
        rt.lastActivityMs = now;
        continue;
      }
      const meta = await this.storage.readMeta(rt.userId, rt.instanceId).catch(() => null);
      if (meta?.keepAlive) {
        rt.lastActivityMs = now;
        continue;
      }
      if (now - rt.lastActivityMs >= timeoutMs) {
        console.log(`[vm] Auto-stopping idle instance ${rt.instanceId} for user ${rt.userId}`);
        await this.stopInstance(rt.userId, rt.instanceId).catch(() => {});
        stopped.push(rt.instanceId);
      }
    }
    return stopped;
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
