import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/server/config.js";
import { allowedConsentScopes, parseOAuthScopeToTokenScope, McpOAuthService } from "../src/server/mcp-oauth.js";
import { canSendRegistryCredentials, importOciImageToExt4 } from "../src/server/oci-importer.js";

test("OCI credentials stay on the exact HTTPS registry or Docker Hub's own token service", async t => {
  const hub = new URL("https://registry-1.docker.io");
  const dockerAuth = new URL("https://auth.docker.io/token");
  assert.ok(canSendRegistryCredentials(hub, dockerAuth));
  assert.ok(canSendRegistryCredentials(hub, new URL("/token", hub)));
  assert.ok(!canSendRegistryCredentials(new URL("https://registry.example"), dockerAuth));
  for (const realm of ["http://auth.docker.io", "https://auth.docker.io.example", "https://auth.docker.io:444", "https://user@auth.docker.io"]) {
    assert.ok(!canSendRegistryCredentials(hub, new URL(realm)));
  }
  const mock = t.mock.method(globalThis, "fetch", async () => new Response(null, {
    status: 401, headers: { "www-authenticate": 'Bearer realm="https://token.invalid/token"' }
  }));
  await assert.rejects(importOciImageToExt4({
    image: "127.0.0.1:5555/test/image:latest", allowPrivateNetwork: true,
    auth: { username: "fixture", password: "fixture" }, outputExt4Path: "unused"
  }), /untrusted OCI token service/);
  assert.equal(mock.mock.callCount(), 1);
});

test("registration preserves all legacy clients at capacity and expires only pending clients", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "kernbox-dcr-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const config = { ...loadConfig(), dataDir };
  const body = { redirect_uris: ["https://client.example/cb"] };
  const createdAt = "2020-01-01T00:00:00Z";
  const clients = Array.from({ length: 128 }, (_, i) => ({
    clientId: "legacy-" + i, clientName: "client", createdAt, lastUsedAt: createdAt,
    redirectUris: body.redirect_uris, tokenEndpointAuthMethod: "none", pendingUntil: undefined as number | undefined
  }));
  const save = () => writeFile(path.join(dataDir, "oauth-clients.json"), JSON.stringify({ clients }));
  await save();
  const full = new McpOAuthService(config);
  await assert.rejects(full.registerClient(body), /capacity/);
  assert.ok(await full.getClient("legacy-0"));
  clients[127].pendingUntil = Date.now() - 100;
  await save();
  const fresh = new McpOAuthService(config);
  const registrations = await Promise.allSettled([fresh.registerClient(body), fresh.registerClient(body)]);
  assert.equal(registrations.filter(r => r.status === "fulfilled").length, 1);
  const reloaded = new McpOAuthService(config);
  assert.ok(await reloaded.getClient("legacy-0"));
  assert.equal(await reloaded.getClient("legacy-127"), null);
  clients.length = 32;
  for (const client of clients) {
    client.createdAt = new Date().toISOString();
    client.pendingUntil = Date.now() + 60_000;
  }
  await save();
  await assert.rejects(new McpOAuthService(config).registerClient(body), /capacity/);
});

test("MCP consent allows narrowing and fails closed on malformed scopes", () => {
  assert.deepEqual(allowedConsentScopes("full"), ["read", "exec", "full"]);
  assert.deepEqual(allowedConsentScopes("read"), ["read"]);
  assert.equal(parseOAuthScopeToTokenScope("mcp:exec mcp:read"), "exec");
  assert.equal(parseOAuthScopeToTokenScope(undefined, "read"), "read");
  for (const value of ["", "mcp:read unknown", ["mcp:full"]]) {
    assert.equal(parseOAuthScopeToTokenScope(value), null);
  }
});
