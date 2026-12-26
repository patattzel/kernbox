import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { SignJWT } from "jose";
import { loadConfig } from "../src/server/config.js";
import { createKernboxServer } from "../src/server/index.js";
import { safeUserDirName } from "../src/server/storage.js";

const execFileAsync = promisify(execFile);

test("Cloudron v0.18.1 env vars & start.sh preserve existing OIDC behavior without enabling Local Auth or Auto-Hibernate", async () => {
  const tmpData = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-upg-env-"));
  const keys = [
    "DATA_DIR",
    "CLOUDRON_APP_ORIGIN",
    "CLOUDRON_OIDC_ISSUER",
    "CLOUDRON_OIDC_CLIENT_ID",
    "CLOUDRON_OIDC_CLIENT_SECRET",
    "CLOUDRON_PROXY_IP",
    "CLOUDRON_ALIAS_DOMAINS",
    "LOCAL_AUTH_ENABLED",
    "ALLOW_DEV_AUTH",
    "DEFAULT_AUTO_HIBERNATE",
    "MAX_OCI_IMPORT_MB",
    "WAKE_TIMEOUT_MS",
    "PUBLIC_WAKE_RATE_LIMIT"
  ];
  const prev: Record<string, string | undefined> = {};
  for (const k of keys) prev[k] = process.env[k];

  try {
    // Verify start.sh has valid bash syntax and preserves an existing /app/data/env.sh
    await execFileAsync("bash", ["-n", path.resolve(process.cwd(), "start.sh")]);
    const startSh = await fsp.readFile(path.resolve(process.cwd(), "start.sh"), "utf8");
    assert.match(startSh, /if \[\[ ! -f \/app\/data\/env\.sh \]\]; then/);
    assert.match(startSh, /export LOCAL_AUTH_ENABLED="\$\{LOCAL_AUTH_ENABLED:-false\}"/);

    // Simulate exact v0.18.1 Cloudron environment (none of the new v0.19/v0.20 env vars set)
    process.env.DATA_DIR = tmpData;
    process.env.CLOUDRON_APP_ORIGIN = "https://kernbox.example.org";
    process.env.CLOUDRON_OIDC_ISSUER = "https://my.example.org/openid";
    process.env.CLOUDRON_OIDC_CLIENT_ID = "cloudron-client-123";
    process.env.CLOUDRON_OIDC_CLIENT_SECRET = "cloudron-secret-456";
    process.env.CLOUDRON_PROXY_IP = "172.18.0.1";
    process.env.CLOUDRON_ALIAS_DOMAINS = "*.apps.example.org,zeronet.example.org";
    delete process.env.LOCAL_AUTH_ENABLED;
    delete process.env.ALLOW_DEV_AUTH;
    delete process.env.DEFAULT_AUTO_HIBERNATE;
    delete process.env.MAX_OCI_IMPORT_MB;
    delete process.env.WAKE_TIMEOUT_MS;
    delete process.env.PUBLIC_WAKE_RATE_LIMIT;

    const cfg = loadConfig();
    assert.ok(cfg.oidc, "Cloudron OIDC must remain active");
    assert.equal(cfg.oidc.providerName, "Cloudron");
    assert.equal(cfg.oidc.clientAuthMethod, "client_secret_post");
    assert.equal(cfg.oidc.scopes, "openid profile email");
    assert.equal(cfg.localAuth.enabled, false, "Local Auth must stay disabled by default on Cloudron");
    assert.equal(cfg.allowDevAuth, false, "Dev Auth must stay disabled when Cloudron OIDC is active");
    assert.equal(cfg.defaultAutoHibernate, false, "Auto-Hibernate must stay opt-in for existing Cloudron installs");
    assert.equal(cfg.maxOciImportBytes, 1536 * 1024 * 1024);
    assert.equal(cfg.previewWildcardDomain, "apps.example.org");
    assert.deepEqual(cfg.cloudronProxyIps, ["172.18.0.1"]);
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    await fsp.rm(tmpData, { recursive: true, force: true }).catch(() => {});
  }
});

test("In-place upgrade from v0.18.1 /app/data preserves sessions, PATs, stateless MCP, instances, templates, domains, and legacy fbdev snapshots", async () => {
  const tmpData = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-upg-e2e-"));
  const bundledDistroDir = path.resolve(process.cwd(), "distros-cache");

  // 1. Seed a realistic v0.18.1 /app/data tree BEFORE starting the v0.20.0 server
  const sessionSecretHex = crypto.randomBytes(32).toString("hex");
  await fsp.writeFile(path.join(tmpData, ".session-secret"), sessionSecretHex + "\n", { mode: 0o600 });

  const cloudronSub = "oidc-user-42";
  const userDirName = safeUserDirName(cloudronSub);
  const instId = "legacy-desk-1a2b3c4d";
  const instDir = path.join(tmpData, "users", userDirName, "instances", instId);
  await fsp.mkdir(path.join(instDir, "work"), { recursive: true });
  await fsp.writeFile(path.join(instDir, "work", "existing.txt"), "preserved-from-v0.18.1\n", "utf8");

  // Exact v0.18.1 instance meta.json (NO desktopBackend, autoHibernate, idleTimeoutMinutes, wakeOnRequest, ociImage, customDistroFile)
  const v018Meta = {
    id: instId,
    userId: cloudronSub,
    name: "legacy-desk",
    distro: "alpine",
    computeMode: "server",
    desktop: true,
    desktopSize: "800x600",
    browserGpu: false,
    browserAudio: true,
    browserCamera: false,
    browserSerial: false,
    browserUsb: false,
    browserBluetooth: false,
    memoryMiB: 256,
    cpus: 1,
    swapMode: "zram",
    diskSizeGiB: 4,
    network: false,
    egressPolicy: { mode: "unrestricted", domains: [] },
    sharedMount: "off",
    allowGuestShare: false,
    keepAlive: false,
    autoStartOnBoot: false,
    startupCommand: "",
    tailscale: { enabled: false, hostname: "", controlURL: "", exitNode: "", acceptRoutes: false, ephemeral: false },
    netbird: { enabled: false, hostname: "", managementURL: "", forceRelay: true, disableDns: false, blockInbound: false },
    createdAt: "2026-12-20T10:00:00.000Z",
    updatedAt: "2026-12-20T10:00:00.000Z"
  };
  await fsp.writeFile(path.join(instDir, "meta.json"), JSON.stringify(v018Meta, null, 2) + "\n", { mode: 0o600 });

  // Exact v0.18.1 template meta.json (NO desktopBackend, ociImage, customDistroFile)
  const tplId = "legacy-tpl-a1b2c3d4";
  const tplDir = path.join(tmpData, "templates", tplId);
  await fsp.mkdir(tplDir, { recursive: true });
  await fsp.writeFile(path.join(tplDir, "kwdata.img"), Buffer.alloc(1024));
  const v018TplMeta = {
    id: tplId,
    ownerId: cloudronSub,
    ownerName: "Legacy Admin",
    name: "legacy-alpine-tpl",
    description: "Created on v0.18.1",
    shared: true,
    distro: "alpine",
    computeMode: "server",
    desktop: true,
    desktopSize: "1024x640",
    browserGpu: false,
    browserAudio: true,
    browserCamera: false,
    browserSerial: false,
    browserUsb: false,
    browserBluetooth: false,
    sharedMount: "off",
    allowGuestShare: false,
    memoryMiB: 512,
    cpus: 2,
    swapMode: "zram",
    diskSizeGiB: 4,
    network: true,
    egressPolicy: { mode: "unrestricted", domains: [] },
    keepAlive: false,
    startupCommand: "",
    includeWork: false,
    recipe: "apk add --no-cache curl",
    diskBytes: 1024,
    createdAt: "2026-12-20T10:00:00.000Z",
    updatedAt: "2026-12-20T10:00:00.000Z",
    builtAt: "2026-12-20T10:01:00.000Z"
  };
  await fsp.writeFile(path.join(tplDir, "meta.json"), JSON.stringify(v018TplMeta, null, 2) + "\n", { mode: 0o600 });

  // Exact v0.18.1 tokens.json with pre-existing kbx_ PAT
  const legacyRawPat = `kbx_${crypto.randomBytes(24).toString("hex")}`;
  const legacyPatHash = crypto.createHash("sha256").update(legacyRawPat, "utf8").digest("hex");
  await fsp.writeFile(
    path.join(tmpData, "tokens.json"),
    JSON.stringify(
      {
        version: 1,
        tokens: [
          {
            id: "tok_legacy_018",
            userId: cloudronSub,
            username: "legacyadmin",
            displayName: "Legacy Admin",
            name: "Pre-upgrade Rakazo PAT",
            prefix: legacyRawPat.slice(0, 12),
            hash: legacyPatHash,
            scope: "full",
            createdAt: "2026-12-20T10:00:00.000Z",
            expiresAt: null,
            lastUsedAt: null
          }
        ]
      },
      null,
      2
    ) + "\n",
    { mode: 0o600 }
  );

  // Exact v0.18.1 domains.json
  await fsp.writeFile(
    path.join(tmpData, "domains.json"),
    JSON.stringify(
      {
        version: 1,
        routes: [
          {
            id: "dom_legacy1234",
            hostname: "app.example.org",
            userId: cloudronSub,
            instanceId: instId,
            port: 8080,
            access: "private",
            preserveHost: false,
            createdAt: "2026-12-20T10:00:00.000Z"
          }
        ]
      },
      null,
      2
    ) + "\n",
    { mode: 0o600 }
  );

  // Sign an existing v0.18.1 OIDC session JWT cookie (WITHOUT `role` claim)
  const legacySessionJwt = await new SignJWT({
    username: "legacyadmin",
    name: "Legacy Admin",
    email: "legacy@example.org",
    authMode: "oidc"
  })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(cloudronSub)
    .setIssuedAt()
    .setExpirationTime("7d")
    .sign(Buffer.from(sessionSecretHex, "hex"));

  let handle: Awaited<ReturnType<typeof createKernboxServer>> | null = null;
  try {
    handle = await createKernboxServer({
      port: 0,
      host: "127.0.0.1",
      appOrigin: "http://127.0.0.1",
      dataDir: tmpData,
      bundledDistroDir,
      distroCacheDir: path.join(tmpData, "cache", "distros"),
      webDistDir: path.resolve(process.cwd(), "dist", "web"),
      sessionSecret: Buffer.from(sessionSecretHex, "hex"),
      oidc: {
        issuer: "https://my.example.org/openid",
        clientId: "cloudron-client-123",
        clientSecret: "cloudron-secret-456",
        providerName: "Cloudron"
      },
      localAuth: { enabled: false, allowSignup: false, extraUsers: [] },
      allowDevAuth: false,
      defaultDevUser: "developer",
      allowPrivateNetwork: false,
      allowedPrivateHosts: [],
      maxInstancesPerUser: 12,
      maxRunningPerUser: 3,
      defaultMemoryMiB: 256,
      minMemoryMiB: 128,
      maxMemoryMiB: 1024,
      defaultCpus: 1,
      maxCpusPerInstance: 2,
      minDiskGiB: 1,
      defaultDiskGiB: 4,
      maxDiskGiB: 16,
      idleTimeoutMs: 30 * 60_000,
      defaultAutoHibernate: false,
      wakeTimeoutMs: 30_000,
      publicWakeRateLimitPerMin: 10,
      maxUploadBytes: 50 * 1024 * 1024,
      maxImportBytes: 500 * 1024 * 1024,
      maxOciImportBytes: 1536 * 1024 * 1024,
      maxSnapshotsPerInstance: 8,
      maxTemplatesPerUser: 16,
      blueprintBuildTimeoutMs: 10 * 60_000,
      previewWildcardDomain: "",
      cloudronAliasDomains: ["app.example.org"],
      cloudronProxyIps: [],
      allowedCustomDomains: ["app.example.org"],
      maxDomainsPerUser: 5,
      allowPublicDomainRoutes: true,
      wispMaxStreams: 128
    });

    const baseUrl = `http://127.0.0.1:${handle.port}`;
    const cookieHeader = `kernbox_session=${legacySessionJwt}`;
    const patHeader = `Bearer ${legacyRawPat}`;

    // 2. Existing v0.18.1 OIDC session cookie works immediately without re-login
    const statusRes = await fetch(`${baseUrl}/auth/status`, { headers: { cookie: cookieHeader } });
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as {
      authenticated: boolean;
      oidcEnabled: boolean;
      localAuthEnabled: boolean;
      devAuthEnabled: boolean;
      providerName: string;
    };
    assert.equal(statusJson.authenticated, true);
    assert.equal(statusJson.oidcEnabled, true);
    assert.equal(statusJson.localAuthEnabled, false);
    assert.equal(statusJson.devAuthEnabled, false);
    assert.equal(statusJson.providerName, "Cloudron");

    const meRes = await fetch(`${baseUrl}/api/me`, { headers: { cookie: cookieHeader } });
    assert.equal(meRes.status, 200);
    const meJson = (await meRes.json()) as {
      user: { id: string; username: string; authMode: string };
      limits: { localAuthEnabled: boolean; defaultAutoHibernate: boolean };
    };
    assert.equal(meJson.user.id, cloudronSub);
    assert.equal(meJson.user.username, "legacyadmin");
    assert.equal(meJson.user.authMode, "oidc");
    assert.equal(meJson.limits.localAuthEnabled, false);
    assert.equal(meJson.limits.defaultAutoHibernate, false);

    // 3. Existing v0.18.1 instance loads cleanly with safe defaults (fbdev, autoHibernate=false, no needsMigration)
    const listRes = await fetch(`${baseUrl}/api/instances`, { headers: { authorization: patHeader } });
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as {
      instances: Array<{
        id: string;
        desktop: boolean;
        desktopSize: string;
        desktopBackend: string;
        autoHibernate: boolean;
        idleTimeoutMinutes: number | null;
        wakeOnRequest: boolean;
        hasCustomRootfs: boolean;
        needsMigration: boolean;
      }>;
    };
    assert.equal(listJson.instances.length, 1);
    const inst = listJson.instances[0];
    assert.equal(inst.id, instId);
    assert.equal(inst.desktop, true);
    assert.equal(inst.desktopSize, "800x600");
    assert.equal(inst.desktopBackend, "fbdev");
    assert.equal(inst.autoHibernate, false);
    assert.equal(inst.idleTimeoutMinutes, null);
    assert.equal(inst.wakeOnRequest, true);
    assert.equal(inst.hasCustomRootfs, false);
    assert.equal(inst.needsMigration, false);

    // 4. Existing v0.18.1 template & custom domain route preserved intact
    const tplRes = await fetch(`${baseUrl}/api/templates`, { headers: { authorization: patHeader } });
    assert.equal(tplRes.status, 200);
    const tplJson = (await tplRes.json()) as { templates: Array<{ id: string; desktopBackend: string; isOwner: boolean }> };
    assert.equal(tplJson.templates.length, 1);
    assert.equal(tplJson.templates[0].id, tplId);
    assert.equal(tplJson.templates[0].desktopBackend, "fbdev");
    assert.equal(tplJson.templates[0].isOwner, true);

    const domRes = await fetch(`${baseUrl}/api/domains`, { headers: { authorization: patHeader } });
    assert.equal(domRes.status, 200);
    const domJson = (await domRes.json()) as { domains: Array<{ id: string; hostname: string; port: number }> };
    assert.equal(domJson.domains.length, 1);
    assert.equal(domJson.domains[0].hostname, "app.example.org");
    assert.equal(domJson.domains[0].port, 8080);

    // 5. Existing v0.18.1 stateless MCP client (Bearer kbx_..., protocolVersion 2025-03-26, NO Mcp-Session-Id) still works
    const mcpInit = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { authorization: patHeader, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "legacy-client", version: "1.0" } }
      })
    });
    assert.equal(mcpInit.status, 200);
    const mcpInitJson = (await mcpInit.json()) as { result: { protocolVersion: string } };
    assert.equal(mcpInitJson.result.protocolVersion, "2025-03-26");

    // Stateless tools/call WITHOUT Mcp-Session-Id header
    const mcpCall = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { authorization: patHeader, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "kernbox_list_instances", arguments: {} }
      })
    });
    assert.equal(mcpCall.status, 200);
    const mcpCallJson = (await mcpCall.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    assert.ok(!mcpCallJson.result.isError);
    assert.ok(mcpCallJson.result.content[0].text.includes(instId));

    // 6. Boot the upgraded v0.18.1 instance, verify /work/existing.txt, take a snapshot, strip `desktopBackend` from its
    //    snapshot meta.json to simulate a pre-upgrade v0.18.1 fbdev snapshot, toggle instance to wayland, and verify restoreSnapshot
    //    restores cleanly with desktopBackend="fbdev"!
    const startRes = await fetch(`${baseUrl}/api/instances/${instId}/start`, {
      method: "POST",
      headers: { authorization: patHeader }
    });
    assert.equal(startRes.status, 200);

    const execRes = await fetch(`${baseUrl}/api/instances/${instId}/exec`, {
      method: "POST",
      headers: { authorization: patHeader, "content-type": "application/json" },
      body: JSON.stringify({ shell: true, command: "cat /work/existing.txt && [ -c /dev/fb0 ] && echo FB0_OK" })
    });
    assert.equal(execRes.status, 200);
    const execJson = (await execRes.json()) as { exitCode: number; stdout: string };
    assert.equal(execJson.exitCode, 0);
    assert.ok(execJson.stdout.includes("preserved-from-v0.18.1"));
    assert.ok(execJson.stdout.includes("FB0_OK"));

    const snapCreate = await fetch(`${baseUrl}/api/instances/${instId}/snapshots`, {
      method: "POST",
      headers: { authorization: patHeader, "content-type": "application/json" },
      body: JSON.stringify({ name: "pre-upgrade-fbdev" })
    });
    assert.equal(snapCreate.status, 201);
    const snapJson = (await snapCreate.json()) as { snapshot: { id: string } };
    const snapId = snapJson.snapshot.id;

    // Strip `desktopBackend` from the snapshot's meta.json to mirror an exact v0.18.1 on-disk snapshot
    const snapMetaPath = path.join(instDir, "snapshots", snapId, "meta.json");
    const rawSnapMeta = JSON.parse(await fsp.readFile(snapMetaPath, "utf8")) as Record<string, unknown>;
    delete rawSnapMeta.desktopBackend;
    await fsp.writeFile(snapMetaPath, JSON.stringify(rawSnapMeta, null, 2) + "\n", { mode: 0o600 });

    // Stop, switch instance to wayland, then restore the legacy v0.18.1 fbdev snapshot
    await fetch(`${baseUrl}/api/instances/${instId}/stop`, { method: "POST", headers: { authorization: patHeader } });
    const patchRes = await fetch(`${baseUrl}/api/instances/${instId}`, {
      method: "PATCH",
      headers: { authorization: patHeader, "content-type": "application/json" },
      body: JSON.stringify({ desktopBackend: "wayland" })
    });
    assert.equal(patchRes.status, 200);

    const restoreRes = await fetch(`${baseUrl}/api/instances/${instId}/snapshots/${snapId}/restore`, {
      method: "POST",
      headers: { authorization: patHeader }
    });
    assert.equal(restoreRes.status, 200, `Legacy v0.18.1 fbdev snapshot restore failed: ${await restoreRes.clone().text()}`);
    const restoreJson = (await restoreRes.json()) as { instance: { status: string; desktopBackend: string } };
    assert.equal(restoreJson.instance.status, "running");
    assert.equal(restoreJson.instance.desktopBackend, "fbdev");

    const postRestoreExec = await fetch(`${baseUrl}/api/instances/${instId}/exec`, {
      method: "POST",
      headers: { authorization: patHeader, "content-type": "application/json" },
      body: JSON.stringify({ shell: true, command: "[ -c /dev/fb0 ] && echo RESTORED_FB0_OK" })
    });
    assert.equal(postRestoreExec.status, 200);
    const postRestoreJson = (await postRestoreExec.json()) as { exitCode: number; stdout: string };
    assert.equal(postRestoreJson.exitCode, 0);
    assert.ok(postRestoreJson.stdout.includes("RESTORED_FB0_OK"));

    await fetch(`${baseUrl}/api/instances/${instId}/stop`, { method: "POST", headers: { authorization: patHeader } });
  } finally {
    if (handle) {
      await handle.close();
    }
    await fsp.rm(tmpData, { recursive: true, force: true }).catch(() => {});
  }
});
