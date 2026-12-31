# Changelog

All notable changes to Kernbox will be documented in this file.

## [0.21.7] - 2026-12-31

### Security

- Update ws to 8.23.4 to prevent denial of service from excessive decompression and processing many small buffered chunks (GHSA-8862-65x6-997w, GHSA-25qv-j4h4-x525).

## [0.21.6] - 2026-12-29

### Git workspace dialog

- Fix unreadable distribution choices and white inputs in dark mode. Align the fields and stack them on narrow screens.
- Keep the actions visible while scrolling through the form or import log. Show validation errors inside the dialog and clear them on edit.
- Group the two optional Devcontainer settings with their trust warning. Both remain off by default.

## [0.21.5] - 2026-12-29

### Operator-defined quotas

- Honour configured counts for stored instances, running server VMs, templates and snapshots. This fixes [#16](https://github.com/patattzel/kernbox/issues/16), where a running limit of 80 silently became 20.
- **Before upgrading**, review any explicit zero or high values. For these four counts, `0` now means unlimited (previously one). The defaults remain 12, 3, 16 and 8 respectively. Domain binding and per-VM resource limits keep their existing semantics.
- Show unlimited counts as `∞`, log malformed settings and pass all four quotas through Compose and Helm. The [guide](https://patattzel.github.io/kernbox/guide/getting-started#count-quotas) explains how to check effective values.
- Test the 80/81 boundary with simulated runtime entries and exercise unlimited quotas with an Alpine boot, snapshot and template through the authenticated API.

## [0.21.4] - 2026-12-27

### MCP administration

- Require the exact application Origin for admin changes, including removal of pending registrations.
- Show registration usage and rejection counts in **API & MCP**. Operators can pause new registrations for 15 minutes or until restart, and resume early. A server-wide disable setting always wins.
- Keep invalid client metadata out of the global registration quota while retaining per-source limits. Existing clients and grants are unaffected. Cloudron operators still opt in by OIDC subject ID.

### Tests

- Exercise the full admin middleware, rate limits, capacity, pause and recovery. Test OCI token redirects, TLS hostname handling and credential isolation with three real local HTTPS endpoints in CI.

## [0.21.3] - 2026-12-27

### Security

- Pin OCI connections to checked DNS answers on every request and redirect. Keep TLS hostname checks and strip authorization on cross-origin downloads.
- Restrict token redirects to the original token service. For private registries using a separate token service, configure exact HTTPS pairs in `OCI_TRUSTED_TOKEN_ORIGINS`.
- Reclaim unconfirmed MCP registrations after 15 minutes, including pending entries created by 0.21.2. Preserve existing clients, tokens and in-progress authorizations.

### Administration

- Review pending MCP registrations and remove idle ones under **API & MCP**. Local administrators have access. For Cloudron, explicitly set `MCP_ADMIN_OIDC_SUBJECTS` to trusted subject IDs.
- Set `MCP_REGISTRATION_ENABLED=false` to pause new registrations without revoking existing connections. Registration remains enabled by default.
- Cloudron permissions and sign-in defaults are unchanged.

## [0.21.2] - 2026-12-26

### Security

- Standalone Docker now checks authentication before listening. On a fresh local-auth volume set both `LOCAL_AUTH_ADMIN_USER` and `LOCAL_AUTH_ADMIN_PASSWORD` before startup. Existing accounts remain valid. Compose now publishes on `127.0.0.1` by default. Check `KERNBOX_BIND` if your proxy runs on another host.
- Limit authenticated OCI token requests to the registry's HTTPS origin and Docker Hub's designated token service.
- Limit MCP consent to the requested privilege level or lower. Reject unknown scopes and excessive grants.
- Rate-limit dynamic OAuth registration, expire unconfirmed registrations after 24 hours and preserve existing clients at capacity.

### Release notes

- Publish GitHub Releases from this changelog after the image and standalone checks pass. Cloudron continues to use the verified image catalog. Cloudron authentication and permissions are unchanged.

## [0.21.1] - 2026-12-26

### Fixed

- Show the actual workspace distribution after a Git import. Start a fresh import with **New import** and keep dismissed jobs and deleted workspaces out of the dialog.
- Explain how to free a server slot when the Git workspace limit is reached.

## [0.21.0] - 2026-12-26

### Added

- Open an HTTPS Git repository in a server VM from the web interface, REST API or MCP using `kernbox_open_repo`. The checkout persists in `/work`.
- Discover Dev Container settings. Import the ARM64 image and enable repository environment and lifecycle commands separately for trusted projects. Both options are off by default.
- Run Kernbox with the standalone CLI. Add systemd and Proxmox LXC installers and a single-replica Helm chart for self-hosting.

## [0.20.8] - 2026-12-26

### Fixed

- Initialize ZeroNetX local controls on direct visits to Config and Plugins. Keep them accessible while waiting for ZeroHello peers and load downloaded trackers from the data directory.
- Add `zeronetx-tor-status` for bootstrap and circuit checks. Rebuild the ZeroNetX template and create a new instance to apply these changes.

## [0.20.7] - 2026-12-26

### Fixed

- Bind the Alpine k3s preset to the VM's private eth0 address so system pods can reach the Kubernetes service. Select the preset again to update an existing startup command.
- Preserve domain and port inputs across scans. Prefer the ZeroNetX web port and keep internal services out of the quick preview links.

## [0.20.6] - 2026-12-26

### Fixed

- Load local CSS, scripts and images in ZeroNetX sandbox frames on private aliases using short-lived, single-use asset URLs. Keep private login cookies and the iframe sandbox unchanged.
- Restore shell numbers and the Startup tab label from new server checkpoints.

## [0.20.5] - 2026-12-26

### Fixed

- Retry initial connection after a restart. Reject maintenance pages returned as API responses, uploads or workspace files. Keep the application shell available through a Cloudron restart.

## [0.20.4] - 2026-12-26

This tag was superseded by 0.20.5 before separate publication in the Cloudron catalog.

### Fixed

- Allow the ZeroNetX recipe to build and start with local trackers when the optional external tracker service times out or returns an HTTP error. Rebuild the template with the new recipe to apply this change.

## [0.20.3] - 2026-12-26

### Fixed

- Protect editor and template drafts, check file revisions and keep conflicting browser changes as separate files.
- Sync browser workspaces in both directions and reset the file list when switching instances.
- Check server capacity before creation. Report partial success if a later start fails.
- Restore OCI shell environments, repair the Alpine k3s preset and show startup exit status.
- Offer private root access for ZeroNetX. Show Wayland relay status and reconnect the built-in foot launcher after wake.
- Make preset updates explicit, refresh the catalog on focus and improve mobile controls and accessible selection states.

## [0.20.2] - 2026-12-26

### Fixed

- Decode and encode the length-prefixed Wayland relay stream across WebSocket packet boundaries.
- Keep the desktop visible during status refreshes and preserve the compositor when switching between shell tabs and Desktop.
- Maximize the first Wayland window on narrow screens and show the shell connection status only in shell tabs.

After updating, save work, reload the web app and open Desktop. If a previous launch already failed, use **▶ foot** there or stop and start the VM. No template rebuild is required for this fix.

## [0.20.1] - 2026-12-26

### Fixed

- Start the Wayland preset's foot terminal once the Desktop connection is listening. Validate required applications during the build.
- Use a single set of blueprints for the UI and server. Configure Xorg for the VM framebuffer and input devices, keep user settings under HOME and wait for the display.
- Check Tor control authentication and SOCKS availability before starting ZeroNetX.
- Run startup commands on fresh browser VM boots and preserve the working template settings if a rebuild fails.
- Recover sparse space on small disk images after expansion when the host reserves unwritten blocks.

### Updating

Open Templates & Blueprints and use **Update Preset** for saved Computer-Use, Wayland and ZeroNetX recipes. Review any custom edits first. Rebuilding a template affects new instances only. Existing server VMs using the exact startup command `wland foot` get the new startup timing on a fresh boot. Open Desktop to connect.

## [0.20.0] - 2026-12-26

### Added
- **SSH-over-WebSocket CLI (`kernbox-ssh`) for VS Code & Cursor Remote-SSH**:
  - Added zero-dependency Node.js >= 18 CLI [`bin/kernbox-ssh.mjs`](bin/kernbox-ssh.mjs) (also served directly from `GET /cli/kernbox-ssh` and declared as `"bin": { "kernbox-ssh": "./bin/kernbox-ssh.mjs" }`) with built-in RFC 6455 WebSocket client (`Authorization: Bearer` header, zero `ws` dependency), `proxy` (`ProxyCommand` stdin/stdout bridge), `forward` (local TCP port forwarding `127.0.0.1:localPort -> guest:port`), and `config` (`~/.ssh/config` generator for VS Code / Cursor Remote-SSH).
  - Added authenticated raw TCP-over-WebSocket tunnel endpoint `WS /ws/instances/:idOrName/tcp/:port` with scoped PAT (`exec`/`full`), session cookie + CSWSH `Origin` validation, and transparent auto-start / auto-wake of hibernated VMs.
  - Added 1-click guest OpenSSH server setup (`POST /api/instances/:id/ssh/setup`, `GET /api/instances/:id/ssh/info`, MCP tool `kernbox_setup_ssh` with MCP Task support, and the topbar **💻 SSH** modal) that installs `openssh-server` on Alpine/Debian, configures hardened key-only authentication (`PasswordAuthentication no`), validates/writes SSH public keys (`~/.ssh/authorized_keys`), persists host keys on `kwdata.img`, and starts `sshd` on port `22`.
- **OCI Image Import (`linux/arm64`) Without Docker Daemon or Privileges**:
  - Added pure-Node, SSRF-safe OCI Distribution v2 registry puller & ext4 builder (`src/server/oci-importer.ts`) supporting Docker Hub (`library/...` short names), GHCR, Quay, MCR, GCR, and private registries (Bearer token + Basic auth), multi-arch Image Index `linux/arm64` resolution (rejecting `amd64`-only images cleanly), per-layer SHA-256 verification, PAX/GNU tar extraction, OCI whiteouts (`.wh.<name>` & `.wh..wh..opq`), and unprivileged `mkfs.ext4 -L kwroot -d` rootfs creation (100% Cloudron & read-only rootfs compatible — no Docker daemon, no root, no loop/FUSE mounts).
  - Automatically injects unkernel boot metadata (`/usr/lib/kw-distro`, `/usr/lib/kw-image`), universal `/usr/local/sbin/kw-init` PID 1, `user` account, and `/etc/profile.d/kernbox-oci-env.sh` from OCI `Config.Env`, while recording `ExposedPorts` and default startup command.
  - Added `POST /api/templates/import-oci` (async job with live log streaming), MCP tool `kernbox_import_oci_image` (with MCP Task support), configurable `MAX_OCI_IMPORT_MB` limit (default `1536` MiB), **🐳 Import OCI Image (linux/arm64)** UI panel inside Templates, and custom `distro.ext4` support across instance creation, cloning, template saving, and `createKernel`.
- **Native Multi-Window Wayland Desktop Compositor (`wland`)**:
  - Integrated `wland@0.1.0-261208-e72f4c9` (`wland/client` WebAssembly compositor + `wland/keymaps`) alongside the existing `/dev/fb0` framebuffer desktop via per-instance `desktopBackend: "fbdev" | "wayland"`.
  - Added `WlandBinaryManager` (`src/server/wland-binary.ts`) to extract and cache the bundled offline static Linux ARM64 `wlandr` relay (`wlandr-linux-arm64.br`) into `<DATA_DIR>/cache/bin/wlandr-<ver>/wlandr` and mount it read-only into Wayland VMs at `/usr/lib/kw/wlandr` with `/dev/kwshm` (`shm: true`).
  - Added multiplexed Server-Compute Wayland bridge `WS /ws/instances/:id/wayland` (`src/server/wayland-bridge.ts`: `vsock:1023` + async `vm.shm` buffer reads with `deflate-raw` compression) plus direct zero-copy Browser-Compute `createStreamLink` + `vm.shm` transport (`src/web/wayland-view.ts`), live multi-window taskbar, XKB keymap switcher, and a built-in **🪟 Wayland Desktop (Debian)** Blueprint preset.
- **MCP 2026 & OpenAPI 3.1 Expansion (30 Tools)**:
  - Upgraded `/mcp` and `/api/openapi.json` to `0.20.0` with **30 scope-filtered MCP tools** (adding `kernbox_setup_ssh`, `kernbox_import_oci_image`, and `desktopBackend` on `kernbox_create_instance`), bumped Service Worker cache to `kernbox-shell-v42` (bypassing `/cli/`), and updated `Dockerfile` & `Dockerfile.standalone` to ship `bin/kernbox-ssh.mjs`.

## [0.19.0] - 2026-12-25

### Added
- **Standalone Docker Compose, Generic OIDC & Built-In Local Auth (100% Cloudron-Compatible)**:
  - Added multi-stage `Dockerfile.standalone`, hardened `docker-compose.yml` (`no-new-privileges:true`, non-root `node` user, `/data` volume, `/health` healthcheck), and `.env.standalone.example` for deploying Kernbox anywhere (Docker Compose, Coolify, Dokploy, Unraid, Kubernetes) without modifying the dedicated Cloudron `Dockerfile` or `CloudronManifest.json`.
  - Added built-in **Local Auth** (`src/server/local-auth.ts`, `LOCAL_AUTH_ENABLED=true` in standalone; defaults to `false` on Cloudron via `start.sh`) with first-run admin setup (`/auth/local/setup`), `crypto.scrypt` password hashing, constant-time verification, brute-force rate limiting (10 attempts / 15 min), password changes (`/auth/local/password`), admin user management (`/auth/local/users`), optional self-signup (`LOCAL_AUTH_ALLOW_SIGNUP`), and env seeding (`LOCAL_AUTH_ADMIN_USER`/`LOCAL_AUTH_ADMIN_PASSWORD`/`LOCAL_AUTH_USERS`).
  - Expanded **Generic OIDC** (`OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_SCOPES`, `OIDC_CLIENT_AUTH_METHOD=client_secret_post|client_secret_basic|none`, `OIDC_USERNAME_CLAIM`, `OIDC_GROUPS_CLAIM`, `OIDC_ALLOWED_GROUPS`) to work seamlessly with Authentik, Authelia, Keycloak, Pocket ID, Zitadel, Google, and Cloudron OIDC.
- **Auto-Hibernate (Scale-to-Zero) & Transparent Wake-on-Request**:
  - Added live RAM checkpoint hibernation (`POST /api/instances/:id/hibernate`, `POST /api/instances/:id/wake`, MCP tool `kernbox_hibernate_instance`, UI `💤 Hibernate` & `⚡ Wake` buttons, and per-instance `autoHibernate`, `idleTimeoutMinutes`, `wakeOnRequest` settings).
  - Uses `unkernel`'s atomic `vm.snapshot({ dropCaches: true, commit, hold: () => "stop" })` in-place on `kwdata.img` (zero disk duplication) to release 100% of guest RAM while preserving running processes, sockets, and `/tmp` RAM state.
  - Transparent single-flight coalesced wake on custom domains, wildcard previews, `/preview/`, `/preview-cap/`, `/share/`, MCP/REST (`exec`, `screenshot`, `desktop_input`), terminal/display WebSockets, and inter-VM mesh peer traffic, with per-instance public wake rate limiting (`PUBLIC_WAKE_RATE_LIMIT`).
- **Computer-Use Desktop Blueprint Preset & Auto-Wake**:
  - Added built-in **`🖥️ Computer-Use Desktop (Debian)`** Blueprint preset (Xorg `fbdev` + Openbox + `tint2` + `xterm` + `xdotool` + `xclip` + Python 3, `desktop: true`, `1024x640`) across both server templates and the Web UI Blueprint Builder.
  - Enabled automatic wake of hibernated VMs on `kernbox_screenshot`, `kernbox_desktop_input`, and REST screenshot/action calls.
- **MCP 2026 Upgrade (OAuth 2.1, Tasks, Elicitation, Resources, Prompts & 28 Tools)**:
  - Upgraded `/mcp` to Streamable HTTP protocol negotiation (`2026-07-28`, `2025-11-25`, `2025-06-18`, `2025-03-26`) with `Mcp-Session-Id` session management, `MCP-Protocol-Version`, and `28` scope-filtered tools (adding `kernbox_hibernate_instance`).
  - Added native **OAuth 2.1 Authorization Server** (`src/server/mcp-oauth.ts`) for MCP clients: RFC 9728 Protected Resource Metadata (`/.well-known/oauth-protected-resource`), RFC 8414 Auth Server Metadata (`/.well-known/oauth-authorization-server`), RFC 7591 Dynamic Client Registration (`/oauth/register`), PKCE `S256` Authorization Code + Consent UI (`/oauth/authorize`), Refresh Token Rotation (`/oauth/token`), RFC 7009 Revocation (`/oauth/revoke`), and RFC 9728 `401 WWW-Authenticate` discovery on `/mcp` (`kbo_` OAuth tokens are strictly isolated to `/mcp` while `kbx_` PATs remain 100% supported).
  - Added **MCP Tasks** (`src/server/mcp-tasks.ts`: `params.task`, `tasks/get`, `tasks/list`, `tasks/result`, `tasks/cancel`), stateless **MCP Elicitation** (`inputRequired` confirmation for destructive/public-domain actions when clients advertise `capabilities.elicitation`), **MCP Resources** (`kernbox://instances`, `kernbox://templates`, `kernbox://domains`, `kernbox://instances/{id}`, `/ports`, `/snapshots`, `/work/{path}`), and **MCP Prompts** (4 built-in agent playbooks).
  - Bumped Service Worker cache to `kernbox-shell-v41` (bypassing `/oauth/`, `/.well-known/`, `/preview-cap/`, and `/mcp`) and updated OpenAPI / MCP / package / CloudronManifest versions to `0.19.0`.

## [0.18.1] - 2026-12-25

### Fixed
- **Stale Terminal Shell Output After Deleting or Switching Instances ([#11](https://github.com/patattzel/kernbox/pull/11))**:
  - Dispose and clear `#xterm-host` immediately on instance deletion, stop, restart, clone, create, import, OS reset, and selection switch so a deleted instance's terminal output never reappears when starting a new instance.
  - Reset xterm search decorations and screen buffer cleanly on disconnect without triggering `Viewport.syncScrollArea` errors on a disposed terminal.
  - Automatically attach cleanly to a remaining running instance after deletion and defer `BrowserVmManager.start()` running-state rendering until the initial shell tab is spawned.
  - Bumped Service Worker cache to `kernbox-shell-v40` and updated OpenAPI / MCP server versions to `0.18.1`.

## [0.18.0] - 2026-12-23

### Added
- **Rakazo & AI Agent Desktop Computer Integration (`/dev/fb0` PNG Screenshots, Virtual Evdev Input & 27 MCP Tools)**:
  - Added `POST /api/instances/:id/screenshot` (zero-dependency `/dev/fb0` RGBA-to-PNG encoder) and `POST /api/instances/:id/display/actions` (virtual evdev mouse, scroll, keyboard chords, and Rakazo `ScreenAction` compatibility).
  - Extended `POST /api/instances/:id/exec` with `argv`, `env`, and live `application/x-ndjson` streaming, plus `GET|POST /api/instances/:id/guest-files` (symlink-safe binary `/work` access up to 16 MiB).
  - Upgraded Streamable HTTP `/mcp` (`2025-03-26`) with `OPTIONS` CORS preflight (`204`), `desktop`/`desktopSize` parameters on `kernbox_create_instance`, and multi-part `image/png` `kernbox_screenshot` + `kernbox_desktop_input` tools (27 tools total).
- **Scoped Sibling Cloudron Egress (`ALLOWED_PRIVATE_HOSTS`)**:
  - Allows explicitly allowlisted hostnames and `*.domain` wildcards (e.g. sibling Cloudron apps like Rakazo or self-hosted NetBird) to resolve to private/hairpin IPs while keeping `ALLOW_PRIVATE_NETWORK=false` and unconditionally blocking cloud metadata (`169.254.169.254`, `fd00:ec2::254`), link-local, and direct private IP literals — honored across both `SafeWispServer` and Tailscale/NetBird control URL validation.

### Fixed
- **NetBird in Alpine & Debian Guest VMs (`/dev/net/tun` Permission Denied)**:
  - Run `netbird service run`, `netbird up`, `netbird status`, and `/usr/local/bin/netbird` symlink creation as guest `root` (`user: "root"`) so Alpine and Debian VMs (whose default shells run as `uid=1000`) have `CAP_NET_ADMIN` and access to `/dev/net/tun` (`0600 root:root`).
- **Unbuffered SSE / NDJSON Streaming on Custom Domains**:
  - Automatically set `X-Accel-Buffering: no` in `proxyGuestDomainHttp` for `text/event-stream` and `application/x-ndjson` responses so Cloudron's nginx flushes streamed LLM tokens immediately.
  - Bumped Service Worker cache to `kernbox-shell-v39` and updated OpenAPI / MCP server versions to `0.18.0`.

## [0.17.7] - 2026-12-20

### Fixed
- **ZeroNetX Preset Ownership Fix (`trackers_ext.txt`)**: Run the final `zeronet.py --version` verification step as `user` (`su -s /bin/sh user`) instead of `root` after `chown -R user:user /home/user/ZeroNetX`, preventing `zeronet.py --version` from creating a root-owned `/home/user/ZeroNetX/data/trackers_ext.txt` that caused `PermissionError` on first boot.
  - Bumped Service Worker cache to `kernbox-shell-v38` and updated OpenAPI / MCP server versions to `0.17.7`.

## [0.17.6] - 2026-12-20

### Improved
- **Standard Writable `/home/user/ZeroNetX` Layout for ZeroNetX Preset**:
  - Installed the entire ZeroNetX tree (`src/`, `plugins/`, `data/`, `zeronet.conf`, `zeronet.py`, and `start.sh`) directly under `/home/user/ZeroNetX` owned by `user:user` (on the persistent `ext4` overlay) instead of root-owned `/opt/zeronetx`, so ZeroNetX's standard layout is visible directly in `~` and its built-in self-updater and `UiPluginManager` have full write access.
  - Bumped Service Worker cache to `kernbox-shell-v37` and updated OpenAPI / MCP server versions to `0.17.6`.

## [0.17.5] - 2026-12-20

### Improved
- **1-Click Built-In Preset Updates & Duplicate-Free Template Editing**:
  - Owned templates matching a built-in Blueprint preset with a newer recipe/startup command now show a **`✨ Preset update`** badge and a 1-click **`↻ Update Preset`** button to update and rebuild the template in place (avoiding accidentally rebuilding an older saved recipe).
  - Clicking a matching-distro starter preset pill while editing a template now stays in Edit Mode and loads the latest preset recipe into that template instead of exiting edit mode and creating a duplicate.
  - Clicking a starter preset pill when you already own a template with that same preset name & distro automatically switches to in-place update mode (`↻ Update & Rebuild`).
  - Bumped Service Worker cache to `kernbox-shell-v36` and updated OpenAPI / MCP server versions to `0.17.5`.

## [0.17.4] - 2026-12-19

### Fixed
- **ZeroNetX + Tor (Debian) Preset — Full Plugins, Persistent Config & Out-of-the-Box Peer Discovery**:
  - Included ZeroNetX's plugin submodules (`ZeroNet-Plugins`, `Plugin-NameYo`, and `Plugin-PeerMessage`) when fetching via GitHub tarballs — fixing `Unknown protocol: http/https/udp` tracker errors caused by empty `plugins/` directories in tarball archives.
  - Added `--config_file /home/user/zeronet-data/zeronet.conf` so ZeroNetX can persist its random FileServer port and `CONFIG` UI edits without hitting `PermissionError` in `/opt/zeronetx`.
  - Switched the preset default from `--tor always` to `--tor enable` (Tor hidden service + `.onion` peers enabled alongside fast clearnet trackers/peers so ZeroHello and sites download in seconds; users can still toggle `Tor: Always` anytime via ZeroNetX's `CONFIG` UI).
  - Bumped Service Worker cache to `kernbox-shell-v35` and updated OpenAPI / MCP server versions to `0.17.4`.

## [0.17.3] - 2026-12-19

### Fixed
- **WebSocket Reconnect Loop on Custom Domains (`Origin` vs `Host` mismatch)**:
  - When `Preserve external Host header` is disabled (default), Kernbox now also rewrites matching same-domain `Origin` (WebSocket & HTTP) and `Referer` (HTTP) headers to `http://127.0.0.1:<port>` so strict guest servers checking `Origin == Host` (**ZeroNetX**, JupyterLab, Grafana, code-server) accept WebSocket connections cleanly instead of rejecting them with `403 Invalid origin` in a disconnect loop.
  - Third-party cross-origin headers are never rewritten, preserving full CSWSH/CSRF protection on both private and public custom domains.
- **Blueprint Build Log Auto-Scroll & Text Selection**:
  - Live build logs now append only new deltas via `TextNode` instead of overwriting `textContent` every second, preserving active text selection and scroll position when scrolling up to read output.
  - Added a **`📋 Copy`** button in the build log header and an **Auto-scroll paused · `↓ Jump to bottom`** bar when scrolled up, plus an explanatory build log note before Debian package installation so `policy-rc.d` messages don't look like errors.
- **Resilient Distro Prefetch in Docker Builds**: Added 3-attempt retry with backoff in `scripts/prefetch-distros.mjs` to handle transient GitHub connection timeouts.

### Improved
- **Clearer Domains & Ports UI/UX**:
  - Renamed the topbar button from `Preview` → **`🌐 Domains & Preview`** so Cloudron alias domain binding is immediately discoverable.
  - Added smart guest port classification: web UI ports (such as `:43110 · ZeroNetX UI`) are prioritized in topbar quick chips and auto-selected in the modal, while internal daemon/P2P ports (Tor SOCKS `:9052`, Tor Control `:9053`, ZeroNetX P2P `:15441`, SSH/DBs) are grouped separately as internal-only with an inline warning if manually selected.
  - Synced the custom domain submit button dynamically (**`Bind :43110`**) and clarified that HTTP + WebSockets share a single Web UI port.
  - Bumped Service Worker cache to `kernbox-shell-v34` and updated OpenAPI / MCP server versions to `0.17.3`.

## [0.17.2] - 2026-12-18

### Fixed
- **Faster & Verified `🧅 ZeroNetX + Tor (Debian)` Blueprint Builder Preset**:
  - Replaced `build-essential` / `-dev` compilers, full `git clone`, and optional `i2p.socket` (which pulled legacy `pycrypto` C builds and caused builds to exceed the old 600s timeout) with prebuilt Debian 13 `apt` Python packages, direct GitHub tarball extraction, and prebuilt ARM64 `coincurve` wheels — cutting the build to ~7.5 minutes with zero C compilation.
  - Fixed ZeroNetX runtime startup on `unkernel` Debian 13: disabled the system Tor init script during build (`policy-rc.d` + `update-rc.d`), moved Tor to dedicated ports (`9052`/`9053`), stored Tor & ZeroNetX SQLite data (`content.db`) on the persistent `ext4` overlay (`/home/user/tor-data` & `/home/user/zeronet-data`, avoiding 9p SQLite locking `disk I/O error`) while keeping readable logs in `/work/zeronet-log`, added `--open_browser False`, and patched an upstream ZeroNetX `py3-latest` `UiRequest.actionRedirect` bug (`yield from self.formatRedirect(url)`) so root `/` redirects cleanly (`301` → `200`) behind Custom Domains and previews.

### Improved
- **Configurable Blueprint Builder Timeout & Debian Build RAM**:
  - Raised the default Blueprint Builder timeout from `10m` (`600s`) to **`20m` (`1200s`)**, configurable from `1`–`60` minutes via `BLUEPRINT_BUILD_TIMEOUT_MINUTES` in `/app/data/env.sh`.
  - Debian blueprint builds now default to `1024 MiB` RAM (instead of `512 MiB`), log the build VM's RAM/vCPU/timeout budget in the live build output, and clarify timeout errors (`temporary build VM was stopped and cleaned up`).
  - Bumped Service Worker cache to `kernbox-shell-v33` and updated OpenAPI / MCP server versions to `0.17.2`.

## [0.17.1] - 2026-12-18

### Improved
- **UI/UX Polish (Desktop & Mobile)**:
  - Refined sidebar instance cards: moved the `💻 Local` pill to the metadata row and widened the sidebar slightly (`278px`) so instance names stay readable without clipping, added a crisp 3px left active accent bar, and surfaced mapped custom domain counts (`🌍`) directly in the sidebar.
  - Upgraded the **Preview, Custom Domains & Public Share** modal to the sticky `.modal-flex` header/footer layout with cleanly framed section cards, semantic `🔒 Private` (teal) and `🌍 Public` (amber) badges, and clickable topbar `🌍 N` / `🔗 N` chips.
  - Enriched the stopped-instance stage card with OS disk size, swap mode (`zram`/`zswap`), and Private Mesh DNS hostname (`<name>.kernbox.local`).
  - Pinned the **`+`** new-shell button outside horizontal tab scrolling on mobile (`< 640px`) so interactive shells remain 1 tap away alongside `⚡ Startup`.
- **Documentation Site Integration**:
  - Added direct links to the new Kernbox documentation site (`https://patattzel.github.io/kernbox/`) across the Login screen, Sidebar footer, Welcome view, Preview/Domains modal, API/MCP modal, and `CloudronManifest.json` (`documentationUrl`).
  - Bumped Service Worker cache to `kernbox-shell-v32` and updated OpenAPI / MCP server versions to `0.17.1`.

## [0.17.0] - 2026-12-17

### Added
- **Cloudron `multiDomain: true`, Custom Alias Domains & Automatic Wildcard Subdomain Port Routing**:
  - Enabled `"multiDomain": true` in `CloudronManifest.json` so Cloudron admins can attach custom alias domains (e.g. `zeronet.yourdomain.com`) or wildcard aliases (`*.apps.yourdomain.com`) under **Cloudron → Location → Aliases**.
  - Added top-level HTTP & WebSocket Host routing to proxy any guest TCP port directly at root `/` **without** `CSP: sandbox` — enabling root-path apps with iframes, cookies, and WebSockets (**ZeroNetX + Tor**, Grafana, code-server, JupyterLab, Next.js, OpenTerminal) on their own origin.
  - Added **Zero-Config `CLOUDRON_ALIAS_DOMAINS` auto-discovery**: automatically detects wildcard aliases (`*.apps.yourdomain.com`) for instant private root-path previews (`https://<port>-<instanceId>.apps.yourdomain.com/`, overrideable via `PREVIEW_WILDCARD_DOMAIN` or disabled with `off`) and surfaces exact Cloudron aliases as 1-click chips in the **Preview & Custom Domains** modal.
  - Added full Custom Domain management UI (Private owner-only / Public access toggle, optional `Preserve Host` header toggle, Copy/Open/Remove, topbar badges), REST API (`/api/domains`, `/api/instances/:id/domains`, `/api/instances/:id/domains/:routeId`), OpenAPI 3.1 docs, and 3 new MCP tools (`kernbox_list_domains`, `kernbox_create_domain`, `kernbox_delete_domain` — now **25 MCP tools** total).
  - Added configurable `WISP_MAX_STREAMS` (default raised from `128` → `256`, clamped `32..1024`) for P2P/Tor workloads, plus `ALLOWED_CUSTOM_DOMAINS`, `MAX_DOMAINS_PER_USER` (default `5`), and `ALLOW_PUBLIC_DOMAIN_ROUTES`.
- **Built-In `🧅 ZeroNetX + Tor (Debian)` Blueprint Builder Preset**:
  - One-click Debian 13 Blueprint Builder recipe that installs Tor and `ZeroNetX/ZeroNet` (using prebuilt ARM64 `apt` Python wheels + venv), configures a Tor hidden service with persistent `/work/tor-data` & `/work/zeronet-data`, and launches ZeroNetX on `127.0.0.1:43110` (`--tor always`).

### Security
- **Strict Origin & Cookie Isolation for Multi-Domain Routing**:
  - Hardened primary HTTPS cookies to `__Host-kernbox_session` and `__Host-kernbox_oidc_tx` (host-only, `Secure`, `HttpOnly`, `SameSite=Lax`, no `Domain`) to defeat sibling/child subdomain cookie tossing.
  - Added single-use 60s HMAC handoff tickets (`/auth/domain-handoff` → `/__kernbox_auth`) issuing scoped `__Host-kernbox_dom_auth` cookies and explicit `/__kernbox_logout` cleanup, with strict open-redirect protection on `returnTo` and handoff targets.
  - Stripped Kernbox cookies from forwarded HTTP & WebSocket `Cookie` headers, sanitized guest `Set-Cookie` headers (stripping `Domain=` and blocking `kernbox_*` shadowing), stripped guest `Strict-Transport-Security`, enforced HTTPS-aware CSRF & WebSocket CSWSH checks, streamed guest HTTP responses via `Readable.fromWeb` (preventing heap OOM), and actively terminated live WebSocket tunnels upon route deletion/modification.
  - Restricted Express `trust proxy` to `CLOUDRON_PROXY_IP` (+ `loopback`) when running on Cloudron.
  - Bumped Service Worker cache to `kernbox-shell-v31` and updated OpenAPI / MCP server versions to `0.17.0`.

## [0.16.0] - 2026-12-14

### Added
- **Configurable & Expandable Sparse OS Overlay Disk (`kwdata.img`)** (#6):
  - Choose OS overlay disk size (`2 GiB` – `64 GiB`, default `2 GiB`, configurable via `DEFAULT_DISK_GIB` / `MAX_DISK_GIB`) when creating new Server-Compute instances in the Web UI, REST API (`POST /api/instances`), and MCP (`kernbox_create_instance`).
  - Expand existing stopped Server-Compute instances in-place without data loss via **Instance Settings → Expand OS Disk**, `POST /api/instances/:id/resize-disk`, or the new **`kernbox_resize_disk`** MCP tool (now **22 MCP tools** total). Uses `e2fsck -f -p` + `truncate -s` + `resize2fs` while preserving sparse file holes and invalidating stale `.kwsnap` sidecars.
  - Optimized sparse disk archive/template export (`encodeSparseImage`) with 4 MiB coarse zero-hole skipping for fast exports of large sparse disks.
- **UI Productivity: Hover Tooltips, Collapsible Sidebar & VM Sorting / Drag-and-Drop Reordering** (#7):
  - Added clear native hover tooltips (`title` + `aria-label`) on all icon-only topbar and sidebar controls.
  - Added a **collapsible left sidebar** toggle (`◧` / `◨`, persisted in `localStorage`) for distraction-free full-width terminal & desktop sessions.
  - Added **VM sorting** (Custom order, Name A–Z, Status, Distro, Recently created) and **drag-and-drop manual reordering** in the sidebar.
- **`unkernel` `0.3.0-261211-8c60aa6` Upgrade, Guest Swap (`zram` / `zswap`) & Path-Based 9p Inodes**:
  - Upgraded `unkernel` from `0.3.0-261202-b033dc7` to `0.3.0-261211-8c60aa6`, bringing `futex_waitv` (modern Node.js/libuv/Go/Rust/glibc workloads), in-kernel 64-bit math (`epoll`, `select`, `pipe`, `sched_setaffinity`), ARM64 crypto/SVE fixes, and improved Node 24/WASM stability.
  - Added configurable **Guest Swap** (`zram` compressed RAM swap enabled by default on new instances, `zswap` compressed RAM + `/data/swapfile`, or `off`) in Create, Settings, Templates, Archives, REST API, and MCP.
  - Switched `/work` and `/shared` 9p host mounts to `inodes: "path"` so inode numbers remain stable across VM restarts and snapshots (fixing `git`, `rsync`, `cargo`, and SQLite).
- **1-Click Legacy Instance Migration (`⚡ Migrate`)**:
  - Automatically detects existing pre-`0.16.0` instances (missing explicit `swapMode` or carrying incompatible snapshots from older `unkernel` versions) while preserving 100% of `/work` and `kwdata.img`.
  - Added `POST /api/instances/migrate` and `POST /api/instances/:id/migrate`, plus a 1-click **⚡ Migrate N legacy box(es)** sidebar button/modal and per-instance **⚡ Migrate Now** banner in Instance Settings to enable `zram`, clean incompatible old snapshots, and optionally restart running Server-Compute instances cleanly.
  - Bumped Service Worker cache to `kernbox-shell-v30` and updated OpenAPI / MCP server versions to `0.16.0`.

## [0.15.0] - 2026-12-06

### Added
- **WebSocket Upgrade Passthrough on `/preview/:id/:port/*`, `/preview-cap/:cap/*` & `/share/:token/*`**:
  - Raw bidirectional HTTP Upgrade tunneling over vsock (`vm.connect(port)`) so modern WebSocket apps inside guest VMs — **OpenTerminal**, **Vite/Next.js HMR**, **code-server**, **JupyterLab**, **Streamlit**, **Gradio**, and **ttyd** — work seamlessly over both authenticated Private Previews and unauthenticated Public Share links.
  - Browser HTML navigations to `/preview/:id/:port/` automatically redirect to a 12-hour port-scoped HMAC capability path (`/preview-cap/<cap>/`) so strict `CSP: sandbox` (opaque `null` origin, no `/api/*` access) works seamlessly with `fetch()` and `new WebSocket(...)` even when `SameSite=Lax` cookies are omitted.
  - Preserves strict security isolation: strips `Cookie`, `Authorization` & `Proxy-Authorization`, validates request lines against CR/LF injection, caps concurrent tunnels per instance (`32`), keeps VMs alive on active WS traffic (`touchActivity`), and actively disconnects open tunnels immediately on share revocation or expiry.
- **Built-In In-Guest Host CLI (`kernbox` via `vm.addCommand()`) & Live Web UI Notifications**:
  - Every running Server-VM now ships `/run/kw/bin/kernbox` first on `PATH` with subcommands: `kernbox info`, `kernbox peers`, `kernbox ports`, `kernbox snapshot [list | create [name]]`, `kernbox share <port> [ttl-hours]`, and `kernbox notify [--info|--success|--error] <message>`.
  - `kernbox share` is protected by a persistent per-instance opt-in setting (`allowGuestShare`, default `false`, toggleable live in Settings without restart and supporting permanent no-expiry shares once enabled) and automatically sends a Web UI toast notification whenever a share is published from inside the guest.
  - Added `GET /api/notifications?since=<id>` polled by the Web UI to display real-time toast notifications sent from long-running builds or AI agents inside your VMs.
- **Auto-Port Detection & Inline `/work` Code/Text Editor**:
  - Added `GET /api/instances/:id/ports` scanning `/proc/net/tcp` + `/proc/net/tcp6` (`TCP_LISTEN` state) inside running Server-VMs, surfacing 1-click **`🌐 :PORT`** preview & share chips inside the **Preview & Public Share** modal (with `↻ Scan`) and topbar.
  - Added `GET` / `PUT /api/instances/:id/files/content` (512 KiB UTF-8 limit, binary NUL rejection, strict path-traversal protection, atomic `O_NOFOLLOW` temp-file + `rename` preserving executable permissions) and an **Inline Code/Text Editor modal** in the `/work` drawer (`+ File` button, line/byte counter, `Tab` 2-space indent, `Ctrl/Cmd+S` save, explicit `⬇` download button).
- **Per-User Shared Folder (`/shared`) Across Instances**:
  - Configure `sharedMount` (`off`, `ro`, or `rw`) per Server-VM in Create, Settings, REST API, or MCP (`kernbox_create_instance`) to mount a private per-user directory (`/app/data/users/<user>/shared`) at `/shared` across your own VMs (including across live snapshot restores) with strict per-user isolation and a `📂 /shared` topbar indicator.
- **Custom Templates for 💻 Browser-Compute & Local Browser Live Snapshots**:
  - Added `GET /api/templates/:id/disk.kwsparse` exporting & caching gzipped `kwsparse` golden images (`encodeKwsparse`) so **💻 Browser-Compute** VMs boot custom templates directly via `DataDiskSpec.template`.
  - Added **Local Browser Live Snapshots** (OPFS / IndexedDB checkpoint capture, suspend-on-capture, instant resume with surviving detachable PTYs, and delete) directly inside the **📸 Snapshots** modal for Browser-Compute VMs.
- **Hardware Passthrough in 💻 Browser-VMs (Web Serial, WebUSB, Web Bluetooth LE)**:
  - Opt-in per-instance toggles for **🔌 Web Serial (`/dev/ttyACM0`)**, **🔌 WebUSB (`lsusb`/`libusb`)**, and **📶 Web Bluetooth LE (`hci0` / `VirtualLeController`)** in Create & Settings, plus a dedicated **🔌 Hardware Devices** modal (`🔌 HW`) for 1-click connect/disconnect in Chromium-based browsers over HTTPS.
- **MCP Server Expansion (21 Tools Total) & OpenAPI 3.1**:
  - Added 3 new MCP tools (`kernbox_build_template`, `kernbox_rebuild_template`, `kernbox_list_ports`), added `sharedMount` & `allowGuestShare` support to `kernbox_create_instance`, updated `openapi.ts` to `0.15.0`, refreshed `docs/` screenshots & showcase videos, and bumped Service Worker cache to `kernbox-shell-v29`.

### Fixed
- **Alpine Blueprint Builder & Starter Presets (`go`, `ripgrep`, `uv`)**: Automatically enables Alpine's `community` repository in `/etc/apk/repositories` inside temporary Alpine Blueprint Builder VMs (and explicitly in the Alpine starter presets, alongside `kernbox-compat` for `uv`) so packages like `go` and `ripgrep` resolve cleanly out of the box.

## [0.14.0] - 2026-12-06

### Added
- **Reusable Custom Templates / Golden Images (`📦 Templates`)**:
  - Save any configured instance as a reusable custom template via **⋯ → 📦 Save as Template** or `POST /api/templates/from-instance` (captures sparse `kwdata.img` OS overlay + safe VM defaults like `startupCommand`, `egressPolicy`, `keepAlive`, RAM/CPU, and optional `/work` skeleton — **never copies secrets or VPN credentials**).
  - Supports private per-user templates and optional **🌐 Shared** templates visible across all Cloudron users (read-only for non-owners), persisted under `/app/data/templates/` with configurable `MAX_TEMPLATES_PER_USER` quota (default `16`).
  - Pick any saved Custom Template directly inside the **+ New Instance** modal or via `POST /api/instances` (`templateId`, `includeTemplateWork`) to stamp out isolated agent identities (e.g. `VpTechops`, `VpLegal`, `VpSecurity`) with pre-installed `git`, `uv`, Go CLI tools, or OpenTerminal in under a second.
- **Declarative Blueprint Builder (Mini-Dockerfile) & 1-Click Rebuild**:
  - Build custom templates from a declarative `/bin/sh -e` setup recipe (`POST /api/templates/build`) inside an ephemeral build VM with live streaming build logs (`GET /api/templates/builds/:jobId`), starter presets (**🤖 Agent Toolkit Alpine**, **🤖 Agent Toolkit Debian**, **🌐 Node + Python**), in-place recipe editing (**✎ Edit**), automatic `apk`/`apt` cache cleanup, and 1-click **🔨 Rebuild** (`POST /api/templates/:id/rebuild`).
- **REST API, OpenAPI 3.1 & MCP Extensions (18 MCP Tools)**:
  - Added 4 new MCP tools (`kernbox_list_templates`, `kernbox_save_template`, `kernbox_delete_template`, `kernbox_clone_instance`), added `template` + `includeTemplateWork` parameters to `kernbox_create_instance`, and added optional `includeWork: false` to `POST /api/instances/:id/clone`.

### Upgraded & Optimized
- **Upgraded `unkernel` to `0.3.0-261202-b033dc7`** (from `0.3.0-261130-3ef745b`).
- **Pre-Compiled `WebAssembly.Module` Caching**: Caches compiled UP & SMP `unkernel.wasm` modules via `loadKernelModule()` across both Server-VMs (including Blueprint Builds) and Browser-VMs — faster boots and lower CPU spikes, plus transparent `cpuLimit` feedback in Browser-Compute.
- **Detachable Terminal Survival Across Live Snapshots**: Spawns shell & startup tabs with `detachable: true` and automatically re-attaches surviving PTYs (`vm.attach(..., { replay: true })`) on snapshot restore so running shells, editors, and dev servers continue seamlessly.
- **Gzip-Compressed Live VM Snapshots**: Compresses `vm.snap` transparently on disk (backwards-compatible with existing uncompressed snapshots), cutting snapshot storage & Cloudron backup size by ~65–80%.
- **14.2 MB Smaller Web Build + Pre-Compressed `/assets/*`**: Pruned duplicate `unkernel` WASM/virgl assets from `dist/web/assets/`, split `@xterm/*` into its own vendor chunk (main JS down to 46 KB Brotli), and served hashed JS/CSS bundles with pre-compressed Brotli/Gzip & immutable caching.
- **UX/UI Overhaul (Desktop & Mobile)**: Sticky modal headers/footers with `Escape`-to-close, segmented **💿 Base OS / 📦 Custom Templates** switcher in **+ New Instance**, balanced sidebar footer (`📦 Templates & Blueprints` full-width + `🔑 Secrets` / `🔌 API & MCP`), centered `.stage-card` Welcome & Stopped/Booting overlays with spinner, Debian rose / Browser teal semantic badges, responsive single-column mobile grids, refreshed `docs/` screenshots & MP4 showcase videos, and Service Worker cache bumped to `kernbox-shell-v27`.

## [0.13.2] - 2026-12-02

### Fixed
- **Black Desktop Screen After Restart / `▶ Xorg` Launch (`setsid` Session Detach)**: Fixed `kwtty` killing `~/.xinitrc` (`xsetroot`, `tint2`, `xterm`, `openbox`) on Browser-VMs as soon as the launcher shell exited (which left `Xorg` running on `/dev/fb0` with a solid black screen). Both `Xorg` and `~/.xinitrc` now launch detached via `setsid ... </dev/null` with stale WM cleanup and a fallback if `~/.xinitrc` is missing, and clicking `▶ Xorg` on Browser-VMs runs via `browserVms.exec()` instead of spawning extra dead `🖥️ Xorg` tabs. Bumped Service Worker cache to `kernbox-shell-v24`.

## [0.13.1] - 2026-12-02

### Fixed
- **Debian 13 Desktop Installer (`systemd` Stall / 512 MiB OOM Fix)**: Explicitly installs `systemd-standalone-sysusers`, `systemd-standalone-tmpfiles`, and `dbus-x11` so `xserver-xorg-core` (`udev`) no longer pulls the full `systemd` package during `apt-get install`, reuses `unkernel`'s baked-in APT package lists before falling back to `apt-get update`, auto-recovers interrupted `dpkg` runs (`dpkg --configure -a`), cleans cached `.deb` archives, and defaults newly created Debian Desktop instances to `1024 MiB` RAM when permitted. Bumped Service Worker cache to `kernbox-shell-v23`.

## [0.13.0] - 2026-12-02

### Upgraded
- **Upgraded `unkernel` to `0.3.0-261130-3ef745b`** (from `0.3.0-261129-61519ce`):
  - **1.35 MB smaller `unkernel.wasm` bundle** (stripped unused kernel symbols for faster cold starts and smaller Browser-VM downloads).
  - **Kubernetes / `k3s` Support in SMP Kernel**: Built-in `cgroup v2` (`memory`, `cpu`, `cpuset`), `bridge`, `vxlan`, `nf_tables`/conntrack, and `bpf(2)` device filters, plus a new **☸️ k3s** 1-click Startup Command preset in Create & Settings.
  - **Bundler `virgl.wasm` Fix & VA-API Video Decoding** improvements for browser GPU guests.

### Added
- **Live VM Snapshots & Instant Rollback (UI, REST API & MCP)**:
  - Capture consistent live RAM + sparse timestamp-preserved `ext4` disk checkpoints (`POST /api/instances/:id/snapshots`) with optional suspend-on-capture (`stopAfter`), and restore/roll back in ~1–2s (`POST /api/instances/:id/snapshots/:snapId/restore`) with deterministic per-instance MAC addresses and preserved `/work` + `/run/kernbox/secrets` mounts.
  - Added dedicated **📸 Snapshots** modal in the topbar `⋯` menu & mobile action sheet, clickable topbar snapshot counter chip, configurable `MAX_SNAPSHOTS_PER_INSTANCE` quota (default `8`), and 4 new MCP tools (`kernbox_list_snapshots`, `kernbox_create_snapshot`, `kernbox_restore_snapshot`, `kernbox_delete_snapshot`).
- **Browser-VM GPU (WebGL2/virtio-gpu, Vulkan WebGPU, VA-API), Audio & Camera**:
  - Per-instance toggles in Create & Settings for **⚡ WebGL2 GPU / Vulkan / VA-API**, **🔊 Sound Card (Web Audio playback + microphone)**, and **📷 V4L2 Webcam (`/dev/video0`)** — all loaded lazily on demand.
  - Zero-readback WebGL2 `vm.gl.gpu.drawFrame(ctx)` rendering path and live **🔊 Audio / 🔇 Mute / Enable Audio** toggle directly in the Desktop toolbar.
- **Per-Instance Outbound Domain Egress Policy (`SafeWispServer`)**:
  - Configure **Allowlist** or **Denylist** domain rules (supporting exact hosts and `*.example.com` wildcards) per instance in **Settings → 🛡️ Outbound Domain Egress Policy** — applied live across both Server-VMs and Browser-VMs without rebooting, while keeping private `*.kernbox.local` mesh and SSRF protection intact.

### Improved
- **~3× Smaller Browser-VM Downloads via Brotli/Gzip & Versioned Immutable Caching**:
  - Precompresses `unkernel.wasm` (12.1 MB → **4.2 MB Brotli** / **4.6 MB Gzip**), `virgl.mjs`, `virgl.wasm`, and `kwvk-naga.wasm` during `npm run build` with async in-memory fallback in dev mode, `Vary: Accept-Encoding`, and `?v=<unkernelVersion>` immutable cache-busting (eliminating stale-Wasm mismatches after upgrades).
- **Non-Blocking Dirty-Rect Server-Desktop Streaming (`WS /ws/instances/:id/display`)**:
  - Replaced synchronous `zlib.deflateRawSync` and lossy 4096-pixel sampling on Node.js's main event loop with exact 32-bit dirty bounding-box diffing (`0x03` sub-rectangle packets + `0x01` full-frame fallback) and async libuv threadpool `zlib.deflateRaw`.
- **Browser-VM Reliability & Data Safety**:
  - Added `memoryFallbackMiB` graceful RAM downgrade on memory-constrained browsers, `onDiskError` quota/flush alerting on both Server & Browser VMs, graceful `Xorg` + `sync` + `poweroff` shutdown in Browser-VMs, and `beforeunload` / `pagehide` tab-close protection for running Browser-VMs and unsynced `/work` files.
  - Updated Debian distro size description to ~78 MB and bumped Service Worker cache to `kernbox-shell-v22`.
- **Desktop Fullscreen & Xorg/Openbox Session Resilience**:
  - Cross-browser/Safari fullscreen (`requestFullscreen` + `webkitRequestFullscreen`), `fullscreenchange` key release + borderless zero-padding canvas fit + hover-revealed exit-fullscreen button, and proper WebGL2 scanout mode sizing before `drawFrame()`.
  - Hardened Xorg launcher with `/tmp/.X11-unix/X0` readiness polling, `nohup` SIGHUP-safe backgrounding, `evdev` mouse+tablet config, and automatic Openbox crash recovery loop (`/tmp/openbox.log`).

## [0.12.6] - 2026-11-30

### Fixed
- **Safari `⌘V` Paste & Stuck Key Fix in Desktop Tab**: Handles `⌘V` via the browser's native `paste` event (`clipboardData.getData("text/plain")`) with zero permission dialogs, releases held `evdev` keys cleanly on `Meta` lift/paste (preventing stuck repeating `v` keys in Safari), and adds proper `40ms`/`20ms` timing around `xclip` + `Shift+Insert`. Bumped Service Worker cache to `kernbox-shell-v21`.

## [0.12.5] - 2026-11-30

### Added
- **Dark `tint2` Taskbar & Openbox Right-Click Menu**: The 1-click Alpine & Debian Desktop installer now installs and configures a dark Kernbox-themed `tint2` bottom taskbar (open windows + 24h clock) and a clean `~/.config/openbox/menu.xml` right-click menu (`Terminal`, `Files (/work)`, `Restart Taskbar`, `Reconfigure Openbox`). Bumped Service Worker cache to `kernbox-shell-v20`.

## [0.12.4] - 2026-11-30

### Added
- **Automatic Desktop Keyboard Layout Detection & Live Switcher**: Auto-detects `CH (DE)`, `CH (FR)`, `DE`, `US`, `FR`, and `UK` via `navigator.keyboard.getLayoutMap()` + browser locale fallback, applies it automatically via `setxkbmap` when Xorg opens `/dev/fb0`, and adds a live layout dropdown in the Desktop toolbar (persisted in `localStorage`).
- **Bidirectional Desktop Copy & Paste (Browser ⇄ X11)**: Added **📋 Paste** (`⌘V`) and **📄 Copy** (`⌘C`) in the Desktop toolbar backed by `xclip` (syncs both X11 `CLIPBOARD` and `PRIMARY` + triggers `Shift+Insert` on paste, with Safari prompt fallback and automatic one-time `setxkbmap`/`xclip` installation on existing Alpine/Debian desktop boxes). Bumped Service Worker cache to `kernbox-shell-v19`.

## [0.12.3] - 2026-11-30

### Fixed
- **Desktop Mouse & Window Dragging (`evdev.moveTo`)**: Fixed coordinate scale passed to `unkernel`'s `evdev.moveTo(x, y)` (expects normalized `0..1` floats rather than `0..32767` integers) and added `setPointerCapture` on pointer drag so clicking, selecting, and dragging Openbox windows works 1:1.
- **Full-Stage Responsive Desktop Canvas Scaling**: Added `ResizeObserver`-driven exact aspect-ratio scaling for `.desktop-canvas` so any framebuffer resolution (`512×320`, `800×600`, `1024×640`, `1280×720`) scales crisply to fill the available Desktop tab viewport while keeping 1:1 pointer coordinates. Bumped Service Worker cache to `kernbox-shell-v18`.

## [0.12.2] - 2026-11-30

### Fixed
- **Full-Resolution `/dev/fb0` Framebuffer Allocation**: Automatically runs `sync`, `drop_caches`, and `compact_memory` before launching `Xorg` so the Linux kernel has contiguous RAM for `1024×640` / `1280×720` instead of falling back to `512×320` after large `apk`/`apt` installs, and auto-bumps the RAM selector to at least `512 MiB` when enabling Desktop in the Create modal.
- **Safer Overlay Flush on Stop**: Increased `vm.sync()` shutdown timeout from 2.5 s to 15 s and cleanly stops running `Xorg` before `poweroff` so large package installations commit reliably to `kwdata.img`.
- **Cleaner BusyBox (`base`) Desktop Tab**: Hides Xorg start buttons on `base` (BusyBox) instances and explains clearly that Xorg desktops require Alpine or Debian. Bumped Service Worker cache to `kernbox-shell-v17`.

## [0.12.1] - 2026-11-30

### Fixed
- **1-Click Alpine & Debian Lightweight Desktop Installer**: Automatically enables Alpine's `community` repository in `/etc/apk/repositories`, runs `apk`/`apt-get`/`Xorg` via `sudo`, wraps installation in a subshell so errors never close the interactive shell tab, and launches `Xorg :0` directly on `/dev/fb0` + `/dev/input/event0..2` with Openbox + `xterm` + `pcmanfm` (live-verified rendering 480,000 non-zero pixels on `unkernel`).
- **Safari / Non-JSPI Browser-Compute UX**: Detects missing WebAssembly JSPI (`WebAssembly.Suspending` / `WebAssembly.promising`) proactively, labels the `💻 Browser` option clearly as `Chrome / Firefox`, and adds a 1-click **Switch to ☁️ Server & Start** button when opening a Browser-VM in Safari/iOS. Bumped Service Worker cache to `kernbox-shell-v16`.

## [0.12.0] - 2026-11-30

### Added
- **Hybrid Compute Engine (☁️ Server + 💻 Browser-VM Mode)**:
  - Choose per instance whether to run on your **Cloudron Server** (always-on, MCP, REST `/exec`, public shares, NetBird) or **locally in your Browser** via `unkernel/web` (0% Cloudron CPU/RAM load, local OPFS/IndexedDB overlay persistence, instant local PTY, and automatic + on-demand **`⇅ Sync`** of `/work` files with Cloudron `/app/data`).
  - Added COOP/COEP headers (`same-origin` / `require-corp`, exempting sandboxed `/preview/` and `/share/`), `/unkernel/*` static Wasm runtime serving, authenticated HTTP `Range` streaming for base distros (`GET /api/distros/:id/image`), and an authenticated Wisp WebSocket bridge (`WS /ws/instances/:id/wisp`) giving Browser-VMs SSRF-safe internet and private `<name>.kernbox.local` mesh access to Server-VMs.
- **Native Graphical Linux Desktop View (`🖥️ Desktop` via `/dev/fb0` + `/dev/input`)**:
  - Enable **Graphical Desktop** (`800×600`, `1024×640`, or `1280×720`) per instance in Create or Settings.
  - Dedicated **`🖥️ Desktop`** tab with HTML5 `<canvas>`, fullscreen mode, 1:1 absolute tablet mouse/wheel & keyboard input, and a **1-click Lightweight Desktop Installer** (Alpine/Debian Xorg `fbdev` + `evdev` + Openbox + xterm + PCManFM).
  - **60 FPS local rendering** straight from `SharedArrayBuffer` in Browser-VMs, and **compressed deflate-raw WebSocket framebuffer streaming** (`WS /ws/instances/:id/display`, delta-hashed ~15 FPS) in Server-VMs.
- **UI/UX Upgrades**:
  - Visual **Compute Runtime** selector cards in Create & Settings modals, sidebar quick-filter search bar (auto-appears at 4+ instances), `💻 Local` & `🖥️` badges/chips across sidebar & topbar, and refined depth/backdrop polish. Bumped Service Worker cache to `kernbox-shell-v15`.

## [0.11.0] - 2026-11-30

### Added
- **Per-Instance NetBird Mesh VPN (Cloud & Self-Hosted)**:
  - Enable NetBird per instance directly in **Instance Settings**, supporting either an encrypted **Setup Key** (passed via `NB_SETUP_KEY`, never CLI argv) or 1-click interactive SSO browser login (`NB Login ↗`), custom self-hosted **Management URL** (SSRF-validated), **Force Relay** over HTTPS/WebSocket (default on for Cloudron/NAT compatibility), **Disable DNS**, **Block inbound**, and **Reset Node Identity** (`POST /api/instances/:id/netbird/reset`).
  - Runs the official statically linked NetBird `v0.84.0` Linux ARM64 client over `unkernel`'s built-in `/dev/net/tun` kernel interface — downloaded once on demand with pinned SHA-256 verification into `/app/data/cache/bin/` and mounted read-only into VMs (zero disk usage in `kwdata.img`, plus `netbird` symlinked in `/usr/local/bin/netbird`).
  - Mounts `/var/lib/netbird` on a RAM-only `MemoryFs` and persists all peer identity/WireGuard keys AES-256-GCM encrypted in `netbird.enc.json` (excluded from clones and `.kernbox.tar.gz` exports).
  - Displays live NetBird status chips (`NB 100.x.y.z` / `NB Login ↗`) in the topbar. Bumped Service Worker cache to `kernbox-shell-v14`.
- **SSRF-Safe UDP Forwarding in `SafeWispServer`**:
  - Extended the in-process Wisp v1 relay to handle `STREAM_TYPE_UDP` (`0x02`) datagrams with the same numerical IPv4/IPv6 SSRF filter and idle cleanup, benefiting NetBird QUIC/STUN/WireGuard UDP and general guest UDP networking.

## [0.10.0] - 2026-11-30

### Added
- **Private Per-User Inter-VM Mesh (`<name>.kernbox.local` & `<name>.internal`)**:
  - Any running instance can now connect over TCP to any other running instance belonging to the **same user** via `<name>.kernbox.local:<port>` (or `<id>.kernbox.local:<port>` / `<name>.internal:<port>`), routed directly over vsock inside `SafeWispServer` with zero extra host privileges and strict multi-user isolation.
  - Displays each instance's copyable **Private Mesh DNS** hostname right inside **Instance Settings**.
- **Per-Instance Tailscale & Headscale Mesh VPN (Pure-JS via `unkernel 0.3.0`)**:
  - Enable Tailscale or self-hosted Headscale (`controlURL`) per instance directly in **Instance Settings**, supporting either an encrypted Pre-Auth Key (`tskey-auth-...`) or 1-click interactive browser login (`TS Login ↗`), persistent AES-256-GCM encrypted node identity (`tailscale.enc.json`, never exported or cloned), live Exit Node switching (`setExitNode`), subnet route acceptance, ephemeral mode, and SSRF validation on custom `controlURL`s.
  - Displays live Tailscale status chips (`TS 100.x.y.z` / `TS Login ↗`) directly in the topbar. Bumped Service Worker cache to `kernbox-shell-v13`.

## [0.9.3] - 2026-11-30

### Upgraded
- **Upgraded `unkernel` to `0.3.0-261129-61519ce`** (from `0.2.0-261127-3b71fa5`):
  - **9p `/work` Improvements**: Hard-link support (`Tlink`) on host filesystems (helps `git`, `npm`, `pip`, `cargo`) and consistent 9p FID handling across removes and renames.
  - **SMP & Kernel Fixes**: Fixes an SMP workqueue/kernel-thread park race, faster aligned user-memory accesses, faster Debian cold boots, unprivileged `ping`, and built-in kernel support for `squashfs` (zlib/lz4/xz/zstd), `erofs` microLZMA, `FAT`, `exFAT`, and `iso9660`.

## [0.9.2] - 2026-11-30

### Improved
- **Visible & Copyable Instance IDs in UI**: Every instance card in the left sidebar and the **Instance Settings** modal now displays the exact instance ID (e.g. `devbox-1a2b3c4d`) with a 1-click **Copy** button.
- **Name-or-ID Resolution Across REST API, Preview & MCP**: All `/api/instances/:id/*` endpoints, `/preview/:id/:port`, and all MCP tools (`kernbox_exec`, `kernbox_read_file`, etc.) now accept **either** the full instance ID (`devbox-1a2b3c4d`) **or** the user's friendly box name (`devbox`, case-insensitive). If two instances share the exact same name, Kernbox returns `409 Conflict` listing the matching full IDs. Bumped Service Worker cache to `kernbox-shell-v12`.

## [0.9.1] - 2026-11-29

### Fixed
- **HTTP 413 on Archive Import (Cloudflare / Proxy Body Limits)**: Added chunked archive uploads (`POST /api/instances/import/init` → 4 MiB `PUT .../chunk` → `POST .../complete`) with live percentage progress in the Import modal so large `.kernbox.tar.gz` archives sail past Cloudflare's 100 MB per-request limit and reverse-proxy body limits.
- **Safari Viewport Console Warning**: Removed the unsupported `interactive-widget=resizes-content` directive from `<meta name="viewport">` (keyboard sizing is already handled across iOS & Android via `window.visualViewport`). Bumped Service Worker cache to `kernbox-shell-v11`.

## [0.9.0] - 2026-11-29

### Improved
- **Sleek Single-Row Topbar & Popover Menu**: Consolidated 11 wrapping topbar buttons and 7 multi-row stat pills into a clean, single-row 52px header (`Start/Stop`, `/work`, `Preview`, `⚡`, and a floating `⋯` dropdown popover for Restart, Settings, Secrets, Clone, Export, Reset OS, and Delete) with subtle inline telemetry & compact flag chips (`∞`, `↻`, `⚡`, `🌐`) so instance titles never truncate and the terminal gains ~100px of extra height on tablets and laptops.
- **Uncluttered Sidebar Header & 2-Row Footer**: Prevented `+ New` from wrapping across two lines, moved `⬆ Import` into the Instances section bar, and redesigned the sidebar footer into a 2-row layout (`🔑 Secrets` + `🔌 API / MCP` toolbar above the full-width user profile row) so usernames are never squashed.
- **Extra-Keys Toggle (`⌨`) & Responsive Token Form**: Added a `⌨` toggle button in the terminal tabbar so iPad/tablet users with hardware keyboards (or desktop users) can toggle the extra-keys bar anytime, and made the API token creation form responsive on narrow screens. Bumped Service Worker cache to `kernbox-shell-v10`.

## [0.8.0] - 2026-11-29

### Added
- **Scoped Personal Access Tokens (`kbx_...`)**:
  - Create, inspect, and revoke per-user API tokens via the new **API** modal (sidebar footer & mobile action menu) with granular scopes (`read`, `exec`, `full`), optional expiration, last-used timestamps, and SHA-256 hashed storage (`/app/data/tokens.json`).
  - Tokens are strictly prevented from minting/revoking tokens or reading/modifying encrypted secrets.
- **Synchronous Command Execution API (`POST /api/instances/:id/exec`)**:
  - Execute commands or shell scripts inside any VM (`shell`, `cwd`, `autoStart`, configurable `timeoutMs` up to 300s, 1 MiB output cap) and receive structured `{ exitCode, stdout, stderr, durationMs, timedOut, truncated }` JSON — ideal for n8n, iOS Shortcuts, CI scripts, and AI agents.
- **Built-in Streamable HTTP MCP Server (`POST /mcp`) & OpenAPI 3.1 (`GET /api/openapi.json`)**:
  - Exposes 10 scope-filtered MCP tools (`kernbox_list_instances`, `kernbox_create_instance`, `kernbox_start_instance`, `kernbox_stop_instance`, `kernbox_delete_instance`, `kernbox_exec`, `kernbox_list_files`, `kernbox_read_file`, `kernbox_write_file`, `kernbox_create_share`) directly to Claude, Antigravity, Cursor, or any MCP client with copy-ready JSON config and `curl` snippets in the UI.
  - Bumped Service Worker cache to `kernbox-shell-v9`.

## [0.7.0] - 2026-11-29

### Added
- **Instance Export & Import (`.kernbox.tar.gz`)**:
  - Export any instance (`Export` button on desktop or `⋯ → Export Archive` on mobile) as a compact, sparse-preserving `.kernbox.tar.gz` archive containing `manifest.json`, sparse-encoded `kwdata.img` OS overlay, and `/work` files — intentionally excluding encrypted secrets so API keys never leak.
  - Import `.kernbox.tar.gz` archives (`Import` button in the sidebar) with full Zip-Slip/symlink validation, cross-filesystem (`EXDEV`) sparse reconstruction, and configurable `MAX_IMPORT_MB` limit (default 500 MiB).
- **Public Preview Port Share Links (`/share/<token>/*`)**:
  - Publish any guest HTTP port directly from the **Preview & Public Share** modal with optional labels and expiry (`1h`, `24h`, `7d`, `Never`), 1-click Copy URL, and instant revoke.
  - Serves sandboxed HTTP (`CSP: sandbox` without `allow-same-origin`, `X-Robots-Tag: noindex`, cookie stripping, root-relative `Location` rewriting, and Cloudflare-friendly HTTP 404 offline page) without requiring Cloudron login.
  - Automatically revokes share links when an instance is deleted and displays `🌐` badges in the sidebar and topbar. Bumped Service Worker cache to `kernbox-shell-v8`.

## [0.6.0] - 2026-11-29

### Added
- **Per-Instance Startup Command & `⚡ Startup` Tab**:
  - Added an optional **Startup Command** field in Create Instance and Instance Settings, with 1-click preset buttons for `/work/boot.sh` (`sh /work/boot.sh`) and **Gitea Runner** (`cd /work/runner && ./act_runner daemon`, which also enables `Keep running` + `Auto-start on restart`).
  - Runs automatically in `/work` with all instance `$SECRET` env vars inside a dedicated **`⚡ Startup`** terminal tab on every VM start and Cloudron auto-boot, retaining its 128 KiB scrollback log even if a one-shot boot script exits.
  - Bumped Service Worker cache to `kernbox-shell-v7`.

## [0.5.0] - 2026-11-29

### Added
- **Per-Instance Always-On (`keepAlive`) & Auto-Start on Boot (`autoStartOnBoot`)**:
  - Toggle **Keep running (never auto-stop while idle)** per instance when creating or editing Instance Settings — takes effect immediately on running VMs so background servers, bots, or mobile sessions stay alive even when iOS disconnects background WebSockets.
  - Toggle **Auto-start after app / Cloudron restart** per instance so chosen VMs automatically boot back up whenever Kernbox restarts (updates, backups, or server reboots).
  - Added subtle `∞` (always on) and `↻` (auto-boot) badges in the sidebar and topbar, plus full end-to-end tests. Bumped Service Worker cache to `kernbox-shell-v6`.

## [0.4.4] - 2026-11-29

### Fixed
- **Mobile Modals & Paste Box Above iOS Keyboard**: Bound `.modal-backdrop` to `visualViewport` (`--vvh` / `--vvt`) instead of full layout viewport height so the iOS soft keyboard never covers modals, anchored the **Paste into Terminal** modal at the top of the visible viewport (`modal-top`) with header Send/Cancel buttons, and enabled instant auto-send as soon as iOS native Paste populates the box. Bumped Service Worker cache to `kernbox-shell-v5`.

## [0.4.3] - 2026-11-29

### Fixed
- **iOS 26/27 Standalone PWA Liquid Glass Top-Bar Blur**: Added a physical opaque status-bar backing plate (`.ios-status-plate`), anchored `.topbar` as an opaque `position: sticky; top: 0` header matching `theme_color: "#111722"`, switched status-bar meta to `default`, and added an iOS standalone compositor repaint workaround on load/resume. Bumped Service Worker cache to `kernbox-shell-v4`.

## [0.4.2] - 2026-11-29

### Fixed & Added
- **iOS Safari / PWA Copy & Paste**: Fixed the `Paste` keybar button to use a standard `click` user gesture (required by iOS Safari for `navigator.clipboard.readText()`), moved `Paste` and a new `Copy` button to the front of the mobile extra-keys bar, and added native-textarea **Paste into Terminal** (with optional auto-Enter) and **Copy Terminal Output** bottom sheets as guaranteed fallbacks on iPhone/iPad. Bumped Service Worker cache to `kernbox-shell-v3`.

## [0.4.1] - 2026-11-29

### Fixed
- **iOS PWA Top-Bar Blur**: Switched `apple-mobile-web-app-status-bar-style` from `black-translucent` to `black` (preventing iOS's status-bar blur gradient from bleeding over the Kernbox topbar) and made the stopped-instance overlay fully opaque (`#080b10`). Bumped Service Worker cache to `kernbox-shell-v2`.
- **Cloudflare 502 on Preview Port**: When nothing is listening on a guest port yet, `/preview/:id/:port` now returns a clean dark-themed `HTTP 404` status page (with example server command, Retry, and Back to Kernbox buttons) instead of `HTTP 502`, preventing Cloudflare from replacing it with a generic 502 Bad Gateway page. Also rewrites root-relative `Location` redirects inside guest web previews.

## [0.4.0] - 2026-11-29

### Added
- **Installable Mobile PWA**: Added `manifest.webmanifest`, offline-shell Service Worker (`sw.js`), Apple/Android home-screen icons (`180`, `192`, `512` maskable), `viewport-fit=cover` safe-area support, and native `beforeinstallprompt` install button.
- **Termius-Style Mobile Terminal Experience**:
  - Sticky extra-keys accessory bar (`⚡` Snippets, `ESC`, `TAB`, sticky `CTRL` & `ALT` modifiers, 1-tap `^C`, `↑ ↓ ← →`, shell symbols `| / ~ - _ $ >`, `Paste`) using `pointerdown` prevention so tapping extra keys never dismisses the mobile keyboard.
  - **⚡ Quick Snippets** bottom sheet with built-in presets and user-editable custom commands stored in `localStorage`.
  - Dynamic `visualViewport` keyboard tracking so the shell prompt always stays visible above iOS/Android virtual keyboards.
  - Off-canvas slide-over instance drawer with left-edge swipe gesture, compact mobile topbar, full-screen `/work Files` mobile sheet, and native bottom-sheet modals & action menu.
- **Mobile Showcase Media**: Added portrait mobile showcase video (`docs/showcase-mobile.mp4`) and screenshot (`docs/screenshot-mobile.png`).

## [0.3.0] - 2026-11-29

### Added
- **Encrypted Per-User Secret Vault**: AES-256-GCM encryption with HKDF-SHA256 per-user key derivation and AAD authentication (`/app/data/users/<uid>/secrets.enc.json`), write-only UI with global + per-instance overrides, bulk `.env` paste import, and RAM-only injection into shells (`$ENV_VAR`) and live read-only `/run/kernbox/secrets/<NAME>` (`MemoryFs`).
- **ARMv8.3 Binary Compatibility Command (`kernbox-compat`)**: Built-in streaming host command inside every VM that rewrites ARMv8.3-A `FEAT_LRCPC` (`ldapr`/`ldaprb`/`ldaprh`) instructions in aarch64 ELF binaries to ARMv8.0-A (`ldar`/`ldarb`/`ldarh`) in-place, enabling prebuilt binaries such as Google's Antigravity CLI (`agy`) to run cleanly on Alpine/Debian inside `unkernel`.
- **Documentation & Visual Polish**: Expanded `README.md` with Use Cases and live UI screenshots (`docs/screenshot.png`, `docs/screenshot-secrets.png`), plus dark custom scrollbars for `xterm.js`.

## [0.2.0] - 2026-11-28

### Added & Improved
- **SMP Multi-Core VMs**: Configurable 1–4 vCPUs per instance (default 2 vCPUs) running over `SharedArrayBuffer` worker transport with explicit Wasm JIT enabled and live JIT/vCPU stats in the UI.
- **Zero-Latency Terminal Streaming**: Enabled `TCP_NODELAY` and disabled WebSocket `perMessageDeflate` compression for instant keystroke echo.
- **Node.js V8 Compile Cache**: Enabled `module.enableCompileCache()` + `NODE_COMPILE_CACHE=/tmp/node-compile-cache` for faster container startups on Cloudron's read-only rootfs.
- **Higher Defaults**: 2 GiB default Cloudron container memory limit, 512 MiB default guest RAM (up to 2048 MiB).
- **Cloudron 10 Community App Catalog**: Published `CloudronVersions.json` (`minBoxVersion: "10.0.0"`) and upgraded all GitHub Actions to Node 24-native versions (`checkout@v7`, `setup-node@v7`, `docker/*@v4/v6/v7`).

## [0.1.0] - 2026-11-28

### Added
- Multi-user personal Linux playground server powered by `unkernel` (`WorkerKernel` in Node.js >= 24).
- Cloudron OIDC authentication (`addons.oidc`) with PKCE + JWKS verification, plus local dev login mode for standalone development.
- Per-user isolated persistent storage under `/app/data/users/<user>/instances/<id>/` (`kwdata.img` sparse ext4 OS overlay + live 9p `/work` mount).
- Full instance lifecycle: create, start, clean poweroff stop, restart, clone (sparse-preserving), OS reset (optionally preserving `/work`), rename/settings, delete, and idle auto-stop.
- Multi-tab `xterm.js` web terminal with 128 KiB server-side scrollback replay across reloads and devices.
- Integrated `/work` file browser with drag-and-drop upload, download, folder creation, and deletion.
- Authenticated guest HTTP port preview (`/preview/:id/:port/*`) over vsock (`vm.fetch`).
- In-process SSRF-safe Wisp v1 network relay blocking loopback, RFC1918, link-local, and Cloudron-internal IP ranges by default.
- Complete Cloudron community app package (`CloudronManifest.json`, `Dockerfile`, `start.sh`, `DESCRIPTION.md`, `POSTINSTALL.md`, `logo.png`).
