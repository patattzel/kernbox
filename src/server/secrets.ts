import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { safeUserDirName } from "./storage.js";
import type { EffectiveSecretSummary, SecretSummary } from "./types.js";

const SECRET_NAME_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
const MAX_SECRET_VALUE_BYTES = 32 * 1024;
const MAX_SECRETS_PER_USER = 100;

const RESERVED_ENV_NAMES = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "PWD",
  "SHLVL",
  "IFS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH"
]);

interface EncryptedEntry {
  iv: string; // base64 (12 bytes)
  tag: string; // base64 (16 bytes)
  ciphertext: string; // base64
  valueLength: number;
  createdAt: string;
  updatedAt: string;
}

interface UserVaultFile {
  version: 1;
  user: Record<string, EncryptedEntry>;
  instances: Record<string, Record<string, EncryptedEntry>>;
}

export function validateSecretName(raw: string): string {
  const name = raw.trim();
  if (!SECRET_NAME_RE.test(name)) {
    throw new Error("Secret name must match ^[A-Z_][A-Z0-9_]{0,63}$ (e.g. OPENAI_API_KEY)");
  }
  if (RESERVED_ENV_NAMES.has(name)) {
    throw new Error(`Secret name "${name}" is reserved by the Linux environment`);
  }
  return name;
}

export function validateSecretValue(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("Secret value must be a non-empty string");
  }
  if (Buffer.byteLength(value, "utf8") > MAX_SECRET_VALUE_BYTES) {
    throw new Error(`Secret value exceeds maximum size of ${MAX_SECRET_VALUE_BYTES / 1024} KiB`);
  }
  return value;
}

export function loadOrCreateMasterKey(dataDir: string): Buffer {
  const envKey = process.env.SECRETS_MASTER_KEY?.trim();
  if (envKey) {
    if (/^[0-9a-fA-F]{64}$/.test(envKey)) {
      return Buffer.from(envKey, "hex");
    }
    return crypto.createHash("sha256").update(envKey, "utf8").digest();
  }
  const keyPath = path.join(dataDir, ".secrets-master-key");
  fs.mkdirSync(dataDir, { recursive: true });
  try {
    const existing = fs.readFileSync(keyPath, "utf8").trim();
    if (/^[0-9a-fA-F]{64}$/.test(existing)) {
      return Buffer.from(existing, "hex");
    }
  } catch {
    // create below
  }
  const generated = crypto.randomBytes(32);
  fs.writeFileSync(keyPath, generated.toString("hex") + "\n", { mode: 0o600 });
  return generated;
}

/**
 * Per-user encrypted secret vault backed by AES-256-GCM with HKDF-SHA256 key derivation
 * per user ID and authenticated associated data (userId + scope + secret name).
 */
export class SecretVault {
  private readonly dataDir: string;
  private readonly masterKey: Buffer;

  constructor(dataDir: string, masterKey?: Buffer) {
    this.dataDir = path.resolve(dataDir);
    this.masterKey = masterKey ?? loadOrCreateMasterKey(this.dataDir);
  }

  private vaultPath(userId: string): string {
    return path.join(this.dataDir, "users", safeUserDirName(userId), "secrets.enc.json");
  }

  private deriveUserKey(userId: string): Buffer {
    return Buffer.from(
      crypto.hkdfSync(
        "sha256",
        this.masterKey,
        Buffer.from("kernbox-secret-vault-v1", "utf8"),
        Buffer.from(userId, "utf8"),
        32
      )
    );
  }

  private encrypt(userId: string, scopeKey: string, name: string, plaintext: string, createdAt?: string): EncryptedEntry {
    const key = this.deriveUserKey(userId);
    const iv = crypto.randomBytes(12);
    const aad = Buffer.from(`${userId}\0${scopeKey}\0${name}`, "utf8");
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad);
    const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    const now = new Date().toISOString();
    return {
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ciphertext: encrypted.toString("base64"),
      valueLength: Buffer.byteLength(plaintext, "utf8"),
      createdAt: createdAt ?? now,
      updatedAt: now
    };
  }

  private decrypt(userId: string, scopeKey: string, name: string, entry: EncryptedEntry): string {
    const key = this.deriveUserKey(userId);
    const iv = Buffer.from(entry.iv, "base64");
    const tag = Buffer.from(entry.tag, "base64");
    const ciphertext = Buffer.from(entry.ciphertext, "base64");
    const aad = Buffer.from(`${userId}\0${scopeKey}\0${name}`, "utf8");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  }

  private async readVault(userId: string): Promise<UserVaultFile> {
    const file = this.vaultPath(userId);
    try {
      const raw = await fsp.readFile(file, "utf8");
      const parsed = JSON.parse(raw) as Partial<UserVaultFile>;
      return {
        version: 1,
        user: parsed.user && typeof parsed.user === "object" ? parsed.user : {},
        instances: parsed.instances && typeof parsed.instances === "object" ? parsed.instances : {}
      };
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { version: 1, user: {}, instances: {} };
      }
      throw err;
    }
  }

  private async writeVault(userId: string, vault: UserVaultFile): Promise<void> {
    const file = this.vaultPath(userId);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(vault, null, 2) + "\n", { mode: 0o600 });
    await fsp.rename(tmp, file);
  }

  private countTotalSecrets(vault: UserVaultFile): number {
    let total = Object.keys(vault.user).length;
    for (const instMap of Object.values(vault.instances)) {
      total += Object.keys(instMap).length;
    }
    return total;
  }

  async listUserSecrets(userId: string): Promise<SecretSummary[]> {
    const vault = await this.readVault(userId);
    return Object.entries(vault.user)
      .map(([name, entry]): SecretSummary => ({
        name,
        scope: "user",
        valueLength: entry.valueLength,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async setUserSecret(userId: string, rawName: string, rawValue: unknown): Promise<SecretSummary> {
    const name = validateSecretName(rawName);
    const value = validateSecretValue(rawValue);
    const vault = await this.readVault(userId);
    const existing = vault.user[name];
    if (!existing && this.countTotalSecrets(vault) >= MAX_SECRETS_PER_USER) {
      throw new Error(`Secret limit reached (max ${MAX_SECRETS_PER_USER} secrets per user)`);
    }
    const entry = this.encrypt(userId, "user", name, value, existing?.createdAt);
    vault.user[name] = entry;
    await this.writeVault(userId, vault);
    return {
      name,
      scope: "user",
      valueLength: entry.valueLength,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt
    };
  }

  async deleteUserSecret(userId: string, rawName: string): Promise<boolean> {
    const name = validateSecretName(rawName);
    const vault = await this.readVault(userId);
    if (!vault.user[name]) return false;
    delete vault.user[name];
    await this.writeVault(userId, vault);
    return true;
  }

  async listInstanceSecrets(userId: string, instanceId: string): Promise<EffectiveSecretSummary[]> {
    const vault = await this.readVault(userId);
    const instMap = vault.instances[instanceId] ?? {};
    const names = new Set<string>([...Object.keys(vault.user), ...Object.keys(instMap)]);
    const out: EffectiveSecretSummary[] = [];

    for (const name of names) {
      const userEntry = vault.user[name];
      const instEntry = instMap[name];
      if (instEntry) {
        out.push({
          name,
          scope: "instance",
          source: userEntry ? "override" : "instance",
          valueLength: instEntry.valueLength,
          createdAt: instEntry.createdAt,
          updatedAt: instEntry.updatedAt
        });
      } else if (userEntry) {
        out.push({
          name,
          scope: "user",
          source: "inherited",
          valueLength: userEntry.valueLength,
          createdAt: userEntry.createdAt,
          updatedAt: userEntry.updatedAt
        });
      }
    }

    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }

  async setInstanceSecret(userId: string, instanceId: string, rawName: string, rawValue: unknown): Promise<SecretSummary> {
    const name = validateSecretName(rawName);
    const value = validateSecretValue(rawValue);
    const vault = await this.readVault(userId);
    if (!vault.instances[instanceId]) vault.instances[instanceId] = {};
    const existing = vault.instances[instanceId][name];
    if (!existing && this.countTotalSecrets(vault) >= MAX_SECRETS_PER_USER) {
      throw new Error(`Secret limit reached (max ${MAX_SECRETS_PER_USER} secrets per user)`);
    }
    const entry = this.encrypt(userId, `instance:${instanceId}`, name, value, existing?.createdAt);
    vault.instances[instanceId][name] = entry;
    await this.writeVault(userId, vault);
    return {
      name,
      scope: "instance",
      valueLength: entry.valueLength,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt
    };
  }

  async deleteInstanceSecret(userId: string, instanceId: string, rawName: string): Promise<boolean> {
    const name = validateSecretName(rawName);
    const vault = await this.readVault(userId);
    const instMap = vault.instances[instanceId];
    if (!instMap || !instMap[name]) return false;
    delete instMap[name];
    if (Object.keys(instMap).length === 0) {
      delete vault.instances[instanceId];
    }
    await this.writeVault(userId, vault);
    return true;
  }

  async deleteAllInstanceSecrets(userId: string, instanceId: string): Promise<void> {
    const vault = await this.readVault(userId);
    if (!vault.instances[instanceId]) return;
    delete vault.instances[instanceId];
    await this.writeVault(userId, vault);
  }

  /**
   * Returns merged plaintext secrets (global user secrets + instance overrides) strictly
   * for in-memory injection into the user's own running VM. Never expose over HTTP.
   */
  async resolveEffectiveSecrets(userId: string, instanceId: string): Promise<Record<string, string>> {
    const vault = await this.readVault(userId);
    const out: Record<string, string> = {};

    for (const [name, entry] of Object.entries(vault.user)) {
      out[name] = this.decrypt(userId, "user", name, entry);
    }
    const instMap = vault.instances[instanceId];
    if (instMap) {
      for (const [name, entry] of Object.entries(instMap)) {
        out[name] = this.decrypt(userId, `instance:${instanceId}`, name, entry);
      }
    }
    return out;
  }

  async countEffectiveSecrets(userId: string, instanceId: string): Promise<number> {
    const vault = await this.readVault(userId);
    const names = new Set<string>([
      ...Object.keys(vault.user),
      ...Object.keys(vault.instances[instanceId] ?? {})
    ]);
    return names.size;
  }
}
