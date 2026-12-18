# In-Guest `kernbox` CLI, Live Snapshots & Backups

Every running Server-Compute VM ships with two built-in host-bridged commands right on `PATH` (in `/run/kw/bin`): **`kernbox`** and **`kernbox-compat`**. They let scripts, dev servers, and AI agents inside a VM talk safely back to Kernbox without ever needing an API token inside the guest.

---

## Using the Built-In `kernbox` CLI Inside Your VM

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

---

## Portable `.kernbox.tar.gz` Archives (Export & Import)

Want to move a Linux playground to another Cloudron server, share a pre-configured lab with a colleague, or archive an old project offline?

- **Export**: Click **⋯ → ⬇ Export Archive** (downloads `<name>.kernbox.tar.gz` containing the sparse OS overlay + `/work` + safe VM settings).
- **Import**: Click **`⬆ Import`** in the sidebar header and upload any `.kernbox.tar.gz` archive (max size controlled by `MAX_IMPORT_MB`, default `500 MiB`).
- **Privacy guaranteed**: Secret Vault values, Tailscale/Headscale keys, and NetBird credentials are **never** included in exported archives.
