import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { PublicShare } from "./types.js";

const MAX_SHARES_PER_INSTANCE = 10;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

interface ShareStoreFile {
  version: 1;
  shares: PublicShare[];
}

export class PublicShareStore {
  private readonly filePath: string;
  private shares = new Map<string, PublicShare>();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.filePath = path.join(path.resolve(dataDir), "shares.json");
    this.loadSync();
  }

  private loadSync(): void {
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<ShareStoreFile>;
      if (!Array.isArray(parsed.shares)) return;
      const now = Date.now();
      for (const s of parsed.shares) {
        if (
          !s ||
          typeof s.token !== "string" ||
          !TOKEN_RE.test(s.token) ||
          typeof s.userId !== "string" ||
          typeof s.instanceId !== "string" ||
          typeof s.port !== "number"
        ) {
          continue;
        }
        if (s.expiresAt && Date.parse(s.expiresAt) <= now) continue;
        this.shares.set(s.token, {
          token: s.token,
          userId: s.userId,
          instanceId: s.instanceId,
          port: s.port,
          label: typeof s.label === "string" ? s.label : "",
          createdAt: typeof s.createdAt === "string" ? s.createdAt : new Date().toISOString(),
          expiresAt: typeof s.expiresAt === "string" ? s.expiresAt : null
        });
      }
    } catch {
      // No shares file yet
    }
  }

  private pruneExpired(): boolean {
    const now = Date.now();
    let changed = false;
    for (const [token, share] of this.shares) {
      if (share.expiresAt && Date.parse(share.expiresAt) <= now) {
        this.shares.delete(token);
        changed = true;
      }
    }
    return changed;
  }

  private async persist(): Promise<void> {
    const payload: ShareStoreFile = {
      version: 1,
      shares: [...this.shares.values()]
    };
    const json = JSON.stringify(payload, null, 2) + "\n";
    this.writeQueue = this.writeQueue.then(async () => {
      await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      await fsp.writeFile(tmp, json, { encoding: "utf8", mode: 0o600 });
      await fsp.rename(tmp, this.filePath);
    });
    await this.writeQueue;
  }

  listForInstance(userId: string, instanceId: string): PublicShare[] {
    if (this.pruneExpired()) {
      void this.persist().catch(() => {});
    }
    return [...this.shares.values()]
      .filter((s) => s.userId === userId && s.instanceId === instanceId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  countForInstance(userId: string, instanceId: string): number {
    this.pruneExpired();
    let n = 0;
    for (const s of this.shares.values()) {
      if (s.userId === userId && s.instanceId === instanceId) n += 1;
    }
    return n;
  }

  getActiveByToken(token: string): PublicShare | null {
    if (!TOKEN_RE.test(token)) return null;
    const share = this.shares.get(token);
    if (!share) return null;
    if (share.expiresAt && Date.parse(share.expiresAt) <= Date.now()) {
      this.shares.delete(token);
      void this.persist().catch(() => {});
      return null;
    }
    return share;
  }

  async createShare(params: {
    userId: string;
    instanceId: string;
    port: number;
    label?: string;
    ttlHours?: number | null;
  }): Promise<PublicShare> {
    this.pruneExpired();
    const port = Math.floor(params.port);
    if (!Number.isFinite(port) || port < 1 || port > 65535) {
      throw new Error("Invalid port (must be 1-65535)");
    }

    const existing = this.listForInstance(params.userId, params.instanceId);
    if (existing.length >= MAX_SHARES_PER_INSTANCE) {
      throw new Error(`Maximum ${MAX_SHARES_PER_INSTANCE} public share links per instance`);
    }

    const now = Date.now();
    let expiresAt: string | null = null;
    if (typeof params.ttlHours === "number" && Number.isFinite(params.ttlHours) && params.ttlHours > 0) {
      const clampedHours = Math.min(8760, params.ttlHours);
      expiresAt = new Date(now + clampedHours * 3600_000).toISOString();
    }

    const token = crypto.randomBytes(18).toString("base64url");
    const share: PublicShare = {
      token,
      userId: params.userId,
      instanceId: params.instanceId,
      port,
      label: (params.label ?? "").trim().slice(0, 64),
      createdAt: new Date(now).toISOString(),
      expiresAt
    };

    this.shares.set(token, share);
    await this.persist();
    return share;
  }

  async revokeShare(userId: string, instanceId: string, token: string): Promise<boolean> {
    const share = this.shares.get(token);
    if (!share || share.userId !== userId || share.instanceId !== instanceId) {
      return false;
    }
    this.shares.delete(token);
    await this.persist();
    return true;
  }

  async revokeAllForInstance(userId: string, instanceId: string): Promise<number> {
    let removed = 0;
    for (const [token, share] of this.shares) {
      if (share.userId === userId && share.instanceId === instanceId) {
        this.shares.delete(token);
        removed += 1;
      }
    }
    if (removed > 0) {
      await this.persist();
    }
    return removed;
  }
}
