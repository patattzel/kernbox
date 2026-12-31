<p align="center">
  <img src="logo.svg" alt="Kernbox" width="96" height="96" />
</p>

<h1 align="center">Kernbox</h1>

<p align="center">
  <strong>Self-hosted Linux machines for AI agents and developers.</strong>
</p>

<p align="center">
  Connect an agent over MCP, give it an isolated VM and open a Wayland desktop in your browser. Each VM runs its own Linux kernel in WebAssembly via <a href="https://github.com/pithings/unkernel">unkernel</a>. Install from the Cloudron catalog or use the CLI, systemd, Proxmox LXC, Helm or Docker Compose.
</p>

<p align="center">
  <a href="https://patattzel.github.io/kernbox/#overview"><img src="docs/showcase-intro.webp" alt="Watch the 20-second Kernbox overview" width="340" /></a><br/>
  <a href="https://patattzel.github.io/kernbox/#overview">▶ Overview · 20 s</a> &nbsp; · &nbsp;
  <a href="https://patattzel.github.io/kernbox/guide/what-is-kernbox#feature-tour">▶ Feature tour · 36 s</a>
</p>

<p align="center">
  <strong>📖 Full Documentation, Guides &amp; Examples:</strong> <a href="https://patattzel.github.io/kernbox/">https://patattzel.github.io/kernbox/</a>
</p>

---

**Updating saved templates to v0.20.1** — In Templates & Blueprints, review local recipe changes before choosing **Update Preset**. Create a new VM from the rebuilt template to use the updated launcher. Existing VM disks stay unchanged. The Wayland preset starts foot when you open Desktop. Browser VMs run the startup command on fresh boots.

## Kernbox in action

The [v0.21.4 feature tour](https://patattzel.github.io/kernbox/guide/what-is-kernbox#feature-tour) covers MCP, desktop input, Wayland, Git workspaces, OCI images, auto-hibernate and registration controls.

### Earlier walkthroughs (v0.20.0)

| Recording | Walkthrough | Duration |
| --- | --- | --- |
| [Desktop workspace](docs/showcase.mp4) | Start an Alpine web service, inspect `/work/serve.sh`, hibernate and verify the service after wake. | 26 s · 1366 × 864 |
| [Domains and Blueprints](docs/showcase-domains.mp4) | Bind a private example alias to port 8080 and load the ZeroNetX + Tor preset. | 12 s · 1440 × 960 |
| [Mobile terminal](docs/showcase-mobile.mp4) | Browse files, open the actions menu and inspect SSH setup. | 17 s · 390 × 844 |

Recorded with a local demo account and a real Alpine VM. The mobile view uses Chromium device emulation.

### Multi-Instance Linux Playground, Live Terminal, `/shared` & `/work` Files

![Kernbox Workspace with 2-vCPU Alpine Linux terminal, sidebar instance switcher, auto-detected ports, /shared mount, and /work Files drawer](docs/screenshot.png)

### Inline `/work` Code Editor & Custom Blueprint Templates

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshot-editor.png" alt="Kernbox Inline /work Code and Text Editor modal" /><br/>
      <sub>Built-in Inline <code>/work</code> Code Editor (<code>Tab</code> indent, <code>Ctrl/Cmd+S</code> save)</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshot-templates.png" alt="Kernbox OCI import with Python Alpine preset and Blueprint Builder" /><br/>
      <sub>Custom Templates, Blueprint Builder &amp; OCI <code>linux/arm64</code> Image Import</sub>
    </td>
  </tr>
</table>

### Termius-Style Mobile PWA & Encrypted Secret Vault

<table>
  <tr>
    <td width="34%" align="center">
      <img src="docs/screenshot-mobile.png" alt="Kernbox mobile terminal with extra keys and a live Alpine shell" width="260" /><br/>
      <sub>Installable Mobile PWA (iOS &amp; Android)</sub>
    </td>
    <td width="66%" align="center">
      <img src="docs/screenshot-secrets.png" alt="Kernbox Encrypted Secret Vault modal" /><br/>
      <sub>AES-256-GCM Secret Vault (Write-Only, Global &amp; Instance Overrides)</sub>
    </td>
  </tr>
</table>

---

## Use Cases

- **Full Remote-Dev Environment for VS Code & Cursor (`kernbox-ssh`):** Connect VS Code Remote-SSH, Cursor, or any standard `ssh` client straight into your isolated Linux sandboxes over HTTPS/WebSocket (`WS /ws/instances/:id/tcp/:port`) with zero inbound SSH ports — complete with 1-click guest `sshd` key-only setup, local port forwarding, and automatic wake of hibernated VMs.
- **Run Existing `linux/arm64` OCI / Docker Images Without a Docker Daemon:** Pull any multi-arch or `linux/arm64` image from Docker Hub, GHCR, Quay, MCR, GCR, or private registries directly into a reusable Kernbox ext4 rootfs template (`POST /api/templates/import-oci` or **Templates → 🐳 Import OCI Image**) — 100% unprivileged and Cloudron-safe, replacing manual `setup.sh` recipes for thousands of images.
- **Native Multi-Window Wayland & Computer-Use Linux Desktops:** Run native multi-window Linux GUI apps directly in the browser via the **`wland` Wayland WebAssembly compositor** (`desktopBackend: "wayland"` with `/dev/kwshm` & offline-bundled `wlandr`) — or use the `/dev/fb0` framebuffer backend for vision-capable AI Computer-Use screenshots & `evdev` input.
- **Personal Dev & Ops Sandbox on Cloudron or Standalone Docker:** Standard containers run unprivileged without full Linux kernel semantics. Kernbox gives you full `root` / `sudo`, `apk add` / `apt-get install`, and real Linux 7.x kernel semantics inside a safe, unprivileged container (Cloudron Community App or `docker compose up -d`).
- **Self-Hosted Code & Computer-Use Sandbox for AI Agents (REST API + MCP 2026):** Connect Rakazo, Claude, Antigravity, Cursor, or n8n via zero-config **OAuth 2.1 (RFC 9728 / 8414 / 7591 DCR + PKCE `S256`)** or scoped Personal Access Tokens (`kbx_...`) to the built-in Streamable HTTP MCP 2026 server (`/mcp`, **30 tools**, Tasks, Elicitation, Resources, Prompts, `/dev/fb0` PNG vision screenshots & GUI `evdev` input) or `POST /api/instances/:id/exec` (JSON & streaming NDJSON).
- **Scale-to-Zero Services with Auto-Hibernate & Instant Wake:** Enable **Auto-Hibernate on idle** to save a live RAM checkpoint and free 100% of guest RAM while idle — then wake transparently in ~1–2s with running processes and `/tmp` intact on incoming HTTP/WebSocket custom domain traffic, `/preview/`, `/share/`, `kernbox-ssh`, or MCP tool calls.
- **Always-On Background Services & Interactive WebSocket Apps:** Enable **Keep running** (`∞`), **Auto-start after restart** (`↻`), and a **Startup Command** to host ZeroNetX + Tor, OpenTerminal, code-server, JupyterLab, Streamlit, Gradio, ttyd, or Vite/Next.js dev servers over full bidirectional WebSocket previews, custom root-path domains, or public shares.
- **Browser-Local Linux & Hardware Lab (Web Serial, WebUSB, Web Bluetooth LE):** Run custom golden-image templates locally in your browser with instant OPFS/IDB snapshots, zero-copy `wland` Wayland windows, and pass through real Arduino/ESP32 serial ports (`/dev/ttyACM0`), USB devices, or Bluetooth LE peripherals (`hci0`).

---

## Key Features

- **SSH-over-WebSocket CLI (`kernbox-ssh`) for VS Code & Cursor Remote-SSH**:
  - Zero-dependency Node.js >= 18 CLI (`bin/kernbox-ssh.mjs`, also downloadable directly from `GET /cli/kernbox-ssh`) using a built-in RFC 6455 WebSocket client (`Authorization: Bearer kbx_...`) over `WS /ws/instances/:idOrName/tcp/:port`.
  - 1-click guest OpenSSH setup via the topbar **💻 SSH** modal, `POST /api/instances/:id/ssh/setup`, or MCP `kernbox_setup_ssh` — installs `openssh-server` on Alpine/Debian, locks down key-only auth (`PasswordAuthentication no`), validates/writes SSH public keys (`~/.ssh/authorized_keys`), persists host keys on `kwdata.img`, and prints ready-to-paste `~/.ssh/config` blocks (`kernbox-ssh config ...`) plus local port forwarding (`kernbox-ssh forward ...`).
  - Automatically wakes hibernated VMs on SSH connect and enforces `exec`/`full` PAT scopes (rejecting read-only tokens with `403`).
- **OCI Image Import (`linux/arm64`) — Zero Docker Daemon, 100% Cloudron-Safe**:
  - Pure-Node, SSRF-safe OCI Distribution v2 registry puller (`src/server/oci-importer.ts`) for Docker Hub, GHCR, Quay, MCR, GCR, and private registries (Bearer + Basic auth) with multi-arch Image Index `linux/arm64` resolution, SHA-256 verification, PAX/GNU tar + OCI whiteout (`.wh.*`, `.wh..wh..opq`) extraction, and unprivileged `mkfs.ext4 -L kwroot -d` image building (no Docker daemon, no root, no loop/FUSE mounts).
  - Automatically injects unkernel boot metadata (`/usr/lib/kw-distro`, `/usr/lib/kw-image`), universal `/usr/local/sbin/kw-init`, `user` account, and `/etc/profile.d/kernbox-oci-env.sh` from OCI `Config.Env`, while preserving `ExposedPorts` and default startup commands.
  - Import via **Templates → 🐳 Import OCI Image (linux/arm64)**, `POST /api/templates/import-oci`, or MCP `kernbox_import_oci_image` (with MCP Task support and configurable `MAX_OCI_IMPORT_MB`).
- **Git Repository & `devcontainer.json` Workspaces („Self-Hosted Codespaces“)**:
  - Open any HTTPS Git repository (or `github:owner/repo` shorthand) via **📂 Open Git Repo / Devcontainer**, `POST /api/workspaces/import-git`, or MCP `kernbox_open_repo`.
  - Kernbox checks out the repository in `/work` and discovers `.devcontainer/devcontainer.json`. For trusted repositories, opt in to `useDevcontainerImage` to reuse your own cached template or import the `linux/arm64` image. Enable `runPostCreate` to apply the repository environment, run `postCreateCommand` once on first boot, then launch `postStartCommand` on each fresh boot. Both options default to false because guest code can access VM secrets.
- **Native Multi-Window Wayland Desktop (`wland`) & `/dev/fb0` Computer-Use Desktop**:
  - Choose per instance between **`🖥️ Framebuffer (/dev/fb0)`** (Xorg/Openbox, 60 FPS Browser-VM / WebSocket deltas, plus PNG screenshots & batch `evdev` input for AI agents via `kernbox_screenshot` & `kernbox_desktop_input`) and **`🪟 Wayland (wland)`** (native multi-window WebAssembly compositor in the browser via `wland/client` + `wland/keymaps` with taskbar & XKB keymap switcher).
  - Bundles the static Linux ARM64 `wlandr` relay offline (`wlandr-linux-arm64.br` extracted into `<DATA_DIR>/cache/bin/wlandr-<ver>/wlandr`, mounted read-only at `/usr/lib/kw/wlandr` with `/dev/kwshm`), supporting both **Server-Compute** (`WS /ws/instances/:id/wayland` multiplexing `vsock:1023` + `deflate-raw` compressed `/dev/kwshm` reads) and **Browser-Compute** (direct zero-copy `createStreamLink` + `vm.shm`), complete with a built-in **🪟 Wayland Desktop (Debian)** Blueprint preset.
- **Cloudron & Standalone Docker Ready (Generic OIDC + Built-In Local Auth)**:
  - Runs natively as a **Cloudron Community App** (`CloudronManifest.json`, `Dockerfile`, `start.sh` with automatic Cloudron OIDC & backups) **or** standalone anywhere via **`Dockerfile.standalone` + `docker-compose.yml`** (Docker Compose, Coolify, Dokploy, Unraid, Kubernetes).
  - Supports **Cloudron OIDC**, **Generic OIDC** (Authentik, Authelia, Keycloak, Pocket ID, Zitadel, Google — with `client_secret_post`/`client_secret_basic`/public PKCE, custom `OIDC_SCOPES`, `OIDC_USERNAME_CLAIM`, and `OIDC_ALLOWED_GROUPS`), and built-in **Local Auth** (`scrypt` passwords, admin seeding, brute-force rate limiting, optional signup, disabled by default on Cloudron).
- **Auto-Hibernate (Scale-to-Zero) & Transparent Wake-on-Request**:
  - Hibernate any running Server-VM manually (`💤 Hibernate`, `POST /api/instances/:id/hibernate`, `kernbox_hibernate_instance`) or automatically on idle (`autoHibernate`, per-instance `idleTimeoutMinutes`) — dropping clean page caches and saving a live RAM checkpoint in-place on `kwdata.img` (zero disk duplication, **0 B guest RAM in use**).
  - Wakes seamlessly with single-flight request coalescing on custom domains, wildcard previews, `/preview/`, `/share/`, `kernbox-ssh` TCP tunnels, MCP/REST calls, terminal/display WebSockets, and inter-VM mesh peer connections — preserving live processes and `/tmp` RAM state (with configurable `PUBLIC_WAKE_RATE_LIMIT` DoS protection).
- **Custom Alias Domains & Automatic Wildcard Subdomain Routing (`multiDomain: true`)**: Attach Cloudron Alias domains / reverse-proxy domains (e.g. `zeronet.yourdomain.com`) or a wildcard alias (`*.apps.yourdomain.com` via `PREVIEW_WILDCARD_DOMAIN`) to route any guest TCP port directly at root `/` over HTTP + WebSockets **without** `CSP: sandbox` — enabling root-path apps with iframes and cookies (ZeroNetX + Tor, Grafana, code-server, JupyterLab, Next.js) while strictly isolating them from Kernbox's own origin and session.
- **Full WebSocket Upgrade Passthrough on `/preview/` & `/share/`**: Bidirectional raw HTTP Upgrade / WebSocket proxying over vsock (`vm.connect(port)`) lets interactive apps like **OpenTerminal, Vite/Next.js HMR, code-server, JupyterLab, Streamlit, Gradio, and ttyd** work seamlessly through both private previews and public share links — with cookie/auth header stripping and strict origin/sandbox enforcement.
- **Built-in In-Guest Host CLI (`kernbox`)**: Every Server-VM includes `/run/kw/bin/kernbox` (via `vm.addCommand`) so scripts and AI agents inside the sandbox can interact directly with Kernbox:
  - `kernbox info` — show instance metadata, CPUs, RAM, mesh DNS & `/shared` status
  - `kernbox peers` — list your running peer VMs reachable on `*.kernbox.local`
  - `kernbox ports` — list listening TCP ports detected inside the VM
  - `kernbox snapshot [list|create]` — trigger live RAM + disk checkpoints from inside the guest
  - `kernbox share <port> [ttl]` — mint a revocable public `/share/<token>/` link directly from the shell
  - `kernbox notify [--info|--success|--error] <msg>` — push live toast notifications straight into the Kernbox Web UI
- **Auto-Port Detection & Built-in Inline `/work` Code Editor**:
  - Live `/proc/net/tcp` + `tcp6` scanning (`GET /api/instances/:id/ports`) surfaces active guest servers as 1-click **`🌐 :PORT`** preview & share chips in the top bar and Preview modal.
  - Edit or create scripts, YAML, JSON, Markdown, and `.sh` files directly in `/work` via the built-in modal Code/Text Editor (`GET`/`PUT /api/instances/:id/files/content`) with `Tab` 2-space indent, `Ctrl/Cmd+S` save, unsaved-change protection, and automatic binary-file detection.
- **Per-User Shared Folder (`/shared`) Across Server-VMs**: Opt-in per instance (`Off`, `Read-Only`, `Read-Write`) to mount a strictly per-user host directory (`<DATA_DIR>/users/<user>/shared/`) at `/shared` across multiple Server-VMs for sharing caches, datasets, or agent artifacts without exposing files to other users.
- **Reusable Custom Templates & Blueprint Builder (Server + Browser-VM)**: Save any configured instance via **⋯ → 📦 Save as Template** (private or shared, secrets excluded), import `linux/arm64` OCI images, or build golden images declaratively from a `setup.sh` recipe with live streaming logs, in-place recipe editing (`✎ Edit`), automatic package-cache cleanup & 1-click rebuilds — including starter presets for **🚀 Rakazo Agent Sandbox (Alpine & Debian)**, **🖥️ Computer-Use Desktop (Debian)**, **🪟 Wayland Desktop (Debian)**, Agent Toolkits, Node+Python, and **🧅 ZeroNetX + Tor**. Templates also stream cleanly to **💻 Browser-VMs** as cached gzipped `kwsparse` images (`GET /api/templates/:id/disk.kwsparse`).
- **Hybrid Compute (☁️ Server + 💻 Browser-VM) with Local Snapshots & Hardware Passthrough**:
  - Run on your server (always-on, auto-hibernate, MCP, REST `/exec`, live VM snapshots, public shares, NetBird, `/shared`, OCI templates) **or** offload 100% of CPU & RAM locally to the user's browser via `unkernel/web`.
  - **Local Browser Live Checkpoints**: Capture & instantly restore Browser-VM RAM + disk state in local OPFS/IndexedDB with detachable PTY survival.
  - **Browser Hardware Passthrough**: Opt-in per Browser-VM to connect **Web Serial** (`/dev/ttyACM0`), **WebUSB**, and **Web Bluetooth LE** (`hci0`) devices directly from Chrome/Edge via the **🔌 Hardware** modal.
- **Live VM Snapshots with Seamless Terminal Survival**: Capture gzip-compressed live RAM + sparse timestamp-preserved `ext4` disk checkpoints (`POST /api/instances/:id/snapshots`) and roll back in ~1–2s — with `detachable` PTY sessions automatically re-attached (`vm.attach()`) so running shells, editors, and dev servers continue seamlessly after restore.
- **REST API, Streaming `/exec`, Binary `guest-files`, OpenAPI 3.1 & Built-in MCP 2026 Server (`/mcp`, 31 Tools)**:
  - Authenticate with **OAuth 2.1** (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, RFC 7591 DCR `/oauth/register`, PKCE `S256` `/oauth/authorize` + `/oauth/token` + `/oauth/revoke`, `kbo_` tokens isolated to `/mcp`) **or** scoped Personal Access Tokens (`kbx_...` with `read`, `exec`, or `full` scopes, SHA-256 hashed, unable to read/modify secrets or mint new tokens).
  - Synchronous JSON **and** live NDJSON streaming (`stream: true` or `Accept: application/x-ndjson`) on `POST /api/instances/:id/exec` with `command`/`shell`, explicit `argv`, custom `env`, `cwd`, `autoStart`, configurable `timeoutMs`, and output truncation caps.
  - Binary-safe `/work` file automation (`GET`/`POST /api/instances/:id/guest-files`, up to 16 MiB base64 with symlink-escape rejection and `executable` bit control) plus PNG framebuffer capture (`POST /api/instances/:id/screenshot`) and batch GUI `evdev` actions (`POST /api/instances/:id/display/actions`).
  - Built-in JSON-RPC 2.0 Streamable HTTP **MCP 2026** server (`2026-07-28` .. `2025-03-26` negotiation, `Mcp-Session-Id` sessions) at `/mcp` exposing **31 scope-filtered tools** (including `kernbox_open_repo`, `kernbox_setup_ssh`, `kernbox_import_oci_image`, `kernbox_hibernate_instance`, `kernbox_screenshot`, `kernbox_desktop_input`, custom domains, template builds, snapshots & exec), **MCP Tasks** (`tasks/*` + `params.task`), **MCP Elicitation** confirmation guards, **MCP Resources** (`kernbox://...`), and **MCP Prompts** (4 built-in agent playbooks), plus OpenAPI 3.1 spec at `GET /api/openapi.json`.
  - Address instances by either their copyable full ID (`devbox-1a2b3c4d`) or their unique box name (`devbox`) across REST API, `/preview`, `kernbox-ssh`, and MCP.
- **Always-On, Auto-Boot & Startup Commands**: Per-instance **Keep running** (exempt from idle stop/hibernate), **Auto-start after container/app restart**, and an optional **Startup Command** (with 1-click `/work/boot.sh`, **Gitea Runner**, and **☸️ k3s** presets) executed in `/work` inside a dedicated `⚡ Startup` tab.
- **Sparse Instance Export & Chunked Import (`.kernbox.tar.gz`)**: Stream any instance (`manifest.json`, sparse-encoded `kwdata.img` OS overlay, and `/work`, intentionally excluding secrets & VPN credentials) as a compact `.kernbox.tar.gz` archive and re-import it via 4 MiB chunked uploads (Cloudflare 100 MB proxy-safe) with Zip-Slip and symlink escape protection.
- **Multi-Core SMP, Pre-Compiled Wasm Cache & Brotli Delivery (`unkernel 0.3.0-261211`)**: Runs each VM in its own `SharedArrayBuffer`-backed worker thread with 1–4 SMP vCPUs, cached pre-compiled UP/SMP `WebAssembly.Module` instances (`loadKernelModule`), runtime aarch64-to-Wasm JIT compilation, `TCP_NODELAY` zero-latency WebSockets, split `@xterm` vendor chunks, and pre-compressed Brotli/Gzip delivery for both `/unkernel/*` and `/assets/*`.
- **AES-256-GCM Encrypted Secret Vault**: Per-user encrypted secrets (HKDF-SHA256 derived keys + authenticated GCM with user/scope/name AAD). Write-only UI with global secrets, per-instance overrides, and bulk `.env` paste import. Injected RAM-only as `$ENV_VAR` in shells and live read-only files at `/run/kernbox/secrets/<NAME>` — never stored in `kwdata.img`, cloned, or exported.
- **Termius-Style Mobile PWA**: Installable Progressive Web App (`manifest.webmanifest` + Service Worker + iOS/Android icons) with a sticky extra-keys bar (`⚡` Snippets, `Paste`, `Copy`, `ESC`, `TAB`, sticky `CTRL`/`ALT`, `^C`, arrow keys, shell symbols), iOS keyboard-aware `visualViewport` sizing, swipeable slide-over instance drawer, and native bottom-sheet menus.
- **ARMv8.3 Binary Compatibility Helper (`kernbox-compat`)**: Built-in guest command that patches ARMv8.3-A `FEAT_LRCPC` (`ldapr`/`ldaprb`/`ldaprh`) instructions in third-party aarch64 ELF binaries to semantically equivalent ARMv8.0-A (`ldar`/`ldarb`/`ldarh`) instructions in-place with constant ~2 MiB streaming memory.
- **Private Inter-VM Mesh (`<name>.kernbox.local`)**: Zero-config internal TCP networking strictly between a user's own running VMs over vsock (with transparent auto-wake of hibernated peers) — isolated per user with no host port exposure.
- **Per-Instance Tailscale / Headscale & NetBird Mesh VPN**: Connect individual VMs directly to **Tailscale**, **Headscale**, or **NetBird** (Cloud or self-hosted) via interactive browser SSO login or AES-256-GCM encrypted auth/setup keys (`tailscale.enc.json` / `netbird.enc.json`, never exported or cloned), with persistent encrypted node identities, SSRF-checked custom control/management URLs, live Exit Node switching (Tailscale), and `Force Relay` over HTTPS/WebSocket (NetBird).
- **SSRF-Safe Outbound Networking (TCP + UDP)**: In-process authenticated Wisp v1 relay forwarding TCP and UDP while blocking loopback, RFC1918, link-local/metadata, NAT64, IPv6 ULA, and internal IP ranges by default — with optional `ALLOWED_PRIVATE_HOSTS` hostname allowlisting for sibling internal apps (while unconditionally blocking `169.254.169.254` / cloud metadata).

---

## Architecture

```
Browser / Mobile PWA (xterm.js + wland Wayland WASM Compositor + Inline /work Editor + Local Browser-VM)
   OR VS Code / Cursor Remote-SSH (`kernbox-ssh` -> WS /ws/instances/:id/tcp/:port)
   OR AI Agents / Rakazo / n8n / curl (OAuth 2.1 kbo_... or Bearer kbx_... -> REST API & /mcp [30 tools])
        │  HTTPS + WebSocket (Cloudron/Generic OIDC, Local Auth Cookie, OAuth 2.1, or Scoped PAT)
        ▼
Kernbox Node.js >= 24 Server (unprivileged cloudron:cloudron on Cloudron, or node on Docker)
  ├── Domain Host Router  → Isolated Custom/Alias & Wildcard Subdomain proxy at / (HTTP + WS + Wake-on-Request)
  ├── AuthService         → Cloudron/Generic OIDC (PKCE + RS256 JWKS) + Local Auth (scrypt) + Scoped PATs
  ├── McpOAuthService     → RFC 9728 / 8414 / 7591 DCR + PKCE S256 OAuth 2.1 Authorization Server for /mcp
  ├── SecretVault         → AES-256-GCM + HKDF-SHA256 per-user vault
  ├── Tailscale & NetBird → AES-256-GCM encrypted credentials/identities (tailscale.enc.json / netbird.enc.json)
  ├── Preview, Share, TCP → HTTP/WS Upgrade vsock proxy (/preview/ & /share/) + SSH/TCP WS tunnel (/ws/.../tcp/:port)
  ├── OCI & Templates     → Pure-Node OCI v2 linux/arm64 puller (mkfs.ext4 -d) + Blueprint Builder + kwsparse export
  ├── Wayland Bridge      → Multiplexed WS /ws/.../wayland (vsock:1023 + /dev/kwshm deflate-raw) + offline wlandr
  ├── Archive Engine      → Streaming sparse .kernbox.tar.gz export + 4 MiB chunked import
  ├── MCP 2026 & OpenAPI  → Streamable HTTP (/mcp: 30 tools, Tasks, Elicitation, Resources, Prompts) + /api/openapi.json
  ├── VmManager           → 1 SMP WorkerKernel thread per VM + Auto-Hibernate/Wake + Tailscale/NetBird
  │     ├── Base distro   → Read-only alpine.erofs / debian.erofs OR imported OCI distro.ext4 (LABEL=kwroot)
  │     ├── OS overlay    → <DATA_DIR>/users/<uid>/instances/<id>/kwdata.img (+ in-place hibernate RAM checkpoint)
  │     ├── 9p /work      → <DATA_DIR>/users/<uid>/instances/<id>/work/ (+ inline Code Editor & guest-files)
  │     ├── 9p /shared    → Optional per-user <DATA_DIR>/users/<uid>/shared/ (off | ro | rw)
  │     ├── 9p secrets    → RAM-only read-only MemoryFs at /run/kernbox/secrets
  │     ├── Host commands → kernbox (info/peers/ports/snapshot/share/notify) & kernbox-compat
  │     └── PTY, Exec, UI → Startup/shell PTYs + JSON/NDJSON /exec + /dev/fb0 PNG/evdev + /dev/kwshm Wayland
  └── SafeWispServer      → Authenticated Wisp relay: SSRF-safe internet + ALLOWED_PRIVATE_HOSTS + *.kernbox.local mesh
```

---

## Installing on Cloudron

### Prerequisites

- A Cloudron server (**v10.0+** required for Community App `CloudronVersions.json` installs)
- For CLI installs/builds: the [Cloudron CLI](https://docs.cloudron.io/packaging/cli/) (`npm install -g cloudron`) logged into your Cloudron instance

### Quick Install via Cloudron Community App URL (Recommended)

In your Cloudron Dashboard (**App Store → Custom / Community App**) or via the Cloudron CLI, use the `CloudronVersions.json` URL:

```text
https://raw.githubusercontent.com/patattzel/kernbox/main/CloudronVersions.json
```

Or via Cloudron CLI:

```bash
cloudron install --versions-url https://raw.githubusercontent.com/patattzel/kernbox/main/CloudronVersions.json --location kernbox.yourdomain.com
```

Or directly from the pre-built GHCR image:

```bash
cloudron install --image ghcr.io/patattzel/kernbox:latest --location kernbox.yourdomain.com
```

### Build & Install from Source

```bash
git clone https://github.com/patattzel/kernbox.git
cd kernbox

# Build and push your own Cloudron app image (pre-bundles Alpine Linux)
cloudron build --set-repository ghcr.io/<your-user>/kernbox

# Install onto your Cloudron server (automatically wires OIDC SSO + /app/data)
cloudron install --location kernbox.yourdomain.com
```

> **Optional: Pre-bundle Debian too**
> By default, the Docker build pre-bundles Alpine (~4 MB) into `/app/code/distros` so Alpine boots instantly offline, while Debian (~78 MB) downloads on first use into `/app/data/cache/distros`. To bake both into the image:
> ```bash
> docker build --build-arg PREFETCH_DISTROS="alpine debian" -t ghcr.io/<your-user>/kernbox:0.21.7 .
> ```

---

## Installing Standalone (Docker Compose, Coolify, Dokploy, Unraid)

Kernbox runs completely standalone without Cloudron using `Dockerfile.standalone` and `docker-compose.yml` (the root `Dockerfile`, `start.sh`, and `CloudronManifest.json` remain dedicated to Cloudron):

```bash
git clone https://github.com/patattzel/kernbox.git
cd kernbox
cp .env.standalone.example .env
chmod 600 .env
# Set APP_ORIGIN and both LOCAL_AUTH_ADMIN_USER and LOCAL_AUTH_ADMIN_PASSWORD in .env
docker compose up -d --build
```

- **First Docker start** — Set a unique administrator name and strong password in `.env` before starting an empty volume. The container refuses to start with local authentication and no administrator. Sign in, then remove both bootstrap values from `.env` and run `docker compose up -d --force-recreate`. The account persists in `/data`. For OIDC alone, set `LOCAL_AUTH_ENABLED=false` and configure the identity provider.
- **Upgrading to 0.21.2** — Compose publishes on `127.0.0.1` by default. A proxy on the same host can use this address. For a separate proxy, use a shared Docker network or set `KERNBOX_BIND` to a protected interface and restrict access to your proxy. Set `APP_ORIGIN` to the exact external URL. Existing local accounts need no reseeding.
- **Generic OIDC SSO:** Set `OIDC_ISSUER`, `OIDC_CLIENT_ID`, and `OIDC_CLIENT_SECRET` (plus optional `OIDC_PROVIDER_NAME`, `OIDC_SCOPES`, `OIDC_CLIENT_AUTH_METHOD=client_secret_basic|client_secret_post|none`, `OIDC_USERNAME_CLAIM`, `OIDC_GROUPS_CLAIM`, `OIDC_ALLOWED_GROUPS`) to authenticate via **Authentik, Authelia, Keycloak, Pocket ID, Zitadel, or Google**.
- **Hardened unprivileged container:** Runs as non-root `node` with `no-new-privileges:true`, persistent `/data` volume, and `/health` healthcheck. Place behind Caddy, Traefik, or Nginx Proxy Manager for TLS.

### Run directly on macOS or Linux

Use Node.js ≥ 24.20.0. Install e2fsprogs for image imports and disk expansion.

```bash
npm ci
npm run build
./bin/kernbox.mjs doctor
./bin/kernbox.mjs start --port 3000 --local-auth
```

Open `http://127.0.0.1:3000` to create your first administrator. The default data directory is `~/.local/share/kernbox`. Development authentication is limited to loopback. Never expose it through a reverse proxy.

### Debian or Ubuntu with systemd

Run `sudo bash deploy/systemd/install-linux.sh` from a trusted checkout. The installer runs as root and builds the configured Git branch or tag (`KERNBOX_REF`, default `main`). The service runs as `kernbox`. Upgrades preserve `/etc/kernbox/kernbox.env`, data in `/var/lib/kernbox` and a copy of the previous checkout under `/opt/kernbox-previous.*`. Check available disk space before upgrading.

For Proxmox VE, run `bash deploy/proxmox/create-lxc.sh` on the host to install the service in a new unprivileged Debian 12 container. Use `pct enter <CTID>` to configure it.

The service listens on loopback. For remote setup, tunnel port 3000 to localhost or set both `LOCAL_AUTH_ADMIN_USER` and `LOCAL_AUTH_ADMIN_PASSWORD` in `/etc/kernbox/kernbox.env`. Set `APP_ORIGIN` to the public HTTPS origin and put a reverse proxy in front of the service. Apply changes with `systemctl restart kernbox`.

### Kubernetes with Helm

Build the standalone image and push it to a registry accessible to the cluster. Replace the example registry below. Create a Kubernetes Secret called `kernbox-admin` in the `kernbox` namespace with keys `LOCAL_AUTH_ADMIN_USER` and `LOCAL_AUTH_ADMIN_PASSWORD` before installation.

```bash
repo=registry.example.com/kernbox-standalone
tag=$(git rev-parse --short HEAD)
docker build -f Dockerfile.standalone -t "$repo:$tag" .
docker push "$repo:$tag"
helm upgrade --install kernbox ./deploy/helm/kernbox --namespace kernbox \
  --set-string image.repository="$repo",image.tag="$tag",existingSecret=kernbox-admin
kubectl -n kernbox port-forward svc/kernbox 3000:3000
```

Open `http://localhost:3000`. For ingress, configure `config.appOrigin`, matching ingress hosts and TLS. The chart uses one replica with a read-only root filesystem and retains the data PVC on uninstall. Restart the deployment after changing the Secret.

---

### Configuration Reference (`/app/data/env.sh` on Cloudron or `.env` on Docker)

On Cloudron, edit the existing `/app/data/env.sh` in File Manager and restart Kernbox. For Compose, update `.env` and run `docker compose up -d`. See the [quota guide](https://patattzel.github.io/kernbox/guide/getting-started#count-quotas) for systemd, CLI, Helm and verification.

**Upgrading to 0.21.5** — Review the four count quotas below before upgrading. Positive values above the old ceilings now take effect. An explicit `0` now means unlimited for that count (previously treated as `1`). Keep finite limits on shared hosts. To allow 80 simultaneous server VMs, set both `MAX_INSTANCES_PER_USER` and `MAX_RUNNING_PER_USER` to at least `80`. Stopped and hibernated instances still need storage slots. The dashboard shows unlimited counts as `∞`.

| Variable | Default | Description |
| --- | --- | --- |
| `MAX_INSTANCES_PER_USER` | `12` | Stored instances per user, including Browser compute (`0` unlimited) |
| `MAX_RUNNING_PER_USER` | `3` | Concurrent server VMs per user, including starts and wakes (`0` unlimited) |
| `MAX_TEMPLATES_PER_USER` | `16` | Owned custom templates per user (`0` unlimited) |
| `MIN_MEMORY_MIB` / `DEFAULT_MEMORY_MIB` / `MAX_MEMORY_MIB` | `128` / `512` / `2048` | Guest RAM bounds (MiB) |
| `DEFAULT_CPUS` / `MAX_CPUS_PER_INSTANCE` | `2` / `4` | Default and max SMP vCPUs per instance |
| `DEFAULT_DISK_GIB` / `MAX_DISK_GIB` | `4` / `32` | Default and max sparse OS overlay disk (`kwdata.img`, up to `256`) |
| `IDLE_TIMEOUT_MINUTES` | `30` | Default idle timeout in minutes (`0` disables globally; overrideable per VM via **Keep running** or `idleTimeoutMinutes`) |
| `DEFAULT_AUTO_HIBERNATE` | `false` (Compose and Helm use `true`) | Default `autoHibernate` setting for newly created instances (save live RAM checkpoint & free 100% RAM on idle instead of stopping) |
| `WAKE_TIMEOUT_MS` | `30000` | Maximum milliseconds to wait when waking a hibernated VM for incoming HTTP/WS traffic |
| `PUBLIC_WAKE_RATE_LIMIT` | `10` | Per-instance rate limit for unauthenticated Wake-on-Request triggers on public custom domains & `/share/` links |
| `OCI_TRUSTED_TOKEN_ORIGINS` | *(empty)* | Comma-separated [HTTPS registry and token service pairs](https://patattzel.github.io/kernbox/guide/templates-and-blueprints.html), e.g. `https://registry.example=https://auth.example` |
| `MCP_REGISTRATION_ENABLED` | `true` | Set to `false` to stop new dynamic registrations without revoking existing grants |
| `MCP_ADMIN_OIDC_SUBJECTS` | *(empty)* | Comma-separated OIDC subject IDs allowed to [review pending clients and pause new registrations for 15 minutes](https://patattzel.github.io/kernbox/guide/api-and-mcp.html) in **API & MCP** |
| `LOCAL_AUTH_ENABLED` | `false` *(Cloudron)* / `true` *(Docker)* | Enable built-in username/password accounts (`scrypt`, rate-limited, admin seeding) |
| `LOCAL_AUTH_ALLOW_SIGNUP` | `false` | Allow unauthenticated visitors to self-register local accounts |
| `LOCAL_AUTH_ADMIN_USER` / `LOCAL_AUTH_ADMIN_PASSWORD` | *(empty)* | Required on fresh Docker volumes with local authentication |
| `OIDC_ISSUER` / `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | *(auto on Cloudron)* | Generic OIDC provider configuration (Authentik, Authelia, Keycloak, Pocket ID, Zitadel, Google) |
| `OIDC_CLIENT_AUTH_METHOD` | `client_secret_post` | Token endpoint auth method: `client_secret_post`, `client_secret_basic`, or `none` (public PKCE) |
| `OIDC_SCOPES` / `OIDC_USERNAME_CLAIM` / `OIDC_ALLOWED_GROUPS` | `openid profile email` | Customize OIDC scopes, username claim, and optional group allowlist (`OIDC_GROUPS_CLAIM=groups`) |
| `BLUEPRINT_BUILD_TIMEOUT_MINUTES` | `20` | Blueprint Builder recipe timeout in minutes (`1`–`60`; Debian builds default to `1024 MiB` RAM) |
| `MAX_OCI_IMPORT_MB` | `1536` | Maximum unpacked OCI `linux/arm64` rootfs size per imported template (MiB) |
| `MAX_UPLOAD_MB` / `MAX_IMPORT_MB` | `50` / `500` | Max `/work` file upload size and `.kernbox.tar.gz` archive import size (MiB) |
| `MAX_SNAPSHOTS_PER_INSTANCE` | `8` | Saved RAM+disk snapshots per instance (`0` unlimited) |
| `ALLOW_PRIVATE_NETWORK` | `false` | Allow guests to connect to RFC1918/loopback IPs (keep `false` on multi-user servers!) |
| `ALLOWED_PRIVATE_HOSTS` | *(empty)* | Optional comma-separated hostnames or `*.domain` patterns (e.g. `rakazo.yourdomain.com`) that guest VMs may reach even when hairpin/internal DNS resolves to RFC1918/Docker IPs (`169.254.169.254` / cloud metadata and direct IP literals remain unconditionally blocked) |
| `WISP_MAX_STREAMS` | `256` | Maximum concurrent outbound TCP/UDP streams per VM through the Wisp relay (increase for P2P/Tor) |
| `PREVIEW_WILDCARD_DOMAIN` | *(auto)* | Base domain for automatic private root-path URLs (`https://<port>-<id>.<wildcard>/`). Auto-detected from `CLOUDRON_ALIAS_DOMAINS` / `ALIAS_DOMAINS` when a `*.domain` alias is configured |
| `ALLOWED_CUSTOM_DOMAINS` | *(empty)* | Optional comma-separated allowlist of exact domains or wildcards (e.g. `zeronet.yourdomain.com,*.apps.yourdomain.com`) |
| `MAX_DOMAINS_PER_USER` | `5` | Explicit domain routes per user (0–50, `0` disables new bindings) |
| `ALLOW_PUBLIC_DOMAIN_ROUTES` | `true` | Allow users to set `public` (no-login) access on custom domain routes (`false` enforces private owner-only auth) |
| `TRUST_PROXY_IPS` | *(auto)* | Comma-separated reverse-proxy IPs for Express `trust proxy` (defaults to `CLOUDRON_PROXY_IP` on Cloudron) |
| `SECRETS_MASTER_KEY` | *(auto)* | Optional 64-char hex master key for AES-256-GCM Secret Vault (defaults to `<DATA_DIR>/.secrets-master-key`) |

---

## SSH-over-WebSocket CLI (`kernbox-ssh` for VS Code & Cursor Remote-SSH)

Connect VS Code Remote-SSH, Cursor, or your local terminal directly into any Server-VM over HTTPS/WebSocket — no open SSH ports required, and hibernated VMs wake automatically:

```bash
# 1. Download the zero-dependency CLI (requires Node.js >= 18)
curl -fsSL https://kernbox.yourdomain.com/cli/kernbox-ssh -o ~/.local/bin/kernbox-ssh
chmod +x ~/.local/bin/kernbox-ssh

# 2. In Kernbox UI: click "💻 SSH" on your instance, paste your ~/.ssh/id_ed25519.pub, and click Setup SSH
# 3. Generate a ready-to-use ~/.ssh/config entry for VS Code / Cursor Remote-SSH
kernbox-ssh config devbox --url https://kernbox.yourdomain.com --token kbx_YOUR_TOKEN --alias kernbox-devbox >> ~/.ssh/config

# 4. Connect via SSH, VS Code Remote-SSH ("kernbox-devbox"), or forward a local port
ssh kernbox-devbox
kernbox-ssh forward devbox 8080:8080 --url https://kernbox.yourdomain.com --token kbx_YOUR_TOKEN
```

---

## REST API & MCP 2026 Server (Rakazo, Claude, Antigravity, Cursor, n8n)

1. **Zero-Config MCP OAuth 2.1** *(recommended for Claude Desktop, Cursor, Antigravity & modern MCP clients)*:
   Simply point your MCP client at `https://kernbox.yourdomain.com/mcp`. On `401 Unauthorized`, Kernbox returns an RFC 9728 `WWW-Authenticate` header pointing to `/.well-known/oauth-protected-resource` → `/.well-known/oauth-authorization-server`, supports **RFC 7591 Dynamic Client Registration** (`/oauth/register`), **PKCE `S256` Authorization Code + Consent UI** (`/oauth/authorize`), **Refresh Token Rotation** (`/oauth/token`), and **RFC 7009 Revocation** (`/oauth/revoke`). Issued `kbo_...` tokens are strictly isolated to `/mcp`.
2. **Or Scoped Personal Access Tokens (`kbx_...`)** *(ideal for scripts, `curl`, CI, n8n, Rakazo, `kernbox-ssh`)*:
   Open **🔌 API / MCP** in the sidebar footer and generate a token:
   - `read` — list/inspect instances, snapshots, capture `/dev/fb0` PNG screenshots, list/read `/work` files, export `.kernbox.tar.gz` archives
   - `exec` — start/stop/hibernate/wake instances, SSH-over-WebSocket tunnels (`kernbox-ssh`), `POST /api/instances/:id/ssh/setup`, manage snapshots, run `POST /api/instances/:id/exec` (JSON or NDJSON stream), inject desktop `evdev` actions, write `/work` files, create public shares & domains
   - `full` — full lifecycle (create, update, clone, resize disk, reset, import, delete, template builds, OCI `linux/arm64` image imports)
3. **REST API Examples** (address instances by full ID or unique name; hibernated VMs wake automatically!):
   ```bash
   # Synchronous JSON exec & live NDJSON streaming exec
   curl -s -X POST "https://kernbox.yourdomain.com/api/instances/devbox/exec" \
     -H "Authorization: Bearer kbx_YOUR_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"command":"uname -a && nproc","shell":true,"cwd":"/work","autoStart":true}'

   # Import a linux/arm64 OCI image as a reusable template (no Docker daemon needed)
   curl -s -X POST "https://kernbox.yourdomain.com/api/templates/import-oci" \
     -H "Authorization: Bearer kbx_YOUR_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"image":"python:3.12-alpine","name":"python-312-oci"}'

   # Hibernate to 0 B RAM & wake on demand
   curl -s -X POST "https://kernbox.yourdomain.com/api/instances/devbox/hibernate" \
     -H "Authorization: Bearer kbx_YOUR_TOKEN"
   curl -s -X POST "https://kernbox.yourdomain.com/api/instances/devbox/wake" \
     -H "Authorization: Bearer kbx_YOUR_TOKEN" \
     -H "Content-Type: application/json" -d '{"waitForPort":8080}'

   # Computer-Use: /dev/fb0 PNG screenshot & batch evdev GUI actions
   curl -s -X POST "https://kernbox.yourdomain.com/api/instances/desktop/screenshot" \
     -H "Authorization: Bearer kbx_YOUR_TOKEN"
   curl -s -X POST "https://kernbox.yourdomain.com/api/instances/desktop/display/actions" \
     -H "Authorization: Bearer kbx_YOUR_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"actions":[{"type":"pointer","action":"click","x":0.5,"y":0.5},{"type":"type","text":"ls\n"}],"observe":true}'
   ```
4. **Streamable HTTP MCP 2026 (`2026-07-28` .. `2025-03-26`, 30 Tools, Tasks, Elicitation, Resources & Prompts)**:
   ```json
   {
     "mcpServers": {
       "kernbox": {
         "url": "https://kernbox.yourdomain.com/mcp",
         "headers": {
           "Authorization": "Bearer kbx_YOUR_TOKEN"
         }
       }
     }
   }
   ```
5. Full machine-readable OpenAPI 3.1 spec is served at `GET /api/openapi.json`.

---

## Private Inter-VM Mesh, Tailscale / Headscale & NetBird VPN

### Internal VM-to-VM Networking (`<name>.kernbox.local`)

Every running instance with networking enabled can connect directly over TCP to your other running instances — strictly isolated to your own Cloudron account, with zero port forwarding or configuration:

```sh
# From your "frontend" VM, call an API or database running on your "backend" VM:
curl http://backend.kernbox.local:8080/health
nc -zv redis.internal 6379
```

Both `<name>.kernbox.local` (slugified box name or full instance ID) and `<name>.internal` are supported; copy the exact hostname from **Settings → Private Mesh DNS**.

### Per-Instance Tailscale / Headscale Mesh VPN

Open **Settings → 🌐 Tailscale / Headscale Mesh VPN** on any instance to join it directly to your tailnet (powered by `unkernel`'s pure-JS Tailscale engine over WebSocket + DERP — no UDP or privileged container required):

- **Interactive Login**: Enable Tailscale, start the VM, and click the **`TS Login ↗`** chip in the top bar (or **Sign in to Tailscale ↗** in Settings).
- **Pre-Auth Key (Headless / Always-On)**: Paste a reusable or one-off Tailscale/Headscale auth key — stored write-only and encrypted with AES-256-GCM in `tailscale.enc.json` (excluded from clones and `.kernbox.tar.gz` exports).
- **Headscale & Exit Nodes**: Configure a custom `https://` Control URL (SSRF-validated), toggle **Accept routes** / **Ephemeral**, switch **Exit Nodes** live without restarting the VM, or reset the node identity at any time.

### Per-Instance NetBird Mesh VPN (Cloud & Self-Hosted)

Open **Settings → 🐦 NetBird Mesh VPN** on any instance to connect it to NetBird Cloud or your self-hosted NetBird management server over `unkernel`'s built-in `/dev/net/tun` kernel interface:

- **Zero Bloat & Verified Binary**: On first use, Kernbox downloads and caches the official static `netbird` Linux ARM64 binary once into `/app/data/cache/bin/` (pinned SHA-256 verified) and mounts it read-only into VMs — taking zero space inside `kwdata.img` and making `netbird status` available directly in your shell.
- **Interactive SSO Login or Encrypted Setup Key**: Leave Setup Key blank for 1-click **`NB Login ↗`** browser SSO login, or paste a Setup Key (encrypted AES-256-GCM in `netbird.enc.json` and passed via `NB_SETUP_KEY`, never CLI argv). Peer identity & WireGuard keys live RAM-only in `/var/lib/netbird` and persist encrypted at rest (never exported or cloned).
- **Self-Hosted & Cloudron-Friendly**: Supports custom `https://` Management URLs (SSRF-validated), **Force Relay** over HTTPS/WebSocket (on by default), **Disable DNS**, **Block inbound**, and **Reset Node Identity**.

---

## Using the Encrypted Secret Vault

1. Open **🔑 Secrets** in the sidebar footer for **global secrets** (shared across all your instances) or **`⋯ → Secrets`** in the top bar for **instance-specific secrets/overrides**.
2. Add keys individually or expand **Bulk import from `.env` snippet** to paste multiple `KEY=VALUE` lines at once.
3. Inside any shell in your playground:
   ```sh
   echo "$OPENAI_API_KEY"                  # injected into new shell environments
   cat /run/kernbox/secrets/OPENAI_API_KEY # live read-only RAM-only file (updates within ~1s)
   ```

---

## In-Guest Host CLI (`kernbox`)

Every running Server-VM includes the built-in **`kernbox`** command (`/run/kw/bin/kernbox`) bridged directly to the Kernbox host:

```sh
kernbox info                          # instance metadata, CPUs, RAM, mesh DNS & /shared mode
kernbox peers                         # list your other running VMs on *.kernbox.local
kernbox ports                         # list active listening TCP ports inside this VM
kernbox snapshot create pre-upgrade   # capture a live RAM + disk checkpoint from inside the guest
kernbox share 3000 1h                 # mint a revocable public /share/<token>/ URL (supports HTTP + WebSocket)
kernbox notify --success "Build done" # push a live toast notification to the Kernbox Web UI
```

---

## Running Third-Party ARMv8.3+ Binaries (`kernbox-compat`)

`unkernel`'s `kwemu` CPU emulator targets baseline **ARMv8.0-A** (plus FP, AdvSIMD, AES, PMULL, SHA, CRC32, and LSE atomics). Standard Alpine (`apk`) and Debian (`apt`) packages work out of the box, while some prebuilt third-party binaries compiled with ARMv8.3-A `FEAT_LRCPC` (`ldapr`) instructions (for example Google's Antigravity CLI `agy`) can trigger `Illegal instruction` (`SIGILL`).

Every Kernbox VM includes the built-in **`kernbox-compat`** command to rewrite `LDAPR` → `LDAR` safely in-place:

```sh
# Example: install & run Antigravity CLI on Alpine (use >= 1024 MiB RAM for extracting the 238 MB binary)
curl -fsSL https://antigravity.google/cli/install.sh | bash
kernbox-compat ~/.local/bin/agy && ~/.local/bin/agy install
agy --version
```

---

## Local Development (Without Cloudron)

Requirements: **Node.js >= 24** (for V8 WebAssembly JSPI support).

```bash
npm install
npm run prefetch-distros   # optional: caches Alpine locally into ./distros-cache
npm run build
npm start
```

Open `http://localhost:3000`. When `CLOUDRON_OIDC_ISSUER` is not set, Kernbox enables **Local Dev Mode** so you can sign in as different usernames (`alice`, `bob`, `developer`) to test multi-user isolation immediately.

```bash
npm run typecheck
npm run build
npm test
```

---

## Security Model

- **Read-Only Root Filesystem**: All runtime writes go strictly to `DATA_DIR` (`/app/data`) and `/tmp`.
- **Non-Root Container Process**: `start.sh` drops privileges via `gosu cloudron:cloudron` before launching Node.js.
- **Per-User Isolation, Scoped Tokens & Encrypted Credentials**: Every API route, file operation, secret vault entry, inter-VM mesh route (`*.kernbox.local`), port preview, MCP call, and WebSocket upgrade enforces authentication and strict per-user scoping with symlink-aware path traversal checks. API tokens are stored SHA-256 hashed and cannot read/modify secrets or mint new tokens; secrets, Tailscale credentials (`tailscale.enc.json`), and NetBird credentials/state (`netbird.enc.json`) are AES-256-GCM encrypted and excluded from clones and `.kernbox.tar.gz` exports.
- **CSWSH, CSRF & Preview/Share/Domain Isolation**: Strict `Origin` validation on cookie-authenticated mutating HTTP requests and WebSocket upgrades; primary session cookies use `__Host-kernbox_session` on HTTPS origins to block sibling/child subdomain cookie tossing. Subpath `/preview/:id/:port/*` and public `/share/:token/*` responses run in a `Content-Security-Policy: sandbox` opaque origin with cookies stripped. Custom alias domains and wildcard preview subdomains (`multiDomain: true`) are strictly isolated at the top-level Host Router (never reaching Kernbox `/api/*`, `/auth/*`, `/mcp`, or `/ws/*`), authenticate private routes via single-use 60s HMAC handoff tickets exchanged for host-only `__Host-kernbox_dom_auth` cookies, strip `Domain=` and `kernbox_*` names from guest `Set-Cookie` headers, strip Kernbox auth cookies before forwarding to guests, stream guest responses without heap buffering, and enforce HTTPS-only same-domain `Origin` checks on private mutating requests and WebSockets.
- **SSRF Protection**: Guest networking uses an internal loopback Wisp v1 relay (TCP + UDP, configurable `WISP_MAX_STREAMS`, default 256) protected by a per-process 256-bit secret token, numerically blocking IPv4 & IPv6 private, loopback, metadata (`169.254.169.254`), NAT64, 6to4, and Cloudron-internal IP ranges before opening sockets — and applies the same SSRF checks to custom Tailscale/Headscale `controlURL` and NetBird `managementURL` endpoints.
- **Clean Shutdowns**: Stopping an instance or receiving `SIGTERM` (e.g. before a Cloudron backup) calls `vm.sync()` followed by guest `poweroff` so `ext4` overlays flush cleanly.

---

## License

MIT — see [LICENSE](LICENSE). Powered by [unkernel](https://github.com/pithings/unkernel) (`MIT AND GPL-2.0-only`).
