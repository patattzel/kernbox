import type { HandleRead, HandleSource, Link, LinkCallbacks, Wland } from "wland/client";
import type { InstanceView } from "./api";
import type { BrowserVmManager } from "./browser-vm";

// Must match src/server/wayland-bridge.ts opcodes
const WL_MSG_STREAM_DATA = 0x01;
const WL_MSG_STREAM_OPEN = 0x02;
const WL_MSG_STREAM_CLOSE = 0x03;
const WL_MSG_SHM_OPEN = 0x10;
const WL_MSG_SHM_READ = 0x11;
const WL_MSG_SHM_READ_RES = 0x12;
const WL_MSG_SHM_CLOSE = 0x13;
const WAYLAND_VSOCK_PORT = 1023;

export interface WaylandViewCallbacks {
  onInstallWaylandApps: (inst: InstanceView) => void;
  onLaunchWaylandApp: (inst: InstanceView, cmd: string) => void;
  onSwitchToShell: () => void;
  onNotify: (msg: string, kind?: "info" | "success" | "error") => void;
}

async function inflateRaw(compressed: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  void writer.write(compressed as unknown as BufferSource).then(() => writer.close());
  const out = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(out);
}

/**
 * Multiplexed WebSocket Link + HandleSource talking to Kernbox's `/ws/instances/:id/wayland`
 * bridge (`src/server/wayland-bridge.ts`) for Server-Compute VMs.
 */
export function createServerWaylandTransport(wsUrl: string, createStreamLink: typeof import("wland/client").createStreamLink, onConnection?: (connected: boolean) => void): {
  link: Link;
  buffers: HandleSource<number>;
  close: () => void;
} {
  let ws: WebSocket | null = null;
  let callbacks: LinkCallbacks | null = null;
  let disposed = false;
  // Each WS data packet carries an arbitrary fragment of a vsock stream,
  // not a compositor message. Use the same record codec as Browser Compute.
  let stream: ReturnType<typeof createStreamLink> | undefined;
  let input: ReadableStreamDefaultController<Uint8Array> | undefined;
  let activeConnId = 0;
  const endStream = () => {
    if (!stream) return;
    const previous = stream;
    stream = undefined;
    input = undefined;
    activeConnId = 0;
    previous.close();
    if (!disposed) callbacks?.onClose({ takenOver: false });
  };
  let nextReqId = 1;
  let reconnectTimer: number | null = null;
  let reconnectDelayMs = 600;

  const pendingReads = new Map<
    number,
    { resolve: (bytes: Uint8Array) => void; reject: (err: Error) => void }
  >();

  const rejectAllPending = (reason: string) => {
    for (const [, p] of pendingReads) {
      p.reject(new Error(reason));
    }
    pendingReads.clear();
  };

  const sendBin = (pkt: Uint8Array) => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(pkt);
    }
  };

  const connect = () => {
    if (disposed) return;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

    const sock = new WebSocket(wsUrl);
    sock.binaryType = "arraybuffer";
    ws = sock;

    sock.addEventListener("open", () => {
      reconnectDelayMs = 600;
      if (!disposed) onConnection?.(true);
    });

    sock.addEventListener("message", (ev) => {
      if (disposed || !(ev.data instanceof ArrayBuffer)) return;
      const bytes = new Uint8Array(ev.data);
      if (bytes.byteLength < 5) return;
      const view = new DataView(ev.data);
      const op = bytes[0];

      if (op === WL_MSG_STREAM_OPEN) {
        const connId = view.getUint32(1, false);
        if (!callbacks || connId === activeConnId) return;
        endStream();
        activeConnId = connId;
        stream = createStreamLink({
          readable: new ReadableStream<Uint8Array>({ start(controller) { input = controller; } }),
          writable: new WritableStream<Uint8Array>({
            write(bytes) {
              if (disposed || activeConnId !== connId || ws !== sock) return;
              const pkt = new Uint8Array(5 + bytes.byteLength);
              pkt[0] = WL_MSG_STREAM_DATA;
              new DataView(pkt.buffer).setUint32(1, connId, false);
              pkt.set(bytes, 5);
              sendBin(pkt);
            }
          })
        });
        stream.start({
          ...callbacks,
          onClose() {
            if (activeConnId !== connId || ws !== sock) return;
            const pkt = new Uint8Array(5);
            pkt[0] = WL_MSG_STREAM_CLOSE;
            new DataView(pkt.buffer).setUint32(1, connId, false);
            sendBin(pkt);
            endStream();
          }
        });
        return;
      }

      if (op === WL_MSG_STREAM_CLOSE) {
        if (view.getUint32(1, false) === activeConnId) endStream();
        return;
      }

      if (op === WL_MSG_STREAM_DATA) {
        if (view.getUint32(1, false) === activeConnId && bytes.length > 5) input?.enqueue(bytes.subarray(5));
        return;
      }

      if (op === WL_MSG_SHM_READ_RES && bytes.byteLength >= 7) {
        const reqId = view.getUint32(1, false);
        const ok = bytes[5] === 1;
        const compressed = bytes[6] === 1;
        const pending = pendingReads.get(reqId);
        if (!pending) return;
        pendingReads.delete(reqId);
        if (!ok) {
          pending.reject(new Error("Remote kwshm read failed"));
          return;
        }
        const raw = bytes.subarray(7);
        if (compressed) {
          void inflateRaw(raw)
            .then((out) => pending.resolve(out))
            .catch((err) => pending.reject(err instanceof Error ? err : new Error(String(err))));
        } else {
          pending.resolve(raw);
        }
      }
    });

    sock.addEventListener("close", () => {
      if (ws === sock) ws = null;
      endStream();
      rejectAllPending("Wayland WebSocket closed");
      if (!disposed) {
        onConnection?.(false);
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = null;
          connect();
        }, reconnectDelayMs);
        reconnectDelayMs = Math.min(5000, Math.round(reconnectDelayMs * 1.5));
      }
    });

    sock.addEventListener("error", () => {
      callbacks?.onError("Wayland bridge connection error");
    });
  };

  const link: Link = {
    start(cbs) {
      callbacks = cbs;
      connect();
    },
    send(bytes) {
      stream?.send(bytes);
    },
    get bufferedAmount() {
      return (ws?.bufferedAmount ?? 0) + (stream?.bufferedAmount ?? 0);
    },
    close() {
      disposed = true;
      endStream();
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (ws) {
        try {
          ws.close();
        } catch {
          // ignore
        }
        ws = null;
      }
      rejectAllPending("Wayland link disposed");
    }
  };

  const readRemoteShm = (shmId: number, offset: number, length: number): Promise<Uint8Array> => {
    if (disposed || !ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("Wayland bridge not connected"));
    }
    const reqId = (nextReqId++ >>> 0) || 1;
    const pkt = new Uint8Array(17);
    const dv = new DataView(pkt.buffer);
    pkt[0] = WL_MSG_SHM_READ;
    dv.setUint32(1, reqId, false);
    dv.setUint32(5, shmId >>> 0, false);
    dv.setUint32(9, offset >>> 0, false);
    dv.setUint32(13, length >>> 0, false);
    return new Promise<Uint8Array>((resolve, reject) => {
      pendingReads.set(reqId, { resolve, reject });
      sendBin(pkt);
    });
  };

  const buffers: HandleSource<number> = {
    open(handle) {
      const id = (handle as { id?: number }).id ?? 0;
      const pkt = new Uint8Array(5);
      pkt[0] = WL_MSG_SHM_OPEN;
      new DataView(pkt.buffer).setUint32(1, id >>> 0, false);
      sendBin(pkt);
      return id;
    },
    async read(shmId, offset, dst) {
      const bytes = await readRemoteShm(shmId, offset, dst.byteLength);
      dst.set(bytes.subarray(0, dst.byteLength));
    },
    async readv(shmId, reads: readonly HandleRead[]) {
      await Promise.all(
        reads.map(async (r) => {
          const bytes = await readRemoteShm(shmId, r.offset, r.dst.byteLength);
          r.dst.set(bytes.subarray(0, r.dst.byteLength));
        })
      );
    },
    close(shmId) {
      const pkt = new Uint8Array(5);
      pkt[0] = WL_MSG_SHM_CLOSE;
      new DataView(pkt.buffer).setUint32(1, shmId >>> 0, false);
      sendBin(pkt);
    }
  };

  return {
    link,
    buffers,
    close: () => link.close?.()
  };
}

/**
 * Native multi-window Wayland desktop powered by `unkernel/wland` (`wland/client` WASM compositor).
 * Works seamlessly in BOTH:
 *  - Browser-Compute mode: direct `vm.vsock.listen(1023)` + `vm.shm.openId` (zero server round-trip)
 *  - Server-Compute mode: authenticated multiplexed WebSocket `/ws/instances/:id/wayland`
 */
export class WaylandViewController {
  private readonly hostEl: HTMLElement;
  private readonly browserVms: BrowserVmManager;
  private readonly callbacks: WaylandViewCallbacks;
  private activeInstanceId: string | null = null;
  private activeMode: "server" | "browser" | null = null;
  private wland: Wland | null = null;
  private closeTransport: (() => void) | null = null;
  private statusEl: HTMLElement | null = null;
  private idleEl: HTMLElement | null = null;
  private taskbarEl: HTMLElement | null = null;
  private stageEl: HTMLElement | null = null;
  private mountSeq = 0;
  private currentLayout = "us";
  private fullscreenCleanup: (() => void) | null = null;

  constructor(hostEl: HTMLElement, browserVms: BrowserVmManager, callbacks: WaylandViewCallbacks) {
    this.hostEl = hostEl;
    this.browserVms = browserVms;
    this.callbacks = callbacks;
  }

  mount(inst: InstanceView): void {
    const same =
      this.activeInstanceId === inst.id &&
      this.activeMode === inst.computeMode &&
      this.stageEl !== null;
    if (same) return;

    this.unmount();
    this.activeInstanceId = inst.id;
    this.fitFirstWindow = true;
    this.activeMode = inst.computeMode;
    const seq = ++this.mountSeq;

    const modeBadge =
      inst.computeMode === "browser"
        ? `<span class="flag-chip teal">🪟 Wayland · Local</span>${inst.browserGpu ? `<span class="flag-chip accent">⚡ GPU</span>` : ""}`
        : `<span class="flag-chip accent">🪟 Wayland · Server Stream</span>`;

    const isBase = inst.distro === "base" && !inst.hasCustomRootfs;

    this.hostEl.innerHTML = `
      <div class="desktop-toolbar">
        <div class="desktop-toolbar-left">
          ${modeBadge}
          <span class="desktop-meta" id="wl-relay" role="status"></span>
          <span class="desktop-meta" id="wl-status-text">Initializing wland compositor…</span>
        </div>
        <div class="desktop-toolbar-actions">
          <select id="wl-kbd-select" class="input" style="width:auto;padding:3px 7px;font-size:11.5px;height:26px;" title="Wayland XKB keyboard layout">
            <option value="us">US</option>
          </select>
          ${
            !isBase
              ? `<button type="button" class="btn btn-sm" id="wl-btn-launch-foot" title="Launch foot Wayland terminal (wland foot)">▶ foot</button>
                 <button type="button" class="btn btn-sm" id="wl-btn-launch-editor" title="Launch Mousepad GUI editor (wland mousepad)">📝 Editor</button>
                 <button type="button" class="btn btn-sm" id="wl-btn-launch-custom" title="Launch any Wayland / XWayland app via wland">🚀 Run App</button>`
              : ""
          }
          <button type="button" class="btn btn-sm" id="wl-reconnect" title="Reconnect Wayland without rebooting the VM">Reconnect</button>
          <button type="button" class="btn btn-sm" id="wl-btn-fullscreen" title="Fullscreen Wayland desktop">⛶</button>
        </div>
      </div>
      <div class="wayland-stage-wrap" id="wl-stage-wrap">
        <button type="button" class="btn btn-sm desktop-fs-exit" id="wl-btn-fs-exit" title="Exit fullscreen (Esc)">✕ Exit Fullscreen</button>
        <div class="wayland-stage" id="wl-stage" tabindex="0"></div>
        <div class="desktop-idle" id="wl-idle">
          <div class="desktop-idle-card">
            <div class="desktop-idle-title">🪟 Wayland Compositor Ready (wland)</div>
            <p class="desktop-idle-desc">
              Waiting for a Wayland app to connect on <code>vsock:1023</code>. Native windows appear seamlessly with crisp HiDPI scaling, clipboard sync, drag-and-drop &amp; multi-window taskbar.
            </p>
            <div class="desktop-idle-actions">
              ${
                !isBase
                  ? `<button type="button" class="btn btn-primary btn-sm" id="wl-btn-install">📦 Install Wayland Apps (foot + Mousepad + XWayland)</button>
                     <button type="button" class="btn btn-sm" id="wl-btn-start-foot">▶ Launch wland foot</button>`
                  : ""
              }
              <button type="button" class="btn btn-sm" id="wl-btn-shell">Open Shell</button>
            </div>
            <div class="desktop-idle-hint">
              Or run inside the Shell: <code>wland foot</code> · <code>wland mousepad</code> · <code>wland --xwayland xterm</code>
            </div>
          </div>
        </div>
      </div>
      <div class="wayland-taskbar" id="wl-taskbar">
        <span class="wayland-taskbar-empty">No open Wayland windows · Run <code>wland &lt;app&gt;</code> in the VM</span>
      </div>
    `;

    this.statusEl = this.hostEl.querySelector("#wl-status-text");
    this.idleEl = this.hostEl.querySelector("#wl-idle");
    this.taskbarEl = this.hostEl.querySelector("#wl-taskbar");
    this.stageEl = this.hostEl.querySelector("#wl-stage");
    const wrapEl = this.hostEl.querySelector<HTMLElement>("#wl-stage-wrap");
    const kbdSelect = this.hostEl.querySelector<HTMLSelectElement>("#wl-kbd-select");

    this.hostEl.querySelector("#wl-reconnect")?.addEventListener("click", () => {
      if (!window.confirm("Reconnect Wayland? Graphical apps may close. The VM and shell tabs will keep running.")) return;
      this.unmount();
      this.mount(inst);
    });
    this.hostEl.querySelector("#wl-btn-install")?.addEventListener("click", () => {
      this.callbacks.onInstallWaylandApps(inst);
    });
    this.hostEl.querySelector("#wl-btn-start-foot")?.addEventListener("click", () => {
      this.callbacks.onLaunchWaylandApp(inst, "foot");
    });
    this.hostEl.querySelector("#wl-btn-launch-foot")?.addEventListener("click", () => {
      this.callbacks.onLaunchWaylandApp(inst, "foot");
    });
    this.hostEl.querySelector("#wl-btn-launch-editor")?.addEventListener("click", () => {
      this.callbacks.onLaunchWaylandApp(inst, "mousepad");
    });
    this.hostEl.querySelector("#wl-btn-launch-custom")?.addEventListener("click", () => {
      const cmd = window.prompt("Launch Wayland / XWayland app via `wland <command>`:", "foot");
      if (cmd && cmd.trim()) {
        this.callbacks.onLaunchWaylandApp(inst, cmd.trim());
      }
    });
    this.hostEl.querySelector("#wl-btn-shell")?.addEventListener("click", () => {
      this.callbacks.onSwitchToShell();
    });

    const toggleFs = () => {
      if (!wrapEl) return;
      if (document.fullscreenElement) {
        void document.exitFullscreen().catch(() => {});
      } else {
        void wrapEl.requestFullscreen().catch(() => {});
      }
    };
    this.hostEl.querySelector("#wl-btn-fullscreen")?.addEventListener("click", toggleFs);
    this.hostEl.querySelector("#wl-btn-fs-exit")?.addEventListener("click", () => {
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    });
    const onFsChange = () => {
      wrapEl?.classList.toggle("is-fullscreen", document.fullscreenElement === wrapEl);
    };
    document.addEventListener("fullscreenchange", onFsChange);
    this.fullscreenCleanup = () => document.removeEventListener("fullscreenchange", onFsChange);

    void this.startCompositor(inst, seq, kbdSelect);
  }

  private fitFirstWindow = false;

  private async startCompositor(
    inst: InstanceView,
    seq: number,
    kbdSelect: HTMLSelectElement | null
  ): Promise<void> {
    if (!this.stageEl) return;

    try {
      const [wlandClient, keymapsMod] = await Promise.all([
        import("wland/client"),
        import("wland/keymaps")
      ]);
      if (seq !== this.mountSeq || !this.stageEl) return;

      // Populate keyboard layouts & auto-detect browser layout
      const detected = await keymapsMod.detectLayout().catch(() => null);
      if (seq !== this.mountSeq) return;
      if (detected && keymapsMod.KEYMAP_LAYOUTS[detected]) {
        this.currentLayout = detected;
      }
      if (kbdSelect) {
        const entries = Object.entries(keymapsMod.KEYMAP_LAYOUTS);
        kbdSelect.innerHTML = entries
          .map(
            ([code, label]) =>
              `<option value="${code}" ${code === this.currentLayout ? "selected" : ""}>${label} (${code})</option>`
          )
          .join("");
        kbdSelect.addEventListener("change", () => {
          const next = kbdSelect.value;
          try {
            const text = keymapsMod.layoutKeymap(next);
            this.currentLayout = next;
            this.wland?.engine.setKeymap(text);
          } catch {
            // ignore unsupported layout
          }
        });
      }

      let link: Link;
      let buffers: HandleSource<unknown> | undefined;

      if (inst.computeMode === "browser") {
        const targets = this.browserVms.getWaylandTargets(inst.id);
        if (!targets || !targets.vm.vsock) {
          this.setStatus("Start this Browser VM to connect the Wayland compositor");
          return;
        }
        const listener = targets.vm.vsock.listen(WAYLAND_VSOCK_PORT);
        const streamLink = wlandClient.createStreamLink(listener);
        link = streamLink;
        if (targets.vm.shm) {
          const shmHost = targets.vm.shm;
          buffers = {
            open: (handle) => {
              const id = "id" in handle && typeof handle.id === "number" ? handle.id : 0;
              return shmHost.openId(id);
            },
            read: async (file: unknown, offset: number, dst: Uint8Array) => {
              const f = file as { read: (off: number, len: number) => Promise<Uint8Array> };
              dst.set(await f.read(offset, dst.byteLength));
            },
            readv: async (file: unknown, reads: readonly HandleRead[]) => {
              const f = file as { read: (off: number, len: number) => Promise<Uint8Array> };
              await Promise.all(reads.map(async (r) => r.dst.set(await f.read(r.offset, r.dst.byteLength))));
            },
            close: (file: unknown) => {
              try {
                (file as { close?: () => void }).close?.();
              } catch {
                // ignore
              }
            }
          };
        }
        this.closeTransport = () => {
          try {
            streamLink.close();
          } catch {
            // ignore
          }
          try {
            listener.close?.();
          } catch {
            // ignore
          }
        };
      } else {
        const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
        const wsUrl = `${proto}//${window.location.host}/ws/instances/${encodeURIComponent(inst.id)}/wayland`;
        const relay = this.hostEl.querySelector("#wl-relay")!;
        relay.textContent = "Connecting relay…";
        const transport = createServerWaylandTransport(wsUrl, wlandClient.createStreamLink, connected => {
          relay.textContent = connected ? "Relay connected" : "Relay reconnecting…";
        });
        link = transport.link;
        buffers = transport.buffers;
        this.closeTransport = transport.close;
      }

      const initialKeymap = keymapsMod.KEYMAP_LAYOUTS[this.currentLayout]
        ? keymapsMod.layoutKeymap(this.currentLayout)
        : undefined;

      const wl = await wlandClient.createWland({
        container: this.stageEl,
        link,
        buffers,
        keymap: initialKeymap,
        clipboard: true,
        dnd: true,
        shortcuts: true,
        onWindowsChange: () => this.renderTaskbar(),
        onFocusChange: () => this.renderTaskbar(),
        onEvent: (ev) => {
          if (ev.type === "open") {
            this.setStatus("Wayland relay connected · waiting for windows…");
          } else if (ev.type === "close") {
            this.setStatus("Waiting for Wayland app (vsock:1023)…");
            this.renderTaskbar();
          } else if (ev.type === "error") {
            this.setStatus(`Wayland: ${ev.detail || "error"}`);
          }
        }
      });

      if (seq !== this.mountSeq) {
        wl.dispose();
        return;
      }

      this.wland = wl;
      this.setStatus("Wayland ready · waiting for apps (run `wland <app>`)");
      this.renderTaskbar();
      if (inst.computeMode === "browser") await this.browserVms.startPendingWaylandFoot(inst);
    } catch (err) {
      if (seq !== this.mountSeq) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.setStatus(`Wayland init failed: ${msg}`);
      this.callbacks.onNotify(`Wayland compositor error: ${msg}`, "error");
    }
  }

  private setStatus(text: string): void {
    if (this.statusEl) {
      this.statusEl.textContent = text;
    }
  }

  private renderTaskbar(): void {
    if (!this.taskbarEl) return;
    const wins = this.wland ? this.wland.windows() : [];
    if (this.fitFirstWindow && wins.length && this.stageEl?.clientWidth) {
      this.fitFirstWindow = false;
      const first = wins[0];
      if (this.stageEl.clientWidth < 600 && !first.maximized && !first.fullscreen) {
        first.setMaximized(true);
      }
    }
    if (this.idleEl) {
      this.idleEl.style.display = wins.length > 0 ? "none" : "flex";
    }
    if (wins.length > 0) {
      this.setStatus(`${wins.length} Wayland window${wins.length === 1 ? "" : "s"} active`);
    }
    if (wins.length === 0) {
      this.taskbarEl.innerHTML = `<span class="wayland-taskbar-empty">No open Wayland windows · Run <code>wland &lt;app&gt;</code> in the VM</span>`;
      return;
    }
    this.taskbarEl.innerHTML = "";
    for (const w of wins) {
      const chip = document.createElement("div");
      chip.className = `wayland-win-chip${w.focused ? " active" : ""}${w.minimized ? " minimized" : ""}`;

      const focusBtn = document.createElement("button");
      focusBtn.type = "button";
      focusBtn.className = "wayland-win-title";
      focusBtn.textContent = w.title || w.appId || "Wayland Window";
      focusBtn.title = w.title || w.appId || "Wayland Window";
      focusBtn.addEventListener("click", () => {
        if (w.minimized) {
          w.restore();
        }
        w.raise();
      });

      const minBtn = document.createElement("button");
      minBtn.type = "button";
      minBtn.className = "wayland-win-act";
      minBtn.textContent = w.minimized ? "▢" : "—";
      minBtn.title = w.minimized ? "Restore" : "Minimize";
      minBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (w.minimized) w.restore();
        else w.minimize();
      });

      const maxBtn = document.createElement("button");
      maxBtn.type = "button";
      maxBtn.className = "wayland-win-act";
      maxBtn.textContent = w.maximized ? "❐" : "☐";
      maxBtn.title = w.maximized ? "Unmaximize" : "Maximize";
      maxBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        w.setMaximized(!w.maximized);
      });

      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "wayland-win-act danger";
      closeBtn.textContent = "✕";
      closeBtn.title = "Close window";
      closeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        w.close();
      });

      chip.append(focusBtn, minBtn, maxBtn, closeBtn);
      this.taskbarEl.appendChild(chip);
    }
  }

  unmount(): void {
    // The framebuffer and Wayland controllers share one host. Only its owner may clear it.
    if (!this.activeInstanceId) return;
    this.mountSeq++;
    this.fullscreenCleanup?.();
    this.fullscreenCleanup = null;
    if (this.wland) {
      try {
        this.wland.dispose();
      } catch {
        // ignore
      }
      this.wland = null;
    }
    if (this.closeTransport) {
      try {
        this.closeTransport();
      } catch {
        // ignore
      }
      this.closeTransport = null;
    }
    this.activeInstanceId = null;
    this.activeMode = null;
    this.statusEl = null;
    this.idleEl = null;
    this.taskbarEl = null;
    this.stageEl = null;
    this.hostEl.innerHTML = "";
  }
}
