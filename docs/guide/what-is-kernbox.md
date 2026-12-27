<script setup>
import tourVideo from '../showcase-tour.mp4'
import tourPoster from '../showcase-tour.webp'
import showcaseVideo from '../showcase.mp4'
import domainsVideo from '../showcase-domains.mp4'
import mobileVideo from '../showcase-mobile.mp4'
import posterDesktop from '../screenshot.png'
import posterDomains from '../screenshot-domains.png'
import posterMobile from '../screenshot-mobile.png'
</script>

# What Can Kernbox Do?

Kernbox gives people and AI agents their own Linux machines on a server you control. An agent can [connect over MCP](./api-and-mcp), create a VM and run commands. You can open the same machine in your browser to inspect files or use a Wayland desktop.

## Feature tour

<DemoVideo
  :src="tourVideo"
  :poster="tourPoster"
  square
  duration="0:36"
  caption="Kernbox v0.21.4 · See an agent create a machine, send desktop input and run commands. Explore Wayland, Git workspaces, OCI imports, automatic hibernation and MCP registration controls."
/>

Each VM runs its own Linux kernel in WebAssembly via [unkernel](https://github.com/pithings/unkernel). Guests run without KVM, privileged containers or access to the Docker socket. For automated clicks and screenshots, choose the [Computer-Use desktop](./compute-and-storage) with the framebuffer backend.

[Install Kernbox](./getting-started) from the Cloudron catalog or use the CLI, systemd, Proxmox LXC, Helm or Docker Compose.

---

## 1. Spin Up Clean Dev Boxes, Connect VS Code/Cursor Remote-SSH & Scale to Zero

Need a quick Debian box to test a Python script, build a Go tool, or develop remotely from VS Code or Cursor without polluting your laptop or host server?

- Choose **Alpine Linux** (~4 MB, boots almost instantly), **Debian 13** (full `apt` + `glibc`), **BusyBox**, or any imported **`linux/arm64` OCI/Docker image**.
- Pick your RAM, vCPUs (SMP multi-core), sparse OS disk size (`4 GiB` – `32 GiB+`, expandable later without losing data), and compressed `zram` swap.
- Connect **VS Code or Cursor Remote-SSH** (or standard `ssh` / local port forwarding) right over HTTPS WebSockets using the zero-dependency **`kernbox-ssh`** CLI (`GET /cli/kernbox-ssh`) and 1-click **💻 SSH** key-only OpenSSH setup — even waking hibernated VMs transparently.
- Enable **Auto-Hibernate (Scale-to-Zero)** so idle Server-VMs drop clean page caches into a live RAM checkpoint and release **100% of guest RAM (0 B in use)** without duplicating `kwdata.img` — then wake transparently in ~1 second with running processes and `/tmp` intact on the next HTTP, WebSocket, SSH, MCP, terminal, or mesh request.
- Drop files into `/work` via drag-and-drop or edit them right in the browser with the built-in code editor (`Ctrl/Cmd+S`). Server files live in `/app/data` on Cloudron or `/data` in Docker. Cloudron includes them in its backups. On standalone Docker, back up the data volume separately.
- Start a server on any port (say `8080`) — Kernbox automatically detects it via `/proc/net/tcp` and pops a **`🌐 :8080`** preview chip right into your topbar.

<DemoVideo
  :src="showcaseVideo"
  :poster="posterDesktop"
  duration="0:26"
  caption="Start an HTTP server on port 8080, inspect serve.sh in the /work editor, then hibernate and wake the VM. The same server answers the second request."
/>

---

## 2. Host Root-Path Apps Like ZeroNetX + Tor, Grafana, or code-server

Normal subpath proxies (`/preview/<id>/<port>/`) run inside a strict `CSP: sandbox` so untrusted guest apps can't touch Kernbox. That's great for quick dev previews, but apps like **ZeroNetX**, **Grafana**, **code-server**, **JupyterLab**, or **Next.js** expect to live at `/` with cookies, iframes, and WebSockets.

With Kernbox's Cloudron `multiDomain: true` support (and `ALIAS_DOMAINS` on Standalone Docker reverse proxies):

1. Add any alias domain (`zeronet.yourdomain.com`) or a wildcard alias (`*.apps.yourdomain.com`) in **Cloudron → Kernbox → Location → Aliases** (or via `ALIAS_DOMAINS` in `.env`).
2. Kernbox detects your aliases automatically (`CLOUDRON_ALIAS_DOMAINS` / `ALIAS_DOMAINS`).
3. Click **🌐 Domains & Preview**, pick your alias chip with one click, and bind it to your VM's Web UI port (e.g. `43110` for ZeroNetX or `3000` for Grafana).
4. Open `https://zeronet.yourdomain.com/` — full HTTP + WebSockets at `/` (including unbuffered SSE/NDJSON streaming and transparent **Wake-on-Request** if the VM is hibernated), private owner-only auth by default (or switchable to Public), completely isolated from your Kernbox session.

<DemoVideo
  :src="domainsVideo"
  :poster="posterDomains"
  duration="0:12"
  caption="Bind lab.example.org privately to port 8080, then load the ZeroNetX + Tor preset in the Blueprint Builder."
/>

👉 See the full walkthrough in [Custom Domains & Port Previews](./custom-domains) or jump to [Recipes & Examples](./recipes).

---

## 3. Stamp Out Golden Images with Blueprints & Zero-Daemon OCI Image Import

Tired of installing `git`, `uv`, `ripgrep`, `go`, `tor`, or a desktop every time you create a new box — or want to boot an existing Docker Hub / GHCR container image directly as a Kernbox VM?

Open **📦 Templates & Blueprints** in the sidebar and choose:
- **🐳 Import OCI Image (`linux/arm64`)**: Pull any `linux/arm64` image from Docker Hub, GHCR, Quay, MCR, GCR, or private registries (`python:3.12-alpine`, `node:22-slim`, `ghcr.io/...`) with **zero Docker daemon, zero root, and zero FUSE/loop mounts** — 100% Cloudron-safe.
- **🔨 Build from a recipe**: Write a short `/bin/sh -e` setup script (or click one of the **8 built-in presets**, including **🪟 Wayland Desktop (Debian + wland)**, **🖥️ Computer-Use Desktop (Debian)**, **🚀 Rakazo Agent Sandbox (Alpine & Debian)**, **🤖 Agent Toolkit**, and **🧅 ZeroNetX + Tor**) and watch live build logs as Kernbox compiles a reusable sparse golden image.
- **📦 Save an existing VM**: Configure a VM interactively, then click **⋯ → 📦 Save as Template**. Secrets and VPN keys are **never** copied into templates.

![OCI image import with the python:3.12-alpine preset and Blueprint Builder](../screenshot-templates.png)
<p class="kb-caption">Click any screenshot in the docs to zoom in. Build reusable golden images from shell recipes, import linux/arm64 OCI images, or save an existing VM.</p>

👉 Read more in [Templates, Blueprints & OCI Import](./templates-and-blueprints).

---

## 4. Give AI Agents (Claude, Cursor, Antigravity, Rakazo, n8n) Real Linux & Computer-Use Sandboxes

Instead of letting an AI agent run shell commands or GUI automation directly on your laptop or server, connect it to `https://kernbox.yourdomain.com/mcp` using either **OAuth 2.1 for MCP** (automatic discovery + PKCE `S256` browser login, issuing `/mcp`-only `kbo_...` tokens) or a scoped Personal Access Token (`kbx_...`).

Kernbox speaks **MCP 2026** (Streamable HTTP `2026-07-28`, async **Tasks**, **Elicitation** safety confirmations, **Resources**, **Prompts**) and exposes **30 built-in MCP tools** so agents can:
- Import any `linux/arm64` OCI image (`kernbox_import_oci_image`) or create isolated VMs from golden templates (`rakazo-agent-sandbox`, `computer-use-desktop`, `wayland-desktop-debian`)
- Configure key-only OpenSSH for Remote-SSH (`kernbox_setup_ssh`) or execute commands via `kernbox_exec` (or streaming NDJSON `POST /api/instances/:id/exec`), auto-starting or waking hibernated VMs on demand
- Hibernate idle VMs to 0 B RAM (`kernbox_hibernate_instance`) and read/write `/work` files (up to 16 MiB binary via `guest-files`)
- Drive a full graphical **Computer-Use Desktop** (`/dev/fb0` PNG screenshots via `kernbox_screenshot` + virtual Linux `evdev` mouse/keyboard/scroll batches via `kernbox_desktop_input` with `observe: true`)
- Capture a **live RAM + disk snapshot** before making risky edits — and roll back in ~1 second if something breaks
- Inspect listening ports, create temporary `/share/` links, or map custom domains

![REST API & MCP Access modal](../screenshot-mcp.png)
<p class="kb-caption">Scoped Personal Access Tokens (kbx_...) and built-in MCP 2026 server with 30 tools (plus OAuth 2.1 discovery).</p>

👉 Full setup configs for Claude, Cursor, Antigravity, Rakazo & n8n in [REST API & MCP 2026 Server](./api-and-mcp).

---

## 5. Run Native Wayland (`wland`) Multi-Window & Zero-Load Browser Desktops

Choose between two graphical desktop backends per instance — **🖥️ Framebuffer (`/dev/fb0` · Xorg)** (great for Openbox & AI Computer-Use) or **🪟 Wayland (`wland` Multi-Window Compositor)** (renders real Wayland app windows natively in the browser with a live taskbar & XKB keymap switcher across both **☁️ Server** and **💻 Browser** VMs!).

And whenever you don't want a heavy build, experiment, or desktop session using RAM on your server, flip **☁️ Server** → **💻 Browser** when creating an instance:

- **0% server CPU & RAM** (only static Wasm/distro downloads and optional `/work` sync touch your server).
- **Smooth 60 FPS Linux Desktop** (native multi-window **Wayland `wland`** with zero-copy `vm.shm` or `/dev/fb0` Xorg + Openbox + `tint2`).
- **Optional hardware passthrough** in Chromium browsers: WebGL2 / Vulkan GPU, Web Audio + microphone, V4L2 webcam (`/dev/video0`), Web Serial (`/dev/ttyACM0` for microcontrollers/ESP32), WebUSB, and Web Bluetooth LE (`hci0`).
- **Local OPFS/IndexedDB checkpoints** so you can suspend and resume your browser VM later.

👉 Compare both modes and desktop backends in [Compute, Auto-Hibernate, Wayland & Desktop](./compute-and-storage).

---

## 6. Build Private Multi-VM Labs, VPN Nodes & Mobile Workflows

- **Private Inter-VM Mesh**: Every Server-VM automatically gets `<name>.kernbox.local`. Your `api` box can talk directly to `db.kernbox.local:5432` — private to your user account, invisible to anyone else.
- **Tailscale / Headscale & NetBird**: Connect individual VMs straight into your tailnet or self-hosted NetBird network (with interactive browser login and encrypted node identities).
- **Encrypted Secret Vault**: Store API tokens with AES-256-GCM once; Kernbox injects them into RAM only (`$OPENAI_API_KEY` + `/run/kernbox/secrets/OPENAI_API_KEY`), never writing them to disk or snapshots.
- **Mobile-First PWA**: Install Kernbox on iOS or Android for a Termius-style terminal with sticky `CTRL`/`ALT`, `ESC`, `TAB`, arrow keys, and quick command snippets.

<DemoVideo
  :src="mobileVideo"
  :poster="posterMobile"
  duration="0:17"
  compact
  caption="Inspect /work from the mobile terminal, open the file drawer and find Hibernate and SSH in the actions menu."
/>
