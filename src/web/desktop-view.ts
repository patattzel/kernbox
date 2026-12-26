import type { InstanceView } from "./api";
import type { BrowserVmManager } from "./browser-vm";
import {
  DESKTOP_KEYBOARD_LAYOUTS,
  detectKeyboardLayout,
  domButtonToLinuxBtn,
  domCodeToLinuxKey,
  isValidKeyboardLayout,
  xkbArgsForLayout,
  type DesktopKeyboardLayout
} from "./desktop-keys";

export interface DesktopViewCallbacks {
  onInstallDesktop: (inst: InstanceView, layout: DesktopKeyboardLayout) => void;
  onStartDesktop: (inst: InstanceView) => void;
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
 * Renders an interactive HTML5 `<canvas>` desktop view for both:
 *  - Browser-Compute VMs (60 FPS local SharedArrayBuffer `vm.frame()` + direct `vm.evdev`)
 *  - Server-Compute VMs (compressed WebSocket `/ws/instances/:id/display` stream + JSON evdev input)
 * Includes automatic keyboard layout detection (`setxkbmap`) and bidirectional X11 clipboard (`xclip`).
 */
export class DesktopViewController {
  private readonly hostEl: HTMLElement;
  private readonly browserVms: BrowserVmManager;
  private readonly callbacks: DesktopViewCallbacks;
  private activeInstanceId: string | null = null;
  private activeMode: "server" | "browser" | null = null;
  private activeDistro: "alpine" | "debian" | "base" = "alpine";
  private canvas: HTMLCanvasElement | null = null;
  private wrapEl: HTMLElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private wrapObserver: ResizeObserver | null = null;
  private statusEl: HTMLElement | null = null;
  private idleEl: HTMLElement | null = null;
  private kbdSelect: HTMLSelectElement | null = null;
  private pasteCleanup: (() => void) | null = null;
  private fullscreenCleanup: (() => void) | null = null;
  private ws: WebSocket | null = null;
  private rafId: number | null = null;
  private frameCount = 0;
  private lastFpsAt = 0;
  private currentFps = 0;
  private fbWidth = 0;
  private fbHeight = 0;
  private isActiveFb = false;
  private decoding = false;
  private layoutApplied = false;
  private currentLayout: DesktopKeyboardLayout = "us";

  constructor(hostEl: HTMLElement, browserVms: BrowserVmManager, callbacks: DesktopViewCallbacks) {
    this.hostEl = hostEl;
    this.browserVms = browserVms;
    this.callbacks = callbacks;
  }

  mount(inst: InstanceView): void {
    const same = this.activeInstanceId === inst.id && this.activeMode === inst.computeMode && this.canvas !== null;
    if (same) return;

    this.unmount();
    this.activeInstanceId = inst.id;
    this.activeMode = inst.computeMode;
    this.activeDistro = inst.distro;
    this.isActiveFb = false;
    this.layoutApplied = false;
    this.fbWidth = 0;
    this.fbHeight = 0;
    this.frameCount = 0;
    this.currentFps = 0;
    this.lastFpsAt = performance.now();

    const modeBadge =
      inst.computeMode === "browser"
        ? `<span class="flag-chip teal">💻 Local 60 FPS</span>${inst.browserGpu ? `<span class="flag-chip accent" title="WebGL2 / Vulkan / VA-API GPU enabled">⚡ GPU</span>` : ""}`
        : `<span class="flag-chip accent">☁️ Server Stream</span>`;

    const audioBtnHtml =
      inst.computeMode === "browser" && inst.browserAudio
        ? `<button type="button" class="btn btn-sm" id="desktop-btn-audio" title="Toggle / resume guest Web Audio">🔊 Audio</button>`
        : "";

    const isBase = inst.distro === "base";
    const layoutOptionsHtml = DESKTOP_KEYBOARD_LAYOUTS.map(
      (l) => `<option value="${l.id}" ${l.id === this.currentLayout ? "selected" : ""}>${l.label}</option>`
    ).join("");

    this.hostEl.innerHTML = `
      <div class="desktop-toolbar">
        <div class="desktop-toolbar-left">
          ${modeBadge}
          <span class="desktop-meta" id="desktop-status-text">Waiting for /dev/fb0 (${inst.desktopSize})…</span>
        </div>
        <div class="desktop-toolbar-actions">
          ${audioBtnHtml}
          ${
            !isBase
              ? `<select id="desktop-kbd-select" class="input" style="width:auto;padding:3px 7px;font-size:11.5px;height:26px;" title="Desktop keyboard layout (auto-detected)">${layoutOptionsHtml}</select>
                 <button type="button" class="btn btn-sm" id="desktop-btn-paste" title="Paste browser clipboard into desktop (⌘V)">📋 Paste</button>
                 <button type="button" class="btn btn-sm" id="desktop-btn-copy" title="Copy desktop selection/clipboard to browser">📄 Copy</button>
                 <button type="button" class="btn btn-sm" id="desktop-btn-start" title="Launch Xorg desktop on /dev/fb0">▶ Xorg</button>`
              : ""
          }
          <button type="button" class="btn btn-sm" id="desktop-btn-release" title="Release stuck modifier keys">Keys</button>
          <button type="button" class="btn btn-sm" id="desktop-btn-fullscreen" title="Fullscreen desktop">⛶</button>
        </div>
      </div>
      <div class="desktop-canvas-wrap" id="desktop-canvas-wrap">
        <button type="button" class="btn btn-sm desktop-fs-exit" id="desktop-btn-fs-exit" title="Exit fullscreen (Esc)">✕ Exit Fullscreen</button>
        <canvas id="desktop-canvas" class="desktop-canvas" tabindex="0" width="1024" height="640"></canvas>
        <div class="desktop-idle-overlay" id="desktop-idle-overlay">
          <div class="desktop-idle-card">
            <div style="font-size:28px;margin-bottom:6px;">🖥️</div>
            <h3 style="margin:0 0 6px;">Linux Framebuffer Ready (<code>/dev/fb0</code>)</h3>
            <p style="margin:0 0 14px;color:var(--text-secondary);font-size:13px;line-height:1.5;">
              ${
                isBase
                  ? `Base BusyBox has no package manager (<code>apk</code>/<code>apt</code>) for installing Xorg. Create an <strong>Alpine</strong> or <strong>Debian</strong> instance for a 1-click desktop, or draw directly to <code>/dev/fb0</code> from your own binary.`
                  : `No graphical session is currently drawing to <code>/dev/fb0</code> (${inst.desktopSize}). Install a lightweight <strong>Xorg + Openbox</strong> desktop in one click, or run any GUI / SDL / framebuffer app from your shell.`
              }
            </p>
            <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">
              ${
                !isBase
                  ? `<button type="button" class="btn btn-primary" id="desktop-btn-install">🚀 Install &amp; Start Desktop (${inst.distro})</button>
                     <button type="button" class="btn" id="desktop-btn-launch-existing">▶ Start Existing Desktop</button>`
                  : ""
              }
              <button type="button" class="btn btn-ghost" id="desktop-btn-shell">Open Shell</button>
            </div>
            <div style="margin-top:12px;font-size:11.5px;color:var(--text-muted);">
              ${
                inst.computeMode === "browser"
                  ? "Running locally on your device CPU & RAM — 0% Cloudron server load."
                  : "Streaming async dirty-rect framebuffer updates over WebSocket from Cloudron."
              }
            </div>
          </div>
        </div>
      </div>
    `;

    this.wrapEl = this.hostEl.querySelector("#desktop-canvas-wrap") as HTMLElement;
    this.canvas = this.hostEl.querySelector("#desktop-canvas") as HTMLCanvasElement;
    this.ctx = this.canvas.getContext("2d");
    this.statusEl = this.hostEl.querySelector("#desktop-status-text");
    this.idleEl = this.hostEl.querySelector("#desktop-idle-overlay");
    this.kbdSelect = this.hostEl.querySelector("#desktop-kbd-select") as HTMLSelectElement | null;

    const audioBtn = this.hostEl.querySelector("#desktop-btn-audio") as HTMLButtonElement | null;
    const syncAudioBtn = () => {
      if (!audioBtn) return;
      const info = this.browserVms.getAudioInfo(inst.id);
      if (info.state === "waiting") {
        audioBtn.textContent = "🔊 Enable Audio";
        audioBtn.classList.add("btn-primary");
      } else if (info.muted) {
        audioBtn.textContent = "🔇 Muted";
        audioBtn.classList.remove("btn-primary");
      } else {
        audioBtn.textContent = info.playing ? "🔊 Playing" : "🔊 Audio";
        audioBtn.classList.remove("btn-primary");
      }
    };
    audioBtn?.addEventListener("click", () => {
      const info = this.browserVms.getAudioInfo(inst.id);
      if (info.state === "waiting") {
        this.browserVms.resumeAudio(inst.id);
      } else {
        this.browserVms.toggleAudioMute(inst.id);
      }
      syncAudioBtn();
      this.canvas?.focus();
    });
    syncAudioBtn();

    this.wrapObserver = new ResizeObserver(() => this.fitCanvasSize());
    this.wrapObserver.observe(this.wrapEl);

    // Detect keyboard layout asynchronously and apply once Xorg/fb0 is active
    void detectKeyboardLayout().then((detected) => {
      if (this.activeInstanceId !== inst.id) return;
      this.currentLayout = detected;
      if (this.kbdSelect) this.kbdSelect.value = detected;
      if (this.isActiveFb && !this.layoutApplied && !isBase) {
        this.layoutApplied = true;
        this.applyKeyboardLayout(detected, false);
      }
    });

    this.kbdSelect?.addEventListener("change", () => {
      const val = this.kbdSelect?.value;
      if (!isValidKeyboardLayout(val)) return;
      this.currentLayout = val;
      try {
        localStorage.setItem("kernbox:kbdLayout", val);
      } catch {
        // ignore
      }
      this.layoutApplied = true;
      this.applyKeyboardLayout(val, true);
      this.canvas?.focus();
    });

    this.hostEl.querySelector("#desktop-btn-paste")?.addEventListener("click", () => {
      void this.pasteHostToDesktop();
    });
    this.hostEl.querySelector("#desktop-btn-copy")?.addEventListener("click", () => {
      void this.copyDesktopToHost();
    });
    this.hostEl.querySelector("#desktop-btn-install")?.addEventListener("click", () => {
      this.callbacks.onInstallDesktop(inst, this.currentLayout);
    });
    this.hostEl.querySelector("#desktop-btn-start")?.addEventListener("click", () => {
      this.callbacks.onStartDesktop(inst);
    });
    this.hostEl.querySelector("#desktop-btn-launch-existing")?.addEventListener("click", () => {
      this.callbacks.onStartDesktop(inst);
    });
    this.hostEl.querySelector("#desktop-btn-shell")?.addEventListener("click", () => {
      this.callbacks.onSwitchToShell();
    });
    this.hostEl.querySelector("#desktop-btn-release")?.addEventListener("click", () => {
      this.sendReleaseAll();
      this.canvas?.focus();
    });

    const fsBtn = this.hostEl.querySelector("#desktop-btn-fullscreen") as HTMLButtonElement | null;
    const fsExitBtn = this.hostEl.querySelector("#desktop-btn-fs-exit") as HTMLButtonElement | null;
    const getFsElement = (): Element | null =>
      document.fullscreenElement ??
      (document as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement ??
      null;
    const exitFs = (): void => {
      const doc = document as Document & { webkitExitFullscreen?: () => Promise<void> | void };
      if (typeof document.exitFullscreen === "function") {
        void document.exitFullscreen().catch(() => {});
      } else if (typeof doc.webkitExitFullscreen === "function") {
        void Promise.resolve(doc.webkitExitFullscreen()).catch(() => {});
      }
    };
    const toggleFullscreen = (): void => {
      const wrap = this.wrapEl as (HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void }) | null;
      if (!wrap) return;
      this.sendReleaseAll();
      if (getFsElement()) {
        exitFs();
      } else if (typeof wrap.requestFullscreen === "function") {
        void wrap.requestFullscreen().catch(() => {});
      } else if (typeof wrap.webkitRequestFullscreen === "function") {
        void Promise.resolve(wrap.webkitRequestFullscreen()).catch(() => {});
      }
      this.canvas?.focus();
    };
    const onFullscreenChange = (): void => {
      const active = getFsElement() === this.wrapEl;
      if (this.wrapEl) {
        this.wrapEl.classList.toggle("is-fullscreen", active);
      }
      if (fsBtn) {
        fsBtn.textContent = active ? "⤢" : "⛶";
        fsBtn.title = active ? "Exit fullscreen" : "Fullscreen desktop";
      }
      this.sendReleaseAll();
      this.fitCanvasSize();
      requestAnimationFrame(() => this.fitCanvasSize());
      this.canvas?.focus();
    };
    fsBtn?.addEventListener("click", toggleFullscreen);
    fsExitBtn?.addEventListener("click", () => {
      this.sendReleaseAll();
      exitFs();
      this.canvas?.focus();
    });
    document.addEventListener("fullscreenchange", onFullscreenChange);
    document.addEventListener("webkitfullscreenchange", onFullscreenChange);
    this.fullscreenCleanup = () => {
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      document.removeEventListener("webkitfullscreenchange", onFullscreenChange);
    };

    this.bindInputListeners(this.canvas);

    if (inst.computeMode === "browser") {
      this.startLocalLoop(inst.id, syncAudioBtn);
    } else {
      this.connectServerDisplayWs(inst.id);
    }
  }

  unmount(): void {
    // The framebuffer and Wayland controllers share one host. Only its owner may clear it.
    if (!this.activeInstanceId) return;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.wrapObserver) {
      this.wrapObserver.disconnect();
      this.wrapObserver = null;
    }
    if (this.pasteCleanup) {
      this.pasteCleanup();
      this.pasteCleanup = null;
    }
    if (this.fullscreenCleanup) {
      this.fullscreenCleanup();
      this.fullscreenCleanup = null;
    }
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.onmessage = null;
      this.ws.onerror = null;
      this.ws.close();
      this.ws = null;
    }
    if (this.activeInstanceId && this.activeMode === "browser") {
      try {
        this.browserVms.getEvdev(this.activeInstanceId)?.releaseAll();
      } catch {
        // ignore
      }
    }
    this.activeInstanceId = null;
    this.activeMode = null;
    this.wrapEl = null;
    this.canvas = null;
    this.ctx = null;
    this.statusEl = null;
    this.idleEl = null;
    this.kbdSelect = null;
    this.hostEl.innerHTML = "";
  }

  private setFbVisible(active: boolean): void {
    const becameActive = active && !this.isActiveFb;
    this.isActiveFb = active;
    if (this.idleEl) {
      this.idleEl.style.display = active ? "none" : "flex";
    }
    if (this.canvas) {
      this.canvas.style.opacity = active ? "1" : "0.15";
    }
    if (becameActive && !this.layoutApplied && this.activeDistro !== "base") {
      this.layoutApplied = true;
      window.setTimeout(() => {
        if (this.isActiveFb) this.applyKeyboardLayout(this.currentLayout, false);
      }, 600);
    }
  }

  private updateStatusText(): void {
    if (!this.statusEl) return;
    if (!this.isActiveFb) {
      this.statusEl.textContent = "Waiting for /dev/fb0…";
      return;
    }
    this.statusEl.textContent = `${this.fbWidth}×${this.fbHeight}${this.currentFps > 0 ? ` · ${this.currentFps} fps` : ""}`;
  }

  private fitCanvasSize(): void {
    if (!this.canvas || !this.wrapEl) return;
    const fw = this.fbWidth || this.canvas.width || 1024;
    const fh = this.fbHeight || this.canvas.height || 640;
    const inFullscreen = this.wrapEl.classList.contains("is-fullscreen");
    const pad = inFullscreen ? 0 : 16;
    const availW = Math.max(160, this.wrapEl.clientWidth - pad);
    const availH = Math.max(120, this.wrapEl.clientHeight - pad);
    const scale = Math.min(availW / fw, availH / fh);
    this.canvas.style.width = `${Math.max(1, Math.floor(fw * scale))}px`;
    this.canvas.style.height = `${Math.max(1, Math.floor(fh * scale))}px`;
  }

  private recordDrawnFrame(): void {
    this.setFbVisible(true);
    this.frameCount += 1;
    const now = performance.now();
    if (now - this.lastFpsAt >= 1000) {
      this.currentFps = Math.round((this.frameCount * 1000) / (now - this.lastFpsAt));
      this.frameCount = 0;
      this.lastFpsAt = now;
      this.updateStatusText();
    } else if (this.currentFps === 0) {
      this.updateStatusText();
    }
  }

  private drawRgba(width: number, height: number, rgba: Uint8ClampedArray): void {
    if (!this.canvas || !this.ctx) return;
    const sizeChanged = this.canvas.width !== width || this.canvas.height !== height || this.fbWidth !== width || this.fbHeight !== height;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.fbWidth = width;
    this.fbHeight = height;
    if (sizeChanged) {
      this.fitCanvasSize();
    }
    const expected = width * height * 4;
    if (rgba.byteLength < expected) return;
    const imgData = new ImageData(
      rgba.byteLength === expected ? (rgba as Uint8ClampedArray<ArrayBuffer>) : new Uint8ClampedArray(rgba.subarray(0, expected)),
      width,
      height
    );
    this.ctx.putImageData(imgData, 0, 0);
    this.recordDrawnFrame();
  }

  private drawRgbaRect(fbW: number, fbH: number, x: number, y: number, w: number, h: number, rgba: Uint8ClampedArray): void {
    if (!this.canvas || !this.ctx || w <= 0 || h <= 0) return;
    const sizeChanged = this.canvas.width !== fbW || this.canvas.height !== fbH || this.fbWidth !== fbW || this.fbHeight !== fbH;
    if (this.canvas.width !== fbW || this.canvas.height !== fbH) {
      this.canvas.width = fbW;
      this.canvas.height = fbH;
    }
    this.fbWidth = fbW;
    this.fbHeight = fbH;
    if (sizeChanged) {
      this.fitCanvasSize();
    }
    const expected = w * h * 4;
    if (rgba.byteLength < expected) return;
    const imgData = new ImageData(
      rgba.byteLength === expected ? (rgba as Uint8ClampedArray<ArrayBuffer>) : new Uint8ClampedArray(rgba.subarray(0, expected)),
      w,
      h
    );
    this.ctx.putImageData(imgData, x, y);
    this.recordDrawnFrame();
  }

  private startLocalLoop(instanceId: string, syncAudioBtn?: () => void): void {
    let audioPollTick = 0;
    let gpuForce = true;
    const tick = () => {
      if (this.activeInstanceId !== instanceId || this.activeMode !== "browser") return;
      if (syncAudioBtn && ++audioPollTick % 30 === 0) {
        syncAudioBtn();
      }
      if (this.ctx && this.canvas) {
        const mode = this.browserVms.getDisplayMode(instanceId);
        if (mode && (this.canvas.width !== mode.width || this.canvas.height !== mode.height)) {
          this.canvas.width = mode.width;
          this.canvas.height = mode.height;
          this.fbWidth = mode.width;
          this.fbHeight = mode.height;
          this.fitCanvasSize();
          gpuForce = true;
        }
        const gpuDrawn = this.browserVms.drawGpuFrame(instanceId, this.ctx, gpuForce);
        if (gpuDrawn !== null) {
          if (gpuDrawn) gpuForce = false;
          if (mode && (this.fbWidth !== mode.width || this.fbHeight !== mode.height)) {
            this.fbWidth = mode.width;
            this.fbHeight = mode.height;
            this.fitCanvasSize();
          }
          if (gpuDrawn || !this.isActiveFb) {
            this.recordDrawnFrame();
          }
          this.rafId = requestAnimationFrame(tick);
          return;
        }
        gpuForce = true;
      }
      const frame = this.browserVms.getFrame(instanceId);
      if (frame && frame.width > 0 && frame.height > 0) {
        this.drawRgba(frame.width, frame.height, frame.data);
      } else if (this.isActiveFb) {
        this.setFbVisible(false);
        this.updateStatusText();
      }
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private connectServerDisplayWs(instanceId: string): void {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${proto}//${window.location.host}/ws/instances/${encodeURIComponent(instanceId)}/display`;
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      if (typeof ev.data === "string") {
        try {
          const msg = JSON.parse(ev.data) as {
            type?: string;
            ok?: boolean;
            layout?: string;
            text?: string;
            length?: number;
            error?: string;
          };
          if (msg.type === "layoutResult") {
            if (!msg.ok && msg.error) {
              this.callbacks.onNotify(`Keyboard layout: ${msg.error}`, "error");
            }
          } else if (msg.type === "clipboardSetResult") {
            if (msg.ok) {
              this.callbacks.onNotify(`Pasted ${msg.length ?? 0} chars to desktop`, "success");
            } else {
              this.callbacks.onNotify(msg.error || "Failed to paste to desktop", "error");
            }
          } else if (msg.type === "clipboardData") {
            if (!msg.ok) {
              this.callbacks.onNotify(msg.error || "Failed to read desktop clipboard", "error");
            } else if (!msg.text) {
              this.callbacks.onNotify("Desktop clipboard is empty", "info");
            } else {
              void this.writeToBrowserClipboard(msg.text);
            }
          }
        } catch {
          // ignore
        }
        return;
      }

      if (!(ev.data instanceof ArrayBuffer)) return;
      const buf = new Uint8Array(ev.data);
      if (buf.byteLength < 5) return;
      const kind = buf[0];
      if (kind === 0x02) {
        this.setFbVisible(false);
        this.updateStatusText();
        return;
      }
      if (kind === 0x01 && !this.decoding) {
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const w = dv.getUint16(1, true);
        const h = dv.getUint16(3, true);
        const compressed = buf.subarray(5);
        this.decoding = true;
        void inflateRaw(compressed)
          .then((raw) => {
            if (this.ws === ws) {
              this.drawRgba(w, h, new Uint8ClampedArray(raw.buffer, raw.byteOffset, raw.byteLength));
            }
          })
          .catch(() => {})
          .finally(() => {
            this.decoding = false;
          });
      } else if (kind === 0x03 && buf.byteLength >= 13 && !this.decoding) {
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const fbW = dv.getUint16(1, true);
        const fbH = dv.getUint16(3, true);
        const x = dv.getUint16(5, true);
        const y = dv.getUint16(7, true);
        const w = dv.getUint16(9, true);
        const h = dv.getUint16(11, true);
        const compressed = buf.subarray(13);
        this.decoding = true;
        void inflateRaw(compressed)
          .then((raw) => {
            if (this.ws === ws) {
              this.drawRgbaRect(fbW, fbH, x, y, w, h, new Uint8ClampedArray(raw.buffer, raw.byteOffset, raw.byteLength));
            }
          })
          .catch(() => {})
          .finally(() => {
            this.decoding = false;
          });
      }
    };

    ws.onclose = () => {
      if (this.ws === ws && this.statusEl) {
        this.statusEl.textContent = "Display disconnected";
      }
    };
  }

  private applyKeyboardLayout(layout: DesktopKeyboardLayout, notifyUser: boolean): void {
    const label = DESKTOP_KEYBOARD_LAYOUTS.find((l) => l.id === layout)?.label || layout;
    if (this.activeMode === "browser" && this.activeInstanceId) {
      const id = this.activeInstanceId;
      void this.browserVms
        .exec(id, "setxkbmap", xkbArgsForLayout(layout), { env: { DISPLAY: ":0" } })
        .then((res) => {
          if (notifyUser) {
            this.callbacks.onNotify(
              res.exitCode === 0 ? `Keyboard layout set to ${label}` : "Install setxkbmap in guest to switch layouts",
              res.exitCode === 0 ? "success" : "error"
            );
          }
        })
        .catch(() => {});
    } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "setLayout", layout }));
      if (notifyUser) {
        this.callbacks.onNotify(`Keyboard layout → ${label}`, "info");
      }
    }
  }

  private async sendClipboardTextToDesktop(text: string, paste: boolean): Promise<void> {
    if (!text) return;
    this.sendReleaseAll();
    if (this.activeMode === "browser" && this.activeInstanceId) {
      const id = this.activeInstanceId;
      try {
        await this.browserVms.exec(
          id,
          "/bin/sh",
          ["-c", "cat > /tmp/.kb-clip && xclip -selection clipboard /tmp/.kb-clip && xclip -selection primary /tmp/.kb-clip"],
          { env: { DISPLAY: ":0" }, input: text }
        );
        const ev = this.browserVms.getEvdev(id);
        if (paste && ev) {
          ev.releaseAll();
          await new Promise((r) => setTimeout(r, 40));
          ev.key(42, true);
          await new Promise((r) => setTimeout(r, 20));
          ev.key(110, true);
          await new Promise((r) => setTimeout(r, 25));
          ev.key(110, false);
          await new Promise((r) => setTimeout(r, 20));
          ev.key(42, false);
        }
        this.callbacks.onNotify(`Pasted ${text.length} chars to desktop`, "success");
      } catch {
        this.callbacks.onNotify("xclip not installed in guest yet", "error");
      }
    } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "clipboardSet", text, paste }));
    }
    this.canvas?.focus();
  }

  private async pasteHostToDesktop(): Promise<void> {
    this.sendReleaseAll();
    let text = "";
    try {
      if (navigator.clipboard && typeof navigator.clipboard.readText === "function") {
        text = await navigator.clipboard.readText();
      }
    } catch {
      // Safari / non-focused fallback
    }
    if (!text) {
      const manual = window.prompt("Paste text to send to the Linux Desktop clipboard:");
      if (!manual) return;
      text = manual;
    }
    await this.sendClipboardTextToDesktop(text, true);
  }

  private async copyDesktopToHost(): Promise<void> {
    if (this.activeMode === "browser" && this.activeInstanceId) {
      try {
        const res = await this.browserVms.exec(
          this.activeInstanceId,
          "/bin/sh",
          ["-c", "xclip -o -selection clipboard 2>/dev/null || xclip -o -selection primary 2>/dev/null || true"],
          { env: { DISPLAY: ":0" } }
        );
        if (!res.stdout) {
          this.callbacks.onNotify("Desktop clipboard is empty", "info");
          return;
        }
        await this.writeToBrowserClipboard(res.stdout);
      } catch {
        this.callbacks.onNotify("xclip not installed in guest yet", "error");
      }
    } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "clipboardGet" }));
    }
    this.canvas?.focus();
  }

  private async writeToBrowserClipboard(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      this.callbacks.onNotify(`Copied ${text.length} chars from desktop`, "success");
    } catch {
      window.prompt("Copy text from Linux Desktop:", text);
    }
  }

  private sendKey(code: number, down: boolean): void {
    if (this.activeMode === "browser" && this.activeInstanceId) {
      this.browserVms.getEvdev(this.activeInstanceId)?.key(code, down);
    } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "key", code, down }));
    }
  }

  private sendMove(x: number, y: number): void {
    if (this.activeMode === "browser" && this.activeInstanceId) {
      this.browserVms.getEvdev(this.activeInstanceId)?.moveTo(x, y);
    } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "move", x, y }));
    }
  }

  private sendButton(code: number, down: boolean): void {
    if (this.activeMode === "browser" && this.activeInstanceId) {
      this.browserVms.getEvdev(this.activeInstanceId)?.tabletButton(code, down);
    } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "button", code, down }));
    }
  }

  private sendWheel(clicks: number): void {
    if (this.activeMode === "browser" && this.activeInstanceId) {
      this.browserVms.getEvdev(this.activeInstanceId)?.tabletWheel(clicks);
    } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "wheel", clicks }));
    }
  }

  private sendReleaseAll(): void {
    if (this.activeMode === "browser" && this.activeInstanceId) {
      this.browserVms.getEvdev(this.activeInstanceId)?.releaseAll();
    } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "releaseAll" }));
    }
  }

  private bindInputListeners(canvas: HTMLCanvasElement): void {
    // unkernel's evdev.moveTo(x, y) takes normalized [0..1] floats (multiplies by 32768 internally)
    const mapPointer = (e: PointerEvent | MouseEvent): { x: number; y: number } => {
      const rect = canvas.getBoundingClientRect();
      const nx = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0;
      const ny = rect.height > 0 ? (e.clientY - rect.top) / rect.height : 0;
      return {
        x: Math.max(0, Math.min(1, nx)),
        y: Math.max(0, Math.min(1, ny))
      };
    };

    let lastMoveSent = 0;
    canvas.addEventListener("pointermove", (e) => {
      const now = performance.now();
      if (this.activeMode === "server" && now - lastMoveSent < 16) return;
      lastMoveSent = now;
      const { x, y } = mapPointer(e);
      this.sendMove(x, y);
    });

    canvas.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      canvas.focus();
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        // ignore if unsupported
      }
      const { x, y } = mapPointer(e);
      this.sendMove(x, y);
      const btn = domButtonToLinuxBtn(e.button);
      if (btn !== null) this.sendButton(btn, true);
    });

    canvas.addEventListener("pointerup", (e) => {
      try {
        if (canvas.hasPointerCapture(e.pointerId)) {
          canvas.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignore
      }
      const { x, y } = mapPointer(e);
      this.sendMove(x, y);
      const btn = domButtonToLinuxBtn(e.button);
      if (btn !== null) this.sendButton(btn, false);
    });

    canvas.addEventListener("contextmenu", (e) => e.preventDefault());

    canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const clicks = e.deltaY < 0 ? 1 : e.deltaY > 0 ? -1 : 0;
        if (clicks !== 0) this.sendWheel(clicks);
      },
      { passive: false }
    );

    // Native browser paste event (works directly in Safari/Chrome/Firefox on Cmd+V without permission popups)
    const onPaste = (e: ClipboardEvent) => {
      if (document.activeElement !== canvas) return;
      const text = e.clipboardData?.getData("text/plain") || "";
      if (!text) return;
      e.preventDefault();
      e.stopPropagation();
      void this.sendClipboardTextToDesktop(text, true);
    };
    window.addEventListener("paste", onPaste);
    this.pasteCleanup = () => window.removeEventListener("paste", onPaste);

    canvas.addEventListener("keydown", (e) => {
      // Never leak Meta+V / Meta+C keydowns into Linux evdev (prevents stuck repeating 'v' in Safari!)
      if (e.metaKey && !e.ctrlKey && !e.altKey) {
        if (e.code === "KeyV") {
          this.sendReleaseAll();
          // Do NOT preventDefault here so Safari/Chrome/Firefox fires the native `paste` event above!
          return;
        }
        if (e.code === "KeyC") {
          this.sendReleaseAll();
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) void this.copyDesktopToHost();
          return;
        }
      }
      const code = domCodeToLinuxKey(e.code);
      if (code === null) return;
      e.preventDefault();
      e.stopPropagation();
      this.sendKey(code, true);
    });

    canvas.addEventListener("keyup", (e) => {
      if (e.code === "MetaLeft" || e.code === "MetaRight") {
        // Always release stuck keys cleanly when Meta is lifted on macOS/Safari
        this.sendReleaseAll();
        return;
      }
      if (e.metaKey && (e.code === "KeyV" || e.code === "KeyC")) return;
      const code = domCodeToLinuxKey(e.code);
      if (code === null) return;
      e.preventDefault();
      e.stopPropagation();
      this.sendKey(code, false);
    });

    canvas.addEventListener("blur", () => {
      this.sendReleaseAll();
    });
  }
}
