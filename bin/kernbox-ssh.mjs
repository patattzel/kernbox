#!/usr/bin/env node
/**
 * kernbox-ssh — Zero-dependency SSH-over-WebSocket ProxyCommand & TCP Tunnel CLI
 * for VS Code Remote-SSH, Cursor Remote-SSH, standard `ssh`, and local port forwarding.
 *
 * Requires Node.js >= 18 (uses only built-in node:http, node:https, node:net, node:crypto).
 *
 * Usage:
 *   kernbox-ssh proxy --url https://kernbox.example.com --token-file ~/.kernbox-token [--port 22] [--auto-start] <instance>
 *   kernbox-ssh forward --url https://kernbox.example.com --token-file ~/.kernbox-token [--auto-start] <instance> <localPort>:<guestPort>
 *   kernbox-ssh config --url https://kernbox.example.com [--token-file ~/.kernbox-token] [--user user] [--port 22] <instance>
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function usage(exitCode = 1) {
  process.stderr.write(
    [
      "kernbox-ssh — SSH-over-WebSocket ProxyCommand & TCP Tunnel CLI for Kernbox",
      "",
      "Commands:",
      "  proxy   [options] <instance>                      Bridge stdin/stdout to guest TCP port (for SSH ProxyCommand)",
      "  forward [options] <instance> <localPort>:<port>   Forward a local TCP port to a guest TCP port",
      "  config  [options] <instance>                      Print a ready-to-use ~/.ssh/config entry for VS Code / Cursor",
      "",
      "Options:",
      "  --url <origin>            Kernbox base URL (or KERNBOX_URL env)",
      "  --token <kbx_...>         Kernbox PAT with exec scope (or KERNBOX_TOKEN env)",
      "  --token-file <path>       Read token from file (default: ~/.kernbox-token if present)",
      "  --port <num>              Target guest TCP port for proxy/config (default: 22)",
      "  --user <name>             SSH username for config output (default: user)",
      "  --auto-start              Auto-boot stopped or wake hibernated instance before connecting",
      "  --strip-prefix <prefix>   Strip prefix from <instance> (e.g. 'kernbox-' when using Host kernbox-* %h)",
      "  -h, --help                Show this help"
    ].join("\n") + "\n"
  );
  process.exit(exitCode);
}

function expandHome(p) {
  if (!p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function parseArgs(argv) {
  const args = argv.slice(2);
  if (args.length === 0 || args.includes("-h") || args.includes("--help")) {
    usage(0);
  }
  const cmd = args[0];
  const opts = {
    url: process.env.KERNBOX_URL || "",
    token: process.env.KERNBOX_TOKEN || "",
    tokenFile: process.env.KERNBOX_TOKEN_FILE || "",
    port: 22,
    user: "user",
    autoStart: false,
    stripPrefix: "",
    positionals: []
  };

  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === "--url" && i + 1 < args.length) {
      opts.url = args[++i];
    } else if (a === "--token" && i + 1 < args.length) {
      opts.token = args[++i];
    } else if (a === "--token-file" && i + 1 < args.length) {
      opts.tokenFile = args[++i];
    } else if (a === "--port" && i + 1 < args.length) {
      opts.port = Number.parseInt(args[++i], 10);
    } else if (a === "--user" && i + 1 < args.length) {
      opts.user = args[++i];
    } else if (a === "--auto-start") {
      opts.autoStart = true;
    } else if (a === "--strip-prefix" && i + 1 < args.length) {
      opts.stripPrefix = args[++i];
    } else if (a.startsWith("-")) {
      process.stderr.write(`Unknown option: ${a}\n`);
      usage(1);
    } else {
      opts.positionals.push(a);
    }
  }
  return { cmd, opts };
}

function resolveToken(opts) {
  if (opts.token && opts.token.trim()) return opts.token.trim();
  const candidates = [];
  if (opts.tokenFile) candidates.push(expandHome(opts.tokenFile));
  else candidates.push(path.join(os.homedir(), ".kernbox-token"));
  for (const file of candidates) {
    if (fs.existsSync(file)) {
      const content = fs.readFileSync(file, "utf8").trim();
      if (content) return content;
    }
  }
  return "";
}

/**
 * Minimal, zero-dependency RFC 6455 WebSocket client over Node's built-in http/https modules.
 * Sends Authorization: Bearer <token> strictly in the HTTP Upgrade header (never in URLs).
 */
export function connectRawWebSocket(wsUrl, headers = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(wsUrl);
    const isTls = parsed.protocol === "wss:" || parsed.protocol === "https:";
    const mod = isTls ? https : http;
    const key = crypto.randomBytes(16).toString("base64");
    const expectedAccept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");

    const req = mod.request({
      hostname: parsed.hostname,
      port: parsed.port || (isTls ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: "GET",
      headers: {
        ...headers,
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": key
      }
    });

    req.on("error", (err) => reject(err));

    req.on("response", (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(Buffer.from(c)));
      res.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8").trim();
        reject(new Error(`WebSocket upgrade failed (HTTP ${res.statusCode})${body ? `: ${body}` : ""}`));
      });
    });

    req.on("upgrade", (res, socket, head) => {
      const accept = String(res.headers["sec-websocket-accept"] || "");
      if (accept !== expectedAccept) {
        socket.destroy();
        reject(new Error("Invalid Sec-WebSocket-Accept header from server"));
        return;
      }
      if (typeof socket.setNoDelay === "function") socket.setNoDelay(true);

      let closed = false;
      let recvBuf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
      let fragOpcode = 0;
      let fragChunks = [];

      const listeners = {
        data: new Set(),
        close: new Set(),
        error: new Set()
      };

      function encodeClientFrame(opcode, payload) {
        const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
        const len = data.length;
        const mask = crypto.randomBytes(4);
        let headerLen = 2;
        if (len >= 126 && len <= 65535) headerLen += 2;
        else if (len > 65535) headerLen += 8;

        const out = Buffer.allocUnsafe(headerLen + 4 + len);
        out[0] = 0x80 | (opcode & 0x0f);
        if (len < 126) {
          out[1] = 0x80 | len;
        } else if (len <= 65535) {
          out[1] = 0x80 | 126;
          out.writeUInt16BE(len, 2);
        } else {
          out[1] = 0x80 | 127;
          out.writeBigUInt64BE(BigInt(len), 2);
        }
        mask.copy(out, headerLen);
        for (let i = 0; i < len; i++) {
          out[headerLen + 4 + i] = data[i] ^ mask[i & 3];
        }
        return out;
      }

      const emitClose = (code = 1000) => {
        if (closed) return;
        closed = true;
        clearInterval(pingTimer);
        for (const fn of listeners.close) fn(code);
      };

      const sendFrame = (opcode, payload) => {
        if (closed || socket.destroyed) return false;
        return socket.write(encodeClientFrame(opcode, payload));
      };

      const pingTimer = setInterval(() => {
        if (!closed && !socket.destroyed) {
          sendFrame(0x9, Buffer.alloc(0));
        }
      }, 25_000);
      pingTimer.unref?.();

      function drainFrames() {
        while (recvBuf.length >= 2) {
          const b0 = recvBuf[0];
          const b1 = recvBuf[1];
          const fin = (b0 & 0x80) !== 0;
          const opcode = b0 & 0x0f;
          const masked = (b1 & 0x80) !== 0;
          let payloadLen = b1 & 0x7f;
          let offset = 2;

          if (payloadLen === 126) {
            if (recvBuf.length < offset + 2) return;
            payloadLen = recvBuf.readUInt16BE(offset);
            offset += 2;
          } else if (payloadLen === 127) {
            if (recvBuf.length < offset + 8) return;
            const big = recvBuf.readBigUInt64BE(offset);
            if (big > BigInt(64 * 1024 * 1024)) {
              socket.destroy();
              emitClose(1009);
              return;
            }
            payloadLen = Number(big);
            offset += 8;
          }

          const maskLen = masked ? 4 : 0;
          if (recvBuf.length < offset + maskLen + payloadLen) return;

          let payload = recvBuf.subarray(offset + maskLen, offset + maskLen + payloadLen);
          if (masked) {
            const maskKey = recvBuf.subarray(offset, offset + 4);
            const unmasked = Buffer.allocUnsafe(payloadLen);
            for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i] ^ maskKey[i & 3];
            payload = unmasked;
          } else {
            payload = Buffer.from(payload);
          }
          recvBuf = recvBuf.subarray(offset + maskLen + payloadLen);

          if (opcode === 0x8) {
            const closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
            sendFrame(0x8, payload.subarray(0, 2));
            socket.end();
            emitClose(closeCode);
            return;
          }
          if (opcode === 0x9) {
            sendFrame(0xa, payload);
            continue;
          }
          if (opcode === 0xa) {
            continue;
          }
          if (opcode === 0x1 || opcode === 0x2) {
            if (fin) {
              for (const fn of listeners.data) fn(payload);
            } else {
              fragOpcode = opcode;
              fragChunks = [payload];
            }
          } else if (opcode === 0x0 && fragOpcode !== 0) {
            fragChunks.push(payload);
            if (fin) {
              const combined = Buffer.concat(fragChunks);
              fragOpcode = 0;
              fragChunks = [];
              for (const fn of listeners.data) fn(combined);
            }
          }
        }
      }

      socket.on("data", (chunk) => {
        recvBuf = recvBuf.length > 0 ? Buffer.concat([recvBuf, chunk]) : Buffer.from(chunk);
        drainFrames();
      });

      socket.on("error", (err) => {
        for (const fn of listeners.error) fn(err);
        emitClose(1006);
      });

      socket.on("close", () => emitClose(1006));

      const client = {
        sendBinary(buf) {
          return sendFrame(0x2, buf);
        },
        close(code = 1000) {
          if (closed) return;
          const payload = Buffer.allocUnsafe(2);
          payload.writeUInt16BE(code, 0);
          sendFrame(0x8, payload);
          socket.end();
          emitClose(code);
        },
        onData(fn) {
          listeners.data.add(fn);
        },
        onClose(fn) {
          listeners.close.add(fn);
        },
        onError(fn) {
          listeners.error.add(fn);
        }
      };

      resolve(client);
      // Drain any initial frames received in `head` on next tick so caller can attach listeners first
      if (recvBuf.length > 0) {
        queueMicrotask(() => drainFrames());
      }
    });

    req.end();
  });
}

function buildTcpWsUrl(baseUrl, instanceRef, port, autoStart) {
  const u = new URL(baseUrl);
  u.protocol = u.protocol === "https:" || u.protocol === "wss:" ? "wss:" : "ws:";
  u.pathname = `/ws/instances/${encodeURIComponent(instanceRef)}/tcp/${port}`;
  u.search = autoStart ? "?autoStart=1" : "";
  return u.toString();
}

async function runProxy(opts) {
  let instanceRef = opts.positionals[0] || "";
  if (opts.stripPrefix && instanceRef.startsWith(opts.stripPrefix)) {
    instanceRef = instanceRef.slice(opts.stripPrefix.length);
  }
  if (!opts.url || !instanceRef) {
    process.stderr.write("Error: --url and <instance> are required.\n");
    usage(1);
  }
  const token = resolveToken(opts);
  if (!token) {
    process.stderr.write("Error: No Kernbox API token found. Pass --token, --token-file, or set KERNBOX_TOKEN.\n");
    process.exit(1);
  }
  const wsUrl = buildTcpWsUrl(opts.url, instanceRef, opts.port, opts.autoStart);
  const ws = await connectRawWebSocket(wsUrl, { Authorization: `Bearer ${token}` });

  ws.onData((chunk) => {
    if (!process.stdout.writableEnded) {
      process.stdout.write(chunk);
    }
  });
  ws.onError((err) => {
    process.stderr.write(`kernbox-ssh error: ${err.message}\n`);
    process.exit(1);
  });
  ws.onClose(() => {
    process.stdout.end(() => process.exit(0));
  });

  process.stdin.on("data", (chunk) => {
    ws.sendBinary(chunk);
  });
  process.stdin.on("end", () => {
    ws.close(1000);
  });
  process.stdin.on("error", () => {
    ws.close(1001);
  });
  process.on("SIGINT", () => ws.close(1000));
  process.on("SIGTERM", () => ws.close(1000));
}

async function runForward(opts) {
  const instanceRef = opts.positionals[0] || "";
  const spec = opts.positionals[1] || "";
  if (!opts.url || !instanceRef || !spec) {
    process.stderr.write("Error: --url, <instance>, and [bindHost:]<localPort>:<guestPort> are required.\n");
    usage(1);
  }
  const token = resolveToken(opts);
  if (!token) {
    process.stderr.write("Error: No Kernbox API token found.\n");
    process.exit(1);
  }
  const parts = spec.split(":");
  let bindHost = "127.0.0.1";
  let localPort;
  let guestPort;
  if (parts.length === 2) {
    localPort = Number.parseInt(parts[0], 10);
    guestPort = Number.parseInt(parts[1], 10);
  } else if (parts.length === 3) {
    bindHost = parts[0] || "127.0.0.1";
    localPort = Number.parseInt(parts[1], 10);
    guestPort = Number.parseInt(parts[2], 10);
  } else {
    process.stderr.write("Invalid port spec. Use <localPort>:<guestPort> or <bindHost>:<localPort>:<guestPort>\n");
    process.exit(1);
  }
  if (!Number.isInteger(localPort) || localPort < 0 || localPort > 65535 || !Number.isInteger(guestPort) || guestPort < 1 || guestPort > 65535) {
    process.stderr.write("Invalid local or guest port number.\n");
    process.exit(1);
  }

  const wsUrl = buildTcpWsUrl(opts.url, instanceRef, guestPort, opts.autoStart);
  const server = net.createServer(async (clientSock) => {
    clientSock.setNoDelay(true);
    try {
      const ws = await connectRawWebSocket(wsUrl, { Authorization: `Bearer ${token}` });
      ws.onData((chunk) => {
        if (!clientSock.destroyed) clientSock.write(chunk);
      });
      ws.onClose(() => clientSock.end());
      ws.onError(() => clientSock.destroy());
      clientSock.on("data", (chunk) => ws.sendBinary(chunk));
      clientSock.on("end", () => ws.close(1000));
      clientSock.on("error", () => ws.close(1001));
    } catch (err) {
      process.stderr.write(`Forward tunnel error: ${err instanceof Error ? err.message : String(err)}\n`);
      clientSock.destroy();
    }
  });

  server.listen(localPort, bindHost, () => {
    const addr = server.address();
    const boundPort = addr && typeof addr === "object" ? addr.port : localPort;
    process.stderr.write(`Forwarding ${bindHost}:${boundPort} -> ${instanceRef}:${guestPort} via ${opts.url}\n`);
  });
}

function runConfig(opts) {
  const instanceRef = opts.positionals[0] || "";
  if (!opts.url || !instanceRef) {
    process.stderr.write("Error: --url and <instance> are required.\n");
    usage(1);
  }
  const origin = opts.url.replace(/\/+$/, "");
  const tokenFile = opts.tokenFile || "~/.kernbox-token";
  const slug = instanceRef.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  const portFlag = opts.port !== 22 ? ` --port ${opts.port}` : "";
  process.stdout.write(
    [
      `Host kernbox-${slug}`,
      `  User ${opts.user}`,
      `  ProxyCommand ~/.local/bin/kernbox-ssh proxy --url ${origin} --token-file ${tokenFile} --auto-start${portFlag} ${instanceRef}`,
      `  StrictHostKeyChecking accept-new`,
      `  ServerAliveInterval 30`,
      `  ServerAliveCountMax 4`,
      ""
    ].join("\n")
  );
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isMain) {
  const { cmd, opts } = parseArgs(process.argv);
  if (cmd === "proxy") {
    runProxy(opts).catch((err) => {
      process.stderr.write(`kernbox-ssh: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
  } else if (cmd === "forward") {
    runForward(opts).catch((err) => {
      process.stderr.write(`kernbox-ssh: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
  } else if (cmd === "config") {
    runConfig(opts);
  } else {
    process.stderr.write(`Unknown command: ${cmd}\n`);
    usage(1);
  }
}
