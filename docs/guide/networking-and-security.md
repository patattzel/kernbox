# Networking, Mesh VPNs, Secrets & Security

Kernbox is built for multi-user Cloudron servers from day one. Guests get full outbound internet access, private VM-to-VM networking, and optional VPN connectivity — while your Cloudron host, LAN, and other users stay strictly isolated.

---

## 1. Private Per-User VM-to-VM Mesh (`*.kernbox.local`)

Every Server-Compute VM automatically gets a private DNS name based on its instance name:

```text
<instance-name>.kernbox.local
```

Your own running VMs can talk directly to each other over any TCP port — **without** exposing anything to the internet and **without** allowing other Cloudron users to reach your boxes.

### Example: Connecting an API VM to a Database VM

1. Create two instances: `postgres` (running Postgres on `:5432`) and `webapp`.
2. Inside `webapp`, run `kernbox peers` to see all your VMs and their mesh hostnames.
3. Connect directly using `postgres.kernbox.local:5432`:
   ```sh
   psql "postgresql://app:secret@postgres.kernbox.local:5432/mydb"
   ```

---

## 2. Outbound Domain Egress Policy (Firewall per VM)

Running an untrusted script or an autonomous AI agent and want to restrict which websites it can reach?

Open **⋯ → ⚙ Settings → 🛡️ Outbound Domain Egress Policy** and choose:
- **Allow All (default)** — Normal outbound internet access (still SSRF-protected).
- **Allowlist** — Block everything except explicit domains or wildcards (e.g. `github.com`, `*.npmjs.org`, `pypi.org`, `files.pythonhosted.org`).
- **Denylist** — Allow internet access except blocked domains (e.g. `*.social.example`).

Changes apply **live immediately** across both Server-VMs and Browser-VMs without restarting the VM, while keeping your private `*.kernbox.local` mesh working.

---

## 3. Tailscale / Headscale & NetBird VPN

Need a VM to join your private homelab, company tailnet, or self-hosted Headscale / NetBird network?

Open **⋯ → ⚙ Settings** on any Server-VM and enable:
- **Tailscale / Headscale**: Set an optional custom Control URL (for Headscale), hostname, exit node, or reusable Auth Key — or leave the key blank and click the **`TS Login ↗`** chip that appears in the topbar for interactive browser SSO login.
- **NetBird**: Works with both NetBird Cloud and self-hosted management URLs, with Setup Key or interactive **`NB Login ↗`** SSO login.

All VPN auth keys and persisted node identities are encrypted with **AES-256-GCM** on disk and are never exported into templates, clones, or `.kernbox.tar.gz` archives.

---

## 4. Encrypted Secret Vault (AES-256-GCM)

Never hardcode API keys inside `/work` scripts or `.env` files that might end up in git or backups.

Open **🔑 Secrets** in the sidebar footer (for global secrets shared across all your VMs) or **⋯ → 🔑 Instance Secrets** (for overrides scoped to a single VM):

![Encrypted Secret Vault modal](../screenshot-secrets.png)
<p class="kb-caption">Write-only AES-256-GCM Secret Vault with rotation, deletion, and bulk .env import.</p>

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

## 5. Always-On, Auto-Start & Startup Commands

Turn any playground into a lightweight persistent background service via **⋯ → ⚙ Settings**:
- **Keep running (`∞`)**: Exempts the VM from `IDLE_TIMEOUT_MINUTES`.
- **Auto-start after restart (`↻`)**: Automatically boots the VM whenever Cloudron restarts the Kernbox app.
- **Startup Command (`⚡`)**: Runs inside a dedicated `⚡ Startup` terminal tab on boot — includes 1-click presets for `sh /work/boot.sh`, **Gitea Runner**, **`☸️ k3s`**, and **`🧅 ZeroNetX + Tor`**.

---

## 6. Security Architecture Summary

| Layer | Protection |
| --- | --- |
| **Unprivileged Container** | Runs inside Cloudron's standard read-only, non-root container; guests run inside Wasm (`unkernel`) with zero access to host syscalls or Docker socket. |
| **Multi-User Isolation** | Every user's instances, `/work`, `/shared`, secrets, tokens, and custom domains live strictly scoped to their Cloudron OIDC user ID. |
| **SSRF-Safe Wisp Relay** | DNS resolution + IP filtering blocks loopback (`127.0.0.0/8`, `::1`), RFC1918 (`10/8`, `172.16/12`, `192.168/16`), link-local/cloud metadata (`169.254.169.254`), and IPv4-mapped IPv6 addresses by default (`ALLOW_PRIVATE_NETWORK=false`). |
| **Cloudron Proxy Hardening** | When Cloudron injects `CLOUDRON_PROXY_IP`, Express restricts `trust proxy` exclusively to Cloudron's reverse proxy IP (+ `loopback`) so forged `X-Forwarded-*` headers are ignored. |
| **Multi-Domain Isolation** | Primary HTTPS cookies use `__Host-kernbox_session`, non-primary domains are isolated from `/api/*`, `/auth/*`, `/mcp`, and `/ws/*`, single-use 60s auth handoff tickets issue scoped `__Host-kernbox_dom_auth` cookies, guest `Set-Cookie` and `HSTS` headers are sanitized, and active WebSocket tunnels close immediately on route deletion. |
| **Scoped API Tokens** | `kbx_...` tokens are SHA-256 hashed at rest, limited to `read` / `exec` / `full`, and can **never** read/modify Secret Vault entries or mint new tokens. |
