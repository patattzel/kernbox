import { defineConfig } from "vitepress";

export default defineConfig({
  title: "Kernbox",
  description:
    "Multi-user personal Linux playgrounds on Cloudron & Docker — Server & Browser Wasm VMs, VS Code/Cursor Remote-SSH, OCI arm64 Import, Wayland (wland) & Computer-Use Desktops, Auto-Hibernate, Custom Domains, and MCP 2026 (30 tools).",
  base: "/kernbox/",
  cleanUrls: true,
  lastUpdated: true,

  head: [
    ["link", { rel: "icon", type: "image/png", href: "/kernbox/logo.png" }],
    ["meta", { name: "theme-color", content: "#0ea5e9" }],
    ["meta", { property: "og:type", content: "website" }],
    ["meta", { property: "og:title", content: "Kernbox Documentation" }],
    [
      "meta",
      {
        property: "og:description",
        content:
          "Boot isolated Alpine, Debian 13, BusyBox & imported linux/arm64 OCI Linux playgrounds on Cloudron or Standalone Docker — with VS Code/Cursor Remote-SSH, Wayland (wland) multi-window desktop, Auto-Hibernate, Custom Domains, and MCP 2026 (30 tools)."
      }
    ]
  ],

  vite: {
    assetsInclude: ["**/*.mp4", "**/*.webm"]
  },

  themeConfig: {
    logo: "/logo.png",
    siteTitle: "Kernbox",

    nav: [
      { text: "What It Does", link: "/guide/what-is-kernbox" },
      { text: "Recipes", link: "/guide/recipes" },
      { text: "Custom Domains", link: "/guide/custom-domains" },
      { text: "API & MCP", link: "/guide/api-and-mcp" },
      { text: "FAQ", link: "/guide/faq" },
      {
        text: "v0.20.0",
        items: [
          { text: "Changelog", link: "https://github.com/patattzel/kernbox/blob/main/CHANGELOG.md" },
          { text: "GitHub Repository", link: "https://github.com/patattzel/kernbox" },
          { text: "Cloudron Manifest", link: "https://github.com/patattzel/kernbox/blob/main/CloudronManifest.json" },
          { text: "Docker Compose", link: "https://github.com/patattzel/kernbox/blob/main/docker-compose.yml" }
        ]
      }
    ],

    sidebar: [
      {
        text: "Start Here",
        items: [
          { text: "What Can Kernbox Do?", link: "/guide/what-is-kernbox" },
          { text: "Getting Started (Cloudron & Docker)", link: "/guide/getting-started" },
          { text: "Recipes & Examples", link: "/guide/recipes" }
        ]
      },
      {
        text: "Core Features",
        items: [
          { text: "Compute, Auto-Hibernate, Wayland & Desktop", link: "/guide/compute-and-storage" },
          { text: "Custom Domains & Port Previews", link: "/guide/custom-domains" },
          { text: "Templates, Blueprints & OCI Import", link: "/guide/templates-and-blueprints" },
          { text: "SSH Remote IDE, Guest CLI & Snapshots", link: "/guide/cli-and-snapshots" }
        ]
      },
      {
        text: "Networking, Security & Automation",
        items: [
          { text: "Mesh, VPNs, Secrets & Security", link: "/guide/networking-and-security" },
          { text: "REST API & MCP 2026 (30 Tools)", link: "/guide/api-and-mcp" },
          { text: "FAQ & Limitations", link: "/guide/faq" }
        ]
      }
    ],

    socialLinks: [{ icon: "github", link: "https://github.com/patattzel/kernbox" }],

    search: {
      provider: "local"
    },

    editLink: {
      pattern: "https://github.com/patattzel/kernbox/edit/main/docs/:path",
      text: "Edit this page on GitHub"
    },

    footer: {
      message: "Released under the MIT License · Powered by unkernel on Cloudron & Docker.",
      copyright: "Kernbox Contributors"
    },

    outline: {
      level: [2, 3],
      label: "On this page"
    }
  }
});
