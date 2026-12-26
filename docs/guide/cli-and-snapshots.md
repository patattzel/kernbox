# SSH Remote IDE (`kernbox-ssh`), Guest CLI & Snapshots

Kernbox lets you connect **VS Code Remote-SSH**, **Cursor Remote-SSH**, and standard `ssh` / TCP port forwarding directly to any Server-Compute VM over HTTPS WebSockets — and also ships two host-bridged commands inside every running VM (**`kernbox`** and **`kernbox-compat`**).

---

## 💻 SSH-over-WebSocket (`kernbox-ssh`) for VS Code & Cursor Remote-SSH

Connect your local IDE directly to any Kernbox VM over your existing Cloudron or Docker HTTPS endpoint — **no open SSH port (`:22`) on the internet, no VPN required, and hibernated VMs wake transparently on connect!**

### 1. One-Click Guest OpenSSH Setup
Click **`💻 SSH`** in the topbar of any Server-Compute VM (or call `POST /api/instances/:id/ssh/setup`, inspect via `GET /api/instances/:id/ssh/info`, or invoke the **`kernbox_setup_ssh`** MCP tool):

- Paste one or more SSH public keys (e.g. `~/.ssh/id_ed25519.pub`).
- Kernbox installs `openssh-server` (plus VS Code/Cursor Remote-SSH helper deps like `bash`, `curl`, `tar`, `libstdc++`/`gcompat`), enforces **key-only authentication** (`PasswordAuthentication no`), writes `~/.ssh/authorized_keys`, persists SSH host keys on `kwdata.img`, optionally persists boot startup via `/usr/local/bin/kernbox-sshd-ensure`, and starts loopback-only `sshd` on port `22`.

![SSH setup with public key input, guest user, loopback port and connection instructions](../screenshot-ssh.png)
<p class="kb-caption">Open SSH from the top bar or the mobile actions menu. After setup, expand Connection instructions for the CLI and editor commands.</p>

### 2. Install the Zero-Dependency `kernbox-ssh` CLI (Node >= 18)
Download `bin/kernbox-ssh.mjs` directly from your Kernbox server — **no `npm install` needed** (uses only Node.js built-ins):

```bash
mkdir -p ~/.local/bin
curl -fsSL https://kernbox.yourdomain.com/cli/kernbox-ssh -o ~/.local/bin/kernbox-ssh
chmod +x ~/.local/bin/kernbox-ssh

# Save a PAT with 'exec' (or 'full') scope — read-only tokens are rejected with 403
printf '%s\n' 'kbx_YOUR_EXEC_TOKEN' > ~/.kernbox-token
chmod 600 ~/.kernbox-token
```

### 3. Generate `~/.ssh/config` & Connect in VS Code / Cursor

```bash
# Print a ready-to-paste ~/.ssh/config entry (with --auto-start wake support)
~/.local/bin/kernbox-ssh config \
  --url https://kernbox.yourdomain.com \
  --token-file ~/.kernbox-token \
  devbox >> ~/.ssh/config

# Connect via terminal or open "kernbox-devbox" in VS Code / Cursor Remote-SSH!
ssh kernbox-devbox
```

### `kernbox-ssh` Subcommands

| Subcommand | What it does |
| --- | --- |
| `kernbox-ssh config --url <url> [--token-file ~/.kernbox-token] [--user user] [--port 22] <instance>` | Prints a ready-to-paste `Host kernbox-<slug>` block for `~/.ssh/config` (VS Code / Cursor Remote-SSH) |
| `kernbox-ssh proxy --url <url> [--token <kbx_...> \| --token-file <path>] [--port 22] [--auto-start] <instance>` | Bridges stdin/stdout as an SSH `ProxyCommand` over `WS /ws/instances/:idOrName/tcp/:port` (sends `Authorization: Bearer` strictly in the HTTP Upgrade header, never in URLs) |
| `kernbox-ssh forward --url <url> [--token-file <path>] [--auto-start] <instance> <localPort>:<guestPort>` | Forwards any local TCP port (e.g. `5432:5432` or `3000:3000`) directly to a guest loopback port over WebSocket |

::: tip Works seamlessly with Auto-Hibernate
Passing `--auto-start` (included automatically by `kernbox-ssh config`) wakes a **hibernated** VM transparently in ~1 second when you open a project in VS Code or Cursor Remote-SSH — so your dev boxes consume **0 B RAM** between coding sessions.
:::

---

## Using the Built-In `kernbox` CLI Inside Your VM

Every running Server-Compute VM ships with two built-in host-bridged commands right on `PATH` (in `/run/kw/bin`): **`kernbox`** and **`kernbox-compat`**. They let scripts, dev servers, and AI agents inside a VM talk safely back to Kernbox without ever needing an API token inside the guest.

Open a terminal inside any Server-VM and run `kernbox help`:

```text
Usage:
  kernbox info                           Show instance identity, mesh host, mounts & limits
  kernbox peers                          List your other Kernbox instances on the private mesh
  kernbox ports                          List active listening TCP ports and preview paths
  kernbox snapshot [list]                List live RAM+disk snapshots of this instance
  kernbox snapshot create [name]         Capture a live RAM+disk checkpoint right now
  kernbox share <port> [ttl-hours]       Publish 127.0.0.1:<port> via a public /share/ link
  kernbox notify [--success|--error] <msg>
                                         Send a live toast notification to your Kernbox Web UI
```

### Practical Everyday Examples

```sh
# 1. Inspect your VM's mesh hostname, mounts, and egress policy
kernbox info

# 2. See which of your other VMs are running on *.kernbox.local
kernbox peers

# 3. Check which TCP ports your dev servers are listening on
kernbox ports

# 4. Run a long build and pop a toast in your browser tab when it finishes
npm run build && kernbox notify --success "Build complete in /work/dist!" \
  || kernbox notify --error "Build failed — check terminal"

# 5. Checkpoint your VM right before running a risky database migration
kernbox snapshot create before-migration

# 6. Publish port 8080 via a 24-hour public link (opt-in per VM in Settings)
kernbox share 8080 24
```

::: warning Opt-in for `kernbox share`
By default, `kernbox share` is disabled (`allowGuestShare: false`) so untrusted code inside a VM cannot publish public links on its own. Enable **Allow in-guest `kernbox share`** in **Instance Settings** (takes effect immediately, no restart required) whenever you want an instance to publish links from inside the shell.
:::

### Fixing ARMv8.3 Binaries (`kernbox-compat`)

`unkernel` emulates an ARMv8.0 (`aarch64`) CPU. Some newer precompiled Linux `arm64` binaries (such as `uv` or Rust/Go tools built with `-mcpu=neoverse-n1`) emit ARMv8.3 `LDAPR` instructions that cause `SIGILL`. Run `kernbox-compat` once on the binary to safely rewrite `LDAPR` → `LDAR` in-place:

```sh
kernbox-compat /usr/local/bin/uv
```

---

## Live VM Snapshots & Instant Rollback

Snapshots capture the **complete running state** of a VM — both its live RAM (`vm.snap.gz`, gzip-compressed ~65–80% smaller on disk) and a sparse copy of its `ext4` OS disk (`kwdata.img`).

- **Server-VMs**: Click **⋯ → 📸 Snapshots** (or the **`📸 N`** chip in the topbar), give your checkpoint a name like `before-refactor`, and optionally check **Suspend VM after capture**.
- **Rollback in ~1–2 seconds**: Click **Restore** to jump straight back to that exact RAM & filesystem state.
  - Because shell tabs and startup tabs are spawned with `detachable: true`, your running terminal sessions re-attach automatically with scrollback replay!
  - Your deterministic MAC address, `/work` mount, `/shared` mount, and RAM-only `/run/kernbox/secrets` stay cleanly wired up.
- **Browser-VMs**: Capture and restore **Local Checkpoints** stored directly in your browser's OPFS / IndexedDB right from the same **📸 Local Checkpoint** modal.

::: tip Great for AI agents & risky upgrades
Before letting an agent refactor a service or running `apt-get dist-upgrade`, take a snapshot (`kernbox snapshot create pre-upgrade`). If anything goes sideways, restore in one click.
:::

### Live Snapshots vs. Auto-Hibernate (`💤 Hibernate` / `⚡ Wake`)

Both features use `unkernel` live RAM checkpoints, but they serve different goals:

| Feature | 📸 Live Snapshots | 💤 Auto-Hibernate (Scale-to-Zero) |
| --- | --- | --- |
| Purpose | Point-in-time rollback & branching before risky edits | Release **100% of guest RAM (0 B)** while idle and wake in ~1 s |
| Duplicates `kwdata.img`? | Yes (sparse copy so OS disk can roll back too) | **No** — drops clean page caches and stops the VM atomically without copying `kwdata.img` |
| Automatic Wake-on-Request | Manual restore only | **Yes** — wakes seamlessly (single-flight coalesced) on custom domains, `/preview/`, `/share/`, MCP/REST, terminal/display WS, and mesh peer traffic |
| Controls | **⋯ → 📸 Snapshots**, `kernbox snapshot`, `kernbox_create_snapshot` | **`💤 Hibernate`** / **`⚡ Wake`** UI buttons, `POST /api/instances/:id/hibernate` & `/wake`, `kernbox_hibernate_instance`, plus per-VM `autoHibernate`, `idleTimeoutMinutes`, and `wakeOnRequest` |

Stopping a hibernated VM (or choosing **⋯ → `↻ Cold Boot (discard RAM)`**) cleanly discards the RAM checkpoint while keeping `kwdata.img` and `/work` intact.

---

## Portable `.kernbox.tar.gz` Archives (Export & Import)

Want to move a Linux playground to another Cloudron or Docker server, share a pre-configured lab with a colleague, or archive an old project offline?

- **Export**: Click **⋯ → ⬇ Export Archive** (downloads `<name>.kernbox.tar.gz` containing the sparse OS overlay + `/work` + safe VM settings).
- **Import**: Click **`⬆ Import`** in the sidebar header and upload any `.kernbox.tar.gz` archive (max size controlled by `MAX_IMPORT_MB`, default `500 MiB`).
- **Privacy guaranteed**: Secret Vault values, Tailscale/Headscale keys, and NetBird credentials are **never** included in exported archives.
