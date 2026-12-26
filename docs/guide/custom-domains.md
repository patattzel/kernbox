<script setup>
import domainsVideo from '../showcase-domains.mp4'
import posterDomains from '../screenshot-domains.png'
</script>

# Custom Domains, Wildcard Subdomains & Port Previews

Kernbox gives you **four ways** to open web apps running on `127.0.0.1:<port>` inside a Server-Compute VM — from quick sandboxed previews to dedicated Cloudron alias domains at root `/`.

## Which Preview Mode Should I Use?

| Mode | URL | Path & Isolation | Best for |
| --- | --- | --- | --- |
| **Custom Alias Domain** *(v0.17.0)* | `https://zeronet.example.com/` | Root `/` · own origin (no sandbox) | ZeroNetX + Tor, Grafana, code-server, JupyterLab, Next.js |
| **Wildcard Subdomain** *(v0.17.0)* | `https://<port>-<id>.apps.example.com/` | Root `/` · own origin (no sandbox) | Instant private root-path previews for *any* port without manual setup |
| **Private Subpath Preview** | `/preview/<id>/<port>/` | Subpath · strict `CSP: sandbox` | Zero-setup previews of static sites, APIs, Vite, OpenTerminal |
| **Public Share Link** | `/share/<token>/` | Subpath · strict `CSP: sandbox` | Sharing a demo outside Cloudron (revocable, optional expiry) |

All four modes tunnel **both HTTP and WebSockets** over vsock directly into `127.0.0.1:<port>` inside your VM.

---

## Setting Up Custom Alias Domains on Cloudron

Because Kernbox enables `"multiDomain": true` in `CloudronManifest.json`, Cloudron handles TLS certificates, DNS, and reverse proxying automatically:

1. Open your **Cloudron Dashboard → Kernbox → Location → Aliases**.
2. Add either:
   - **Specific alias domains** — e.g. `zeronet.yourdomain.com`, `grafana.yourdomain.com`
   - **A wildcard alias** — e.g. `*.apps.yourdomain.com` (requires a DNS provider with wildcard cert support on Cloudron)
3. Cloudron injects your aliases into Kernbox via `CLOUDRON_ALIAS_DOMAINS`:
   - Any exact alias shows up automatically as a **1-click chip** in Kernbox's **🌐 Domains & Preview** modal (`+ grafana.yourdomain.com`).
   - Any wildcard alias (`*.apps.yourdomain.com`) **automatically activates** the **`⚡ Subdomain Preview ↗`** button — zero manual editing of `/app/data/env.sh` needed!
4. Inside Kernbox, click **`🌐 Domains & Preview`** in the topbar, pick a listening Web UI port, click an alias chip (or type a subdomain under your wildcard), choose **🔒 Private (Owner only)** or **🌍 Public (No login)**, and click **`Bind :PORT`**.

![Preview and Custom Domains modal](../screenshot-domains.png)
<p class="kb-caption">The sample HTTP service listens on port 8080. Only the owner can open lab.example.org. Use port 43110 for the ZeroNetX example below.</p>

::: tip What does "Preserve external Host header" do?
Leave this **unchecked** (default) for **ZeroNetX**, Vite, Webpack, Jupyter, and most dev servers — Kernbox rewrites `Host` (and matching same-domain `Origin`/`Referer` headers for HTTP & WebSockets) to `127.0.0.1:<port>` so apps that enforce loopback `Host` or strict `Origin == Host` WebSocket checks work right away. Turn it **on** only for apps that specifically inspect their public external hostname (for example, reverse-proxy-aware OAuth callbacks or multi-tenant web frameworks).
:::

::: info Standalone Docker Reverse Proxy Setup
Running Kernbox via Standalone Docker Compose? Point your reverse proxy (Caddy, Traefik, or Nginx) for any alias or wildcard domains (`*.apps.example.com`) at Kernbox port `3000`, then set `TRUST_PROXY_IPS=<proxy-ip>` and `ALIAS_DOMAINS=*.apps.example.com,zeronet.example.com` in `.env` — Kernbox auto-discovers aliases and wildcard previews identically to Cloudron.
:::

---

## Scale-to-Zero & Transparent Wake-on-Request

When a Server-Compute VM is **hibernated** (`💤 Hibernate` or `autoHibernate: true`) and has **`wakeOnRequest`** enabled (default `true`), you don't need to wake it manually before opening a web app:

- **Automatic wake across all HTTP & WS routes**: The first request arriving on a **Custom Alias Domain**, **Wildcard Subdomain Preview**, **`/preview/`**, or **`/share/`** wakes the VM transparently from its live RAM checkpoint (~1 s) with running servers and `/tmp` intact, then forwards the request seamlessly.
- **Single-flight coalescing**: Concurrent browser asset/API requests coalesce onto a single wake operation (bounded by `WAKE_TIMEOUT_MS`, default `30000` ms) so parallel tabs never race.
- **Public route rate limiting**: Unauthenticated public custom domains and `/share/` links enforce a per-instance sliding-window limit (`PUBLIC_WAKE_RATE_LIMIT`, default `10` wakes/minute) to prevent abuse.
- **Unbuffered SSE & NDJSON streaming**: Responses with `text/event-stream` or `application/x-ndjson` automatically set `X-Accel-Buffering: no`, so streamed LLM tokens and live event feeds flush immediately through Cloudron's nginx or standalone reverse proxies.

---

## Real-World Walkthrough: Running ZeroNetX + Tor

From 0.20.8, build a fresh template and create a new instance to use the updated launcher and plugins. Existing instances retain their guest files. On older templates open `/` before `/Config`. On new templates both `/Config` and `/Plugins` work as the first request. If peers have not supplied ZeroHello, the root page provides local controls and a link to download progress. Reload the root page once the dashboard has arrived.

Run `zeronetx-tor-status` in the VM shell. Exit code 0 means bootstrap reached 100% and Tor reports an established circuit. This local check makes no external HTTP request. For an optional end-to-end test through SOCKS with remote DNS, use the Tor Project check below. It only prints the boolean result.

```sh
curl -q -fsS --max-time 45 --socks5-hostname 127.0.0.1:9052 https://check.torproject.org/api/ip | python3 -c 'import json,sys; print(json.load(sys.stdin)["IsTor"])'
```

This tests one outbound request. It does not verify incoming connections or force other applications to use Tor.

ZeroNetX is a decentralized P2P web platform whose UI expects root `/`, sandboxed site iframes, and WebSockets on port `43110`. Here is how to get it running cleanly:

1. **Add an alias in Cloudron**: Go to **Cloudron → Kernbox → Location → Aliases** and add `zeronet.yourdomain.com` (or `*.apps.yourdomain.com`).
2. **Build the built-in template** *(~5–8 min first time on Debian 13)*:
   - In Kernbox, open **📦 Templates & Blueprints** in the sidebar.
   - Click the **`🧅 ZeroNetX + Tor (Debian)`** preset pill and hit **Build Template** *(or click **↻ Update Preset** if upgrading an older `zeronetx-tor` template)*.
   - Kernbox boots an ephemeral Debian 13 VM (`1024 MiB` RAM, 20 min default timeout), installs Tor + `ZeroNetX/ZeroNet` and all plugins into writable `/home/user/ZeroNetX` using prebuilt Debian packages and ARM64 Python wheels (no compiler toolchain needed), configures `/etc/tor/torrc.kernbox` and `/usr/local/bin/start-zeronetx`, and saves a reusable golden image.
3. **Create & start an instance from `zeronetx-tor`**:
   - Click **`+ New` → 📦 Custom Templates → `zeronetx-tor`**.
   - Give it `1024 MiB` RAM (recommended), enable **Keep running** and **Auto-start after restart** if you want it always online, and boot it.
   - Its `⚡ Startup` tab automatically starts Tor (`/home/user/tor-data`) and ZeroNetX from `/home/user/ZeroNetX` (`--tor enable`, owned by `user:user` so built-in self-updates & `UiPluginManager` work natively, with `data/` + `zeronet.conf` inside `/home/user/ZeroNetX` on the persistent `ext4` overlay and readable logs in `/work/zeronet-log`) on `127.0.0.1:43110`.
4. **Bind your domain**:
   - Click **`🌐 Domains & Preview`** in the topbar. You'll see `:43110 · ZeroNetX UI` auto-selected (only `:43110` needs to be bound — HTTP and WebSockets share that single port, while Tor's `9052`/`9053` and ZeroNetX P2P `15441` stay safely internal).
   - Click the **`+ zeronet.yourdomain.com`** chip, keep **Private (Owner only)** selected and **Preserve Host** unchecked, and click **`Bind :43110`**.
   - Click **`Open ↗`** — ZeroNetX loads cleanly (including WebSockets) at `https://zeronet.yourdomain.com/` *(on the very first cold boot, wait ~15–20s and reload once while Tor and ZeroName finish syncing)*.

<DemoVideo
  :src="domainsVideo"
  :poster="posterDomains"
  duration="0:12"
  caption="Bind lab.example.org privately to port 8080, then load the ZeroNetX + Tor preset in the Blueprint Builder."
/>

::: info How Tor works with ZeroNetX in Kernbox (`--tor enable` vs `always`)
By default the preset runs with **`--tor enable`** so Tor handles `.onion` peers & your inbound hidden service while fast clearnet trackers/peers download sites quickly right out of the box. If you want strict Tor-only routing (`Tor: Always`), open **CONFIG** in the top-left of ZeroNetX and switch it anytime — changes are saved persistently to `/home/user/ZeroNetX/zeronet.conf`. Kernbox also defaults `WISP_MAX_STREAMS=256` (configurable up to `1024` in `/app/data/env.sh`) so Tor circuits and P2P peers have plenty of headroom.
:::

---

## Real-World Example: Grafana or code-server on a Wildcard Subdomain

If you added `*.apps.yourdomain.com` as a Cloudron alias (or `ALIAS_DOMAINS` in Standalone Docker):

```sh
# Inside any Alpine or Debian VM, start your app on localhost:
# Example: code-server on :8080 or a Vite/Next.js dev server on :3000
npx create-next-app@latest demo && cd demo && npm run dev -- -p 3000
```

Within a couple of seconds, **`🌐 :3000`** pops up in your Kernbox topbar. Click it and Kernbox opens:

```text
https://3000-<instanceId>.apps.yourdomain.com/
```

No manual domain mapping required — it authenticates you silently via a one-time handoff ticket from Kernbox and isolates the app on its own origin.

---

## How Multi-Domain Security Works

Removing `CSP: sandbox` on a custom domain is only safe when the guest app **cannot touch Kernbox's own session or APIs**. Kernbox enforces this at every layer:

- **Top-level Host Isolation**: Requests arriving on any non-primary hostname are routed exclusively to the domain proxy and can **never** reach `/api/*`, `/auth/*`, `/oauth/*`, `/.well-known/*`, `/mcp`, `/ws/*`, or Kernbox's SPA. Unmapped domains always return `404`.
- **`__Host-` Cookie Isolation**: On HTTPS deployments, Kernbox's primary session cookie is `__Host-kernbox_session` (strictly host-only, `Secure`, `HttpOnly`, `SameSite=Lax`, no `Domain` attribute). A guest app on `app.example.com` or `sub.kernbox.example.com` can neither read nor overwrite Kernbox's session cookie.
- **Single-Use Auth Handoff**: Private custom domains redirect to `/auth/domain-handoff` on your primary Kernbox origin, mint a 60-second single-use HMAC ticket, and redeem it at `/__kernbox_auth` for a scoped `__Host-kernbox_dom_auth` cookie. Visit `/__kernbox_logout` on any custom domain to clear it immediately.
- **Cookie & Header Hygiene**: Kernbox strips all `kernbox_*` cookies before forwarding requests to your VM, strips `Domain=` attributes and blocks `kernbox_*` names in guest `Set-Cookie` headers, strips guest `Strict-Transport-Security`, enforces same-origin CSRF & WebSocket CSWSH checks, streams large responses without heap buffering, and immediately disconnects active WebSocket tunnels when you delete or change a route.
