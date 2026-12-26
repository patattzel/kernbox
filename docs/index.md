---
layout: home

hero:
  name: Kernbox
  text: Personal Linux playgrounds on Cloudron & Docker.
  tagline: Boot isolated Alpine, Debian 13, BusyBox, or imported linux/arm64 OCI VMs in under a second — with VS Code/Cursor Remote-SSH, Wayland (wland) multi-window desktops, Auto-Hibernate, and MCP 2026 (30 tools).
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
    title: Real Linux 7.x + VS Code/Cursor Remote-SSH
    details: Powered by unkernel on Cloudron or Standalone Docker (zero KVM or privileged containers). Connect VS Code or Cursor directly via the zero-dependency kernbox-ssh WebSocket CLI with 1-click OpenSSH setup.
    link: /guide/cli-and-snapshots
    linkText: Set up Remote-SSH
  - icon:
      src: /icons/compute.svg
    title: Auto-Hibernate & Wayland (wland) Desktop
    details: Hibernate idle Server-VMs to 0 B RAM with ~1s transparent wake — or launch native multi-window Wayland (wland) & /dev/fb0 Xorg/Computer-Use desktops on Server and Browser VMs.
    link: /guide/compute-and-storage
    linkText: Compute & Wayland desktop
  - icon:
      src: /icons/globe.svg
    title: Custom Domains & Wildcards
    details: Bind Cloudron Alias domains or *.apps.yourdomain.com straight to any VM port at root / over HTTP + WebSockets — with transparent Wake-on-Request for ZeroNetX + Tor, Grafana & code-server.
    link: /guide/custom-domains
    linkText: Configure domains
  - icon:
      src: /icons/layers.svg
    title: Blueprints & Zero-Daemon OCI Import
    details: Pull any linux/arm64 image from Docker Hub, GHCR, Quay, MCR, or private registries without a Docker daemon — or build golden images from 8 presets (Wayland, Computer-Use, Rakazo, ZeroNetX).
    link: /guide/templates-and-blueprints
    linkText: Templates & OCI import
  - icon:
      src: /icons/shield.svg
    title: Live Snapshots, Mesh & VPNs
    details: Checkpoint running RAM + disk state before risky changes, link your VMs privately over *.kernbox.local, allowlist sibling apps via ALLOWED_PRIVATE_HOSTS, or join Tailscale/NetBird.
    link: /guide/networking-and-security
    linkText: Networking & security
  - icon:
      src: /icons/terminal.svg
    title: REST API & MCP 2026 Server (30 Tools)
    details: Connect Claude, Cursor, Antigravity, Rakazo, or n8n via OAuth 2.1 or kbx_ PATs — with 30 tools (including Remote-SSH setup, OCI import, /dev/fb0 screenshots & evdev input), Tasks, Elicitation, Resources, and Prompts.
    link: /guide/api-and-mcp
    linkText: Explore 30 MCP tools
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

Switch between the three short clips below to see Kernbox running inside a standard, unprivileged Cloudron app (and identically via Standalone Docker) — on desktop, with custom alias domains, and on mobile.

<DemoTabs :items="showcaseTabs" />

## Popular Recipes & Guides

<div class="kb-grid-2">
  <div class="kb-card">
    <h4><a href="./guide/recipes">7 Ready-to-Run Recipes →</a></h4>
    <p>Follow step-by-step setups for ZeroNetX + Tor, a private two-VM mesh lab, a Claude/Cursor sandbox, an always-on cron/Gitea worker, a zero-load browser desktop, an AI Computer-Use desktop, and OCI import + VS Code Remote-SSH.</p>
  </div>
  <div class="kb-card">
    <h4><a href="./guide/custom-domains">Custom Domains & Wildcard Previews →</a></h4>
    <p>Run root-path web apps like ZeroNetX, Grafana, JupyterLab, or code-server on their own Cloudron alias domains (or standalone reverse proxy domains) — with Wake-on-Request and strict <code>__Host-</code> cookie isolation.</p>
  </div>
  <div class="kb-card">
    <h4><a href="./guide/getting-started">Install on Cloudron & Docker →</a></h4>
    <p>Deploy on Cloudron or Standalone Docker Compose with Local Auth or Generic OIDC, understand <code>/work</code> and <code>kwdata.img</code>, and tune quotas in <code>/app/data/env.sh</code> or <code>.env</code>.</p>
  </div>
  <div class="kb-card">
    <h4><a href="./guide/faq">FAQ & Honest Limitations →</a></h4>
    <p>Quick answers on OCI <code>linux/arm64</code> image import, VS Code/Cursor Remote-SSH, Wayland (<code>wland</code>) vs <code>/dev/fb0</code>, Auto-Hibernate, <code>ALLOWED_PRIVATE_HOSTS</code>, and <code>kernbox-compat</code>.</p>
  </div>
</div>
