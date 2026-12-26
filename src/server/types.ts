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

export interface ExecCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  truncated: boolean;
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

export interface InstanceMeta {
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
  browserGpu: boolean;
  browserAudio: boolean;
  browserCamera: boolean;
  browserSerial: boolean;
  browserUsb: boolean;
  browserBluetooth: boolean;
  memoryMiB: number;
  cpus: number;
  swapMode: SwapMode;
  legacySwapDefault?: boolean;
  diskSizeGiB: number;
  network: boolean;
  egressPolicy: InstanceEgressPolicy;
  sharedMount: SharedMountMode;
  allowGuestShare: boolean;
  keepAlive: boolean;
  autoStartOnBoot: boolean;
  autoHibernate: boolean;
  idleTimeoutMinutes: number | null;
  wakeOnRequest: boolean;
  startupCommand: string;
  tailscale: InstanceTailscaleConfig;
  netbird: InstanceNetBirdConfig;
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
  diskError?: string;
  meshHostname: string;
  diskUsageBytes: number;
  diskSizeBytes: number;
  workUsageBytes: number;
  secretCount: number;
  publicShareCount: number;
  domainRouteCount: number;
  snapshotCount: number;
  incompatibleSnapshotCount: number;
  needsMigration: boolean;
  hasCustomRootfs?: boolean;
  hibernatedAt?: string | null;
  hibernateSizeBytes?: number | null;
  hibernateCompatible?: boolean;
  hasTailscaleAuthKey: boolean;
  hasTailscaleState: boolean;
  tailscaleStatus?: InstanceTailscaleStatusView;
  hasNetBirdSetupKey: boolean;
  hasNetBirdState: boolean;
  netbirdStatus?: InstanceNetBirdStatusView;
  displayActive?: boolean;
  listeningPorts?: number[];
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

export interface TemplateMeta {
  id: string;
  ownerId: string;
  ownerName: string;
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

export interface TemplateView extends TemplateMeta {
  isOwner: boolean;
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

export type DesktopPointerSubAction = "move" | "click" | "double_click" | "doubleClick" | "down" | "up" | "drag";

export type DesktopAction =
  | {
      type: "pointer" | "click" | "double_click" | "move" | "down" | "up" | "drag";
      action?: DesktopPointerSubAction;
      x?: number;
      y?: number;
      toX?: number;
      toY?: number;
      button?: "left" | "right" | "middle" | number;
      clicks?: number;
      down?: boolean;
      unit?: "normalized" | "px";
    }
  | {
      type: "key";
      key?: string;
      code?: number | string;
      modifiers?: string[];
      action?: "press" | "down" | "up";
      down?: boolean;
    }
  | {
      type: "type" | "text";
      text: string;
    }
  | {
      type: "scroll";
      x?: number;
      y?: number;
      clicks?: number;
      deltaY?: number;
      direction?: "up" | "down";
      amount?: number;
      unit?: "normalized" | "px";
    }
  | {
      type: "wait";
      ms?: number;
      durationMs?: number;
    };

export interface GuestFileListEntry {
  path: string;
  kind: "file" | "dir";
  size: number;
  executable: boolean;
}

