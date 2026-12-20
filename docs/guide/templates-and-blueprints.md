# Templates & Blueprint Builder

Instead of re-running `apk add` or `apt-get install` every time you create a new box, Kernbox lets you build **reusable golden images** — either by writing a short shell recipe (**Blueprint Builder**) or by saving an existing VM you already configured.

Golden images work on **both** **☁️ Server-Compute** (instant sparse `ext4` copy) and **💻 Browser-Compute** (automatically exported & cached as gzipped `kwsparse`).

::: info Zero Secret Leakage
Saving or building a template **never** copies your Secret Vault entries, Tailscale/Headscale auth keys, or NetBird node identities. Every instance stamped from a template starts cleanly isolated.
:::

---

## Built-In Blueprint Presets

Open **📦 Templates & Blueprints** in the sidebar footer and expand **🔨 Build New Template from Setup Recipe**. Four ready-to-use presets are one click away:

| Preset | Distro | What it installs |
| --- | --- | --- |
| **🤖 Agent Toolkit (Alpine)** | Alpine | `git`, `uv` (auto-patched with `kernbox-compat`), `go`, `python3`, `ripgrep`, `jq`, `curl`, `bash`, `openssh-client` |
| **🤖 Agent Toolkit (Debian)** | Debian 13 | Same full agent toolchain on Debian 13 `glibc` with `python3-venv` & `golang-go` |
| **🌐 Node + Python (Alpine)** | Alpine | `nodejs`, `npm`, `python3`, `uv`, `git`, `ripgrep`, `jq`, `bash` |
| **🧅 ZeroNetX + Tor (Debian)** | Debian 13 | Tor hidden service + writable `/home/user/ZeroNetX` with full plugins (prebuilt wheels, no compiler) + auto-launcher on `:43110` (`--tor enable`) |

::: tip Build timeouts, logs & resources
Blueprint builds run in a temporary build VM (`1024 MiB` RAM by default for Debian recipes, `512 MiB` for Alpine) with a default timeout of **20 minutes** (configurable up to 60 minutes via `BLUEPRINT_BUILD_TIMEOUT_MINUTES` in `/app/data/env.sh`). Live build logs automatically pause auto-scroll when you scroll up or select text (with **📋 Copy** and **↓ Jump to bottom** controls), and if a build ever times out, the temporary build VM is automatically stopped and cleaned up.
:::

![Templates & Blueprint Builder modal](../screenshot-templates.png)
<p class="kb-caption">Saved templates (with Use, Update Preset, Edit, Rebuild, and Shared/Private toggles) alongside the declarative Blueprint Builder.</p>

![ZeroNetX + Tor Blueprint preset](../screenshot-zeronet.png)
<p class="kb-caption">Selecting the built-in ZeroNetX + Tor (Debian) preset fills in the Debian 13 setup recipe and default startup command automatically.</p>

---

## Example 1: Build a Custom Multi-Agent Golden Image

Suppose you want to spin up three isolated AI agent sandboxes (`VpTechops`, `VpLegal`, `VpSecurity`) that all start with the exact same CLI tools and boot script:

1. Open **📦 Templates & Blueprints** → click **🤖 Agent Toolkit (Alpine)**.
2. Customize the recipe if you want extra packages:
   ```sh
   grep -q "/community" /etc/apk/repositories || sed -n "s#/main#/community#p" /etc/apk/repositories >> /etc/apk/repositories
   apk add --no-cache git curl bash jq ripgrep python3 py3-pip go openssh-client ca-certificates sqlite
   curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin sh
   kernbox-compat /usr/local/bin/uv >/dev/null 2>&1 || true
   ```
3. Optional: Set a **Default Startup Command** (e.g. `sh /work/boot.sh`) and toggle **Share with all Cloudron users** if your team should be able to launch from it too (read-only for non-owners).
4. Click **Build Template** — Kernbox boots a temporary build VM, streams the build logs live, cleans package caches, and saves the sparse golden image.
5. Click **`🚀 Use`** (or **`+ New` → 📦 Custom Templates**) to stamp out `VpTechops`, `VpLegal`, and `VpSecurity` in under a second each!

## Example 2: Save an Existing Configured VM

Prefer configuring things interactively in the terminal first?

1. Boot any Alpine or Debian VM, install your packages, tweak `/etc` configs, and verify everything works.
2. Click **⋯ → 📦 Save as Template**.
3. Give it a name (e.g. `rust-dev-box`), optionally check **Include `/work` skeleton** if you want starter files bundled into new instances, and save.

## Updating Templates & Built-In Presets

Whenever a recipe-based template needs fresh upstream packages, a tweak to its setup script, or an updated built-in preset after a Kernbox release:
- **`✨ Preset update` / `↻ Update Preset`**: If an owned template matches a built-in preset whose recipe was updated in a newer Kernbox version, click **`↻ Update Preset`** on the template card to load the new recipe and rebuild in place without creating duplicates.
- **`✎ Edit`**: Load the saved recipe into the editor to tweak packages, disk size, description, or default startup command (clicking a matching-distro starter preset pill while editing updates that template in place).
- **`🔨 Rebuild`** (or `kernbox_rebuild_template` via MCP): Rebuild the golden image cleanly from scratch using its currently saved recipe without disturbing any existing running instances.
