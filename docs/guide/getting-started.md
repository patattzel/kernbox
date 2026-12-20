# Getting Started on Cloudron

Kernbox is packaged as a standard Cloudron community app. It needs no root access, no host kernel tweaks, and configures Cloudron OpenID Connect (SSO) automatically on install.

## 1. Install on Cloudron

### Option A: Cloudron Community App Store / Package URL
Install Kernbox from your Cloudron dashboard (or via the Cloudron CLI if you build your own image):

```bash
git clone https://github.com/patattzel/kernbox.git
cd kernbox
cloudron build
cloudron install --location kernbox.yourdomain.com
```

::: tip Multi-domain ready out of the box
Starting with **v0.17.0**, `CloudronManifest.json` sets `"multiDomain": true`. You can attach extra alias domains or a wildcard alias (`*.apps.yourdomain.com`) anytime under **Cloudron → Kernbox → Location → Aliases**.
:::

## 2. Sign In & Create Your First Playground

1. Open your Kernbox URL and sign in with your **Cloudron account**.
2. Click **`+ New`** in the top-left of the sidebar.
3. Pick a base OS (or switch to **📦 Custom Templates** once you've built one):
   - **Alpine Linux** (~4 MB, pre-bundled in the image) — fastest cold boot, great for CLIs, Go, Node.js, Python, and lightweight services.
   - **Debian 13** (~78 MB, cached on first use in `/app/data/cache/distros`) — full `apt` ecosystem, `glibc`, Tor, Python wheels, and Xorg Desktop.
   - **Base BusyBox** — instant zero-download shell for quick experiments.
4. Pick your **Compute Runtime** (**☁️ Server** or **💻 Browser**), RAM, vCPUs, sparse OS disk size (`4 GiB` – `32 GiB`), and **Guest Swap** (`zram` is enabled by default so builds and desktop apps don't hit OOM).

![Create Linux Playground modal](../screenshot-create.png)
<p class="kb-caption">Creating a new instance: pick Base OS or Custom Templates, Server vs Browser compute, RAM, vCPUs, sparse OS disk size, and zram swap.</p>

## 3. Understand Where Your Files Live

Every Server-Compute instance has two storage layers, both stored inside Cloudron's `/app/data` and automatically included in Cloudron backups:

| Path inside VM | Stored on Cloudron | What it's for |
| --- | --- | --- |
| `/` (root filesystem & `/home/user`) | `kwdata.img` (sparse `ext4` overlay) | Installed packages (`apk`, `apt`), configs in `/etc`, binaries in `/usr/local/bin`, and SQLite/database-backed apps (e.g. `/home/user/ZeroNetX`). Only used blocks consume real disk space. |
| `/work` | Real host folder via 9p mount | Your projects, scripts, and logs (e.g. `/work/zeronet-log`). Accessible in the Web UI file browser, inline code editor, and REST/MCP file APIs — even when the VM is stopped. |
| `/shared` *(optional)* | `/app/data/users/<you>/shared` | A private folder shared (`ro` or `rw`) across **your own** VMs. Great for passing datasets, build artifacts, or shared notes between boxes. |

::: info Safe OS Reset
Because `/work` is separate from `kwdata.img`, you can always click **⋯ → ⟲ Reset OS Overlay** to wipe a broken OS setup back to a fresh Alpine/Debian install while keeping every file in `/work` untouched.
:::

## 4. Upgrading Existing Instances (`⚡ Migrate`)

If you created instances on an older pre-`v0.16.0` version of Kernbox, you may see a **`⚡ Migrate N legacy box(es)`** button in the sidebar (and in Instance Settings). Clicking it safely enables `zram` swap, cleans out snapshots created with incompatible older kernel versions, and keeps 100% of your `/work` files and `kwdata.img` OS overlay intact.

## 5. Tuning Quotas & Runtime Config (`/app/data/env.sh`)

On first boot, Kernbox creates `/app/data/env.sh`. Open it in the **Cloudron File Manager**, edit any values you want, and restart the app:

| Variable | Default | What it controls |
| --- | --- | --- |
| `MAX_INSTANCES_PER_USER` | `12` | Maximum stored instances per Cloudron user |
| `MAX_RUNNING_PER_USER` | `3` | Maximum concurrently running Server-VMs per user |
| `MAX_TEMPLATES_PER_USER` | `16` | Maximum owned custom templates per user |
| `MIN_MEMORY_MIB` / `DEFAULT_MEMORY_MIB` / `MAX_MEMORY_MIB` | `128` / `512` / `2048` | Guest RAM bounds (MiB) |
| `DEFAULT_CPUS` / `MAX_CPUS_PER_INSTANCE` | `2` / `4` | Default and max SMP vCPUs per VM |
| `DEFAULT_DISK_GIB` / `MAX_DISK_GIB` | `4` / `32` | Default and max sparse OS disk size (`kwdata.img`, up to `256`) |
| `IDLE_TIMEOUT_MINUTES` | `30` | Auto-stop idle VMs with no open terminal/WS traffic (`0` disables globally; also overrideable per VM via **Keep running**) |
| `BLUEPRINT_BUILD_TIMEOUT_MINUTES` | `20` | Blueprint Builder recipe timeout in minutes (`1`–`60`; Debian builds also default to `1024 MiB` RAM) |
| `MAX_UPLOAD_MB` / `MAX_IMPORT_MB` | `50` / `500` | Max `/work` file upload size and `.kernbox.tar.gz` archive import size |
| `MAX_SNAPSHOTS_PER_INSTANCE` | `8` | Max live RAM+disk checkpoints per instance |
| `ALLOW_PRIVATE_NETWORK` | `false` | Allow guests to reach RFC1918/loopback IPs (keep `false` on multi-user servers!) |
| `WISP_MAX_STREAMS` | `256` | Max concurrent outbound TCP/UDP streams per VM (`32`–`1024`; raise for heavy P2P/Tor) |
| `PREVIEW_WILDCARD_DOMAIN` | *(auto)* | Base domain for automatic `https://<port>-<id>.<wildcard>/` previews. Auto-detected from Cloudron's `CLOUDRON_ALIAS_DOMAINS` when a `*.domain` alias is added; set explicitly to override, or set to `off` to disable |
| `ALLOWED_CUSTOM_DOMAINS` | *(empty)* | Optional comma-separated allowlist for custom domains (e.g. `zeronet.example.com,*.apps.example.com`) |
| `MAX_DOMAINS_PER_USER` | `5` | Max explicit custom domain routes per user (`0` disables) |
| `ALLOW_PUBLIC_DOMAIN_ROUTES` | `true` | Allow users to make a custom domain route `public` (no login). Set `false` to enforce owner-only auth everywhere |
| `SECRETS_MASTER_KEY` | *(auto)* | Optional 64-char hex master key for AES-256-GCM Secret Vault (defaults to `/app/data/.secrets-master-key`) |
