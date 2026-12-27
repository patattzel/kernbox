// Runs against the compiled server, including inside the Cloudron image.
// Each test uses only synthetic identities, mocked registries or a loopback listener.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import dns from "node:dns";
import resolver from "node:dns/promises";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
  const session = async user => ({ cookie: auth.sessionCookieName + "=" + await auth.signSession(user) });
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
