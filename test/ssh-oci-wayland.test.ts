import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { WebSocket } from "ws";
import { loadConfig } from "../src/server/config.js";
import { createKernboxServer, type KernboxServerHandle } from "../src/server/index.js";
import { importOciImageToExt4, parseOciImageRef } from "../src/server/oci-importer.js";
import { parseSshPublicKeys, sanitizeSshPublicKey } from "../src/server/ssh-setup.js";
import { STARTER_BLUEPRINT_PRESETS } from "../src/server/templates.js";
import { WL_MSG_STREAM_OPEN } from "../src/server/wayland-bridge.js";
import { WlandBinaryManager } from "../src/server/wland-binary.js";

const gzipAsync = promisify(zlib.gzip);

class SessionClient {
  private readonly baseUrl: string;
  cookie = "";

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl;
  }

  async login(username: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/auth/dev-login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username })
    });
    assert.equal(res.status, 200);
    const setCookie = res.headers.get("set-cookie");
    assert.ok(setCookie, "Expected session Set-Cookie header");
    this.cookie = setCookie.split(";")[0];
  }

  async json<T = unknown>(
    urlPath: string,
    init?: RequestInit & { bodyObj?: unknown }
  ): Promise<{ status: number; data: T }> {
    const headers: Record<string, string> = {
      ...(this.cookie ? { cookie: this.cookie } : {}),
      ...(init?.bodyObj !== undefined ? { "content-type": "application/json" } : {}),
      ...((init?.headers as Record<string, string>) ?? {})
    };
    const res = await fetch(`${this.baseUrl}${urlPath}`, {
      ...init,
      headers,
      ...(init?.bodyObj !== undefined ? { body: JSON.stringify(init.bodyObj) } : {})
    });
    const text = await res.text();
    let data: unknown = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    return { status: res.status, data: data as T };
  }
}

/**
 * Builds a minimal USTAR tar archive buffer in memory (files, dirs, symlinks) for mock OCI layers.
 */
function buildTarArchive(
  entries: Array<
    | { name: string; type: "file"; content: Buffer | string; mode?: number }
    | { name: string; type: "dir"; mode?: number }
    | { name: string; type: "symlink"; linkname: string; mode?: number }
  >
): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const contentBuf =
      entry.type === "file"
        ? Buffer.isBuffer(entry.content)
          ? entry.content
          : Buffer.from(entry.content, "utf8")
        : Buffer.alloc(0);
    const header = Buffer.alloc(512, 0);
    const cleanName = entry.name.replace(/^\/+/, "");
    header.write(cleanName, 0, Math.min(100, cleanName.length), "utf8");
    const mode = entry.mode ?? (entry.type === "dir" ? 0o755 : entry.type === "symlink" ? 0o777 : 0o644);
    header.write(mode.toString(8).padStart(7, "0") + "\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(contentBuf.byteLength.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
    const mtime = Math.floor(Date.now() / 1000);
    header.write(mtime.toString(8).padStart(11, "0") + "\0", 136, 12, "ascii");
    header.fill(0x20, 148, 156); // spaces for checksum calculation
    header[156] = entry.type === "dir" ? 0x35 : entry.type === "symlink" ? 0x32 : 0x30;
    if (entry.type === "symlink") {
      header.write(entry.linkname, 157, Math.min(100, entry.linkname.length), "utf8");
    }
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let chksum = 0;
    for (let i = 0; i < 512; i++) chksum += header[i];
    header.write(chksum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");

    chunks.push(header);
    if (contentBuf.byteLength > 0) {
      chunks.push(contentBuf);
      const pad = (512 - (contentBuf.byteLength % 512)) % 512;
      if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}

function sha256Digest(buf: Buffer): string {
  return `sha256:${crypto.createHash("sha256").update(buf).digest("hex")}`;
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      if (!addr || typeof addr === "string") {
        s.close();
        reject(new Error("Could not allocate port"));
        return;
      }
      const p = addr.port;
      s.close(() => resolve(p));
    });
    s.on("error", reject);
  });
}

// ---------------------------------------------------------------------------
// 1. Unit tests: SSH key validation, OCI ref parser & SSRF, Wland binary & preset
// ---------------------------------------------------------------------------

test("SSH public key sanitizer accepts valid OpenSSH keys and rejects injections", () => {
  const ed = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl dev@laptop";
  assert.equal(sanitizeSshPublicKey(`  ${ed}  `), ed);

  const parsed = parseSshPublicKeys(`# comment\n${ed}\n${ed}\n`);
  assert.deepEqual(parsed, [ed]);

  // Reject newlines, NUL, key options (command=), unknown key types, short base64
  assert.throws(() => sanitizeSshPublicKey(`${ed}\nssh-ed25519 AAAA`));
  assert.throws(() => sanitizeSshPublicKey(`command="/bin/sh" ${ed}`));
  assert.throws(() => sanitizeSshPublicKey("ssh-dss AAAAB3NzaC1kc3MAAACBA..."));
  assert.throws(() => sanitizeSshPublicKey("ssh-ed25519 not_valid_$$$"));
  assert.throws(() => sanitizeSshPublicKey(""));
});

test("OCI image ref parser handles Docker Hub short names, registries, digests, and SSRF protection", async () => {
  const py = parseOciImageRef("python:3.12-alpine");
  assert.equal(py.registry, "registry-1.docker.io");
  assert.equal(py.repository, "library/python");
  assert.equal(py.reference, "3.12-alpine");
  assert.equal(py.isDigest, false);

  const ghcr = parseOciImageRef("ghcr.io/patattzel/kernbox:v0.20.0");
  assert.equal(ghcr.registry, "ghcr.io");
  assert.equal(ghcr.repository, "patattzel/kernbox");
  assert.equal(ghcr.reference, "v0.20.0");

  const dig = parseOciImageRef("ubuntu@sha256:" + "a".repeat(64));
  assert.equal(dig.registry, "registry-1.docker.io");
  assert.equal(dig.repository, "library/ubuntu");
  assert.equal(dig.isDigest, true);

  assert.throws(() => parseOciImageRef(""));
  assert.throws(() => parseOciImageRef("bad ref with spaces:latest"));
  assert.throws(() => parseOciImageRef("ubuntu@sha256:nothex"));

  // SSRF protection: cloud metadata & private loopback blocked when allowPrivateNetwork is false
  const tmpOut = path.join(os.tmpdir(), `kernbox-ssrf-${Date.now()}.ext4`);
  await assert.rejects(
    () =>
      importOciImageToExt4({
        image: "169.254.169.254/metadata:latest",
        outputExt4Path: tmpOut,
        allowPrivateNetwork: false
      }),
    /blocked|private|metadata|refused/i
  );
  await assert.rejects(
    () =>
      importOciImageToExt4({
        image: "127.0.0.1:5000/private:latest",
        outputExt4Path: tmpOut,
        allowPrivateNetwork: false
      }),
    /blocked|private|loopback/i
  );
});

test("WlandBinaryManager extracts valid Linux ARM64 ELF wlandr binary & Wayland preset exists", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-wland-bin-"));
  try {
    const mgr = new WlandBinaryManager(tmpDir);
    assert.equal(mgr.isAvailable(), true, "Bundled wlandr-linux-arm64.br should be available in node_modules/wland");
    const binDir = await mgr.ensureBinaryDir();
    const binPath = path.join(binDir, "wlandr");
    const st = await fsp.stat(binPath);
    assert.ok(st.size > 100_000, `Expected >100 KiB static ARM64 binary, got ${st.size}`);
    assert.ok((st.mode & 0o111) !== 0, "wlandr must be executable");

    const hdr = Buffer.alloc(24);
    const fh = await fsp.open(binPath, "r");
    try {
      await fh.read(hdr, 0, 24, 0);
    } finally {
      await fh.close();
    }
    // ELF magic: 7f 45 4c 46, class=64-bit (2), little-endian (1), e_machine=EM_AARCH64 (0xb7 = 183)
    assert.equal(hdr[0], 0x7f);
    assert.equal(hdr[1], 0x45);
    assert.equal(hdr[2], 0x4c);
    assert.equal(hdr[3], 0x46);
    assert.equal(hdr[4], 2);
    assert.equal(hdr.readUInt16LE(18), 0xb7);

    const waylandPreset = STARTER_BLUEPRINT_PRESETS.find((p) => p.id === "wayland-desktop-debian");
    assert.ok(waylandPreset, "wayland-desktop-debian starter preset must exist");
    assert.equal(waylandPreset.desktop, true);
    assert.equal(waylandPreset.desktopBackend, "wayland");
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. End-to-End Integration Test:
//    - Pillar 1: SSH-over-WebSocket CLI (`kernbox-ssh proxy` & `forward`, auth scopes, hibernate wake)
//    - Pillar 2: OCI Distribution v2 linux/arm64 import -> REAL booted unkernel Linux 7.x VM
//    - Pillar 3: Wayland (`wland`) Server-Compute VM with `/dev/kwshm`, `wlandr`, & WS bridge handshake
// ---------------------------------------------------------------------------

test(
  "E2E: SSH-over-WebSocket CLI, OCI linux/arm64 image import & boot, and wland Wayland compositor",
  { timeout: 240_000 },
  async () => {
    const tmpData = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-v20-e2e-"));
    const prevEnv = {
      DATA_DIR: process.env.DATA_DIR,
      PORT: process.env.PORT,
      HOST: process.env.HOST,
      ALLOW_DEV_AUTH: process.env.ALLOW_DEV_AUTH,
      ALLOW_PRIVATE_NETWORK: process.env.ALLOW_PRIVATE_NETWORK,
      DISTRO_CACHE_DIR: process.env.DISTRO_CACHE_DIR,
      IDLE_TIMEOUT_MINUTES: process.env.IDLE_TIMEOUT_MINUTES
    };

    const sharedDistroCache = path.resolve(process.cwd(), "distros-cache");

    let handle: KernboxServerHandle | null = null;
    let mockRegistry: http.Server | null = null;

    try {
      handle = await createKernboxServer({
        port: 0,
        host: "127.0.0.1",
        dataDir: tmpData,
        distroCacheDir: sharedDistroCache,
        bundledDistroDir: sharedDistroCache,
        oidc: null,
        allowDevAuth: true,
        allowPrivateNetwork: true,
        idleTimeoutMs: 0
      });
      const baseUrl = `http://127.0.0.1:${handle.port}`;
      const wsBaseUrl = `ws://127.0.0.1:${handle.port}`;

      // 2a. Verify GET /cli/kernbox-ssh serves the downloadable standalone CLI unauthenticated
      const cliRes = await fetch(`${baseUrl}/cli/kernbox-ssh`);
      assert.equal(cliRes.status, 200);
      const cliText = await cliRes.text();
      assert.ok(cliText.startsWith("#!/usr/bin/env node"), "CLI should start with node shebang");
      assert.ok(cliText.includes("connectRawWebSocket"), "CLI should contain built-in WS client");

      // Log in & create scoped PATs
      const alice = new SessionClient(baseUrl);
      await alice.login("alice-v20");

      const meRes = await alice.json<{ wlandVersion?: string | null; limits: { maxOciImportMiB: number } }>("/api/me");
      assert.equal(meRes.status, 200);
      assert.ok(meRes.data.wlandVersion, "wlandVersion should be exposed in /api/me");
      assert.ok(meRes.data.limits.maxOciImportMiB >= 64);

      const readTok = (
        await alice.json<{ token: string }>("/api/tokens", {
          method: "POST",
          bodyObj: { name: "read-only", scope: "read" }
        })
      ).data.token;
      const execTok = (
        await alice.json<{ token: string }>("/api/tokens", {
          method: "POST",
          bodyObj: { name: "ssh-exec", scope: "exec" }
        })
      ).data.token;
      const fullTok = (
        await alice.json<{ token: string }>("/api/tokens", {
          method: "POST",
          bodyObj: { name: "full-mcp", scope: "full" }
        })
      ).data.token;

      // =====================================================================
      // PILLAR 1: SSH-over-WebSocket CLI + Raw TCP Tunnel + Hibernate Auto-Wake
      // =====================================================================

      const createSshVm = await alice.json<{ instance: { id: string; name: string } }>("/api/instances", {
        method: "POST",
        bodyObj: {
          name: "ssh-devbox",
          distro: "alpine",
          memoryMiB: 256,
          cpus: 1,
          network: false,
          autoStart: true
        }
      });
      assert.equal(createSshVm.status, 201);
      const sshVmId = createSshVm.data.instance.id;

      // Check GET /api/instances/:id/ssh/info (resolving by NAME as well as ID)
      const sshInfo = await alice.json<{
        instanceId: string;
        port: number;
        sshdListening: boolean;
        cliInstallCommand: string;
        sshConfig: string;
        vscodeCommand: string;
        cursorCommand: string;
      }>(`/api/instances/ssh-devbox/ssh/info`);
      assert.equal(sshInfo.status, 200);
      assert.equal(sshInfo.data.instanceId, sshVmId);
      assert.equal(sshInfo.data.port, 22);
      assert.equal(sshInfo.data.sshdListening, false);
      assert.ok(sshInfo.data.cliInstallCommand.includes("/cli/kernbox-ssh"));
      assert.ok(sshInfo.data.sshConfig.includes("ProxyCommand"));
      assert.ok(sshInfo.data.vscodeCommand.includes("code --remote ssh-remote+"));
      assert.ok(sshInfo.data.cursorCommand.includes("cursor --remote ssh-remote+"));

      // Start a real TCP echo server inside the booted Alpine VM on 127.0.0.1:2222 using BusyBox nc
      const startEchoRes = await alice.json<{ exitCode: number }>(`/api/instances/${sshVmId}/exec`, {
        method: "POST",
        bodyObj: {
          shell: true,
          command:
            "nohup sh -c 'while true; do nc -ll -p 2222 -s 127.0.0.1 -e /bin/cat; done' >/dev/null 2>&1 & sleep 0.3; pgrep -f 'nc -ll' >/dev/null && echo ECHO_READY"
        }
      });
      assert.equal(startEchoRes.status, 200);
      assert.equal(startEchoRes.data.exitCode, 0);

      // Auth checks on WS /ws/instances/ssh-devbox/tcp/2222
      const expectWsStatus = (url: string, headers: Record<string, string> = {}) =>
        new Promise<number>((resolve, reject) => {
          const ws = new WebSocket(url, { headers });
          ws.on("unexpected-response", (_req, res) => {
            ws.close();
            resolve(res.statusCode ?? 0);
          });
          ws.on("open", () => {
            ws.close();
            resolve(101);
          });
          ws.on("error", (err) => {
            if (!err.message.includes("Unexpected server response")) reject(err);
          });
        });

      assert.equal(await expectWsStatus(`${wsBaseUrl}/ws/instances/ssh-devbox/tcp/2222`), 401);
      assert.equal(
        await expectWsStatus(`${wsBaseUrl}/ws/instances/ssh-devbox/tcp/2222`, {
          Authorization: `Bearer ${readTok}`
        }),
        403
      );

      // Test `bin/kernbox-ssh.mjs proxy` subprocess (exact SSH ProxyCommand path!) using instance NAME
      const proxyOutput = await new Promise<string>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            path.resolve(process.cwd(), "bin/kernbox-ssh.mjs"),
            "proxy",
            "--url",
            baseUrl,
            "--port",
            "2222",
            "ssh-devbox"
          ],
          {
            env: { ...process.env, KERNBOX_TOKEN: execTok },
            stdio: ["pipe", "pipe", "pipe"]
          }
        );
        let out = "";
        let errOut = "";
        child.stdout.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
          if (out.includes("HELLO_SSH_WS_TUNNEL_V20\n")) {
            child.stdin.end();
          }
        });
        child.stderr.on("data", (c: Buffer) => {
          errOut += c.toString("utf8");
        });
        child.on("error", reject);
        child.on("close", () => {
          if (out.includes("HELLO_SSH_WS_TUNNEL_V20\n")) resolve(out);
          else reject(new Error(`Proxy output mismatch: stdout=${JSON.stringify(out)} stderr=${JSON.stringify(errOut)}`));
        });
        child.stdin.write("HELLO_SSH_WS_TUNNEL_V20\n");
      });
      assert.equal(proxyOutput, "HELLO_SSH_WS_TUNNEL_V20\n");

      // Test `bin/kernbox-ssh.mjs forward` local TCP forwarder end-to-end!
      const localFwdPort = await getFreePort();
      const fwdProc = spawn(
        process.execPath,
        [
          path.resolve(process.cwd(), "bin/kernbox-ssh.mjs"),
          "forward",
          "--url",
          baseUrl,
          "ssh-devbox",
          `${localFwdPort}:2222`
        ],
        {
          env: { ...process.env, KERNBOX_TOKEN: execTok },
          stdio: ["ignore", "pipe", "pipe"]
        }
      );
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("kernbox-ssh forward did not start listening")), 5000);
          fwdProc.stderr.on("data", (c: Buffer) => {
            if (c.toString("utf8").includes(`127.0.0.1:${localFwdPort}`)) {
              clearTimeout(timer);
              resolve();
            }
          });
          fwdProc.on("exit", (code) => {
            clearTimeout(timer);
            reject(new Error(`kernbox-ssh forward exited early with code ${code}`));
          });
        });

        const echoed = await new Promise<string>((resolve, reject) => {
          const sock = net.connect(localFwdPort, "127.0.0.1", () => {
            sock.write("FORWARD_TEST_PAYLOAD\n");
          });
          let buf = "";
          sock.on("data", (d) => {
            buf += d.toString("utf8");
            if (buf.includes("\n") && !sock.writableEnded) sock.end();
          });
          // Wait for the forwarder's FIN before requesting a VM snapshot.
          sock.setTimeout(5000, () => sock.destroy(new Error("Forwarded socket did not close")));
          sock.once("close", () => resolve(buf));
          sock.on("error", reject);
        });
        assert.equal(echoed, "FORWARD_TEST_PAYLOAD\n");
      } finally {
        if (fwdProc.exitCode === null && fwdProc.signalCode === null) {
          const closed = once(fwdProc, "close");
          fwdProc.kill("SIGTERM");
          await closed;
        }
      }

      // Test Hibernate + transparent Auto-Wake over SSH-over-WebSocket!
      const hibRes = await alice.json<{ instance: { status: string } }>(`/api/instances/${sshVmId}/hibernate`, {
        method: "POST"
      });
      assert.equal(hibRes.status, 200, JSON.stringify(hibRes.data));
      assert.equal(hibRes.data.instance.status, "hibernated");

      const wakeEcho = await new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(`${wsBaseUrl}/ws/instances/${sshVmId}/tcp/2222`, {
          headers: { Authorization: `Bearer ${execTok}` }
        });
        let received = "";
        ws.on("open", () => {
          ws.send(Buffer.from("WAKE_OVER_SSH_WS\n"));
        });
        ws.on("message", (data) => {
          received += Buffer.isBuffer(data) ? data.toString("utf8") : Buffer.from(data as ArrayBuffer).toString("utf8");
          if (received.includes("WAKE_OVER_SSH_WS\n")) {
            ws.close();
            resolve(received);
          }
        });
        ws.on("error", reject);
      });
      assert.equal(wakeEcho, "WAKE_OVER_SSH_WS\n");

      // Grab the real static ARM64 /bin/busybox binary from the booted Alpine VM so our mock OCI image boots a REAL Linux 7.x kernel!
      const busyboxRes = await alice.json<{ stdout: string; stderr: string; exitCode: number }>(`/api/instances/${sshVmId}/exec`, {
        method: "POST",
        bodyObj: {
          shell: true,
          command: "cp /run/kw-lower/bin/busybox /work/busybox-arm64 && chmod 755 /work/busybox-arm64"
        }
      });
      assert.equal(busyboxRes.status, 200);
      assert.equal(busyboxRes.data.exitCode, 0, `busybox copy failed: ${busyboxRes.data.stderr}`);
      const dlBusyboxRes = await fetch(`${baseUrl}/api/instances/${sshVmId}/files/download?path=busybox-arm64`, {
        headers: { authorization: `Bearer ${fullTok}` }
      });
      assert.equal(dlBusyboxRes.status, 200);
      const arm64Busybox = Buffer.from(await dlBusyboxRes.arrayBuffer());
      assert.ok(arm64Busybox.byteLength > 900_000, `Expected full static ARM64 busybox binary, got ${arm64Busybox.byteLength} bytes`);
      assert.equal(arm64Busybox.subarray(0, 4).toString("hex"), "7f454c46", "Expected ELF header");

      // Stop ssh-devbox to free running slot
      await alice.json(`/api/instances/${sshVmId}/stop`, { method: "POST" });

      // =====================================================================
      // PILLAR 2: OCI Distribution v2 linux/arm64 Image Import -> Real VM Boot
      // =====================================================================

      // Build 2 real gzipped OCI layers:
      //  Layer 1: static ARM64 /bin/busybox, /bin/sh -> busybox, /etc/oci-hello.txt, /etc/obsolete.txt
      //  Layer 2: /etc/oci-layer2.txt + OCI whiteout `etc/.wh.obsolete.txt`
      const layer1Tar = buildTarArchive([
        { name: "bin", type: "dir", mode: 0o755 },
        { name: "etc", type: "dir", mode: 0o755 },
        { name: "bin/busybox", type: "file", content: arm64Busybox, mode: 0o755 },
        { name: "bin/sh", type: "symlink", linkname: "busybox" },
        { name: "bin/cat", type: "symlink", linkname: "busybox" },
        { name: "bin/ls", type: "symlink", linkname: "busybox" },
        { name: "bin/env", type: "symlink", linkname: "busybox" },
        { name: "bin/echo", type: "symlink", linkname: "busybox" },
        { name: "etc/oci-hello.txt", type: "file", content: "hello-from-oci-layer-1\n" },
        { name: "etc/obsolete.txt", type: "file", content: "should-be-removed-by-whiteout\n" }
      ]);
      const layer2Tar = buildTarArchive([
        { name: "etc/oci-layer2.txt", type: "file", content: "hello-from-oci-layer-2\n" },
        { name: "etc/.wh.obsolete.txt", type: "file", content: "" }
      ]);
      const layer1Gz = await gzipAsync(layer1Tar);
      const layer2Gz = await gzipAsync(layer2Tar);
      const layer1Digest = sha256Digest(layer1Gz);
      const layer2Digest = sha256Digest(layer2Gz);

      const ociConfigBuf = Buffer.from(
        JSON.stringify({
          architecture: "arm64",
          os: "linux",
          config: {
            Env: ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "OCI_GREETING=kernbox_oci_works"],
            ExposedPorts: { "8080/tcp": {} },
            WorkingDir: "/work",
            Cmd: ["/bin/sh"]
          },
          rootfs: { type: "layers", diff_ids: [sha256Digest(layer1Tar), sha256Digest(layer2Tar)] }
        }),
        "utf8"
      );
      const ociConfigDigest = sha256Digest(ociConfigBuf);

      const arm64ManifestBuf = Buffer.from(
        JSON.stringify({
          schemaVersion: 2,
          mediaType: "application/vnd.oci.image.manifest.v1+json",
          config: {
            mediaType: "application/vnd.oci.image.config.v1+json",
            digest: ociConfigDigest,
            size: ociConfigBuf.byteLength
          },
          layers: [
            { mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", digest: layer1Digest, size: layer1Gz.byteLength },
            { mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", digest: layer2Digest, size: layer2Gz.byteLength }
          ]
        }),
        "utf8"
      );
      const arm64ManifestDigest = sha256Digest(arm64ManifestBuf);

      const amd64OnlyIndexBuf = Buffer.from(
        JSON.stringify({
          schemaVersion: 2,
          mediaType: "application/vnd.oci.image.index.v1+json",
          manifests: [
            {
              mediaType: "application/vnd.oci.image.manifest.v1+json",
              digest: "sha256:" + "1".repeat(64),
              size: 123,
              platform: { os: "linux", architecture: "amd64" }
            }
          ]
        }),
        "utf8"
      );

      const multiArchIndexBuf = Buffer.from(
        JSON.stringify({
          schemaVersion: 2,
          mediaType: "application/vnd.oci.image.index.v1+json",
          manifests: [
            {
              mediaType: "application/vnd.oci.image.manifest.v1+json",
              digest: "sha256:" + "2".repeat(64),
              size: 123,
              platform: { os: "linux", architecture: "amd64" }
            },
            {
              mediaType: "application/vnd.oci.image.manifest.v1+json",
              digest: arm64ManifestDigest,
              size: arm64ManifestBuf.byteLength,
              platform: { os: "linux", architecture: "arm64", variant: "v8" }
            }
          ]
        }),
        "utf8"
      );

      const blobs = new Map<string, Buffer>([
        [ociConfigDigest, ociConfigBuf],
        [layer1Digest, layer1Gz],
        [layer2Digest, layer2Gz]
      ]);

      const regPort = await getFreePort();
      mockRegistry = http.createServer((req, res) => {
        const u = new URL(req.url || "/", `http://127.0.0.1:${regPort}`);
        if (u.pathname === "/token") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ token: "mock-oci-bearer-token" }));
          return;
        }
        if (req.headers.authorization !== "Bearer mock-oci-bearer-token") {
          res.writeHead(401, {
            "www-authenticate": `Bearer realm="http://127.0.0.1:${regPort}/token",service="mock-reg",scope="repository:demo/app:pull"`
          });
          res.end("unauthorized");
          return;
        }
        if (u.pathname === "/v2/demo/app/manifests/v1") {
          res.writeHead(200, {
            "content-type": "application/vnd.oci.image.index.v1+json",
            "docker-content-digest": sha256Digest(multiArchIndexBuf)
          });
          res.end(multiArchIndexBuf);
          return;
        }
        if (u.pathname === `/v2/demo/app/manifests/${arm64ManifestDigest}`) {
          res.writeHead(200, {
            "content-type": "application/vnd.oci.image.manifest.v1+json",
            "docker-content-digest": arm64ManifestDigest
          });
          res.end(arm64ManifestBuf);
          return;
        }
        if (u.pathname === "/v2/demo/amd64only/manifests/latest") {
          res.writeHead(200, { "content-type": "application/vnd.oci.image.index.v1+json" });
          res.end(amd64OnlyIndexBuf);
          return;
        }
        const blobMatch = /^\/v2\/demo\/app\/blobs\/(sha256:[a-f0-9]{64})$/.exec(u.pathname);
        if (blobMatch) {
          const data = blobs.get(blobMatch[1]);
          if (data) {
            res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(data.byteLength) });
            res.end(data);
            return;
          }
        }
        res.writeHead(404);
        res.end("not found");
      });
      await new Promise<void>((resolve) => mockRegistry!.listen(regPort, "127.0.0.1", resolve));

      // Verify amd64-only image fails cleanly with clear linux/arm64 message
      await assert.rejects(
        () =>
          importOciImageToExt4({
            image: `127.0.0.1:${regPort}/demo/amd64only:latest`,
            outputExt4Path: path.join(tmpData, "should-not-exist.ext4"),
            allowPrivateNetwork: true,
            allowInsecureHttp: true
          }),
        /linux\/arm64/i
      );

      // Import the multi-arch OCI image via MCP `kernbox_import_oci_image` (wait: true)!
      const mcpResp = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${fullTok}`,
          "content-type": "application/json"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 42,
          method: "tools/call",
          params: {
            name: "kernbox_import_oci_image",
            arguments: {
              image: `127.0.0.1:${regPort}/demo/app:v1`,
              name: "oci-demo-app",
              allowInsecureHttp: true,
              wait: true
            }
          }
        })
      });
      assert.equal(mcpResp.status, 200);
      const mcpBody = (await mcpResp.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> };
      };
      assert.ok(!mcpBody.result.isError, `MCP kernbox_import_oci_image failed: ${mcpBody.result.content[0]?.text}`);
      const imported = JSON.parse(mcpBody.result.content[0].text) as {
        job: { status: string; templateId: string };
        template: { id: string; ociImage: string; ociDigest: string; ociPorts: number[]; customDistroFile: string };
      };
      assert.equal(imported.job.status, "succeeded");
      assert.equal(imported.template.customDistroFile, "distro.ext4");
      assert.deepEqual(imported.template.ociPorts, [8080]);
      assert.equal(imported.template.ociDigest, arm64ManifestDigest);

      // ACTUALLY CREATE AND BOOT A REAL UNKERNEL LINUX 7.x VM FROM THE IMPORTED OCI TEMPLATE!!
      const createOciVm = await alice.json<{
        instance: { id: string; status: string; hasCustomRootfs: boolean; ociImage: string };
      }>("/api/instances", {
        method: "POST",
        bodyObj: {
          name: "oci-boot-test",
          templateId: imported.template.id,
          memoryMiB: 256,
          cpus: 1,
          network: false,
          autoStart: true
        }
      });
      assert.equal(createOciVm.status, 201);
      assert.equal(createOciVm.data.instance.status, "running");
      assert.equal(createOciVm.data.instance.hasCustomRootfs, true);
      const ociVmId = createOciVm.data.instance.id;

      // Verify layer 1, layer 2, OCI whiteout deletion, kw-distro key, and OCI ENV inside the LIVE booted OCI VM!
      const ociCheck = await alice.json<{ stdout: string; stderr: string; exitCode: number }>(
        `/api/instances/${ociVmId}/exec`,
        {
          method: "POST",
          bodyObj: {
            shell: true,
            command: [
              ". /etc/profile.d/kernbox-oci-env.sh",
              'echo "L1=$(cat /etc/oci-hello.txt)"',
              'echo "L2=$(cat /etc/oci-layer2.txt)"',
              '[ ! -e /etc/obsolete.txt ] && echo "WHITEOUT_OK"',
              'echo "ENV=$OCI_GREETING"',
              'echo "DISTRO=$(cat /usr/lib/kw-distro)"'
            ].join(" && ")
          }
        }
      );
      assert.equal(ociCheck.status, 200);
      assert.equal(ociCheck.data.exitCode, 0, `OCI VM exec failed: ${ociCheck.data.stderr}`);
      assert.ok(ociCheck.data.stdout.includes("L1=hello-from-oci-layer-1"));
      assert.ok(ociCheck.data.stdout.includes("L2=hello-from-oci-layer-2"));
      assert.ok(ociCheck.data.stdout.includes("WHITEOUT_OK"));
      assert.ok(ociCheck.data.stdout.includes("ENV=kernbox_oci_works"));
      assert.match(ociCheck.data.stdout, /DISTRO=[a-z0-9]+/);

      await alice.json(`/api/instances/${ociVmId}/stop`, { method: "POST" });

      // =====================================================================
      // PILLAR 3: Wayland (`wland`) Multi-Window Compositor + Server WS Bridge
      // =====================================================================

      const createWlVm = await alice.json<{
        instance: { id: string; status: string; desktop: boolean; desktopBackend: string };
      }>("/api/instances", {
        method: "POST",
        bodyObj: {
          name: "wayland-box",
          distro: "alpine",
          desktop: true,
          desktopBackend: "wayland",
          startupCommand: "wland foot",
          memoryMiB: 256,
          cpus: 1,
          network: false,
          autoStart: true
        }
      });
      assert.equal(createWlVm.status, 201);
      assert.equal(createWlVm.data.instance.status, "running");
      assert.equal(createWlVm.data.instance.desktop, true);
      assert.equal(createWlVm.data.instance.desktopBackend, "wayland");
      const wlVmId = createWlVm.data.instance.id;

      const hasStartup = async () => {
        const res = await alice.json<{ instance: { terminals: { id: string }[] } }>(`/api/instances/${wlVmId}`);
        return res.data.instance.terminals.some(t => t.id === "startup");
      };
      assert.equal(await hasStartup(), false, "foot must wait for the Desktop bridge");

      // Verify /dev/kwshm AND bundled /usr/lib/kw/wlandr executable inside the guest ARM64 kernel!
      const wlGuestCheck = await alice.json<{ stdout: string; stderr: string; exitCode: number }>(
        `/api/instances/${wlVmId}/exec`,
        {
          method: "POST",
          bodyObj: {
            shell: true,
            command: '[ -c /dev/kwshm ] && echo "KWSHM_OK" && [ -x /usr/lib/kw/wlandr ] && echo "WLANDR_EXEC_OK" && /usr/lib/kw/wlandr --help >/dev/null 2>&1 && echo "WLANDR_RUNS_OK"'
          }
        }
      );
      assert.equal(wlGuestCheck.status, 200);
      assert.equal(wlGuestCheck.data.exitCode, 0, `Wayland guest check failed: ${wlGuestCheck.data.stderr}`);
      assert.ok(wlGuestCheck.data.stdout.includes("KWSHM_OK"), "Guest must have /dev/kwshm device node");
      assert.ok(wlGuestCheck.data.stdout.includes("WLANDR_EXEC_OK"), "Bundled wlandr must be mounted at /usr/lib/kw/wlandr");
      assert.ok(wlGuestCheck.data.stdout.includes("WLANDR_RUNS_OK"), "Static ARM64 wlandr must execute inside Alpine VM");

      // Verify WS /ws/instances/:id/wayland rejects unauthenticated (401) and non-Wayland instance (409)
      assert.equal(await expectWsStatus(`${wsBaseUrl}/ws/instances/${wlVmId}/wayland`), 401);
      assert.equal(
        await expectWsStatus(`${wsBaseUrl}/ws/instances/${sshVmId}/wayland`, { Cookie: alice.cookie }),
        409
      );

      // Connect authenticated client to WS /ws/instances/:id/wayland, launch `wlandr --link vsock:2:1023 -- true` inside guest,
      // and assert the server Wayland bridge accepts vsock:1023 and forwards WL_MSG_STREAM_OPEN (0x02)!
      const gotStreamOpen = await new Promise<boolean>((resolve, reject) => {
        const ws = new WebSocket(`${wsBaseUrl}/ws/instances/${wlVmId}/wayland`, {
          headers: { Cookie: alice.cookie }
        });
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error("Timed out waiting for WL_MSG_STREAM_OPEN from wlandr over vsock:1023"));
        }, 12_000);

        ws.on("open", () => {
          // Trigger wlandr inside the guest to dial vsock:2:1023
          void alice
            .json(`/api/instances/${wlVmId}/exec`, {
              method: "POST",
              bodyObj: {
                shell: true,
                command: "/usr/lib/kw/wlandr --link vsock:2:1023 --buffers kwshm >/dev/null 2>&1 & WPID=$!; sleep 1; kill $WPID 2>/dev/null || true"
              }
            })
            .catch(() => {});
        });

        ws.on("message", (data) => {
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          if (buf.byteLength >= 5 && buf[0] === WL_MSG_STREAM_OPEN) {
            clearTimeout(timer);
            ws.close();
            resolve(true);
          }
        });

        ws.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      assert.equal(gotStreamOpen, true, "Wayland bridge must emit WL_MSG_STREAM_OPEN when guest wlandr dials vsock:1023");

      assert.equal(await hasStartup(), true, "the first connected Desktop starts foot");
      // This minimal guest has no foot package. Its exited Startup tab is
      // retained for logs, just like a terminal after the compositor disconnects.
      const manager = handle.vmManager;
      const startup = () => manager.getOrCreateTerminal("dev:alice-v20", wlVmId, "startup");
      const first = await startup();
      assert.equal(first.id, "startup");
      const reconnect = new WebSocket(`${wsBaseUrl}/ws/instances/${wlVmId}/wayland`, {
        headers: { Cookie: alice.cookie }
      });
      try {
        await once(reconnect, "open");
        const deadline = Date.now() + 8000;
        while ((await startup()) === first && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        const replacement = await startup();
        assert.equal(first.isClosed, true);
        assert.notEqual(replacement, first, "reconnecting must replace the exited launcher");
        assert.equal(replacement.id, "startup");
      } finally {
        reconnect.close();
      }
      await alice.json(`/api/instances/${wlVmId}/stop`, { method: "POST" });
    } finally {
      if (mockRegistry) {
        await new Promise<void>((resolve) => mockRegistry!.close(() => resolve()));
      }
      if (handle) {
        await handle.close();
      }
      await fsp.rm(tmpData, { recursive: true, force: true }).catch(() => {});
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }
);
