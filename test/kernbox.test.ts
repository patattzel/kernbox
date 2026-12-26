import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import zlib from "node:zlib";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { readKwsparse } from "unkernel/node";
import { WebSocket } from "ws";
import { exportInstanceArchive, extractInstanceArchive } from "../src/server/archive.js";
import { patchElf64Buffer } from "../src/server/arm64-compat.js";
import { loadConfig } from "../src/server/config.js";
import {
  diffFramebuffer,
  DISPLAY_PKT_FULL,
  DISPLAY_PKT_RECT,
  encodeDisplayFramePacket
} from "../src/server/display-stream.js";
import {
  DistroManager,
  GIB_BYTES,
  growExt4DiskImage,
  readDiskLogicalGiB,
  sanitizeDiskSizeGiB
} from "../src/server/distro-manager.js";
import { isHostAllowedByEgressPolicy, matchesDomainRule, sanitizeEgressPolicy } from "../src/server/egress-policy.js";
import { parseProcNetTcpListeningPorts } from "../src/server/guest-cli.js";
import { createKernboxServer, type KernboxServerHandle } from "../src/server/index.js";
import { isBlockedIp, SafeWispServer } from "../src/server/safe-wisp.js";
import { SnapshotStore } from "../src/server/snapshots.js";
import { InstanceStorage, safeUserDirName } from "../src/server/storage.js";

class CookieClient {
  private cookie = "";
  constructor(private readonly baseUrl: string) {}

  get cookieHeader(): string {
    return this.cookie;
  }

  async fetch(urlPath: string, init?: RequestInit): Promise<Response> {
    const headers = new Headers(init?.headers ?? {});
    if (this.cookie) headers.set("cookie", this.cookie);
    const res = await fetch(`${this.baseUrl}${urlPath}`, {
      redirect: "manual",
      ...init,
      headers
    });
    const setCookies = res.headers.getSetCookie?.() ?? [];
    for (const sc of setCookies) {
      const pair = sc.split(";")[0];
      const eq = pair.indexOf("=");
      if (eq > 0) {
        const name = pair.slice(0, eq).trim();
        const val = pair.slice(eq + 1).trim();
        const map = new Map<string, string>();
        for (const p of this.cookie.split(";").map((s) => s.trim()).filter(Boolean)) {
          const idx = p.indexOf("=");
          if (idx > 0) map.set(p.slice(0, idx), p.slice(idx + 1));
        }
        if (val === "") map.delete(name);
        else map.set(name, val);
        this.cookie = [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
      }
    }
    return res;
  }

  async json<T>(urlPath: string, init?: RequestInit): Promise<{ status: number; data: T }> {
    const headers = new Headers(init?.headers ?? {});
    if (init?.body && typeof init.body === "string" && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    const res = await this.fetch(urlPath, { ...init, headers });
    const data = (await res.json()) as T;
    return { status: res.status, data };
  }
}

describe("SSRF-safe Wisp relay & IP filtering", () => {
  it("blocks private, loopback, Cloudron/Docker, metadata, and link-local IPs", () => {
    const blocked = [
      "127.0.0.1",
      "127.255.255.254",
      "10.0.0.1",
      "172.16.0.1",
      "172.18.0.1", // Cloudron Docker bridge
      "172.31.255.255",
      "192.168.1.1",
      "169.254.169.254", // cloud metadata
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "::1",
      "::",
      "::ffff:127.0.0.1",
      "::ffff:172.18.0.2",
      "::ffff:7f00:1",
      "0:0:0:0:0:0:0:1",
      "0:0:0:0:0:ffff:7f00:0001",
      "64:ff9b::127.0.0.1",
      "2002:7f00:0001::1",
      "100::1",
      "fc00::1",
      "fd12::1",
      "fe80::1"
    ];
    for (const ip of blocked) {
      assert.equal(isBlockedIp(ip), true, `Expected ${ip} to be blocked`);
    }

    const allowed = ["1.1.1.1", "8.8.8.8", "93.184.216.34", "172.32.0.1", "2606:4700:4700::1111"];
    for (const ip of allowed) {
      assert.equal(isBlockedIp(ip), false, `Expected ${ip} to be allowed`);
    }
  });

  it("rejects unauthorized Wisp clients and blocks loopback TCP CONNECT packets", async () => {
    const wisp = new SafeWispServer({ allowPrivateNetwork: false });
    await wisp.start();
    try {
      // 1. Missing token must fail upgrade with 403
      await assert.rejects(
        () =>
          new Promise<void>((resolve, reject) => {
            const ws = new WebSocket(wisp.url);
            ws.once("open", () => {
              ws.close();
              resolve();
            });
            ws.once("error", reject);
          })
      );

      // 2. Valid token receives handshake CONTINUE and blocks CONNECT to 127.0.0.1
      const closeReason = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(wisp.url, { headers: wisp.headers });
        let handshakeDone = false;
        ws.on("message", (raw) => {
          const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
          if (!handshakeDone) {
            assert.equal(buf[0], 0x03); // CONTINUE
            handshakeDone = true;
            // Send CONNECT (0x01) for streamId=1, type=TCP(1), port=3000, host="127.0.0.1"
            const hostBytes = Buffer.from("127.0.0.1", "utf8");
            const pkt = Buffer.alloc(5 + 3 + hostBytes.length);
            pkt[0] = 0x01;
            pkt.writeUInt32LE(1, 1);
            pkt[5] = 0x01;
            pkt.writeUInt16LE(3000, 6);
            hostBytes.copy(pkt, 8);
            ws.send(pkt);
            return;
          }
          if (buf[0] === 0x04 && buf.readUInt32LE(1) === 1) {
            ws.close();
            resolve(buf[5]);
          }
        });
        ws.once("error", reject);
      });
      assert.equal(closeReason, 0x48, "Expected Wisp close reason 0x48 (blocked by proxy)");

      // 3. UDP CONNECT (type=2) to cloud metadata IP 169.254.169.254:53 must also be blocked (0x48)
      const udpCloseReason = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(wisp.url, { headers: wisp.headers });
        let handshakeDone = false;
        ws.on("message", (raw) => {
          const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
          if (!handshakeDone) {
            assert.equal(buf[0], 0x03);
            handshakeDone = true;
            const hostBytes = Buffer.from("169.254.169.254", "utf8");
            const pkt = Buffer.alloc(5 + 3 + hostBytes.length);
            pkt[0] = 0x01;
            pkt.writeUInt32LE(2, 1);
            pkt[5] = 0x02; // UDP
            pkt.writeUInt16LE(53, 6);
            hostBytes.copy(pkt, 8);
            ws.send(pkt);
            return;
          }
          if (buf[0] === 0x04 && buf.readUInt32LE(1) === 2) {
            ws.close();
            resolve(buf[5]);
          }
        });
        ws.once("error", reject);
      });
      assert.equal(udpCloseReason, 0x48, "Expected Wisp UDP close reason 0x48 (blocked by proxy)");
    } finally {
      await wisp.close();
    }
  });
});

describe("Kernbox multi-user API, real unkernel VM lifecycle, storage & WebSocket PTY", () => {
  let tmpDir: string;
  let handle: KernboxServerHandle;
  let baseUrl: string;
  let wsBaseUrl: string;

  before(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-test-"));
    handle = await createKernboxServer({
      port: 0,
      host: "127.0.0.1",
      dataDir: path.join(tmpDir, "data"),
      distroCacheDir: path.join(tmpDir, "cache"),
      bundledDistroDir: path.resolve(process.cwd(), "distros-cache"),
      oidc: null,
      allowDevAuth: true,
      maxInstancesPerUser: 5,
      maxRunningPerUser: 2,
      defaultMemoryMiB: 128,
      minMemoryMiB: 64,
      maxMemoryMiB: 512,
      idleTimeoutMs: 0
    });
    baseUrl = `http://127.0.0.1:${handle.port}`;
    wsBaseUrl = `ws://127.0.0.1:${handle.port}`;
  });

  after(async () => {
    await handle.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it("exposes unauthenticated /health and requires auth on /api/*", async () => {
    const h = await fetch(`${baseUrl}/health`);
    assert.equal(h.status, 200);
    const body = (await h.json()) as { status: string; app: string };
    assert.equal(body.status, "ok");
    assert.equal(body.app, "kernbox");

    const unauth = await fetch(`${baseUrl}/api/instances`);
    assert.equal(unauth.status, 401);
  });

  it("rejects an immediate start at capacity before persisting a new VM", async () => {
    const user = new CookieClient(baseUrl);
    await user.json("/auth/dev-login", { method: "POST", body: JSON.stringify({ username: "quota" }) });
    const create = (name: string, autoStart = true) => user.json<{instance:{id:string}}>("/api/instances", {
      method: "POST", body: JSON.stringify({ name, autoStart, distro:"base", memoryMiB:128, cpus:1, network:false })
    });
    try {
      assert.equal((await create("slot-one")).status,201);
      assert.equal((await create("slot-two")).status,201);
      assert.equal((await create("blocked")).status,429);
      assert.equal((await create("later",false)).status,201);
      const { data } = await user.json<{instances:unknown[]}>("/api/instances");
      assert.equal(data.instances.length,3);
    } finally {
      const { data } = await user.json<{instances:{id:string}[]}>("/api/instances");
      for (const vm of data.instances) await user.fetch("/api/instances/" + vm.id, {method:"DELETE"});
    }
  });

  it("enforces strict multi-user isolation, path-traversal protection, real VM boot, /work sync, WS PTY scrollback, clone, and OS reset", async () => {
    const alice = new CookieClient(baseUrl);
    const bob = new CookieClient(baseUrl);

    const aLogin = await alice.json<{ user: { username: string } }>("/auth/dev-login", {
      method: "POST",
      body: JSON.stringify({ username: "alice" })
    });
    assert.equal(aLogin.status, 200);
    assert.equal(aLogin.data.user.username, "alice");

    const bLogin = await bob.json<{ user: { username: string } }>("/auth/dev-login", {
      method: "POST",
      body: JSON.stringify({ username: "bob" })
    });
    assert.equal(bLogin.status, 200);
    assert.equal(bLogin.data.user.username, "bob");

    // Alice creates and starts a real unkernel VM ("base" boots instantly with zero download)
    const created = await alice.json<{ instance: { id: string; status: string; distro: string } }>("/api/instances", {
      method: "POST",
      body: JSON.stringify({
        name: "alice-lab",
        distro: "base",
        memoryMiB: 128,
        network: false,
        autoStart: true
      })
    });
    assert.equal(created.status, 201);
    const instId = created.data.instance.id;
    assert.equal(created.data.instance.status, "running");

    // Bob must NOT see or touch Alice's instance
    const bobList = await bob.json<{ instances: unknown[] }>("/api/instances");
    assert.equal(bobList.data.instances.length, 0);

    const bobGet = await bob.json("/api/instances/" + instId);
    assert.equal(bobGet.status, 404);

    const bobStop = await bob.json(`/api/instances/${instId}/stop`, { method: "POST" });
    assert.equal(bobStop.status, 404);

    const bobFiles = await bob.json(`/api/instances/${instId}/files`);
    assert.equal(bobFiles.status, 404);

    // Bob cannot open WebSocket to Alice's instance
    await assert.rejects(
      () =>
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`${wsBaseUrl}/ws/instances/${instId}/terminals/default`, {
            headers: { cookie: bob.cookieHeader }
          });
          ws.once("open", () => {
            ws.close();
            resolve();
          });
          ws.once("error", reject);
        })
    );

    // Upload a file via REST API into Alice's /work
    const uploadRes = await alice.fetch(`/api/instances/${instId}/files/upload?path=greeting.txt`, {
      method: "PUT",
      body: "hello-from-cloudron-storage\n"
    });
    assert.equal(uploadRes.status, 201);

    // Path traversal must be rejected
    const traversalRes = await alice.fetch(`/api/instances/${instId}/files/download?path=../meta.json`);
    assert.equal(traversalRes.status, 400);

    // Dangling symlink upload escape must be rejected
    const workDir = handle.storage.instancePaths("dev:alice", instId).workDir;
    await fsp.symlink("/tmp/kernbox-should-never-exist", path.join(workDir, "dangling-escape"));
    const symlinkUpload = await alice.fetch(`/api/instances/${instId}/files/upload?path=dangling-escape`, {
      method: "PUT",
      body: "pwned"
    });
    assert.equal(symlinkUpload.status, 400);
    assert.equal(fs.existsSync("/tmp/kernbox-should-never-exist"), false);
    // Deleting the symlink itself is allowed and only removes the link
    const delLink = await alice.fetch(`/api/instances/${instId}/files?path=dangling-escape`, { method: "DELETE" });
    assert.equal(delLink.status, 200);

    // Cross-origin POST (CSRF) and cross-origin WS upgrade (CSWSH) must be rejected with 403
    const csrfRes = await alice.fetch(`/api/instances/${instId}/stop`, {
      method: "POST",
      headers: { origin: "https://evil.example" }
    });
    assert.equal(csrfRes.status, 403);

    await assert.rejects(
      () =>
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`${wsBaseUrl}/ws/instances/${instId}/terminals/default`, {
            headers: { cookie: alice.cookieHeader, origin: "https://evil.example" }
          });
          ws.once("open", () => {
            ws.close();
            resolve();
          });
          ws.once("error", reject);
        })
    );

    // Connect over WebSocket PTY, read /work/greeting.txt inside Linux, write /work/from-vm.txt, and write to /data/persist.txt
    let tabId = "";
    const firstOutput = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`${wsBaseUrl}/ws/instances/${instId}/terminals/default?cols=80&rows=24`, {
        headers: { cookie: alice.cookieHeader }
      });
      let acc = "";
      let sent = false;
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`Timed out waiting for PTY output; got: ${JSON.stringify(acc)}`));
      }, 15_000);

      ws.on("message", (data, isBinary) => {
        if (!isBinary) {
          const msg = JSON.parse(data.toString("utf8")) as { type: string; tabId?: string };
          if (msg.type === "ready" && msg.tabId) {
            tabId = msg.tabId;
            if (!sent) {
              sent = true;
              ws.send(
                Buffer.from(
                  'cat /work/greeting.txt && echo vm-wrote-this > /work/from-vm.txt && echo persisted-overlay > /data/persist.txt && printf "__KERNBOX_%s__\\n" DONE\n'
                )
              );
            }
          }
          return;
        }
        acc += Buffer.from(data as Buffer).toString("utf8");
        if (acc.includes("__KERNBOX_DONE__")) {
          clearTimeout(timer);
          ws.close();
          resolve(acc);
        }
      });
      ws.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert.ok(firstOutput.includes("hello-from-cloudron-storage"), `Expected uploaded file in guest output: ${firstOutput}`);
    assert.ok(tabId.startsWith("tab-"), `Expected tabId, got ${tabId}`);

    // Verify reconnect replays scrollback from the running shell
    const replayed = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`${wsBaseUrl}/ws/instances/${instId}/terminals/${tabId}`, {
        headers: { cookie: alice.cookieHeader }
      });
      let acc = "";
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`Timed out waiting for scrollback replay; got: ${JSON.stringify(acc)}`));
      }, 5000);
      ws.on("message", (data, isBinary) => {
        if (!isBinary) return;
        acc += Buffer.from(data as Buffer).toString("utf8");
        if (acc.includes("__KERNBOX_DONE__")) {
          clearTimeout(timer);
          ws.close();
          resolve(acc);
        }
      });
      ws.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    assert.ok(replayed.includes("__KERNBOX_DONE__"));

    // Verify file written by VM appears in Cloudron /work file browser API
    const dlRes = await alice.fetch(`/api/instances/${instId}/files/download?path=from-vm.txt`);
    assert.equal(dlRes.status, 200);
    assert.equal((await dlRes.text()).trim(), "vm-wrote-this");

    // Stop cleanly and restart -> verify /data/persist.txt survived in kwdata.img!
    const stopRes = await alice.json<{ instance: { status: string } }>(`/api/instances/${instId}/stop`, { method: "POST" });
    assert.equal(stopRes.status, 200);
    assert.equal(stopRes.data.instance.status, "stopped");

    const startRes = await alice.json<{ instance: { status: string } }>(`/api/instances/${instId}/start`, { method: "POST" });
    assert.equal(startRes.status, 200);
    assert.equal(startRes.data.instance.status, "running");

    const checkPersist = await handle.vmManager.execInInstance("dev:alice", instId, "cat", ["/data/persist.txt"]);
    assert.equal(checkPersist.stdout.trim(), "persisted-overlay");

    // Clone the instance -> verify clone has independent copy of /work/from-vm.txt
    const cloned = await alice.json<{ instance: { id: string; name: string } }>(`/api/instances/${instId}/clone`, {
      method: "POST",
      body: JSON.stringify({ name: "alice-clone" })
    });
    assert.equal(cloned.status, 201);
    const cloneId = cloned.data.instance.id;
    const cloneDl = await alice.fetch(`/api/instances/${cloneId}/files/download?path=from-vm.txt`);
    assert.equal(cloneDl.status, 200);
    assert.equal((await cloneDl.text()).trim(), "vm-wrote-this");

    // Reset OS with keepWork=true -> /work stays, /data/persist.txt is wiped
    const resetRes = await alice.json<{ instance: { status: string } }>(`/api/instances/${instId}/reset`, {
      method: "POST",
      body: JSON.stringify({ keepWork: true })
    });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.data.instance.status, "stopped");

    const stillThere = await alice.fetch(`/api/instances/${instId}/files/download?path=from-vm.txt`);
    assert.equal(stillThere.status, 200);

    await alice.json(`/api/instances/${instId}/start`, { method: "POST" });
    const afterReset = await handle.vmManager.execInInstance("dev:alice", instId, "sh", [
      "-c",
      "test -f /data/persist.txt && echo EXISTS || echo GONE"
    ]);
    assert.equal(afterReset.stdout.trim(), "GONE");

    // Delete both instances
    assert.equal((await alice.json(`/api/instances/${instId}`, { method: "DELETE" })).status, 200);
    assert.equal((await alice.json(`/api/instances/${cloneId}`, { method: "DELETE" })).status, 200);
  });

  it("boots Alpine Linux with overlay persistence and proxies guest HTTP preview over vsock", async () => {
    const alice = new CookieClient(baseUrl);
    await alice.json("/auth/dev-login", {
      method: "POST",
      body: JSON.stringify({ username: "alice-alpine" })
    });

    const created = await alice.json<{ instance: { id: string; status: string; distro: string } }>("/api/instances", {
      method: "POST",
      body: JSON.stringify({
        name: "alpine-box",
        distro: "alpine",
        memoryMiB: 192,
        cpus: 2,
        network: true,
        autoStart: true
      })
    });
    assert.equal(created.status, 201);
    const instId = created.data.instance.id;
    assert.equal(created.data.instance.distro, "alpine");
    assert.equal(created.data.instance.status, "running");

    // Verify real Alpine userland and SMP 2-CPU boot
    const rel = await handle.vmManager.execInInstance("dev:alice-alpine", instId, "cat", ["/etc/alpine-release"]);
    assert.equal(rel.exitCode, 0);
    assert.match(rel.stdout.trim(), /^\d+\.\d+/);

    const nproc = await handle.vmManager.execInInstance("dev:alice-alpine", instId, "nproc", []);
    assert.equal(nproc.exitCode, 0);
    assert.equal(nproc.stdout.trim(), "2");

    // Write a file into /etc (root overlay -> persisted in kwdata.img)
    const writeOverlay = await handle.vmManager.execInInstance("dev:alice-alpine", instId, "sh", [
      "-c",
      'sudo sh -c "echo kernbox-alpine-ok > /etc/kernbox-marker"'
    ]);
    assert.equal(writeOverlay.exitCode, 0);

    // Start a tiny nc-based HTTP responder on guest 127.0.0.1:8088 serving /work/index.html and test /preview/:id/8088/
    await alice.fetch(`/api/instances/${instId}/files/upload?path=index.html`, {
      method: "PUT",
      body: "<h1>Hello from Kernbox Guest</h1>"
    });
    const httpd = await handle.vmManager.execInInstance("dev:alice-alpine", instId, "sh", [
      "-c",
      'nohup sh -c \'BODY=$(cat /work/index.html); printf "HTTP/1.1 200 OK\\r\\nContent-Type: text/html\\r\\nContent-Length: %d\\r\\nConnection: close\\r\\n\\r\\n%s" "${#BODY}" "$BODY" | nc -l -p 8088 >/dev/null 2>&1\' </dev/null >/dev/null 2>&1 & sleep 0.2'
    ]);
    assert.equal(httpd.exitCode, 0, `httpd failed: ${httpd.stderr}`);

    const previewRes = await alice.fetch(`/preview/${instId}/8088/index.html`);
    assert.equal(previewRes.status, 200);
    const csp = previewRes.headers.get("content-security-policy") || "";
    assert.ok(csp.includes("sandbox") && !csp.includes("allow-same-origin"), `Expected sandboxed CSP without allow-same-origin, got: ${csp}`);
    assert.equal(await previewRes.text(), "<h1>Hello from Kernbox Guest</h1>");

    // Unreachable guest port must return HTTP 404 helper page (never 502 which Cloudflare intercepts)
    const closedPortRes = await alice.fetch(`/preview/${instId}/59999/`);
    assert.equal(closedPortRes.status, 404);
    assert.ok((await closedPortRes.text()).includes("Nothing listening on port 59999"));

    // Stop cleanly, restart, and verify /etc/kernbox-marker survived in Alpine overlay
    await alice.json(`/api/instances/${instId}/stop`, { method: "POST" });
    await alice.json(`/api/instances/${instId}/start`, { method: "POST" });

    const checkOverlay = await handle.vmManager.execInInstance("dev:alice-alpine", instId, "cat", ["/etc/kernbox-marker"]);
    assert.equal(checkOverlay.stdout.trim(), "kernbox-alpine-ok");

    assert.equal((await alice.json(`/api/instances/${instId}`, { method: "DELETE" })).status, 200);
  });

  it("encrypts per-user & instance secrets with AES-256-GCM, injects RAM-only into VM env + /run/kernbox/secrets, and isolates users", async () => {
    const alice = new CookieClient(baseUrl);
    const bob = new CookieClient(baseUrl);
    await alice.json("/auth/dev-login", { method: "POST", body: JSON.stringify({ username: "alice-sec" }) });
    await bob.json("/auth/dev-login", { method: "POST", body: JSON.stringify({ username: "bob-sec" }) });

    // 1. Set global user secret for Alice (write-only API must never return plaintext)
    const setGlobal = await alice.json<{ secret: { name: string; valueLength: number; value?: string } }>("/api/secrets/GLOBAL_TOKEN", {
      method: "PUT",
      body: JSON.stringify({ value: "super-secret-global-123" })
    });
    assert.equal(setGlobal.status, 200);
    assert.equal(setGlobal.data.secret.name, "GLOBAL_TOKEN");
    assert.equal(setGlobal.data.secret.value, undefined);

    // Reserved env names must be rejected
    const badName = await alice.json("/api/secrets/LD_PRELOAD", {
      method: "PUT",
      body: JSON.stringify({ value: "/evil.so" })
    });
    assert.equal(badName.status, 400);

    // Verify encrypted vault on disk does NOT contain plaintext
    const vaultRaw = await fsp.readFile(
      path.join(handle.config.dataDir, "users", path.basename(path.dirname(handle.storage.userInstancesDir("dev:alice-sec"))), "secrets.enc.json"),
      "utf8"
    );
    assert.equal(vaultRaw.includes("super-secret-global-123"), false, "Plaintext secret must never be stored on disk");

    // Bob must see 0 secrets
    const bobSecrets = await bob.json<{ secrets: unknown[] }>("/api/secrets");
    assert.equal(bobSecrets.data.secrets.length, 0);

    // 2. Start an instance for Alice and verify $GLOBAL_TOKEN + /run/kernbox/secrets/GLOBAL_TOKEN
    const created = await alice.json<{ instance: { id: string; secretCount: number } }>("/api/instances", {
      method: "POST",
      body: JSON.stringify({ name: "sec-box", distro: "base", memoryMiB: 128, cpus: 1, network: false, autoStart: true })
    });
    assert.equal(created.status, 201);
    const instId = created.data.instance.id;
    assert.equal(created.data.instance.secretCount, 1);

    const checkEnv = await handle.vmManager.execInInstance("dev:alice-sec", instId, "sh", [
      "-c",
      'printf "%s|%s" "$GLOBAL_TOKEN" "$(cat /run/kernbox/secrets/GLOBAL_TOKEN)"'
    ]);
    assert.equal(checkEnv.stdout, "super-secret-global-123|super-secret-global-123");

    // 3. Set instance-level override & live-verify /run/kernbox/secrets updates within 9p's 1s cache TTL
    const setOverride = await alice.json(`/api/instances/${instId}/secrets/GLOBAL_TOKEN`, {
      method: "PUT",
      body: JSON.stringify({ value: "instance-override-999" })
    });
    assert.equal(setOverride.status, 200);
    await new Promise((r) => setTimeout(r, 1100));

    const checkLive = await handle.vmManager.execInInstance("dev:alice-sec", instId, "sh", [
      "-c",
      'printf "%s|%s" "$GLOBAL_TOKEN" "$(cat /run/kernbox/secrets/GLOBAL_TOKEN)"'
    ]);
    assert.equal(checkLive.stdout, "instance-override-999|instance-override-999");

    // Read-only enforcement: guest cannot modify /run/kernbox/secrets
    const roAttempt = await handle.vmManager.execInInstance("dev:alice-sec", instId, "sh", [
      "-c",
      "echo tampered > /run/kernbox/secrets/GLOBAL_TOKEN 2>&1 || echo READONLY_OK"
    ]);
    assert.ok(roAttempt.stdout.includes("READONLY_OK"));

    // Cleanup
    assert.equal((await alice.json(`/api/instances/${instId}`, { method: "DELETE" })).status, 200);
    assert.equal((await alice.json("/api/secrets/GLOBAL_TOKEN", { method: "DELETE" })).status, 200);
  });

  it("rewrites ARMv8.3 LDAPR to ARMv8.0 LDAR via patchElf64Buffer and built-in kernbox-compat guest command", async () => {
    // Build a minimal valid synthetic ELF64 aarch64 binary with one SHF_EXECINSTR section containing LDAPR
    // + one non-exec .rodata section containing the same 4 bytes (must NOT be modified!)
    const elf = Buffer.alloc(64 + 16 + 16 + 3 * 64);
    elf[0] = 0x7f; elf[1] = 0x45; elf[2] = 0x4c; elf[3] = 0x46; // \x7fELF
    elf[4] = 2; // ELFCLASS64
    elf[5] = 1; // ELFDATA2LSB
    elf.writeUInt16LE(183, 18); // EM_AARCH64
    const shoff = 64 + 16 + 16;
    elf.writeBigUInt64LE(BigInt(shoff), 40);
    elf.writeUInt16LE(64, 58); // e_shentsize
    elf.writeUInt16LE(3, 60);  // e_shnum

    // .text at offset 64, size 16: ldapr w8, [x0] (0xb8bfc008), ldapr x1, [x2] (0xf8bfc041), nop (0xd503201f)
    elf.writeUInt32LE(0xb8bfc008, 64);
    elf.writeUInt32LE(0xf8bfc041, 68);
    elf.writeUInt32LE(0xd503201f, 72);
    // .rodata at offset 80, size 16: same bytes 0xb8bfc008 must remain untouched!
    elf.writeUInt32LE(0xb8bfc008, 80);

    // Section 1 (.text): SHF_EXECINSTR (0x4), offset 64, size 16
    elf.writeBigUInt64LE(0x6n, shoff + 64 + 8);
    elf.writeBigUInt64LE(64n, shoff + 64 + 24);
    elf.writeBigUInt64LE(16n, shoff + 64 + 32);
    // Section 2 (.rodata): SHF_ALLOC (0x2), offset 80, size 16
    elf.writeBigUInt64LE(0x2n, shoff + 128 + 8);
    elf.writeBigUInt64LE(80n, shoff + 128 + 24);
    elf.writeBigUInt64LE(16n, shoff + 128 + 32);

    const copy = Buffer.from(elf);
    const summary = patchElf64Buffer(copy);
    assert.equal(summary.patched, 2);
    assert.equal(copy.readUInt32LE(64), 0x88dffc08); // ldar w8, [x0]
    assert.equal(copy.readUInt32LE(68), 0xc8dffc41); // ldar x1, [x2]
    assert.equal(copy.readUInt32LE(72), 0xd503201f); // nop untouched
    assert.equal(copy.readUInt32LE(80), 0xb8bfc008); // .rodata untouched

    // Also test live `kernbox-compat` command inside an actual running Alpine VM
    const alice = new CookieClient(baseUrl);
    await alice.json("/auth/dev-login", { method: "POST", body: JSON.stringify({ username: "alice-compat" }) });
    const created = await alice.json<{ instance: { id: string } }>("/api/instances", {
      method: "POST",
      body: JSON.stringify({ name: "compat-box", distro: "alpine", memoryMiB: 192, cpus: 1, network: false, autoStart: true })
    });
    const instId = created.data.instance.id;

    // Upload the synthetic unpatched ELF into /work/test.elf and run `kernbox-compat /work/test.elf`
    const up = await alice.fetch(`/api/instances/${instId}/files/upload?path=test.elf`, {
      method: "PUT",
      body: elf
    });
    assert.equal(up.status, 201);

    const runCompat = await handle.vmManager.execInInstance("dev:alice-compat", instId, "kernbox-compat", ["/work/test.elf"]);
    assert.equal(runCompat.exitCode, 0, `kernbox-compat failed: ${runCompat.stderr}`);
    assert.ok(runCompat.stdout.includes("patched 2 ARMv8.3 LDAPR instructions"), runCompat.stdout);

    // Download patched binary and verify exact bytes
    const dl = await alice.fetch(`/api/instances/${instId}/files/download?path=test.elf`);
    const patchedBuf = Buffer.from(await dl.arrayBuffer());
    assert.equal(patchedBuf.readUInt32LE(64), 0x88dffc08);
    assert.equal(patchedBuf.readUInt32LE(68), 0xc8dffc41);
    assert.equal(patchedBuf.readUInt32LE(80), 0xb8bfc008);

    // Idempotent second run reports 0 instructions
    const runAgain = await handle.vmManager.execInInstance("dev:alice-compat", instId, "kernbox-compat", ["/work/test.elf"]);
    assert.equal(runAgain.exitCode, 0);
    assert.ok(runAgain.stdout.includes("already ARMv8.0-A compatible"));

    assert.equal((await alice.json(`/api/instances/${instId}`, { method: "DELETE" })).status, 200);
  });

  it("supports per-instance keepAlive (exempt from idle reaper) and autoStartOnBoot", async () => {
    const alice = new CookieClient(baseUrl);
    await alice.json("/auth/dev-login", { method: "POST", body: JSON.stringify({ username: "alice-keep" }) });

    // Create two base instances: one with keepAlive + autoStartOnBoot, one default
    const keepRes = await alice.json<{
      instance: { id: string; status: string; keepAlive: boolean; autoStartOnBoot: boolean };
    }>("/api/instances", {
      method: "POST",
      body: JSON.stringify({
        name: "always-on",
        distro: "base",
        memoryMiB: 128,
        cpus: 1,
        network: false,
        keepAlive: true,
        autoStartOnBoot: true,
        autoStart: true
      })
    });
    assert.equal(keepRes.status, 201);
    assert.equal(keepRes.data.instance.keepAlive, true);
    assert.equal(keepRes.data.instance.autoStartOnBoot, true);
    assert.equal(keepRes.data.instance.status, "running");

    const normalRes = await alice.json<{
      instance: { id: string; status: string; keepAlive: boolean; autoStartOnBoot: boolean };
    }>("/api/instances", {
      method: "POST",
      body: JSON.stringify({
        name: "ephemeral-box",
        distro: "base",
        memoryMiB: 128,
        cpus: 1,
        network: false,
        autoStart: true
      })
    });
    assert.equal(normalRes.status, 201);
    assert.equal(normalRes.data.instance.keepAlive, false);
    assert.equal(normalRes.data.instance.autoStartOnBoot, false);

    // Run idle reaper as if 2 hours elapsed with a 30-min timeout: normal instance stops, keepAlive instance stays running
    const futureMs = Date.now() + 2 * 60 * 60 * 1000;
    const reaped = await handle.vmManager.reapIdleInstances(futureMs, 30 * 60_000);
    assert.ok(reaped.includes(normalRes.data.instance.id), `Expected normal instance to be reaped: ${reaped}`);
    assert.equal(reaped.includes(keepRes.data.instance.id), false, "keepAlive instance must not be reaped");

    const keepView = await alice.json<{ instance: { status: string } }>(`/api/instances/${keepRes.data.instance.id}`);
    assert.equal(keepView.data.instance.status, "running");
    const normalView = await alice.json<{ instance: { status: string } }>(`/api/instances/${normalRes.data.instance.id}`);
    assert.equal(normalView.data.instance.status, "stopped");

    // Stop keepAlive instance, configure startupCommand = "sh /work/boot.sh", upload /work/boot.sh, and auto-boot
    await alice.json(`/api/instances/${keepRes.data.instance.id}/stop`, { method: "POST" });
    await alice.fetch(`/api/instances/${keepRes.data.instance.id}/files/upload?path=boot.sh`, {
      method: "PUT",
      body: "echo STARTUP_BOOT_OK > /work/boot-result.txt\necho STARTUP_TAB_BANNER\n"
    });
    const setStartup = await alice.json<{ instance: { startupCommand: string } }>(
      `/api/instances/${keepRes.data.instance.id}`,
      { method: "PATCH", body: JSON.stringify({ startupCommand: "sh /work/boot.sh" }) }
    );
    assert.equal(setStartup.status, 200);
    assert.equal(setStartup.data.instance.startupCommand, "sh /work/boot.sh");

    const bootedCount = await handle.vmManager.bootAutoStartInstances();
    assert.equal(bootedCount, 1);

    const keepAfterBoot = await alice.json<{ instance: { status: string; terminals: Array<{ id: string; title: string }> } }>(
      `/api/instances/${keepRes.data.instance.id}`
    );
    assert.equal(keepAfterBoot.data.instance.status, "running");
    assert.ok(
      keepAfterBoot.data.instance.terminals.some((t) => t.id === "startup" && t.title.includes("Startup")),
      `Expected startup tab in terminals: ${JSON.stringify(keepAfterBoot.data.instance.terminals)}`
    );

    // Wait briefly for /work/boot.sh to complete and verify its side effect + retained startup scrollback
    let bootResult = "";
    for (let i = 0; i < 30; i++) {
      const dl = await alice.fetch(`/api/instances/${keepRes.data.instance.id}/files/download?path=boot-result.txt`);
      if (dl.status === 200) {
        bootResult = (await dl.text()).trim();
        if (bootResult) break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(bootResult, "STARTUP_BOOT_OK");

    const normalAfterBoot = await alice.json<{ instance: { status: string } }>(`/api/instances/${normalRes.data.instance.id}`);
    assert.equal(normalAfterBoot.data.instance.status, "stopped");

    // PATCH can toggle keepAlive / autoStartOnBoot / startupCommand off cleanly
    const patched = await alice.json<{ instance: { keepAlive: boolean; autoStartOnBoot: boolean; startupCommand: string } }>(
      `/api/instances/${keepRes.data.instance.id}`,
      { method: "PATCH", body: JSON.stringify({ keepAlive: false, autoStartOnBoot: false, startupCommand: "" }) }
    );
    assert.equal(patched.status, 200);
    assert.equal(patched.data.instance.keepAlive, false);
    assert.equal(patched.data.instance.autoStartOnBoot, false);
    assert.equal(patched.data.instance.startupCommand, "");

    assert.equal((await alice.json(`/api/instances/${keepRes.data.instance.id}`, { method: "DELETE" })).status, 200);
    assert.equal((await alice.json(`/api/instances/${normalRes.data.instance.id}`, { method: "DELETE" })).status, 200);
  });

  it("exports & imports sparse .kernbox.tar.gz archives across users without leaking secrets, and serves public /share/:token links", async () => {
    const alice = new CookieClient(baseUrl);
    const bob = new CookieClient(baseUrl);
    await alice.json("/auth/dev-login", { method: "POST", body: JSON.stringify({ username: "alice-exp" }) });
    await bob.json("/auth/dev-login", { method: "POST", body: JSON.stringify({ username: "bob-imp" }) });

    // Set a user secret for Alice to guarantee exports NEVER leak secrets
    await alice.json("/api/secrets/DO_NOT_EXPORT", {
      method: "PUT",
      body: JSON.stringify({ value: "super-private-token-xyz" })
    });

    const created = await alice.json<{ instance: { id: string } }>("/api/instances", {
      method: "POST",
      body: JSON.stringify({
        name: "export-src",
        distro: "alpine",
        memoryMiB: 192,
        cpus: 1,
        network: false,
        keepAlive: true,
        startupCommand: "echo exported-startup-ok",
        autoStart: true
      })
    });
    assert.equal(created.status, 201);
    const srcId = created.data.instance.id;

    // Write both OS overlay file (/etc/export-marker) and nested /work file
    const wOverlay = await handle.vmManager.execInInstance("dev:alice-exp", srcId, "sh", [
      "-c",
      'sudo sh -c "echo overlay-survived > /etc/export-marker"'
    ]);
    assert.equal(wOverlay.exitCode, 0);

    await alice.json(`/api/instances/${srcId}/files/mkdir`, { method: "POST", body: JSON.stringify({ path: "sub" }) });
    await alice.fetch(`/api/instances/${srcId}/files/upload?path=sub/hello.txt`, {
      method: "PUT",
      body: "hello from exported work"
    });

    // Export as .kernbox.tar.gz
    const exportRes = await alice.fetch(`/api/instances/${srcId}/export`);
    assert.equal(exportRes.status, 200);
    assert.ok((exportRes.headers.get("content-type") || "").includes("gzip"));
    const archiveBuf = Buffer.from(await exportRes.arrayBuffer());
    assert.ok(archiveBuf.byteLength > 200, "Archive should be non-empty");
    assert.ok(archiveBuf.byteLength < 20 * 1024 * 1024, `Expected compact sparse archive, got ${archiveBuf.byteLength} bytes`);

    // Verify secret plaintext is not anywhere in the exported archive
    const zlib = await import("node:zlib");
    const rawTar = zlib.gunzipSync(archiveBuf);
    assert.equal(rawTar.includes(Buffer.from("super-private-token-xyz")), false, "Secrets must never appear in exported archive");

    // Import into Bob's account with custom name (single-shot)
    const impRes = await bob.fetch("/api/instances/import?name=bob-restored", {
      method: "POST",
      headers: { "content-type": "application/gzip" },
      body: archiveBuf
    });
    assert.equal(impRes.status, 201);
    const impData = (await impRes.json()) as {
      instance: { id: string; name: string; distro: string; keepAlive: boolean; startupCommand: string };
    };
    const dstId = impData.instance.id;
    assert.equal(impData.instance.name, "bob-restored");
    assert.equal(impData.instance.distro, "alpine");
    assert.equal(impData.instance.keepAlive, true);
    assert.equal(impData.instance.startupCommand, "echo exported-startup-ok");

    // Also test chunked import (init -> 2 chunks -> complete, bypassing proxy/Cloudflare 413 limits)
    const initChunked = await bob.json<{ uploadId: string; chunkSize: number }>("/api/instances/import/init", {
      method: "POST",
      body: JSON.stringify({ totalSize: archiveBuf.byteLength, name: "bob-chunked" })
    });
    assert.equal(initChunked.status, 201);
    const mid = Math.floor(archiveBuf.byteLength / 2);
    const c1 = await bob.fetch(`/api/instances/import/${initChunked.data.uploadId}/chunk?offset=0`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: archiveBuf.subarray(0, mid)
    });
    assert.equal(c1.status, 200);
    const c2 = await bob.fetch(`/api/instances/import/${initChunked.data.uploadId}/chunk?offset=${mid}`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: archiveBuf.subarray(mid)
    });
    assert.equal(c2.status, 200);
    const doneChunked = await bob.json<{ instance: { id: string; name: string } }>(
      `/api/instances/import/${initChunked.data.uploadId}/complete`,
      { method: "POST", body: JSON.stringify({}) }
    );
    assert.equal(doneChunked.status, 201);
    assert.equal(doneChunked.data.instance.name, "bob-chunked");
    assert.equal((await bob.json(`/api/instances/${doneChunked.data.instance.id}`, { method: "DELETE" })).status, 200);

    // Corrupt non-gzip upload must return 400 cleanly
    const badImp = await bob.fetch("/api/instances/import", {
      method: "POST",
      headers: { "content-type": "application/gzip" },
      body: Buffer.from("not-a-valid-gzip-file")
    });
    assert.equal(badImp.status, 400);

    // Boot Bob's imported instance and verify OS overlay + /work survived intact
    assert.equal((await bob.json(`/api/instances/${dstId}/start`, { method: "POST" })).status, 200);
    const checkOverlay = await handle.vmManager.execInInstance("dev:bob-imp", dstId, "cat", ["/etc/export-marker"]);
    assert.equal(checkOverlay.stdout.trim(), "overlay-survived");
    const checkWork = await handle.vmManager.execInInstance("dev:bob-imp", dstId, "cat", ["/work/sub/hello.txt"]);
    assert.equal(checkWork.stdout.trim(), "hello from exported work");

    // Start a tiny HTTP server inside Bob's VM on port 8091 and publish via Public Share Link
    const srv = await handle.vmManager.execInInstance("dev:bob-imp", dstId, "sh", [
      "-c",
      'nohup sh -c \'BODY="<h1>Public Hello</h1>"; printf "HTTP/1.1 200 OK\\r\\nContent-Type: text/html\\r\\nContent-Length: %d\\r\\nConnection: close\\r\\n\\r\\n%s" "${#BODY}" "$BODY" | nc -l -p 8091 >/dev/null 2>&1\' </dev/null >/dev/null 2>&1 & sleep 0.2'
    ]);
    assert.equal(srv.exitCode, 0);

    const shareCreate = await bob.json<{ share: { token: string; port: number } }>(`/api/instances/${dstId}/shares`, {
      method: "POST",
      body: JSON.stringify({ port: 8091, label: "Bob Demo", ttlHours: 24 })
    });
    assert.equal(shareCreate.status, 201);
    const token = shareCreate.data.share.token;

    // Unauthenticated request to /share/:token redirects to /share/:token/
    const redirRes = await fetch(`${baseUrl}/share/${token}`, { redirect: "manual" });
    assert.equal(redirRes.status, 302);
    assert.equal(redirRes.headers.get("location"), `/share/${token}/`);

    // Unauthenticated request to /share/:token/ serves sandboxed HTML with noindex
    const pubRes = await fetch(`${baseUrl}/share/${token}/`);
    assert.equal(pubRes.status, 200);
    const csp = pubRes.headers.get("content-security-policy") || "";
    assert.ok(csp.includes("sandbox") && !csp.includes("allow-same-origin"), `Unexpected CSP: ${csp}`);
    assert.ok((pubRes.headers.get("x-robots-tag") || "").includes("noindex"));
    assert.equal(await pubRes.text(), "<h1>Public Hello</h1>");

    // Alice cannot revoke Bob's share
    assert.equal((await alice.json(`/api/instances/${dstId}/shares/${token}`, { method: "DELETE" })).status, 404);

    // Bob revokes share -> unauthenticated request now returns 404
    assert.equal((await bob.json(`/api/instances/${dstId}/shares/${token}`, { method: "DELETE" })).status, 200);
    const revokedRes = await fetch(`${baseUrl}/share/${token}/`);
    assert.equal(revokedRes.status, 404);

    // Cleanup
    assert.equal((await alice.json(`/api/instances/${srcId}`, { method: "DELETE" })).status, 200);
    assert.equal((await bob.json(`/api/instances/${dstId}`, { method: "DELETE" })).status, 200);
    assert.equal((await alice.json("/api/secrets/DO_NOT_EXPORT", { method: "DELETE" })).status, 200);
  });

  it("enforces scoped Bearer API tokens (kbx_*), runs POST /exec with autoStart, serves OpenAPI 3.1, and runs MCP JSON-RPC tools", async () => {
    // 1. OpenAPI 3.1 spec is publicly accessible
    const oapiRes = await fetch(`${baseUrl}/api/openapi.json`);
    assert.equal(oapiRes.status, 200);
    const oapi = (await oapiRes.json()) as { openapi: string; paths: Record<string, unknown> };
    assert.equal(oapi.openapi, "3.1.0");
    assert.ok(oapi.paths["/api/instances/{id}/exec"]);
    assert.ok(oapi.paths["/mcp"]);

    // 2. Log in via browser session to mint read, exec, and full tokens
    const alice = new CookieClient(baseUrl);
    await alice.json("/auth/dev-login", { method: "POST", body: JSON.stringify({ username: "alice-api" }) });

    const readTokRes = await alice.json<{ token: string; summary: { id: string; scope: string } }>("/api/tokens", {
      method: "POST",
      body: JSON.stringify({ name: "Read Bot", scope: "read", ttlDays: 7 })
    });
    assert.equal(readTokRes.status, 201);
    assert.ok(readTokRes.data.token.startsWith("kbx_"));

    const execTokRes = await alice.json<{ token: string; summary: { id: string; scope: string } }>("/api/tokens", {
      method: "POST",
      body: JSON.stringify({ name: "n8n Exec", scope: "exec", ttlDays: 30 })
    });
    assert.equal(execTokRes.status, 201);

    const fullTokRes = await alice.json<{ token: string; summary: { id: string; scope: string } }>("/api/tokens", {
      method: "POST",
      body: JSON.stringify({ name: "Agent Full", scope: "full" })
    });
    assert.equal(fullTokRes.status, 201);

    // Verify plaintext tokens are NEVER stored on disk in tokens.json
    const tokensFile = await fsp.readFile(path.join(handle.config.dataDir, "tokens.json"), "utf8");
    assert.equal(tokensFile.includes(fullTokRes.data.token), false, "Plaintext API token must never be stored on disk");

    // 3. Scope enforcement: Bearer tokens cannot mint tokens or read secrets
    const tokHeaders = (tok: string) => ({
      Authorization: `Bearer ${tok}`,
      "Content-Type": "application/json"
    });
    assert.equal(
      (await fetch(`${baseUrl}/api/tokens`, { method: "POST", headers: tokHeaders(fullTokRes.data.token), body: JSON.stringify({ name: "esc", scope: "full" }) })).status,
      403
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/secrets`, { headers: tokHeaders(fullTokRes.data.token) })).status,
      403
    );

    // Read token can list instances, cannot create
    assert.equal((await fetch(`${baseUrl}/api/instances`, { headers: tokHeaders(readTokRes.data.token) })).status, 200);
    assert.equal(
      (await fetch(`${baseUrl}/api/instances`, {
        method: "POST",
        headers: tokHeaders(readTokRes.data.token),
        body: JSON.stringify({ name: "nope", distro: "base" })
      })).status,
      403
    );

    // 4. Full token creates a stopped base instance; Exec token runs POST /exec with autoStart: true
    const createViaApi = await fetch(`${baseUrl}/api/instances`, {
      method: "POST",
      headers: tokHeaders(fullTokRes.data.token),
      body: JSON.stringify({ name: "api-sandbox", distro: "base", memoryMiB: 128, cpus: 1, network: false, autoStart: false })
    });
    assert.equal(createViaApi.status, 201);
    const createdInst = ((await createViaApi.json()) as { instance: { id: string; status: string } }).instance;
    assert.equal(createdInst.status, "stopped");

    // Read token cannot exec
    assert.equal(
      (await fetch(`${baseUrl}/api/instances/${createdInst.id}/exec`, {
        method: "POST",
        headers: tokHeaders(readTokRes.data.token),
        body: JSON.stringify({ command: "echo hi", shell: true })
      })).status,
      403
    );

    // Exec token runs command with autoStart: true & cwd: /work — using friendly NAME ("api-sandbox") instead of full ID!
    const execByNameRes = await fetch(`${baseUrl}/api/instances/api-sandbox/exec`, {
      method: "POST",
      headers: tokHeaders(execTokRes.data.token),
      body: JSON.stringify({ command: "pwd && echo API_EXEC_OK", shell: true, cwd: "/work", autoStart: true, timeoutMs: 15000 })
    });
    assert.equal(execByNameRes.status, 200);
    const execBody = (await execByNameRes.json()) as { exitCode: number; stdout: string; timedOut: boolean; durationMs: number };
    assert.equal(execBody.exitCode, 0);
    assert.equal(execBody.timedOut, false);
    assert.ok(execBody.stdout.includes("/work"));
    assert.ok(execBody.stdout.includes("API_EXEC_OK"));

    // Duplicate friendly names must return 409 Conflict listing full IDs
    const dupRes = await fetch(`${baseUrl}/api/instances`, {
      method: "POST",
      headers: tokHeaders(fullTokRes.data.token),
      body: JSON.stringify({ name: "api-sandbox", distro: "base", memoryMiB: 128, cpus: 1, network: false, autoStart: false })
    });
    assert.equal(dupRes.status, 201);
    const dupInst = ((await dupRes.json()) as { instance: { id: string } }).instance;
    const ambigRes = await fetch(`${baseUrl}/api/instances/api-sandbox`, { headers: tokHeaders(readTokRes.data.token) });
    assert.equal(ambigRes.status, 409);
    const ambigBody = (await ambigRes.json()) as { error: string };
    assert.ok(ambigBody.error.includes(createdInst.id) && ambigBody.error.includes(dupInst.id));
    // Delete duplicate by exact ID so "api-sandbox" is unique again for MCP test below
    assert.equal((await fetch(`${baseUrl}/api/instances/${dupInst.id}`, { method: "DELETE", headers: tokHeaders(fullTokRes.data.token) })).status, 200);

    // Exec token cannot delete instance (requires full scope)
    assert.equal(
      (await fetch(`${baseUrl}/api/instances/${createdInst.id}`, { method: "DELETE", headers: tokHeaders(execTokRes.data.token) })).status,
      403
    );

    // 5. MCP JSON-RPC 2.0 server over POST /mcp
    const mcpCall = async (token: string, method: string, params?: Record<string, unknown>) => {
      const r = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: tokHeaders(token),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
      });
      assert.equal(r.status, 200);
      return (await r.json()) as { result?: Record<string, unknown>; error?: { code: number; message: string } };
    };

    const init = await mcpCall(fullTokRes.data.token, "initialize", {});
    assert.equal((init.result?.serverInfo as { name: string })?.name, "kernbox");

    // Read token only sees read-scoped MCP tools
    const readTools = await mcpCall(readTokRes.data.token, "tools/list", {});
    const readNames = ((readTools.result?.tools as Array<{ name: string }>) || []).map((t) => t.name);
    assert.ok(readNames.includes("kernbox_list_instances"));
    assert.equal(readNames.includes("kernbox_exec"), false);

    // Full token writes file & executes command via MCP, then deletes instance via MCP
    const mcpWrite = await mcpCall(fullTokRes.data.token, "tools/call", {
      name: "kernbox_write_file",
      arguments: { instanceId: createdInst.id, path: "mcp-note.txt", content: "MCP_AGENT_HELLO" }
    });
    assert.equal(mcpWrite.result?.isError, undefined);

    const mcpExec = await mcpCall(fullTokRes.data.token, "tools/call", {
      name: "kernbox_exec",
      arguments: { instanceId: "api-sandbox", command: "cat /work/mcp-note.txt" }
    });
    const mcpText = ((mcpExec.result?.content as Array<{ text: string }>) || [])[0]?.text || "";
    assert.ok(mcpText.includes("MCP_AGENT_HELLO"), `Expected MCP_AGENT_HELLO in ${mcpText}`);

    const mcpDel = await mcpCall(fullTokRes.data.token, "tools/call", {
      name: "kernbox_delete_instance",
      arguments: { instanceId: createdInst.id }
    });
    assert.equal(mcpDel.result?.isError, undefined);

    // 6. Revoking a token immediately invalidates it
    assert.equal((await alice.json(`/api/tokens/${readTokRes.data.summary.id}`, { method: "DELETE" })).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/instances`, { headers: tokHeaders(readTokRes.data.token) })).status, 401);
    assert.equal((await alice.json(`/api/tokens/${execTokRes.data.summary.id}`, { method: "DELETE" })).status, 200);
    assert.equal((await alice.json(`/api/tokens/${fullTokRes.data.summary.id}`, { method: "DELETE" })).status, 200);
  });

  it("routes private per-user VM-to-VM mesh traffic (<name>.kernbox.local), isolates users, and encrypts/validates Tailscale config", async () => {
    const alice = new CookieClient(baseUrl);
    const bob = new CookieClient(baseUrl);
    await alice.json("/auth/dev-login", { method: "POST", body: JSON.stringify({ username: "alice-mesh" }) });
    await bob.json("/auth/dev-login", { method: "POST", body: JSON.stringify({ username: "bob-mesh" }) });

    // Alice boots two Alpine VMs: backend-api and frontend-app
    const backendRes = await alice.json<{ instance: { id: string; meshHostname: string } }>("/api/instances", {
      method: "POST",
      body: JSON.stringify({ name: "backend-api", distro: "alpine", memoryMiB: 160, cpus: 1, network: true, autoStart: true })
    });
    assert.equal(backendRes.status, 201);
    assert.equal(backendRes.data.instance.meshHostname, "backend-api.kernbox.local");

    const frontendRes = await alice.json<{ instance: { id: string } }>("/api/instances", {
      method: "POST",
      body: JSON.stringify({ name: "frontend-app", distro: "alpine", memoryMiB: 160, cpus: 1, network: true, autoStart: true })
    });
    assert.equal(frontendRes.status, 201);

    // Start a tiny HTTP server inside Alice's backend-api on 127.0.0.1:9001
    const startSrv = await handle.vmManager.execInInstance("dev:alice-mesh", backendRes.data.instance.id, "sh", [
      "-c",
      'nohup sh -c \'BODY="HELLO_FROM_BACKEND_MESH"; printf "HTTP/1.1 200 OK\\r\\nContent-Type: text/plain\\r\\nContent-Length: %d\\r\\nConnection: close\\r\\n\\r\\n%s" "${#BODY}" "$BODY" | nc -l -p 9001 >/dev/null 2>&1\' </dev/null >/dev/null 2>&1 & sleep 0.25'
    ]);
    assert.equal(startSrv.exitCode, 0);

    // Alice's frontend-app reaches backend-api.kernbox.local:9001 directly over the private mesh!
    const meshFetch = await handle.vmManager.execInInstance("dev:alice-mesh", frontendRes.data.instance.id, "sh", [
      "-c",
      "wget -qO- http://backend-api.kernbox.local:9001/"
    ]);
    assert.equal(meshFetch.exitCode, 0, `Mesh fetch failed: ${meshFetch.stderr}`);
    assert.equal(meshFetch.stdout.trim(), "HELLO_FROM_BACKEND_MESH");

    // Multi-user isolation: Bob's VM must NOT be able to reach Alice's backend-api.kernbox.local
    const bobVm = await bob.json<{ instance: { id: string } }>("/api/instances", {
      method: "POST",
      body: JSON.stringify({ name: "bob-client", distro: "alpine", memoryMiB: 160, cpus: 1, network: true, autoStart: true })
    });
    assert.equal(bobVm.status, 201);

    const bobAttempt = await handle.vmManager.execInInstance("dev:bob-mesh", bobVm.data.instance.id, "sh", [
      "-c",
      "wget -T 3 -qO- http://backend-api.kernbox.local:9001/ 2>&1 || echo MESH_ISOLATED_OK"
    ]);
    assert.ok(bobAttempt.stdout.includes("MESH_ISOLATED_OK"));
    assert.equal(bobAttempt.stdout.includes("HELLO_FROM_BACKEND_MESH"), false);

    // Tailscale config SSRF guard & encrypted authKey persistence
    const ssrfTs = await alice.json(`/api/instances/${backendRes.data.instance.id}`, {
      method: "PATCH",
      body: JSON.stringify({ tailscale: { enabled: true, controlURL: "https://169.254.169.254" } })
    });
    assert.equal(ssrfTs.status, 400);

    const fakeTsKey = "dummy-tailnet-key-for-unit-test";
    const saveTs = await alice.json<{ instance: { hasTailscaleAuthKey: boolean; tailscale: { enabled: boolean; hostname: string } } }>(
      `/api/instances/${backendRes.data.instance.id}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          tailscale: { enabled: true, hostname: "alice-backend", acceptRoutes: true },
          tailscaleAuthKey: fakeTsKey
        })
      }
    );
    assert.equal(saveTs.status, 200);
    assert.equal(saveTs.data.instance.hasTailscaleAuthKey, true);
    assert.equal(saveTs.data.instance.tailscale.hostname, "alice-backend");

    // Verify authKey plaintext is NEVER stored unencrypted in meta.json or tailscale.enc.json
    const instPaths = handle.storage.instancePaths("dev:alice-mesh", backendRes.data.instance.id);
    const metaRaw = await fsp.readFile(instPaths.metaPath, "utf8");
    const tsEncRaw = await fsp.readFile(path.join(instPaths.dir, "tailscale.enc.json"), "utf8");
    assert.equal(metaRaw.includes(fakeTsKey), false);
    assert.equal(tsEncRaw.includes(fakeTsKey), false);

    // NetBird config SSRF guard, encrypted setupKey persistence, and reset endpoint
    const ssrfNb = await alice.json(`/api/instances/${backendRes.data.instance.id}`, {
      method: "PATCH",
      body: JSON.stringify({ netbird: { enabled: true, managementURL: "https://169.254.169.254:443" } })
    });
    assert.equal(ssrfNb.status, 400);

    const saveNb = await alice.json<{
      instance: { hasNetBirdSetupKey: boolean; netbird: { enabled: boolean; hostname: string; forceRelay: boolean } };
    }>(`/api/instances/${backendRes.data.instance.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        netbird: { enabled: true, hostname: "alice-nb-peer", forceRelay: true, blockInbound: false },
        netbirdSetupKey: "NB-SETUP-KEY-TOP-SECRET-9999"
      })
    });
    assert.equal(saveNb.status, 200);
    assert.equal(saveNb.data.instance.hasNetBirdSetupKey, true);
    assert.equal(saveNb.data.instance.netbird.hostname, "alice-nb-peer");
    assert.equal(saveNb.data.instance.netbird.forceRelay, true);

    const metaAfterNb = await fsp.readFile(instPaths.metaPath, "utf8");
    const nbEncRaw = await fsp.readFile(path.join(instPaths.dir, "netbird.enc.json"), "utf8");
    assert.equal(metaAfterNb.includes("NB-SETUP-KEY-TOP-SECRET-9999"), false);
    assert.equal(nbEncRaw.includes("NB-SETUP-KEY-TOP-SECRET-9999"), false);

    const resetNb = await alice.json<{ instance: { hasNetBirdState: boolean } }>(
      `/api/instances/${backendRes.data.instance.id}/netbird/reset`,
      { method: "POST" }
    );
    assert.equal(resetNb.status, 200);
    assert.equal(resetNb.data.instance.hasNetBirdState, false);

    // Cleanup
    assert.equal((await alice.json(`/api/instances/${backendRes.data.instance.id}`, { method: "DELETE" })).status, 200);
    assert.equal((await alice.json(`/api/instances/${frontendRes.data.instance.id}`, { method: "DELETE" })).status, 200);
    assert.equal((await bob.json(`/api/instances/${bobVm.data.instance.id}`, { method: "DELETE" })).status, 200);
  });

  it("supports hybrid Browser-Compute endpoints (COOP/COEP, /unkernel wasm, Range distro, WS wisp) and Server Desktop (/dev/fb0 + display WS)", async () => {
    const alice = new CookieClient(baseUrl);
    await alice.json("/auth/dev-login", { method: "POST", body: JSON.stringify({ username: "alice-hybrid" }) });

    // 1. COOP/COEP headers for SharedArrayBuffer in browser + /unkernel/unkernel.wasm
    const healthRes = await alice.fetch("/health");
    assert.equal(healthRes.headers.get("cross-origin-opener-policy"), "same-origin");
    assert.equal(healthRes.headers.get("cross-origin-embedder-policy"), "require-corp");

    const wasmRes = await alice.fetch("/unkernel/unkernel.wasm", { method: "HEAD" });
    assert.equal(wasmRes.status, 200);
    assert.equal(wasmRes.headers.get("cross-origin-resource-policy"), "same-origin");

    // 2. Authenticated HTTP Range streaming for distro image
    const rangeRes = await alice.fetch("/api/distros/alpine/image", { headers: { Range: "bytes=0-63" } });
    assert.equal(rangeRes.status, 206);
    const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(rangeBuf.byteLength, 64);

    // 3. Create Browser-Compute instance with Desktop enabled
    const bRes = await alice.json<{
      instance: { id: string; computeMode: string; desktop: boolean; desktopSize: string };
    }>("/api/instances", {
      method: "POST",
      body: JSON.stringify({
        name: "local-desktop",
        distro: "alpine",
        computeMode: "browser",
        desktop: true,
        desktopSize: "1280x720",
        memoryMiB: 256,
        cpus: 2,
        network: true,
        autoStart: false
      })
    });
    assert.equal(bRes.status, 201);
    assert.equal(bRes.data.instance.computeMode, "browser");
    assert.equal(bRes.data.instance.desktop, true);
    assert.equal(bRes.data.instance.desktopSize, "1280x720");

    // Server-side /start must reject browser-compute instances cleanly
    const startBrowserErr = await alice.json(`/api/instances/${bRes.data.instance.id}/start`, { method: "POST" });
    assert.equal(startBrowserErr.status, 400);

    // Authenticated WS /ws/instances/:id/wisp bridges to SafeWispServer and enforces SSRF blocking
    const wispCloseReason = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`${wsBaseUrl}/ws/instances/${bRes.data.instance.id}/wisp`, {
        headers: { Cookie: alice.cookieHeader }
      });
      let handshake = false;
      ws.on("message", (raw) => {
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
        if (!handshake) {
          assert.equal(buf[0], 0x03); // Wisp CONTINUE
          handshake = true;
          const host = Buffer.from("127.0.0.1", "utf8");
          const pkt = Buffer.alloc(5 + 3 + host.length);
          pkt[0] = 0x01;
          pkt.writeUInt32LE(1, 1);
          pkt[5] = 0x01;
          pkt.writeUInt16LE(3000, 6);
          host.copy(pkt, 8);
          ws.send(pkt);
          return;
        }
        if (buf[0] === 0x04 && buf.readUInt32LE(1) === 1) {
          ws.close();
          resolve(buf[5]);
        }
      });
      ws.once("error", reject);
    });
    assert.equal(wispCloseReason, 0x48);

    // 4. Server-Compute instance with Desktop enabled exposes /dev/fb0 + /dev/input and /ws/.../display
    const dRes = await alice.json<{ instance: { id: string; desktop: boolean } }>("/api/instances", {
      method: "POST",
      body: JSON.stringify({
        name: "server-desktop",
        distro: "alpine",
        computeMode: "server",
        desktop: true,
        desktopSize: "800x600",
        memoryMiB: 256,
        cpus: 1,
        network: false,
        autoStart: true
      })
    });
    assert.equal(dRes.status, 201);
    const devCheck = await handle.vmManager.execInInstance("dev:alice-hybrid", dRes.data.instance.id, "sh", [
      "-c",
      "test -c /dev/fb0 && test -c /dev/input/event0 && test -c /dev/input/event2 && echo FB_AND_INPUT_OK"
    ]);
    assert.equal(devCheck.stdout.trim(), "FB_AND_INPUT_OK");

    const firstDisplayMsg = await new Promise<Buffer>((resolve, reject) => {
      const ws = new WebSocket(`${wsBaseUrl}/ws/instances/${dRes.data.instance.id}/display`, {
        headers: { Cookie: alice.cookieHeader }
      });
      ws.once("message", (raw) => {
        ws.close();
        resolve(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
      });
      ws.once("error", reject);
    });
    assert.equal(firstDisplayMsg[0], 0x02, "Expected initial idle display frame packet (0x02)");

    // Cleanup
    assert.equal((await alice.json(`/api/instances/${bRes.data.instance.id}`, { method: "DELETE" })).status, 200);
    assert.equal((await alice.json(`/api/instances/${dRes.data.instance.id}`, { method: "DELETE" })).status, 200);
  });

  it("serves compressed version-pinned /unkernel assets, enforces per-instance egress policy, and supports live VM snapshots via REST & MCP", async () => {
    const snapUser = new CookieClient(baseUrl);
    assert.equal(
      (await snapUser.json("/auth/dev-login", { method: "POST", body: JSON.stringify({ username: "alice-snaps" }) })).status,
      200
    );

    // 1. /api/me & /health expose unkernelVersion; /unkernel/unkernel.wasm serves Brotli + immutable when version-pinned
    const meRes = await snapUser.json<{ unkernelVersion: string; limits: { maxSnapshotsPerInstance: number } }>("/api/me");
    assert.equal(meRes.status, 200);
    assert.ok(meRes.data.unkernelVersion && meRes.data.unkernelVersion !== "unknown");
    assert.ok(meRes.data.limits.maxSnapshotsPerInstance >= 1);

    const pinnedWasmRes = await fetch(`${baseUrl}/unkernel/unkernel.wasm?v=${encodeURIComponent(meRes.data.unkernelVersion)}`, {
      headers: { "accept-encoding": "br, gzip" }
    });
    assert.equal(pinnedWasmRes.status, 200);
    assert.equal(pinnedWasmRes.headers.get("content-encoding"), "br");
    assert.match(pinnedWasmRes.headers.get("cache-control") || "", /immutable/);
    assert.match(pinnedWasmRes.headers.get("vary") || "", /Accept-Encoding/i);
    const pinnedBytes = new Uint8Array(await pinnedWasmRes.arrayBuffer());
    assert.deepEqual([...pinnedBytes.subarray(0, 4)], [0x00, 0x61, 0x73, 0x6d], "Expected valid WASM magic header");

    const unpinnedWasmRes = await fetch(`${baseUrl}/unkernel/unkernel.wasm`, {
      headers: { "accept-encoding": "gzip" }
    });
    assert.equal(unpinnedWasmRes.status, 200);
    assert.equal(unpinnedWasmRes.headers.get("content-encoding"), "gzip");
    assert.equal(unpinnedWasmRes.headers.get("cache-control"), "public, max-age=300");
    const unpinnedBytes = new Uint8Array(await unpinnedWasmRes.arrayBuffer());
    assert.deepEqual([...unpinnedBytes.subarray(0, 4)], [0x00, 0x61, 0x73, 0x6d], "Expected valid WASM magic header");

    // 2. Per-instance egress domain policy enforced live by SafeWispServer
    const createRes = await snapUser.json<{
      instance: { id: string; egressPolicy: { mode: string; domains: string[] }; snapshotCount: number };
    }>("/api/instances", {
      method: "POST",
      body: JSON.stringify({
        name: "snap-lab",
        distro: "base",
        memoryMiB: 128,
        cpus: 2,
        network: true,
        egressPolicy: {
          mode: "allowlist",
          domains: ["github.com", "*.npmjs.org"]
        },
        autoStart: true
      })
    });
    assert.equal(createRes.status, 201);
    const instId = createRes.data.instance.id;
    assert.equal(createRes.data.instance.egressPolicy.mode, "allowlist");
    assert.deepEqual(createRes.data.instance.egressPolicy.domains, ["github.com", "*.npmjs.org"]);

    // Verify SafeWispServer blocks non-allowlisted domain (example.org) with 0x48
    const blockedByPolicy = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`${wsBaseUrl}/ws/instances/${instId}/wisp`, {
        headers: { Cookie: snapUser.cookieHeader }
      });
      let handshake = false;
      ws.on("message", (raw) => {
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
        if (!handshake) {
          assert.equal(buf[0], 0x03);
          handshake = true;
          const host = Buffer.from("example.org", "utf8");
          const pkt = Buffer.alloc(5 + 3 + host.length);
          pkt[0] = 0x01;
          pkt.writeUInt32LE(1, 1);
          pkt[5] = 0x01;
          pkt.writeUInt16LE(443, 6);
          host.copy(pkt, 8);
          ws.send(pkt);
          return;
        }
        if (buf[0] === 0x04 && buf.readUInt32LE(1) === 1) {
          ws.close();
          resolve(buf[5]);
        }
      });
      ws.once("error", reject);
    });
    assert.equal(blockedByPolicy, 0x48, "Expected Wisp close reason 0x48 for domain blocked by egress allowlist");

    // 3. Live VM Snapshot (RAM + ext4 disk) -> Mutate -> Restore -> Verify rollback via REST API
    await handle.vmManager.execInInstance("dev:alice-snaps", instId, "/bin/sh", [
      "-c",
      "echo ram-checkpoint-1 > /tmp/snap-test && echo disk-checkpoint-1 > /root/snap-disk && sync"
    ]);

    const snapCreate = await snapUser.json<{
      snapshot: { id: string; name: string; compatible: boolean; sizeBytes: number };
    }>(`/api/instances/${instId}/snapshots`, {
      method: "POST",
      body: JSON.stringify({ name: "before-change", stopAfter: false })
    });
    assert.equal(snapCreate.status, 201);
    assert.equal(snapCreate.data.snapshot.name, "before-change");
    assert.equal(snapCreate.data.snapshot.compatible, true);
    assert.ok(snapCreate.data.snapshot.sizeBytes > 0);
    const snapId = snapCreate.data.snapshot.id;

    // Mutate BOTH RAM (/tmp) and ext4 disk (/root) while VM continues running
    await handle.vmManager.execInInstance("dev:alice-snaps", instId, "/bin/sh", [
      "-c",
      "echo MUTATED-RAM > /tmp/snap-test && echo MUTATED-DISK > /root/snap-disk && sync"
    ]);
    const mutatedCheck = await handle.vmManager.execInInstance("dev:alice-snaps", instId, "/bin/sh", [
      "-c",
      "cat /tmp/snap-test && cat /root/snap-disk"
    ]);
    assert.match(mutatedCheck.stdout, /MUTATED-RAM/);
    assert.match(mutatedCheck.stdout, /MUTATED-DISK/);

    // Restore snapshot via REST API
    const restoreRes = await snapUser.json<{ instance: { id: string; status: string } }>(
      `/api/instances/${instId}/snapshots/${snapId}/restore`,
      { method: "POST" }
    );
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreRes.data.instance.status, "running");

    // Verify BOTH RAM and disk rolled back to checkpoint 1!
    const restoredCheck = await handle.vmManager.execInInstance("dev:alice-snaps", instId, "/bin/sh", [
      "-c",
      "cat /tmp/snap-test && cat /root/snap-disk"
    ]);
    assert.match(restoredCheck.stdout, /ram-checkpoint-1/);
    assert.match(restoredCheck.stdout, /disk-checkpoint-1/);
    assert.doesNotMatch(restoredCheck.stdout, /MUTATED/);

    // 4. Verify MCP snapshot tools (kernbox_list_snapshots, kernbox_delete_snapshot)
    const tokRes = await snapUser.json<{ token: string }>("/api/tokens", {
      method: "POST",
      body: JSON.stringify({ name: "snap-mcp", scope: "exec" })
    });
    assert.equal(tokRes.status, 201);
    const mcpRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokRes.data.token}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "kernbox_list_snapshots", arguments: { instanceId: "snap-lab" } }
      })
    });
    assert.equal(mcpRes.status, 200);
    const mcpBody = (await mcpRes.json()) as { result: { content: Array<{ text: string }> } };
    const listed = JSON.parse(mcpBody.result.content[0].text) as { snapshots: Array<{ id: string }> };
    assert.equal(listed.snapshots.length, 1);
    assert.equal(listed.snapshots[0].id, snapId);

    const delRes = await snapUser.json<{ ok: boolean }>(`/api/instances/${instId}/snapshots/${snapId}`, {
      method: "DELETE"
    });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.data.ok, true);

    assert.equal((await snapUser.json(`/api/instances/${instId}`, { method: "DELETE" })).status, 200);
  });

  it("supports reusable Custom Templates, multi-user sharing isolation, Blueprint Builder/Rebuild, and MCP template/clone tools", async () => {
    const alice = new CookieClient(baseUrl);
    const bob = new CookieClient(baseUrl);
    await alice.json("/auth/dev-login", { method: "POST", body: JSON.stringify({ username: "alice-tpl" }) });
    await bob.json("/auth/dev-login", { method: "POST", body: JSON.stringify({ username: "bob-tpl" }) });

    // 1. Create a golden Alpine instance, install a custom CLI into /usr/local/bin, add a secret + /work file
    const baseRes = await alice.json<{ instance: { id: string } }>("/api/instances", {
      method: "POST",
      body: JSON.stringify({
        name: "agent-golden",
        distro: "alpine",
        memoryMiB: 256,
        cpus: 1,
        network: false,
        keepAlive: true,
        startupCommand: "echo AGENT_READY > /tmp/agent-boot.txt",
        autoStart: true
      })
    });
    assert.equal(baseRes.status, 201);
    const goldenId = baseRes.data.instance.id;

    // Attach an instance secret (must NEVER leak into templates or clones!)
    const secPut = await alice.json(`/api/instances/${goldenId}/secrets/AGENT_API_KEY`, {
      method: "PUT",
      body: JSON.stringify({ value: "super-secret-alice-only" })
    });
    assert.equal(secPut.status, 200);

    // Install custom CLI tool into the persistent OS overlay and a temp file in /work
    const installRes = await alice.json<{ exitCode: number; stdout: string }>(`/api/instances/${goldenId}/exec`, {
      method: "POST",
      body: JSON.stringify({
        shell: true,
        command:
          "sudo sh -c 'printf \"#!/bin/sh\\necho GOLDEN_CLI_OK\\n\" > /usr/local/bin/agent-cli && chmod 755 /usr/local/bin/agent-cli' && echo TEMP_WORK > /work/private.txt && sync"
      })
    });
    assert.equal(installRes.status, 200);
    assert.equal(installRes.data.exitCode, 0);

    // 2. Save golden instance as a private Custom Template (without /work)
    const saveTplRes = await alice.json<{
      template: { id: string; name: string; shared: boolean; distro: string; diskBytes: number; keepAlive: boolean; startupCommand: string };
    }>("/api/templates/from-instance", {
      method: "POST",
      body: JSON.stringify({
        instanceId: "agent-golden",
        name: "agent-base",
        description: "Alpine golden image with agent-cli",
        shared: false,
        includeWork: false
      })
    });
    assert.equal(saveTplRes.status, 201);
    const tplId = saveTplRes.data.template.id;
    assert.equal(saveTplRes.data.template.distro, "alpine");
    assert.equal(saveTplRes.data.template.shared, false);
    assert.equal(saveTplRes.data.template.keepAlive, true);
    assert.ok(saveTplRes.data.template.diskBytes > 0);

    // Bob MUST NOT see or use Alice's private template
    const bobListPriv = await bob.json<{ templates: Array<{ id: string }> }>("/api/templates");
    assert.equal(bobListPriv.status, 200);
    assert.equal(bobListPriv.data.templates.some((t) => t.id === tplId), false);
    const bobUsePriv = await bob.json("/api/instances", {
      method: "POST",
      body: JSON.stringify({ name: "bob-steal", distro: "alpine", templateId: tplId, autoStart: false })
    });
    assert.equal(bobUsePriv.status, 400);

    // Alice shares the template -> Bob can list & create from it, but cannot edit/delete it!
    const sharePatch = await alice.json<{ template: { shared: boolean } }>(`/api/templates/${tplId}`, {
      method: "PATCH",
      body: JSON.stringify({ shared: true })
    });
    assert.equal(sharePatch.status, 200);
    assert.equal(sharePatch.data.template.shared, true);

    const bobDelForbidden = await bob.json(`/api/templates/${tplId}`, { method: "DELETE" });
    assert.ok(bobDelForbidden.status === 404 || bobDelForbidden.status === 400);

    // Bob spawns a new agent VM ("VpSecurity") from Alice's shared template
    const vpSecRes = await bob.json<{
      instance: { id: string; distro: string; keepAlive: boolean; startupCommand: string };
    }>("/api/instances", {
      method: "POST",
      body: JSON.stringify({
        name: "VpSecurity",
        templateId: tplId,
        autoStart: true
      })
    });
    assert.equal(vpSecRes.status, 201);
    assert.equal(vpSecRes.data.instance.distro, "alpine");
    assert.equal(vpSecRes.data.instance.keepAlive, true);
    assert.equal(vpSecRes.data.instance.startupCommand, "echo AGENT_READY > /tmp/agent-boot.txt");

    // Verify agent-cli works inside Bob's spawned VM, /work/private.txt was NOT copied, and Alice's secret was NOT leaked!
    const vpCheck = await bob.json<{ exitCode: number; stdout: string }>(`/api/instances/${vpSecRes.data.instance.id}/exec`, {
      method: "POST",
      body: JSON.stringify({
        shell: true,
        command:
          "agent-cli && test ! -e /work/private.txt && test -z \"${AGENT_API_KEY:-}\" && echo ISOLATED_OK"
      })
    });
    assert.equal(vpCheck.status, 200);
    assert.equal(vpCheck.data.exitCode, 0);
    assert.match(vpCheck.data.stdout, /GOLDEN_CLI_OK/);
    assert.match(vpCheck.data.stdout, /ISOLATED_OK/);

    // 3. Declarative Blueprint Builder: build a new template from a setup recipe in a temporary VM, then rebuild it!
    const buildStart = await alice.json<{ job: { id: string; status: string } }>("/api/templates/build", {
      method: "POST",
      body: JSON.stringify({
        name: "bp-agent",
        description: "Built from recipe",
        distro: "alpine",
        recipe:
          "printf '#!/bin/sh\\necho BP_TOOL_V1\\n' > /usr/local/bin/bp-tool && chmod 755 /usr/local/bin/bp-tool && bp-tool",
        startupCommand: "echo BP_BOOT",
        memoryMiB: 256,
        cpus: 1
      })
    });
    assert.equal(buildStart.status, 202);
    const jobId = buildStart.data.job.id;

    let finalJob: { status: string; templateId?: string; log: string; error?: string } | null = null;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const poll = await alice.json<{ job: { status: string; templateId?: string; log: string; error?: string } }>(
        `/api/templates/builds/${jobId}`
      );
      assert.equal(poll.status, 200);
      if (poll.data.job.status !== "running") {
        finalJob = poll.data.job;
        break;
      }
    }
    assert.ok(finalJob, "Blueprint build did not finish in time");
    assert.equal(finalJob.status, "succeeded", `Blueprint build failed: ${finalJob.error}\n${finalJob.log}`);
    assert.ok(finalJob.templateId);
    const builtTplId = finalJob.templateId;
    assert.match(finalJob.log, /BP_TOOL_V1/);

    // A failed rebuild must not apply pending edits to the working image.
    const failed = await alice.json<{ job: { id: string } }>(`/api/templates/${builtTplId}/rebuild`, {
      method: "POST",
      body: JSON.stringify({ recipe: "exit 23", startupCommand: "echo WRONG", shared: true })
    });
    assert.equal(failed.status, 202);
    let status = "running";
    for (let i = 0; i < 60 && status === "running"; i++) {
      await new Promise(r => setTimeout(r, 250));
      const poll = await alice.json<{ job: { status: string } }>(`/api/templates/builds/${failed.data.job.id}`);
      status = poll.data.job.status;
    }
    assert.equal(status, "failed");
    const saved = await alice.json<{ templates: Array<{ id: string; startupCommand: string; shared: boolean }> }>("/api/templates");
    const unchanged = saved.data.templates.find(t => t.id === builtTplId);
    assert.equal(unchanged?.startupCommand, "echo BP_BOOT");
    assert.equal(unchanged?.shared, false);

    // Rebuild the same template with V2 recipe
    const rebuildStart = await alice.json<{ job: { id: string } }>(`/api/templates/${builtTplId}/rebuild`, {
      method: "POST",
      body: JSON.stringify({
        recipe:
          "printf '#!/bin/sh\\necho BP_TOOL_V2\\n' > /usr/local/bin/bp-tool && chmod 755 /usr/local/bin/bp-tool && bp-tool"
      })
    });
    assert.equal(rebuildStart.status, 202);
    let rebuiltJob: { status: string; log: string; error?: string } | null = null;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const poll = await alice.json<{ job: { status: string; log: string; error?: string } }>(
        `/api/templates/builds/${rebuildStart.data.job.id}`
      );
      if (poll.data.job.status !== "running") {
        rebuiltJob = poll.data.job;
        break;
      }
    }
    assert.ok(rebuiltJob);
    assert.equal(rebuiltJob.status, "succeeded", `Rebuild failed: ${rebuiltJob.error}\n${rebuiltJob.log}`);

    // 4. Test MCP tools: kernbox_list_templates, kernbox_create_instance (with template), kernbox_clone_instance (includeWork: false), kernbox_delete_template
    const tokRes = await alice.json<{ token: string }>("/api/tokens", {
      method: "POST",
      body: JSON.stringify({ name: "mcp-tpl-token", scope: "full" })
    });
    assert.equal(tokRes.status, 201);
    const callMcp = async (name: string, args: Record<string, unknown>) => {
      const r = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokRes.data.token}`,
          "content-type": "application/json"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
      });
      assert.equal(r.status, 200);
      const body = (await r.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      assert.ok(!body.result.isError, `MCP tool ${name} failed: ${body.result.content[0]?.text}`);
      return JSON.parse(body.result.content[0].text) as Record<string, unknown>;
    };

    const mcpTpls = (await callMcp("kernbox_list_templates", {})) as { templates: Array<{ id: string }> };
    assert.ok(mcpTpls.templates.some((t) => t.id === builtTplId));

    const mcpCreated = (await callMcp("kernbox_create_instance", {
      name: "VpTechops",
      template: "bp-agent",
      autoStart: true
    })) as { instance: { id: string } };
    const vpTechCheck = await alice.json<{ exitCode: number; stdout: string }>(
      `/api/instances/${mcpCreated.instance.id}/exec`,
      { method: "POST", body: JSON.stringify({ shell: true, command: "bp-tool" }) }
    );
    assert.equal(vpTechCheck.data.exitCode, 0);
    assert.equal(vpTechCheck.data.stdout.trim(), "BP_TOOL_V2");
    assert.equal((await alice.json(`/api/instances/${mcpCreated.instance.id}/stop`, { method: "POST" })).status, 200);

    // Clone via MCP with includeWork: false
    const mcpCloned = (await callMcp("kernbox_clone_instance", {
      instanceId: "agent-golden",
      name: "VpLegal",
      includeWork: false,
      autoStart: true
    })) as { instance: { id: string } };
    const legalCheck = await alice.json<{ exitCode: number; stdout: string }>(
      `/api/instances/${mcpCloned.instance.id}/exec`,
      { method: "POST", body: JSON.stringify({ shell: true, command: "agent-cli && test ! -e /work/private.txt && echo CLEAN_CLONE" }) }
    );
    assert.equal(legalCheck.data.exitCode, 0);
    assert.match(legalCheck.data.stdout, /CLEAN_CLONE/);

    // Cleanup templates & instances
    await callMcp("kernbox_delete_template", { templateId: builtTplId });
    await callMcp("kernbox_delete_template", { templateId: tplId });
    assert.equal((await alice.json(`/api/instances/${goldenId}`, { method: "DELETE" })).status, 200);
    assert.equal((await alice.json(`/api/instances/${mcpCreated.instance.id}`, { method: "DELETE" })).status, 200);
    assert.equal((await alice.json(`/api/instances/${mcpCloned.instance.id}`, { method: "DELETE" })).status, 200);
    assert.equal((await bob.json(`/api/instances/${vpSecRes.data.instance.id}`, { method: "DELETE" })).status, 200);
  });

  it("supports v0.15.0 power platform: WS preview/share passthrough, kernbox guest CLI, /shared isolation, port detection, inline file editor, kwsparse template export & 21 MCP tools", async () => {
    const alice = new CookieClient(baseUrl);
    await alice.json("/auth/dev-login", { method: "POST", body: JSON.stringify({ username: "alice-v15" }) });
    const bob = new CookieClient(baseUrl);
    await bob.json("/auth/dev-login", { method: "POST", body: JSON.stringify({ username: "bob-v15" }) });

    // 1. Unit-check /proc/net/tcp + tcp6 parser
    const parsedPorts = parseProcNetTcpListeningPorts(
      [
        "  sl  local_address rem_address   st tx_queue rx_queue",
        "   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000",
        "   1: 00000000:0BB8 00000000:0000 01 00000000:00000000"
      ].join("\n"),
      [
        "  sl  local_address                         remote_address                        st",
        "   0: 00000000000000000000000000000000:1435 00000000000000000000000000000000:0000 0A"
      ].join("\n")
    );
    assert.deepEqual(parsedPorts, [5173, 8080]);

    // 2. Per-user /shared mount (rw in Alice VM1 -> ro in Alice VM2 -> completely isolated from Bob)
    const vm1Res = await alice.json<{ instance: { id: string; sharedMount: string } }>("/api/instances", {
      method: "POST",
      body: JSON.stringify({
        name: "v15-main",
        distro: "alpine",
        memoryMiB: 256,
        cpus: 1,
        sharedMount: "rw",
        autoStart: true
      })
    });
    assert.equal(vm1Res.status, 201);
    const vm1Id = vm1Res.data.instance.id;
    assert.equal(vm1Res.data.instance.sharedMount, "rw");

    const writeShared = await alice.json<{ exitCode: number; stdout: string }>(`/api/instances/${vm1Id}/exec`, {
      method: "POST",
      body: JSON.stringify({ shell: true, command: "echo ALICE_SHARED_OK > /shared/team.txt && cat /shared/team.txt" })
    });
    assert.equal(writeShared.status, 200);
    assert.equal(writeShared.data.exitCode, 0);
    assert.equal(writeShared.data.stdout.trim(), "ALICE_SHARED_OK");

    const vm2Res = await alice.json<{ instance: { id: string; sharedMount: string } }>("/api/instances", {
      method: "POST",
      body: JSON.stringify({
        name: "v15-reader",
        distro: "alpine",
        memoryMiB: 256,
        cpus: 1,
        sharedMount: "ro",
        autoStart: true
      })
    });
    assert.equal(vm2Res.status, 201);
    const vm2Id = vm2Res.data.instance.id;
    assert.equal(vm2Res.data.instance.sharedMount, "ro");

    const readSharedRo = await alice.json<{ exitCode: number; stdout: string }>(`/api/instances/${vm2Id}/exec`, {
      method: "POST",
      body: JSON.stringify({
        shell: true,
        command: "cat /shared/team.txt && (echo NO > /shared/ro-fail.txt 2>/dev/null && echo WRITABLE || echo READ_ONLY_OK)"
      })
    });
    assert.equal(readSharedRo.status, 200);
    assert.equal(readSharedRo.data.exitCode, 0);
    assert.match(readSharedRo.data.stdout, /ALICE_SHARED_OK/);
    assert.match(readSharedRo.data.stdout, /READ_ONLY_OK/);
    // Stop VM2 right away to stay comfortably under maxRunningPerUser: 2
    assert.equal((await alice.json(`/api/instances/${vm2Id}/stop`, { method: "POST" })).status, 200);

    const bobVmRes = await bob.json<{ instance: { id: string } }>("/api/instances", {
      method: "POST",
      body: JSON.stringify({ name: "bob-shared", distro: "alpine", memoryMiB: 256, cpus: 1, sharedMount: "rw", autoStart: true })
    });
    assert.equal(bobVmRes.status, 201);
    const bobVmId = bobVmRes.data.instance.id;
    const bobSharedCheck = await bob.json<{ exitCode: number; stdout: string }>(`/api/instances/${bobVmId}/exec`, {
      method: "POST",
      body: JSON.stringify({ shell: true, command: "test ! -e /shared/team.txt && echo BOB_ISOLATED_OK" })
    });
    assert.equal(bobSharedCheck.data.exitCode, 0);
    assert.equal(bobSharedCheck.data.stdout.trim(), "BOB_ISOLATED_OK");
    assert.equal((await bob.json(`/api/instances/${bobVmId}/stop`, { method: "POST" })).status, 200);

    // 3. Inline /work Code & Text Editor API (PUT/GET UTF-8, reject NUL binary with 415, reject traversal with 400)
    const putTxt = await alice.json<{ ok: boolean; size: number }>(`/api/instances/${vm1Id}/files/content`, {
      method: "PUT",
      body: JSON.stringify({ path: "scripts/hello.sh", content: "#!/bin/sh\necho HELLO_EDITOR\n" })
    });
    assert.equal(putTxt.status, 200);
    assert.equal(putTxt.data.ok, true);

    const getTxt = await alice.json<{ path: string; content: string; size: number }>(
      `/api/instances/${vm1Id}/files/content?path=${encodeURIComponent("scripts/hello.sh")}`
    );
    assert.equal(getTxt.status, 200);
    assert.match(getTxt.data.content, /HELLO_EDITOR/);

    // Upload a binary file with NUL bytes and verify inline editor rejects it with 415
    const binUpload = await alice.fetch(`/api/instances/${vm1Id}/files/upload?path=blob.bin`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02])
    });
    assert.equal(binUpload.status, 201);
    const binRead = await alice.json(`/api/instances/${vm1Id}/files/content?path=blob.bin`);
    assert.equal(binRead.status, 415);

    const traversalRead = await alice.json(`/api/instances/${vm1Id}/files/content?path=${encodeURIComponent("../meta.json")}`);
    assert.equal(traversalRead.status, 400);

    // 4. WebSocket Upgrade Passthrough on BOTH /preview/:id/:port/* AND /share/:token/* + Auto-Port Detection
    // Write a tiny RFC 6455 WebSocket handler script in /work/ws-handler.sh (uses Alpine BusyBox sh/sha1sum/base64/nc)
    const wsHandlerScript = [
      "#!/bin/sh",
      "REQ_LINE=''",
      "WS_KEY=''",
      "HAS_CREDS=0",
      "while IFS= read -r LINE; do",
      "  LINE=$(printf '%s' \"$LINE\" | tr -d '\\r')",
      "  [ -z \"$LINE\" ] && break",
      "  if [ -z \"$REQ_LINE\" ]; then",
      "    REQ_LINE=\"$LINE\"",
      "    continue",
      "  fi",
      "  case \"$LINE\" in",
      "    [Ss]ec-[Ww]eb[Ss]ocket-[Kk]ey:*|[Ss]ec-[Ww]ebsocket-[Kk]ey:*) WS_KEY=$(printf '%s' \"${LINE#*:}\" | tr -d ' ') ;;",
      "    [Cc]ookie:*|[Aa]uthorization:*|[Pp]roxy-[Aa]uthorization:*) HAS_CREDS=1 ;;",
      "  esac",
      "done",
      "REQ_PATH=$(printf '%s' \"$REQ_LINE\" | awk '{print $2}')",
      "HEX=$(printf '%s258EAFA5-E914-47DA-95CA-C5AB0DC85B11' \"$WS_KEY\" | sha1sum | awk '{print $1}')",
      "ESC=$(printf '%s' \"$HEX\" | sed 's/../\\\\x&/g')",
      "ACCEPT=$(printf \"$ESC\" | base64 | tr -d '\\r\\n')",
      "printf 'HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: %s\\r\\n\\r\\n' \"$ACCEPT\"",
      "# Read client's 1st masked WS frame bytes (2 header + 4 mask + 4 payload = 10 bytes) to prove bidirectional client->guest",
      "dd bs=1 count=10 of=/dev/null 2>/dev/null",
      "MSG=\"WS_OK:${REQ_PATH}:CREDS=${HAS_CREDS}\"",
      "LEN=${#MSG}",
      "LEN_HEX=$(printf '%02x' \"$LEN\")",
      "printf \"\\x81\\x${LEN_HEX}%s\" \"$MSG\"",
      "case \"$REQ_PATH\" in /hold*) sleep 10 ;; *) sleep 0.2 ;; esac"
    ].join("\n");

    await alice.json(`/api/instances/${vm1Id}/files/content`, {
      method: "PUT",
      body: JSON.stringify({ path: "ws-handler.sh", content: wsHandlerScript + "\n" })
    });
    const startWsSrv = await alice.json<{ exitCode: number; stderr: string }>(`/api/instances/${vm1Id}/exec`, {
      method: "POST",
      body: JSON.stringify({
        shell: true,
        command:
          "chmod +x /work/ws-handler.sh && nohup nc -lk -p 8765 -e /work/ws-handler.sh </dev/null >/tmp/ws-srv.log 2>&1 & sleep 0.3"
      })
    });
    assert.equal(startWsSrv.data.exitCode, 0, startWsSrv.data.stderr);

    // Re-save executable file via inline editor and verify atomic O_NOFOLLOW rename preserves +x (0755)
    const resaveExec = await alice.json<{ ok: boolean }>(`/api/instances/${vm1Id}/files/content`, {
      method: "PUT",
      body: JSON.stringify({ path: "ws-handler.sh", content: wsHandlerScript + "\n" })
    });
    assert.equal(resaveExec.status, 200);
    const modeCheck = await alice.json<{ exitCode: number; stdout: string }>(`/api/instances/${vm1Id}/exec`, {
      method: "POST",
      body: JSON.stringify({ shell: true, command: "test -x /work/ws-handler.sh && echo EXEC_OK" })
    });
    assert.match(modeCheck.data.stdout, /EXEC_OK/);

    // 4a. Auto-Port Detection via REST API & in-guest `kernbox ports`
    const portsRes = await alice.json<{ ports: number[] }>(`/api/instances/${vm1Id}/ports?fresh=1`);
    assert.equal(portsRes.status, 200);
    assert.ok(portsRes.data.ports.includes(8765), `Expected port 8765 in detected ports: ${JSON.stringify(portsRes.data.ports)}`);

    const cliPorts = await alice.json<{ exitCode: number; stdout: string }>(`/api/instances/${vm1Id}/exec`, {
      method: "POST",
      body: JSON.stringify({ shell: true, command: "kernbox ports" })
    });
    assert.equal(cliPorts.data.exitCode, 0);
    assert.match(cliPorts.data.stdout, /:8765/);

    // 4b. Authenticated WebSocket passthrough via /preview/:id/8765/live?x=1 (Cookie + Proxy-Auth must be stripped!)
    const wsBaseUrl = baseUrl.replace(/^http/, "ws");
    const previewWsMsg = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`${wsBaseUrl}/preview/${vm1Id}/8765/live?x=1`, {
        headers: { cookie: alice.cookieHeader, "proxy-authorization": "Basic secret", origin: baseUrl }
      });
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error("Preview WebSocket timed out"));
      }, 6000);
      ws.on("open", () => {
        ws.send("PING");
      });
      ws.on("message", (data) => {
        clearTimeout(timer);
        ws.close();
        resolve(data.toString("utf8"));
      });
      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(new Error(`Preview WS error: ${err.message}`));
      });
    });
    assert.equal(previewWsMsg, "WS_OK:/live?x=1:CREDS=0");

    // 4b-cap. Browser HTML navigation to /preview/:id/8765/ redirects to port-scoped HMAC /preview-cap/<cap>/
    // so CSP: sandbox (Origin: null, no SameSite=Lax cookie) can still open WebSockets safely without accessing /api/*
    const navRes = await alice.fetch(`/preview/${vm1Id}/8765/`, {
      headers: { accept: "text/html", "sec-fetch-mode": "navigate" },
      redirect: "manual"
    });
    assert.equal(navRes.status, 302);
    const capLoc = navRes.headers.get("location") || "";
    const capMatch = capLoc.match(/^\/preview-cap\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\//);
    assert.ok(capMatch, `Expected /preview-cap/<cap>/ redirect, got: ${capLoc}`);
    const capToken = capMatch[1];

    // Cookie-less WebSocket with Origin: null on /preview-cap/<cap>/capws?ok=1 MUST succeed!
    const capWsMsg = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`${wsBaseUrl}/preview-cap/${capToken}/capws?ok=1`, {
        headers: { origin: "null" }
      });
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error("Preview-cap WebSocket timed out"));
      }, 6000);
      ws.on("open", () => {
        ws.send("CAP!");
      });
      ws.on("message", (data) => {
        clearTimeout(timer);
        ws.close();
        resolve(data.toString("utf8"));
      });
      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(new Error(`Preview-cap WS error: ${err.message}`));
      });
    });
    assert.equal(capWsMsg, "WS_OK:/capws?ok=1:CREDS=0");

    // Capability token MUST NOT grant access to /api/instances
    const capApiReject = await fetch(`${baseUrl}/api/instances`, {
      headers: { authorization: `Bearer ${capToken}` }
    });
    assert.equal(capApiReject.status, 401);

    // Bob MUST NOT be able to open a WebSocket to Alice's /preview/
    const bobWsRejected = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`${wsBaseUrl}/preview/${vm1Id}/8765/live`, {
        headers: { cookie: bob.cookieHeader, origin: baseUrl }
      });
      ws.on("unexpected-response", (_req, res) => {
        resolve(res.statusCode === 404 || res.statusCode === 403 || res.statusCode === 401);
        ws.terminate();
      });
      ws.on("open", () => {
        ws.close();
        resolve(false);
      });
      ws.on("error", () => resolve(true));
    });
    assert.equal(bobWsRejected, true, "Bob should not be able to WS-connect to Alice's preview");

    // 5. In-Guest `kernbox` Host CLI: info, peers, notify, allowGuestShare opt-in + permanent share, active revoke disconnect, snapshot
    const cliInfo = await alice.json<{ exitCode: number; stdout: string }>(`/api/instances/${vm1Id}/exec`, {
      method: "POST",
      body: JSON.stringify({ shell: true, command: "kernbox info && echo ---PEERS--- && kernbox peers" })
    });
    assert.equal(cliInfo.data.exitCode, 0);
    assert.match(cliInfo.data.stdout, /v15-main/);
    assert.match(cliInfo.data.stdout, /\/shared \(read-write/);
    assert.match(cliInfo.data.stdout, /Guest Shares:\s+disabled/);
    assert.match(cliInfo.data.stdout, /v15-reader\.kernbox\.local/);

    const cliNotify = await alice.json<{ exitCode: number; stdout: string }>(`/api/instances/${vm1Id}/exec`, {
      method: "POST",
      body: JSON.stringify({ shell: true, command: 'kernbox notify --success "Deploy complete from VM"' })
    });
    assert.equal(cliNotify.data.exitCode, 0);
    const aliceNotifs = await alice.json<{
      notifications: Array<{ id: number; instanceName: string; message: string; kind: string }>;
      latestId: number;
    }>("/api/notifications?since=0");
    assert.equal(aliceNotifs.status, 200);
    assert.ok(
      aliceNotifs.data.notifications.some(
        (n) => n.instanceName === "v15-main" && n.kind === "success" && n.message === "Deploy complete from VM"
      )
    );
    const bobNotifs = await bob.json<{ notifications: Array<{ message: string }> }>("/api/notifications?since=0");
    assert.equal(bobNotifs.data.notifications.some((n) => n.message === "Deploy complete from VM"), false);

    // By default (`allowGuestShare: false`), untrusted guest code CANNOT publish public shares
    const cliShareBlocked = await alice.json<{ exitCode: number; stderr: string }>(`/api/instances/${vm1Id}/exec`, {
      method: "POST",
      body: JSON.stringify({ shell: true, command: "kernbox share 8765" })
    });
    assert.notEqual(cliShareBlocked.data.exitCode, 0);
    assert.match(cliShareBlocked.data.stderr, /disabled for this instance/i);

    // Enable `allowGuestShare` permanently via PATCH (takes effect immediately without VM restart!)
    const enableSharePatch = await alice.json<{ instance: { allowGuestShare: boolean } }>(`/api/instances/${vm1Id}`, {
      method: "PATCH",
      body: JSON.stringify({ allowGuestShare: true })
    });
    assert.equal(enableSharePatch.status, 200);
    assert.equal(enableSharePatch.data.instance.allowGuestShare, true);

    // Create a permanent (no-expiry) public share directly from inside guest via `kernbox share 8765`
    const cliShare = await alice.json<{ exitCode: number; stdout: string }>(`/api/instances/${vm1Id}/exec`, {
      method: "POST",
      body: JSON.stringify({ shell: true, command: "kernbox share 8765" })
    });
    assert.equal(cliShare.data.exitCode, 0, cliShare.data.stdout);
    const shareMatch = cliShare.data.stdout.match(/\/share\/([A-Za-z0-9_-]+)\//);
    assert.ok(shareMatch, `Expected /share/<token>/ URL in output: ${cliShare.data.stdout}`);
    assert.doesNotMatch(cliShare.data.stdout, /Expires:/, "Permanent guest share should not set an expiry");
    const shareToken = shareMatch[1];

    // Creating a share from guest CLI must also notify the Web UI transparently
    const postShareNotifs = await alice.json<{ notifications: Array<{ message: string; kind: string }> }>("/api/notifications?since=0");
    assert.ok(
      postShareNotifs.data.notifications.some((n) => n.message.includes("published public share for :8765")),
      "Expected UI notification when guest CLI publishes a public share"
    );

    // 4c. Unauthenticated Public Share WebSocket passthrough + active disconnect when share is revoked!
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`${wsBaseUrl}/share/${shareToken}/hold?hello=world`, {
        headers: {
          cookie: "kernbox_session=secret-should-strip",
          authorization: "Bearer kbx_secret",
          "proxy-authorization": "Basic kbx_proxy"
        }
      });
      let gotMsg = false;
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error("Public share WebSocket / revoke disconnect timed out"));
      }, 6000);
      ws.on("open", () => {
        ws.send("PONG");
      });
      ws.on("message", async (data) => {
        try {
          assert.equal(data.toString("utf8"), "WS_OK:/hold?hello=world:CREDS=0");
          gotMsg = true;
          // Revoke the share while the WS connection is actively held open -> server MUST disconnect it immediately!
          const rev = await alice.json(`/api/instances/${vm1Id}/shares/${shareToken}`, { method: "DELETE" });
          assert.equal(rev.status, 200);
        } catch (err) {
          clearTimeout(timer);
          ws.terminate();
          reject(err);
        }
      });
      ws.on("close", () => {
        if (!gotMsg) return;
        clearTimeout(timer);
        resolve();
      });
      ws.on("error", (err) => {
        if (gotMsg) {
          clearTimeout(timer);
          resolve();
          return;
        }
        clearTimeout(timer);
        reject(new Error(`Share WS error: ${err.message}`));
      });
    });

    // Capture & list live snapshot directly from inside guest via `kernbox snapshot`
    const cliSnap = await alice.json<{ exitCode: number; stdout: string }>(`/api/instances/${vm1Id}/exec`, {
      method: "POST",
      body: JSON.stringify({ shell: true, command: "kernbox snapshot create guest-cli-cp && kernbox snapshot list" })
    });
    assert.equal(cliSnap.data.exitCode, 0, cliSnap.data.stdout);
    assert.match(cliSnap.data.stdout, /guest-cli-cp/);

    // 6. MCP Tools (21 total): kernbox_list_ports, kernbox_build_template, kernbox_rebuild_template + Template kwsparse export!
    const tokRes = await alice.json<{ token: string }>("/api/tokens", {
      method: "POST",
      body: JSON.stringify({ name: "v15-mcp-token", scope: "full" })
    });
    assert.equal(tokRes.status, 201);
    const mcpPost = async (method: string, params?: Record<string, unknown>) => {
      const r = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokRes.data.token}`,
          "content-type": "application/json"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) })
      });
      assert.equal(r.status, 200);
      return (await r.json()) as { result: Record<string, unknown> };
    };

    const toolsList = await mcpPost("tools/list");
    const toolNames = ((toolsList.result.tools as Array<{ name: string }>) || []).map((t) => t.name);
    assert.equal(toolNames.length, 31, `Expected 31 MCP tools, got ${toolNames.length}: ${toolNames.join(", ")}`);
    assert.ok(toolNames.includes("kernbox_resize_disk"));
    assert.ok(toolNames.includes("kernbox_build_template"));
    assert.ok(toolNames.includes("kernbox_rebuild_template"));
    assert.ok(toolNames.includes("kernbox_list_ports"));
    assert.ok(toolNames.includes("kernbox_list_domains"));
    assert.ok(toolNames.includes("kernbox_create_domain"));
    assert.ok(toolNames.includes("kernbox_delete_domain"));
    assert.ok(toolNames.includes("kernbox_screenshot"));
    assert.ok(toolNames.includes("kernbox_desktop_input"));
    assert.ok(toolNames.includes("kernbox_hibernate_instance"));
    assert.ok(toolNames.includes("kernbox_setup_ssh"));
    assert.ok(toolNames.includes("kernbox_import_oci_image"));
    assert.ok(toolNames.includes("kernbox_open_repo"));

    const callMcp = async (name: string, args: Record<string, unknown>) => {
      const resp = await mcpPost("tools/call", { name, arguments: args });
      const resObj = resp.result as { isError?: boolean; content: Array<{ text: string }> };
      assert.ok(!resObj.isError, `MCP tool ${name} failed: ${resObj.content[0]?.text}`);
      return JSON.parse(resObj.content[0].text) as Record<string, unknown>;
    };

    const mcpPorts = (await callMcp("kernbox_list_ports", { instanceId: "v15-main" })) as {
      ports: number[];
      previews: Array<{ port: number; previewUrl: string }>;
    };
    assert.ok(mcpPorts.ports.includes(8765));
    assert.ok(mcpPorts.previews.some((p) => p.port === 8765 && p.previewUrl.includes(`/preview/${vm1Id}/8765/`)));

    // Stop vm1 before running MCP blueprint build
    assert.equal((await alice.json(`/api/instances/${vm1Id}/stop`, { method: "POST" })).status, 200);

    const mcpBuilt = (await callMcp("kernbox_build_template", {
      name: "mcp-browser-tpl",
      distro: "alpine",
      recipe: "printf '#!/bin/sh\\necho MCP_TPL_V1\\n' > /usr/local/bin/mcp-cli && chmod 755 /usr/local/bin/mcp-cli && mcp-cli",
      shared: false,
      wait: true
    })) as { job: { status: string }; template: { id: string } };
    assert.equal(mcpBuilt.job.status, "succeeded");
    const mcpTplId = mcpBuilt.template.id;

    // 7. Browser-Compute Custom Template kwsparse export (`GET /api/templates/:id/disk.kwsparse`)
    const kwRes = await alice.fetch(`/api/templates/${mcpTplId}/disk.kwsparse`);
    assert.equal(kwRes.status, 200);
    const kwBytes = new Uint8Array(await kwRes.arrayBuffer());
    assert.ok(kwBytes.byteLength > 100, "kwsparse gzip payload should be non-empty");
    // Verify gzip magic (0x1f 0x8b) and valid unkernel kwsparse decoding!
    assert.equal(kwBytes[0], 0x1f);
    assert.equal(kwBytes[1], 0x8b);
    const decodedKw = await readKwsparse(kwBytes);
    assert.ok(decodedKw.size > 0);
    assert.equal(decodedKw.blockSize, 4096);
    assert.ok(decodedKw.indices.length > 0);

    // Bob MUST NOT be able to download Alice's private template kwsparse disk!
    const bobKwRes = await bob.fetch(`/api/templates/${mcpTplId}/disk.kwsparse`);
    assert.equal(bobKwRes.status, 404);

    // Rebuild via MCP `kernbox_rebuild_template`
    const mcpRebuilt = (await callMcp("kernbox_rebuild_template", {
      templateId: mcpTplId,
      recipe: "printf '#!/bin/sh\\necho MCP_TPL_V2\\n' > /usr/local/bin/mcp-cli && chmod 755 /usr/local/bin/mcp-cli && mcp-cli",
      wait: true
    })) as { job: { status: string; log: string } };
    assert.equal(mcpRebuilt.job.status, "succeeded");
    assert.match(mcpRebuilt.job.log, /MCP_TPL_V2/);

    // Cleanup
    await callMcp("kernbox_delete_template", { templateId: mcpTplId });
    assert.equal((await alice.json(`/api/instances/${vm1Id}`, { method: "DELETE" })).status, 200);
    assert.equal((await alice.json(`/api/instances/${vm2Id}`, { method: "DELETE" })).status, 200);
    assert.equal((await bob.json(`/api/instances/${bobVmId}`, { method: "DELETE" })).status, 200);
  });
});

describe("Async dirty-rect framebuffer encoder & egress domain policy engine", () => {
  it("computes exact dirty bounding boxes and encodes 0x01 full / 0x03 rect packets asynchronously", async () => {
    const w = 100;
    const h = 80;
    const frameA = new Uint8Array(w * h * 4);
    const prev = { width: 0, height: 0, pixels: null as Uint8Array | null };

    // First frame must emit full 0x01 packet
    const first = await encodeDisplayFramePacket({ width: w, height: h, data: frameA }, prev);
    assert.ok(first.packet);
    assert.equal(first.packet[0], DISPLAY_PKT_FULL);
    assert.equal(first.packet.readUInt16LE(1), w);
    assert.equal(first.packet.readUInt16LE(3), h);

    prev.width = w;
    prev.height = h;
    prev.pixels = first.nextPixels;

    // Identical frame must produce null packet
    const same = await encodeDisplayFramePacket({ width: w, height: h, data: frameA }, prev);
    assert.equal(same.packet, null);

    // Mutate a small 6x4 cursor block at (20, 30) -> must emit compact 0x03 rect packet!
    const frameB = new Uint8Array(frameA);
    for (let y = 30; y < 34; y++) {
      for (let x = 20; x < 26; x++) {
        const off = (y * w + x) * 4;
        frameB[off] = 255;
        frameB[off + 1] = 128;
        frameB[off + 2] = 64;
        frameB[off + 3] = 255;
      }
    }
    const diff = diffFramebuffer(prev.pixels, frameB, w, h);
    assert.deepEqual(diff, { kind: "rect", x: 20, y: 30, w: 6, h: 4 });

    const rectOut = await encodeDisplayFramePacket({ width: w, height: h, data: frameB }, prev);
    assert.ok(rectOut.packet);
    assert.equal(rectOut.packet[0], DISPLAY_PKT_RECT);
    assert.equal(rectOut.packet.readUInt16LE(1), w);
    assert.equal(rectOut.packet.readUInt16LE(3), h);
    assert.equal(rectOut.packet.readUInt16LE(5), 20);
    assert.equal(rectOut.packet.readUInt16LE(7), 30);
    assert.equal(rectOut.packet.readUInt16LE(9), 6);
    assert.equal(rectOut.packet.readUInt16LE(11), 4);
    const inflated = zlib.inflateRawSync(rectOut.packet.subarray(13));
    assert.equal(inflated.byteLength, 6 * 4 * 4);
    assert.equal(inflated[0], 255);
    assert.equal(inflated[1], 128);
    assert.equal(inflated[2], 64);
  });

  it("sanitizes and matches exact & wildcard domain rules for allowlist and denylist policies", () => {
    const clean = sanitizeEgressPolicy({
      mode: "allowlist",
      domains: ["https://GitHub.com/foo", " *.NPMJS.org:443 ", "github.com", "invalid host!"]
    });
    assert.equal(clean.mode, "allowlist");
    assert.deepEqual(clean.domains, ["github.com", "*.npmjs.org"]);

    assert.equal(matchesDomainRule("registry.npmjs.org", "*.npmjs.org"), true);
    assert.equal(matchesDomainRule("npmjs.org", "*.npmjs.org"), true);
    assert.equal(matchesDomainRule("evilnpmjs.org", "*.npmjs.org"), false);

    assert.equal(isHostAllowedByEgressPolicy("github.com", clean), true);
    assert.equal(isHostAllowedByEgressPolicy("registry.npmjs.org", clean), true);
    assert.equal(isHostAllowedByEgressPolicy("example.com", clean), false);

    const deny = sanitizeEgressPolicy({ mode: "denylist", domains: ["*.evil.test"] });
    assert.equal(isHostAllowedByEgressPolicy("sub.evil.test", deny), false);
    assert.equal(isHostAllowedByEgressPolicy("good.example", deny), true);
  });
});

describe("Cloudron OIDC Authentication Flow", () => {
  it("completes Authorization Code + PKCE + RS256 JWKS verification end-to-end", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-oidc-"));
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    jwk.kid = "cloudron-test-key";
    jwk.alg = "RS256";
    jwk.use = "sig";

    let lastNonce = "";
    let idpPort = 0;

    // Spin up a mock Cloudron OIDC provider
    const idp = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", `http://127.0.0.1:${idpPort}`);
      if (url.pathname === "/.well-known/openid-configuration") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: `http://127.0.0.1:${idpPort}`,
            authorization_endpoint: `http://127.0.0.1:${idpPort}/authorize`,
            token_endpoint: `http://127.0.0.1:${idpPort}/token`,
            jwks_uri: `http://127.0.0.1:${idpPort}/jwks`
          })
        );
        return;
      }
      if (url.pathname === "/jwks") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ keys: [jwk] }));
        return;
      }
      if (url.pathname === "/token" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        assert.equal(body.get("client_id"), "cloudron-client-1");
        assert.equal(body.get("client_secret"), "cloudron-secret-1");
        assert.ok(body.get("code_verifier"), "Expected PKCE code_verifier");

        const idToken = await new SignJWT({
          sub: "patrick",
          preferred_username: "patrick",
          name: "Patrick Cloudron",
          email: "patrick@example.org",
          nonce: lastNonce
        })
          .setProtectedHeader({ alg: "RS256", kid: "cloudron-test-key" })
          .setIssuer(`http://127.0.0.1:${idpPort}`)
          .setAudience("cloudron-client-1")
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(privateKey);

        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id_token: idToken, access_token: "mock-access", token_type: "Bearer" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) =>
      idp.listen(0, "127.0.0.1", () => {
        idpPort = (idp.address() as { port: number }).port;
        resolve();
      })
    );

    const serverHandle = await createKernboxServer({
      port: 0,
      host: "127.0.0.1",
      appOrigin: "http://127.0.0.1", // updated below via callback
      dataDir: path.join(tmpDir, "data"),
      distroCacheDir: path.join(tmpDir, "cache"),
      oidc: {
        issuer: `http://127.0.0.1:${idpPort}`,
        clientId: "cloudron-client-1",
        clientSecret: "cloudron-secret-1",
        providerName: "Cloudron Test"
      },
      allowDevAuth: false,
      idleTimeoutMs: 0
    });

    try {
      const appUrl = `http://127.0.0.1:${serverHandle.port}`;
      serverHandle.config.appOrigin = appUrl;
      const client = new CookieClient(appUrl);

      // Step 1: /auth/login redirects to Cloudron OIDC with state, nonce, PKCE
      const loginRes = await client.fetch("/auth/login");
      assert.equal(loginRes.status, 302);
      const location = new URL(loginRes.headers.get("location")!);
      assert.equal(location.pathname, "/authorize");
      assert.equal(location.searchParams.get("code_challenge_method"), "S256");
      const state = location.searchParams.get("state")!;
      lastNonce = location.searchParams.get("nonce")!;
      assert.ok(state && lastNonce);

      // Step 2: /auth/callback exchanges code, verifies RS256 JWT, sets session cookie
      const cbRes = await client.fetch(`/auth/callback?code=test-auth-code&state=${encodeURIComponent(state)}`);
      assert.equal(cbRes.status, 302);
      assert.equal(cbRes.headers.get("location"), "/");

      // Step 3: Authenticated /api/me returns Cloudron user identity
      const me = await client.json<{ user: { id: string; username: string; name: string; authMode: string } }>("/api/me");
      assert.equal(me.status, 200);
      assert.equal(me.data.user.id, "patrick");
      assert.equal(me.data.user.username, "patrick");
      assert.equal(me.data.user.name, "Patrick Cloudron");
      assert.equal(me.data.user.authMode, "oidc");

      // Dev login must be disabled when allowDevAuth is false
      const devBlocked = await client.json("/auth/dev-login", {
        method: "POST",
        body: JSON.stringify({ username: "hacker" })
      });
      assert.equal(devBlocked.status, 403);
    } finally {
      await serverHandle.close();
      await new Promise<void>((resolve) => idp.close(() => resolve()));
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

// Verify Cloudron packaging files exist and manifest is valid JSON
describe("Cloudron Community App package integrity", () => {
  it("has valid CloudronManifest.json, Dockerfile, start.sh, and PNG icon", () => {
    const root = process.cwd();
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "CloudronManifest.json"), "utf8"));
    assert.equal(manifest.manifestVersion, 2);
    assert.equal(manifest.httpPort, 3000);
    assert.equal(manifest.healthCheckPath, "/health");
    assert.ok(manifest.addons.localstorage);
    assert.equal(manifest.addons.oidc.loginRedirectUri, "/auth/callback");
    assert.ok(fs.existsSync(path.join(root, "Dockerfile")));
    assert.ok(fs.existsSync(path.join(root, "start.sh")));
    const dockerfile = fs.readFileSync(path.join(root, "Dockerfile"), "utf8");
    assert.match(dockerfile, /e2fsprogs/, "Dockerfile must guarantee e2fsprogs (e2fsck/resize2fs) is installed");
    const startSh = fs.readFileSync(path.join(root, "start.sh"), "utf8");
    assert.match(startSh, /MAX_DISK_GIB=/, "start.sh must document MAX_DISK_GIB in /app/data/env.sh");
    assert.ok(fs.existsSync(path.join(root, "DESCRIPTION.md")));
    assert.ok(fs.existsSync(path.join(root, "POSTINSTALL.md")));
    assert.ok(fs.existsSync(path.join(root, "logo.png")));
    // Verify PWA manifest, service worker, and icons exist in web public/dist
    const pwaManifest = JSON.parse(fs.readFileSync(path.join(root, "src/web/public/manifest.webmanifest"), "utf8"));
    assert.equal(pwaManifest.display, "standalone");
    assert.ok(fs.existsSync(path.join(root, "src/web/public/sw.js")));
    assert.ok(fs.existsSync(path.join(root, "src/web/public/icons/icon-192.png")));
    assert.ok(fs.existsSync(path.join(root, "src/web/public/icons/icon-512.png")));
    assert.ok(fs.existsSync(path.join(root, "src/web/public/icons/apple-touch-icon.png")));
  });
});

describe("Configurable & expandable sparse OS overlay disks (kwdata.img)", () => {
  it("creates 8 GiB sparse ext4 disk, grows to 16 GiB, rejects shrinking, invalidates .kwsnap, and preserves sparseness in copy & archive", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-disk-test-"));
    try {
      const cfg = loadConfig();
      const distros = new DistroManager({
        ...cfg,
        dataDir: tmpDir,
        distroCacheDir: path.join(tmpDir, "cache")
      });
      const storage = new InstanceStorage(tmpDir);

      // 1. Validate sanitization bounds
      assert.equal(sanitizeDiskSizeGiB(undefined, 4, 32), 4);
      assert.equal(sanitizeDiskSizeGiB(2, 4, 32), 4);
      assert.equal(sanitizeDiskSizeGiB(16, 4, 32), 16);
      assert.equal(sanitizeDiskSizeGiB(999, 4, 32), 32);

      // 2. Create a sparse 8 GiB ext4 OS overlay via DistroManager.ensureDataDisk
      const imgPath = path.join(tmpDir, "kwdata.img");
      await distros.ensureDataDisk(imgPath, 8);
      const st8 = await fsp.stat(imgPath);
      assert.equal(st8.size, 8 * GIB_BYTES);
      assert.equal(await readDiskLogicalGiB(imgPath), 8);
      const alloc8 = await storage.allocatedFileBytes(imgPath);
      assert.ok(alloc8 < 64 * 1024 * 1024, `expected sparse 8 GiB image to allocate <64 MiB, got ${alloc8}`);

      // 3. Create a dummy .kwsnap companion and grow from 8 GiB -> 16 GiB
      const kwsnapPath = `${imgPath}.kwsnap`;
      await fsp.writeFile(kwsnapPath, Buffer.from("stale-snap"));
      await growExt4DiskImage(imgPath, 16);
      const st16 = await fsp.stat(imgPath);
      assert.equal(st16.size, 16 * GIB_BYTES);
      assert.equal(await readDiskLogicalGiB(imgPath), 16);
      assert.equal(fs.existsSync(kwsnapPath), false, ".kwsnap sidecar must be invalidated on disk resize");
      const alloc16 = await storage.allocatedFileBytes(imgPath);
      assert.ok(alloc16 < 64 * 1024 * 1024, `expected sparse 16 GiB image to remain <64 MiB allocated, got ${alloc16}`);

      // 4. Reject shrinking
      await assert.rejects(() => growExt4DiskImage(imgPath, 8), /shrinking is not supported/i);

      // 5. copySparseFile preserves 16 GiB logical size & sparseness
      const copiedPath = path.join(tmpDir, "kwdata-copy.img");
      await storage.copySparseFile(imgPath, copiedPath);
      const copyStat = await fsp.stat(copiedPath);
      assert.equal(copyStat.size, 16 * GIB_BYTES);
      const copyAlloc = await storage.allocatedFileBytes(copiedPath);
      assert.ok(copyAlloc < 64 * 1024 * 1024, `copied sparse image should allocate <64 MiB, got ${copyAlloc}`);

      // 6. .kernbox.tar.gz archive export/import roundtrip preserves 16 GiB logical size & sparseness
      const workDir = path.join(tmpDir, "work");
      await fsp.mkdir(workDir, { recursive: true });
      await fsp.writeFile(path.join(workDir, "hello.txt"), "hi-16g\n");
      const meta = await storage.createInstanceRecord({
        userId: "alice",
        name: "big-disk",
        distro: "alpine",
        memoryMiB: 512,
        cpus: 2,
        diskSizeGiB: 16,
        network: true
      });
      const archivePath = path.join(tmpDir, "big-disk.kernbox.tar.gz");
      const outStream = fs.createWriteStream(archivePath);
      await exportInstanceArchive({ meta, dataImgPath: imgPath, workDir, outStream });

      const extracted = await extractInstanceArchive(archivePath, { maxLogicalBytes: 32 * GIB_BYTES });
      try {
        assert.equal(extracted.manifest.diskSizeGiB, 16);
        assert.ok(extracted.dataImgPath);
        const extStat = await fsp.stat(extracted.dataImgPath!);
        assert.equal(extStat.size, 16 * GIB_BYTES);
        const extAlloc = await storage.allocatedFileBytes(extracted.dataImgPath!);
        assert.ok(extAlloc < 64 * 1024 * 1024, `extracted sparse image should allocate <64 MiB, got ${extAlloc}`);
      } finally {
        await fsp.rm(extracted.stagingDir, { recursive: true, force: true });
      }
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("One-click legacy instance migration", () => {
  it("detects legacy meta.json without swapMode, cleans incompatible snapshots, enables zram, and clears needsMigration", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-migrate-"));
    const dataDir = path.join(tmpDir, "data");
    const serverHandle = await createKernboxServer({
      port: 0,
      host: "127.0.0.1",
      appOrigin: "http://127.0.0.1",
      dataDir,
      distroCacheDir: path.join(tmpDir, "cache"),
      allowDevAuth: true,
      idleTimeoutMs: 0
    });

    try {
      const appUrl = `http://127.0.0.1:${serverHandle.port}`;
      const client = new CookieClient(appUrl);
      const login = await client.json("/auth/dev-login", {
        method: "POST",
        body: JSON.stringify({ username: "migrator" })
      });
      assert.equal(login.status, 200);

      // Fetch current unkernelVersion from /api/me
      const me = await client.json<{ unkernelVersion: string }>("/api/me");
      assert.equal(me.status, 200);
      assert.ok(me.data.unkernelVersion);

      // Create two stopped instances (no VM boot required)
      const c1 = await client.json<{ instance: { id: string; swapMode: string; needsMigration: boolean } }>(
        "/api/instances",
        {
          method: "POST",
          body: JSON.stringify({ name: "legacy-box", distro: "alpine", autoStart: false })
        }
      );
      assert.equal(c1.status, 201);
      assert.equal(c1.data.instance.swapMode, "zram");
      assert.equal(c1.data.instance.needsMigration, false);

      const c2 = await client.json<{ instance: { id: string; swapMode: string; needsMigration: boolean } }>(
        "/api/instances",
        {
          method: "POST",
          body: JSON.stringify({ name: "modern-box", distro: "alpine", swapMode: "off", autoStart: false })
        }
      );
      assert.equal(c2.status, 201);
      assert.equal(c2.data.instance.swapMode, "off");
      assert.equal(c2.data.instance.needsMigration, false);

      const legacyId = c1.data.instance.id;
      const modernId = c2.data.instance.id;

      // Simulate pre-upgrade legacy state for legacy-box:
      // 1) Remove swapMode from meta.json
      const instDir = path.join(dataDir, "users", safeUserDirName("dev:migrator"), "instances", legacyId);
      const metaPath = path.join(instDir, "meta.json");
      const rawMeta = JSON.parse(await fsp.readFile(metaPath, "utf8")) as Record<string, unknown>;
      delete rawMeta.swapMode;
      await fsp.writeFile(metaPath, JSON.stringify(rawMeta, null, 2), "utf8");

      // 2) Add one incompatible snapshot (older unkernelVersion) and one compatible snapshot (current unkernelVersion)
      const oldSnapDir = path.join(instDir, "snapshots", "snap-old001");
      const curSnapDir = path.join(instDir, "snapshots", "snap-cur001");
      await fsp.mkdir(oldSnapDir, { recursive: true });
      await fsp.mkdir(curSnapDir, { recursive: true });
      await fsp.writeFile(path.join(oldSnapDir, "vm.snap"), "old-snap");
      await fsp.writeFile(path.join(oldSnapDir, "kwdata.img"), "old-disk");
      await fsp.writeFile(
        path.join(oldSnapDir, "meta.json"),
        JSON.stringify({
          id: "snap-old001",
          name: "Before upgrade",
          createdAt: "2026-12-01T00:00:00.000Z",
          distro: "alpine",
          memoryMiB: 256,
          cpus: 1,
          desktop: false,
          unkernelVersion: "0.3.0-261202-b033dc7",
          vmSnapBytes: 8,
          diskBytes: 8
        })
      );
      await fsp.writeFile(path.join(curSnapDir, "vm.snap"), "cur-snap");
      await fsp.writeFile(path.join(curSnapDir, "kwdata.img"), "cur-disk");
      await fsp.writeFile(
        path.join(curSnapDir, "meta.json"),
        JSON.stringify({
          id: "snap-cur001",
          name: "After upgrade",
          createdAt: "2026-12-14T00:00:00.000Z",
          distro: "alpine",
          memoryMiB: 256,
          cpus: 1,
          desktop: false,
          unkernelVersion: me.data.unkernelVersion,
          vmSnapBytes: 8,
          diskBytes: 8
        })
      );

      // Reload list: legacy-box should now flag needsMigration=true, incompatibleSnapshotCount=1, swapMode="off"
      const beforeList = await client.json<{
        instances: Array<{ id: string; swapMode: string; needsMigration: boolean; incompatibleSnapshotCount: number; snapshotCount: number }>;
      }>("/api/instances");
      assert.equal(beforeList.status, 200);
      const legacyBefore = beforeList.data.instances.find((i) => i.id === legacyId)!;
      const modernBefore = beforeList.data.instances.find((i) => i.id === modernId)!;
      assert.equal(legacyBefore.swapMode, "off");
      assert.equal(legacyBefore.needsMigration, true);
      assert.equal(legacyBefore.incompatibleSnapshotCount, 1);
      assert.equal(legacyBefore.snapshotCount, 2);
      assert.equal(modernBefore.swapMode, "off");
      assert.equal(modernBefore.needsMigration, false);

      // Run 1-click migration
      const mig = await client.json<{
        migratedCount: number;
        swapEnabledCount: number;
        snapshotsRemoved: number;
        restartedCount: number;
        instances: Array<{ id: string; swapMode: string; needsMigration: boolean; incompatibleSnapshotCount: number; snapshotCount: number }>;
      }>("/api/instances/migrate", {
        method: "POST",
        body: JSON.stringify({ enableZram: true, cleanIncompatibleSnapshots: true, restartRunning: true })
      });
      assert.equal(mig.status, 200);
      assert.equal(mig.data.migratedCount, 1);
      assert.equal(mig.data.swapEnabledCount, 1);
      assert.equal(mig.data.snapshotsRemoved, 1);
      assert.equal(mig.data.restartedCount, 0);

      const legacyAfter = mig.data.instances.find((i) => i.id === legacyId)!;
      const modernAfter = mig.data.instances.find((i) => i.id === modernId)!;
      assert.equal(legacyAfter.swapMode, "zram");
      assert.equal(legacyAfter.needsMigration, false);
      assert.equal(legacyAfter.incompatibleSnapshotCount, 0);
      assert.equal(legacyAfter.snapshotCount, 1);
      // modern-box explicitly opted out of swap -> untouched
      assert.equal(modernAfter.swapMode, "off");
      assert.equal(modernAfter.needsMigration, false);

      // Persisted meta.json must have explicit swapMode="zram" and no legacySwapDefault
      const persisted = JSON.parse(await fsp.readFile(metaPath, "utf8")) as Record<string, unknown>;
      assert.equal(persisted.swapMode, "zram");
      assert.equal("legacySwapDefault" in persisted, false);
      assert.equal(fs.existsSync(oldSnapDir), false);
      assert.equal(fs.existsSync(curSnapDir), true);
    } finally {
      await serverHandle.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("flags legacySwapDefault on missing swapMode, strips it on write, and removes only incompatible snapshots", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-mig-unit-"));
    try {
      const storage = new InstanceStorage(tmpDir);
      const created = await storage.createInstanceRecord({
        userId: "alice",
        name: "old-vm",
        distro: "alpine",
        memoryMiB: 256,
        cpus: 1,
        network: true
      });
      assert.equal(created.swapMode, "zram");
      assert.equal(created.legacySwapDefault, undefined);

      // Strip swapMode from disk to simulate pre-0.3.0-261211 meta.json
      const instDir = path.join(storage.userInstancesDir("alice"), created.id);
      const metaPath = path.join(instDir, "meta.json");
      const raw = JSON.parse(await fsp.readFile(metaPath, "utf8")) as Record<string, unknown>;
      delete raw.swapMode;
      await fsp.writeFile(metaPath, JSON.stringify(raw, null, 2), "utf8");

      const loaded = await storage.readMeta("alice", created.id);
      assert.ok(loaded);
      assert.equal(loaded.swapMode, "off");
      assert.equal(loaded.legacySwapDefault, true);

      // Persist explicit zram and verify legacySwapDefault is stripped
      loaded.swapMode = "zram";
      await storage.writeMeta(loaded);
      const persisted = JSON.parse(await fsp.readFile(metaPath, "utf8")) as Record<string, unknown>;
      assert.equal(persisted.swapMode, "zram");
      assert.equal("legacySwapDefault" in persisted, false);
      const reloaded = await storage.readMeta("alice", created.id);
      assert.equal(reloaded?.legacySwapDefault, undefined);

      // Verify SnapshotStore incompatible snapshot detection and cleanup
      const snaps = new SnapshotStore();
      const oldDir = path.join(instDir, "snapshots", "snap-old111");
      const curDir = path.join(instDir, "snapshots", "snap-cur222");
      await fsp.mkdir(oldDir, { recursive: true });
      await fsp.mkdir(curDir, { recursive: true });
      for (const [dir, id, ver] of [
        [oldDir, "snap-old111", "0.3.0-261202-b033dc7"],
        [curDir, "snap-cur222", "0.3.0-261211-8c60aa6"]
      ] as const) {
        await fsp.writeFile(path.join(dir, "vm.snap"), "snap");
        await fsp.writeFile(path.join(dir, "kwdata.img"), "disk");
        await fsp.writeFile(
          path.join(dir, "meta.json"),
          JSON.stringify({
            id,
            name: id,
            createdAt: "2026-12-14T00:00:00.000Z",
            distro: "alpine",
            memoryMiB: 256,
            cpus: 1,
            desktop: false,
            unkernelVersion: ver,
            vmSnapBytes: 4,
            diskBytes: 4
          })
        );
      }

      assert.equal(await snaps.countIncompatible(instDir, "0.3.0-261211-8c60aa6"), 1);
      const removed = await snaps.removeIncompatible(instDir, "0.3.0-261211-8c60aa6");
      assert.equal(removed, 1);
      assert.equal(await snaps.countIncompatible(instDir, "0.3.0-261211-8c60aa6"), 0);
      assert.equal(await snaps.count(instDir), 1);
      assert.equal(fs.existsSync(oldDir), false);
      assert.equal(fs.existsSync(curDir), true);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

