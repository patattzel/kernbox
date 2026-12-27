import { Agent } from "undici";
import type { OciTokenTrust } from "./config.js";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { isAllowedPrivateHost, isBlockedIp, isMetadataOrLinkLocalIp } from "./safe-wisp.js";

const execFileAsync = promisify(execFile);

const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json"
].join(", ");

const DEFAULT_MAX_UNPACKED_BYTES = 1536 * 1024 * 1024; // 1.5 GiB unpacked rootfs safety cap
const MAX_REDIRECTS = 6;
const MAX_TAR_ENTRIES = 120_000;

export interface ParsedOciImageRef {
  raw: string;
  registry: string;
  repository: string;
  reference: string;
  isDigest: boolean;
  canonical: string;
  suggestedName: string;
}

export interface OciRegistryAuth {
  username?: string;
  password?: string;
}

interface RegistryNetworkOptions {
  allowPrivateNetwork?: boolean;
  allowedPrivateHosts?: readonly string[];
  allowInsecureHttp?: boolean;
  tokenTrust?: readonly OciTokenTrust[];
}

export interface OciImportOptions extends RegistryNetworkOptions {
  image: string;
  outputExt4Path: string;
  tempDir?: string;
  distroSlug?: string;
  auth?: OciRegistryAuth;
  maxUnpackedBytes?: number;
  onLog?: (line: string) => void;
}

export interface OciImportResult {
  image: string;
  canonicalRef: string;
  digest: string;
  distroKey: string;
  imageId: string;
  ext4Path: string;
  ext4Bytes: number;
  unpackedBytes: number;
  layerCount: number;
  env: string[];
  workingDir: string;
  entrypoint: string[];
  cmd: string[];
  exposedPorts: number[];
  defaultStartupCommand: string;
}

/**
 * Parses an OCI/Docker image reference such as:
 *   `python:3.12-alpine`, `ghcr.io/owner/app:v1.2`, `ubuntu@sha256:...`, `localhost:5000/img:dev`
 */
export function parseOciImageRef(rawInput: string): ParsedOciImageRef {
  const raw = rawInput.trim();
  if (!raw || raw.length > 512 || /[\s\r\n\0]/.test(raw)) {
    throw new Error("Invalid OCI image reference");
  }

  let refPart = raw;
  let reference = "latest";
  let isDigest = false;

  const atIdx = refPart.indexOf("@");
  if (atIdx >= 0) {
    reference = refPart.slice(atIdx + 1);
    refPart = refPart.slice(0, atIdx);
    isDigest = true;
    if (!/^sha256:[a-f0-9]{64}$/.test(reference)) {
      throw new Error("Invalid OCI digest reference (expected @sha256:<64-hex>)");
    }
  } else {
    const lastSlash = refPart.lastIndexOf("/");
    const lastColon = refPart.lastIndexOf(":");
    if (lastColon > lastSlash) {
      reference = refPart.slice(lastColon + 1);
      refPart = refPart.slice(0, lastColon);
      if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(reference)) {
        throw new Error(`Invalid OCI image tag: ${reference}`);
      }
    }
  }

  const parts = refPart.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) {
    throw new Error(`Invalid OCI repository path: ${raw}`);
  }

  let registry = "registry-1.docker.io";
  let repository: string;

  if (parts.length === 1) {
    repository = `library/${parts[0]}`;
  } else if (parts[0].includes(".") || parts[0].includes(":") || parts[0] === "localhost") {
    registry = parts[0] === "docker.io" || parts[0] === "index.docker.io" ? "registry-1.docker.io" : parts[0];
    repository = parts.slice(1).join("/");
    if (registry === "registry-1.docker.io" && !repository.includes("/")) {
      repository = `library/${repository}`;
    }
  } else {
    repository = parts.join("/");
  }

  repository = repository.toLowerCase();
  if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/.test(repository)) {
    throw new Error(`Invalid OCI repository name: ${repository}`);
  }

  const repoLeaf = repository.split("/").pop() || "oci";
  const tagSlug = isDigest ? reference.slice(7, 15) : reference.toLowerCase().replace(/[^a-z0-9.-]+/g, "-");
  const suggestedName = `${repoLeaf}-${tagSlug}`
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "oci-image";

  const canonical = isDigest
    ? `${registry}/${repository}@${reference}`
    : `${registry}/${repository}:${reference}`;

  return { raw, registry, repository, reference, isDigest, canonical, suggestedName };
}

function resolveMkfsExt4(): string {
  for (const dir of ["/sbin", "/usr/sbin", "/bin", "/usr/bin"]) {
    const candidate = path.join(dir, "mkfs.ext4");
    if (fs.existsSync(candidate)) return candidate;
  }
  return "mkfs.ext4";
}

async function assertSafeRegistryUrl(
  rawUrl: string,
  opts: RegistryNetworkOptions
) {
  const url = new URL(rawUrl);
  if (url.protocol !== "https:" && !(opts.allowInsecureHttp && url.protocol === "http:")) {
    throw new Error(`Refusing non-HTTPS registry URL: ${url.origin}`);
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || url.username || url.password) throw new Error("Invalid registry URL");
  if (url.protocol === "http:" && host !== "127.0.0.1" && host !== "localhost") {
    throw new Error("Insecure OCI HTTP is limited to local test registries");
  }

  const allowPrivate = Boolean(opts.allowPrivateNetwork);
  const hostAllowedPrivate = !net.isIP(host) && isAllowedPrivateHost(host, opts.allowedPrivateHosts ?? []);

  if (net.isIP(host)) {
    if (isMetadataOrLinkLocalIp(host)) {
      throw new Error(`Blocked metadata/link-local registry IP: ${host}`);
    }
    if (!allowPrivate && isBlockedIp(host)) {
      throw new Error(`Blocked private registry IP: ${host}`);
    }
    return { url, host, addresses: [{ address: host, family: net.isIP(host) }] };
  }

  const resolved = await dns.lookup(host, { all: true });
  if (resolved.length === 0) {
    throw new Error(`Could not resolve registry host: ${host}`);
  }
  for (const r of resolved) {
    if (isMetadataOrLinkLocalIp(r.address)) {
      throw new Error(`Blocked metadata/link-local IP (${r.address}) for registry host ${host}`);
    }
    if (!allowPrivate && !hostAllowedPrivate && isBlockedIp(r.address)) {
      throw new Error(`Blocked private IP (${r.address}) for registry host ${host}`);
    }
  }
  return { url, host, addresses: resolved };
}

// Keep the hostname for Host, TLS SNI and certificate checks. Never re-resolve it at connect time.
async function fetchPinned(target: Awaited<ReturnType<typeof assertSafeRegistryUrl>>, init: RequestInit) {
  const { url, host, addresses } = target;
  const dispatcher = new Agent({
    connect: {
      lookup(name, options, callback) {
        if (name.toLowerCase() !== host) return callback(new Error("Unexpected OCI connection host"), "", 0);
        if (options.all) return callback(null, addresses);
        const selected = addresses.find(a => !options.family || a.family === options.family);
        if (!selected) return callback(new Error("No approved OCI address for this family"), "", 0);
        callback(null, selected.address, selected.family);
      }
    }
  });
  try {
    const request = { ...init, redirect: "manual" as const, dispatcher };
    return await fetch(url.toString(), request);
  } finally {
    // Graceful close drains the streaming response without keeping a reusable pool.
    void dispatcher.close().catch(() => dispatcher.destroy());
  }
}

function parseWwwAuthenticateBearer(header: string): { realm: string; service?: string; scope?: string } | null {
  if (!/^Bearer\s+/i.test(header)) return null;
  const body = header.replace(/^Bearer\s+/i, "");
  const params: Record<string, string> = {};
  const re = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    params[m[1].toLowerCase()] = m[2];
  }
  if (!params.realm) return null;
  return { realm: params.realm, service: params.service, scope: params.scope };
}

async function safeFetchFollowingRedirects(
  initialUrl: string,
  init: RequestInit,
  ssrfOpts: RegistryNetworkOptions,
  tokenOrigin?: string
): Promise<Response> {
  let currentUrl = initialUrl;
  let currentHeaders = new Headers(init.headers ?? {});

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (tokenOrigin && new URL(currentUrl).origin !== tokenOrigin) {
      throw new Error("Refusing cross-origin OCI token redirect");
    }
    const target = await assertSafeRegistryUrl(currentUrl, ssrfOpts);
    const safeUrl = target.url;
    const res = await fetchPinned(target, { ...init, headers: currentHeaders });

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) return res;
      await res.body?.cancel();
      const nextUrl = new URL(loc, safeUrl).toString();
      // Drop Authorization header when crossing origins (e.g., Registry -> S3/R2 blob CDN)
      const nextOrigin = new URL(nextUrl).origin;
      if (nextOrigin !== safeUrl.origin) {
        currentHeaders = new Headers(currentHeaders);
        currentHeaders.delete("authorization");
      }
      currentUrl = nextUrl;
      continue;
    }
    return res;
  }
  throw new Error("Too many redirects while fetching from OCI registry");
}

// Registry credentials are scoped to an exact origin. Docker Hub uses a separate token service.
export function canSendRegistryCredentials(registry: URL, realm: URL, trust: readonly OciTokenTrust[] = []): boolean {
  if (registry.protocol !== "https:" || realm.username || realm.password || realm.protocol !== "https:") return false;
  return registry.origin === realm.origin ||
    trust.some(pair => pair.registry === registry.origin && pair.tokenOrigin === realm.origin) ||
    (registry.origin === "https://registry-1.docker.io" && realm.origin === "https://auth.docker.io");
}

class OciRegistryClient {
  private readonly scheme: "https" | "http";
  private readonly tokenCache = new Map<string, string>();
  constructor(
    private readonly registry: string,
    private readonly auth?: OciRegistryAuth,
    private readonly ssrfOpts: RegistryNetworkOptions = {}
  ) {
    const hostname = new URL(`https://${registry}`).hostname;
    this.scheme = ssrfOpts.allowInsecureHttp && ["127.0.0.1", "localhost"].includes(hostname) ? "http" : "https";
  }

  private basicAuthHeader(): string | null {
    if (!this.auth?.username && !this.auth?.password) return null;
    if (this.scheme !== "https") throw new Error("OCI credentials require HTTPS");
    const creds = `${this.auth.username ?? ""}:${this.auth.password ?? ""}`;
    return `Basic ${Buffer.from(creds, "utf8").toString("base64")}`;
  }

  private async fetchBearerToken(challenge: { realm: string; service?: string; scope?: string }): Promise<string> {
    const tokenUrl = new URL(challenge.realm);
    if (challenge.service) tokenUrl.searchParams.set("service", challenge.service);
    if (challenge.scope) tokenUrl.searchParams.set("scope", challenge.scope);

    const headers = new Headers({ accept: "application/json" });
    const basic = this.basicAuthHeader();
    if (basic) {
      const registry = new URL(`${this.scheme}://${this.registry}`);
      if (!canSendRegistryCredentials(registry, tokenUrl, this.ssrfOpts.tokenTrust)) {
        throw new Error("Refusing to send credentials to an untrusted OCI token service");
      }
      headers.set("authorization", basic);
    }

    const res = await safeFetchFollowingRedirects(tokenUrl.toString(), { method: "GET", headers }, this.ssrfOpts, tokenUrl.origin);
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`OCI registry token auth failed (${res.status}) at ${tokenUrl.origin}`);
    }
    const json = (await res.json()) as { token?: string; access_token?: string };
    const tok = json.token || json.access_token || "";
    if (!tok) {
      throw new Error("OCI registry token response did not contain a token");
    }
    return tok;
  }

  async request(apiPath: string, accept?: string): Promise<Response> {
    const url = `${this.scheme}://${this.registry}${apiPath}`;
    const cacheKey = `${this.registry}|${apiPath.split("/").slice(0, 4).join("/")}`;

    const makeHeaders = (bearer?: string, basic?: string) => {
      const h = new Headers();
      if (accept) h.set("accept", accept);
      if (bearer) h.set("authorization", `Bearer ${bearer}`);
      else if (basic) h.set("authorization", basic);
      return h;
    };

    const cachedTok = this.tokenCache.get(cacheKey);
    let res = await safeFetchFollowingRedirects(url, { method: "GET", headers: makeHeaders(cachedTok) }, this.ssrfOpts);

    if (res.status === 401) {
      const wwwAuth = res.headers.get("www-authenticate") || "";
      const challenge = parseWwwAuthenticateBearer(wwwAuth);
      if (challenge) {
        await res.body?.cancel();
        const freshTok = await this.fetchBearerToken(challenge);
        this.tokenCache.set(cacheKey, freshTok);
        res = await safeFetchFollowingRedirects(url, { method: "GET", headers: makeHeaders(freshTok) }, this.ssrfOpts);
      } else if (/^Basic/i.test(wwwAuth)) {
        const basic = this.basicAuthHeader();
        if (basic) {
          await res.body?.cancel();
          res = await safeFetchFollowingRedirects(url, { method: "GET", headers: makeHeaders(undefined, basic) }, this.ssrfOpts);
        }
      }
    }

    if (!res.ok) {
      const snippet = (await res.text().catch(() => "")).slice(0, 300);
      throw new Error(`OCI registry returned HTTP ${res.status} for ${apiPath}${snippet ? `: ${snippet}` : ""}`);
    }
    return res;
  }
}

function parseTarOctal(buf: Buffer): number {
  // Handle GNU base-256 binary encoding (high bit set)
  if (buf.length > 0 && (buf[0] & 0x80) !== 0) {
    let val = 0;
    for (let i = 1; i < buf.length; i++) {
      val = val * 256 + buf[i];
    }
    return val;
  }
  const str = buf.toString("ascii").replace(/\0.*$/, "").trim();
  if (!str) return 0;
  return Number.parseInt(str, 8);
}

function sanitizeTarRelPath(rawName: string): string | null {
  let clean = rawName.replace(/\\/g, "/").replace(/^\/+/, "");
  while (clean.startsWith("./")) clean = clean.slice(2);
  clean = clean.replace(/\/+$/, "");
  if (!clean || clean === ".") return null;
  const parts = clean.split("/").filter(Boolean);
  if (parts.some((seg) => seg === "." || seg === ".." || seg.includes("\0"))) {
    throw new Error(`Unsafe tar entry path rejected: ${rawName}`);
  }
  return parts.join("/");
}

async function ensureSafeParentDir(rootDir: string, relPath: string): Promise<string> {
  const parts = relPath.split("/");
  let cur = rootDir;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = path.join(cur, parts[i]);
    const st = await fsp.lstat(cur).catch(() => null);
    if (st) {
      if (st.isSymbolicLink()) {
        // Follow internal symlink only if it resolves safely inside rootDir; otherwise remove and replace with dir
        const target = await fsp.readlink(cur);
        const resolved = path.resolve(path.dirname(cur), target.startsWith("/") ? path.join(rootDir, target.slice(1)) : target);
        if (resolved === rootDir || resolved.startsWith(rootDir + path.sep)) {
          cur = resolved;
          await fsp.mkdir(cur, { recursive: true });
          continue;
        }
        await fsp.rm(cur, { recursive: true, force: true });
        await fsp.mkdir(cur, { recursive: true });
      } else if (!st.isDirectory()) {
        await fsp.rm(cur, { force: true });
        await fsp.mkdir(cur, { recursive: true });
      }
    } else {
      await fsp.mkdir(cur, { recursive: true });
    }
  }
  return path.join(cur, parts[parts.length - 1]);
}

function parsePaxAttributes(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  const text = buf.toString("utf8");
  let pos = 0;
  while (pos < text.length) {
    const sp = text.indexOf(" ", pos);
    if (sp < 0) break;
    const len = Number.parseInt(text.slice(pos, sp), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const record = text.slice(sp + 1, pos + len);
    const eq = record.indexOf("=");
    if (eq > 0) {
      out[record.slice(0, eq)] = record.slice(eq + 1).replace(/\n$/, "");
    }
    pos += len;
  }
  return out;
}

/**
 * Unpacks a single OCI tar layer (raw, gzip, or zstd) safely into `stagingDir`,
 * applying OCI whiteout semantics (`.wh..wh..opq` & `.wh.<name>`) and enforcing size/entry caps.
 */
export async function extractOciTarLayer(
  layerFilePath: string,
  stagingDir: string,
  state: { totalBytes: number; totalEntries: number; maxBytes: number }
): Promise<void> {
  // Detect compression via magic bytes (gzip: 1f 8b, zstd: 28 b5 2f fd, else raw tar)
  const magicFh = await fsp.open(layerFilePath, "r");
  const magic = Buffer.alloc(4);
  try {
    await magicFh.read(magic, 0, 4, 0);
  } finally {
    await magicFh.close();
  }

  let tarPath = layerFilePath;
  let tempTarPath: string | null = null;
  if (magic[0] === 0x1f && magic[1] === 0x8b) {
    tempTarPath = `${layerFilePath}.tar`;
    await pipeline(fs.createReadStream(layerFilePath), zlib.createGunzip(), fs.createWriteStream(tempTarPath));
    tarPath = tempTarPath;
  } else if (magic[0] === 0x28 && magic[1] === 0xb5 && magic[2] === 0x2f && magic[3] === 0xfd) {
    tempTarPath = `${layerFilePath}.tar`;
    const zstdFn = (zlib as unknown as { createZstdDecompress?: () => NodeJS.ReadWriteStream }).createZstdDecompress;
    if (typeof zstdFn !== "function") {
      throw new Error("Node runtime does not support zstd OCI layer decompression (requires Node >= 24)");
    }
    await pipeline(fs.createReadStream(layerFilePath), zstdFn(), fs.createWriteStream(tempTarPath));
    tarPath = tempTarPath;
  }

  const deferredHardlinks: Array<{ linkPath: string; targetRel: string }> = [];

  try {
    const fh = await fsp.open(tarPath, "r");
    try {
      const stat = await fh.stat();
      let offset = 0;
      const headerBuf = Buffer.alloc(512);
      let paxPath: string | null = null;
      let paxLinkPath: string | null = null;
      let paxSize: number | null = null;
      let gnuLongName: string | null = null;
      let gnuLongLink: string | null = null;

      while (offset + 512 <= stat.size) {
        const { bytesRead } = await fh.read(headerBuf, 0, 512, offset);
        if (bytesRead < 512) break;
        if (headerBuf.every((b) => b === 0)) break;

        const rawName = headerBuf.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
        const mode = parseTarOctal(headerBuf.subarray(100, 108)) & 0o7777;
        const rawSize = parseTarOctal(headerBuf.subarray(124, 136));
        const typeFlag = String.fromCharCode(headerBuf[156] || 48);
        const rawLinkName = headerBuf.subarray(157, 257).toString("utf8").replace(/\0.*$/, "");
        const rawPrefix = headerBuf.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");

        const effectiveSize = paxSize ?? rawSize;
        if (!Number.isFinite(effectiveSize) || effectiveSize < 0) {
          throw new Error("Invalid OCI tar entry size");
        }
        const dataOffset = offset + 512;
        const paddedSize = Math.ceil(effectiveSize / 512) * 512;
        const nextOffset = dataOffset + paddedSize;
        if (dataOffset + effectiveSize > stat.size) {
          throw new Error("Truncated OCI tar layer");
        }

        if (typeFlag === "L") {
          const buf = Buffer.alloc(effectiveSize);
          await fh.read(buf, 0, effectiveSize, dataOffset);
          gnuLongName = buf.toString("utf8").replace(/\0+$/, "");
          offset = nextOffset;
          continue;
        }
        if (typeFlag === "K") {
          const buf = Buffer.alloc(effectiveSize);
          await fh.read(buf, 0, effectiveSize, dataOffset);
          gnuLongLink = buf.toString("utf8").replace(/\0+$/, "");
          offset = nextOffset;
          continue;
        }
        if (typeFlag === "x" || typeFlag === "g") {
          const buf = Buffer.alloc(effectiveSize);
          await fh.read(buf, 0, effectiveSize, dataOffset);
          if (typeFlag === "x") {
            const attrs = parsePaxAttributes(buf);
            if (attrs.path) paxPath = attrs.path;
            if (attrs.linkpath) paxLinkPath = attrs.linkpath;
            if (attrs.size) {
              const parsed = Number.parseInt(attrs.size, 10);
              if (Number.isFinite(parsed) && parsed >= 0) paxSize = parsed;
            }
          }
          offset = nextOffset;
          continue;
        }

        const effectiveName = paxPath ?? gnuLongName ?? (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
        const effectiveLink = paxLinkPath ?? gnuLongLink ?? rawLinkName;
        paxPath = null;
        paxLinkPath = null;
        paxSize = null;
        gnuLongName = null;
        gnuLongLink = null;

        const relPath = sanitizeTarRelPath(effectiveName);
        offset = nextOffset;
        if (!relPath) continue;

        state.totalEntries += 1;
        if (state.totalEntries > MAX_TAR_ENTRIES) {
          throw new Error(`OCI image exceeds maximum file entry limit (${MAX_TAR_ENTRIES})`);
        }

        const baseName = path.posix.basename(relPath);
        const dirRel = path.posix.dirname(relPath);

        // OCI Whiteout handling (https://github.com/opencontainers/image-spec/blob/main/layer.md#whiteouts)
        if (baseName === ".wh..wh..opq") {
          const dirAbs = dirRel === "." ? stagingDir : path.join(stagingDir, dirRel);
          const children = await fsp.readdir(dirAbs).catch(() => []);
          for (const child of children) {
            await fsp.rm(path.join(dirAbs, child), { recursive: true, force: true });
          }
          continue;
        }
        if (baseName.startsWith(".wh.")) {
          const targetName = baseName.slice(4);
          if (targetName && targetName !== "." && targetName !== "..") {
            const targetRel = dirRel === "." ? targetName : `${dirRel}/${targetName}`;
            const targetAbs = path.join(stagingDir, targetRel);
            if (targetAbs.startsWith(stagingDir + path.sep)) {
              await fsp.rm(targetAbs, { recursive: true, force: true });
            }
          }
          continue;
        }

        const absPath = await ensureSafeParentDir(stagingDir, relPath);
        if (!absPath.startsWith(stagingDir + path.sep)) {
          throw new Error(`Tar entry escapes staging directory: ${relPath}`);
        }

        if (typeFlag === "5") {
          // Directory
          const existing = await fsp.lstat(absPath).catch(() => null);
          if (existing && !existing.isDirectory()) {
            await fsp.rm(absPath, { recursive: true, force: true });
          }
          await fsp.mkdir(absPath, { recursive: true });
          if (mode) await fsp.chmod(absPath, mode | 0o700).catch(() => {});
        } else if (typeFlag === "0" || typeFlag === "\0") {
          // Regular file
          state.totalBytes += effectiveSize;
          if (state.totalBytes > state.maxBytes) {
            throw new Error(`OCI image exceeds maximum unpacked size (${Math.round(state.maxBytes / (1024 * 1024))} MiB)`);
          }
          await fsp.rm(absPath, { recursive: true, force: true }).catch(() => {});
          const outFh = await fsp.open(absPath, "w", (mode & 0o777) || 0o644);
          try {
            const copyBuf = Buffer.allocUnsafe(Math.min(256 * 1024, Math.max(4096, effectiveSize)));
            let remaining = effectiveSize;
            let readPos = dataOffset;
            while (remaining > 0) {
              const toRead = Math.min(copyBuf.length, remaining);
              const r = await fh.read(copyBuf, 0, toRead, readPos);
              if (r.bytesRead <= 0) break;
              await outFh.write(copyBuf, 0, r.bytesRead);
              readPos += r.bytesRead;
              remaining -= r.bytesRead;
            }
          } finally {
            await outFh.close();
          }
          await fsp.chmod(absPath, (mode & 0o777) || 0o644).catch(() => {});
        } else if (typeFlag === "2") {
          // Symlink (preserved verbatim for the guest rootfs)
          await fsp.rm(absPath, { recursive: true, force: true }).catch(() => {});
          await fsp.symlink(effectiveLink, absPath);
        } else if (typeFlag === "1") {
          // Hardlink inside rootfs
          const targetRel = sanitizeTarRelPath(effectiveLink);
          if (targetRel) {
            deferredHardlinks.push({ linkPath: absPath, targetRel });
          }
        }
        // Device nodes (typeFlag 3, 4, 6) are skipped cleanly (unkernel mounts devtmpfs at /dev)
      }
    } finally {
      await fh.close();
    }

    for (const hl of deferredHardlinks) {
      const targetAbs = path.join(stagingDir, hl.targetRel);
      if (targetAbs.startsWith(stagingDir + path.sep) && fs.existsSync(targetAbs)) {
        await fsp.rm(hl.linkPath, { recursive: true, force: true }).catch(() => {});
        await fsp.link(targetAbs, hl.linkPath).catch(async () => {
          await fsp.copyFile(targetAbs, hl.linkPath).catch(() => {});
        });
      }
    }
  } finally {
    if (tempTarPath) {
      await fsp.rm(tempTarPath, { force: true }).catch(() => {});
    }
  }
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Injects unkernel's minimal distro metadata (`/usr/lib/kw-distro`, `/usr/lib/kw-image`),
 * universal BusyBox-backed `/usr/local/sbin/kw-init`, OCI environment profile, and `user` account
 * so any `linux/arm64` OCI rootfs boots cleanly under unkernel.
 */
async function injectUnkernelBootRuntime(
  stagingDir: string,
  opts: { distroKey: string; imageId: string; env: string[]; workingDir: string }
): Promise<void> {
  // Ensure required top-level directories exist for unkernel's initramfs mount --move & pivot_root
  const requiredDirs = [
    "dev",
    "proc",
    "sys",
    "run",
    "tmp",
    "data",
    "work",
    "shared",
    "etc",
    "etc/profile.d",
    "root",
    "home",
    "home/user",
    "usr",
    "usr/lib",
    "usr/local",
    "usr/local/bin",
    "usr/local/sbin"
  ];
  for (const rel of requiredDirs) {
    await fsp.mkdir(path.join(stagingDir, rel), { recursive: true }).catch(() => {});
  }

  // Verify a POSIX shell exists at /bin/sh (handle /usr/bin/sh usrmerge cases cleanly)
  const binSh = path.join(stagingDir, "bin", "sh");
  const usrBinSh = path.join(stagingDir, "usr", "bin", "sh");
  const hasBinSh = (await fsp.lstat(binSh).catch(() => null)) !== null;
  const hasUsrBinSh = (await fsp.lstat(usrBinSh).catch(() => null)) !== null;
  if (!hasBinSh && hasUsrBinSh) {
    await fsp.mkdir(path.join(stagingDir, "bin"), { recursive: true }).catch(() => {});
    await fsp.symlink("/usr/bin/sh", binSh).catch(() => {});
  } else if (!hasBinSh && !hasUsrBinSh) {
    throw new Error("OCI image does not contain /bin/sh (distroless/scratch images without a POSIX shell cannot boot an interactive sandbox)");
  }

  // Ensure /etc/passwd & /etc/group contain root (0) and user (1000)
  const passwdPath = path.join(stagingDir, "etc", "passwd");
  const existingPasswd = await fsp.readFile(passwdPath, "utf8").catch(() => "");
  const passwdLines = existingPasswd ? existingPasswd.split("\n").filter(Boolean) : [];
  if (!passwdLines.some((l) => l.startsWith("root:"))) {
    passwdLines.unshift("root:x:0:0:root:/root:/bin/sh");
  }
  if (!passwdLines.some((l) => l.startsWith("user:"))) {
    const hasBash =
      (await fsp.lstat(path.join(stagingDir, "bin", "bash")).catch(() => null)) !== null ||
      (await fsp.lstat(path.join(stagingDir, "usr", "bin", "bash")).catch(() => null)) !== null;
    const shell = hasBash ? "/bin/bash" : "/bin/sh";
    passwdLines.push(`user:x:1000:1000:Kernbox User:/home/user:${shell}`);
  }
  await fsp.writeFile(passwdPath, `${passwdLines.join("\n")}\n`, { mode: 0o644 });

  const groupPath = path.join(stagingDir, "etc", "group");
  const existingGroup = await fsp.readFile(groupPath, "utf8").catch(() => "");
  const groupLines = existingGroup ? existingGroup.split("\n").filter(Boolean) : [];
  if (!groupLines.some((l) => l.startsWith("root:"))) groupLines.unshift("root:x:0:");
  if (!groupLines.some((l) => l.startsWith("user:"))) groupLines.push("user:x:1000:");
  if (!groupLines.some((l) => l.startsWith("video:"))) groupLines.push("video:x:44:user");
  if (!groupLines.some((l) => l.startsWith("input:"))) groupLines.push("input:x:101:user");
  await fsp.writeFile(groupPath, `${groupLines.join("\n")}\n`, { mode: 0o644 });

  // Write unkernel distro markers (`/usr/lib/kw-distro` MUST match ^[a-z0-9]+$)
  await fsp.writeFile(path.join(stagingDir, "usr", "lib", "kw-distro"), `${opts.distroKey}\n`, { mode: 0o644 });
  await fsp.writeFile(path.join(stagingDir, "usr", "lib", "kw-image"), `${opts.imageId}\n`, { mode: 0o644 });

  // Persist OCI Config.Env so login shells & exec inherit PATH, PYTHON*, NODE_*, GOPATH, etc.
  const envExports: string[] = ["# Generated by Kernbox OCI Importer"];
  for (const entry of opts.env) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const key = entry.slice(0, eq).trim();
    const val = entry.slice(eq + 1);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (key === "PATH") {
      envExports.push(`export PATH=${shellSingleQuote(val)}:"$PATH":/run/kw/bin:/usr/lib/kw/bin`);
    } else {
      envExports.push(`export ${key}=${shellSingleQuote(val)}`);
    }
  }
  await fsp.writeFile(path.join(stagingDir, "etc", "profile.d", "kernbox-oci-env.sh"), `${envExports.join("\n")}\n`, {
    mode: 0o644
  });

  // Universal PID 1 init using unkernel's guaranteed `/run/kw-lower/bin/busybox sh`
  const kwInit = [
    "#!/run/kw-lower/bin/busybox sh",
    "# Kernbox universal PID 1 for imported OCI linux/arm64 images",
    "BB=/run/kw-lower/bin/busybox",
    "export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/run/kw/bin:/usr/lib/kw/bin",
    "[ -r /etc/profile.d/kernbox-oci-env.sh ] && . /etc/profile.d/kernbox-oci-env.sh",
    "[ -x /usr/lib/kw/rc ] && /usr/lib/kw/rc",
    "[ -x /usr/lib/kw/welcome ] && /usr/lib/kw/welcome",
    "[ -x /usr/lib/kw/net ] && /usr/lib/kw/net background",
    "action=",
    'trap \'action=poweroff\' USR1',
    'trap \'action=reboot\' USR2',
    ": > /run/kw-init",
    "export HOME=/root",
    "cd /root",
    "$BB setsid -c /usr/bin/kwbox tty login <>/dev/hvc0 >&0 2>&0 &",
    "{ [ -x /usr/lib/kw/net ] && /usr/lib/kw/net wait 2>/dev/null; exec /usr/bin/kwbox tty serve; } </dev/null &",
    "while [ -z \"$action\" ]; do",
    "  $BB sleep 1 &",
    "  wait $! || true",
    "done",
    "trap '' USR1 USR2",
    "$BB kill -TERM -1 2>/dev/null || true",
    "$BB sleep 0.2",
    "$BB kill -KILL -1 2>/dev/null || true",
    "[ -x /usr/lib/kw/shutdown ] && /usr/lib/kw/shutdown",
    'exec "$BB" "$action" -f'
  ].join("\n");

  const kwInitPath = path.join(stagingDir, "usr", "local", "sbin", "kw-init");
  await fsp.writeFile(kwInitPath, `${kwInit}\n`, { mode: 0o755 });
  await fsp.chmod(kwInitPath, 0o755);
}

function buildStartupCommandFromOciConfig(entrypoint: string[], cmd: string[], workingDir: string): string {
  const full = [...entrypoint, ...cmd].filter(Boolean);
  if (full.length === 0) return "";
  // Skip bare interactive shells (e.g. ["/bin/sh"], ["bash"], ["python3"] with no args)
  const base = path.posix.basename(full[0]);
  if (full.length === 1 && ["sh", "ash", "bash", "zsh", "dash", "fish"].includes(base)) {
    return "";
  }
  const cmdStr = full.map(shellSingleQuote).join(" ");
  if (workingDir && workingDir !== "/" && workingDir !== "/work") {
    return `cd ${shellSingleQuote(workingDir)} && ${cmdStr}`;
  }
  return cmdStr;
}

/**
 * Pulls a `linux/arm64` OCI image from any OCI Distribution v2 registry (Docker Hub, GHCR,
 * Quay, MCR, GCR, or private registries), verifies every layer's SHA-256 digest, applies OCI
 * whiteouts, injects unkernel's universal PID 1 boot layer, and builds a read-only ext4
 * `LABEL=kwroot` distro image completely unprivileged (no Docker daemon, no root, no FUSE).
 */
export async function importOciImageToExt4(opts: OciImportOptions): Promise<OciImportResult> {
  const log = opts.onLog ?? (() => {});
  const parsed = parseOciImageRef(opts.image);
  const maxUnpackedBytes = opts.maxUnpackedBytes ?? DEFAULT_MAX_UNPACKED_BYTES;
  log(`[oci] Resolving ${parsed.canonical} (linux/arm64)...`);
  const client = new OciRegistryClient(parsed.registry, opts.auth, opts);

  // 1. Fetch manifest (or multi-arch image index)
  const manifestRes = await client.request(`/v2/${parsed.repository}/manifests/${parsed.reference}`, MANIFEST_ACCEPT);
  let manifestDigest = manifestRes.headers.get("docker-content-digest") || "";
  let manifest = (await manifestRes.json()) as {
    mediaType?: string;
    manifests?: Array<{
      digest: string;
      mediaType?: string;
      platform?: { os?: string; architecture?: string; variant?: string };
    }>;
    config?: { digest: string; size?: number; mediaType?: string };
    layers?: Array<{ digest: string; size?: number; mediaType?: string }>;
  };

  if (Array.isArray(manifest.manifests) && manifest.manifests.length > 0) {
    // Select linux/arm64 (preferring variant v8 or unset, excluding attestation manifests)
    const arm64Candidates = manifest.manifests.filter(
      (m) =>
        m.platform?.os === "linux" &&
        (m.platform?.architecture === "arm64" || m.platform?.architecture === "aarch64")
    );
    const chosen =
      arm64Candidates.find((m) => m.platform?.variant === "v8") ??
      arm64Candidates.find((m) => !m.platform?.variant) ??
      arm64Candidates[0];
    if (!chosen) {
      const available = manifest.manifests
        .filter((m) => m.platform?.os && m.platform?.architecture && m.platform.architecture !== "unknown")
        .map((m) => `${m.platform!.os}/${m.platform!.architecture}${m.platform!.variant ? `/${m.platform!.variant}` : ""}`)
        .join(", ");
      throw new Error(`OCI image '${opts.image}' does not provide a linux/arm64 manifest (available: ${available || "none"})`);
    }
    log(`[oci] Selected linux/arm64 manifest ${chosen.digest.slice(0, 19)}...`);
    const armRes = await client.request(`/v2/${parsed.repository}/manifests/${chosen.digest}`, MANIFEST_ACCEPT);
    manifestDigest = armRes.headers.get("docker-content-digest") || chosen.digest;
    manifest = (await armRes.json()) as typeof manifest;
  }

  if (!manifest.config?.digest || !Array.isArray(manifest.layers) || manifest.layers.length === 0) {
    throw new Error(`OCI manifest for '${opts.image}' is missing config or layers`);
  }

  // 2. Fetch OCI image config JSON & verify arm64 architecture
  const cfgRes = await client.request(`/v2/${parsed.repository}/blobs/${manifest.config.digest}`);
  const cfgBuf = Buffer.from(await cfgRes.arrayBuffer());
  const cfgHash = `sha256:${crypto.createHash("sha256").update(cfgBuf).digest("hex")}`;
  if (manifest.config.digest.startsWith("sha256:") && cfgHash !== manifest.config.digest) {
    throw new Error(`OCI config digest mismatch (expected ${manifest.config.digest}, got ${cfgHash})`);
  }
  const imgCfg = JSON.parse(cfgBuf.toString("utf8")) as {
    architecture?: string;
    os?: string;
    config?: {
      Env?: string[];
      Cmd?: string[] | null;
      Entrypoint?: string[] | null;
      WorkingDir?: string;
      ExposedPorts?: Record<string, unknown>;
    };
  };
  if (imgCfg.architecture && imgCfg.architecture !== "arm64" && imgCfg.architecture !== "aarch64") {
    throw new Error(
      `OCI image '${opts.image}' targets '${imgCfg.os || "linux"}/${imgCfg.architecture}', but Kernbox (unkernel) requires linux/arm64.`
    );
  }

  const env = Array.isArray(imgCfg.config?.Env) ? imgCfg.config.Env.filter((s) => typeof s === "string") : [];
  const entrypoint = Array.isArray(imgCfg.config?.Entrypoint)
    ? imgCfg.config.Entrypoint.filter((s) => typeof s === "string")
    : [];
  const cmd = Array.isArray(imgCfg.config?.Cmd) ? imgCfg.config.Cmd.filter((s) => typeof s === "string") : [];
  const workingDir = typeof imgCfg.config?.WorkingDir === "string" ? imgCfg.config.WorkingDir : "";
  const exposedPorts = Object.keys(imgCfg.config?.ExposedPorts ?? {})
    .map((k) => Number.parseInt(k.split("/")[0], 10))
    .filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535);

  // 3. Download, SHA-256 verify, and extract all layers into an isolated staging directory
  const tmpBase = opts.tempDir ? path.resolve(opts.tempDir) : os.tmpdir();
  await fsp.mkdir(tmpBase, { recursive: true });
  const tmpRoot = await fsp.mkdtemp(path.join(tmpBase, "kernbox-oci-"));
  const stagingDir = path.join(tmpRoot, "rootfs");
  await fsp.mkdir(stagingDir, { recursive: true });

  const extractState = { totalBytes: 0, totalEntries: 0, maxBytes: maxUnpackedBytes };
  try {
    for (let i = 0; i < manifest.layers.length; i++) {
      const layer = manifest.layers[i];
      log(`[oci] Layer ${i + 1}/${manifest.layers.length}: pulling ${layer.digest.slice(0, 19)}...`);
      const blobRes = await client.request(`/v2/${parsed.repository}/blobs/${layer.digest}`);
      if (!blobRes.body) {
        throw new Error(`Empty blob stream for layer ${layer.digest}`);
      }
      const layerFile = path.join(tmpRoot, `layer-${i}.blob`);
      const hash = crypto.createHash("sha256");
      const outStream = fs.createWriteStream(layerFile);
      let downloaded = 0;
      const reader = blobRes.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            downloaded += value.byteLength;
            if (downloaded > maxUnpackedBytes) {
              throw new Error(`OCI layer exceeds maximum allowed size (${Math.round(maxUnpackedBytes / (1024 * 1024))} MiB)`);
            }
            hash.update(value);
            if (!outStream.write(value)) {
              await new Promise<void>((resolve) => outStream.once("drain", resolve));
            }
          }
        }
        await new Promise<void>((resolve, reject) => {
          outStream.end((err?: Error | null) => (err ? reject(err) : resolve()));
        });
      } catch (err) {
        outStream.destroy();
        throw err;
      }

      const actualDigest = `sha256:${hash.digest("hex")}`;
      if (layer.digest.startsWith("sha256:") && actualDigest !== layer.digest) {
        throw new Error(`OCI layer SHA-256 mismatch (expected ${layer.digest}, got ${actualDigest})`);
      }

      log(`[oci] Layer ${i + 1}/${manifest.layers.length}: extracting (${Math.max(1, Math.round(downloaded / 1024))} KiB)...`);
      await extractOciTarLayer(layerFile, stagingDir, extractState);
      await fsp.rm(layerFile, { force: true }).catch(() => {});
    }

    // 4. Inject unkernel boot runtime (kw-distro, kw-image, kw-init, OCI env)
    const digestHex = (manifestDigest || cfgHash).replace(/^sha256:/, "").slice(0, 12) || crypto.randomBytes(6).toString("hex");
    const rawKey = (opts.distroSlug || parsed.suggestedName).toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 16);
    const distroKey = `oci${rawKey || digestHex.slice(0, 8)}`;
    const imageId = `oci-${parsed.suggestedName}-${digestHex}`;

    log(`[oci] Preparing unkernel boot runtime (${distroKey}, ${extractState.totalEntries} files, ${Math.max(1, Math.round(extractState.totalBytes / (1024 * 1024)))} MiB)...`);
    await injectUnkernelBootRuntime(stagingDir, { distroKey, imageId, env, workingDir });

    // 5. Build read-only ext4 image labeled `kwroot` via mkfs.ext4 -d (100% unprivileged, Cloudron-safe!)
    await fsp.mkdir(path.dirname(opts.outputExt4Path), { recursive: true });
    const tmpImgPath = `${opts.outputExt4Path}.tmp-${crypto.randomBytes(4).toString("hex")}`;
    // Calculate generous ext4 image size: unpacked bytes * 1.35 + inode overhead + 24 MiB safety margin
    const inodeOverheadBytes = Math.max(8 * 1024 * 1024, extractState.totalEntries * 2048);
    const targetSizeMiB = Math.max(32, Math.ceil((extractState.totalBytes * 1.35 + inodeOverheadBytes + 24 * 1024 * 1024) / (1024 * 1024)));

    log(`[oci] Building read-only ext4 kwroot image (${targetSizeMiB} MiB)...`);
    const mkfsBin = resolveMkfsExt4();
    try {
      await execFileAsync(
        mkfsBin,
        [
          "-L",
          "kwroot",
          "-d",
          stagingDir,
          "-m",
          "0",
          "-O",
          "^has_journal,^metadata_csum_seed",
          "-F",
          tmpImgPath,
          `${targetSizeMiB}M`
        ],
        { timeout: 240_000, maxBuffer: 4 * 1024 * 1024 }
      );
      await fsp.rename(tmpImgPath, opts.outputExt4Path);
    } catch (err) {
      await fsp.rm(tmpImgPath, { force: true }).catch(() => {});
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to build ext4 image from OCI rootfs: ${detail}`);
    }

    const st = await fsp.stat(opts.outputExt4Path);
    const defaultStartupCommand = buildStartupCommandFromOciConfig(entrypoint, cmd, workingDir);
    log(`[oci] Ready! Built ${path.basename(opts.outputExt4Path)} (${Math.round(st.size / (1024 * 1024))} MiB logical, ${manifest.layers.length} layer(s)).`);

    return {
      image: opts.image,
      canonicalRef: parsed.canonical,
      digest: manifestDigest || cfgHash,
      distroKey,
      imageId,
      ext4Path: opts.outputExt4Path,
      ext4Bytes: st.size,
      unpackedBytes: extractState.totalBytes,
      layerCount: manifest.layers.length,
      env,
      workingDir,
      entrypoint,
      cmd,
      exposedPorts,
      defaultStartupCommand
    };
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}
