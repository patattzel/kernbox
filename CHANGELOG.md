# Changelog

All notable changes to Kernbox will be documented in this file.

## [0.1.0] - 2026-11-28

### Added
- Multi-user personal Linux playground server powered by `unkernel` (`WorkerKernel` in Node.js >= 24).
- Cloudron OIDC authentication (`addons.oidc`) with PKCE + JWKS verification, plus local dev login mode for standalone development.
- Per-user isolated persistent storage under `/app/data/users/<user>/instances/<id>/` (`kwdata.img` sparse ext4 OS overlay + live 9p `/work` mount).
- Full instance lifecycle: create, start, clean poweroff stop, restart, clone (sparse-preserving), OS reset (optionally preserving `/work`), rename/settings, delete, and idle auto-stop.
- Multi-tab `xterm.js` web terminal with 128 KiB server-side scrollback replay across reloads and devices.
- Integrated `/work` file browser with drag-and-drop upload, download, folder creation, and deletion.
- Authenticated guest HTTP port preview (`/preview/:id/:port/*`) over vsock (`vm.fetch`).
- In-process SSRF-safe Wisp v1 network relay blocking loopback, RFC1918, link-local, and Cloudron-internal IP ranges by default.
- Complete Cloudron community app package (`CloudronManifest.json`, `Dockerfile`, `start.sh`, `DESCRIPTION.md`, `POSTINSTALL.md`, `logo.png`).
