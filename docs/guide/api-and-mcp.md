# REST API, OpenAPI 3.1 & MCP Server (25 Tools)

Kernbox isn't just a browser UI — it ships with a complete **OpenAPI 3.1 REST API** and a built-in **Model Context Protocol (MCP)** endpoint at `/mcp` with **25 tools**, so you can wire your self-hosted Linux sandboxes directly into **Claude Desktop**, **Cursor**, **Antigravity**, **n8n**, or **iOS Shortcuts**.

---

## 1. Create a Scoped Personal Access Token (`kbx_...`)

1. Open **🔌 API & MCP** in the sidebar footer (or **`⋯ → API Tokens & MCP`** on mobile).
2. Enter a name (e.g. `claude-desktop-mcp`), choose a scope and expiry, and click **`+ Generate API Token`**:
   - **`read`** — List/inspect instances, snapshots, templates, ports, custom domains, and read/export `/work` files.
   - **`exec`** — Everything in `read`, plus start/stop VMs, run `POST /exec`, write `/work` files, manage snapshots, create `/share/` links, and bind/delete custom domains.
   - **`full`** — Full lifecycle control: create/clone/resize/delete instances and build/rebuild/delete custom templates.

![REST API & MCP Access modal](../screenshot-mcp.png)
<p class="kb-caption">Generating scoped kbx_... Personal Access Tokens and viewing the live OpenAPI 3.1 schema.</p>

::: info Token Safety
Tokens are stored **SHA-256 hashed** and shown only once on creation. Even a `full`-scope token can **never** read or edit Secret Vault values or create additional tokens.
:::

---

## 2. Connect an AI Agent via MCP (`/mcp`)

Add Kernbox as a Streamable HTTP MCP server in **Antigravity**, **Claude**, **Cursor**, or **n8n**:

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

### Example Prompt You Can Give Your AI Agent

> *"Create a new Alpine box named `audit-lab` from my `agent-base-alpine` template, write a Python script in `/work/check.py`, run it, take a snapshot called `clean-baseline`, start an HTTP preview on port 8080, and give me a 24-hour share link."*

Your agent can run that entire workflow autonomously inside an isolated sandbox — and your laptop stays completely untouched.

---

## 3. Quick REST API & `curl` Examples

All instance endpoints accept either the full instance ID (`devbox-1a2b3c4d`) or its unique name (`devbox`). Browse the live machine-readable schema at `GET /api/openapi.json`.

### Run a Command (Auto-Starting the VM If Stopped)

```bash
curl -s -X POST "https://kernbox.yourdomain.com/api/instances/devbox/exec" \
  -H "Authorization: Bearer kbx_YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"command":"uname -a && nproc","shell":true,"cwd":"/work","autoStart":true}'
```

### Map a Custom Alias Domain to a Guest Port

```bash
curl -s -X POST "https://kernbox.yourdomain.com/api/instances/zeronet-tor/domains" \
  -H "Authorization: Bearer kbx_YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"hostname":"zeronet.yourdomain.com","port":43110,"access":"private","preserveHost":false}'
```

### Capture a Live Snapshot Before a Deploy

```bash
curl -s -X POST "https://kernbox.yourdomain.com/api/instances/devbox/snapshots" \
  -H "Authorization: Bearer kbx_YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"before-deploy"}'
```

---

## 4. Complete MCP Tool Reference (25 Tools)

### Instance Lifecycle & Disks
| Tool | Scope | What it does |
| --- | --- | --- |
| `kernbox_list_instances` | `read` | List all Linux instances owned by the authenticated user |
| `kernbox_create_instance` | `full` | Create a new VM from a base distro (`alpine`, `debian`, `base`) or a saved custom template (supports `memoryMiB`, `cpus`, `diskSizeGiB`, `swapMode`, `sharedMount`, `startupCommand`, `autoStart`) |
| `kernbox_clone_instance` | `full` | Clone an existing VM's OS overlay (and optionally `/work`) into a new isolated box without copying secrets |
| `kernbox_resize_disk` | `full` | Grow a stopped Server-VM's sparse `ext4` OS disk (`kwdata.img`) in-place without data loss |
| `kernbox_start_instance` | `exec` | Boot a stopped instance |
| `kernbox_stop_instance` | `exec` | Cleanly power off a running instance (persisting OS overlay & `/work`) |
| `kernbox_delete_instance` | `full` | Permanently stop and delete an instance |

### Command Execution & `/work` Files
| Tool | Scope | What it does |
| --- | --- | --- |
| `kernbox_exec` | `exec` | Execute a shell command inside a VM (`stdout`, `stderr`, `exitCode`; supports `autoStart` and `timeoutMs` up to 300s) |
| `kernbox_list_files` | `read` | List files and folders inside `/work` |
| `kernbox_read_file` | `read` | Read a UTF-8 file from `/work` (up to 512 KiB) |
| `kernbox_write_file` | `exec` | Create or overwrite a UTF-8 file in `/work` |

### Ports, Custom Domains & Public Shares
| Tool | Scope | What it does |
| --- | --- | --- |
| `kernbox_list_ports` | `read` | Detect listening TCP ports via `/proc/net/tcp` and return their preview & wildcard URLs |
| `kernbox_list_domains` | `read` | List custom domain routes plus detected `cloudronAliasDomains` and `previewWildcardDomain` |
| `kernbox_create_domain` | `exec` | Map a Cloudron alias domain to a guest TCP port at root `/` (private or public, optional `preserveHost`) |
| `kernbox_delete_domain` | `exec` | Remove a custom domain route and immediately disconnect live WebSocket tunnels |
| `kernbox_create_share` | `exec` | Publish a guest port via an unguessable public `/share/<token>/` link with optional TTL |

### Live VM Snapshots
| Tool | Scope | What it does |
| --- | --- | --- |
| `kernbox_list_snapshots` | `read` | List saved live RAM + disk checkpoints for an instance |
| `kernbox_create_snapshot` | `exec` | Capture a live RAM + `ext4` disk checkpoint (optional `stopAfter`) |
| `kernbox_restore_snapshot` | `exec` | Roll back and resume a Server-VM to a saved checkpoint |
| `kernbox_delete_snapshot` | `exec` | Delete a saved checkpoint to reclaim disk space |

### Reusable Templates & Blueprint Builder
| Tool | Scope | What it does |
| --- | --- | --- |
| `kernbox_list_templates` | `read` | List owned and Cloudron-shared custom VM templates |
| `kernbox_save_template` | `full` | Save an existing instance as a reusable golden image (zero secrets copied) |
| `kernbox_build_template` | `full` | Build a brand-new golden image from a declarative shell `recipe` inside an ephemeral build VM |
| `kernbox_rebuild_template` | `full` | Rebuild an owned recipe-based template from scratch (with optional updated recipe/defaults) |
| `kernbox_delete_template` | `full` | Delete an owned custom template |
