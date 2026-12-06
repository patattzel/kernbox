import type { DisplayFrame, Evdev, MemoryFs, Pty, WorkerKernel } from "unkernel/web";
import { api, type DesktopSizePreset, type InstanceStatsView, type InstanceView, type TerminalTabSummary } from "./api";

export interface LocalTerminalTab {
  id: string;
  title: string;
  createdAt: string;
  pty: Pty;
  scrollback: Uint8Array[];
  scrollbackBytes: number;
  closed: boolean;
  listeners: Set<(chunk: Uint8Array) => void>;
}

export type BrowserAudioState = "idle" | "waiting" | "running" | "closed" | "unavailable";

interface AudioOutLike {
  readonly state: string;
  readonly playing: boolean;
  muted: boolean;
  resume(): void;
  close(): Promise<void>;
}

interface ClosableMedia {
  close?: () => void | Promise<void>;
}

export interface BrowserVmRecord {
  instanceId: string;
  status: "starting" | "running" | "stopping" | "error";
  errorMessage?: string;
  diskError?: string;
  vm: WorkerKernel | null;
  workFs: MemoryFs | null;
  workDirty: boolean;
  workSyncing: boolean;
  workSyncTimer: number | null;
  workUnsub: (() => void) | null;
  storageBackend: "opfs" | "idb" | "memory";
  gpuEnabled: boolean;
  audioOut: AudioOutLike | null;
  audioIn: ClosableMedia | null;
  camera: ClosableMedia | null;
  audioState: BrowserAudioState;
  audioMuted: boolean;
  desktopEnabled: boolean;
  terminals: Map<string, LocalTerminalTab>;
  nextTabNum: number;
  startPromise?: Promise<void>;
}

const MAX_SCROLLBACK_BYTES = 64 * 1024;
const MAX_SYNC_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SYNC_TOTAL_BYTES = 16 * 1024 * 1024;

function parseDesktopSize(preset: DesktopSizePreset): { width: number; height: number } {
  const [w, h] = (preset || "1024x640").split("x").map((n) => Number.parseInt(n, 10));
  return { width: w || 1024, height: h || 640 };
}

function buildMemoryFallback(targetMiB: number): number[] {
  const ladder = [1024, 512, 384, 256, 128];
  return ladder.filter((m) => m < targetMiB);
}

/**
 * Manages local in-browser WebAssembly Linux VMs powered by `unkernel/web`.
 * Runs 100% on the user's own CPU/RAM with OPFS/IndexedDB persistence,
 * direct 60 FPS SharedArrayBuffer / WebGL2 virtio-gpu rendering, optional WebAudio/Camera,
 * SSRF-safe Cloudron Wisp networking, and bidirectional `/work` sync to `/app/data`.
 */
export class BrowserVmManager {
  private readonly records = new Map<string, BrowserVmRecord>();
  private readonly kernelModuleCache = new Map<string, Promise<WebAssembly.Module>>();
  private readonly onChangeCallback: () => void;
  private readonly onNotifyCallback?: (msg: string, kind?: "info" | "success" | "error") => void;
  private unkernelVersion = "";

  constructor(onChange: () => void, onNotify?: (msg: string, kind?: "info" | "success" | "error") => void) {
    this.onChangeCallback = onChange;
    this.onNotifyCallback = onNotify;
  }

  setUnkernelVersion(version: string): void {
    this.unkernelVersion = version.trim();
  }

  private assetUrl(filename: string): string {
    const q = this.unkernelVersion ? `?v=${encodeURIComponent(this.unkernelVersion)}` : "";
    return `${window.location.origin}/unkernel/${filename}${q}`;
  }

  private getCompiledKernel(
    uk: typeof import("unkernel/web"),
    kernelUrl: string,
    smp: boolean
  ): Promise<WebAssembly.Module> {
    const cacheKey = `${kernelUrl}|smp=${smp ? "1" : "0"}`;
    let cached = this.kernelModuleCache.get(cacheKey);
    if (!cached) {
      cached = uk.loadKernelModule(kernelUrl, { smp }).catch((err) => {
        this.kernelModuleCache.delete(cacheKey);
        throw err;
      });
      this.kernelModuleCache.set(cacheKey, cached);
    }
    return cached;
  }

  getRecord(instanceId: string): BrowserVmRecord | undefined {
    return this.records.get(instanceId);
  }

  isRunning(instanceId: string): boolean {
    return this.records.get(instanceId)?.status === "running";
  }

  hasActiveOrDirtyVms(): boolean {
    for (const rec of this.records.values()) {
      if (rec.status === "running" || rec.status === "starting" || rec.workDirty) {
        return true;
      }
    }
    return false;
  }

  flushAllDirtyWorkBestEffort(): void {
    for (const rec of this.records.values()) {
      if (rec.workDirty && !rec.workSyncing) {
        void this.syncWorkToServer(rec.instanceId).catch(() => {});
      }
    }
  }

  getStats(instanceId: string): InstanceStatsView | undefined {
    const rec = this.records.get(instanceId);
    if (!rec?.vm || rec.status !== "running") return undefined;
    try {
      const st = rec.vm.stats();
      return {
        uptimeMs: Math.round(st.uptimeMs),
        memoryMiB: rec.vm.memoryMiB,
        cpus: st.cpus,
        transport: rec.vm.transport,
        netRxBytes: st.net?.rx ?? 0,
        netTxBytes: st.net?.tx ?? 0,
        diskReads: st.block?.reads ?? 0,
        diskWrites: st.block?.writes ?? 0,
        jitCompiled: st.jit?.compiled ?? 0
      };
    } catch {
      return undefined;
    }
  }

  getTerminalSummaries(instanceId: string): TerminalTabSummary[] {
    const rec = this.records.get(instanceId);
    if (!rec) return [];
    return [...rec.terminals.values()].map((t) => ({
      id: t.id,
      title: t.title,
      createdAt: t.createdAt,
      clients: t.listeners.size
    }));
  }

  isDisplayActive(instanceId: string): boolean {
    const rec = this.records.get(instanceId);
    return Boolean(rec?.vm && rec.status === "running" && rec.vm.display?.mode);
  }

  getDisplayMode(instanceId: string): { width: number; height: number } | null {
    const rec = this.records.get(instanceId);
    const mode = rec?.vm && rec.status === "running" ? rec.vm.display?.mode : null;
    if (!mode || mode.width <= 0 || mode.height <= 0) return null;
    return { width: mode.width, height: mode.height };
  }

  getFrame(instanceId: string): DisplayFrame | null {
    const rec = this.records.get(instanceId);
    if (!rec?.vm || rec.status !== "running") return null;
    try {
      return rec.vm.frame();
    } catch {
      return null;
    }
  }

  /**
   * Attempts direct zero-readback WebGL2 virtio-gpu scanout rendering when a GL/KMS client
   * is active on the Browser-VM. Returns `true` if a new GPU frame was drawn, `false` if GPU
   * scanout is active and unchanged, or `null` if no GPU scanout is active (fall back to `getFrame`).
   */
  drawGpuFrame(instanceId: string, ctx: CanvasRenderingContext2D, force = false): boolean | null {
    const rec = this.records.get(instanceId);
    if (!rec?.vm || rec.status !== "running" || !rec.gpuEnabled) return null;
    try {
      const glHost = rec.vm.gl as unknown as {
        gpu?: { drawFrame?: (c: CanvasRenderingContext2D, force?: boolean) => boolean | null };
      } | undefined;
      if (glHost?.gpu?.drawFrame) {
        return glHost.gpu.drawFrame(ctx, force);
      }
      return null;
    } catch {
      return null;
    }
  }

  getAudioInfo(instanceId: string): { enabled: boolean; state: BrowserAudioState; muted: boolean; playing: boolean } {
    const rec = this.records.get(instanceId);
    if (!rec?.audioOut) {
      return { enabled: false, state: "unavailable", muted: false, playing: false };
    }
    return {
      enabled: true,
      state: rec.audioState,
      muted: rec.audioMuted,
      playing: Boolean(rec.audioOut.playing)
    };
  }

  resumeAudio(instanceId: string): void {
    const rec = this.records.get(instanceId);
    if (!rec?.audioOut) return;
    try {
      rec.audioOut.resume();
    } catch {
      // ignore
    }
  }

  toggleAudioMute(instanceId: string): boolean {
    const rec = this.records.get(instanceId);
    if (!rec?.audioOut) return false;
    rec.audioOut.muted = !rec.audioOut.muted;
    rec.audioMuted = rec.audioOut.muted;
    if (!rec.audioMuted) {
      try {
        rec.audioOut.resume();
      } catch {
        // ignore
      }
    }
    this.onChangeCallback();
    return rec.audioMuted;
  }

  getEvdev(instanceId: string): Evdev | undefined {
    const rec = this.records.get(instanceId);
    if (!rec?.vm || rec.status !== "running") return undefined;
    return rec.vm.evdev;
  }

  async exec(
    instanceId: string,
    cmd: string,
    args: string[] = [],
    opts?: { env?: Record<string, string>; input?: string }
  ): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
    const rec = this.records.get(instanceId);
    if (!rec?.vm || rec.status !== "running") {
      throw new Error("Browser instance is not running");
    }
    const r = await rec.vm.exec(cmd, args, opts);
    return {
      stdout: typeof r.stdout === "string" ? r.stdout : new TextDecoder().decode(r.stdout),
      stderr: typeof r.stderr === "string" ? r.stderr : new TextDecoder().decode(r.stderr),
      exitCode: r.exitCode
    };
  }

  async start(inst: InstanceView): Promise<void> {
    const existing = this.records.get(inst.id);
    if (existing?.status === "running") return;
    if (existing?.startPromise) return existing.startPromise;

    if (typeof SharedArrayBuffer === "undefined" || !self.crossOriginIsolated) {
      throw new Error(
        "Browser-Compute requires SharedArrayBuffer (HTTPS + COOP/COEP). Reload the page or switch this box to Server mode."
      );
    }

    const rec: BrowserVmRecord = {
      instanceId: inst.id,
      status: "starting",
      vm: null,
      workFs: null,
      workDirty: false,
      workSyncing: false,
      workSyncTimer: null,
      workUnsub: null,
      storageBackend: "idb",
      gpuEnabled: Boolean(inst.browserGpu),
      audioOut: null,
      audioIn: null,
      camera: null,
      audioState: "idle",
      audioMuted: false,
      desktopEnabled: Boolean(inst.desktop),
      terminals: new Map(),
      nextTabNum: 1
    };
    this.records.set(inst.id, rec);
    this.onChangeCallback();

    const task = (async () => {
      try {
        const uk = await import("unkernel/web");
        const support = await uk.checkSupport();
        if (!support.ok) {
          throw new Error(`Browser missing WebAssembly/JSPI support: ${support.problems.join("; ")}`);
        }

        const useOpfs = typeof uk.opfsAvailable === "function" ? uk.opfsAvailable() : false;
        rec.storageBackend = useOpfs ? "opfs" : "idb";

        const wsProto = window.location.protocol === "https:" ? "wss:" : "ws:";
        const wispUrl = `${wsProto}//${window.location.host}/ws/instances/${encodeURIComponent(inst.id)}/wisp`;
        const distroUrl = `${window.location.origin}/api/distros/${encodeURIComponent(inst.distro)}/image`;
        const kernelUrl = this.assetUrl("unkernel.wasm");

        let audioOut: ReturnType<typeof uk.createAudioOut> | undefined;
        let audioIn: ReturnType<typeof uk.createAudioIn> | undefined;
        let camera: ReturnType<typeof uk.createCamera> | undefined;

        if (inst.browserAudio && typeof uk.createAudioOut === "function") {
          audioOut = uk.createAudioOut({
            onChange: (st) => {
              rec.audioState = (st as BrowserAudioState) || "idle";
              this.onChangeCallback();
            }
          });
          rec.audioOut = audioOut;
          if (typeof uk.createAudioIn === "function") {
            audioIn = uk.createAudioIn();
            rec.audioIn = audioIn as unknown as ClosableMedia;
          }
        }
        if (inst.browserCamera && typeof uk.createCamera === "function") {
          camera = uk.createCamera();
          rec.camera = camera as unknown as ClosableMedia;
        }

        const enableGpu = Boolean(inst.browserGpu);
        const hasWebGpu = typeof navigator !== "undefined" && "gpu" in navigator;
        const memoryFallbackMiB = buildMemoryFallback(inst.memoryMiB);
        const requestedCpus = Math.max(1, Math.min(4, inst.cpus || 2));
        const compiledKernel = await this.getCompiledKernel(uk, kernelUrl, requestedCpus > 1);

        const vm = await uk.createKernel({
          worker: true,
          kernel: compiledKernel,
          ...(inst.distro !== "base" ? { distro: distroUrl } : {}),
          disks: [
            {
              kind: "data",
              template: "bundled",
              name: `kernbox-${inst.id}`,
              backend: useOpfs ? "opfs" : "idb",
              mode: "persistent"
            }
          ],
          memoryMiB: inst.memoryMiB,
          ...(memoryFallbackMiB.length > 0 ? { memoryFallbackMiB } : {}),
          cpus: requestedCpus,
          jit: true,
          display: inst.desktop ? parseDesktopSize(inst.desktopSize) : false,
          ...(enableGpu
            ? {
                gl: {
                  module: this.assetUrl("virgl.mjs"),
                  wasm: this.assetUrl("virgl.wasm")
                },
                gpu: true,
                ...(hasWebGpu ? { vk: { shaderWasm: this.assetUrl("kwvk-naga.wasm") } } : {}),
                ...(inst.distro === "debian" ? { va: true } : {})
              }
            : {}),
          ...(audioOut ? { sound: audioOut } : {}),
          ...(audioIn ? { soundIn: audioIn } : {}),
          ...(camera ? { camera } : {}),
          onDiskError: (_index, err) => {
            const msg = err instanceof Error ? err.message : String(err);
            rec.diskError = msg;
            this.onNotifyCallback?.(`Browser storage disk error (${inst.name}): ${msg}`, "error");
            this.onChangeCallback();
          },
          net: inst.network
            ? {
                kind: "net",
                backend: {
                  kind: "wisp",
                  servers: wispUrl
                }
              }
            : undefined
        });

        const stAfterBoot = vm.stats();
        if (stAfterBoot.cpuLimit) {
          this.onNotifyCallback?.(
            `${inst.name}: running with ${stAfterBoot.cpus} vCPU (${stAfterBoot.cpuLimit.requested} requested — ${stAfterBoot.cpuLimit.reason})`,
            "info"
          );
        }

        // Mount RAM-backed /work hydrated from Cloudron /app/data/.../work
        const workFs = new uk.MemoryFs();
        await this.pullWorkFromServer(inst.id, workFs).catch(() => {});
        rec.workFs = workFs;
        rec.workUnsub = workFs.onChange(() => {
          rec.workDirty = true;
          this.scheduleWorkSync(inst.id);
        });
        await vm.mount("/work", workFs);

        rec.vm = vm;
        rec.status = "running";
        this.onChangeCallback();

        // Spawn initial shell automatically
        await this.spawnTerminal(inst, 100, 30);

        void vm.exited.then(() => {
          if (this.records.get(inst.id) === rec) {
            this.cleanupRecord(rec);
            this.records.delete(inst.id);
            this.onChangeCallback();
          }
        });
      } catch (err) {
        rec.status = "error";
        rec.errorMessage = err instanceof Error ? err.message : String(err);
        this.cleanupRecord(rec);
        this.onChangeCallback();
        throw err;
      } finally {
        rec.startPromise = undefined;
      }
    })();

    rec.startPromise = task;
    return task;
  }

  async stop(instanceId: string): Promise<void> {
    const rec = this.records.get(instanceId);
    if (!rec) return;
    rec.status = "stopping";
    this.onChangeCallback();

    if (rec.workDirty) {
      await this.syncWorkToServer(instanceId).catch(() => {});
    }

    const vm = rec.vm;
    const desktopEnabled = rec.desktopEnabled;
    this.cleanupRecord(rec);
    if (vm) {
      if (desktopEnabled) {
        await vm.exec("/bin/sh", ["-c", "pkill -x Xorg 2>/dev/null || true"], { user: "root" }).catch(() => {});
      }
      try {
        await vm.sync({ timeout: 5000 });
      } catch {
        // ignore
      }
      try {
        const poweroffP = vm.exec("poweroff", [], { user: "root" }).catch(() => {
          vm.write("\npoweroff\n");
        });
        await Promise.race([
          vm.exited,
          (async () => {
            await poweroffP;
            await new Promise((r) => setTimeout(r, 3000));
          })()
        ]);
      } catch {
        // fall through to hard stop
      }
      try {
        await Promise.race([vm.exited, vm.stop({ code: 0, reason: "stopped by user" })]);
      } catch {
        // ignore
      }
    }
    this.records.delete(instanceId);
    this.onChangeCallback();
  }

  async spawnTerminal(inst: InstanceView, cols = 100, rows = 30): Promise<LocalTerminalTab> {
    const rec = this.records.get(inst.id);
    if (!rec?.vm || rec.status !== "running") {
      throw new Error("Browser instance is not running");
    }
    if (rec.terminals.size >= 8) {
      throw new Error("Maximum 8 terminal tabs per instance");
    }
    const pty =
      inst.distro === "base"
        ? await rec.vm.spawn("/bin/sh", [], { cols, rows, term: "xterm-256color" })
        : await rec.vm.spawn(undefined, undefined, { cols, rows, term: "xterm-256color" });

    const id = `local-tab-${Math.random().toString(36).slice(2, 10)}`;
    const title = `Shell ${rec.nextTabNum++}`;
    const tab: LocalTerminalTab = {
      id,
      title,
      createdAt: new Date().toISOString(),
      pty,
      scrollback: [],
      scrollbackBytes: 0,
      closed: false,
      listeners: new Set()
    };
    rec.terminals.set(id, tab);
    this.pumpTabOutput(rec, tab);
    this.onChangeCallback();
    return tab;
  }

  async runCommandInNewTab(inst: InstanceView, title: string, script: string): Promise<LocalTerminalTab> {
    const rec = this.records.get(inst.id);
    if (!rec?.vm || rec.status !== "running") {
      throw new Error("Browser instance is not running");
    }
    const pty = await rec.vm.spawn("/bin/sh", ["-c", script], { cols: 100, rows: 30, term: "xterm-256color" });
    const id = `local-tab-${Math.random().toString(36).slice(2, 10)}`;
    const tab: LocalTerminalTab = {
      id,
      title,
      createdAt: new Date().toISOString(),
      pty,
      scrollback: [],
      scrollbackBytes: 0,
      closed: false,
      listeners: new Set()
    };
    rec.terminals.set(id, tab);
    this.pumpTabOutput(rec, tab);
    this.onChangeCallback();
    return tab;
  }

  attachTerminal(instanceId: string, tabId: string, onData: (chunk: Uint8Array) => void): () => void {
    const rec = this.records.get(instanceId);
    const tab = rec?.terminals.get(tabId);
    if (!tab) return () => {};
    for (const chunk of tab.scrollback) {
      onData(chunk);
    }
    tab.listeners.add(onData);
    return () => {
      tab.listeners.delete(onData);
    };
  }

  writeTerminal(instanceId: string, tabId: string, data: string | Uint8Array): void {
    const tab = this.records.get(instanceId)?.terminals.get(tabId);
    if (!tab || tab.closed) return;
    void tab.pty.write(data).catch(() => {});
  }

  resizeTerminal(instanceId: string, tabId: string, cols: number, rows: number): void {
    const tab = this.records.get(instanceId)?.terminals.get(tabId);
    if (!tab || tab.closed) return;
    try {
      tab.pty.resize(Math.max(20, Math.min(400, cols)), Math.max(5, Math.min(200, rows)));
    } catch {
      // ignore
    }
  }

  closeTerminal(instanceId: string, tabId: string): void {
    const rec = this.records.get(instanceId);
    const tab = rec?.terminals.get(tabId);
    if (!rec || !tab) return;
    tab.closed = true;
    try {
      tab.pty.close();
    } catch {
      // ignore
    }
    rec.terminals.delete(tabId);
    this.onChangeCallback();
  }

  async syncWorkToServer(instanceId: string): Promise<number> {
    const rec = this.records.get(instanceId);
    if (!rec?.workFs || rec.workSyncing) return 0;
    rec.workSyncing = true;
    this.onChangeCallback();
    let uploaded = 0;
    try {
      const mfs = rec.workFs;
      const walk = async (dir: string): Promise<void> => {
        let names: string[];
        try {
          names = mfs.list(dir);
        } catch {
          return;
        }
        for (const name of names) {
          if (!name) continue;
          const full = dir === "/" ? `/${name}` : `${dir}/${name}`;
          const rel = full.slice(1);
          const st = mfs.stat(full);
          if (!st) continue;
          if (st.type === "dir") {
            await api.mkdir(instanceId, rel).catch(() => {});
            await walk(full);
          } else if (st.type === "file") {
            const bytes = mfs.readFile(full);
            if (bytes.byteLength <= MAX_SYNC_FILE_BYTES) {
              const res = await fetch(
                `/api/instances/${encodeURIComponent(instanceId)}/files/upload?path=${encodeURIComponent(rel)}`,
                {
                  method: "PUT",
                  credentials: "same-origin",
                  headers: { "Content-Type": "application/octet-stream" },
                  body: bytes as unknown as BodyInit
                }
              );
              if (res.ok) uploaded += 1;
            }
          }
        }
      };
      await walk("/");
      rec.workDirty = false;
      return uploaded;
    } finally {
      rec.workSyncing = false;
      this.onChangeCallback();
    }
  }

  async resetLocalDisk(instanceId: string): Promise<void> {
    await this.stop(instanceId);
    try {
      const uk = await import("unkernel/web");
      if (typeof indexedDB !== "undefined") {
        const idb = new uk.IdbStore(`kernbox-${instanceId}`);
        await idb.clear().catch(() => {});
      }
      if (navigator.storage?.getDirectory) {
        const root = await navigator.storage.getDirectory();
        await root.removeEntry(`kernbox-${instanceId}`, { recursive: true }).catch(() => {});
      }
    } catch {
      // ignore if store never existed
    }
  }

  private scheduleWorkSync(instanceId: string): void {
    const rec = this.records.get(instanceId);
    if (!rec) return;
    if (rec.workSyncTimer !== null) window.clearTimeout(rec.workSyncTimer);
    rec.workSyncTimer = window.setTimeout(() => {
      rec.workSyncTimer = null;
      void this.syncWorkToServer(instanceId).catch(() => {});
    }, 2500);
  }

  private async pullWorkFromServer(instanceId: string, workFs: MemoryFs): Promise<void> {
    let totalBytes = 0;
    const walk = async (relDir: string, depth: number): Promise<void> => {
      if (depth > 5 || totalBytes >= MAX_SYNC_TOTAL_BYTES) return;
      const { files } = await api.listFiles(instanceId, relDir);
      for (const entry of files) {
        if (totalBytes >= MAX_SYNC_TOTAL_BYTES) break;
        if (entry.type === "directory") {
          workFs.mkdirp(`/${entry.path}`);
          await walk(entry.path, depth + 1);
        } else if (entry.type === "file" && entry.size <= MAX_SYNC_FILE_BYTES) {
          const res = await fetch(api.downloadUrl(instanceId, entry.path), { credentials: "same-origin" });
          if (!res.ok) continue;
          const buf = new Uint8Array(await res.arrayBuffer());
          totalBytes += buf.byteLength;
          workFs.writeFile(`/${entry.path}`, buf, { mode: 0o644 });
        }
      }
    };
    await walk("", 0);
  }

  private pumpTabOutput(rec: BrowserVmRecord, tab: LocalTerminalTab): void {
    void (async () => {
      const reader = tab.pty.output.getReader();
      try {
        while (!tab.closed) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const copy = new Uint8Array(value);
          tab.scrollback.push(copy);
          tab.scrollbackBytes += copy.byteLength;
          while (tab.scrollbackBytes > MAX_SCROLLBACK_BYTES && tab.scrollback.length > 1) {
            const removed = tab.scrollback.shift()!;
            tab.scrollbackBytes -= removed.byteLength;
          }
          for (const listener of tab.listeners) {
            listener(copy);
          }
        }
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

    void tab.pty.ended.then(() => {
      if (tab.closed) return;
      tab.closed = true;
      const notice = new TextEncoder().encode("\r\n\x1b[90m[Shell exited — click + Shell to open a fresh shell]\x1b[0m\r\n");
      tab.scrollback.push(notice);
      for (const listener of tab.listeners) listener(notice);
      if (rec.terminals.get(tab.id) === tab) {
        this.onChangeCallback();
      }
    });
  }

  private cleanupRecord(rec: BrowserVmRecord): void {
    if (rec.workSyncTimer !== null) {
      window.clearTimeout(rec.workSyncTimer);
      rec.workSyncTimer = null;
    }
    if (rec.workUnsub) {
      try {
        rec.workUnsub();
      } catch {
        // ignore
      }
      rec.workUnsub = null;
    }
    for (const tab of rec.terminals.values()) {
      tab.closed = true;
      try {
        tab.pty.close();
      } catch {
        // ignore
      }
      tab.listeners.clear();
    }
    rec.terminals.clear();
    if (rec.audioOut) {
      void rec.audioOut.close().catch(() => {});
      rec.audioOut = null;
    }
    if (rec.audioIn) {
      try {
        void Promise.resolve(rec.audioIn.close?.()).catch(() => {});
      } catch {
        // ignore
      }
      rec.audioIn = null;
    }
    if (rec.camera) {
      try {
        void Promise.resolve(rec.camera.close?.()).catch(() => {});
      } catch {
        // ignore
      }
      rec.camera = null;
    }
    rec.vm = null;
  }
}
