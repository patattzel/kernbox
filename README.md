<p align="center">
  <img src="logo.svg" alt="Kernbox" width="96" height="96" />
</p>

<h1 align="center">Kernbox</h1>

<p align="center">
  <strong>Multi-user personal Linux playgrounds for Cloudron, powered by <a href="https://github.com/pithings/unkernel">unkernel</a>.</strong>
</p>

<p align="center">
  Boot isolated Alpine Linux, Debian 13, or BusyBox sandboxes in under a second — with Cloudron SSO login, multi-core SMP, AES-256-GCM encrypted secrets, persistent server-side storage in <code>/app/data</code>, instant instance switching, and automatic Cloudron backups.
</p>

<p align="center">
  <strong>📖 Full Documentation, Guides &amp; Examples:</strong> <a href="https://patattzel.github.io/kernbox/">https://patattzel.github.io/kernbox/</a>
</p>

---

## Screenshots & Video Showcases

- **Desktop Video Showcase (22s, 1280×800 MP4):** [`docs/showcase.mp4`](docs/showcase.mp4)
- **Custom Domains & ZeroNetX Blueprint Showcase (12s, 1280×760 MP4):** [`docs/showcase-domains.mp4`](docs/showcase-domains.mp4)
- **Mobile PWA Video Showcase (14s, Termius-Style Portrait MP4):** [`docs/showcase-mobile.mp4`](docs/showcase-mobile.mp4)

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
      <img src="docs/screenshot-templates.png" alt="Kernbox Custom Templates & Blueprint Builder modal with reusable Alpine Agent Toolkit golden image" /><br/>
      <sub>Custom Templates &amp; Declarative Blueprint Builder (Server &amp; Browser-VM)</sub>
    </td>
  </tr>
</table>

### Termius-Style Mobile PWA & Encrypted Secret Vault

<table>
  <tr>
    <td width="34%" align="center">
      <img src="docs/screenshot-mobile.png" alt="Kernbox Mobile PWA with Termius-style extra-keys bar" width="260" /><br/>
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

- **Personal Dev & Ops Sandbox on Cloudron:** Standard Cloudron containers run unprivileged with a read-only root filesystem. Kernbox gives you full `root` / `sudo`, `apk add` / `apt-get install`, and real Linux 7.x kernel semantics inside a safe, unprivileged Cloudron app.
- **Self-Hosted Code Sandbox for AI Agents & Automations (REST API + MCP):** Mint scoped Personal Access Tokens (`kbx_...`) and connect Rakazo, Claude, Antigravity, Cursor, n8n, or iOS Shortcuts via the built-in Streamable HTTP MCP server (`/mcp`, **27 tools**, including `/dev/fb0` vision screenshots & GUI input) or `POST /api/instances/:id/exec` (JSON & streaming NDJSON) to build golden images and spin up isolated Linux sandboxes on demand.
- **Always-On Background Services & Interactive WebSocket Apps:** Enable **Keep running** (`∞`), **Auto-start after restart** (`↻`), and a **Startup Command** to host ZeroNetX + Tor, OpenTerminal, code-server, JupyterLab, Streamlit, Gradio, ttyd, or Vite/Next.js dev servers over full bidirectional WebSocket previews, custom root-path domains, or public shares.
- **Multi-Distro Experimentation & Portable Snapshots:** Keep separate persistent instances side-by-side (`alpine-lab`, `debian-tools`, `scratch-box`), share datasets across your own VMs via `/shared`, capture live Server or Browser checkpoints, or export/import entire environments as compact sparse `.kernbox.tar.gz` archives (excluding secrets).
- **Web App Prototyping with Auto-Detected Ports, Custom Domains & Public Share Links:** Spin up any HTTP or WebSocket server on `127.0.0.1:<port>` inside your VM — Kernbox automatically detects listening ports (`🌐 :PORT`) for 1-click private preview (`/preview/<id>/<port>/`), isolated root-path Cloudron Alias domains / wildcard subdomains (`https://<port>-<id>.apps.yourdomain.com/`, no `CSP: sandbox`), or revocable, time-limited public URLs (`/share/<token>/`).
- **Browser-Local Linux & Hardware Lab (Web Serial, WebUSB, Web Bluetooth LE):** Run custom golden-image templates locally in your browser with instant OPFS/IDB snapshots and pass through real Arduino/ESP32 serial ports (`/dev/ttyACM0`), USB devices, or Bluetooth LE peripherals (`hci0`).

---

## Key Features

- **Custom Alias Domains & Automatic Wildcard Subdomain Routing (`multiDomain: true`)**: Attach Cloudron Alias domains (e.g. `zeronet.yourdomain.com`) or a wildcard alias (`*.apps.yourdomain.com` via `PREVIEW_WILDCARD_DOMAIN`) to route any guest TCP port directly at root `/` over HTTP + WebSockets **without** `CSP: sandbox` — enabling root-path apps with iframes and cookies (ZeroNetX + Tor, Grafana, code-server, JupyterLab, Next.js) while strictly isolating them from Kernbox's own origin and OIDC session.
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
- **Per-User Shared Folder (`/shared`) Across Server-VMs**: Opt-in per instance (`Off`, `Read-Only`, `Read-Write`) to mount a strictly per-user host directory (`/app/data/users/<user>/shared/`) at `/shared` across multiple Server-VMs for sharing caches, datasets, or agent artifacts without exposing files to other Cloudron users.
- **Reusable Custom Templates & Blueprint Builder (Server + Browser-VM)**: Save any configured instance (`git`, `uv`, Go CLI tools, OpenTerminal, etc.) via **⋯ → 📦 Save as Template** (private or shared across Cloudron users, secrets excluded) or build golden images declaratively from a `setup.sh` recipe with live streaming logs, in-place recipe editing (`✎ Edit`), automatic package-cache cleanup & 1-click rebuilds (including starter presets for **🚀 Rakazo Agent Sandbox**, Agent Toolkits, Node+Python, and **🧅 ZeroNetX + Tor**). Templates also stream cleanly to **💻 Browser-VMs** as cached gzipped `kwsparse` images (`GET /api/templates/:id/disk.kwsparse`).
- **Hybrid Compute (☁️ Server + 💻 Browser-VM) with Local Snapshots & Hardware Passthrough**:
  - Run on your Cloudron server (always-on, MCP, REST `/exec`, live VM snapshots, public shares, NetBird, `/shared`) **or** offload 100% of CPU & RAM locally to the user's browser via `unkernel/web`.
  - **Local Browser Live Checkpoints**: Capture & instantly restore Browser-VM RAM + disk state in local OPFS/IndexedDB with detachable PTY survival.
  - **Browser Hardware Passthrough**: Opt-in per Browser-VM to connect **Web Serial** (`/dev/ttyACM0`), **WebUSB**, and **Web Bluetooth LE** (`hci0`) devices directly from Chrome/Edge via the **🔌 Hardware** modal.
- **Live VM Snapshots with Seamless Terminal Survival**: Capture gzip-compressed live RAM + sparse timestamp-preserved `ext4` disk checkpoints (`POST /api/instances/:id/snapshots`) and roll back in ~1–2s — with `detachable` PTY sessions automatically re-attached (`vm.attach()`) so running shells, editors, and dev servers continue seamlessly after restore.
- **Native Graphical Linux Desktop (`🖥️ Desktop` via `/dev/fb0`)**: Enable a native framebuffer display (`800×600`, `1024×640`, `1280×720`) and 1:1 mouse/keyboard input per instance — rendering at 60 FPS directly from local `SharedArrayBuffer` in Browser-VMs, streaming compressed deflate-raw deltas over WebSocket (`WS /ws/instances/:id/display`), or exposing PNG screenshots & batch `evdev` GUI input to vision-capable AI agents via MCP (`kernbox_screenshot`, `kernbox_desktop_input`) and REST (`POST /api/instances/:id/screenshot`, `POST /api/instances/:id/display/actions`).
- **Cloudron SSO & Strict Multi-User Isolation**: Uses Cloudron's native `oidc` addon (OpenID Connect with PKCE + RS256 JWKS verification). Every user has their own isolated directory under `/app/data/users/<user>/`.
- **REST API, Streaming `/exec`, Binary `guest-files`, OpenAPI 3.1 & Built-in MCP Server (`/mcp`, 27 Tools)**:
  - Scoped Personal Access Tokens (`kbx_...` with `read`, `exec`, or `full` scopes, stored SHA-256 hashed in `/app/data/tokens.json`, unable to read/modify secrets or mint new tokens).
  - Synchronous JSON **and** live NDJSON streaming (`stream: true` or `Accept: application/x-ndjson`) on `POST /api/instances/:id/exec` with `command`/`shell`, explicit `argv`, custom `env`, `cwd`, `autoStart`, configurable `timeoutMs`, and output truncation caps.
  - Binary-safe `/work` file automation (`GET`/`POST /api/instances/:id/guest-files`, up to 16 MiB base64 with symlink-escape rejection and `executable` bit control) plus PNG framebuffer capture (`POST /api/instances/:id/screenshot`) and batch GUI `evdev` actions (`POST /api/instances/:id/display/actions`) for `rakazo-cloudron` supervisor integration.
  - Built-in JSON-RPC 2.0 Streamable HTTP (`2025-03-26`) MCP server at `/mcp` (`POST` JSON-RPC, `GET` `405`, `DELETE` `204`, `OPTIONS` `204` CORS preflight) exposing **27 scope-filtered tools** (including multi-part `image/png` `kernbox_screenshot`, `kernbox_desktop_input`, `desktop`/`desktopSize` VM creation, custom domain routing, declarative template builds/rebuilds, listening port discovery, `/shared` mounts, snapshots, clones & exec), plus OpenAPI 3.1 spec at `GET /api/openapi.json`.
  - Address instances by either their copyable full ID (`devbox-1a2b3c4d`, shown directly in the sidebar & Settings) or their unique box name (`devbox`) across REST API, `/preview`, and MCP.
- **Always-On, Auto-Boot & Startup Commands**: Per-instance **Keep running** (exempt from idle auto-stop), **Auto-start after Cloudron/app restart**, and an optional **Startup Command** (with 1-click `/work/boot.sh`, **Gitea Runner**, and **☸️ k3s** presets) executed in `/work` inside a dedicated `⚡ Startup` tab.
- **Sparse Instance Export & Chunked Import (`.kernbox.tar.gz`)**: Stream any instance (`manifest.json`, sparse-encoded `kwdata.img` OS overlay, and `/work`, intentionally excluding secrets & Tailscale credentials) as a compact `.kernbox.tar.gz` archive and re-import it via 4 MiB chunked uploads (Cloudflare 100 MB proxy-safe) with Zip-Slip and symlink escape protection.
- **Multi-Core SMP, Pre-Compiled Wasm Cache & Brotli Delivery (`unkernel 0.3.0-261202`)**: Runs each VM in its own `SharedArrayBuffer`-backed worker thread with 1–4 SMP vCPUs, cached pre-compiled UP/SMP `WebAssembly.Module` instances (`loadKernelModule`), runtime aarch64-to-Wasm JIT compilation, `TCP_NODELAY` zero-latency WebSockets, split `@xterm` vendor chunks, and pre-compressed Brotli/Gzip delivery for both `/unkernel/*` and `/assets/*`.
- **AES-256-GCM Encrypted Secret Vault**: Per-user encrypted secrets (HKDF-SHA256 derived keys + authenticated GCM with user/scope/name AAD). Write-only UI with global secrets, per-instance overrides, and bulk `.env` paste import. Injected RAM-only as `$ENV_VAR` in shells and live read-only files at `/run/kernbox/secrets/<NAME>` — never stored in `kwdata.img`, cloned, or exported.
- **Server-Side Persistent Storage & Backups**:
  - **OS Overlay (`kwdata.img`)**: Sparse 4 GiB `ext4` disk per instance — installed packages and dotfiles survive restarts and are included in Cloudron backups.
  - **Live `/work` Workspace & Optional `/shared` Folder**: Mounted over 9p directly onto `/app/data/users/<user>/...`, backed up as ordinary files by Cloudron.
- **Termius-Style Mobile PWA**: Installable Progressive Web App (`manifest.webmanifest` + Service Worker + iOS/Android icons) with a sticky extra-keys bar (`⚡` Snippets, `Paste`, `Copy`, `ESC`, `TAB`, sticky `CTRL`/`ALT`, `^C`, arrow keys, shell symbols), iOS keyboard-aware `visualViewport` sizing, swipeable slide-over instance drawer, and native bottom-sheet menus.
- **ARMv8.3 Binary Compatibility Helper (`kernbox-compat`)**: Built-in guest command that patches ARMv8.3-A `FEAT_LRCPC` (`ldapr`/`ldaprb`/`ldaprh`) instructions in third-party aarch64 ELF binaries to semantically equivalent ARMv8.0-A (`ldar`/`ldarb`/`ldarh`) instructions in-place with constant ~2 MiB streaming memory.
- **Private Inter-VM Mesh (`<name>.kernbox.local`)**: Zero-config internal TCP networking strictly between a user's own running VMs over vsock (e.g. `curl http://api.kernbox.local:8080` or `redis.internal:6379`) — isolated per Cloudron user with no host port exposure.
- **Per-Instance Tailscale / Headscale & NetBird Mesh VPN**: Connect individual VMs directly to **Tailscale**, **Headscale**, or **NetBird** (Cloud or self-hosted) via interactive browser SSO login or AES-256-GCM encrypted auth/setup keys (`tailscale.enc.json` / `netbird.enc.json`, never exported or cloned), with persistent encrypted node identities, SSRF-checked custom control/management URLs, live Exit Node switching (Tailscale), and `Force Relay` over HTTPS/WebSocket (NetBird).
- **SSRF-Safe Outbound Networking (TCP + UDP)**: In-process authenticated Wisp v1 relay forwarding TCP and UDP while blocking loopback, RFC1918, link-local/metadata, NAT64, IPv6 ULA, and Cloudron-internal IP ranges by default — with optional `ALLOWED_PRIVATE_HOSTS` hostname allowlisting for sibling Cloudron apps over hairpin/internal DNS (while unconditionally blocking `169.254.169.254` / cloud metadata).

---

## Architecture

```
Browser / Mobile PWA (xterm.js + Inline /work Editor + Local Browser-VM + Hardware Passthrough)
   OR AI Agents / Rakazo / n8n / curl (Authorization: Bearer kbx_... -> REST API & /mcp [27 tools])
        │  HTTPS + WebSocket (Cloudron OIDC Cookie or Scoped Bearer Token)
        ▼
Kernbox Node.js >= 24 Server (unprivileged cloudron:cloudron)
  ├── Domain Host Router  → Isolated Cloudron Alias & Wildcard Subdomain proxy at / (HTTP + WS, no CSP sandbox)
  ├── AuthService         → Cloudron OIDC (PKCE + RS256 JWKS, __Host- cookies) + Scoped API Tokens
  ├── SecretVault         → AES-256-GCM + HKDF-SHA256 per-user vault
  ├── Tailscale & NetBird → AES-256-GCM encrypted credentials/identities (tailscale.enc.json / netbird.enc.json)
  ├── Preview & Share     → Full HTTP + WebSocket Upgrade vsock proxy (/preview/ & /share/ CSP sandbox)
  ├── Template Engine     → Declarative Blueprint Builder + cached gzipped kwsparse export for Browser-VMs
  ├── Archive Engine      → Streaming sparse .kernbox.tar.gz export + 4 MiB chunked import
  ├── MCP & OpenAPI       → Streamable HTTP JSON-RPC 2.0 (/mcp, 27 tools) + /api/openapi.json
  ├── VmManager           → 1 SMP WorkerKernel thread per running VM + auto-boot + Tailscale/NetBird
  │     ├── Base distro   → Read-only /app/code/distros/alpine.erofs (shared)
  │     ├── OS overlay    → /app/data/users/<uid>/instances/<id>/kwdata.img
  │     ├── 9p /work      → /app/data/users/<uid>/instances/<id>/work/ (+ inline Code Editor & guest-files)
  │     ├── 9p /shared    → Optional per-user /app/data/users/<uid>/shared/ (off | ro | rw)
  │     ├── 9p secrets    → RAM-only read-only MemoryFs at /run/kernbox/secrets
  │     ├── Host commands → kernbox (info/peers/ports/snapshot/share/notify) & kernbox-compat
  │     └── PTY, Exec, FB → Startup/shell PTYs + JSON/NDJSON /exec + /dev/fb0 PNG & evdev GUI input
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
> docker build --build-arg PREFETCH_DISTROS="alpine debian" -t ghcr.io/<your-user>/kernbox:0.18.0 .
> ```

### Configuration on Cloudron

On first boot, `start.sh` creates `/app/data/env.sh`. Edit it via the Cloudron File Manager and restart the app to adjust quotas or defaults:

| Variable | Default | Description |
| --- | --- | --- |
| `MAX_INSTANCES_PER_USER` | `12` | Maximum stored instances per user |
| `MAX_RUNNING_PER_USER` | `3` | Maximum concurrently running VMs per user |
| `MIN_MEMORY_MIB` | `128` | Minimum selectable guest RAM (MiB) |
| `DEFAULT_MEMORY_MIB` | `512` | Default guest RAM for new instances (MiB) |
| `MAX_MEMORY_MIB` | `2048` | Maximum selectable guest RAM (MiB) |
| `DEFAULT_CPUS` | `2` | Default SMP vCPU count for new instances |
| `MAX_CPUS_PER_INSTANCE` | `4` | Maximum selectable SMP vCPUs per instance (up to host CPU count) |
| `IDLE_TIMEOUT_MINUTES` | `30` | Default idle auto-stop timeout in minutes (`0` disables globally; also overrideable per instance via **Keep running**) |
| `BLUEPRINT_BUILD_TIMEOUT_MINUTES` | `20` | Blueprint Builder recipe timeout in minutes (`1`–`60`; Debian builds also default to `1024 MiB` RAM) |
| `MAX_UPLOAD_MB` | `50` | Maximum `/work` file upload size (MiB) |
| `MAX_IMPORT_MB` | `500` | Maximum `.kernbox.tar.gz` instance archive import size (MiB) |
| `MAX_SNAPSHOTS_PER_INSTANCE` | `8` | Maximum saved live RAM+disk snapshots (checkpoints) per instance |
| `ALLOW_PRIVATE_NETWORK` | `false` | Allow guests to connect to RFC1918/loopback IPs (keep `false` on multi-user servers!) |
| `ALLOWED_PRIVATE_HOSTS` | *(empty)* | Optional comma-separated hostnames or `*.domain` patterns (e.g. `rakazo.yourdomain.com`) that guest VMs may reach even when hairpin/internal DNS resolves to RFC1918/Docker IPs (`169.254.169.254` / cloud metadata and direct IP literals remain unconditionally blocked) |
| `WISP_MAX_STREAMS` | `256` | Maximum concurrent outbound TCP/UDP streams per VM through the Wisp relay (increase for P2P/Tor) |
| `PREVIEW_WILDCARD_DOMAIN` | *(auto)* | Base domain for automatic private root-path URLs (`https://<port>-<id>.<wildcard>/`). Auto-detected from Cloudron's `CLOUDRON_ALIAS_DOMAINS` when a `*.apps.yourdomain.com` alias is added; set explicitly to override or set to `off` to disable |
| `ALLOWED_CUSTOM_DOMAINS` | *(empty)* | Optional comma-separated allowlist of exact domains or wildcards (e.g. `zeronet.yourdomain.com,*.apps.yourdomain.com`) |
| `MAX_DOMAINS_PER_USER` | `5` | Maximum explicit custom domain routes per user (`0` disables custom domain binding) |
| `ALLOW_PUBLIC_DOMAIN_ROUTES` | `true` | Allow users to set `public` (no-login) access on custom domain routes (`false` enforces private owner-only auth) |
| `SECRETS_MASTER_KEY` | *(auto)* | Optional 64-char hex master key for AES-256-GCM Secret Vault (defaults to `/app/data/.secrets-master-key`) |

---

## REST API & MCP Server (Rakazo, AI Agents, n8n, iOS Shortcuts)

1. Open **🔌 API / MCP** in the sidebar footer (or **`⋯ → API Tokens & MCP`** on mobile) and generate a scoped Personal Access Token (`kbx_...`):
   - `read` — list/inspect instances, list VM snapshots, capture `/dev/fb0` PNG screenshots (`POST /api/instances/:id/screenshot` & `kernbox_screenshot`), list/read `/work` files (`GET /api/instances/:id/guest-files`), export `.kernbox.tar.gz` archives
   - `exec` — start/stop instances, capture/restore/delete VM snapshots, run `POST /api/instances/:id/exec` (JSON or `application/x-ndjson` stream), inject desktop `evdev` actions (`POST /api/instances/:id/display/actions` & `kernbox_desktop_input`), write/upload/delete `/work` files (`POST /api/instances/:id/guest-files`), create/revoke public share links
   - `full` — full instance lifecycle (create, update, clone, reset, import, delete, custom domains, template builds)
2. Run commands over HTTP using either the instance's full ID (`devbox-1a2b3c4d`) or its unique name (`devbox`), with optional `autoStart: true`, `argv`, `env`, and live NDJSON streaming (`stream: true` or `Accept: application/x-ndjson`):
   ```bash
   # Synchronous JSON exec
   curl -s -X POST "https://kernbox.yourdomain.com/api/instances/devbox/exec" \
     -H "Authorization: Bearer kbx_YOUR_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"command":"uname -a && nproc","shell":true,"cwd":"/work","autoStart":true}'

   # Live NDJSON streaming exec (emits {"type":"stdout"|"stderr"|"exit",...} lines)
   curl -sN -X POST "https://kernbox.yourdomain.com/api/instances/devbox/exec" \
     -H "Authorization: Bearer kbx_YOUR_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"argv":["/bin/sh","-c","echo hello; echo warn >&2"],"env":{"FOO":"bar"},"stream":true}'

   # Binary-safe /work file read/write (up to 16 MiB base64) & /dev/fb0 screenshot + GUI input
   curl -s -X POST "https://kernbox.yourdomain.com/api/instances/devbox/guest-files" \
     -H "Authorization: Bearer kbx_YOUR_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"path":"/work/run.sh","content":"IyEvYmluL3NoCmVjaG8gb2sK","executable":true}'
   curl -s -X POST "https://kernbox.yourdomain.com/api/instances/devbox/screenshot" \
     -H "Authorization: Bearer kbx_YOUR_TOKEN"
   curl -s -X POST "https://kernbox.yourdomain.com/api/instances/devbox/display/actions" \
     -H "Authorization: Bearer kbx_YOUR_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"actions":[{"type":"pointer","action":"click","x":0.5,"y":0.5},{"type":"type","text":"ls\n"}],"observe":true}'
   ```
3. Connect any **Streamable HTTP (`2025-03-26`) MCP client** (`rakazo-cloudron`, Antigravity, Claude, Cursor, n8n — compliant `POST /mcp`, `GET /mcp -> 405`, `DELETE /mcp -> 204`, `OPTIONS /mcp -> 204`) directly to `https://kernbox.yourdomain.com/mcp`:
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
4. Full machine-readable API spec is served at `GET /api/openapi.json`.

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
