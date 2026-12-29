import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { parseAllowedPrivateHosts } from "./safe-wisp.js";

export interface OciTokenTrust {
  registry: string;
  tokenOrigin: string;
}

// Exact HTTPS origins only. A mapping for one registry cannot authorize another.
export function parseOciTokenTrust(raw = ""): OciTokenTrust[] {
  if (!raw.trim()) return [];
  const invalid = () => new Error("OCI_TRUSTED_TOKEN_ORIGINS expects comma-separated https://registry=https://token-service pairs");
  function origin(value: string): string {
    if (!/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?\/?$/i.test(value) || !URL.canParse(value)) throw invalid();
    const url = new URL(value);
    if (!url.hostname || url.port === "0") throw invalid();
    return url.origin;
  }
  return raw.split(",").map(entry => {
    const parts = entry.trim().split("=");
    if (parts.length !== 2) throw invalid();
    return { registry: origin(parts[0]), tokenOrigin: origin(parts[1]) };
  });
}

const RESERVED_DOMAIN_SUFFIXES = [".local", ".internal", ".kernbox.local", ".arpa", ".invalid"] as const;
const FQDN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function validateDomainBase(raw: string, maxLen = 253): string {
  const val = raw.trim().toLowerCase().replace(/^\.+|\.+$/g, "");
  if (!val || val.length > maxLen) return "";
  if (net.isIP(val) !== 0) return "";
  if (RESERVED_DOMAIN_SUFFIXES.some((s) => val.endsWith(s))) return "";
  const lastLabel = val.slice(val.lastIndexOf(".") + 1);
  if (/^\d+$/.test(lastLabel)) return "";
  return FQDN_RE.test(val) ? val : "";
}

function parseCloudronAliasDomains(raw: string | undefined, primaryHostname: string): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\s,]+/)) {
    const token = part.trim().toLowerCase().replace(/\.+$/, "");
    if (!token) continue;
    let normalized = "";
    if (token.startsWith("*.")) {
      const base = validateDomainBase(token.slice(2), 200);
      if (base) normalized = `*.${base}`;
    } else {
      const exact = validateDomainBase(token, 253);
      if (exact && exact !== primaryHostname) normalized = exact;
    }
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

export type OidcClientAuthMethod = "client_secret_post" | "client_secret_basic" | "none";

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  providerName: string;
  scopes?: string;
  clientAuthMethod?: OidcClientAuthMethod;
  usernameClaim?: string;
  groupsClaim?: string;
  allowedGroups?: string[];
  discoveryUrl?: string;
  authEndpoint?: string;
  tokenEndpoint?: string;
  keysEndpoint?: string;
  profileEndpoint?: string;
  logoutEndpoint?: string;
}

export interface LocalAuthConfig {
  enabled: boolean;
  allowSignup: boolean;
  adminUser?: string;
  adminPassword?: string;
  extraUsers: Array<{ username: string; password: string }>;
}

export interface AppConfig {
  port: number;
  host: string;
  appOrigin: string;
  dataDir: string;
  bundledDistroDir: string;
  distroCacheDir: string;
  webDistDir: string;
  sessionSecret: Uint8Array;
  oidc: OidcConfig | null;
  localAuth: LocalAuthConfig;
  allowDevAuth: boolean;
  defaultDevUser: string;
  allowPrivateNetwork: boolean;
  allowedPrivateHosts: string[];
  ociTokenTrust: OciTokenTrust[];
  mcpRegistrationEnabled: boolean;
  mcpAdminSubjects: string[];
  maxInstancesPerUser: number;
  maxRunningPerUser: number;
  defaultMemoryMiB: number;
  minMemoryMiB: number;
  maxMemoryMiB: number;
  defaultCpus: number;
  maxCpusPerInstance: number;
  minDiskGiB: number;
  defaultDiskGiB: number;
  maxDiskGiB: number;
  idleTimeoutMs: number;
  defaultAutoHibernate: boolean;
  wakeTimeoutMs: number;
  publicWakeRateLimitPerMin: number;
  maxUploadBytes: number;
  maxImportBytes: number;
  maxOciImportBytes: number;
  maxSnapshotsPerInstance: number;
  maxTemplatesPerUser: number;
  blueprintBuildTimeoutMs: number;
  previewWildcardDomain: string;
  cloudronAliasDomains: string[];
  cloudronProxyIps: string[];
  allowedCustomDomains: string[];
  maxDomainsPerUser: number;
  allowPublicDomainRoutes: boolean;
  wispMaxStreams: number;
}

function intEnv(name: string, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  const effective = Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
  if (parsed !== effective || !/^[+-]?\d+$/.test(raw.trim())) {
    console.warn(`[config] Invalid or out-of-range ${name}. Using ${effective}.`);
  }
  return effective;
}

function quotaEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  // Never interpret a malformed value such as "0.5" or "0oops" as unlimited.
  const value = Number(raw);
  if (!/^(0|[1-9]\d*)$/.test(raw) || !Number.isSafeInteger(value)) {
    console.warn(`[config] Invalid ${name}. Expected a non-negative decimal integer. Using ${fallback}.`);
    return fallback;
  }
  if (value === 0) console.warn(`[config] ${name}=0 removes this quota.`);
  return value;
}

function boolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === "1" || raw === "true" || raw === "yes") return true;
  if (raw === "0" || raw === "false" || raw === "no") return false;
  return fallback;
}

function parseLocalAuthUsersEnv(raw: string | undefined): Array<{ username: string; password: string }> {
  if (!raw) return [];
  const out: Array<{ username: string; password: string }> = [];
  for (const part of raw.split(/[\n,]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(":");
    if (colon <= 0) continue;
    const username = trimmed.slice(0, colon).trim();
    const password = trimmed.slice(colon + 1);
    if (username && password) {
      out.push({ username, password });
    }
  }
  return out;
}

function loadOrCreateSessionSecret(dataDir: string): Uint8Array {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 32) {
    return new TextEncoder().encode(process.env.SESSION_SECRET);
  }
  const secretPath = path.join(dataDir, ".session-secret");
  fs.mkdirSync(dataDir, { recursive: true });
  try {
    const existing = fs.readFileSync(secretPath, "utf8").trim();
    if (existing.length >= 32) {
      return Buffer.from(existing, "hex");
    }
  } catch {
    // create below
  }
  const generated = crypto.randomBytes(32);
  fs.writeFileSync(secretPath, generated.toString("hex") + "\n", { mode: 0o600 });
  return generated;
}

export function loadConfig(): AppConfig {
  const port = intEnv("PORT", 3000, 1, 65535);
  const host = process.env.HOST || "0.0.0.0";
  const dataDir = path.resolve(process.env.DATA_DIR || (fs.existsSync("/app/data") ? "/app/data" : path.resolve(process.cwd(), "data")));
  const bundledDistroDir = path.resolve(
    process.env.BUNDLED_DISTRO_DIR || (fs.existsSync("/app/code/distros") ? "/app/code/distros" : path.resolve(process.cwd(), "distros-cache"))
  );
  const distroCacheDir = path.resolve(process.env.DISTRO_CACHE_DIR || path.join(dataDir, "cache", "distros"));
  const webDistDir = path.resolve(process.env.WEB_DIST_DIR || path.resolve(process.cwd(), "dist", "web"));

  const appOrigin = (process.env.CLOUDRON_APP_ORIGIN || process.env.APP_ORIGIN || `http://localhost:${port}`).replace(/\/+$/, "");
  let primaryHostname = "";
  try {
    primaryHostname = new URL(appOrigin).hostname.toLowerCase().replace(/\.+$/, "");
  } catch {
    primaryHostname = "";
  }

  const isCloudronOidc = Boolean(process.env.CLOUDRON_OIDC_ISSUER);
  const oidcIssuer = process.env.CLOUDRON_OIDC_ISSUER || process.env.OIDC_ISSUER || "";
  const oidcClientId = process.env.CLOUDRON_OIDC_CLIENT_ID || process.env.OIDC_CLIENT_ID || "";
  const oidcClientSecret = process.env.CLOUDRON_OIDC_CLIENT_SECRET || process.env.OIDC_CLIENT_SECRET || "";
  const oidcPublicClient = boolEnv("OIDC_PUBLIC_CLIENT", false);
  const rawAuthMethod = (process.env.OIDC_CLIENT_AUTH_METHOD || "").trim().toLowerCase();
  const oidcClientAuthMethod: OidcClientAuthMethod =
    rawAuthMethod === "client_secret_basic"
      ? "client_secret_basic"
      : rawAuthMethod === "none" || (oidcPublicClient && !oidcClientSecret)
        ? "none"
        : "client_secret_post";

  const oidcAllowedGroups = (process.env.OIDC_ALLOWED_GROUPS || "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const oidc: OidcConfig | null =
    oidcIssuer && oidcClientId && (oidcClientSecret || oidcClientAuthMethod === "none")
      ? {
          issuer: oidcIssuer.replace(/\/+$/, ""),
          clientId: oidcClientId,
          clientSecret: oidcClientSecret,
          providerName:
            process.env.CLOUDRON_OIDC_PROVIDER_NAME ||
            process.env.OIDC_PROVIDER_NAME ||
            (isCloudronOidc ? "Cloudron" : "SSO"),
          scopes: (process.env.OIDC_SCOPES || "openid profile email").trim() || "openid profile email",
          clientAuthMethod: oidcClientAuthMethod,
          usernameClaim: process.env.OIDC_USERNAME_CLAIM?.trim() || undefined,
          groupsClaim: process.env.OIDC_GROUPS_CLAIM?.trim() || undefined,
          allowedGroups: oidcAllowedGroups.length > 0 ? oidcAllowedGroups : undefined,
          discoveryUrl: process.env.CLOUDRON_OIDC_DISCOVERY_URL || process.env.OIDC_DISCOVERY_URL,
          authEndpoint: process.env.CLOUDRON_OIDC_AUTH_ENDPOINT || process.env.OIDC_AUTH_ENDPOINT,
          tokenEndpoint: process.env.CLOUDRON_OIDC_TOKEN_ENDPOINT || process.env.OIDC_TOKEN_ENDPOINT,
          keysEndpoint: process.env.CLOUDRON_OIDC_KEYS_ENDPOINT || process.env.OIDC_KEYS_ENDPOINT,
          profileEndpoint: process.env.CLOUDRON_OIDC_PROFILE_ENDPOINT || process.env.OIDC_PROFILE_ENDPOINT,
          logoutEndpoint: process.env.CLOUDRON_OIDC_LOGOUT_ENDPOINT || process.env.OIDC_LOGOUT_ENDPOINT
        }
      : null;

  const localAuth: LocalAuthConfig = {
    enabled: boolEnv("LOCAL_AUTH_ENABLED", false),
    allowSignup: boolEnv("LOCAL_AUTH_ALLOW_SIGNUP", false),
    adminUser: process.env.LOCAL_AUTH_ADMIN_USER?.trim() || undefined,
    adminPassword: process.env.LOCAL_AUTH_ADMIN_PASSWORD || undefined,
    extraUsers: parseLocalAuthUsersEnv(process.env.LOCAL_AUTH_USERS)
  };

  const allowDevAuth = boolEnv("ALLOW_DEV_AUTH", oidc === null && !localAuth.enabled);
  const defaultDevUser = process.env.DEV_USER || "developer";

  const minMemoryMiB = intEnv("MIN_MEMORY_MIB", 128, 64, 512);
  const maxMemoryMiB = intEnv("MAX_MEMORY_MIB", 2048, minMemoryMiB, 4096);
  const defaultMemoryMiB = Math.min(maxMemoryMiB, Math.max(minMemoryMiB, intEnv("DEFAULT_MEMORY_MIB", 512, minMemoryMiB, maxMemoryMiB)));
  const hostCpus = Math.max(1, os.cpus().length);
  const maxCpusPerInstance = intEnv("MAX_CPUS_PER_INSTANCE", Math.min(4, hostCpus), 1, 8);
  const defaultCpus = Math.min(maxCpusPerInstance, Math.max(1, intEnv("DEFAULT_CPUS", Math.min(2, maxCpusPerInstance), 1, maxCpusPerInstance)));
  const minDiskGiB = 4;
  const maxDiskGiB = intEnv("MAX_DISK_GIB", 32, minDiskGiB, 256);
  const defaultDiskGiB = Math.min(maxDiskGiB, Math.max(minDiskGiB, intEnv("DEFAULT_DISK_GIB", 4, minDiskGiB, maxDiskGiB)));

  const cloudronAliasDomains = parseCloudronAliasDomains(
    process.env.CLOUDRON_ALIAS_DOMAINS || process.env.ALIAS_DOMAINS,
    primaryHostname
  );
  const cloudronProxyIps = Array.from(
    new Set(
      (process.env.CLOUDRON_PROXY_IP || process.env.TRUST_PROXY_IPS || "")
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && net.isIP(s) !== 0)
    )
  );

  const rawWildcardEnv = (process.env.PREVIEW_WILDCARD_DOMAIN || "").trim().toLowerCase();
  const wildcardExplicitlyDisabled = rawWildcardEnv === "off" || rawWildcardEnv === "none" || rawWildcardEnv === "false";
  let previewWildcardDomain = "";
  if (!wildcardExplicitlyDisabled) {
    if (rawWildcardEnv) {
      previewWildcardDomain = validateDomainBase(rawWildcardEnv.replace(/^\*\./, ""), 200);
    } else {
      const autoWildcard = cloudronAliasDomains.find((entry) => entry.startsWith("*."));
      if (autoWildcard) {
        previewWildcardDomain = autoWildcard.slice(2);
      }
    }
  }

  const allowedCustomDomains = (process.env.ALLOWED_CUSTOM_DOMAINS || "")
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase().replace(/\.+$/, ""))
    .filter((s) => {
      if (!s) return false;
      return s.startsWith("*.") ? Boolean(validateDomainBase(s.slice(2), 200)) : Boolean(validateDomainBase(s, 253));
    });

  return {
    port,
    host,
    appOrigin,
    dataDir,
    bundledDistroDir,
    distroCacheDir,
    webDistDir,
    sessionSecret: loadOrCreateSessionSecret(dataDir),
    oidc,
    localAuth,
    allowDevAuth,
    defaultDevUser,
    allowPrivateNetwork: boolEnv("ALLOW_PRIVATE_NETWORK", false),
    allowedPrivateHosts: parseAllowedPrivateHosts(process.env.ALLOWED_PRIVATE_HOSTS),
    ociTokenTrust: parseOciTokenTrust(process.env.OCI_TRUSTED_TOKEN_ORIGINS),
    mcpRegistrationEnabled: boolEnv("MCP_REGISTRATION_ENABLED", true),
    mcpAdminSubjects: (process.env.MCP_ADMIN_OIDC_SUBJECTS || "").split(",").map(s => s.trim()).filter(Boolean),
    maxInstancesPerUser: quotaEnv("MAX_INSTANCES_PER_USER", 12),
    maxRunningPerUser: quotaEnv("MAX_RUNNING_PER_USER", 3),
    defaultMemoryMiB,
    minMemoryMiB,
    maxMemoryMiB,
    defaultCpus,
    maxCpusPerInstance,
    minDiskGiB,
    defaultDiskGiB,
    maxDiskGiB,
    idleTimeoutMs: intEnv("IDLE_TIMEOUT_MINUTES", 30, 0, 1440) * 60_000,
    defaultAutoHibernate: boolEnv("DEFAULT_AUTO_HIBERNATE", false),
    wakeTimeoutMs: intEnv("WAKE_TIMEOUT_MS", 30_000, 5_000, 120_000),
    publicWakeRateLimitPerMin: intEnv("PUBLIC_WAKE_RATE_LIMIT", 10, 1, 120),
    maxUploadBytes: intEnv("MAX_UPLOAD_MB", 50, 1, 500) * 1024 * 1024,
    maxImportBytes: intEnv("MAX_IMPORT_MB", 500, 10, 2048) * 1024 * 1024,
    maxOciImportBytes: intEnv("MAX_OCI_IMPORT_MB", 1536, 64, 8192) * 1024 * 1024,
    maxSnapshotsPerInstance: quotaEnv("MAX_SNAPSHOTS_PER_INSTANCE", 8),
    maxTemplatesPerUser: quotaEnv("MAX_TEMPLATES_PER_USER", 16),
    blueprintBuildTimeoutMs: intEnv("BLUEPRINT_BUILD_TIMEOUT_MINUTES", 20, 1, 60) * 60_000,
    previewWildcardDomain,
    cloudronAliasDomains,
    cloudronProxyIps,
    allowedCustomDomains,
    maxDomainsPerUser: intEnv("MAX_DOMAINS_PER_USER", 5, 0, 50),
    allowPublicDomainRoutes: boolEnv("ALLOW_PUBLIC_DOMAIN_ROUTES", true),
    wispMaxStreams: intEnv("WISP_MAX_STREAMS", 256, 32, 1024)
  };
}
