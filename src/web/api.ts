export type DistroId = "alpine" | "debian" | "base";
export type ComputeMode = "server" | "browser";
export type DesktopSizePreset = "800x600" | "1024x640" | "1280x720";
export type DesktopBackend = "fbdev" | "wayland";
export type InstanceStatus =
  | "stopped"
  | "starting"
  | "running"
  | "stopping"
  | "hibernating"
  | "hibernated"
  | "waking"
  | "error";
export type TokenScope = "read" | "exec" | "full";
export type UserRole = "admin" | "user";

export interface AuthUser {
  id: string;
  username: string;
  name: string;
  email?: string;
  authMode: "oidc" | "local" | "dev" | "token";
  role?: UserRole;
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

export interface McpRegistrations {
  enabled: boolean;
  total: number;
  capacity: number;
  pendingCapacity: number;
  configured: boolean;
  pausedUntil: number | null;
  window: { accepted: number; limit: number; perSource: number; nextExpiry: number | null };
  rejected: { limited: number; capacity: number; paused: number };
  pending: { id: string; name: string; expiresAt: number; busy: boolean }[];
}

export interface AuthStatus {
  canManageMcpClients?: boolean;
  authenticated: boolean;
  user: AuthUser | null;
  oidcEnabled: boolean;
  localAuthEnabled?: boolean;
  localSignupEnabled?: boolean;
  needsLocalSetup?: boolean;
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
  minDiskGiB?: number;
  defaultDiskGiB?: number;
  maxDiskGiB?: number;
  idleTimeoutMinutes: number;
  defaultAutoHibernate?: boolean;
  wakeTimeoutMs?: number;
  localAuthEnabled?: boolean;
  maxSnapshotsPerInstance: number;
  maxTemplatesPerUser?: number;
  maxOciImportMiB?: number;
  maxDomainsPerUser?: number;
  previewWildcardDomain?: string;
  cloudronAliasDomains?: string[];
  allowedCustomDomains?: string[];
  allowPublicDomainRoutes?: boolean;
  wispMaxStreams?: number;
}

export type EgressPolicyMode = "allow-all" | "allowlist" | "denylist";

export interface InstanceEgressPolicy {
  mode: EgressPolicyMode;
  domains: string[];
}

export interface InstanceSnapshotSummary {
  id: string;
  name: string;
  createdAt: string;
  sizeBytes: number;
  ramSnapBytes: number;
  diskSnapBytes: number;
  unkernelVersion: string;
  compatible: boolean;
  distro: DistroId;
  cpus: number;
  memoryMiB: number;
  diskSizeGiB?: number;
  desktop: boolean;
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

export interface InstanceTailscaleConfig {
  enabled: boolean;
  hostname: string;
  controlURL: string;
  exitNode: string;
  acceptRoutes: boolean;
  ephemeral: boolean;
}

export interface InstanceTailscaleStatusView {
  state: string;
  name: string;
  addresses: string[];
  authURL?: string;
  peerCount: number;
  exitNode?: { selected: string; usable: boolean; reason?: string } | null;
  exitNodes?: Array<{ name: string; hostname: string; address: string; online: boolean | null }>;
  error?: string;
}

export interface InstanceNetBirdConfig {
  enabled: boolean;
  hostname: string;
  managementURL: string;
  forceRelay: boolean;
  disableDns: boolean;
  blockInbound: boolean;
}

export interface InstanceNetBirdStatusView {
  state: string;
  ip: string;
  fqdn: string;
  managementUrl?: string;
  managementConnected: boolean;
  signalConnected: boolean;
  peerCount: number;
  totalPeers: number;
  relaysAvailable: number;
  authURL?: string;
  error?: string;
}

export type SharedMountMode = "off" | "ro" | "rw";
export type SwapMode = "off" | "zram" | "zswap";

export interface UserNotification {
  id: number;
  instanceId: string;
  instanceName: string;
  message: string;
  kind: "info" | "success" | "error";
  createdAt: string;
}

export interface InstanceView {
  id: string;
  userId: string;
  name: string;
  distro: DistroId;
  templateId?: string;
  computeMode: ComputeMode;
  desktop: boolean;
  desktopSize: DesktopSizePreset;
  desktopBackend?: DesktopBackend;
  ociImage?: string;
  ociDigest?: string;
  ociPorts?: number[];
  customDistroFile?: string;
  hasCustomRootfs?: boolean;
  browserGpu: boolean;
  browserAudio: boolean;
  browserCamera: boolean;
  browserSerial: boolean;
  browserUsb: boolean;
  browserBluetooth: boolean;
  displayActive?: boolean;
  listeningPorts?: number[];
  memoryMiB: number;
  cpus: number;
  swapMode?: SwapMode;
  diskSizeGiB?: number;
  network: boolean;
  egressPolicy: InstanceEgressPolicy;
  sharedMount: SharedMountMode;
  allowGuestShare: boolean;
  keepAlive: boolean;
  autoHibernate?: boolean;
  idleTimeoutMinutes?: number;
  wakeOnRequest?: boolean;
  autoStartOnBoot: boolean;
  startupCommand: string;
  tailscale: InstanceTailscaleConfig;
  netbird: InstanceNetBirdConfig;
  meshHostname: string;
  hasTailscaleAuthKey: boolean;
  hasTailscaleState: boolean;
  tailscaleStatus?: InstanceTailscaleStatusView;
  hasNetBirdSetupKey: boolean;
  hasNetBirdState: boolean;
  netbirdStatus?: InstanceNetBirdStatusView;
  createdAt: string;
  updatedAt: string;
  lastStartedAt: string | null;
  status: InstanceStatus;
  hibernatedAt?: string;
  hibernateSizeBytes?: number;
  hibernateCompatible?: boolean;
  errorMessage?: string;
  diskError?: string;
  diskUsageBytes: number;
  diskSizeBytes?: number;
  workUsageBytes: number;
  secretCount: number;
  publicShareCount: number;
  domainRouteCount?: number;
  snapshotCount: number;
  incompatibleSnapshotCount?: number;
  needsMigration?: boolean;
  terminals: TerminalTabSummary[];
  stats?: InstanceStatsView;
}

export interface MigrateInstancesResult {
  migratedCount: number;
  swapEnabledCount: number;
  snapshotsRemoved: number;
  restartedCount: number;
  instances: InstanceView[];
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

export type DomainRouteAccess = "private" | "public";

export interface DomainRoute {
  id: string;
  hostname: string;
  userId: string;
  instanceId: string;
  port: number;
  access: DomainRouteAccess;
  preserveHost: boolean;
  label: string;
  createdAt: string;
  updatedAt: string;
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

export interface TemplateView {
  id: string;
  ownerId: string;
  ownerName: string;
  isOwner: boolean;
  name: string;
  description: string;
  shared: boolean;
  distro: DistroId;
  computeMode: ComputeMode;
  desktop: boolean;
  desktopSize: DesktopSizePreset;
  desktopBackend?: DesktopBackend;
  ociImage?: string;
  ociDigest?: string;
  ociPorts?: number[];
  customDistroFile?: string;
  browserGpu: boolean;
  browserAudio: boolean;
  browserCamera: boolean;
  browserSerial?: boolean;
  browserUsb?: boolean;
  browserBluetooth?: boolean;
  sharedMount?: SharedMountMode;
  allowGuestShare?: boolean;
  memoryMiB: number;
  cpus: number;
  swapMode?: SwapMode;
  diskSizeGiB?: number;
  network: boolean;
  egressPolicy: InstanceEgressPolicy;
  keepAlive: boolean;
  startupCommand: string;
  includeWork: boolean;
  recipe?: string;
  diskBytes: number;
  createdAt: string;
  updatedAt: string;
  builtAt?: string;
}

export interface TemplateBuildJob {
  id: string;
  ownerId: string;
  templateId?: string;
  name: string;
  distro: DistroId;
  status: "running" | "succeeded" | "failed";
  startedAt: string;
  finishedAt?: string;
  exitCode?: number | null;
  error?: string;
  log: string;
}

export interface WorkspaceImportJob {
  id: string;
  ownerId: string;
  repoUrl: string;
  branch?: string;
  name: string;
  status: "running" | "succeeded" | "failed";
  startedAt: string;
  finishedAt?: string;
  instanceId?: string;
  templateId?: string;
  distro?: DistroId;
  ociImage?: string;
  devcontainerPath?: string;
  forwardPorts: number[];
  vscodeExtensions: string[];
  error?: string;
  log: string;
}

export interface SshInfoResponse {
  instanceId: string;
  instanceName: string;
  port: number;
  username: string;
  sshdListening: boolean;
  hostAlias: string;
  cliInstallCommand: string;
  sshConfig: string;
  sshCommand: string;
  vscodeCommand: string;
  cursorCommand: string;
}

export interface SshSetupResponse {
  instanceId: string;
  instanceName: string;
  port: number;
  username: string;
  keysAdded: number;
  sshdRunning: boolean;
  persistedOnBoot: boolean;
  cliInstallCommand: string;
  sshConfig: string;
  sshCommand: string;
  vscodeCommand: string;
  cursorCommand: string;
}

export class WorkConflict extends Error {}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: "same-origin",
    cache: "no-store",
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
      throw new Error("Kernbox is temporarily unavailable. Retry when the server has restarted.");
    }
  }
  if (res.ok && !text && res.status !== 204) throw new Error("Empty response from Kernbox. Please retry.");
  if (!res.ok) {
    const msg = (data as { error?: string })?.error || `Request failed (${res.status})`;
    if (res.status === 409) throw new WorkConflict(msg);
    throw new Error(msg);
  }
  return data as T;
}

export const api = {
  pauseMcpRegistrations: (paused: boolean) =>
    requestJson<void>("/api/admin/mcp/registrations/pause", { method: "PUT", body: JSON.stringify({ paused }) }),
  mcpRegistrations: () => requestJson<McpRegistrations>("/api/admin/mcp/registrations"),
  removeMcpRegistration: (id: string) =>
    requestJson<void>(`/api/admin/mcp/registrations/${encodeURIComponent(id)}`, { method: "DELETE" }),
  authStatus: () => requestJson<AuthStatus>("/auth/status"),
  devLogin: (username: string) =>
    requestJson<{ user: AuthUser }>("/auth/dev-login", {
      method: "POST",
      body: JSON.stringify({ username })
    }),
  localSetup: (payload: { username: string; password: string; displayName?: string; email?: string }) =>
    requestJson<{ user: AuthUser }>("/auth/local/setup", {
      method: "POST",
      body: JSON.stringify(payload)
    }),
  localLogin: (username: string, password: string) =>
    requestJson<{ user: AuthUser }>("/auth/local/login", {
      method: "POST",
      body: JSON.stringify({ username, password })
    }),
  localRegister: (payload: { username: string; password: string; displayName?: string; email?: string }) =>
    requestJson<{ user: AuthUser }>("/auth/local/register", {
      method: "POST",
      body: JSON.stringify(payload)
    }),
  changePassword: (currentPassword: string, newPassword: string) =>
    requestJson<{ ok: boolean }>("/auth/local/password", {
      method: "POST",
      body: JSON.stringify({ currentPassword, newPassword })
    }),
  logout: () => requestJson<{ ok: boolean; logoutUrl: string | null }>("/auth/logout", { method: "POST" }),

  me: () =>
    requestJson<{ user: AuthUser; unkernelVersion?: string; wlandVersion?: string | null; limits: UserLimits }>(
      "/api/me"
    ),
  pollNotifications: (since = 0) =>
    requestJson<{ notifications: UserNotification[]; latestId: number }>(
      `/api/notifications?since=${encodeURIComponent(String(since))}`
    ),
  distros: () => requestJson<{ distros: DistroOption[] }>("/api/distros"),
  listTemplates: () => requestJson<{ templates: TemplateView[]; builds: TemplateBuildJob[] }>("/api/templates"),
  templateDiskUrl: (id: string) => `/api/templates/${encodeURIComponent(id)}/disk.kwsparse`,
  saveTemplateFromInstance: (payload: {
    instanceId: string;
    name: string;
    description?: string;
    shared?: boolean;
    includeWork?: boolean;
    recipe?: string;
  }) =>
    requestJson<{ template: TemplateView }>("/api/templates/from-instance", {
      method: "POST",
      body: JSON.stringify(payload)
    }),
  buildTemplate: (payload: {
    name: string;
    description?: string;
    shared?: boolean;
    distro: DistroId;
    recipe: string;
    startupCommand?: string;
    memoryMiB?: number;
    cpus?: number;
    diskSizeGiB?: number;
    desktop?: boolean;
    desktopSize?: DesktopSizePreset;
    desktopBackend?: DesktopBackend;
    keepAlive?: boolean;
    egressPolicy?: Partial<InstanceEgressPolicy>;
  }) =>
    requestJson<{ job: TemplateBuildJob }>("/api/templates/build", {
      method: "POST",
      body: JSON.stringify(payload)
    }),
  importOciTemplate: (payload: {
    image: string;
    name?: string;
    description?: string;
    shared?: boolean;
    startupCommand?: string;
    memoryMiB?: number;
    cpus?: number;
    diskSizeGiB?: number;
    username?: string;
    password?: string;
  }) =>
    requestJson<{ job: TemplateBuildJob }>("/api/templates/import-oci", {
      method: "POST",
      body: JSON.stringify(payload)
    }),
  getTemplateBuild: (jobId: string) =>
    requestJson<{ job: TemplateBuildJob }>(`/api/templates/builds/${encodeURIComponent(jobId)}`),
  rebuildTemplate: (
    id: string,
    patch?: {
      name?: string;
      description?: string;
      shared?: boolean;
      recipe?: string;
      startupCommand?: string;
      memoryMiB?: number;
      cpus?: number;
      diskSizeGiB?: number;
      desktop?: boolean;
      desktopBackend?: DesktopBackend;
      keepAlive?: boolean;
    }
  ) =>
    requestJson<{ job: TemplateBuildJob }>(`/api/templates/${encodeURIComponent(id)}/rebuild`, {
      method: "POST",
      body: JSON.stringify(patch ?? {})
    }),
  updateTemplate: (
    id: string,
    patch: {
      name?: string;
      description?: string;
      shared?: boolean;
      startupCommand?: string;
      recipe?: string | null;
      memoryMiB?: number;
      cpus?: number;
      keepAlive?: boolean;
    }
  ) =>
    requestJson<{ template: TemplateView }>(`/api/templates/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch)
    }),
  deleteTemplate: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/templates/${encodeURIComponent(id)}`, { method: "DELETE" }),

  importGitWorkspace: (payload: {
    repoUrl: string;
    branch?: string;
    token?: string;
    name?: string;
    distro?: DistroId;
    useDevcontainerImage?: boolean;
    runPostCreate?: boolean;
    memoryMiB?: number;
    cpus?: number;
    diskSizeGiB?: number;
    autoHibernate?: boolean;
    autoStart?: boolean;
  }) =>
    requestJson<{ job: WorkspaceImportJob }>("/api/workspaces/import-git", {
      method: "POST",
      body: JSON.stringify(payload)
    }),
  listWorkspaceImports: () => requestJson<{ jobs: WorkspaceImportJob[] }>("/api/workspaces/imports"),
  getWorkspaceImport: (jobId: string) =>
    requestJson<{ job: WorkspaceImportJob }>(`/api/workspaces/imports/${encodeURIComponent(jobId)}`),

  listInstances: () => requestJson<{ instances: InstanceView[] }>("/api/instances"),
  migrateInstances: (opts?: {
    enableZram?: boolean;
    cleanIncompatibleSnapshots?: boolean;
    restartRunning?: boolean;
  }) =>
    requestJson<MigrateInstancesResult>("/api/instances/migrate", {
      method: "POST",
      body: JSON.stringify(opts ?? {})
    }),
  migrateInstance: (
    id: string,
    opts?: {
      enableZram?: boolean;
      cleanIncompatibleSnapshots?: boolean;
      restartRunning?: boolean;
    }
  ) =>
    requestJson<MigrateInstancesResult>(`/api/instances/${encodeURIComponent(id)}/migrate`, {
      method: "POST",
      body: JSON.stringify(opts ?? {})
    }),
  listPorts: (id: string, fresh = false) =>
    requestJson<{ ports: number[] }>(
      `/api/instances/${encodeURIComponent(id)}/ports${fresh ? "?fresh=1" : ""}`
    ),
  getSshInfo: (id: string, opts?: { port?: number; username?: "user" | "root" }) => {
    const qs = new URLSearchParams();
    if (opts?.port) qs.set("port", String(opts.port));
    if (opts?.username) qs.set("username", opts.username);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<SshInfoResponse>(`/api/instances/${encodeURIComponent(id)}/ssh/info${suffix}`);
  },
  setupInstanceSsh: (
    id: string,
    payload: {
      publicKeys: string[];
      port?: number;
      username?: "user" | "root";
      allowRoot?: boolean;
      installVsCodeDeps?: boolean;
      persistOnBoot?: boolean;
      autoStart?: boolean;
    }
  ) =>
    requestJson<SshSetupResponse>(`/api/instances/${encodeURIComponent(id)}/ssh/setup`, {
      method: "POST",
      body: JSON.stringify(payload)
    }),
  createInstance: (payload: {
    name: string;
    distro: DistroId;
    templateId?: string;
    includeTemplateWork?: boolean;
    computeMode?: ComputeMode;
    desktop?: boolean;
    desktopSize?: DesktopSizePreset;
    desktopBackend?: DesktopBackend;
    browserGpu?: boolean;
    browserAudio?: boolean;
    browserCamera?: boolean;
    browserSerial?: boolean;
    browserUsb?: boolean;
    browserBluetooth?: boolean;
    memoryMiB: number;
    cpus: number;
    swapMode?: SwapMode;
    diskSizeGiB?: number;
    network: boolean;
    egressPolicy?: Partial<InstanceEgressPolicy>;
    sharedMount?: SharedMountMode;
    allowGuestShare?: boolean;
    keepAlive?: boolean;
    autoHibernate?: boolean;
    idleTimeoutMinutes?: number;
    wakeOnRequest?: boolean;
    autoStartOnBoot?: boolean;
    startupCommand?: string;
    autoStart: boolean;
  }) =>
    requestJson<{ instance: InstanceView; startError?: string }>("/api/instances", {
      method: "POST",
      body: JSON.stringify(payload)
    }),
  resizeInstanceDisk: (id: string, diskSizeGiB: number, clearSnapshots = false) =>
    requestJson<{
      instance: InstanceView;
      previousDiskSizeGiB: number;
      diskSizeGiB: number;
      snapshotsCleared: number;
      snapshotWarning?: string;
    }>(`/api/instances/${encodeURIComponent(id)}/resize-disk`, {
      method: "POST",
      body: JSON.stringify({ diskSizeGiB, clearSnapshots })
    }),
  updateInstance: (
    id: string,
    patch: {
      name?: string;
      computeMode?: ComputeMode;
      desktop?: boolean;
      desktopSize?: DesktopSizePreset;
      desktopBackend?: DesktopBackend;
      browserGpu?: boolean;
      browserAudio?: boolean;
      browserCamera?: boolean;
      browserSerial?: boolean;
      browserUsb?: boolean;
      browserBluetooth?: boolean;
      memoryMiB?: number;
      cpus?: number;
      swapMode?: SwapMode;
      network?: boolean;
      egressPolicy?: Partial<InstanceEgressPolicy>;
      sharedMount?: SharedMountMode;
      allowGuestShare?: boolean;
      keepAlive?: boolean;
      autoHibernate?: boolean;
      idleTimeoutMinutes?: number | null;
      wakeOnRequest?: boolean;
      autoStartOnBoot?: boolean;
      startupCommand?: string;
      tailscale?: Partial<InstanceTailscaleConfig>;
      tailscaleAuthKey?: string;
      clearTailscaleAuthKey?: boolean;
      netbird?: Partial<InstanceNetBirdConfig>;
      netbirdSetupKey?: string;
      clearNetBirdSetupKey?: boolean;
    }
  ) =>
    requestJson<{ instance: InstanceView }>(`/api/instances/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch)
    }),
  listSnapshots: (id: string) =>
    requestJson<{ snapshots: InstanceSnapshotSummary[] }>(`/api/instances/${encodeURIComponent(id)}/snapshots`),
  createSnapshot: (id: string, payload?: { name?: string; stopAfter?: boolean }) =>
    requestJson<{ snapshot: InstanceSnapshotSummary }>(`/api/instances/${encodeURIComponent(id)}/snapshots`, {
      method: "POST",
      body: JSON.stringify(payload ?? {})
    }),
  restoreSnapshot: (id: string, snapId: string) =>
    requestJson<{ instance: InstanceView }>(
      `/api/instances/${encodeURIComponent(id)}/snapshots/${encodeURIComponent(snapId)}/restore`,
      { method: "POST" }
    ),
  deleteSnapshot: (id: string, snapId: string) =>
    requestJson<{ ok: boolean }>(
      `/api/instances/${encodeURIComponent(id)}/snapshots/${encodeURIComponent(snapId)}`,
      { method: "DELETE" }
    ),
  resetTailscaleIdentity: (id: string) =>
    requestJson<{ instance: InstanceView }>(`/api/instances/${encodeURIComponent(id)}/tailscale/reset`, {
      method: "POST"
    }),
  resetNetBirdIdentity: (id: string) =>
    requestJson<{ instance: InstanceView }>(`/api/instances/${encodeURIComponent(id)}/netbird/reset`, {
      method: "POST"
    }),
  deleteInstance: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/instances/${encodeURIComponent(id)}`, { method: "DELETE" }),
  startInstance: (id: string, opts?: { cold?: boolean }) =>
    requestJson<{ instance: InstanceView }>(`/api/instances/${encodeURIComponent(id)}/start`, {
      method: "POST",
      body: JSON.stringify(opts ?? {})
    }),
  hibernateInstance: (id: string) =>
    requestJson<{ instance: InstanceView }>(`/api/instances/${encodeURIComponent(id)}/hibernate`, { method: "POST" }),
  wakeInstance: (id: string, opts?: { waitForPort?: number }) =>
    requestJson<{ instance: InstanceView }>(`/api/instances/${encodeURIComponent(id)}/wake`, {
      method: "POST",
      body: JSON.stringify(opts ?? {})
    }),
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
  importInstance: async (
    file: File,
    customName?: string,
    onProgress?: (sentBytes: number, totalBytes: number) => void
  ): Promise<{ instance: InstanceView }> => {
    const cleanName = customName?.trim() || undefined;
    const { uploadId, chunkSize } = await requestJson<{ uploadId: string; chunkSize: number }>("/api/instances/import/init", {
      method: "POST",
      body: JSON.stringify({ totalSize: file.size, name: cleanName })
    });
    const step = Math.max(256 * 1024, chunkSize || 4 * 1024 * 1024);
    try {
      let offset = 0;
      while (offset < file.size) {
        const end = Math.min(file.size, offset + step);
        const slice = file.slice(offset, end);
        const res = await fetch(`/api/instances/import/${encodeURIComponent(uploadId)}/chunk?offset=${offset}`, {
          method: "PUT",
          credentials: "same-origin",
          headers: { "content-type": "application/octet-stream" },
          body: slice
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          let msg = `Chunk upload failed (${res.status})`;
          try {
            const parsed = JSON.parse(text) as { error?: string };
            if (parsed.error) msg = parsed.error;
          } catch {
            // ignore non-json proxy error
          }
          throw new Error(msg);
        }
        offset = end;
        onProgress?.(offset, file.size);
      }
      return await requestJson<{ instance: InstanceView }>(`/api/instances/import/${encodeURIComponent(uploadId)}/complete`, {
        method: "POST",
        body: JSON.stringify({ name: cleanName })
      });
    } catch (err) {
      void fetch(`/api/instances/import/${encodeURIComponent(uploadId)}`, {
        method: "DELETE",
        credentials: "same-origin"
      }).catch(() => {});
      throw err;
    }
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
  listDomains: () =>
    requestJson<{
      domains: DomainRoute[];
      previewWildcardDomain: string;
      cloudronAliasDomains: string[];
      allowedCustomDomains: string[];
      allowPublicDomainRoutes: boolean;
      maxDomainsPerUser: number;
    }>("/api/domains"),
  listInstanceDomains: (id: string) =>
    requestJson<{ domains: DomainRoute[] }>(`/api/instances/${encodeURIComponent(id)}/domains`),
  createDomain: (
    id: string,
    payload: {
      hostname: string;
      port: number;
      access?: DomainRouteAccess;
      preserveHost?: boolean;
      label?: string;
    }
  ) =>
    requestJson<{ domain: DomainRoute }>(`/api/instances/${encodeURIComponent(id)}/domains`, {
      method: "POST",
      body: JSON.stringify(payload)
    }),
  updateDomain: (
    id: string,
    routeId: string,
    payload: {
      port?: number;
      access?: DomainRouteAccess;
      preserveHost?: boolean;
      label?: string;
    }
  ) =>
    requestJson<{ domain: DomainRoute }>(
      `/api/instances/${encodeURIComponent(id)}/domains/${encodeURIComponent(routeId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(payload)
      }
    ),
  deleteDomain: (id: string, routeId: string) =>
    requestJson<{ ok: boolean }>(
      `/api/instances/${encodeURIComponent(id)}/domains/${encodeURIComponent(routeId)}`,
      { method: "DELETE" }
    ),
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
  readFileContent: (id: string, relPath: string) =>
    requestJson<{ path: string; content: string; revision: string; size: number; modifiedAt: string }>(
      `/api/instances/${encodeURIComponent(id)}/files/content?path=${encodeURIComponent(relPath)}`
    ),
  writeFileContent: (id: string, relPath: string, content: string, revision?: string) =>
    requestJson<{ ok: boolean; path: string; size: number; revision: string; modifiedAt: string }>(
      `/api/instances/${encodeURIComponent(id)}/files/content`,
      {
        method: "PUT",
        headers: revision ? { "X-Work-Revision": revision } : {},
        body: JSON.stringify({ path: relPath, content })
      }
    ),
  mkdir: (id: string, relPath: string) =>
    requestJson<{ ok: boolean }>(`/api/instances/${encodeURIComponent(id)}/files/mkdir`, {
      method: "POST",
      body: JSON.stringify({ path: relPath })
    }),
  uploadFile: async (id: string, relPath: string, file: Blob, revision?: string) => {
    const res = await fetch(
      `/api/instances/${encodeURIComponent(id)}/files/upload?path=${encodeURIComponent(relPath)}`,
      {
        method: "PUT",
        credentials: "same-origin",
        headers: { "content-type": "application/octet-stream", ...(revision ? { "X-Work-Revision": revision } : {}) },
        body: file
      }
    );
    if (res.ok && !res.headers.get("content-type")?.includes("application/json"))
      throw new Error("Upload not confirmed. Retry after the server restarts.");
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      if (res.status === 409) throw new WorkConflict("File changed on the server");
      throw new Error((data as { error?: string }).error || `Upload failed (${res.status})`);
    }
  },
  deleteFile: (id: string, relPath: string, revision?: string) =>
    requestJson<{ ok: boolean }>(
      `/api/instances/${encodeURIComponent(id)}/files?path=${encodeURIComponent(relPath)}`,
      { method: "DELETE", headers: revision ? { "X-Work-Revision": revision } : {} }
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
