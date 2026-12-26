import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import type { AuthUser, UserRole } from "./types.js";

const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;
const MIN_PASSWORD_LEN = 8;
const MAX_PASSWORD_LEN = 256;
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

const RATE_LIMIT_MAX_ATTEMPTS = 10;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const MAX_RATE_LIMIT_BUCKETS = 2048;

export interface LocalUserRecord {
  id: string;
  username: string;
  displayName: string;
  email?: string;
  role: UserRole;
  passwordHash: string;
  createdAt: string;
  updatedAt: string;
  lastLoginAt?: string;
}

export interface LocalUserSummary {
  id: string;
  username: string;
  displayName: string;
  email?: string;
  role: UserRole;
  createdAt: string;
  updatedAt: string;
  lastLoginAt?: string;
}

interface LocalUsersFile {
  version: 1;
  users: LocalUserRecord[];
}

export class LocalAuthError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = "LocalAuthError";
    this.statusCode = statusCode;
  }
}

export function normalizeLocalUsername(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new LocalAuthError("Username is required", 400);
  }
  const normalized = raw.trim().toLowerCase();
  if (!USERNAME_RE.test(normalized)) {
    throw new LocalAuthError(
      "Username must be 2–32 lowercase characters (a-z, 0-9, '.', '_', '-') starting with a letter or digit",
      400
    );
  }
  return normalized;
}

export function validateLocalPassword(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new LocalAuthError("Password is required", 400);
  }
  if (raw.length < MIN_PASSWORD_LEN) {
    throw new LocalAuthError(`Password must be at least ${MIN_PASSWORD_LEN} characters`, 400);
  }
  if (raw.length > MAX_PASSWORD_LEN) {
    throw new LocalAuthError(`Password exceeds maximum length (${MAX_PASSWORD_LEN})`, 400);
  }
  return raw;
}

function scryptAsyncWithOptions(
  password: string,
  salt: Buffer,
  keylen: number,
  options: crypto.ScryptOptions
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const derived = await scryptAsyncWithOptions(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("base64")}$${derived.toString("base64")}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") {
    return false;
  }
  const n = Number.parseInt(parts[1], 10);
  const r = Number.parseInt(parts[2], 10);
  const p = Number.parseInt(parts[3], 10);
  if (!Number.isFinite(n) || !Number.isFinite(r) || !Number.isFinite(p) || n < 1024 || r < 1 || p < 1) {
    return false;
  }
  const salt = Buffer.from(parts[4], "base64");
  const expected = Buffer.from(parts[5], "base64");
  if (salt.length < 8 || expected.length < 16) {
    return false;
  }
  const derived = await scryptAsyncWithOptions(password, salt, expected.length, { N: n, r, p });
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function localUserToAuthUser(record: LocalUserRecord): AuthUser {
  return {
    id: record.id,
    username: record.username,
    name: record.displayName || record.username,
    email: record.email,
    authMode: "local",
    role: record.role
  };
}

function toSummary(record: LocalUserRecord): LocalUserSummary {
  return {
    id: record.id,
    username: record.username,
    displayName: record.displayName,
    email: record.email,
    role: record.role,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    lastLoginAt: record.lastLoginAt
  };
}

export class LocalUserStore {
  private readonly filePath: string;
  private users: LocalUserRecord[] = [];
  private loaded = false;
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly failedAttempts = new Map<string, { count: number; resetAt: number }>();

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, "users-local.json");
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    try {
      const raw = await fsp.readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<LocalUsersFile>;
      if (Array.isArray(parsed.users)) {
        this.users = parsed.users.filter(
          (u): u is LocalUserRecord =>
            Boolean(
              u &&
                typeof u.id === "string" &&
                typeof u.username === "string" &&
                typeof u.passwordHash === "string"
            )
        );
      }
    } catch {
      this.users = [];
    }
    this.loaded = true;
  }

  private async persist(): Promise<void> {
    const dir = path.dirname(this.filePath);
    const payload = JSON.stringify({ version: 1, users: this.users } satisfies LocalUsersFile, null, 2) + "\n";
    this.writeQueue = this.writeQueue.then(async () => {
      await fsp.mkdir(dir, { recursive: true });
      const tmp = `${this.filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
      await fsp.writeFile(tmp, payload, { mode: 0o600 });
      await fsp.rename(tmp, this.filePath);
    });
    await this.writeQueue;
  }

  /**
   * Idempotently seeds admin/users from environment variables on startup.
   * Never overwrites existing user passwords on subsequent restarts.
   */
  async seedFromEnv(opts: {
    adminUser?: string;
    adminPassword?: string;
    extraUsers?: Array<{ username: string; password: string }>;
  }): Promise<number> {
    await this.load();
    let created = 0;

    if (opts.adminUser && opts.adminPassword) {
      const username = normalizeLocalUsername(opts.adminUser);
      const password = validateLocalPassword(opts.adminPassword);
      if (!this.users.some((u) => u.username === username)) {
        const now = new Date().toISOString();
        this.users.push({
          id: `local:${username}`,
          username,
          displayName: username,
          role: "admin",
          passwordHash: await hashPassword(password),
          createdAt: now,
          updatedAt: now
        });
        created++;
      }
    }

    for (const entry of opts.extraUsers ?? []) {
      const username = normalizeLocalUsername(entry.username);
      const password = validateLocalPassword(entry.password);
      if (this.users.some((u) => u.username === username)) continue;
      const hasAdmin = this.users.some((u) => u.role === "admin");
      const now = new Date().toISOString();
      this.users.push({
        id: `local:${username}`,
        username,
        displayName: username,
        role: hasAdmin ? "user" : "admin",
        passwordHash: await hashPassword(password),
        createdAt: now,
        updatedAt: now
      });
      created++;
    }

    if (created > 0) {
      await this.persist();
    }
    return created;
  }

  async countUsers(): Promise<number> {
    await this.load();
    return this.users.length;
  }

  async needsSetup(): Promise<boolean> {
    await this.load();
    return this.users.length === 0;
  }

  async listUsers(): Promise<LocalUserSummary[]> {
    await this.load();
    return this.users.map(toSummary);
  }

  async getByUsername(username: string): Promise<LocalUserRecord | null> {
    await this.load();
    const norm = username.trim().toLowerCase();
    return this.users.find((u) => u.username === norm) ?? null;
  }

  async getById(id: string): Promise<LocalUserRecord | null> {
    await this.load();
    return this.users.find((u) => u.id === id) ?? null;
  }

  async createUser(input: {
    username: string;
    password: string;
    displayName?: string;
    email?: string;
    role?: UserRole;
  }): Promise<LocalUserSummary> {
    await this.load();
    const username = normalizeLocalUsername(input.username);
    const password = validateLocalPassword(input.password);
    if (this.users.some((u) => u.username === username)) {
      throw new LocalAuthError(`User "${username}" already exists`, 409);
    }
    const role: UserRole = input.role ?? (this.users.length === 0 ? "admin" : "user");
    const displayName =
      typeof input.displayName === "string" && input.displayName.trim()
        ? input.displayName.trim().slice(0, 64)
        : username;
    const email =
      typeof input.email === "string" && input.email.trim() ? input.email.trim().slice(0, 128) : undefined;
    const now = new Date().toISOString();
    const record: LocalUserRecord = {
      id: `local:${username}`,
      username,
      displayName,
      email,
      role,
      passwordHash: await hashPassword(password),
      createdAt: now,
      updatedAt: now
    };
    this.users.push(record);
    await this.persist();
    return toSummary(record);
  }

  private checkRateLimit(bucketKey: string): void {
    const now = Date.now();
    const bucket = this.failedAttempts.get(bucketKey);
    if (!bucket) return;
    if (now >= bucket.resetAt) {
      this.failedAttempts.delete(bucketKey);
      return;
    }
    if (bucket.count >= RATE_LIMIT_MAX_ATTEMPTS) {
      const waitSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      throw new LocalAuthError(`Too many failed login attempts. Try again in ${waitSec}s.`, 429);
    }
  }

  private recordFailure(bucketKey: string): void {
    const now = Date.now();
    if (this.failedAttempts.size >= MAX_RATE_LIMIT_BUCKETS) {
      for (const [k, v] of this.failedAttempts) {
        if (now >= v.resetAt) this.failedAttempts.delete(k);
      }
      if (this.failedAttempts.size >= MAX_RATE_LIMIT_BUCKETS) {
        const firstKey = this.failedAttempts.keys().next().value;
        if (firstKey !== undefined) this.failedAttempts.delete(firstKey);
      }
    }
    const existing = this.failedAttempts.get(bucketKey);
    if (!existing || now >= existing.resetAt) {
      this.failedAttempts.set(bucketKey, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    } else {
      existing.count++;
    }
  }

  async verifyLogin(usernameRaw: string, passwordRaw: string, clientIp = "unknown"): Promise<AuthUser> {
    await this.load();
    const username = typeof usernameRaw === "string" ? usernameRaw.trim().toLowerCase() : "";
    const password = typeof passwordRaw === "string" ? passwordRaw : "";
    const bucketKey = `${clientIp}:${username || "_"}`;
    this.checkRateLimit(bucketKey);

    if (!username || !password) {
      this.recordFailure(bucketKey);
      throw new LocalAuthError("Invalid username or password", 401);
    }

    const record = this.users.find((u) => u.username === username);
    if (!record) {
      // Perform dummy scrypt work to mitigate username-enumeration timing
      await verifyPassword(
        password,
        `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${Buffer.alloc(16, 1).toString("base64")}$${Buffer.alloc(64, 2).toString("base64")}`
      ).catch(() => {});
      this.recordFailure(bucketKey);
      throw new LocalAuthError("Invalid username or password", 401);
    }

    const valid = await verifyPassword(password, record.passwordHash);
    if (!valid) {
      this.recordFailure(bucketKey);
      throw new LocalAuthError("Invalid username or password", 401);
    }

    this.failedAttempts.delete(bucketKey);
    record.lastLoginAt = new Date().toISOString();
    void this.persist().catch(() => {});
    return localUserToAuthUser(record);
  }

  async changePassword(userId: string, currentPassword: string, newPassword: string): Promise<void> {
    await this.load();
    const record = this.users.find((u) => u.id === userId);
    if (!record) {
      throw new LocalAuthError("User not found", 404);
    }
    const valid = await verifyPassword(currentPassword, record.passwordHash);
    if (!valid) {
      throw new LocalAuthError("Current password is incorrect", 401);
    }
    const validatedNew = validateLocalPassword(newPassword);
    record.passwordHash = await hashPassword(validatedNew);
    record.updatedAt = new Date().toISOString();
    await this.persist();
  }

  async deleteUser(usernameRaw: string, actingUserId?: string): Promise<boolean> {
    await this.load();
    const username = usernameRaw.trim().toLowerCase();
    const idx = this.users.findIndex((u) => u.username === username);
    if (idx < 0) return false;
    const target = this.users[idx];
    if (actingUserId && target.id === actingUserId) {
      throw new LocalAuthError("Cannot delete your own currently signed-in account", 400);
    }
    if (target.role === "admin") {
      const remainingAdmins = this.users.filter((u, i) => i !== idx && u.role === "admin").length;
      if (remainingAdmins === 0) {
        throw new LocalAuthError("Cannot delete the last admin account", 400);
      }
    }
    this.users.splice(idx, 1);
    await this.persist();
    return true;
  }
}
