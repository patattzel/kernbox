import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { loadOrCreateMasterKey } from "./secrets.js";
import { isValidInstanceId, safeUserDirName } from "./storage.js";
import type { InstanceNetBirdConfig } from "./types.js";

interface EncryptedBlob {
  v: 1;
  iv: string;
  tag: string;
  ct: string;
}

export interface NetBirdCredentials {
  setupKey?: string;
  /** Map of relative paths inside `/var/lib/netbird` -> base64-encoded file contents */
  stateFiles?: Record<string, string>;
}

const MAX_STATE_TOTAL_BYTES = 512 * 1024;

export function defaultNetBirdConfig(): InstanceNetBirdConfig {
  return {
    enabled: false,
    hostname: "",
    managementURL: "",
    forceRelay: true,
    disableDns: false,
    blockInbound: false
  };
}

export function sanitizeNetBirdConfig(input: Partial<InstanceNetBirdConfig> | undefined): InstanceNetBirdConfig {
  const base = defaultNetBirdConfig();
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
    managementURL: typeof input.managementURL === "string" ? input.managementURL.trim().slice(0, 256) : "",
    forceRelay: input.forceRelay !== undefined ? Boolean(input.forceRelay) : true,
    disableDns: Boolean(input.disableDns),
    blockInbound: Boolean(input.blockInbound)
  };
}

/**
 * Per-instance AES-256-GCM encrypted store for NetBird Setup Key & `/var/lib/netbird` state files
 * (including WireGuard private key and active profile).
 * Stored as `netbird.enc.json` (mode 0600) outside `meta.json` and excluded from exports/clones.
 */
export class NetBirdCredentialStore {
  private readonly dataDir: string;
  private readonly masterKey: Buffer;
  private readonly writeLocks = new Map<string, Promise<void>>();

  constructor(dataDir: string, masterKey?: Buffer) {
    this.dataDir = path.resolve(dataDir);
    this.masterKey = masterKey ?? loadOrCreateMasterKey(this.dataDir);
  }

  private filePath(userId: string, instanceId: string): string {
    if (!isValidInstanceId(instanceId)) throw new Error("Invalid instance ID");
    return path.join(this.dataDir, "users", safeUserDirName(userId), "instances", instanceId, "netbird.enc.json");
  }

  private deriveKey(userId: string): Buffer {
    return Buffer.from(crypto.hkdfSync("sha256", this.masterKey, Buffer.from(userId, "utf8"), "kernbox:netbird:v1", 32));
  }

  private aad(userId: string, instanceId: string): Buffer {
    return Buffer.from(`kernbox:netbird:v1:${userId}:${instanceId}`, "utf8");
  }

  async read(userId: string, instanceId: string): Promise<NetBirdCredentials> {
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
      const parsed = JSON.parse(plain) as NetBirdCredentials;
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  async write(userId: string, instanceId: string, creds: NetBirdCredentials): Promise<void> {
    const lockKey = `${userId}\0${instanceId}`;
    const prev = this.writeLocks.get(lockKey) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        const fp = this.filePath(userId, instanceId);
        const hasState = Boolean(creds.stateFiles && Object.keys(creds.stateFiles).length > 0);
        if (!creds.setupKey && !hasState) {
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

  async updateSetupKey(userId: string, instanceId: string, setupKey: string | null): Promise<void> {
    const current = await this.read(userId, instanceId);
    if (setupKey === null || !setupKey.trim()) {
      delete current.setupKey;
    } else {
      current.setupKey = setupKey.trim().slice(0, 256);
    }
    await this.write(userId, instanceId, current);
  }

  async saveStateFiles(userId: string, instanceId: string, files: Record<string, string>): Promise<void> {
    const sanitized: Record<string, string> = {};
    let totalBytes = 0;
    for (const [rel, b64] of Object.entries(files)) {
      const clean = rel.replace(/^\/+/, "");
      if (!clean || clean.includes("..") || clean.startsWith(".")) continue;
      if (typeof b64 !== "string") continue;
      totalBytes += Math.ceil((b64.length * 3) / 4);
      if (totalBytes > MAX_STATE_TOTAL_BYTES) break;
      sanitized[clean] = b64;
    }
    const current = await this.read(userId, instanceId);
    if (Object.keys(sanitized).length > 0) {
      current.stateFiles = sanitized;
    } else {
      delete current.stateFiles;
    }
    await this.write(userId, instanceId, current);
  }

  async clearState(userId: string, instanceId: string): Promise<void> {
    const current = await this.read(userId, instanceId);
    delete current.stateFiles;
    await this.write(userId, instanceId, current);
  }

  async deleteAll(userId: string, instanceId: string): Promise<void> {
    const fp = this.filePath(userId, instanceId);
    await fsp.rm(fp, { force: true }).catch(() => {});
  }
}
