**Kernbox** gives every Cloudron user their own personal Linux playgrounds — booting real Alpine Linux, Debian 13, or BusyBox environments in under a second inside an isolated WebAssembly Linux 7.x kernel powered by [unkernel](https://github.com/pithings/unkernel).

### Highlights

- **Cloudron SSO & Multi-User Isolation**: Every Cloudron user signs in via OpenID Connect (OIDC) and manages their own private instances.
- **REST API, `/exec`, OpenAPI 3.1 & Built-in MCP Server (`/mcp`)**: Create scoped Personal Access Tokens (`kbx_...`) to execute commands via `POST /api/instances/:id/exec` or connect AI agents (Antigravity, Claude, Cursor, n8n) directly to your self-hosted Linux sandboxes over MCP.
- **Instance Export & Import (`.kernbox.tar.gz`)**: Export any Linux playground (sparse OS overlay + `/work` + settings, secrets excluded) as a compact archive and import it on any account or Cloudron server.
- **Public Preview Share Links (`/share/<token>/`)**: Preview guest loopback HTTP ports privately or publish revocable, time-limited public links isolated in a strict `CSP: sandbox`.
- **Always-On, Auto-Boot & Startup Commands**: Toggle per-instance **Keep running**, **Auto-start after Cloudron restart**, and an optional **Startup Command** (e.g. `sh /work/boot.sh` or an isolated Gitea `:host` Actions runner) running in a dedicated `⚡ Startup` terminal tab.
- **Mobile-First PWA (Termius-Style UX)**: Installable Progressive Web App for iOS & Android with a sticky extra-keys bar (`⚡` Snippets, `Paste`, `Copy`, `ESC`, `TAB`, sticky `CTRL`/`ALT`, `^C`, arrow keys, symbols), slide-over instance drawer, bottom-sheet menus, and `visualViewport` virtual-keyboard sizing.
- **Encrypted Secret Vault (AES-256-GCM)**: Store global and per-instance API keys/tokens encrypted per user with a write-only UI and `.env` import, injected RAM-only as `$ENV_VAR` and live read-only files at `/run/kernbox/secrets/<NAME>`.
- **Multi-Core SMP & Wasm JIT**: Boot 1–4 vCPU sandboxes in milliseconds over SharedArrayBuffer workers, plus built-in `kernbox-compat` for ARMv8.3 (`LDAPR`) binary compatibility.
- **Private Inter-VM Mesh, Tailscale / Headscale & NetBird VPN**: Connect your own running VMs internally via `<name>.kernbox.local:<port>` (strictly isolated per user) or join individual VMs to **Tailscale**, **Headscale**, or **NetBird** (Cloud or self-hosted) with interactive browser login, AES-256-GCM encrypted keys/identities, and live topbar status chips.
- **No Privileged Container Required**: Runs completely inside Cloudron's standard unprivileged, read-only container with an SSRF-safe outbound network proxy and automatic Cloudron backups of `/app/data`.
