<p align="center">
  <img src="logo.svg" alt="Kernbox" width="96" height="96" />
</p>

<h1 align="center">Kernbox</h1>

<p align="center">
  <strong>Multi-user personal Linux playgrounds for Cloudron, powered by <a href="https://github.com/pithings/unkernel">unkernel</a>.</strong>
</p>

<p align="center">
  Boot isolated Alpine Linux, Debian 13, or BusyBox sandboxes in under a second — with Cloudron SSO login, persistent server-side storage in <code>/app/data</code>, instant instance switching, and automatic Cloudron backups.
</p>

---

## Why Kernbox?

Standard Cloudron app containers run unprivileged with a **read-only root filesystem** and no Docker-in-Docker or `/dev/kvm`. Kernbox runs a real **Linux 7.x kernel compiled to WebAssembly** (`unkernel`) inside a regular Cloudron container, giving every Cloudron user their own personal Linux playgrounds where they can freely install packages (`apk`, `apt`), experiment, break things, clone, or reset — without risking the host.

### Key Features

- **Cloudron SSO & Strict Multi-User Isolation**: Uses Cloudron's native `oidc` addon (OpenID Connect with PKCE + JWKS verification). Every user has their own isolated directory under `/app/data/users/<user>/instances/`.
- **Server-Side Persistent Storage & Backups**:
  - **OS Overlay (`kwdata.img`)**: Sparse 4 GiB `ext4` disk per instance — installed packages and dotfiles survive restarts and are accessible from any device.
  - **Live `/work` Workspace**: Each instance mounts its `/app/data/.../work` folder at `/work` inside Linux over 9p, backed up as ordinary files by Cloudron.
- **Instant Instance Switcher**: Create, start, cleanly power off, restart, clone (sparse-preserving), rename, reset OS (optionally keeping `/work`), and delete instances from the web UI.
- **Persistent Multi-Tab Web Terminal**: Built on `xterm.js` with 128 KiB server-side scrollback replay — close the browser tab or switch devices and reconnect to your running shells.
- **Built-in `/work` File Browser**: Drag-and-drop upload, download, folder creation, and deletion straight into your VM's `/work` directory.
- **Authenticated Guest Port Preview**: Preview HTTP servers running on `127.0.0.1:<port>` inside your VM (e.g. `python3 -m http.server 8000`) via `/preview/<instanceId>/<port>/` over vsock.
- **SSRF-Safe Outbound Networking**: Guest internet traffic is routed through an in-process authenticated Wisp v1 relay that blocks loopback, RFC1918, link-local, and Cloudron-internal IP ranges by default.
- **Idle Auto-Stop & Quotas**: Automatically syncs and powers off idle VMs after a configurable timeout so unused playgrounds do not consume Cloudron RAM.

---

## Architecture

```
Browser (xterm.js + Instance Switcher + /work File Browser)
        │  HTTPS + WebSocket (Cloudron OIDC Session Cookie)
        ▼
Kernbox Node.js >= 24 Server (unprivileged cloudron:cloudron)
  ├── AuthService         → Cloudron OIDC (PKCE + JWKS) / Local Dev Mode
  ├── VmManager           → 1 WorkerKernel thread per running VM
  │     ├── Base distro   → Read-only /app/code/distros/alpine.erofs (shared)
  │     ├── OS overlay    → /app/data/users/<uid>/instances/<id>/kwdata.img
  │     ├── 9p /work      → /app/data/users/<uid>/instances/<id>/work/
  │     └── PTY sessions  → vm.spawn() + 128 KiB scrollback ring buffer
  └── SafeWispServer      → 127.0.0.1 ephemeral Wisp proxy blocking private IPs
```

---

## Installing on Cloudron

Kernbox is packaged as a ready-to-install **Cloudron Community App** (`CloudronManifest.json`, `Dockerfile`, `start.sh`).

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
cloudron install --image ghcr.io/patattzel/kernbox:0.1.0 --location kernbox.yourdomain.com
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
> By default, the Docker build pre-bundles Alpine (~4 MB) into `/app/code/distros` so Alpine boots instantly offline, while Debian (~57 MB) downloads on first use into `/app/data/cache/distros`. To bake both into the image:
> ```bash
> docker build --build-arg PREFETCH_DISTROS="alpine debian" -t ghcr.io/<your-user>/kernbox:0.1.0 .
> docker push ghcr.io/<your-user>/kernbox:0.1.0
> cloudron install --image ghcr.io/<your-user>/kernbox:0.1.0 --location kernbox.yourdomain.com
> ```

### Updating an Existing Installation

```bash
cloudron build
cloudron update --app kernbox.yourdomain.com
```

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
| `IDLE_TIMEOUT_MINUTES` | `30` | Auto-stop VMs with no active terminal after N minutes (`0` disables) |
| `MAX_UPLOAD_MB` | `50` | Maximum `/work` file upload size (MiB) |
| `ALLOW_PRIVATE_NETWORK` | `false` | Allow guests to connect to RFC1918/loopback IPs (keep `false` on multi-user servers!) |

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

For hot-reloading during development, run both in separate terminals:

```bash
npm run dev:server   # Backend on :3000
npm run dev:web      # Vite UI on :5173 (proxies /api, /auth, /ws to :3000)
```

### Tests & Verification

```bash
npm run typecheck
npm run build
npm test
```

---

## Security Model

- **Read-Only Root Filesystem**: All runtime writes go strictly to `DATA_DIR` (`/app/data`) and `/tmp`.
- **Non-Root Container Process**: `start.sh` drops privileges via `gosu cloudron:cloudron` before launching Node.js.
- **Per-User Isolation**: Every API route, file operation, port preview, and WebSocket upgrade enforces authentication and scopes paths to `DATA_DIR/users/<sanitized-user-id>/instances/<instance-id>/` with symlink-aware path traversal checks.
- **SSRF Protection**: Guest networking uses an internal loopback Wisp v1 relay protected by a per-process 256-bit secret header token. DNS resolution happens on the host and blocks loopback, RFC1918, CGNAT, link-local/cloud metadata (`169.254.169.254`), and IPv6 ULA/link-local addresses before opening sockets.
- **Clean Shutdowns**: Stopping an instance or receiving `SIGTERM` (e.g. before a Cloudron backup) calls `vm.sync()` followed by guest `poweroff` so `ext4` overlays flush cleanly.

---

## License

MIT — see [LICENSE](LICENSE). Powered by [unkernel](https://github.com/pithings/unkernel) (`MIT AND GPL-2.0-only`).
