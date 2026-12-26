import { execFile } from "node:child_process";
import dns from "node:dns/promises";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { isAllowedPrivateHost, isBlockedIp, isMetadataOrLinkLocalIp } from "./safe-wisp.js";

const execFileAsync = promisify(execFile);

const BRANCH_RE = /^[A-Za-z0-9._/@-]{1,128}$/;
const GITHUB_SHORTHAND_RE = /^(?:github:)?([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100}?)(?:\.git)?$/;

export interface ParsedGitRepoUrl {
  raw: string;
  cloneUrl: string;
  displayUrl: string;
  hostname: string;
  repoName: string;
  suggestedInstanceName: string;
}

export type DevcontainerCommandSpec = string | string[] | Record<string, string | string[]>;

export interface ParsedDevcontainerConfig {
  sourcePath?: string;
  name?: string;
  image?: string;
  forwardPorts: number[];
  containerEnv: Record<string, string>;
  remoteEnv: Record<string, string>;
  postCreateCommand?: string;
  postStartCommand?: string;
  remoteUser?: string;
  workspaceFolder?: string;
  vscodeExtensions: string[];
}

export interface GitCloneOptions {
  repoUrl: string;
  branch?: string;
  targetDir: string;
  token?: string;
  allowPrivateNetwork?: boolean;
  allowedPrivateHosts?: readonly string[];
  allowInsecureHttp?: boolean;
  timeoutMs?: number;
  maxBytes?: number;
  onLog?: (line: string) => void;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Parses and validates an HTTPS Git repository URL (or `github:owner/repo` shorthand)
 * without performing DNS yet. Rejects `file://`, `ssh://`, `git://`, embedded credentials,
 * control characters, and shell metacharacters.
 */
export function parseGitRepoUrl(
  rawInput: string,
  opts?: { allowInsecureHttp?: boolean }
): ParsedGitRepoUrl {
  const raw = rawInput.trim();
  if (!raw || raw.length > 512 || /[\s\r\n\0]/.test(raw)) {
    throw new Error("Invalid Git repository URL");
  }

  let candidate = raw;
  if (!candidate.includes("://")) {
    const m = GITHUB_SHORTHAND_RE.exec(candidate);
    if (!m) {
      throw new Error("Git repository must be an https:// URL or github:owner/repo shorthand");
    }
    candidate = `https://github.com/${m[1]}/${m[2]}.git`;
  }

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new Error("Invalid Git repository URL");
  }

  if (url.protocol !== "https:" && !(opts?.allowInsecureHttp && url.protocol === "http:")) {
    throw new Error("Only https:// Git repository URLs are allowed");
  }
  if (url.username || url.password) {
    throw new Error("Do not embed credentials in the Git URL; pass an access token separately");
  }
  if (!url.hostname) {
    throw new Error("Git repository URL is missing a hostname");
  }
  if (url.search || url.hash) {
    throw new Error("Git repository URL must not include query strings or fragments");
  }

  const cleanPath = url.pathname.replace(/\/+$/, "");
  if (!cleanPath || cleanPath === "/" || cleanPath.includes("..")) {
    throw new Error("Git repository URL must include a repository path");
  }
  const lastSeg = cleanPath.slice(cleanPath.lastIndexOf("/") + 1).replace(/\.git$/i, "");
  const repoName = lastSeg.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "repo";
  const suggestedInstanceName =
    repoName
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "workspace";

  const cloneUrl = url.toString();
  const displayUrl = cloneUrl.replace(/\.git$/i, "");

  return {
    raw,
    cloneUrl,
    displayUrl,
    hostname: url.hostname.toLowerCase(),
    repoName,
    suggestedInstanceName
  };
}

export function sanitizeGitBranch(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("-") || trimmed.includes("..") || !BRANCH_RE.test(trimmed)) {
    throw new Error(`Invalid Git branch/ref: ${trimmed}`);
  }
  return trimmed;
}

/**
 * Verifies the Git host against SSRF rules (same numeric IP & metadata protection as SafeWispServer).
 */
export async function assertGitHostAllowed(
  hostname: string,
  opts?: { allowPrivateNetwork?: boolean; allowedPrivateHosts?: readonly string[] }
): Promise<string> {
  const cleanHost = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!cleanHost) {
    throw new Error("Invalid Git hostname");
  }
  if (cleanHost.endsWith(".kernbox.local") || cleanHost.endsWith(".internal")) {
    throw new Error("Internal mesh hostnames cannot be cloned as external Git repositories");
  }

  const checkIp = (ip: string, viaAllowlistedHostname: boolean) => {
    if (isMetadataOrLinkLocalIp(ip)) {
      throw new Error(`Git host ${cleanHost} resolves to a blocked link-local/metadata IP (${ip})`);
    }
    if (!opts?.allowPrivateNetwork && !viaAllowlistedHostname && isBlockedIp(ip)) {
      throw new Error(`Git host ${cleanHost} resolves to a private/blocked IP (${ip})`);
    }
  };

  if (net.isIP(cleanHost) !== 0) {
    checkIp(cleanHost, false);
    return cleanHost;
  }

  const hostAllowed = isAllowedPrivateHost(cleanHost, opts?.allowedPrivateHosts ?? []);
  const records = await dns.lookup(cleanHost, { all: true }).catch(() => []);
  if (records.length === 0) {
    throw new Error(`Could not resolve Git host: ${cleanHost}`);
  }
  for (const rec of records) {
    checkIp(rec.address, hostAllowed);
  }
  return (records.find((r) => r.family === 4) ?? records[0]).address;
}

/**
 * Strips JSONC comments (`// ...`, `/* ... *\/`) and trailing commas outside string literals
 * so standard `.devcontainer/devcontainer.json` files parse cleanly with zero dependencies.
 */
export function stripJsoncComments(input: string): string {
  let out = "";
  let inString = false;
  let escape = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    const next = i + 1 < input.length ? input[i + 1] : "";

    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < input.length && input[i] !== "\n") i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < input.length && !(input[i] === "*" && input[i + 1] === "/")) i += 1;
      i = Math.min(input.length, i + 2);
      continue;
    }

    out += ch;
    i += 1;
  }

  // Remove trailing commas before `}` or `]` outside strings
  let cleaned = "";
  inString = false;
  escape = false;
  for (let j = 0; j < out.length; j++) {
    const ch = out[j];
    if (inString) {
      cleaned += ch;
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k])) k += 1;
      if (k < out.length && (out[k] === "}" || out[k] === "]")) {
        continue;
      }
    }
    cleaned += ch;
  }
  return cleaned;
}

/**
 * Converts a devcontainer lifecycle command (`string | string[] | Record<string, string | string[]>`)
 * into a single POSIX `/bin/sh` script string.
 */
function checkedCommand(script: string): string {
  if (script.length > 2000 || script.includes("\0")) throw new Error("Invalid devcontainer command (max 2000 characters)");
  return script;
}

export function formatDevcontainerCommand(spec: unknown): string | undefined {
  if (typeof spec === "string") {
    const trimmed = spec.trim();
    return trimmed ? checkedCommand(trimmed) : undefined;
  }
  if (Array.isArray(spec)) {
    if (!spec.length) return undefined;
    if (!spec.every((part) => typeof part === "string")) throw new Error("Expected a string argument list");
    return checkedCommand(spec.map(shellSingleQuote).join(" "));
  }
  if (spec && typeof spec === "object") {
    const cmds: string[] = [];
    for (const val of Object.values(spec as Record<string, unknown>)) {
      const formatted = formatDevcontainerCommand(val);
      if (formatted) cmds.push(formatted);
    }
    if (cmds.length === 0) return undefined;
    return checkedCommand(cmds.join(" && "));
  }
  return undefined;
}

function parseForwardPorts(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const ports = new Set<number>();
  for (const item of raw) {
    let n = NaN;
    if (typeof item === "number") {
      n = item;
    } else if (typeof item === "string") {
      const last = item.trim().split(":").pop() || "";
      if (/^\d+$/.test(last)) n = Number.parseInt(last, 10);
    }
    if (Number.isInteger(n) && n >= 1 && n <= 65535) {
      ports.add(n);
    }
  }
  return [...ports].slice(0, 24);
}

function sanitizeEnvMap(raw: unknown, workspaceFolder: string): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k)) continue;
    if (typeof v !== "string") continue;
    // Substitute standard Dev Container workspace variables; strip ${localEnv:...} so host env is never leaked
    const resolved = v
      .replace(/\$\{containerWorkspaceFolder\}/g, workspaceFolder)
      .replace(/\$\{localWorkspaceFolder\}/g, workspaceFolder)
      .replace(/\$\{localEnv:[^}]+\}/g, "");
    out[k] = resolved.slice(0, 1024);
  }
  return out;
}

/**
 * Parses a `.devcontainer/devcontainer.json` (JSONC) document into a normalized Kernbox descriptor.
 */
export function parseDevcontainerJson(
  raw: string,
  opts?: { sourcePath?: string; workspaceFolder?: string }
): ParsedDevcontainerConfig {
  const stripped = stripJsoncComments(raw);
  const parsed = JSON.parse(stripped) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("devcontainer.json must be a JSON object");
  }

  const workspaceFolder =
    typeof parsed.workspaceFolder === "string" && parsed.workspaceFolder.trim().startsWith("/")
      ? parsed.workspaceFolder.trim().slice(0, 200)
      : opts?.workspaceFolder || "/work";

  const image = typeof parsed.image === "string" && parsed.image.trim() ? parsed.image.trim().slice(0, 512) : undefined;
  const name = typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim().slice(0, 64) : undefined;
  const remoteUser =
    typeof parsed.remoteUser === "string" && /^[a-z_][a-z0-9_-]{0,31}$/i.test(parsed.remoteUser.trim())
      ? parsed.remoteUser.trim()
      : undefined;

  const containerEnv = sanitizeEnvMap(parsed.containerEnv, workspaceFolder);
  const remoteEnv = sanitizeEnvMap(parsed.remoteEnv, workspaceFolder);
  const forwardPorts = parseForwardPorts(parsed.forwardPorts);

  const postCreateCommand = formatDevcontainerCommand(parsed.postCreateCommand ?? parsed.onCreateCommand);
  const postStartCommand = formatDevcontainerCommand(parsed.postStartCommand ?? parsed.postAttachCommand);

  const vscodeExtensions: string[] = [];
  const customizations = parsed.customizations as Record<string, unknown> | undefined;
  const vscode = customizations?.vscode as Record<string, unknown> | undefined;
  const rawExts = Array.isArray(vscode?.extensions)
    ? vscode.extensions
    : Array.isArray(parsed.extensions)
      ? parsed.extensions
      : [];
  for (const ext of rawExts) {
    if (typeof ext === "string" && ext.trim() && vscodeExtensions.length < 32) {
      vscodeExtensions.push(ext.trim().slice(0, 128));
    }
  }

  return {
    ...(opts?.sourcePath ? { sourcePath: opts.sourcePath } : {}),
    ...(name ? { name } : {}),
    ...(image ? { image } : {}),
    forwardPorts,
    containerEnv,
    remoteEnv,
    ...(postCreateCommand ? { postCreateCommand } : {}),
    ...(postStartCommand ? { postStartCommand } : {}),
    ...(remoteUser ? { remoteUser } : {}),
    workspaceFolder,
    vscodeExtensions
  };
}

/**
 * Searches a cloned repository directory for `.devcontainer/devcontainer.json`, `.devcontainer.json`,
 * or `.devcontainer/<subdir>/devcontainer.json` without following symlinks outside `repoDir`.
 */
export async function discoverDevcontainerInDir(
  repoDir: string,
  workspaceFolder = "/work"
): Promise<ParsedDevcontainerConfig | null> {
  const resolvedRoot = await fsp.realpath(repoDir);
  const candidates = [".devcontainer/devcontainer.json", ".devcontainer.json"];

  const devcontainerDir = path.join(repoDir, ".devcontainer");
  const subEntries = await fsp.readdir(devcontainerDir, { withFileTypes: true }).catch(() => []);
  subEntries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of subEntries) {
    if (entry.isDirectory() && !entry.name.startsWith(".")) {
      candidates.push(path.posix.join(".devcontainer", entry.name, "devcontainer.json"));
    }
  }

  for (const rel of candidates) {
    const abs = path.join(repoDir, rel);
    const st = await fsp.lstat(abs).catch(() => null);
    if (!st || !st.isFile() || st.size > 256 * 1024) continue;
    const real = await fsp.realpath(abs).catch(() => null);
    if (!real || !real.startsWith(resolvedRoot + path.sep)) continue;
    const raw = await fsp.readFile(real, "utf8");
    return parseDevcontainerJson(raw, { sourcePath: rel, workspaceFolder });
  }
  return null;
}

/**
 * Removes any symlinks inside `dir` whose resolved target escapes `dir` and verifies total repo size.
 */
async function sanitizeClonedTree(rootDir: string, maxBytes: number): Promise<{ files: number; bytes: number }> {
  const realRoot = await fsp.realpath(rootDir);
  let files = 0;
  let bytes = 0;

  const walk = async (curDir: string): Promise<void> => {
    const entries = await fsp.readdir(curDir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(curDir, entry.name);
      if (entry.isSymbolicLink()) {
        const linkTarget = await fsp.readlink(full);
        const resolved = await fsp.realpath(full).catch(() => null);
        if (path.isAbsolute(linkTarget) || !resolved || (resolved !== realRoot && !resolved.startsWith(realRoot + path.sep))) {
          await fsp.unlink(full);
        }
        continue;
      }
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const st = await fsp.lstat(full);
        files += 1;
        bytes += st.size;
        if (bytes > maxBytes) {
          throw new Error(`Cloned repository exceeds maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MiB)`);
        }
      }
    }
  };

  await walk(rootDir);
  return { files, bytes };
}

/**
 * Generates a `/etc/profile.d/kernbox-devcontainer-env.sh` export script from devcontainer env maps.
 */
export function buildDevcontainerEnvScript(cfg: ParsedDevcontainerConfig): string {
  const merged = { ...cfg.containerEnv, ...cfg.remoteEnv };
  const lines = ["# Generated by Kernbox Devcontainer Importer"];
  for (const [k, v] of Object.entries(merged)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;
    if (k === "PATH") {
      lines.push(`export PATH=${shellSingleQuote(v)}:"$PATH"`);
    } else {
      lines.push(`export ${k}=${shellSingleQuote(v)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Shallow-clones an SSRF-validated HTTPS Git repository into `targetDir` with `protocol.file/ext/ssh`
 * disabled, `http.followRedirects=false`, optional bearer/basic token via `http.extraHeader` (never
 * persisted in `.git/config`), and post-clone symlink escape sanitization.
 */
export async function cloneGitRepoIntoDir(
  opts: GitCloneOptions
): Promise<{ parsed: ParsedGitRepoUrl; branch?: string; files: number; bytes: number }> {
  const log = opts.onLog ?? (() => {});
  const parsed = parseGitRepoUrl(opts.repoUrl, { allowInsecureHttp: opts.allowInsecureHttp });
  const branch = sanitizeGitBranch(opts.branch);
  const url = new URL(parsed.cloneUrl);
  if (opts.token && url.protocol !== "https:") throw new Error("Git tokens require HTTPS");
  const address = await assertGitHostAllowed(parsed.hostname, {
    allowPrivateNetwork: opts.allowPrivateNetwork,
    allowedPrivateHosts: opts.allowedPrivateHosts
  });

  await fsp.mkdir(path.dirname(opts.targetDir), { recursive: true });
  // Always reserve a fresh directory. Never remove a caller's existing files.
  await fsp.mkdir(opts.targetDir, { mode: 0o700 });
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    LC_ALL: "C",
    HOME: "/dev/null",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/bin/false",
    GIT_ALLOW_PROTOCOL: url.protocol.slice(0, -1)
  };
  const args = ["-c", "http.followRedirects=false", "-c", "core.hooksPath=/dev/null"];
  if (!net.isIP(parsed.hostname.replace(/^\[|\]$/g, ""))) {
    // Prevent a second lookup by libcurl after the private-network check.
    const { stdout } = await execFileAsync("git", ["help", "--config"], { env, timeout: 5000 });
    if (!/^http\.curloptResolve$/im.test(stdout)) throw new Error("Upgrade Git to a version supporting http.curloptResolve");
    const port = url.port || (url.protocol === "https:" ? "443" : "80");
    args.push("-c", `http.curloptResolve=${url.hostname}:${port}:${net.isIPv6(address) ? "[" + address + "]" : address}`);
  }
  if (opts.token?.trim()) {
    const basic = Buffer.from(`x-access-token:${opts.token.trim()}`).toString("base64");
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = `http.${url.origin}.extraHeader`;
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${basic}`;
  }
  args.push("clone", "--single-branch", "--no-recurse-submodules");
  if (branch) args.push("--branch", branch);
  const clone = (shallow: boolean) => execFileAsync(
    "git", [...args, ...(shallow ? ["--depth", "1"] : []), "--", parsed.cloneUrl, opts.targetDir],
    { env, cwd: path.dirname(opts.targetDir), timeout: opts.timeoutMs ?? 120_000, maxBuffer: 4 * 1024 * 1024 }
  );

  log(`[git] Cloning ${parsed.displayUrl}${branch ? " (" + branch + ")" : ""}...`);
  try {
    try {
      await clone(true);
    } catch (err) {
      if (!/dumb http transport does not support shallow/i.test(String(err))) throw err;
      await clone(false);
    }
  } catch (err) {
    // Neither command diagnostics nor a remote server's response belong in the job log.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new Error("Git is not installed");
    throw new Error("Git clone failed. Check the repository URL, branch and access permissions.");
  }

  const stats = await sanitizeClonedTree(opts.targetDir, opts.maxBytes ?? 512 * 1024 * 1024);
  log(`[git] Cloned ${stats.files} files (${Math.max(1, Math.round(stats.bytes / 1024))} KiB).`);
  return { parsed, branch, ...stats };
}
