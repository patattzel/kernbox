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
      text: Real-World Recipes
      link: /guide/recipes
    - theme: alt
      text: Custom Domains & ZeroNetX
      link: /guide/custom-domains

features:
  - icon:
      src: /icons/bolt.svg
    title: Real Linux 7.x in Under a Second
    details: Powered by unkernel (WebAssembly Linux kernel). Spin up Alpine, Debian 13, or BusyBox without Docker-in-Docker, KVM, or root access on your Cloudron host.
    link: /guide/getting-started
    linkText: Get started
  - icon:
      src: /icons/compute.svg
    title: Hybrid Server + Browser Compute
    details: Run always-on VMs on Cloudron (with MCP, snapshots & backups) or offload 100% of CPU & RAM to your own browser tab with a 60 FPS desktop & GPU.
    link: /guide/compute-and-storage
    linkText: Compare compute modes
  - icon:
      src: /icons/globe.svg
    title: Custom Domains & Wildcards
    details: Bind Cloudron Alias domains or *.apps.yourdomain.com straight to any VM port at root / over HTTP + WebSockets — ideal for ZeroNetX + Tor, Grafana & code-server.
    link: /guide/custom-domains
    linkText: Configure domains
  - icon:
      src: /icons/layers.svg
    title: Reusable Templates & Blueprints
    details: Write a short setup.sh recipe once, build a golden image, and stamp out clean dev boxes or isolated AI agent sandboxes in a second — on Server and Browser VMs.
    link: /guide/templates-and-blueprints
    linkText: Build a blueprint
  - icon:
      src: /icons/shield.svg
    title: Live Snapshots, Mesh & VPNs
    details: Checkpoint running RAM + disk state before risky changes, link your VMs privately over *.kernbox.local, or join individual boxes to Tailscale, Headscale, or NetBird.
    link: /guide/networking-and-security
    linkText: Networking & security
  - icon:
      src: /icons/terminal.svg
    title: Built-In REST API & 25 MCP Tools
    details: Hand scoped Personal Access Tokens (kbx_...) to Claude, Cursor, Antigravity, or n8n so agents can run code, edit /work, build templates, and expose ports safely.
    link: /guide/api-and-mcp
    linkText: Explore 25 MCP tools
---

<script setup>
import showcaseVideo from './showcase.mp4'
import domainsVideo from './showcase-domains.mp4'
import mobileVideo from './showcase-mobile.mp4'
import posterDesktop from './screenshot.png'
import posterDomains from './screenshot-domains.png'
import posterMobile from './screenshot-mobile.png'

const showcaseTabs = [
  {
    id: 'desktop',
    label: 'Desktop Workspace',
    src: showcaseVideo,
    poster: posterDesktop,
    duration: '0:21',
    caption: 'Multi-tab terminal, /work inline editor, auto-detected ports (:8080), in-guest kernbox CLI, and reusable Blueprint templates.'
  },
  {
    id: 'domains',
    label: 'Custom Domains & ZeroNetX (v0.17)',
    src: domainsVideo,
    poster: posterDomains,
    duration: '0:12',
    caption: 'Auto-detected Cloudron aliases (CLOUDRON_ALIAS_DOMAINS), 1-click custom domain binding, and the built-in ZeroNetX + Tor (Debian) Blueprint preset.'
  },
  {
    id: 'mobile',
    label: 'Mobile PWA',
    src: mobileVideo,
    poster: posterMobile,
    duration: '0:14',
    compact: true,
    caption: 'Termius-style mobile PWA with sticky extra-keys bar (ESC, TAB, CTRL, ALT, Snippets) and persistent terminal scrollback replay.'
  }
]
</script>

## See Kernbox in Action

Switch between the three short clips below to see Kernbox running inside a standard, unprivileged Cloudron app — on desktop, with custom alias domains, and on mobile.

<DemoTabs :items="showcaseTabs" />

## Popular Recipes & Guides

<div class="kb-grid-2">
  <div class="kb-card">
    <h4><a href="./guide/recipes">5 Ready-to-Run Recipes →</a></h4>
    <p>Follow step-by-step setups for ZeroNetX + Tor, a private two-VM mesh lab, a Claude/Cursor sandbox, an always-on cron/Gitea worker, and a zero-load browser desktop.</p>
  </div>
  <div class="kb-card">
    <h4><a href="./guide/custom-domains">Custom Domains & Wildcard Previews →</a></h4>
    <p>Run root-path web apps like ZeroNetX, Grafana, JupyterLab, or code-server on their own Cloudron alias domains — with strict <code>__Host-</code> cookie isolation.</p>
  </div>
  <div class="kb-card">
    <h4><a href="./guide/getting-started">Install & Tune on Cloudron →</a></h4>
    <p>Create your first VM, see how <code>/work</code> and <code>kwdata.img</code> work with Cloudron backups, and tune quotas in <code>/app/data/env.sh</code>.</p>
  </div>
  <div class="kb-card">
    <h4><a href="./guide/faq">FAQ & Honest Limitations →</a></h4>
    <p>Quick answers on Docker-in-VM, inbound TCP/UDP ports, Cloudron RAM/disk footprint, backups, and patching ARMv8.3 binaries with <code>kernbox-compat</code>.</p>
  </div>
</div>
