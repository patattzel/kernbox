import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import express, { type Request, type Response, type Router } from "express";
import type { AuthService } from "./auth.js";
import type { AppConfig } from "./config.js";
import type { AuthUser, TokenScope } from "./types.js";

export const OAUTH_ACCESS_TOKEN_PREFIX = "kbo_";
export const OAUTH_REFRESH_TOKEN_PREFIX = "kbr_";
export const OAUTH_SCOPES = ["mcp:read", "mcp:exec", "mcp:full"] as const;
export type OAuthMcpScope = (typeof OAUTH_SCOPES)[number];

const ACCESS_TOKEN_TTL_SECONDS = 3600; // 1 hour
const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 3600; // 30 days
const AUTH_CODE_TTL_MS = 60_000; // 60 seconds
const CONSENT_TTL_MS = 10 * 60_000; // 10 minutes
const MAX_REGISTERED_CLIENTS = 128;
const MAX_PENDING_CLIENTS = 32;
const SOURCE_LIMIT = 8;
const GLOBAL_LIMIT = 32;
const MAX_TRACKED_ATTEMPTS = 1024;
const REGISTRATION_WINDOW_MS = 15 * 60_000;
const PENDING_CLIENT_TTL_MS = REGISTRATION_WINDOW_MS;
class RegistrationCapacityError extends Error {}
class RegistrationRateError extends Error {}

const MAX_STORED_TOKENS = 512;

const CONSENT_COOKIE = "kernbox_oauth_csrf";
const HOST_CONSENT_COOKIE = "__Host-kernbox_oauth_csrf";

const FORBIDDEN_REDIRECT_SCHEMES = new Set(["javascript:", "data:", "vbscript:", "file:", "blob:"]);

export interface OAuthClientRecord {
  clientId: string;
  clientSecretHash?: string;
  clientName: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: "none" | "client_secret_post" | "client_secret_basic";
  createdAt: string;
  lastUsedAt: string;
  // Only new, unconfirmed registrations expire. Legacy records have no such marker.
  pendingUntil?: number;
}

interface StoredOAuthToken {
  id: string;
  accessTokenHash: string;
  refreshTokenHash: string;
  userId: string;
  username: string;
  displayName: string;
  email?: string;
  clientId: string;
  scope: TokenScope;
  resource: string;
  createdAt: string;
  accessExpiresAt: string;
  refreshExpiresAt: string;
  revoked?: boolean;
}

interface AuthCodeRecord {
  code: string;
  user: AuthUser;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: TokenScope;
  resource: string;
  expiresAt: number;
}

interface ConsentTxRecord {
  nonce: string;
  userId: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  scope: TokenScope;
  resource: string;
  state: string;
  expiresAt: number;
}

export interface VerifiedOAuthToken {
  user: AuthUser;
  scope: TokenScope;
  clientId: string;
  resource: string;
  tokenId: string;
}

function sha256Hex(raw: string): string {
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Validates an OAuth 2.1 redirect URI (RFC 8252):
 * - HTTPS URLs (no fragment)
 * - Loopback HTTP (`http://localhost`, `http://127.0.0.1`, `http://[::1]`) for native/CLI MCP clients
 * - Private-use custom schemes (e.g. `cursor://`, `claude://`, `vscode://`) excluding dangerous schemes
 */
export function isValidOAuthRedirectUri(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || trimmed.includes("#") || /[\r\n\0\s]/.test(trimmed)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  const proto = parsed.protocol.toLowerCase();
  if (FORBIDDEN_REDIRECT_SCHEMES.has(proto)) return false;
  if (proto === "https:") {
    return Boolean(parsed.hostname);
  }
  if (proto === "http:") {
    const host = parsed.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
  }
  // Custom native app URI schemes (RFC 8252 Section 7.1)
  return /^[a-z][a-z0-9+.-]*:$/.test(proto);
}

const scopeRank: Record<TokenScope, number> = { read: 1, exec: 2, full: 3 };

// An omitted scope uses the default. Explicit requests must contain only supported scopes.
export function parseOAuthScopeToTokenScope(rawScope: unknown, fallback: TokenScope = "exec"): TokenScope | null {
  if (rawScope === undefined) return fallback;
  if (typeof rawScope !== "string" || !rawScope.trim()) return null;
  let highest: TokenScope = "read";
  for (const token of rawScope.trim().toLowerCase().split(/\s+/)) {
    const scope = token.replace(/^mcp:/, "");
    if (scope !== "read" && scope !== "exec" && scope !== "full") return null;
    if (scopeRank[scope] > scopeRank[highest]) highest = scope;
  }
  return highest;
}

export function allowedConsentScopes(requested: TokenScope): TokenScope[] {
  return (["read", "exec", "full"] as const).filter(scope => scopeRank[scope] <= scopeRank[requested]);
}

export function tokenScopeToOAuthScope(scope: TokenScope): OAuthMcpScope {
  if (scope === "full") return "mcp:full";
  if (scope === "exec") return "mcp:exec";
  return "mcp:read";
}

export function verifyPkceS256(codeVerifier: string, codeChallenge: string): boolean {
  if (typeof codeVerifier !== "string" || codeVerifier.length < 43 || codeVerifier.length > 128) {
    return false;
  }
  if (!/^[A-Za-z0-9._~-]+$/.test(codeVerifier)) {
    return false;
  }
  const computed = crypto.createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
  const a = Buffer.from(computed, "utf8");
  const b = Buffer.from(codeChallenge, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function buildWwwAuthenticateHeader(
  appOrigin: string,
  opts?: { error?: "invalid_token" | "insufficient_scope"; scope?: OAuthMcpScope; errorDescription?: string }
): string {
  const base = appOrigin.replace(/\/+$/, "");
  const parts = [`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`];
  if (opts?.error) {
    parts.push(`error="${opts.error}"`);
  }
  if (opts?.scope) {
    parts.push(`scope="${opts.scope}"`);
  }
  if (opts?.errorDescription) {
    const clean = opts.errorDescription.replace(/["\\\r\n]/g, " ").slice(0, 160);
    parts.push(`error_description="${clean}"`);
  }
  return `Bearer ${parts.join(", ")}`;
}

function setOAuthCorsHeaders(res: Response): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
}

export class McpOAuthService {
  private readonly config: AppConfig;
  private readonly clientsFilePath: string;
  private readonly tokensFilePath: string;
  private clients: OAuthClientRecord[] = [];
  private tokens: StoredOAuthToken[] = [];
  private loading?: Promise<void>;
  private readonly attempts: { ip: string; at: number }[] = [];
  private readonly registrations: number[] = [];
  private pausedUntil = 0;
  private readonly rejected = { limited: 0, capacity: 0, paused: 0 };
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly authCodes = new Map<string, AuthCodeRecord>();
  private readonly consentTxs = new Map<string, ConsentTxRecord>();

  constructor(config: AppConfig) {
    this.config = config;
    this.clientsFilePath = path.join(config.dataDir, "oauth-clients.json");
    this.tokensFilePath = path.join(config.dataDir, "oauth-tokens.json");
  }

  get resourceUrl(): string {
    return `${this.config.appOrigin.replace(/\/+$/, "")}/mcp`;
  }

  get issuerUrl(): string {
    return this.config.appOrigin.replace(/\/+$/, "");
  }

  private get isHttps(): boolean {
    return this.config.appOrigin.startsWith("https://");
  }

  private get consentCookieName(): string {
    return this.isHttps ? HOST_CONSENT_COOKIE : CONSENT_COOKIE;
  }

  async load(): Promise<void> {
    return this.loading ??= this.loadRecords();
  }

  private async loadRecords(): Promise<void> {
    try {
      const raw = await fsp.readFile(this.clientsFilePath, "utf8");
      const parsed = JSON.parse(raw) as { clients?: OAuthClientRecord[] };
      if (Array.isArray(parsed.clients)) {
        this.clients = parsed.clients.filter((c) => Boolean(c && c.clientId && Array.isArray(c.redirectUris)));
        // Apply the shorter window to pending 0.21.2 records without expiring confirmed or legacy IDs.
        for (const client of this.clients) {
          if (client.pendingUntil && Number.isFinite(Date.parse(client.createdAt))) {
            client.pendingUntil = Math.min(client.pendingUntil, Date.parse(client.createdAt) + PENDING_CLIENT_TTL_MS);
          }
        }
      }
    } catch {
      this.clients = [];
    }
    try {
      const raw = await fsp.readFile(this.tokensFilePath, "utf8");
      const parsed = JSON.parse(raw) as { tokens?: StoredOAuthToken[] };
      if (Array.isArray(parsed.tokens)) {
        const now = Date.now();
        this.tokens = parsed.tokens.filter(
          (t) => Boolean(t && t.accessTokenHash && !t.revoked && Date.parse(t.refreshExpiresAt) > now)
        );
      }
    } catch {
      this.tokens = [];
    }
  }

  private async persistClients(): Promise<void> {
    const payload = JSON.stringify({ version: 1, clients: this.clients }, null, 2) + "\n";
    this.writeQueue = this.writeQueue.then(async () => {
      await fsp.mkdir(path.dirname(this.clientsFilePath), { recursive: true });
      const tmp = `${this.clientsFilePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
      await fsp.writeFile(tmp, payload, { mode: 0o600 });
      await fsp.rename(tmp, this.clientsFilePath);
    });
    await this.writeQueue;
  }

  private async persistTokens(): Promise<void> {
    const now = Date.now();
    this.tokens = this.tokens
      .filter((t) => !t.revoked && Date.parse(t.refreshExpiresAt) > now)
      .slice(-MAX_STORED_TOKENS);
    const payload = JSON.stringify({ version: 1, tokens: this.tokens }, null, 2) + "\n";
    this.writeQueue = this.writeQueue.then(async () => {
      await fsp.mkdir(path.dirname(this.tokensFilePath), { recursive: true });
      const tmp = `${this.tokensFilePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
      await fsp.writeFile(tmp, payload, { mode: 0o600 });
      await fsp.rename(tmp, this.tokensFilePath);
    });
    await this.writeQueue;
  }

  private pruneEphemeral(): void {
    const now = Date.now();
    for (const [k, v] of this.authCodes) {
      if (v.expiresAt <= now) this.authCodes.delete(k);
    }
    for (const [k, v] of this.consentTxs) {
      if (v.expiresAt <= now) this.consentTxs.delete(k);
    }
  }

  private pruneAttempts(now: number): void {
    const since = now - REGISTRATION_WINDOW_MS;
    while (this.attempts.length && this.attempts[0].at <= since) this.attempts.shift();
    while (this.registrations.length && this.registrations[0] <= since) this.registrations.shift();
  }

  private get registrationOpen(): boolean {
    return this.config.mcpRegistrationEnabled && Date.now() >= this.pausedUntil;
  }

  private allowAttempt(req: Request): boolean {
    const now = Date.now();
    this.pruneAttempts(now);
    // Only explicitly configured proxies can supply the client address.
    const ip = (this.config.cloudronProxyIps.length ? req.ip : req.socket.remoteAddress) ?? "unknown";
    if (this.attempts.length >= MAX_TRACKED_ATTEMPTS ||
        this.attempts.filter(r => r.ip === ip).length >= SOURCE_LIMIT) return false;
    this.attempts.push({ ip, at: now });
    return true;
  }

  private prunePendingClients(): Set<string> {
    this.pruneEphemeral();
    const now = Date.now();
    const active = new Set(this.tokens.filter(t => !t.revoked && Date.parse(t.refreshExpiresAt) > now).map(t => t.clientId));
    for (const tx of this.consentTxs.values()) active.add(tx.clientId);
    for (const code of this.authCodes.values()) active.add(code.clientId);
    this.clients = this.clients.filter(c => !c.pendingUntil || c.pendingUntil > now || active.has(c.clientId));
    return active;
  }

  private async pendingSnapshot() {
    await this.load();
    const active = this.prunePendingClients();
    const now = Date.now();
    this.pruneAttempts(now);
    return {
      enabled: this.registrationOpen,
      configured: this.config.mcpRegistrationEnabled,
      pausedUntil: this.pausedUntil > now ? this.pausedUntil : null,
      window: { accepted: this.registrations.length, limit: GLOBAL_LIMIT, perSource: SOURCE_LIMIT,
        nextExpiry: this.registrations.length ? this.registrations[0] + REGISTRATION_WINDOW_MS : null },
      rejected: { ...this.rejected },
      total: this.clients.length,
      capacity: MAX_REGISTERED_CLIENTS,
      pendingCapacity: MAX_PENDING_CLIENTS,
      pending: this.clients.filter(c => c.pendingUntil).map(c => ({
        id: c.clientId, name: c.clientName, expiresAt: c.pendingUntil!, busy: active.has(c.clientId)
      }))
    };
  }

  private async removePending(id: string): Promise<boolean> {
    await this.load();
    const active = this.prunePendingClients();
    const index = this.clients.findIndex(c => c.clientId === id && c.pendingUntil);
    if (index < 0 || active.has(id)) return false;
    this.clients.splice(index, 1);
    await this.persistClients();
    return true;
  }

  /**
   * Registers a dynamic OAuth 2.1 client (RFC 7591).
   */
  async registerClient(body: Record<string, unknown>): Promise<{
    client_id: string;
    client_secret?: string;
    client_name: string;
    redirect_uris: string[];
    token_endpoint_auth_method: "none" | "client_secret_post" | "client_secret_basic";
    grant_types: string[];
    response_types: string[];
    client_id_issued_at: number;
  }> {
    await this.load();
    return this.createClient(body);
  }

  private async createClient(body: Record<string, unknown>, dynamic = false) {
    const rawRedirects = body.redirect_uris;
    if (!Array.isArray(rawRedirects) || rawRedirects.length === 0 || rawRedirects.length > 16) {
      throw new Error("redirect_uris must be a non-empty array of valid URIs");
    }
    const redirectUris: string[] = [];
    for (const u of rawRedirects) {
      if (!isValidOAuthRedirectUri(u)) {
        throw new Error(`Invalid redirect_uri: ${String(u)}`);
      }
      if (!redirectUris.includes(u.trim())) {
        redirectUris.push(u.trim());
      }
    }

    const clientName =
      typeof body.client_name === "string" && body.client_name.trim()
        ? body.client_name.trim().slice(0, 120)
        : "MCP Client";

    const rawAuthMethod = typeof body.token_endpoint_auth_method === "string" ? body.token_endpoint_auth_method : "none";
    const tokenEndpointAuthMethod: "none" | "client_secret_post" | "client_secret_basic" =
      rawAuthMethod === "client_secret_post" || rawAuthMethod === "client_secret_basic" ? rawAuthMethod : "none";

    const clientId = `kbx_client_${crypto.randomBytes(12).toString("hex")}`;
    const clientSecret =
      tokenEndpointAuthMethod !== "none" ? `kbx_secret_${crypto.randomBytes(24).toString("base64url")}` : undefined;
    const nowIso = new Date().toISOString();

    // Charge the global quota only for valid registrations, before the first await.
    if (dynamic && this.registrations.length >= GLOBAL_LIMIT) throw new RegistrationRateError();
    this.prunePendingClients();
    if (this.clients.length >= MAX_REGISTERED_CLIENTS ||
        this.clients.filter(c => c.pendingUntil).length >= MAX_PENDING_CLIENTS) {
      throw new RegistrationCapacityError("OAuth client registration capacity reached");
    }

    if (dynamic) this.registrations.push(Date.now());
    this.clients.push({
      clientId,
      clientSecretHash: clientSecret ? sha256Hex(clientSecret) : undefined,
      clientName,
      redirectUris,
      tokenEndpointAuthMethod,
      createdAt: nowIso,
      lastUsedAt: nowIso,
      pendingUntil: Date.now() + PENDING_CLIENT_TTL_MS
    });
    await this.persistClients();

    return {
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      client_name: clientName,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: tokenEndpointAuthMethod,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_id_issued_at: Math.floor(Date.now() / 1000)
    };
  }

  async getClient(clientId: string): Promise<OAuthClientRecord | null> {
    await this.load();
    this.prunePendingClients();
    return this.clients.find((c) => c.clientId === clientId) ?? null;
  }

  /**
   * Verifies an opaque OAuth 2.1 access token (`kbo_...`).
   * Only valid for the MCP resource audience.
   */
  async verifyAccessToken(rawToken: string, expectedResource?: string): Promise<VerifiedOAuthToken | null> {
    if (!rawToken || !rawToken.startsWith(OAUTH_ACCESS_TOKEN_PREFIX)) {
      return null;
    }
    await this.load();
    const hash = sha256Hex(rawToken);
    const rec = this.tokens.find((t) => t.accessTokenHash === hash && !t.revoked);
    if (!rec) return null;
    if (Date.parse(rec.accessExpiresAt) <= Date.now()) {
      return null;
    }
    if (expectedResource && rec.resource && rec.resource !== expectedResource) {
      return null;
    }
    return {
      user: {
        id: rec.userId,
        username: rec.username,
        name: rec.displayName || rec.username,
        email: rec.email,
        authMode: "token"
      },
      scope: rec.scope,
      clientId: rec.clientId,
      resource: rec.resource,
      tokenId: rec.id
    };
  }

  private validateResourceParam(raw: unknown): string {
    const expected = this.resourceUrl;
    if (typeof raw !== "string" || !raw.trim()) {
      return expected;
    }
    const normalized = raw.trim().replace(/\/+$/, "");
    if (normalized === expected || normalized === this.issuerUrl) {
      return expected;
    }
    throw new Error(`Invalid resource indicator (expected ${expected})`);
  }

  private verifyClientAuth(req: Request, client: OAuthClientRecord, bodySecret?: string): boolean {
    if (client.tokenEndpointAuthMethod === "none") {
      return true;
    }
    let presentedSecret = bodySecret || "";
    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string" && authHeader.startsWith("Basic ")) {
      try {
        const decoded = Buffer.from(authHeader.slice(6).trim(), "base64").toString("utf8");
        const colon = decoded.indexOf(":");
        if (colon >= 0) {
          const cid = decodeURIComponent(decoded.slice(0, colon));
          const sec = decodeURIComponent(decoded.slice(colon + 1));
          if (cid !== client.clientId) return false;
          presentedSecret = sec;
        }
      } catch {
        return false;
      }
    }
    if (!presentedSecret || !client.clientSecretHash) return false;
    const a = Buffer.from(sha256Hex(presentedSecret), "hex");
    const b = Buffer.from(client.clientSecretHash, "hex");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  private async issueTokenPair(opts: {
    user: AuthUser;
    clientId: string;
    scope: TokenScope;
    resource: string;
  }): Promise<{
    access_token: string;
    token_type: "Bearer";
    expires_in: number;
    refresh_token: string;
    scope: OAuthMcpScope;
  }> {
    const accessToken = `${OAUTH_ACCESS_TOKEN_PREFIX}${crypto.randomBytes(32).toString("base64url")}`;
    const refreshToken = `${OAUTH_REFRESH_TOKEN_PREFIX}${crypto.randomBytes(32).toString("base64url")}`;
    const now = Date.now();
    const record: StoredOAuthToken = {
      id: `kbo_${crypto.randomBytes(8).toString("hex")}`,
      accessTokenHash: sha256Hex(accessToken),
      refreshTokenHash: sha256Hex(refreshToken),
      userId: opts.user.id,
      username: opts.user.username,
      displayName: opts.user.name,
      email: opts.user.email,
      clientId: opts.clientId,
      scope: opts.scope,
      resource: opts.resource,
      createdAt: new Date(now).toISOString(),
      accessExpiresAt: new Date(now + ACCESS_TOKEN_TTL_SECONDS * 1000).toISOString(),
      refreshExpiresAt: new Date(now + REFRESH_TOKEN_TTL_SECONDS * 1000).toISOString()
    };
    const client = this.clients.find(c => c.clientId === opts.clientId);
    if (client) {
      client.lastUsedAt = record.createdAt;
      delete client.pendingUntil;
      await this.persistClients();
    }
    this.tokens.push(record);
    await this.persistTokens();
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refreshToken,
      scope: tokenScopeToOAuthScope(opts.scope)
    };
  }

  private parseCookies(req: Request): Record<string, string> {
    const out: Record<string, string> = {};
    const header = req.headers.cookie;
    if (!header) return out;
    for (const part of header.split(";")) {
      const idx = part.indexOf("=");
      if (idx <= 0) continue;
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
    return out;
  }

  createRouter(auth: AuthService): Router {
    const router = express.Router();

    // RFC 9728: OAuth 2.0 Protected Resource Metadata
    const handleProtectedResourceMetadata = (_req: Request, res: Response) => {
      setOAuthCorsHeaders(res);
      res.setHeader("Cache-Control", "public, max-age=300");
      res.json({
        resource: this.resourceUrl,
        authorization_servers: [this.issuerUrl],
        bearer_methods_supported: ["header"],
        scopes_supported: [...OAUTH_SCOPES],
        resource_documentation: "https://patattzel.github.io/kernbox/guide/api-and-mcp"
      });
    };

    router.options("/.well-known/oauth-protected-resource", (_req, res) => {
      setOAuthCorsHeaders(res);
      res.status(204).end();
    });
    router.options("/.well-known/oauth-protected-resource/mcp", (_req, res) => {
      setOAuthCorsHeaders(res);
      res.status(204).end();
    });
    router.get("/.well-known/oauth-protected-resource", handleProtectedResourceMetadata);
    router.get("/.well-known/oauth-protected-resource/mcp", handleProtectedResourceMetadata);

    // RFC 8414: OAuth 2.0 Authorization Server Metadata
    const handleAuthServerMetadata = (_req: Request, res: Response) => {
      setOAuthCorsHeaders(res);
      res.setHeader("Cache-Control", "public, max-age=300");
      const base = this.issuerUrl;
      res.json({
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        ...(this.registrationOpen ? { registration_endpoint: `${base}/oauth/register` } : {}),
        revocation_endpoint: `${base}/oauth/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
        scopes_supported: [...OAUTH_SCOPES],
        service_documentation: "https://patattzel.github.io/kernbox/guide/api-and-mcp"
      });
    };

    router.options("/.well-known/oauth-authorization-server", (_req, res) => {
      setOAuthCorsHeaders(res);
      res.status(204).end();
    });
    router.get("/.well-known/oauth-authorization-server", handleAuthServerMetadata);

    // CORS preflight for OAuth endpoints
    for (const p of ["/oauth/register", "/oauth/token", "/oauth/revoke"]) {
      router.options(p, (_req, res) => {
        setOAuthCorsHeaders(res);
        res.status(204).end();
      });
    }

    const adminPath = "/api/admin/mcp/registrations";
    router.use(adminPath, async (req, res, next) => {
      res.setHeader("Cache-Control", "no-store");
      const ctx = await auth.authenticateRequestContext(req);
      if (!ctx || ctx.authKind !== "session" || !(await auth.canManageMcpClients(ctx.user))) {
        res.status(ctx ? 403 : 401).json({ error: "MCP administrator session required" });
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD" && req.headers.origin !== new URL(this.issuerUrl).origin) {
        res.status(403).json({ error: "Exact application Origin required" });
        return;
      }
      next();
    });
    router.get(adminPath, async (_req, res) => {
      res.json(await this.pendingSnapshot());
    });
    router.put(`${adminPath}/pause`, express.json({ limit: "1kb" }), (req, res) => {
      if (!this.config.mcpRegistrationEnabled) {
        res.status(409).json({ error: "Registration is disabled by server configuration" });
        return;
      }
      if (typeof req.body?.paused !== "boolean") {
        res.status(400).json({ error: "Expected a boolean paused field" });
        return;
      }
      if (!req.body.paused) this.pausedUntil = 0;
      else if (this.registrationOpen) this.pausedUntil = Date.now() + REGISTRATION_WINDOW_MS;
      res.status(204).end();
    });
    router.delete(`${adminPath}/:id`, async (req, res) => {
      if (!await this.removePending(req.params.id)) {
        res.status(409).json({ error: "Registration is in use or no longer pending" });
        return;
      }
      res.status(204).end();
    });

    // RFC 7591: Dynamic Client Registration
    router.post("/oauth/register", express.json({ limit: "32kb" }), async (req: Request, res: Response) => {
      setOAuthCorsHeaders(res);
      res.setHeader("Cache-Control", "no-store");
      try {
        const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
        if (!this.config.mcpRegistrationEnabled) {
          res.status(403).json({ error: "access_denied", error_description: "New client registration is disabled" });
          return;
        }
        await this.load();
        if (!this.registrationOpen) {
          this.rejected.paused++;
          res.setHeader("Retry-After", String(Math.max(1, Math.ceil((this.pausedUntil - Date.now()) / 1000))));
          res.status(503).json({ error: "temporarily_unavailable" });
          return;
        }
        if (!this.allowAttempt(req)) throw new RegistrationRateError();
        const result = await this.createClient(body, true);
        res.status(201).json(result);
      } catch (err) {
        if (err instanceof RegistrationRateError) {
          this.rejected.limited++;
          res.setHeader("Retry-After", String(REGISTRATION_WINDOW_MS / 1000));
          res.status(429).json({ error: "temporarily_unavailable" });
          return;
        }
        if (err instanceof RegistrationCapacityError) {
          this.rejected.capacity++;
          res.status(503).json({ error: "temporarily_unavailable", error_description: err.message });
          return;
        }
        res.status(400).json({
          error: "invalid_client_metadata",
          error_description: err instanceof Error ? err.message : String(err)
        });
      }
    });

    // OAuth 2.1 Authorization Endpoint (GET: consent page; POST: approve/deny)
    router.get("/oauth/authorize", async (req: Request, res: Response) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Frame-Options", "DENY");
      res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'");

      this.pruneEphemeral();
      const ctx = await auth.authenticateRequestContext(req);
      if (!ctx || ctx.authKind !== "session") {
        // Redirect through Kernbox's interactive login (Cloudron OIDC, Generic OIDC, Local Auth, or Dev login)
        const target = `/auth/login?returnTo=${encodeURIComponent(req.originalUrl)}`;
        if (auth.isOidcEnabled && !auth.isLocalAuthEnabled && !auth.isDevAuthEnabled) {
          res.redirect(302, target);
          return;
        }
        // When Local Auth or Dev Auth is active, send to the SPA login page with returnTo preserved
        res.redirect(302, `/?returnTo=${encodeURIComponent(req.originalUrl)}`);
        return;
      }

      const clientId = typeof req.query.client_id === "string" ? req.query.client_id.trim() : "";
      const redirectUri = typeof req.query.redirect_uri === "string" ? req.query.redirect_uri.trim() : "";
      const responseType = typeof req.query.response_type === "string" ? req.query.response_type.trim() : "";
      const codeChallenge = typeof req.query.code_challenge === "string" ? req.query.code_challenge.trim() : "";
      const codeChallengeMethod =
        typeof req.query.code_challenge_method === "string" ? req.query.code_challenge_method.trim() : "";
      const state = typeof req.query.state === "string" ? req.query.state : "";
      const scope = parseOAuthScopeToTokenScope(req.query.scope, "exec");

      const client = await this.getClient(clientId);
      if (!client || !client.redirectUris.includes(redirectUri)) {
        res.status(400).type("text/plain").send("Invalid client_id or unregistered redirect_uri");
        return;
      }
      if (!scope) {
        const u = new URL(redirectUri);
        u.searchParams.set("error", "invalid_scope");
        if (state) u.searchParams.set("state", state);
        res.redirect(302, u.toString());
        return;
      }
      if (responseType !== "code") {
        const u = new URL(redirectUri);
        u.searchParams.set("error", "unsupported_response_type");
        if (state) u.searchParams.set("state", state);
        res.redirect(302, u.toString());
        return;
      }
      if (!codeChallenge || codeChallengeMethod !== "S256") {
        const u = new URL(redirectUri);
        u.searchParams.set("error", "invalid_request");
        u.searchParams.set("error_description", "PKCE S256 code_challenge is required");
        if (state) u.searchParams.set("state", state);
        res.redirect(302, u.toString());
        return;
      }

      let resource: string;
      try {
        resource = this.validateResourceParam(req.query.resource);
      } catch (err) {
        const u = new URL(redirectUri);
        u.searchParams.set("error", "invalid_target");
        u.searchParams.set("error_description", err instanceof Error ? err.message : "Invalid resource");
        if (state) u.searchParams.set("state", state);
        res.redirect(302, u.toString());
        return;
      }

      const nonce = crypto.randomBytes(24).toString("base64url");
      this.consentTxs.set(nonce, {
        nonce,
        userId: ctx.user.id,
        clientId: client.clientId,
        clientName: client.clientName,
        redirectUri,
        codeChallenge,
        scope,
        resource,
        state,
        expiresAt: Date.now() + CONSENT_TTL_MS
      });

      const cookieParts = [
        `${this.consentCookieName}=${encodeURIComponent(nonce)}`,
        "HttpOnly",
        "SameSite=Lax",
        "Path=/",
        `Max-Age=${Math.floor(CONSENT_TTL_MS / 1000)}`
      ];
      if (this.isHttps) cookieParts.push("Secure");
      res.setHeader("Set-Cookie", cookieParts.join("; "));

      const scopeLabel =
        scope === "full"
          ? "Full MCP access (create/delete instances, templates, exec, files, domains, desktop)"
          : scope === "exec"
            ? "Execute MCP access (start/stop/hibernate VMs, exec, files, snapshots, domains, desktop)"
            : "Read-only MCP access (list instances, read /work files, screenshots, ports)";

      res.status(200).type("text/html; charset=utf-8").send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize MCP Client — Kernbox</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #090d16; color: #e2e8f0; font-family: system-ui, -apple-system, sans-serif; padding: 20px; }
    .card { width: 100%; max-width: 460px; background: #111827; border: 1px solid #1f2937; border-radius: 14px; padding: 24px; box-shadow: 0 20px 50px rgba(0,0,0,.45); }
    h1 { font-size: 1.2rem; margin: 0 0 8px; }
    p { font-size: .92rem; color: #94a3b8; line-height: 1.5; margin: 0 0 16px; }
    .box { background: #0b1220; border: 1px solid #1e293b; border-radius: 10px; padding: 12px 14px; margin-bottom: 16px; font-size: .86rem; }
    .box strong { color: #f8fafc; }
    .label { display: block; font-size: .82rem; color: #94a3b8; margin-bottom: 6px; }
    select { width: 100%; padding: 9px 10px; border-radius: 8px; border: 1px solid #334155; background: #0f172a; color: #f8fafc; margin-bottom: 16px; font-size: .9rem; }
    .actions { display: flex; gap: 10px; justify-content: flex-end; }
    button { border: 0; border-radius: 8px; padding: 10px 16px; font-weight: 600; cursor: pointer; font-size: .9rem; }
    .deny { background: #1e293b; color: #cbd5e1; }
    .approve { background: #0ea5e9; color: #082f49; }
    .note { font-size: .78rem; color: #64748b; margin-top: 14px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Authorize MCP Access</h1>
    <p><strong>${escapeHtml(client.clientName)}</strong> wants to connect to your Kernbox MCP server as <strong>${escapeHtml(ctx.user.username)}</strong>.</p>
    <div class="box">
      <div><strong>Requested scope:</strong> ${escapeHtml(tokenScopeToOAuthScope(scope))}</div>
      <div style="margin-top:6px;color:#94a3b8">${escapeHtml(scopeLabel)}</div>
      <div style="margin-top:8px;font-size:.78rem;color:#64748b;word-break:break-all"><strong>Redirect:</strong> ${escapeHtml(redirectUri)}</div>
    </div>
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="nonce" value="${escapeHtml(nonce)}" />
      <label class="label" for="scope">Granted scope</label>
      <select id="scope" name="scope">
        ${allowedConsentScopes(scope).map(option => {
          const labels = {
            read: "Read-only (list, read files, screenshots)",
            exec: "Execute (start/stop/hibernate, exec, snapshots, desktop)",
            full: "Full lifecycle (create/delete VMs & templates)"
          };
          const value = tokenScopeToOAuthScope(option);
          return `<option value="${value}"${option === scope ? " selected" : ""}>${value} — ${labels[option]}</option>`;
        }).join("\n")}
      </select>
      <div class="actions">
        <button class="deny" type="submit" name="decision" value="deny">Deny</button>
        <button class="approve" type="submit" name="decision" value="approve">Authorize</button>
      </div>
    </form>
    <div class="note">OAuth MCP tokens can never read or modify your Secret Vault values or mint new API tokens.</div>
  </div>
</body>
</html>`);
    });

    router.post(
      "/oauth/authorize",
      express.urlencoded({ extended: false, limit: "16kb" }),
      async (req: Request, res: Response) => {
        res.setHeader("Cache-Control", "no-store");
        this.pruneEphemeral();
        const ctx = await auth.authenticateRequestContext(req);
        if (!ctx || ctx.authKind !== "session") {
          res.status(401).type("text/plain").send("Authentication required");
          return;
        }
        const body = (req.body || {}) as Record<string, unknown>;
        const nonce = typeof body.nonce === "string" ? body.nonce.trim() : "";
        const decision = typeof body.decision === "string" ? body.decision.trim() : "";
        const cookies = this.parseCookies(req);
        const cookieNonce = cookies[this.consentCookieName] || "";

        const tx = nonce ? this.consentTxs.get(nonce) : undefined;
        if (nonce) this.consentTxs.delete(nonce);

        // Clear consent cookie
        const clearParts = [`${this.consentCookieName}=`, "HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=0"];
        if (this.isHttps) clearParts.push("Secure");
        res.setHeader("Set-Cookie", clearParts.join("; "));

        if (!tx || !cookieNonce || cookieNonce !== nonce || tx.userId !== ctx.user.id || tx.expiresAt <= Date.now()) {
          res.status(400).type("text/plain").send("Invalid or expired authorization request");
          return;
        }

        const redirect = new URL(tx.redirectUri);
        if (decision !== "approve") {
          redirect.searchParams.set("error", "access_denied");
          if (tx.state) redirect.searchParams.set("state", tx.state);
          res.redirect(302, redirect.toString());
          return;
        }

        const grantedScope = parseOAuthScopeToTokenScope(body.scope, tx.scope);
        if (!grantedScope || !allowedConsentScopes(tx.scope).includes(grantedScope)) {
          redirect.searchParams.set("error", "invalid_scope");
          if (tx.state) redirect.searchParams.set("state", tx.state);
          res.redirect(302, redirect.toString());
          return;
        }
        const code = crypto.randomBytes(32).toString("base64url");
        this.authCodes.set(code, {
          code,
          user: ctx.user,
          clientId: tx.clientId,
          redirectUri: tx.redirectUri,
          codeChallenge: tx.codeChallenge,
          scope: grantedScope,
          resource: tx.resource,
          expiresAt: Date.now() + AUTH_CODE_TTL_MS
        });

        redirect.searchParams.set("code", code);
        if (tx.state) redirect.searchParams.set("state", tx.state);
        res.redirect(302, redirect.toString());
      }
    );

    // OAuth 2.1 Token Endpoint (authorization_code + refresh_token)
    router.post(
      "/oauth/token",
      express.urlencoded({ extended: false, limit: "32kb" }),
      express.json({ limit: "32kb" }),
      async (req: Request, res: Response) => {
        setOAuthCorsHeaders(res);
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Pragma", "no-cache");
        this.pruneEphemeral();
        await this.load();

        const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
        const grantType = typeof body.grant_type === "string" ? body.grant_type.trim() : "";

        // Resolve client_id from body or Basic auth
        let clientId = typeof body.client_id === "string" ? body.client_id.trim() : "";
        const bodySecret = typeof body.client_secret === "string" ? body.client_secret : undefined;
        const authHeader = req.headers.authorization;
        if (!clientId && typeof authHeader === "string" && authHeader.startsWith("Basic ")) {
          try {
            const decoded = Buffer.from(authHeader.slice(6).trim(), "base64").toString("utf8");
            const colon = decoded.indexOf(":");
            if (colon > 0) clientId = decodeURIComponent(decoded.slice(0, colon));
          } catch {
            // ignore
          }
        }

        const client = await this.getClient(clientId);
        if (!client || !this.verifyClientAuth(req, client, bodySecret)) {
          res.status(401).json({ error: "invalid_client", error_description: "Client authentication failed" });
          return;
        }

        if (grantType === "authorization_code") {
          const code = typeof body.code === "string" ? body.code.trim() : "";
          const redirectUri = typeof body.redirect_uri === "string" ? body.redirect_uri.trim() : "";
          const codeVerifier = typeof body.code_verifier === "string" ? body.code_verifier.trim() : "";

          const codeRec = this.authCodes.get(code);
          if (code) this.authCodes.delete(code); // single-use!
          if (!codeRec || codeRec.expiresAt <= Date.now()) {
            res.status(400).json({ error: "invalid_grant", error_description: "Invalid or expired authorization code" });
            return;
          }
          if (codeRec.clientId !== client.clientId || codeRec.redirectUri !== redirectUri) {
            res.status(400).json({ error: "invalid_grant", error_description: "Client or redirect_uri mismatch" });
            return;
          }
          if (!verifyPkceS256(codeVerifier, codeRec.codeChallenge)) {
            res.status(400).json({ error: "invalid_grant", error_description: "PKCE code_verifier mismatch" });
            return;
          }
          if (body.resource) {
            try {
              const reqResource = this.validateResourceParam(body.resource);
              if (reqResource !== codeRec.resource) {
                res.status(400).json({ error: "invalid_target", error_description: "Resource mismatch" });
                return;
              }
            } catch (err) {
              res.status(400).json({
                error: "invalid_target",
                error_description: err instanceof Error ? err.message : "Invalid resource"
              });
              return;
            }
          }

          const pair = await this.issueTokenPair({
            user: codeRec.user,
            clientId: client.clientId,
            scope: codeRec.scope,
            resource: codeRec.resource
          });
          res.json(pair);
          return;
        }

        if (grantType === "refresh_token") {
          const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token.trim() : "";
          if (!refreshToken.startsWith(OAUTH_REFRESH_TOKEN_PREFIX)) {
            res.status(400).json({ error: "invalid_grant", error_description: "Invalid refresh_token" });
            return;
          }
          const hash = sha256Hex(refreshToken);
          const existing = this.tokens.find((t) => t.refreshTokenHash === hash && !t.revoked);
          if (!existing || existing.clientId !== client.clientId || Date.parse(existing.refreshExpiresAt) <= Date.now()) {
            res.status(400).json({ error: "invalid_grant", error_description: "Invalid or expired refresh_token" });
            return;
          }
          // Rotate: revoke old pair and issue fresh pair
          existing.revoked = true;
          const pair = await this.issueTokenPair({
            user: {
              id: existing.userId,
              username: existing.username,
              name: existing.displayName || existing.username,
              email: existing.email,
              authMode: "token"
            },
            clientId: existing.clientId,
            scope: existing.scope,
            resource: existing.resource
          });
          res.json(pair);
          return;
        }

        res.status(400).json({ error: "unsupported_grant_type", error_description: `Unsupported grant_type: ${grantType}` });
      }
    );

    // RFC 7009: Token Revocation
    router.post(
      "/oauth/revoke",
      express.urlencoded({ extended: false, limit: "16kb" }),
      express.json({ limit: "16kb" }),
      async (req: Request, res: Response) => {
        setOAuthCorsHeaders(res);
        res.setHeader("Cache-Control", "no-store");
        await this.load();
        const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
        const raw = typeof body.token === "string" ? body.token.trim() : "";
        if (raw) {
          const hash = sha256Hex(raw);
          let changed = false;
          for (const t of this.tokens) {
            if (t.accessTokenHash === hash || t.refreshTokenHash === hash) {
              t.revoked = true;
              changed = true;
            }
          }
          if (changed) {
            await this.persistTokens();
          }
        }
        res.status(200).json({ ok: true });
      }
    );

    return router;
  }
}
