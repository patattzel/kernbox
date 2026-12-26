import { FrameAssets } from "../src/server/frame-assets.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { GuestSocket } from "unkernel/node";
import { WebSocket, WebSocketServer } from "ws";
import { AuthService, isSafeRelativeRedirect } from "../src/server/auth.js";
import { loadConfig } from "../src/server/config.js";
import {
  DomainRouteStore,
  extractRequestHostname,
  filterGuestCookieHeader,
  matchesDomainAllowlist,
  normalizeCustomHostname,
  parseWildcardPreviewHost,
  rewriteGuestLoopbackLocation,
  sanitizeGuestSetCookie
} from "../src/server/domains.js";
import { createKernboxServer, type KernboxServerHandle } from "../src/server/index.js";

/** Helper to perform an HTTP request to `127.0.0.1:<port>` with an arbitrary `Host` header. */
function rawHttpRequest(opts: {
  port: number;
  method?: string;
  path?: string;
  host?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; setCookies: string[]; body: string }> {
  return new Promise((resolve, reject) => {
    const reqHeaders: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.host !== undefined) reqHeaders.Host = opts.host;
    if (opts.body !== undefined) {
      const buf = Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body, "utf8");
      if (!reqHeaders["Content-Length"] && !reqHeaders["content-length"]) {
        reqHeaders["Content-Length"] = String(buf.byteLength);
      }
    }
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: opts.port,
        method: opts.method ?? "GET",
        path: opts.path ?? "/",
        headers: reqHeaders
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          const rawSc = res.headers["set-cookie"];
          const setCookies = Array.isArray(rawSc) ? rawSc : rawSc ? [rawSc] : [];
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            setCookies,
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );
    req.on("error", reject);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

/** Wraps a real Node `net.Socket` as a `GuestSocket` for testing vsock WebSocket bridging. */
function wrapTcpAsGuestSocket(tcpPort: number): Promise<GuestSocket> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: "127.0.0.1", port: tcpPort }, () => {
      const readable = new ReadableStream<Uint8Array>({
        start(controller) {
          sock.on("data", (chunk: Buffer) => {
            try {
              controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
            } catch {
              // closed
            }
          });
          sock.on("end", () => {
            try {
              controller.close();
            } catch {
              // ignore
            }
          });
          sock.on("error", (err) => {
            try {
              controller.error(err);
            } catch {
              // ignore
            }
          });
        },
        cancel() {
          sock.destroy();
        }
      });

      const writable = new WritableStream<Uint8Array>({
        write(chunk) {
          return new Promise<void>((res, rej) => {
            if (sock.destroyed) {
              rej(new Error("Socket destroyed"));
              return;
            }
            sock.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength), (err) => {
              if (err) rej(err);
              else res();
            });
          });
        },
        close() {
          sock.end();
        },
        abort() {
          sock.destroy();
        }
      });

      const gs = {
        port: tcpPort,
        readable,
        writable,
        close: async () => {
          sock.destroy();
        },
        [Symbol.asyncDispose]: async () => {
          sock.destroy();
        }
      } as unknown as GuestSocket;
      resolve(gs);
    });
    sock.once("error", reject);
  });
}

describe("Custom Domain Routing & Security Unit Tests", () => {
  it("extracts and validates Host headers safely", () => {
    assert.equal(extractRequestHostname("ZeroNet.Example.COM:443"), "zeronet.example.com");
    assert.equal(extractRequestHostname("zeronet.example.com."), "zeronet.example.com");
    assert.equal(extractRequestHostname("[::1]:3000"), "::1");
    assert.equal(extractRequestHostname("127.0.0.1:3000"), "127.0.0.1");
    assert.equal(extractRequestHostname("evil.com/path"), null);
    assert.equal(extractRequestHostname("a.com, b.com"), null);
    assert.equal(extractRequestHostname("evil.com\r\nX-Injected: 1"), null);
    assert.equal(extractRequestHostname("evil.com:abc"), null);
    assert.equal(extractRequestHostname(""), null);
    assert.equal(extractRequestHostname(undefined), null);
  });

  it("normalizes custom hostnames and rejects dangerous/internal values", () => {
    assert.equal(normalizeCustomHostname("ZeroNet.Example.COM."), "zeronet.example.com");
    assert.equal(normalizeCustomHostname("127.0.0.1"), null);
    assert.equal(normalizeCustomHostname("::1"), null);
    assert.equal(normalizeCustomHostname("localhost"), null);
    assert.equal(normalizeCustomHostname("app.localhost"), null);
    assert.equal(normalizeCustomHostname("app.localhost", { allowLocalhostSubdomains: true }), "app.localhost");
    assert.equal(normalizeCustomHostname("box.kernbox.local"), null);
    assert.equal(normalizeCustomHostname("svc.internal"), null);
    assert.equal(normalizeCustomHostname("printer.local"), null);
    assert.equal(normalizeCustomHostname("https://zeronet.example.com"), null);
    assert.equal(normalizeCustomHostname("zeronet.example.com:43110"), null);
    assert.equal(normalizeCustomHostname("zeronet.example.com/path"), null);
    assert.equal(normalizeCustomHostname("1.2.3.4"), null);
  });

  it("parses wildcard preview subdomains strictly", () => {
    assert.deepEqual(parseWildcardPreviewHost("43110-zeronet-a1b2c3d4.apps.example.com", "apps.example.com"), {
      port: 43110,
      instanceId: "zeronet-a1b2c3d4"
    });
    assert.deepEqual(parseWildcardPreviewHost("8080-dev-12345678.apps.example.com", "*.apps.example.com"), {
      port: 8080,
      instanceId: "dev-12345678"
    });
    // Multi-level label must be rejected (matches single-level Cloudron *.base wildcard cert)
    assert.equal(parseWildcardPreviewHost("sub.43110-zeronet-a1b2c3d4.apps.example.com", "apps.example.com"), null);
    assert.equal(parseWildcardPreviewHost("0-zeronet-a1b2c3d4.apps.example.com", "apps.example.com"), null);
    assert.equal(parseWildcardPreviewHost("70000-zeronet-a1b2c3d4.apps.example.com", "apps.example.com"), null);
    assert.equal(parseWildcardPreviewHost("43110-zeronet-a1b2c3d4.other.example.com", "apps.example.com"), null);
  });

  it("matches domain allowlist patterns accurately", () => {
    assert.equal(matchesDomainAllowlist("anything.example.com", []), true);
    assert.equal(matchesDomainAllowlist("zeronet.example.com", ["zeronet.example.com"]), true);
    assert.equal(matchesDomainAllowlist("other.example.com", ["zeronet.example.com"]), false);
    assert.equal(matchesDomainAllowlist("app1.apps.example.com", ["*.apps.example.com"]), true);
    assert.equal(matchesDomainAllowlist("apps.example.com", ["*.apps.example.com"]), false);
    assert.equal(matchesDomainAllowlist("evilapps.example.com", ["*.apps.example.com"]), false);
  });

  it("strips Kernbox cookies from forwarded Cookie headers while keeping guest cookies", () => {
    const filtered = filterGuestCookieHeader(
      "kernbox_session=secret1; __Host-kernbox_dom_auth=secret2; zite_pref=dark; __Host-kernbox_session=secret3; app_sid=xyz"
    );
    assert.equal(filtered, "zite_pref=dark; app_sid=xyz");
    assert.equal(filterGuestCookieHeader("kernbox_dom_auth=onlysecret"), null);
  });

  it("sanitizes guest Set-Cookie headers against cookie tossing and Kernbox cookie shadowing", () => {
    assert.equal(
      sanitizeGuestSetCookie("app_sid=abc123; Domain=kernbox.example.com; Path=/; HttpOnly; SameSite=Lax"),
      "app_sid=abc123; Path=/; HttpOnly; SameSite=Lax"
    );
    assert.equal(sanitizeGuestSetCookie("kernbox_session=forged; Path=/"), null);
    assert.equal(sanitizeGuestSetCookie("__Host-kernbox_dom_auth=forged; Secure; Path=/"), null);
    assert.equal(sanitizeGuestSetCookie("__Secure-kernbox_oidc_tx=forged; Secure; Path=/"), null);
    assert.equal(sanitizeGuestSetCookie("theme=dark"), "theme=dark");
  });

  it("rewrites absolute guest loopback Location headers to root-relative paths", () => {
    assert.equal(
      rewriteGuestLoopbackLocation("http://127.0.0.1:43110/1HeLLo4uzjaLetFx6NH3PMwFP3qbRbTf3D/?x=1", 43110),
      "/1HeLLo4uzjaLetFx6NH3PMwFP3qbRbTf3D/?x=1"
    );
    assert.equal(rewriteGuestLoopbackLocation("http://localhost:43110/login", 43110), "/login");
    assert.equal(rewriteGuestLoopbackLocation("http://127.0.0.1:9999/other", 43110), "http://127.0.0.1:9999/other");
    assert.equal(rewriteGuestLoopbackLocation("https://example.org/ext", 43110), "https://example.org/ext");
    assert.equal(rewriteGuestLoopbackLocation("/already-relative", 43110), "/already-relative");
  });

  it("validates relative redirects strictly to prevent open redirects", () => {
    assert.equal(isSafeRelativeRedirect("/auth/domain-handoff?host=a.b"), "/auth/domain-handoff?host=a.b");
    assert.equal(isSafeRelativeRedirect("//evil.com"), null);
    assert.equal(isSafeRelativeRedirect("/\\evil.com"), null);
    assert.equal(isSafeRelativeRedirect("https://evil.com/"), null);
    assert.equal(isSafeRelativeRedirect("/ok\r\nSet-Cookie: bad=1"), null);
  });

  it("uses __Host- prefixed cookies on HTTPS origins to block subdomain cookie tossing", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-https-auth-"));
    try {
      const cfg = { ...loadConfig(), dataDir: tmpDir, appOrigin: "https://kernbox.example.com" };
      const auth = new AuthService(cfg);
      assert.equal(auth.sessionCookieName, "__Host-kernbox_session");
      assert.equal(auth.oidcTxCookieName, "__Host-kernbox_oidc_tx");

      const jwt = await auth.signSession({
        id: "alice",
        username: "alice",
        name: "Alice",
        authMode: "oidc"
      });
      // A plain `kernbox_session` cookie (tossed by a sibling subdomain) MUST be ignored on HTTPS!
      const tossedCtx = await auth.authenticateRequestContext({
        headers: { cookie: `kernbox_session=${encodeURIComponent(jwt)}` }
      } as http.IncomingMessage);
      assert.equal(tossedCtx, null);

      // Only `__Host-kernbox_session` is accepted on HTTPS
      const realCtx = await auth.authenticateRequestContext({
        headers: { cookie: `__Host-kernbox_session=${encodeURIComponent(jwt)}` }
      } as http.IncomingMessage);
      assert.equal(realCtx?.user.id, "alice");
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces DomainRouteStore uniqueness, allowlist, quotas, and wildcard collision protection", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-dom-store-"));
    try {
      const store = new DomainRouteStore(tmpDir, {
        primaryHostname: "kernbox.example.com",
        previewWildcardDomain: "apps.example.com",
        allowedCustomDomains: ["zeronet.example.com", "*.apps.example.com"],
        maxDomainsPerUser: 2,
        allowPublicDomainRoutes: false
      });

      // Cannot hijack primary domain
      await assert.rejects(
        () => store.createRoute({ userId: "alice", instanceId: "box-1234abcd", hostname: "kernbox.example.com", port: 8000 }),
        /primary Kernbox domain/
      );
      // Cannot squat reserved wildcard preview subdomain
      await assert.rejects(
        () =>
          store.createRoute({
            userId: "alice",
            instanceId: "box-1234abcd",
            hostname: "43110-other-deadbeef.apps.example.com",
            port: 8000
          }),
        /reserved automatic preview subdomain/
      );
      // Cannot bind disallowed domain
      await assert.rejects(
        () => store.createRoute({ userId: "alice", instanceId: "box-1234abcd", hostname: "random.other.org", port: 8000 }),
        /ALLOWED_CUSTOM_DOMAINS/
      );
      // Public route blocked when allowPublicDomainRoutes=false
      await assert.rejects(
        () =>
          store.createRoute({
            userId: "alice",
            instanceId: "box-1234abcd",
            hostname: "zeronet.example.com",
            port: 43110,
            access: "public"
          }),
        /disabled by administrator/
      );

      const r1 = await store.createRoute({
        userId: "alice",
        instanceId: "box-1234abcd",
        hostname: "zeronet.example.com",
        port: 43110
      });
      assert.equal(r1.access, "private");
      assert.equal(r1.preserveHost, false);

      // Cross-user squatting fails with generic conflict error
      await assert.rejects(
        () => store.createRoute({ userId: "bob", instanceId: "bob-1234abcd", hostname: "zeronet.example.com", port: 80 }),
        /already in use/
      );

      // Quota enforcement (max 2)
      await store.createRoute({
        userId: "alice",
        instanceId: "box-1234abcd",
        hostname: "myzite.apps.example.com",
        port: 43110
      });
      await assert.rejects(
        () =>
          store.createRoute({
            userId: "alice",
            instanceId: "box-1234abcd",
            hostname: "third.apps.example.com",
            port: 43110
          }),
        /limit reached/
      );

      // Persistence across reload + file mode 0600
      const st = fs.statSync(path.join(tmpDir, "domains.json"));
      assert.equal(st.mode & 0o777, 0o600);
      const reloaded = new DomainRouteStore(tmpDir, {
        primaryHostname: "kernbox.example.com",
        previewWildcardDomain: "apps.example.com",
        allowedCustomDomains: ["zeronet.example.com", "*.apps.example.com"],
        maxDomainsPerUser: 2,
        allowPublicDomainRoutes: false
      });
      assert.equal(reloaded.getByHostname("zeronet.example.com")?.id, r1.id);
      assert.equal(reloaded.countForInstance("alice", "box-1234abcd"), 2);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Custom Domain & Wildcard Subdomain End-to-End Integration & Security", () => {
  it("isolates non-primary hosts, enforces private auth handoff, CSRF/CSWSH, cookie safety, WebSocket revocation, wildcard preview, and MCP", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-dom-e2e-"));

    // Start a mock "guest" HTTP + WebSocket server simulating ZeroNetX on port 43110
    const guestHttp = http.createServer((req, res) => {
      if (req.url === "/redirect-loopback") {
        res.writeHead(302, { Location: "http://127.0.0.1:43110/1HeLLo4uzjaLetFx6NH3PMwFP3qbRbTf3D/" });
        res.end();
        return;
      }
      if (req.url === "/set-cookies") {
        res.setHeader("Set-Cookie", [
          "zite_sid=guest123; Domain=kernbox.example.com; Path=/; HttpOnly",
          "kernbox_dom_auth=evil-forged; Path=/",
          "__Host-kernbox_session=evil-forged; Secure; Path=/",
          "pref=dark; Path=/"
        ]);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            method: req.method,
            url: req.url,
            host: req.headers.host,
            xForwardedHost: req.headers["x-forwarded-host"],
            xForwardedProto: req.headers["x-forwarded-proto"],
            cookie: req.headers.cookie ?? null,
            authorization: req.headers.authorization ?? null,
            body: Buffer.concat(chunks).toString("utf8")
          })
        );
      });
    });

    const guestWss = new WebSocketServer({ noServer: true });
    const receivedWsUpgrades: Array<{ url: string; host: string; cookie: string | null; xForwardedHost: string | null }> = [];
    guestHttp.on("upgrade", (req, socket, head) => {
      receivedWsUpgrades.push({
        url: req.url || "/",
        host: String(req.headers.host || ""),
        cookie: typeof req.headers.cookie === "string" ? req.headers.cookie : null,
        xForwardedHost: typeof req.headers["x-forwarded-host"] === "string" ? req.headers["x-forwarded-host"] : null
      });
      guestWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("message", (data) => {
          ws.send(`echo:${data.toString()}`);
        });
      });
    });

    await new Promise<void>((resolve) => guestHttp.listen(0, "127.0.0.1", () => resolve()));
    const guestAddr = guestHttp.address();
    const guestPort = typeof guestAddr === "object" && guestAddr ? guestAddr.port : 0;

    let handle: KernboxServerHandle | null = null;
    try {
      handle = await createKernboxServer({
        port: 0,
        host: "127.0.0.1",
        appOrigin: "http://kernbox.example.com",
        dataDir: path.join(tmpDir, "data"),
        distroCacheDir: path.join(tmpDir, "cache"),
        oidc: null,
        allowDevAuth: true,
        idleTimeoutMs: 0,
        maxUploadBytes: 4096, // 4 KiB to test 413 cap cleanly
        previewWildcardDomain: "apps.example.com",
        maxDomainsPerUser: 5,
        allowPublicDomainRoutes: true,
        wispMaxStreams: 384
      });

      const serverPort = handle.port;
      // Patch vmManager guest bridge to hit our local mock ZeroNetX server for port 43110
      const origFetch = handle.vmManager.fetchFromGuest.bind(handle.vmManager);
      handle.vmManager.fetchFromGuest = async (userId, instanceId, port, targetPath, init) => {
        if (port === 43110) {
          const url = `http://127.0.0.1:${guestPort}${targetPath.startsWith("/") ? targetPath : `/${targetPath}`}`;
          const h = new Headers(init.headers);
          const customHost = h.get("host");
          // Use raw http.request when customHost is set so Node fetch doesn't override Host
          return new Promise<Response>((resolve, reject) => {
            const outHeaders: Record<string, string> = {};
            h.forEach((v, k) => {
              outHeaders[k] = v;
            });
            outHeaders.host = customHost || `127.0.0.1:${port}`;
            const req = http.request(
              url,
              { method: init.method || "GET", headers: outHeaders },
              (res) => {
                const bufs: Buffer[] = [];
                res.on("data", (c) => bufs.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
                res.on("end", () => {
                  const resHeaders = new Headers();
                  for (const [k, v] of Object.entries(res.headers)) {
                    if (v === undefined) continue;
                    if (Array.isArray(v)) {
                      for (const item of v) resHeaders.append(k, item);
                    } else {
                      resHeaders.set(k, v);
                    }
                  }
                  const status = res.statusCode ?? 200;
                  const body = status === 204 || status === 304 ? null : Buffer.concat(bufs);
                  resolve(new Response(body, { status, headers: resHeaders }));
                });
              }
            );
            req.on("error", reject);
            if (init.body) {
              req.write(Buffer.from(init.body as Uint8Array));
            }
            req.end();
          });
        }
        return origFetch(userId, instanceId, port, targetPath, init);
      };
      const origConnect = handle.vmManager.connectToGuestPort.bind(handle.vmManager);
      handle.vmManager.connectToGuestPort = async (userId, instanceId, port, timeoutMs) => {
        if (port === 43110) {
          return wrapTcpAsGuestSocket(guestPort);
        }
        return origConnect(userId, instanceId, port, timeoutMs);
      };

      // 1. Login Alice & Bob on primary host
      const loginUser = async (username: string): Promise<string> => {
        const res = await rawHttpRequest({
          port: serverPort,
          method: "POST",
          path: "/auth/dev-login",
          host: `kernbox.example.com:${serverPort}`,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username })
        });
        assert.equal(res.status, 200);
        const sessionSc = res.setCookies.find((c) => c.startsWith("kernbox_session="));
        assert.ok(sessionSc);
        return sessionSc.split(";")[0];
      };
      const aliceCookie = await loginUser("alice");
      const bobCookie = await loginUser("bob");

      // Verify /api/me exposes domain limits & wispMaxStreams
      const meRes = await rawHttpRequest({
        port: serverPort,
        path: "/api/me",
        host: `kernbox.example.com:${serverPort}`,
        headers: { Cookie: aliceCookie }
      });
      assert.equal(meRes.status, 200);
      const meJson = JSON.parse(meRes.body);
      assert.equal(meJson.limits.previewWildcardDomain, "apps.example.com");
      assert.equal(meJson.limits.maxDomainsPerUser, 5);
      assert.equal(meJson.limits.wispMaxStreams, 384);

      // Create an instance for Alice
      const createInstRes = await rawHttpRequest({
        port: serverPort,
        method: "POST",
        path: "/api/instances",
        host: `kernbox.example.com:${serverPort}`,
        headers: { Cookie: aliceCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "zeronet-node", distro: "alpine" })
      });
      assert.equal(createInstRes.status, 201);
      const instId = JSON.parse(createInstRes.body).instance.id as string;

      // 2. Host isolation: unmapped non-primary domain NEVER reaches Kernbox API/UI/health
      for (const probePath of ["/", "/api/me", "/health", "/auth/status"]) {
        const unmapped = await rawHttpRequest({
          port: serverPort,
          path: probePath,
          host: `unmapped.example.com:${serverPort}`,
          headers: { Cookie: aliceCookie }
        });
        assert.equal(unmapped.status, 404, `unmapped domain should return 404 on ${probePath}`);
        assert.match(unmapped.body, /Domain not mapped/);
      }
      // Cloudron container-IP health check MUST still reach Kernbox /health!
      const ipHealth = await rawHttpRequest({
        port: serverPort,
        path: "/health",
        host: `127.0.0.1:${serverPort}`
      });
      assert.equal(ipHealth.status, 200);
      assert.equal(JSON.parse(ipHealth.body).app, "kernbox");

      // 3. Alice binds zeronet.example.com -> :43110 (private by default)
      const bindRes = await rawHttpRequest({
        port: serverPort,
        method: "POST",
        path: `/api/instances/${instId}/domains`,
        host: `kernbox.example.com:${serverPort}`,
        headers: { Cookie: aliceCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ hostname: "zeronet.example.com", port: 43110, label: "ZeroNetX" })
      });
      assert.equal(bindRes.status, 201);
      const route = JSON.parse(bindRes.body).domain;
      assert.equal(route.hostname, "zeronet.example.com");
      assert.equal(route.access, "private");
      assert.equal(route.preserveHost, false);

      // Bob cannot squat the same domain (409)
      const bobInstRes = await rawHttpRequest({
        port: serverPort,
        method: "POST",
        path: "/api/instances",
        host: `kernbox.example.com:${serverPort}`,
        headers: { Cookie: bobCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "bob-box", distro: "alpine" })
      });
      const bobInstId = JSON.parse(bobInstRes.body).instance.id as string;
      const squatRes = await rawHttpRequest({
        port: serverPort,
        method: "POST",
        path: `/api/instances/${bobInstId}/domains`,
        host: `kernbox.example.com:${serverPort}`,
        headers: { Cookie: bobCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ hostname: "zeronet.example.com", port: 8000 })
      });
      assert.equal(squatRes.status, 409);
      assert.match(squatRes.body, /already in use/i);
      assert.doesNotMatch(squatRes.body, /alice/i);

      // 4. Private custom domain auth handoff flow
      const unauthHtml = await rawHttpRequest({
        port: serverPort,
        path: "/1HeLLo4uzjaLetFx6NH3PMwFP3qbRbTf3D/",
        host: `zeronet.example.com:${serverPort}`,
        headers: { Accept: "text/html" }
      });
      assert.equal(unauthHtml.status, 302);
      assert.ok(
        unauthHtml.headers.location?.startsWith(
          "http://kernbox.example.com/auth/domain-handoff?host=zeronet.example.com&next="
        ),
        `Unexpected redirect: ${unauthHtml.headers.location}`
      );

      const unauthApi = await rawHttpRequest({
        port: serverPort,
        method: "POST",
        path: "/api",
        host: `zeronet.example.com:${serverPort}`,
        body: "{}"
      });
      assert.equal(unauthApi.status, 401);

      // Open-redirect defense on /auth/domain-handoff
      const openRedir = await rawHttpRequest({
        port: serverPort,
        path: "/auth/domain-handoff?host=evil.com&next=/",
        host: `kernbox.example.com:${serverPort}`,
        headers: { Cookie: aliceCookie }
      });
      assert.equal(openRedir.status, 404);

      // Bob cannot authorize against Alice's private domain
      const bobHandoff = await rawHttpRequest({
        port: serverPort,
        path: "/auth/domain-handoff?host=zeronet.example.com&next=/",
        host: `kernbox.example.com:${serverPort}`,
        headers: { Cookie: bobCookie }
      });
      assert.equal(bobHandoff.status, 403);

      // Alice gets a single-use ticket (with malicious `//evil.com` next sanitized to `/`)
      const aliceHandoff = await rawHttpRequest({
        port: serverPort,
        path: "/auth/domain-handoff?host=zeronet.example.com&next=//evil.com",
        host: `kernbox.example.com:${serverPort}`,
        headers: { Cookie: aliceCookie }
      });
      assert.equal(aliceHandoff.status, 302);
      const ticketDest = new URL(aliceHandoff.headers.location!);
      assert.equal(ticketDest.hostname, "zeronet.example.com");
      assert.equal(ticketDest.pathname, "/__kernbox_auth");
      assert.equal(ticketDest.searchParams.get("next"), "/");

      // Redeem ticket once on custom domain -> receives host-only HttpOnly cookie
      const redeem1 = await rawHttpRequest({
        port: serverPort,
        path: `${ticketDest.pathname}${ticketDest.search}`,
        host: `zeronet.example.com:${serverPort}`
      });
      assert.equal(redeem1.status, 302);
      assert.equal(redeem1.headers.location, "/");
      const domCookieFull = redeem1.setCookies.find((c) => c.startsWith("kernbox_dom_auth="));
      assert.ok(domCookieFull);
      assert.match(domCookieFull, /HttpOnly/i);
      assert.match(domCookieFull, /SameSite=Lax/i);
      assert.doesNotMatch(domCookieFull, /Domain=/i);
      const domCookiePair = domCookieFull.split(";")[0];

      // Replay of the same ticket MUST fail (403)
      const redeemReplay = await rawHttpRequest({
        port: serverPort,
        path: `${ticketDest.pathname}${ticketDest.search}`,
        host: `zeronet.example.com:${serverPort}`
      });
      assert.equal(redeemReplay.status, 403);

      // 5. Authenticated root-path HTTP proxy checks
      const authedGet = await rawHttpRequest({
        port: serverPort,
        path: "/1HeLLo4uzjaLetFx6NH3PMwFP3qbRbTf3D/?q=1",
        host: `zeronet.example.com:${serverPort}`,
        headers: {
          Cookie: `${domCookiePair}; ${aliceCookie}; zite_pref=dark`,
          Authorization: "Bearer guest-app-token"
        }
      });
      assert.equal(authedGet.status, 200);
      assert.equal(authedGet.headers["content-security-policy"], undefined, "Custom domain must NOT enforce CSP: sandbox");
      assert.equal(authedGet.headers["x-frame-options"], "SAMEORIGIN");
      assert.equal(authedGet.headers["x-robots-tag"], "noindex, nofollow");
      const proxied = JSON.parse(authedGet.body);
      assert.equal(proxied.url, "/1HeLLo4uzjaLetFx6NH3PMwFP3qbRbTf3D/?q=1");
      assert.equal(proxied.host, "127.0.0.1:43110");
      assert.equal(proxied.xForwardedHost, `zeronet.example.com:${serverPort}`);
      assert.equal(proxied.cookie, "zite_pref=dark", "Kernbox cookies must be stripped while guest cookies pass through");
      assert.equal(proxied.authorization, "Bearer guest-app-token");

      // Guest Set-Cookie sanitization (strips Domain= and blocks kernbox_* names)
      const setCookieRes = await rawHttpRequest({
        port: serverPort,
        path: "/set-cookies",
        host: `zeronet.example.com:${serverPort}`,
        headers: { Cookie: domCookiePair }
      });
      assert.equal(setCookieRes.status, 200);
      assert.equal(setCookieRes.setCookies.length, 2);
      assert.equal(setCookieRes.setCookies[0], "zite_sid=guest123; Path=/; HttpOnly");
      assert.equal(setCookieRes.setCookies[1], "pref=dark; Path=/");

      // Loopback Location redirect rewriting
      const redirRes = await rawHttpRequest({
        port: serverPort,
        path: "/redirect-loopback",
        host: `zeronet.example.com:${serverPort}`,
        headers: { Cookie: domCookiePair }
      });
      assert.equal(redirRes.status, 302);
      assert.equal(redirRes.headers.location, "/1HeLLo4uzjaLetFx6NH3PMwFP3qbRbTf3D/");

      // CSRF protection on private custom domain POST
      const csrfBadOrigin = await rawHttpRequest({
        port: serverPort,
        method: "POST",
        path: "/submit",
        host: `zeronet.example.com:${serverPort}`,
        headers: { Cookie: domCookiePair, Origin: "https://evil.com" },
        body: "x=1"
      });
      assert.equal(csrfBadOrigin.status, 403);

      const csrfCrossSite = await rawHttpRequest({
        port: serverPort,
        method: "POST",
        path: "/submit",
        host: `zeronet.example.com:${serverPort}`,
        headers: { Cookie: domCookiePair, "Sec-Fetch-Site": "cross-site" },
        body: "x=1"
      });
      assert.equal(csrfCrossSite.status, 403);

      const csrfGood = await rawHttpRequest({
        port: serverPort,
        method: "POST",
        path: "/submit",
        host: `zeronet.example.com:${serverPort}`,
        headers: { Cookie: domCookiePair, Origin: `http://zeronet.example.com:${serverPort}` },
        body: "x=1"
      });
      assert.equal(csrfGood.status, 200);
      assert.equal(JSON.parse(csrfGood.body).body, "x=1");

      // Body size cap (413)
      const tooLarge = await rawHttpRequest({
        port: serverPort,
        method: "POST",
        path: "/upload",
        host: `zeronet.example.com:${serverPort}`,
        headers: { Cookie: domCookiePair, Origin: `http://zeronet.example.com:${serverPort}` },
        body: Buffer.alloc(8192, 0x41)
      });
      assert.equal(tooLarge.status, 413);

      // 6. Private custom domain WebSocket + CSWSH protection + live revocation
      const expectWsFailure = (headers: Record<string, string>, expectedStatus: number) =>
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${serverPort}/Websocket?wrapper_key=abc`, { headers });
          ws.once("unexpected-response", (_req, res) => {
            try {
              assert.equal(res.statusCode, expectedStatus);
              ws.terminate();
              resolve();
            } catch (err) {
              reject(err);
            }
          });
          ws.once("open", () => {
            ws.terminate();
            reject(new Error(`Expected HTTP ${expectedStatus} but WebSocket opened`));
          });
          ws.once("error", () => {});
        });

      await expectWsFailure({ Host: `zeronet.example.com:${serverPort}` }, 401);
      await expectWsFailure(
        { Host: `zeronet.example.com:${serverPort}`, Cookie: domCookiePair, Origin: "https://evil.com" },
        403
      );

      // Valid private WebSocket upgrade
      const ws = new WebSocket(`ws://127.0.0.1:${serverPort}/Websocket?wrapper_key=abc`, {
        headers: {
          Host: `zeronet.example.com:${serverPort}`,
          Cookie: `${domCookiePair}; ${aliceCookie}; zite_ws=1`,
          Origin: `http://zeronet.example.com:${serverPort}`
        }
      });
      const echoMsg = await new Promise<string>((resolve, reject) => {
        ws.once("open", () => ws.send("hello-zeronet"));
        ws.once("message", (d) => resolve(d.toString()));
        ws.once("error", reject);
      });
      assert.equal(echoMsg, "echo:hello-zeronet");
      assert.equal(receivedWsUpgrades.at(-1)?.url, "/Websocket?wrapper_key=abc");
      assert.equal(receivedWsUpgrades.at(-1)?.host, "127.0.0.1:43110");
      assert.equal(receivedWsUpgrades.at(-1)?.cookie, "zite_ws=1");

      // Switching access to public + preserveHost=true disconnects existing WS and forwards external Host
      const closedPromise = new Promise<void>((resolve) => ws.once("close", () => resolve()));
      const patchRes = await rawHttpRequest({
        port: serverPort,
        method: "PATCH",
        path: `/api/instances/${instId}/domains/${route.id}`,
        host: `kernbox.example.com:${serverPort}`,
        headers: { Cookie: aliceCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ access: "public", preserveHost: true })
      });
      assert.equal(patchRes.status, 200);
      await closedPromise;

      const publicGet = await rawHttpRequest({
        port: serverPort,
        path: "/public-check",
        host: `zeronet.example.com:${serverPort}`
      });
      assert.equal(publicGet.status, 200);
      assert.equal(JSON.parse(publicGet.body).host, "zeronet.example.com");

      // 7. Automatic Wildcard Preview Subdomain (<port>-<instanceId>.apps.example.com)
      const wcHost = `43110-${instId}.apps.example.com`;
      const bobWc = await rawHttpRequest({
        port: serverPort,
        path: `/auth/domain-handoff?host=${encodeURIComponent(wcHost)}&next=/`,
        host: `kernbox.example.com:${serverPort}`,
        headers: { Cookie: bobCookie }
      });
      assert.equal(bobWc.status, 404, "Bob must not access Alice's wildcard preview subdomain");

      const aliceWcHandoff = await rawHttpRequest({
        port: serverPort,
        path: `/auth/domain-handoff?host=${encodeURIComponent(wcHost)}&next=/wc-ok`,
        host: `kernbox.example.com:${serverPort}`,
        headers: { Cookie: aliceCookie }
      });
      assert.equal(aliceWcHandoff.status, 302);
      const wcDest = new URL(aliceWcHandoff.headers.location!);
      const wcRedeem = await rawHttpRequest({
        port: serverPort,
        path: `${wcDest.pathname}${wcDest.search}`,
        host: `${wcHost}:${serverPort}`
      });
      assert.equal(wcRedeem.status, 302);
      assert.equal(wcRedeem.headers.location, "/wc-ok");
      const wcCookie = wcRedeem.setCookies.find((c) => c.startsWith("kernbox_dom_auth="))!.split(";")[0];

      const wcReq = await rawHttpRequest({
        port: serverPort,
        path: "/wc-ok",
        host: `${wcHost}:${serverPort}`,
        headers: { Cookie: wcCookie }
      });
      assert.equal(wcReq.status, 200);
      assert.equal(wcReq.headers["content-security-policy"], undefined);
      assert.equal(JSON.parse(wcReq.body).url, "/wc-ok");

      // 8. MCP tools: kernbox_list_domains, kernbox_create_domain, kernbox_delete_domain
      const tokRes = await rawHttpRequest({
        port: serverPort,
        method: "POST",
        path: "/api/tokens",
        host: `kernbox.example.com:${serverPort}`,
        headers: { Cookie: aliceCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "mcp-dom", scope: "exec" })
      });
      assert.equal(tokRes.status, 201);
      const bearer = JSON.parse(tokRes.body).token as string;

      const mcpCall = async (name: string, args: Record<string, unknown>) => {
        const res = await rawHttpRequest({
          port: serverPort,
          method: "POST",
          path: "/mcp",
          host: `kernbox.example.com:${serverPort}`,
          headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
        });
        assert.equal(res.status, 200);
        return JSON.parse(res.body);
      };

      const mcpCreate = await mcpCall("kernbox_create_domain", {
        instanceId: instId,
        hostname: "zite2.example.com",
        port: 43110
      });
      assert.equal(mcpCreate.result.isError, undefined);
      const mcpRouteId = JSON.parse(mcpCreate.result.content[0].text).domain.id as string;

      const mcpList = await mcpCall("kernbox_list_domains", { instanceId: instId });
      const listed = JSON.parse(mcpList.result.content[0].text);
      assert.equal(listed.domains.length, 2);
      assert.equal(listed.previewWildcardDomain, "apps.example.com");

      const mcpDel = await mcpCall("kernbox_delete_domain", { instanceId: instId, routeId: mcpRouteId });
      assert.equal(JSON.parse(mcpDel.result.content[0].text).deleted, true);

      // Delete original route via REST API and verify domain returns 404
      const delRes = await rawHttpRequest({
        port: serverPort,
        method: "DELETE",
        path: `/api/instances/${instId}/domains/${route.id}`,
        host: `kernbox.example.com:${serverPort}`,
        headers: { Cookie: aliceCookie }
      });
      assert.equal(delRes.status, 200);

      const afterDel = await rawHttpRequest({
        port: serverPort,
        path: "/",
        host: `zeronet.example.com:${serverPort}`
      });
      assert.equal(afterDel.status, 404);
    } finally {
      if (handle) await handle.close();
      guestWss.close();
      await new Promise<void>((resolve) => guestHttp.close(() => resolve()));
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("limits sandbox resources to one local static reference and expires unused requests", () => {
    let time = 0;
    const assets = new FrameAssets(() => time);
    const page = new URL("https://sec.example.com/Config/uimedia/plugins/uiconfig/config.html");
    const get = () => {
      const html = assets.rewrite('<script src="js/all.js?rev=1&amp;lang=en"></script><img src="https://external.example/img.png"><script src="/api/x.js"></script>', page, "scope");
      assert.equal(html.match(/__kbx_asset=/g)?.length, 1);
      return html.split('"')[1].replaceAll("&amp;", "&").slice(page.origin.length);
    };
    const path = get();
    assert.equal(assets.take("other", path, "script"), null);
    assert.equal(assets.take("scope", path.replace("all.js", "other.js"), "script"), null);
    assert.equal(assets.take("scope", path, "image"), null);
    assert.equal(assets.take("scope", path, "script"), "/Config/uimedia/plugins/uiconfig/js/all.js?rev=1&lang=en");
    assert.equal(assets.take("scope", path, "script"), null);
    const old = get();
    time += 60_001;
    assert.equal(assets.take("scope", old, "script"), null);
    const logout = get();
    assets.revoke("scope");
    assert.equal(assets.take("scope", logout, "script"), null);
  });

  it("enforces __Host-kernbox_dom_auth, HTTPS-only Origin, HSTS stripping, and /__kernbox_logout on HTTPS primary origins", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-dom-https-"));
    let handle: KernboxServerHandle | null = null;
    try {
      handle = await createKernboxServer({
        port: 0,
        host: "127.0.0.1",
        appOrigin: "https://kernbox.example.com",
        dataDir: path.join(tmpDir, "data"),
        distroCacheDir: path.join(tmpDir, "cache"),
        oidc: null,
        allowDevAuth: true,
        idleTimeoutMs: 0
      });

      handle.vmManager.fetchFromGuest = async () =>
        new Response("ok", {
          status: 200,
          headers: { "Strict-Transport-Security": "max-age=0" }
        });

      const sessionJwt = await handle.auth.signSession({
        id: "alice",
        username: "alice",
        name: "Alice",
        authMode: "oidc"
      });
      const primaryCookie = `__Host-kernbox_session=${encodeURIComponent(sessionJwt)}`;

      const instRes = await rawHttpRequest({
        port: handle.port,
        method: "POST",
        path: "/api/instances",
        host: "kernbox.example.com",
        headers: { Cookie: primaryCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "sec-box", distro: "alpine" })
      });
      assert.equal(instRes.status, 201);
      const instId = JSON.parse(instRes.body).instance.id as string;

      const bindRes = await rawHttpRequest({
        port: handle.port,
        method: "POST",
        path: `/api/instances/${instId}/domains`,
        host: "kernbox.example.com",
        headers: { Cookie: primaryCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ hostname: "sec.example.com", port: 43110 })
      });
      assert.equal(bindRes.status, 201);

      const handoff = await rawHttpRequest({
        port: handle.port,
        path: "/auth/domain-handoff?host=sec.example.com&next=/",
        host: "kernbox.example.com",
        headers: { Cookie: primaryCookie }
      });
      assert.equal(handoff.status, 302);
      const dest = new URL(handoff.headers.location!);
      assert.equal(dest.protocol, "https:");

      const redeem = await rawHttpRequest({
        port: handle.port,
        path: `${dest.pathname}${dest.search}`,
        host: "sec.example.com"
      });
      assert.equal(redeem.status, 302);
      const domSc = redeem.setCookies.find((c) => c.startsWith("__Host-kernbox_dom_auth="));
      assert.ok(domSc, "HTTPS primary must issue __Host-kernbox_dom_auth cookie");
      assert.match(domSc, /Secure/i);
      assert.match(domSc, /HttpOnly/i);
      assert.doesNotMatch(domSc, /Domain=/i);
      const domCookie = domSc.split(";")[0];

      // A sandboxed ZeroNet document loads its linked assets without a Lax login cookie.
      const originalFetch = handle.vmManager.fetchFromGuest;
      handle.vmManager.fetchFromGuest = async (_user, _vm, _port, path) => {
        if (path.startsWith("/Config/uimedia/index.html?")) {
          return new Response('<link rel="stylesheet" href="css/all.css?rev={rev}">', { headers: { "Content-Type": "text/html" } });
        }
        assert.equal(path, "/Config/uimedia/css/all.css?rev={rev}");
        return new Response("body{}", { headers: { "Content-Type": "text/css" } });
      };
      const frame = await rawHttpRequest({
        port: handle.port, host: "sec.example.com", path: "/Config/uimedia/index.html?wrapper_nonce=fixture",
        headers: { Cookie: domCookie, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "iframe" }
      });
      assert.equal(frame.status, 200);
      assert.match(frame.body, /__kbx_asset=/);
      const asset = new URL(frame.body.split('"')[3].replaceAll("&amp;", "&"));
      const request = {
        port: handle.port, host: "sec.example.com", path: asset.pathname + asset.search,
        headers: { "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Dest": "style" }
      };
      assert.equal((await rawHttpRequest({ ...request, method: "POST" })).status, 401);
      assert.equal((await rawHttpRequest(request)).body, "body{}");
      assert.equal((await rawHttpRequest(request)).status, 401);
      handle.vmManager.fetchFromGuest = originalFetch;

      // HTTP scheme Origin downgrade must be rejected on HTTPS deployment
      const downgradePost = await rawHttpRequest({
        port: handle.port,
        method: "POST",
        path: "/mutate",
        host: "sec.example.com",
        headers: { Cookie: domCookie, Origin: "http://sec.example.com" },
        body: "a=1"
      });
      assert.equal(downgradePost.status, 403);

      // HTTPS same-domain Origin succeeds and strips guest HSTS header
      const okPost = await rawHttpRequest({
        port: handle.port,
        method: "POST",
        path: "/mutate",
        host: "sec.example.com",
        headers: { Cookie: domCookie, Origin: "https://sec.example.com" },
        body: "a=1"
      });
      assert.equal(okPost.status, 200);
      assert.equal(okPost.headers["strict-transport-security"], undefined);

      // Explicit /__kernbox_logout clears cookie and redirects to primary origin
      const logoutRes = await rawHttpRequest({
        port: handle.port,
        path: "/__kernbox_logout",
        host: "sec.example.com",
        headers: { Cookie: domCookie }
      });
      assert.equal(logoutRes.status, 302);
      assert.equal(logoutRes.headers.location, "https://kernbox.example.com/");
      const cleared = logoutRes.setCookies.find((c) => c.startsWith("__Host-kernbox_dom_auth="));
      assert.ok(cleared && /Max-Age=0/i.test(cleared));
    } finally {
      if (handle) await handle.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("auto-discovers CLOUDRON_ALIAS_DOMAINS wildcard and validates CLOUDRON_PROXY_IP in loadConfig", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-cloudron-env-"));
    const saved: Record<string, string | undefined> = {
      DATA_DIR: process.env.DATA_DIR,
      CLOUDRON_APP_ORIGIN: process.env.CLOUDRON_APP_ORIGIN,
      CLOUDRON_ALIAS_DOMAINS: process.env.CLOUDRON_ALIAS_DOMAINS,
      CLOUDRON_PROXY_IP: process.env.CLOUDRON_PROXY_IP,
      PREVIEW_WILDCARD_DOMAIN: process.env.PREVIEW_WILDCARD_DOMAIN
    };
    try {
      process.env.DATA_DIR = tmpDir;
      process.env.CLOUDRON_APP_ORIGIN = "https://kernbox.example.com";
      process.env.CLOUDRON_ALIAS_DOMAINS =
        "zeronet.example.com, *.apps.example.com, kernbox.example.com, bad.local, 10.0.0.1, zeronet.example.com grafana.example.com";
      process.env.CLOUDRON_PROXY_IP = "172.18.0.1, not-an-ip, ::1";
      delete process.env.PREVIEW_WILDCARD_DOMAIN;

      const autoCfg = loadConfig();
      assert.deepEqual(autoCfg.cloudronAliasDomains, [
        "zeronet.example.com",
        "*.apps.example.com",
        "grafana.example.com"
      ]);
      assert.equal(autoCfg.previewWildcardDomain, "apps.example.com");
      assert.deepEqual(autoCfg.cloudronProxyIps, ["172.18.0.1", "::1"]);

      // Explicit PREVIEW_WILDCARD_DOMAIN overrides auto-detected wildcard
      process.env.PREVIEW_WILDCARD_DOMAIN = "*.custom.example.com";
      assert.equal(loadConfig().previewWildcardDomain, "custom.example.com");

      // Explicit "off" disables auto-wildcard even when CLOUDRON_ALIAS_DOMAINS has a wildcard
      process.env.PREVIEW_WILDCARD_DOMAIN = "off";
      assert.equal(loadConfig().previewWildcardDomain, "");

      // Blueprint build timeout defaults to 20 min and clamps to 1..60 min
      const prevTimeout = process.env.BLUEPRINT_BUILD_TIMEOUT_MINUTES;
      try {
        delete process.env.BLUEPRINT_BUILD_TIMEOUT_MINUTES;
        assert.equal(loadConfig().blueprintBuildTimeoutMs, 20 * 60_000);
        process.env.BLUEPRINT_BUILD_TIMEOUT_MINUTES = "35";
        assert.equal(loadConfig().blueprintBuildTimeoutMs, 35 * 60_000);
        process.env.BLUEPRINT_BUILD_TIMEOUT_MINUTES = "999";
        assert.equal(loadConfig().blueprintBuildTimeoutMs, 60 * 60_000);
        process.env.BLUEPRINT_BUILD_TIMEOUT_MINUTES = "0";
        assert.equal(loadConfig().blueprintBuildTimeoutMs, 1 * 60_000);
      } finally {
        if (prevTimeout === undefined) delete process.env.BLUEPRINT_BUILD_TIMEOUT_MINUTES;
        else process.env.BLUEPRINT_BUILD_TIMEOUT_MINUTES = prevTimeout;
      }
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("exposes cloudronAliasDomains in /api/me and /api/domains and respects CLOUDRON_PROXY_IP", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-cloudron-api-"));
    let handle: KernboxServerHandle | null = null;
    try {
      const cfg = loadConfig();
      cfg.dataDir = tmpDir;
      cfg.distroCacheDir = path.join(tmpDir, "cache");
      cfg.port = 0;
      cfg.host = "127.0.0.1";
      cfg.appOrigin = "http://127.0.0.1";
      cfg.oidc = null;
      cfg.allowDevAuth = true;
      cfg.cloudronAliasDomains = ["zeronet.example.com", "*.apps.example.com"];
      cfg.previewWildcardDomain = "apps.example.com";
      cfg.cloudronProxyIps = ["172.18.0.1"];

      handle = await createKernboxServer(cfg);
      const loginRes = await rawHttpRequest({
        port: handle.port,
        method: "POST",
        path: "/auth/dev-login",
        host: `127.0.0.1:${handle.port}`,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "alice" })
      });
      assert.equal(loginRes.status, 200);
      const sessionCookie = loginRes.setCookies.find((c) => c.startsWith("kernbox_session="))!.split(";")[0];

      const meRes = await rawHttpRequest({
        port: handle.port,
        path: "/api/me",
        host: `127.0.0.1:${handle.port}`,
        headers: { Cookie: sessionCookie }
      });
      assert.equal(meRes.status, 200);
      const me = JSON.parse(meRes.body);
      assert.equal(me.limits.previewWildcardDomain, "apps.example.com");
      assert.deepEqual(me.limits.cloudronAliasDomains, ["zeronet.example.com", "*.apps.example.com"]);

      const domRes = await rawHttpRequest({
        port: handle.port,
        path: "/api/domains",
        host: `127.0.0.1:${handle.port}`,
        headers: { Cookie: sessionCookie }
      });
      assert.equal(domRes.status, 200);
      const domJson = JSON.parse(domRes.body);
      assert.equal(domJson.previewWildcardDomain, "apps.example.com");
      assert.deepEqual(domJson.cloudronAliasDomains, ["zeronet.example.com", "*.apps.example.com"]);
    } finally {
      if (handle) await handle.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("rewrites same-domain WebSocket Origin and HTTP Origin/Referer to 127.0.0.1:<port> when preserveHost is false (ZeroNetX/Jupyter compatibility)", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-dom-ws-origin-"));
    let handle: KernboxServerHandle | null = null;
    const guestWss = new WebSocketServer({ noServer: true });
    const guestHttp = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          host: req.headers.host,
          origin: req.headers.origin ?? null,
          referer: req.headers.referer ?? null
        })
      );
    });
    // Mimics ZeroNetX's strict UiRequest.actionWebsocket() same-origin check: origin_host must equal HTTP_HOST
    guestHttp.on("upgrade", (req, sock, head) => {
      const origin = req.headers.origin || "";
      const host = req.headers.host || "";
      const originHost = origin.includes("://") ? origin.split("://", 2)[1] : origin;
      if (origin && originHost !== host) {
        sock.write(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\nInvalid origin: ${origin} (host: ${host})`);
        sock.destroy();
        return;
      }
      guestWss.handleUpgrade(req, sock, head, (ws) => {
        ws.send(JSON.stringify({ host, origin }));
        ws.on("message", (msg) => ws.send(`echo:${msg.toString()}`));
      });
    });

    await new Promise<void>((resolve) => guestHttp.listen(0, "127.0.0.1", resolve));
    const guestPort = (guestHttp.address() as net.AddressInfo).port;

    try {
      handle = await createKernboxServer({
        port: 0,
        host: "127.0.0.1",
        appOrigin: "https://kernbox.example.com",
        dataDir: path.join(tmpDir, "data"),
        distroCacheDir: path.join(tmpDir, "cache"),
        oidc: null,
        allowDevAuth: true,
        idleTimeoutMs: 0
      });

      handle.vmManager.connectToGuestPort = async () => wrapTcpAsGuestSocket(guestPort);
      handle.vmManager.fetchFromGuest = async (_uid, _id, port, subPath, init) => {
        const hdrs: Record<string, string> = {};
        if (init?.headers instanceof Headers) {
          init.headers.forEach((v, k) => {
            hdrs[k] = v;
          });
        }
        const host = hdrs.host || `127.0.0.1:${port}`;
        const raw = await rawHttpRequest({
          port: guestPort,
          method: init?.method || "GET",
          path: subPath,
          host,
          headers: hdrs
        });
        return new Response(raw.body, { status: raw.status, headers: { "Content-Type": "application/json" } });
      };

      const sessionJwt = await handle.auth.signSession({
        id: "alice",
        username: "alice",
        name: "Alice",
        authMode: "oidc"
      });
      const primaryCookie = `__Host-kernbox_session=${encodeURIComponent(sessionJwt)}`;

      const instRes = await rawHttpRequest({
        port: handle.port,
        method: "POST",
        path: "/api/instances",
        host: "kernbox.example.com",
        headers: { Cookie: primaryCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "znx-box", distro: "alpine" })
      });
      assert.equal(instRes.status, 201);
      const instId = JSON.parse(instRes.body).instance.id;

      // Bind public route with preserveHost: false (default for ZeroNetX)
      const bind1 = await rawHttpRequest({
        port: handle.port,
        method: "POST",
        path: `/api/instances/${instId}/domains`,
        host: "kernbox.example.com",
        headers: { Cookie: primaryCookie, "Content-Type": "application/json" },
        body: JSON.stringify({
          hostname: "zeronet.example.com",
          port: guestPort,
          access: "public",
          preserveHost: false
        })
      });
      assert.equal(bind1.status, 201);

      // 1. HTTP same-domain Origin & Referer are rewritten to 127.0.0.1:<port>
      const httpSame = await rawHttpRequest({
        port: handle.port,
        path: "/ZeroNet-Internal/test",
        host: "zeronet.example.com",
        headers: {
          Origin: "https://zeronet.example.com",
          Referer: "https://zeronet.example.com/1HELLo/?foo=1"
        }
      });
      assert.equal(httpSame.status, 200);
      assert.deepEqual(JSON.parse(httpSame.body), {
        host: `127.0.0.1:${guestPort}`,
        origin: `http://127.0.0.1:${guestPort}`,
        referer: `http://127.0.0.1:${guestPort}/1HELLo/?foo=1`
      });

      // 2. HTTP third-party Origin is NOT rewritten (guest retains CSRF visibility)
      const httpCross = await rawHttpRequest({
        port: handle.port,
        path: "/ZeroNet-Internal/test",
        host: "zeronet.example.com",
        headers: { Origin: "https://evil.example.org" }
      });
      assert.equal(httpCross.status, 200);
      assert.equal(JSON.parse(httpCross.body).origin, "https://evil.example.org");

      // 3. WebSocket with same-domain Origin succeeds against strict Origin==Host guest server!
      const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/Websocket?wrapper_key=abc`, {
        headers: {
          Host: "zeronet.example.com",
          Origin: "https://zeronet.example.com"
        }
      });
      const firstMsg = await new Promise<string>((resolve, reject) => {
        ws.once("message", (data) => resolve(data.toString()));
        ws.once("error", reject);
      });
      assert.deepEqual(JSON.parse(firstMsg), {
        host: `127.0.0.1:${guestPort}`,
        origin: `http://127.0.0.1:${guestPort}`
      });
      ws.close();

      // 4. WebSocket from third-party Origin on public route is NOT rewritten and still rejected by guest with 403!
      const evilStatus = await new Promise<number>((resolve, reject) => {
        const badWs = new WebSocket(`ws://127.0.0.1:${handle.port}/Websocket?wrapper_key=abc`, {
          headers: {
            Host: "zeronet.example.com",
            Origin: "https://evil.example.org"
          }
        });
        badWs.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
        badWs.once("open", () => {
          badWs.close();
          reject(new Error("Expected guest to reject third-party Origin"));
        });
      });
      assert.equal(evilStatus, 403);

      // 5. Bind a route with preserveHost: true and verify external Host & Origin are preserved untouched
      const bind2 = await rawHttpRequest({
        port: handle.port,
        method: "POST",
        path: `/api/instances/${instId}/domains`,
        host: "kernbox.example.com",
        headers: { Cookie: primaryCookie, "Content-Type": "application/json" },
        body: JSON.stringify({
          hostname: "preserved.example.com",
          port: guestPort,
          access: "public",
          preserveHost: true
        })
      });
      assert.equal(bind2.status, 201);

      const wsPreserved = new WebSocket(`ws://127.0.0.1:${handle.port}/Websocket`, {
        headers: {
          Host: "preserved.example.com",
          Origin: "https://preserved.example.com"
        }
      });
      const preservedMsg = await new Promise<string>((resolve, reject) => {
        wsPreserved.once("message", (data) => resolve(data.toString()));
        wsPreserved.once("error", reject);
      });
      assert.deepEqual(JSON.parse(preservedMsg), {
        host: "preserved.example.com",
        origin: "https://preserved.example.com"
      });
      wsPreserved.close();
    } finally {
      if (handle) await handle.close();
      guestWss.close();
      await new Promise<void>((resolve) => guestHttp.close(() => resolve()));
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
