---
layout: home

hero:
  name: Kernbox
  text: Personal Linux playgrounds on Cloudron.
  tagline: Boot isolated Alpine, Debian 13, or BusyBox Linux VMs in under a second — in your browser or on your server, with zero privileged containers.
  image:
    src: /logo.png
    alt: Kernbox Logo
  actions:
    - theme: brand
      text: What Can Kernbox Do?
      link: /guide/what-is-kernbox
    - theme: alt
      text: Get Started
      link: /guide/getting-started
    - theme: alt
      text: Custom Domains & ZeroNetX
      link: /guide/custom-domains

features:
  - icon: ⚡
    title: Real Linux 7.x in Under a Second
    details: Powered by unkernel (WebAssembly Linux kernel). Spin up Alpine, Debian 13, or BusyBox without Docker-in-Docker, KVM, or root access on your Cloudron host.
  - icon: ☁️
    title: Hybrid Server + Browser Compute
    details: Run always-on VMs on Cloudron (with MCP, snapshots & Cloudron backups) or offload 100% of CPU & RAM to your own browser tab with local 60 FPS desktop & GPU.
  - icon: 🌐
    title: Custom Domains & Wildcards
    details: Bind Cloudron Alias domains or *.apps.yourdomain.com straight to any VM port at root / over HTTP + WebSockets — ideal for ZeroNetX + Tor, Grafana, code-server & Next.js.
  - icon: 📦
    title: Reusable Templates & Blueprints
    details: Write a short setup.sh recipe once, build a golden image, and stamp out clean dev boxes or isolated AI agent sandboxes in a second — on both Server and Browser VMs.
  - icon: 📸
    title: Live Snapshots, Mesh & VPNs
    details: Checkpoint running RAM + disk state before risky changes, link your VMs privately over *.kernbox.local, or join individual boxes to Tailscale, Headscale, or NetBird.
  - icon: 🤖
    title: Built-In REST API & 25 MCP Tools
    details: Hand scoped Personal Access Tokens (kbx_...) to Claude, Cursor, Antigravity, or n8n so agents can run code, edit /work, build templates, and expose ports safely.
---

<script setup>
import showcaseVideo from './showcase.mp4'
import domainsVideo from './showcase-domains.mp4'
</script>

## See Kernbox in Action

Kernbox runs right inside a standard, unprivileged Cloudron app. Every Cloudron user logs in with their existing account and gets their own private, persistent Linux machines — accessible from desktop or as a mobile PWA.

<DemoVideo
  :src="showcaseVideo"
  caption="End-to-end desktop walkthrough: multi-tab terminal, /work inline editor, auto-detected ports, in-guest kernbox CLI, and reusable Blueprint templates."
/>

![Kernbox Desktop Workspace](./screenshot.png)
<p class="kb-caption">A running Alpine Server-VM with persistent /work files, /shared folder, private mesh DNS, live port detection (:8080), and toast notifications sent from inside the VM.</p>

### New in v0.17.0: Custom Alias Domains & ZeroNetX + Tor

Bind any Cloudron Alias domain (or a wildcard like `*.apps.yourdomain.com`) straight to a port inside your VM at `/` — full HTTP, WebSockets, cookies, and iframes without `CSP: sandbox`.

<DemoVideo
  :src="domainsVideo"
  caption="v0.17.0 walkthrough: auto-detected Cloudron aliases, 1-click domain binding, and the built-in ZeroNetX + Tor (Debian) Blueprint preset."
/>

## Where to Go Next

<div class="kb-grid-2">
  <div class="kb-card">
    <h4><a href="./guide/what-is-kernbox">1. Explore Real-World Use Cases →</a></h4>
    <p>See concrete examples of what people actually build and run in Kernbox: dev servers, ZeroNetX + Tor, AI agent sandboxes, multi-VM labs, and zero-load browser desktops.</p>
  </div>
  <div class="kb-card">
    <h4><a href="./guide/getting-started">2. Install & Tune on Cloudron →</a></h4>
    <p>Create your first VM, understand how <code>/work</code> and Cloudron backups fit together, and customize quotas in <code>/app/data/env.sh</code>.</p>
  </div>
  <div class="kb-card">
    <h4><a href="./guide/custom-domains">3. Map Custom Domains & Wildcards →</a></h4>
    <p>Run root-path web apps like ZeroNetX, Grafana, JupyterLab, or code-server on their own Cloudron alias domains with strict session isolation.</p>
  </div>
  <div class="kb-card">
    <h4><a href="./guide/api-and-mcp">4. Connect AI Agents & n8n →</a></h4>
    <p>Plug Claude, Cursor, Antigravity, or n8n into Kernbox's built-in <code>/mcp</code> server (25 tools) and OpenAPI 3.1 REST API.</p>
  </div>
</div>
