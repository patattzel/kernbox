import type { VmManager } from "./vm-manager.js";

const VALID_SSH_KEY_TYPES = new Set([
  "ssh-ed25519",
  "ssh-rsa",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "sk-ssh-ed25519@openssh.com",
  "sk-ecdsa-sha2-nistp256@openssh.com"
]);

const BASE64_RE = /^[A-Za-z0-9+/]+=*$/;
const MAX_SSH_KEY_LENGTH = 8192;
const MAX_SSH_KEYS_PER_CALL = 16;

export interface SshSetupOptions {
  publicKeys: string[];
  port?: number;
  username?: "user" | "root";
  allowRoot?: boolean;
  installVsCodeDeps?: boolean;
  persistOnBoot?: boolean;
  autoStart?: boolean;
}

export interface SshSetupResult {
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

/**
 * Validates and normalizes a single OpenSSH authorized_keys line.
 * Rejects control characters, newlines, and key-option injections so keys can never escape authorized_keys.
 */
export function sanitizeSshPublicKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("SSH public key cannot be empty");
  }
  if (trimmed.length > MAX_SSH_KEY_LENGTH) {
    throw new Error(`SSH public key exceeds maximum length (${MAX_SSH_KEY_LENGTH} chars)`);
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw new Error("SSH public key must be a single line");
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length < 2) {
    throw new Error("Invalid SSH public key format (expected '<type> <base64> [comment]')");
  }
  const [keyType, keyData, ...commentParts] = parts;
  if (!VALID_SSH_KEY_TYPES.has(keyType)) {
    throw new Error(`Unsupported SSH key type '${keyType}'. Supported: ${[...VALID_SSH_KEY_TYPES].join(", ")}`);
  }
  if (keyData.length < 32 || !BASE64_RE.test(keyData)) {
    throw new Error("Invalid base64 key payload in SSH public key");
  }
  const cleanComment = commentParts
    .join(" ")
    .replace(/[^\x20-\x7e]/g, "")
    .slice(0, 128)
    .trim();
  return cleanComment ? `${keyType} ${keyData} ${cleanComment}` : `${keyType} ${keyData}`;
}

export function parseSshPublicKeys(input: string | string[]): string[] {
  const rawLines = Array.isArray(input) ? input.flatMap((s) => String(s).split(/\r?\n/)) : String(input).split(/\r?\n/);
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const line of rawLines) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const valid = sanitizeSshPublicKey(t);
    if (!seen.has(valid)) {
      seen.add(valid);
      cleaned.push(valid);
    }
    if (cleaned.length > MAX_SSH_KEYS_PER_CALL) {
      throw new Error(`Too many SSH keys in a single request (max ${MAX_SSH_KEYS_PER_CALL})`);
    }
  }
  return cleaned;
}

export function sanitizeSshPort(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return 22;
  const n = typeof raw === "number" ? raw : Number.parseInt(String(raw), 10);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error("SSH port must be an integer between 1 and 65535");
  }
  return n;
}

export function buildSshConnectionGuide(opts: {
  appOrigin: string;
  instanceName: string;
  instanceId: string;
  port: number;
  username: string;
}): {
  hostAlias: string;
  cliDownloadUrl: string;
  cliInstallCommand: string;
  sshConfig: string;
  sshCommand: string;
  vscodeCommand: string;
  cursorCommand: string;
} {
  const origin = opts.appOrigin.replace(/\/+$/, "");
  const slug =
    opts.instanceName
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "") || opts.instanceId;
  const hostAlias = `kernbox-${slug}`;
  const cliDownloadUrl = `${origin}/cli/kernbox-ssh`;
  const cliInstallCommand = `mkdir -p ~/.local/bin && curl -fsSL ${cliDownloadUrl} -o ~/.local/bin/kernbox-ssh && chmod +x ~/.local/bin/kernbox-ssh`;
  const portFlag = opts.port !== 22 ? ` --port ${opts.port}` : "";
  const sshConfig = [
    `Host ${hostAlias}`,
    `  User ${opts.username}`,
    `  ProxyCommand ~/.local/bin/kernbox-ssh proxy --url ${origin} --token-file ~/.kernbox-token --auto-start${portFlag} ${opts.instanceId}`,
    `  StrictHostKeyChecking accept-new`,
    `  ServerAliveInterval 30`,
    `  ServerAliveCountMax 4`
  ].join("\n");

  return {
    hostAlias,
    cliDownloadUrl,
    cliInstallCommand,
    sshConfig,
    sshCommand: `ssh ${hostAlias}`,
    vscodeCommand: `code --remote ssh-remote+${hostAlias} /work`,
    cursorCommand: `cursor --remote ssh-remote+${hostAlias} /work`
  };
}

/**
 * Installs & configures loopback-only OpenSSH server inside a Server-Compute VM,
 * authorizes the provided SSH public keys (passed safely via base64/stdin), starts `sshd`,
 * and optionally wires `/usr/local/bin/kernbox-sshd-ensure` into the instance's startupCommand.
 */
export async function setupInstanceSsh(
  vmManager: VmManager,
  userId: string,
  instanceId: string,
  appOrigin: string,
  opts: SshSetupOptions
): Promise<SshSetupResult> {
  const keys = parseSshPublicKeys(opts.publicKeys);
  if (keys.length === 0) {
    throw new Error("At least one valid SSH public key (e.g. ssh-ed25519 ...) is required");
  }
  const port = sanitizeSshPort(opts.port);
  const username: "user" | "root" = opts.username === "root" ? "root" : "user";
  const allowRoot = opts.allowRoot === true || username === "root";
  const installVsCodeDeps = opts.installVsCodeDeps !== false;
  const persistOnBoot = opts.persistOnBoot !== false;

  const view = await vmManager.getView(userId, instanceId);
  if (!view) throw new Error("Instance not found");
  if (view.computeMode === "browser") {
    throw new Error("SSH-over-WebSocket is only supported on Server-Compute instances.");
  }

  // Ensure the VM is running (wakes hibernated or boots stopped if autoStart !== false)
  if (view.status !== "running") {
    if (opts.autoStart === false) {
      throw new Error("Instance must be running to configure SSH (or pass autoStart: true)");
    }
    await vmManager.ensureRunning(userId, instanceId, { allowColdBoot: true });
  }

  const keysPayload = `${keys.join("\n")}\n`;
  const keysB64 = Buffer.from(keysPayload, "utf8").toString("base64");

  const setupScript = [
    "set -e",
    `SSH_PORT=${port}`,
    `ALLOW_ROOT=${allowRoot ? "1" : "0"}`,
    `INSTALL_VSCODE_DEPS=${installVsCodeDeps ? "1" : "0"}`,
    // Install OpenSSH server + SFTP (+ VS Code Remote-SSH essentials) if sshd missing
    'if ! command -v sshd >/dev/null 2>&1; then',
    '  if command -v apk >/dev/null 2>&1; then',
    '    PKGS="openssh-server openssh-sftp-server"',
    '    [ "$INSTALL_VSCODE_DEPS" = "1" ] && PKGS="$PKGS bash curl tar gzip libstdc++"',
    '    apk add --no-cache $PKGS >/dev/null',
    '  elif command -v apt-get >/dev/null 2>&1; then',
    '    export DEBIAN_FRONTEND=noninteractive',
    '    apt-get update -qq',
    '    PKGS="openssh-server"',
    '    [ "$INSTALL_VSCODE_DEPS" = "1" ] && PKGS="$PKGS curl tar gzip ca-certificates"',
    '    apt-get install -y -qq --no-install-recommends $PKGS >/dev/null',
    '  else',
    '    echo "No supported package manager (apk/apt-get) found to install openssh-server" >&2',
    '    exit 1',
    '  fi',
    'fi',
    // Prepare sshd runtime dirs & persistent host keys
    'mkdir -p /run/sshd /var/run/sshd /etc/ssh /etc/ssh/sshd_config.d',
    'chmod 755 /run/sshd /var/run/sshd',
    'ssh-keygen -A >/dev/null 2>&1 || true',
    // Write loopback-only hardened sshd config
    'cat > /etc/ssh/sshd_config.d/99-kernbox.conf <<EOF',
    'ListenAddress 127.0.0.1',
    `Port ${port}`,
    'PubkeyAuthentication yes',
    'PasswordAuthentication no',
    'KbdInteractiveAuthentication no',
    'AllowTcpForwarding yes',
    'GatewayPorts no',
    `PermitRootLogin ${allowRoot ? "prohibit-password" : "no"}`,
    'Subsystem sftp internal-sftp',
    'EOF',
    // Ensure main sshd_config includes sshd_config.d if not already present
    'if [ -f /etc/ssh/sshd_config ] && ! grep -q "Include /etc/ssh/sshd_config.d/" /etc/ssh/sshd_config 2>/dev/null; then',
    '  printf "\\nInclude /etc/ssh/sshd_config.d/*.conf\\n" >> /etc/ssh/sshd_config',
    'fi',
    // Unlock `user` account if locked (`!` in /etc/shadow prevents pubkey login in OpenSSH!)
    'if id -u user >/dev/null 2>&1; then',
    '  if grep -q "^user:!" /etc/shadow 2>/dev/null; then',
    '    sed -i "s/^user:!/user:*/" /etc/shadow',
    '  fi',
    '  USER_HOME=$(awk -F: \'$1=="user"{print $6}\' /etc/passwd)',
    '  USER_HOME=${USER_HOME:-/home/user}',
    '  mkdir -p "$USER_HOME/.ssh"',
    '  chmod 700 "$USER_HOME/.ssh"',
    '  touch "$USER_HOME/.ssh/authorized_keys"',
    '  chmod 600 "$USER_HOME/.ssh/authorized_keys"',
    '  echo "$KERNBOX_SSH_KEYS_B64" | base64 -d | while IFS= read -r k; do',
    '    [ -n "$k" ] || continue',
    '    grep -qxF "$k" "$USER_HOME/.ssh/authorized_keys" 2>/dev/null || printf "%s\\n" "$k" >> "$USER_HOME/.ssh/authorized_keys"',
    '  done',
    '  chown -R user:user "$USER_HOME/.ssh" 2>/dev/null || chown -R 1000:1000 "$USER_HOME/.ssh" 2>/dev/null || true',
    'fi',
    'if [ "$ALLOW_ROOT" = "1" ]; then',
    '  if grep -q "^root:!" /etc/shadow 2>/dev/null; then',
    '    sed -i "s/^root:!/root:*/" /etc/shadow',
    '  fi',
    '  mkdir -p /root/.ssh && chmod 700 /root/.ssh',
    '  touch /root/.ssh/authorized_keys && chmod 600 /root/.ssh/authorized_keys',
    '  echo "$KERNBOX_SSH_KEYS_B64" | base64 -d | while IFS= read -r k; do',
    '    [ -n "$k" ] || continue',
    '    grep -qxF "$k" /root/.ssh/authorized_keys 2>/dev/null || printf "%s\\n" "$k" >> /root/.ssh/authorized_keys',
    '  done',
    'fi',
    // Create idempotent boot helper script
    'cat > /usr/local/bin/kernbox-sshd-ensure <<\'HELPER\'',
    '#!/bin/sh',
    'set -e',
    'mkdir -p /run/sshd /var/run/sshd',
    'if ! pgrep -x sshd >/dev/null 2>&1; then',
    '  /usr/sbin/sshd -f /etc/ssh/sshd_config',
    'fi',
    'HELPER',
    'chmod 755 /usr/local/bin/kernbox-sshd-ensure',
    // Restart sshd cleanly so config changes take effect immediately
    'pkill -x sshd 2>/dev/null || true',
    'sleep 0.1',
    '/usr/sbin/sshd -t -f /etc/ssh/sshd_config',
    '/usr/sbin/sshd -f /etc/ssh/sshd_config',
    'sleep 0.15',
    'pgrep -x sshd >/dev/null 2>&1 && echo "SSHD_OK"'
  ].join("\n");

  const execRes = await vmManager.execInInstance(userId, instanceId, "/bin/sh", ["-c", setupScript], {
    timeoutMs: 180_000,
    user: "root",
    env: {
      KERNBOX_SSH_KEYS_B64: keysB64
    }
  });

  if (execRes.exitCode !== 0 || !execRes.stdout.includes("SSHD_OK")) {
    const detail = (execRes.stderr || execRes.stdout || `exitCode=${execRes.exitCode}`).trim().slice(0, 600);
    throw new Error(`Failed to set up OpenSSH server inside VM: ${detail}`);
  }

  // Verify TCP connectivity to guest loopback SSH port via vsock
  let sshdRunning = false;
  try {
    const sock = await vmManager.connectToGuestPort(userId, instanceId, port);
    await sock.close().catch(() => {});
    sshdRunning = true;
  } catch {
    sshdRunning = false;
  }

  // Persist sshd auto-start into startupCommand without overwriting user's existing command
  let persistedOnBoot = false;
  if (persistOnBoot) {
    const latest = await vmManager.getView(userId, instanceId);
    const currentCmd = (latest?.startupCommand || "").trim();
    const ensureSnippet = "sudo /usr/local/bin/kernbox-sshd-ensure";
    if (!currentCmd.includes("kernbox-sshd-ensure")) {
      const nextCmd = currentCmd ? `${ensureSnippet} && ${currentCmd}` : ensureSnippet;
      if (nextCmd.length <= 1024) {
        await vmManager.updateInstance(userId, instanceId, { startupCommand: nextCmd }).catch(() => {});
        persistedOnBoot = true;
      }
    } else {
      persistedOnBoot = true;
    }
  }

  const guide = buildSshConnectionGuide({
    appOrigin,
    instanceName: view.name,
    instanceId: view.id,
    port,
    username
  });

  return {
    instanceId: view.id,
    instanceName: view.name,
    port,
    username,
    keysAdded: keys.length,
    sshdRunning,
    persistedOnBoot,
    cliInstallCommand: guide.cliInstallCommand,
    sshConfig: guide.sshConfig,
    sshCommand: guide.sshCommand,
    vscodeCommand: guide.vscodeCommand,
    cursorCommand: guide.cursorCommand
  };
}
