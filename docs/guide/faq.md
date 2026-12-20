# FAQ & Honest Limitations

Kernbox runs real Linux 7.x VMs inside an unprivileged WebAssembly sandbox (`unkernel`). That makes it super easy and safe to host on Cloudron — and it also comes with a few trade-offs worth knowing up front.

---

## Frequently Asked Questions

### How is Kernbox different from Docker containers or full KVM VMs?
- **No privileged container required:** Unlike Docker-in-Docker or Proxmox/KVM, Kernbox runs inside a completely normal, read-only, non-root Cloudron app container.
- **Sub-second boots & tiny footprint:** Each VM boots a lightweight Linux 7.x Wasm kernel (`unkernel`) with a sparse `ext4` overlay (`kwdata.img`) that only uses disk blocks you actually write.
- **Hybrid execution:** Because the kernel is WebAssembly, the exact same Linux images can run either on your Cloudron server (`☁️ Server`) or inside your browser (`💻 Browser`).

### Can I run Docker inside a Kernbox VM?
**Not Docker itself**, because `unkernel` emulates a Linux kernel in WebAssembly rather than exposing host cgroups/namespaces for nested container runtimes in the way `dockerd` expects. (Note: `unkernel` *does* include cgroup v2, bridge, vxlan, and nf_tables for lightweight `k3s` experiments via the built-in `☸️ k3s` preset, though for production container stacks you should use regular Cloudron apps.)

Kernbox shines for **native Linux stacks** — Python, Node.js, Go, Rust, Ruby, PHP, SQLite, Postgres/Redis dev instances, Tor/ZeroNetX, code-server, JupyterLab, Grafana, CLI toolchains, and AI agent sandboxes.

### Can my VM accept raw inbound TCP/UDP connections from the internet?
**HTTP & WebSockets: Yes!** Via Custom Alias Domains (`multiDomain: true`), Wildcard Subdomains, `/preview/`, or `/share/`.

**Raw non-HTTP inbound ports (e.g. raw BitTorrent/clearnet P2P or custom game server UDP):** Not directly through Cloudron's HTTP reverse proxy. Two clean workarounds work out of the box:
1. **Tailscale / Headscale or NetBird VPN:** Join the VM to your private mesh VPN in **Settings** for direct TCP/UDP reachability across your devices.
2. **Tor hidden services:** For P2P apps like **ZeroNetX**, running with Tor enabled (`--tor enable`, or `Tor: Always` via ZeroNetX's **CONFIG** UI) handles inbound `.onion` peers cleanly without needing open clearnet ports.

### Where should SQLite databases or app data live — `/` (`ext4`) or `/work` (`9p`)?
Store **SQLite databases and high-locking daemon state** (like `/home/user/ZeroNetX/data` or `/home/user/tor-data`) on the **sparse `ext4` OS overlay** (`/home/user/...` or `/var/lib/...`) rather than `/work`. `/work` is a 9p host mount designed for convenient file browsing, editing, and logs, where POSIX byte-range file locking used by SQLite WAL can fail with `disk I/O error`. Both `kwdata.img` (`ext4`) and `/work` are persistent across restarts and automatically included in Cloudron backups.

### How much RAM and disk does Kernbox use on my Cloudron server?
- **Idle / stopped VMs:** Use **0 RAM** and only the actual written bytes of `kwdata.img` + `/work` (a fresh Alpine VM uses ~2–5 MB on disk even with a 4 GiB logical disk size).
- **Running Server-VMs:** Use roughly their configured guest RAM (e.g. `512 MiB`) while running, and automatically stop after `IDLE_TIMEOUT_MINUTES` (default 30 min) unless **Keep running** is enabled.
- **Running Browser-VMs:** Use **0% CPU and 0 MiB RAM** on your Cloudron server — everything runs on the user's own laptop/desktop.

### What happens during Cloudron backups and app updates?
Everything important lives in `/app/data`:
- Every user's instances (`kwdata.img`, `/work`, metadata, snapshots)
- Per-user `/shared` folders
- Custom templates & blueprints
- Encrypted Secret Vault & VPN keys (AES-256-GCM)
- Custom domain routes (`domains.json`) and `/app/data/env.sh`

Cloudron backs up `/app/data` automatically. On app restart after a backup or update, any VM with **Auto-start after restart (`↻`)** enabled boots right back up automatically.

### Why did a precompiled Linux ARM64 binary crash with `Illegal instruction (SIGILL)`?
`unkernel` emulates an **ARMv8.0 (`aarch64`)** CPU. Some prebuilt binaries compiled for newer Graviton/Neoverse CPUs emit ARMv8.3 `LDAPR` instructions. Run Kernbox's built-in binary patcher once:

```sh
kernbox-compat /path/to/binary
```

It safely rewrites `LDAPR` → `LDAR` in-place (the built-in Blueprint presets run this automatically on `uv`).

### Can other Cloudron users see my VMs, files, secrets, or custom domains?
**No.** Every Cloudron user is isolated by their OIDC user ID:
- Instances, `/work`, `/shared`, snapshots, secrets, and `*.kernbox.local` mesh hostnames are strictly private to your account.
- Custom templates are private by default unless you explicitly toggle **Shared** (which exposes a read-only golden image — never secrets or VPN keys).
- Custom domain routes default to **🔒 Private (Owner only)** and enforce strict host-only `__Host-` cookie isolation.

### How do I disable automatic wildcard previews or restrict custom domains?
Edit `/app/data/env.sh` via the Cloudron File Manager and restart Kernbox:
- Set `export PREVIEW_WILDCARD_DOMAIN="off"` to disable automatic `https://<port>-<id>.<wildcard>/` previews even when a wildcard alias is present in Cloudron.
- Set `export ALLOWED_CUSTOM_DOMAINS="zeronet.example.com,*.apps.example.com"` to restrict which domains users may bind.
- Set `export ALLOW_PUBLIC_DOMAIN_ROUTES=false` to prevent any user from making a custom domain route public.
- Set `export MAX_DOMAINS_PER_USER=0` to disable custom domain binding completely.
