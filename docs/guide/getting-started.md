# Getting Started

Install Kernbox from the Cloudron catalog or run it on your own infrastructure with Docker Compose, the CLI, systemd, Proxmox LXC or Helm. Kernbox runs its guests without KVM or access to the host Docker socket.

---

::: tip Upgrading from v0.18.1 on Cloudron
Keep your existing `/app/data` and `env.sh`. Cloudron OIDC stays active. Local accounts and automatic hibernation remain off by default. Existing desktop snapshots without a backend field restore with Framebuffer (`fbdev`). Before upgrading, make a backup and save any unsaved work in running VMs.
:::

## 1. Install on Cloudron

Kernbox is packaged as a standard Cloudron community app. It needs no root access, no host kernel tweaks, and configures **Cloudron OpenID Connect (SSO)** automatically on install (`LOCAL_AUTH_ENABLED=false` by default).

### Cloudron Community App Store / CLI
Install Kernbox from your Cloudron dashboard (or build and install via the Cloudron CLI):

```bash
git clone https://github.com/patattzel/kernbox.git
cd kernbox
cloudron build
cloudron install --location kernbox.yourdomain.com
```

::: tip Multi-domain ready out of the box
`CloudronManifest.json` sets `"multiDomain": true`. You can attach extra alias domains or a wildcard alias (`*.apps.yourdomain.com`) anytime under **Cloudron → Kernbox → Location → Aliases**.
:::

---

## 2. Install via Standalone Docker Compose

Want to run Kernbox on your own VPS, homelab, Coolify, Dokploy, or Unraid server? Use the dedicated `Dockerfile.standalone`, `docker-compose.yml`, and `.env.standalone.example` files:

```bash
git clone https://github.com/patattzel/kernbox.git
cd kernbox
cp .env.standalone.example .env
chmod 600 .env
# Set APP_ORIGIN and both LOCAL_AUTH_ADMIN_USER and LOCAL_AUTH_ADMIN_PASSWORD in .env
docker compose up -d
```

- **Hardened unprivileged container**: `Dockerfile.standalone` runs as the non-root `node` user with `security_opt: ["no-new-privileges:true"]`, zero `--privileged` flags, no `/dev/kvm`, and no Docker socket.
- **Persistent `/data` volume**: All VMs, `/work` files, templates, snapshots, local accounts, and secrets persist in the `kernbox_data:/data` volume.
- **Pre-bundled distros**: Alpine Linux is baked into the image by default. Set build arg `PREFETCH_DISTROS="alpine debian"` in `docker-compose.yml` to pre-bundle Debian 13 (~78 MB) as well.
- **Reverse Proxy (Caddy / Traefik / Nginx)**: Terminate TLS in front of port `3000` (with WebSocket upgrade headers enabled), set `APP_ORIGIN=https://kernbox.example.com`, and set `TRUST_PROXY_IPS` to your reverse proxy's IP address so Express trusts `X-Forwarded-*` headers safely. For custom or wildcard domains, also set `ALIAS_DOMAINS` (and optionally `PREVIEW_WILDCARD_DOMAIN`).

---

## 3. Authentication (Cloudron OIDC, Built-In Local Auth & Generic OIDC)

Kernbox supports three production authentication modes — and you can even enable **Local Auth + Generic OIDC** side-by-side in standalone setups:

### Cloudron OIDC (Default on Cloudron)
Cloudron injects `CLOUDRON_OIDC_*` automatically, so every Cloudron user signs in immediately with their Cloudron account. Cloudron keeps `LOCAL_AUTH_ENABLED=false` by default.

### Built-In Local Accounts (Default in Standalone Docker)
Enabled automatically in `Dockerfile.standalone` and `docker-compose.yml` (`LOCAL_AUTH_ENABLED=true`):

- **First Docker start** — Set a unique administrator name and strong password in `.env` before starting an empty volume. The container refuses to start with local authentication and no administrator. Sign in, then remove both bootstrap values from `.env` and run `docker compose up -d --force-recreate`. The account persists in `/data`. For OIDC alone, set `LOCAL_AUTH_ENABLED=false` and configure the identity provider.
- **Upgrading to 0.21.2** — Compose publishes on `127.0.0.1` by default. A proxy on the same host can use this address. For a separate proxy, use a shared Docker network or set `KERNBOX_BIND` to a protected interface and restrict access to your proxy. Set `APP_ORIGIN` to the exact external URL. Existing local accounts need no reseeding.
- The interactive setup screen remains available when running the CLI directly on loopback. Keep it private until setup is complete.
- **Strong security defaults**: Passwords are hashed with Node.js `scrypt` (`N=16384, r=8, p=1`, timing-safe verification), protected by built-in brute-force rate limiting (10 failed attempts per 15-minute window), and open self-registration is off by default (`LOCAL_AUTH_ALLOW_SIGNUP=false`).

### Generic OIDC SSO (Authentik, Authelia, Keycloak, Pocket ID, Zitadel, Google & more)
Set `OIDC_ISSUER` and `OIDC_CLIENT_ID` (plus `OIDC_CLIENT_SECRET` for confidential clients) in `.env` (or `/app/data/env.sh`) and register `<APP_ORIGIN>/auth/callback` as the redirect URI in your identity provider:

| Variable | Default | Description |
| --- | --- | --- |
| `OIDC_ISSUER` | *(empty)* | OIDC issuer URL (auto-discovers `/.well-known/openid-configuration`; overrides `OIDC_DISCOVERY_URL` if needed) |
| `OIDC_CLIENT_ID` | *(empty)* | OIDC client ID |
| `OIDC_CLIENT_SECRET` | *(empty)* | OIDC client secret (omit only when using PKCE public client `OIDC_CLIENT_AUTH_METHOD=none`) |
| `OIDC_PROVIDER_NAME` | `SSO` | Label shown on the login button (e.g. `Authentik`, `Pocket ID`, `Keycloak`) |
| `OIDC_SCOPES` | `openid profile email` | Space-separated OAuth scopes (add `groups` if enforcing group membership) |
| `OIDC_CLIENT_AUTH_METHOD` | `client_secret_post` | Token endpoint auth method: `client_secret_post`, `client_secret_basic`, or `none` |
| `OIDC_USERNAME_CLAIM` | *(auto)* | Optional claim name override for username extraction (defaults to `preferred_username` / `email` / `sub`) |
| `OIDC_GROUPS_CLAIM` | *(auto)* | Optional claim name holding user groups (e.g. `groups` or `roles`) |
| `OIDC_ALLOWED_GROUPS` | *(empty)* | Optional comma/space-separated group allowlist required to sign in (e.g. `developers,admins`) |

### Run directly on macOS or Linux

Use Node.js ≥ 24.20.0. Install e2fsprogs for image imports and disk expansion.

```bash
npm ci
npm run build
./bin/kernbox.mjs doctor
./bin/kernbox.mjs start --port 3000 --local-auth
```

Open `http://127.0.0.1:3000` to create your first administrator. The default data directory is `~/.local/share/kernbox`. Development authentication is limited to loopback. Never expose it through a reverse proxy.

### Debian or Ubuntu with systemd

Run `sudo bash deploy/systemd/install-linux.sh` from a trusted checkout. The installer runs as root and builds the configured Git branch or tag (`KERNBOX_REF`, default `main`). The service runs as `kernbox`. Upgrades preserve `/etc/kernbox/kernbox.env`, data in `/var/lib/kernbox` and a copy of the previous checkout under `/opt/kernbox-previous.*`. Check available disk space before upgrading.

For Proxmox VE, run `bash deploy/proxmox/create-lxc.sh` on the host to install the service in a new unprivileged Debian 12 container. Use `pct enter <CTID>` to configure it.

The service listens on loopback. For remote setup, tunnel port 3000 to localhost or set both `LOCAL_AUTH_ADMIN_USER` and `LOCAL_AUTH_ADMIN_PASSWORD` in `/etc/kernbox/kernbox.env`. Set `APP_ORIGIN` to the public HTTPS origin and put a reverse proxy in front of the service. Apply changes with `systemctl restart kernbox`.

### Kubernetes with Helm

Build the standalone image and push it to a registry accessible to the cluster. Replace the example registry below. Create a Kubernetes Secret called `kernbox-admin` in the `kernbox` namespace with keys `LOCAL_AUTH_ADMIN_USER` and `LOCAL_AUTH_ADMIN_PASSWORD` before installation.

```bash
repo=registry.example.com/kernbox-standalone
tag=$(git rev-parse --short HEAD)
docker build -f Dockerfile.standalone -t "$repo:$tag" .
docker push "$repo:$tag"
helm upgrade --install kernbox ./deploy/helm/kernbox --namespace kernbox \
  --set-string image.repository="$repo",image.tag="$tag",existingSecret=kernbox-admin
kubectl -n kernbox port-forward svc/kernbox 3000:3000
```

Open `http://localhost:3000`. For ingress, configure `config.appOrigin`, matching ingress hosts and TLS. The chart uses one replica with a read-only root filesystem and retains the data PVC on uninstall. Restart the deployment after changing the Secret.

---

## 4. Sign In & Create Your First Playground

1. Open your Kernbox URL and sign in with your **Cloudron account**, **OIDC provider**, or **Local Account**.
2. Choose **Create instance** or use **+ New** in the sidebar.
3. Pick a base OS (or switch to **📦 Custom Templates** once you've built a Blueprint or imported a `linux/arm64` OCI image):
   - **Alpine Linux** (~4 MB, pre-bundled in the image) — fastest cold boot, great for CLIs, Go, Node.js, Python, and lightweight services.
   - **Debian 13** (~78 MB, cached on first use in `cache/distros`) — full `apt` ecosystem, `glibc`, Tor, Python wheels, Xorg / Computer-Use Desktop, and Wayland (`wland`) Desktop.
   - **Base BusyBox** — instant zero-download shell for quick experiments.
4. Pick your **Compute Runtime** (**☁️ Server** or **💻 Browser**), RAM, vCPUs, sparse OS disk size (`4 GiB` – `32 GiB`), **Guest Swap** (`zram` is enabled by default), optional **Display Backend** (**🖥️ Framebuffer `/dev/fb0`** or **🪟 Wayland `wland`**), and optional **Auto-Hibernate (Scale-to-Zero)** with **Wake-on-Request**.

Under **Advanced → When idle**, choose **Keep running**, **Hibernate** or **Stop**. The footer shows the effective idle policy. On mobile, use the **⋯** menu for Hibernate and SSH.

If a wake fails because all slots are occupied, stop another instance and try again. A rejected wake or disk resize preserves saved RAM. Before changing hardware or growing the disk, wake the instance, save your work and stop it. **Cold Boot** discards the saved session. Disk growth uses a temporary sparse copy, so allow free space for the allocated data and filesystem expansion.

![Create instance dialog](../screenshot-create.png)
<p class="kb-caption">Creating a new instance: pick Base OS or Custom Templates, Server vs Browser compute, RAM, vCPUs, sparse OS disk size, and zram swap.</p>

---

## 5. Understand Where Your Files Live

Every Server-Compute instance has two storage layers, both stored inside `/app/data` (Cloudron) or `/data` (Standalone Docker) and included in backups:

| Path inside VM | Stored on Host (`DATA_DIR`) | What it's for |
| --- | --- | --- |
| `/` (root filesystem & `/home/user`) | `kwdata.img` (sparse `ext4` overlay) | Installed packages (`apk`, `apt`), configs in `/etc`, binaries in `/usr/local/bin`, and SQLite/database-backed apps (e.g. `/home/user/ZeroNetX`). Only used blocks consume real disk space. |
| `/work` | Real host folder via 9p mount | Your projects, scripts, and logs (e.g. `/work/zeronet-log`). Accessible in the Web UI file browser, inline code editor, and REST/MCP file APIs — even when the VM is stopped or hibernated. |
| `/shared` *(optional)* | `<DATA_DIR>/users/<you>/shared` | A private folder shared (`ro` or `rw`) across **your own** VMs. Great for passing datasets, build artifacts, or shared notes between boxes. |

::: info Safe OS Reset
Because `/work` is separate from `kwdata.img`, you can always click **⋯ → ⟲ Reset OS Overlay** to wipe a broken OS setup back to a fresh Alpine/Debian install while keeping every file in `/work` untouched.
:::

---

## 6. Upgrading Existing Instances (`⚡ Migrate`)

If you created instances on an older pre-`v0.16.0` version of Kernbox, you may see a **`⚡ Migrate N legacy box(es)`** button in the sidebar (and in Instance Settings). Clicking it safely enables `zram` swap, cleans out snapshots created with incompatible older kernel versions, and keeps 100% of your `/work` files and `kwdata.img` OS overlay intact.

---

## 7. Tuning Quotas & Runtime Config (`/app/data/env.sh` or `.env`)

### Count quotas {#count-quotas}

Kernbox counts all stored instances, including stopped, hibernated and Browser instances. Only server VMs that are starting, running or waking use a concurrent server slot. For example, with both limits set to 80, keeping 10 stopped instances leaves room for 70 running servers. Raise the stored limit to 90 if you need those 10 in addition to 80 active servers.

::: warning Before upgrading to 0.21.5
Check your existing settings. Earlier versions silently capped stored instances at 100, concurrent server VMs at 20, owned templates at 100 and snapshots per instance at 50. Larger configured values now take effect. For these four counts only, `0` removes the quota. If you relied on the previous minimum of one, set `1` explicitly. Leaving the variables unset keeps the defaults.
:::

To allow up to 80 stored instances and 80 concurrent server VMs per user, edit the existing lines in Cloudron File Manager at `/app/data/env.sh` and restart the app.

```sh
export MAX_INSTANCES_PER_USER=80
export MAX_RUNNING_PER_USER=80
```

- **Docker Compose** — Use the same assignments without `export` in `.env` and run `docker compose up -d` to recreate the container. When upgrading a customised Compose file, forward all four variables as shown in the [current Compose file](https://github.com/patattzel/kernbox/blob/main/docker-compose.yml).
- **CLI** — Export the variables in the shell that starts `kernbox start`.
- **systemd and Proxmox LXC** — Edit `/etc/kernbox/kernbox.env` without `export`, then run `sudo systemctl restart kernbox` inside the host or container running Kernbox.
- **Helm** — Set `config.maxInstancesPerUser`, `config.maxRunningPerUser`, `config.maxTemplatesPerUser` and `config.maxSnapshotsPerInstance` in your values file and upgrade the release.

**Verify the change** by signing in and opening `/api/me` on the same host. Under `limits`, check `maxInstancesPerUser`, `maxRunningPerUser`, `maxTemplatesPerUser` and `maxSnapshotsPerInstance`. The API returns numeric `0` for unlimited. The dashboard displays `∞`. Enter plain decimal integers without leading zeros, up to `9007199254740991`. Invalid entries use the default and produce a startup warning.

**Plan for host capacity.** At 512 MiB per VM, 80 VMs have 40 GiB of configured guest memory, before runtime overhead. Actual usage varies. These quotas apply per user. They do not reserve host resources or override CPU, RAM, disk, upload or network limits. Keep finite quotas on shared hosts. In particular, `MAX_DOMAINS_PER_USER=0` disables new domain bindings.

### Runtime settings

| Variable | Default | What it controls |
| --- | --- | --- |
| `MAX_INSTANCES_PER_USER` | `12` | Stored instances per user (`0` unlimited) |
| `MAX_RUNNING_PER_USER` | `3` | Concurrent server VMs per user (`0` unlimited) |
| `MAX_TEMPLATES_PER_USER` | `16` | Owned custom templates per user (`0` unlimited) |
| `MIN_MEMORY_MIB` / `DEFAULT_MEMORY_MIB` / `MAX_MEMORY_MIB` | `128` / `512` / `2048` | Guest RAM bounds (MiB) |
| `DEFAULT_CPUS` / `MAX_CPUS_PER_INSTANCE` | `2` / `4` | Default and max SMP vCPUs per VM |
| `DEFAULT_DISK_GIB` / `MAX_DISK_GIB` | `4` / `32` | Default and max sparse OS disk size (`kwdata.img`, up to `256`) |
| `IDLE_TIMEOUT_MINUTES` | `30` | Idle timeout before auto-stop or auto-hibernate (`0` disables globally; overrideable per VM via `idleTimeoutMinutes` or **Keep running**) |
| `DEFAULT_AUTO_HIBERNATE` | `false` *(Compose and Helm use `true`)* | Default **Auto-Hibernate** setting for newly created Server-VMs (hibernate to 0 B RAM checkpoint on idle instead of powering off) |
| `WAKE_TIMEOUT_MS` | `30000` | Max milliseconds to wait when transparently waking a hibernated VM on request (`5000`–`120000`) |
| `PUBLIC_WAKE_RATE_LIMIT` | `10` | Max unauthenticated Wake-on-Request triggers per minute per instance on public domains/shares (`1`–`120`, config key `publicWakeRateLimitPerMin`) |
| `BLUEPRINT_BUILD_TIMEOUT_MINUTES` | `20` | Blueprint Builder recipe timeout in minutes (`1`–`60`; Debian builds also default to `1024 MiB` RAM) |
| `MAX_UPLOAD_MB` / `MAX_IMPORT_MB` | `50` / `500` | Max `/work` file upload size and `.kernbox.tar.gz` archive import size |
| `MAX_OCI_IMPORT_MB` | `1536` | Max unpacked/compressed size limit in MiB for `linux/arm64` OCI image imports (`64`–`8192`) |
| `MAX_SNAPSHOTS_PER_INSTANCE` | `8` | RAM+disk snapshots per instance (`0` unlimited) |
| `ALLOW_PRIVATE_NETWORK` | `false` | Allow guests to reach RFC1918/loopback IPs (keep `false` on multi-user servers!) |
| `ALLOWED_PRIVATE_HOSTS` | *(empty)* | Comma/space-separated hostnames or `*.domain` wildcards allowed to resolve to private/hairpin IPs (e.g. sibling apps like `rakazo.example.com,gitea.example.com`) while keeping `ALLOW_PRIVATE_NETWORK=false` and unconditionally blocking cloud metadata (`169.254.169.254`) |
| `WISP_MAX_STREAMS` | `256` | Max concurrent outbound TCP/UDP streams per VM (`32`–`1024`; raise for heavy P2P/Tor) |
| `TRUST_PROXY_IPS` | *(empty)* | Comma/space-separated reverse proxy IPs for standalone deployments (Cloudron injects `CLOUDRON_PROXY_IP` automatically) |
| `ALIAS_DOMAINS` | *(empty)* | Comma/space-separated alias or wildcard domains pointed at standalone Kernbox (e.g. `*.apps.example.com,zeronet.example.com`; Cloudron injects `CLOUDRON_ALIAS_DOMAINS` automatically) |
| `PREVIEW_WILDCARD_DOMAIN` | *(auto)* | Base domain for automatic `https://<port>-<id>.<wildcard>/` previews. Auto-detected from `CLOUDRON_ALIAS_DOMAINS` / `ALIAS_DOMAINS` when a `*.domain` alias is configured; set explicitly to override, or set to `off` to disable |
| `ALLOWED_CUSTOM_DOMAINS` | *(empty)* | Optional comma-separated allowlist for custom domains (e.g. `zeronet.example.com,*.apps.example.com`) |
| `MAX_DOMAINS_PER_USER` | `5` | Explicit domain routes per user (0–50, `0` disables new bindings) |
| `ALLOW_PUBLIC_DOMAIN_ROUTES` | `true` | Allow users to make a custom domain route `public` (no login). Set `false` to enforce owner-only auth everywhere |
| `LOCAL_AUTH_ENABLED` / `LOCAL_AUTH_ALLOW_SIGNUP` | `false` / `false` *(Docker: `true` / `false`)* | Enable built-in local accounts (with `scrypt` + rate limiting) and optional self-signup |
| `LOCAL_AUTH_ADMIN_USER` / `LOCAL_AUTH_ADMIN_PASSWORD` | *(empty)* | Required on fresh Docker volumes when local authentication is enabled |
| `SECRETS_MASTER_KEY` | *(auto)* | Optional 64-char hex master key for AES-256-GCM Secret Vault (defaults to `<DATA_DIR>/.secrets-master-key`) |
