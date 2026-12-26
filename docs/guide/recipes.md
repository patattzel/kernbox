# Recipes & Real-World Examples

Seven concrete setups you can follow start-to-finish in a few minutes — from running ZeroNetX over Tor and importing Docker/OCI images for VS Code Remote-SSH to building a private two-VM lab or running an AI Computer-Use desktop with Scale-to-Zero Auto-Hibernate.

---

## Recipe 1: ZeroNetX + Tor on Its Own Cloudron Domain

**Goal:** Run a persistent ZeroNetX + Tor node accessible at `https://zeronet.yourdomain.com/` (protected by your Cloudron login, no `CSP: sandbox` issues, with built-in plugins & self-updates working).

1. **In Cloudron:** Go to **Kernbox → Location → Aliases** and add `zeronet.yourdomain.com`.
2. **In Kernbox:** Open **📦 Templates & Blueprints**, click the **`🧅 ZeroNetX + Tor (Debian)`** preset, and click **Build Template** *(~5–8 min first time on Debian 13; if you already have an older `zeronetx-tor` template, click **↻ Update Preset** to upgrade it in place)*.
3. **Create the VM:** Click **`+ New` → 📦 Custom Templates → `zeronetx-tor`**. Set RAM to `1024 MiB`, enable **Keep running** and **Auto-start after restart**, and start it.
4. **Bind the domain:** Click **`🌐 Domains & Preview`** in the topbar. `:43110 · ZeroNetX UI` is auto-selected (only `:43110` needs to be bound — HTTP & WebSockets share it, while Tor's `9052`/`9053` and P2P `15441` stay internal). Click **`+ zeronet.yourdomain.com`**, leave **Private (Owner only)** selected and **Preserve Host** unchecked, and click **`Bind :43110`**.
5. **Open it:** Click **`Open ↗`** *(on first cold boot, wait ~15–20s and reload once while Tor and ZeroName finish syncing)*. The full writable ZeroNetX install (`src/`, `plugins/`, `data/`, `zeronet.conf`, `start.sh`) lives in `/home/user/ZeroNetX` and Tor keys in `/home/user/tor-data` (both on the persistent `ext4` overlay backed up by Cloudron), with readable logs in `/work/zeronet-log`. You can switch Tor to **Always** anytime in ZeroNetX's **CONFIG** page.

---

## Recipe 2: Private Two-VM Lab (`api` Talking to `db.kernbox.local`)

**Goal:** Run a Redis or PostgreSQL database in one VM and a Python/Node web app in a second VM, talking privately over Kernbox's per-user mesh with zero public ports.

1. **Create VM 1 (`cache`):** Alpine Linux, `512 MiB` RAM. Start it and install Redis:
   ```sh
   apk add --no-cache redis
   redis-server --bind 0.0.0.0 --protected-mode no
   ```
2. **Create VM 2 (`webapp`):** Alpine Linux, `512 MiB` RAM. Start it and verify mesh discovery:
   ```sh
   kernbox peers
   # STATUS    COMPUTE  NAME    MESH HOSTNAME
   # running   server   cache   cache.kernbox.local
   # running   server   webapp  webapp.kernbox.local
   ```
3. **Connect from `webapp` to `cache`:**
   ```sh
   apk add --no-cache redis
   redis-cli -h cache.kernbox.local ping
   # PONG
   ```

No firewall rules, no IP chasing, and completely invisible to every other user on the server.

---

## Recipe 3: Give Claude / Cursor a Safe Sandbox with Snapshot Rollback

**Goal:** Let an AI assistant clone a repo, edit files, and run tests in a real Linux environment — without giving it access to your laptop or production keys.

1. **Build a template once:** Open **📦 Templates & Blueprints** → click **🤖 Agent Toolkit (Alpine)** → **Build Template**.
2. **Store secrets safely:** Open **🔑 Secrets** and add `GITHUB_TOKEN` (injected into RAM only at `$GITHUB_TOKEN` and `/run/kernbox/secrets/GITHUB_TOKEN`).
3. **Connect via MCP 2026:** Either connect with **OAuth 2.1** directly to `https://kernbox.yourdomain.com/mcp`, or open **🔌 API & MCP**, generate an `exec` (or `full`) token `kbx_...`, and paste the MCP config into Claude Desktop / Cursor / Antigravity:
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
4. **Prompt your agent:**
   > *"Create an instance `pr-review` from `agent-base-alpine` with `autoHibernate=true`, clone my repo into `/work/repo`, take a snapshot named `clean-clone`, run the test suite, and report any failures."*
5. **Tighten outbound access (optional):** Open **⋯ → ⚙ Settings → 🛡️ Outbound Domain Egress Policy** and switch to **Allowlist** (`github.com`, `api.github.com`, `registry.npmjs.org`) so the sandbox can't exfiltrate data elsewhere.

---

## Recipe 4: Always-On Gitea Actions Runner or Cron Worker

**Goal:** Keep a tiny Alpine box running 24/7 inside Cloudron or Docker to execute scheduled scripts or CI jobs.

1. Create an Alpine Server-VM with `1024 MiB` RAM and `8 GiB` sparse OS disk.
2. Put your worker script in `/work/boot.sh` (using the inline `/work` editor — `Ctrl/Cmd+S` to save):
   ```sh
   #!/bin/sh
   set -eu
   while true; do
     python3 /work/sync_job.py && kernbox notify --success "Sync finished"
     sleep 3600
   done
   ```
3. Open **⋯ → ⚙ Settings**, enable **Keep running (`∞`)** and **Auto-start after restart (`↻`)**, and set **Startup Command** to `sh /work/boot.sh` (or pick the built-in **Gitea Runner** preset).
4. Restart the VM — your job now runs in a dedicated `⚡ Startup` tab and automatically comes back up after server reboots or backups.

---

## Recipe 5: Zero-Load Linux Desktop & Microcontroller Flasher in Your Browser

**Goal:** Run a graphical Linux desktop or talk to an ESP32/Arduino over USB Serial without using *any* CPU or RAM on your server.

1. Click **`+ New`**, choose **Debian 13**, switch **Compute Runtime** to **`💻 Browser`**, enable **🖥️ Graphical Desktop** (pick **`🪟 Wayland (wland)`** for native multi-window apps or **`🖥️ Framebuffer (/dev/fb0)`** for Xorg), and toggle **🔌 Web Serial** (in Chromium-based browsers over HTTPS).
2. Boot the VM — 100% of CPU and RAM now runs locally inside your browser tab at 60 FPS.
3. Switch to the **🖥️ Desktop** tab to launch native Wayland apps (`wland foot`) or use the 1-click **Xorg + Openbox + `tint2`** installer.
4. Click **`🔌 HW`** in the topbar to attach a USB serial device (`/dev/ttyACM0`) directly into your browser Linux VM.
5. Click **`⇅ Sync`** anytime to push your `/work` files back up to your server, or capture a **📸 Local Checkpoint** in OPFS/IndexedDB before closing the tab.

---

## Recipe 6: AI Computer-Use Desktop & Rakazo Sandbox with Auto-Hibernate

**Goal:** Give an AI agent (such as **Rakazo**, Claude, Cursor, or Antigravity) a ready-to-use Xorg GUI desktop that sleeps at **0 B RAM** when idle and wakes in ~1 second whenever a Computer-Use task starts.

1. **Build the preset:** Open **📦 Templates & Blueprints**, click **`🖥️ Computer-Use Desktop (Debian)`** (or **`🚀 Rakazo Agent Sandbox (Alpine)`** / **`(Debian)`** for headless CLI workloads), and click **Build Template**.
2. **Create a scale-to-zero desktop instance:**
   - Click **`+ New` → 📦 Custom Templates → `computer-use-desktop`**.
   - Keep **☁️ Server** selected (`1024 MiB` RAM, `desktop: true`, `desktopBackend: "fbdev"`, startup command `/usr/local/bin/start-computer-use-desktop`).
   - Enable **Auto-Hibernate on idle** and **Wake automatically on HTTP / WebSocket / MCP traffic** (`wakeOnRequest: true`).
3. **Optional — allow sibling app reachability:** If Rakazo or another internal orchestrator runs on the same Cloudron/Docker host, add its hostname to `ALLOWED_PRIVATE_HOSTS` in `/app/data/env.sh` or `.env` (keeping `ALLOW_PRIVATE_NETWORK=false` and cloud metadata blocked).
4. **Drive the desktop via MCP or REST:**
   - Use the built-in **`computer-use-workflow`** MCP prompt — or call **`kernbox_screenshot`** (`POST /api/instances/:id/screenshot`) to read `/dev/fb0` as PNG and **`kernbox_desktop_input`** (`POST /api/instances/:id/display/actions` with `observe: true`) to click, type, scroll, and send key chords over Linux `evdev`.
   - Upload or retrieve binary artifacts up to 16 MiB via `GET` / `POST /api/instances/:id/guest-files` and stream command logs with `POST /api/instances/:id/exec` (`stream: true`).
5. **Zero idle cost:** When your agent finishes (or when you click **`💤 Hibernate`** / call `kernbox_hibernate_instance`), Xorg and all open windows freeze into a RAM checkpoint at **0 B guest RAM** and wake intact on the very next request.

---

## Recipe 7: Import Any `linux/arm64` OCI Image & Code in VS Code / Cursor Remote-SSH

**Goal:** Pull an official container image (like `node:22-slim` or `python:3.12-alpine`) with zero Docker daemon and open `/work` straight inside local **VS Code** or **Cursor Remote-SSH** — waking automatically from hibernation when you connect.

1. **Import the OCI image:** Open **📦 Templates & Blueprints → 🐳 Import OCI Image (`linux/arm64`)**, enter `node:22-slim` (or `python:3.12-alpine`, or a private `ghcr.io/...` image with credentials), and click **Import** — Kernbox verifies SHA-256 digests and packs an unprivileged sparse `ext4` template automatically.
2. **Launch a scale-to-zero VM:** Click **`🚀 Use`** on the imported template, name it `devbox`, enable **Auto-Hibernate on idle** + **Wake-on-Request**, and boot it.
3. **One-click guest OpenSSH setup:** Click **`💻 SSH`** in the topbar, paste your local `~/.ssh/id_ed25519.pub`, leave **VS Code / Cursor helper deps** and **Persist on boot** checked, and click **Enable SSH** (key-only `sshd` starts on loopback `:22`).
4. **Install `kernbox-ssh` & add SSH config on your laptop:**
   ```bash
   mkdir -p ~/.local/bin
   curl -fsSL https://kernbox.yourdomain.com/cli/kernbox-ssh -o ~/.local/bin/kernbox-ssh
   chmod +x ~/.local/bin/kernbox-ssh
   printf '%s\n' 'kbx_YOUR_EXEC_TOKEN' > ~/.kernbox-token && chmod 600 ~/.kernbox-token

   ~/.local/bin/kernbox-ssh config \
     --url https://kernbox.yourdomain.com \
     --token-file ~/.kernbox-token \
     devbox >> ~/.ssh/config
   ```
5. **Connect in VS Code or Cursor:** Open Command Palette → **Remote-SSH: Connect to Host…** → select **`kernbox-devbox`** and open `/work`. Even if `devbox` hibernated overnight (0 B RAM), `--auto-start` wakes it transparently in ~1 second!
