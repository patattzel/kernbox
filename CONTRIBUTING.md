# Contributing to Kernbox

Contributions, bug reports, and Cloudron packaging improvements are very welcome!

## Local Development

Requirements:
- **Node.js >= 24** (required by `unkernel` for WebAssembly JSPI support)

```bash
npm install
npm run dev:server   # Backend API + WebSocket + unkernel VMs on :3000
npm run dev:web      # Vite dev server with proxy on :5173
```

Open `http://localhost:5173`. Without `CLOUDRON_OIDC_ISSUER`, Kernbox automatically enables Local Dev Mode so you can test multi-user isolation with any username (`alice`, `bob`, etc.).

## Running Checks & Tests

```bash
npm run typecheck
npm run build
npm test
```

## Guidelines

- Keep Cloudron's **read-only root filesystem** invariant intact: never write outside `DATA_DIR` (`/app/data`) or `/tmp` at runtime.
- Preserve strict per-user isolation on every API, file, preview, and WebSocket route.
- Never allow guest outbound traffic to reach loopback or private RFC1918 networks unless `ALLOW_PRIVATE_NETWORK=true` is explicitly configured.

## Publishing a release

Update the package, manifest, chart, API and MCP versions and add a dated changelog section. Preview the release with `node scripts/release-notes.mjs vX.Y.Z`. Push the matching tag after testing. CI publishes the GitHub Release after the image and Compose checks pass. Verify the public image digest, platform and Git revision before adding the version to `CloudronVersions.json`.
