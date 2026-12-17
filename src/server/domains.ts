import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { isValidInstanceId } from "./storage.js";
import type { DomainRoute, DomainRouteAccess } from "./types.js";

const ROUTE_ID_RE = /^[A-Za-z0-9_-]{10,48}$/;
const FQDN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const WILDCARD_PREVIEW_LABEL_RE = /^(\d{1,5})-([a-z0-9][a-z0-9-]{0,60}[a-z0-9])$/;

const RESERVED_SUFFIXES = [".local", ".internal", ".kernbox.local", ".arpa", ".invalid"] as const;

interface DomainStoreFile {
  version: 1;
  routes: DomainRoute[];
}

export interface DomainRouteStoreOptions {
  primaryHostname: string;
  previewWildcardDomain?: string;
  allowedCustomDomains?: string[];
  maxDomainsPerUser?: number;
  allowPublicDomainRoutes?: boolean;
  allowLocalhostSubdomains?: boolean;
}

/**
 * Extracts a lowercase hostname (without port or trailing dot) from an HTTP `Host` header.
 * Returns `null` on missing, malformed, or multi-value headers.
 */
export function extractRequestHostname(hostHeader: string | string[] | undefined): string | null {
  if (typeof hostHeader !== "string") return null;
  const raw = hostHeader.trim();
  if (!raw || raw.length > 260 || /[\s/\\@,\r\n\0]/.test(raw)) return null;

  let hostPart = raw;
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    if (end <= 1) return null;
    hostPart = raw.slice(1, end);
    const rest = raw.slice(end + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return null;
  } else {
    const colon = raw.indexOf(":");
    if (colon >= 0) {
      if (raw.indexOf(":", colon + 1) !== -1) return null;
      const portStr = raw.slice(colon + 1);
      if (!/^\d{1,5}$/.test(portStr)) return null;
      hostPart = raw.slice(0, colon);
    }
  }

  const normalized = hostPart.toLowerCase().replace(/\.+$/, "");
  return normalized || null;
}

/**
 * Validates and normalizes a custom domain hostname for storage and lookup.
 * Rejects IP literals, URLs/paths/ports, reserved internal suffixes, and invalid DNS labels.
 */
export function normalizeCustomHostname(raw: string, opts?: { allowLocalhostSubdomains?: boolean }): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase().replace(/\.+$/, "");
  if (!trimmed || trimmed.length > 253) return null;
  if (net.isIP(trimmed) !== 0) return null;
  if (trimmed === "localhost") return null;

  if (trimmed.endsWith(".localhost")) {
    if (!opts?.allowLocalhostSubdomains) return null;
    const prefix = trimmed.slice(0, -".localhost".length);
    if (!prefix || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(prefix)) {
      return null;
    }
    return trimmed;
  }

  if (!FQDN_RE.test(trimmed)) return null;
  for (const suffix of RESERVED_SUFFIXES) {
    if (trimmed.endsWith(suffix)) return null;
  }
  // Reject all-numeric TLD (e.g. 1.2.3.4 or 0x7f.0.0.1 lookalikes)
  const lastLabel = trimmed.slice(trimmed.lastIndexOf(".") + 1);
  if (/^\d+$/.test(lastLabel)) return null;

  return trimmed;
}

/**
 * Parses an automatic wildcard preview hostname of the form:
 * `<port>-<instanceId>.<previewWildcardDomain>`
 */
export function parseWildcardPreviewHost(
  hostname: string,
  previewWildcardDomain: string
): { port: number; instanceId: string } | null {
  const base = previewWildcardDomain.trim().toLowerCase().replace(/^\*\./, "").replace(/^\.+|\.+$/g, "");
  if (!base) return null;
  const suffix = `.${base}`;
  const lower = hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!lower.endsWith(suffix) || lower.length <= suffix.length) return null;

  const label = lower.slice(0, -suffix.length);
  // Strictly single DNS label before the wildcard base (matches Cloudron *.base cert)
  if (!label || label.includes(".")) return null;

  const match = WILDCARD_PREVIEW_LABEL_RE.exec(label);
  if (!match) return null;
  const port = Number.parseInt(match[1], 10);
  const instanceId = match[2];
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (!isValidInstanceId(instanceId)) return null;
  return { port, instanceId };
}

/**
 * Returns true if `hostname` matches the configured allowlist (or if no allowlist is set).
 * Supports exact hostnames (`zeronet.example.com`) and wildcard suffixes (`*.apps.example.com`).
 */
export function matchesDomainAllowlist(hostname: string, patterns: string[]): boolean {
  if (!patterns || patterns.length === 0) return true;
  const lower = hostname.toLowerCase();
  for (const raw of patterns) {
    const pat = raw.trim().toLowerCase().replace(/\.+$/, "");
    if (!pat) continue;
    if (pat.startsWith("*.")) {
      const suffix = pat.slice(1); // includes leading "."
      if (lower.endsWith(suffix) && lower.length > suffix.length) {
        return true;
      }
    } else if (lower === pat) {
      return true;
    }
  }
  return false;
}

export const DOMAIN_AUTH_COOKIE = "kernbox_dom_auth";
export const HOST_DOMAIN_AUTH_COOKIE = "__Host-kernbox_dom_auth";
export const DOMAIN_AUTH_TTL_SECONDS = 12 * 3600;
export const DOMAIN_TICKET_TTL_SECONDS = 60;

const KERNBOX_COOKIE_NAME_RE = /^(?:__host-|__secure-)?kernbox_/i;

export function domainAuthCookieName(isHttps: boolean): string {
  return isHttps ? HOST_DOMAIN_AUTH_COOKIE : DOMAIN_AUTH_COOKIE;
}

export interface DomainAuthPayload {
  u: string; // userId
  h: string; // normalized custom hostname
  r: string; // routeId or `wc:<instanceId>:<port>`
  exp: number; // unix epoch seconds
}

export interface DomainTicketPayload {
  jti: string; // single-use nonce
  u: string; // userId
  h: string; // normalized custom hostname
  r: string; // routeId or `wc:<instanceId>:<port>`
  exp: number; // unix epoch seconds
}

function signHmacToken(secret: Uint8Array, purpose: string, payload: object): string {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", Buffer.from(secret))
    .update(purpose)
    .update(body)
    .digest()
    .subarray(0, 24)
    .toString("base64url");
  return `${body}.${sig}`;
}

function verifyHmacToken<T>(secret: Uint8Array, purpose: string, token: string): T | null {
  if (typeof token !== "string" || token.length > 2048) return null;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot >= token.length - 1 || token.indexOf(".", dot + 1) !== -1) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto
    .createHmac("sha256", Buffer.from(secret))
    .update(purpose)
    .update(body)
    .digest()
    .subarray(0, 24);
  let provided: Buffer;
  try {
    provided = Buffer.from(sig, "base64url");
  } catch {
    return null;
  }
  if (provided.byteLength !== expected.byteLength || !crypto.timingSafeEqual(provided, expected)) {
    return null;
  }
  try {
    return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}

export function signDomainAuthCookie(
  secret: Uint8Array,
  payload: Omit<DomainAuthPayload, "exp">,
  ttlSeconds = DOMAIN_AUTH_TTL_SECONDS
): string {
  const full: DomainAuthPayload = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds
  };
  return signHmacToken(secret, "kernbox-domain-auth-v1:", full);
}

export function verifyDomainAuthCookie(secret: Uint8Array, token: string): DomainAuthPayload | null {
  const parsed = verifyHmacToken<Partial<DomainAuthPayload>>(secret, "kernbox-domain-auth-v1:", token);
  if (
    !parsed ||
    typeof parsed.u !== "string" ||
    !parsed.u ||
    typeof parsed.h !== "string" ||
    !parsed.h ||
    typeof parsed.r !== "string" ||
    !parsed.r ||
    typeof parsed.exp !== "number" ||
    !Number.isFinite(parsed.exp)
  ) {
    return null;
  }
  if (parsed.exp <= Math.floor(Date.now() / 1000)) return null;
  return parsed as DomainAuthPayload;
}

export function signDomainHandoffTicket(
  secret: Uint8Array,
  payload: Omit<DomainTicketPayload, "exp">,
  ttlSeconds = DOMAIN_TICKET_TTL_SECONDS
): string {
  const full: DomainTicketPayload = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds
  };
  return signHmacToken(secret, "kernbox-domain-ticket-v1:", full);
}

export function verifyDomainHandoffTicket(secret: Uint8Array, token: string): DomainTicketPayload | null {
  const parsed = verifyHmacToken<Partial<DomainTicketPayload>>(secret, "kernbox-domain-ticket-v1:", token);
  if (
    !parsed ||
    typeof parsed.jti !== "string" ||
    parsed.jti.length < 16 ||
    typeof parsed.u !== "string" ||
    !parsed.u ||
    typeof parsed.h !== "string" ||
    !parsed.h ||
    typeof parsed.r !== "string" ||
    !parsed.r ||
    typeof parsed.exp !== "number" ||
    !Number.isFinite(parsed.exp)
  ) {
    return null;
  }
  if (parsed.exp <= Math.floor(Date.now() / 1000)) return null;
  return parsed as DomainTicketPayload;
}

/**
 * Strips Kernbox's own session/domain-auth cookies from an incoming `Cookie` header
 * while preserving the guest web app's own cookies on its isolated custom domain.
 */
export function filterGuestCookieHeader(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) return null;
  const kept: string[] = [];
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    if (!name || KERNBOX_COOKIE_NAME_RE.test(name)) continue;
    if (/[\r\n\0]/.test(trimmed)) continue;
    kept.push(trimmed);
  }
  return kept.length > 0 ? kept.join("; ") : null;
}

/**
 * Sanitizes a guest `Set-Cookie` header for forwarding on a custom domain:
 * - Drops cookies attempting to shadow Kernbox's own `kernbox_*` cookie names.
 * - Strips any `Domain=...` attribute so guest cookies stay strictly host-only
 *   and cannot perform subdomain cookie tossing against Kernbox or sibling apps.
 */
export function sanitizeGuestSetCookie(setCookie: string): string | null {
  if (typeof setCookie !== "string") return null;
  const cleaned = setCookie.replace(/[\r\n\0]/g, "").trim();
  if (!cleaned) return null;
  const firstSemi = cleaned.indexOf(";");
  const pair = firstSemi >= 0 ? cleaned.slice(0, firstSemi) : cleaned;
  const eq = pair.indexOf("=");
  if (eq <= 0) return null;
  const name = pair.slice(0, eq).trim();
  if (!name || KERNBOX_COOKIE_NAME_RE.test(name)) return null;
  if (firstSemi < 0) return cleaned;

  const attrs = cleaned
    .slice(firstSemi + 1)
    .split(";")
    .map((a) => a.trim())
    .filter((a) => a.length > 0 && !/^domain\s*=/i.test(a));

  return attrs.length > 0 ? `${pair}; ${attrs.join("; ")}` : pair;
}

/**
 * Rewrites absolute guest loopback redirects (`http://127.0.0.1:<port>/foo` or
 * `http://localhost:<port>/foo`) to root-relative `/foo` so the browser stays on
 * the custom domain.
 */
export function rewriteGuestLoopbackLocation(location: string, port: number): string {
  const trimmed = location.trim();
  if (!trimmed) return trimmed;
  try {
    const parsed = new URL(trimmed);
    const parsedPort = parsed.port ? Number.parseInt(parsed.port, 10) : parsed.protocol === "https:" ? 443 : 80;
    const host = parsed.hostname.toLowerCase();
    if ((host === "127.0.0.1" || host === "localhost" || host === "::1") && parsedPort === port) {
      return `${parsed.pathname}${parsed.search}${parsed.hash}` || "/";
    }
  } catch {
    // relative Location header — pass through unchanged
  }
  return trimmed;
}

export class DomainRouteStore {
  private readonly filePath: string;
  private readonly primaryHostname: string;
  private readonly previewWildcardDomain: string;
  private readonly allowedCustomDomains: string[];
  private readonly maxDomainsPerUser: number;
  private readonly allowPublicDomainRoutes: boolean;
  private readonly allowLocalhostSubdomains: boolean;

  // Indexed by normalized hostname for O(1) lookup on every incoming HTTP/WS request
  private routesByHost = new Map<string, DomainRoute>();
  private routesById = new Map<string, DomainRoute>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(dataDir: string, opts: DomainRouteStoreOptions) {
    this.filePath = path.join(path.resolve(dataDir), "domains.json");
    this.primaryHostname = opts.primaryHostname.trim().toLowerCase().replace(/\.+$/, "");
    this.previewWildcardDomain = (opts.previewWildcardDomain ?? "").trim().toLowerCase().replace(/^\*\./, "").replace(/^\.+|\.+$/g, "");
    this.allowedCustomDomains = opts.allowedCustomDomains ?? [];
    this.maxDomainsPerUser = opts.maxDomainsPerUser ?? 5;
    this.allowPublicDomainRoutes = opts.allowPublicDomainRoutes ?? true;
    this.allowLocalhostSubdomains = opts.allowLocalhostSubdomains ?? false;
    this.loadSync();
  }

  private loadSync(): void {
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<DomainStoreFile>;
      if (!Array.isArray(parsed.routes)) return;
      for (const r of parsed.routes) {
        if (
          !r ||
          typeof r.id !== "string" ||
          !ROUTE_ID_RE.test(r.id) ||
          typeof r.hostname !== "string" ||
          typeof r.userId !== "string" ||
          !r.userId ||
          typeof r.instanceId !== "string" ||
          !isValidInstanceId(r.instanceId) ||
          typeof r.port !== "number" ||
          !Number.isInteger(r.port) ||
          r.port < 1 ||
          r.port > 65535
        ) {
          continue;
        }
        const hostname = normalizeCustomHostname(r.hostname, {
          allowLocalhostSubdomains: this.allowLocalhostSubdomains
        });
        if (!hostname || hostname === this.primaryHostname) continue;
        if (this.routesByHost.has(hostname) || this.routesById.has(r.id)) continue;

        const access: DomainRouteAccess = r.access === "public" && this.allowPublicDomainRoutes ? "public" : "private";
        const route: DomainRoute = {
          id: r.id,
          hostname,
          userId: r.userId,
          instanceId: r.instanceId,
          port: r.port,
          access,
          preserveHost: r.preserveHost === true,
          label: typeof r.label === "string" ? r.label.trim().slice(0, 64) : "",
          createdAt: typeof r.createdAt === "string" ? r.createdAt : new Date().toISOString(),
          updatedAt: typeof r.updatedAt === "string" ? r.updatedAt : new Date().toISOString()
        };
        this.routesByHost.set(hostname, route);
        this.routesById.set(route.id, route);
      }
    } catch {
      // No domains file yet
    }
  }

  private async persist(): Promise<void> {
    const payload: DomainStoreFile = {
      version: 1,
      routes: [...this.routesByHost.values()]
    };
    const json = JSON.stringify(payload, null, 2) + "\n";
    this.writeQueue = this.writeQueue.then(async () => {
      await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      await fsp.writeFile(tmp, json, { encoding: "utf8", mode: 0o600 });
      await fsp.rename(tmp, this.filePath);
    });
    await this.writeQueue;
  }

  getByHostname(hostname: string): DomainRoute | null {
    return this.routesByHost.get(hostname.toLowerCase()) ?? null;
  }

  getById(id: string): DomainRoute | null {
    return this.routesById.get(id) ?? null;
  }

  listForUser(userId: string): DomainRoute[] {
    return [...this.routesByHost.values()]
      .filter((r) => r.userId === userId)
      .sort((a, b) => a.hostname.localeCompare(b.hostname));
  }

  listForInstance(userId: string, instanceId: string): DomainRoute[] {
    return [...this.routesByHost.values()]
      .filter((r) => r.userId === userId && r.instanceId === instanceId)
      .sort((a, b) => a.hostname.localeCompare(b.hostname));
  }

  countForUser(userId: string): number {
    let n = 0;
    for (const r of this.routesByHost.values()) {
      if (r.userId === userId) n += 1;
    }
    return n;
  }

  countForInstance(userId: string, instanceId: string): number {
    let n = 0;
    for (const r of this.routesByHost.values()) {
      if (r.userId === userId && r.instanceId === instanceId) n += 1;
    }
    return n;
  }

  async createRoute(params: {
    userId: string;
    instanceId: string;
    hostname: string;
    port: number;
    access?: DomainRouteAccess;
    preserveHost?: boolean;
    label?: string;
  }): Promise<DomainRoute> {
    if (this.maxDomainsPerUser <= 0) {
      throw new Error("Custom domain routing is disabled by administrator policy");
    }
    if (!isValidInstanceId(params.instanceId)) {
      throw new Error("Invalid instance ID");
    }
    const port = Math.floor(params.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error("Invalid port (must be 1-65535)");
    }

    const hostname = normalizeCustomHostname(params.hostname, {
      allowLocalhostSubdomains: this.allowLocalhostSubdomains
    });
    if (!hostname) {
      throw new Error("Invalid custom domain hostname (must be a valid FQDN without scheme, port, or path)");
    }
    if (hostname === this.primaryHostname) {
      throw new Error("Cannot map the primary Kernbox domain to an instance");
    }
    if (this.previewWildcardDomain) {
      if (hostname === this.previewWildcardDomain || parseWildcardPreviewHost(hostname, this.previewWildcardDomain)) {
        throw new Error("Hostname collides with reserved automatic preview subdomain format");
      }
    }
    if (!matchesDomainAllowlist(hostname, this.allowedCustomDomains)) {
      throw new Error("Domain is not permitted by ALLOWED_CUSTOM_DOMAINS policy");
    }
    if (this.routesByHost.has(hostname)) {
      throw new Error("Domain is already in use");
    }
    if (this.countForUser(params.userId) >= this.maxDomainsPerUser) {
      throw new Error(`Custom domain limit reached (max ${this.maxDomainsPerUser} per user)`);
    }

    const access: DomainRouteAccess = params.access === "public" ? "public" : "private";
    if (access === "public" && !this.allowPublicDomainRoutes) {
      throw new Error("Public custom domain routes are disabled by administrator policy");
    }

    const now = new Date().toISOString();
    const id = crypto.randomBytes(12).toString("base64url");
    const route: DomainRoute = {
      id,
      hostname,
      userId: params.userId,
      instanceId: params.instanceId,
      port,
      access,
      preserveHost: params.preserveHost === true,
      label: (params.label ?? "").trim().slice(0, 64),
      createdAt: now,
      updatedAt: now
    };

    this.routesByHost.set(hostname, route);
    this.routesById.set(id, route);
    await this.persist();
    return route;
  }

  async updateRoute(
    userId: string,
    instanceId: string,
    routeId: string,
    patch: {
      port?: number;
      access?: DomainRouteAccess;
      preserveHost?: boolean;
      label?: string;
    }
  ): Promise<DomainRoute | null> {
    const existing = this.routesById.get(routeId);
    if (!existing || existing.userId !== userId || existing.instanceId !== instanceId) {
      return null;
    }

    let port = existing.port;
    if (patch.port !== undefined) {
      const p = Math.floor(patch.port);
      if (!Number.isInteger(p) || p < 1 || p > 65535) {
        throw new Error("Invalid port (must be 1-65535)");
      }
      port = p;
    }

    let access = existing.access;
    if (patch.access !== undefined) {
      if (patch.access !== "private" && patch.access !== "public") {
        throw new Error("Invalid access mode (must be 'private' or 'public')");
      }
      if (patch.access === "public" && !this.allowPublicDomainRoutes) {
        throw new Error("Public custom domain routes are disabled by administrator policy");
      }
      access = patch.access;
    }

    const preserveHost = patch.preserveHost !== undefined ? patch.preserveHost === true : existing.preserveHost;
    const label = patch.label !== undefined ? patch.label.trim().slice(0, 64) : existing.label;

    const updated: DomainRoute = {
      ...existing,
      port,
      access,
      preserveHost,
      label,
      updatedAt: new Date().toISOString()
    };

    this.routesByHost.set(updated.hostname, updated);
    this.routesById.set(updated.id, updated);
    await this.persist();
    return updated;
  }

  async deleteRoute(userId: string, instanceId: string, routeId: string): Promise<DomainRoute | null> {
    const existing = this.routesById.get(routeId);
    if (!existing || existing.userId !== userId || existing.instanceId !== instanceId) {
      return null;
    }
    this.routesByHost.delete(existing.hostname);
    this.routesById.delete(existing.id);
    await this.persist();
    return existing;
  }

  async deleteAllForInstance(userId: string, instanceId: string): Promise<DomainRoute[]> {
    const removed: DomainRoute[] = [];
    for (const route of [...this.routesByHost.values()]) {
      if (route.userId === userId && route.instanceId === instanceId) {
        this.routesByHost.delete(route.hostname);
        this.routesById.delete(route.id);
        removed.push(route);
      }
    }
    if (removed.length > 0) {
      await this.persist();
    }
    return removed;
  }
}
