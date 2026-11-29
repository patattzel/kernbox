export type DistroId = "alpine" | "debian" | "base";
export type InstanceStatus = "stopped" | "starting" | "running" | "stopping" | "error";
export type TokenScope = "read" | "exec" | "full";

export interface AuthUser {
  id: string;
  username: string;
  name: string;
  email?: string;
  authMode: "oidc" | "dev" | "token";
}

export interface ApiTokenSummary {
  id: string;
  name: string;
  prefix: string;
  scope: TokenScope;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
}

export interface AuthStatus {
  authenticated: boolean;
  user: AuthUser | null;
  oidcEnabled: boolean;
  devAuthEnabled: boolean;
  providerName: string;
  defaultDevUser?: string;
}

export interface UserLimits {
  maxInstancesPerUser: number;
  maxRunningPerUser: number;
  minMemoryMiB: number;
  maxMemoryMiB: number;
  defaultMemoryMiB: number;
  defaultCpus: number;
  maxCpusPerInstance: number;
  idleTimeoutMinutes: number;
}

export interface TerminalTabSummary {
  id: string;
  title: string;
  createdAt: string;
  clients: number;
}

export interface InstanceStatsView {
  uptimeMs: number;
  memoryMiB: number;
  cpus: number;
  transport: string;
  netRxBytes: number;
  netTxBytes: number;
  diskReads: number;
  diskWrites: number;
  jitCompiled: number;
}

export interface InstanceView {
  id: string;
  userId: string;
  name: string;
  distro: DistroId;
  memoryMiB: number;
  cpus: number;
  network: boolean;
  keepAlive: boolean;
  autoStartOnBoot: boolean;
  startupCommand: string;
  createdAt: string;
  updatedAt: string;
  lastStartedAt: string | null;
  status: InstanceStatus;
  errorMessage?: string;
  diskUsageBytes: number;
  workUsageBytes: number;
  secretCount: number;
  publicShareCount: number;
  terminals: TerminalTabSummary[];
  stats?: InstanceStatsView;
}

export interface PublicShare {
  token: string;
  userId: string;
  instanceId: string;
  port: number;
  label: string;
  createdAt: string;
  expiresAt: string | null;
}

export interface SecretSummary {
  name: string;
  scope: "user" | "instance";
  valueLength: number;
  createdAt: string;
  updatedAt: string;
}

export interface EffectiveSecretSummary extends SecretSummary {
  source: "inherited" | "instance" | "override";
}

export interface DistroOption {
  id: DistroId;
  label: string;
  description: string;
  shell: string;
  packageManager: string;
  cached: boolean;
  downloading: boolean;
  downloadProgress?: number;
}

export interface WorkFileEntry {
  name: string;
  path: string;
  type: "file" | "directory" | "symlink";
  size: number;
  modifiedAt: string;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: "same-origin",
    ...init,
    headers: {
      ...(init?.body && typeof init.body === "string" ? { "content-type": "application/json" } : {}),
      ...(init?.headers ?? {})
    }
  });
  const text = await res.text();
  let data: unknown = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }
  if (!res.ok) {
    const msg = (data as { error?: string })?.error || `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return data as T;
}

export const api = {
  authStatus: () => requestJson<AuthStatus>("/auth/status"),
  devLogin: (username: string) =>
    requestJson<{ user: AuthUser }>("/auth/dev-login", {
      method: "POST",
      body: JSON.stringify({ username })
    }),
  logout: () => requestJson<{ ok: boolean; logoutUrl: string | null }>("/auth/logout", { method: "POST" }),

  me: () => requestJson<{ user: AuthUser; limits: UserLimits }>("/api/me"),
  distros: () => requestJson<{ distros: DistroOption[] }>("/api/distros"),
  listInstances: () => requestJson<{ instances: InstanceView[] }>("/api/instances"),
  createInstance: (payload: {
    name: string;
    distro: DistroId;
    memoryMiB: number;
    cpus: number;
    network: boolean;
    keepAlive?: boolean;
    autoStartOnBoot?: boolean;
    startupCommand?: string;
    autoStart: boolean;
  }) =>
    requestJson<{ instance: InstanceView }>("/api/instances", {
      method: "POST",
      body: JSON.stringify(payload)
    }),
  updateInstance: (
    id: string,
    patch: {
      name?: string;
      memoryMiB?: number;
      cpus?: number;
      network?: boolean;
      keepAlive?: boolean;
      autoStartOnBoot?: boolean;
      startupCommand?: string;
    }
  ) =>
    requestJson<{ instance: InstanceView }>(`/api/instances/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch)
    }),
  deleteInstance: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/instances/${encodeURIComponent(id)}`, { method: "DELETE" }),
  startInstance: (id: string) =>
    requestJson<{ instance: InstanceView }>(`/api/instances/${encodeURIComponent(id)}/start`, { method: "POST" }),
  stopInstance: (id: string) =>
    requestJson<{ instance: InstanceView }>(`/api/instances/${encodeURIComponent(id)}/stop`, { method: "POST" }),
  restartInstance: (id: string) =>
    requestJson<{ instance: InstanceView }>(`/api/instances/${encodeURIComponent(id)}/restart`, { method: "POST" }),
  cloneInstance: (id: string, name?: string) =>
    requestJson<{ instance: InstanceView }>(`/api/instances/${encodeURIComponent(id)}/clone`, {
      method: "POST",
      body: JSON.stringify({ name })
    }),
  resetInstance: (id: string, keepWork: boolean) =>
    requestJson<{ instance: InstanceView }>(`/api/instances/${encodeURIComponent(id)}/reset`, {
      method: "POST",
      body: JSON.stringify({ keepWork })
    }),
  exportInstanceUrl: (id: string) => `/api/instances/${encodeURIComponent(id)}/export`,
  importInstance: async (file: File, customName?: string): Promise<{ instance: InstanceView }> => {
    const qs = customName?.trim() ? `?name=${encodeURIComponent(customName.trim())}` : "";
    const res = await fetch(`/api/instances/import${qs}`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/gzip" },
      body: file
    });
    const text = await res.text();
    let data: unknown = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { error: text };
    }
    if (!res.ok) {
      throw new Error((data as { error?: string })?.error || `Import failed (${res.status})`);
    }
    return data as { instance: InstanceView };
  },
  listShares: (id: string) =>
    requestJson<{ shares: PublicShare[] }>(`/api/instances/${encodeURIComponent(id)}/shares`),
  createShare: (id: string, payload: { port: number; label?: string; ttlHours?: number | null }) =>
    requestJson<{ share: PublicShare }>(`/api/instances/${encodeURIComponent(id)}/shares`, {
      method: "POST",
      body: JSON.stringify(payload)
    }),
  revokeShare: (id: string, token: string) =>
    requestJson<{ ok: boolean }>(`/api/instances/${encodeURIComponent(id)}/shares/${encodeURIComponent(token)}`, {
      method: "DELETE"
    }),
  spawnTerminal: (id: string, cols: number, rows: number) =>
    requestJson<{ terminal: TerminalTabSummary }>(`/api/instances/${encodeURIComponent(id)}/terminals`, {
      method: "POST",
      body: JSON.stringify({ cols, rows })
    }),
  closeTerminal: (id: string, tabId: string) =>
    requestJson<{ ok: boolean }>(
      `/api/instances/${encodeURIComponent(id)}/terminals/${encodeURIComponent(tabId)}`,
      { method: "DELETE" }
    ),

  listFiles: (id: string, relPath = "") =>
    requestJson<{ path: string; files: WorkFileEntry[] }>(
      `/api/instances/${encodeURIComponent(id)}/files?path=${encodeURIComponent(relPath)}`
    ),
  mkdir: (id: string, relPath: string) =>
    requestJson<{ ok: boolean }>(`/api/instances/${encodeURIComponent(id)}/files/mkdir`, {
      method: "POST",
      body: JSON.stringify({ path: relPath })
    }),
  uploadFile: async (id: string, relPath: string, file: Blob) => {
    const res = await fetch(
      `/api/instances/${encodeURIComponent(id)}/files/upload?path=${encodeURIComponent(relPath)}`,
      {
        method: "PUT",
        credentials: "same-origin",
        headers: { "content-type": "application/octet-stream" },
        body: file
      }
    );
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error((data as { error?: string }).error || `Upload failed (${res.status})`);
    }
  },
  deleteFile: (id: string, relPath: string) =>
    requestJson<{ ok: boolean }>(
      `/api/instances/${encodeURIComponent(id)}/files?path=${encodeURIComponent(relPath)}`,
      { method: "DELETE" }
    ),
  downloadUrl: (id: string, relPath: string) =>
    `/api/instances/${encodeURIComponent(id)}/files/download?path=${encodeURIComponent(relPath)}`,

  listUserSecrets: () => requestJson<{ secrets: SecretSummary[] }>("/api/secrets"),
  setUserSecret: (name: string, value: string) =>
    requestJson<{ secret: SecretSummary }>(`/api/secrets/${encodeURIComponent(name)}`, {
      method: "PUT",
      body: JSON.stringify({ value })
    }),
  deleteUserSecret: (name: string) =>
    requestJson<{ ok: boolean }>(`/api/secrets/${encodeURIComponent(name)}`, { method: "DELETE" }),

  listInstanceSecrets: (id: string) =>
    requestJson<{ secrets: EffectiveSecretSummary[] }>(`/api/instances/${encodeURIComponent(id)}/secrets`),
  setInstanceSecret: (id: string, name: string, value: string) =>
    requestJson<{ secret: SecretSummary }>(
      `/api/instances/${encodeURIComponent(id)}/secrets/${encodeURIComponent(name)}`,
      {
        method: "PUT",
        body: JSON.stringify({ value })
      }
    ),
  deleteInstanceSecret: (id: string, name: string) =>
    requestJson<{ ok: boolean }>(
      `/api/instances/${encodeURIComponent(id)}/secrets/${encodeURIComponent(name)}`,
      { method: "DELETE" }
    ),

  listTokens: () => requestJson<{ tokens: ApiTokenSummary[] }>("/api/tokens"),
  createToken: (payload: { name: string; scope: TokenScope; ttlDays?: number | null }) =>
    requestJson<{ token: string; summary: ApiTokenSummary }>("/api/tokens", {
      method: "POST",
      body: JSON.stringify(payload)
    }),
  revokeToken: (tokenId: string) =>
    requestJson<{ ok: boolean }>(`/api/tokens/${encodeURIComponent(tokenId)}`, { method: "DELETE" })
};
