<script setup>
import mobileVideo from '../showcase-mobile.mp4'
</script>

# Compute Modes, Disks, Swap & Desktop

One of Kernbox's best tricks is that you aren't locked into running every VM on your Cloudron server. Each instance can run either on your **Cloudron server** or **100% locally inside your browser tab**.

## ☁️ Server-Compute vs. 💻 Browser-Compute

| Feature | ☁️ Server-Compute | 💻 Browser-Compute |
| --- | --- | --- |
| Where the VM runs | Your Cloudron server (Node.js worker thread) | Your own browser tab (WebAssembly + SharedArrayBuffer) |
| Server CPU & RAM load | Uses Cloudron app resources | **0%** (runs on your laptop/desktop CPU & RAM) |
| Always-on / Auto-start | Yes (runs even after closing the tab) | Stops when tab closes (or suspend via local checkpoint) |
| `/work` storage | Live 9p mount in Cloudron `/app/data` | Local OPFS/IndexedDB + 1-click **`⇅ Sync`** to Cloudron |
| Custom Domains, `/preview/` & `/share/` | Yes (HTTP + WebSockets) | Not applicable |
| REST API `/exec` & MCP tools | Yes (all 25 tools) | Not applicable |
| Graphical Desktop (`/dev/fb0`) | Yes (dirty-rect WebSocket streaming) | Yes (**native 60 FPS** + optional GPU/Audio/Webcam) |
| Hardware Passthrough | — | **WebGL2/Vulkan GPU, Audio/Mic, Webcam, Web Serial, WebUSB, Web Bluetooth LE** |
| Snapshots / Checkpoints | Server-side gzipped RAM + `ext4` disk | Local browser OPFS/IndexedDB checkpoints |

::: tip When to use which?
- Use **☁️ Server** for persistent services (ZeroNetX + Tor, Grafana, Gitea Runner, code-server), AI agent sandboxes over MCP, private mesh labs, and mobile access.
- Use **💻 Browser** for heavy compiles, desktop GUI sessions, hardware tinkering (ESP32/Arduino over Web Serial), or whenever you have multiple users on a small Cloudron VPS.
:::

---

## Configurable & Expandable Sparse OS Disks

When creating a Server-Compute instance, you can pick its logical OS disk size (`kwdata.img`, default `4 GiB`, configurable up to `MAX_DISK_GIB`). Because `kwdata.img` is a **sparse ext4 file**, an 8 GiB or 32 GiB disk only uses a few dozen megabytes on your Cloudron server until you actually install packages into it.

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
<p class="kb-caption">Editing /work/agent.py directly in the browser with live line/byte counters and Ctrl/Cmd+S save.</p>

---

## Graphical Linux Desktop (`/dev/fb0`)

Need a real GUI app or browser inside your VM? Toggle **🖥️ Graphical Desktop (`/dev/fb0`)** in Create or Settings (choose `800×600`, `1024×640`, or `1280×720`):

1. Switch to the **🖥️ Desktop** tab above your terminal.
2. Click the built-in **1-click Xorg + Openbox + `tint2` installer** (works on both Alpine and Debian 13).
3. Click **`▶ Xorg`** to start your desktop with full 1:1 mouse and keyboard input.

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

<img src="../screenshot-mobile.png" alt="Kernbox Mobile PWA" class="kb-mobile-shot" />
<p class="kb-caption">Mobile PWA layout with sticky terminal extra-keys bar.</p>

<DemoVideo
  :src="mobileVideo"
  compact
  caption="Switching instances, inspecting /work, and using the sticky extra-keys bar on mobile."
/>
