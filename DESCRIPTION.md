**Kernbox** gives every Cloudron user their own personal Linux playgrounds — booting real Alpine Linux, Debian 13, or BusyBox environments in under a second inside an isolated WebAssembly Linux 7.x kernel powered by [unkernel](https://github.com/pithings/unkernel).

### Highlights

- **Cloudron SSO & Multi-User Isolation**: Every Cloudron user signs in via OpenID Connect (OIDC) and manages their own private instances.
- **Encrypted Secret Vault (AES-256-GCM)**: Store global and per-instance API keys/tokens encrypted per user with a write-only UI and `.env` import, injected RAM-only as `$ENV_VAR` and live read-only files at `/run/kernbox/secrets/<NAME>`.
- **Multi-Core SMP & Wasm JIT**: Boot 1–4 vCPU Alpine, Debian, or BusyBox sandboxes in milliseconds over SharedArrayBuffer workers, plus built-in `kernbox-compat` for ARMv8.3 (`LDAPR`) binary compatibility.
- **Persistent Server-Side Storage & Backups**: Each instance stores its OS overlay (`kwdata.img`) and live-mounted `/work` workspace directly inside Cloudron's `/app/data`, automatically included in Cloudron backups and accessible across devices.
- **Instant Instance Switching**: Create, start, stop, restart, clone, or reset OS overlays (while optionally keeping `/work`) in one click.
- **Mobile-First PWA (Termius-Style UX)**: Installable Progressive Web App for iOS & Android with a sticky extra-keys bar (`ESC`, `TAB`, sticky `CTRL`/`ALT`, `^C`, arrow keys, symbols, Paste), 1-tap Quick Snippets, slide-over instance drawer, bottom-sheet menus, and `visualViewport` virtual-keyboard sizing.
- **Multi-Tab Persistent Terminal**: Powered by `xterm.js` with server-side scrollback replay — close your browser tab or switch devices and resume right where you left off.
- **Built-in `/work` File Browser & Port Preview**: Upload/download files directly into `/work` and preview HTTP servers running on guest loopback ports over vsock.
- **No Privileged Container Required**: Runs completely inside Cloudron's standard unprivileged, read-only container with an SSRF-safe outbound network proxy.
