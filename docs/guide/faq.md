# FAQ & Honest Limitations

Kernbox runs real Linux 7.x VMs inside an unprivileged WebAssembly sandbox (`unkernel`). That makes it super easy and safe to host on **Cloudron** or **Standalone Docker** — and it also comes with a few trade-offs worth knowing up front.

---

## Frequently Asked Questions

### Why does Kernbox stop at 20 running VMs when I set 80?

Versions before 0.21.5 silently limited `MAX_RUNNING_PER_USER` to 20. Upgrade and check **both** the stored and concurrent limits in [Count quotas](./getting-started#count-quotas). Restart Kernbox after changing the environment, or recreate the Compose container. While signed in, open `/api/me` and check `limits.maxRunningPerUser` and `limits.maxInstancesPerUser`.

### Can I run Kernbox outside Cloudron (Standalone Docker)?
**Yes!** While the root `Dockerfile`, `start.sh`, and `CloudronManifest.json` remain dedicated to Cloudron, Kernbox also ships with **`Dockerfile.standalone`**, **`docker-compose.yml`**, and **`.env.standalone.example`** so you can self-host it on any Docker host, Coolify, Dokploy, or Unraid server (`docker compose up -d`).

Standalone Docker runs as the unprivileged `node` user with `no-new-privileges:true` (no KVM or Docker socket) and includes **Built-In Local Accounts** (`LOCAL_AUTH_ENABLED=true`, `scrypt` password hashing, brute-force rate limiting, and required first-boot admin credentials on fresh volumes) as well as **Generic OIDC SSO** (`OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_ALLOWED_GROUPS`) for Authentik, Authelia, Keycloak, Pocket ID, Zitadel, Google, and more. See [Getting Started (Cloudron & Docker)](./getting-started).

### How is Kernbox different from Docker containers or full KVM VMs?
- **No privileged container required:** Unlike Docker-in-Docker or Proxmox/KVM, Kernbox runs inside a completely normal, non-root container (Cloudron's read-only app container or `Dockerfile.standalone` with `no-new-privileges:true`).
- **Sub-second boots, scale-to-zero & tiny footprint:** Each VM boots a lightweight Linux 7.x Wasm kernel (`unkernel`) with a sparse `ext4` overlay (`kwdata.img`) and optional **Auto-Hibernate** (0 B idle guest RAM, ~1 s transparent wake).
- **Hybrid execution:** Because the kernel is WebAssembly, the exact same Linux images can run either on your server (`☁️ Server`) or inside your browser (`💻 Browser`).

### Can I run Docker inside a Kernbox VM — or import Docker/OCI images?
- **Running `dockerd` inside a VM: Not directly**, because `unkernel` emulates a Linux kernel in WebAssembly rather than exposing host cgroups/namespaces for nested container runtimes. (`unkernel` *does* include cgroup v2, bridge, vxlan, and nf_tables for lightweight `k3s` experiments via the built-in `☸️ k3s` preset.)
- **Importing Docker / OCI images directly as VMs: Yes!** Open **Templates → 🐳 Import OCI Image (`linux/arm64`)** (or `POST /api/templates/import-oci` / `kernbox_import_oci_image`) to pull any `linux/arm64` image from Docker Hub, GHCR, Quay, MCR, GCR, or private registries and pack it into a bootable Kernbox template with **zero Docker daemon, zero root, and zero FUSE/loop mounts**. Note that `amd64`-only images are cleanly rejected because `unkernel` emulates `aarch64`.

Kernbox shines for **native Linux stacks & imported `linux/arm64` images** — Python, Node.js, Go, Rust, Ruby, PHP, SQLite, Postgres/Redis dev instances, Tor/ZeroNetX, code-server, JupyterLab, Grafana, VS Code / Cursor Remote-SSH dev boxes, AI agent sandboxes (with **30 MCP tools**), Wayland (`wland`) desktops, and Computer-Use Linux desktops.

### Can I connect VS Code or Cursor Remote-SSH to a Kernbox VM?
**Yes — without exposing port `22` to the internet!** Click **`💻 SSH`** in the topbar of any Server-Compute VM (or call `kernbox_setup_ssh`) to install loopback-only, key-only OpenSSH, then download the zero-dependency Node >= 18 CLI from `GET /cli/kernbox-ssh` and run `kernbox-ssh config` to generate your `~/.ssh/config` `ProxyCommand` entry. Connections tunnel over `WS /ws/instances/:idOrName/tcp/:port` (requiring an `exec` or `full` PAT) and even wake hibernated VMs transparently. See [SSH Remote IDE (`kernbox-ssh`)](./cli-and-snapshots).

### When should I choose Wayland (`wland`) vs. Framebuffer (`/dev/fb0`) for a Desktop VM?
- Choose **`🪟 Wayland (wland)`** (`desktopBackend: "wayland"`) for **interactive multi-window Linux desktop apps** (`foot`, Mousepad, GTK/Qt, XWayland) with native browser windowing, live taskbar, and XKB keymap switcher — works on both Server-Compute (`WS /ws/instances/:id/wayland`) and Browser-Compute (zero-copy `vm.shm`).
- Choose **`🖥️ Framebuffer (/dev/fb0)`** (`desktopBackend: "fbdev"`) for **AI Computer-Use automation** (`kernbox_screenshot` + `kernbox_desktop_input` over Linux `evdev`) or classic fixed-resolution Xorg + Openbox + `tint2` sessions.

### Can my VM accept raw inbound TCP/UDP connections from the internet?
**HTTP & WebSockets: Yes!** Via Custom Alias Domains (`multiDomain: true` on Cloudron or `ALIAS_DOMAINS` on Standalone Docker), Wildcard Subdomains, `/preview/`, or `/share/` — plus authenticated local TCP port forwarding via `kernbox-ssh forward <instance> <localPort>:<guestPort>`, all supporting transparent Wake-on-Request for hibernated VMs.

**Raw non-HTTP inbound ports (e.g. raw BitTorrent/clearnet P2P or custom game server UDP):** Not directly through an HTTP reverse proxy. Two clean workarounds work out of the box:
1. **Tailscale / Headscale or NetBird VPN:** Join the VM to your private mesh VPN in **Settings** for direct TCP/UDP reachability across your devices.
2. **Tor hidden services:** For P2P apps like **ZeroNetX**, running with Tor enabled (`--tor enable`, or `Tor: Always` via ZeroNetX's **CONFIG** UI) handles inbound `.onion` peers cleanly without needing open clearnet ports.

### How can a VM reach a sibling internal app (like Rakazo, Gitea, or NetBird) without opening my whole LAN?
Set **`ALLOWED_PRIVATE_HOSTS`** in `/app/data/env.sh` (Cloudron) or `.env` (Standalone Docker) — for example:

```bash
export ALLOWED_PRIVATE_HOSTS="rakazo.yourdomain.com,gitea.yourdomain.com,*.internal.yourdomain.com"
```

This lets only those explicit hostnames or `*.domain` wildcards resolve to private/hairpin IPs while keeping `ALLOW_PRIVATE_NETWORK=false` and **unconditionally blocking** cloud metadata endpoints (`169.254.169.254`, `fd00:ec2::254`), link-local addresses, and direct private IP literals.

### Where should SQLite databases or app data live — `/` (`ext4`) or `/work` (`9p`)?
Store **SQLite databases and high-locking daemon state** (like `/home/user/ZeroNetX/data` or `/home/user/tor-data`) on the **sparse `ext4` OS overlay** (`/home/user/...` or `/var/lib/...`) rather than `/work`. `/work` is a 9p host mount designed for convenient file browsing, editing, and logs, where POSIX byte-range file locking used by SQLite WAL can fail with `disk I/O error`. Both `kwdata.img` (`ext4`) and `/work` are persistent across restarts and automatically included in backups.

### How much RAM and disk does Kernbox use on my server?
- **Stopped or Hibernated VMs:** Use **0 B of guest RAM** and only the actual written bytes of `kwdata.img` + `/work` (a fresh Alpine VM uses ~2–5 MB on disk even with a 4 GiB logical disk size). Hibernation captures a compressed RAM checkpoint **without duplicating `kwdata.img`** and wakes in ~1 s on incoming HTTP, WebSocket, MCP, or mesh traffic.
- **Running Server-VMs:** Use roughly their configured guest RAM (e.g. `512 MiB`) while active, and automatically stop or hibernate after `IDLE_TIMEOUT_MINUTES` (default 30 min, overrideable per VM via `idleTimeoutMinutes`) unless **Keep running** is enabled.
- **Running Browser-VMs:** Use **0% CPU and 0 MiB RAM** on your server — everything runs on the user's own laptop/desktop.

### What happens during Cloudron backups, Docker upgrades, and app updates?
Everything important lives in `/app/data` (Cloudron) or `/data` (Standalone Docker volume):
- Every user's instances (`kwdata.img`, `/work`, metadata, snapshots, hibernation checkpoints)
- Per-user `/shared` folders
- Custom templates & blueprints
- Encrypted Secret Vault & VPN keys (AES-256-GCM)
- Custom domain routes (`domains.json`), local accounts (`users-local.json`), OAuth clients/tokens, and `/app/data/env.sh`

Cloudron backs up `/app/data` automatically (and Docker users back up the `kernbox_data` volume). On app restart after a backup or update, any VM with **Auto-start after restart (`↻`)** enabled boots right back up automatically.

### Why did a precompiled Linux ARM64 binary crash with `Illegal instruction (SIGILL)`?
`unkernel` emulates an **ARMv8.0 (`aarch64`)** CPU. Some prebuilt binaries compiled for newer Graviton/Neoverse CPUs emit ARMv8.3 `LDAPR` instructions. Run Kernbox's built-in binary patcher once:

```sh
kernbox-compat /path/to/binary
```

It safely rewrites `LDAPR` → `LDAR` in-place (the built-in Blueprint presets run this automatically on `uv`).

### Can other users see my VMs, files, secrets, or custom domains?
**No.** Every user is strictly isolated by their authenticated user ID (Cloudron OIDC, Generic OIDC — optionally gated by `OIDC_ALLOWED_GROUPS` — or Local Auth):
- Instances, `/work`, `/shared`, snapshots, secrets, and `*.kernbox.local` mesh hostnames are strictly private to your account.
- Custom templates are private by default unless you explicitly toggle **Shared** (which exposes a read-only golden image — never secrets or VPN keys).
- Custom domain routes default to **🔒 Private (Owner only)** and enforce strict host-only `__Host-` cookie isolation.

### How do I disable automatic wildcard previews or restrict custom domains?
Edit `/app/data/env.sh` (Cloudron) or `.env` (Standalone Docker) and restart Kernbox:
- Set `PREVIEW_WILDCARD_DOMAIN="off"` to disable automatic `https://<port>-<id>.<wildcard>/` previews even when a wildcard alias is configured.
- Set `ALLOWED_CUSTOM_DOMAINS="zeronet.example.com,*.apps.example.com"` to restrict which domains users may bind.
- Set `ALLOW_PUBLIC_DOMAIN_ROUTES=false` to prevent any user from making a custom domain route public.
- Set `MAX_DOMAINS_PER_USER=0` to disable custom domain binding completely.
