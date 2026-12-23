import crypto from "node:crypto";
import dns from "node:dns/promises";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import type { TailscaleControlState as ControlState } from "unkernel/node";
import { isAllowedPrivateHost, isBlockedIp, isMetadataOrLinkLocalIp } from "./safe-wisp.js";
import { loadOrCreateMasterKey } from "./secrets.js";
import { isValidInstanceId, safeUserDirName } from "./storage.js";
import type { InstanceTailscaleConfig } from "./types.js";

interface EncryptedBlob {
  v: 1;
  iv: string;
  tag: string;
  ct: string;
}

export interface TailscaleCredentials {
  authKey?: string;
  state?: ControlState;
}

export function defaultTailscaleConfig(): InstanceTailscaleConfig {
  return {
    enabled: false,
    hostname: "",
    controlURL: "",
    exitNode: "",
    acceptRoutes: false,
    ephemeral: false
  };
}

export function sanitizeTailscaleConfig(input: Partial<InstanceTailscaleConfig> | undefined): InstanceTailscaleConfig {
  const base = defaultTailscaleConfig();
  if (!input || typeof input !== "object") return base;
  return {
    enabled: Boolean(input.enabled),
    hostname:
      typeof input.hostname === "string"
        ? input.hostname
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 63)
        : "",
    controlURL: typeof input.controlURL === "string" ? input.controlURL.trim().slice(0, 256) : "",
    exitNode: typeof input.exitNode === "string" ? input.exitNode.trim().slice(0, 128) : "",
    acceptRoutes: Boolean(input.acceptRoutes),
    ephemeral: Boolean(input.ephemeral)
  };
}

/**
 * Validates an optional custom Tailscale/Headscale/NetBird control URL against SSRF
 * so multi-user instances cannot probe localhost, metadata, or Cloudron IPs unless
 * explicitly allowlisted via `ALLOWED_PRIVATE_HOSTS`.
 */
export async function validateControlUrl(
  controlURL: string,
  allowPrivateNetwork: boolean,
  allowedPrivateHosts: readonly string[] = []
): Promise<string | undefined> {
  const trimmed = controlURL.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid control URL (must be a valid URL)");
  }
  if (parsed.protocol !== "https:" && !(allowPrivateNetwork && parsed.protocol === "http:")) {
    throw new Error("Control URL must use https://");
  }
  const host = parsed.hostname;
  if (!allowPrivateNetwork) {
    if (net.isIP(host)) {
      if (isBlockedIp(host)) {
        throw new Error("Control URL cannot point to a private/internal IP address");
      }
    } else {
      const addrs = await dns.lookup(host, { all: true }).catch(() => []);
      if (!addrs.length) {
        throw new Error(`Cannot resolve control URL host: ${host}`);
      }
      const privateAllowed = isAllowedPrivateHost(host, allowedPrivateHosts);
      if (addrs.some((a) => (privateAllowed ? isMetadataOrLinkLocalIp(a.address) : isBlockedIp(a.address)))) {
        throw new Error("Control URL resolves to a blocked private/internal IP address");
      }
    }
  }
  return parsed.toString().replace(/\/+$/, "");
}

/**
 * Per-instance AES-256-GCM encrypted store for Tailscale authKey & node identity ControlState.
 * Stored as `tailscale.enc.json` (mode 0600) outside `meta.json` and excluded from exports/clones.
 */
export class TailscaleCredentialStore {
  private readonly dataDir: string;
  private readonly masterKey: Buffer;
  private readonly writeLocks = new Map<string, Promise<void>>();

  constructor(dataDir: string, masterKey?: Buffer) {
    this.dataDir = path.resolve(dataDir);
    this.masterKey = masterKey ?? loadOrCreateMasterKey(this.dataDir);
  }

  private filePath(userId: string, instanceId: string): string {
    if (!isValidInstanceId(instanceId)) throw new Error("Invalid instance ID");
    return path.join(this.dataDir, "users", safeUserDirName(userId), "instances", instanceId, "tailscale.enc.json");
  }

  private deriveKey(userId: string): Buffer {
    return Buffer.from(crypto.hkdfSync("sha256", this.masterKey, Buffer.from(userId, "utf8"), "kernbox:tailscale:v1", 32));
  }

  private aad(userId: string, instanceId: string): Buffer {
    return Buffer.from(`kernbox:tailscale:v1:${userId}:${instanceId}`, "utf8");
  }

  async read(userId: string, instanceId: string): Promise<TailscaleCredentials> {
    const fp = this.filePath(userId, instanceId);
    let raw: string;
    try {
      raw = await fsp.readFile(fp, "utf8");
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw err;
    }
    try {
      const blob = JSON.parse(raw) as EncryptedBlob;
      const key = this.deriveKey(userId);
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(blob.iv, "base64"));
      decipher.setAAD(this.aad(userId, instanceId));
      decipher.setAuthTag(Buffer.from(blob.tag, "base64"));
      const plain = Buffer.concat([decipher.update(Buffer.from(blob.ct, "base64")), decipher.final()]).toString("utf8");
      const parsed = JSON.parse(plain) as TailscaleCredentials;
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  async write(userId: string, instanceId: string, creds: TailscaleCredentials): Promise<void> {
    const lockKey = `${userId}\0${instanceId}`;
    const prev = this.writeLocks.get(lockKey) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        const fp = this.filePath(userId, instanceId);
        if (!creds.authKey && !creds.state) {
          await fsp.rm(fp, { force: true });
          return;
        }
        await fsp.mkdir(path.dirname(fp), { recursive: true });
        const key = this.deriveKey(userId);
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
        cipher.setAAD(this.aad(userId, instanceId));
        const ct = Buffer.concat([cipher.update(JSON.stringify(creds), "utf8"), cipher.final()]);
        const blob: EncryptedBlob = {
          v: 1,
          iv: iv.toString("base64"),
          tag: cipher.getAuthTag().toString("base64"),
          ct: ct.toString("base64")
        };
        const tmp = `${fp}.${crypto.randomBytes(4).toString("hex")}.tmp`;
        await fsp.writeFile(tmp, JSON.stringify(blob) + "\n", { encoding: "utf8", mode: 0o600 });
        await fsp.rename(tmp, fp);
      });
    this.writeLocks.set(lockKey, next);
    await next;
  }

  async updateAuthKey(userId: string, instanceId: string, authKey: string | null): Promise<void> {
    const current = await this.read(userId, instanceId);
    if (authKey === null || !authKey.trim()) {
      delete current.authKey;
    } else {
      current.authKey = authKey.trim().slice(0, 256);
    }
    await this.write(userId, instanceId, current);
  }

  async saveState(userId: string, instanceId: string, state: ControlState): Promise<void> {
    const current = await this.read(userId, instanceId);
    current.state = state;
    await this.write(userId, instanceId, current);
  }

  async clearState(userId: string, instanceId: string): Promise<void> {
    const current = await this.read(userId, instanceId);
    delete current.state;
    await this.write(userId, instanceId, current);
  }

  async deleteAll(userId: string, instanceId: string): Promise<void> {
    const fp = this.filePath(userId, instanceId);
    await fsp.rm(fp, { force: true }).catch(() => {});
  }
}
