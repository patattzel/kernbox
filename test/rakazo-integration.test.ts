import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import zlib from "node:zlib";
import type { Evdev } from "unkernel/node";
import { WebSocket } from "ws";
import { loadConfig } from "../src/server/config.js";
import {
  EVDEV_BTN_LEFT,
  EVDEV_BTN_MIDDLE,
  EVDEV_BTN_RIGHT,
  executeDesktopActionsOnEvdev,
  resolveLinuxKeySpec,
  resolvePointerButton
} from "../src/server/desktop-input.js";
import { encodeRgbaToPng, parsePngDimensions } from "../src/server/display-png.js";
import { createKernboxServer, type KernboxServerHandle } from "../src/server/index.js";
import {
  isAllowedPrivateHost,
  isMetadataOrLinkLocalIp,
  parseAllowedPrivateHosts,
  SafeWispServer
} from "../src/server/safe-wisp.js";
import { STARTER_BLUEPRINT_PRESETS } from "../src/server/templates.js";
import type { DesktopAction } from "../src/server/types.js";

class CookieClient {
  private cookie = "";
  constructor(private readonly baseUrl: string) {}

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

describe("display-png RGBA -> PNG encoder & parser", () => {
  it("encodes 8-bit RGBA pixels into valid PNG with CRC32-verified chunks and exact scanlines", () => {
    const width = 4;
    const height = 3;
    const rgba = Buffer.alloc(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      rgba[i * 4] = (i * 21) & 0xff;
      rgba[i * 4 + 1] = (i * 53) & 0xff;
      rgba[i * 4 + 2] = (i * 97) & 0xff;
      rgba[i * 4 + 3] = 255;
    }

    const png = encodeRgbaToPng(rgba, width, height);
    const meta = parsePngDimensions(png);
    assert.deepEqual(meta, {
      width: 4,
      height: 3,
      bitDepth: 8,
      colorType: 6
    });

    // Extract IDAT payload and inflate to confirm lossless pixel round-trip
    const idatLen = png.readUInt32BE(33);
    assert.equal(png.subarray(37, 41).toString("ascii"), "IDAT");
    const inflated = zlib.inflateSync(png.subarray(41, 41 + idatLen));
    const stride = 1 + width * 4;
    assert.equal(inflated.byteLength, height * stride);
    for (let y = 0; y < height; y++) {
      assert.equal(inflated[y * stride], 0); // filter 0 (None)
      assert.deepEqual(
        inflated.subarray(y * stride + 1, (y + 1) * stride),
        rgba.subarray(y * width * 4, (y + 1) * width * 4)
      );
    }

    // Reject invalid dimensions, short buffers, and corrupted CRC32
    assert.throws(() => encodeRgbaToPng(rgba, 0, 3), /Invalid PNG dimensions/);
    assert.throws(() => encodeRgbaToPng(Buffer.alloc(8), 4, 3), /RGBA buffer too small/);
    assert.throws(() => parsePngDimensions(Buffer.from("not-a-png")), /too short|Invalid PNG signature/);

    const corrupted = Buffer.from(png);
    corrupted[20] ^= 0xff;
    assert.throws(() => parsePngDimensions(corrupted), /CRC32 mismatch/);
  });
});

describe("desktop-input validation, key chords & Evdev action mapping", () => {
  it("maps Linux evdev key chords, pointer buttons, normalized/pixel coordinates, and guarantees releaseAll()", async () => {
    assert.equal(resolvePointerButton(undefined), EVDEV_BTN_LEFT);
    assert.equal(resolvePointerButton("left"), EVDEV_BTN_LEFT);
    assert.equal(resolvePointerButton("middle"), EVDEV_BTN_MIDDLE);
    assert.equal(resolvePointerButton("right"), EVDEV_BTN_RIGHT);
    assert.throws(() => resolvePointerButton("side"), /Unsupported pointer button/);

    // Key & chord mappings
    assert.deepEqual(resolveLinuxKeySpec("Enter", undefined), { code: 28, modifiers: [] });
    assert.deepEqual(resolveLinuxKeySpec("Ctrl+C", undefined), { code: 46, modifiers: [29] });
    assert.deepEqual(resolveLinuxKeySpec("Ctrl+Shift+T", undefined), { code: 20, modifiers: [29, 42] });
    assert.deepEqual(resolveLinuxKeySpec("A", undefined), { code: 30, modifiers: [42] });
    assert.deepEqual(resolveLinuxKeySpec("?", undefined), { code: 53, modifiers: [42] });
    assert.deepEqual(resolveLinuxKeySpec("Return", undefined, ["alt"]), { code: 28, modifiers: [56] });
    assert.throws(() => resolveLinuxKeySpec("NoSuchKey", undefined), /Unknown key name/);

    const calls: Array<{ op: string; args: unknown[] }> = [];
    const mockEvdev = {
      moveTo(nx: number, ny: number) {
        calls.push({ op: "moveTo", args: [Number(nx.toFixed(4)), Number(ny.toFixed(4))] });
      },
      tabletButton(btn: number, down: boolean) {
        calls.push({ op: "tabletButton", args: [btn, down] });
      },
      tabletWheel(clicks: number) {
        calls.push({ op: "tabletWheel", args: [clicks] });
      },
      key(code: number, down: boolean) {
        calls.push({ op: "key", args: [code, down] });
      },
      releaseAll() {
        calls.push({ op: "releaseAll", args: [] });
      }
    } as unknown as Evdev;

    const completed = await executeDesktopActionsOnEvdev(
      mockEvdev,
      [
        // Normalized pointer click
        { type: "pointer", action: "click", x: 0.25, y: 0.5, button: "left" },
        // Auto-detected pixel coordinates (> 1)
        { type: "click", x: 512, y: 320, button: "right" },
        // Rakazo supervisor ScreenAction format (`kind: "pointer"`, `kind: "clipboard"`)
        { kind: "pointer", type: "move", x: 256, y: 160 } as unknown as DesktopAction,
        { kind: "clipboard", text: "Hi!" } as unknown as DesktopAction,
        // Key chord & scroll & wait
        { type: "key", key: "Ctrl+C" },
        { type: "scroll", direction: "down", amount: 3, x: 1024, y: 640, unit: "px" },
        { type: "wait", ms: 1 }
      ],
      { width: 1024, height: 640 },
      { stepDelayMs: 0 }
    );

    assert.equal(completed, 7);
    assert.deepEqual(calls[0], { op: "moveTo", args: [0.25, 0.5] });
    assert.deepEqual(calls[1], { op: "tabletButton", args: [EVDEV_BTN_LEFT, true] });
    assert.deepEqual(calls[2], { op: "tabletButton", args: [EVDEV_BTN_LEFT, false] });
    assert.deepEqual(calls[3], { op: "moveTo", args: [0.5, 0.5] });
    assert.deepEqual(calls[4], { op: "tabletButton", args: [EVDEV_BTN_RIGHT, true] });
    assert.deepEqual(calls[5], { op: "tabletButton", args: [EVDEV_BTN_RIGHT, false] });
    assert.deepEqual(calls[6], { op: "moveTo", args: [0.25, 0.25] });
    assert.ok(calls.some((c) => c.op === "tabletWheel" && c.args[0] === -3));
    assert.deepEqual(calls[calls.length - 1], { op: "releaseAll", args: [] });

    // Validation errors: empty batch, > 24 actions, and mid-batch error still invokes releaseAll()
    await assert.rejects(
      () => executeDesktopActionsOnEvdev(mockEvdev, [], { width: 800, height: 600 }, { stepDelayMs: 0 }),
      /non-empty array/
    );
    const tooMany: DesktopAction[] = Array.from({ length: 25 }, () => ({ type: "wait", ms: 0 }));
    await assert.rejects(
      () => executeDesktopActionsOnEvdev(mockEvdev, tooMany, { width: 800, height: 600 }, { stepDelayMs: 0 }),
      /cannot exceed 24/
    );

    let releasedOnError = false;
    const errEvdev = {
      ...mockEvdev,
      releaseAll() {
        releasedOnError = true;
      }
    } as unknown as Evdev;
    await assert.rejects(
      () =>
        executeDesktopActionsOnEvdev(
          errEvdev,
          [{ type: "type", text: "emoji 🚀" }],
          { width: 800, height: 600 },
          { stepDelayMs: 0 }
        ),
      /Non-ASCII character/
    );
    assert.equal(releasedOnError, true);
  });
});

describe("ALLOWED_PRIVATE_HOSTS sibling Cloudron allowlist & unconditional metadata IP blocking", () => {
  it("parses host/wildcard rules, rejects IP literals & mesh suffixes, and enforces metadata blocking in SafeWispServer", async () => {
    const parsed = parseAllowedPrivateHosts(
      "https://Rakazo.Cloudron.Example:443/mcp, *.apps.cloudron.example, 127.0.0.1, 169.254.169.254, foo.kernbox.local, bar.internal"
    );
    assert.deepEqual(parsed, ["rakazo.cloudron.example", "*.apps.cloudron.example"]);

    assert.equal(isAllowedPrivateHost("rakazo.cloudron.example", parsed), true);
    assert.equal(isAllowedPrivateHost("RAKAZO.CLOUDRON.EXAMPLE.", parsed), true);
    assert.equal(isAllowedPrivateHost("kerndesk.apps.cloudron.example", parsed), true);
    // Strict subdomain wildcard: `*.apps.cloudron.example` must NOT match bare `apps.cloudron.example`
    assert.equal(isAllowedPrivateHost("apps.cloudron.example", parsed), false);
    assert.equal(isAllowedPrivateHost("unlisted.cloudron.example", parsed), false);
    assert.equal(isAllowedPrivateHost("127.0.0.1", parsed), false);

    // Metadata & link-local IPs are always flagged
    assert.equal(isMetadataOrLinkLocalIp("169.254.169.254"), true);
    assert.equal(isMetadataOrLinkLocalIp("::ffff:169.254.169.254"), true);
    assert.equal(isMetadataOrLinkLocalIp("fd00:ec2::254"), true);
    assert.equal(isMetadataOrLinkLocalIp("fe80::1"), true);
    assert.equal(isMetadataOrLinkLocalIp("0.0.0.0"), true);
    assert.equal(isMetadataOrLinkLocalIp("100.100.100.200"), true);
    // Ordinary RFC1918/loopback IPs are NOT metadata/link-local (so allowlisted hostnames can resolve to them)
    assert.equal(isMetadataOrLinkLocalIp("172.18.0.10"), false);
    assert.equal(isMetadataOrLinkLocalIp("127.0.0.1"), false);

    // Verify loadConfig reads ALLOWED_PRIVATE_HOSTS from environment
    const prevEnv = process.env.ALLOWED_PRIVATE_HOSTS;
    try {
      process.env.ALLOWED_PRIVATE_HOSTS = "rakazo.example.com, *.svc.example.com";
      const cfg = loadConfig();
      assert.deepEqual(cfg.allowedPrivateHosts, ["rakazo.example.com", "*.svc.example.com"]);
    } finally {
      if (prevEnv === undefined) delete process.env.ALLOWED_PRIVATE_HOSTS;
      else process.env.ALLOWED_PRIVATE_HOSTS = prevEnv;
    }

    // Live SafeWispServer verification against a local TCP echo server on 127.0.0.1
    const echoServer = net.createServer((sock) => {
      sock.on("data", (chunk) => sock.write(Buffer.concat([Buffer.from("ECHO:"), chunk])));
    });
    await new Promise<void>((resolve) => echoServer.listen(0, "127.0.0.1", resolve));
    const echoPort = (echoServer.address() as net.AddressInfo).port;

    const wisp = new SafeWispServer({
      allowPrivateNetwork: false,
      allowedPrivateHosts: ["rakazo.cloudron.example", "*.apps.cloudron.example"],
      lookup: async (hostname) => {
        if (hostname === "metadata-spoof.apps.cloudron.example") {
          return [{ address: "169.254.169.254", family: 4 }];
        }
        if (hostname === "ipv6-imds.apps.cloudron.example") {
          return [{ address: "fd00:ec2::254", family: 6 }];
        }
        return [{ address: "127.0.0.1", family: 4 }];
      }
    });
    await wisp.start();

    const tryWispConnect = (host: string, port: number): Promise<{ blocked: boolean; data?: string }> =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(wisp.url, { headers: wisp.headers });
        let handshake = false;
        ws.on("message", (raw) => {
          const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
          if (!handshake) {
            assert.equal(buf[0], 0x03); // CONTINUE
            handshake = true;
            const hostBytes = Buffer.from(host, "utf8");
            const connectPkt = Buffer.alloc(8 + hostBytes.length);
            connectPkt[0] = 0x01; // CONNECT
            connectPkt.writeUInt32LE(1, 1);
            connectPkt[5] = 0x01; // TCP
            connectPkt.writeUInt16LE(port, 6);
            hostBytes.copy(connectPkt, 8);
            ws.send(connectPkt);

            const payload = Buffer.from("ping", "utf8");
            const dataPkt = Buffer.alloc(5 + payload.length);
            dataPkt[0] = 0x02; // DATA
            dataPkt.writeUInt32LE(1, 1);
            payload.copy(dataPkt, 5);
            ws.send(dataPkt);
            return;
          }
          if (buf[0] === 0x02 && buf.readUInt32LE(1) === 1) {
            const text = buf.subarray(5).toString("utf8");
            ws.close();
            resolve({ blocked: false, data: text });
          } else if (buf[0] === 0x04 && buf.readUInt32LE(1) === 1) {
            ws.close();
            resolve({ blocked: buf[5] === 0x48 });
          }
        });
        ws.once("error", reject);
      });

    try {
      // 1. Allowlisted sibling host resolving to private/loopback IP succeeds
      const okExact = await tryWispConnect("rakazo.cloudron.example", echoPort);
      assert.equal(okExact.blocked, false);
      assert.equal(okExact.data, "ECHO:ping");

      const okWildcard = await tryWispConnect("kerndesk.apps.cloudron.example", echoPort);
      assert.equal(okWildcard.blocked, false);
      assert.equal(okWildcard.data, "ECHO:ping");

      // 2. Non-allowlisted host resolving to private/loopback IP is blocked (0x48)
      const blockedOther = await tryWispConnect("other-internal.cloudron.example", echoPort);
      assert.equal(blockedOther.blocked, true);

      // 3. Allowlisted host resolving to 169.254.169.254 or fd00:ec2::254 is UNCONDITIONALLY blocked
      const blockedImdsV4 = await tryWispConnect("metadata-spoof.apps.cloudron.example", 80);
      assert.equal(blockedImdsV4.blocked, true);

      const blockedImdsV6 = await tryWispConnect("ipv6-imds.apps.cloudron.example", 80);
      assert.equal(blockedImdsV6.blocked, true);
    } finally {
      await wisp.close();
      await new Promise<void>((resolve) => echoServer.close(() => resolve()));
    }
  });
});

describe("Rakazo Streamable HTTP /mcp, desktop /dev/fb0 screenshot + evdev input, NDJSON exec, and binary guest-files", () => {
  let tmpDir: string;
  let handle: KernboxServerHandle;
  let baseUrl: string;

  before(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "kernbox-rakazo-test-"));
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
  });

  after(async () => {
    await handle.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it("serves Streamable HTTP 2025-03-26 /mcp (OPTIONS 204, GET 405, DELETE 204), Rakazo presets, desktop screenshot/input, NDJSON exec, and binary guest-files", async () => {
    // Starter blueprint presets include Rakazo Alpine & Debian sandboxes
    assert.ok(STARTER_BLUEPRINT_PRESETS.some((p) => p.id === "rakazo-agent-alpine"));
    assert.ok(STARTER_BLUEPRINT_PRESETS.some((p) => p.id === "rakazo-agent-debian"));

    // 1. Stateless Streamable HTTP /mcp method probes & CORS headers
    const optRes = await fetch(`${baseUrl}/mcp`, { method: "OPTIONS" });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get("allow"), "POST, DELETE, OPTIONS");
    assert.equal(optRes.headers.get("access-control-allow-origin"), "*");
    assert.equal(optRes.headers.get("access-control-allow-credentials"), null);
    assert.match(optRes.headers.get("access-control-allow-headers") || "", /Mcp-Session-Id/);

    const getRes = await fetch(`${baseUrl}/mcp`, { method: "GET" });
    assert.equal(getRes.status, 405);
    assert.equal(getRes.headers.get("allow"), "POST, DELETE, OPTIONS");

    const delRes = await fetch(`${baseUrl}/mcp`, { method: "DELETE" });
    assert.equal(delRes.status, 204);

    // 2. Authenticate session and mint scoped API tokens (`read`, `exec`, `full`)
    const client = new CookieClient(baseUrl);
    await client.json("/auth/dev-login", {
      method: "POST",
      body: JSON.stringify({ username: "rakazo-user" })
    });

    const mintToken = async (name: string, scope: "read" | "exec" | "full"): Promise<string> => {
      const res = await client.json<{ token: string }>("/api/tokens", {
        method: "POST",
        body: JSON.stringify({ name, scope })
      });
      assert.equal(res.status, 201);
      assert.ok(res.data.token.startsWith("kbx_"));
      return res.data.token;
    };

    const readToken = await mintToken("rakazo-read", "read");
    const execToken = await mintToken("rakazo-exec", "exec");
    const fullToken = await mintToken("rakazo-full", "full");

    const mcpCall = async <T>(token: string, body: Record<string, unknown>): Promise<{ status: number; data: T }> => {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(body)
      });
      const data = (await res.json()) as T;
      return { status: res.status, data };
    };

    // 3. Verify `tools/list` exposes `kernbox_screenshot`, `kernbox_desktop_input`, and `kernbox_create_instance` desktop fields
    const readToolsRes = await mcpCall<{ result: { tools: Array<{ name: string }> } }>(readToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list"
    });
    assert.equal(readToolsRes.status, 200);
    const readToolNames = readToolsRes.data.result.tools.map((t) => t.name);
    assert.ok(readToolNames.includes("kernbox_screenshot"));
    assert.equal(readToolNames.includes("kernbox_desktop_input"), false);
    assert.equal(readToolNames.includes("kernbox_create_instance"), false);

    const fullToolsRes = await mcpCall<{
      result: { tools: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }> };
    }>(fullToken, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list"
    });
    const fullTools = fullToolsRes.data.result.tools;
    assert.ok(fullTools.some((t) => t.name === "kernbox_screenshot"));
    assert.ok(fullTools.some((t) => t.name === "kernbox_desktop_input"));
    const createTool = fullTools.find((t) => t.name === "kernbox_create_instance");
    assert.ok(createTool);
    assert.ok(createTool.inputSchema.properties && "desktop" in createTool.inputSchema.properties);
    assert.ok(createTool.inputSchema.properties && "desktopSize" in createTool.inputSchema.properties);

    // 4. Create & boot a real desktop-enabled Server-Compute VM (`800x600`) via MCP `kernbox_create_instance`
    const createdMcp = await mcpCall<{
      result: { content: Array<{ type: string; text: string }>; isError?: boolean };
    }>(fullToken, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "kernbox_create_instance",
        arguments: {
          name: "rakazo-desk",
          distro: "base",
          desktop: true,
          desktopSize: "800x600",
          memoryMiB: 128,
          network: false,
          autoStart: true
        }
      }
    });
    assert.equal(createdMcp.status, 200);
    assert.notEqual(createdMcp.data.result.isError, true);
    const createdParsed = JSON.parse(createdMcp.data.result.content[0].text) as {
      instance: { id: string; status: string; desktop: boolean; desktopSize: string };
    };
    const instId = createdParsed.instance.id;
    assert.equal(createdParsed.instance.status, "running");
    assert.equal(createdParsed.instance.desktop, true);
    assert.equal(createdParsed.instance.desktopSize, "800x600");

    // 5. MCP `kernbox_screenshot` returns multi-part `[image/png, text]` at 800x600
    const shotMcp = await mcpCall<{
      result: {
        content: [
          { type: "image"; data: string; mimeType: string },
          { type: "text"; text: string }
        ];
        isError?: boolean;
      };
    }>(readToken, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "kernbox_screenshot",
        arguments: { instanceId: instId }
      }
    });
    assert.equal(shotMcp.status, 200);
    assert.notEqual(shotMcp.data.result.isError, true);
    assert.equal(shotMcp.data.result.content.length, 2);
    assert.equal(shotMcp.data.result.content[0].type, "image");
    assert.equal(shotMcp.data.result.content[0].mimeType, "image/png");
    const mcpPngDims = parsePngDimensions(Buffer.from(shotMcp.data.result.content[0].data, "base64"));
    assert.equal(mcpPngDims.width, 800);
    assert.equal(mcpPngDims.height, 600);
    const shotMeta = JSON.parse(shotMcp.data.result.content[1].text) as {
      instanceId: string;
      width: number;
      height: number;
    };
    assert.deepEqual(shotMeta, { instanceId: instId, width: 800, height: 600 });

    // 6. MCP `kernbox_desktop_input` injects actions via evdev and returns post-action observation
    const inputMcp = await mcpCall<{
      result: {
        content: [
          { type: "image"; data: string; mimeType: string },
          { type: "text"; text: string }
        ];
        isError?: boolean;
      };
    }>(execToken, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "kernbox_desktop_input",
        arguments: {
          instanceId: instId,
          settleMs: 0,
          actions: [
            { type: "pointer", action: "click", x: 400, y: 300 },
            { type: "key", key: "Enter" }
          ]
        }
      }
    });
    assert.equal(inputMcp.status, 200);
    assert.notEqual(inputMcp.data.result.isError, true);
    assert.equal(inputMcp.data.result.content[0].type, "image");
    const inputMeta = JSON.parse(inputMcp.data.result.content[1].text) as {
      instanceId: string;
      completed: number;
      width: number;
      height: number;
    };
    assert.equal(inputMeta.completed, 2);
    assert.equal(inputMeta.width, 800);
    assert.equal(inputMeta.height, 600);

    // 7. REST `POST /api/instances/:id/screenshot` & `POST /api/instances/:id/display/actions`
    const restShotRes = await fetch(`${baseUrl}/api/instances/${instId}/screenshot`, {
      method: "POST",
      headers: { Authorization: `Bearer ${readToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({})
    });
    assert.equal(restShotRes.status, 200);
    const restShot = (await restShotRes.json()) as {
      image: string;
      mimeType: string;
      width: number;
      height: number;
    };
    assert.equal(restShot.mimeType, "image/png");
    assert.equal(restShot.width, 800);
    assert.equal(restShot.height, 600);
    assert.equal(parsePngDimensions(Buffer.from(restShot.image, "base64")).width, 800);

    // `read` token must be rejected (403) on `display/actions`
    const forbiddenAct = await fetch(`${baseUrl}/api/instances/${instId}/display/actions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${readToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ actions: [{ type: "wait", ms: 1 }] })
    });
    assert.equal(forbiddenAct.status, 403);

    const restActRes = await fetch(`${baseUrl}/api/instances/${instId}/display/actions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${execToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        observe: true,
        settleMs: 0,
        actions: [
          { kind: "pointer", type: "click", x: 200, y: 150, button: "left" },
          { kind: "key", key: "Return" }
        ]
      })
    });
    assert.equal(restActRes.status, 200);
    const restAct = (await restActRes.json()) as {
      completed: number;
      observation: { image: string; mimeType: string; width: number; height: number };
    };
    assert.equal(restAct.completed, 2);
    assert.equal(restAct.observation.width, 800);

    // 8. REST `GET|POST /api/instances/:id/guest-files` (binary base64 write, executable bit, mode=list/read, traversal/symlink rejection)
    const binaryPayload = Buffer.from([0x00, 0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x42]);
    const scriptPayload = Buffer.from("#!/bin/sh\necho EXEC_BIT_OK:$CUSTOM_VAR\n", "utf8");

    // `read` token cannot write guest-files
    const forbiddenWrite = await fetch(`${baseUrl}/api/instances/${instId}/guest-files`, {
      method: "POST",
      headers: { Authorization: `Bearer ${readToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ path: "nope.bin", content: binaryPayload.toString("base64") })
    });
    assert.equal(forbiddenWrite.status, 403);

    const writeBinRes = await fetch(`${baseUrl}/api/instances/${instId}/guest-files`, {
      method: "POST",
      headers: { Authorization: `Bearer ${execToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        path: "/work/assets/raw.bin",
        content: binaryPayload.toString("base64"),
        executable: false
      })
    });
    assert.equal(writeBinRes.status, 200);
    assert.deepEqual(await writeBinRes.json(), { ok: true });

    const writeScriptRes = await fetch(`${baseUrl}/api/instances/${instId}/guest-files`, {
      method: "POST",
      headers: { Authorization: `Bearer ${execToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        path: "bin/run-agent.sh",
        content: scriptPayload.toString("base64"),
        executable: true
      })
    });
    assert.equal(writeScriptRes.status, 200);

    // List relative and `/work`-prefixed directories
    const listRootRes = await fetch(`${baseUrl}/api/instances/${instId}/guest-files?mode=list`, {
      headers: { Authorization: `Bearer ${readToken}` }
    });
    assert.equal(listRootRes.status, 200);
    const rootEntries = (await listRootRes.json()) as Array<{
      path: string;
      kind: string;
      size: number;
      executable: boolean;
    }>;
    assert.ok(rootEntries.some((e) => e.path === "assets" && e.kind === "dir"));
    assert.ok(rootEntries.some((e) => e.path === "bin" && e.kind === "dir"));

    const listBinRes = await fetch(
      `${baseUrl}/api/instances/${instId}/guest-files?path=${encodeURIComponent("/work/bin")}&mode=list`,
      { headers: { Authorization: `Bearer ${readToken}` } }
    );
    assert.equal(listBinRes.status, 200);
    const binEntries = (await listBinRes.json()) as Array<{
      path: string;
      kind: string;
      size: number;
      executable: boolean;
    }>;
    assert.deepEqual(binEntries, [
      {
        path: "/work/bin/run-agent.sh",
        kind: "file",
        size: scriptPayload.byteLength,
        executable: true
      }
    ]);

    // Read binary bytes back losslessly and enforce maxBytes (413)
    const readBinRes = await fetch(
      `${baseUrl}/api/instances/${instId}/guest-files?path=assets/raw.bin&mode=read`,
      { headers: { Authorization: `Bearer ${readToken}` } }
    );
    assert.equal(readBinRes.status, 200);
    const readBinJson = (await readBinRes.json()) as { content: string };
    assert.deepEqual(Buffer.from(readBinJson.content, "base64"), binaryPayload);

    const tooLargeRead = await fetch(
      `${baseUrl}/api/instances/${instId}/guest-files?path=assets/raw.bin&mode=read&maxBytes=4`,
      { headers: { Authorization: `Bearer ${readToken}` } }
    );
    assert.equal(tooLargeRead.status, 413);

    // Reject path traversal & symlink escape
    const travRead = await fetch(
      `${baseUrl}/api/instances/${instId}/guest-files?path=${encodeURIComponent("../instance.json")}&mode=read`,
      { headers: { Authorization: `Bearer ${readToken}` } }
    );
    assert.equal(travRead.status, 400);

    const travWrite = await fetch(`${baseUrl}/api/instances/${instId}/guest-files`, {
      method: "POST",
      headers: { Authorization: `Bearer ${execToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        path: "/work/../../escape.txt",
        content: Buffer.from("nope").toString("base64")
      })
    });
    assert.equal(travWrite.status, 400);

    const { workDir } = handle.storage.instancePaths("dev:rakazo-user", instId);
    await fsp.symlink("/etc/hosts", path.join(workDir, "hosts-link"));
    const symRead = await fetch(
      `${baseUrl}/api/instances/${instId}/guest-files?path=hosts-link&mode=read`,
      { headers: { Authorization: `Bearer ${readToken}` } }
    );
    assert.equal(symRead.status, 400);

    const symWrite = await fetch(`${baseUrl}/api/instances/${instId}/guest-files`, {
      method: "POST",
      headers: { Authorization: `Bearer ${execToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        path: "hosts-link",
        content: Buffer.from("nope").toString("base64")
      })
    });
    assert.equal(symWrite.status, 400);

    // 9. REST `POST /api/instances/:id/exec` with `argv`, `env`, and NDJSON streaming (`stream: true`)
    const streamExecRes = await fetch(`${baseUrl}/api/instances/${instId}/exec`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${execToken}`,
        "Content-Type": "application/json",
        Accept: "application/x-ndjson"
      },
      body: JSON.stringify({
        argv: ["/bin/sh", "-c", "/work/bin/run-agent.sh && echo ERR_LINE >&2"],
        cwd: "/work",
        env: { CUSTOM_VAR: "rakazo-ok" },
        stream: true
      })
    });
    assert.equal(streamExecRes.status, 200);
    assert.match(streamExecRes.headers.get("content-type") || "", /application\/x-ndjson/);
    const ndjsonLines = (await streamExecRes.text())
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; data?: string; code?: number });

    const streamedStdout = ndjsonLines
      .filter((e) => e.type === "stdout")
      .map((e) => e.data ?? "")
      .join("");
    const streamedStderr = ndjsonLines
      .filter((e) => e.type === "stderr")
      .map((e) => e.data ?? "")
      .join("");
    const exitEvent = ndjsonLines.find((e) => e.type === "exit");

    assert.match(streamedStdout, /EXEC_BIT_OK:rakazo-ok/);
    assert.match(streamedStderr, /ERR_LINE/);
    assert.deepEqual(exitEvent, { type: "exit", code: 0 });

    // Clean up instance
    const delInst = await client.json(`/api/instances/${instId}`, { method: "DELETE" });
    assert.equal(delInst.status, 200);
  });
});
