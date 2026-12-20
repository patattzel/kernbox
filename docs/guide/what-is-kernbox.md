<script setup>
import showcaseVideo from '../showcase.mp4'
import domainsVideo from '../showcase-domains.mp4'
import mobileVideo from '../showcase-mobile.mp4'
import posterDesktop from '../screenshot.png'
import posterDomains from '../screenshot-domains.png'
import posterMobile from '../screenshot-mobile.png'
</script>

# What Can Kernbox Do?

If you just found Kernbox on Cloudron, the easiest way to think about it is: **your own self-hosted fleet of lightweight, disposable-or-persistent Linux machines inside a single normal Cloudron app.**

Under the hood, each VM runs a real Linux 7.x kernel compiled to WebAssembly via [unkernel](https://github.com/pithings/unkernel). That means **no privileged Docker container**, **no KVM requirement**, and **sub-second boot times** — even on modest Cloudron servers. Every Cloudron user logs in with their existing Cloudron account (OIDC) and gets their own strictly isolated space.

Here is a plain-English tour of what you can actually *do* with it today.

---

## 1. Spin Up Clean Dev Boxes & Web Apps in Seconds

Need a quick Debian box to test a Python script, build a Go tool, or run a Next.js / Vite dev server without polluting your laptop or your Cloudron server?

- Choose **Alpine Linux** (~4 MB, boots almost instantly), **Debian 13** (full `apt` + `glibc`), or **BusyBox**.
- Pick your RAM, vCPUs (SMP multi-core), sparse OS disk size (`4 GiB` – `32 GiB+`, expandable later without losing data), and compressed `zram` swap.
- Drop files into `/work` via drag-and-drop or edit them right in the browser with the built-in code editor (`Ctrl/Cmd+S`). Everything in `/work` lives in Cloudron's `/app/data` and is automatically backed up by Cloudron.
- Start a server on any port (say `8080`) — Kernbox automatically detects it via `/proc/net/tcp` and pops a **`🌐 :8080`** preview chip right into your topbar.

<DemoVideo
  :src="showcaseVideo"
  :poster="posterDesktop"
  duration="0:21"
  caption="Desktop walkthrough: multi-tab terminal, /work inline editor, auto-detected port :8080, in-guest kernbox CLI, and Blueprint templates."
/>

---

## 2. Host Root-Path Apps Like ZeroNetX + Tor, Grafana, or code-server

Normal subpath proxies (`/preview/<id>/<port>/`) run inside a strict `CSP: sandbox` so untrusted guest apps can't touch Kernbox. That's great for quick dev previews, but apps like **ZeroNetX**, **Grafana**, **code-server**, **JupyterLab**, or **Next.js** expect to live at `/` with cookies, iframes, and WebSockets.

With Kernbox's Cloudron `multiDomain: true` support (added in `v0.17.0`):

1. Add any alias domain (`zeronet.yourdomain.com`) or a wildcard alias (`*.apps.yourdomain.com`) in **Cloudron → Kernbox → Location → Aliases**.
2. Kernbox detects your Cloudron aliases automatically (`CLOUDRON_ALIAS_DOMAINS`).
3. Click **🌐 Domains & Preview**, pick your alias chip with one click, and bind it to your VM's Web UI port (e.g. `43110` for ZeroNetX or `3000` for Grafana).
4. Open `https://zeronet.yourdomain.com/` — full HTTP + WebSockets at `/`, private owner-only auth by default (or switchable to Public), completely isolated from your Kernbox session.

<DemoVideo
  :src="domainsVideo"
  :poster="posterDomains"
  duration="0:12"
  caption="v0.17.0 walkthrough: auto-detected Cloudron aliases, 1-click domain binding, and the built-in ZeroNetX + Tor (Debian) Blueprint preset."
/>

👉 See the full walkthrough in [Custom Domains & Port Previews](./custom-domains) or jump to [Recipes & Examples](./recipes).

---

## 3. Stamp Out Golden Images with Blueprints (Mini-Dockerfile)

Tired of installing `git`, `uv`, `ripgrep`, `go`, or `tor` every time you create a new box?

Open **📦 Templates & Blueprints** in the sidebar and either:
- **Build from a recipe**: Write a short `/bin/sh -e` setup script (or click one of the 4 built-in presets, including **🤖 Agent Toolkit** and **🧅 ZeroNetX + Tor**) and watch live build logs as Kernbox compiles a reusable sparse golden image.
- **Save an existing VM**: Configure a VM interactively, then click **⋯ → 📦 Save as Template**. Secrets and VPN keys are **never** copied into templates.

![Templates & Blueprint Builder modal](../screenshot-templates.png)
<p class="kb-caption">Click any screenshot in the docs to zoom in. Build reusable golden images from shell recipes or save an existing VM.</p>

👉 Read more in [Templates & Blueprint Builder](./templates-and-blueprints).

---

## 4. Give AI Agents (Claude, Cursor, Antigravity, n8n) Real Linux Sandboxes

Instead of letting an AI agent run shell commands directly on your laptop or server, hand it a scoped Kernbox Personal Access Token (`kbx_...`) pointed at `https://kernbox.yourdomain.com/mcp`.

Your AI assistant gets **25 built-in MCP tools** to:
- Create isolated VMs from a golden template (e.g. `VpTechops`, `VpSecurity`, `build-runner`)
- Execute commands via `kernbox_exec` (auto-starting stopped VMs on demand)
- Read and write code in `/work`
- Capture a **live RAM + disk snapshot** before making risky edits — and roll back in ~1 second if something breaks
- Inspect listening ports, create temporary `/share/` links, or map custom domains

![REST API & MCP Access modal](../screenshot-mcp.png)
<p class="kb-caption">Scoped Personal Access Tokens (kbx_...) and built-in MCP server with 25 tools.</p>

👉 Full setup configs for Claude, Cursor, Antigravity & n8n in [REST API & MCP Server](./api-and-mcp).

---

## 5. Run Zero-Load Linux + Graphical Desktop Right in Your Browser

Don't want a heavy build, experiment, or desktop session using RAM on your Cloudron VPS?

Flip the toggle from **☁️ Server** to **💻 Browser** when creating an instance. The entire Linux 7.x kernel and userland now run inside your browser tab via `unkernel/web`:

- **0% Cloudron server CPU & RAM** (only static Wasm/distro downloads and optional `/work` sync touch your server).
- **Smooth 60 FPS Linux Desktop** (`/dev/fb0` + 1-click Xorg + Openbox + `tint2` taskbar).
- **Optional hardware passthrough** in Chromium browsers: WebGL2 / Vulkan GPU, Web Audio + microphone, V4L2 webcam (`/dev/video0`), Web Serial (`/dev/ttyACM0` for microcontrollers/ESP32), WebUSB, and Web Bluetooth LE (`hci0`).
- **Local OPFS/IndexedDB checkpoints** so you can suspend and resume your browser VM later.

👉 Compare both modes in [Compute Modes, Disks & Desktop](./compute-and-storage).

---

## 6. Build Private Multi-VM Labs, VPN Nodes & Mobile Workflows

- **Private Inter-VM Mesh**: Every Server-VM automatically gets `<name>.kernbox.local`. Your `api` box can talk directly to `db.kernbox.local:5432` — private to your user account, invisible to anyone else.
- **Tailscale / Headscale & NetBird**: Connect individual VMs straight into your tailnet or self-hosted NetBird network (with interactive browser login and encrypted node identities).
- **Encrypted Secret Vault**: Store API tokens with AES-256-GCM once; Kernbox injects them into RAM only (`$OPENAI_API_KEY` + `/run/kernbox/secrets/OPENAI_API_KEY`), never writing them to disk or snapshots.
- **Mobile-First PWA**: Install Kernbox on iOS or Android for a Termius-style terminal with sticky `CTRL`/`ALT`, `ESC`, `TAB`, arrow keys, and quick command snippets.

<DemoVideo
  :src="mobileVideo"
  :poster="posterMobile"
  duration="0:14"
  compact
  caption="Kernbox installed as a mobile PWA with sticky extra-keys bar, slide-over instance drawer, and persistent terminal replay."
/>
