#!/usr/bin/env node
/**
 * Kernbox — Zero-Docker Standalone CLI (`kernbox start` / `kernbox doctor`)
 *
 * Runs Kernbox directly on macOS or Linux with Node.js >= 24.20.0 (no Docker daemon, no root,
 * no KVM required). All persistent data is stored under DATA_DIR (default: ~/.local/share/kernbox).
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PKG_ROOT = path.resolve(__dirname, "..");

function readPkgVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8"));
    return pkg.version || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function defaultDataDir() {
  if (process.env.DATA_DIR) return path.resolve(process.env.DATA_DIR);
  const xdg = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(xdg, "kernbox");
}

function nodeSupported() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  return major > 24 || (major === 24 && minor >= 20);
}

function fail(message) {
  process.stderr.write(`Error: ${message}\n`);
  process.exit(1);
}

function checkBinary(name, fallbackPaths = []) {
  // e2fsprogs utilities do not consistently accept --version.
  const paths = (process.env.PATH || "").split(path.delimiter).map((dir) => path.join(dir, name));
  for (const bin of [...paths, ...fallbackPaths]) {
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      if (fs.statSync(bin).isFile()) return { ok: true, bin };
    } catch {
      // Try the next executable.
    }
  }
  return { ok: false, bin: name };
}

function parseFlags(argv) {
  const flags = Object.create(null);
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === "-h") {
      flags.help = true;
    } else if (arg === "-v") {
      flags.version = true;
    } else if (arg === "-p" && argv[i + 1]) {
      flags.port = argv[++i];
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function printHelp() {
  const ver = readPkgVersion();
  process.stdout.write(`Kernbox v${ver} — Zero-Docker Personal Linux & AI Sandbox Server

Usage:
  kernbox start [options]       Start the Kernbox server directly on Node.js >= 24.20.0 (no Docker!)
  kernbox doctor [--json]       Check Node.js >= 24.20.0 (JSPI), e2fsprogs, git & build readiness
  kernbox prefetch [distros]    Download Alpine/Debian distro images into DATA_DIR/cache/distros
  kernbox version               Print Kernbox version

Start options:
  --port, -p <port>             HTTP listen port (default: 3000)
  --host <addr>                 Bind address (default: 127.0.0.1; use 0.0.0.0 behind a reverse proxy)
  --data-dir <path>             Persistent data directory (default: ~/.local/share/kernbox)
  --origin <url>                Public APP_ORIGIN (default: http://<host>:<port>)
  --local-auth                  Enable built-in Local Account auth (default when OIDC is unset)
  --dev-auth                    Enable Local Dev quick user switcher (only for localhost testing!)
  --auto-hibernate              Enable Scale-to-Zero Auto-Hibernate by default for new VMs

Examples:
  kernbox doctor
  kernbox start --port 3000 --data-dir ~/.local/share/kernbox
  kernbox start --host 0.0.0.0 --origin https://kernbox.example.com --local-auth
`);
}

function runDoctor(asJson) {
  const nodeOk = nodeSupported();
  const distServer = path.join(PKG_ROOT, "dist", "server", "index.js");
  const distWeb = path.join(PKG_ROOT, "dist", "web", "index.html");
  const buildOk = fs.existsSync(distServer) && fs.existsSync(distWeb);
  const mkfs = checkBinary("mkfs.ext4", ["/sbin/mkfs.ext4", "/usr/sbin/mkfs.ext4"]);
  const resize2fs = checkBinary("resize2fs", ["/sbin/resize2fs", "/usr/sbin/resize2fs"]);
  const git = checkBinary("git", ["/usr/bin/git", "/usr/local/bin/git"]);
  const dataDir = defaultDataDir();

  const report = {
    version: readPkgVersion(),
    ok: nodeOk && buildOk,
    node: { ok: nodeOk, version: process.versions.node, required: ">=24.20.0 (V8 WebAssembly JSPI)" },
    build: { ok: buildOk, serverEntry: distServer, webEntry: distWeb },
    dataDir,
    optionalTools: {
      mkfsExt4: { ...mkfs, purpose: "OCI linux/arm64 image import (unprivileged ext4)" },
      resize2fs: { ...resize2fs, purpose: "Online sparse OS disk expansion" },
      git: { ...git, purpose: "Git repository & devcontainer.json workspace import" }
    }
  };

  if (asJson) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    const icon = (ok) => (ok ? "✓" : "✕");
    const warn = (ok) => (ok ? "✓" : "!");
    process.stdout.write(`Kernbox v${report.version} — Environment Doctor\n`);
    process.stdout.write(`  ${icon(nodeOk)} Node.js ${process.versions.node} (requires >=24.20.0)\n`);
    process.stdout.write(`  ${icon(buildOk)} Compiled build artifacts (dist/server & dist/web)\n`);
    process.stdout.write(`  ${warn(mkfs.ok)} mkfs.ext4 (${mkfs.ok ? mkfs.bin : "missing — install e2fsprogs for OCI imports"})\n`);
    process.stdout.write(`  ${warn(resize2fs.ok)} resize2fs (${resize2fs.ok ? resize2fs.bin : "missing — install e2fsprogs for disk resize"})\n`);
    process.stdout.write(`  ${warn(git.ok)} git (${git.ok ? git.bin : "missing — install git for devcontainer/repo import"})\n`);
    process.stdout.write(`  • Default DATA_DIR: ${dataDir}\n`);
  }

  process.exit(report.ok ? 0 : 1);
}

async function runPrefetch(distros, dataDir) {
  if (distros.some((name) => !["alpine", "debian"].includes(name))) fail("Expected alpine or debian");
  const scriptPath = path.join(PKG_ROOT, "scripts", "prefetch-distros.mjs");
  if (!fs.existsSync(scriptPath)) {
    process.stderr.write(`Error: prefetch script not found at ${scriptPath}\n`);
    process.exit(1);
  }
  const cacheDir = path.join(dataDir, "cache", "distros");
  fs.mkdirSync(cacheDir, { recursive: true });
  const child = spawn(process.execPath, [scriptPath], {
    stdio: "inherit",
    env: {
      ...process.env,
      BUNDLED_DISTRO_DIR: cacheDir,
      PREFETCH_DISTROS: distros.length > 0 ? distros.join(" ") : "alpine"
    }
  });
  child.on("error", (err) => fail(err.message));
  child.on("exit", (code) => process.exit(code ?? 1));
}

async function runStart(flags) {
  if (!nodeSupported()) {
    process.stderr.write(
      `Error: Kernbox requires Node.js >= 24.20.0 (for V8 WebAssembly JSPI), but found v${process.versions.node}.\n`
    );
    process.exit(1);
  }

  const serverEntry = path.join(PKG_ROOT, "dist", "server", "index.js");
  if (!fs.existsSync(serverEntry)) {
    process.stderr.write(`Error: Compiled server not found at ${serverEntry}. Run "npm run build" first.\n`);
    process.exit(1);
  }

  if (positional.length > 1 || (positional.length && positional[0] !== "start")) fail("Unexpected argument");
  if (flags["local-auth"] && flags["dev-auth"]) fail("Choose either --local-auth or --dev-auth");
  const host = typeof flags.host === "string" ? flags.host : process.env.HOST || "127.0.0.1";
  const port = typeof flags.port === "string" ? flags.port : process.env.PORT || "3000";
  const dataDir = typeof flags["data-dir"] === "string" ? path.resolve(flags["data-dir"]) : defaultDataDir();
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) fail("Invalid port (expected 1-65535)");
  const originHost = ["0.0.0.0", "::"].includes(host) ? "localhost" : host.includes(":") ? `[${host}]` : host;
  const origin =
    typeof flags.origin === "string"
      ? flags.origin
      : process.env.APP_ORIGIN || `http://${originHost}:${port}`;

  const parsedOrigin = URL.canParse(origin) ? new URL(origin) : null;
  if (!parsedOrigin || !/^https?:$/.test(parsedOrigin.protocol) || parsedOrigin.pathname !== "/" ||
      parsedOrigin.search || parsedOrigin.hash || parsedOrigin.username || parsedOrigin.password) {
    fail("Expected an HTTP(S) origin without a path or credentials");
  }
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  process.env.HOST = host;
  process.env.PORT = String(port);
  process.env.DATA_DIR = dataDir;
  process.env.APP_ORIGIN = parsedOrigin.origin;
  process.env.WEB_DIST_DIR = process.env.WEB_DIST_DIR || path.join(PKG_ROOT, "dist", "web");
  process.env.BUNDLED_DISTRO_DIR =
    process.env.BUNDLED_DISTRO_DIR ||
    (fs.existsSync(path.join(PKG_ROOT, "distros-cache"))
      ? path.join(PKG_ROOT, "distros-cache")
      : path.join(dataDir, "cache", "distros"));

  const hasOidc = ["ISSUER", "CLIENT_ID", "CLIENT_SECRET"].some((key) =>
    process.env[`CLOUDRON_OIDC_${key}`] || process.env[`OIDC_${key}`]
  );
  process.env.ALLOW_DEV_AUTH ??= "false";
  if (flags["dev-auth"]) {
    process.env.ALLOW_DEV_AUTH = "true";
    process.env.LOCAL_AUTH_ENABLED = "false";
  } else if (flags["local-auth"]) {
    process.env.LOCAL_AUTH_ENABLED = "true";
    process.env.ALLOW_DEV_AUTH = "false";
  } else if (!hasOidc && process.env.ALLOW_DEV_AUTH !== "true") {
    process.env.LOCAL_AUTH_ENABLED ??= "true";
  }
  if (flags["auto-hibernate"]) {
    process.env.DEFAULT_AUTO_HIBERNATE = "true";
  }

  const [{ loadConfig }, { createKernboxServer }] = await Promise.all([
    import(pathToFileURL(path.join(PKG_ROOT, "dist", "server", "config.js")).href),
    import(pathToFileURL(serverEntry).href)
  ]);
  const config = loadConfig();
  const loopback = ["127.0.0.1", "::1", "localhost"].includes(config.host);
  if (hasOidc && !config.oidc) fail("Incomplete OIDC configuration");
  if (config.allowDevAuth && !loopback) fail("Development authentication requires loopback");
  if (!config.allowDevAuth && !config.oidc && !config.localAuth.enabled) fail("No authentication method enabled");
  if (!loopback && config.localAuth.enabled && !(config.localAuth.adminUser && config.localAuth.adminPassword)) {
    const { LocalUserStore } = await import(pathToFileURL(path.join(PKG_ROOT, "dist", "server", "local-auth.js")).href);
    if (await new LocalUserStore(config.dataDir).needsSetup()) {
      fail("Complete first admin setup on loopback or set LOCAL_AUTH_ADMIN_USER and LOCAL_AUTH_ADMIN_PASSWORD");
    }
  }
  const handle = await createKernboxServer(config);
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`\n[kernbox] Received ${signal}, shutting down cleanly...\n`);
    try {
      await handle.close();
    } finally {
      process.exit(0);
    }
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

const { flags, positional } = parseFlags(process.argv.slice(2));
const cmd = positional[0] || (flags.version ? "version" : flags.help ? "help" : "start");

if (flags.help || cmd === "help") {
  printHelp();
  process.exit(0);
}
if (flags.version || cmd === "version") {
  process.stdout.write(`kernbox ${readPkgVersion()}\n`);
  process.exit(0);
}
const valued = ["data-dir", "host", "port", "origin"];
const allowed = {
  start: [...valued, "local-auth", "dev-auth", "auto-hibernate"],
  doctor: ["json"],
  prefetch: ["data-dir"]
};
for (const [key, value] of Object.entries(flags)) {
  if (!Object.hasOwn(allowed, cmd) || !allowed[cmd].includes(key)) fail(`Unknown option --${key}`);
  if (valued.includes(key) ? typeof value !== "string" || !value.trim() : value !== true) {
    fail(`Invalid value for --${key}`);
  }
}
if (cmd === "doctor") {
  runDoctor(Boolean(flags.json));
} else if (cmd === "prefetch") {
  const dir = typeof flags["data-dir"] === "string" ? path.resolve(flags["data-dir"]) : defaultDataDir();
  await runPrefetch(positional.slice(1), dir);
} else if (cmd === "start") {
  await runStart(flags);
} else {
  process.stderr.write(`Unknown command: ${cmd}\nRun "kernbox --help" for usage.\n`);
  process.exit(1);
}
