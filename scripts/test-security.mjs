// Runs against the compiled server, including inside the Cloudron image.
// Each test uses only synthetic identities, mocked registries or a loopback listener.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer as httpsServer } from "node:https";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { createKernboxServer } from "../dist/server/index.js";
import { randomBytes } from "node:crypto";
import dns from "node:dns";
import resolver from "node:dns/promises";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import express from "express";
import { AuthService } from "../dist/server/auth.js";
import { parseOciTokenTrust } from "../dist/server/config.js";
import { McpOAuthService } from "../dist/server/mcp-oauth.js";
import { canSendRegistryCredentials, importOciImageToExt4 } from "../dist/server/oci-importer.js";

const pair = "https://registry.example:8443=https://auth.example";
const trust = parseOciTokenTrust(pair);
test("OCI token trust requires a specific HTTPS pair, including ports", () => {
  assert.deepEqual(parseOciTokenTrust(""), []);
  const source = new URL("https://registry.example:8443");
  const token = new URL("https://auth.example/token");
  assert.ok(canSendRegistryCredentials(source, token, trust));
  assert.ok(!canSendRegistryCredentials(source, token));
  assert.ok(!canSendRegistryCredentials(new URL("https://registry.example"), token, trust));
  assert.ok(!canSendRegistryCredentials(source, new URL("https://auth.example:8443"), trust));
  for (const value of ["https://auth.example", pair + "/token", pair + "?query", pair + "#fragment",
    pair.replace("auth.", "*.auth."), pair.replace("auth.", "user@auth."), pair.replace("https:", "http:")]) {
    assert.throws(() => parseOciTokenTrust(value), /OCI_TRUSTED_TOKEN_ORIGINS/);
  }
});

test("OCI transport dials only approved DNS answers and preserves the Host header at each hop", async t => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.headers.host);
    if (requests.length === 1) res.writeHead(307, { location: "/next" });
    else res.writeHead(404);
    res.end();
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const host = "localhost:" + server.address().port;
  const approved = t.mock.method(resolver, "lookup", async name => {
    assert.equal(name, "localhost");
    return [{ address: "127.0.0.1", family: 4 }];
  });
  const unpinned = t.mock.method(dns, "lookup", () => { throw Error("unexpected second DNS lookup"); });
  await assert.rejects(importOciImageToExt4({
    image: host + "/test/image", allowInsecureHttp: true, allowPrivateNetwork: true, outputExt4Path: "unused"
  }), /HTTP 404/);
  assert.deepEqual(requests, [host, host]);
  assert.equal(approved.mock.callCount(), 2);
  assert.equal(unpinned.mock.callCount(), 0);
  await assert.rejects(importOciImageToExt4({
    image: host + "/test/image", outputExt4Path: "unused"
  }), /Blocked private IP/);
  assert.equal(requests.length, 2);
});

test("token redirects stay on their original service, while registry downloads can redirect without credentials", async t => {
  t.mock.method(resolver, "lookup", async () => [{ address: "127.0.0.1", family: 4 }]);
  const opts = { image: "registry.example:8443/test/image", allowPrivateNetwork: true, tokenTrust: trust,
    auth: { username: "fixture", password: "fixture" }, outputExt4Path: "unused" };
  const calls = [];
  let crossOrigin = true;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const target = new URL(url);
    const scheme = init.headers.get("authorization")?.split(" ")[0] || "none";
    calls.push([target.hostname, scheme]);
    if (target.hostname === "registry.example") {
      if (scheme === "Bearer") return new Response(null, { status: 307, headers: { location: "https://cdn.example/data" } });
      return new Response(null, { status: 401, headers: { "www-authenticate": 'Bearer realm="https://auth.example/token"' } });
    }
    if (target.pathname === "/token") return new Response(null, { status: 302, headers: { location: "/continue" } });
    if (target.pathname === "/continue") {
      if (crossOrigin) return new Response(null, { status: 307, headers: { location: "https://other.example/token" } });
      return Response.json({ token: "fixture" });
    }
    return new Response(null, { status: 404 });
  });
  for (const auth of [opts.auth, undefined]) {
    calls.length = 0;
    await assert.rejects(importOciImageToExt4({ ...opts, auth }), /cross-origin OCI token redirect/);
    const scheme = auth ? "Basic" : "none";
    assert.deepEqual(calls, [["registry.example", "none"], ["auth.example", scheme], ["auth.example", scheme]]);
  }
  crossOrigin = false;
  await assert.rejects(importOciImageToExt4(opts), /HTTP 404/);
  assert.deepEqual(calls.slice(-2), [["registry.example", "Bearer"], ["cdn.example", "none"]]);
});

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), "kbx-security-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const config = { dataDir, appOrigin: "http://127.0.0.1", sessionSecret: randomBytes(32),
    cloudronProxyIps: [], localAuth: { enabled: true }, oidc: { providerName: "test" },
    mcpRegistrationEnabled: true, mcpAdminSubjects: ["operator-id"] };
  const oauth = new McpOAuthService(config);
  const auth = new AuthService(config);
  const app = express();
  app.use(oauth.createRouter(auth));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;
  const api = (path, opts) => fetch(origin + path, { redirect: "manual", ...opts });
  const session = async user => ({ origin: config.appOrigin, cookie: auth.sessionCookieName + "=" + await auth.signSession(user) });
  return { config, oauth, auth, api, session };
}

const meta = { client_name: "fixture", redirect_uris: ["https://client.example/cb"] };
const admin = "/api/admin/mcp/registrations";
test("MCP reclaims pending 0.21.2 slots after 15 minutes and protects confirmed and legacy clients", async t => {
  const { oauth, config, api, session } = await fixture(t);
  const createdAt = new Date(Date.now() - 16 * 60_000).toISOString();
  const record = { createdAt, lastUsedAt: createdAt, redirectUris: meta.redirect_uris };
  const clients = Array.from({ length: 32 }, (_, i) => ({ ...record, clientId: "pending-" + i, pendingUntil: Date.now() + 86400000 }));
  clients.push({ ...record, clientId: "legacy" }, { ...record, clientId: "used", lastUsedAt: new Date().toISOString() });
  await writeFile(join(config.dataDir, "oauth-clients.json"), JSON.stringify({ clients }));
  const start = Date.now();
  const fresh = await oauth.registerClient(meta);
  assert.equal(await oauth.getClient("pending-0"), null);
  const expires = (await oauth.getClient(fresh.client_id)).pendingUntil;
  assert.ok(expires >= start + 900000 && expires <= Date.now() + 900000);
  const headers = await session({ id: "operator-id", username: "qa", authMode: "oidc" });
  for (const id of ["legacy", "used"]) {
    assert.equal((await api(admin + "/" + id, { method: "DELETE", headers })).status, 409);
    assert.ok(await oauth.getClient(id));
  }
});

test("MCP operators can remove only idle pending entries and disable new registrations independently", async t => {
  const { config, oauth, auth, api, session } = await fixture(t);
  const client = await oauth.registerClient({ ...meta, token_endpoint_auth_method: "client_secret_basic" });
  const url = admin + "/" + client.client_id;
  const user = { username: "operator-id", authMode: "oidc", id: "other-id" };
  const headers = await session({ ...user, id: "operator-id" });
  assert.equal((await api(admin)).status, 401);
  for (const denied of [user, { ...user, id: "operator-id", authMode: "dev" }, { ...user, authMode: "local", role: "admin" }]) {
    assert.equal((await api(url, { method: "DELETE", headers: await session(denied) })).status, 403);
  }
  const info = await (await api(admin, { headers })).json();
  assert.equal(info.pending.length, 1);
  assert.deepEqual(Object.keys(info.pending[0]).sort(), ["busy", "expiresAt", "id", "name"]);
  assert.equal(info.pending[0].busy, false);
  const local = await auth.localUsers.createUser({ username: "operator", password: randomBytes(20).toString("hex"), role: "admin" });
  const localHeaders = await session({ id: local.id, username: local.username, role: "admin", authMode: "local" });
  assert.equal((await api(url, { method: "DELETE", headers: localHeaders })).status, 204);
  assert.equal(await new McpOAuthService(config).getClient(client.client_id), null);
  const next = await oauth.registerClient(meta);
  config.mcpRegistrationEnabled = false;
  const discovery = await (await api("/.well-known/oauth-authorization-server")).json();
  assert.equal(discovery.registration_endpoint, undefined);
  assert.equal((await api("/oauth/register", { method: "POST" })).status, 403);
  const query = new URLSearchParams({ client_id: next.client_id, response_type: "code", scope: "mcp:read",
    redirect_uri: meta.redirect_uris[0], code_challenge_method: "S256", code_challenge: "x".repeat(43) });
  const consent = await api("/oauth/authorize?" + query, { headers });
  assert.equal(consent.status, 200);
  assert.equal((await api(admin + "/" + next.client_id, { method: "DELETE", headers })).status, 409);
  assert.ok(await oauth.getClient(next.client_id));
});

test("admin writes require the exact configured origin through the full server middleware", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "kbx-security-"));
  const appOrigin = "https://admin.example:9443";
  const app = await createKernboxServer({ port: 0, host: "127.0.0.1", dataDir, appOrigin,
    localAuth: { enabled: true }, oidc: null, allowDevAuth: false, idleTimeoutMs: 0 });
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  const user = await app.auth.localUsers.createUser({ username: "operator", password: randomBytes(20).toString("hex"), role: "admin" });
  const cookie = app.auth.sessionCookieName + "=" + await app.auth.signSession({
    id: user.id, username: user.username, role: "admin", authMode: "local"
  });
  const { client_id } = await app.mcpOAuth.registerClient(meta);
  const url = "http://127.0.0.1:" + app.port;
  const write = (method, origin) => fetch(url + admin + (method === "PUT" ? "/pause" : "/" + client_id), {
    method, headers: { cookie, "content-type": "application/json", ...(origin ? { origin } : {}) },
    body: method === "PUT" ? JSON.stringify({ paused: false }) : undefined
  });
  for (const method of ["PUT", "DELETE"]) {
    for (const origin of [undefined, "null", url, "https://other.example", "https://admin.example", "http://admin.example:9443"]) {
      assert.equal((await write(method, origin)).status, 403, method + " " + origin);
    }
    assert.ok(await app.mcpOAuth.getClient(client_id));
    assert.equal((await write(method, appOrigin)).status, 204);
  }
  assert.equal(await app.mcpOAuth.getClient(client_id), null);
});

test("temporary pause protects existing clients, expires, and cannot override operator configuration", async t => {
  const { config, api, session, oauth } = await fixture(t);
  const headers = await session({ id: "operator-id", username: "qa", authMode: "oidc" });
  const client = await oauth.registerClient(meta);
  const change = (paused, h = headers) => api(admin + "/pause", { method: "PUT",
    headers: { ...h, "content-type": "application/json" }, body: JSON.stringify({ paused }) });
  const info = async () => (await api(admin, { headers })).json();
  const discover = async () => (await (await api("/.well-known/oauth-authorization-server")).json()).registration_endpoint;
  const register = () => api("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(meta) });
  assert.equal((await change(true, {})).status, 401);
  assert.equal((await change(true, await session({ id: "other", username: "qa", authMode: "oidc" }))).status, 403);
  assert.equal((await change("false")).status, 400);
  assert.equal((await change(true)).status, 204);
  const paused = await info();
  assert.equal(paused.enabled, false);
  assert.equal(await discover(), undefined);
  const blocked = await register();
  assert.equal(blocked.status, 503);
  assert.ok(Number(blocked.headers.get("retry-after")) > 0);
  assert.equal((await info()).rejected.paused, 1);
  assert.ok(await oauth.getClient(client.client_id));
  assert.equal((await change(true)).status, 204);
  assert.equal((await info()).pausedUntil, paused.pausedUntil);
  assert.equal((await change(false)).status, 204);
  assert.ok(await discover());
  assert.equal((await register()).status, 201);
  assert.equal((await change(true)).status, 204);
  const clock = t.mock.method(Date, "now", () => paused.pausedUntil + 60000);
  assert.equal((await info()).pausedUntil, null);
  assert.ok(await discover());
  clock.mock.restore();
  config.mcpRegistrationEnabled = false;
  assert.equal((await change(false)).status, 409);
  assert.equal((await register()).status, 403);
});

test("bad metadata consumes the source limit only and the panel reports aggregate pressure", async t => {
  const { api, session } = await fixture(t);
  const headers = await session({ id: "operator-id", username: "qa", authMode: "oidc" });
  const info = async () => (await api(admin, { headers })).json();
  const send = body => api("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  for (let i = 0; i < 7; i++) assert.equal((await send({})).status, 400);
  assert.equal((await send(meta)).status, 201);
  assert.equal((await send(meta)).status, 429);
  const data = await info();
  assert.equal(data.window.accepted, 1);
  assert.equal(data.rejected.limited, 1);
  assert.equal(data.pending.length, 1);
  assert.ok(!JSON.stringify(data).includes("127.0.0.1"));
  t.mock.method(Date, "now", () => data.window.nextExpiry + 1);
  assert.equal((await info()).window.accepted, 0);
  assert.equal((await send(meta)).status, 201);
});

test("OCI uses verified HTTPS for registry, token and download redirects with real sockets", async t => {
  const dir = await mkdtemp(join(tmpdir(), "kbx-security-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = join(dir, "key.pem"), cert = join(dir, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key,
    "-out", cert, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" });
  const tls = { key: await readFile(key), cert: await readFile(cert, "utf8") };
  const roots = getCACertificates("default");
  t.after(() => setDefaultCACertificates(roots));
  setDefaultCACertificates([tls.cert]);
  const seen = [];
  const listen = async (name, handler) => {
    const server = httpsServer(tls, (req, res) => {
      seen.push([name, req.socket.servername, req.headers.authorization?.split(" ")[0] || "none"]);
      handler(req, res);
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    return "https://localhost:" + server.address().port;
  };
  const cdn = await listen("cdn", (_req, res) => res.writeHead(404).end());
  let external = true;
  const issuer = await listen("issuer", (req, res) => {
    if (req.url.startsWith("/token")) res.writeHead(307, { location: "/continue" }).end();
    else if (external) res.writeHead(302, { location: cdn + "/invalid" }).end();
    else res.end(JSON.stringify({ token: "fixture" }));
  });
  const registry = await listen("registry", (req, res) => {
    if (!req.headers.authorization) res.writeHead(401, { "www-authenticate": 'Bearer realm="' + issuer + '/token"' }).end();
    else res.writeHead(307, { location: cdn + "/object" }).end();
  });
  const opts = { image: new URL(registry).host + "/test/image", auth: { username: "fixture", password: "dummy" },
    allowPrivateNetwork: true, outputExt4Path: "unused" };
  await assert.rejects(importOciImageToExt4(opts), /untrusted OCI token service/);
  assert.deepEqual(seen.splice(0), [["registry", "localhost", "none"]]);
  const trusted = { ...opts, tokenTrust: parseOciTokenTrust(registry + "=" + issuer) };
  for (const auth of [opts.auth, undefined]) {
    await assert.rejects(importOciImageToExt4({ ...trusted, auth }), /cross-origin OCI token redirect/);
    const scheme = auth ? "Basic" : "none";
    assert.deepEqual(seen.splice(0), [["registry", "localhost", "none"], ["issuer", "localhost", scheme], ["issuer", "localhost", scheme]]);
  }
  external = false;
  await assert.rejects(importOciImageToExt4(trusted), /HTTP 404/);
  assert.deepEqual(seen, [["registry", "localhost", "none"], ["issuer", "localhost", "Basic"],
    ["issuer", "localhost", "Basic"], ["registry", "localhost", "Bearer"], ["cdn", "localhost", "none"]]);
});


test("capacity rejections preserve the rolling budget and removing idle entries frees only storage", async t => {
  const { api, oauth, session } = await fixture(t);
  const headers = await session({ id: "operator-id", username: "qa", authMode: "oidc" });
  const info = async () => (await api(admin, { headers })).json();
  const send = () => api("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(meta) });
  for (let i = 0; i < 32; i++) await oauth.registerClient(meta);
  assert.equal((await send()).status, 503);
  const full = await info();
  assert.equal(full.rejected.capacity, 1);
  assert.equal(full.window.accepted, 0);
  const remove = id => api(admin + "/" + id, { method: "DELETE", headers });
  assert.equal((await remove(full.pending[0].id)).status, 204);
  const accepted = await send();
  assert.equal(accepted.status, 201);
  assert.equal((await remove((await accepted.json()).client_id)).status, 204);
  assert.equal((await info()).window.accepted, 1);
});
