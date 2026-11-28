### Welcome to Kernbox

1. Open the app URL and sign in with your **Cloudron account** (OpenID Connect is pre-configured automatically).
2. Click **+ New** in the sidebar to create your first Alpine, Debian, or BusyBox Linux playground.
3. Files saved inside `/work` inside any VM are mounted directly to `/app/data` on Cloudron and included in your Cloudron backups.

### Tuning Quotas & Limits

You can customize per-user quotas, guest RAM limits, idle auto-stop timeouts, and private network rules by editing `/app/data/env.sh` via the Cloudron File Manager and restarting the app.
