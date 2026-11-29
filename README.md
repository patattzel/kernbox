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

---

## Screenshots & Video Showcases

- **Desktop Video Showcase (31s, 1280×800 MP4):** [`docs/showcase.mp4`](docs/showcase.mp4)
- **Mobile PWA Video Showcase (30s, Termius-Style Portrait MP4):** [`docs/showcase-mobile.mp4`](docs/showcase-mobile.mp4)

### Multi-Instance Linux Playground, Live Terminal & `/work` Files

![Kernbox Workspace with 2-vCPU Alpine Linux terminal, sidebar instance switcher, and /work Files drawer](docs/screenshot.png)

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
- **Multi-Distro Experimentation & Instant Reset:** Keep separate persistent instances side-by-side (`alpine-lab`, `debian-tools`, `scratch-box`), clone an environment before trying risky upgrades, or wipe the OS overlay (`kwdata.img`) back to a clean distro while preserving all files in `/work`.
- **Isolated AI Coding Agent & CLI Playgrounds:** Run coding agents, MCP servers, or third-party CLIs safely inside a sandboxed Linux kernel with SSRF-protected internet access and RAM-only API keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GITHUB_TOKEN`) that are never written to disk images.
- **Persistent Cloud Shell Across Devices:** Start a long-running task or editor session on your desktop, close the browser tab, and reconnect from your laptop or tablet with 128 KiB server-side scrollback replay.
- **Web App & API Prototyping with Live Preview:** Spin up a quick Python, Node.js, or Go dev server on `127.0.0.1:<port>` inside your VM and preview it directly in your browser over vsock via **Preview Port** (`/preview/<id>/<port>/`), isolated in a sandboxed CSP origin.
- **Team Workshops, Onboarding & Labs:** Every Cloudron user gets their own isolated private instances and encrypted secret vault out of the box via Cloudron OIDC SSO — zero shared state between users.

---

## Key Features

- **Cloudron SSO & Strict Multi-User Isolation**: Uses Cloudron's native `oidc` addon (OpenID Connect with PKCE + RS256 JWKS verification). Every user has their own isolated directory under `/app/data/users/<user>/instances/`.
- **Multi-Core SMP & Wasm JIT Performance**: Runs each VM in its own `SharedArrayBuffer`-backed worker thread with 1–4 SMP vCPUs, runtime aarch64-to-Wasm JIT compilation, `TCP_NODELAY` zero-latency WebSockets, and Node.js V8 compile cache.
- **AES-256-GCM Encrypted Secret Vault**: Per-user encrypted secrets (HKDF-SHA256 derived keys + authenticated GCM with user/scope/name AAD). Write-only UI with global secrets, per-instance overrides, and bulk `.env` paste import. Injected RAM-only as `$ENV_VAR` in shells and live read-only files at `/run/kernbox/secrets/<NAME>` — never stored in `kwdata.img` or copied on clone.
- **Server-Side Persistent Storage & Backups**:
  - **OS Overlay (`kwdata.img`)**: Sparse 4 GiB `ext4` disk per instance — installed packages and dotfiles survive restarts and are included in Cloudron backups.
  - **Live `/work` Workspace**: Mounted at `/work` over 9p directly onto `/app/data/.../work`, backed up as ordinary files by Cloudron.
- **Instant Instance Switcher**: Create, start, cleanly power off, restart, clone (sparse-preserving), rename/tune RAM & vCPUs, reset OS (optionally keeping `/work`), and delete instances in one click.
- **Termius-Style Mobile PWA**: Installable Progressive Web App (`manifest.webmanifest` + Service Worker + iOS/Android icons) with a sticky extra-keys bar (`⚡` Snippets, `ESC`, `TAB`, sticky `CTRL`/`ALT`, `^C`, arrow keys, shell symbols, `Paste`), `visualViewport` virtual-keyboard sizing, swipeable slide-over instance drawer, and native bottom-sheet menus.
- **Built-in `/work` File Browser & Guest Port Preview**: Drag-and-drop upload/download straight into `/work`, and preview guest loopback HTTP ports over vsock.
- **ARMv8.3 Binary Compatibility Helper (`kernbox-compat`)**: Built-in guest command that patches ARMv8.3-A `FEAT_LRCPC` (`ldapr`/`ldaprb`/`ldaprh`) instructions in third-party aarch64 ELF binaries to semantically equivalent ARMv8.0-A (`ldar`/`ldarb`/`ldarh`) instructions in-place with constant ~2 MiB streaming memory.
- **SSRF-Safe Outbound Networking**: In-process authenticated Wisp v1 relay blocking loopback, RFC1918, link-local/metadata, NAT64, IPv6 ULA, and Cloudron-internal IP ranges by default.

---

## Architecture

```
Browser (xterm.js + Instance Switcher + /work Files + Secret Vault)
        │  HTTPS + WebSocket (Cloudron OIDC Session Cookie, Origin-checked)
        ▼
Kernbox Node.js >= 24 Server (unprivileged cloudron:cloudron)
  ├── AuthService         → Cloudron OIDC (PKCE + RS256 JWKS) / Local Dev Mode
  ├── SecretVault         → AES-256-GCM + HKDF-SHA256 per-user vault
  ├── VmManager           → 1 SMP WorkerKernel thread per running VM
  │     ├── Base distro   → Read-only /app/code/distros/alpine.erofs (shared)
  │     ├── OS overlay    → /app/data/users/<uid>/instances/<id>/kwdata.img
  │     ├── 9p /work      → /app/data/users/<uid>/instances/<id>/work/
  │     ├── 9p secrets    → RAM-only read-only MemoryFs at /run/kernbox/secrets
  │     ├── Host commands → kernbox-compat (ARMv8.3 LDAPR -> ARMv8.0 LDAR)
  │     └── PTY sessions  → vm.spawn({ env }) + 128 KiB scrollback ring buffer
  └── SafeWispServer      → 127.0.0.1 ephemeral Wisp proxy blocking private IPs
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
> By default, the Docker build pre-bundles Alpine (~4 MB) into `/app/code/distros` so Alpine boots instantly offline, while Debian (~57 MB) downloads on first use into `/app/data/cache/distros`. To bake both into the image:
> ```bash
> docker build --build-arg PREFETCH_DISTROS="alpine debian" -t ghcr.io/<your-user>/kernbox:0.3.0 .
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
| `IDLE_TIMEOUT_MINUTES` | `30` | Auto-stop VMs with no active terminal after N minutes (`0` disables) |
| `MAX_UPLOAD_MB` | `50` | Maximum `/work` file upload size (MiB) |
| `ALLOW_PRIVATE_NETWORK` | `false` | Allow guests to connect to RFC1918/loopback IPs (keep `false` on multi-user servers!) |
| `SECRETS_MASTER_KEY` | *(auto)* | Optional 64-char hex master key for AES-256-GCM Secret Vault (defaults to `/app/data/.secrets-master-key`) |

---

## Using the Encrypted Secret Vault

1. Open **Secrets** in the sidebar footer for **global secrets** (shared across all your instances) or **Secrets** in the top bar for **instance-specific secrets/overrides**.
2. Add keys individually or expand **Bulk import from `.env` snippet** to paste multiple `KEY=VALUE` lines at once.
3. Inside any shell in your playground:
   ```sh
   echo "$OPENAI_API_KEY"                  # injected into new shell environments
   cat /run/kernbox/secrets/OPENAI_API_KEY # live read-only RAM-only file (updates within ~1s)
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
- **Per-User Isolation & Encrypted Secrets**: Every API route, file operation, secret vault entry, port preview, and WebSocket upgrade enforces authentication and strict per-user scoping with symlink-aware path traversal checks.
- **CSWSH, CSRF & Preview Sandbox Protection**: Strict `Origin` validation on mutating HTTP requests and WebSocket upgrades; guest `/preview/:id/:port/*` responses run in a `Content-Security-Policy: sandbox` opaque origin (without `allow-same-origin`).
- **SSRF Protection**: Guest networking uses an internal loopback Wisp v1 relay protected by a per-process 256-bit secret token, numerically blocking IPv4 & IPv6 private, loopback, metadata (`169.254.169.254`), NAT64, 6to4, and Cloudron-internal IP ranges before opening sockets.
- **Clean Shutdowns**: Stopping an instance or receiving `SIGTERM` (e.g. before a Cloudron backup) calls `vm.sync()` followed by guest `poweroff` so `ext4` overlays flush cleanly.

---

## License

MIT — see [LICENSE](LICENSE). Powered by [unkernel](https://github.com/pithings/unkernel) (`MIT AND GPL-2.0-only`).
