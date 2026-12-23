import crypto from "node:crypto";
import dgram from "node:dgram";
import dns from "node:dns/promises";
import http from "node:http";
import net from "node:net";
import type { GuestSocket } from "unkernel/node";
import { WebSocketServer, type WebSocket } from "ws";
import { isHostAllowedByEgressPolicy } from "./egress-policy.js";
import type { InstanceEgressPolicy } from "./types.js";

// Wisp v1 packet types (Mercury Workshop Wisp protocol)
const PACKET_CONNECT = 0x01;
const PACKET_DATA = 0x02;
const PACKET_CONTINUE = 0x03;
const PACKET_CLOSE = 0x04;

const STREAM_TYPE_TCP = 0x01;
const STREAM_TYPE_UDP = 0x02;

const UDP_IDLE_TIMEOUT_MS = 90_000;

const CLOSE_REASON_UNKNOWN = 0x01;
const CLOSE_REASON_VOLUNTARY = 0x02;
const CLOSE_REASON_NETWORK_ERROR = 0x03;
const CLOSE_REASON_INVALID_INFO = 0x41;
const CLOSE_REASON_UNREACHABLE = 0x42;
const CLOSE_REASON_TIMEOUT = 0x43;
const CLOSE_REASON_REFUSED = 0x44;
const CLOSE_REASON_BLOCKED = 0x48;

const INITIAL_BUFFER_PACKETS = 128;
const CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_STREAMS_PER_CLIENT = 256;

function parseIpv6Groups(ip: string): number[] | null {
  const zoneIdx = ip.indexOf("%");
  const clean = (zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip).toLowerCase();
  const halves = clean.split("::");
  if (halves.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes(".")) {
        // Embedded IPv4 must be the last token
        if (i !== tokens.length - 1 || net.isIPv4(tok) === false) return null;
        const octets = tok.split(".").map((n) => Number.parseInt(n, 10));
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  const left = parsePart(halves[0]);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parsePart(halves[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isUnconditionallyBlockedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8 ("this host" — Linux routes to loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & AWS/GCP/Azure/OpenStack metadata 169.254.169.254)
  if (a === 100 && b === 100 && c === 100 && d === 200) return true; // 100.100.100.200 (Alibaba Cloud IMDS)
  if (a >= 224) return true; // multicast / broadcast
  return false;
}

function isBlockedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (isUnconditionallyBlockedIpv4Octets(a, b, c, d)) return true;
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Tailscale)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918 / Docker / Cloudron)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 192 && b === 0) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  return false;
}

/**
 * Unconditionally blocked IPs (cloud instance metadata `169.254.169.254`, IPv4/IPv6 link-local,
 * AWS IPv6 IMDS `fd00:ec2::254`, unspecified `0.0.0.0`/`::`, multicast/broadcast, and IPv6-embedded
 * equivalents) that MUST NEVER be reachable via `ALLOWED_PRIVATE_HOSTS` even on hairpin DNS.
 */
export function isMetadataOrLinkLocalIp(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) {
    const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
    return isUnconditionallyBlockedIpv4Octets(parts[0], parts[1], parts[2], parts[3]);
  }
  if (family === 6) {
    const g = parseIpv6Groups(ip);
    if (!g) return true;
    const isZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    // :: (unspecified)
    if (isZeroPrefix && g[5] === 0 && g[6] === 0 && g[7] === 0) return true;
    // IPv4-mapped (::ffff:0:0/96) or IPv4-compatible (::0:0/96)
    if (isZeroPrefix && (g[5] === 0xffff || (g[5] === 0 && (g[6] !== 0 || g[7] > 1)))) {
      return isUnconditionallyBlockedIpv4Octets((g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff);
    }
    // NAT64 well-known prefix 64:ff9b::/96 and local-use 64:ff9b:1::/48
    if (g[0] === 0x0064 && g[1] === 0xff9b && ((g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) || g[2] === 1)) {
      return isUnconditionallyBlockedIpv4Octets((g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff);
    }
    // 6to4 (2002::/16) carrying embedded IPv4 in g[1], g[2]
    if (g[0] === 0x2002) {
      return isUnconditionallyBlockedIpv4Octets((g[1] >> 8) & 0xff, g[1] & 0xff, (g[2] >> 8) & 0xff, g[2] & 0xff);
    }
    // AWS EC2 IPv6 IMDS (fd00:ec2::254)
    if (g[0] === 0xfd00 && g[1] === 0x0ec2 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 0x0254) {
      return true;
    }
    // Discard-only 100::/64
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
    // Link-local fe80::/10 and site-local fec0::/10
    if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true;
    // Multicast ff00::/8
    if ((g[0] & 0xff00) === 0xff00) return true;
    return false;
  }
  return true;
}

export function isBlockedIp(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) {
    const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
    return isBlockedIpv4Octets(parts[0], parts[1], parts[2], parts[3]);
  }
  if (family === 6) {
    const g = parseIpv6Groups(ip);
    if (!g) return true;
    const isZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    // :: (unspecified) or ::1 (loopback)
    if (isZeroPrefix && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
    // IPv4-mapped (::ffff:0:0/96) or IPv4-compatible (::0:0/96)
    if (isZeroPrefix && (g[5] === 0xffff || g[5] === 0)) {
      return isBlockedIpv4Octets((g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff);
    }
    // NAT64 well-known prefix 64:ff9b::/96 and local-use 64:ff9b:1::/48
    if (g[0] === 0x0064 && g[1] === 0xff9b && ((g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) || g[2] === 1)) {
      return isBlockedIpv4Octets((g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff);
    }
    // 6to4 (2002::/16) carrying embedded IPv4 in g[1], g[2]
    if (g[0] === 0x2002) {
      return isBlockedIpv4Octets((g[1] >> 8) & 0xff, g[1] & 0xff, (g[2] >> 8) & 0xff, g[2] & 0xff);
    }
    // Discard-only 100::/64
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
    // Unique local fc00::/7
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    // Link-local fe80::/10 and site-local fec0::/10
    if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true;
    // Multicast ff00::/8
    if ((g[0] & 0xff00) === 0xff00) return true;
    return false;
  }
  return true;
}

const PRIVATE_HOST_RULE_RE =
  /^(\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function parseAllowedPrivateHosts(raw: string | readonly string[] | undefined): string[] {
  if (!raw) return [];
  const tokens = typeof raw === "string" ? raw.split(/[\s,]+/) : raw;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of tokens) {
    if (typeof item !== "string") continue;
    const clean = item
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/\/.*$/, "")
      .replace(/:\d+$/, "")
      .replace(/\.+$/, "");
    if (!clean || clean.length > 253) continue;
    const base = clean.startsWith("*.") ? clean.slice(2) : clean;
    if (net.isIP(base) !== 0 || /^\d+(?:\.\d+)+$/.test(base)) continue;
    if (base.endsWith(".kernbox.local") || base.endsWith(".internal")) continue;
    if (!PRIVATE_HOST_RULE_RE.test(clean)) continue;
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export function isAllowedPrivateHost(hostname: string, rules: readonly string[]): boolean {
  if (!rules.length) return false;
  const clean = hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!clean || net.isIP(clean) !== 0) return false;
  for (const rule of rules) {
    if (rule.startsWith("*.")) {
      const base = rule.slice(2);
      // Strict subdomain wildcard (`*.domain` matches `sub.domain`, not bare `domain`)
      if (clean.endsWith(`.${base}`)) return true;
    } else if (clean === rule) {
      return true;
    }
  }
  return false;
}

function makePacket(type: number, streamId: number, payload?: Uint8Array): Buffer {
  const buf = Buffer.allocUnsafe(5 + (payload?.byteLength ?? 0));
  buf[0] = type;
  buf.writeUInt32LE(streamId, 1);
  if (payload && payload.byteLength > 0) {
    buf.set(payload, 5);
  }
  return buf;
}

function makeContinuePacket(streamId: number, bufferRemaining: number): Buffer {
  const payload = Buffer.allocUnsafe(4);
  payload.writeUInt32LE(bufferRemaining, 0);
  return makePacket(PACKET_CONTINUE, streamId, payload);
}

function makeClosePacket(streamId: number, reason: number): Buffer {
  const payload = Buffer.from([reason]);
  return makePacket(PACKET_CLOSE, streamId, payload);
}

interface StreamEntry {
  socket: net.Socket | null;
  udpSocket: dgram.Socket | null;
  udpTarget: { ip: string; port: number } | null;
  udpTimer: NodeJS.Timeout | null;
  guestSocket: GuestSocket | null;
  guestWriter: WritableStreamDefaultWriter<Uint8Array> | null;
  closed: boolean;
  pendingWrites: Buffer[];
}

export type MeshConnectFn = (
  userId: string,
  fromInstanceId: string,
  targetRef: string,
  port: number
) => Promise<GuestSocket>;

export type EgressPolicyLookupFn = (userId: string, instanceId: string) => InstanceEgressPolicy | undefined;

export type DnsLookupAllFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export interface SafeWispServerOptions {
  allowPrivateNetwork: boolean;
  allowedPrivateHosts?: readonly string[];
  maxStreamsPerClient?: number;
  log?: (msg: string) => void;
  meshConnect?: MeshConnectFn;
  egressPolicyLookup?: EgressPolicyLookupFn;
  lookup?: DnsLookupAllFn;
}

const MESH_SUFFIXES = [".kernbox.local", ".internal"] as const;

export function parseMeshTarget(hostname: string): string | null {
  const lower = hostname.trim().toLowerCase().replace(/\.$/, "");
  for (const suffix of MESH_SUFFIXES) {
    if (lower.endsWith(suffix)) {
      const target = lower.slice(0, -suffix.length);
      if (target && !target.includes(".") && target.length <= 64) {
        return target;
      }
      return null;
    }
  }
  return null;
}

/**
 * In-process Wisp v1 relay bound strictly to 127.0.0.1 with an ephemeral port
 * and per-process secret header token. Resolves DNS on the host and blocks
 * private/loopback/Docker/Cloudron-internal IP ranges before connecting (except
 * explicitly allowlisted sibling hostnames in `allowedPrivateHosts`, which still
 * unconditionally block cloud metadata / link-local IPs), enforces
 * optional per-instance outbound domain allow/denylists, and routes
 * `<instance>.kernbox.local` / `<instance>.internal` TCP traffic across
 * the same user's running VMs over vsock.
 */
export class SafeWispServer {
  private readonly allowPrivateNetwork: boolean;
  private readonly allowedPrivateHosts: string[];
  private readonly maxStreamsPerClient: number;
  private readonly log: (msg: string) => void;
  private readonly token: string;
  private readonly lookupFn: DnsLookupAllFn;
  private meshConnect: MeshConnectFn | null;
  private egressPolicyLookup: EgressPolicyLookupFn | null;
  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private port = 0;

  constructor(opts: SafeWispServerOptions) {
    this.allowPrivateNetwork = opts.allowPrivateNetwork;
    this.allowedPrivateHosts = parseAllowedPrivateHosts(opts.allowedPrivateHosts);
    this.maxStreamsPerClient = Math.max(
      16,
      Math.min(2048, Math.floor(opts.maxStreamsPerClient ?? DEFAULT_MAX_STREAMS_PER_CLIENT))
    );
    this.log = opts.log ?? (() => {});
    this.meshConnect = opts.meshConnect ?? null;
    this.egressPolicyLookup = opts.egressPolicyLookup ?? null;
    this.lookupFn = opts.lookup ?? ((h) => dns.lookup(h, { all: true, verbatim: false }));
    this.token = crypto.randomBytes(32).toString("hex");
  }

  setMeshConnector(fn: MeshConnectFn | null): void {
    this.meshConnect = fn;
  }

  setEgressPolicyLookup(fn: EgressPolicyLookupFn | null): void {
    this.egressPolicyLookup = fn;
  }

  get url(): string {
    if (!this.port) throw new Error("SafeWispServer is not started");
    return `ws://127.0.0.1:${this.port}/`;
  }

  get headers(): Record<string, string> {
    return {
      "x-kernbox-wisp-token": this.token
    };
  }

  headersForInstance(userId: string, instanceId: string): Record<string, string> {
    return {
      "x-kernbox-wisp-token": this.token,
      "x-kernbox-user-id": Buffer.from(userId, "utf8").toString("base64url"),
      "x-kernbox-instance-id": instanceId
    };
  }

  async start(): Promise<void> {
    if (this.server) return;
    this.server = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: 256 * 1024
    });

    this.server.on("upgrade", (req, socket, head) => {
      const provided = req.headers["x-kernbox-wisp-token"];
      const ok =
        typeof provided === "string" &&
        provided.length === this.token.length &&
        crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(this.token));
      if (!ok) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      const rawUid = req.headers["x-kernbox-user-id"];
      const userId =
        typeof rawUid === "string" && rawUid.length > 0
          ? Buffer.from(rawUid, "base64url").toString("utf8")
          : null;
      const rawInst = req.headers["x-kernbox-instance-id"];
      const instanceId = typeof rawInst === "string" && rawInst.length > 0 ? rawInst : null;
      this.wss!.handleUpgrade(req, socket, head, (ws) => {
        this.handleClient(ws, { userId, instanceId });
      });
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(0, "127.0.0.1", () => {
        const addr = this.server!.address();
        if (addr && typeof addr === "object") {
          this.port = addr.port;
        }
        resolve();
      });
    });
    this.log(`[wisp] SSRF-safe relay listening on 127.0.0.1:${this.port} (privateNet=${this.allowPrivateNetwork})`);
  }

  async close(): Promise<void> {
    if (this.wss) {
      for (const client of this.wss.clients) {
        client.terminate();
      }
      this.wss.close();
      this.wss = null;
    }
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
      this.port = 0;
    }
  }

  private handleClient(ws: WebSocket, clientCtx: { userId: string | null; instanceId: string | null }): void {
    const streams = new Map<number, StreamEntry>();

    const sendSafe = (buf: Buffer): void => {
      if (ws.readyState === ws.OPEN) {
        ws.send(buf);
      }
    };

    const closeStream = (streamId: number, reason: number, notifyClient: boolean): void => {
      const entry = streams.get(streamId);
      if (!entry || entry.closed) return;
      entry.closed = true;
      streams.delete(streamId);
      entry.pendingWrites.length = 0;
      if (entry.socket) {
        entry.socket.destroy();
        entry.socket = null;
      }
      if (entry.udpTimer) {
        clearTimeout(entry.udpTimer);
        entry.udpTimer = null;
      }
      if (entry.udpSocket) {
        try {
          entry.udpSocket.close();
        } catch {
          // ignore
        }
        entry.udpSocket = null;
        entry.udpTarget = null;
      }
      if (entry.guestWriter) {
        try {
          entry.guestWriter.releaseLock();
        } catch {
          // ignore
        }
        entry.guestWriter = null;
      }
      if (entry.guestSocket) {
        const gs = entry.guestSocket;
        entry.guestSocket = null;
        void gs.close().catch(() => {});
      }
      if (notifyClient) {
        sendSafe(makeClosePacket(streamId, reason));
      }
    };

    // Initial handshake CONTINUE with streamId = 0
    sendSafe(makeContinuePacket(0, INITIAL_BUFFER_PACKETS));

    ws.on("message", (raw) => {
      const msg = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
      if (msg.byteLength < 5) return;
      const type = msg[0];
      const streamId = msg.readUInt32LE(1);
      const payload = msg.subarray(5);

      if (type === PACKET_CONNECT) {
        if (streams.size >= this.maxStreamsPerClient || streams.has(streamId)) {
          sendSafe(makeClosePacket(streamId, CLOSE_REASON_INVALID_INFO));
          return;
        }
        if (payload.byteLength < 4) {
          sendSafe(makeClosePacket(streamId, CLOSE_REASON_INVALID_INFO));
          return;
        }
        const streamType = payload[0];
        const port = payload.readUInt16LE(1);
        const hostname = payload.subarray(3).toString("utf8").trim();
        if (
          (streamType !== STREAM_TYPE_TCP && streamType !== STREAM_TYPE_UDP) ||
          port < 1 ||
          port > 65535 ||
          !hostname ||
          hostname.length > 255
        ) {
          sendSafe(makeClosePacket(streamId, CLOSE_REASON_INVALID_INFO));
          return;
        }
        const entry: StreamEntry = {
          socket: null,
          udpSocket: null,
          udpTarget: null,
          udpTimer: null,
          guestSocket: null,
          guestWriter: null,
          closed: false,
          pendingWrites: []
        };
        streams.set(streamId, entry);
        const meshTarget = parseMeshTarget(hostname);
        if (streamType === STREAM_TYPE_UDP) {
          if (meshTarget !== null) {
            closeStream(streamId, CLOSE_REASON_UNREACHABLE, true);
            return;
          }
          if (clientCtx.userId && clientCtx.instanceId && this.egressPolicyLookup) {
            const policy = this.egressPolicyLookup(clientCtx.userId, clientCtx.instanceId);
            if (!isHostAllowedByEgressPolicy(hostname, policy)) {
              this.log(`[wisp] Blocked UDP to ${hostname}:${port} by instance egress policy (${clientCtx.instanceId})`);
              closeStream(streamId, CLOSE_REASON_BLOCKED, true);
              return;
            }
          }
          void this.openUdpStream(streamId, hostname, port, entry, sendSafe, closeStream);
          return;
        }
        if (meshTarget !== null) {
          void this.openMeshStream(clientCtx, streamId, meshTarget, port, entry, sendSafe, closeStream);
        } else {
          if (clientCtx.userId && clientCtx.instanceId && this.egressPolicyLookup) {
            const policy = this.egressPolicyLookup(clientCtx.userId, clientCtx.instanceId);
            if (!isHostAllowedByEgressPolicy(hostname, policy)) {
              this.log(`[wisp] Blocked TCP to ${hostname}:${port} by instance egress policy (${clientCtx.instanceId})`);
              closeStream(streamId, CLOSE_REASON_BLOCKED, true);
              return;
            }
          }
          void this.openTcpStream(streamId, hostname, port, entry, sendSafe, closeStream);
        }
        return;
      }

      if (type === PACKET_DATA) {
        const entry = streams.get(streamId);
        if (!entry || entry.closed) return;
        const copy = Buffer.from(payload);
        if (!entry.socket && !entry.udpSocket && !entry.guestWriter) {
          if (entry.pendingWrites.length < INITIAL_BUFFER_PACKETS) {
            entry.pendingWrites.push(copy);
          }
        } else if (entry.socket) {
          entry.socket.write(copy);
          sendSafe(makeContinuePacket(streamId, INITIAL_BUFFER_PACKETS));
        } else if (entry.udpSocket && entry.udpTarget) {
          this.touchUdpTimer(entry, streamId, closeStream);
          entry.udpSocket.send(copy, entry.udpTarget.port, entry.udpTarget.ip, (err) => {
            if (err && !entry.closed) {
              closeStream(streamId, CLOSE_REASON_NETWORK_ERROR, true);
            }
          });
        } else if (entry.guestWriter) {
          void entry.guestWriter
            .write(copy)
            .then(() => {
              if (!entry.closed) sendSafe(makeContinuePacket(streamId, INITIAL_BUFFER_PACKETS));
            })
            .catch(() => {
              closeStream(streamId, CLOSE_REASON_NETWORK_ERROR, true);
            });
        }
        return;
      }

      if (type === PACKET_CLOSE) {
        closeStream(streamId, CLOSE_REASON_VOLUNTARY, false);
      }
    });

    ws.on("close", () => {
      for (const streamId of [...streams.keys()]) {
        closeStream(streamId, CLOSE_REASON_VOLUNTARY, false);
      }
    });

    ws.on("error", () => {
      for (const streamId of [...streams.keys()]) {
        closeStream(streamId, CLOSE_REASON_NETWORK_ERROR, false);
      }
    });
  }

  private async openMeshStream(
    clientCtx: { userId: string | null; instanceId: string | null },
    streamId: number,
    targetRef: string,
    port: number,
    entry: StreamEntry,
    sendSafe: (buf: Buffer) => void,
    closeStream: (id: number, reason: number, notifyClient: boolean) => void
  ): Promise<void> {
    if (!clientCtx.userId || !this.meshConnect) {
      closeStream(streamId, CLOSE_REASON_UNREACHABLE, true);
      return;
    }

    let gs: GuestSocket;
    try {
      gs = await this.meshConnect(clientCtx.userId, clientCtx.instanceId || "", targetRef, port);
    } catch (err) {
      const code = (err as { code?: string })?.code || "";
      const msg = err instanceof Error ? err.message.toLowerCase() : "";
      const reason =
        code === "ECONNREFUSED" || msg.includes("refused")
          ? CLOSE_REASON_REFUSED
          : code === "ETIMEDOUT" || msg.includes("timeout")
            ? CLOSE_REASON_TIMEOUT
            : CLOSE_REASON_UNREACHABLE;
      closeStream(streamId, reason, true);
      return;
    }

    if (entry.closed) {
      void gs.close().catch(() => {});
      return;
    }

    const writer = gs.writable.getWriter();
    entry.guestSocket = gs;
    entry.guestWriter = writer;

    try {
      for (const chunk of entry.pendingWrites) {
        await writer.write(chunk);
      }
      entry.pendingWrites.length = 0;
      sendSafe(makeContinuePacket(streamId, INITIAL_BUFFER_PACKETS));
    } catch {
      closeStream(streamId, CLOSE_REASON_NETWORK_ERROR, true);
      return;
    }

    // Pump bytes from target guest VM back into the caller's Wisp stream
    const reader = gs.readable.getReader();
    try {
      while (!entry.closed) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        const maxChunk = 32768;
        for (let off = 0; off < buf.byteLength; off += maxChunk) {
          sendSafe(makePacket(PACKET_DATA, streamId, buf.subarray(off, Math.min(off + maxChunk, buf.byteLength))));
        }
      }
      closeStream(streamId, CLOSE_REASON_VOLUNTARY, true);
    } catch {
      closeStream(streamId, CLOSE_REASON_NETWORK_ERROR, true);
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  }

  private touchUdpTimer(
    entry: StreamEntry,
    streamId: number,
    closeStream: (id: number, reason: number, notifyClient: boolean) => void
  ): void {
    if (entry.udpTimer) clearTimeout(entry.udpTimer);
    entry.udpTimer = setTimeout(() => {
      closeStream(streamId, CLOSE_REASON_VOLUNTARY, true);
    }, UDP_IDLE_TIMEOUT_MS);
    entry.udpTimer.unref?.();
  }

  private async resolveSafeTarget(
    hostname: string,
    port: number
  ): Promise<{ ip: string; family: 4 | 6 } | { blocked: boolean }> {
    try {
      const literalFamily = net.isIP(hostname);
      if (literalFamily === 4 || literalFamily === 6) {
        if (isMetadataOrLinkLocalIp(hostname) || (!this.allowPrivateNetwork && isBlockedIp(hostname))) {
          this.log(`[wisp] blocked direct connection to private IP ${hostname}:${port}`);
          return { blocked: true };
        }
        return { ip: hostname, family: literalFamily };
      }
      const results = await this.lookupFn(hostname);
      if (!results.length) {
        return { blocked: false };
      }
      const hostAllowlisted = isAllowedPrivateHost(hostname, this.allowedPrivateHosts);
      const allowed = results.filter((r) => {
        // Unconditionally block cloud metadata (169.254.169.254 / fd00:ec2::254), link-local, and 0.0.0.0
        if (isMetadataOrLinkLocalIp(r.address)) return false;
        if (this.allowPrivateNetwork || hostAllowlisted) return true;
        return !isBlockedIp(r.address);
      });
      if (!allowed.length) {
        this.log(`[wisp] blocked connection to ${hostname}:${port} (resolved to restricted/private IP)`);
        return { blocked: true };
      }
      const preferred = allowed.find((r) => r.family === 4) ?? allowed[0];
      return { ip: preferred.address, family: preferred.family === 6 ? 6 : 4 };
    } catch {
      return { blocked: false };
    }
  }

  private async openUdpStream(
    streamId: number,
    hostname: string,
    port: number,
    entry: StreamEntry,
    sendSafe: (buf: Buffer) => void,
    closeStream: (id: number, reason: number, notifyClient: boolean) => void
  ): Promise<void> {
    const resolved = await this.resolveSafeTarget(hostname, port);
    if (entry.closed) return;
    if ("blocked" in resolved) {
      closeStream(streamId, resolved.blocked ? CLOSE_REASON_BLOCKED : CLOSE_REASON_UNREACHABLE, true);
      return;
    }

    const sock = dgram.createSocket(resolved.family === 6 ? "udp6" : "udp4");
    entry.udpSocket = sock;
    entry.udpTarget = { ip: resolved.ip, port };
    this.touchUdpTimer(entry, streamId, closeStream);

    sock.on("message", (msg) => {
      if (entry.closed) return;
      this.touchUdpTimer(entry, streamId, closeStream);
      sendSafe(makePacket(PACKET_DATA, streamId, msg));
    });

    sock.on("error", () => {
      closeStream(streamId, CLOSE_REASON_NETWORK_ERROR, true);
    });

    sock.on("close", () => {
      if (!entry.closed) {
        closeStream(streamId, CLOSE_REASON_VOLUNTARY, true);
      }
    });

    for (const chunk of entry.pendingWrites) {
      sock.send(chunk, port, resolved.ip, (err) => {
        if (err && !entry.closed) {
          closeStream(streamId, CLOSE_REASON_NETWORK_ERROR, true);
        }
      });
    }
    entry.pendingWrites.length = 0;
  }

  private async openTcpStream(
    streamId: number,
    hostname: string,
    port: number,
    entry: StreamEntry,
    sendSafe: (buf: Buffer) => void,
    closeStream: (id: number, reason: number, notifyClient: boolean) => void
  ): Promise<void> {
    const resolved = await this.resolveSafeTarget(hostname, port);
    if (entry.closed) return;
    if ("blocked" in resolved) {
      closeStream(streamId, resolved.blocked ? CLOSE_REASON_BLOCKED : CLOSE_REASON_UNREACHABLE, true);
      return;
    }
    const targetIp = resolved.ip;
    const family = resolved.family;

    const sock = net.connect({
      host: targetIp,
      port,
      family,
      noDelay: true
    });
    entry.socket = sock;

    const timer = setTimeout(() => {
      closeStream(streamId, CLOSE_REASON_TIMEOUT, true);
    }, CONNECT_TIMEOUT_MS);

    sock.on("connect", () => {
      clearTimeout(timer);
      if (entry.closed) {
        sock.destroy();
        return;
      }
      for (const chunk of entry.pendingWrites) {
        sock.write(chunk);
      }
      entry.pendingWrites.length = 0;
      sendSafe(makeContinuePacket(streamId, INITIAL_BUFFER_PACKETS));
    });

    sock.on("data", (chunk) => {
      if (entry.closed) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      // Chunk large TCP reads so each Wisp packet stays well under MAX_PACKET
      const maxChunk = 32768;
      for (let off = 0; off < buf.byteLength; off += maxChunk) {
        sendSafe(makePacket(PACKET_DATA, streamId, buf.subarray(off, Math.min(off + maxChunk, buf.byteLength))));
      }
    });

    sock.on("end", () => {
      clearTimeout(timer);
      closeStream(streamId, CLOSE_REASON_VOLUNTARY, true);
    });

    sock.on("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      const reason =
        err.code === "ECONNREFUSED"
          ? CLOSE_REASON_REFUSED
          : err.code === "ETIMEDOUT"
            ? CLOSE_REASON_TIMEOUT
            : err.code === "EHOSTUNREACH" || err.code === "ENETUNREACH"
              ? CLOSE_REASON_UNREACHABLE
              : CLOSE_REASON_NETWORK_ERROR;
      closeStream(streamId, reason, true);
    });

    sock.on("close", () => {
      clearTimeout(timer);
      if (!entry.closed) {
        closeStream(streamId, CLOSE_REASON_UNKNOWN, true);
      }
    });
  }
}
