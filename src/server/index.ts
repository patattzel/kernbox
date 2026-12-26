import { FrameAssets } from "./frame-assets.js";
import { changeWorkFile, fileRevision, WorkConflict } from "./work-files.js";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import * as nodeModule from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable, type Duplex } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { fileURLToPath } from "node:url";
import express from "express";
import { checkSupport, type GuestSocket } from "unkernel/node";
import { WebSocket, WebSocketServer } from "ws";

nodeModule.enableCompileCache?.();
import { createUnkernelAssetHandler, getInstalledUnkernelVersion } from "./asset-compression.js";
import { AuthService, isSafeRelativeRedirect, parseCookies, type AuthenticatedRequest } from "./auth.js";
import { loadConfig, type AppConfig } from "./config.js";
import { DISPLAY_PKT_IDLE, encodeDisplayFramePacket } from "./display-stream.js";
import { DistroManager, isValidDistroId } from "./distro-manager.js";
import {
  DOMAIN_AUTH_TTL_SECONDS,
  DOMAIN_TICKET_TTL_SECONDS,
  DomainRouteStore,
  domainAuthCookieName,
  extractRequestHostname,
  filterGuestCookieHeader,
  parseWildcardPreviewHost,
  rewriteGuestLoopbackLocation,
  sanitizeGuestSetCookie,
  signDomainAuthCookie,
  signDomainHandoffTicket,
  verifyDomainAuthCookie,
  verifyDomainHandoffTicket
} from "./domains.js";
import { createMcpServer } from "./mcp.js";
import { McpOAuthService } from "./mcp-oauth.js";
import { buildOpenApiSpec } from "./openapi.js";
import { SafeWispServer } from "./safe-wisp.js";
import { SecretVault } from "./secrets.js";
import { PublicShareStore } from "./shares.js";
import { isValidSnapshotId } from "./snapshots.js";
import { buildSshConnectionGuide, parseSshPublicKeys, sanitizeSshPort, setupInstanceSsh } from "./ssh-setup.js";
import { InstanceStorage, isValidInstanceId } from "./storage.js";
import { ApiTokenStore, isValidTokenScope } from "./tokens.js";
import { VmManager } from "./vm-manager.js";

export interface KernboxServerHandle {
  server: http.Server;
  port: number;
  config: AppConfig;
  storage: InstanceStorage;
  secrets: SecretVault;
  shares: PublicShareStore;
  domains: DomainRouteStore;
  tokens: ApiTokenStore;
  auth: AuthService;
  mcpOAuth: McpOAuthService;
  vmManager: VmManager;
  wisp: SafeWispServer;
  close: () => Promise<void>;
}

const WS_TERM_PATH_RE = /^\/ws\/instances\/([a-z0-9-]+)\/terminals\/([a-zA-Z0-9_-]+)$/;
const WS_DISPLAY_PATH_RE = /^\/ws\/instances\/([a-z0-9-]+)\/display$/;
const WS_WAYLAND_PATH_RE = /^\/ws\/instances\/([a-z0-9-]+)\/wayland$/;
const WS_TCP_PATH_RE = /^\/ws\/instances\/([^/]+)\/tcp\/(\d+)$/;
const WS_WISP_PATH_RE = /^\/ws\/instances\/([a-z0-9-]+)\/wisp$/;
const WS_PREVIEW_PATH_RE = /^\/preview\/([^/]+)\/(\d+)(\/.*)?$/;
const WS_PREVIEW_CAP_PATH_RE = /^\/preview-cap\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)(\/.*)?$/;
const WS_SHARE_PATH_RE = /^\/share\/([^/]+)(\/.*)?$/;
const MAX_WS_PROXIES_PER_INSTANCE = 32;
const PREVIEW_CAP_TTL_SECONDS = 12 * 3600;

interface PreviewCapability {
  u: string; // userId
  i: string; // instanceId
  p: number; // port
  exp: number; // unix epoch seconds
}

function signPreviewCapability(secret: Uint8Array, payload: Omit<PreviewCapability, "exp">, ttlSeconds = PREVIEW_CAP_TTL_SECONDS): string {
  const full: PreviewCapability = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds
  };
  const body = Buffer.from(JSON.stringify(full), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", Buffer.from(secret))
    .update("kernbox-preview-cap-v1:")
    .update(body)
    .digest()
    .subarray(0, 16)
    .toString("base64url");
  return `${body}.${sig}`;
}

function verifyPreviewCapability(secret: Uint8Array, token: string): PreviewCapability | null {
  const dot = token.indexOf(".");
  if (dot <= 0 || dot >= token.length - 1 || token.indexOf(".", dot + 1) !== -1) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto
    .createHmac("sha256", Buffer.from(secret))
    .update("kernbox-preview-cap-v1:")
    .update(body)
    .digest()
    .subarray(0, 16);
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
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Partial<PreviewCapability>;
    if (
      typeof parsed.u !== "string" ||
      !parsed.u ||
      typeof parsed.i !== "string" ||
      !isValidInstanceId(parsed.i) ||
      typeof parsed.p !== "number" ||
      !Number.isInteger(parsed.p) ||
      parsed.p < 1 ||
      parsed.p > 65535 ||
      typeof parsed.exp !== "number" ||
      !Number.isFinite(parsed.exp)
    ) {
      return null;
    }
    if (parsed.exp <= Math.floor(Date.now() / 1000)) {
      return null;
    }
    return parsed as PreviewCapability;
  } catch {
    return null;
  }
}

export async function createKernboxServer(overrideConfig?: Partial<AppConfig>): Promise<KernboxServerHandle> {
  const support = await checkSupport();
  if (!support.ok) {
    throw new Error(`Runtime missing WebAssembly/JSPI support for unkernel: ${support.problems.join("; ")}`);
  }

  const config: AppConfig = { ...loadConfig(), ...overrideConfig };
  const primaryOriginUrl = (() => {
    try {
      return new URL(config.appOrigin);
    } catch {
      return new URL(`http://localhost:${config.port}`);
    }
  })();
  const primaryHostname = primaryOriginUrl.hostname.toLowerCase();
  const isHttpsPrimary = primaryOriginUrl.protocol === "https:";
  const isPrimaryOrInternalHost = (hostname: string | null): boolean => {
    if (!hostname) return true;
    if (hostname === primaryHostname || hostname === "localhost") return true;
    if (net.isIP(hostname) !== 0) return true;
    return false;
  };

  const storage = new InstanceStorage(config.dataDir);
  const secrets = new SecretVault(config.dataDir);
  const shares = new PublicShareStore(config.dataDir);
  const domains = new DomainRouteStore(config.dataDir, {
    primaryHostname,
    previewWildcardDomain: config.previewWildcardDomain,
    allowedCustomDomains: config.allowedCustomDomains,
    maxDomainsPerUser: config.maxDomainsPerUser,
    allowPublicDomainRoutes: config.allowPublicDomainRoutes,
    allowLocalhostSubdomains: config.allowDevAuth
  });
  const tokens = new ApiTokenStore(config.dataDir);
  const auth = new AuthService(config, tokens);
  const mcpOAuth = new McpOAuthService(config);
  auth.setMcpOAuth(mcpOAuth);
  if (config.localAuth.enabled) {
    await auth.localUsers.seedFromEnv({
      adminUser: config.localAuth.adminUser,
      adminPassword: config.localAuth.adminPassword,
      extraUsers: config.localAuth.extraUsers
    });
  }
  const distros = new DistroManager(config);
  const wisp = new SafeWispServer({
    allowPrivateNetwork: config.allowPrivateNetwork,
    allowedPrivateHosts: config.allowedPrivateHosts,
    maxStreamsPerClient: config.wispMaxStreams,
    log: (m) => console.log(m)
  });
  await wisp.start();

  const vmManager = new VmManager(
    config,
    storage,
    distros,
    wisp,
    secrets,
    shares,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    domains
  );

  // Track active raw HTTP-Upgrade/WebSocket guest tunnels for connection limits, revocation, and clean shutdown
  const activeProxySocketsByInstance = new Map<string, Set<() => void>>();
  const activeProxySocketsByShare = new Map<string, Set<() => void>>();
  const activeProxySocketsByDomain = new Map<string, Set<() => void>>();
  const disconnectShareProxies = (shareToken: string) => {
    const set = activeProxySocketsByShare.get(shareToken);
    if (!set) return;
    for (const closeFn of [...set]) {
      try {
        closeFn();
      } catch {
        // ignore
      }
    }
    activeProxySocketsByShare.delete(shareToken);
  };
  const disconnectDomainProxies = (hostname: string) => {
    const key = hostname.toLowerCase();
    const set = activeProxySocketsByDomain.get(key);
    if (!set) return;
    for (const closeFn of [...set]) {
      try {
        closeFn();
      } catch {
        // ignore
      }
    }
    activeProxySocketsByDomain.delete(key);
  };
  const disconnectInstanceProxies = (userId: string, instanceId: string) => {
    const instKey = `${userId}:${instanceId}`;
    const set = activeProxySocketsByInstance.get(instKey);
    if (!set) return;
    for (const closeFn of [...set]) {
      try {
        closeFn();
      } catch {
        // ignore
      }
    }
    activeProxySocketsByInstance.delete(instKey);
  };
  vmManager.setOnInstanceHibernated((userId, instanceId) => {
    disconnectInstanceProxies(userId, instanceId);
  });

  // Per-instance sliding-window rate limiter for unauthenticated public Wake-on-Request triggers
  const publicWakeWindow = new Map<string, number[]>();
  const checkPublicWakeRateLimit = (instanceId: string): boolean => {
    const limit = config.publicWakeRateLimitPerMin;
    if (limit <= 0) return true;
    const now = Date.now();
    const cutoff = now - 60_000;
    const hits = (publicWakeWindow.get(instanceId) || []).filter((ts) => ts > cutoff);
    if (hits.length >= limit) {
      publicWakeWindow.set(instanceId, hits);
      return false;
    }
    hits.push(now);
    publicWakeWindow.set(instanceId, hits);
    return true;
  };

  // Single-use short-lived tickets for primary -> custom-domain auth handoff (jti -> expiresAtMs)
  const frameAssets = new FrameAssets();
  const MAX_PENDING_DOMAIN_TICKETS = 2048;
  const pendingDomainTickets = new Map<string, number>();
  const pruneExpiredDomainTickets = () => {
    const now = Date.now();
    for (const [jti, expMs] of pendingDomainTickets) {
      if (expMs <= now) pendingDomainTickets.delete(jti);
    }
  };

  const resolveCustomDomainTarget = (hostname: string): {
    kind: "explicit" | "wildcard";
    hostname: string;
    scopeKey: string;
    access: "private" | "public";
    preserveHost: boolean;
    userId: string | null;
    instanceId: string;
    port: number;
  } | null => {
    const explicit = domains.getByHostname(hostname);
    if (explicit) {
      return {
        kind: "explicit",
        hostname: explicit.hostname,
        scopeKey: explicit.id,
        access: explicit.access,
        preserveHost: explicit.preserveHost,
        userId: explicit.userId,
        instanceId: explicit.instanceId,
        port: explicit.port
      };
    }
    if (config.previewWildcardDomain) {
      const wc = parseWildcardPreviewHost(hostname, config.previewWildcardDomain);
      if (wc) {
        return {
          kind: "wildcard",
          hostname,
          scopeKey: `wc:${wc.instanceId}:${wc.port}`,
          access: "private",
          preserveHost: false,
          userId: null,
          instanceId: wc.instanceId,
          port: wc.port
        };
      }
    }
    return null;
  };

  const domainAuthCookieAttrs = (maxAgeSeconds: number): string => {
    const parts = [`Path=/`, `Max-Age=${maxAgeSeconds}`, "HttpOnly", "SameSite=Lax"];
    if (isHttpsPrimary) parts.push("Secure");
    return parts.join("; ");
  };

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", config.cloudronProxyIps.length > 0 ? [...config.cloudronProxyIps, "loopback"] : true);

  // Top-level Host Router: strictly isolates non-primary (alias / custom / wildcard) domains
  // from Kernbox's own UI, /api/*, /auth/*, /mcp, and /ws/* endpoints.
  app.use(async (req, res, next) => {
    const rawHost = req.headers.host;
    const reqHostname = extractRequestHostname(rawHost);
    if (rawHost !== undefined && !reqHostname) {
      res.status(400).send("Invalid Host header");
      return;
    }
    if (isPrimaryOrInternalHost(reqHostname)) {
      next();
      return;
    }

    const hostname = reqHostname!;
    const target = resolveCustomDomainTarget(hostname);
    if (!target) {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("X-Robots-Tag", "noindex, nofollow");
      res.setHeader("Cache-Control", "no-store");
      res.status(404).type("html").send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>Domain Not Configured — Kernbox</title>
  <style>
    body { margin:0; min-height:100dvh; display:flex; align-items:center; justify-content:center; padding:24px; background:#0a0e14; color:#e6edf6; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
    .card { max-width:440px; width:100%; background:#111722; border:1px solid #222e42; border-radius:14px; padding:24px; }
    h1 { margin:0 0 8px; font-size:18px; }
    p { margin:0; color:#94a3b8; font-size:14px; line-height:1.5; }
    code { color:#38bdf8; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Domain not mapped</h1>
    <p><code>${escapeHtmlServer(hostname)}</code> is not bound to any Kernbox instance port. Map it from your instance's <strong>Preview → Custom Domains</strong> modal.</p>
  </div>
</body>
</html>`);
      return;
    }

    const domCookieName = domainAuthCookieName(isHttpsPrimary);
    const frameScope = target.access === "private" && target.kind === "explicit" && target.port === 43110
      ? JSON.stringify([hostname, target.scopeKey, target.userId, target.instanceId, target.port])
      : undefined;
    let assetPath: string | null = null;

    // One-time auth ticket redemption endpoint on the custom domain itself
    if (req.path === "/__kernbox_auth" && req.method.toUpperCase() === "GET") {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("X-Content-Type-Options", "nosniff");
      const rawTicket = typeof req.query.ticket === "string" ? req.query.ticket : "";
      const nextPath = isSafeRelativeRedirect(req.query.next) ?? "/";
      const ticket = verifyDomainHandoffTicket(config.sessionSecret, rawTicket);
      pruneExpiredDomainTickets();
      if (!ticket || !pendingDomainTickets.has(ticket.jti)) {
        res.status(403).type("html").send(`<!doctype html><meta charset="utf-8"><title>Auth Ticket Expired</title><body style="font-family:sans-serif;background:#0a0e14;color:#e6edf6;padding:32px"><h1>Sign-in ticket expired or already used</h1><p>Please reload the page to sign in again.</p></body>`);
        return;
      }
      // Consume strictly once before issuing cookie
      pendingDomainTickets.delete(ticket.jti);

      const hostMatches = ticket.h === hostname && ticket.r === target.scopeKey;
      const ownerMatches = target.kind === "explicit" ? ticket.u === target.userId : true;
      if (!hostMatches || !ownerMatches) {
        res.status(403).send("Invalid domain auth ticket");
        return;
      }
      const cookieVal = signDomainAuthCookie(config.sessionSecret, {
        u: ticket.u,
        h: hostname,
        r: target.scopeKey
      });
      res.append("Set-Cookie", `${domCookieName}=${encodeURIComponent(cookieVal)}; ${domainAuthCookieAttrs(DOMAIN_AUTH_TTL_SECONDS)}`);
      res.redirect(302, nextPath);
      return;
    }

    // Explicit logout endpoint on custom domain clears the host-only domain-auth cookie
    if (req.path === "/__kernbox_logout" && (req.method.toUpperCase() === "GET" || req.method.toUpperCase() === "POST")) {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      if (frameScope) frameAssets.revoke(frameScope);
      res.append("Set-Cookie", `${domCookieName}=; ${domainAuthCookieAttrs(0)}`);
      res.redirect(302, `${config.appOrigin}/`);
      return;
    }

    let resolvedUserId = target.userId;

    if (target.access === "private") {
      const cookies = parseCookies(req.headers.cookie);
      const rawDomCookie = cookies[domCookieName];
      const verified = rawDomCookie ? verifyDomainAuthCookie(config.sessionSecret, rawDomCookie) : null;
      const cookieValid =
        verified !== null &&
        verified.h === hostname &&
        verified.r === target.scopeKey &&
        (target.kind === "explicit" ? verified.u === target.userId : true);

      if (frameScope && req.method === "GET" && req.headers["sec-fetch-mode"] === "no-cors") {
        assetPath = frameAssets.take(frameScope, req.originalUrl, String(req.headers["sec-fetch-dest"] || ""));
      }
      if (!cookieValid && !assetPath) {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Robots-Tag", "noindex, nofollow");
        const accept = typeof req.headers.accept === "string" ? req.headers.accept : "";
        const fetchMode = String(req.headers["sec-fetch-mode"] || "").toLowerCase();
        if (req.method.toUpperCase() === "GET" && (fetchMode === "navigate" || accept.includes("text/html"))) {
          const safeNext = isSafeRelativeRedirect(req.originalUrl) ?? "/";
          const handoffUrl = `${config.appOrigin}/auth/domain-handoff?host=${encodeURIComponent(hostname)}&next=${encodeURIComponent(safeNext)}`;
          res.redirect(302, handoffUrl);
          return;
        }
        res.status(401).json({ error: "Authentication required for private domain" });
        return;
      }

      if (cookieValid) resolvedUserId = verified.u;

      // CSRF protection on mutating requests for private custom domains
      const method = req.method.toUpperCase();
      if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
        const origin = req.headers.origin;
        const fetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
        if (fetchSite === "cross-site") {
          res.status(403).json({ error: "Cross-site request rejected" });
          return;
        }
        if (origin && !isSameDomainOrigin(origin, hostname, isHttpsPrimary)) {
          res.status(403).json({ error: "Cross-origin request rejected" });
          return;
        }
      }
    }

    if (!resolvedUserId) {
      res.status(403).send("Forbidden");
      return;
    }

    const meta = await storage.readMeta(resolvedUserId, target.instanceId);
    if (!meta) {
      res.setHeader("X-Robots-Tag", "noindex, nofollow");
      res.status(404).send("Instance not found");
      return;
    }

    await proxyGuestDomainHttp(req, res, {
      userId: resolvedUserId,
      meta,
      port: target.port,
      hostname,
      isPrivate: target.access === "private",
      frameScope,
      assetPath,
      preserveHost: target.preserveHost
    });
  });

  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    res.setHeader("Referrer-Policy", "same-origin");
    // Enable SharedArrayBuffer in modern browsers for local Browser-Compute VMs
    // (exempt sandboxed previews/shares and cross-origin OAuth/MCP discovery endpoints)
    const isSandboxedProxy =
      req.path.startsWith("/preview/") || req.path.startsWith("/preview-cap/") || req.path.startsWith("/share/");
    const isCrossOriginOAuthOrMcp =
      req.path.startsWith("/.well-known/") ||
      req.path === "/oauth/register" ||
      req.path === "/oauth/token" ||
      req.path === "/oauth/revoke" ||
      req.path === "/mcp";
    if (!isSandboxedProxy && !isCrossOriginOAuthOrMcp) {
      res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
      res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
      res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    }
    // Enforce Origin check on cookie-authenticated state-changing requests
    // (exempt capability-authenticated /share/ & /preview-cap/ proxies, Bearer-token requests,
    //  stateless OAuth client endpoints, and cookie-less /mcp discovery calls)
    const hasBearer = typeof req.headers.authorization === "string" && req.headers.authorization.startsWith("Bearer ");
    const isStatelessOAuthEndpoint =
      req.path === "/oauth/register" || req.path === "/oauth/token" || req.path === "/oauth/revoke";
    const isCookieLessMcp = req.path === "/mcp" && !req.headers.cookie;
    if (
      !hasBearer &&
      !isStatelessOAuthEndpoint &&
      !isCookieLessMcp &&
      !req.path.startsWith("/share/") &&
      !req.path.startsWith("/preview-cap/") &&
      req.method !== "GET" &&
      req.method !== "HEAD" &&
      req.method !== "OPTIONS"
    ) {
      const origin = req.headers.origin;
      if (origin && !isAllowedOrigin(origin, req.headers.host, config.appOrigin)) {
        res.status(403).json({ error: "Cross-origin request rejected" });
        return;
      }
    }
    next();
  });

  // OAuth 2.1 Authorization Server + RFC 9728 Protected Resource Metadata + RFC 7591 DCR for MCP clients
  // Mounted strictly AFTER the Top-Level Host Router so custom/alias domains can never reach /oauth/* or /.well-known/*.
  app.use(mcpOAuth.createRouter(auth));

  // Serve unkernel browser wasm/gl runtime assets with Brotli/Gzip + version-pinned immutable caching
  const unkernelVersion = getInstalledUnkernelVersion();
  app.get("/unkernel/:asset", createUnkernelAssetHandler({ version: unkernelVersion }));

  // Cloudron health check & OpenAPI spec (unauthenticated)
  app.get("/health", (_req, res) => {
    res.json({
      status: "ok",
      app: "kernbox",
      unkernelVersion,
      ...vmManager.getRunningSummary()
    });
  });

  app.get("/api/openapi.json", (req, res) => {
    const origin = req.headers.host ? `${req.protocol}://${req.headers.host}` : config.appOrigin;
    res.json(buildOpenApiSpec(origin));
  });

  // Standalone zero-dependency SSH-over-WebSocket CLI helper (unauthenticated download)
  app.get("/cli/kernbox-ssh", (_req, res) => {
    const serverDir = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      path.resolve(serverDir, "../../bin/kernbox-ssh.mjs"),
      path.resolve(process.cwd(), "bin/kernbox-ssh.mjs")
    ];
    const cliPath = candidates.find((p) => fs.existsSync(p));
    if (!cliPath) {
      res.status(404).type("text/plain").send("kernbox-ssh CLI script not found\n");
      return;
    }
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", 'inline; filename="kernbox-ssh"');
    res.setHeader("Cache-Control", "public, max-age=300");
    res.sendFile(cliPath);
  });

  // Streamable HTTP Model Context Protocol (MCP 2026-07-28 .. 2025-03-26) server for AI agents
  const mcpServer = createMcpServer({
    vmManager,
    storage,
    shares,
    domains,
    config,
    appOrigin: config.appOrigin,
    onDomainRemoved: disconnectDomainProxies
  });

  const setMcpCorsHeaders = (res: express.Response) => {
    // Allow cross-origin Bearer-token MCP clients without `Access-Control-Allow-Credentials`,
    // so browser cookies are never exposed cross-origin.
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version"
    );
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, MCP-Protocol-Version, Allow");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  };

  app.options("/mcp", (_req, res) => {
    setMcpCorsHeaders(res);
    res.setHeader("Allow", "POST, DELETE, OPTIONS");
    res.setHeader("Access-Control-Max-Age", "86400");
    res.status(204).end();
  });

  app.get("/mcp", (_req, res) => {
    setMcpCorsHeaders(res);
    res.setHeader("Allow", "POST, DELETE, OPTIONS");
    res.status(405).json({
      error: "Method Not Allowed: Kernbox MCP uses Streamable HTTP POST /mcp"
    });
  });

  app.delete("/mcp", (req, res) => {
    setMcpCorsHeaders(res);
    const sid = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"] : undefined;
    mcpServer.deleteSession(sid);
    res.status(204).end();
  });

  app.post(
    "/mcp",
    (_req, res, next) => {
      setMcpCorsHeaders(res);
      next();
    },
    auth.requireMcpAuth,
    express.json({ limit: "2mb" }),
    mcpServer.handlePost
  );

  // Primary-origin -> Custom-domain authenticated handoff (issues single-use 60s ticket)
  app.get("/auth/domain-handoff", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    const rawHost = typeof req.query.host === "string" ? req.query.host : "";
    const targetHostname = extractRequestHostname(rawHost);
    if (!targetHostname || isPrimaryOrInternalHost(targetHostname)) {
      res.status(400).send("Invalid target domain");
      return;
    }

    // Only ever redirect to an active registered domain route or valid wildcard preview subdomain (no open redirect)
    const target = resolveCustomDomainTarget(targetHostname);
    if (!target) {
      res.status(404).send("Domain route not found");
      return;
    }

    const ctx = await auth.authenticateRequestContext(req);
    if (!ctx || ctx.authKind !== "session") {
      const returnTo = isSafeRelativeRedirect(req.originalUrl) ?? "/";
      res.redirect(302, `/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
      return;
    }

    if (target.kind === "explicit") {
      if (target.userId !== ctx.user.id) {
        res.status(403).type("html").send(`<!doctype html><meta charset="utf-8"><title>Access Denied — Kernbox</title><body style="font-family:sans-serif;background:#0a0e14;color:#e6edf6;padding:32px"><h1>Access denied</h1><p>This private domain belongs to another Kernbox user.</p></body>`);
        return;
      }
    } else {
      const meta = await storage.readMeta(ctx.user.id, target.instanceId);
      if (!meta) {
        res.status(404).type("html").send(`<!doctype html><meta charset="utf-8"><title>Instance Not Found — Kernbox</title><body style="font-family:sans-serif;background:#0a0e14;color:#e6edf6;padding:32px"><h1>Instance not found</h1><p>You do not own an instance matching this preview subdomain.</p></body>`);
        return;
      }
    }

    pruneExpiredDomainTickets();
    if (pendingDomainTickets.size >= MAX_PENDING_DOMAIN_TICKETS) {
      // Evict oldest entry to stay bounded
      const oldest = pendingDomainTickets.keys().next().value;
      if (oldest) pendingDomainTickets.delete(oldest);
    }

    const jti = crypto.randomBytes(16).toString("base64url");
    pendingDomainTickets.set(jti, Date.now() + DOMAIN_TICKET_TTL_SECONDS * 1000);

    const ticket = signDomainHandoffTicket(config.sessionSecret, {
      jti,
      u: ctx.user.id,
      h: targetHostname,
      r: target.scopeKey
    });
    const safeNext = isSafeRelativeRedirect(req.query.next) ?? "/";

    // Preserve non-standard HTTP port in local dev / tests while using clean HTTPS on Cloudron
    let portSuffix = "";
    if (primaryOriginUrl.port) {
      portSuffix = `:${primaryOriginUrl.port}`;
    } else if (!isHttpsPrimary && typeof req.headers.host === "string") {
      const colonIdx = req.headers.host.lastIndexOf(":");
      if (colonIdx > 0 && /^\d+$/.test(req.headers.host.slice(colonIdx + 1))) {
        portSuffix = req.headers.host.slice(colonIdx);
      }
    }

    const dest = `${primaryOriginUrl.protocol}//${targetHostname}${portSuffix}/__kernbox_auth?ticket=${encodeURIComponent(ticket)}&next=${encodeURIComponent(safeNext)}`;
    res.redirect(302, dest);
  });

  // Session-specific responses must never outlive a deployment or account switch.
  app.use(["/auth", "/api"], (_req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store");
    next();
  });

  // Auth routes
  app.use("/auth", express.json({ limit: "2mb" }), auth.createRouter());

  // Protected API routes
  const api = express.Router();
  api.use(auth.requireAuth);
  const defaultApiJsonParser = express.json({ limit: "2mb" });
  api.use((req, res, next) => {
    if (req.method === "POST" && /^\/instances\/[^/]+\/guest-files\/?$/.test(req.path)) {
      next();
      return;
    }
    defaultApiJsonParser(req, res, next);
  });

  // Allow any /api/instances/:id/* route to accept either the full instance ID (e.g. devbox-1a2b3c4d)
  // or a unique case-insensitive instance name (e.g. devbox).
  api.param("id", async (req: AuthenticatedRequest, res, next, rawId) => {
    try {
      const meta = await storage.resolveInstanceMeta(req.user!.id, String(rawId || ""));
      if (meta) {
        req.params.id = meta.id;
      }
      next();
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.get("/me", (req: AuthenticatedRequest, res) => {
    res.json({
      user: req.user,
      unkernelVersion,
      wlandVersion: vmManager.getWlandVersion(),
      limits: {
        maxInstancesPerUser: config.maxInstancesPerUser,
        maxRunningPerUser: config.maxRunningPerUser,
        minMemoryMiB: config.minMemoryMiB,
        maxMemoryMiB: config.maxMemoryMiB,
        defaultMemoryMiB: config.defaultMemoryMiB,
        defaultCpus: config.defaultCpus,
        maxCpusPerInstance: config.maxCpusPerInstance,
        minDiskGiB: config.minDiskGiB,
        defaultDiskGiB: config.defaultDiskGiB,
        maxDiskGiB: config.maxDiskGiB,
        idleTimeoutMinutes: Math.round(config.idleTimeoutMs / 60_000),
        defaultAutoHibernate: config.defaultAutoHibernate,
        wakeTimeoutMs: config.wakeTimeoutMs,
        localAuthEnabled: config.localAuth.enabled,
        maxSnapshotsPerInstance: config.maxSnapshotsPerInstance,
        maxTemplatesPerUser: config.maxTemplatesPerUser,
        maxOciImportMiB: Math.round(config.maxOciImportBytes / (1024 * 1024)),
        maxDomainsPerUser: config.maxDomainsPerUser,
        previewWildcardDomain: config.previewWildcardDomain,
        cloudronAliasDomains: config.cloudronAliasDomains,
        allowedCustomDomains: config.allowedCustomDomains,
        allowedPrivateHosts: config.allowedPrivateHosts,
        allowPublicDomainRoutes: config.allowPublicDomainRoutes,
        wispMaxStreams: config.wispMaxStreams
      }
    });
  });

  api.get("/distros", (_req, res) => {
    res.json({ distros: distros.listDistros() });
  });

  // ---- Reusable Custom Templates & Declarative Blueprint Builder ----

  api.get("/templates", auth.requireScope("read"), async (req: AuthenticatedRequest, res) => {
    try {
      const templates = await vmManager.listTemplates(req.user!.id);
      const builds = vmManager.listTemplateBuilds(req.user!.id);
      res.json({ templates, builds });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.post("/templates/from-instance", auth.requireScope("full"), async (req: AuthenticatedRequest, res) => {
    try {
      const instanceRef = typeof req.body?.instanceId === "string" ? req.body.instanceId.trim() : "";
      if (!instanceRef) {
        res.status(400).json({ error: "instanceId is required" });
        return;
      }
      const resolved = await storage.resolveInstanceMeta(req.user!.id, instanceRef);
      if (!resolved) {
        res.status(404).json({ error: "Source instance not found" });
        return;
      }
      const resolvedId = resolved.id;
      const name = typeof req.body?.name === "string" ? req.body.name : "";
      const description = typeof req.body?.description === "string" ? req.body.description : undefined;
      const shared = req.body?.shared === true;
      const includeWork = req.body?.includeWork === true;
      const recipe = typeof req.body?.recipe === "string" ? req.body.recipe : undefined;
      const template = await vmManager.saveInstanceAsTemplate(
        req.user!.id,
        req.user!.name || req.user!.username || req.user!.id,
        resolvedId,
        { name, description, shared, includeWork, recipe }
      );
      res.status(201).json({ template });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.post("/templates/build", auth.requireScope("full"), async (req: AuthenticatedRequest, res) => {
    try {
      const name = typeof req.body?.name === "string" ? req.body.name : "";
      const description = typeof req.body?.description === "string" ? req.body.description : undefined;
      const shared = req.body?.shared === true;
      const distro = isValidDistroId(req.body?.distro) ? req.body.distro : "alpine";
      const recipe = typeof req.body?.recipe === "string" ? req.body.recipe : "";
      const startupCommand = typeof req.body?.startupCommand === "string" ? req.body.startupCommand : undefined;
      const memoryMiB = typeof req.body?.memoryMiB === "number" ? req.body.memoryMiB : undefined;
      const cpus = typeof req.body?.cpus === "number" ? req.body.cpus : undefined;
      const diskSizeGiB = typeof req.body?.diskSizeGiB === "number" ? req.body.diskSizeGiB : undefined;
      const desktop = req.body?.desktop === true;
      const desktopSize =
        req.body?.desktopSize === "800x600" || req.body?.desktopSize === "1024x640" || req.body?.desktopSize === "1280x720"
          ? req.body.desktopSize
          : undefined;
      const desktopBackend =
        req.body?.desktopBackend === "wayland" || req.body?.desktopBackend === "fbdev"
          ? req.body.desktopBackend
          : undefined;
      const keepAlive = req.body?.keepAlive === true;
      const egressPolicy =
        req.body?.egressPolicy && typeof req.body.egressPolicy === "object" ? req.body.egressPolicy : undefined;

      const job = await vmManager.startTemplateBuild(
        req.user!.id,
        req.user!.name || req.user!.username || req.user!.id,
        {
          name,
          description,
          shared,
          distro,
          recipe,
          startupCommand,
          memoryMiB,
          cpus,
          diskSizeGiB,
          desktop,
          desktopSize,
          desktopBackend,
          keepAlive,
          egressPolicy
        }
      );
      res.status(202).json({ job });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  // Import any linux/arm64 OCI/Docker image into a reusable Kernbox template (zero Docker daemon, Cloudron-safe)
  api.post("/templates/import-oci", auth.requireScope("full"), async (req: AuthenticatedRequest, res) => {
    try {
      const image = typeof req.body?.image === "string" ? req.body.image.trim() : "";
      if (!image) {
        res.status(400).json({ error: "image is required (e.g. python:3.12-alpine, node:22-slim, ghcr.io/org/app:tag)" });
        return;
      }
      const name = typeof req.body?.name === "string" ? req.body.name : undefined;
      const description = typeof req.body?.description === "string" ? req.body.description : undefined;
      const shared = req.body?.shared === true;
      const startupCommand = typeof req.body?.startupCommand === "string" ? req.body.startupCommand : undefined;
      const memoryMiB = typeof req.body?.memoryMiB === "number" ? req.body.memoryMiB : undefined;
      const cpus = typeof req.body?.cpus === "number" ? req.body.cpus : undefined;
      const diskSizeGiB = typeof req.body?.diskSizeGiB === "number" ? req.body.diskSizeGiB : undefined;
      const desktop = req.body?.desktop === true;
      const desktopSize =
        req.body?.desktopSize === "800x600" || req.body?.desktopSize === "1024x640" || req.body?.desktopSize === "1280x720"
          ? req.body.desktopSize
          : undefined;
      const desktopBackend =
        req.body?.desktopBackend === "wayland" || req.body?.desktopBackend === "fbdev"
          ? req.body.desktopBackend
          : undefined;
      const keepAlive = req.body?.keepAlive === true;
      const egressPolicy =
        req.body?.egressPolicy && typeof req.body.egressPolicy === "object" ? req.body.egressPolicy : undefined;
      const username = typeof req.body?.username === "string" ? req.body.username : undefined;
      const password = typeof req.body?.password === "string" ? req.body.password : undefined;
      const authCreds = username || password ? { username, password } : undefined;
      const allowInsecureHttp = req.body?.allowInsecureHttp === true && config.allowPrivateNetwork;

      const job = await vmManager.startOciTemplateImport(
        req.user!.id,
        req.user!.name || req.user!.username || req.user!.id,
        {
          image,
          name,
          description,
          shared,
          startupCommand,
          memoryMiB,
          cpus,
          diskSizeGiB,
          desktop,
          desktopSize,
          desktopBackend,
          keepAlive,
          egressPolicy,
          auth: authCreds,
          allowInsecureHttp
        }
      );
      res.status(202).json({ job });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.get("/templates/builds/:jobId", auth.requireScope("read"), (req: AuthenticatedRequest, res) => {
    const jobId = paramStr(req.params.jobId);
    const job = vmManager.getTemplateBuild(req.user!.id, jobId);
    if (!job) {
      res.status(404).json({ error: "Build job not found" });
      return;
    }
    res.json({ job });
  });

  // Open a Git repository (with optional .devcontainer/devcontainer.json) directly as a ready-to-code Server-VM workspace
  api.post("/workspaces/import-git", auth.requireScope("full"), async (req: AuthenticatedRequest, res) => {
    try {
      const repoUrl = typeof req.body?.repoUrl === "string" ? req.body.repoUrl.trim() : "";
      if (!repoUrl) {
        res.status(400).json({ error: "repoUrl is required (e.g. https://github.com/owner/repo or github:owner/repo)" });
        return;
      }
      const branch = typeof req.body?.branch === "string" ? req.body.branch : undefined;
      const token = typeof req.body?.token === "string" ? req.body.token : undefined;
      const name = typeof req.body?.name === "string" ? req.body.name : undefined;
      const distro =
        req.body?.distro === "alpine" || req.body?.distro === "debian" || req.body?.distro === "base"
          ? req.body.distro
          : undefined;
      const useDevcontainerImage = req.body?.useDevcontainerImage !== false;
      const strictDevcontainerImage = req.body?.strictDevcontainerImage === true;
      const runPostCreate = req.body?.runPostCreate !== false;
      const memoryMiB = typeof req.body?.memoryMiB === "number" ? req.body.memoryMiB : undefined;
      const cpus = typeof req.body?.cpus === "number" ? req.body.cpus : undefined;
      const diskSizeGiB = typeof req.body?.diskSizeGiB === "number" ? req.body.diskSizeGiB : undefined;
      const desktop = req.body?.desktop === true;
      const desktopSize =
        req.body?.desktopSize === "800x600" || req.body?.desktopSize === "1024x640" || req.body?.desktopSize === "1280x720"
          ? req.body.desktopSize
          : undefined;
      const desktopBackend =
        req.body?.desktopBackend === "wayland" || req.body?.desktopBackend === "fbdev"
          ? req.body.desktopBackend
          : undefined;
      const network = req.body?.network !== false;
      const autoHibernate = typeof req.body?.autoHibernate === "boolean" ? req.body.autoHibernate : undefined;
      const startupCommand = typeof req.body?.startupCommand === "string" ? req.body.startupCommand : undefined;
      const autoStart = req.body?.autoStart !== false;
      const ociUsername = typeof req.body?.ociUsername === "string" ? req.body.ociUsername : undefined;
      const ociPassword = typeof req.body?.ociPassword === "string" ? req.body.ociPassword : undefined;
      const ociAuth = ociUsername || ociPassword ? { username: ociUsername, password: ociPassword } : undefined;
      const allowInsecureHttp = req.body?.allowInsecureHttp === true && config.allowPrivateNetwork;

      const job = await vmManager.startGitWorkspaceImport(
        req.user!.id,
        req.user!.name || req.user!.username || req.user!.id,
        {
          repoUrl,
          branch,
          token,
          name,
          distro,
          useDevcontainerImage,
          strictDevcontainerImage,
          runPostCreate,
          ociAuth,
          allowInsecureHttp,
          memoryMiB,
          cpus,
          diskSizeGiB,
          desktop,
          desktopSize,
          desktopBackend,
          network,
          autoHibernate,
          startupCommand,
          autoStart
        }
      );
      res.status(202).json({ job });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.get("/workspaces/imports", auth.requireScope("read"), (req: AuthenticatedRequest, res) => {
    res.json({ jobs: vmManager.listWorkspaceImports(req.user!.id) });
  });

  api.get("/workspaces/imports/:jobId", auth.requireScope("read"), (req: AuthenticatedRequest, res) => {
    const jobId = paramStr(req.params.jobId);
    const job = vmManager.getWorkspaceImport(req.user!.id, jobId);
    if (!job) {
      res.status(404).json({ error: "Workspace import job not found" });
      return;
    }
    res.json({ job });
  });

  api.post("/templates/:id/rebuild", auth.requireScope("full"), async (req: AuthenticatedRequest, res) => {
    try {
      const id = paramStr(req.params.id);
      const job = await vmManager.rebuildTemplate(
        req.user!.id,
        req.user!.name || req.user!.username || req.user!.id,
        id,
        {
          name: typeof req.body?.name === "string" ? req.body.name : undefined,
          description: typeof req.body?.description === "string" ? req.body.description : undefined,
          shared: typeof req.body?.shared === "boolean" ? req.body.shared : undefined,
          recipe: typeof req.body?.recipe === "string" ? req.body.recipe : undefined,
          startupCommand: typeof req.body?.startupCommand === "string" ? req.body.startupCommand : undefined,
          memoryMiB: typeof req.body?.memoryMiB === "number" ? req.body.memoryMiB : undefined,
          cpus: typeof req.body?.cpus === "number" ? req.body.cpus : undefined,
          diskSizeGiB: typeof req.body?.diskSizeGiB === "number" ? req.body.diskSizeGiB : undefined,
          desktop: typeof req.body?.desktop === "boolean" ? req.body.desktop : undefined,
          desktopSize:
            req.body?.desktopSize === "800x600" || req.body?.desktopSize === "1024x640" || req.body?.desktopSize === "1280x720"
              ? req.body.desktopSize
              : undefined,
          desktopBackend:
            req.body?.desktopBackend === "wayland" || req.body?.desktopBackend === "fbdev"
              ? req.body.desktopBackend
              : undefined,
          keepAlive: typeof req.body?.keepAlive === "boolean" ? req.body.keepAlive : undefined,
          egressPolicy:
            req.body?.egressPolicy && typeof req.body.egressPolicy === "object" ? req.body.egressPolicy : undefined
        }
      );
      res.status(202).json({ job });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.patch("/templates/:id", auth.requireScope("full"), async (req: AuthenticatedRequest, res) => {
    try {
      const id = paramStr(req.params.id);
      const template = await vmManager.updateTemplate(req.user!.id, id, {
        name: typeof req.body?.name === "string" ? req.body.name : undefined,
        description: typeof req.body?.description === "string" ? req.body.description : undefined,
        shared: typeof req.body?.shared === "boolean" ? req.body.shared : undefined,
        startupCommand: typeof req.body?.startupCommand === "string" ? req.body.startupCommand : undefined,
        recipe:
          req.body?.recipe === null ? null : typeof req.body?.recipe === "string" ? req.body.recipe : undefined,
        memoryMiB: typeof req.body?.memoryMiB === "number" ? req.body.memoryMiB : undefined,
        cpus: typeof req.body?.cpus === "number" ? req.body.cpus : undefined,
        keepAlive: typeof req.body?.keepAlive === "boolean" ? req.body.keepAlive : undefined,
        egressPolicy:
          req.body?.egressPolicy && typeof req.body.egressPolicy === "object" ? req.body.egressPolicy : undefined
      });
      res.json({ template });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.get("/templates/:id/disk.kwsparse", auth.requireScope("read"), async (req: AuthenticatedRequest, res) => {
    try {
      const id = paramStr(req.params.id);
      const { filePath } = await vmManager.exportTemplateKwsparse(req.user!.id, id);
      res.setHeader("Cache-Control", "private, max-age=300");
      res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      res.type("application/octet-stream");
      res.sendFile(filePath);
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.delete("/templates/:id", auth.requireScope("full"), async (req: AuthenticatedRequest, res) => {
    try {
      const id = paramStr(req.params.id);
      await vmManager.deleteTemplate(req.user!.id, id);
      res.json({ ok: true });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  // Real-time host notifications sent by in-guest `kernbox notify <msg>`
  api.get("/notifications", auth.requireScope("read"), (req: AuthenticatedRequest, res) => {
    const rawSince = typeof req.query.since === "string" ? Number.parseInt(req.query.since, 10) : 0;
    const since = Number.isFinite(rawSince) && rawSince > 0 ? rawSince : 0;
    res.json(vmManager.pollNotifications(req.user!.id, since));
  });

  // Stream base distro .erofs images (with Range support) to authenticated Browser-Compute VMs
  api.get("/distros/:distroId/image", auth.requireScope("read"), async (req: AuthenticatedRequest, res) => {
    const distroId = paramStr(req.params.distroId);
    if (!isValidDistroId(distroId)) {
      res.status(400).json({ error: "Invalid distro ID" });
      return;
    }
    try {
      const filePath = await distros.resolveDistroPath(distroId);
      if (!filePath) {
        res.status(404).json({ error: "Distro uses built-in initramfs (no external image)" });
        return;
      }
      res.setHeader("Cache-Control", "private, max-age=86400");
      res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      res.type("application/octet-stream");
      res.sendFile(filePath);
    } catch (err) {
      res.status(502).json({ error: errorMessage(err) });
    }
  });

  // Personal Access Tokens (browser-session-only management; tokens cannot mint/revoke tokens)
  api.get("/tokens", auth.requireScope("session"), (req: AuthenticatedRequest, res) => {
    res.json({ tokens: tokens.listForUser(req.user!.id) });
  });

  api.post("/tokens", auth.requireScope("session"), async (req: AuthenticatedRequest, res) => {
    try {
      const name = typeof req.body?.name === "string" ? req.body.name : "";
      const scope = isValidTokenScope(req.body?.scope) ? req.body.scope : "exec";
      const ttlDays =
        req.body?.ttlDays === null || req.body?.ttlDays === undefined || req.body?.ttlDays === 0
          ? null
          : Number(req.body.ttlDays);
      const created = await tokens.createToken(req.user!, { name, scope, ttlDays });
      res.status(201).json(created);
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.delete("/tokens/:tokenId", auth.requireScope("session"), async (req: AuthenticatedRequest, res) => {
    const tokenId = paramStr(req.params.tokenId);
    const removed = await tokens.revokeToken(req.user!.id, tokenId);
    if (!removed) {
      res.status(404).json({ error: "API token not found" });
      return;
    }
    res.json({ ok: true });
  });

  // Encrypted per-user secret vault (session-only management; write-only: plaintext values are NEVER returned over HTTP)
  api.get("/secrets", auth.requireScope("session"), async (req: AuthenticatedRequest, res) => {
    try {
      const list = await secrets.listUserSecrets(req.user!.id);
      res.json({ secrets: list });
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  api.put("/secrets/:name", auth.requireScope("session"), async (req: AuthenticatedRequest, res) => {
    try {
      const name = paramStr(req.params.name);
      const summary = await secrets.setUserSecret(req.user!.id, name, req.body?.value);
      await vmManager.syncSecretsForUser(req.user!.id);
      res.json({ secret: summary });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.delete("/secrets/:name", auth.requireScope("session"), async (req: AuthenticatedRequest, res) => {
    try {
      const name = paramStr(req.params.name);
      await secrets.deleteUserSecret(req.user!.id, name);
      await vmManager.syncSecretsForUser(req.user!.id);
      res.json({ ok: true });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.get("/instances/:id/secrets", auth.requireScope("session"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    const meta = await storage.readMeta(req.user!.id, id);
    if (!meta) {
      res.status(404).json({ error: "Instance not found" });
      return;
    }
    try {
      const list = await secrets.listInstanceSecrets(req.user!.id, id);
      res.json({ secrets: list });
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  api.put("/instances/:id/secrets/:name", auth.requireScope("session"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    const meta = await storage.readMeta(req.user!.id, id);
    if (!meta) {
      res.status(404).json({ error: "Instance not found" });
      return;
    }
    try {
      const name = paramStr(req.params.name);
      const summary = await secrets.setInstanceSecret(req.user!.id, id, name, req.body?.value);
      await vmManager.syncSecretsForUser(req.user!.id, id);
      res.json({ secret: summary });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.delete("/instances/:id/secrets/:name", auth.requireScope("session"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    const meta = await storage.readMeta(req.user!.id, id);
    if (!meta) {
      res.status(404).json({ error: "Instance not found" });
      return;
    }
    try {
      const name = paramStr(req.params.name);
      await secrets.deleteInstanceSecret(req.user!.id, id, name);
      await vmManager.syncSecretsForUser(req.user!.id, id);
      res.json({ ok: true });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.get("/instances", auth.requireScope("read"), async (req: AuthenticatedRequest, res) => {
    try {
      const instances = await vmManager.listViews(req.user!.id);
      res.json({ instances });
    } catch (err) {
      res.status(500).json({ error: errorMessage(err) });
    }
  });

  api.post("/instances/migrate", auth.requireScope("full"), async (req: AuthenticatedRequest, res) => {
    try {
      const result = await vmManager.migrateInstances(req.user!.id, {
        enableZram: req.body?.enableZram !== false,
        cleanIncompatibleSnapshots: req.body?.cleanIncompatibleSnapshots !== false,
        restartRunning: req.body?.restartRunning !== false
      });
      res.json(result);
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.post("/instances", auth.requireScope("full"), async (req: AuthenticatedRequest, res) => {
    try {
      const name = typeof req.body?.name === "string" ? req.body.name : "";
      const templateId =
        typeof req.body?.templateId === "string" && req.body.templateId.trim()
          ? req.body.templateId.trim()
          : undefined;
      const includeTemplateWork =
        typeof req.body?.includeTemplateWork === "boolean" ? req.body.includeTemplateWork : undefined;
      const distro = isValidDistroId(req.body?.distro) ? req.body.distro : "alpine";
      const computeMode =
        req.body?.computeMode === "browser"
          ? "browser"
          : req.body?.computeMode === "server"
            ? "server"
            : undefined;
      const desktop = typeof req.body?.desktop === "boolean" ? req.body.desktop : undefined;
      const desktopSize =
        req.body?.desktopSize === "800x600" || req.body?.desktopSize === "1024x640" || req.body?.desktopSize === "1280x720"
          ? req.body.desktopSize
          : undefined;
      const desktopBackend =
        req.body?.desktopBackend === "wayland" || req.body?.desktopBackend === "fbdev"
          ? req.body.desktopBackend
          : undefined;
      const browserGpu = typeof req.body?.browserGpu === "boolean" ? req.body.browserGpu : undefined;
      const browserAudio = typeof req.body?.browserAudio === "boolean" ? req.body.browserAudio : undefined;
      const browserCamera = typeof req.body?.browserCamera === "boolean" ? req.body.browserCamera : undefined;
      const browserSerial = typeof req.body?.browserSerial === "boolean" ? req.body.browserSerial : undefined;
      const browserUsb = typeof req.body?.browserUsb === "boolean" ? req.body.browserUsb : undefined;
      const browserBluetooth = typeof req.body?.browserBluetooth === "boolean" ? req.body.browserBluetooth : undefined;
      const memoryMiB = typeof req.body?.memoryMiB === "number" ? req.body.memoryMiB : undefined;
      const cpus = typeof req.body?.cpus === "number" ? req.body.cpus : undefined;
      const swapMode =
        req.body?.swapMode === "off" || req.body?.swapMode === "zram" || req.body?.swapMode === "zswap"
          ? req.body.swapMode
          : undefined;
      const diskSizeGiB = typeof req.body?.diskSizeGiB === "number" ? req.body.diskSizeGiB : undefined;
      const network = typeof req.body?.network === "boolean" ? req.body.network : undefined;
      const egressPolicy = req.body?.egressPolicy && typeof req.body.egressPolicy === "object" ? req.body.egressPolicy : undefined;
      const sharedMount =
        req.body?.sharedMount === "off" || req.body?.sharedMount === "ro" || req.body?.sharedMount === "rw"
          ? req.body.sharedMount
          : undefined;
      const allowGuestShare = typeof req.body?.allowGuestShare === "boolean" ? req.body.allowGuestShare : undefined;
      const keepAlive = typeof req.body?.keepAlive === "boolean" ? req.body.keepAlive : undefined;
      const autoHibernate = typeof req.body?.autoHibernate === "boolean" ? req.body.autoHibernate : undefined;
      const idleTimeoutMinutes =
        typeof req.body?.idleTimeoutMinutes === "number" && Number.isFinite(req.body.idleTimeoutMinutes)
          ? req.body.idleTimeoutMinutes
          : undefined;
      const wakeOnRequest = typeof req.body?.wakeOnRequest === "boolean" ? req.body.wakeOnRequest : undefined;
      const autoStartOnBoot = req.body?.autoStartOnBoot === true;
      const startupCommand = typeof req.body?.startupCommand === "string" ? req.body.startupCommand : undefined;
      const tailscale = req.body?.tailscale && typeof req.body.tailscale === "object" ? req.body.tailscale : undefined;
      const tailscaleAuthKey = typeof req.body?.tailscaleAuthKey === "string" ? req.body.tailscaleAuthKey : undefined;
      const netbird = req.body?.netbird && typeof req.body.netbird === "object" ? req.body.netbird : undefined;
      const netbirdSetupKey = typeof req.body?.netbirdSetupKey === "string" ? req.body.netbirdSetupKey : undefined;

      let instance = await vmManager.createInstance({
        autoStart: req.body?.autoStart === true,
        userId: req.user!.id,
        name,
        distro,
        templateId,
        includeTemplateWork,
        computeMode,
        desktop,
        desktopSize,
        desktopBackend,
        browserGpu,
        browserAudio,
        browserCamera,
        browserSerial,
        browserUsb,
        browserBluetooth,
        memoryMiB,
        cpus,
        swapMode,
        diskSizeGiB,
        network,
        egressPolicy,
        sharedMount,
        allowGuestShare,
        keepAlive,
        autoHibernate,
        idleTimeoutMinutes,
        wakeOnRequest,
        autoStartOnBoot,
        startupCommand,
        tailscale,
        tailscaleAuthKey,
        netbird,
        netbirdSetupKey
      });
      if (req.body?.autoStart === true && instance.computeMode === "server") {
        try {
          instance = await vmManager.startInstance(req.user!.id, instance.id);
        } catch (err) {
          res.status(201).json({ instance, startError: errorMessage(err) });
          return;
        }
      }
      res.status(201).json({ instance });
    } catch (err) {
      res.status(errorMessage(err).includes("limit reached") ? 429 : 400).json({ error: errorMessage(err) });
    }
  });

  // Chunked import sessions (4 MiB chunks bypass Cloudflare's 100 MB & proxy body limits)
  const IMPORT_CHUNK_SIZE = 4 * 1024 * 1024;
  const IMPORT_MAX_CHUNK = 8 * 1024 * 1024;
  const chunkedImports = new Map<
    string,
    { userId: string; tmpPath: string; totalSize: number; received: number; customName?: string; updatedAt: number }
  >();
  const pruneChunkedImports = () => {
    const cutoff = Date.now() - 30 * 60_000;
    for (const [uid, sess] of chunkedImports) {
      if (sess.updatedAt < cutoff) {
        chunkedImports.delete(uid);
        void fsp.rm(sess.tmpPath, { force: true }).catch(() => {});
      }
    }
  };

  api.post("/instances/import/init", auth.requireScope("full"), async (req: AuthenticatedRequest, res) => {
    pruneChunkedImports();
    const totalSize = Number(req.body?.totalSize);
    if (!Number.isFinite(totalSize) || totalSize <= 0) {
      res.status(400).json({ error: "Valid totalSize is required" });
      return;
    }
    if (totalSize > config.maxImportBytes) {
      res.status(413).json({
        error: `Archive exceeds limit of ${Math.round(config.maxImportBytes / (1024 * 1024))} MiB`
      });
      return;
    }
    const existing = await storage.listInstances(req.user!.id);
    if (existing.length >= config.maxInstancesPerUser) {
      res.status(429).json({ error: `Instance limit reached (max ${config.maxInstancesPerUser} per user)` });
      return;
    }
    const uploadId = `imp_${crypto.randomBytes(10).toString("hex")}`;
    const tmpPath = path.join(os.tmpdir(), `kernbox-chunked-${uploadId}.tar.gz`);
    await fsp.writeFile(tmpPath, Buffer.alloc(0), { mode: 0o600 });
    const customName = typeof req.body?.name === "string" && req.body.name.trim() ? req.body.name.trim() : undefined;
    chunkedImports.set(uploadId, {
      userId: req.user!.id,
      tmpPath,
      totalSize,
      received: 0,
      customName,
      updatedAt: Date.now()
    });
    res.status(201).json({ uploadId, chunkSize: IMPORT_CHUNK_SIZE });
  });

  api.put("/instances/import/:uploadId/chunk", auth.requireScope("full"), async (req: AuthenticatedRequest, res) => {
    const uploadId = paramStr(req.params.uploadId);
    const sess = chunkedImports.get(uploadId);
    if (!sess || sess.userId !== req.user!.id) {
      res.status(404).json({ error: "Import session not found or expired" });
      return;
    }
    const offset = Number(req.query.offset);
    if (!Number.isFinite(offset) || offset !== sess.received) {
      res.status(400).json({ error: `Unexpected chunk offset (expected ${sess.received})` });
      return;
    }
    try {
      const fh = await fsp.open(sess.tmpPath, "r+");
      let chunkBytes = 0;
      try {
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          chunkBytes += buf.byteLength;
          if (chunkBytes > IMPORT_MAX_CHUNK) {
            throw new Error("Chunk too large");
          }
          if (sess.received + buf.byteLength > config.maxImportBytes) {
            throw new Error(`Archive exceeds limit of ${Math.round(config.maxImportBytes / (1024 * 1024))} MiB`);
          }
          await fh.write(buf, 0, buf.byteLength, sess.received);
          sess.received += buf.byteLength;
        }
      } finally {
        await fh.close();
      }
      sess.updatedAt = Date.now();
      res.json({ received: sess.received });
    } catch (err) {
      const msg = errorMessage(err);
      res.status(msg.includes("exceeds limit") || msg.includes("too large") ? 413 : 400).json({ error: msg });
    }
  });

  api.post("/instances/import/:uploadId/complete", auth.requireScope("full"), async (req: AuthenticatedRequest, res) => {
    const uploadId = paramStr(req.params.uploadId);
    const sess = chunkedImports.get(uploadId);
    if (!sess || sess.userId !== req.user!.id) {
      res.status(404).json({ error: "Import session not found or expired" });
      return;
    }
    chunkedImports.delete(uploadId);
    try {
      if (sess.received === 0) {
        res.status(400).json({ error: "Empty archive upload" });
        return;
      }
      const overrideName = typeof req.body?.name === "string" && req.body.name.trim() ? req.body.name.trim() : sess.customName;
      const instance = await vmManager.importInstance(req.user!.id, sess.tmpPath, { name: overrideName });
      res.status(201).json({ instance });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    } finally {
      await fsp.rm(sess.tmpPath, { force: true }).catch(() => {});
    }
  });

  api.delete("/instances/import/:uploadId", auth.requireScope("full"), async (req: AuthenticatedRequest, res) => {
    const uploadId = paramStr(req.params.uploadId);
    const sess = chunkedImports.get(uploadId);
    if (sess && sess.userId === req.user!.id) {
      chunkedImports.delete(uploadId);
      await fsp.rm(sess.tmpPath, { force: true }).catch(() => {});
    }
    res.json({ ok: true });
  });

  api.post("/instances/import", auth.requireScope("full"), async (req: AuthenticatedRequest, res) => {
    const tmpArchive = path.join(os.tmpdir(), `kernbox-upload-${crypto.randomBytes(6).toString("hex")}.tar.gz`);
    try {
      const fh = await fsp.open(tmpArchive, "w", 0o600);
      let received = 0;
      try {
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          received += buf.byteLength;
          if (received > config.maxImportBytes) {
            throw new Error(`Archive exceeds limit of ${Math.round(config.maxImportBytes / (1024 * 1024))} MiB`);
          }
          await fh.write(buf);
        }
      } finally {
        await fh.close();
      }
      if (received === 0) {
        res.status(400).json({ error: "Empty archive upload" });
        return;
      }
      const customName = typeof req.query.name === "string" ? req.query.name.trim() : undefined;
      const instance = await vmManager.importInstance(req.user!.id, tmpArchive, { name: customName });
      res.status(201).json({ instance });
    } catch (err) {
      const msg = errorMessage(err);
      const status = msg.includes("exceeds limit") ? 413 : statusForError(err);
      res.status(status).json({ error: msg });
    } finally {
      await fsp.rm(tmpArchive, { force: true }).catch(() => {});
    }
  });

  api.get("/instances/:id", async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    const instance = await vmManager.getView(req.user!.id, id);
    if (!instance) {
      res.status(404).json({ error: "Instance not found" });
      return;
    }
    res.json({ instance });
  });

  api.get("/instances/:id/ports", auth.requireScope("read"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    const meta = await storage.readMeta(req.user!.id, id);
    if (!meta) {
      res.status(404).json({ error: "Instance not found" });
      return;
    }
    const fresh = req.query.fresh === "1" || req.query.fresh === "true";
    const ports = await vmManager.listListeningPorts(req.user!.id, id, { fresh });
    res.json({ ports });
  });

  api.patch("/instances/:id", auth.requireScope("full"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    try {
      const instance = await vmManager.updateInstance(req.user!.id, id, {
        name: typeof req.body?.name === "string" ? req.body.name : undefined,
        computeMode: req.body?.computeMode === "server" || req.body?.computeMode === "browser" ? req.body.computeMode : undefined,
        desktop: typeof req.body?.desktop === "boolean" ? req.body.desktop : undefined,
        desktopSize:
          req.body?.desktopSize === "800x600" || req.body?.desktopSize === "1024x640" || req.body?.desktopSize === "1280x720"
            ? req.body.desktopSize
            : undefined,
        desktopBackend:
          req.body?.desktopBackend === "wayland" || req.body?.desktopBackend === "fbdev"
            ? req.body.desktopBackend
            : undefined,
        browserGpu: typeof req.body?.browserGpu === "boolean" ? req.body.browserGpu : undefined,
        browserAudio: typeof req.body?.browserAudio === "boolean" ? req.body.browserAudio : undefined,
        browserCamera: typeof req.body?.browserCamera === "boolean" ? req.body.browserCamera : undefined,
        browserSerial: typeof req.body?.browserSerial === "boolean" ? req.body.browserSerial : undefined,
        browserUsb: typeof req.body?.browserUsb === "boolean" ? req.body.browserUsb : undefined,
        browserBluetooth: typeof req.body?.browserBluetooth === "boolean" ? req.body.browserBluetooth : undefined,
        memoryMiB: typeof req.body?.memoryMiB === "number" ? req.body.memoryMiB : undefined,
        cpus: typeof req.body?.cpus === "number" ? req.body.cpus : undefined,
        swapMode:
          req.body?.swapMode === "off" || req.body?.swapMode === "zram" || req.body?.swapMode === "zswap"
            ? req.body.swapMode
            : undefined,
        network: typeof req.body?.network === "boolean" ? req.body.network : undefined,
        egressPolicy: req.body?.egressPolicy && typeof req.body.egressPolicy === "object" ? req.body.egressPolicy : undefined,
        sharedMount:
          req.body?.sharedMount === "off" || req.body?.sharedMount === "ro" || req.body?.sharedMount === "rw"
            ? req.body.sharedMount
            : undefined,
        allowGuestShare: typeof req.body?.allowGuestShare === "boolean" ? req.body.allowGuestShare : undefined,
        keepAlive: typeof req.body?.keepAlive === "boolean" ? req.body.keepAlive : undefined,
        autoHibernate: typeof req.body?.autoHibernate === "boolean" ? req.body.autoHibernate : undefined,
        idleTimeoutMinutes:
          req.body?.idleTimeoutMinutes === null
            ? null
            : typeof req.body?.idleTimeoutMinutes === "number" && Number.isFinite(req.body.idleTimeoutMinutes)
              ? req.body.idleTimeoutMinutes
              : undefined,
        wakeOnRequest: typeof req.body?.wakeOnRequest === "boolean" ? req.body.wakeOnRequest : undefined,
        autoStartOnBoot: typeof req.body?.autoStartOnBoot === "boolean" ? req.body.autoStartOnBoot : undefined,
        startupCommand: typeof req.body?.startupCommand === "string" ? req.body.startupCommand : undefined,
        tailscale: req.body?.tailscale && typeof req.body.tailscale === "object" ? req.body.tailscale : undefined,
        tailscaleAuthKey: typeof req.body?.tailscaleAuthKey === "string" ? req.body.tailscaleAuthKey : undefined,
        clearTailscaleAuthKey: req.body?.clearTailscaleAuthKey === true,
        netbird: req.body?.netbird && typeof req.body.netbird === "object" ? req.body.netbird : undefined,
        netbirdSetupKey: typeof req.body?.netbirdSetupKey === "string" ? req.body.netbirdSetupKey : undefined,
        clearNetBirdSetupKey: req.body?.clearNetBirdSetupKey === true
      });
      res.json({ instance });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  // SSH-over-WebSocket (VS Code / Cursor Remote-SSH) connection guide & one-click sshd setup
  api.get("/instances/:id/ssh/info", auth.requireScope("read"), async (req: AuthenticatedRequest, res) => {
    try {
      const ref = paramStr(req.params.id);
      const meta = await storage.resolveInstanceMeta(req.user!.id, ref);
      if (!meta) {
        res.status(404).json({ error: "Instance not found" });
        return;
      }
      const port = sanitizeSshPort(req.query.port);
      const username = req.query.username === "root" ? "root" : "user";
      const origin = req.headers.host ? `${req.protocol}://${req.headers.host}` : config.appOrigin;
      const guide = buildSshConnectionGuide({
        appOrigin: origin,
        instanceName: meta.name,
        instanceId: meta.id,
        port,
        username
      });
      const ports = vmManager.getRunningVm(req.user!.id, meta.id)
        ? await vmManager.listListeningPorts(req.user!.id, meta.id, { fresh: true }).catch(() => [])
        : [];
      res.json({
        instanceId: meta.id,
        instanceName: meta.name,
        port,
        username,
        sshdListening: ports.includes(port),
        ...guide
      });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.post("/instances/:id/ssh/setup", auth.requireScope("exec"), async (req: AuthenticatedRequest, res) => {
    try {
      const ref = paramStr(req.params.id);
      const meta = await storage.resolveInstanceMeta(req.user!.id, ref);
      if (!meta) {
        res.status(404).json({ error: "Instance not found" });
        return;
      }
      const rawKeys = req.body?.publicKeys ?? req.body?.publicKey ?? "";
      const publicKeys = parseSshPublicKeys(rawKeys);
      const port = sanitizeSshPort(req.body?.port);
      const username = req.body?.username === "root" ? "root" : "user";
      const allowRoot = req.body?.allowRoot === true || username === "root";
      const installVsCodeDeps = req.body?.installVsCodeDeps !== false;
      const persistOnBoot = req.body?.persistOnBoot !== false;
      const autoStart = req.body?.autoStart !== false;
      const origin = req.headers.host ? `${req.protocol}://${req.headers.host}` : config.appOrigin;

      const result = await setupInstanceSsh(vmManager, req.user!.id, meta.id, origin, {
        publicKeys,
        port,
        username,
        allowRoot,
        installVsCodeDeps,
        persistOnBoot,
        autoStart
      });
      res.json(result);
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  // Live VM Snapshots (RAM + sparse ext4 disk checkpoints)
  api.get("/instances/:id/snapshots", auth.requireScope("read"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    try {
      const snapshots = await vmManager.listSnapshots(req.user!.id, id);
      res.json({ snapshots });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.post("/instances/:id/snapshots", auth.requireScope("exec"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    try {
      const name = typeof req.body?.name === "string" ? req.body.name : undefined;
      const stopAfter = req.body?.stopAfter === true;
      const snapshot = await vmManager.createSnapshot(req.user!.id, id, { name, stopAfter });
      res.status(201).json({ snapshot });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.post("/instances/:id/snapshots/:snapId/restore", auth.requireScope("exec"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    const snapId = paramStr(req.params.snapId);
    if (!isValidInstanceId(id) || !isValidSnapshotId(snapId)) {
      res.status(400).json({ error: "Invalid instance or snapshot ID" });
      return;
    }
    try {
      const instance = await vmManager.restoreSnapshot(req.user!.id, id, snapId);
      res.json({ instance });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.delete("/instances/:id/snapshots/:snapId", auth.requireScope("exec"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    const snapId = paramStr(req.params.snapId);
    if (!isValidInstanceId(id) || !isValidSnapshotId(snapId)) {
      res.status(400).json({ error: "Invalid instance or snapshot ID" });
      return;
    }
    try {
      const removed = await vmManager.deleteSnapshot(req.user!.id, id, snapId);
      if (!removed) {
        res.status(404).json({ error: "Snapshot not found" });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.post("/instances/:id/tailscale/reset", auth.requireScope("full"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    try {
      const instance = await vmManager.resetTailscaleIdentity(req.user!.id, id);
      res.json({ instance });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.post("/instances/:id/netbird/reset", auth.requireScope("full"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    try {
      const instance = await vmManager.resetNetBirdIdentity(req.user!.id, id);
      res.json({ instance });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.delete("/instances/:id", auth.requireScope("full"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    try {
      const boundDomains = domains.listForInstance(req.user!.id, id);
      disconnectInstanceProxies(req.user!.id, id);
      for (const route of boundDomains) {
        disconnectDomainProxies(route.hostname);
      }
      await vmManager.deleteInstance(req.user!.id, id);
      res.json({ ok: true });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.post("/instances/:id/start", auth.requireScope("exec"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    try {
      const cold = req.body?.cold === true;
      const instance = await vmManager.startInstance(req.user!.id, id, { cold });
      res.json({ instance });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.post("/instances/:id/hibernate", auth.requireScope("exec"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    try {
      const instance = await vmManager.hibernateInstance(req.user!.id, id);
      res.json({ instance });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.post("/instances/:id/wake", auth.requireScope("exec"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    try {
      const waitForPort =
        typeof req.body?.waitForPort === "number" && Number.isInteger(req.body.waitForPort)
          ? req.body.waitForPort
          : undefined;
      const instance = await vmManager.wakeInstance(req.user!.id, id, { waitForPort });
      res.json({ instance });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.post("/instances/:id/stop", auth.requireScope("exec"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    try {
      const instance = await vmManager.stopInstance(req.user!.id, id);
      res.json({ instance });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.post("/instances/:id/restart", auth.requireScope("exec"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    try {
      const instance = await vmManager.restartInstance(req.user!.id, id);
      res.json({ instance });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.post("/instances/:id/screenshot", auth.requireScope("read"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    try {
      const autoStart = req.body?.autoStart === true;
      const { png, width, height } = await vmManager.captureScreenshotPng(req.user!.id, id, { autoStart });
      res.json({
        image: png.toString("base64"),
        mimeType: "image/png",
        width,
        height
      });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.post("/instances/:id/display/actions", auth.requireScope("exec"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    if (!Array.isArray(req.body?.actions)) {
      res.status(400).json({ error: "actions array is required" });
      return;
    }
    try {
      const completed = await vmManager.injectDesktopActions(req.user!.id, id, req.body.actions);
      const observe = req.body?.observe !== false;
      if (!observe) {
        res.json({ completed });
        return;
      }
      const settleMs =
        typeof req.body?.settleMs === "number" && Number.isFinite(req.body.settleMs)
          ? Math.max(0, Math.min(5000, Math.floor(req.body.settleMs)))
          : req.body?.observe === true
            ? 60
            : 0;
      if (settleMs > 0) {
        await new Promise((r) => setTimeout(r, settleMs));
      }
      const { png, width, height } = await vmManager.captureScreenshotPng(req.user!.id, id);
      res.json({
        completed,
        observation: {
          image: png.toString("base64"),
          mimeType: "image/png",
          width,
          height
        }
      });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.post("/instances/:id/exec", auth.requireScope("exec"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    const meta = await storage.readMeta(req.user!.id, id);
    if (!meta) {
      res.status(404).json({ error: "Instance not found" });
      return;
    }

    let customArgv: string[] | undefined;
    if (req.body?.argv !== undefined) {
      if (!Array.isArray(req.body.argv) || req.body.argv.length === 0 || !String(req.body.argv[0] ?? "").trim()) {
        res.status(400).json({ error: "argv must be a non-empty string array" });
        return;
      }
      customArgv = req.body.argv.map((a: unknown) => String(a));
    }

    let customEnv: Record<string, string> | undefined;
    if (req.body?.env !== undefined) {
      if (!req.body.env || typeof req.body.env !== "object" || Array.isArray(req.body.env)) {
        res.status(400).json({ error: "env must be a key-value string object" });
        return;
      }
      const entries = Object.entries(req.body.env as Record<string, unknown>);
      if (entries.length > 128) {
        res.status(400).json({ error: "env cannot exceed 128 variables" });
        return;
      }
      customEnv = {};
      for (const [k, v] of entries) {
        if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k) || typeof v !== "string" || v.includes("\0")) {
          res.status(400).json({ error: `Invalid environment variable "${k}"` });
          return;
        }
        customEnv[k] = v;
      }
    }

    const rawCommand = typeof req.body?.command === "string" ? req.body.command : "";
    if (!customArgv && !rawCommand.trim()) {
      res.status(400).json({ error: "command or argv is required" });
      return;
    }
    const useShell = !customArgv && req.body?.shell === true;
    const rawArgs = Array.isArray(req.body?.args) ? req.body.args.map((a: unknown) => String(a)) : [];
    const cwd = typeof req.body?.cwd === "string" && req.body.cwd.trim() ? req.body.cwd.trim() : undefined;
    const autoStart = req.body?.autoStart === true;
    const timeoutMs = typeof req.body?.timeoutMs === "number" ? req.body.timeoutMs : 30_000;
    const acceptHeader = typeof req.headers.accept === "string" ? req.headers.accept.toLowerCase() : "";
    const wantStream = req.body?.stream === true || acceptHeader.includes("application/x-ndjson");

    try {
      const cmd = customArgv ? customArgv[0] : useShell ? "/bin/sh" : rawCommand;
      const args = customArgv ? customArgv.slice(1) : useShell ? ["-c", rawCommand] : rawArgs;

      if (wantStream) {
        if (!vmManager.getRunningVm(req.user!.id, id)) {
          if (autoStart) {
            await vmManager.startInstance(req.user!.id, id);
          } else {
            res.status(400).json({ error: "Instance is not running" });
            return;
          }
        }
        res.status(200);
        res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Accel-Buffering", "no");
        res.flushHeaders?.();

        let sawTimeoutMsg = false;
        const writeNdjson = (event: Record<string, unknown>) => {
          if (!res.writableEnded && !res.destroyed) {
            res.write(JSON.stringify(event) + "\n");
          }
        };

        try {
          const result = await vmManager.execInInstance(req.user!.id, id, cmd, args, {
            cwd,
            autoStart: false,
            timeoutMs,
            argv: customArgv,
            env: customEnv,
            onStdout: (data) => writeNdjson({ type: "stdout", data }),
            onStderr: (data) => {
              if (data.includes("Command timed out")) sawTimeoutMsg = true;
              writeNdjson({ type: "stderr", data });
            }
          });
          if (result.timedOut && !sawTimeoutMsg) {
            writeNdjson({ type: "stderr", data: `Command timed out after ${timeoutMs}ms\n` });
          }
          writeNdjson({
            type: "exit",
            code: result.exitCode ?? (result.timedOut ? 124 : 1)
          });
          res.end();
        } catch (streamErr) {
          writeNdjson({ type: "stderr", data: `${errorMessage(streamErr)}\n` });
          writeNdjson({ type: "exit", code: 1 });
          res.end();
        }
        return;
      }

      const result = await vmManager.execInInstance(req.user!.id, id, cmd, args, {
        cwd,
        autoStart,
        timeoutMs,
        argv: customArgv,
        env: customEnv
      });
      res.json(result);
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.post("/instances/:id/clone", auth.requireScope("full"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    try {
      const name = typeof req.body?.name === "string" ? req.body.name : undefined;
      const includeWork = typeof req.body?.includeWork === "boolean" ? req.body.includeWork : undefined;
      const instance = await vmManager.cloneInstance(req.user!.id, id, name, { includeWork });
      res.status(201).json({ instance });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.post("/instances/:id/migrate", auth.requireScope("full"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    try {
      const result = await vmManager.migrateInstances(req.user!.id, {
        instanceId: id,
        enableZram: req.body?.enableZram !== false,
        cleanIncompatibleSnapshots: req.body?.cleanIncompatibleSnapshots !== false,
        restartRunning: req.body?.restartRunning !== false
      });
      res.json(result);
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.post("/instances/:id/resize-disk", auth.requireScope("full"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    const rawDisk = req.body?.diskSizeGiB;
    const diskSizeGiB = typeof rawDisk === "number" ? rawDisk : Number.parseInt(String(rawDisk ?? ""), 10);
    if (!Number.isFinite(diskSizeGiB)) {
      res.status(400).json({ error: "diskSizeGiB must be an integer" });
      return;
    }
    try {
      const clearSnapshots = req.body?.clearSnapshots === true;
      const result = await vmManager.resizeInstanceDisk(req.user!.id, id, diskSizeGiB, { clearSnapshots });
      res.json(result);
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.post("/instances/:id/reset", auth.requireScope("full"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    try {
      const keepWork = req.body?.keepWork !== false;
      const instance = await vmManager.resetInstance(req.user!.id, id, keepWork);
      res.json({ instance });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.get("/instances/:id/export", async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    const meta = await storage.readMeta(req.user!.id, id);
    if (!meta) {
      res.status(404).json({ error: "Instance not found" });
      return;
    }
    const slug = meta.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || id;
    res.setHeader("Content-Type", "application/gzip");
    res.setHeader("Content-Disposition", `attachment; filename="${slug}.kernbox.tar.gz"`);
    res.setHeader("Cache-Control", "no-store");
    try {
      await vmManager.exportInstance(req.user!.id, id, res);
    } catch (err) {
      if (!res.headersSent) {
        res.status(statusForError(err)).json({ error: errorMessage(err) });
      } else {
        res.destroy();
      }
    }
  });

  api.get("/instances/:id/shares", async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    const meta = await storage.readMeta(req.user!.id, id);
    if (!meta) {
      res.status(404).json({ error: "Instance not found" });
      return;
    }
    res.json({ shares: shares.listForInstance(req.user!.id, id) });
  });

  api.post("/instances/:id/shares", auth.requireScope("exec"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    const meta = await storage.readMeta(req.user!.id, id);
    if (!meta) {
      res.status(404).json({ error: "Instance not found" });
      return;
    }
    try {
      const port = Number(req.body?.port);
      const label = typeof req.body?.label === "string" ? req.body.label : "";
      const ttlHours =
        req.body?.ttlHours === null || req.body?.ttlHours === undefined || req.body?.ttlHours === 0
          ? null
          : Number(req.body.ttlHours);
      const share = await shares.createShare({
        userId: req.user!.id,
        instanceId: id,
        port,
        label,
        ttlHours
      });
      res.status(201).json({ share });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.delete("/instances/:id/shares/:token", auth.requireScope("exec"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    const token = paramStr(req.params.token);
    if (!isValidInstanceId(id) || !token) {
      res.status(400).json({ error: "Invalid instance ID or token" });
      return;
    }
    const removed = await shares.revokeShare(req.user!.id, id, token);
    if (!removed) {
      res.status(404).json({ error: "Share link not found" });
      return;
    }
    disconnectShareProxies(token);
    res.json({ ok: true });
  });

  // ---- Custom Domain & Wildcard Subdomain Port Routing ----

  api.get("/domains", auth.requireScope("read"), (req: AuthenticatedRequest, res) => {
    res.json({
      domains: domains.listForUser(req.user!.id),
      previewWildcardDomain: config.previewWildcardDomain,
      cloudronAliasDomains: config.cloudronAliasDomains,
      allowedCustomDomains: config.allowedCustomDomains,
      allowPublicDomainRoutes: config.allowPublicDomainRoutes,
      maxDomainsPerUser: config.maxDomainsPerUser
    });
  });

  api.get("/instances/:id/domains", auth.requireScope("read"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    const meta = await storage.readMeta(req.user!.id, id);
    if (!meta) {
      res.status(404).json({ error: "Instance not found" });
      return;
    }
    res.json({ domains: domains.listForInstance(req.user!.id, id) });
  });

  api.post("/instances/:id/domains", auth.requireScope("exec"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    const meta = await storage.readMeta(req.user!.id, id);
    if (!meta) {
      res.status(404).json({ error: "Instance not found" });
      return;
    }
    if (meta.computeMode === "browser") {
      res.status(400).json({ error: "Custom domain routing is only available for Server-Compute instances" });
      return;
    }
    try {
      const hostname = typeof req.body?.hostname === "string" ? req.body.hostname : "";
      const port = Number(req.body?.port);
      const access = req.body?.access === "public" ? "public" : "private";
      const preserveHost = req.body?.preserveHost === true;
      const label = typeof req.body?.label === "string" ? req.body.label : "";
      const domain = await domains.createRoute({
        userId: req.user!.id,
        instanceId: id,
        hostname,
        port,
        access,
        preserveHost,
        label
      });
      res.status(201).json({ domain });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.patch("/instances/:id/domains/:routeId", auth.requireScope("exec"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    const routeId = paramStr(req.params.routeId);
    if (!isValidInstanceId(id) || !routeId) {
      res.status(400).json({ error: "Invalid instance ID or domain route ID" });
      return;
    }
    try {
      const before = domains.getById(routeId);
      const patch: { port?: number; access?: "private" | "public"; preserveHost?: boolean; label?: string } = {};
      if (req.body?.port !== undefined) patch.port = Number(req.body.port);
      if (req.body?.access !== undefined) patch.access = req.body.access;
      if (req.body?.preserveHost !== undefined) patch.preserveHost = Boolean(req.body.preserveHost);
      if (req.body?.label !== undefined) patch.label = typeof req.body.label === "string" ? req.body.label : "";

      const updated = await domains.updateRoute(req.user!.id, id, routeId, patch);
      if (!updated) {
        res.status(404).json({ error: "Domain route not found" });
        return;
      }
      if (before && (before.port !== updated.port || before.access !== updated.access || before.preserveHost !== updated.preserveHost)) {
        disconnectDomainProxies(updated.hostname);
      }
      res.json({ domain: updated });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.delete("/instances/:id/domains/:routeId", auth.requireScope("exec"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    const routeId = paramStr(req.params.routeId);
    if (!isValidInstanceId(id) || !routeId) {
      res.status(400).json({ error: "Invalid instance ID or domain route ID" });
      return;
    }
    const removed = await domains.deleteRoute(req.user!.id, id, routeId);
    if (!removed) {
      res.status(404).json({ error: "Domain route not found" });
      return;
    }
    disconnectDomainProxies(removed.hostname);
    res.json({ ok: true });
  });

  // Terminal tab management
  api.post("/instances/:id/terminals", auth.requireScope("exec"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    try {
      const cols = typeof req.body?.cols === "number" ? req.body.cols : 100;
      const rows = typeof req.body?.rows === "number" ? req.body.rows : 30;
      const term = await vmManager.spawnTerminal(req.user!.id, id, { cols, rows });
      res.status(201).json({ terminal: term.summary() });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.delete("/instances/:id/terminals/:tabId", auth.requireScope("exec"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    const tabId = paramStr(req.params.tabId);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    await vmManager.closeTerminal(req.user!.id, id, tabId);
    res.json({ ok: true });
  });

  function workFailure(res: express.Response, err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    const missing = code === "ENOENT";
    const message = missing ? "File or folder no longer available. Refresh /work and try again."
      : code ? "Could not access the workspace file. Check its name and permissions." : errorMessage(err);
    res.status(err instanceof WorkConflict ? 409 : missing ? 404 : 400).json({error: message});
  }

  // Workspace (/work) file browser API — backed directly in Cloudron /app/data
  api.get("/instances/:id/files", async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    const meta = await storage.readMeta(req.user!.id, id);
    if (!meta) {
      res.status(404).json({ error: "Instance not found" });
      return;
    }
    const relPath = typeof req.query.path === "string" ? req.query.path : "";
    try {
      const files = await storage.listWorkFiles(req.user!.id, id, relPath);
      res.json({ path: relPath, files });
    } catch (err) {
      workFailure(res, err);
    }
  });

  api.get("/instances/:id/files/download", async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    const meta = await storage.readMeta(req.user!.id, id);
    if (!meta) {
      res.status(404).json({ error: "Instance not found" });
      return;
    }
    const relPath = typeof req.query.path === "string" ? req.query.path : "";
    if (!relPath) {
      res.status(400).json({ error: "Missing path query parameter" });
      return;
    }
    try {
      const absPath = await storage.resolveSafeWorkPath(req.user!.id, id, relPath);
      const st = await fsp.stat(absPath);
      if (!st.isFile()) {
        res.status(400).json({ error: "Path is not a file" });
        return;
      }
      const filename = path.basename(absPath).replace(/["\r\n]/g, "_");
      res.setHeader("Content-Security-Policy", "sandbox");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.setHeader("Content-Type", "application/octet-stream");
      fs.createReadStream(absPath).pipe(res);
    } catch (err) {
      workFailure(res, err);
    }
  });

  const MAX_INLINE_EDIT_BYTES = 512 * 1024; // 512 KiB

  api.get("/instances/:id/files/content", auth.requireScope("read"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    const meta = await storage.readMeta(req.user!.id, id);
    if (!meta) {
      res.status(404).json({ error: "Instance not found" });
      return;
    }
    const relPath = typeof req.query.path === "string" ? req.query.path.trim() : "";
    if (!relPath) {
      res.status(400).json({ error: "Missing path query parameter" });
      return;
    }
    try {
      const absPath = await storage.resolveSafeWorkPath(req.user!.id, id, relPath);
      const st = await fsp.stat(absPath);
      if (!st.isFile()) {
        res.status(400).json({ error: "Path is not a file" });
        return;
      }
      if (st.size > MAX_INLINE_EDIT_BYTES) {
        res.status(413).json({
          error: `File exceeds ${MAX_INLINE_EDIT_BYTES / 1024} KiB inline editor limit — download it instead`
        });
        return;
      }
      const raw = await fsp.readFile(absPath);
      // Reject binary files containing NUL bytes
      if (raw.includes(0)) {
        res.status(415).json({ error: "Binary files cannot be opened in the inline text editor" });
        return;
      }
      res.json({
        path: relPath,
        content: raw.toString("utf8"),
        revision: fileRevision(raw),
        size: raw.byteLength,
        modifiedAt: st.mtime.toISOString()
      });
    } catch (err) {
      workFailure(res, err);
    }
  });

  api.put("/instances/:id/files/content", auth.requireScope("exec"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    const meta = await storage.readMeta(req.user!.id, id);
    if (!meta) {
      res.status(404).json({ error: "Instance not found" });
      return;
    }
    const relPath = typeof req.body?.path === "string" ? req.body.path.trim() : "";
    const content = typeof req.body?.content === "string" ? req.body.content : null;
    if (!relPath || relPath.endsWith("/") || content === null) {
      res.status(400).json({ error: "Valid path and string content are required" });
      return;
    }
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > MAX_INLINE_EDIT_BYTES) {
      res.status(413).json({ error: `Content exceeds ${MAX_INLINE_EDIT_BYTES / 1024} KiB inline editor limit` });
      return;
    }
    try {
      const absPath = await storage.resolveSafeWorkPath(req.user!.id, id, relPath, { allowMissing: true });
      const data = Buffer.from(content);
      await changeWorkFile(absPath, data, req.get("X-Work-Revision"));
      const st = await fsp.lstat(absPath);
      res.json({ ok: true, path: relPath, size: bytes, revision: fileRevision(data), modifiedAt: st.mtime.toISOString() });
    } catch (err) {
      workFailure(res, err);
    }
  });

  api.put(
    "/instances/:id/files/upload",
    auth.requireScope("exec"),
    express.raw({ type: () => true, limit: config.maxUploadBytes }),
    async (req: AuthenticatedRequest, res) => {
      const id = paramStr(req.params.id);
      if (!isValidInstanceId(id)) {
        res.status(400).json({ error: "Invalid instance ID" });
        return;
      }
      const meta = await storage.readMeta(req.user!.id, id);
      if (!meta) {
        res.status(404).json({ error: "Instance not found" });
        return;
      }
      const relPath = typeof req.query.path === "string" ? req.query.path.trim() : "";
      if (!relPath || relPath.endsWith("/")) {
        res.status(400).json({ error: "Valid file path required" });
        return;
      }
      try {
        const absPath = await storage.resolveSafeWorkPath(req.user!.id, id, relPath, { allowMissing: true });
        await fsp.mkdir(path.dirname(absPath), { recursive: true });
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        await changeWorkFile(absPath, body, req.get("X-Work-Revision"));
        res.status(201).json({ ok: true, path: relPath, size: body.byteLength });
      } catch (err) {
        workFailure(res, err);
      }
    }
  );

  api.post("/instances/:id/files/mkdir", auth.requireScope("exec"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    const meta = await storage.readMeta(req.user!.id, id);
    if (!meta) {
      res.status(404).json({ error: "Instance not found" });
      return;
    }
    const relPath = typeof req.body?.path === "string" ? req.body.path.trim() : "";
    if (!relPath) {
      res.status(400).json({ error: "Directory path required" });
      return;
    }
    try {
      const absPath = await storage.resolveSafeWorkPath(req.user!.id, id, relPath, { allowMissing: true });
      await fsp.mkdir(absPath, { recursive: true });
      res.status(201).json({ ok: true, path: relPath });
    } catch (err) {
      workFailure(res, err);
    }
  });

  api.delete("/instances/:id/files", auth.requireScope("exec"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    const meta = await storage.readMeta(req.user!.id, id);
    if (!meta) {
      res.status(404).json({ error: "Instance not found" });
      return;
    }
    const relPath = typeof req.query.path === "string" ? req.query.path.trim() : "";
    if (!relPath || relPath === "/" || relPath === ".") {
      res.status(400).json({ error: "Cannot delete workspace root" });
      return;
    }
    try {
      const expected = req.get("X-Work-Revision");
      const absPath = await storage.resolveSafeWorkPath(req.user!.id, id, relPath, {
        allowSymlinkLeaf: true, allowMissing: expected !== undefined
      });
      if (expected !== undefined) await changeWorkFile(absPath, null, expected);
      else await fsp.rm(absPath, { recursive: true, force: true });
      res.json({ ok: true });
    } catch (err) {
      workFailure(res, err);
    }
  });

  // Binary-safe /work guest file API for agent & supervisor automation (up to 16 MiB)
  const MAX_GUEST_FILE_BYTES = 16 * 1024 * 1024; // 16 MiB

  api.get("/instances/:id/guest-files", auth.requireScope("read"), async (req: AuthenticatedRequest, res) => {
    const id = paramStr(req.params.id);
    if (!isValidInstanceId(id)) {
      res.status(400).json({ error: "Invalid instance ID" });
      return;
    }
    const meta = await storage.readMeta(req.user!.id, id);
    if (!meta) {
      res.status(404).json({ error: "Instance not found" });
      return;
    }
    const rawPath = typeof req.query.path === "string" ? req.query.path : "";
    const rawMode = typeof req.query.mode === "string" ? req.query.mode : "";
    if (rawMode && rawMode !== "list" && rawMode !== "read") {
      res.status(400).json({ error: 'Invalid mode query parameter (expected "list" or "read")' });
      return;
    }

    try {
      const { relPath, workPrefixed } = normalizeGuestWorkPath(rawPath);
      const { workDir } = storage.instancePaths(req.user!.id, id);
      await fsp.mkdir(workDir, { recursive: true });
      const rootReal = await fsp.realpath(workDir);
      const absPath = await storage.resolveSafeWorkPath(req.user!.id, id, relPath);
      await assertNoSymlinkAncestors(rootReal, absPath);
      const st = await fsp.lstat(absPath);
      if (st.isSymbolicLink()) {
        res.status(400).json({ error: "Refusing to operate through symbolic link" });
        return;
      }

      const mode: "list" | "read" = rawMode ? (rawMode as "list" | "read") : st.isDirectory() ? "list" : "read";

      if (mode === "list") {
        if (!st.isDirectory()) {
          res.status(400).json({ error: "Path is not a directory" });
          return;
        }
        const entries = await fsp.readdir(absPath, { withFileTypes: true });
        const list: Array<{ path: string; kind: "file" | "dir"; size: number; executable: boolean }> = [];
        for (const entry of entries) {
          const full = path.join(absPath, entry.name);
          let est: fs.Stats;
          try {
            est = await fsp.lstat(full);
          } catch {
            continue;
          }
          if (est.isSymbolicLink()) {
            continue;
          }
          if (!est.isFile() && !est.isDirectory()) {
            continue;
          }
          const rel = path.relative(rootReal, full).split(path.sep).join("/");
          list.push({
            path: workPrefixed ? `/work/${rel}` : rel,
            kind: est.isDirectory() ? "dir" : "file",
            size: est.isFile() ? est.size : 0,
            executable: est.isFile() ? (est.mode & 0o111) !== 0 : false
          });
        }
        list.sort((a, b) => {
          if (a.kind === "dir" && b.kind !== "dir") return -1;
          if (a.kind !== "dir" && b.kind === "dir") return 1;
          return a.path.localeCompare(b.path);
        });
        res.json(list);
        return;
      }

      if (!relPath || !st.isFile()) {
        res.status(400).json({ error: "Path is not a regular file" });
        return;
      }
      let effectiveMax = MAX_GUEST_FILE_BYTES;
      if (req.query.maxBytes !== undefined) {
        const parsedMax = Number.parseInt(String(req.query.maxBytes), 10);
        if (!Number.isFinite(parsedMax) || parsedMax <= 0) {
          res.status(400).json({ error: "maxBytes must be a positive integer" });
          return;
        }
        effectiveMax = Math.min(MAX_GUEST_FILE_BYTES, parsedMax);
      }
      if (st.size > effectiveMax) {
        res.status(413).json({ error: `File size (${st.size} bytes) exceeds limit (${effectiveMax} bytes)` });
        return;
      }
      const fh = await fsp.open(absPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      let buf: Buffer;
      try {
        const fst = await fh.stat();
        if (!fst.isFile()) {
          res.status(400).json({ error: "Path is not a regular file" });
          return;
        }
        if (fst.size > effectiveMax) {
          res.status(413).json({ error: `File size (${fst.size} bytes) exceeds limit (${effectiveMax} bytes)` });
          return;
        }
        buf = Buffer.allocUnsafe(fst.size);
        let offset = 0;
        while (offset < fst.size) {
          const { bytesRead } = await fh.read(buf, offset, fst.size - offset, offset);
          if (bytesRead <= 0) break;
          offset += bytesRead;
        }
        if (offset < buf.byteLength) {
          buf = buf.subarray(0, offset);
        }
      } finally {
        await fh.close();
      }
      res.json({ content: buf.toString("base64") });
    } catch (err) {
      res.status(statusForError(err)).json({ error: errorMessage(err) });
    }
  });

  api.post(
    "/instances/:id/guest-files",
    auth.requireScope("exec"),
    express.json({ limit: "24mb" }),
    async (req: AuthenticatedRequest, res) => {
      const id = paramStr(req.params.id);
      if (!isValidInstanceId(id)) {
        res.status(400).json({ error: "Invalid instance ID" });
        return;
      }
      const meta = await storage.readMeta(req.user!.id, id);
      if (!meta) {
        res.status(404).json({ error: "Instance not found" });
        return;
      }
      const rawPath = typeof req.body?.path === "string" ? req.body.path : "";
      const rawContent = req.body?.content;
      if (!rawPath || rawPath.endsWith("/") || typeof rawContent !== "string") {
        res.status(400).json({ error: "Valid file path and base64 string content are required" });
        return;
      }

      let bytes: Buffer;
      try {
        bytes = decodeStrictBase64(rawContent);
      } catch (err) {
        res.status(400).json({ error: errorMessage(err) });
        return;
      }
      if (bytes.byteLength > MAX_GUEST_FILE_BYTES) {
        res.status(413).json({
          error: `File size (${bytes.byteLength} bytes) exceeds 16 MiB guest-files limit`
        });
        return;
      }

      try {
        const { relPath } = normalizeGuestWorkPath(rawPath);
        if (!relPath) {
          res.status(400).json({ error: "Valid target file path inside /work is required" });
          return;
        }
        const { workDir } = storage.instancePaths(req.user!.id, id);
        await fsp.mkdir(workDir, { recursive: true });
        const rootReal = await fsp.realpath(workDir);
        const absPath = await storage.resolveSafeWorkPath(req.user!.id, id, relPath, { allowMissing: true });
        await assertNoSymlinkAncestors(rootReal, absPath);

        const parentDir = path.dirname(absPath);
        await fsp.mkdir(parentDir, { recursive: true });
        await assertNoSymlinkAncestors(rootReal, absPath);

        let fileMode = 0o644;
        const existingStat = await fsp.lstat(absPath).catch(() => null);
        if (existingStat) {
          if (existingStat.isSymbolicLink()) {
            throw new Error("Refusing to overwrite symbolic link");
          }
          if (!existingStat.isFile()) {
            throw new Error("Target path is not a regular file");
          }
          fileMode = existingStat.mode & 0o777;
        }
        if (typeof req.body?.executable === "boolean") {
          fileMode = req.body.executable ? 0o755 : 0o644;
        }

        const tmpPath = path.join(parentDir, `.kernbox-gf-${crypto.randomBytes(6).toString("hex")}.tmp`);
        const flags =
          fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0);
        const fh = await fsp.open(tmpPath, flags, fileMode);
        try {
          await fh.writeFile(bytes);
          await fh.chmod(fileMode);
        } catch (writeErr) {
          await fh.close().catch(() => {});
          await fsp.rm(tmpPath, { force: true }).catch(() => {});
          throw writeErr;
        }
        await fh.close();
        try {
          await fsp.rename(tmpPath, absPath);
        } catch (renameErr) {
          await fsp.rm(tmpPath, { force: true }).catch(() => {});
          throw renameErr;
        }

        res.json({ ok: true });
      } catch (err) {
        res.status(statusForError(err)).json({ error: errorMessage(err) });
      }
    }
  );

  app.use("/api", api);

  const readRequestBodyWithLimit = async (
    req: express.Request,
    maxBytes: number
  ): Promise<{ ok: true; body?: Uint8Array } | { ok: false }> => {
    const method = req.method.toUpperCase();
    if (method === "GET" || method === "HEAD") {
      return { ok: true };
    }
    const contentLength = Number.parseInt(String(req.headers["content-length"] || ""), 10);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      return { ok: false };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        return { ok: false };
      }
      chunks.push(buf);
    }
    return chunks.length > 0 ? { ok: true, body: Buffer.concat(chunks) } : { ok: true };
  };

  /**
   * Root-path (`/`) HTTP proxy for custom alias domains and wildcard preview subdomains.
   * Runs on an isolated origin (separate from `config.appOrigin`), so `CSP: sandbox` is not
   * required — enabling full root-relative apps (ZeroNetX, Grafana, code-server, Jupyter, Next.js)
   * with iframes, localStorage, guest cookies (forced host-only), and WebSockets.
   */
  const proxyGuestDomainHttp = async (
    req: express.Request,
    res: express.Response,
    opts: {
      userId: string;
      meta: { id: string; name: string };
      port: number;
      hostname: string;
      isPrivate: boolean;
      frameScope?: string;
      assetPath: string | null;
      preserveHost: boolean;
    }
  ) => {
    try {
      const subPath = opts.assetPath || req.originalUrl || "/";
      const framePage = opts.frameScope && !opts.assetPath && req.method === "GET" &&
        req.headers["sec-fetch-dest"] === "iframe" && req.headers["sec-fetch-site"] === "same-origin" &&
        typeof req.query.wrapper_nonce === "string";
      const forwardHeaders = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        const lower = k.toLowerCase();
        if (
          lower === "host" ||
          lower === "cookie" ||
          lower === "content-length" ||
          lower === "connection" ||
          lower === "keep-alive" ||
          lower === "transfer-encoding" ||
          lower === "upgrade" ||
          lower === "te" ||
          lower === "trailer" ||
          lower === "proxy-connection" ||
          lower === "proxy-authorization"
        ) {
          continue;
        }
        const val = Array.isArray(v) ? v.join(", ") : v;
        if (typeof val === "string" && !/[\r\n\0]/.test(k) && !/[\r\n\0]/.test(val)) {
          forwardHeaders.set(k, val);
        }
      }
      if (framePage) {
        forwardHeaders.set("accept-encoding", "identity");
        forwardHeaders.delete("if-none-match");
        forwardHeaders.delete("if-modified-since");
      }
      // Forward guest app's own cookies while stripping Kernbox session/domain-auth cookies
      const guestCookies = filterGuestCookieHeader(req.headers.cookie);
      if (guestCookies) {
        forwardHeaders.set("cookie", guestCookies);
      }
      if (opts.preserveHost) {
        forwardHeaders.set("host", opts.hostname);
      } else {
        // When Host is rewritten to 127.0.0.1:<port>, also rewrite same-domain Origin/Referer
        // so guest apps comparing Origin/Referer against Host (e.g. ZeroNetX, JupyterLab, Grafana)
        // treat same-domain browser requests as same-origin while keeping third-party origins intact.
        const rawOrigin = forwardHeaders.get("origin");
        if (rawOrigin && isSameDomainOrigin(rawOrigin, opts.hostname, isHttpsPrimary)) {
          forwardHeaders.set("origin", `http://127.0.0.1:${opts.port}`);
        }
        const rawReferer = forwardHeaders.get("referer");
        if (rawReferer) {
          try {
            const refUrl = new URL(rawReferer);
            if (refUrl.hostname.toLowerCase() === opts.hostname.toLowerCase()) {
              forwardHeaders.set("referer", `http://127.0.0.1:${opts.port}${refUrl.pathname}${refUrl.search}`);
            }
          } catch {
            // keep invalid referer untouched
          }
        }
      }
      forwardHeaders.set("x-forwarded-host", typeof req.headers.host === "string" && !/[\r\n\0]/.test(req.headers.host) ? req.headers.host : opts.hostname);
      forwardHeaders.set("x-forwarded-proto", isHttpsPrimary ? "https" : req.protocol || "http");

      const method = req.method.toUpperCase();
      const bodyResult = await readRequestBodyWithLimit(req, config.maxUploadBytes);
      if (!bodyResult.ok) {
        res.status(413).send("Request body too large");
        return;
      }

      if (!vmManager.getRunningVm(opts.userId, opts.meta.id) && (await vmManager.isHibernated(opts.userId, opts.meta.id))) {
        if (!opts.isPrivate && !checkPublicWakeRateLimit(opts.meta.id)) {
          res.setHeader("Retry-After", "60");
          res.status(429).send("Too many wake requests for this instance. Please try again shortly.");
          return;
        }
        await vmManager.ensureRunning(opts.userId, opts.meta.id, {
          waitForPort: opts.port,
          requireWakeOnRequest: true
        });
      }

      const guestRes = await vmManager.fetchFromGuest(opts.userId, opts.meta.id, opts.port, subPath, {
        method,
        headers: forwardHeaders,
        body: bodyResult.body as BodyInit | undefined
      });
      res.status(guestRes.status);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Referrer-Policy", "same-origin");
      if (opts.isPrivate) {
        res.setHeader("X-Robots-Tag", "noindex, nofollow");
      }

      let hasFrameOptions = false;
      let hasAccelBuffering = false;
      guestRes.headers.forEach((v, k) => {
        const lower = k.toLowerCase();
        if (
          lower === "transfer-encoding" ||
          lower === "connection" ||
          lower === "keep-alive" ||
          lower === "set-cookie" ||
          lower === "strict-transport-security"
        ) {
          return;
        }
        if (lower === "x-frame-options") hasFrameOptions = true;
        if (lower === "x-accel-buffering") hasAccelBuffering = true;
        if (lower === "location") {
          res.setHeader(k, rewriteGuestLoopbackLocation(v, opts.port));
          return;
        }
        res.setHeader(k, v);
      });
      const guestContentType = guestRes.headers.get("content-type")?.toLowerCase() ?? "";
      if (!hasAccelBuffering && (guestContentType.includes("text/event-stream") || guestContentType.includes("application/x-ndjson"))) {
        res.setHeader("X-Accel-Buffering", "no");
      }
      if (!hasFrameOptions && opts.isPrivate) {
        res.setHeader("X-Frame-Options", "SAMEORIGIN");
      }

      // Forward guest Set-Cookie headers individually, stripping Domain= and blocking kernbox_* names
      const rawSetCookies = typeof guestRes.headers.getSetCookie === "function" ? guestRes.headers.getSetCookie() : [];
      for (const rawCookie of rawSetCookies) {
        const sanitized = sanitizeGuestSetCookie(rawCookie);
        if (sanitized) {
          res.append("Set-Cookie", sanitized);
        }
      }

      if (opts.assetPath || framePage) res.setHeader("Cache-Control", "private, no-store");
      if (framePage && opts.frameScope && guestRes.status === 200 && guestContentType.startsWith("text/html") &&
          !guestRes.headers.has("content-encoding") && guestRes.body) {
        // Only buffer small wrapper documents. Stream larger responses unchanged.
        const reader = guestRes.body.getReader();
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        while (bytes <= 512 * 1024) {
          const chunk = await reader.read();
          if (chunk.done) {
            const page = new URL("https://" + opts.hostname + subPath);
            if (!isHttpsPrimary) page.protocol = "http:";
            const html = frameAssets.rewrite(Buffer.concat(chunks).toString("utf8"), page, opts.frameScope);
            res.removeHeader("ETag");
            res.removeHeader("Content-Length");
            res.end(html);
            return;
          }
          bytes += chunk.value.length;
          chunks.push(chunk.value);
        }
        reader.releaseLock();
        for (const chunk of chunks) res.write(chunk);
      }

      // Stream guest response directly to prevent heap OOM on large ZeroNet / media downloads
      if (guestRes.body && method !== "HEAD" && guestRes.status !== 204 && guestRes.status !== 304) {
        const nodeStream = Readable.fromWeb(guestRes.body as unknown as NodeWebReadableStream);
        res.on("close", () => {
          if (!nodeStream.destroyed) nodeStream.destroy();
        });
        await new Promise<void>((resolve) => {
          nodeStream.on("error", () => {
            if (!res.writableEnded) res.end();
            resolve();
          });
          res.on("finish", resolve);
          res.on("close", resolve);
          nodeStream.pipe(res);
        });
      } else {
        res.end();
      }
    } catch (err) {
      const detail = escapeHtmlServer(errorMessage(err));
      const safeName = escapeHtmlServer(opts.meta.name);
      res.setHeader("X-Robots-Tag", "noindex, nofollow");
      res.setHeader("Cache-Control", "no-store");
      res.status(502).type("html").send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>App Offline — ${escapeHtmlServer(opts.hostname)}</title>
  <style>
    body { margin:0; min-height:100dvh; display:flex; align-items:center; justify-content:center; padding:24px; background:#0a0e14; color:#e6edf6; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
    .card { max-width:440px; width:100%; background:#111722; border:1px solid #222e42; border-radius:14px; padding:24px; }
    h1 { margin:0 0 8px; font-size:18px; }
    p { margin:0 0 12px; color:#94a3b8; font-size:14px; line-height:1.5; }
    .err { font-size:12px; color:#64748b; font-family:ui-monospace,monospace; margin-bottom:16px; }
    button { width:100%; padding:10px 12px; border-radius:8px; font-size:13.5px; font-weight:600; cursor:pointer; border:1px solid #0ea5e9; background:#0ea5e9; color:#04131c; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Service offline</h1>
    <p>${opts.isPrivate ? `Instance <strong>${safeName}</strong> is not accepting HTTP connections on <code>127.0.0.1:${opts.port}</code> yet.` : "The application behind this domain is currently offline. Try again in a moment."}</p>
    ${opts.isPrivate ? `<div class="err">${detail}</div>` : ""}
    <button onclick="location.reload()">↻ Retry</button>
  </div>
</body>
</html>`);
    }
  };

  const proxyGuestPreviewHttp = async (
    req: express.Request,
    res: express.Response,
    userId: string,
    meta: { id: string; name: string },
    port: number,
    locationPrefix: string,
    allowSandboxCors = false
  ) => {
    if (allowSandboxCors) {
      // Capability-authenticated preview pages run in an opaque `Origin: null` CSP sandbox.
      // Credential-less CORS (never Access-Control-Allow-Credentials) lets guest SPAs use fetch() & ES modules.
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS");
      const reqHeaders = typeof req.headers["access-control-request-headers"] === "string"
        ? req.headers["access-control-request-headers"]
        : "Content-Type, Accept, X-Requested-With";
      res.setHeader("Access-Control-Allow-Headers", reqHeaders);
      if (req.method.toUpperCase() === "OPTIONS" && req.headers["access-control-request-method"]) {
        res.status(204).end();
        return;
      }
    }
    try {
      const subPath = req.url || "/";
      const forwardHeaders = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        const lower = k.toLowerCase();
        if (
          lower === "host" ||
          lower === "cookie" ||
          lower === "authorization" ||
          lower === "proxy-authorization" ||
          lower === "connection"
        ) {
          continue;
        }
        if (typeof v === "string" && !/[\r\n\0]/.test(k) && !/[\r\n\0]/.test(v)) forwardHeaders.set(k, v);
      }
      const method = req.method.toUpperCase();
      const bodyResult = await readRequestBodyWithLimit(req, config.maxUploadBytes);
      if (!bodyResult.ok) {
        res.status(413).send("Request body too large");
        return;
      }
      if (!vmManager.getRunningVm(userId, meta.id) && (await vmManager.isHibernated(userId, meta.id))) {
        await vmManager.ensureRunning(userId, meta.id, {
          waitForPort: port,
          requireWakeOnRequest: true
        });
      }
      const guestRes = await vmManager.fetchFromGuest(userId, meta.id, port, subPath, {
        method,
        headers: forwardHeaders,
        body: bodyResult.body as BodyInit | undefined
      });
      res.status(guestRes.status);
      // Isolate guest-served pages in an opaque origin so they cannot call Kernbox's own /api or /ws endpoints
      res.setHeader("Content-Security-Policy", "sandbox allow-scripts allow-forms allow-popups allow-downloads");
      res.setHeader("X-Robots-Tag", "noindex, nofollow");
      res.setHeader("Referrer-Policy", "no-referrer");
      guestRes.headers.forEach((v, k) => {
        const lower = k.toLowerCase();
        if (
          lower === "transfer-encoding" ||
          lower === "connection" ||
          lower === "set-cookie" ||
          lower === "content-security-policy" ||
          (allowSandboxCors && lower.startsWith("access-control-allow-"))
        ) {
          return;
        }
        if (lower === "location" && v.startsWith("/")) {
          res.setHeader(k, `${locationPrefix}${v}`);
          return;
        }
        res.setHeader(k, v);
      });
      const buf = Buffer.from(await guestRes.arrayBuffer());
      res.send(buf);
    } catch (err) {
      // Return HTTP 404 (not 502) so reverse proxies like Cloudflare show Kernbox's helpful page instead of a generic 502 error
      const detail = escapeHtmlServer(errorMessage(err));
      const safeName = escapeHtmlServer(meta.name);
      res.status(404).type("html").send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>Port ${port} not listening — Kernbox</title>
  <style>
    body { margin:0; min-height:100dvh; display:flex; align-items:center; justify-content:center; padding:24px; background:#0a0e14; color:#e6edf6; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
    .card { max-width:440px; width:100%; background:#111722; border:1px solid #222e42; border-radius:14px; padding:24px; }
    h1 { margin:0 0 8px; font-size:18px; }
    p { margin:0 0 12px; color:#94a3b8; font-size:14px; line-height:1.5; }
    pre { margin:0 0 14px; padding:10px 12px; background:#080b10; border:1px solid #222e42; border-radius:8px; color:#38bdf8; font-size:12.5px; overflow-x:auto; }
    .err { font-size:12px; color:#64748b; font-family:ui-monospace,monospace; margin-bottom:16px; }
    .row { display:flex; gap:8px; }
    a, button { flex:1; text-align:center; padding:10px 12px; border-radius:8px; font-size:13.5px; font-weight:600; text-decoration:none; cursor:pointer; border:1px solid #32435e; background:#182030; color:#e6edf6; }
    .primary { background:#0ea5e9; border-color:#0ea5e9; color:#04131c; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Nothing listening on port ${port}</h1>
    <p>Instance <strong>${safeName}</strong> is not accepting HTTP connections on <code>127.0.0.1:${port}</code> yet. Start a web server inside your VM first, for example:</p>
    <pre>python3 -m http.server ${port} --directory /work</pre>
    <div class="err">${detail}</div>
    <div class="row">
      <a href="/">← Kernbox</a>
      <button class="primary" onclick="location.reload()">↻ Retry</button>
    </div>
  </div>
</body>
</html>`);
    }
  };

  // Authenticated guest loopback HTTP preview over vsock (vm.fetch)
  app.use("/preview/:id/:port", auth.requireAuth, async (req: AuthenticatedRequest, res) => {
    const rawId = paramStr(req.params.id);
    const port = Number.parseInt(paramStr(req.params.port), 10);
    if (!rawId || !Number.isInteger(port) || port < 1 || port > 65535) {
      res.status(400).send("Invalid instance ID or port");
      return;
    }
    let meta;
    try {
      meta = await storage.resolveInstanceMeta(req.user!.id, rawId);
    } catch (err) {
      res.status(statusForError(err)).send(errorMessage(err));
      return;
    }
    if (!meta) {
      res.status(404).send("Instance not found");
      return;
    }
    // Browser HTML navigations redirect to a port-scoped HMAC capability URL (/preview-cap/<cap>/*).
    // This keeps strict CSP: sandbox (opaque null origin — zero access to /api/* or cookies)
    // while allowing guest apps to open WebSockets & fetch() even though SameSite=Lax cookies are omitted.
    const accept = typeof req.headers.accept === "string" ? req.headers.accept : "";
    const fetchMode = String(req.headers["sec-fetch-mode"] || "").toLowerCase();
    const hasAuthHeader = typeof req.headers.authorization === "string" && req.headers.authorization.length > 0;
    if (req.method === "GET" && !hasAuthHeader && req.query.raw !== "1" && (fetchMode === "navigate" || accept.includes("text/html"))) {
      const capToken = signPreviewCapability(config.sessionSecret, {
        u: req.user!.id,
        i: meta.id,
        p: port
      });
      const subPath = req.url && req.url.startsWith("/") ? req.url : `/${req.url || ""}`;
      res.setHeader("Cache-Control", "no-store");
      res.redirect(302, `/preview-cap/${capToken}${subPath}`);
      return;
    }
    await proxyGuestPreviewHttp(req, res, req.user!.id, meta, port, `/preview/${encodeURIComponent(meta.id)}/${port}`, false);
  });

  // Port-scoped HMAC capability private preview proxy (/preview-cap/:capToken/*)
  // Valid ONLY for the single (userId, instanceId, port) embedded in the signed token — never accepted on /api/* or /ws/*.
  app.use("/preview-cap/:capToken", async (req, res) => {
    const capToken = paramStr(req.params.capToken);
    const cap = verifyPreviewCapability(config.sessionSecret, capToken);
    if (!cap) {
      res.setHeader("X-Robots-Tag", "noindex, nofollow");
      res.status(403).type("html").send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>Preview Session Expired — Kernbox</title>
  <style>
    body { margin:0; min-height:100dvh; display:flex; align-items:center; justify-content:center; padding:24px; background:#0a0e14; color:#e6edf6; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
    .card { max-width:420px; width:100%; background:#111722; border:1px solid #222e42; border-radius:14px; padding:24px; }
    h1 { margin:0 0 8px; font-size:18px; }
    p { margin:0 0 16px; color:#94a3b8; font-size:14px; line-height:1.5; }
    a { display:inline-block; padding:10px 14px; border-radius:8px; font-size:13.5px; font-weight:600; text-decoration:none; background:#0ea5e9; color:#04131c; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Private preview session expired</h1>
    <p>This temporary preview link has expired or is invalid. Re-open the port preview from your Kernbox workspace to refresh it.</p>
    <a href="/">← Open Kernbox</a>
  </div>
</body>
</html>`);
      return;
    }
    const meta = await storage.readMeta(cap.u, cap.i);
    if (!meta) {
      res.status(404).send("Instance not found");
      return;
    }
    // Redirect bare /preview-cap/:capToken -> /preview-cap/:capToken/ so relative assets/WS resolve cleanly
    const rawPath = req.originalUrl.split("?")[0];
    const basePrefix = `/preview-cap/${capToken}`;
    if (rawPath === basePrefix) {
      const qs = req.originalUrl.includes("?") ? req.originalUrl.slice(req.originalUrl.indexOf("?")) : "";
      res.redirect(302, `${basePrefix}/${qs}`);
      return;
    }
    await proxyGuestPreviewHttp(req, res, cap.u, meta, cap.p, basePrefix, true);
  });

  // Public unauthenticated share proxy over vsock (/share/:token/*)
  app.use("/share/:token", async (req, res) => {
    const token = paramStr(req.params.token);
    const share = shares.getActiveByToken(token);
    if (!share) {
      res.setHeader("X-Robots-Tag", "noindex, nofollow");
      res.status(404).type("html").send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>Share Link Unavailable — Kernbox</title>
  <style>
    body { margin:0; min-height:100dvh; display:flex; align-items:center; justify-content:center; padding:24px; background:#0a0e14; color:#e6edf6; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
    .card { max-width:420px; width:100%; background:#111722; border:1px solid #222e42; border-radius:14px; padding:24px; }
    h1 { margin:0 0 8px; font-size:18px; }
    p { margin:0; color:#94a3b8; font-size:14px; line-height:1.5; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Share link unavailable</h1>
    <p>This public Kernbox preview link does not exist, was revoked, or has expired.</p>
  </div>
</body>
</html>`);
      return;
    }

    // Redirect /share/:token (no trailing slash) -> /share/:token/ so relative assets resolve properly
    const rawPath = req.originalUrl.split("?")[0];
    const basePrefix = `/share/${encodeURIComponent(token)}`;
    if (rawPath === basePrefix) {
      const qs = req.originalUrl.includes("?") ? req.originalUrl.slice(req.originalUrl.indexOf("?")) : "";
      res.redirect(302, `${basePrefix}/${qs}`);
      return;
    }

    // Public share pages run in an opaque `Origin: null` CSP sandbox; credential-less CORS lets guest SPAs use fetch() & ES modules.
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS");
    const shareReqHeaders =
      typeof req.headers["access-control-request-headers"] === "string"
        ? req.headers["access-control-request-headers"]
        : "Content-Type, Accept, X-Requested-With";
    res.setHeader("Access-Control-Allow-Headers", shareReqHeaders);
    if (req.method.toUpperCase() === "OPTIONS" && req.headers["access-control-request-method"]) {
      res.status(204).end();
      return;
    }

    try {
      const subPath = req.url || "/";
      const forwardHeaders = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        const lower = k.toLowerCase();
        if (
          lower === "host" ||
          lower === "cookie" ||
          lower === "authorization" ||
          lower === "proxy-authorization" ||
          lower === "connection"
        ) {
          continue;
        }
        if (typeof v === "string") forwardHeaders.set(k, v);
      }
      const method = req.method.toUpperCase();
      const bodyResult = await readRequestBodyWithLimit(req, config.maxUploadBytes);
      if (!bodyResult.ok) {
        res.status(413).send("Request body too large");
        return;
      }
      if (!vmManager.getRunningVm(share.userId, share.instanceId) && (await vmManager.isHibernated(share.userId, share.instanceId))) {
        if (!checkPublicWakeRateLimit(share.instanceId)) {
          res.setHeader("Retry-After", "60");
          res.status(429).send("Too many wake requests for this shared app. Please try again shortly.");
          return;
        }
        await vmManager.ensureRunning(share.userId, share.instanceId, {
          waitForPort: share.port,
          requireWakeOnRequest: true
        });
      }
      const guestRes = await vmManager.fetchFromGuest(share.userId, share.instanceId, share.port, subPath, {
        method,
        headers: forwardHeaders,
        body: bodyResult.body as BodyInit | undefined
      });
      res.status(guestRes.status);
      res.setHeader("Content-Security-Policy", "sandbox allow-scripts allow-forms allow-popups allow-downloads");
      res.setHeader("X-Robots-Tag", "noindex, nofollow");
      res.setHeader("Referrer-Policy", "no-referrer");
      guestRes.headers.forEach((v, k) => {
        const lower = k.toLowerCase();
        if (
          lower === "transfer-encoding" ||
          lower === "connection" ||
          lower === "set-cookie" ||
          lower === "content-security-policy" ||
          lower.startsWith("access-control-allow-")
        ) {
          return;
        }
        if (lower === "location" && v.startsWith("/")) {
          res.setHeader(k, `${basePrefix}${v}`);
          return;
        }
        res.setHeader(k, v);
      });
      const buf = Buffer.from(await guestRes.arrayBuffer());
      res.send(buf);
    } catch {
      res.setHeader("X-Robots-Tag", "noindex, nofollow");
      res.status(404).type("html").send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>App Offline — Kernbox</title>
  <style>
    body { margin:0; min-height:100dvh; display:flex; align-items:center; justify-content:center; padding:24px; background:#0a0e14; color:#e6edf6; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
    .card { max-width:420px; width:100%; background:#111722; border:1px solid #222e42; border-radius:14px; padding:24px; }
    h1 { margin:0 0 8px; font-size:18px; }
    p { margin:0 0 16px; color:#94a3b8; font-size:14px; line-height:1.5; }
    button { width:100%; padding:10px 12px; border-radius:8px; font-size:13.5px; font-weight:600; cursor:pointer; border:1px solid #0ea5e9; background:#0ea5e9; color:#04131c; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Shared app is offline</h1>
    <p>The Linux playground or web server behind this link is currently stopped. Try again in a moment.</p>
    <button onclick="location.reload()">↻ Retry</button>
  </div>
</body>
</html>`);
    }
  });

  // Static web frontend + SPA fallback (serve pre-compressed .br/.gz for hashed /assets/*)
  if (fs.existsSync(config.webDistDir)) {
    const webAssetsDir = path.join(config.webDistDir, "assets");
    app.get("/assets/:file", (req, res, next) => {
      const file = req.params.file;
      if (!/^[A-Za-z0-9._-]+\.(js|css)$/.test(file)) {
        next();
        return;
      }
      const basePath = path.join(webAssetsDir, file);
      const ae = String(req.headers["accept-encoding"] ?? "");
      const mime = file.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8";
      if (/\bbr\b/i.test(ae) && fs.existsSync(`${basePath}.br`)) {
        res.setHeader("Content-Encoding", "br");
        res.setHeader("Content-Type", mime);
        res.setHeader("Vary", "Accept-Encoding");
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        res.sendFile(`${basePath}.br`);
        return;
      }
      if (/\bgzip\b/i.test(ae) && fs.existsSync(`${basePath}.gz`)) {
        res.setHeader("Content-Encoding", "gzip");
        res.setHeader("Content-Type", mime);
        res.setHeader("Vary", "Accept-Encoding");
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        res.sendFile(`${basePath}.gz`);
        return;
      }
      next();
    });
    app.get("/", (_req, res, next) => {
      res.setHeader("X-Kernbox-Shell", "1");
      res.setHeader("Cache-Control", "no-cache");
      next();
    });
    app.use(express.static(config.webDistDir, { index: "index.html" }));
    app.get("/{*splat}", (req, res, next) => {
      if (
        req.path.startsWith("/api/") ||
        req.path.startsWith("/cli/") ||
        req.path.startsWith("/auth/") ||
        req.path.startsWith("/oauth/") ||
        req.path.startsWith("/.well-known/") ||
        req.path.startsWith("/ws/") ||
        req.path.startsWith("/preview/") ||
        req.path.startsWith("/preview-cap/") ||
        req.path.startsWith("/share/") ||
        req.path === "/mcp"
      ) {
        next();
        return;
      }
      res.sendFile(path.join(config.webDistDir, "index.html"));
    });
  }

  const server = http.createServer(app);
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: 4 * 1024 * 1024
  });

  server.on("upgrade", async (req, socket, head) => {
    try {
      if ("setNoDelay" in socket && typeof socket.setNoDelay === "function") {
        socket.setNoDelay(true);
      }
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

      const attachTrackedGuestUpgrade = async (opts: {
        userId: string;
        instanceId: string;
        port: number;
        targetPath: string;
        shareToken?: string;
        domainHostname?: string;
        isPublic?: boolean;
        hostHeader?: string;
        rewriteOriginForHostname?: string;
        isHttpsOrigin?: boolean;
        forwardedHost?: string;
        forwardedProto?: string;
        forwardGuestCookies?: boolean;
        forwardAuthHeaders?: boolean;
        expiresAtMs?: number | null;
      }): Promise<void> => {
        const instKey = `${opts.userId}:${opts.instanceId}`;
        const existingSet = activeProxySocketsByInstance.get(instKey);
        if (existingSet && existingSet.size >= MAX_WS_PROXIES_PER_INSTANCE) {
          socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
          socket.destroy();
          return;
        }
        if (!vmManager.getRunningVm(opts.userId, opts.instanceId) && (await vmManager.isHibernated(opts.userId, opts.instanceId))) {
          if ((opts.isPublic || Boolean(opts.shareToken)) && !checkPublicWakeRateLimit(opts.instanceId)) {
            socket.write("HTTP/1.1 429 Too Many Requests\r\nRetry-After: 60\r\n\r\n");
            socket.destroy();
            return;
          }
          try {
            await vmManager.ensureRunning(opts.userId, opts.instanceId, {
              waitForPort: opts.port,
              requireWakeOnRequest: true
            });
          } catch {
            socket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
            socket.destroy();
            return;
          }
        }
        let guestSock;
        try {
          guestSock = await vmManager.connectToGuestPort(opts.userId, opts.instanceId, opts.port);
        } catch {
          socket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
          socket.destroy();
          return;
        }

        const instSet = existingSet || new Set<() => void>();
        activeProxySocketsByInstance.set(instKey, instSet);
        let shareSet: Set<() => void> | null = null;
        if (opts.shareToken) {
          shareSet = activeProxySocketsByShare.get(opts.shareToken) || new Set<() => void>();
          activeProxySocketsByShare.set(opts.shareToken, shareSet);
        }
        let domainSet: Set<() => void> | null = null;
        const domainKey = opts.domainHostname ? opts.domainHostname.toLowerCase() : null;
        if (domainKey) {
          domainSet = activeProxySocketsByDomain.get(domainKey) || new Set<() => void>();
          activeProxySocketsByDomain.set(domainKey, domainSet);
        }

        let lastTouchMs = 0;
        let expiryTimer: NodeJS.Timeout | null = null;
        let closeTunnel: (() => void) | null = null;

        const cleanup = () => {
          if (expiryTimer) {
            clearTimeout(expiryTimer);
            expiryTimer = null;
          }
          if (closeTunnel) {
            instSet.delete(closeTunnel);
            if (instSet.size === 0) activeProxySocketsByInstance.delete(instKey);
            if (shareSet && opts.shareToken) {
              shareSet.delete(closeTunnel);
              if (shareSet.size === 0) activeProxySocketsByShare.delete(opts.shareToken);
            }
            if (domainSet && domainKey) {
              domainSet.delete(closeTunnel);
              if (domainSet.size === 0) activeProxySocketsByDomain.delete(domainKey);
            }
          }
        };

        closeTunnel = bridgeHttpUpgradeToGuest(req, socket, head, guestSock, opts.port, opts.targetPath, {
          hostHeader: opts.hostHeader,
          rewriteOriginForHostname: opts.rewriteOriginForHostname,
          isHttpsOrigin: opts.isHttpsOrigin,
          forwardedHost: opts.forwardedHost,
          forwardedProto: opts.forwardedProto,
          forwardGuestCookies: opts.forwardGuestCookies,
          forwardAuthHeaders: opts.forwardAuthHeaders,
          onActivity: () => {
            const now = Date.now();
            if (now - lastTouchMs >= 10_000) {
              lastTouchMs = now;
              vmManager.touchActivity(opts.userId, opts.instanceId);
            }
          },
          onClose: cleanup
        });

        if (closeTunnel) {
          instSet.add(closeTunnel);
          shareSet?.add(closeTunnel);
          domainSet?.add(closeTunnel);
          if (opts.expiresAtMs && Number.isFinite(opts.expiresAtMs)) {
            const delayMs = opts.expiresAtMs - Date.now();
            if (delayMs <= 0) {
              closeTunnel();
            } else {
              // Cap setTimeout to 24h chunks to stay safely below Node's 32-bit signed int limit
              const scheduleExpiry = () => {
                const remaining = (opts.expiresAtMs as number) - Date.now();
                if (remaining <= 0) {
                  closeTunnel?.();
                  return;
                }
                expiryTimer = setTimeout(scheduleExpiry, Math.min(remaining, 24 * 3600 * 1000));
                expiryTimer.unref?.();
              };
              scheduleExpiry();
            }
          }
        }
      };

      // 0. Top-level Host Router for non-primary custom alias & wildcard preview domains
      // Never allows non-primary domains to reach Kernbox's /ws/*, /preview/*, or /share/* handlers.
      const rawHost = req.headers.host;
      const reqHostname = extractRequestHostname(rawHost);
      if (rawHost !== undefined && !reqHostname) {
        socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
        socket.destroy();
        return;
      }
      if (!isPrimaryOrInternalHost(reqHostname)) {
        const hostname = reqHostname!;
        const target = resolveCustomDomainTarget(hostname);
        if (!target) {
          socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
          socket.destroy();
          return;
        }

        let resolvedUserId = target.userId;
        let expiresAtMs: number | null = null;

        if (target.access === "private") {
          // Strict CSWSH protection for private custom domains
          const origin = req.headers.origin;
          const fetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
          if (fetchSite === "cross-site") {
            socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
            socket.destroy();
            return;
          }
          if (origin && !isSameDomainOrigin(origin, hostname, isHttpsPrimary)) {
            socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
            socket.destroy();
            return;
          }

          const domCookieName = domainAuthCookieName(isHttpsPrimary);
          const cookies = parseCookies(req.headers.cookie);
          const rawDomCookie = cookies[domCookieName];
          const verified = rawDomCookie ? verifyDomainAuthCookie(config.sessionSecret, rawDomCookie) : null;
          const cookieValid =
            verified !== null &&
            verified.h === hostname &&
            verified.r === target.scopeKey &&
            (target.kind === "explicit" ? verified.u === target.userId : true);
          if (!cookieValid) {
            socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
            socket.destroy();
            return;
          }
          resolvedUserId = verified.u;
          expiresAtMs = verified.exp * 1000;
        }

        if (!resolvedUserId) {
          socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
          socket.destroy();
          return;
        }
        const meta = await storage.readMeta(resolvedUserId, target.instanceId);
        if (!meta) {
          socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
          socket.destroy();
          return;
        }

        const targetPath = `${url.pathname || "/"}${url.search}`;
        await attachTrackedGuestUpgrade({
          userId: resolvedUserId,
          instanceId: meta.id,
          port: target.port,
          targetPath,
          domainHostname: hostname,
          isPublic: target.access === "public",
          hostHeader: target.preserveHost ? hostname : undefined,
          rewriteOriginForHostname: target.preserveHost ? undefined : hostname,
          isHttpsOrigin: isHttpsPrimary,
          forwardedHost: typeof rawHost === "string" ? rawHost : hostname,
          forwardedProto: isHttpsPrimary ? "https" : "http",
          forwardGuestCookies: true,
          forwardAuthHeaders: true,
          expiresAtMs
        });
        return;
      }

      // 0a. Public share WebSocket passthrough (/share/:token/* -> guest 127.0.0.1:<port> via vsock)
      const shareWsMatch = WS_SHARE_PATH_RE.exec(url.pathname);
      if (shareWsMatch) {
        const token = decodeURIComponent(shareWsMatch[1]);
        const share = shares.getActiveByToken(token);
        if (!share) {
          socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
          socket.destroy();
          return;
        }
        const targetPath = `${shareWsMatch[2] || "/"}${url.search}`;
        const expiresAtMs = share.expiresAt ? Date.parse(share.expiresAt) : null;
        await attachTrackedGuestUpgrade({
          userId: share.userId,
          instanceId: share.instanceId,
          port: share.port,
          targetPath,
          shareToken: token,
          expiresAtMs
        });
        return;
      }

      // 0b. Port-scoped HMAC capability private preview WebSocket passthrough (/preview-cap/:capToken/*)
      const previewCapWsMatch = WS_PREVIEW_CAP_PATH_RE.exec(url.pathname);
      if (previewCapWsMatch) {
        const capToken = previewCapWsMatch[1];
        const cap = verifyPreviewCapability(config.sessionSecret, capToken);
        if (!cap) {
          socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
          socket.destroy();
          return;
        }
        const meta = await storage.readMeta(cap.u, cap.i);
        if (!meta) {
          socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
          socket.destroy();
          return;
        }
        const targetPath = `${previewCapWsMatch[2] || "/"}${url.search}`;
        await attachTrackedGuestUpgrade({
          userId: cap.u,
          instanceId: meta.id,
          port: cap.p,
          targetPath,
          expiresAtMs: cap.exp * 1000
        });
        return;
      }

      // 0c. Authenticated guest loopback preview WebSocket passthrough (/preview/:id/:port/*)
      const previewWsMatch = WS_PREVIEW_PATH_RE.exec(url.pathname);
      if (previewWsMatch) {
        const origin = req.headers.origin;
        const fetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
        if (origin) {
          if (origin === "null") {
            if (fetchSite === "cross-site") {
              socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
              socket.destroy();
              return;
            }
          } else if (!isAllowedOrigin(origin, req.headers.host, config.appOrigin)) {
            socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
            socket.destroy();
            return;
          }
        }
        const user = await auth.authenticateRequest(req);
        if (!user) {
          socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
          socket.destroy();
          return;
        }
        const rawId = decodeURIComponent(previewWsMatch[1]);
        const port = Number.parseInt(previewWsMatch[2], 10);
        if (!rawId || !Number.isInteger(port) || port < 1 || port > 65535) {
          socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
          socket.destroy();
          return;
        }
        let meta;
        try {
          meta = await storage.resolveInstanceMeta(user.id, rawId);
        } catch {
          socket.write("HTTP/1.1 409 Conflict\r\n\r\n");
          socket.destroy();
          return;
        }
        if (!meta) {
          socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
          socket.destroy();
          return;
        }
        const targetPath = `${previewWsMatch[3] || "/"}${url.search}`;
        await attachTrackedGuestUpgrade({
          userId: user.id,
          instanceId: meta.id,
          port,
          targetPath
        });
        return;
      }

      // 0d. Authenticated raw TCP-over-WebSocket tunnel (/ws/instances/:idOrName/tcp/:port)
      // Used by `kernbox-ssh proxy` (VS Code / Cursor Remote-SSH) and `kernbox-ssh forward`.
      const tcpWsMatch = WS_TCP_PATH_RE.exec(url.pathname);
      if (tcpWsMatch) {
        const authCtx = await auth.authenticateRequestContext(req);
        if (!authCtx) {
          socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
          socket.destroy();
          return;
        }
        if (authCtx.authKind === "session") {
          const origin = req.headers.origin;
          if (origin && !isAllowedOrigin(origin, req.headers.host, config.appOrigin)) {
            socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
            socket.destroy();
            return;
          }
        } else if (authCtx.tokenScope !== "exec" && authCtx.tokenScope !== "full") {
          socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
          socket.destroy();
          return;
        }

        const rawId = decodeURIComponent(tcpWsMatch[1]);
        const port = Number.parseInt(tcpWsMatch[2], 10);
        if (!rawId || !Number.isInteger(port) || port < 1 || port > 65535) {
          socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
          socket.destroy();
          return;
        }

        let meta;
        try {
          meta = await storage.resolveInstanceMeta(authCtx.user.id, rawId);
        } catch {
          socket.write("HTTP/1.1 409 Conflict\r\n\r\n");
          socket.destroy();
          return;
        }
        if (!meta) {
          socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
          socket.destroy();
          return;
        }
        if (meta.computeMode === "browser") {
          socket.write("HTTP/1.1 409 Conflict\r\n\r\n");
          socket.destroy();
          return;
        }

        const instKey = `${authCtx.user.id}:${meta.id}`;
        const existingSet = activeProxySocketsByInstance.get(instKey);
        if (existingSet && existingSet.size >= MAX_WS_PROXIES_PER_INSTANCE) {
          socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
          socket.destroy();
          return;
        }

        const autoStart = url.searchParams.get("autoStart") === "1" || url.searchParams.get("autoStart") === "true";
        if (!vmManager.getRunningVm(authCtx.user.id, meta.id)) {
          const hibernated = await vmManager.isHibernated(authCtx.user.id, meta.id);
          if (autoStart || hibernated) {
            try {
              await vmManager.ensureRunning(authCtx.user.id, meta.id, {
                allowColdBoot: autoStart,
                waitForPort: port,
                requireWakeOnRequest: false
              });
            } catch {
              socket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
              socket.destroy();
              return;
            }
          } else {
            socket.write("HTTP/1.1 409 Conflict\r\n\r\n");
            socket.destroy();
            return;
          }
        }

        let guestSock: GuestSocket;
        try {
          guestSock = await vmManager.connectToGuestPort(authCtx.user.id, meta.id, port);
        } catch {
          socket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
          socket.destroy();
          return;
        }

        wss.handleUpgrade(req, socket, head, (ws) => {
          const instSet = activeProxySocketsByInstance.get(instKey) || new Set<() => void>();
          activeProxySocketsByInstance.set(instKey, instSet);

          let closed = false;
          let lastTouchMs = 0;
          const writer = guestSock.writable.getWriter();
          const reader = guestSock.readable.getReader();
          let writeChain = Promise.resolve();

          const touch = () => {
            const now = Date.now();
            if (now - lastTouchMs >= 10_000) {
              lastTouchMs = now;
              vmManager.touchActivity(authCtx.user.id, meta.id);
            }
          };

          const teardown = () => {
            if (closed) return;
            closed = true;
            instSet.delete(teardown);
            if (instSet.size === 0) activeProxySocketsByInstance.delete(instKey);
            try {
              reader.cancel().catch(() => {});
            } catch {
              // ignore
            }
            try {
              writer.abort().catch(() => {});
            } catch {
              // ignore
            }
            void guestSock.close().catch(() => {});
            if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
              try {
                ws.close(1000, "Tunnel closed");
              } catch {
                // ignore
              }
            }
          };

          instSet.add(teardown);
          touch();

          ws.on("message", (data) => {
            if (closed) return;
            touch();
            const buf = Buffer.isBuffer(data)
              ? data
              : Array.isArray(data)
                ? Buffer.concat(data)
                : Buffer.from(data as ArrayBuffer);
            if (buf.byteLength === 0) return;
            const copy = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
            writeChain = writeChain.then(() => writer.write(copy)).catch(() => teardown());
          });

          ws.on("close", () => teardown());
          ws.on("error", () => teardown());

          void (async () => {
            try {
              while (!closed) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!value || value.byteLength === 0) continue;
                touch();
                if (ws.readyState === WebSocket.OPEN) {
                  ws.send(Buffer.from(value.buffer, value.byteOffset, value.byteLength), { binary: true });
                } else {
                  break;
                }
              }
            } catch {
              // guest socket closed
            } finally {
              teardown();
            }
          })();
        });
        return;
      }

      const termMatch = WS_TERM_PATH_RE.exec(url.pathname);
      const displayMatch = !termMatch ? WS_DISPLAY_PATH_RE.exec(url.pathname) : null;
      const waylandMatch = !termMatch && !displayMatch ? WS_WAYLAND_PATH_RE.exec(url.pathname) : null;
      const wispMatch = !termMatch && !displayMatch && !waylandMatch ? WS_WISP_PATH_RE.exec(url.pathname) : null;
      if (!termMatch && !displayMatch && !waylandMatch && !wispMatch) {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }

      // Prevent Cross-Site WebSocket Hijacking (CSWSH)
      const origin = req.headers.origin;
      if (origin && !isAllowedOrigin(origin, req.headers.host, config.appOrigin)) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }

      const user = await auth.authenticateRequest(req);
      if (!user) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }

      const instanceId = (termMatch || displayMatch || waylandMatch || wispMatch)![1];
      if (!isValidInstanceId(instanceId)) {
        socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
        socket.destroy();
        return;
      }

      const meta = await storage.readMeta(user.id, instanceId);
      if (!meta) {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }

      // 0e. Authenticated Wayland compositor bridge (wlandr vsock:1023 + /dev/kwshm)
      if (waylandMatch) {
        if (!meta.desktop || meta.desktopBackend !== "wayland") {
          socket.write("HTTP/1.1 409 Conflict\r\n\r\n");
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          void vmManager.attachWaylandBridge(user.id, instanceId, ws).catch((err) => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.close(1011, errorMessage(err).slice(0, 120));
            }
          });
        });
        return;
      }

      // 1. Authenticated Wisp binary relay bridge for Browser-Compute VMs (SSRF-safe + private inter-VM mesh)
      if (wispMatch) {
        if (!meta.network) {
          socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (clientWs) => {
          const upstream = new WebSocket(wisp.url, {
            headers: wisp.headersForInstance(user.id, instanceId)
          });
          const pendingToUpstream: Array<{ data: Buffer; isBinary: boolean }> = [];
          upstream.on("open", () => {
            for (const item of pendingToUpstream) {
              if (upstream.readyState === WebSocket.OPEN) upstream.send(item.data, { binary: item.isBinary });
            }
            pendingToUpstream.length = 0;
          });
          upstream.on("message", (data, isBinary) => {
            if (clientWs.readyState === WebSocket.OPEN) {
              clientWs.send(data, { binary: isBinary });
            }
          });
          upstream.on("close", () => {
            if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
          });
          upstream.on("error", () => {
            if (clientWs.readyState === WebSocket.OPEN) clientWs.close(1011, "Wisp upstream error");
          });
          clientWs.on("message", (data, isBinary) => {
            const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
            if (upstream.readyState === WebSocket.OPEN) {
              upstream.send(buf, { binary: isBinary });
            } else if (upstream.readyState === WebSocket.CONNECTING && pendingToUpstream.length < 128) {
              pendingToUpstream.push({ data: buf, isBinary });
            }
          });
          clientWs.on("close", () => {
            if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
              upstream.close();
            }
          });
        });
        return;
      }

      // 2. Native /dev/fb0 framebuffer streaming + /dev/input evdev forwarding for Server-Compute VMs
      if (displayMatch) {
        if (!vmManager.getRunningVm(user.id, instanceId) && (await vmManager.isHibernated(user.id, instanceId))) {
          void vmManager.ensureRunning(user.id, instanceId, { requireWakeOnRequest: false }).catch(() => {});
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          const prevFrameState: { width: number; height: number; pixels: Uint8Array | null } = {
            width: 0,
            height: 0,
            pixels: null
          };
          let wasActive = false;
          let pumping = false;

          const sendIdle = () => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(Buffer.from([DISPLAY_PKT_IDLE, 0, 0, 0, 0]), { binary: true });
            }
          };

          sendIdle();

          const timer = setInterval(() => {
            if (pumping || ws.readyState !== WebSocket.OPEN) return;
            if (ws.bufferedAmount > 2 * 1024 * 1024) return; // backpressure guard
            const vm = vmManager.getRunningVm(user.id, instanceId);
            if (!vm || !vm.display?.mode) {
              if (wasActive) {
                wasActive = false;
                prevFrameState.pixels = null;
                prevFrameState.width = 0;
                prevFrameState.height = 0;
                sendIdle();
              }
              return;
            }
            pumping = true;
            void vm
              .readFrame()
              .then(async (frame) => {
                if (!frame || ws.readyState !== WebSocket.OPEN) return;
                const { packet, nextPixels } = await encodeDisplayFramePacket(frame, prevFrameState);
                if (!packet || ws.readyState !== WebSocket.OPEN) return;
                wasActive = true;
                prevFrameState.width = frame.width;
                prevFrameState.height = frame.height;
                prevFrameState.pixels = nextPixels;
                ws.send(packet, { binary: true });
              })
              .catch(() => {})
              .finally(() => {
                pumping = false;
              });
          }, 50); // ~20 FPS max when framebuffer changes (async deflate + dirty-rect diffs)

          const XKB_LAYOUTS: Record<string, string[]> = {
            ch: ["ch"],
            "ch-fr": ["ch", "fr"],
            de: ["de"],
            us: ["us"],
            fr: ["fr"],
            gb: ["gb"]
          };

          const ensureX11Tool = async (
            vm: NonNullable<ReturnType<typeof vmManager.getRunningVm>>,
            bin: "setxkbmap" | "xclip"
          ): Promise<boolean> => {
            const check = await vm.exec("/bin/sh", ["-c", `command -v ${bin} >/dev/null 2>&1`]).catch(() => null);
            if (check?.exitCode === 0) return true;
            // Auto-install tiny x11 helper on existing Alpine/Debian desktop boxes
            const pkgAlpine = bin === "setxkbmap" ? "setxkbmap" : "xclip";
            const pkgDebian = bin === "setxkbmap" ? "x11-xkb-utils" : "xclip";
            const instRes = await vm
              .exec("/bin/sh", [
                "-c",
                `if command -v apk >/dev/null 2>&1; then grep -q "/community" /etc/apk/repositories || sudo sh -c 'sed -n "s#/main#/community#p" /etc/apk/repositories >> /etc/apk/repositories'; sudo apk add --no-cache ${pkgAlpine} >/dev/null 2>&1; elif command -v apt-get >/dev/null 2>&1; then sudo DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ${pkgDebian} >/dev/null 2>&1; fi; command -v ${bin} >/dev/null 2>&1`
              ])
              .catch(() => null);
            return instRes?.exitCode === 0;
          };

          ws.on("message", (data, isBinary) => {
            if (isBinary) return;
            const vm = vmManager.getRunningVm(user.id, instanceId);
            if (!vm?.evdev) return;
            try {
              const msg = JSON.parse(data.toString("utf8")) as {
                type?: string;
                code?: number;
                down?: boolean;
                x?: number;
                y?: number;
                clicks?: number;
                layout?: string;
                text?: string;
                paste?: boolean;
              };
              if (msg.type === "key" && typeof msg.code === "number" && typeof msg.down === "boolean") {
                vm.evdev.key(msg.code, msg.down);
              } else if (msg.type === "move" && typeof msg.x === "number" && typeof msg.y === "number") {
                vm.evdev.moveTo(Math.max(0, Math.min(1, msg.x)), Math.max(0, Math.min(1, msg.y)));
              } else if (msg.type === "button" && typeof msg.code === "number" && typeof msg.down === "boolean") {
                vm.evdev.tabletButton(msg.code, msg.down);
              } else if (msg.type === "wheel" && typeof msg.clicks === "number") {
                vm.evdev.tabletWheel(Math.max(-10, Math.min(10, Math.round(msg.clicks))));
              } else if (msg.type === "releaseAll") {
                vm.evdev.releaseAll();
              } else if (msg.type === "setLayout" && typeof msg.layout === "string") {
                const args = XKB_LAYOUTS[msg.layout];
                if (!args) return;
                void (async () => {
                  const hasBin = await ensureX11Tool(vm, "setxkbmap");
                  if (!hasBin) {
                    if (ws.readyState === WebSocket.OPEN) {
                      ws.send(JSON.stringify({ type: "layoutResult", ok: false, layout: msg.layout, error: "setxkbmap not available" }));
                    }
                    return;
                  }
                  const res = await vm.exec("setxkbmap", args, { env: { DISPLAY: ":0" } }).catch(() => null);
                  if (ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({ type: "layoutResult", ok: res?.exitCode === 0, layout: msg.layout }));
                  }
                })();
              } else if (msg.type === "clipboardSet" && typeof msg.text === "string") {
                const text = msg.text.slice(0, 256 * 1024);
                const doPaste = Boolean(msg.paste);
                void (async () => {
                  const hasBin = await ensureX11Tool(vm, "xclip");
                  if (!hasBin) {
                    if (ws.readyState === WebSocket.OPEN) {
                      ws.send(JSON.stringify({ type: "clipboardSetResult", ok: false, error: "xclip not available" }));
                    }
                    return;
                  }
                  // Write to both X11 CLIPBOARD and PRIMARY selections via stdin (no shell escaping)
                  await vm
                    .exec("/bin/sh", ["-c", "cat > /tmp/.kb-clip && xclip -selection clipboard /tmp/.kb-clip && xclip -selection primary /tmp/.kb-clip"], {
                      env: { DISPLAY: ":0" },
                      input: text
                    })
                    .catch(() => null);
                  if (doPaste && vm.evdev) {
                    const ev = vm.evdev;
                    ev.releaseAll();
                    // Short delay so xclip owns the X11 selection before Shift+Insert fires
                    await new Promise((r) => setTimeout(r, 40));
                    ev.key(42, true); // ShiftLeft
                    await new Promise((r) => setTimeout(r, 20));
                    ev.key(110, true); // Insert
                    await new Promise((r) => setTimeout(r, 25));
                    ev.key(110, false);
                    await new Promise((r) => setTimeout(r, 20));
                    ev.key(42, false);
                  }
                  if (ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({ type: "clipboardSetResult", ok: true, length: text.length, pasted: doPaste }));
                  }
                })();
              } else if (msg.type === "clipboardGet") {
                void (async () => {
                  const hasBin = await ensureX11Tool(vm, "xclip");
                  if (!hasBin) {
                    if (ws.readyState === WebSocket.OPEN) {
                      ws.send(JSON.stringify({ type: "clipboardData", ok: false, text: "", error: "xclip not available" }));
                    }
                    return;
                  }
                  const res = await vm
                    .exec("/bin/sh", ["-c", "xclip -o -selection clipboard 2>/dev/null || xclip -o -selection primary 2>/dev/null || true"], {
                      env: { DISPLAY: ":0" }
                    })
                    .catch(() => null);
                  const out = res?.stdout ? String(res.stdout).slice(0, 256 * 1024) : "";
                  if (ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({ type: "clipboardData", ok: true, text: out }));
                  }
                })();
              }
            } catch {
              // ignore malformed input messages
            }
          });

          ws.on("close", () => {
            clearInterval(timer);
            const vm = vmManager.getRunningVm(user.id, instanceId);
            try {
              vm?.evdev?.releaseAll();
            } catch {
              // ignore
            }
          });
        });
        return;
      }

      const tabId = termMatch![2];

      const cols = Number.parseInt(url.searchParams.get("cols") || "100", 10) || 100;
      const rows = Number.parseInt(url.searchParams.get("rows") || "30", 10) || 30;

      wss.handleUpgrade(req, socket, head, async (ws) => {
        let session;
        try {
          session = await vmManager.getOrCreateTerminal(user.id, instanceId, tabId, { cols, rows });
        } catch (err) {
          ws.close(1011, errorMessage(err).slice(0, 120));
          return;
        }

        // Send initial control metadata frame as JSON text; raw terminal I/O is binary
        ws.send(JSON.stringify({ type: "ready", tabId: session.id, title: session.title }));
        session.attach(ws);

        ws.on("message", (data, isBinary) => {
          vmManager.touchActivity(user.id, instanceId);
          if (isBinary) {
            const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
            void session.write(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
            return;
          }
          const text = data.toString("utf8");
          if (text.startsWith("{")) {
            try {
              const msg = JSON.parse(text) as { type?: string; cols?: number; rows?: number; data?: string };
              if (msg.type === "resize" && typeof msg.cols === "number" && typeof msg.rows === "number") {
                session.resize(msg.cols, msg.rows);
                return;
              }
              if (msg.type === "input" && typeof msg.data === "string") {
                void session.write(msg.data);
                return;
              }
              if (msg.type === "ping") {
                ws.send(JSON.stringify({ type: "pong" }));
                return;
              }
            } catch {
              // fall through as raw input
            }
          }
          void session.write(text);
        });

        ws.on("close", () => {
          session.detach(ws);
        });
      });
    } catch {
      socket.write("HTTP/1.1 500 Internal Server Error\r\n\r\n");
      socket.destroy();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => resolve());
  });

  // Auto-boot any instances configured with autoStartOnBoot in the background
  void vmManager.bootAutoStartInstances();

  const addr = server.address();
  const actualPort = addr && typeof addr === "object" ? addr.port : config.port;

  let closing = false;
  const close = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    for (const set of activeProxySocketsByInstance.values()) {
      for (const closeFn of [...set]) {
        try {
          closeFn();
        } catch {
          // ignore
        }
      }
    }
    activeProxySocketsByInstance.clear();
    activeProxySocketsByShare.clear();
    activeProxySocketsByDomain.clear();
    pendingDomainTickets.clear();
    for (const sess of chunkedImports.values()) {
      await fsp.rm(sess.tmpPath, { force: true }).catch(() => {});
    }
    chunkedImports.clear();
    for (const client of wss.clients) {
      client.close(1001, "Server shutting down");
    }
    wss.close();
    await vmManager.shutdownAll();
    await wisp.close();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  };

  return { server, port: actualPort, config, storage, secrets, shares, domains, tokens, auth, mcpOAuth, vmManager, wisp, close };
}

/**
 * Bridges an HTTP Upgrade (WebSocket, HMR, OpenTerminal, ttyd, code-server, Jupyter, ZeroNetX, etc.)
 * directly to a guest loopback port over `GuestSocket`, stripping Kernbox credentials
 * and guarding against request smuggling.
 */
function bridgeHttpUpgradeToGuest(
  req: http.IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
  guestSocket: GuestSocket,
  port: number,
  targetPath: string,
  hooks?: {
    hostHeader?: string;
    rewriteOriginForHostname?: string;
    isHttpsOrigin?: boolean;
    forwardedHost?: string;
    forwardedProto?: string;
    forwardGuestCookies?: boolean;
    forwardAuthHeaders?: boolean;
    onActivity?: () => void;
    onClose?: () => void;
  }
): (() => void) | null {
  const method = (req.method || "GET").toUpperCase();
  const safeTarget = targetPath.startsWith("/") ? targetPath : `/${targetPath}`;
  if (!/^[A-Z]+$/.test(method) || /[\r\n\0]/.test(safeTarget)) {
    void guestSocket.close().catch(() => {});
    if (!clientSocket.destroyed) {
      clientSocket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      clientSocket.destroy();
    }
    hooks?.onClose?.();
    return null;
  }

  const resolvedHost =
    hooks?.hostHeader && !/[\r\n\0]/.test(hooks.hostHeader) ? hooks.hostHeader : `127.0.0.1:${port}`;
  const lines: string[] = [`${method} ${safeTarget} HTTP/1.1`, `Host: ${resolvedHost}`];
  const mergedGuestCookies: string[] = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i];
    const value = req.rawHeaders[i + 1];
    if (/[\r\n\0]/.test(name) || /[\r\n\0]/.test(value)) continue;
    const lower = name.toLowerCase();
    if (lower === "host" || lower === "proxy-authorization") continue;
    if (lower === "cookie") {
      if (hooks?.forwardGuestCookies) {
        const filtered = filterGuestCookieHeader(value);
        if (filtered) mergedGuestCookies.push(filtered);
      }
      continue;
    }
    if (lower === "authorization") {
      if (hooks?.forwardAuthHeaders) {
        lines.push(`${name}: ${value}`);
      }
      continue;
    }
    if (lower === "x-forwarded-host" || lower === "x-forwarded-proto") continue;
    if (lower === "origin") {
      // Sandboxed CSP preview pages send Origin: null; omit it so strict guest WS servers accept the upgrade
      if (value === "null") continue;
      // When Host is rewritten to 127.0.0.1:<port> (preserveHost=false), rewrite same-domain Origin to match
      // so strict guest WS servers (e.g. ZeroNetX, JupyterLab, Grafana) accept same-origin upgrades while
      // third-party cross-origin headers remain untouched for guest defense-in-depth.
      if (
        hooks?.rewriteOriginForHostname &&
        isSameDomainOrigin(value, hooks.rewriteOriginForHostname, Boolean(hooks.isHttpsOrigin))
      ) {
        lines.push(`Origin: http://${resolvedHost}`);
        continue;
      }
    }
    lines.push(`${name}: ${value}`);
  }
  if (mergedGuestCookies.length > 0) {
    lines.push(`Cookie: ${mergedGuestCookies.join("; ")}`);
  }
  if (hooks?.forwardedHost && !/[\r\n\0]/.test(hooks.forwardedHost)) {
    lines.push(`X-Forwarded-Host: ${hooks.forwardedHost}`);
  }
  if (hooks?.forwardedProto && !/[\r\n\0]/.test(hooks.forwardedProto)) {
    lines.push(`X-Forwarded-Proto: ${hooks.forwardedProto}`);
  }
  const upgradeHeader = Buffer.from(lines.join("\r\n") + "\r\n\r\n", "latin1");

  let closed = false;
  const writer = guestSocket.writable.getWriter();
  const reader = guestSocket.readable.getReader();

  const teardown = () => {
    if (closed) return;
    closed = true;
    try {
      reader.cancel().catch(() => {});
    } catch {
      // ignore
    }
    try {
      writer.abort().catch(() => {});
    } catch {
      // ignore
    }
    void guestSocket.close().catch(() => {});
    if (!clientSocket.destroyed) {
      clientSocket.destroy();
    }
    hooks?.onClose?.();
  };

  let writeChain = (async () => {
    await writer.write(upgradeHeader);
    if (head.byteLength > 0) {
      await writer.write(new Uint8Array(head.buffer, head.byteOffset, head.byteLength));
    }
  })();
  writeChain.catch(() => teardown());

  // Client -> Guest (serialized with backpressure)
  clientSocket.on("data", (chunk: Buffer) => {
    if (closed) return;
    hooks?.onActivity?.();
    const copy = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    clientSocket.pause();
    writeChain = writeChain
      .then(() => writer.write(copy))
      .then(() => {
        if (!closed && !clientSocket.destroyed) clientSocket.resume();
      })
      .catch(() => teardown());
  });
  clientSocket.on("end", () => {
    if (closed) return;
    writeChain = writeChain
      .then(() => writer.close())
      .catch(() => teardown());
  });
  clientSocket.on("error", () => teardown());
  clientSocket.on("close", () => teardown());

  // Guest -> Client
  void (async () => {
    try {
      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        hooks?.onActivity?.();
        const ok = clientSocket.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        if (!ok && !closed) {
          await new Promise<void>((resolve) => {
            clientSocket.once("drain", resolve);
            clientSocket.once("close", resolve);
          });
        }
      }
      if (!closed && !clientSocket.destroyed) {
        clientSocket.end();
      }
    } catch {
      teardown();
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
      teardown();
    }
  })();

  return teardown;
}

function escapeHtmlServer(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function isSameDomainOrigin(origin: string, expectedHostname: string, requireHttps = false): boolean {
  if (!origin || origin === "null") return false;
  try {
    const parsed = new URL(origin);
    const protoOk = requireHttps ? parsed.protocol === "https:" : parsed.protocol === "http:" || parsed.protocol === "https:";
    return protoOk && parsed.hostname.toLowerCase() === expectedHostname.toLowerCase();
  } catch {
    return false;
  }
}

function isAllowedOrigin(origin: string, hostHeader: string | undefined, appOrigin: string): boolean {
  try {
    const parsedOrigin = new URL(origin);
    const parsedApp = new URL(appOrigin);
    if (parsedOrigin.origin === parsedApp.origin) return true;
    if (hostHeader && parsedOrigin.host.toLowerCase() === hostHeader.toLowerCase()) return true;
    return false;
  } catch {
    return false;
  }
}

function paramStr(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] || "" : value || "";
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function statusForError(err: unknown): number {
  if (err && typeof err === "object") {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return 404;
    const explicit = (err as { status?: unknown }).status;
    if (typeof explicit === "number" && explicit >= 400 && explicit <= 599) return explicit;
  }
  const msg = errorMessage(err).toLowerCase();
  if (msg.includes("ambiguous") || msg.includes("stop the instance before") || msg.includes("already in use")) return 409;
  if (msg.includes("disabled by administrator") || msg.includes("not permitted")) return 403;
  if (msg.includes("not found")) return 404;
  if (msg.includes("limit reached")) return 429;
  return 400;
}

function normalizeGuestWorkPath(rawPath: string): { relPath: string; workPrefixed: boolean } {
  if (rawPath.includes("\0")) {
    throw new Error("Invalid path");
  }
  const segments = rawPath.split("/");
  if (segments.some((seg) => seg === "..")) {
    throw new Error("Path escapes workspace root");
  }
  const workPrefixed = rawPath === "/work" || rawPath.startsWith("/work/");
  if (rawPath === "" || rawPath === "." || rawPath === "/" || rawPath === "/work" || rawPath === "/work/") {
    return { relPath: "", workPrefixed };
  }
  if (rawPath.startsWith("/work/")) {
    return { relPath: rawPath.slice("/work/".length).replace(/^\/+/, ""), workPrefixed: true };
  }
  return { relPath: rawPath.replace(/^\/+/, ""), workPrefixed: false };
}

async function assertNoSymlinkAncestors(rootReal: string, absTarget: string): Promise<void> {
  const rel = path.relative(rootReal, absTarget);
  if (!rel || rel === ".") return;
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("Path escapes workspace root");
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = rootReal;
  for (const part of parts) {
    cur = path.join(cur, part);
    try {
      const st = await fsp.lstat(cur);
      if (st.isSymbolicLink()) {
        throw new Error("Refusing to operate through symbolic link");
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        break;
      }
      throw err;
    }
  }
}

function decodeStrictBase64(raw: string): Buffer {
  const cleaned = raw.replace(/\s+/g, "");
  if (cleaned.length === 0) return Buffer.alloc(0);
  if (cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new Error("Invalid base64 content");
  }
  return Buffer.from(cleaned, "base64");
}

// Run directly when invoked as main entrypoint
const isDirectRun =
  process.argv[1] &&
  (path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname) ||
    process.argv[1].endsWith("/index.js") ||
    process.argv[1].endsWith("/index.ts"));

if (isDirectRun) {
  createKernboxServer()
    .then((handle) => {
      console.log(
        `[kernbox] listening on http://${handle.config.host}:${handle.port} (data=${handle.config.dataDir}, oidc=${handle.auth.isOidcEnabled}, localAuth=${handle.auth.isLocalAuthEnabled}, devAuth=${handle.auth.isDevAuthEnabled})`
      );
      const shutdown = async (sig: string) => {
        console.log(`[kernbox] received ${sig}, syncing & shutting down VMs cleanly...`);
        await handle.close();
        process.exit(0);
      };
      process.on("SIGTERM", () => void shutdown("SIGTERM"));
      process.on("SIGINT", () => void shutdown("SIGINT"));
    })
    .catch((err) => {
      console.error("[kernbox] fatal startup error:", err);
      process.exit(1);
    });
}
