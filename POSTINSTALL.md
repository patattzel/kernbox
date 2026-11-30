### Welcome to Kernbox

1. Open the app URL and sign in with your **Cloudron account** (OpenID Connect is pre-configured automatically).
2. Click **+ New** in the sidebar to create your first Alpine, Debian, or BusyBox playground — choose **☁️ Server** (always-on, MCP, `/exec`, NetBird) or **💻 Browser** (runs locally on your own device CPU/RAM with 0% server load & `/work` sync), and optionally enable **🖥️ Graphical Desktop (`/dev/fb0`)**.
3. On mobile (iOS Safari / Android Chrome), use **Add to Home Screen** / **Install App** for the full-screen Termius-style PWA experience.
4. Open **Settings** on any instance to toggle **Keep running**, **Auto-start after restart**, configure a **Startup Command** (`sh /work/boot.sh` / Gitea Runner), view its **Private Mesh DNS** (`<name>.kernbox.local` for internal VM-to-VM networking), or enable **Tailscale / Headscale** or **NetBird** Mesh VPN.
5. Open **🔌 API / MCP** in the sidebar footer to create scoped Personal Access Tokens (`kbx_...`) for `POST /api/instances/:id/exec`, n8n, iOS Shortcuts, or connecting AI agents via `/mcp`.
6. Files saved inside `/work` inside any VM are mounted directly to `/app/data` on Cloudron and included in your Cloudron backups.

### Tuning Quotas & Limits

You can customize per-user quotas, guest RAM/CPU limits, idle auto-stop timeouts, upload/import limits, and private network rules by editing `/app/data/env.sh` via the Cloudron File Manager and restarting the app.
