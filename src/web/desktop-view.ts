import type { InstanceView } from "./api";
import type { BrowserVmManager } from "./browser-vm";
import { domButtonToLinuxBtn, domCodeToLinuxKey } from "./desktop-keys";

export interface DesktopViewCallbacks {
  onInstallDesktop: (inst: InstanceView) => void;
  onStartDesktop: (inst: InstanceView) => void;
  onSwitchToShell: () => void;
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
 */
export class DesktopViewController {
  private readonly hostEl: HTMLElement;
  private readonly browserVms: BrowserVmManager;
  private readonly callbacks: DesktopViewCallbacks;
  private activeInstanceId: string | null = null;
  private activeMode: "server" | "browser" | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private wrapEl: HTMLElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private wrapObserver: ResizeObserver | null = null;
  private statusEl: HTMLElement | null = null;
  private idleEl: HTMLElement | null = null;
  private ws: WebSocket | null = null;
  private rafId: number | null = null;
  private frameCount = 0;
  private lastFpsAt = 0;
  private currentFps = 0;
  private fbWidth = 0;
  private fbHeight = 0;
  private isActiveFb = false;
  private decoding = false;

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
    this.isActiveFb = false;
    this.fbWidth = 0;
    this.fbHeight = 0;
    this.frameCount = 0;
    this.currentFps = 0;
    this.lastFpsAt = performance.now();

    const modeBadge =
      inst.computeMode === "browser"
        ? `<span class="flag-chip purple">💻 Local 60 FPS</span>`
        : `<span class="flag-chip accent">☁️ Server Stream</span>`;

    const isBase = inst.distro === "base";
    this.hostEl.innerHTML = `
      <div class="desktop-toolbar">
        <div class="desktop-toolbar-left">
          ${modeBadge}
          <span class="desktop-meta" id="desktop-status-text">Waiting for /dev/fb0 (${inst.desktopSize})…</span>
        </div>
        <div class="desktop-toolbar-actions">
          ${!isBase ? `<button type="button" class="btn btn-sm" id="desktop-btn-start" title="Launch Xorg desktop on /dev/fb0">▶ Start Xorg</button>` : ""}
          <button type="button" class="btn btn-sm" id="desktop-btn-release" title="Release stuck modifier keys">Release Keys</button>
          <button type="button" class="btn btn-sm" id="desktop-btn-fullscreen" title="Fullscreen desktop">⛶ Fullscreen</button>
        </div>
      </div>
      <div class="desktop-canvas-wrap" id="desktop-canvas-wrap">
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
                  : "Streaming compressed framebuffer deltas over WebSocket from Cloudron."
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

    this.wrapObserver = new ResizeObserver(() => this.fitCanvasSize());
    this.wrapObserver.observe(this.wrapEl);

    this.hostEl.querySelector("#desktop-btn-install")?.addEventListener("click", () => {
      this.callbacks.onInstallDesktop(inst);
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
    this.hostEl.querySelector("#desktop-btn-fullscreen")?.addEventListener("click", () => {
      const wrap = this.hostEl.querySelector("#desktop-canvas-wrap") as HTMLElement | null;
      if (!wrap) return;
      if (document.fullscreenElement) {
        void document.exitFullscreen().catch(() => {});
      } else {
        void wrap.requestFullscreen?.().catch(() => {});
      }
      this.canvas?.focus();
    });

    this.bindInputListeners(this.canvas);

    if (inst.computeMode === "browser") {
      this.startLocalLoop(inst.id);
    } else {
      this.connectServerDisplayWs(inst.id);
    }
  }

  unmount(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.wrapObserver) {
      this.wrapObserver.disconnect();
      this.wrapObserver = null;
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
    this.hostEl.innerHTML = "";
  }

  private setFbVisible(active: boolean): void {
    this.isActiveFb = active;
    if (this.idleEl) {
      this.idleEl.style.display = active ? "none" : "flex";
    }
    if (this.canvas) {
      this.canvas.style.opacity = active ? "1" : "0.15";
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
    const pad = 16;
    const availW = Math.max(160, this.wrapEl.clientWidth - pad);
    const availH = Math.max(120, this.wrapEl.clientHeight - pad);
    const scale = Math.min(availW / fw, availH / fh);
    this.canvas.style.width = `${Math.max(1, Math.floor(fw * scale))}px`;
    this.canvas.style.height = `${Math.max(1, Math.floor(fh * scale))}px`;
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

  private startLocalLoop(instanceId: string): void {
    const tick = () => {
      if (this.activeInstanceId !== instanceId || this.activeMode !== "browser") return;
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
      if (this.ws !== ws || !(ev.data instanceof ArrayBuffer)) return;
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
      }
    };

    ws.onclose = () => {
      if (this.ws === ws && this.statusEl) {
        this.statusEl.textContent = "Display disconnected";
      }
    };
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

    canvas.addEventListener("keydown", (e) => {
      const code = domCodeToLinuxKey(e.code);
      if (code === null) return;
      e.preventDefault();
      e.stopPropagation();
      this.sendKey(code, true);
    });

    canvas.addEventListener("keyup", (e) => {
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
