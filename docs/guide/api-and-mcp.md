# REST API, OpenAPI 3.1 & MCP 2026 Server (31 Tools)

Kernbox isn't just a browser UI — it ships with a complete **OpenAPI 3.1 REST API** and a built-in **Model Context Protocol (MCP 2026)** Streamable HTTP server at `/mcp` with **30 tools**, **OAuth 2.1**, async **Tasks**, **Elicitation** safety confirmations, **Resources**, and **Prompts** — so you can wire your self-hosted Linux, Remote-SSH, OCI, and Computer-Use sandboxes directly into **Claude Desktop**, **Cursor**, **Antigravity**, **Rakazo**, **n8n**, or **iOS Shortcuts**.

---

## 1. Authentication: OAuth 2.1 for MCP or Scoped PATs (`kbx_...`)

Kernbox supports **two** bearer authentication flows for `/mcp`, and existing Personal Access Tokens remain 100% supported for both `/mcp` and `/api/*`.

### Option A: OAuth 2.1 for MCP (Zero-Copy Browser Login)
MCP clients that support OAuth 2.1 discovery can point directly at `https://kernbox.yourdomain.com/mcp` with no manual token pasting:

- **Protected Resource Metadata (RFC 9728)**: `GET /.well-known/oauth-protected-resource` and `GET /.well-known/oauth-protected-resource/mcp`
- **Authorization Server Metadata (RFC 8414)**: `GET /.well-known/oauth-authorization-server`
- **Dynamic Client Registration (RFC 7591)**: `POST /oauth/register` (supports HTTPS, loopback `http://localhost` / `127.0.0.1`, and native custom schemes like `cursor://`, `claude://`, `vscode://`)
- **Authorization Code + PKCE `S256`**: `GET` / `POST /oauth/authorize` (interactive scope consent screen backed by your Cloudron OIDC, Generic OIDC, or Local Auth session) → `POST /oauth/token` (issues `kbo_...` access tokens + rotating `kbr_...` refresh tokens) → `POST /oauth/revoke`
- **Scopes** — `mcp:read`, `mcp:exec`, `mcp:full`. Users may reduce the requested access. The server rejects unknown scopes and grants above the requested level with `invalid_scope`. Omitting the request scope defaults to `mcp:exec`.
- **Registration limits** — Reuse the returned client ID. In a rolling 15-minute window, each server process allows eight attempts per source IP and 32 accepted registrations overall. Invalid client metadata counts against the source limit only. A separate memory bound caps tracked attempts at 1,024 per window. Respect HTTP 429 and `Retry-After`. Configure trusted proxy IPs when using a reverse proxy. At most 32 of the 128 client slots may hold new, unconfirmed registrations. Complete the first token exchange within 15 minutes. This also shortens the lifetime of unconfirmed 0.21.2 registrations. Expired pending entries are reclaimed on demand. At capacity, HTTP 503 preserves existing clients, including those registered before 0.21.2.
- **Strict `/mcp` Isolation**: OAuth 2.1 access tokens (`kbo_...`) are **strictly isolated to `/mcp`** and cannot access `/api/*` REST routes or browser sessions.

### Option B: Scoped Personal Access Tokens (`kbx_...`)
Works across **both** `/mcp`, `/api/*` REST endpoints, and `kernbox-ssh` (`WS /ws/instances/:idOrName/tcp/:port`):

1. Open **🔌 API & MCP** in the sidebar footer (or **`⋯ → API Tokens & MCP`** on mobile).
2. Enter a name (e.g. `claude-desktop-mcp`), choose a scope and expiry, and click **`+ Generate API Token`**:
   - **`read`** — List/inspect instances, snapshots, templates, ports, custom domains, SSH info, capture `/dev/fb0` screenshots, and read/export `/work` files.
   - **`exec`** — Everything in `read`, plus start/stop/hibernate/wake VMs, run `POST /exec`, configure OpenSSH & open `kernbox-ssh` WebSocket tunnels, inject `evdev` desktop actions, write `/work` files, manage snapshots, create `/share/` links, and bind/delete custom domains.
   - **`full`** — Full lifecycle control: create/clone/resize/delete instances, import `linux/arm64` OCI images, and build/rebuild/delete custom templates.

![REST API & MCP Access modal](../screenshot-mcp.png)
<p class="kb-caption">Choose the token scope and expiry before generating a personal access token. The OpenAPI link is in the upper right.</p>

::: info Token Safety
Tokens are stored **SHA-256 hashed** and shown only once on creation. Even a `full`-scope token can **never** read or edit Secret Vault values or create additional tokens.
:::

---

### Manage pending registrations

Open **API & MCP → Pending MCP registrations · Admin** to see capacity, names, registration ID suffixes and expiry times. Use **Refresh** to update the view before acting. The panel shows accepted registrations in the last 15 minutes, the next slot when that quota is full, and aggregate rejections (rate, capacity, temporary pause) since startup. It does not display source addresses. These figures reset on process restart.

Use **Pause registrations for 15 min** to stop new dynamic registrations during an incident. The temporary pause returns HTTP 503 with `Retry-After` and hides registration from fresh discovery responses. Clients already registered can still authorize and refresh. Use **Resume registrations** to reopen early. Repeating a pause does not extend it. A process restart ends a temporary pause. For a durable restriction, set `MCP_REGISTRATION_ENABLED=false`. The panel cannot override that setting.

Review idle entries before removal. Removal frees a slot and requires the client to register again. It does not reset rate limits. Active consent flows, pending authorization codes, clients with active grants and confirmed or legacy clients cannot be removed here.

Local administrators have access. Cloudron and other OIDC installations require explicit authorization by stable subject ID (`sub`, available as `user.id` in your authenticated `/auth/status` response). A username, email address, development login or bearer token cannot grant this access.

On Cloudron, edit `/app/data/env.sh` and restart. The following example authorizes two operators and pauses new registrations. Leave registration enabled for clients that need automatic discovery and registration.

```sh
export MCP_ADMIN_OIDC_SUBJECTS="subject-one,subject-two"
export MCP_REGISTRATION_ENABLED=false
```

Disabling registration omits `registration_endpoint` from newly served discovery metadata and returns HTTP 403 on new registrations. Cached discovery data may take five minutes to expire. Existing authorization and refresh flows remain available. This is useful for a fixed client population or sustained registration pressure. With registration open, repeated traffic can still temporarily exhaust capacity.

Compose uses the same settings in `.env` without `export`. Helm uses `config.mcpAdminOidcSubjects` and `config.mcpRegistrationEnabled`. The session-only management API provides `GET /api/admin/mcp/registrations` and `DELETE /api/admin/mcp/registrations/{id}`. Deletion returns 409 for an active, confirmed or already removed entry. Use `PUT /api/admin/mcp/registrations/pause` with JSON `{"paused":true}` or `{"paused":false}` for the temporary pause. Both writes require an administrator session and an exact `Origin` matching the configured public URL including scheme and non-default port. Missing or null origins are rejected. Keep `APP_ORIGIN` accurate behind a proxy. Cloudron supplies its own application origin.

## 2. Connect an AI Agent via MCP 2026 (`/mcp`)

Add Kernbox as a Streamable HTTP MCP server in **Antigravity**, **Claude**, **Cursor**, **Rakazo**, or **n8n** (using either a `kbx_...` token below or OAuth 2.1 automatic login):

```json
{
  "mcpServers": {
    "kernbox": {
      "url": "https://kernbox.yourdomain.com/mcp",
      "headers": {
        "Authorization": "Bearer kbx_YOUR_TOKEN"
      }
    }
  }
}
```

### MCP 2026 Protocol Capabilities

- **Streamable HTTP & Version Negotiation**: Negotiates protocol versions **`2026-07-28`**, `2025-11-25`, `2025-06-18`, and `2025-03-26`, returning `MCP-Protocol-Version` and `Mcp-Session-Id` headers on `initialize` (with `DELETE /mcp` session teardown and `OPTIONS` CORS preflight).
- **MCP Tasks (Async Long-Running Tools)**: Pass `params.task` (e.g. `{ "ttl": 300000 }`) when calling long-running tools (`kernbox_build_template`, `kernbox_rebuild_template`, `kernbox_import_oci_image`, `kernbox_setup_ssh`, `kernbox_exec`, `kernbox_create_snapshot`, `kernbox_restore_snapshot`, `kernbox_start_instance`, `kernbox_hibernate_instance`, `kernbox_clone_instance`) to get an immediate task handle, then track or cancel via **`tasks/get`**, **`tasks/list`**, **`tasks/result`**, and **`tasks/cancel`**. Cancellation stops result delivery. Already dispatched work such as an OCI import can continue and counts toward the 50 active tasks per user until it finishes.
- **MCP Elicitation (Confirmation Guard)**: When a client advertises `capabilities.elicitation`, Kernbox prompts for explicit confirmation (`inputRequired`) before executing destructive or public-exposure tools: `kernbox_delete_instance`, `kernbox_delete_template`, `kernbox_restore_snapshot`, and `kernbox_create_domain` with `access: "public"`.
- **MCP Resources & Resource Templates** (`resources/list`, `resources/templates/list`, `resources/read`):
  - `kernbox://instances` — Live JSON inventory of your instances
  - `kernbox://templates` — Owned and shared golden-image templates
  - `kernbox://domains` — Custom alias domain routes and wildcard preview config
  - `kernbox://instances/{instanceId}` — Detailed instance metadata, hibernation state, and runtime stats
  - `kernbox://instances/{instanceId}/ports` — Active listening TCP ports & preview URLs
  - `kernbox://instances/{instanceId}/snapshots` — Live RAM + disk checkpoints
  - `kernbox://instances/{instanceId}/work/{path}` — Read a file from `/work` (up to 512 KiB)
- **MCP Prompts** (`prompts/list`, `prompts/get`):
  - `provision-sandbox` — Spin up an isolated Linux sandbox from a distro or template with `autoHibernate=true` and verify readiness
  - `snapshot-and-experiment` — Capture a `pre-experiment` checkpoint before risky changes with rollback instructions
  - `computer-use-workflow` — Observe `/dev/fb0` via `kernbox_screenshot` and automate GUI actions via `kernbox_desktop_input`
  - `deploy-custom-domain` — Detect listening ports and bind a private or public root-path custom domain

---

## 3. REST API & `curl` Examples

All instance endpoints accept either the full instance ID (`devbox-1a2b3c4d`) or its unique name (`devbox`). Browse the live machine-readable schema at `GET /api/openapi.json`.

### Import a `linux/arm64` OCI Image into a Reusable Template (Zero Docker Daemon)

```bash
curl -s -X POST "https://kernbox.yourdomain.com/api/templates/import-oci" \
  -H "Authorization: Bearer kbx_YOUR_FULL_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"image":"python:3.12-alpine","name":"py312-alpine","diskSizeGiB":4}'
```

### Configure 1-Click Guest OpenSSH & Download `kernbox-ssh`

```bash
# Install loopback-only key-auth OpenSSH inside the VM
curl -s -X POST "https://kernbox.yourdomain.com/api/instances/devbox/ssh/setup" \
  -H "Authorization: Bearer kbx_YOUR_EXEC_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"publicKeys":["ssh-ed25519 AAAA... you@laptop"],"installVsCodeDeps":true,"persistOnBoot":true}'

# Inspect SSH config snippet & CLI download URL
curl -s "https://kernbox.yourdomain.com/api/instances/devbox/ssh/info" \
  -H "Authorization: Bearer kbx_YOUR_TOKEN"

# Download the zero-dependency Node >= 18 CLI directly
curl -fsSL "https://kernbox.yourdomain.com/cli/kernbox-ssh" -o ~/.local/bin/kernbox-ssh && chmod +x ~/.local/bin/kernbox-ssh
```

### Run a Command with Streaming NDJSON, `argv`, & Extra `env`

`POST /api/instances/:id/exec` supports buffered JSON (default) or live **`application/x-ndjson`** streaming (`stream: true` or `Accept: application/x-ndjson`), direct `argv` vectors, and extra `env` variables (merged with Secret Vault values):

```bash
curl -N -s -X POST "https://kernbox.yourdomain.com/api/instances/devbox/exec" \
  -H "Authorization: Bearer kbx_YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"argv":["/bin/sh","-c","uname -a && nproc"],"env":{"APP_ENV":"staging"},"cwd":"/work","autoStart":true,"stream":true}'
```

### Binary `/work` File API (`guest-files`, up to 16 MiB)

Read or write arbitrary binary or text files in `/work` safely (symlink-protected, base64-encoded, up to 16 MiB):

```bash
# List /work (mode=list) or read a file as base64 (mode=read)
curl -s "https://kernbox.yourdomain.com/api/instances/devbox/guest-files?path=artifact.bin&mode=read" \
  -H "Authorization: Bearer kbx_YOUR_TOKEN"

# Write a binary/script file into /work (optional executable: true)
curl -s -X POST "https://kernbox.yourdomain.com/api/instances/devbox/guest-files" \
  -H "Authorization: Bearer kbx_YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"path":"run.sh","content":"IyEvYmluL3NoCmVjaG8gaGkK","executable":true}'
```

### Hibernate & Wake a Server-VM

```bash
# Suspend to live RAM checkpoint (0 B guest RAM, no kwdata.img copy)
curl -s -X POST "https://kernbox.yourdomain.com/api/instances/devbox/hibernate" \
  -H "Authorization: Bearer kbx_YOUR_TOKEN"

# Wake from hibernation (~1 s with processes & /tmp intact)
curl -s -X POST "https://kernbox.yourdomain.com/api/instances/devbox/wake" \
  -H "Authorization: Bearer kbx_YOUR_TOKEN"
```

### Computer-Use Desktop: `/dev/fb0` PNG Screenshot & Virtual `evdev` Actions

```bash
# Capture an 8-bit RGBA PNG screenshot from /dev/fb0
curl -s -X POST "https://kernbox.yourdomain.com/api/instances/desktop-box/screenshot" \
  -H "Authorization: Bearer kbx_YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"autoStart":true}'

# Inject ordered evdev GUI actions (max 24) and return a post-action PNG screenshot
curl -s -X POST "https://kernbox.yourdomain.com/api/instances/desktop-box/display/actions" \
  -H "Authorization: Bearer kbx_YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"actions":[{"type":"pointer","action":"click","x":160,"y":120},{"type":"type","text":"ls -la"},{"type":"key","key":"Enter"}],"observe":true,"settleMs":100}'
```

### Map a Custom Alias Domain & Capture a Live Snapshot

```bash
curl -s -X POST "https://kernbox.yourdomain.com/api/instances/zeronet-tor/domains" \
  -H "Authorization: Bearer kbx_YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"hostname":"zeronet.yourdomain.com","port":43110,"access":"private","preserveHost":false}'

curl -s -X POST "https://kernbox.yourdomain.com/api/instances/devbox/snapshots" \
  -H "Authorization: Bearer kbx_YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"before-deploy"}'
```

---

## 4. Complete MCP Tool Reference (31 Tools)

### Instance Lifecycle, Auto-Hibernate & Disks (8)
| Tool | Scope | What it does |
| --- | --- | --- |
| `kernbox_list_instances` | `read` | List all Linux instances owned by the authenticated user |
| `kernbox_create_instance` | `full` | Create a new VM from a base distro (`alpine`, `debian`, `base`) or a saved/OCI template (supports `desktop`, `desktopBackend` (`fbdev` \| `wayland`), `desktopSize`, `memoryMiB`, `cpus`, `diskSizeGiB`, `swapMode`, `sharedMount`, `allowGuestShare`, `autoHibernate`, `idleTimeoutMinutes`, `wakeOnRequest`, `keepAlive`, `autoStartOnBoot`, `startupCommand`, `autoStart`) |
| `kernbox_clone_instance` | `full` | Clone an existing VM's OS overlay (and optionally `/work`) into a new isolated box without copying secrets |
| `kernbox_resize_disk` | `full` | Grow a stopped Server-VM's sparse `ext4` OS disk (`kwdata.img`) in-place without data loss |
| `kernbox_start_instance` | `exec` | Boot a stopped instance or seamlessly wake a hibernated instance from its RAM checkpoint (supports `cold: true` to force a cold boot) |
| `kernbox_hibernate_instance` | `exec` | Suspend a running Server-VM to a live RAM checkpoint (0 B guest RAM, no `kwdata.img` copy) for ~1 s scale-from-zero wake |
| `kernbox_stop_instance` | `exec` | Cleanly power off a running instance (or discard a hibernation checkpoint), persisting OS overlay & `/work` |
| `kernbox_delete_instance` | `full` | Permanently stop and delete an instance (guarded by MCP Elicitation when supported) |

### Command Execution, Remote-SSH & `/work` Files (5)
| Tool | Scope | What it does |
| --- | --- | --- |
| `kernbox_exec` | `exec` | Execute a shell command inside a VM (`stdout`, `stderr`, `exitCode`; auto-starts/wakes VMs, `timeoutMs` up to 300s) |
| `kernbox_setup_ssh` | `exec` | Install and configure key-only loopback `sshd` + authorized public keys + VS Code/Cursor helper deps inside a VM and return ready-to-use `~/.ssh/config` & `kernbox-ssh` commands (supports MCP Tasks) |
| `kernbox_list_files` | `read` | List files and folders inside `/work` |
| `kernbox_read_file` | `read` | Read a UTF-8 file from `/work` (up to 512 KiB) |
| `kernbox_write_file` | `exec` | Create or overwrite a UTF-8 file in `/work` |

### Computer-Use Desktop (`/dev/fb0` & `evdev`) (2)
| Tool | Scope | What it does |
| --- | --- | --- |
| `kernbox_screenshot` | `read` | Capture a PNG screenshot of a desktop-enabled Server-VM's `/dev/fb0` framebuffer (`image/png` block + `{ instanceId, width, height }`) |
| `kernbox_desktop_input` | `exec` | Execute up to 24 ordered virtual `evdev` GUI actions (`pointer`, `key`, `type`, `scroll`, `wait`) and optionally capture a post-action PNG screenshot (`observe: true`, `settleMs`) |

### Ports, Custom Domains & Public Shares (5)
| Tool | Scope | What it does |
| --- | --- | --- |
| `kernbox_list_ports` | `read` | Detect listening TCP ports via `/proc/net/tcp` and return their preview & wildcard URLs |
| `kernbox_list_domains` | `read` | List custom domain routes plus detected alias domains and `previewWildcardDomain` |
| `kernbox_create_domain` | `exec` | Map an alias domain to a guest TCP port at root `/` (private or public, optional `preserveHost`; public routes guarded by MCP Elicitation) |
| `kernbox_delete_domain` | `exec` | Remove a custom domain route and immediately disconnect live WebSocket tunnels |
| `kernbox_create_share` | `exec` | Publish a guest port via an unguessable public `/share/<token>/` link with optional TTL |

### Live VM Snapshots (4)
| Tool | Scope | What it does |
| --- | --- | --- |
| `kernbox_list_snapshots` | `read` | List saved live RAM + disk checkpoints for an instance |
| `kernbox_create_snapshot` | `exec` | Capture a live RAM + `ext4` disk checkpoint (optional `stopAfter`) |
| `kernbox_restore_snapshot` | `exec` | Roll back and resume a Server-VM to a saved checkpoint (guarded by MCP Elicitation) |
| `kernbox_delete_snapshot` | `exec` | Delete a saved checkpoint to reclaim disk space |

### Reusable Templates, Blueprint Builder & OCI Import (6)
| Tool | Scope | What it does |
| --- | --- | --- |
| `kernbox_list_templates` | `read` | List owned and shared custom VM templates |
| `kernbox_save_template` | `full` | Save an existing instance as a reusable golden image (zero secrets copied) |
| `kernbox_build_template` | `full` | Build a brand-new golden image from a declarative shell `recipe` inside an ephemeral build VM (supports MCP Tasks) |
| `kernbox_rebuild_template` | `full` | Rebuild an owned recipe-based template from scratch (with optional updated recipe/defaults; supports MCP Tasks) |
| `kernbox_import_oci_image` | `full` | Pull and import any `linux/arm64` OCI/Docker image (Docker Hub, GHCR, Quay, MCR, GCR, or private registry) into a reusable template with zero Docker daemon (supports MCP Tasks) |
| `kernbox_open_repo` | `full` | Clone HTTPS Git or `github:owner/repo` into `/work`. Image import and repository setup both require opt-in. |
| `kernbox_delete_template` | `full` | Delete an owned custom template (guarded by MCP Elicitation) |
