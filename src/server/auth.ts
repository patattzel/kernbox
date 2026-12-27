import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { NextFunction, Request, Response, Router } from "express";
import express from "express";
import { createRemoteJWKSet, jwtVerify, SignJWT } from "jose";
import type { AppConfig, OidcConfig } from "./config.js";
import { LocalAuthError, LocalUserStore, localUserToAuthUser } from "./local-auth.js";
import { buildWwwAuthenticateHeader, type McpOAuthService, OAUTH_ACCESS_TOKEN_PREFIX } from "./mcp-oauth.js";
import type { ApiTokenStore } from "./tokens.js";
import type { AuthUser, TokenScope, UserRole } from "./types.js";

const SESSION_COOKIE = "kernbox_session";
const HOST_SESSION_COOKIE = "__Host-kernbox_session";
const OIDC_TX_COOKIE = "kernbox_oidc_tx";
const HOST_OIDC_TX_COOKIE = "__Host-kernbox_oidc_tx";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days
const OIDC_TX_TTL_SECONDS = 60 * 10; // 10 minutes

const SCOPE_RANK: Record<TokenScope, number> = {
  read: 1,
  exec: 2,
  full: 3
};

/**
 * Validates that a redirect target is a strictly relative path on the same origin
 * (starts with single `/`, no `//`, no `\`, no control characters).
 */
export function isSafeRelativeRedirect(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) return null;
  if (/[\r\n\0\\]/.test(trimmed)) return null;
  return trimmed;
}

interface OidcDiscoveryDoc {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
  end_session_endpoint?: string;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthUser;
  authKind?: "session" | "token";
  tokenScope?: TokenScope;
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function base64Url(buf: Buffer): string {
  return buf.toString("base64url");
}

function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = base64Url(crypto.randomBytes(32));
  const challenge = base64Url(crypto.createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

export class AuthService {
  private readonly config: AppConfig;
  private readonly tokens: ApiTokenStore | null;
  readonly localUsers: LocalUserStore;
  private mcpOAuth: McpOAuthService | null = null;
  private discoveryCache: OidcDiscoveryDoc | null = null;
  private jwksCache: ReturnType<typeof createRemoteJWKSet> | null = null;

  constructor(config: AppConfig, tokens?: ApiTokenStore, localUsers?: LocalUserStore, mcpOAuth?: McpOAuthService) {
    this.config = config;
    this.tokens = tokens ?? null;
    this.localUsers = localUsers ?? new LocalUserStore(config.dataDir);
    this.mcpOAuth = mcpOAuth ?? null;
  }

  setMcpOAuth(service: McpOAuthService): void {
    this.mcpOAuth = service;
  }

  get isOidcEnabled(): boolean {
    return this.config.oidc !== null;
  }

  get isLocalAuthEnabled(): boolean {
    return this.config.localAuth.enabled;
  }

  get isLocalSignupEnabled(): boolean {
    return this.config.localAuth.enabled && this.config.localAuth.allowSignup;
  }

  get isDevAuthEnabled(): boolean {
    return this.config.allowDevAuth;
  }

  get providerName(): string {
    return this.config.oidc?.providerName || (this.isLocalAuthEnabled ? "Local Account" : "Local Dev");
  }

  private get isHttpsOrigin(): boolean {
    return this.config.appOrigin.startsWith("https://");
  }

  /**
   * On HTTPS origins, uses `__Host-` prefix (Path=/, Secure, no Domain) to prevent
   * cookie tossing / session fixation from sibling or child alias subdomains.
   */
  get sessionCookieName(): string {
    return this.isHttpsOrigin ? HOST_SESSION_COOKIE : SESSION_COOKIE;
  }

  get oidcTxCookieName(): string {
    return this.isHttpsOrigin ? HOST_OIDC_TX_COOKIE : OIDC_TX_COOKIE;
  }

  private cookieAttrs(maxAgeSeconds: number, path = "/"): string {
    const parts = [
      `Path=${path}`,
      `Max-Age=${maxAgeSeconds}`,
      "HttpOnly",
      "SameSite=Lax"
    ];
    if (this.isHttpsOrigin) {
      parts.push("Secure");
    }
    return parts.join("; ");
  }

  async signSession(user: AuthUser): Promise<string> {
    return new SignJWT({
      username: user.username,
      name: user.name,
      email: user.email,
      authMode: user.authMode,
      ...(user.role ? { role: user.role } : {})
    })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(user.id)
      .setIssuedAt()
      .setExpirationTime(`${SESSION_TTL_SECONDS}s`)
      .sign(this.config.sessionSecret);
  }

  async verifySessionToken(token: string): Promise<AuthUser | null> {
    try {
      const { payload } = await jwtVerify(token, this.config.sessionSecret, {
        algorithms: ["HS256"]
      });
      if (!payload.sub || typeof payload.username !== "string") return null;
      const authMode: AuthUser["authMode"] =
        payload.authMode === "oidc" ? "oidc" : payload.authMode === "local" ? "local" : "dev";
      const role: UserRole | undefined =
        payload.role === "admin" ? "admin" : payload.role === "user" ? "user" : undefined;
      return {
        id: payload.sub,
        username: payload.username,
        name: typeof payload.name === "string" ? payload.name : payload.username,
        email: typeof payload.email === "string" ? payload.email : undefined,
        authMode,
        ...(role ? { role } : {})
      };
    } catch {
      return null;
    }
  }

  async authenticateRequestContext(
    req: IncomingMessage,
    opts?: { allowMcpOAuth?: boolean }
  ): Promise<{ user: AuthUser; authKind: "session" | "token"; tokenScope?: TokenScope } | null> {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith("Bearer ")) {
      const rawToken = authHeader.slice("Bearer ".length).trim();
      if (rawToken.startsWith(OAUTH_ACCESS_TOKEN_PREFIX) && this.mcpOAuth && opts?.allowMcpOAuth) {
        const verifiedOAuth = await this.mcpOAuth.verifyAccessToken(rawToken, this.mcpOAuth.resourceUrl);
        if (verifiedOAuth) {
          return {
            user: verifiedOAuth.user,
            authKind: "token",
            tokenScope: verifiedOAuth.scope
          };
        }
        return null;
      }
      if (this.tokens) {
        const verified = this.tokens.verifyBearer(rawToken);
        if (verified) {
          return {
            user: verified.user,
            authKind: "token",
            tokenScope: verified.scope
          };
        }
      }
      // Explicit invalid Bearer header must not silently fall back to session cookie
      return null;
    }

    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[this.sessionCookieName];
    if (!token) return null;
    const user = await this.verifySessionToken(token);
    if (!user) return null;
    return { user, authKind: "session" };
  }

  async authenticateRequest(req: IncomingMessage): Promise<AuthUser | null> {
    const ctx = await this.authenticateRequestContext(req);
    return ctx?.user ?? null;
  }

  requireAuth = async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    const ctx = await this.authenticateRequestContext(req);
    if (!ctx) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }
    req.user = ctx.user;
    req.authKind = ctx.authKind;
    req.tokenScope = ctx.tokenScope;
    next();
  };

  /**
   * MCP-specific authentication middleware accepting Personal Access Tokens (`kbx_...`),
   * OAuth 2.1 MCP access tokens (`kbo_...`), or browser session cookies, and emitting
   * RFC 9728 `WWW-Authenticate` challenges on `401` so MCP 2026 clients auto-discover OAuth.
   */
  requireMcpAuth = async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    const ctx = await this.authenticateRequestContext(req, { allowMcpOAuth: true });
    if (!ctx) {
      const hasBearer = typeof req.headers.authorization === "string" && req.headers.authorization.startsWith("Bearer ");
      res.setHeader(
        "WWW-Authenticate",
        buildWwwAuthenticateHeader(this.config.appOrigin, {
          ...(hasBearer ? { error: "invalid_token" as const, errorDescription: "Invalid or expired Bearer token" } : {}),
          scope: "mcp:exec"
        })
      );
      res.status(401).json({ error: "Authentication required" });
      return;
    }
    req.user = ctx.user;
    req.authKind = ctx.authKind;
    req.tokenScope = ctx.tokenScope;
    next();
  };

  requireScope = (required: TokenScope | "session") => {
    return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
      if (req.authKind === "session") {
        next();
        return;
      }
      if (required === "session") {
        res.status(403).json({ error: "This endpoint requires an interactive browser session" });
        return;
      }
      const have = req.tokenScope ? SCOPE_RANK[req.tokenScope] : 0;
      if (have >= SCOPE_RANK[required]) {
        next();
        return;
      }
      res.status(403).json({ error: `API token scope '${req.tokenScope ?? "none"}' cannot perform '${required}' actions` });
    };
  };

  setSessionCookie(res: Response, token: string): void {
    res.append("Set-Cookie", `${this.sessionCookieName}=${encodeURIComponent(token)}; ${this.cookieAttrs(SESSION_TTL_SECONDS)}`);
  }

  clearSessionCookie(res: Response): void {
    res.append("Set-Cookie", `${this.sessionCookieName}=; ${this.cookieAttrs(0)}`);
    if (this.sessionCookieName !== SESSION_COOKIE) {
      res.append("Set-Cookie", `${SESSION_COOKIE}=; ${this.cookieAttrs(0)}`);
    }
  }

  private async getOidcDiscovery(oidc: OidcConfig): Promise<OidcDiscoveryDoc> {
    if (this.discoveryCache) return this.discoveryCache;

    if (oidc.authEndpoint && oidc.tokenEndpoint && oidc.keysEndpoint) {
      this.discoveryCache = {
        issuer: oidc.issuer,
        authorization_endpoint: oidc.authEndpoint,
        token_endpoint: oidc.tokenEndpoint,
        jwks_uri: oidc.keysEndpoint,
        userinfo_endpoint: oidc.profileEndpoint,
        end_session_endpoint: oidc.logoutEndpoint
      };
      return this.discoveryCache;
    }

    const url = oidc.discoveryUrl || `${oidc.issuer}/.well-known/openid-configuration`;
    const res = await fetch(url, { headers: { accept: "application/json" } });
    if (!res.ok) {
      throw new Error(`OIDC discovery failed (${res.status}) at ${url}`);
    }
    const doc = (await res.json()) as OidcDiscoveryDoc;
    if (!doc.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri) {
      throw new Error("OIDC discovery document missing required endpoints");
    }
    this.discoveryCache = {
      ...doc,
      issuer: doc.issuer || oidc.issuer
    };
    return this.discoveryCache;
  }

  private getJwks(jwksUri: string): ReturnType<typeof createRemoteJWKSet> {
    if (!this.jwksCache) {
      this.jwksCache = createRemoteJWKSet(new URL(jwksUri));
    }
    return this.jwksCache;
  }

  async canManageMcpClients(user: AuthUser): Promise<boolean> {
    if (user.authMode === "oidc") {
      return this.isOidcEnabled && this.config.mcpAdminSubjects.includes(user.id);
    }
    if (this.isLocalAuthEnabled && user.authMode === "local" && user.role === "admin") {
      return (await this.localUsers.getById(user.id))?.role === "admin";
    }
    return false;
  }

  createRouter(): Router {
    const router = express.Router();

    router.get("/status", async (req, res) => {
      const ctx = await this.authenticateRequestContext(req);
      const user = ctx?.user ?? null;
      const needsLocalSetup = this.isLocalAuthEnabled ? await this.localUsers.needsSetup() : false;
      res.json({
        authenticated: user !== null,
        canManageMcpClients: ctx?.authKind === "session" && await this.canManageMcpClients(ctx.user),
        user,
        oidcEnabled: this.isOidcEnabled,
        localAuthEnabled: this.isLocalAuthEnabled,
        localSignupEnabled: this.isLocalSignupEnabled,
        needsLocalSetup,
        devAuthEnabled: this.isDevAuthEnabled,
        providerName: this.providerName,
        defaultDevUser: this.isDevAuthEnabled ? this.config.defaultDevUser : undefined
      });
    });

    router.get("/login", async (req, res) => {
      const returnTo = isSafeRelativeRedirect(req.query.returnTo) ?? "/";
      if (!this.config.oidc) {
        const target = returnTo !== "/" ? `/?login=1&returnTo=${encodeURIComponent(returnTo)}` : "/?login=1";
        res.redirect(target);
        return;
      }
      try {
        const discovery = await this.getOidcDiscovery(this.config.oidc);
        const state = base64Url(crypto.randomBytes(24));
        const nonce = base64Url(crypto.randomBytes(24));
        const pkce = createPkcePair();

        const txToken = await new SignJWT({
          state,
          nonce,
          verifier: pkce.verifier,
          returnTo
        })
          .setProtectedHeader({ alg: "HS256" })
          .setIssuedAt()
          .setExpirationTime(`${OIDC_TX_TTL_SECONDS}s`)
          .sign(this.config.sessionSecret);

        // RFC 6265bis: __Host- cookies require Path=/; HTTP dev cookies stay scoped to /auth
        const txCookiePath = this.isHttpsOrigin ? "/" : "/auth";
        res.append("Set-Cookie", `${this.oidcTxCookieName}=${encodeURIComponent(txToken)}; ${this.cookieAttrs(OIDC_TX_TTL_SECONDS, txCookiePath)}`);

        const redirectUri = `${this.config.appOrigin}/auth/callback`;
        const authUrl = new URL(discovery.authorization_endpoint);
        authUrl.searchParams.set("response_type", "code");
        authUrl.searchParams.set("client_id", this.config.oidc.clientId);
        authUrl.searchParams.set("redirect_uri", redirectUri);
        authUrl.searchParams.set("scope", this.config.oidc.scopes || "openid profile email");
        authUrl.searchParams.set("state", state);
        authUrl.searchParams.set("nonce", nonce);
        authUrl.searchParams.set("code_challenge", pkce.challenge);
        authUrl.searchParams.set("code_challenge_method", "S256");

        res.redirect(authUrl.toString());
      } catch (err) {
        console.error("[auth] OIDC login init failed:", err);
        res.status(502).send("Failed to start OIDC login flow. Check OIDC configuration.");
      }
    });

    router.get("/callback", async (req, res) => {
      if (!this.config.oidc) {
        res.status(400).send("OIDC is not configured");
        return;
      }
      const code = typeof req.query.code === "string" ? req.query.code : "";
      const state = typeof req.query.state === "string" ? req.query.state : "";
      const errorParam = typeof req.query.error === "string" ? req.query.error : "";

      if (errorParam) {
        res.status(403).send(`OIDC login rejected: ${errorParam}`);
        return;
      }
      if (!code || !state) {
        res.status(400).send("Missing OIDC code or state");
        return;
      }

      const cookies = parseCookies(req.headers.cookie);
      const txToken = cookies[this.oidcTxCookieName];
      const txCookiePath = this.isHttpsOrigin ? "/" : "/auth";
      res.append("Set-Cookie", `${this.oidcTxCookieName}=; ${this.cookieAttrs(0, txCookiePath)}`);

      if (!txToken) {
        res.status(400).send("Missing OIDC transaction cookie");
        return;
      }

      try {
        const { payload: tx } = await jwtVerify(txToken, this.config.sessionSecret, { algorithms: ["HS256"] });
        if (tx.state !== state || typeof tx.verifier !== "string" || typeof tx.nonce !== "string") {
          res.status(400).send("OIDC state mismatch");
          return;
        }
        const returnTo = isSafeRelativeRedirect(tx.returnTo) ?? "/";

        const discovery = await this.getOidcDiscovery(this.config.oidc);
        const redirectUri = `${this.config.appOrigin}/auth/callback`;

        const tokenBody = new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          code_verifier: tx.verifier
        });

        const tokenHeaders: Record<string, string> = {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json"
        };

        const authMethod =
          this.config.oidc.clientAuthMethod ?? (this.config.oidc.clientSecret ? "client_secret_post" : "none");
        if (authMethod === "client_secret_basic") {
          const basic = Buffer.from(
            `${encodeURIComponent(this.config.oidc.clientId)}:${encodeURIComponent(this.config.oidc.clientSecret)}`,
            "utf8"
          ).toString("base64");
          tokenHeaders.authorization = `Basic ${basic}`;
        } else {
          tokenBody.set("client_id", this.config.oidc.clientId);
          if (authMethod === "client_secret_post" && this.config.oidc.clientSecret) {
            tokenBody.set("client_secret", this.config.oidc.clientSecret);
          }
        }

        const tokenRes = await fetch(discovery.token_endpoint, {
          method: "POST",
          headers: tokenHeaders,
          body: tokenBody.toString()
        });

        if (!tokenRes.ok) {
          const text = await tokenRes.text();
          throw new Error(`Token exchange failed (${tokenRes.status}): ${text.slice(0, 200)}`);
        }

        const tokens = (await tokenRes.json()) as {
          id_token?: string;
          access_token?: string;
        };

        if (!tokens.id_token) {
          throw new Error("Token response missing id_token");
        }

        const jwks = this.getJwks(discovery.jwks_uri);
        const { payload: idClaims } = await jwtVerify(tokens.id_token, jwks, {
          issuer: discovery.issuer,
          audience: this.config.oidc.clientId
        });

        if (idClaims.nonce !== tx.nonce) {
          throw new Error("OIDC nonce mismatch");
        }

        let profile: Record<string, unknown> = { ...idClaims };
        const needsGroups = Boolean(this.config.oidc.allowedGroups?.length);
        const groupsClaimName = this.config.oidc.groupsClaim || "groups";
        const needsUserinfo =
          !profile.preferred_username ||
          !profile.name ||
          (needsGroups && profile[groupsClaimName] === undefined);

        if (tokens.access_token && discovery.userinfo_endpoint && needsUserinfo) {
          try {
            const uiRes = await fetch(discovery.userinfo_endpoint, {
              headers: {
                authorization: `Bearer ${tokens.access_token}`,
                accept: "application/json"
              }
            });
            if (uiRes.ok) {
              const uiJson = (await uiRes.json()) as Record<string, unknown>;
              profile = { ...profile, ...uiJson };
            }
          } catch {
            // fallback to id_token claims
          }
        }

        if (this.config.oidc.allowedGroups && this.config.oidc.allowedGroups.length > 0) {
          const rawGroups = profile[groupsClaimName];
          const userGroups: string[] = Array.isArray(rawGroups)
            ? rawGroups.filter((g): g is string => typeof g === "string")
            : typeof rawGroups === "string"
              ? rawGroups.split(/[\s,]+/).filter(Boolean)
              : [];
          const allowedSet = new Set(this.config.oidc.allowedGroups);
          if (!userGroups.some((g) => allowedSet.has(g))) {
            res.status(403).send("Your account is not in an allowed OIDC group for Kernbox.");
            return;
          }
        }

        const sub = typeof profile.sub === "string" && profile.sub ? profile.sub : "";
        if (!sub) {
          throw new Error("OIDC claims missing sub");
        }
        const customUsername =
          this.config.oidc.usernameClaim && typeof profile[this.config.oidc.usernameClaim] === "string"
            ? String(profile[this.config.oidc.usernameClaim]).trim()
            : "";
        const username =
          customUsername ||
          (typeof profile.preferred_username === "string" && profile.preferred_username) ||
          (typeof profile.email === "string" && profile.email.split("@")[0]) ||
          sub;
        const name = (typeof profile.name === "string" && profile.name) || username;
        const email = typeof profile.email === "string" ? profile.email : undefined;

        const user: AuthUser = {
          id: sub,
          username,
          name,
          email,
          authMode: "oidc"
        };

        const sessionToken = await this.signSession(user);
        this.setSessionCookie(res, sessionToken);
        res.redirect(returnTo);
      } catch (err) {
        console.error("[auth] OIDC callback error:", err);
        res.status(401).send("OIDC authentication failed. Please try logging in again.");
      }
    });

    // Built-in Local Account Authentication (for standalone Docker / self-hosting without OIDC)
    router.post("/local/setup", async (req, res) => {
      if (!this.isLocalAuthEnabled) {
        res.status(403).json({ error: "Local account authentication is disabled" });
        return;
      }
      try {
        if (!(await this.localUsers.needsSetup())) {
          res.status(409).json({ error: "Initial admin account has already been configured" });
          return;
        }
        const summary = await this.localUsers.createUser({
          username: req.body?.username,
          password: req.body?.password,
          displayName: req.body?.name,
          email: req.body?.email,
          role: "admin"
        });
        const rec = await this.localUsers.getById(summary.id);
        const user = rec ? localUserToAuthUser(rec) : { id: summary.id, username: summary.username, name: summary.displayName, email: summary.email, authMode: "local" as const, role: "admin" as const };
        const sessionToken = await this.signSession(user);
        this.setSessionCookie(res, sessionToken);
        res.status(201).json({ user });
      } catch (err) {
        const status = err instanceof LocalAuthError ? err.statusCode : 400;
        res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    router.post("/local/login", async (req, res) => {
      if (!this.isLocalAuthEnabled) {
        res.status(403).json({ error: "Local account authentication is disabled" });
        return;
      }
      try {
        const ip = req.ip || req.socket.remoteAddress || "unknown";
        const user = await this.localUsers.verifyLogin(req.body?.username, req.body?.password, ip);
        const sessionToken = await this.signSession(user);
        this.setSessionCookie(res, sessionToken);
        res.json({ user });
      } catch (err) {
        const status = err instanceof LocalAuthError ? err.statusCode : 401;
        res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    router.post("/local/register", async (req, res) => {
      if (!this.isLocalSignupEnabled) {
        res.status(403).json({ error: "Self-service local account registration is disabled" });
        return;
      }
      try {
        const summary = await this.localUsers.createUser({
          username: req.body?.username,
          password: req.body?.password,
          displayName: req.body?.name,
          email: req.body?.email
        });
        const rec = await this.localUsers.getById(summary.id);
        const user = rec ? localUserToAuthUser(rec) : { id: summary.id, username: summary.username, name: summary.displayName, email: summary.email, authMode: "local" as const, role: summary.role };
        const sessionToken = await this.signSession(user);
        this.setSessionCookie(res, sessionToken);
        res.status(201).json({ user });
      } catch (err) {
        const status = err instanceof LocalAuthError ? err.statusCode : 400;
        res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    router.post("/local/password", this.requireAuth, this.requireScope("session"), async (req: AuthenticatedRequest, res) => {
      if (!this.isLocalAuthEnabled || req.user?.authMode !== "local") {
        res.status(403).json({ error: "Password changes are only available for local accounts" });
        return;
      }
      try {
        await this.localUsers.changePassword(req.user.id, req.body?.currentPassword, req.body?.newPassword);
        res.json({ ok: true });
      } catch (err) {
        const status = err instanceof LocalAuthError ? err.statusCode : 400;
        res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    router.get("/local/users", this.requireAuth, this.requireScope("session"), async (req: AuthenticatedRequest, res) => {
      if (!this.isLocalAuthEnabled || req.user?.authMode !== "local" || req.user?.role !== "admin") {
        res.status(403).json({ error: "Admin local session required" });
        return;
      }
      res.json({ users: await this.localUsers.listUsers() });
    });

    router.post("/local/users", this.requireAuth, this.requireScope("session"), async (req: AuthenticatedRequest, res) => {
      if (!this.isLocalAuthEnabled || req.user?.authMode !== "local" || req.user?.role !== "admin") {
        res.status(403).json({ error: "Admin local session required" });
        return;
      }
      try {
        const role: UserRole = req.body?.role === "admin" ? "admin" : "user";
        const user = await this.localUsers.createUser({
          username: req.body?.username,
          password: req.body?.password,
          displayName: req.body?.name,
          email: req.body?.email,
          role
        });
        res.status(201).json({ user });
      } catch (err) {
        const status = err instanceof LocalAuthError ? err.statusCode : 400;
        res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    router.delete("/local/users/:username", this.requireAuth, this.requireScope("session"), async (req: AuthenticatedRequest, res) => {
      if (!this.isLocalAuthEnabled || req.user?.authMode !== "local" || req.user?.role !== "admin") {
        res.status(403).json({ error: "Admin local session required" });
        return;
      }
      try {
        const deleted = await this.localUsers.deleteUser(String(req.params.username || ""), req.user.id);
        if (!deleted) {
          res.status(404).json({ error: "User not found" });
          return;
        }
        res.json({ ok: true });
      } catch (err) {
        const status = err instanceof LocalAuthError ? err.statusCode : 400;
        res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    router.post("/dev-login", async (req, res) => {
      if (!this.config.allowDevAuth) {
        res.status(403).json({ error: "Local dev login is disabled" });
        return;
      }
      const rawUsername = typeof req.body?.username === "string" ? req.body.username.trim() : this.config.defaultDevUser;
      const username = rawUsername.toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 32);
      if (!username || username.length < 2) {
        res.status(400).json({ error: "Username must be at least 2 alphanumeric characters" });
        return;
      }
      const displayName = typeof req.body?.name === "string" && req.body.name.trim() ? req.body.name.trim().slice(0, 64) : username;
      const user: AuthUser = {
        id: `dev:${username}`,
        username,
        name: displayName,
        email: `${username}@local.dev`,
        authMode: "dev"
      };
      const sessionToken = await this.signSession(user);
      this.setSessionCookie(res, sessionToken);
      res.json({ user });
    });

    router.post("/logout", async (req, res) => {
      const currentUser = await this.authenticateRequest(req);
      this.clearSessionCookie(res);
      let logoutUrl: string | null = null;
      if (this.config.oidc && currentUser?.authMode === "oidc") {
        try {
          const discovery = await this.getOidcDiscovery(this.config.oidc);
          if (discovery.end_session_endpoint) {
            const u = new URL(discovery.end_session_endpoint);
            u.searchParams.set("post_logout_redirect_uri", `${this.config.appOrigin}/`);
            logoutUrl = u.toString();
          }
        } catch {
          // ignore
        }
      }
      res.json({ ok: true, logoutUrl });
    });

    return router;
  }
}
