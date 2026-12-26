import type { DisplayFrame, Evdev, MemoryFs, Pty, WebBluetoothCentral, WorkerKernel } from "unkernel/web";
import { api, type DesktopSizePreset, type DistroId, type InstanceStatsView, type InstanceView, type TerminalTabSummary } from "./api";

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

export interface BrowserLocalSnapshotMeta {
  instanceId: string;
  name: string;
  createdAt: string;
  sizeBytes: number;
  distro: DistroId;
  cpus: number;
  memoryMiB: number;
  desktop: boolean;
  storageBackend: "opfs" | "idb";
}

export interface BrowserHardwareSlot {
  slot: number;
  label: string;
  phase: string;
  error?: string;
}

export interface BrowserHardwareStatus {
  serialEnabled: boolean;
  serialSupported: boolean;
  serialSlots: BrowserHardwareSlot[];
  usbEnabled: boolean;
  usbSupported: boolean;
  usbSlots: BrowserHardwareSlot[];
  bluetoothEnabled: boolean;
  bluetoothSupported: boolean;
  bluetoothAttached: boolean;
  bluetoothLabel: string;
}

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
  pendingWaylandFoot?: boolean;
  waylandFootTab?: LocalTerminalTab;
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
  serialEnabled: boolean;
  usbEnabled: boolean;
  bluetoothEnabled: boolean;
  serialLabels: Map<number, string>;
  usbLabels: Map<number, string>;
  btCentral: WebBluetoothCentral | null;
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
const SNAP_META_PREFIX = "kernbox:browser-snap:";
const SNAP_IDB_NAME = "kernbox-browser-snapshots";
const SNAP_IDB_STORE = "snaps";

function parseDesktopSize(preset: DesktopSizePreset): { width: number; height: number } {
  const [w, h] = (preset || "1024x640").split("x").map((n) => Number.parseInt(n, 10));
  return { width: w || 1024, height: h || 640 };
}

function buildMemoryFallback(targetMiB: number): number[] {
  const ladder = [1024, 512, 384, 256, 128];
  return ladder.filter((m) => m < targetMiB);
}

function openSnapIdb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(SNAP_IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(SNAP_IDB_STORE)) {
        db.createObjectStore(SNAP_IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("Failed to open IndexedDB snapshot store"));
  });
}

async function writeSnapBlob(instanceId: string, bytes: Uint8Array, preferOpfs: boolean): Promise<"opfs" | "idb"> {
  if (preferOpfs && navigator.storage?.getDirectory) {
    try {
      const root = await navigator.storage.getDirectory();
      const fh = await root.getFileHandle(`kernbox-snap-${instanceId}.bin`, { create: true });
      const writable = await fh.createWritable();
      await writable.write(bytes as unknown as BufferSource);
      await writable.close();
      return "opfs";
    } catch {
      // fall through to IndexedDB
    }
  }
  const db = await openSnapIdb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(SNAP_IDB_STORE, "readwrite");
      tx.objectStore(SNAP_IDB_STORE).put(bytes, instanceId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("Failed to write snapshot to IndexedDB"));
    });
    return "idb";
  } finally {
    db.close();
  }
}

async function readSnapBlob(instanceId: string, backend: "opfs" | "idb"): Promise<Uint8Array | null> {
  if (backend === "opfs" && navigator.storage?.getDirectory) {
    try {
      const root = await navigator.storage.getDirectory();
      const fh = await root.getFileHandle(`kernbox-snap-${instanceId}.bin`);
      const file = await fh.getFile();
      return new Uint8Array(await file.arrayBuffer());
    } catch {
      return null;
    }
  }
  if (typeof indexedDB === "undefined") return null;
  const db = await openSnapIdb();
  try {
    return await new Promise<Uint8Array | null>((resolve, reject) => {
      const tx = db.transaction(SNAP_IDB_STORE, "readonly");
      const req = tx.objectStore(SNAP_IDB_STORE).get(instanceId);
      req.onsuccess = () => {
        const v = req.result;
        resolve(v instanceof Uint8Array ? v : v instanceof ArrayBuffer ? new Uint8Array(v) : null);
      };
      req.onerror = () => reject(req.error || new Error("Failed to read snapshot from IndexedDB"));
    });
  } finally {
    db.close();
  }
}

async function deleteSnapBlob(instanceId: string): Promise<void> {
  if (navigator.storage?.getDirectory) {
    try {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(`kernbox-snap-${instanceId}.bin`).catch(() => {});
    } catch {
      // ignore
    }
  }
  if (typeof indexedDB !== "undefined") {
    try {
      const db = await openSnapIdb();
      await new Promise<void>((resolve) => {
        const tx = db.transaction(SNAP_IDB_STORE, "readwrite");
        tx.objectStore(SNAP_IDB_STORE).delete(instanceId);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
      db.close();
    } catch {
      // ignore
    }
  }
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

  getWaylandTargets(instanceId: string): {
    vm: WorkerKernel;
  } | null {
    const rec = this.records.get(instanceId);
    if (!rec?.vm || rec.status !== "running") return null;
    return { vm: rec.vm };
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

  getLocalSnapshotMeta(instanceId: string): BrowserLocalSnapshotMeta | null {
    try {
      const raw = window.localStorage.getItem(`${SNAP_META_PREFIX}${instanceId}`);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<BrowserLocalSnapshotMeta>;
      if (!parsed || parsed.instanceId !== instanceId || typeof parsed.createdAt !== "string") return null;
      return parsed as BrowserLocalSnapshotMeta;
    } catch {
      return null;
    }
  }

  async captureLocalSnapshot(
    inst: InstanceView,
    opts?: { name?: string; stopAfter?: boolean }
  ): Promise<BrowserLocalSnapshotMeta> {
    const rec = this.records.get(inst.id);
    if (!rec?.vm || rec.status !== "running") {
      throw new Error("Browser instance must be running to capture a local checkpoint");
    }
    if (rec.workDirty) {
      await this.syncWorkToServer(inst.id).catch(() => {});
    }
    const uk = await import("unkernel/web");
    const cleanName = (opts?.name?.trim() || `Browser Checkpoint ${new Date().toISOString().slice(11, 19)}`).slice(0, 48);
    const stopAfter = Boolean(opts?.stopAfter);
    const preferOpfs = rec.storageBackend === "opfs";

    let savedMeta: BrowserLocalSnapshotMeta | null = null;
    await rec.vm.snapshot({
      dropCaches: true,
      commitTimeoutMs: 45_000,
      commit: async (snap) => {
        const encoded = uk.encodeSnapshot(snap);
        const backend = await writeSnapBlob(inst.id, encoded, preferOpfs);
        savedMeta = {
          instanceId: inst.id,
          name: cleanName,
          createdAt: new Date().toISOString(),
          sizeBytes: encoded.byteLength,
          distro: inst.distro,
          cpus: snap.cpus ?? Math.max(1, Math.min(4, inst.cpus || 2)),
          memoryMiB: inst.memoryMiB,
          desktop: inst.desktop,
          storageBackend: backend
        };
        try {
          window.localStorage.setItem(`${SNAP_META_PREFIX}${inst.id}`, JSON.stringify(savedMeta));
        } catch {
          // ignore quota error
        }
      },
      hold: () => (stopAfter ? "stop" : "continue")
    });

    if (stopAfter && rec.vm) {
      await Promise.race([rec.vm.exited, new Promise((r) => setTimeout(r, 3_000))]).catch(() => {});
    }
    if (!savedMeta) {
      throw new Error("Local browser snapshot commit did not produce metadata");
    }
    this.onChangeCallback();
    return savedMeta;
  }

  async restoreLocalSnapshot(inst: InstanceView): Promise<void> {
    const meta = this.getLocalSnapshotMeta(inst.id);
    if (!meta) {
      throw new Error("No local browser checkpoint saved for this instance");
    }
    const bytes = await readSnapBlob(inst.id, meta.storageBackend);
    if (!bytes || bytes.byteLength === 0) {
      await this.deleteLocalSnapshot(inst.id);
      throw new Error("Saved local browser checkpoint data is missing — deleted stale entry");
    }
    await this.stop(inst.id);
    await this.start(inst, { restoreBytes: bytes });
  }

  async deleteLocalSnapshot(instanceId: string): Promise<void> {
    await deleteSnapBlob(instanceId);
    try {
      window.localStorage.removeItem(`${SNAP_META_PREFIX}${instanceId}`);
    } catch {
      // ignore
    }
    this.onChangeCallback();
  }

  getHardwareStatus(instanceId: string, inst?: InstanceView): BrowserHardwareStatus {
    const rec = this.records.get(instanceId);
    const nav = typeof navigator !== "undefined" ? (navigator as Navigator & { serial?: unknown; usb?: unknown; bluetooth?: unknown }) : undefined;
    const serialSupported = Boolean(nav && "serial" in nav);
    const usbSupported = Boolean(nav && "usb" in nav);
    const bluetoothSupported = Boolean(nav && "bluetooth" in nav);

    const serialSlots: BrowserHardwareSlot[] = [];
    if (rec?.vm?.serial) {
      for (const st of rec.vm.serial.states) {
        if (st.attached) {
          serialSlots.push({
            slot: st.slot,
            label: rec.serialLabels.get(st.slot) || `/dev/ttyACM${st.slot}`,
            phase: st.phase,
            error: st.error
          });
        }
      }
    }

    const usbSlots: BrowserHardwareSlot[] = [];
    if (rec?.vm?.usb) {
      for (const st of rec.vm.usb.states) {
        if (st.attached) {
          usbSlots.push({
            slot: st.slot,
            label: rec.usbLabels.get(st.slot) || `USB Slot ${st.slot + 1}`,
            phase: st.phase,
            error: st.error
          });
        }
      }
    }

    const btState = rec?.vm?.bluetooth?.state;
    return {
      serialEnabled: Boolean(rec ? rec.serialEnabled : inst?.browserSerial),
      serialSupported,
      serialSlots,
      usbEnabled: Boolean(rec ? rec.usbEnabled : inst?.browserUsb),
      usbSupported,
      usbSlots,
      bluetoothEnabled: Boolean(rec ? rec.bluetoothEnabled : inst?.browserBluetooth),
      bluetoothSupported,
      bluetoothAttached: Boolean(btState?.attached),
      bluetoothLabel: rec?.vm?.bluetooth?.controller?.label || ""
    };
  }

  async connectSerialPort(instanceId: string): Promise<{ slot: number; label: string }> {
    const rec = this.records.get(instanceId);
    if (!rec?.vm || rec.status !== "running") throw new Error("Start this Browser VM first");
    if (!rec.vm.serial) throw new Error("Enable Web Serial in instance Settings and restart this Browser VM");
    const nav = navigator as Navigator & { serial?: { requestPort: () => Promise<unknown> } };
    if (!nav.serial) throw new Error("Web Serial API is not supported in this browser (use Chromium/Chrome/Edge over HTTPS)");
    const port = await nav.serial.requestPort();
    const uk = await import("unkernel/web");
    const backend = uk.webSerialBackend(port as Parameters<typeof uk.webSerialBackend>[0]);
    const slot = rec.vm.serial.attach(backend);
    const label =
      typeof uk.serialPortLabel === "function"
        ? uk.serialPortLabel(port as Parameters<typeof uk.serialPortLabel>[0]) || `/dev/ttyACM${slot}`
        : `/dev/ttyACM${slot}`;
    rec.serialLabels.set(slot, label);
    this.onChangeCallback();
    return { slot, label };
  }

  async disconnectSerialPort(instanceId: string, slot: number): Promise<void> {
    const rec = this.records.get(instanceId);
    if (!rec?.vm?.serial) return;
    await rec.vm.serial.detach(slot);
    rec.serialLabels.delete(slot);
    this.onChangeCallback();
  }

  async connectUsbDevice(instanceId: string): Promise<{ slot: number; label: string }> {
    const rec = this.records.get(instanceId);
    if (!rec?.vm || rec.status !== "running") throw new Error("Start this Browser VM first");
    if (!rec.vm.usb) throw new Error("Enable WebUSB in instance Settings and restart this Browser VM");
    const nav = navigator as Navigator & { usb?: { requestDevice: (opts: { filters: unknown[] }) => Promise<unknown> } };
    if (!nav.usb) throw new Error("WebUSB API is not supported in this browser (use Chromium/Chrome/Edge over HTTPS)");
    const device = await nav.usb.requestDevice({ filters: [] });
    const uk = await import("unkernel/web");
    const backend = uk.webUsbBackend(device as Parameters<typeof uk.webUsbBackend>[0]);
    const slot = await rec.vm.usb.attach(backend);
    const label =
      typeof uk.usbDeviceLabel === "function"
        ? uk.usbDeviceLabel(device as Parameters<typeof uk.usbDeviceLabel>[0]) || `USB Slot ${slot + 1}`
        : `USB Slot ${slot + 1}`;
    rec.usbLabels.set(slot, label);
    this.onChangeCallback();
    return { slot, label };
  }

  async disconnectUsbDevice(instanceId: string, slot: number): Promise<void> {
    const rec = this.records.get(instanceId);
    if (!rec?.vm?.usb) return;
    await rec.vm.usb.detach(slot);
    rec.usbLabels.delete(slot);
    this.onChangeCallback();
  }

  async connectBluetoothDevice(instanceId: string): Promise<{ name: string }> {
    const rec = this.records.get(instanceId);
    if (!rec?.vm || rec.status !== "running") throw new Error("Start this Browser VM first");
    if (!rec.vm.bluetooth) throw new Error("Enable Web Bluetooth in instance Settings and restart this Browser VM");
    const uk = await import("unkernel/web");
    if (!uk.webBluetoothAvailable()) {
      throw new Error("Web Bluetooth API is not available in this browser (use Chromium/Chrome over HTTPS)");
    }
    if (!rec.btCentral) {
      rec.btCentral = new uk.WebBluetoothCentral();
      await rec.btCentral.init().catch(() => {});
    }
    if (!rec.vm.bluetooth.controller) {
      const ctrl = new uk.VirtualLeController({ central: rec.btCentral });
      await rec.vm.bluetooth.attach(ctrl);
    }
    const dev = await rec.btCentral.requestDevice();
    this.onChangeCallback();
    return { name: dev.name || dev.id || "BLE Device" };
  }

  async disconnectBluetooth(instanceId: string): Promise<void> {
    const rec = this.records.get(instanceId);
    if (!rec?.vm?.bluetooth) return;
    await rec.vm.bluetooth.detach();
    rec.btCentral = null;
    this.onChangeCallback();
  }

  async start(inst: InstanceView, opts?: { restoreBytes?: Uint8Array }): Promise<void> {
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
      serialEnabled: Boolean(inst.browserSerial),
      usbEnabled: Boolean(inst.browserUsb),
      bluetoothEnabled: Boolean(inst.browserBluetooth),
      serialLabels: new Map(),
      usbLabels: new Map(),
      btCentral: null,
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

        // If this instance was created from a Custom Template, fetch its gzipped kwsparse golden disk
        // so first boot in OPFS/IDB starts with all pre-installed tools from the template!
        let diskTemplate: Uint8Array | "bundled" = "bundled";
        if (inst.templateId && !opts?.restoreBytes) {
          try {
            const tplRes = await fetch(api.templateDiskUrl(inst.templateId), { credentials: "same-origin" });
            if (tplRes.ok) {
              diskTemplate = new Uint8Array(await tplRes.arrayBuffer());
            }
          } catch {
            this.onNotifyCallback?.("Could not load custom template disk — booting base image instead", "info");
          }
        }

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

        // Prepare RAM-backed /work hydrated from Cloudron /app/data/.../work before createKernel
        // so both fresh boot and live snapshot restore mount /work seamlessly.
        const workFs = new uk.MemoryFs();
        await this.pullWorkFromServer(inst.id, workFs).catch(() => {});
        rec.workFs = workFs;
        rec.workUnsub = workFs.onChange(() => {
          rec.workDirty = true;
          this.scheduleWorkSync(inst.id);
        });

        const decodedRestore = opts?.restoreBytes ? uk.decodeSnapshot(opts.restoreBytes) : undefined;
        const restoreTtys = decodedRestore?.ttys ? [...decodedRestore.ttys] : [];

        const enableGpu = Boolean(inst.browserGpu);
        const hasWebGpu = typeof navigator !== "undefined" && "gpu" in navigator;
        const memoryFallbackMiB = buildMemoryFallback(inst.memoryMiB);
        const requestedCpus = Math.max(1, Math.min(4, inst.cpus || 2));
        const compiledKernel = await this.getCompiledKernel(uk, kernelUrl, requestedCpus > 1);

        const enableWayland = Boolean(inst.desktop && inst.desktopBackend === "wayland");
        const vm = await uk.createKernel({
          worker: true,
          kernel: compiledKernel,
          ...(decodedRestore
            ? { restore: decodedRestore, transferRestore: true, mounts: { "/work": { fs: workFs, inodes: "path" } } }
            : {}),
          ...(inst.distro !== "base" ? { distro: distroUrl } : {}),
          disks: [
            {
              kind: "data",
              template: diskTemplate,
              name: `kernbox-${inst.id}`,
              backend: useOpfs ? "opfs" : "idb",
              mode: "persistent"
            }
          ],
          memoryMiB: inst.memoryMiB,
          ...(memoryFallbackMiB.length > 0 ? { memoryFallbackMiB } : {}),
          cpus: requestedCpus,
          ...(inst.swapMode === "zram" ? { zram: true } : inst.swapMode === "zswap" ? { zswap: true } : {}),
          jit: true,
          shm: enableWayland,
          display: inst.desktop && !enableWayland ? parseDesktopSize(inst.desktopSize) : false,
          ...(inst.browserSerial ? { serial: true } : {}),
          ...(inst.browserUsb ? { usb: true } : {}),
          ...(inst.browserBluetooth ? { bluetooth: true } : {}),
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

        if (!decodedRestore) {
          await vm.mount("/work", workFs, { inodes: "path" });
        }

        rec.vm = vm;
        const startup = !decodedRestore ? inst.startupCommand?.trim() : "";
        rec.pendingWaylandFoot = enableWayland && startup === "wland foot";
        rec.status = "running";
        if (startup && !rec.pendingWaylandFoot) {
          await this.runCommandInNewTab(inst, "⚡ Startup", `cd /work || exit 1\n${startup}`);
        }

        // Re-attach surviving detachable PTYs from a restored browser snapshot
        if (restoreTtys.length > 0) {
          for (const ttySnap of restoreTtys) {
            try {
              const pty = await vm.attach(ttySnap, {
                cols: ttySnap.cols || 100,
                rows: ttySnap.rows || 30,
                replay: true
              });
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
            } catch {
              // ignore stale tty
            }
          }
        }

        // Spawn initial shell automatically if no restored shell was attached
        if (rec.terminals.size === 0) {
          await this.spawnTerminal(inst, 100, 30);
        } else {
          this.onChangeCallback();
        }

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
        ? await rec.vm.spawn("/bin/sh", [], { cols, rows, term: "xterm-256color", detachable: true, detachTimeout: 120_000 })
        : await rec.vm.spawn(undefined, undefined, { cols, rows, term: "xterm-256color", detachable: true, detachTimeout: 120_000 });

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

  async startPendingWaylandFoot(inst: InstanceView): Promise<void> {
    const rec = this.records.get(inst.id);
    if (!rec || inst.startupCommand?.trim() !== "wland foot") return;
    const previous = rec.waylandFootTab;
    if (!rec.pendingWaylandFoot && !previous?.closed) return;
    rec.pendingWaylandFoot = false;
    rec.waylandFootTab = undefined;
    if (previous) rec.terminals.delete(previous.id);
    try {
      rec.waylandFootTab = await this.runCommandInNewTab(inst, "⚡ Startup", "cd /work && exec wland foot");
    } catch (err) {
      rec.pendingWaylandFoot = true;
      throw err;
    }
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
    await this.deleteLocalSnapshot(instanceId).catch(() => {});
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
    rec.serialLabels.clear();
    rec.usbLabels.clear();
    rec.btCentral = null;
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
