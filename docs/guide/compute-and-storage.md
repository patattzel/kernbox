<script setup>
import mobileVideo from '../showcase-mobile.mp4'
import posterMobile from '../screenshot-mobile.png'
</script>

# Compute, Auto-Hibernate, Wayland & Desktop

One of Kernbox's best tricks is that you aren't locked into running every VM permanently in host RAM. Each instance can run on your **server** (with optional **Scale-to-Zero Auto-Hibernate**, **VS Code/Cursor Remote-SSH**, and instant Wake-on-Request) or **100% locally inside your browser tab**.

## ☁️ Server-Compute vs. 💻 Browser-Compute

| Feature | ☁️ Server-Compute | 💻 Browser-Compute |
| --- | --- | --- |
| Where the VM runs | Your Cloudron or Docker host (Node.js worker thread) | Your own browser tab (WebAssembly + SharedArrayBuffer) |
| Server CPU & RAM load | Guest RAM while running · **0 B RAM when hibernated** | **0%** (runs on your laptop/desktop CPU & RAM) |
| Always-on & Auto-Hibernate | Always-on (`∞`) or **Scale-to-Zero Auto-Hibernate** (~1 s wake) | Stops when tab closes (or suspend via local checkpoint) |
| `/work` storage | Live 9p mount in host `DATA_DIR` (`/app/data` or `/data`) | Local OPFS/IndexedDB + 1-click **`⇅ Sync`** to server |
| Custom Domains, `/preview/` & `/share/` | Yes (HTTP + WebSockets + transparent Wake-on-Request) | Not applicable |
| VS Code / Cursor Remote-SSH (`kernbox-ssh`) | Yes (SSH-over-WebSocket + 1-click **💻 SSH** setup) | Not applicable |
| REST API `/exec` & MCP 2026 | Yes (all **30 tools**, plus streaming NDJSON & `guest-files`) | Not applicable |
| Graphical Desktop | **🪟 Wayland (`wland`)** multi-window (`WS /ws/instances/:id/wayland`) **or** **🖥️ `/dev/fb0`** (Xorg + Computer-Use PNG/evdev) | **🪟 Wayland (`wland`)** zero-copy `vm.shm` **or** **🖥️ `/dev/fb0`** (**60 FPS** + GPU/Audio/Webcam) |
| Hardware Passthrough | — | **WebGL2/Vulkan GPU, Audio/Mic, Webcam, Web Serial, WebUSB, Web Bluetooth LE** |
| Snapshots / Checkpoints | Server-side gzipped RAM + `ext4` disk | Local browser OPFS/IndexedDB checkpoints |

::: tip When to use which?
- Use **☁️ Server** for persistent or scale-to-zero services (ZeroNetX + Tor, Grafana, Gitea Runner, code-server), VS Code / Cursor Remote-SSH dev boxes, AI agent & Computer-Use sandboxes over MCP, private mesh labs, and mobile access.
- Use **💻 Browser** for heavy compiles, 60 FPS zero-copy Wayland/Xorg desktop sessions, hardware tinkering (ESP32/Arduino over Web Serial), or whenever you have multiple users on a small VPS.
:::

---

## 💤 Auto-Hibernate (Scale-to-Zero) & Transparent Wake-on-Request

Instead of choosing between keeping a VM burning RAM 24/7 or cold-booting it from scratch every time, Server-Compute instances support **live RAM checkpoint hibernation**:

- **Zero guest RAM while idle**: Hibernation drops clean guest page caches, captures a compressed RAM checkpoint, and stops the VM atomically **without duplicating `kwdata.img`**. While hibernated, the VM holds **0 B of guest RAM** and does not count against `MAX_RUNNING_PER_USER`.
- **Running processes & `/tmp` survive**: When woken, open servers, background daemons, shell sessions, `sshd`, and in-memory `/tmp` files resume right where they left off (~1 s).
- **Manual controls**: Click **`💤 Hibernate`** / **`⚡ Wake`** in the topbar (or **⋯ → `↻ Cold Boot (discard RAM)`** to discard the checkpoint), call `POST /api/instances/:id/hibernate` and `POST /api/instances/:id/wake`, or invoke the **`kernbox_hibernate_instance`** MCP tool.
- **Per-instance configuration**: Configure **`autoHibernate`** (hibernate on idle instead of powering off), **`idleTimeoutMinutes`** (`0`–`1440`, or omit to use server `IDLE_TIMEOUT_MINUTES`), and **`wakeOnRequest`** (default `true`) in Create, Instance Settings, REST API, or `kernbox_create_instance`.
- **Single-flight transparent Wake-on-Request**: When `wakeOnRequest` is enabled, any incoming traffic automatically wakes a hibernated VM — coalescing concurrent requests onto a single wake operation (bounded by `WAKE_TIMEOUT_MS`, default `30000` ms) across:
  - Custom alias domains & wildcard subdomain previews
  - `/preview/<id>/<port>/` and `/share/<token>/` links (unauthenticated public routes are protected by per-instance `PUBLIC_WAKE_RATE_LIMIT`, default `10`/min)
  - **`kernbox-ssh` / VS Code & Cursor Remote-SSH** connections (`WS /ws/instances/:idOrName/tcp/:port`)
  - REST API & MCP tool calls (`kernbox_exec`, `kernbox_screenshot`, etc.)
  - Terminal, `/dev/fb0` Display, and Wayland (`wland`) WebSocket connections
  - Private `*.kernbox.local` mesh peer connections from your sibling VMs

![Hibernated Alpine VM with a saved RAM checkpoint and Wake Instance and Cold Boot controls](../screenshot-hibernate.png)
<p class="kb-caption">Choose Wake Instance to resume the saved session. Cold Boot discards its RAM, including unsaved work.</p>

---

## Configurable & Expandable Sparse OS Disks

When creating a Server-Compute instance, you can pick its logical OS disk size (`kwdata.img`, default `4 GiB`, configurable up to `MAX_DISK_GIB`). Because `kwdata.img` is a **sparse ext4 file**, an 8 GiB or 32 GiB disk only uses a few dozen megabytes on disk until you actually install packages into it.

Outgrew your OS disk later? You don't have to rebuild the VM:

1. **Stop** the instance cleanly.
2. Open **⋯ → ⚙ Settings** and pick a larger size under **OS Overlay Disk (`kwdata.img`)**.
3. Click **`↗ Expand OS Disk`** (or call `kernbox_resize_disk` via MCP / `POST /api/instances/:id/resize-disk`).

Kernbox runs `e2fsck -f -p`, grows the sparse file, and runs `resize2fs` in-place while keeping every file and sparse hole intact.

![Instance Settings modal](../screenshot-settings.png)
<p class="kb-caption">Instance Settings showing Private Mesh DNS, zram swap, and in-place OS Overlay Disk expansion.</p>

## Guest Swap (`zram` & `zswap`)

Package builds (`pip`, `cargo`, `npm`), `apt-get`, and desktop apps can spike memory briefly. Kernbox supports three swap modes per VM:

- **`zram` (default)** — Compressed in-RAM swap (50% of RAM, zero disk I/O). Great default for almost every VM.
- **`zswap`** — Compressed RAM cache backed by `/data/swapfile` on disk for memory-hungry builds.
- **`off`** — No swap.

---

## Multi-Tab Terminal, `/work` Drawer & Inline Code Editor

- **Persistent Multi-Tab `xterm.js` Terminal**: Open multiple shell tabs (`+ Shell`), search scrollback (`Find`), zoom font size (`A-`/`A+`), and close your browser without losing your session — Kernbox replays your terminal buffer when you come back.
- **Quick Snippets (`⚡`)**: Save your favorite commands (e.g. `kernbox ports`, `git status`, `apk add ...`) and fire them in one tap — especially handy on mobile.
- **Collapsible Sidebar (`◧`/`◨`) & Drag-and-Drop Sorting**: Collapse the left sidebar (`Ctrl+Shift+B`) for full-width terminal/desktop work, sort VMs by Name/Status/Distro, or drag instances into your own custom order.
- **Inline `/work` Code Editor**: Open the **`/work`** drawer, click any text or code file (or **`+ File`**), edit directly in the browser with `Tab` 2-space indentation and `Ctrl/Cmd+S` atomic save, or download/upload files.

![Inline /work code editor](../screenshot-editor.png)
<p class="kb-caption">Open /work/serve.sh in the file drawer. Press Ctrl+S or Cmd+S to save changes.</p>

---

## Graphical Linux Desktop: Wayland (`wland`) & Framebuffer (`/dev/fb0`)

Every instance with **🖥️ Graphical Desktop** enabled lets you choose its **Display Backend** (`desktopBackend` in Create, Instance Settings, Templates, REST API, and MCP):

| Backend | Value | Architecture | Best for |
| --- | --- | --- | --- |
| **🪟 Wayland (`wland`)** *(v0.20.0)* | `wayland` | Native multi-window browser compositor (`wland/client` WASM + `wland/keymaps`), offline-bundled ARM64 `wlandr` relay + `/dev/kwshm` | Interactive multi-window Linux GUI apps (`foot`, Mousepad, GTK/Qt, XWayland) with native browser windowing, live taskbar & XKB keymap switcher |
| **🖥️ Framebuffer (`/dev/fb0`)** | `fbdev` | Fixed-resolution framebuffer (`800×600`, `1024×640`, `1280×720`) with Xorg + Openbox + `tint2` | **AI Computer-Use** (`/dev/fb0` PNG screenshots + `evdev` batch input) and classic single-canvas X11 desktops |

### 🪟 Wayland (`wland`) Native Multi-Window Compositor
Select **🪟 Wayland (`wland` Multi-Window)** in Create/Settings — or build the built-in **`🪟 Wayland Desktop (Debian + wland)`** preset in **📦 Templates & Blueprints** (installs `foot`, `mousepad`, `xwayland`, `wl-clipboard`, and Mesa/Vulkan with startup command `wland foot`):

- **100% offline-bundled guest relay**: Kernbox ships a compressed static Linux ARM64 `wlandr` binary (`wlandr-linux-arm64.br`), extracts it once into `<DATA_DIR>/cache/bin/wlandr-<ver>/wlandr`, mounts it read-only inside the VM at `/usr/lib/kw/wlandr`, and enables `/dev/kwshm` (`shm: true`).
- **Works on BOTH Compute Modes**:
  - **☁️ Server-Compute**: Streams Wayland protocol frames over `WS /ws/instances/:id/wayland`, multiplexing `vsock:1023` with `deflate-raw` compressed `/dev/kwshm` shared-memory reads.
  - **💻 Browser-Compute**: Connects directly via `createStreamLink` and zero-copy `vm.shm` inside your browser tab.
- **Native Multi-Window UX**: Move, resize, focus, minimize, and switch between multiple Linux app windows directly in the browser with a live taskbar and XKB keymap switcher (`wland/keymaps`).

### 🖥️ Framebuffer (`/dev/fb0`) & AI Computer-Use
Select **Framebuffer (`/dev/fb0` · Xorg)** (`desktopBackend: "fbdev"`) when you want Xorg + Openbox or headless AI GUI automation:

1. **Fastest option for AI agents**: Build the built-in **`🖥️ Computer-Use Desktop (Debian)`** preset in **📦 Templates & Blueprints** (pre-installs Xorg `fbdev` + Openbox + `tint2` + `xterm` + `xdotool` + `xclip` + Python 3 and auto-starts `Xorg` on `:0` via `/usr/local/bin/start-computer-use-desktop`).
2. **Interactive setup on any VM**: Switch to the **🖥️ Desktop** tab above your terminal, click the **1-click Xorg + Openbox + `tint2` installer** (works on both Alpine and Debian 13), and click **`▶ Xorg`** for full 1:1 mouse and keyboard input.
3. **Headless Computer-Use API & MCP (Server-Compute)**:
   - **PNG Screenshots**: `POST /api/instances/:id/screenshot` or MCP **`kernbox_screenshot`** encodes `/dev/fb0` directly to an 8-bit RGBA PNG (`image/png` + `{ width, height }`).
   - **Virtual `evdev` Batch GUI Actions**: `POST /api/instances/:id/display/actions` or MCP **`kernbox_desktop_input`** injects up to 24 ordered `pointer` (`move`, `click`, `double_click`, `down`, `up`, `drag`), `key` (including chords like `Ctrl+C`), `type`, `scroll`, and `wait` actions — with `observe: true` (default) automatically returning a post-action PNG screenshot after `settleMs`.

### Optional Hardware Passthrough (💻 Browser-VMs)
On **💻 Browser-VMs**, you can also enable optional lazy-loaded hardware features in Instance Settings and connect devices via the **`🔌 HW`** toolbar button (Chromium-based browsers over HTTPS):
- **⚡ WebGL2 / Vulkan / VA-API GPU** acceleration
- **🔊 Sound Card** (Web Audio playback + microphone)
- **📷 V4L2 Webcam** (`/dev/video0`)
- **🔌 Web Serial** (`/dev/ttyACM0`), **WebUSB** (`lsusb`/`libusb`), and **📶 Web Bluetooth LE** (`hci0`)

---

## Mobile-First PWA

Open Kernbox on iOS Safari or Android Chrome and tap **Add to Home Screen / Install App**. You get a full-screen, Termius-style mobile terminal with:
- A sticky extra-keys bar (`⚡` Snippets, `Paste`, `Copy`, `ESC`, `TAB`, sticky `CTRL`/`ALT`, `^C`, arrow keys, common symbols)
- Automatic virtual-keyboard sizing (`visualViewport`)
- Slide-over instance drawer and bottom-sheet action menus

<DemoVideo
  :src="mobileVideo"
  :poster="posterMobile"
  duration="0:17"
  compact
  caption="Inspect /work from the mobile terminal, open the file drawer and find Hibernate and SSH in the actions menu."
/>


On a running server VM, tap **⋯** and choose **Hibernate · save RAM** to pause the session or **Connect via SSH** to open the connection guide.

<img src="../screenshot-actions.png" alt="Mobile actions menu with Hibernate and Connect via SSH at the top" width="320" />
