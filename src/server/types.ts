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

export interface ExecCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  truncated: boolean;
}

export interface InstanceMeta {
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

export interface InstanceView extends InstanceMeta {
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
