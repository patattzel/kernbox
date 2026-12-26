# Networking, Mesh VPNs, Secrets & Security

Kernbox is built for multi-user Cloudron and Standalone Docker servers from day one. Guests get full outbound internet access, private VM-to-VM networking, and optional VPN connectivity — while your host server, LAN, cloud metadata endpoints, and other users stay strictly isolated.

---

## 1. Private Per-User VM-to-VM Mesh (`*.kernbox.local`)

Every Server-Compute VM automatically gets a private DNS name based on its instance name:

```text
<instance-name>.kernbox.local
```

Your own VMs can talk directly to each other over any TCP port — **without** exposing anything to the internet and **without** allowing other users to reach your boxes. If a target peer VM is **hibernated** with `wakeOnRequest: true`, connecting to `<name>.kernbox.local` transparently wakes it on demand!

### Example: Connecting an API VM to a Database VM

1. Create two instances: `postgres` (running Postgres on `:5432`) and `webapp`.
2. Inside `webapp`, run `kernbox peers` to see all your VMs and their mesh hostnames.
3. Connect directly using `postgres.kernbox.local:5432`:
   ```sh
   psql "postgresql://app:secret@postgres.kernbox.local:5432/mydb"
   ```

---

## 2. Outbound Domain Egress Policy & `ALLOWED_PRIVATE_HOSTS`

### Per-VM Domain Firewall
Running an untrusted script or an autonomous AI agent and want to restrict which websites it can reach?

Open **⋯ → ⚙ Settings → 🛡️ Outbound Domain Egress Policy** and choose:
- **Allow All (default)** — Normal outbound internet access (still SSRF-protected).
- **Allowlist** — Block everything except explicit domains or wildcards (e.g. `github.com`, `*.npmjs.org`, `pypi.org`, `files.pythonhosted.org`).
- **Denylist** — Allow internet access except blocked domains (e.g. `*.social.example`).

Changes apply **live immediately** across both Server-VMs and Browser-VMs without restarting the VM, while keeping your private `*.kernbox.local` mesh working.

### Scoped Access to Sibling Internal Apps (`ALLOWED_PRIVATE_HOSTS`)
On Cloudron or homelab Docker hosts, sibling apps on the same server (such as **Rakazo**, **Gitea**, or a self-hosted **NetBird** / **Headscale** server) often resolve to a private/hairpin IP via split-horizon DNS. Instead of turning on `ALLOW_PRIVATE_NETWORK=true` globally, set `ALLOWED_PRIVATE_HOSTS` in `/app/data/env.sh` or `.env`:

```bash
# Exact hostnames or *.domain wildcards allowed to resolve to private/hairpin IPs
export ALLOWED_PRIVATE_HOSTS="rakazo.yourdomain.com,gitea.yourdomain.com,*.internal.yourdomain.com"
```

- Keeps `ALLOW_PRIVATE_NETWORK=false` for everything else.
- **Unconditionally blocks** cloud metadata endpoints (`169.254.169.254`, `fd00:ec2::254`), link-local ranges, and direct raw private IP literals.
- Honored across both the `SafeWispServer` egress relay and Tailscale/NetBird control URL validation.

---

## 3. Tailscale / Headscale & NetBird VPN

Need a VM to join your private homelab, company tailnet, or self-hosted Headscale / NetBird network?

Open **⋯ → ⚙ Settings** on any Server-VM and enable:
- **Tailscale / Headscale**: Set an optional custom Control URL (for Headscale), hostname, exit node, or reusable Auth Key — or leave the key blank and click the **`TS Login ↗`** chip that appears in the topbar for interactive browser SSO login.
- **NetBird**: Works with both NetBird Cloud and self-hosted management URLs, with Setup Key or interactive **`NB Login ↗`** SSO login. NetBird runs as guest `root` for `/dev/net/tun` (`CAP_NET_ADMIN`) access on both Alpine and Debian VMs.

All VPN auth keys and persisted node identities are encrypted with **AES-256-GCM** on disk and are never exported into templates, clones, or `.kernbox.tar.gz` archives.

---

## 4. Encrypted Secret Vault (AES-256-GCM)

Never hardcode API keys inside `/work` scripts or `.env` files that might end up in git or backups.

Open **🔑 Secrets** in the sidebar footer (for global secrets shared across all your VMs) or **⋯ → 🔑 Instance Secrets** (for overrides scoped to a single VM):

![Encrypted Secret Vault modal](../screenshot-secrets.png)
<p class="kb-caption">Add a global secret by name or expand Bulk Import to enter several values. Saved values remain hidden.</p>

- **Write-only UI**: Once saved, secret values can never be read back from the UI or REST API (you can only rotate or delete them).
- **RAM-only injection**: Kernbox injects your secrets solely into memory inside running VMs:
  - As environment variables (`$OPENAI_API_KEY`, `$GITHUB_TOKEN`) in new shells and `/exec` calls.
  - As live read-only files at `/run/kernbox/secrets/<NAME>` (updated automatically when you rotate a secret).
- **Never persisted in guest disks or snapshots**: Secrets are never written to `kwdata.img`, templates, clones, or exported archives.

```sh
# Inside your VM — use either the env var or the RAM-only file:
curl -H "Authorization: Bearer $(cat /run/kernbox/secrets/GITHUB_TOKEN)" \
  https://api.github.com/user
```

---

## 5. Always-On, Auto-Hibernate, Auto-Start & Startup Commands

Configure how any Server-VM manages uptime and idle resources via **⋯ → ⚙ Settings**:
- **Auto-Hibernate on idle (`💤 Auto`)**: Suspends the VM to a live RAM checkpoint after `idleTimeoutMinutes` (or server `IDLE_TIMEOUT_MINUTES`) without duplicating `kwdata.img` — dropping guest RAM usage to **0 B** while waking transparently (~1 s) on HTTP, WebSocket, SSH (`kernbox-ssh`), MCP, terminal, or mesh traffic (`wakeOnRequest: true`).
- **Keep running (`∞`)**: Exempts the VM from idle stop/hibernate timeouts.
- **Auto-start after restart (`↻`)**: Automatically boots the VM whenever Cloudron or Docker restarts Kernbox.
- **Startup Command (`⚡`)**: Runs inside a dedicated `⚡ Startup` terminal tab on boot — includes 1-click presets for `sh /work/boot.sh`, **Gitea Runner**, **`☸️ k3s`**, **`🖥️ Computer-Use Desktop`**, **`🪟 Wayland Desktop`**, and **`🧅 ZeroNetX + Tor`**.

---

## 6. Security Architecture Summary

| Layer | Protection |
| --- | --- |
| **Unprivileged Container** | Runs inside Cloudron's read-only, non-root container — or as the unprivileged `node` user with `no-new-privileges:true` in `Dockerfile.standalone`. Guests run inside Wasm (`unkernel`) with zero access to host syscalls, `/dev/kvm`, or Docker socket — even when importing OCI images (`mkfs.ext4 -d`, zero root/FUSE/Docker daemon). |
| **Authentication & Multi-User Isolation** | Supports **Cloudron OIDC** (default on Cloudron, `LOCAL_AUTH_ENABLED=false`), **Generic OIDC SSO** (with optional `OIDC_ALLOWED_GROUPS` gate), and **Built-In Local Auth** (`scrypt` password hashing + 10-attempt/15-min brute-force rate limiting). Every user's instances, `/work`, `/shared`, secrets, tokens, and custom domains live strictly scoped to their user ID. |
| **SSRF-Safe Wisp Relay, OCI Puller & `ALLOWED_PRIVATE_HOSTS`** | DNS resolution + IP filtering blocks loopback (`127.0.0.0/8`, `::1`), RFC1918 (`10/8`, `172.16/12`, `192.168/16`), link-local/cloud metadata (`169.254.169.254`, `fd00:ec2::254`), and IPv4-mapped IPv6 addresses across both guest egress and OCI registry pulls (`ALLOW_PRIVATE_NETWORK=false`). Optional `ALLOWED_PRIVATE_HOSTS` permits only explicit sibling hostnames/wildcards while keeping metadata IPs unconditionally blocked. |
| **SSH-over-WebSocket (`kernbox-ssh`)** | Raw TCP tunnels (`WS /ws/instances/:idOrName/tcp/:port`) require `exec` or `full` PAT scope (`read` tokens rejected with `403`), authenticate strictly via the HTTP Upgrade `Authorization` header (never query strings), and 1-click guest SSH setup enforces loopback-only key-only auth (`PasswordAuthentication no`). |
| **Reverse Proxy Hardening** | Express restricts `trust proxy` exclusively to `CLOUDRON_PROXY_IP` (Cloudron) or `TRUST_PROXY_IPS` (Standalone Docker) plus `loopback`, ignoring forged `X-Forwarded-*` headers. |
| **Multi-Domain Isolation** | Primary HTTPS cookies use `__Host-kernbox_session`, non-primary domains are isolated from `/api/*`, `/auth/*`, `/oauth/*`, `/.well-known/*`, `/mcp`, and `/ws/*`, single-use 60s auth handoff tickets issue scoped `__Host-kernbox_dom_auth` cookies, guest `Set-Cookie` and `HSTS` headers are sanitized, and active WebSocket tunnels close immediately on route deletion. |
| **Scoped API Tokens & MCP OAuth 2.1** | Personal Access Tokens (`kbx_...`) are SHA-256 hashed at rest, limited to `read` / `exec` / `full`, and can **never** read/modify Secret Vault entries or mint new tokens. MCP OAuth 2.1 access tokens (`kbo_...`, PKCE `S256` with refresh rotation) are **strictly isolated to `/mcp`** and cannot access `/api/*` REST routes. |


### Single-node k3s on Alpine

The k3s startup preset needs a server VM with working internet access, sudo, 1 GiB RAM and two CPUs. Its API listens on the private IPv4 address of the guest's eth0 interface so system pods can reach it. Do not publish the API or kubelet ports. No Cloudron domain binding is needed.

Wait for `sudo k3s kubectl get --raw=/readyz` to print `ok`, then check `sudo k3s kubectl get nodes` and `sudo k3s kubectl get pods -A`. The control plane can report ready while CoreDNS and other pods are still downloading. Existing saved commands stay unchanged. Review any custom flags before selecting the updated preset.
