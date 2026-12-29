# Templates, Blueprint Builder & OCI Image Import

Instead of re-running `apk add` or `apt-get install` every time you create a new box, Kernbox gives you **three ways** to create reusable golden images:

1. **🐳 Import an OCI / Docker Image (`linux/arm64`)** directly from Docker Hub, GHCR, Quay, MCR, GCR, or any private registry — **with zero Docker daemon, zero root, and zero FUSE/loop mounts**.
2. **🔨 Build from a Blueprint Recipe** (short `/bin/sh -e` setup script or one of 8 built-in starter presets).
3. **📦 Save an existing configured VM** as a template.

Golden images work on **both** **☁️ Server-Compute** (instant sparse `ext4` copy) and **💻 Browser-Compute** (automatically exported & cached as gzipped `kwsparse`).

::: info Zero Secret Leakage
Saving, building, or importing a template **never** copies your Secret Vault entries, Tailscale/Headscale auth keys, or NetBird node identities. Every instance stamped from a template starts cleanly isolated.
:::

---

## Open a Git workspace

1. Choose **📂 Open Git Repo / Devcontainer** in the sidebar. Enter an HTTPS URL or a shorthand such as `github:patattzel/kernbox`.
2. Optionally set a workspace name and a branch or tag. Choose **Debian 13** or **Alpine Linux** as the fallback distribution. Leave the token empty for public repositories.
3. Choose **Clone & start VM**. When the import log shows **Ready**, choose **Open workspace**. The checkout is in `/work`. If validation fails, use the message in the dialog to correct the input and retry.

Only enable the **Devcontainer** options for repositories you trust. Code running in the VM can read its secrets. Kernbox discovers `.devcontainer/devcontainer.json` even when both options are off.

- **Import the image** (`useDevcontainerImage`) reuses your cached template or imports the repository's `linux/arm64` image.
- **Apply the repository environment** (`runPostCreate`) also runs `postCreateCommand` once on first boot and `postStartCommand` on each fresh boot.

For automation, use `POST /api/workspaces/import-git` or the MCP tool `kernbox_open_repo`. Both options default to `false`.

## 🐳 Import OCI Images (`linux/arm64`) — Zero Docker Daemon

### Private registries and token services

Kernbox checks the registry, token server and each download redirect against the network policy. Each connection uses only IP addresses validated for that request. The original hostname is used for TLS verification. Token requests can redirect only within the token service's own origin. Blob downloads may redirect to a CDN without forwarding authorization across origins.

Authenticated imports require HTTPS. By default the token endpoint must have the registry's own origin, except for Docker Hub's `https://registry-1.docker.io` and `https://auth.docker.io` pair. Anonymous pulls can still use an external token service.

When a private registry uses another token host, set an exact pair on the **server**. For example, on Cloudron add this line to `/app/data/env.sh` and restart the app.

```sh
export OCI_TRUSTED_TOKEN_ORIGINS="https://registry.example:5443=https://login.example"
```

For Compose use the same variable in `.env` without `export` and recreate the container. For Helm set `config.ociTrustedTokenOrigins`. Separate multiple pairs with commas. Ports matter. Do not include credentials, paths, query strings or wildcards. Invalid pairs stop startup. This permission applies only to the specified registry and does not override private-network restrictions. Configure the registry to advertise its final token origin directly if it redirects to a different origin.

### Import an image

Want to spin up `python:3.12-alpine`, `node:22-slim`, `golang:1.24-alpine`, or a private `ghcr.io/org/app:v1` container image as a persistent Kernbox VM?

Open **📦 Templates & Blueprints → 🐳 Import OCI Image (`linux/arm64`)** (or call `POST /api/templates/import-oci` / MCP tool **`kernbox_import_oci_image`** with optional MCP Task support):

- **100% Cloudron & Standalone Docker safe**: Powered by a pure-Node, SSRF-safe OCI Distribution v2 registry puller (`src/server/oci-importer.ts`) supporting Docker Hub, GHCR, Quay, MCR, GCR, and private registries (Bearer + Basic auth).
- **Verified `linux/arm64` extraction**: Resolves multi-arch manifest indexes for `linux/arm64` (cleanly rejecting `amd64`-only images), verifies every layer's SHA-256 digest, applies OCI whiteouts (`.wh.*` and `.wh..wh..opq`), and packs an unprivileged sparse `ext4` image via `mkfs.ext4 -L kwroot -d` (no Docker daemon, no root, no loop/FUSE mounts).
- **Ready-to-boot `unkernel` integration**: Automatically injects `/usr/lib/kw-distro`, `/usr/lib/kw-image`, a universal `/usr/local/sbin/kw-init`, a default `user` account, and `/etc/profile.d/kernbox-oci-env.sh` (from OCI `Config.Env`), while preserving `ExposedPorts` and default `ENTRYPOINT`/`CMD` startup commands.
- **Streaming job progress & configurable cap**: Runs asynchronously with live progress logs and respects `MAX_OCI_IMPORT_MB` (default `1536` MiB, configurable `64`–`8192` in `/app/data/env.sh` or `.env`).

---

## Built-In Blueprint Presets

Open **📦 Templates & Blueprints** in the sidebar footer and expand **🔨 Build New Template from Setup Recipe**. Eight ready-to-use presets are one click away:

| Preset | Distro | What it installs |
| --- | --- | --- |
| **🚀 Rakazo Agent Sandbox (Alpine)** | Alpine | `git`, `python3`, `py3-pip`, `nodejs`, `npm`, `curl`, `jq`, `ripgrep`, `bash`, `openssh-client`, `ca-certificates` — lightweight sandbox tuned for Rakazo & AI agents |
| **🚀 Rakazo Agent Sandbox (Debian)** | Debian 13 | Full Debian 13 `glibc` Rakazo AI agent sandbox with `git`, `python3`, `python3-venv`, `python3-pip`, `nodejs`, `npm`, `curl`, `jq`, `ripgrep`, `bash`, `openssh-client` |
| **🖥️ Computer-Use Desktop (Debian)** | Debian 13 | Ready-to-use Xorg `/dev/fb0` (`xserver-xorg-video-fbdev`, `evdev`) + Openbox + `tint2` + `xterm` + `xdotool` + `xclip` + Python 3 desktop (`desktopBackend: "fbdev"`, auto-starts via `/usr/local/bin/start-computer-use-desktop`) for AI Computer-Use agents |
| **🪟 Wayland Desktop (Debian + wland)** *(v0.20.0)* | Debian 13 | Native multi-window Wayland compositor (`desktopBackend: "wayland"`) with `foot` terminal, `mousepad` editor, `xwayland`, `wl-clipboard`, and Mesa/Vulkan (`startupCommand: "wland foot"`) |
| **🤖 Agent Toolkit (Alpine)** | Alpine | `git`, `uv` (auto-patched with `kernbox-compat`), `go`, `python3`, `ripgrep`, `jq`, `curl`, `bash`, `openssh-client` |
| **🤖 Agent Toolkit (Debian)** | Debian 13 | Same full agent toolchain on Debian 13 `glibc` with `python3-venv` & `golang-go` |
| **🌐 Node + Python (Alpine)** | Alpine | `nodejs`, `npm`, `python3`, `uv`, `git`, `ripgrep`, `jq`, `bash` |
| **🧅 ZeroNetX + Tor (Debian)** | Debian 13 | Tor hidden service + writable `/home/user/ZeroNetX` with full plugins (prebuilt wheels, no compiler) + auto-launcher on `:43110` (`--tor enable`) |

::: tip Build timeouts, logs & resources
Blueprint builds run in a temporary build VM (`1024 MiB` RAM by default for Debian recipes, `512 MiB` for Alpine) with a default timeout of **20 minutes** (configurable up to 60 minutes via `BLUEPRINT_BUILD_TIMEOUT_MINUTES` in `/app/data/env.sh` or `.env`). Live build logs automatically pause auto-scroll when you scroll up or select text (with **📋 Copy** and **↓ Jump to bottom** controls), and if a build ever times out, the temporary build VM is automatically stopped and cleaned up.
:::

![OCI image import with the python:3.12-alpine preset and Blueprint Builder](../screenshot-templates.png)
<p class="kb-caption">Select the Python preset to fill the OCI image reference. Check the ARM64 image, startup command and disk size before importing.</p>

![ZeroNetX + Tor Blueprint preset](../screenshot-zeronet.png)
<p class="kb-caption">Selecting the built-in ZeroNetX + Tor (Debian) preset fills in the Debian 13 setup recipe and default startup command automatically.</p>

---

## Example 1: Launch a Wayland (`wland`), Computer-Use, or Rakazo Sandbox

1. Open **📦 Templates & Blueprints** and click **`🪟 Wayland Desktop (Debian + wland)`**, **`🖥️ Computer-Use Desktop (Debian)`**, or **`🚀 Rakazo Agent Sandbox (Alpine)`** / **`(Debian)`**.
2. Click **Build Template** — Kernbox configures the matching desktop backend (`wayland` or `fbdev`), startup command, and packages automatically.
3. Click **`🚀 Use`** to launch an isolated desktop or agent box (pair it with **Auto-Hibernate** so it drops to 0 B RAM when idle!).
4. For `computer-use-desktop`, your AI agent can immediately observe `/dev/fb0` via **`kernbox_screenshot`** (`POST /api/instances/:id/screenshot`) and drive GUI actions via **`kernbox_desktop_input`** (`POST /api/instances/:id/display/actions`). For `wayland-desktop-debian`, switch to the **🖥️ Desktop** tab to open multiple native Wayland windows (`foot`, `mousepad`, etc.) directly in your browser.

### Startup and upgrades

**Wayland in v0.20.2** — If you saw `no compositor` in v0.20.1, reload the web app after the Cloudron update. Open **Desktop** and use **▶ foot** if the previous process already exited. You can also save your work, stop the VM and start it again. The existing Wayland template and disk can be reused. Switching between Startup and Desktop keeps the compositor connected.

On a fresh boot, the Wayland preset waits for the **Desktop** tab to attach before starting `wland foot`. If you see an old “no compositor” message in Startup, open Desktop and choose **▶ foot**. A connected shell only confirms the terminal connection. The Computer-Use desktop starts independently and waits for Xorg to respond before it opens the window manager and terminal.

Browser VMs now run the startup command from the creation form on a fresh boot. Review the command before starting a shared template. Restoring a live snapshot resumes its saved processes and skips the startup command.

For ZeroNetX the launcher checks the local Tor control and SOCKS ports before it starts the web interface on port 43110. Remote Tor connectivity can take longer.

## Example 2: Build a Custom Multi-Agent Golden Image

Suppose you want to spin up three isolated AI agent sandboxes (`VpTechops`, `VpLegal`, `VpSecurity`) that all start with the exact same CLI tools and boot script:

1. Open **📦 Templates & Blueprints** → click **🤖 Agent Toolkit (Alpine)**.
2. Customize the recipe if you want extra packages:
   ```sh
   grep -q "/community" /etc/apk/repositories || sed -n "s#/main#/community#p" /etc/apk/repositories >> /etc/apk/repositories
   apk add --no-cache git curl bash jq ripgrep python3 py3-pip go openssh-client ca-certificates sqlite
   curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin sh
   kernbox-compat /usr/local/bin/uv >/dev/null 2>&1 || true
   ```
3. Optional: Set a **Default Startup Command** (e.g. `sh /work/boot.sh`) and toggle **Share with all users** if your team should be able to launch from it too (read-only for non-owners).
4. Click **Build Template** — Kernbox boots a temporary build VM, streams the build logs live, cleans package caches, and saves the sparse golden image.
5. Click **`🚀 Use`** (or **`+ New` → 📦 Custom Templates**) to stamp out `VpTechops`, `VpLegal`, and `VpSecurity` in under a second each!

## Example 3: Save an Existing Configured VM

Prefer configuring things interactively in the terminal first?

1. Boot any Alpine or Debian VM, install your packages, tweak `/etc` configs, and verify everything works.
2. Click **⋯ → 📦 Save as Template**.
3. Give it a name (e.g. `rust-dev-box`), optionally check **Include `/work` skeleton** if you want starter files bundled into new instances, and save.

## Updating Templates & Built-In Presets

After upgrading, review custom edits before updating saved Computer-Use, Wayland and ZeroNetX presets. A failed recipe leaves the previous command and sharing settings in place. A successful rebuild applies to **new instances**. Existing VM disks keep their installed scripts and files. Make a backup before moving work to a new instance.

Whenever a recipe-based template needs fresh upstream packages, a tweak to its setup script, or an updated built-in preset after a Kernbox release:
- **`✨ Preset update` / `↻ Update Preset`**: If an owned template matches a built-in preset whose recipe was updated in a newer Kernbox version, click **`↻ Update Preset`** on the template card to load the new recipe and rebuild in place without creating duplicates.
- **`✎ Edit`**: Load the saved recipe into the editor to tweak packages, disk size, description, or default startup command (clicking a matching-distro starter preset pill while editing updates that template in place).
- **`🔨 Rebuild`** (or `kernbox_rebuild_template` via MCP — supports MCP async **Tasks**!): Rebuild the golden image cleanly from scratch using its currently saved recipe without disturbing any existing running instances.
