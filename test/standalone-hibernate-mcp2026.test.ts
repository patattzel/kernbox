import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createKernboxServer, type KernboxServerHandle } from "../src/server/index.js";
import { STARTER_BLUEPRINT_PRESETS } from "../src/server/templates.js";

class CookieClient {
  private cookies = new Map<string, string>();
  constructor(private readonly baseUrl: string) {}

  cookieHeader(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  private captureCookies(res: Response): void {
    const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    for (const raw of setCookies) {
      const pair = raw.split(";")[0];
      const idx = pair.indexOf("=");
      if (idx <= 0) continue;
      const name = pair.slice(0, idx).trim();
      const value = pair.slice(idx + 1).trim();
      if (!value) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  async fetch(pathname: string, init?: RequestInit): Promise<Response> {
    const headers = new Headers(init?.headers ?? {});
    const cookie = this.cookieHeader();
    if (cookie) headers.set("cookie", cookie);
    if (init?.body && typeof init.body === "string" && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    const res = await fetch(`${this.baseUrl}${pathname}`, {
      ...init,
      headers,
      redirect: init?.redirect ?? "manual"
    });
    this.captureCookies(res);
    return res;
  }

  async json<T = Record<string, unknown>>(pathname: string, init?: RequestInit): Promise<{ status: number; data: T; headers: Headers }> {
    const res = await this.fetch(pathname, init);
    const text = await res.text();
    let data: unknown = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
    }
    return { status: res.status, data: data as T, headers: res.headers };
  }
}

describe("Standalone Docker packaging, Local Auth, Generic OIDC & Cloudron compatibility", () => {
  it("preserves Cloudron packaging files alongside standalone Docker Compose assets", () => {
    const root = process.cwd();
    // Cloudron assets remain intact
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "CloudronManifest.json"), "utf8"));
    assert.equal(manifest.manifestVersion, 2);
    assert.equal(manifest.httpPort, 3000);
    assert.equal(manifest.healthCheckPath, "/health");
    assert.equal(manifest.multiDomain, true);

    const startSh = fs.readFileSync(path.join(root, "start.sh"), "utf8");
    assert.match(startSh, /LOCAL_AUTH_ENABLED="\$\{LOCAL_AUTH_ENABLED:-false\}"/, "Cloudron must default LOCAL_AUTH_ENABLED=false");
    assert.match(startSh, /DEFAULT_AUTO_HIBERNATE=false/);
    assert.match(startSh, /WAKE_TIMEOUT_MS=30000/);

    // Standalone Docker files exist and are properly hardened
    const standaloneDf = fs.readFileSync(path.join(root, "Dockerfile.standalone"), "utf8");
    assert.match(standaloneDf, /node:24\.22\.3-bookworm-slim/);
    assert.match(standaloneDf, /e2fsprogs/);
    assert.match(standaloneDf, /USER node/);
    assert.match(standaloneDf, /LOCAL_AUTH_ENABLED="?true"?/);
    assert.match(standaloneDf, /HEALTHCHECK/);
    assert.ok(standaloneDf.includes('CMD ["node", "/app/bin/kernbox.mjs", "start"]'));

    const compose = fs.readFileSync(path.join(root, "docker-compose.yml"), "utf8");
    assert.ok(compose.includes('${KERNBOX_BIND:-127.0.0.1}:${KERNBOX_PORT:-3000}:3000'));
    assert.match(compose, /Dockerfile\.standalone/);
    assert.match(compose, /no-new-privileges:true/);
    assert.match(compose, /\/data/);

    assert.ok(fs.existsSync(path.join(root, ".env.standalone.example")));
  });

  it("supports Local Auth first-run setup, scrypt login, rate limiting, password change, admin user CRUD, and signup toggle", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-localauth-"));
    let handle: KernboxServerHandle | null = null;
    try {
      handle = await createKernboxServer({
        port: 0,
        dataDir: tmpDir,
        distroCacheDir: path.join(tmpDir, "cache"),
        allowDevAuth: false,
        oidc: null,
        localAuth: {
          enabled: true,
          allowSignup: false,
          extraUsers: []
        },
        idleTimeoutMs: 0
      });
      const baseUrl = `http://127.0.0.1:${handle.port}`;
      const admin = new CookieClient(baseUrl);

      // 1. Initial status shows first-run setup required
      const status0 = await admin.json<{
        authenticated: boolean;
        localAuthEnabled: boolean;
        needsLocalSetup: boolean;
        localSignupEnabled: boolean;
        oidcEnabled: boolean;
        devAuthEnabled: boolean;
      }>("/auth/status");
      assert.equal(status0.status, 200);
      assert.equal(status0.data.authenticated, false);
      assert.equal(status0.data.localAuthEnabled, true);
      assert.equal(status0.data.needsLocalSetup, true);
      assert.equal(status0.data.localSignupEnabled, false);
      assert.equal(status0.data.oidcEnabled, false);
      assert.equal(status0.data.devAuthEnabled, false);

      // 2. Rejects short password during first-run setup
      const badSetup = await admin.json("/auth/local/setup", {
        method: "POST",
        body: JSON.stringify({ username: "admin", password: "short" })
      });
      assert.equal(badSetup.status, 400);

      // 3. Complete first-run setup -> authenticated admin session
      const setupRes = await admin.json<{ user: { id: string; username: string; authMode: string; role: string } }>("/auth/local/setup", {
        method: "POST",
        body: JSON.stringify({ username: "admin", password: "StrongPassword123!", displayName: "Site Admin" })
      });
      assert.equal(setupRes.status, 201);
      assert.equal(setupRes.data.user.id, "local:admin");
      assert.equal(setupRes.data.user.authMode, "local");
      assert.equal(setupRes.data.user.role, "admin");

      // Second setup attempt must be rejected with 409 Conflict
      const secondSetup = await new CookieClient(baseUrl).json("/auth/local/setup", {
        method: "POST",
        body: JSON.stringify({ username: "hacker", password: "StrongPassword123!" })
      });
      assert.equal(secondSetup.status, 409);

      // Self-signup disabled -> 403
      const signupBlocked = await new CookieClient(baseUrl).json("/auth/local/register", {
        method: "POST",
        body: JSON.stringify({ username: "eve", password: "StrongPassword123!" })
      });
      assert.equal(signupBlocked.status, 403);

      // 4. Admin creates regular user `alice` and lists users
      const createAlice = await admin.json<{ user: { id: string; username: string; role: string } }>("/auth/local/users", {
        method: "POST",
        body: JSON.stringify({ username: "alice", password: "AlicePassword123!", displayName: "Alice", role: "user" })
      });
      assert.equal(createAlice.status, 201);
      assert.equal(createAlice.data.user.id, "local:alice");
      assert.equal(createAlice.data.user.role, "user");

      const listUsers = await admin.json<{ users: Array<{ username: string }> }>("/auth/local/users");
      assert.equal(listUsers.status, 200);
      assert.equal(listUsers.data.users.length, 2);

      // 5. Alice logs in, cannot access admin user management, can change her own password
      const alice = new CookieClient(baseUrl);
      const wrongLogin = await alice.json("/auth/local/login", {
        method: "POST",
        body: JSON.stringify({ username: "alice", password: "WrongPassword!" })
      });
      assert.equal(wrongLogin.status, 401);

      const okLogin = await alice.json<{ user: { id: string; role: string } }>("/auth/local/login", {
        method: "POST",
        body: JSON.stringify({ username: "alice", password: "AlicePassword123!" })
      });
      assert.equal(okLogin.status, 200);
      assert.equal(okLogin.data.user.id, "local:alice");

      const aliceAdminAttempt = await alice.json("/auth/local/users");
      assert.equal(aliceAdminAttempt.status, 403);

      const pwChange = await alice.json("/auth/local/password", {
        method: "POST",
        body: JSON.stringify({ currentPassword: "AlicePassword123!", newPassword: "AliceNewPassword456!" })
      });
      assert.equal(pwChange.status, 200);

      // Old password now rejected; new password accepted
      const oldPwLogin = await new CookieClient(baseUrl).json("/auth/local/login", {
        method: "POST",
        body: JSON.stringify({ username: "alice", password: "AlicePassword123!" })
      });
      assert.equal(oldPwLogin.status, 401);

      const newPwLogin = await new CookieClient(baseUrl).json("/auth/local/login", {
        method: "POST",
        body: JSON.stringify({ username: "alice", password: "AliceNewPassword456!" })
      });
      assert.equal(newPwLogin.status, 200);

      // 6. Rate limiting triggers 429 after repeated failed attempts on a target user
      const brute = new CookieClient(baseUrl);
      let got429 = false;
      for (let i = 0; i < 12; i++) {
        const r = await brute.json("/auth/local/login", {
          method: "POST",
          body: JSON.stringify({ username: "ratelimited", password: `wrong-pass-${i}` })
        });
        if (r.status === 429) {
          got429 = true;
          break;
        }
      }
      assert.equal(got429, true, "Expected brute-force login attempts to return 429");

      // 7. Admin deletes alice
      const delAlice = await admin.json("/auth/local/users/alice", { method: "DELETE" });
      assert.equal(delAlice.status, 200);
    } finally {
      await handle?.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports Generic OIDC with client_secret_basic, custom usernameClaim, and allowedGroups enforcement", async () => {
    // Spin up a minimal mock OIDC provider
    let lastTokenAuthHeader = "";
    let mockUserGroups: string[] = ["developers"];
    let mockPreferredUser = "jdoe-custom";
    let expectedNonce = "";

    const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
    const kid = "mock-oidc-key-1";

    const idpServer = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (url.pathname === "/jwks") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ keys: [{ ...jwk, kid, alg: "RS256", use: "sig" }] }));
        return;
      }
      if (url.pathname === "/token" && req.method === "POST") {
        lastTokenAuthHeader = String(req.headers.authorization || "");
        // Consume body
        for await (const _ of req) {
          // drain
        }
        const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid })).toString("base64url");
        const now = Math.floor(Date.now() / 1000);
        const payload = Buffer.from(
          JSON.stringify({
            iss: idpOrigin,
            aud: "kernbox-generic-client",
            sub: "oidc-sub-42",
            nonce: expectedNonce,
            custom_login: mockPreferredUser,
            name: "Jane Doe",
            email: "jane@example.test",
            groups: mockUserGroups,
            iat: now,
            exp: now + 300
          })
        ).toString("base64url");
        const signer = crypto.createSign("RSA-SHA256");
        signer.update(`${header}.${payload}`);
        const sig = signer.sign(privateKey).toString("base64url");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: "mock-access", id_token: `${header}.${payload}.${sig}`, token_type: "Bearer" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => idpServer.listen(0, "127.0.0.1", () => resolve()));
    const idpAddr = idpServer.address() as { port: number };
    const idpOrigin = `http://127.0.0.1:${idpAddr.port}`;

    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-oidc-"));
    let handle: KernboxServerHandle | null = null;
    try {
      handle = await createKernboxServer({
        port: 0,
        dataDir: tmpDir,
        distroCacheDir: path.join(tmpDir, "cache"),
        allowDevAuth: false,
        localAuth: { enabled: false, allowSignup: false, extraUsers: [] },
        oidc: {
          issuer: idpOrigin,
          clientId: "kernbox-generic-client",
          clientSecret: "super-secret-basic",
          providerName: "Authentik",
          scopes: "openid profile email groups",
          clientAuthMethod: "client_secret_basic",
          usernameClaim: "custom_login",
          groupsClaim: "groups",
          allowedGroups: ["developers"],
          authEndpoint: `${idpOrigin}/authorize`,
          tokenEndpoint: `${idpOrigin}/token`,
          keysEndpoint: `${idpOrigin}/jwks`
        },
        idleTimeoutMs: 0
      });

      const baseUrl = `http://127.0.0.1:${handle.port}`;
      const client = new CookieClient(baseUrl);

      // Start login -> captures PKCE/state cookie and redirect URL
      const loginRes = await client.fetch("/auth/login");
      assert.equal(loginRes.status, 302);
      const authRedirect = new URL(loginRes.headers.get("location")!);
      assert.equal(authRedirect.searchParams.get("scope"), "openid profile email groups");
      const stateParam = authRedirect.searchParams.get("state")!;
      expectedNonce = authRedirect.searchParams.get("nonce") || "";
      assert.ok(stateParam);

      // Complete callback as member of allowed group "developers"
      const cbOk = await client.fetch(`/auth/callback?code=mock-code-1&state=${encodeURIComponent(stateParam)}`);
      assert.equal(cbOk.status, 302);
      const expectedBasic = `Basic ${Buffer.from("kernbox-generic-client:super-secret-basic").toString("base64")}`;
      assert.equal(lastTokenAuthHeader, expectedBasic, "OIDC client_secret_basic must send HTTP Basic auth header");

      const status = await client.json<{ authenticated: boolean; user: { username: string; authMode: string } }>("/auth/status");
      assert.equal(status.data.authenticated, true);
      assert.equal(status.data.user.username, "jdoe-custom");
      assert.equal(status.data.user.authMode, "oidc");

      // Now test user NOT in allowedGroups -> 403
      mockUserGroups = ["guests"];
      const client2 = new CookieClient(baseUrl);
      const loginRes2 = await client2.fetch("/auth/login");
      const authRedirect2 = new URL(loginRes2.headers.get("location")!);
      const state2 = authRedirect2.searchParams.get("state")!;
      expectedNonce = authRedirect2.searchParams.get("nonce") || "";
      const cbDenied = await client2.fetch(`/auth/callback?code=mock-code-2&state=${encodeURIComponent(state2)}`);
      assert.equal(cbDenied.status, 403);
    } finally {
      await handle?.close();
      await new Promise<void>((resolve) => idpServer.close(() => resolve()));
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Auto-Hibernate (Scale-to-Zero), Wake-on-Request & MCP 2026 (OAuth 2.1, Tasks, Elicitation, Resources, Prompts)", () => {
  let tmpDir: string;
  let handle: KernboxServerHandle;
  let baseUrl: string;

  before(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-v19-"));
    const sharedCache = path.join(process.cwd(), ".kernbox-dev-data", "distro-cache");
    const distroCacheDir = fs.existsSync(sharedCache) ? sharedCache : path.join(tmpDir, "cache");
    handle = await createKernboxServer({
      port: 0,
      dataDir: tmpDir,
      distroCacheDir,
      allowDevAuth: true,
      allowedCustomDomains: ["*.hib.local.test"],
      allowPublicDomainRoutes: true,
      maxInstancesPerUser: 6,
      maxRunningPerUser: 3,
      defaultMemoryMiB: 128,
      minMemoryMiB: 64,
      maxMemoryMiB: 512,
      idleTimeoutMs: 0,
      wakeTimeoutMs: 25_000,
      publicWakeRateLimitPerMin: 20
    });
    baseUrl = `http://127.0.0.1:${handle.port}`;
  });

  after(async () => {
    await handle.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it("includes Computer-Use Desktop preset and completes full OAuth 2.1 DCR + PKCE S256 + MCP 2026 (Tasks, Elicitation, Resources, Prompts)", async () => {
    // 0. Computer-Use Desktop preset is bundled
    const cuPreset = STARTER_BLUEPRINT_PRESETS.find((p) => p.id === "computer-use-desktop");
    assert.ok(cuPreset, "computer-use-desktop preset must be present");
    assert.equal(cuPreset.desktop, true);
    assert.equal(cuPreset.distro, "debian");

    // 1. Unauthenticated POST /mcp -> 401 with RFC 9728 WWW-Authenticate resource_metadata pointer
    const unauthMcp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2026-07-28" } })
    });
    assert.equal(unauthMcp.status, 401);
    const wwwAuth = unauthMcp.headers.get("www-authenticate") || "";
    assert.match(wwwAuth, /resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource(\/mcp)?"/);

    // 2. RFC 9728 Protected Resource Metadata & RFC 8414 Auth Server Metadata
    const prmRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
    assert.equal(prmRes.status, 200);
    const prm = (await prmRes.json()) as { resource: string; authorization_servers: string[]; scopes_supported: string[] };
    assert.match(prm.resource, /\/mcp$/);
    assert.equal(prm.authorization_servers.length, 1);

    const asRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
    assert.equal(asRes.status, 200);
    const asMeta = (await asRes.json()) as {
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
      revocation_endpoint: string;
      code_challenge_methods_supported: string[];
    };
    assert.deepEqual(asMeta.code_challenge_methods_supported, ["S256"]);

    // 3. RFC 7591 Dynamic Client Registration
    const regRes = await fetch(`${baseUrl}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Test MCP 2026 Client",
        redirect_uris: ["http://127.0.0.1:49999/cb"],
        grant_types: ["authorization_code", "refresh_token"],
        token_endpoint_auth_method: "none"
      })
    });
    assert.equal(regRes.status, 201);
    const regClient = (await regRes.json()) as { client_id: string };
    assert.ok(regClient.client_id.startsWith("kbx_client_"));

    // 4. Sign in Alice and run OAuth 2.1 Authorization Code + PKCE S256 consent flow
    const alice = new CookieClient(baseUrl);
    await alice.json("/auth/dev-login", { method: "POST", body: JSON.stringify({ username: "alice-mcp2026" }) });

    const codeVerifier = crypto.randomBytes(32).toString("base64url");
    const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
    const authQs = new URLSearchParams({
      response_type: "code",
      client_id: regClient.client_id,
      redirect_uri: "http://127.0.0.1:49999/cb",
      scope: "mcp:full",
      state: "xyz-state-123",
      code_challenge: codeChallenge,
      code_challenge_method: "S256"
    });
    const requestScope = (scope: string) => {
      const query = new URLSearchParams(authQs);
      query.set("scope", scope);
      return alice.fetch(`/oauth/authorize?${query}`);
    };
    const unknown = await requestScope("mcp:unknown");
    assert.equal(new URL(unknown.headers.get("location")!).searchParams.get("error"), "invalid_scope");
    for (const requested of ["mcp:read", "mcp:exec"]) {
      const page = await (await requestScope(requested)).text();
      assert.match(page, /option value="mcp:read"/);
      assert.equal(page.includes('option value="mcp:exec"'), requested === "mcp:exec");
      assert.doesNotMatch(page, /option value="mcp:full"/);
      const nonce = /name="nonce"\s+value="([^"]+)"/.exec(page)![1];
      const denied = await alice.fetch("/oauth/authorize", {
        method: "POST", body: new URLSearchParams({ nonce, decision: "approve", scope: "mcp:full" })
      });
      const callback = new URL(denied.headers.get("location")!);
      assert.equal(callback.searchParams.get("error"), "invalid_scope");
      assert.equal(callback.searchParams.get("state"), "xyz-state-123");
      assert.equal(callback.searchParams.has("code"), false);
    }
    const consentPage = await alice.fetch(`/oauth/authorize?${authQs.toString()}`);
    assert.equal(consentPage.status, 200);
    const html = await consentPage.text();
    const nonceMatch = /name="nonce"\s+value="([^"]+)"/.exec(html);
    assert.ok(nonceMatch, "Consent HTML must embed CSRF nonce");

    const approveBody = new URLSearchParams({
      nonce: nonceMatch[1],
      decision: "approve",
      scope: "mcp:full"
    });
    const approveRes = await alice.fetch("/oauth/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: approveBody.toString()
    });
    assert.equal(approveRes.status, 302);
    const cbUrl = new URL(approveRes.headers.get("location")!);
    assert.equal(cbUrl.searchParams.get("state"), "xyz-state-123");
    const authCode = cbUrl.searchParams.get("code")!;
    assert.ok(authCode);

    // Valid PKCE exchange -> issues kbo_ access token & kbr_ refresh token
    const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: regClient.client_id,
        redirect_uri: "http://127.0.0.1:49999/cb",
        code: authCode,
        code_verifier: codeVerifier
      }).toString()
    });
    assert.equal(tokenRes.status, 200);
    const tokens = (await tokenRes.json()) as { access_token: string; refresh_token: string; scope: string };
    assert.equal((await handle.mcpOAuth.getClient(regClient.client_id))?.pendingUntil, undefined);
    for (let i = 1; i <= 8; i++) {
      const response = await fetch(`${baseUrl}/oauth/register`, {
        method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `192.0.2.${i}` },
        body: JSON.stringify({ redirect_uris: ["https://client.example/cb"] })
      });
      assert.equal(response.status, i === 8 ? 429 : 201);
      if (i === 8) assert.equal(response.headers.get("retry-after"), "900");
    }
    assert.ok(tokens.access_token.startsWith("kbo_"));
    assert.ok(tokens.refresh_token.startsWith("kbr_"));

    // Replaying the same authorization code must fail (OAuth 2.1 single-use enforcement)
    const replayRes = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: regClient.client_id,
        redirect_uri: "http://127.0.0.1:49999/cb",
        code: authCode,
        code_verifier: codeVerifier
      }).toString()
    });
    assert.equal(replayRes.status, 400);

    // OAuth token MUST NOT be accepted on non-MCP REST routes like /api/secrets!
    const secretBlocked = await fetch(`${baseUrl}/api/secrets`, {
      headers: { authorization: `Bearer ${tokens.access_token}` }
    });
    assert.equal(secretBlocked.status, 401);

    // 5. MCP 2026 Protocol Negotiation + Sessions
    const mcpPost = async (
      bearer: string,
      method: string,
      params?: Record<string, unknown>,
      sessionId?: string
    ): Promise<{ status: number; headers: Headers; body: Record<string, unknown> }> => {
      const r = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bearer}`,
          "content-type": "application/json",
          ...(sessionId ? { "mcp-session-id": sessionId } : {})
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) })
      });
      const body = (await r.json()) as Record<string, unknown>;
      return { status: r.status, headers: r.headers, body };
    };

    // Negotiate 2026-07-28 with elicitation capability
    const init2026 = await mcpPost(tokens.access_token, "initialize", {
      protocolVersion: "2026-07-28",
      capabilities: { elicitation: {} }
    });
    assert.equal(init2026.status, 200);
    const sid2026 = init2026.headers.get("mcp-session-id") || "";
    assert.ok(sid2026.length >= 16, "initialize must return Mcp-Session-Id header");
    assert.equal(init2026.headers.get("mcp-protocol-version"), "2026-07-28");
    const initResult = init2026.body.result as { protocolVersion: string; capabilities: Record<string, unknown> };
    assert.equal(initResult.protocolVersion, "2026-07-28");
    assert.ok(initResult.capabilities.tasks);
    assert.ok(initResult.capabilities.resources);
    assert.ok(initResult.capabilities.prompts);

    // Backward-compatible 2025-03-26 negotiation
    const init2025 = await mcpPost(tokens.access_token, "initialize", { protocolVersion: "2025-03-26" });
    assert.equal((init2025.body.result as { protocolVersion: string }).protocolVersion, "2025-03-26");

    // 6. Create an instance via MCP, test Resources & Prompts, test Tasks, test Elicitation
    const createdInst = await mcpPost(
      tokens.access_token,
      "tools/call",
      {
        name: "kernbox_create_instance",
        arguments: { name: "mcp2026-box", distro: "alpine", autoHibernate: true, idleTimeoutMinutes: 15, wakeOnRequest: true, autoStart: false }
      },
      sid2026
    );
    const createdPayload = JSON.parse(
      ((createdInst.body.result as { content: Array<{ text: string }> }).content[0]).text
    ) as { instance: { id: string; autoHibernate: boolean; idleTimeoutMinutes: number; wakeOnRequest: boolean } };
    assert.equal(createdPayload.instance.autoHibernate, true);
    assert.equal(createdPayload.instance.idleTimeoutMinutes, 15);
    assert.equal(createdPayload.instance.wakeOnRequest, true);
    const boxId = createdPayload.instance.id;

    // Write a /work file so we can read it via MCP Resources
    await mcpPost(
      tokens.access_token,
      "tools/call",
      { name: "kernbox_write_file", arguments: { instanceId: boxId, path: "hello.txt", content: "HELLO_MCP_RESOURCE" } },
      sid2026
    );

    // MCP Resources
    const resList = await mcpPost(tokens.access_token, "resources/list", {}, sid2026);
    const uris = ((resList.body.result as { resources: Array<{ uri: string }> }).resources || []).map((r) => r.uri);
    assert.ok(uris.includes("kernbox://instances"));
    assert.ok(uris.includes(`kernbox://instances/${boxId}`));

    const resTemplates = await mcpPost(tokens.access_token, "resources/templates/list", {}, sid2026);
    assert.ok(((resTemplates.body.result as { resourceTemplates: unknown[] }).resourceTemplates || []).length >= 3);

    const readFileRes = await mcpPost(
      tokens.access_token,
      "resources/read",
      { uri: `kernbox://instances/${boxId}/work/hello.txt` },
      sid2026
    );
    const fileContents = (readFileRes.body.result as { contents: Array<{ text: string }> }).contents;
    assert.equal(fileContents[0].text, "HELLO_MCP_RESOURCE");

    // MCP Prompts
    const promptsList = await mcpPost(tokens.access_token, "prompts/list", {}, sid2026);
    const promptNames = ((promptsList.body.result as { prompts: Array<{ name: string }> }).prompts || []).map((p) => p.name);
    assert.ok(promptNames.includes("snapshot-and-experiment"));
    assert.ok(promptNames.includes("computer-use-workflow"));
    assert.ok(promptNames.includes("deploy-custom-domain"));

    const promptGet = await mcpPost(
      tokens.access_token,
      "prompts/get",
      { name: "computer-use-workflow", arguments: { instanceId: boxId, task: "Open terminal and check uptime" } },
      sid2026
    );
    const promptMsgs = (promptGet.body.result as { messages: Array<{ content: { text: string } }> }).messages;
    assert.match(promptMsgs[0].content.text, /kernbox_screenshot/);

    // MCP Tasks (`params.task` + `tasks/get` + `tasks/list` + `tasks/result`)
    const taskCall = await mcpPost(
      tokens.access_token,
      "tools/call",
      { name: "kernbox_list_instances", arguments: {}, task: { ttl: 60_000 } },
      sid2026
    );
    const taskObj = (taskCall.body.result as { task: { taskId: string; status: string } }).task;
    assert.ok(taskObj.taskId.startsWith("task_"));

    const taskResult = await mcpPost(tokens.access_token, "tasks/result", { taskId: taskObj.taskId }, sid2026);
    const taskResContent = (taskResult.body.result as { content: Array<{ text: string }> }).content;
    assert.match(taskResContent[0].text, /mcp2026-box/);

    const tasksList = await mcpPost(tokens.access_token, "tasks/list", {}, sid2026);
    assert.ok(((tasksList.body.result as { tasks: Array<{ taskId: string }> }).tasks || []).some((t) => t.taskId === taskObj.taskId));

    // User isolation on MCP Tasks: Bob cannot access Alice's task!
    const bob = new CookieClient(baseUrl);
    await bob.json("/auth/dev-login", { method: "POST", body: JSON.stringify({ username: "bob-mcp2026" }) });
    const bobTok = (await bob.json<{ token: string }>("/api/tokens", { method: "POST", body: JSON.stringify({ name: "bob", scope: "full" }) })).data.token;
    const bobTaskGet = await mcpPost(bobTok, "tasks/get", { taskId: taskObj.taskId });
    assert.ok(bobTaskGet.body.error, "Bob must not see Alice's MCP task");

    // MCP Elicitation: deleting instance on an elicitation-capable session requires confirm: true
    const delPrompt = await mcpPost(
      tokens.access_token,
      "tools/call",
      { name: "kernbox_delete_instance", arguments: { instanceId: boxId } },
      sid2026
    );
    const delResult = delPrompt.body.result as {
      inputRequired?: { kind: string; mode: string; message: string };
      content: Array<{ text: string }>;
    };
    assert.equal(delResult.inputRequired?.kind, "elicitation");
    assert.equal(delResult.inputRequired?.mode, "form");
    assert.match(delResult.inputRequired?.message || "", /delete/i);

    // Confirm deletion with confirm: true -> succeeds!
    const delConfirm = await mcpPost(
      tokens.access_token,
      "tools/call",
      { name: "kernbox_delete_instance", arguments: { instanceId: boxId, confirm: true } },
      sid2026
    );
    assert.ok(!(delConfirm.body.result as { isError?: boolean }).isError);

    // 7. Refresh token rotation & RFC 7009 Revocation
    const refreshRes = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: regClient.client_id,
        refresh_token: tokens.refresh_token
      }).toString()
    });
    assert.equal(refreshRes.status, 200);
    const rotated = (await refreshRes.json()) as { access_token: string; refresh_token: string };
    assert.notEqual(rotated.access_token, tokens.access_token);
    assert.notEqual(rotated.refresh_token, tokens.refresh_token);

    // Revoke rotated token -> subsequent /mcp fails with 401
    const revRes = await fetch(`${baseUrl}/oauth/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: rotated.access_token, client_id: regClient.client_id }).toString()
    });
    assert.equal(revRes.status, 200);

    const afterRevoke = await mcpPost(rotated.access_token, "tools/list");
    assert.equal(afterRevoke.status, 401);

    // Close MCP session via DELETE /mcp
    const closeSess = await fetch(`${baseUrl}/mcp`, { method: "DELETE", headers: { "mcp-session-id": sid2026 } });
    assert.equal(closeSess.status, 204);
  });

  it("hibernates a live Alpine VM to 0 running RAM and transparently wakes it on HTTP preview, concurrent custom-domain requests, and MCP exec while preserving live RAM state", async () => {
    const alice = new CookieClient(baseUrl);
    await alice.json("/auth/dev-login", { method: "POST", body: JSON.stringify({ username: "alice-hib" }) });
    const fullTok = (
      await alice.json<{ token: string }>("/api/tokens", { method: "POST", body: JSON.stringify({ name: "hib-tok", scope: "full" }) })
    ).data.token;

    // 1. Create and start a Server-Compute Alpine VM with autoHibernate & wakeOnRequest
    const createRes = await alice.json<{ instance: { id: string; status: string } }>("/api/instances", {
      method: "POST",
      body: JSON.stringify({
        name: "hib-srv",
        distro: "alpine",
        memoryMiB: 128,
        cpus: 1,
        autoHibernate: true,
        wakeOnRequest: true,
        autoStart: true
      })
    });
    assert.equal(createRes.status, 201);
    const vmId = createRes.data.instance.id;
    assert.equal(createRes.data.instance.status, "running");

    // 2. Write a RAM-only marker in /tmp and start a persistent Alpine nc -lk HTTP server on port 8123
    const startSrv = await alice.json<{ exitCode: number; stdout: string; stderr: string }>(`/api/instances/${vmId}/exec`, {
      method: "POST",
      body: JSON.stringify({
        shell: true,
        command: [
          "printf 'LIVE_RAM_STATE_42' > /tmp/ram-marker.txt",
          "cat > /tmp/hib-handler.sh <<'EOF'",
          "#!/bin/sh",
          "while IFS= read -r line; do line=$(printf '%s' \"$line\" | tr -d '\\r'); [ -z \"$line\" ] && break; done",
          "BODY='HIB_HTTP_OK_42'",
          "printf 'HTTP/1.1 200 OK\\r\\nContent-Type: text/plain\\r\\nContent-Length: %d\\r\\nConnection: close\\r\\n\\r\\n%s' \"${#BODY}\" \"$BODY\"",
          "EOF",
          "chmod +x /tmp/hib-handler.sh",
          "nohup nc -lk -p 8123 -e /tmp/hib-handler.sh </dev/null >/tmp/hib-srv.log 2>&1 &",
          "sleep 0.3",
          "wget -qO- http://127.0.0.1:8123/ping"
        ].join("\n")
      })
    });
    assert.equal(startSrv.status, 200);
    assert.equal(startSrv.data.exitCode, 0, startSrv.data.stderr);
    assert.equal(startSrv.data.stdout.trim(), "HIB_HTTP_OK_42");

    // Two shells must remain individually addressable after waking the VM.
    const tabIds: string[] = [];
    const titles = new Map<string, string>();
    for (let i = 0; i < 2; i++) {
      const tab = await alice.json<{ terminal: { id: string; title: string } }>(`/api/instances/${vmId}/terminals`, { method: "POST" });
      assert.equal(tab.status, 201);
      tabIds.push(tab.data.terminal.id);
      titles.set(tab.data.terminal.id, tab.data.terminal.title);
    }
    assert.notEqual(tabIds[0], tabIds[1]);

    // 3. Hibernate via REST API -> status becomes "hibernated" & 0 running VMs!
    const hibRes = await alice.json<{ instance: { status: string; hibernatedAt?: string; hibernateSizeBytes?: number } }>(
      `/api/instances/${vmId}/hibernate`,
      { method: "POST" }
    );
    assert.equal(hibRes.status, 200);
    assert.equal(hibRes.data.instance.status, "hibernated");
    assert.ok(hibRes.data.instance.hibernatedAt);
    assert.ok((hibRes.data.instance.hibernateSizeBytes ?? 0) > 1000);
    assert.equal(handle.vmManager.getRunningSummary().totalRunning, 0, "Hibernated VM must consume 0 running slots / RAM");

    // 4. Wake-on-HTTP via /preview/:id/:port -> wakes transparently and serves the in-RAM httpd process!
    const prevRes = await alice.fetch(`/preview/${vmId}/8123/ping?raw=1`, {
      headers: { authorization: `Bearer ${fullTok}` }
    });
    assert.equal(prevRes.status, 200);
    assert.equal((await prevRes.text()).trim(), "HIB_HTTP_OK_42");

    const wakeView = await alice.json<{ instance: { terminals: { id: string; title: string }[] } }>(`/api/instances/${vmId}`);
    assert.deepEqual(wakeView.data.instance.terminals.map(t => t.id).sort(), tabIds.sort());
    for (const tab of wakeView.data.instance.terminals) assert.equal(tab.title, titles.get(tab.id));

    // Verify /tmp/ram-marker.txt survived (proves live RAM resume, NOT cold boot!)
    const markerCheck = await alice.json<{ stdout: string }>(`/api/instances/${vmId}/exec`, {
      method: "POST",
      body: JSON.stringify({ command: "cat", args: ["/tmp/ram-marker.txt"] })
    });
    assert.equal(markerCheck.data.stdout.trim(), "LIVE_RAM_STATE_42");

    // 5. Bind a public custom domain `app.hib.local.test` -> port 8123, hibernate again, and fire 3 CONCURRENT requests!
    const domRes = await alice.json<{ route: { id: string } }>(`/api/instances/${vmId}/domains`, {
      method: "POST",
      body: JSON.stringify({ hostname: "app.hib.local.test", port: 8123, access: "public" })
    });
    assert.equal(domRes.status, 201);

    // Hibernate via MCP tool `kernbox_hibernate_instance`
    const mcpHib = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${fullTok}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "kernbox_hibernate_instance", arguments: { instanceId: vmId } }
      })
    });
    assert.equal(mcpHib.status, 200);
    assert.equal(handle.vmManager.getRunningSummary().totalRunning, 0);

    // Send 3 concurrent HTTP requests via raw http.request (Node fetch forbids overriding Host header)
    const sendDomainGet = (): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        const req = http.request(
          { hostname: "127.0.0.1", port: handle.port, path: "/ping", method: "GET", headers: { Host: "app.hib.local.test" } },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c) => chunks.push(Buffer.from(c)));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
          }
        );
        req.on("error", reject);
        req.end();
      });

    const concurrent = await Promise.all([sendDomainGet(), sendDomainGet(), sendDomainGet()]);
    for (const r of concurrent) {
      assert.equal(r.status, 200);
      assert.equal(r.body.trim(), "HIB_HTTP_OK_42");
    }

    // 6. Hibernate again and verify Wake-on-MCP `kernbox_exec` wakes transparently without autoStart!
    assert.equal((await alice.json(`/api/instances/${vmId}/hibernate`, { method: "POST" })).status, 200);
    assert.equal(handle.vmManager.getRunningSummary().totalRunning, 0);

    const mcpExec = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${fullTok}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "kernbox_exec", arguments: { instanceId: vmId, command: "cat /tmp/ram-marker.txt" } }
      })
    });
    assert.equal(mcpExec.status, 200);
    const mcpExecJson = (await mcpExec.json()) as { result: { content: Array<{ text: string }> } };
    const execOut = JSON.parse(mcpExecJson.result.content[0].text) as { stdout: string; exitCode: number };
    assert.equal(execOut.exitCode, 0);
    assert.equal(execOut.stdout.trim(), "LIVE_RAM_STATE_42");

    // 7. Stopping a hibernated VM discards its RAM checkpoint and transitions cleanly to "stopped"
    assert.equal((await alice.json(`/api/instances/${vmId}/hibernate`, { method: "POST" })).status, 200);
    const stopHib = await alice.json<{ instance: { status: string; hibernatedAt?: string } }>(`/api/instances/${vmId}/stop`, {
      method: "POST"
    });
    assert.equal(stopHib.status, 200);
    assert.equal(stopHib.data.instance.status, "stopped");
    assert.equal(stopHib.data.instance.hibernatedAt ?? null, null);

    // Cleanup
    assert.equal((await alice.json(`/api/instances/${vmId}`, { method: "DELETE" })).status, 200);
  });
});
